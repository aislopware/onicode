import { makeProviderFailure } from "@onicode/provider-core/server/failure";
import { acpProcessExitFailureCode } from "@onicode/provider-acp/server/adapter";
import * as EffectAcpErrors from "effect-acp/errors";
import { assert, it } from "@effect/vitest";
import {
  type ChatAttachment,
  CommandId,
  ComposerContextId,
  MessageId,
  NodeId,
  type OrchestrationMessageContext,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2Run,
} from "@onicode/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { checkpointWorkspace } from "@onicode/provider-testing/replayWorkspace";
import * as IdAllocator from "@onicode/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@onicode/provider-core/server/ProviderAdapter";

import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import { continueRestartedRun } from "./RestartContinuation.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import {
  continuationStartRetryDelayMs,
  isProviderExitContinuationSource,
} from "./RestartBackgroundNote.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "test-model" };
const TEST_START_MS = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-12T12:00:00.000Z"));

interface ScriptedTurn {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly rootNodeId: NodeId;
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly runOrdinal: number;
  readonly remainingNetworkRetries?: number | undefined;
  readonly providerTurn: {
    readonly id: ProviderTurnId;
    readonly providerThreadId: ProviderThreadId;
    readonly nodeId: ProviderAdapter.ProviderAdapterV2TurnInput["rootNodeId"];
    readonly runAttemptId: ProviderAdapter.ProviderAdapterV2TurnInput["attemptId"];
    readonly nativeTurnRef: {
      readonly driver: ProviderDriverKind;
      readonly nativeId: string;
      readonly strength: "strong";
    };
    readonly ordinal: number;
    readonly status: "running";
    readonly startedAt: DateTime.Utc;
    readonly completedAt: null;
  };
}

function makeCrashHarness(input: {
  readonly name: string;
  readonly onTurn: (
    turn: ScriptedTurn,
    events: Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>,
  ) => Effect.Effect<void>;
  readonly onSteer?: (
    steer: ProviderAdapter.ProviderAdapterV2SteerInput,
    events: Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>,
    startedTurns: ReadonlyArray<ScriptedTurn>,
  ) => Effect.Effect<ProviderAdapter.ProviderAdapterV2SteerResult | void>;
}) {
  return Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace(input.name);
    const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
    const startedTurns: Array<ScriptedTurn> = [];
    const capabilities = {
      ...CodexProviderCapabilitiesV2,
      turns: {
        ...CodexProviderCapabilitiesV2.turns,
        supportsActiveSteering: true,
        activeSteeringConfirmsRead: true,
      },
    };
    const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
      instanceId,
      driver,
      getCapabilities: () => Effect.succeed(capabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: (sessionInput) =>
        Effect.gen(function* () {
          const sessionNow = yield* DateTime.now;
          return {
            instanceId,
            driver,
            providerSessionId: sessionInput.providerSessionId,
            providerSession: {
              id: sessionInput.providerSessionId,
              driver,
              providerInstanceId: instanceId,
              status: "ready",
              cwd,
              model: modelSelection.model,
              capabilities,
              createdAt: sessionNow,
              updatedAt: sessionNow,
              lastError: null,
            },
            events: Stream.fromQueue(events),
            ensureThread: ({ threadId }) =>
              Effect.gen(function* () {
                const now = yield* DateTime.now;
                return {
                  id: ProviderThreadId.make(`provider-thread:${threadId}`),
                  driver,
                  providerInstanceId: instanceId,
                  providerSessionId: sessionInput.providerSessionId,
                  appThreadId: threadId,
                  ownerNodeId: null,
                  nativeThreadRef: { driver, nativeId: `native:${threadId}`, strength: "strong" },
                  nativeConversationHeadRef: null,
                  status: "idle" as const,
                  firstRunOrdinal: null,
                  lastRunOrdinal: null,
                  handoffIds: [],
                  forkedFrom: null,
                  createdAt: now,
                  updatedAt: now,
                };
              }),
            resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
            startTurn: (turnInput) =>
              Effect.gen(function* () {
                const startedAt = yield* DateTime.now;
                const providerTurnId = ProviderTurnId.make(`provider-turn:${turnInput.attemptId}`);
                const providerTurn = {
                  id: providerTurnId,
                  providerThreadId: turnInput.providerThread.id,
                  nodeId: turnInput.rootNodeId,
                  runAttemptId: turnInput.attemptId,
                  nativeTurnRef: {
                    driver,
                    nativeId: `native:${turnInput.attemptId}`,
                    strength: "strong" as const,
                  },
                  ordinal: turnInput.providerTurnOrdinal,
                  status: "running" as const,
                  startedAt,
                  completedAt: null,
                };
                const scripted: ScriptedTurn = {
                  threadId: turnInput.threadId,
                  runId: turnInput.runId,
                  rootNodeId: turnInput.rootNodeId,
                  text: turnInput.message.text,
                  attachments: turnInput.message.attachments,
                  providerThreadId: turnInput.providerThread.id,
                  providerTurnId,
                  runOrdinal: turnInput.runOrdinal,
                  remainingNetworkRetries: turnInput.remainingNetworkRetries,
                  providerTurn,
                };
                startedTurns.push(scripted);
                yield* Queue.offer(events, {
                  type: "provider_turn.updated",
                  driver,
                  providerTurn,
                });
                yield* input.onTurn(scripted, events).pipe(Effect.forkDetach);
              }),
            steerTurn: (steerInput) =>
              input.onSteer ? input.onSteer(steerInput, events, startedTurns) : Effect.void,
            interruptTurn: () => Effect.void,
            respondToRuntimeRequest: () => Effect.void,
            readThreadSnapshot: () => Effect.die("unused"),
            rollbackThread: () => Effect.die("unused"),
            forkThread: () => Effect.die("unused"),
          };
        }),
    };
    const layer = ProviderReplayHarness.layerWithRegistry(
      { name: input.name },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      { continueThreadsAfterServerUpdate: false },
    );
    return { cwd, layer, events, startedTurns };
  });
}

function makeMetricCollector() {
  type RecordedMetric = {
    readonly name: string;
    readonly value: number;
    readonly attributes: Record<string, string>;
  };
  const metrics: Array<RecordedMetric> = [];
  const waiters: Array<{
    readonly predicate: (metric: RecordedMetric) => boolean;
    readonly deferred: Deferred.Deferred<RecordedMetric>;
  }> = [];
  const record = (entry: RecordedMetric) => {
    metrics.push(entry);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const waiter = waiters[i]!;
      if (waiter.predicate(entry)) {
        waiters.splice(i, 1);
        Deferred.doneUnsafe(waiter.deferred, Exit.succeed(entry));
      }
    }
  };
  const sink: FeatureMetrics.SentryMetricsApi = {
    count: (name, value, options) => record({ name, value, attributes: options.attributes }),
    distribution: (name, value, options) => record({ name, value, attributes: options.attributes }),
  };
  const awaitMetric = (predicate: (metric: RecordedMetric) => boolean) =>
    Effect.suspend(() => {
      const existing = metrics.find(predicate);
      if (existing !== undefined) return Effect.succeed(existing);
      const deferred = Deferred.makeUnsafe<RecordedMetric>();
      waiters.push({ predicate, deferred });
      return Deferred.await(deferred);
    });
  return { metrics, sink, awaitMetric };
}

function awaitCondition<A>(
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  threadId: ThreadId,
  check: (projection: {
    readonly runs: ReadonlyArray<OrchestrationV2Run>;
    readonly providerTurns: ReadonlyArray<{ readonly status: string }>;
  }) => A | undefined,
) {
  return Effect.gen(function* () {
    const initial = yield* orchestrator.getThreadSnapshot(threadId);
    const current = check(initial.projection);
    if (current !== undefined) return current;
    return yield* orchestrator.streamDomainEventsFrom(initial.snapshotSequence).pipe(
      Stream.filter((event) => event.threadId === threadId),
      Stream.mapEffect(() =>
        orchestrator
          .getThreadProjection(threadId)
          .pipe(Effect.map((projection) => check(projection))),
      ),
      Stream.filter((value): value is A => value !== undefined),
      Stream.take(1),
      Stream.runHead,
      Effect.map((opt) => (opt._tag === "Some" ? opt.value : undefined!)),
    );
  });
}

function withLiveTimeout<A, E, R>(
  effect: Effect.Effect<A, E, R>,
  label = "timed out waiting for condition",
) {
  return Effect.raceFirst(
    effect,
    TestClock.withLive(Effect.sleep("10 seconds")).pipe(
      Effect.andThen(Effect.die(new Error(label))),
    ),
  );
}

const advanceClockAndWake = (
  worker: EffectWorker.OrchestrationEffectWorkerV2["Service"],
  ms: number,
) =>
  Effect.gen(function* () {
    yield* TestClock.adjust(Duration.millis(ms));
    yield* worker.drain();
  });

const emitFailure = (
  turn: ScriptedTurn,
  events: Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>,
  options: {
    readonly code: string;
    readonly message: string;
    readonly promptDropped?: true;
    readonly priorNetworkRetries?: number;
    readonly recoveryBlocked?: boolean;
  },
) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    yield* Queue.offer(events, {
      type: "provider_turn.updated",
      driver,
      providerTurn: {
        ...turn.providerTurn,
        status: "failed",
        ...(options.promptDropped === true ? { promptDropped: true as const } : {}),
        completedAt: now,
      },
    });
    yield* Queue.offer(events, {
      type: "turn.terminal",
      driver,
      providerThreadId: turn.providerThreadId,
      providerTurnId: turn.providerTurnId,
      runOrdinal: turn.runOrdinal,
      failureItemOrdinal: 1,
      status: "failed",
      ...(options.promptDropped === true ? { promptDropped: true as const } : {}),
      ...(options.priorNetworkRetries === undefined
        ? {}
        : { priorNetworkRetries: options.priorNetworkRetries }),
      ...(options.recoveryBlocked === undefined
        ? {}
        : { recoveryBlocked: options.recoveryBlocked }),
      failure: makeProviderFailure({
        class: "transport_error",
        code: options.code,
        message: options.message,
        retryable: true,
      }),
      threadDisposition: "reusable",
    });
  });

const emitCompleted = (
  turn: ScriptedTurn,
  events: Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>,
) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    yield* Queue.offer(events, {
      type: "provider_turn.updated",
      driver,
      providerTurn: { ...turn.providerTurn, status: "completed", completedAt: now },
    });
    yield* Queue.offer(events, {
      type: "turn.terminal",
      driver,
      providerThreadId: turn.providerThreadId,
      providerTurnId: turn.providerTurnId,
      runOrdinal: turn.runOrdinal,
      status: "completed",
      failure: null,
      threadDisposition: "reusable",
    });
  });

it.live(
  "continues a mid-turn crash ahead of held unread steers and queued follow-ups, then releases and runs both once on success",
  () =>
    Effect.gen(function* () {
      const turn1Started = yield* Deferred.make<void>();
      const steerSent = yield* Deferred.make<void>();
      const releaseTurn1Crash = yield* Deferred.make<void>();
      const harness = yield* makeCrashHarness({
        name: "crash-continue-unread-steer-and-queue",
        onSteer: (steerInput, events) =>
          Effect.gen(function* () {
            yield* Queue.offer(events, {
              type: "steer.updated",
              driver,
              threadId: steerInput.threadId,
              runId: steerInput.runId,
              messageId: steerInput.message.messageId,
              status: "pending",
            });
            yield* Deferred.succeed(steerSent, undefined);
            return { awaitsRead: true as const };
          }),
        onTurn: (turn, events) =>
          Effect.gen(function* () {
            if (turn.runOrdinal === 1) {
              yield* Deferred.succeed(turn1Started, undefined);
              yield* Deferred.await(releaseTurn1Crash);
              yield* emitFailure(turn, events, {
                code: "process_exited_nonzero",
                message: "Process exited with code 1.",
              });
              return;
            }
            yield* emitCompleted(turn, events);
          }),
      });

      const { metrics, sink, awaitMetric } = makeMetricCollector();
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make("thread:crash-unread-steer");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create"),
          threadId,
          projectId: ProjectId.make("project:crash-unread-steer"),
          title: "Crash steer test",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: harness.cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const first = yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:m1"),
          threadId,
          messageId: MessageId.make("msg:m1"),
          text: "First task",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const run1Created = first.storedEvents.find((e) => e.event.type === "run.created");
        if (run1Created?.event.type !== "run.created") assert.fail("expected run.created event");
        const run1Id = run1Created.event.payload.id;
        yield* Deferred.await(turn1Started);
        yield* awaitCondition(orchestrator, threadId, (p) =>
          p.runs.some((r) => r.id === run1Id && r.status === "running") &&
          p.providerTurns.some((t) => t.status === "running")
            ? true
            : undefined,
        );

        // Send an unread steer (omitting modelSelection so awaitsRead keeps it pending)
        // and a queued follow-up while turn 1 is running.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:steer"),
          threadId,
          messageId: MessageId.make("msg:steer"),
          text: "Unread steer",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: run1Id },
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:queued"),
          threadId,
          messageId: MessageId.make("msg:queued"),
          text: "Queued follow-up",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* Deferred.await(steerSent).pipe(Effect.timeout("5 seconds"));
        yield* awaitCondition(orchestrator, threadId, (p) =>
          (
            p as {
              readonly turnItems?: ReadonlyArray<{
                readonly status: string;
                readonly type: string;
              }>;
            }
          ).turnItems?.some((i) => i.type === "user_message" && i.status === "pending")
            ? true
            : undefined,
        ).pipe(Effect.timeout("5 seconds"));
        // Crash turn 1 mid-turn and wait until all 4 runs settle.
        yield* Deferred.succeed(releaseTurn1Crash, undefined);
        const finalRuns = yield* awaitCondition(orchestrator, threadId, (p) => {
          const nonCancelled = p.runs.filter((r) => r.status !== "cancelled");
          return nonCancelled.length === 4 &&
            nonCancelled.every((r) => r.status === "completed" || r.status === "failed")
            ? nonCancelled
            : undefined;
        }).pipe(Effect.timeout("10 seconds"));
        assert.deepEqual(
          finalRuns.map((r) => r.status),
          ["failed", "completed", "completed", "completed"],
        );
        // Execution order: (1) original failed task, (2) crash continuation, (3) unread steer, (4) queued follow-up.
        assert.equal(harness.startedTurns.length, 4);
        assert.equal(harness.startedTurns[0]!.text, "First task");
        assert.include(harness.startedTurns[1]!.text, "Continue where you left off.");
        assert.equal(harness.startedTurns[2]!.text, "Unread steer");
        assert.equal(harness.startedTurns[3]!.text, "Queued follow-up");
        yield* awaitMetric(
          (m) => m.name === "provider.recovery.duration" && m.attributes.outcome === "recovered",
        ).pipe(Effect.timeout("5 seconds"));
        assert.deepEqual(
          metrics.filter((m) => m.name === "provider.crash_continue").map((m) => m.attributes),
          [
            {
              provider: "codex",
              outcome: "scheduled",
              kind: "crash",
              attempt: "1",
              progress: "false",
            },
            {
              provider: "codex",
              outcome: "continued",
              kind: "crash",
              attempt: "1",
              progress: "false",
            },
            {
              provider: "codex",
              outcome: "recovered",
              kind: "crash",
              attempt: "1",
              progress: "false",
            },
          ],
        );
        assert.deepEqual(
          metrics.filter((m) => m.name === "provider.recovery.duration").map((m) => m.attributes),
          [{ provider: "codex", kind: "crash", outcome: "recovered" }],
        );
        assert.lengthOf(
          metrics.filter((m) => m.name === "provider.crash_continue.uptime"),
          1,
        );
      }).pipe(
        Effect.provide(harness.layer),
        Effect.provideService(FeatureMetrics.FeatureMetricSink, sink),
      );
    }),
);

it.effect(
  "does not redeliver an ingested steer, retries crashes 3 times with backoff (0s, 5s, 15s), and holds queued runs once exhausted",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(TEST_START_MS);
      const turn1Started = yield* Deferred.make<void>();
      const steerIngested = yield* Deferred.make<void>();
      const crashCodes = [
        "process_exited_nonzero",
        "process_killed_by_signal",
        "process_stream_ended",
        "process_exited_nonzero",
      ] as const;
      let startedTurnCount = 0;
      const harness = yield* makeCrashHarness({
        name: "crash-continue-ingested-steer-and-budget",
        onTurn: (turn, events) =>
          Effect.gen(function* () {
            startedTurnCount += 1;
            const turnIndex = startedTurnCount;
            if (turn.runOrdinal === 1) {
              yield* Deferred.succeed(turn1Started, undefined);
              yield* Deferred.await(steerIngested);
            }
            const code = crashCodes[Math.min(crashCodes.length - 1, turnIndex - 1)]!;
            yield* emitFailure(turn, events, {
              code,
              message: `Crash (${code})`,
            });
          }),
        onSteer: (steerInput, events) =>
          Effect.gen(function* () {
            yield* Queue.offer(events, {
              type: "steer.updated",
              driver,
              threadId: steerInput.threadId,
              runId: steerInput.runId,
              messageId: steerInput.message.messageId,
              status: "completed",
            });
            yield* Deferred.succeed(steerIngested, undefined);
          }),
      });

      const { metrics, sink, awaitMetric } = makeMetricCollector();
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = ThreadId.make("thread:crash-ingested-steer-budget");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create-2"),
          threadId,
          projectId: ProjectId.make("project:crash-budget"),
          title: "Crash budget test",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: harness.cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const first = yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:m1-2"),
          threadId,
          messageId: MessageId.make("msg:m1-2"),
          text: "Initial task",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const run1Created = first.storedEvents.find((e) => e.event.type === "run.created");
        if (run1Created?.event.type !== "run.created") assert.fail("expected run.created event");
        const run1Id = run1Created.event.payload.id;
        yield* withLiveTimeout(Deferred.await(turn1Started));
        yield* withLiveTimeout(
          awaitCondition(orchestrator, threadId, (p) =>
            p.runs.some((r) => r.id === run1Id && r.status === "running") &&
            p.providerTurns.some((t) => t.status === "running")
              ? true
              : undefined,
          ),
        );

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:queued-2"),
          threadId,
          messageId: MessageId.make("msg:queued-2"),
          text: "Queued behind crash",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:steer-ingested"),
          threadId,
          messageId: MessageId.make("msg:steer-ingested"),
          text: "Already ingested steer",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: run1Id },
          createdBy: "user",
          creationSource: "web",
        });

        // Attempt 1 (0ms) starts immediately and fails -> schedules attempt 2 at +5_000ms.
        const run2 = yield* withLiveTimeout(
          awaitCondition(orchestrator, threadId, (p) => {
            const second = p.runs.find((r) => r.restartContinuationOfRunId === run1Id);
            return second?.status === "failed" ? second : undefined;
          }),
        );
        const attempt2Effect = yield* outbox.get(`effect:crash-continuation:${run2.id}`);
        assert.isTrue(Option.isSome(attempt2Effect));
        if (
          Option.isSome(attempt2Effect) &&
          attempt2Effect.value.request.type === "provider-runtime.continue"
        ) {
          assert.equal(attempt2Effect.value.status, "pending");
          assert.equal(attempt2Effect.value.request.recovery?.kind, "crash");
          assert.equal(attempt2Effect.value.request.recovery?.attempt, 2);
        }

        // Advance 5s -> attempt 2 runs and fails -> schedules attempt 3 at +15_000ms.
        yield* advanceClockAndWake(worker, 5_000);
        const run3 = yield* withLiveTimeout(
          awaitCondition(orchestrator, threadId, (p) => {
            const third = p.runs.find((r) => r.restartContinuationOfRunId === run2.id);
            return third?.status === "failed" ? third : undefined;
          }),
        );
        const attempt3Effect = yield* outbox.get(`effect:crash-continuation:${run3.id}`);
        assert.isTrue(Option.isSome(attempt3Effect));
        if (
          Option.isSome(attempt3Effect) &&
          attempt3Effect.value.request.type === "provider-runtime.continue"
        ) {
          assert.equal(attempt3Effect.value.request.recovery?.attempt, 3);
        }

        // Advance 15s -> attempt 3 runs and fails -> exhausted (attempt 4 > 3), nothing enqueued.
        yield* advanceClockAndWake(worker, 15_000);
        const run4 = yield* withLiveTimeout(
          awaitCondition(orchestrator, threadId, (p) => {
            const fourth = p.runs.find((r) => r.restartContinuationOfRunId === run3.id);
            const queued = p.runs.find((r) => r.status === "queued" && r.queueHeld === true);
            return fourth?.status === "failed" && queued !== undefined ? fourth : undefined;
          }),
        );
        yield* withLiveTimeout(
          awaitMetric(
            (m) => m.name === "provider.recovery.duration" && m.attributes.outcome === "exhausted",
          ),
        );

        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(harness.startedTurns.length, 4);
        assert.equal(harness.startedTurns[0]!.text, "Initial task");
        assert.include(harness.startedTurns[1]!.text, "Continue where you left off.");
        assert.include(harness.startedTurns[2]!.text, "Continue where you left off.");
        assert.include(harness.startedTurns[3]!.text, "Continue where you left off.");
        assert.isFalse(harness.startedTurns.some((t) => t.text === "Already ingested steer"));
        const queued = projection.runs.find((r) => r.status === "queued");
        assert.isDefined(queued);
        assert.equal(queued!.queueHeld, true);
        assert.equal((yield* outbox.get(`effect:crash-continuation:${run4.id}`))._tag, "None");
        assert.equal((yield* outbox.get(`effect:restart-continuation:${run4.id}`))._tag, "None");

        assert.deepEqual(
          metrics.filter((m) => m.name === "provider.crash_continue").map((m) => m.attributes),
          [
            {
              provider: "codex",
              outcome: "scheduled",
              kind: "crash",
              attempt: "1",
              progress: "false",
            },
            {
              provider: "codex",
              outcome: "continued",
              kind: "crash",
              attempt: "1",
              progress: "false",
            },
            {
              provider: "codex",
              outcome: "scheduled",
              kind: "crash",
              attempt: "2",
              progress: "false",
            },
            {
              provider: "codex",
              outcome: "continued",
              kind: "crash",
              attempt: "2",
              progress: "false",
            },
            {
              provider: "codex",
              outcome: "scheduled",
              kind: "crash",
              attempt: "3",
              progress: "false",
            },
            {
              provider: "codex",
              outcome: "continued",
              kind: "crash",
              attempt: "3",
              progress: "false",
            },
            {
              provider: "codex",
              outcome: "exhausted",
              kind: "crash",
              attempt: "4",
              progress: "false",
            },
          ],
        );
        assert.deepEqual(
          metrics.filter((m) => m.name === "provider.recovery.duration").map((m) => m.attributes),
          [{ provider: "codex", kind: "crash", outcome: "exhausted" }],
        );
      }).pipe(
        Effect.provide(harness.layer),
        Effect.provideService(FeatureMetrics.FeatureMetricSink, sink),
      );
    }),
);

it.live("releases unread steers when a crash continuation is declined (snoozed thread)", () =>
  Effect.gen(function* () {
    const turn1Started = yield* Deferred.make<void>();
    const steerSent = yield* Deferred.make<void>();
    const releaseCrash = yield* Deferred.make<void>();
    const harness = yield* makeCrashHarness({
      name: "crash-continue-declined-releases-steer",
      onSteer: (steerInput, events) =>
        Effect.gen(function* () {
          yield* Queue.offer(events, {
            type: "steer.updated",
            driver,
            threadId: steerInput.threadId,
            runId: steerInput.runId,
            messageId: steerInput.message.messageId,
            status: "pending",
          });
          yield* Deferred.succeed(steerSent, undefined);
          return { awaitsRead: true as const };
        }),
      onTurn: (turn, events) =>
        Effect.gen(function* () {
          if (turn.runOrdinal === 1) {
            yield* Deferred.succeed(turn1Started, undefined);
            yield* Deferred.await(releaseCrash);
            yield* emitFailure(turn, events, {
              code: "process_exited_nonzero",
              message: "Process exited with code 1.",
            });
            return;
          }
          yield* emitCompleted(turn, events);
        }),
    });

    const { metrics, sink } = makeMetricCollector();
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("thread:crash-declined-steer");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd:create-3"),
        threadId,
        projectId: ProjectId.make("project:crash-declined"),
        title: "Declined crash steer test",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: harness.cwd,
        createdBy: "user",
        creationSource: "web",
      });
      const first = yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:m1-3"),
        threadId,
        messageId: MessageId.make("msg:m1-3"),
        text: "Initial task",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const run1Created = first.storedEvents.find((e) => e.event.type === "run.created");
      if (run1Created?.event.type !== "run.created") assert.fail("expected run.created event");
      const run1Id = run1Created.event.payload.id;
      yield* Deferred.await(turn1Started);
      yield* awaitCondition(orchestrator, threadId, (p) =>
        p.runs.some((r) => r.id === run1Id && r.status === "running") &&
        p.providerTurns.some((t) => t.status === "running")
          ? true
          : undefined,
      );
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:steer-3"),
        threadId,
        messageId: MessageId.make("msg:steer-3"),
        text: "Steer after declined crash",
        attachments: [],
        dispatchMode: { type: "steer_active", targetRunId: run1Id },
        createdBy: "user",
        creationSource: "web",
      });
      yield* Deferred.await(steerSent).pipe(Effect.timeout("5 seconds"));
      yield* awaitCondition(orchestrator, threadId, (p) =>
        (
          p as {
            readonly turnItems?: ReadonlyArray<{
              readonly status: string;
              readonly type: string;
            }>;
          }
        ).turnItems?.some((i) => i.type === "user_message" && i.status === "pending")
          ? true
          : undefined,
      ).pipe(Effect.timeout("5 seconds"));
      // Snooze the thread so restartContinuationBlocked declines the crash continuation.
      const snoozedUntil = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 }));
      yield* orchestrator.dispatch({
        type: "thread.snooze",
        commandId: CommandId.make("cmd:snooze-3"),
        threadId,
        snoozedUntil,
      });
      yield* Deferred.succeed(releaseCrash, undefined);
      const finalRuns = yield* awaitCondition(orchestrator, threadId, (p) =>
        p.runs.length === 2 &&
        p.runs[0]?.status === "failed" &&
        p.runs[1]?.status === "queued" &&
        p.runs[1]?.queueHeld === true
          ? p.runs
          : undefined,
      ).pipe(Effect.timeout("10 seconds"));
      assert.equal(finalRuns.length, 2);
      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.isFalse(
        projection.turnItems.some(
          (item) =>
            item.type === "user_message" && item.runId === run1Id && item.status === "pending",
        ),
      );
      assert.deepEqual(
        harness.startedTurns.map((t) => t.text),
        ["Initial task"],
      );
      assert.deepEqual(
        metrics.filter((m) => m.name === "provider.crash_continue").map((m) => m.attributes),
        [
          {
            provider: "codex",
            outcome: "scheduled",
            kind: "crash",
            attempt: "1",
            progress: "false",
          },
          {
            provider: "codex",
            outcome: "blocked",
            kind: "crash",
            attempt: "1",
            progress: "false",
          },
        ],
      );
      assert.deepEqual(
        metrics.filter((m) => m.name === "provider.recovery.duration").map((m) => m.attributes),
        [{ provider: "codex", kind: "crash", outcome: "blocked" }],
      );
    }).pipe(
      Effect.provide(harness.layer),
      Effect.provideService(FeatureMetrics.FeatureMetricSink, sink),
    );
  }),
);

it.effect(
  "resends the original user message and attachments when promptDropped is true instead of Continue where you left off",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(TEST_START_MS);
      const harness = yield* makeCrashHarness({
        name: "recovery-prompt-dropped-resend",
        onTurn: (turn, events) =>
          turn.runOrdinal === 1
            ? emitFailure(turn, events, {
                code: "NETWORK_ERROR",
                message: "Socket reset before request persisted.",
                promptDropped: true,
              })
            : emitCompleted(turn, events),
      });

      const { metrics, sink, awaitMetric } = makeMetricCollector();
      const attachment: ChatAttachment = {
        type: "file",
        id: "att-spec-1",
        name: "spec.txt",
        mimeType: "text/plain",
        sizeBytes: 42,
      };
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = ThreadId.make("thread:prompt-dropped-resend");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create-pd"),
          threadId,
          projectId: ProjectId.make("project:prompt-dropped"),
          title: "Prompt dropped resend",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: harness.cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const first = yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:m1-pd"),
          threadId,
          messageId: MessageId.make("msg:m1-pd"),
          text: "Ship the schema migration cleanly",
          attachments: [attachment],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const run1Created = first.storedEvents.find((e) => e.event.type === "run.created");
        if (run1Created?.event.type !== "run.created") assert.fail("expected run.created event");
        const run1Id = run1Created.event.payload.id;

        yield* withLiveTimeout(
          awaitCondition(orchestrator, threadId, (p) =>
            p.runs.some((r) => r.id === run1Id && r.status === "failed") ? true : undefined,
          ),
        );
        const scheduled = yield* outbox.get(`effect:crash-continuation:${run1Id}`);
        assert.isTrue(Option.isSome(scheduled));
        if (
          Option.isSome(scheduled) &&
          scheduled.value.request.type === "provider-runtime.continue"
        ) {
          assert.equal(scheduled.value.request.recovery?.kind, "network");
          assert.equal(scheduled.value.request.recovery?.attempt, 1);
          assert.equal(scheduled.value.request.recovery?.promptDropped, true);
        }

        // Advance past max ±15% jittered 5s network delay (5_750ms).
        yield* advanceClockAndWake(worker, 6_000);
        yield* withLiveTimeout(
          awaitCondition(orchestrator, threadId, (p) => {
            const cont = p.runs.find((r) => r.restartContinuationOfRunId === run1Id);
            return cont?.status === "completed" ? cont : undefined;
          }),
        );
        yield* withLiveTimeout(
          awaitMetric(
            (m) => m.name === "provider.crash_continue" && m.attributes.outcome === "recovered",
          ),
        );

        assert.equal(harness.startedTurns.length, 2);
        assert.equal(harness.startedTurns[1]!.text, "Ship the schema migration cleanly");
        assert.notInclude(harness.startedTurns[1]!.text, "Continue where you left off.");
        assert.deepEqual(harness.startedTurns[1]!.attachments, [attachment]);

        const projection = yield* orchestrator.getThreadProjection(threadId);
        const contMessage = projection.messages.find(
          (m) => m.id === MessageId.make(`message:restart-continuation:${run1Id}`),
        );
        assert.include(
          contMessage?.notification?.summary ?? "",
          "network connection was interrupted",
        );
        assert.deepEqual(
          metrics.filter((m) => m.name === "provider.crash_continue").map((m) => m.attributes),
          [
            {
              provider: "codex",
              outcome: "scheduled",
              kind: "network",
              attempt: "1",
              progress: "false",
            },
            {
              provider: "codex",
              outcome: "continued",
              kind: "network",
              attempt: "1",
              progress: "false",
            },
            {
              provider: "codex",
              outcome: "recovered",
              kind: "network",
              attempt: "1",
              progress: "false",
            },
          ],
        );
      }).pipe(
        Effect.provide(harness.layer),
        Effect.provideService(FeatureMetrics.FeatureMetricSink, sink),
      );
    }),
);

it.effect(
  "recovers hang once at 5s with accurate wording and exhausts immediately when priorNetworkRetries >= 5",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(TEST_START_MS);
      const harness = yield* makeCrashHarness({
        name: "recovery-hang-and-prior-network",
        onTurn: (turn, events) =>
          turn.threadId === ThreadId.make("thread:hang-budget")
            ? emitFailure(turn, events, {
                code: "provider_unresponsive",
                message: "Provider stopped responding.",
              })
            : emitFailure(turn, events, {
                code: "NETWORK_ERROR",
                message: "Network disconnected after 5 in-turn retries.",
                priorNetworkRetries: 5,
              }),
      });

      const { metrics, sink, awaitMetric } = makeMetricCollector();
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;

        // Hang thread: 1 retry at 5s, 2nd hang exhausted.
        const hangThreadId = ThreadId.make("thread:hang-budget");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create-hang"),
          threadId: hangThreadId,
          projectId: ProjectId.make("project:hang"),
          title: "Hang recovery test",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: harness.cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const hangFirst = yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:m1-hang"),
          threadId: hangThreadId,
          messageId: MessageId.make("msg:m1-hang"),
          text: "Analyze large repo",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const hangRun1 = hangFirst.storedEvents.find((e) => e.event.type === "run.created");
        if (hangRun1?.event.type !== "run.created") assert.fail("expected run.created");
        const hangRun1Id = hangRun1.event.payload.id;
        yield* withLiveTimeout(
          awaitCondition(orchestrator, hangThreadId, (p) =>
            p.runs.some((r) => r.id === hangRun1Id && r.status === "failed") ? true : undefined,
          ),
        );
        yield* advanceClockAndWake(worker, 5_000);
        const hangRun2 = yield* withLiveTimeout(
          awaitCondition(orchestrator, hangThreadId, (p) => {
            const cont = p.runs.find((r) => r.restartContinuationOfRunId === hangRun1Id);
            return cont?.status === "failed" ? cont : undefined;
          }),
        );
        assert.equal((yield* outbox.get(`effect:crash-continuation:${hangRun2.id}`))._tag, "None");
        const hangProj = yield* orchestrator.getThreadProjection(hangThreadId);
        const hangContMsg = hangProj.messages.find(
          (m) => m.id === MessageId.make(`message:restart-continuation:${hangRun1Id}`),
        );
        assert.include(
          hangContMsg?.notification?.summary ?? "",
          "agent runtime stopped responding",
        );

        // Prior in-turn network retries >= 5 exhaust immediately with no run-level retry.
        const netThreadId = ThreadId.make("thread:prior-net-exhausted");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create-prior-net"),
          threadId: netThreadId,
          projectId: ProjectId.make("project:prior-net"),
          title: "Prior network retries test",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: harness.cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const netFirst = yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:m1-prior-net"),
          threadId: netThreadId,
          messageId: MessageId.make("msg:m1-prior-net"),
          text: "Fetch remote data",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const netRun1 = netFirst.storedEvents.find((e) => e.event.type === "run.created");
        if (netRun1?.event.type !== "run.created") assert.fail("expected run.created");
        const netRun1Id = netRun1.event.payload.id;
        yield* withLiveTimeout(
          awaitCondition(orchestrator, netThreadId, (p) =>
            p.runs.some((r) => r.id === netRun1Id && r.status === "failed") ? true : undefined,
          ),
        );
        yield* withLiveTimeout(
          awaitMetric(
            (m) =>
              m.name === "provider.crash_continue" &&
              m.attributes.kind === "network" &&
              m.attributes.outcome === "exhausted",
          ),
        );
        assert.equal((yield* outbox.get(`effect:crash-continuation:${netRun1Id}`))._tag, "None");
        assert.isTrue(
          metrics.some(
            (m) =>
              m.name === "provider.crash_continue" &&
              m.attributes.kind === "network" &&
              m.attributes.outcome === "exhausted" &&
              m.attributes.attempt === "5+",
          ),
        );
      }).pipe(
        Effect.provide(harness.layer),
        Effect.provideService(FeatureMetrics.FeatureMetricSink, sink),
      );
    }),
);

it.effect(
  "resets the crash no-progress counter after real progress and releases held queued runs when multi-attempt recovery succeeds",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(TEST_START_MS);
      const turn1Started = yield* Deferred.make<void>();
      const releaseTurn1 = yield* Deferred.make<void>();
      let startedTurnCount = 0;
      const harness = yield* makeCrashHarness({
        name: "recovery-progress-reset",
        onTurn: (turn, events) =>
          Effect.gen(function* () {
            startedTurnCount += 1;
            const turnIndex = startedTurnCount;
            if (turnIndex === 1) {
              yield* Deferred.succeed(turn1Started, undefined);
              yield* Deferred.await(releaseTurn1);
            }
            if (turnIndex <= 3) {
              yield* emitFailure(turn, events, {
                code: "process_exited_nonzero",
                message: `No-progress crash #${turnIndex}`,
              });
              return;
            }
            if (turnIndex === 4) {
              // Emit non-empty assistant output (real progress) before crashing!
              const now = yield* DateTime.now;
              yield* Queue.offer(events, {
                type: "turn_item.updated",
                driver,
                turnItem: {
                  id: TurnItemId.make(`item:assistant:${turn.runId}`),
                  threadId: turn.threadId,
                  runId: turn.runId,
                  nodeId: turn.rootNodeId,
                  providerThreadId: turn.providerThreadId,
                  providerTurnId: turn.providerTurnId,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 1,
                  status: "completed",
                  title: null,
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                  type: "assistant_message",
                  messageId: MessageId.make(`assistant:${turn.runId}`),
                  text: "Completed step 1 before crashing.",
                  streaming: false,
                },
              });
              yield* emitFailure(turn, events, {
                code: "process_exited_nonzero",
                message: "Crash after real progress",
              });
              return;
            }
            yield* emitCompleted(turn, events);
          }),
      });

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = ThreadId.make("thread:progress-reset");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create-pr"),
          threadId,
          projectId: ProjectId.make("project:progress-reset"),
          title: "Progress reset test",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: harness.cwd,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:m1-pr"),
          threadId,
          messageId: MessageId.make("msg:m1-pr"),
          text: "Long multi-step task",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* withLiveTimeout(Deferred.await(turn1Started));
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:q-pr"),
          threadId,
          messageId: MessageId.make("msg:q-pr"),
          text: "Queued after multi-attempt recovery",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* Deferred.succeed(releaseTurn1, undefined);

        // Turn 1 crashes (0ms) -> Turn 2 crashes (+5s) -> Turn 3 crashes (+15s) -> Turn 4 makes progress & crashes (0ms reset!).
        yield* withLiveTimeout(
          awaitCondition(orchestrator, threadId, (p) =>
            p.runs.filter((r) => r.status === "failed").length >= 2 ? true : undefined,
          ),
        );
        yield* advanceClockAndWake(worker, 5_000);
        yield* withLiveTimeout(
          awaitCondition(orchestrator, threadId, (p) =>
            p.runs.filter((r) => r.status === "failed").length >= 3 ? true : undefined,
          ),
        );
        yield* advanceClockAndWake(worker, 15_000);

        // Turn 4 makes progress and crashes -> resets to attempt 1 (0ms) -> Turn 5 completes -> queued follow-up runs and completes!
        const finalRuns = yield* withLiveTimeout(
          awaitCondition(orchestrator, threadId, (p) => {
            const nonCancelled = p.runs.filter((r) => r.status !== "cancelled");
            return nonCancelled.length === 6 &&
              nonCancelled.every((r) => r.status === "completed" || r.status === "failed")
              ? nonCancelled
              : undefined;
          }),
        );
        assert.equal(finalRuns.filter((r) => r.status === "failed").length, 4);
        assert.equal(finalRuns.filter((r) => r.status === "completed").length, 2);
        const turn4Run = finalRuns.filter((r) => r.status === "failed").at(-1)!;
        const turn4Effect = yield* outbox.get(`effect:crash-continuation:${turn4Run.id}`);
        assert.isTrue(Option.isSome(turn4Effect));
        if (
          Option.isSome(turn4Effect) &&
          turn4Effect.value.request.type === "provider-runtime.continue"
        ) {
          assert.equal(turn4Effect.value.request.recovery?.attempt, 1);
          assert.equal(turn4Effect.value.request.recovery?.progressBeforeFailure, true);
        }
        assert.equal(harness.startedTurns.at(-1)?.text, "Queued after multi-attempt recovery");
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect(
  "enforces the 12/day per-thread hard recovery ceiling even when every run makes progress",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(TEST_START_MS);
      const started = yield* Queue.unbounded<{
        readonly turn: ScriptedTurn;
        readonly release: Deferred.Deferred<void>;
      }>();
      const harness = yield* makeCrashHarness({
        name: "recovery-daily-ceiling",
        onTurn: (turn, events) =>
          Effect.gen(function* () {
            const release = yield* Deferred.make<void>();
            yield* Queue.offer(started, { turn, release });
            yield* Deferred.await(release);
            const now = yield* DateTime.now;
            yield* Queue.offer(events, {
              type: "turn_item.updated",
              driver,
              turnItem: {
                id: TurnItemId.make(`item:assistant:daily:${turn.runId}`),
                threadId: turn.threadId,
                runId: turn.runId,
                nodeId: turn.rootNodeId,
                providerThreadId: turn.providerThreadId,
                providerTurnId: turn.providerTurnId,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                status: "completed",
                title: null,
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                type: "assistant_message",
                messageId: MessageId.make(`assistant:daily:${turn.runId}`),
                text: `Progress on run ${turn.runOrdinal}`,
                streaming: false,
              },
            });
            yield* emitFailure(turn, events, {
              code: "process_exited_nonzero",
              message: "Crash after progress",
            });
          }),
      });

      const { metrics, sink, awaitMetric } = makeMetricCollector();
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const threadId = ThreadId.make("thread:daily-ceiling");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create-daily"),
          threadId,
          projectId: ProjectId.make("project:daily-ceiling"),
          title: "Daily ceiling test",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: harness.cwd,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:m1-daily"),
          threadId,
          messageId: MessageId.make("msg:m1-daily"),
          text: "Long unattended job",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });

        let lastRunId!: RunId;
        // 1 initial run + 12 automatic continuations = 13 runs; the 13th hits the 12/day ceiling.
        for (let step = 1; step <= 13; step += 1) {
          const { turn, release } = yield* withLiveTimeout(
            Queue.take(started),
            `timed out waiting for daily-ceiling turn #${step}`,
          );
          lastRunId = turn.runId;
          // Space runs > 5 minutes apart so loop_cap does not trigger before daily_cap.
          yield* TestClock.adjust("6 minutes");
          yield* Deferred.succeed(release, undefined);
        }
        yield* withLiveTimeout(
          awaitCondition(orchestrator, threadId, (p) =>
            p.runs.some((r) => r.id === lastRunId && r.status === "failed") ? true : undefined,
          ),
        );
        yield* withLiveTimeout(
          awaitMetric(
            (m) => m.name === "provider.crash_continue" && m.attributes.outcome === "capped",
          ),
        );
        assert.equal(harness.startedTurns.length, 13);
        assert.equal((yield* outbox.get(`effect:crash-continuation:${lastRunId}`))._tag, "None");
        assert.isTrue(
          metrics.some(
            (m) =>
              m.name === "provider.crash_continue" &&
              m.attributes.kind === "crash" &&
              m.attributes.outcome === "capped" &&
              m.attributes.attempt === "1" &&
              m.attributes.progress === "true",
          ),
        );
      }).pipe(
        Effect.provide(harness.layer),
        Effect.provideService(FeatureMetrics.FeatureMetricSink, sink),
      );
    }),
);

it.effect(
  "cancels pending backoff continuation immediately on Stop and on a new user message without blocking the new turn",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(TEST_START_MS);
      const harness = yield* makeCrashHarness({
        name: "recovery-cancel-during-backoff",
        onTurn: (turn, events) =>
          turn.runOrdinal === 1
            ? emitFailure(turn, events, {
                code: "NETWORK_ERROR",
                message: "Transient network drop.",
              })
            : emitCompleted(turn, events),
      });

      const { metrics, sink } = makeMetricCollector();
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;

        // 1. Stop during network backoff cancels the pending continuation immediately.
        const stopThreadId = ThreadId.make("thread:stop-during-backoff");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create-stop-bo"),
          threadId: stopThreadId,
          projectId: ProjectId.make("project:backoff-cancel"),
          title: "Stop during backoff",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: harness.cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const stopFirst = yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:m1-stop-bo"),
          threadId: stopThreadId,
          messageId: MessageId.make("msg:m1-stop-bo"),
          text: "First task to stop",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const stopRun1 = stopFirst.storedEvents.find((e) => e.event.type === "run.created");
        if (stopRun1?.event.type !== "run.created") assert.fail("expected run.created");
        const stopRun1Id = stopRun1.event.payload.id;
        yield* withLiveTimeout(
          awaitCondition(orchestrator, stopThreadId, (p) =>
            p.runs.some((r) => r.id === stopRun1Id && r.status === "failed") ? true : undefined,
          ),
        );
        const beforeStop = yield* outbox.get(`effect:crash-continuation:${stopRun1Id}`);
        assert.isTrue(Option.isSome(beforeStop) && beforeStop.value.status === "pending");

        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("cmd:stop-bo"),
          threadId: stopThreadId,
        });
        const afterStop = yield* outbox.get(`effect:crash-continuation:${stopRun1Id}`);
        assert.isTrue(Option.isSome(afterStop) && afterStop.value.status === "cancelled");
        yield* advanceClockAndWake(worker, 30_000);
        assert.equal((yield* orchestrator.getThreadProjection(stopThreadId)).runs.length, 1);

        // 2. Sending a new user message during backoff cancels the pending continuation
        //    and starts the user's new turn immediately without waiting behind the backoff.
        const msgThreadId = ThreadId.make("thread:msg-during-backoff");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create-msg-bo"),
          threadId: msgThreadId,
          projectId: ProjectId.make("project:backoff-cancel"),
          title: "Message during backoff",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: harness.cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const msgFirst = yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:m1-msg-bo"),
          threadId: msgThreadId,
          messageId: MessageId.make("msg:m1-msg-bo"),
          text: "First task superseded",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const msgRun1 = msgFirst.storedEvents.find((e) => e.event.type === "run.created");
        if (msgRun1?.event.type !== "run.created") assert.fail("expected run.created");
        const msgRun1Id = msgRun1.event.payload.id;
        yield* withLiveTimeout(
          awaitCondition(orchestrator, msgThreadId, (p) =>
            p.runs.some((r) => r.id === msgRun1Id && r.status === "failed") ? true : undefined,
          ),
        );
        const beforeMsg = yield* outbox.get(`effect:crash-continuation:${msgRun1Id}`);
        assert.isTrue(Option.isSome(beforeMsg) && beforeMsg.value.status === "pending");

        // Send a new message WITHOUT advancing TestClock: must cancel backoff and complete immediately!
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:m2-msg-bo"),
          threadId: msgThreadId,
          messageId: MessageId.make("msg:m2-msg-bo"),
          text: "Do something else instead",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const afterMsg = yield* outbox.get(`effect:crash-continuation:${msgRun1Id}`);
        assert.isTrue(Option.isSome(afterMsg) && afterMsg.value.status === "cancelled");
        yield* withLiveTimeout(
          awaitCondition(orchestrator, msgThreadId, (p) =>
            p.runs.length === 2 && p.runs[1]?.status === "completed" ? true : undefined,
          ),
        );
        assert.equal(harness.startedTurns.at(-1)?.text, "Do something else instead");

        const outcomes = metrics
          .filter((m) => m.name === "provider.crash_continue")
          .map((m) => m.attributes.outcome);
        assert.include(outcomes, "stopped");
        assert.include(outcomes, "superseded");
      }).pipe(
        Effect.provide(harness.layer),
        Effect.provideService(FeatureMetrics.FeatureMetricSink, sink),
      );
    }),
);

it("evaluates recovery-continuation eligibility, ACP exit codes, and start-retry behavior", () => {
  const attemptId = RunAttemptId.make("attempt:1");
  const now = DateTime.makeUnsafe("2026-12-12T00:00:00.000Z");
  const baseRun = {
    id: RunId.make("run:1"),
    status: "failed" as const,
    activeAttemptId: attemptId,
  };
  const deliveredTurn = {
    runAttemptId: attemptId,
    ordinal: 1,
    status: "failed" as const,
  };
  const crashFailure = {
    class: "transport_error" as const,
    code: "process_exited_nonzero",
    message: "Process exited with code 1.",
    retryable: true,
  };

  assert.isTrue(isProviderExitContinuationSource(baseRun, [deliveredTurn], crashFailure));
  // Proven non-delivery (`promptDropped: true`) now qualifies so the original prompt can be resent.
  assert.isTrue(
    isProviderExitContinuationSource(
      baseRun,
      [{ ...deliveredTurn, promptDropped: true }],
      crashFailure,
    ),
  );
  // Allowlisted network, stream-ended, and hang codes now qualify; RecoveryBudget governs limits.
  assert.isTrue(
    isProviderExitContinuationSource(baseRun, [deliveredTurn], {
      ...crashFailure,
      code: "NETWORK_ERROR",
    }),
  );
  assert.isTrue(
    isProviderExitContinuationSource(baseRun, [deliveredTurn], {
      ...crashFailure,
      code: "STREAM_IDLE_TIMEOUT",
    }),
  );
  assert.isTrue(
    isProviderExitContinuationSource(baseRun, [deliveredTurn], {
      ...crashFailure,
      code: "process_stream_ended",
    }),
  );
  assert.isTrue(
    isProviderExitContinuationSource(baseRun, [deliveredTurn], {
      ...crashFailure,
      code: "provider_unresponsive",
    }),
  );
  // Multi-attempt continuation chains are now allowed by source eligibility (capped by RecoveryBudget).
  assert.isTrue(
    isProviderExitContinuationSource(
      { ...baseRun, restartContinuationOfRunId: RunId.make("run:0") },
      [deliveredTurn],
      crashFailure,
    ),
  );
  // Rate limits, overload, and non-allowlisted codes remain strictly ineligible.
  assert.isFalse(
    isProviderExitContinuationSource(baseRun, [deliveredTurn], {
      class: "usage_limit",
      code: "rate_limited",
    }),
  );
  assert.isFalse(
    isProviderExitContinuationSource(baseRun, [deliveredTurn], {
      class: "transport_error",
      code: "HTTP_429",
    }),
  );

  assert.equal(
    acpProcessExitFailureCode(new EffectAcpErrors.AcpProcessExitedError({ signal: "SIGKILL" })),
    "process_killed_by_signal",
  );
  assert.equal(
    acpProcessExitFailureCode(new EffectAcpErrors.AcpProcessExitedError({ code: 137 })),
    "process_exited_nonzero",
  );
  assert.isUndefined(
    acpProcessExitFailureCode(new EffectAcpErrors.AcpProcessExitedError({ code: 0 })),
  );
  assert.equal(
    acpProcessExitFailureCode({
      cause: new EffectAcpErrors.AcpProcessExitedError({ code: 1 }),
    }),
    "process_exited_nonzero",
  );

  const makeRun = (
    overrides: Partial<OrchestrationV2Run> & Pick<OrchestrationV2Run, "id" | "status">,
  ): OrchestrationV2Run => ({
    threadId: ThreadId.make("thread:unit"),
    ordinal: 1,
    providerInstanceId: instanceId,
    modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make("msg:unit"),
    rootNodeId: null,
    activeAttemptId: attemptId,
    requestedAt: now,
    startedAt: now,
    completedAt: now,
    checkpointId: null,
    contextHandoffId: null,
    ...overrides,
  });
  const crashRoot = makeRun({ id: RunId.make("run:crash-root"), status: "failed" });
  const failedCrashCont = makeRun({
    id: RunId.make("run:crash-cont"),
    ordinal: 2,
    status: "failed",
    restartContinuationOfRunId: crashRoot.id,
    activeAttemptId: RunAttemptId.make("attempt:crash-cont"),
  });
  // Continuations that fail to start after a crash now also get start retries (60s -> 180s).
  assert.equal(
    continuationStartRetryDelayMs(failedCrashCont, {
      runs: [crashRoot, failedCrashCont],
      providerTurns: [],
      turnItems: [],
    }),
    60_000,
  );
  // Recovery-eligible transport errors stay governed by RecoveryBudget instead of 60s start retries.
  const crashContRootNode = NodeId.make("node:crash-cont");
  assert.isUndefined(
    continuationStartRetryDelayMs(
      { ...failedCrashCont, rootNodeId: crashContRootNode },
      {
        runs: [crashRoot, { ...failedCrashCont, rootNodeId: crashContRootNode }],
        providerTurns: [],
        turnItems: [
          {
            id: TurnItemId.make("item:err:crash-cont"),
            threadId: ThreadId.make("thread:unit"),
            runId: failedCrashCont.id,
            nodeId: crashContRootNode,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "failed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "error",
            failure: crashFailure,
          },
        ],
      },
    ),
  );
  const restartRoot = { ...crashRoot, status: "cancelled" as const };
  assert.equal(
    continuationStartRetryDelayMs(failedCrashCont, {
      runs: [restartRoot, failedCrashCont],
      providerTurns: [],
      turnItems: [],
    }),
    60_000,
  );
});

it.effect(
  "passes remainingNetworkRetries across network continuations, resets after progress, and honors recoveryBlocked",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(TEST_START_MS);
      const blockedThreadId = ThreadId.make("thread:recovery-blocked-veto");
      const netThreadId = ThreadId.make("thread:remaining-network-retries");
      const harness = yield* makeCrashHarness({
        name: "recovery-remaining-network-retries-and-veto",
        onTurn: (turn, events) =>
          Effect.gen(function* () {
            if (turn.threadId === blockedThreadId) {
              yield* emitFailure(turn, events, {
                code: "NETWORK_ERROR",
                message: "Ambiguous prompt delivery.",
                recoveryBlocked: true,
              });
              return;
            }
            if (turn.runOrdinal === 1) {
              yield* emitFailure(turn, events, {
                code: "NETWORK_ERROR",
                message: "Initial network drop.",
              });
              return;
            }
            if (turn.runOrdinal === 2) {
              yield* emitFailure(turn, events, {
                code: "NETWORK_ERROR",
                message: "Dropped after 2 in-turn retries.",
                priorNetworkRetries: 2,
              });
              return;
            }
            if (turn.runOrdinal === 3) {
              const now = yield* DateTime.now;
              yield* Queue.offer(events, {
                type: "turn_item.updated",
                driver,
                turnItem: {
                  id: TurnItemId.make(`item:assistant:net:${turn.runId}`),
                  threadId: turn.threadId,
                  runId: turn.runId,
                  nodeId: turn.rootNodeId,
                  providerThreadId: turn.providerThreadId,
                  providerTurnId: turn.providerTurnId,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 1,
                  status: "completed",
                  title: null,
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                  type: "assistant_message",
                  messageId: MessageId.make(`assistant:net:${turn.runId}`),
                  text: "Made progress before network drop.",
                  streaming: false,
                },
              });
              yield* emitFailure(turn, events, {
                code: "NETWORK_ERROR",
                message: "Dropped after progress.",
              });
              return;
            }
            yield* emitCompleted(turn, events);
          }),
      });

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;

        // 1. recoveryBlocked: true suppresses automatic continuation on allowlisted NETWORK_ERROR.
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create-blocked"),
          threadId: blockedThreadId,
          projectId: ProjectId.make("project:remaining-net"),
          title: "Recovery blocked veto",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: harness.cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const blockedFirst = yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:m1-blocked"),
          threadId: blockedThreadId,
          messageId: MessageId.make("msg:m1-blocked"),
          text: "Do not auto-retry",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const blockedRun1 = blockedFirst.storedEvents.find((e) => e.event.type === "run.created");
        if (blockedRun1?.event.type !== "run.created") assert.fail("expected run.created");
        const blockedRun1Id = blockedRun1.event.payload.id;
        yield* withLiveTimeout(
          awaitCondition(orchestrator, blockedThreadId, (p) =>
            p.runs.some((r) => r.id === blockedRun1Id && r.status === "failed") ? true : undefined,
          ),
        );
        assert.equal(
          (yield* outbox.get(`effect:crash-continuation:${blockedRun1Id}`))._tag,
          "None",
        );

        // 2. Network continuations pass remainingNetworkRetries = max(0, 5 - attempt) and reset after progress.
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create-net-rem"),
          threadId: netThreadId,
          projectId: ProjectId.make("project:remaining-net"),
          title: "Remaining network retries",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: harness.cwd,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:m1-net-rem"),
          threadId: netThreadId,
          messageId: MessageId.make("msg:m1-net-rem"),
          text: "Sync across unstable network",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* withLiveTimeout(
          awaitCondition(orchestrator, netThreadId, (p) =>
            p.runs.filter((r) => r.status === "failed").length === 1 ? true : undefined,
          ),
        );
        // Attempt 1 (<= 5.75s) -> turn 2 sees remainingNetworkRetries = 4, fails with priorNetworkRetries = 2 -> attempt 4.
        yield* advanceClockAndWake(worker, 6_000);
        yield* withLiveTimeout(
          awaitCondition(orchestrator, netThreadId, (p) =>
            p.runs.filter((r) => r.status === "failed").length === 2 ? true : undefined,
          ),
        );
        // Attempt 4 (<= 69s) -> turn 3 sees remainingNetworkRetries = 1, makes progress, fails -> resets to attempt 1 with progressBeforeFailure = true.
        yield* advanceClockAndWake(worker, 70_000);
        yield* withLiveTimeout(
          awaitCondition(orchestrator, netThreadId, (p) =>
            p.runs.filter((r) => r.status === "failed").length === 3 ? true : undefined,
          ),
        );
        // Attempt 1 after progress (<= 5.75s) -> turn 4 sees remainingNetworkRetries = undefined (full allowance) and completes.
        yield* advanceClockAndWake(worker, 6_000);
        yield* withLiveTimeout(
          awaitCondition(orchestrator, netThreadId, (p) =>
            p.runs.length === 4 && p.runs[3]?.status === "completed" ? true : undefined,
          ),
        );

        const netTurns = harness.startedTurns.filter((t) => t.threadId === netThreadId);
        assert.deepEqual(
          netTurns.map((t) => t.remainingNetworkRetries),
          [undefined, 4, 1, undefined],
        );
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect(
  "preserves composer context on promptDropped resend and keeps cancelled-background-work notes on root promptDropped resends",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(TEST_START_MS);
      const composerContext: OrchestrationMessageContext = {
        version: 1,
        records: [
          {
            version: 1,
            contextId: ComposerContextId.make("ctx-term-1"),
            label: "Terminal output",
            kind: "terminal",
            terminalId: "term-1",
            terminalLabel: "zsh",
            lineStart: 1,
            lineEnd: 3,
            text: "error: build failed",
          },
        ],
      };

      // Part 1: end-to-end promptDropped resend preserves composer context on the dispatched continuation message.
      const harness = yield* makeCrashHarness({
        name: "recovery-prompt-dropped-composer-context",
        onTurn: (turn, events) =>
          turn.runOrdinal === 1
            ? emitFailure(turn, events, {
                code: "NETWORK_ERROR",
                message: "Socket reset before request persisted.",
                promptDropped: true,
              })
            : emitCompleted(turn, events),
      });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = ThreadId.make("thread:prompt-dropped-context");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create-pd-ctx"),
          threadId,
          projectId: ProjectId.make("project:pd-ctx"),
          title: "Prompt dropped context",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: harness.cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const first = yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:m1-pd-ctx"),
          threadId,
          messageId: MessageId.make("msg:m1-pd-ctx"),
          text: "Fix the failing terminal build",
          context: composerContext,
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const run1Created = first.storedEvents.find((e) => e.event.type === "run.created");
        if (run1Created?.event.type !== "run.created") assert.fail("expected run.created");
        const run1Id = run1Created.event.payload.id;
        yield* withLiveTimeout(
          awaitCondition(orchestrator, threadId, (p) =>
            p.runs.some((r) => r.id === run1Id && r.status === "failed") ? true : undefined,
          ),
        );
        yield* advanceClockAndWake(worker, 6_000);
        yield* withLiveTimeout(
          awaitCondition(orchestrator, threadId, (p) => {
            const cont = p.runs.find((r) => r.restartContinuationOfRunId === run1Id);
            return cont?.status === "completed" ? cont : undefined;
          }),
        );
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const contMessage = projection.messages.find(
          (m) => m.id === MessageId.make(`message:restart-continuation:${run1Id}`),
        );
        assert.deepEqual(contMessage?.context, composerContext);
      }).pipe(Effect.provide(harness.layer));

      // Part 2: root promptDropped resend prepends cancelled-background-work note; chained resend does not duplicate it.
      const now = DateTime.makeUnsafe("2026-12-12T12:00:00.000Z");
      const threadId = ThreadId.make("thread:root-note-dropped");
      const providerThreadId = ProviderThreadId.make("provider-thread:root-note-dropped");
      const rootRunId = RunId.make("run:root-note-1");
      const chainedRunId = RunId.make("run:root-note-2");
      const rootAttemptId = RunAttemptId.make("attempt:root-note-1");
      const chainedAttemptId = RunAttemptId.make("attempt:root-note-2");
      const rootMsgId = MessageId.make("msg:root-note-1");
      const chainedMsgId = MessageId.make("msg:root-note-2");
      const rootNodeId = NodeId.make("node:root-note-1");
      const dispatchedCommands: Array<OrchestrationV2ServerCommand> = [];

      const runContinuation = (
        sourceRun: OrchestrationV2Run,
        sourceText: string,
        runs: ReadonlyArray<OrchestrationV2Run>,
      ) =>
        continueRestartedRun({
          threadId,
          sourceRunId: sourceRun.id,
          cause: "provider_exit",
          recovery: { kind: "network", attempt: 1, promptDropped: true },
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              ServerSettings.layerTest({ continueThreadsAfterServerUpdate: false }),
              Layer.succeed(ThreadManagementService.ThreadManagementService, {
                getThreadRecords: () =>
                  Effect.succeed({
                    thread: {
                      id: threadId,
                      projectId: ProjectId.make("project:root-note"),
                      providerInstanceId: instanceId,
                      archivedAt: null,
                      deletedAt: null,
                      settledOverride: null,
                      snoozedUntil: null,
                      lineage: { relationshipToParent: "root", parentThreadId: null },
                      forkedFrom: null,
                    },
                    messages: [
                      {
                        id: sourceRun.userMessageId,
                        threadId,
                        runId: sourceRun.id,
                        nodeId: rootNodeId,
                        role: "user" as const,
                        text: sourceText,
                        context: composerContext,
                        attachments: [],
                        streaming: false,
                        createdBy: "user" as const,
                        creationSource: "web" as const,
                        createdAt: now,
                        updatedAt: now,
                      },
                    ],
                    runs,
                    providerThreads: [
                      {
                        id: providerThreadId,
                        driver,
                        providerInstanceId: instanceId,
                      },
                    ],
                    providerTurns: [
                      {
                        id: ProviderTurnId.make(`pt:${sourceRun.id}`),
                        providerThreadId,
                        nodeId: rootNodeId,
                        runAttemptId: sourceRun.activeAttemptId,
                        nativeTurnRef: null,
                        ordinal: 1,
                        status: "failed" as const,
                        promptDropped: true as const,
                        startedAt: now,
                        completedAt: now,
                      },
                    ],
                    attempts: [],
                    runtimeRequests: [],
                    turnItems: [
                      {
                        id: TurnItemId.make(`err:${sourceRun.id}`),
                        threadId,
                        runId: sourceRun.id,
                        nodeId: rootNodeId,
                        providerThreadId,
                        providerTurnId: null,
                        nativeItemRef: null,
                        parentItemId: null,
                        ordinal: 1,
                        status: "failed" as const,
                        title: null,
                        startedAt: now,
                        completedAt: now,
                        updatedAt: now,
                        type: "error" as const,
                        failure: makeProviderFailure({
                          class: "transport_error",
                          code: "NETWORK_ERROR",
                          message: "Network reset.",
                          retryable: true,
                        }),
                      },
                    ],
                  } as never),
                dispatch: (command: OrchestrationV2ServerCommand) =>
                  Effect.sync(() => {
                    dispatchedCommands.push(command);
                    return { sequence: dispatchedCommands.length, storedEvents: [] };
                  }),
                recoverDelegatedTask: () => Effect.void,
              } as unknown as ThreadManagementService.ThreadManagementServiceShape),
            ),
          ),
        );

      const rootRun: OrchestrationV2Run = {
        id: rootRunId,
        threadId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection,
        providerThreadId,
        userMessageId: rootMsgId,
        rootNodeId,
        activeAttemptId: rootAttemptId,
        status: "failed",
        requestedAt: now,
        startedAt: now,
        completedAt: now,
        checkpointId: null,
        contextHandoffId: null,
        restartCancelledBackgroundWork: [{ kind: "shell", label: "pnpm dev", id: "bg-1" }],
      };
      yield* runContinuation(rootRun, "Run the dev server check", [rootRun]);
      assert.lengthOf(dispatchedCommands, 1);
      const firstCmd = dispatchedCommands[0]!;
      assert.equal(firstCmd.type, "message.dispatch");
      if (firstCmd.type === "message.dispatch") {
        assert.include(firstCmd.text, "Note: the network connection was interrupted");
        assert.include(firstCmd.text, "- shell: pnpm dev");
        assert.isTrue(firstCmd.text.endsWith("\n\nRun the dev server check"));
        assert.deepEqual(firstCmd.context, composerContext);
      }

      // Chained continuation resend already carries the note in its text and must not prepend it twice.
      const { restartCancelledBackgroundWork: _rootWork, ...rootRunWithoutWork } = rootRun;
      const chainedRun: OrchestrationV2Run = {
        ...rootRunWithoutWork,
        id: chainedRunId,
        ordinal: 2,
        userMessageId: chainedMsgId,
        activeAttemptId: chainedAttemptId,
        restartContinuationOfRunId: rootRunId,
      };
      const carriedText = firstCmd.type === "message.dispatch" ? firstCmd.text : "";
      yield* runContinuation(chainedRun, carriedText, [rootRun, chainedRun]);
      assert.lengthOf(dispatchedCommands, 2);
      const secondCmd = dispatchedCommands[1]!;
      assert.equal(secondCmd.type, "message.dispatch");
      if (secondCmd.type === "message.dispatch") {
        assert.equal(secondCmd.text, carriedText);
      }
    }),
);

it.effect(
  "prepareForShutdown preserves recovery metadata on unaccepted recovery continuations",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(TEST_START_MS);
      const layer = ProviderReplayHarness.layerWithRegistry(
        { name: "prepare-for-shutdown-preserves-recovery" },
        ProviderAdapterRegistry.layerFromAdapters([]),
        { runEffectWorker: false },
      );
      yield* Effect.gen(function* () {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:prepare-shutdown-recovery");
        const providerThreadId = ProviderThreadId.make("provider-thread:prepare-shutdown-recovery");
        const sessionId = ProviderSessionId.make("provider-session:prepare-shutdown-recovery");
        const run1Id = RunId.make("run:prepare-shutdown-1");
        const run2Id = RunId.make("run:prepare-shutdown-2");
        const attempt2Id = RunAttemptId.make("attempt:prepare-shutdown-2");
        const savedRecovery: EffectOutbox.OrchestrationEffectRecoveryV2 = {
          kind: "network",
          attempt: 2,
          promptDropped: true,
          progressBeforeFailure: false,
        };
        yield* outbox.enqueue([
          {
            id: `effect:crash-continuation:${run1Id}`,
            commandId: CommandId.make(`command:crash-continuation:${run1Id}`),
            threadId,
            request: {
              type: "provider-runtime.continue",
              sourceRunId: run1Id,
              cause: "provider_exit",
              recovery: savedRecovery,
            },
          },
        ]);

        const projection = {
          thread: {
            id: threadId,
            projectId: ProjectId.make("project:prepare-shutdown"),
            providerInstanceId: instanceId,
            archivedAt: null,
            deletedAt: null,
            settledOverride: null,
            snoozedUntil: null,
          },
          runs: [
            {
              id: run1Id,
              threadId,
              ordinal: 1,
              providerInstanceId: instanceId,
              modelSelection,
              providerThreadId,
              userMessageId: MessageId.make("msg:prepare-shutdown-1"),
              rootNodeId: NodeId.make("node:prepare-shutdown-1"),
              activeAttemptId: RunAttemptId.make("attempt:prepare-shutdown-1"),
              status: "failed",
              requestedAt: now,
              startedAt: now,
              completedAt: now,
              checkpointId: null,
              contextHandoffId: null,
            },
            {
              id: run2Id,
              threadId,
              ordinal: 2,
              providerInstanceId: instanceId,
              modelSelection,
              providerThreadId,
              userMessageId: MessageId.make("msg:prepare-shutdown-2"),
              rootNodeId: NodeId.make("node:prepare-shutdown-2"),
              activeAttemptId: attempt2Id,
              status: "starting",
              restartContinuationOfRunId: run1Id,
              requestedAt: now,
              startedAt: null,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          ],
          attempts: [],
          providerThreads: [
            {
              id: providerThreadId,
              appThreadId: threadId,
              ownerNodeId: null,
              driver,
              providerInstanceId: instanceId,
              providerSessionId: sessionId,
              status: "idle",
              nativeThreadRef: {
                driver,
                nativeId: "native:prepare-shutdown",
                strength: "strong",
              },
            },
          ],
          providerSessions: [
            {
              id: sessionId,
              driver,
              providerInstanceId: instanceId,
              status: "ready",
            },
          ],
          providerTurns: [],
          runtimeRequests: [],
          turnItems: [],
        } as unknown as OrchestrationV2ThreadProjection;

        const recoveryService = yield* ProviderRuntimeRecoveryService.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
              Layer.succeed(ProjectionStore.ProjectionStoreV2, {
                getRecoveryThreadIds: () => Effect.succeed([threadId]),
                getRuntimeRecoveryProjection: () => Effect.succeed(projection),
              } as unknown as ProjectionStore.ProjectionStoreV2Shape),
              Layer.succeed(IdAllocator.IdAllocatorV2, {} as never),
            ),
          ),
        );

        yield* recoveryService.prepareForShutdown;
        const prepared = yield* outbox.get(`effect:restart-continuation:${run2Id}`);
        assert.isTrue(Option.isSome(prepared));
        if (Option.isSome(prepared)) {
          assert.deepEqual(prepared.value.request, {
            type: "provider-runtime.continue",
            sourceRunId: run2Id,
            processLossCount: 0,
            recovery: savedRecovery,
          });
        }
      }).pipe(Effect.provide(layer));
    }),
);
