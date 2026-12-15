import { assert, describe, it } from "@effect/vitest";
import {
  type ChatAttachment,
  CommandId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@onicode/contracts";
import * as ProviderAdapter from "@onicode/provider-core/server/ProviderAdapter";
import * as Quiescence from "@onicode/shared/Quiescence";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import {
  CLAUDE_PROVIDER,
  CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL,
} from "../src/orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import * as CheckpointRollbackService from "../src/orchestration-v2/CheckpointRollbackService.ts";
import * as EffectWorker from "../src/orchestration-v2/EffectWorker.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../testkit/ProviderReplayHarness.ts";
import * as Calls from "../testkit/story/Calls.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";
import * as StubAdapter from "../testkit/story/StubAdapter.ts";

const antigravity = ProviderInstanceId.make("antigravity");
const claude = ProviderInstanceId.make("claude");
const codex = ProviderInstanceId.make("codex");

describe("Regressions: Onicode orchestration", () => {
  it.effect(
    "[PR #1103] steer.updated sets steerRead on completed and clears it on pending rollback",
    () => {
      const story = Story.make({ name: "onicode-steer-read" });
      const thread = Thread.ref("steer-read");
      return story(
        Story.runningTurn(thread, "Initial prompt"),
        Story.when(Thread.steer(thread, "Check the test file too")),
        Story.call(Provider.steerTurn, { threadId: thread }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(thread, { status: "pending" })),
        Story.projection(thread, ({ turnItems }) => {
          const steer = turnItems.findLast(
            (item) => item.type === "user_message" && item.inputIntent === "steer",
          );
          assert.equal(steer?.status, "pending");
          assert.equal(steer?.type === "user_message" ? steer.steerRead : undefined, undefined);
        }),
        Story.emit(Provider.steerUpdated(thread, { status: "completed" })),
        Story.projection(thread, ({ turnItems }) => {
          const steer = turnItems.findLast(
            (item) => item.type === "user_message" && item.inputIntent === "steer",
          );
          assert.equal(steer?.status, "completed");
          assert.equal(steer?.type === "user_message" ? steer.steerRead : undefined, true);
        }),
        // Adapter prompt rollback can transition a completed steer back to pending so it requeues.
        Story.emit(Provider.steerUpdated(thread, { status: "pending" })),
        Story.projection(thread, ({ turnItems }) => {
          const steer = turnItems.findLast(
            (item) => item.type === "user_message" && item.inputIntent === "steer",
          );
          assert.equal(steer?.status, "pending");
          assert.equal(steer?.completedAt, null);
          assert.equal(steer?.type === "user_message" ? steer.steerRead : undefined, undefined);
        }),
      );
    },
  );

  it.effect.each(["antigravity-broken", "antigravity-legacy-raw", "claude-image-error"] as const)(
    "[#1018] recovers a session poisoned by corrupted media on the next prompt: %s",
    (scenario) => {
      const isClaude = scenario === "claude-image-error";
      const story = isClaude
        ? Story.make({
            name: `onicode-corrupted-media-${scenario}`,
            defaultModel: { instanceId: claude, model: "claude-opus-5-5" },
            providers: { claude: { driver: "claudeAgent" } },
          })
        : Story.make({
            name: `onicode-corrupted-media-${scenario}`,
            defaultModel: { instanceId: antigravity, model: "gemini-4-neon" },
            providers: { antigravity: { driver: "antigravity" } },
          });
      const provider =
        "claude" in story.providers ? story.providers.claude : story.providers.antigravity;
      const thread = Thread.ref(`corrupted-media-${scenario}`);
      const badAttachment: ChatAttachment = {
        type: "image",
        id: "corrupted-test-img-1" as ChatAttachment["id"],
        name: "bad.png",
        mimeType: "image/png",
        sizeBytes: 42,
      };
      const failure =
        scenario === "antigravity-legacy-raw"
          ? {
              code: "INVALID_ARGUMENT",
              message:
                "Unable to process input: the file or media data is empty, corrupted, or malformed.",
              threadDisposition: "reusable" as const,
            }
          : isClaude
            ? {
                code: "image_error",
                message: "Claude rejected an image in this session.",
                threadDisposition: "broken" as const,
              }
            : {
                code: "CORRUPTED_MEDIA",
                message: "Unable to process input image",
                threadDisposition: "broken" as const,
              };
      let recoveredNativeId: string | null | undefined;
      return story(
        Story.when(Thread.create(thread)),
        Story.when(Thread.send(thread, "Reply BASELINE_OK; keep constraint alpha")),
        Story.turnStarts(thread, "Reply BASELINE_OK; keep constraint alpha", { provider }),
        Story.emit(Provider.assistantMessage(thread, "BASELINE_OK")),
        Story.emit(Provider.turnCompleted(thread)),

        // Attach an image on the failing run so enrichment rewrites the error and preserves canonical code.
        Story.when(Thread.send(thread, "Inspect bad image", { attachments: [badAttachment] })),
        Story.turnStarts(thread, "Inspect bad image", { provider }),
        Story.emit(Provider.turnFailed(thread, failure)),
        Story.runs(thread, ["completed", "failed"]),
        Story.projection(thread, ({ providerThreads, turnItems }) => {
          assert.equal(
            providerThreads[0]?.status,
            scenario === "antigravity-legacy-raw" ? "idle" : "error",
          );
          const error = turnItems.findLast((item) => item.type === "error");
          assert.equal(error?.failure?.code, isClaude ? "image_error" : "CORRUPTED_MEDIA");
        }),

        Story.when(Thread.send(thread, "Continue without the broken image")),
        Story.turnStarts(thread, /BASELINE_OK[\s\S]*Continue without the broken image/, {
          provider,
        }),
        Story.emit(Provider.assistantMessage(thread, "RECOVERED_OK")),
        Story.emit(Provider.turnCompleted(thread)),
        Story.projection(thread, ({ providerThreads, runs }) => {
          assert.equal(runs[2]?.status, "completed");
          recoveredNativeId = providerThreads[0]?.nativeThreadRef?.nativeId;
          assert.include(recoveredNativeId ?? "", ":fresh:");
        }),

        // Follow-up stays on the recovered fresh native session rather than opening another one.
        Story.when(Thread.send(thread, "One more question")),
        Story.turnStarts(thread, "One more question", { provider }),
        Story.emit(Provider.turnCompleted(thread)),
        Story.projection(thread, ({ providerThreads, runs }) => {
          assert.equal(runs[3]?.status, "completed");
          assert.equal(providerThreads[0]?.nativeThreadRef?.nativeId, recoveredNativeId);
        }),
      );
    },
  );

  it.effect.each([true, false])(
    "[#968] Antigravity respects negotiated native fork capability (canForkThread = %s)",
    (canForkThread) => {
      const story = Story.make({
        name: `onicode-antigravity-fork-${String(canForkThread)}`,
        defaultModel: { instanceId: antigravity, model: "gemini-4-neon" },
        providers: {
          antigravity: {
            driver: "antigravity",
            capabilities: { threads: { canForkThread } },
          },
        },
      });
      const parent = Thread.ref("agy-fork-parent");
      const child = Thread.ref("agy-fork-child");
      return story(
        Story.when(Thread.create(parent)),
        Story.when(Thread.send(parent, "Parent request")),
        Story.turnStarts(parent, "Parent request", { provider: story.providers.antigravity }),
        Story.emit(Provider.assistantMessage(parent, "PARENT_CONTEXT_REPLY")),
        Story.emit(Provider.turnCompleted(parent)),

        Story.when(Thread.fork(parent, child)),
        Story.when(Thread.send(child, "Child follow-up")),
        canForkThread
          ? [
              Story.call(story.providers.antigravity.forkThread, { threadId: child }),
              Story.succeed(story.providers.antigravity.forkThread),
              ...Story.turnStarts(child, "Child follow-up", {
                provider: story.providers.antigravity,
              }),
            ]
          : Story.turnStarts(child, /PARENT_CONTEXT_REPLY[\s\S]*Child follow-up/, {
              provider: story.providers.antigravity,
            }),
        Story.projection(child, ({ contextTransfers }) => {
          assert.equal(
            contextTransfers[0]?.resolution?.strategy,
            canForkThread ? "native_fork" : "portable_context",
          );
        }),
      );
    },
  );

  it.effect.each(["preparing", "starting"] as const)(
    "[PR #1095] refuses checkpoint rollback while a run is %s with zero side effects",
    (activeStatus) =>
      Effect.gen(function* () {
        const quiescence = Quiescence.makeController();
        const calls = Calls.make(quiescence.tracker);
        const turns = new Map<ThreadId, StubAdapter.StubTurn>();
        const adapter = StubAdapter.make({
          key: "codex",
          config: { driver: "codex", scriptResumeThread: true },
          calls,
          turns,
        });
        const layerDatabase = SqlitePersistence.layerMemory;
        const runtime = yield* Layer.build(
          Layer.merge(
            layerDatabase,
            ProviderReplayHarness.layerWithRegistry(
              { name: `onicode-rollback-while-${activeStatus}` },
              ProviderAdapterRegistry.layerFromAdapters([adapter]),
              {
                databaseLayer: layerDatabase,
                runEffectWorker: false,
                settings: {
                  providerInstances: { [codex]: { driver: "codex", enabled: true } },
                },
              },
            ),
          ).pipe(Layer.provide(Layer.succeed(Quiescence.Quiescence, quiescence.tracker))),
        );
        const orchestrator = Context.get(runtime, Orchestrator.OrchestratorV2);
        const worker = Context.get(runtime, EffectWorker.OrchestrationEffectWorkerV2);
        const eventSink = Context.get(runtime, EventSink.EventSinkV2);
        const rollback = Context.get(
          runtime,
          CheckpointRollbackService.CheckpointRollbackServiceV2,
        );
        const threadId = ThreadId.make(`thread:rollback-${activeStatus}`);
        const modelSelection = { instanceId: codex, model: "gpt-5.4" };

        const runWorkerOnce = Effect.gen(function* () {
          const handoff = quiescence.tracker.enqueue();
          const fiber = yield* quiescence.tracker
            .busy(Effect.sync(handoff).pipe(Effect.andThen(worker.runOnce())))
            .pipe(
              Effect.provideService(Quiescence.Quiescence, quiescence.tracker),
              Effect.ensuring(Effect.sync(handoff)),
              Effect.forkScoped,
            );
          yield* quiescence.awaitIdle;
          return fiber;
        });

        const drain = Effect.gen(function* () {
          for (let i = 0; i < 32; i += 1) {
            const ran = yield* worker
              .runOnce()
              .pipe(Effect.provideService(Quiescence.Quiescence, quiescence.tracker));
            if (!ran) break;
          }
        });

        const awaitEvent = (
          afterSequence: number,
          predicate: (event: OrchestrationV2DomainEvent) => boolean,
        ) =>
          eventSink.stream({ threadId, afterSequence }).pipe(
            Stream.filter(({ event }) => predicate(event)),
            Stream.take(1),
            Stream.runDrain,
          );

        const runCompletedTurn = Effect.fn("rollbackActive.runCompletedTurn")(function* (
          ordinal: number,
          text: string,
        ) {
          const seqBefore = yield* eventSink.latestSequence({ threadId });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`send-${ordinal}:${activeStatus}`),
            threadId,
            messageId: MessageId.make(`msg-${ordinal}:${activeStatus}`),
            text,
            attachments: [],
            modelSelection,
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          const startFiber = yield* runWorkerOnce;
          yield* calls.check(Provider.startTurn, { threadId });
          yield* calls.answer(Provider.startTurn, () => Exit.succeed(undefined));
          yield* Fiber.join(startFiber);

          const turn = turns.get(threadId)!;
          const turnNow = yield* DateTime.now;
          const completedWait = yield* awaitEvent(
            seqBefore,
            (event) =>
              event.type === "run.updated" &&
              event.payload.ordinal === ordinal &&
              event.payload.status === "completed",
          ).pipe(Effect.forkScoped);
          yield* Queue.offerAll(turn.session, [
            {
              type: "provider_turn.updated",
              driver: turn.driver,
              providerTurn: {
                id: turn.providerTurnId,
                providerThreadId: turn.providerThreadId,
                nodeId: turn.rootNodeId,
                runAttemptId: turn.attemptId,
                nativeTurnRef: null,
                ordinal: turn.ordinal,
                status: "running",
                startedAt: turnNow,
                completedAt: null,
              },
            },
            {
              type: "turn.terminal",
              driver: turn.driver,
              providerThreadId: turn.providerThreadId,
              providerTurnId: turn.providerTurnId,
              runOrdinal: ordinal,
              status: "completed",
              failure: null,
              threadDisposition: "reusable",
            },
          ]);
          yield* Fiber.join(completedWait);
          yield* drain;
        });

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:${activeStatus}`),
          threadId,
          projectId: ProjectId.make("project:rollback-active"),
          title: "Rollback while active",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });

        // Complete runs 1 and 2 so rolling back to checkpoint 1 has a real non-empty runsToRollback.
        yield* runCompletedTurn(1, "Turn one");
        yield* runCompletedTurn(2, "Turn two");

        // Dispatch run 3 (lands in "starting", and for "preparing" update its status directly).
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`send-3:${activeStatus}`),
          threadId,
          messageId: MessageId.make(`msg-3:${activeStatus}`),
          text: "Turn three",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const before = yield* orchestrator.getThreadProjection(threadId);
        const checkpoint1 = before.checkpoints.find((c) => c.ordinalWithinScope === 1)!;
        const providerThread = before.providerThreads[0]!;
        const run3 = before.runs[2]!;
        assert.equal(checkpoint1.status, "ready");
        assert.isNotNull(providerThread.providerSessionId);
        assert.equal(providerThread.id, before.thread.activeProviderThreadId);
        assert.equal(run3.status, "starting");

        if (activeStatus === "preparing") {
          yield* eventSink.write({
            events: [
              {
                id: EventId.make(`event:rollback-preparing:${threadId}`),
                type: "run.updated",
                threadId,
                runId: run3.id,
                occurredAt: yield* DateTime.now,
                payload: { ...run3, status: "preparing" },
              },
            ],
          });
        }

        const seqBeforeRollback = yield* eventSink.latestSequence({ threadId });
        const error = yield* Effect.flip(
          rollback.execute({
            threadId,
            providerThreadId: providerThread.id,
            checkpointId: checkpoint1.id,
            scopeId: checkpoint1.scopeId,
            restoreFiles: false,
          }),
        );

        assert.equal(error._tag, "CheckpointRollbackExecutionError");
        if (error._tag === "CheckpointRollbackExecutionError") {
          assert.equal(error.reason, "rollback-target-invalid");
        }
        // Zero rollback/restore side effects: no provider call, no events written, state untouched.
        assert.isEmpty(calls.pending());
        assert.equal(yield* eventSink.latestSequence({ threadId }), seqBeforeRollback);
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          after.runs.map((r) => r.status),
          ["completed", "completed", activeStatus],
        );
        assert.equal(after.checkpoints.find((c) => c.id === checkpoint1.id)?.status, "ready");

        // Positive control: once run 3 completes, the exact same rollback target executes cleanly.
        if (activeStatus === "starting") {
          const seqBeforeRun3 = yield* eventSink.latestSequence({ threadId });
          const start3Fiber = yield* runWorkerOnce;
          yield* calls.check(Provider.startTurn, { threadId });
          yield* calls.answer(Provider.startTurn, () => Exit.succeed(undefined));
          yield* Fiber.join(start3Fiber);
          const turn3 = turns.get(threadId)!;
          const turn3Now = yield* DateTime.now;
          const run3Done = yield* awaitEvent(
            seqBeforeRun3,
            (event) =>
              event.type === "run.updated" &&
              event.payload.ordinal === 3 &&
              event.payload.status === "completed",
          ).pipe(Effect.forkScoped);
          yield* Queue.offerAll(turn3.session, [
            {
              type: "provider_turn.updated",
              driver: turn3.driver,
              providerTurn: {
                id: turn3.providerTurnId,
                providerThreadId: turn3.providerThreadId,
                nodeId: turn3.rootNodeId,
                runAttemptId: turn3.attemptId,
                nativeTurnRef: null,
                ordinal: turn3.ordinal,
                status: "running",
                startedAt: turn3Now,
                completedAt: null,
              },
            },
            {
              type: "turn.terminal",
              driver: turn3.driver,
              providerThreadId: turn3.providerThreadId,
              providerTurnId: turn3.providerTurnId,
              runOrdinal: 3,
              status: "completed",
              failure: null,
              threadDisposition: "reusable",
            },
          ]);
          yield* Fiber.join(run3Done);
          yield* drain;
          const completed = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(
            completed.runs.map((r) => r.status),
            ["completed", "completed", "completed"],
          );

          const rollbackHandoff = quiescence.tracker.enqueue();
          const rollbackFiber = yield* quiescence.tracker
            .busy(
              Effect.sync(rollbackHandoff).pipe(
                Effect.andThen(
                  rollback.execute({
                    threadId,
                    providerThreadId: providerThread.id,
                    checkpointId: checkpoint1.id,
                    scopeId: checkpoint1.scopeId,
                    restoreFiles: false,
                  }),
                ),
              ),
            )
            .pipe(
              Effect.provideService(Quiescence.Quiescence, quiescence.tracker),
              Effect.ensuring(Effect.sync(rollbackHandoff)),
              Effect.forkScoped,
            );
          yield* quiescence.awaitIdle;
          yield* calls.check(Provider.rollbackThread, { threadId });
          yield* calls.answer(Provider.rollbackThread, () => Exit.succeed(undefined));
          yield* Fiber.join(rollbackFiber);
          const rewound = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(
            rewound.runs.map((r) => r.status),
            ["completed", "rolled_back", "rolled_back"],
          );
        }
      }).pipe(Effect.scoped),
  );

  it.effect(
    "[PR #1113] accepts read delegated steer from negotiated session capabilities and wakes sibling",
    () => {
      const story = Story.make({
        name: "onicode-delegated-negotiated-read",
        defaultModel: { instanceId: antigravity, model: "gemini-4-neon" },
        providers: {
          antigravity: {
            driver: "antigravity",
            capabilities: { turns: { supportsActiveSteering: true } },
            sessionCapabilities: {
              turns: { supportsActiveSteering: true, activeSteeringConfirmsRead: true },
            },
          },
        },
      });
      const parent = Thread.ref("agy-read-parent");
      const first = Thread.ref("agy-read-first");
      const second = Thread.ref("agy-read-second");
      return story(
        Story.when(Thread.create(parent)),
        Story.when(Thread.send(parent, "Spawn two delegated reviews")),
        Story.turnStarts(parent, "Spawn two delegated reviews", {
          provider: story.providers.antigravity,
        }),
        Story.when(Thread.delegate(parent, "review one", { as: first, completionWake: "always" })),
        Story.turnStarts(first, /review one/, { provider: story.providers.antigravity }),
        Story.when(Thread.delegate(parent, "review two", { as: second, completionWake: "always" })),
        Story.turnStarts(second, /review two/, { provider: story.providers.antigravity }),

        // First child finishes while parent is running -> steered with awaitsRead: true.
        // Negotiated activeSteeringConfirmsRead creates the notification item in "pending".
        Story.emit(Provider.assistantMessage(first, "FIRST_REVIEW_OK")),
        Story.emit(Provider.turnCompleted(first)),
        Story.call(story.providers.antigravity.steerTurn, { threadId: parent }),
        Story.succeed(story.providers.antigravity.steerTurn),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.completionDelivery?.state, "claimed");
          assert.isNotNull(p.runs[0]?.delegatedCompletion?.delivery ?? null);
          assert.equal(
            p.turnItems.findLast((item) => item.type === "notification")?.status,
            "pending",
          );
        }),

        // Provider confirms the steer was read -> acceptReadResults uses negotiated session
        // capabilities even when static adapter capabilities omit activeSteeringConfirmsRead.
        Story.emit(Provider.steerUpdated(parent, { status: "completed", notification: true })),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.completionDelivery?.state, "delivered");
          assert.isNull(p.runs[0]?.delegatedCompletion?.delivery ?? null);
        }),

        // Parent ends turn 1, then second child finishes -> wakes parent cleanly.
        Story.emit(Provider.turnCompleted(parent)),
        Story.emit(Provider.assistantMessage(second, "SECOND_REVIEW_OK")),
        Story.emit(Provider.turnCompleted(second)),
        Story.turnStarts(parent, /SECOND_REVIEW_OK/, { provider: story.providers.antigravity }),
        Story.emit(Provider.turnCompleted(parent)),
        Story.runs(parent, ["completed", "completed"]),
      );
    },
  );

  it.effect(
    "[#1046] waits up to 5s for restart interrupt confirmation while normal stop stays bounded at 2s",
    () => {
      const story = Story.make({ name: "onicode-restart-5s-interrupt-wait" });
      const restartThread = Thread.ref("restart-5s-wait");
      const restartTimeoutThread = Thread.ref("restart-5s-timeout");
      const stopThread = Thread.ref("stop-2s-wait");
      return story(
        // Restart path waits past 2s (up to 5s) for provider interrupt confirmation.
        Story.runningTurn(restartThread, "first"),
        Story.when(Thread.restart(restartThread, "second")),
        Story.call(Provider.interruptTurn, { threadId: restartThread }),
        Story.succeed(Provider.interruptTurn),
        Story.advance("4 seconds"),
        Story.emit(Provider.turnInterrupted(restartThread)),
        Story.turnStarts(restartThread, "second"),
        Story.emit(Provider.turnCompleted(restartThread)),
        Story.runs(restartThread, ["completed"]),

        // Restart path times out at 5s when turn.terminal never arrives and retries via the outbox.
        Story.runningTurn(restartTimeoutThread, "stuck"),
        Story.when(Thread.restart(restartTimeoutThread, "replacement")),
        Story.call(Provider.interruptTurn, { threadId: restartTimeoutThread }),
        Story.succeed(Provider.interruptTurn),
        Story.advance("5100 millis"),
        Story.call(Provider.interruptTurn, { threadId: restartTimeoutThread }),
        Story.succeed(Provider.interruptTurn),
        Story.emit(Provider.turnInterrupted(restartTimeoutThread)),
        Story.turnStarts(restartTimeoutThread, "replacement"),
        Story.emit(Provider.turnCompleted(restartTimeoutThread)),
        Story.runs(restartTimeoutThread, ["completed"]),

        // Normal stop path stays bounded at 2s even when the provider never sends turn.terminal.
        Story.runningTurn(stopThread, "long work"),
        Story.when(Thread.stop(stopThread)),
        Story.call(Provider.interruptTurn, { threadId: stopThread }),
        Story.succeed(Provider.interruptTurn),
        Story.advance("1999 millis"),
        Story.runs(stopThread, ["running"]),
        Story.advance("1 millis"),
        Story.runs(stopThread, ["interrupted"]),
      );
    },
  );

  it.effect(
    "[PR #1113] reconciles an emptied steered delivery after its in-flight steer settles past turn end",
    () => {
      const story = Story.make({
        name: "onicode-delegated-emptied-late-steer",
        defaultModel: { instanceId: antigravity, model: "gemini-4-neon" },
        providers: {
          antigravity: {
            driver: "antigravity",
            capabilities: {
              turns: { supportsActiveSteering: true, activeSteeringConfirmsRead: true },
            },
          },
        },
      });
      const parent = Thread.ref("late-steer-parent");
      const first = Thread.ref("late-steer-first");
      const second = Thread.ref("late-steer-second");
      return story(
        Story.when(Thread.create(parent)),
        Story.when(Thread.send(parent, "Delegate two tasks")),
        Story.turnStarts(parent, "Delegate two tasks", { provider: story.providers.antigravity }),
        Story.when(Thread.delegate(parent, "task one", { as: first, completionWake: "always" })),
        Story.turnStarts(first, /task one/, { provider: story.providers.antigravity }),
        Story.when(Thread.delegate(parent, "task two", { as: second, completionWake: "always" })),
        Story.turnStarts(second, /task two/, { provider: story.providers.antigravity }),

        // First child finishes -> steerTurn starts and stays in flight at the provider boundary.
        Story.emit(Provider.assistantMessage(first, "TASK_ONE_DONE")),
        Story.emit(Provider.turnCompleted(first)),
        Story.call(story.providers.antigravity.steerTurn, { threadId: parent }),

        // Parent acknowledges first child while steerTurn is in flight, emptying delivery.taskIds.
        Story.when(Thread.acknowledgeDelegated(parent, first)),
        Story.emit(Provider.assistantMessage(second, "TASK_TWO_DONE")),
        Story.emit(Provider.turnCompleted(second)),
        Story.projection(parent, (p) => {
          assert.deepEqual(p.runs[0]?.delegatedCompletion?.delivery?.taskIds, []);
          assert.equal(p.subagents[1]?.completionDelivery?.state, "pending");
        }),

        // Host turn ends while the steer effect is still in flight, then the steer finishes.
        Story.emit(Provider.turnCompleted(parent)),
        Story.succeed(story.providers.antigravity.steerTurn),

        // Settling the steer reconciles the emptied delivery and wakes parent with task two.
        Story.turnStarts(parent, /TASK_TWO_DONE/, { provider: story.providers.antigravity }),
        Story.emit(Provider.turnCompleted(parent)),
        Story.runs(parent, ["completed", "completed"]),
      );
    },
  );

  it.effect(
    "[PR #1113] holds sibling wake behind provider-failure hold when emptied steered delivery settles on a failed host",
    () => {
      const story = Story.make({
        name: "onicode-delegated-failed-host-hold",
        defaultModel: { instanceId: antigravity, model: "gemini-4-neon" },
        providers: {
          antigravity: {
            driver: "antigravity",
            capabilities: {
              turns: { supportsActiveSteering: true, activeSteeringConfirmsRead: true },
            },
          },
        },
      });
      const parent = Thread.ref("failed-host-parent");
      const first = Thread.ref("failed-host-first");
      const second = Thread.ref("failed-host-second");
      return story(
        Story.when(Thread.create(parent)),
        Story.when(Thread.send(parent, "Delegate two tasks")),
        Story.turnStarts(parent, "Delegate two tasks", { provider: story.providers.antigravity }),
        Story.when(Thread.delegate(parent, "task one", { as: first, completionWake: "always" })),
        Story.turnStarts(first, /task one/, { provider: story.providers.antigravity }),
        Story.when(Thread.delegate(parent, "task two", { as: second, completionWake: "always" })),
        Story.turnStarts(second, /task two/, { provider: story.providers.antigravity }),

        Story.emit(Provider.assistantMessage(first, "FIRST_DONE")),
        Story.emit(Provider.turnCompleted(first)),
        Story.call(story.providers.antigravity.steerTurn, { threadId: parent }),
        Story.succeed(story.providers.antigravity.steerTurn),
        Story.when(Thread.acknowledgeDelegated(parent, first)),
        Story.emit(Provider.assistantMessage(second, "SECOND_DONE")),
        Story.emit(Provider.turnCompleted(second)),

        // Host fails -> emptied delivery releases and queues sibling wake held behind the failure.
        Story.emit(Provider.turnFailed(parent, { message: "provider error" })),
        Story.runs(parent, ["failed", "queued:held"]),
        Story.projection(parent, (p) => {
          assert.equal(p.runs[0]?.delegatedCompletion?.delivery?.reopenedFromRunId, p.runs[0]?.id);
          assert.equal(p.subagents[1]?.completionDelivery?.state, "claimed");
        }),
      );
    },
  );

  it.effect(
    "[PR #1113] Stop suppresses sibling wake for an emptied steered delivery and stays silent across restart",
    () => {
      const story = Story.make({
        name: "onicode-delegated-stop-stays-silent",
        continueThreadsAfterServerUpdate: false,
        defaultModel: { instanceId: antigravity, model: "gemini-4-neon" },
        providers: {
          antigravity: {
            driver: "antigravity",
            capabilities: {
              turns: { supportsActiveSteering: true, activeSteeringConfirmsRead: true },
            },
          },
        },
      });
      const parent = Thread.ref("stop-silent-parent");
      const first = Thread.ref("stop-silent-first");
      const second = Thread.ref("stop-silent-second");
      return story(
        Story.when(Thread.create(parent)),
        Story.when(Thread.send(parent, "Delegate two tasks")),
        Story.turnStarts(parent, "Delegate two tasks", { provider: story.providers.antigravity }),
        Story.when(Thread.delegate(parent, "task one", { as: first, completionWake: "always" })),
        Story.turnStarts(first, /task one/, { provider: story.providers.antigravity }),
        Story.when(Thread.delegate(parent, "task two", { as: second, completionWake: "always" })),
        Story.turnStarts(second, /task two/, { provider: story.providers.antigravity }),
        Story.emit(Provider.turnCompleted(parent)),

        // User starts run 2 while both delegated children are still running.
        Story.when(Thread.send(parent, "Work on something else")),
        Story.turnStarts(parent, "Work on something else", {
          provider: story.providers.antigravity,
        }),
        Story.emit(Provider.assistantMessage(first, "FIRST_DONE")),
        Story.emit(Provider.turnCompleted(first)),
        Story.call(story.providers.antigravity.steerTurn, { threadId: parent }),
        Story.succeed(story.providers.antigravity.steerTurn),
        Story.when(Thread.acknowledgeDelegated(parent, first)),
        Story.emit(Provider.assistantMessage(second, "SECOND_DONE")),
        Story.emit(Provider.turnCompleted(second)),

        // User interrupts host run 2 -> cohort stays open with child 2 pending, delivery clears without waking.
        Story.when(Thread.interrupt(parent)),
        Story.turnInterrupts(parent, { provider: story.providers.antigravity }),
        Story.runs(parent, ["completed", "interrupted"]),
        Story.projection(parent, (p) => {
          assert.equal(p.runs[0]?.delegatedCompletion?.disposition, "open");
          assert.isNull(p.runs[0]?.delegatedCompletion?.delivery ?? null);
          assert.equal(p.subagents[1]?.completionDelivery?.state, "pending");
        }),

        // Restart recovery also respects the Stop on run 2 and starts no wake.
        Story.reconcile("startup"),
        Story.runs(parent, ["completed", "interrupted"]),
      );
    },
  );

  it.effect(
    "[#51994] retires and does not re-offer a delegated wake whose late acceptance arrives after Stop",
    () => {
      const story = Story.make({ name: "onicode-stop-drops-late-delegated-accept" });
      const parent = Thread.ref("late-accept-parent");
      const child = Thread.ref("late-accept-child");
      return story(
        Story.runningTurn(parent, "spawn worker"),
        Story.when(
          Thread.delegate(parent, "background check", { as: child, completionWake: "always" }),
        ),
        Story.turnStarts(child, /background check/),
        Story.emit(Provider.turnCompleted(parent)),

        // User starts turn 2 on parent while child is still working.
        Story.when(Thread.send(parent, "user turn")),
        Story.turnStarts(parent, "user turn"),

        // Child completes -> wake steers into turn 2; hold steerTurn in flight.
        Story.emit(Provider.assistantMessage(child, "WORKER_DONE")),
        Story.emit(Provider.turnCompleted(child)),
        Story.call(Provider.steerTurn, { threadId: parent }),

        // Provider drops the steer, and Stop interrupts turn 2 before steerTurn returns.
        Story.emit(Provider.steerUpdated(parent, { status: "cancelled", notification: true })),
        Story.when(Thread.stop(parent)),
        Story.turnInterrupts(parent),

        // In-flight steer returns late -> must retire cleanly without re-offering a new run.
        Story.succeed(Provider.steerTurn),
        Story.runs(parent, ["completed", "interrupted"]),
        Story.projection(parent, (p) => {
          assert.isDefined(p.runs[0]?.delegatedCompletion);
          assert.isNull(p.runs[0]!.delegatedCompletion!.delivery);
          assert.equal(p.subagents[0]?.completionDelivery?.state, "disposed");
        }),
      );
    },
  );

  it.effect(
    "[PR #1113] startup recovery wakes parent for a pending sibling after an emptied steered host restarts",
    () => {
      const story = Story.make({
        name: "onicode-delegated-restart-recovers-sibling",
        continueThreadsAfterServerUpdate: false,
        defaultModel: { instanceId: antigravity, model: "gemini-4-neon" },
        providers: {
          antigravity: {
            driver: "antigravity",
            capabilities: {
              turns: { supportsActiveSteering: true, activeSteeringConfirmsRead: true },
            },
          },
        },
      });
      const parent = Thread.ref("restart-sibling-parent");
      const first = Thread.ref("restart-sibling-first");
      const second = Thread.ref("restart-sibling-second");
      return story(
        Story.when(Thread.create(parent)),
        Story.when(Thread.send(parent, "Delegate two tasks")),
        Story.turnStarts(parent, "Delegate two tasks", { provider: story.providers.antigravity }),
        Story.when(Thread.delegate(parent, "task one", { as: first, completionWake: "always" })),
        Story.turnStarts(first, /task one/, { provider: story.providers.antigravity }),
        Story.when(Thread.delegate(parent, "task two", { as: second, completionWake: "always" })),
        Story.turnStarts(second, /task two/, { provider: story.providers.antigravity }),

        Story.emit(Provider.assistantMessage(first, "FIRST_DONE")),
        Story.emit(Provider.turnCompleted(first)),
        Story.call(story.providers.antigravity.steerTurn, { threadId: parent }),
        Story.succeed(story.providers.antigravity.steerTurn),
        Story.when(Thread.acknowledgeDelegated(parent, first)),
        Story.emit(Provider.assistantMessage(second, "SECOND_DONE")),
        Story.emit(Provider.turnCompleted(second)),

        // Server restarts while parent is mid-turn -> startup cancels turn 1 and wakes parent with task two.
        Story.reconcile("startup"),
        Story.turnStarts(parent, /SECOND_DONE/, { provider: story.providers.antigravity }),
        Story.emit(Provider.turnCompleted(parent)),
        Story.runs(parent, ["cancelled", "completed"]),
      );
    },
  );

  it.effect(
    "[#52020] keeps a requeued task-question notification steer ahead of a later-queued user message",
    () => {
      const story = Story.make({
        name: "onicode-requeued-question-ahead-of-user",
        providers: {
          codex: {
            capabilities: {
              turns: { supportsActiveSteering: true, activeSteeringConfirmsRead: true },
            },
          },
        },
      });
      const thread = Thread.ref("requeued-question-order");
      return story(
        Story.runningTurn(thread, "first"),

        // T+1s: task-question notification steers into first run (stays unread/pending).
        Story.advance("1 second"),
        Story.when(
          Thread.queue(thread, "Delegated task needs input", {
            createdBy: "agent",
            creationSource: "server",
            notification: {
              source: { kind: "delegated_task", taskIds: [NodeId.make("task:question")] },
              outcome: "updated",
              summary: "Delegated task asked a question",
            },
          }),
        ),
        Story.call(Provider.steerTurn, { threadId: thread, text: /Delegated task needs input/ }),
        Story.succeed(Provider.steerTurn),
        Story.projection(thread, (p) => {
          assert.equal(
            p.turnItems.findLast((item) => item.type === "notification")?.status,
            "pending",
          );
        }),

        // T+2s: user queues a regular message after the notification steer.
        Story.advance("1 second"),
        Story.when(Thread.queue(thread, "later user message")),

        // T+3s: first run completes without reading the notification steer.
        Story.advance("1 second"),
        Story.emit(Provider.turnCompleted(thread)),

        // Requeued notification steer must run ahead of the later-queued user message.
        Story.turnStarts(thread, /Delegated task needs input/),
        Story.emit(Provider.turnCompleted(thread)),
        Story.turnStarts(thread, "later user message"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.runs(thread, ["completed", "completed", "completed"]),
      );
    },
  );

  it.effect(
    "preserves handoff context across a Claude pre-prompt protocol failure (query ended before turn)",
    () => {
      const codexModel = { instanceId: codex, model: "gpt-5.4" };
      const claudeModel = { instanceId: claude, model: "claude-opus-5-5" };
      const story = Story.make({
        name: "onicode-claude-pre-prompt-failure",
        defaultModel: codexModel,
        providers: {
          codex: { driver: "codex" },
          claude: { driver: "claudeAgent" },
        },
      });
      const { codex: codexOps, claude: claudeOps } = story.providers;
      const thread = Thread.ref("claude-pre-prompt");
      return story(
        Story.runningTurn(thread, "analyze issue"),
        Story.emit(Provider.assistantMessage(thread, "CLAUDE_HANDOFF_MARKER")),
        Story.emit(Provider.turnCompleted(thread)),

        Story.when(Thread.switchProvider(thread, claudeModel)),
        Story.when(Thread.send(thread, "apply fix")),
        Story.call(codexOps.unloadThread, { threadId: thread }),
        Story.succeed(codexOps.unloadThread),

        // Claude query exits before accepting the prompt (protocol error classified as refusedBeforePrompt).
        Story.call(claudeOps.startTurn, {
          threadId: thread,
          text: /CLAUDE_HANDOFF_MARKER[\s\S]*apply fix/,
        }),
        Story.fail(
          claudeOps.startTurn,
          Provider.startError(
            new ProviderAdapter.ProviderAdapterProtocolError({
              driver: CLAUDE_PROVIDER,
              detail: CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL,
            }),
          ),
        ),
        Story.runs(thread, ["completed", "failed"]),

        // Next Claude turn still carries the Codex handoff context.
        Story.when(Thread.send(thread, "retry fix")),
        Story.turnStarts(thread, /CLAUDE_HANDOFF_MARKER[\s\S]*retry fix/, { provider: claudeOps }),
        Story.emit(Provider.turnCompleted(thread)),
        Story.runs(thread, ["completed", "failed", "completed"]),
      );
    },
  );

  it.effect(
    "[PR #1091] native context estimate excludes rolled-back runs on the same native thread",
    () => {
      const story = Story.make({ name: "onicode-native-context-excludes-rollback" });
      const thread = Thread.ref("native-context-rollback");
      return story(
        Story.runningTurn(thread, "Kept request 1"),
        Story.emit(Provider.assistantMessage(thread, "Kept reply 1")),
        Story.emit(Provider.turnCompleted(thread)),

        // Run 2 carries >100k estimated tokens, which would exhaust the 128k default context window if counted.
        Story.when(Thread.send(thread, "Huge turn 2")),
        Story.turnStarts(thread, "Huge turn 2"),
        Story.emit(Provider.assistantMessage(thread, `Rolled back ${"x".repeat(420_000)}`)),
        Story.emit(Provider.turnCompleted(thread)),

        // Roll back run 2 on the same native thread.
        Story.when(Thread.rollback(thread, 1, { restoreFiles: false })),
        Story.call(Provider.rollbackThread, { threadId: thread }),
        Story.succeed(Provider.rollbackThread),
        Story.runs(thread, ["completed", "rolled_back"]),

        // Run 3 fails before delivery so run 4 must prepare a retry handoff for "Missed request 3".
        Story.when(Thread.send(thread, "Missed request 3")),
        Story.call(Provider.startTurn, { threadId: thread, text: "Missed request 3" }),
        Story.fail(
          Provider.startTurn,
          Provider.startError("temporary outage", { refusedBeforePrompt: true }),
        ),
        Story.runs(thread, ["completed", "rolled_back", "failed"]),

        // Run 4 must include "Missed request 3" with zero omitted items because run 2 is excluded from estimate.
        Story.when(Thread.send(thread, "Continue")),
        Story.turnStarts(thread, /Missed request 3[\s\S]*Continue/),
        Story.emit(Provider.turnCompleted(thread)),
        Story.projection(thread, ({ contextHandoffs }) => {
          const retry = contextHandoffs.at(-1);
          assert.isDefined(retry);
          assert.isNotEmpty(retry.delivery?.itemIds ?? []);
          assert.deepEqual(retry.delivery?.omittedItemIds, []);
        }),
      );
    },
  );

  it.effect("a native fork whose request went unanswered fails rather than forks again", () => {
    const story = Story.make({ name: "onicode-unanswered-native-fork" });
    const parent = Thread.ref("unanswered-fork-parent");
    const child = Thread.ref("unanswered-fork-child");
    return story(
      Story.runningTurn(parent, "initial work"),
      Story.emit(Provider.assistantMessage(parent, "FORK_SOURCE_DONE")),
      Story.emit(Provider.turnCompleted(parent)),

      Story.when(Thread.fork(parent, child, { title: "Unanswered fork" })),
      Story.when(Thread.send(child, "continue in fork")),

      // The app-server may have created the fork before going silent, so retrying could fork twice.
      Story.call(Provider.forkThread, { threadId: child }),
      Story.fail(
        Provider.forkThread,
        ({ driver, sourceProviderThreadId }) =>
          new ProviderAdapter.ProviderAdapterForkThreadError({
            driver,
            providerThreadId: sourceProviderThreadId,
            cause: { _tag: "CodexAppServerUnresponsiveError", method: "thread/fork" },
          }),
      ),
      Story.runs(child, ["failed"]),
      // Advance well past retry backoff delays: no second forkThread call or portable fallback happens.
      Story.advance("5 seconds"),
      Story.projection(child, ({ contextTransfers, runs }) => {
        assert.equal(runs[0]?.status, "failed");
        assert.isDefined(contextTransfers[0]);
        assert.equal(contextTransfers[0]?.status, "pending");
      }),
    );
  });
});
