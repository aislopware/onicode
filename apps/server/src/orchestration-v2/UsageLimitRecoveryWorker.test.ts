import { assert, describe, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderPoolId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
} from "@onicode/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ProviderPoolRouter } from "../provider/ProviderPoolRouter.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import {
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";

it.effect("idle sweeps skip SQL until the next wake time or a relevant event", () =>
  Effect.gen(function* () {
    const startMs = Date.parse("2026-07-01T09:00:00.000Z");
    yield* TestClock.setTime(startMs);
    const startAt = DateTime.makeUnsafe(startMs);
    const queries = yield* Queue.unbounded<number>();
    const settings = {
      autoResumeLimitedThreads: true,
      snoozeLimitedThreads: false,
    };

    const databaseLayer = SqlitePersistence.layerMemory;
    const baseRuntime = ProviderReplayHarness.layerWithRegistry(
      { name: "usage-limit-recovery-worker" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      { databaseLayer, runEffectWorker: false, settings },
    );
    const observedProjectionStore = Layer.effect(
      ProjectionStore.ProjectionStoreV2,
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        return ProjectionStore.ProjectionStoreV2.of({
          ...store,
          getLimitRecoveryCandidates: (now) =>
            Clock.currentTimeMillis.pipe(
              Effect.flatMap((nowMs) => Queue.offer(queries, nowMs - startMs)),
              Effect.andThen(store.getLimitRecoveryCandidates(now)),
            ),
        });
      }),
    ).pipe(Layer.provide(baseRuntime));

    const workerDeps = Layer.mergeAll(
      baseRuntime,
      observedProjectionStore,
      Scheduler.layer,
      ServerSettings.layerTest(settings),
    );

    const threadId = ThreadId.make("thread:limit-recovery-idle-sweep");
    const armedRunId = RunId.make("run:limit-recovery-armed");
    const failedRunId = RunId.make("run:limit-recovery-failed");

    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      // Seed one armed thread whose resetAt is 60s ahead so SQLite reports a 60s wake time.
      const thread = makeThread(threadId, startAt, {
        limitRecovery: {
          runId: armedRunId,
          resetAt: DateTime.formatIso(DateTime.makeUnsafe(startMs + 60_000)),
          autoResume: true,
        },
      });
      yield* sink.write({
        events: [
          threadCreatedEvent("event:limit-sweep:thread", thread, startAt),
          runEvent(
            "event:limit-sweep:armed-run",
            "run.created",
            makeRun(threadId, armedRunId, startAt, {
              status: "completed",
              completedAt: startAt,
            }),
            startAt,
          ),
        ],
      });

      yield* Layer.build(UsageLimitRecoveryWorker.layer);

      assert.equal(yield* Queue.take(queries), 0);
      // Eleven idle ticks before the recorded wake time, then the wake tick itself.
      yield* TestClock.adjust("60 seconds");
      assert.equal(yield* Queue.take(queries), 60_000);

      const streamingEvent: OrchestrationV2DomainEvent = turnItemUpdatedEvent(
        "event:limit-sweep:assistant-delta",
        {
          id: TurnItemId.make("item:limit-sweep:assistant"),
          threadId,
          runId: armedRunId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "running",
          title: null,
          startedAt: DateTime.makeUnsafe(startMs + 60_000),
          completedAt: null,
          updatedAt: DateTime.makeUnsafe(startMs + 60_000),
          type: "assistant_message",
          messageId: MessageId.make("message:limit-sweep:assistant"),
          text: "working",
          streaming: true,
        },
        DateTime.makeUnsafe(startMs + 60_000),
      );
      yield* sink.write({ events: [streamingEvent] });
      yield* TestClock.adjust("30 seconds");

      const failedAt = DateTime.makeUnsafe(startMs + 90_000);
      yield* sink.write({
        events: [
          runEvent(
            "event:limit-sweep:failed-run",
            "run.updated",
            makeRun(threadId, failedRunId, failedAt, {
              ordinal: 2,
              status: "failed",
              completedAt: failedAt,
            }),
            failedAt,
          ),
        ],
      });
      yield* TestClock.adjust("5 seconds");
      // A streaming item does not wake the worker; the failed run does on the 95s tick.
      assert.equal(yield* Queue.take(queries), 95_000);
    }).pipe(Effect.provide(workerDeps));
  }),
);

const HOUR_MS = 60 * 60 * 1000;
const nowMs = Date.parse("2026-10-19T12:00:00.000Z");

const failedThread = (failedAgoMs: number, resetAgoMs: number) => {
  const failedAt = DateTime.makeUnsafe(nowMs - failedAgoMs);
  const candidate: ProjectionStore.ProjectionLimitRecoveryCandidate = {
    id: ThreadId.make("thread:limited"),
    status: "failed",
    lastErrorClass: "usage_limit",
    usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - resetAgoMs)),
    latestRunId: RunId.make("run:limited"),
    latestRunCompletedAt: failedAt,
    updatedAt: failedAt,
    archivedAt: null,
    settledOverride: null,
    pendingRuntimeRequest: null,
    limitRecovery: null,
    snoozedUntil: null,
  };
  return candidate;
};

describe("limitRecoveryCommand arming", () => {
  it("does not freshly arm a failure whose reset passed days ago", () => {
    const thread = failedThread(5 * 24 * HOUR_MS, 4 * 24 * HOUR_MS);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
    assert.isNull(limitRecoveryCommand(thread, true, nowMs, true));
  });

  it("still arms a failure whose reset only just passed", () => {
    const thread = failedThread(6 * HOUR_MS, HOUR_MS);
    const arm = limitRecoveryCommand(thread, true, nowMs);
    assert.equal(arm?.type, "thread.metadata.update");
  });
});

const makeTestPoolRouter = (
  overrides: Partial<ProviderPoolRouter["Service"]>,
): Layer.Layer<ProviderPoolRouter> =>
  Layer.succeed(
    ProviderPoolRouter,
    ProviderPoolRouter.of({
      listEffectivePools: () => Effect.succeed([]),
      mutatePool: () => Effect.die("mutatePool not expected in UsageLimitRecoveryWorker test"),
      selectForNewThread: ({ modelSelection, accountRouting }) =>
        Effect.succeed({
          modelSelection,
          ...(accountRouting ? { accountRouting } : {}),
          switched: false,
          reasonCode: "warm_cache_kept",
        }),
      selectForNextTurn: ({ modelSelection, accountRouting }) =>
        Effect.succeed({
          modelSelection,
          ...(accountRouting ? { accountRouting } : {}),
          switched: false,
          reasonCode: "warm_cache_kept",
          suggestSnapBackBanner: false,
        }),
      selectForDelegation: () => Effect.succeed(null),
      selectForUtility: () => Effect.succeed(null),
      bindReservationToRun: () => Effect.void,
      releaseReservation: () => Effect.void,
      releaseReservationsForRun: () => Effect.void,
      selectFailoverTarget: () => Effect.succeed(null),
      recordFailoverHop: () => Effect.void,
      recordFailure: () => Effect.succeed(null),
      recordFirstOutput: () => Effect.succeed(false),
      recordUsageObservation: () => Effect.void,
      releaseCanary: () => Effect.void,
      failCanary: () => Effect.void,
      clearAuthBroken: () => Effect.void,
      getPoolHealthSummaries: () => Effect.succeed([]),
      earliestResetForPool: () => Effect.succeed(null),
      syncManagedClaudePools: () =>
        Effect.succeed({
          managed: false,
          pools: [],
        }),
      ...overrides,
    }),
  );

describe("pool auto-failover and earliest pool reset", () => {
  it.effect(
    "dispatches failoverContinuationOfRunId for eligible quota failures and skips threads with active background work",
    () =>
      Effect.gen(function* () {
        const startMs = Date.parse("2026-07-01T09:00:00.000Z");
        yield* TestClock.setTime(startMs);
        const startAt = DateTime.makeUnsafe(startMs);
        const dispatched = yield* Queue.unbounded<OrchestrationV2ServerCommand>();
        const recordedHops = yield* Ref.make<Array<string>>([]);
        const hopRecorded = yield* Deferred.make<void>();
        const poolId = ProviderPoolId.make("claude-managed");
        const activeThread = ThreadId.make("thread:failover-eligible");
        const bgThread = ThreadId.make("thread:failover-bg-busy");

        const candidates: ReadonlyArray<ProjectionStore.ProjectionFailoverCandidate> = [
          {
            id: bgThread,
            projectId: ProjectId.make("project:1"),
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: "claude-opus-5-5",
            },
            accountRouting: { mode: "auto", poolId },
            latestRunId: RunId.make("run:bg-failed"),
            latestRunCompletedAt: DateTime.makeUnsafe("2026-07-01T08:59:00.000Z"),
            updatedAt: DateTime.makeUnsafe("2026-07-01T08:59:00.000Z"),
            usageLimitResetAt: null,
            limitKind: "quota",
            hasPendingBackgroundTasks: true,
            limitRecovery: null,
            snoozedUntil: null,
          },
          {
            id: activeThread,
            projectId: ProjectId.make("project:1"),
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: "claude-opus-5-5",
            },
            accountRouting: { mode: "auto", poolId },
            latestRunId: RunId.make("run:quota-failed"),
            latestRunCompletedAt: DateTime.makeUnsafe("2026-07-01T08:59:00.000Z"),
            updatedAt: DateTime.makeUnsafe("2026-07-01T08:59:00.000Z"),
            usageLimitResetAt: null,
            limitKind: "quota",
            hasPendingBackgroundTasks: false,
            limitRecovery: null,
            snoozedUntil: null,
          },
        ];

        const settings = {
          autoResumeLimitedThreads: false,
          snoozeLimitedThreads: false,
          providerInstances: {
            claudeAgent: { driver: "claudeAgent" as const, enabled: true },
            "claude-team": { driver: "claudeAgent" as const, enabled: true },
          },
        };
        const baseRuntime = ProviderReplayHarness.layerWithRegistry(
          { name: "usage-limit-failover-eligible" },
          ProviderAdapterRegistry.layerFromAdapters([]),
          { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false, settings },
        );
        const observedStore = Layer.effect(
          ProjectionStore.ProjectionStoreV2,
          Effect.gen(function* () {
            const store = yield* ProjectionStore.ProjectionStoreV2;
            return ProjectionStore.ProjectionStoreV2.of({
              ...store,
              getFailoverCandidates: () => Effect.succeed(candidates),
              countActiveRunsByProviderInstance: () => Effect.succeed(new Map()),
              getLimitRecoveryCandidates: () => Effect.succeed([]),
              getLimitRecoveryWakeAt: () => Effect.succeed(null),
            });
          }),
        ).pipe(Layer.provide(baseRuntime));
        const observedThreads = Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.gen(function* () {
            const threads = yield* ThreadManagement.ThreadManagementService;
            return ThreadManagement.ThreadManagementService.of({
              ...threads,
              dispatch: (command) =>
                Queue.offer(dispatched, command).pipe(
                  Effect.as({
                    sequence: 1,
                    storedEvents: [
                      {
                        sequence: 1,
                        commandId: command.commandId,
                        event: runEvent(
                          `event:dispatched:${command.commandId}`,
                          "run.created",
                          makeRun(
                            "threadId" in command
                              ? command.threadId
                              : ThreadId.make("thread:unused"),
                            RunId.make("run:failover-dispatched"),
                            startAt,
                          ),
                          startAt,
                        ),
                      },
                    ],
                  }),
                ),
            });
          }),
        ).pipe(Layer.provide(baseRuntime));

        const workerDeps = Layer.mergeAll(
          baseRuntime,
          observedStore,
          observedThreads,
          Scheduler.layer,
          ServerSettings.layerTest(settings),
          makeTestPoolRouter({
            selectFailoverTarget: (input) =>
              Effect.succeed(
                input.threadId === activeThread
                  ? {
                      targetInstanceId: ProviderInstanceId.make("claude-team"),
                      targetModelSelection: {
                        ...input.currentSelection,
                        instanceId: ProviderInstanceId.make("claude-team"),
                      },
                      poolId,
                      reservationId: "res-1",
                      fromZone: "default",
                      toZone: "default",
                      reasonCode: "failover_quota" as const,
                      sameAccountResume: false,
                    }
                  : null,
              ),
            recordFailoverHop: (hop) =>
              Ref.update(recordedHops, (hops) => [
                ...hops,
                `${hop.threadId}:${hop.fromInstanceId}->${hop.toInstanceId}`,
              ]).pipe(Effect.andThen(Deferred.succeed(hopRecorded, undefined))),
          }),
        );

        yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          yield* sink.write({
            events: [
              threadCreatedEvent(
                "event:failover:active",
                makeThread(activeThread, startAt),
                startAt,
              ),
              threadCreatedEvent("event:failover:bg", makeThread(bgThread, startAt), startAt),
            ],
          });
          yield* Layer.build(UsageLimitRecoveryWorker.layer);
          const command = yield* Queue.take(dispatched);
          assert.equal(command.type, "message.dispatch");
          if (command.type === "message.dispatch") {
            assert.equal(command.threadId, activeThread);
            assert.equal(command.failoverContinuationOfRunId, RunId.make("run:quota-failed"));
            assert.equal(
              command.modelSelection?.instanceId,
              ProviderInstanceId.make("claude-team"),
            );
            assert.deepEqual(command.accountRouting, { mode: "auto", poolId });
          }
          yield* Deferred.await(hopRecorded);
          const hops = yield* Ref.get(recordedHops);
          assert.deepEqual(hops, [`${activeThread}:claudeAgent->claude-team`]);
        }).pipe(Effect.provide(workerDeps));
      }),
  );

  it.effect(
    "schedules wake at earliest pool reset when all pool members are exhausted and fails over once reset passes",
    () =>
      Effect.gen(function* () {
        const startMs = Date.parse("2026-07-01T09:00:00.000Z");
        const startAt = DateTime.makeUnsafe(startMs);
        const earliestResetIso = "2026-07-01T09:01:00.000Z";
        const earliestResetMs = Date.parse(earliestResetIso);
        yield* TestClock.setTime(startMs);
        const dispatched = yield* Queue.unbounded<OrchestrationV2ServerCommand>();
        const poolId = ProviderPoolId.make("claude-managed");
        const threadId = ThreadId.make("thread:all-exhausted");

        const candidate: ProjectionStore.ProjectionFailoverCandidate = {
          id: threadId,
          projectId: ProjectId.make("project:1"),
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-opus-5-5",
          },
          accountRouting: { mode: "auto", poolId },
          latestRunId: RunId.make("run:all-exhausted"),
          latestRunCompletedAt: DateTime.makeUnsafe("2026-07-01T08:59:00.000Z"),
          updatedAt: DateTime.makeUnsafe("2026-07-01T08:59:00.000Z"),
          usageLimitResetAt: "2026-07-01T12:00:00.000Z",
          limitKind: "quota",
          hasPendingBackgroundTasks: false,
          limitRecovery: {
            runId: RunId.make("run:all-exhausted"),
            resetAt: "2026-07-01T12:00:00.000Z",
            autoResume: false,
          },
          // Auto-limit snooze set to Account A's 12:00 reset must NOT block Account B's 09:01 reset.
          snoozedUntil: DateTime.makeUnsafe("2026-07-01T12:00:00.000Z"),
        };

        const settings = {
          autoResumeLimitedThreads: false,
          snoozeLimitedThreads: true,
          providerInstances: {
            claudeAgent: { driver: "claudeAgent" as const, enabled: true },
            "claude-au": { driver: "claudeAgent" as const, enabled: true },
          },
        };
        const baseRuntime = ProviderReplayHarness.layerWithRegistry(
          { name: "usage-limit-failover-exhausted" },
          ProviderAdapterRegistry.layerFromAdapters([]),
          { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false, settings },
        );
        const observedStore = Layer.effect(
          ProjectionStore.ProjectionStoreV2,
          Effect.gen(function* () {
            const store = yield* ProjectionStore.ProjectionStoreV2;
            return ProjectionStore.ProjectionStoreV2.of({
              ...store,
              getFailoverCandidates: () => Effect.succeed([candidate]),
              countActiveRunsByProviderInstance: () => Effect.succeed(new Map()),
              getLimitRecoveryCandidates: () => Effect.succeed([]),
              getLimitRecoveryWakeAt: () => Effect.succeed(null),
            });
          }),
        ).pipe(Layer.provide(baseRuntime));
        const observedThreads = Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.gen(function* () {
            const threads = yield* ThreadManagement.ThreadManagementService;
            return ThreadManagement.ThreadManagementService.of({
              ...threads,
              dispatch: (command) =>
                Queue.offer(dispatched, command).pipe(
                  Effect.as({
                    sequence: 1,
                    storedEvents: [
                      {
                        sequence: 1,
                        commandId: command.commandId,
                        event: runEvent(
                          `event:dispatched:${command.commandId}`,
                          "run.created",
                          makeRun(
                            "threadId" in command
                              ? command.threadId
                              : ThreadId.make("thread:unused"),
                            RunId.make("run:failover-dispatched"),
                            startAt,
                          ),
                          startAt,
                        ),
                      },
                    ],
                  }),
                ),
            });
          }),
        ).pipe(Layer.provide(baseRuntime));

        const workerDeps = Layer.mergeAll(
          baseRuntime,
          observedStore,
          observedThreads,
          Scheduler.layer,
          ServerSettings.layerTest(settings),
          makeTestPoolRouter({
            selectFailoverTarget: (input) =>
              Clock.currentTimeMillis.pipe(
                Effect.map((now) =>
                  now >= earliestResetMs
                    ? {
                        targetInstanceId: ProviderInstanceId.make("claude-au"),
                        targetModelSelection: {
                          ...input.currentSelection,
                          instanceId: ProviderInstanceId.make("claude-au"),
                        },
                        poolId,
                        reservationId: "res-2",
                        reasonCode: "failover_quota" as const,
                        sameAccountResume: false,
                      }
                    : null,
                ),
              ),
            earliestResetForPool: () =>
              Effect.succeed({
                poolId,
                resetsAt: earliestResetIso,
                instanceId: ProviderInstanceId.make("claude-au"),
              }),
          }),
        );

        yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          yield* sink.write({
            events: [
              threadCreatedEvent(
                "event:failover:exhausted",
                makeThread(threadId, startAt),
                startAt,
              ),
            ],
          });
          yield* Layer.build(UsageLimitRecoveryWorker.layer);
          // Before the 60s reset, nothing dispatches; at 60s, the recorded earliest-pool wake fires.
          yield* TestClock.adjust("60 seconds");
          const command = yield* Queue.take(dispatched);
          assert.equal(command.type, "message.dispatch");
          if (command.type === "message.dispatch") {
            assert.equal(command.threadId, threadId);
            assert.equal(command.modelSelection?.instanceId, ProviderInstanceId.make("claude-au"));
            assert.equal(command.failoverContinuationOfRunId, RunId.make("run:all-exhausted"));
          }
        }).pipe(Effect.provide(workerDeps));
      }),
  );

  it.effect(
    "wakes held failover immediately when background work drains (D10) and attaches working-state continuation packet (U4)",
    () =>
      Effect.gen(function* () {
        const nowIso = "2026-07-01T09:00:00.000Z";
        const nowUtc = DateTime.makeUnsafe(nowIso);
        yield* TestClock.setTime(Date.parse(nowIso));
        const dispatched = yield* Queue.unbounded<OrchestrationV2ServerCommand>();
        const poolId = ProviderPoolId.make("antigravity-accounts");
        const threadId = ThreadId.make("thread:bg-hold-wake");
        const failedRunId = RunId.make("run:bg-hold-failed");
        const bgPendingRef = yield* Ref.make(true);
        const dispatchedAlreadyRef = yield* Ref.make(false);
        const boundReservations = yield* Ref.make<Array<string>>([]);
        const reservationBound = yield* Deferred.make<void>();

        const settings = {
          autoResumeLimitedThreads: false,
          snoozeLimitedThreads: false,
          providerInstances: {
            antigravity: { driver: "antigravity" as const, enabled: true },
            "antigravity-3": { driver: "antigravity" as const, enabled: true },
          },
        };
        const baseRuntime = ProviderReplayHarness.layerWithRegistry(
          { name: "usage-limit-bg-hold-wake" },
          ProviderAdapterRegistry.layerFromAdapters([]),
          { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false, settings },
        );
        const observedStore = Layer.effect(
          ProjectionStore.ProjectionStoreV2,
          Effect.gen(function* () {
            const store = yield* ProjectionStore.ProjectionStoreV2;
            return ProjectionStore.ProjectionStoreV2.of({
              ...store,
              getFailoverCandidates: () =>
                Effect.all([Ref.get(bgPendingRef), Ref.get(dispatchedAlreadyRef)]).pipe(
                  Effect.map(([hasPendingBackgroundTasks, alreadyDispatched]) =>
                    alreadyDispatched
                      ? []
                      : [
                          {
                            id: threadId,
                            projectId: ProjectId.make("project:1"),
                            modelSelection: {
                              instanceId: ProviderInstanceId.make("antigravity-3"),
                              model: "gemini-4-neon",
                            },
                            accountRouting: { mode: "auto" as const, poolId },
                            latestRunId: failedRunId,
                            latestRunCompletedAt: DateTime.makeUnsafe("2026-07-01T08:59:30.000Z"),
                            updatedAt: DateTime.makeUnsafe("2026-07-01T08:59:30.000Z"),
                            usageLimitResetAt: null,
                            limitKind: "quota" as const,
                            hasPendingBackgroundTasks,
                            limitRecovery: null,
                            snoozedUntil: null,
                          },
                        ],
                  ),
                ),
              countActiveRunsByProviderInstance: () => Effect.succeed(new Map()),
              getLimitRecoveryCandidates: () => Effect.succeed([]),
              getLimitRecoveryWakeAt: () => Effect.succeed(null),
            });
          }),
        ).pipe(Layer.provide(baseRuntime));
        const observedThreads = Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.gen(function* () {
            const threads = yield* ThreadManagement.ThreadManagementService;
            return ThreadManagement.ThreadManagementService.of({
              ...threads,
              dispatch: (command) =>
                Ref.set(dispatchedAlreadyRef, true).pipe(
                  Effect.andThen(Queue.offer(dispatched, command)),
                  Effect.as({
                    sequence: 1,
                    storedEvents: [
                      {
                        sequence: 1,
                        commandId: command.commandId,
                        event: runEvent(
                          `event:dispatched:${command.commandId}`,
                          "run.created",
                          makeRun(threadId, RunId.make("run:failover-2"), nowUtc),
                          nowUtc,
                        ),
                      },
                    ],
                  }),
                ),
            });
          }),
        ).pipe(Layer.provide(baseRuntime));

        const workerDeps = Layer.mergeAll(
          baseRuntime,
          observedStore,
          observedThreads,
          Scheduler.layer,
          ServerSettings.layerTest(settings),
          makeTestPoolRouter({
            selectFailoverTarget: (input) =>
              Effect.succeed({
                targetInstanceId: ProviderInstanceId.make("antigravity"),
                targetModelSelection: {
                  ...input.currentSelection,
                  instanceId: ProviderInstanceId.make("antigravity"),
                },
                poolId,
                reservationId: "res-bg-wake",
                reasonCode: "failover_quota" as const,
                sameAccountResume: false,
              }),
            bindReservationToRun: (reservationId, runId) =>
              Ref.update(boundReservations, (all) => [...all, `${reservationId}:${runId}`]).pipe(
                Effect.andThen(Deferred.succeed(reservationBound, undefined)),
              ),
          }),
        );

        yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          yield* sink.write({
            events: [
              threadCreatedEvent(
                "event:bg-hold:thread",
                makeThread(threadId, nowUtc, { worktreePath: "/tmp/wt/bg-hold" }),
                nowUtc,
              ),
              runEvent(
                "event:bg-hold:run",
                "run.created",
                makeRun(threadId, failedRunId, nowUtc, { status: "failed", completedAt: nowUtc }),
                nowUtc,
              ),
              turnItemUpdatedEvent(
                "event:bg-hold:user",
                {
                  id: TurnItemId.make("item:user"),
                  threadId,
                  runId: failedRunId,
                  nodeId: null,
                  providerThreadId: ProviderThreadId.make("pt:1"),
                  providerTurnId: null,
                  parentItemId: null,
                  ordinal: 1,
                  status: "completed",
                  title: null,
                  nativeItemRef: null,
                  startedAt: nowUtc,
                  completedAt: nowUtc,
                  updatedAt: nowUtc,
                  type: "user_message",
                  messageId: MessageId.make("msg:user"),
                  createdBy: "user",
                  creationSource: "web",
                  inputIntent: "turn_start",
                  text: "Finish the migration cleanly",
                  attachments: [],
                },
                nowUtc,
              ),
              turnItemUpdatedEvent(
                "event:bg-hold:tool",
                {
                  id: TurnItemId.make("item:tool"),
                  threadId,
                  runId: failedRunId,
                  nodeId: null,
                  providerThreadId: ProviderThreadId.make("pt:1"),
                  providerTurnId: null,
                  parentItemId: null,
                  ordinal: 2,
                  status: "running",
                  title: null,
                  nativeItemRef: null,
                  startedAt: nowUtc,
                  completedAt: null,
                  updatedAt: nowUtc,
                  type: "dynamic_tool",
                  toolName: TrimmedNonEmptyString.make("oni.pullRequests.create"),
                  input: { title: "Migration PR" },
                  output: null,
                },
                nowUtc,
              ),
            ],
          });

          yield* Layer.build(UsageLimitRecoveryWorker.layer);

          // Initial sweep skips the thread while background work is pending.
          assert.equal(yield* Queue.size(dispatched), 0);

          // Background subagent finishes -> emit subagent.updated -> immediate Scheduler.kick without waiting 5s!
          yield* Ref.set(bgPendingRef, false);
          yield* sink.write({
            events: [
              {
                id: EventId.make("event:bg-hold:subagent-done"),
                type: "subagent.updated",
                threadId,
                runId: failedRunId,
                occurredAt: nowUtc,
                payload: {
                  id: NodeId.make("node:bg-hold:subagent"),
                  threadId,
                  runId: failedRunId,
                  parentNodeId: NodeId.make("node:bg-hold:root"),
                  origin: "app_owned",
                  createdBy: "agent",
                  driver: ProviderDriverKind.make("antigravity"),
                  providerInstanceId: ProviderInstanceId.make("antigravity-3"),
                  providerThreadId: null,
                  childThreadId: null,
                  nativeTaskRef: null,
                  prompt: "Background worker",
                  title: "Background worker",
                  model: null,
                  status: "completed",
                  result: "done",
                  startedAt: nowUtc,
                  completedAt: nowUtc,
                  updatedAt: nowUtc,
                },
              },
            ],
          });

          const command = yield* Queue.take(dispatched);
          assert.equal(command.type, "message.dispatch");
          if (command.type === "message.dispatch") {
            assert.equal(command.threadId, threadId);
            assert.equal(
              command.modelSelection?.instanceId,
              ProviderInstanceId.make("antigravity"),
            );
            assert.include(command.text, "Finish the migration cleanly");
            assert.include(command.text, "oni.pullRequests.create");
            assert.include(command.text, "outcome unknown; verify before repeating");
          }
          yield* Deferred.await(reservationBound);
          assert.deepEqual(yield* Ref.get(boundReservations), ["res-bg-wake:run:failover-2"]);
        }).pipe(Effect.provide(workerDeps));
      }),
  );
});
