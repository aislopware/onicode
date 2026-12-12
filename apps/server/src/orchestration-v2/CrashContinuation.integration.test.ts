import { makeProviderFailure } from "@onicode/provider-core/server/failure";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  type OrchestrationV2Run,
} from "@onicode/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { checkpointWorkspace } from "@onicode/provider-testing/replayWorkspace";
import * as ProviderAdapter from "@onicode/provider-core/server/ProviderAdapter";

import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "test-model" };

interface ScriptedTurn {
  readonly runId: string;
  readonly text: string;
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly runOrdinal: number;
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
          const now = yield* DateTime.now;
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
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
            events: Stream.fromQueue(events),
            ensureThread: ({ threadId }) =>
              Effect.succeed({
                id: ProviderThreadId.make(`provider-thread:${threadId}`),
                driver,
                providerInstanceId: instanceId,
                providerSessionId: sessionInput.providerSessionId,
                appThreadId: threadId,
                ownerNodeId: null,
                nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
              }),
            resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
            startTurn: (turnInput) =>
              Effect.gen(function* () {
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
                  startedAt: now,
                  completedAt: null,
                };
                const scripted: ScriptedTurn = {
                  runId: turnInput.runId,
                  text: turnInput.message.text,
                  providerThreadId: turnInput.providerThread.id,
                  providerTurnId,
                  runOrdinal: turnInput.runOrdinal,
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

function awaitCondition<A>(
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  threadId: ThreadId,
  check: (projection: {
    readonly runs: ReadonlyArray<OrchestrationV2Run>;
    readonly providerTurns: ReadonlyArray<{ readonly status: string }>;
  }) => A | undefined,
) {
  return Effect.gen(function* () {
    const current = check(yield* orchestrator.getThreadProjection(threadId));
    if (current !== undefined) return current;
    return yield* orchestrator.streamDomainEvents.pipe(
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
              const now = yield* DateTime.now;
              yield* Queue.offer(events, {
                type: "provider_turn.updated",
                driver,
                providerTurn: { ...turn.providerTurn, status: "failed", completedAt: now },
              });
              yield* Queue.offer(events, {
                type: "turn.terminal",
                driver,
                providerThreadId: turn.providerThreadId,
                providerTurnId: turn.providerTurnId,
                runOrdinal: turn.runOrdinal,
                failureItemOrdinal: 1,
                status: "failed",
                failure: makeProviderFailure({
                  class: "transport_error",
                  code: "process_exited_nonzero",
                  message: "Process exited with code 1.",
                  retryable: true,
                }),
                threadDisposition: "reusable",
              });
              return;
            }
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
          }),
      });

      const metrics: Array<{ readonly name: string; readonly attributes: Record<string, string> }> =
        [];
      const sink: FeatureMetrics.SentryMetricsApi = {
        count: (name, _value, options) => {
          metrics.push({ name, attributes: options.attributes });
        },
        distribution: (name, _value, options) => {
          metrics.push({ name, attributes: options.attributes });
        },
      };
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
      }).pipe(
        Effect.provide(harness.layer),
        Effect.provideService(FeatureMetrics.FeatureMetricSink, sink),
      );
    }),
);

it.live(
  "does not redeliver a steer the CLI already ingested before crashing, and caps crash continuation at 1 while holding queued runs on a 2nd crash",
  () =>
    Effect.gen(function* () {
      const turn1Started = yield* Deferred.make<void>();
      const steerIngested = yield* Deferred.make<void>();
      const harness = yield* makeCrashHarness({
        name: "crash-continue-ingested-steer-and-cap",
        onTurn: (turn, events) =>
          Effect.gen(function* () {
            if (turn.runOrdinal === 1) {
              yield* Deferred.succeed(turn1Started, undefined);
              yield* Deferred.await(steerIngested);
              const now = yield* DateTime.now;
              yield* Queue.offer(events, {
                type: "provider_turn.updated",
                driver,
                providerTurn: { ...turn.providerTurn, status: "failed", completedAt: now },
              });
              yield* Queue.offer(events, {
                type: "turn.terminal",
                driver,
                providerThreadId: turn.providerThreadId,
                providerTurnId: turn.providerTurnId,
                runOrdinal: turn.runOrdinal,
                failureItemOrdinal: 1,
                status: "failed",
                failure: makeProviderFailure({
                  class: "transport_error",
                  code: "process_exited_nonzero",
                  message: "Process exited with code 1.",
                  retryable: true,
                }),
                threadDisposition: "reusable",
              });
              return;
            }
            // 2nd crash on the continuation run itself!
            const now = yield* DateTime.now;
            yield* Queue.offer(events, {
              type: "provider_turn.updated",
              driver,
              providerTurn: { ...turn.providerTurn, status: "failed", completedAt: now },
            });
            yield* Queue.offer(events, {
              type: "turn.terminal",
              driver,
              providerThreadId: turn.providerThreadId,
              providerTurnId: turn.providerTurnId,
              runOrdinal: turn.runOrdinal,
              failureItemOrdinal: 1,
              status: "failed",
              failure: makeProviderFailure({
                class: "transport_error",
                code: "process_killed_by_signal",
                message: "Process killed by SIGKILL.",
                retryable: true,
              }),
              threadDisposition: "reusable",
            });
          }),
        onSteer: (steerInput, events) =>
          Effect.gen(function* () {
            // Report that the provider already ingested the steer before crashing.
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

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const threadId = ThreadId.make("thread:crash-ingested-steer-cap");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create-2"),
          threadId,
          projectId: ProjectId.make("project:crash-cap"),
          title: "Crash cap test",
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
        yield* Deferred.await(turn1Started);
        yield* awaitCondition(orchestrator, threadId, (p) =>
          p.runs.some((r) => r.id === run1Id && r.status === "running") &&
          p.providerTurns.some((t) => t.status === "running")
            ? true
            : undefined,
        );

        // Queue a follow-up and send a steer that the CLI ingests before crashing.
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

        // Wait until run 1 failed, continuation run 2 failed, and the queued follow-up is held.
        yield* awaitCondition(orchestrator, threadId, (p) => {
          const second = p.runs.find((r) => r.restartContinuationOfRunId === run1Id);
          const queued = p.runs.find((r) => r.status === "queued" && r.queueHeld === true);
          return second?.status === "failed" && queued !== undefined ? p.runs : undefined;
        }).pipe(Effect.timeout("10 seconds"));
        const projection = yield* orchestrator.getThreadProjection(threadId);
        // Only 2 executed runs: original failed + 1 crash continuation that also failed.
        // No 3rd continuation run, no redelivered ingested steer, and the queued follow-up stays held.
        assert.equal(harness.startedTurns.length, 2);
        assert.equal(harness.startedTurns[0]!.text, "Initial task");
        assert.include(harness.startedTurns[1]!.text, "Continue where you left off.");
        assert.isFalse(harness.startedTurns.some((t) => t.text === "Already ingested steer"));
        const queued = projection.runs.find((r) => r.status === "queued");
        assert.isDefined(queued);
        assert.equal(queued!.queueHeld, true);
        // Verify no crash-continuation effect was enqueued for the 2nd (continuation) run.
        const secondRun = projection.runs.find((r) => r.restartContinuationOfRunId === run1Id);
        assert.isDefined(secondRun);
        assert.equal(
          (yield* outbox.get(`effect:crash-continuation:${secondRun!.id}`))._tag,
          "None",
        );
      }).pipe(Effect.provide(harness.layer));
    }),
);
