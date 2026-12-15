import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  ProjectId,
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
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { ProviderPoolRouter } from "../provider/ProviderPoolRouter.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";

it.effect("idle sweeps skip SQL until the next wake time or a relevant event", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    const startMs = Date.parse("2026-07-01T09:00:00.000Z");
    const queries = yield* Queue.unbounded<number>();
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const layer = UsageLimitRecoveryWorker.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Scheduler.layer,
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getLimitRecoveryCandidates: () =>
              Clock.currentTimeMillis.pipe(
                Effect.flatMap((nowMs) => Queue.offer(queries, nowMs - startMs)),
                Effect.as([]),
              ),
            // One armed thread resets at 60s.
            getLimitRecoveryWakeAt: (now) =>
              Effect.succeed(
                DateTime.toEpochMillis(now) < startMs + 60_000 ? startMs + 60_000 : null,
              ),
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({}),
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.fromQueue(events),
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              autoResumeLimitedThreads: true,
              snoozeLimitedThreads: false,
            } as never),
            streamChanges: Stream.never,
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      assert.equal(yield* Queue.take(queries), 0);
      // Eleven idle ticks before the recorded wake time, then the wake tick itself.
      yield* TestClock.adjust("60 seconds");
      assert.equal(yield* Queue.take(queries), 60_000);
      yield* Queue.offer(events, {
        type: "turn-item.updated",
        payload: { type: "assistant_message" },
      } as never);
      yield* TestClock.adjust("30 seconds");
      yield* Queue.offer(events, { type: "run.updated", payload: { status: "failed" } } as never);
      yield* TestClock.adjust("5 seconds");
      // A streaming item at 90s does not wake it; the failed run does on the 95s tick.
      assert.equal(yield* Queue.take(queries), 95_000);
    }).pipe(Effect.provide(layer));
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

describe("pool auto-failover and earliest pool reset", () => {
  it.effect(
    "dispatches failoverContinuationOfRunId for eligible quota failures and skips threads with active background work",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
        const dispatched = yield* Queue.unbounded<OrchestrationV2ServerCommand>();
        const recordedHops = yield* Ref.make<Array<string>>([]);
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

        const layer = UsageLimitRecoveryWorker.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Scheduler.layer,
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getFailoverCandidates: () => Effect.succeed(candidates),
                countActiveRunsByProviderInstance: () => Effect.succeed(new Map()),
                getThreadRecords: () =>
                  Effect.succeed({ thread: { worktreePath: null }, turnItems: [] } as never),
                getLimitRecoveryCandidates: () => Effect.succeed([]),
                getLimitRecoveryWakeAt: () => Effect.succeed(null),
              }),
              Layer.mock(ThreadManagement.ThreadManagementService)({
                dispatch: (command) =>
                  Queue.offer(dispatched, command).pipe(
                    Effect.as({
                      replayed: false,
                      storedEvents: [{ event: { type: "run.created" } }],
                    } as never),
                  ),
              }),
              Layer.mock(Orchestrator.OrchestratorV2)({
                streamDomainEvents: Stream.never,
              }),
              Layer.mock(ServerSettings.ServerSettingsService)({
                getSettings: Effect.succeed({
                  autoResumeLimitedThreads: false,
                  snoozeLimitedThreads: false,
                } as never),
                streamChanges: Stream.never,
              }),
              Layer.mock(ProviderPoolRouter)({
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
                bindReservationToRun: () => Effect.void,
                releaseReservation: () => Effect.void,
                recordFailoverHop: (hop) =>
                  Ref.update(recordedHops, (hops) => [
                    ...hops,
                    `${hop.threadId}:${hop.fromInstanceId}->${hop.toInstanceId}`,
                  ]),
                earliestResetForPool: () => Effect.succeed(null),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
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
          const hops = yield* Ref.get(recordedHops);
          assert.deepEqual(hops, [`${activeThread}:claudeAgent->claude-team`]);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "schedules wake at earliest pool reset when all pool members are exhausted and fails over once reset passes",
    () =>
      Effect.gen(function* () {
        const startMs = Date.parse("2026-07-01T09:00:00.000Z");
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

        const layer = UsageLimitRecoveryWorker.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Scheduler.layer,
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getFailoverCandidates: () => Effect.succeed([candidate]),
                countActiveRunsByProviderInstance: () => Effect.succeed(new Map()),
                getThreadRecords: () =>
                  Effect.succeed({ thread: { worktreePath: null }, turnItems: [] } as never),
                getLimitRecoveryCandidates: () => Effect.succeed([]),
                getLimitRecoveryWakeAt: () => Effect.succeed(null),
              }),
              Layer.mock(ThreadManagement.ThreadManagementService)({
                dispatch: (command) =>
                  Queue.offer(dispatched, command).pipe(
                    Effect.as({
                      replayed: false,
                      storedEvents: [{ event: { type: "run.created" } }],
                    } as never),
                  ),
              }),
              Layer.mock(Orchestrator.OrchestratorV2)({
                streamDomainEvents: Stream.never,
              }),
              Layer.mock(ServerSettings.ServerSettingsService)({
                getSettings: Effect.succeed({
                  autoResumeLimitedThreads: false,
                  snoozeLimitedThreads: true,
                } as never),
                streamChanges: Stream.never,
              }),
              Layer.mock(ProviderPoolRouter)({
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
                bindReservationToRun: () => Effect.void,
                releaseReservation: () => Effect.void,
                recordFailoverHop: () => Effect.void,
                earliestResetForPool: () =>
                  Effect.succeed({
                    poolId,
                    resetsAt: earliestResetIso,
                    instanceId: ProviderInstanceId.make("claude-au"),
                  }),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          // Before the 60s reset, nothing dispatches; at 60s, the recorded earliest-pool wake fires.
          yield* TestClock.adjust("60 seconds");
          const command = yield* Queue.take(dispatched);
          assert.equal(command.type, "message.dispatch");
          if (command.type === "message.dispatch") {
            assert.equal(command.threadId, threadId);
            assert.equal(command.modelSelection?.instanceId, ProviderInstanceId.make("claude-au"));
            assert.equal(command.failoverContinuationOfRunId, RunId.make("run:all-exhausted"));
          }
        }).pipe(Effect.provide(layer));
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
        const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const poolId = ProviderPoolId.make("antigravity-accounts");
        const threadId = ThreadId.make("thread:bg-hold-wake");
        const failedRunId = RunId.make("run:bg-hold-failed");
        const bgPendingRef = yield* Ref.make(true);
        const dispatchedAlreadyRef = yield* Ref.make(false);
        const boundReservations = yield* Ref.make<Array<string>>([]);

        const layer = UsageLimitRecoveryWorker.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Scheduler.layer,
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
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
                getThreadRecords: () =>
                  Effect.succeed({
                    thread: { worktreePath: "/tmp/wt/bg-hold" },
                    turnItems: [
                      {
                        id: TurnItemId.make("item:user"),
                        threadId,
                        runId: failedRunId,
                        providerThreadId: ProviderThreadId.make("pt:1"),
                        providerTurnId: null,
                        providerItemId: null,
                        ordinal: 1,
                        status: "completed",
                        type: "user_message",
                        messageId: MessageId.make("msg:user"),
                        createdBy: "user",
                        creationSource: "client",
                        inputIntent: "message",
                        text: "Finish the migration cleanly",
                        attachments: [],
                        createdAt: nowUtc,
                        updatedAt: nowUtc,
                      },
                      {
                        id: TurnItemId.make("item:tool"),
                        threadId,
                        runId: failedRunId,
                        providerThreadId: ProviderThreadId.make("pt:1"),
                        providerTurnId: null,
                        providerItemId: null,
                        ordinal: 2,
                        status: "in_progress",
                        type: "dynamic_tool",
                        toolName: TrimmedNonEmptyString.make("oni.pullRequests.create"),
                        input: { title: "Migration PR" },
                        createdAt: nowUtc,
                        updatedAt: nowUtc,
                      },
                    ],
                  } as never),
                getLimitRecoveryCandidates: () => Effect.succeed([]),
                getLimitRecoveryWakeAt: () => Effect.succeed(null),
              }),
              Layer.mock(ThreadManagement.ThreadManagementService)({
                dispatch: (command) =>
                  Ref.set(dispatchedAlreadyRef, true).pipe(
                    Effect.andThen(Queue.offer(dispatched, command)),
                    Effect.as({
                      replayed: false,
                      storedEvents: [
                        {
                          event: {
                            type: "run.created",
                            payload: { id: RunId.make("run:failover-2") },
                          },
                        },
                      ],
                    } as never),
                  ),
              }),
              Layer.mock(Orchestrator.OrchestratorV2)({
                streamDomainEvents: Stream.fromQueue(events),
              }),
              Layer.mock(ServerSettings.ServerSettingsService)({
                getSettings: Effect.succeed({
                  autoResumeLimitedThreads: false,
                  snoozeLimitedThreads: false,
                } as never),
                streamChanges: Stream.never,
              }),
              Layer.mock(ProviderPoolRouter)({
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
                  Ref.update(boundReservations, (all) => [...all, `${reservationId}:${runId}`]),
                releaseReservation: () => Effect.void,
                recordFailoverHop: () => Effect.void,
                earliestResetForPool: () => Effect.succeed(null),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          // Initial sweep skips the thread while background work is pending.
          assert.equal(yield* Queue.size(dispatched), 0);

          // Background subagent finishes -> emit subagent.updated -> immediate Scheduler.kick without waiting 5s!
          yield* Ref.set(bgPendingRef, false);
          yield* Queue.offer(events, {
            type: "subagent.updated",
          } as unknown as OrchestrationV2DomainEvent);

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
          assert.deepEqual(yield* Ref.get(boundReservations), ["res-bg-wake:run:failover-2"]);
        }).pipe(Effect.provide(layer));
      }),
  );
});
