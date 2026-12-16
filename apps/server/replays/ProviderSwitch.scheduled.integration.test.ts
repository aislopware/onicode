import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  IDLE_COMPACTION_TEXT,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderInstanceId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@onicode/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { ClaudeProviderCapabilities } from "../src/orchestration-v2/Adapters/ClaudeAdapter.ts";
import { CodexProviderCapabilities } from "../src/orchestration-v2/Adapters/CodexAdapter.ts";
import { AcpProviderCapabilities } from "@onicode/provider-acp/server/adapter";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import { delegatedTaskQuestionMessageId } from "../src/orchestration-v2/NotificationMailbox.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import * as EffectWorker from "../src/orchestration-v2/EffectWorker.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../src/orchestration-v2/ProviderSessionManager.ts";
import {
  CLAUDE_MODEL_SELECTION,
  CODEX_MODEL_SELECTION,
  GROK_MODEL_SELECTION,
} from "../testkit/fixtures/shared.ts";
import * as ProviderReplayHarness from "../testkit/ProviderReplayHarness.ts";
import { checkpointWorkspace } from "@onicode/provider-testing/replayWorkspace";
import * as ProviderContinuationRequests from "@onicode/provider-core/server/ProviderContinuationRequests";
import {
  type CapturedTurn,
  CLAUDE_DRIVER,
  CODEX_DRIVER,
  GROK_DRIVER,
  makeTestAdapter,
} from "../testkit/providerSwitchTestHelpers.ts";
import { waitForIdle } from "./ProviderSwitch.scheduled.testkit.ts";

/**
 * Records a completed delegated task of a Claude `parentRunId`; `dispatchWake` sends its wake.
 * With `asking`, the task is still working on a child thread with a pending question, and
 * `askQuestion` sends that question's notice.
 */
const completeDelegatedTask = Effect.fn("ProviderSwitchTest.completeDelegatedTask")(function* (
  targetThreadId: ThreadId,
  parentRunId: RunId,
  key: string,
  asking = false,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const parentRun = (yield* orchestrator.getThreadProjection(targetThreadId)).runs.find(
    (run) => run.id === parentRunId,
  )!;
  const wakeMessageId = MessageId.make(`message:${key}:wake`);
  const taskId = NodeId.make(`task:${key}`);
  const childThreadId = asking ? ThreadId.make(`thread:${key}:child`) : null;
  const requestId = RuntimeRequestId.make(`request:${key}:question`);
  const now = yield* DateTime.now;
  if (childThreadId !== null) {
    // A question whose task or request is gone is stale and dropped on dispatch.
    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`command:${key}:create-child`),
      threadId: childThreadId,
      projectId: ProjectId.make(`project:${key}:child`),
      title: "Asking child",
      modelSelection: CLAUDE_MODEL_SELECTION,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`event:${key}:question`),
          type: "runtime-request.updated",
          threadId: childThreadId,
          occurredAt: now,
          payload: {
            id: requestId,
            nodeId: NodeId.make(`node:${key}:question`),
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input",
            status: "pending",
            responseCapability: { type: "message" },
            createdAt: now,
            resolvedAt: null,
          },
        },
      ],
    });
  }
  const cohort: OrchestrationV2DomainEvent = {
    id: EventId.make(`event:${key}:cohort`),
    type: "run.updated",
    threadId: targetThreadId,
    runId: parentRun.id,
    occurredAt: now,
    payload: {
      ...parentRun,
      delegatedCompletion: {
        disposition: "open",
        nextGeneration: 2,
        delivery: { generation: 1, messageId: wakeMessageId, taskIds: [taskId] },
      },
    },
  };
  yield* eventSink.write({
    events: [
      ...(asking ? [] : [cohort]),
      {
        id: EventId.make(`event:${key}:task`),
        type: "subagent.updated",
        threadId: targetThreadId,
        runId: parentRun.id,
        nodeId: taskId,
        occurredAt: now,
        payload: {
          id: taskId,
          threadId: targetThreadId,
          runId: parentRun.id,
          parentNodeId: parentRun.rootNodeId!,
          origin: "app_owned",
          createdBy: "agent",
          driver: CLAUDE_DRIVER,
          providerInstanceId: CLAUDE_MODEL_SELECTION.instanceId,
          providerThreadId: null,
          childThreadId,
          nativeTaskRef: null,
          prompt: "Do background work",
          title: "Background work",
          model: null,
          completionWake: asking ? "settled_only" : "always",
          completionDelivery: { state: "claimed", observedByRunId: null },
          status: asking ? "running" : "completed",
          result: asking ? null : "done",
          startedAt: now,
          completedAt: asking ? null : now,
          updatedAt: now,
        },
      },
    ],
  });
  const questionMessageId = delegatedTaskQuestionMessageId(targetThreadId, requestId);
  return {
    taskId,
    wakeMessageId,
    questionMessageId,
    // As DelegatedTaskQuestionReactor sends it; a question has no delegated completion.
    askQuestion: orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "agent",
      creationSource: "server",
      commandId: CommandId.make(`command:${key}:question`),
      threadId: targetThreadId,
      messageId: questionMessageId,
      text: `Delegated task ${taskId} asked a question and is still working.`,
      notification: {
        source: {
          kind: "delegated_task",
          taskIds: [taskId],
          ...(childThreadId === null ? {} : { childThreadId }),
        },
        outcome: "updated",
        summary: "Delegated task has a question",
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
    }),
    dispatchWake: orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "agent",
      creationSource: "server",
      commandId: CommandId.make(`command:${key}:wake`),
      threadId: targetThreadId,
      messageId: wakeMessageId,
      text: "delegated-wake",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      delegatedCompletion: { parentRunId: parentRun.id, generation: 1, taskIds: [taskId] },
    }),
  };
});

describe("orchestration v2 provider switching (scheduled, delegated & recovery)", () => {
  // regression: #20343 sending to an instance with separate history must release the old session
  it.live.each([
    [
      "detaches the previous instance's session when a send hands off to another instance",
      { background: false, queued: false, sharedHistory: false },
    ],
    [
      "keeps a busy previous session running when a hand-off starts",
      { background: true, queued: false, sharedHistory: false },
    ],
    [
      "refuses an account switch while the replaced session still runs background work",
      { background: true, queued: false, sharedHistory: true },
    ],
    [
      "keeps a busy previous session running when a queued hand-off starts",
      { background: true, queued: true, sharedHistory: false },
    ],
    [
      "holds a queued account switch while the replaced session still runs background work",
      { background: true, queued: true, sharedHistory: true },
    ],
  ] as const)("%s", ([, { background, queued, sharedHistory }]) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("handoff-releases-session");
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const backgroundWork = yield* Ref.make(background);
      const closedSessions = yield* Ref.make<ReadonlyArray<string>>([]);
      const firstStarted = yield* Deferred.make<void>();
      const releaseFirst = yield* Deferred.make<void>();
      const offerContinuation =
        yield* Deferred.make<
          (request: ProviderContinuationRequests.ProviderContinuationRequest) => Effect.Effect<void>
        >();
      const secondSelection: ModelSelection = {
        ...CLAUDE_MODEL_SELECTION,
        instanceId: ProviderInstanceId.make("claude-second-account"),
      };
      const adapters = [
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilities,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: { 1: "First account complete" },
          capturedTurns,
          backgroundWork,
          closedSessions,
          ...(queued ? { holdFirstTurn: firstStarted, releaseFirstTurn: releaseFirst } : {}),
        }),
        makeTestAdapter({
          instanceId: secondSelection.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilities,
          modelSelection: secondSelection,
          responseByRunOrdinal: { 2: "Second account complete" },
          capturedTurns,
        }),
      ];
      // Without a shared continuation key, each Claude instance owns its own native history.
      const captureOffer = Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* Deferred.succeed(offerContinuation, requests.offer);
      });
      const layerRegistry = sharedHistory
        ? Layer.effect(
            ProviderAdapterRegistry.ProviderAdapterRegistryV2,
            captureOffer.pipe(
              Effect.as(
                ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
                  get: (instanceId) => {
                    const adapter = adapters.find(
                      (candidate) => candidate.instanceId === instanceId,
                    );
                    return adapter === undefined
                      ? Effect.fail(
                          new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({
                            instanceId,
                          }),
                        )
                      : Effect.succeed(adapter);
                  },
                  list: () => Effect.succeed(adapters.map((adapter) => adapter.instanceId)),
                  getMetadata: () =>
                    Effect.succeed({
                      driver: CLAUDE_DRIVER,
                      continuationKey: "claude:shared-native-account-history",
                      enabled: true,
                      capabilities: ClaudeProviderCapabilities,
                    }),
                }),
              ),
            ),
          )
        : ProviderAdapterRegistry.layerFromAdaptersEffect(captureOffer.pipe(Effect.as(adapters)));
      const handoffThreadId = ThreadId.make("thread:handoff-releases-session");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const send = (ordinal: number, modelSelection: ModelSelection, attempt = "") =>
          orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:handoff-releases-session:${ordinal}${attempt}`),
            threadId: handoffThreadId,
            messageId: MessageId.make(`message:handoff-releases-session:${ordinal}${attempt}`),
            text: `Prompt ${ordinal}`,
            attachments: [],
            modelSelection,
            dispatchMode: { type: queued ? "queue_after_active" : "start_immediately" },
          });
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:handoff-releases-session:create"),
          threadId: handoffThreadId,
          projectId: ProjectId.make("project:handoff-releases-session"),
          title: "Handoff releases session",
          modelSelection: CLAUDE_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        yield* send(1, CLAUDE_MODEL_SELECTION);

        if (queued) {
          yield* Deferred.await(firstStarted);
          yield* send(2, secondSelection);
          const beforeRelease = yield* orchestrator.getThreadProjection(handoffThreadId);
          const queuedRunId = beforeRelease.runs[1]?.id;
          assert.isDefined(queuedRunId);
          // A wake the old session sends now would queue behind the hand-off and reach a
          // provider that cannot drain it.
          const wakeEnded = yield* Deferred.make<void>();
          if (!sharedHistory) {
            const wakeMessageId = MessageId.make("message:handoff-releases-session:queued-wake");
            const wakeCommandId = CommandId.make(`provider-continuation:${wakeMessageId}`);
            const wakeStored = yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(({ commandId }) => commandId === wakeCommandId),
              Stream.runHead,
              Effect.forkChild({ startImmediately: true }),
            );
            yield* (yield* Deferred.await(offerContinuation))({
              threadId: handoffThreadId,
              providerThreadId: beforeRelease.thread.activeProviderThreadId!,
              driver: CLAUDE_DRIVER,
              detail: null,
              messageId: wakeMessageId,
              notification: {
                source: { kind: "background_task" },
                outcome: "completed",
                summary: "Background task completed",
              },
              onRunEndedWithoutStarting: () => Deferred.succeed(wakeEnded, undefined),
            });
            yield* Fiber.join(wakeStored);
          }
          yield* Deferred.succeed(releaseFirst, undefined);
          yield* orchestrator.streamStoredEvents.pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.runId === queuedRunId &&
                (event.payload.queueHeld === true || event.payload.status === "completed"),
            ),
            Stream.runHead,
          );
          yield* worker.drain();
          const afterQueue = yield* orchestrator.getThreadProjection(handoffThreadId);
          const firstSession = afterQueue.providerSessions.find(
            (session) => session.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
          );
          // Detaching would end the background agents, so the busy session must stay up.
          assert.deepEqual(yield* Ref.get(closedSessions), []);
          assert.equal(firstSession?.status, "ready");
          if (!sharedHistory) {
            yield* worker.drain();
            // The wake never queued: no run of it starts on either provider.
            assert.deepEqual(
              (yield* orchestrator.getThreadProjection(handoffThreadId)).runs.map((run) => [
                run.providerInstanceId,
                run.status,
              ]),
              [
                [CLAUDE_MODEL_SELECTION.instanceId, "completed"],
                [secondSelection.instanceId, "completed"],
              ],
            );
            yield* Deferred.await(wakeEnded);
            assert.isFalse(
              (yield* Ref.get(capturedTurns)).some((turn) => turn.creationSource === "provider"),
            );
            return;
          }
          // Resuming the native thread beside the busy session would fork its history.
          assert.deepEqual(
            afterQueue.runs.map((run) => [run.status, run.queueHeld === true]),
            [
              ["completed", false],
              ["queued", true],
            ],
          );
          assert.lengthOf(yield* Ref.get(capturedTurns), 1);
          // Nothing runs while the switch is held, so a wake from the old session starts there.
          const heldWakeMessageId = MessageId.make("message:handoff-releases-session:held-wake");
          const heldWakeCommandId = CommandId.make(`provider-continuation:${heldWakeMessageId}`);
          const heldWakeStored = yield* orchestrator.streamStoredEvents.pipe(
            Stream.filter(({ commandId }) => commandId === heldWakeCommandId),
            Stream.runHead,
            Effect.forkChild({ startImmediately: true }),
          );
          yield* (yield* Deferred.await(offerContinuation))({
            threadId: handoffThreadId,
            providerThreadId: afterQueue.thread.activeProviderThreadId!,
            driver: CLAUDE_DRIVER,
            detail: null,
            messageId: heldWakeMessageId,
            notification: {
              source: { kind: "background_task" },
              outcome: "completed",
              summary: "Background task completed",
            },
          });
          yield* Fiber.join(heldWakeStored);
          assert.isTrue(
            (yield* orchestrator.getThreadProjection(handoffThreadId)).runs.some(
              (run) => run.userMessageId === heldWakeMessageId,
            ),
          );
          const wakeCompleted = (projection: OrchestrationV2ThreadProjection) =>
            projection.runs.some(
              (run) => run.userMessageId === heldWakeMessageId && run.status === "completed",
            );
          yield* orchestrator.streamStoredEvents.pipe(
            Stream.mapEffect(() => orchestrator.getThreadProjection(handoffThreadId)),
            Stream.filter(wakeCompleted),
            Stream.runHead,
          );
          yield* worker.drain();
          const afterWake = yield* orchestrator.getThreadProjection(handoffThreadId);
          assert.deepEqual(
            afterWake.runs.map((run) => [run.providerInstanceId, run.status]),
            [
              [CLAUDE_MODEL_SELECTION.instanceId, "completed"],
              [secondSelection.instanceId, "queued"],
              [CLAUDE_MODEL_SELECTION.instanceId, "completed"],
            ],
          );
          assert.deepEqual(
            (yield* Ref.get(capturedTurns)).map((turn) => turn.creationSource),
            ["web", "provider"],
          );
          yield* Ref.set(backgroundWork, false);
          yield* orchestrator.dispatch({
            type: "queue.resume",
            commandId: CommandId.make("command:handoff-releases-session:resume"),
            threadId: handoffThreadId,
          });
          yield* worker.drain();
          const resumed = yield* waitForIdle(handoffThreadId);
          assert.deepEqual(
            resumed.runs.map((run) => [run.providerInstanceId, run.status]),
            [
              [CLAUDE_MODEL_SELECTION.instanceId, "completed"],
              [CLAUDE_MODEL_SELECTION.instanceId, "completed"],
              [secondSelection.instanceId, "completed"],
            ],
          );
          assert.deepEqual(yield* Ref.get(closedSessions), [firstSession!.id]);
          return;
        }

        yield* worker.drain();
        yield* waitForIdle(handoffThreadId);
        // The run completes before its checkpoint capture; let the capture finish first.
        yield* worker.drain();
        const afterFirst = yield* orchestrator.getThreadProjection(handoffThreadId);
        const firstSession = afterFirst.providerSessions.find(
          (session) => session.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
        );
        assert.equal(firstSession?.status, "ready");

        if (background && !sharedHistory) {
          yield* send(2, secondSelection);
          yield* worker.drain();
          const afterHandoff = yield* waitForIdle(handoffThreadId);
          yield* worker.drain();
          assert.deepEqual(
            afterHandoff.runs.map((run) => [run.providerInstanceId, run.status]),
            [
              [CLAUDE_MODEL_SELECTION.instanceId, "completed"],
              [secondSelection.instanceId, "completed"],
            ],
          );
          // Detaching would end the background agents, so the busy session must stay up.
          assert.deepEqual(yield* Ref.get(closedSessions), []);
          assert.equal(
            afterHandoff.providerSessions.find((session) => session.id === firstSession!.id)
              ?.status,
            "ready",
          );

          // Its work ends and it wakes: only that session can drain the wake, so the new
          // provider must not run it.
          const turnsBeforeWake = (yield* Ref.get(capturedTurns)).length;
          const clears = yield* Ref.make(0);
          const cleared = yield* Deferred.make<void>();
          const wakeMessageId = MessageId.make("message:handoff-releases-session:stale-wake");
          const wakeCommandId = CommandId.make(`provider-continuation:${wakeMessageId}`);
          const wakeStored = yield* orchestrator.streamStoredEvents.pipe(
            Stream.filter(({ commandId }) => commandId === wakeCommandId),
            Stream.runHead,
            Effect.forkChild({ startImmediately: true }),
          );
          yield* (yield* Deferred.await(offerContinuation))({
            threadId: handoffThreadId,
            providerThreadId: afterFirst.thread.activeProviderThreadId!,
            driver: CLAUDE_DRIVER,
            detail: null,
            messageId: wakeMessageId,
            notification: {
              source: { kind: "background_task" },
              outcome: "completed",
              summary: "Background task completed",
            },
            onRunEndedWithoutStarting: () =>
              Ref.update(clears, (count) => count + 1).pipe(
                Effect.andThen(Deferred.succeed(cleared, undefined)),
                Effect.asVoid,
              ),
          });
          yield* Fiber.join(wakeStored);
          assert.lengthOf((yield* orchestrator.getThreadProjection(handoffThreadId)).runs, 2);
          yield* Deferred.await(cleared);
          yield* worker.drain();
          assert.equal(yield* Ref.get(clears), 1);
          assert.lengthOf(yield* Ref.get(capturedTurns), turnsBeforeWake);
          return;
        }

        if (background) {
          // Native subagents live only in the adapter's roster, so the projection's
          // pendingBackgroundTasks stays empty while the probe still reports work.
          assert.deepEqual(afterFirst.providerThreads[0]?.pendingBackgroundTasks ?? [], []);
          const refused = yield* send(2, secondSelection, ":refused").pipe(Effect.flip);
          assert.include(String(refused.cause), "still running background agents or commands");
          const unchanged = yield* orchestrator.getThreadProjection(handoffThreadId);
          assert.lengthOf(unchanged.runs, 1);
          assert.deepEqual(yield* Ref.get(closedSessions), []);
          assert.equal(unchanged.thread.providerInstanceId, CLAUDE_MODEL_SELECTION.instanceId);
          assert.deepEqual(
            unchanged.providerSessions.map((session) => [session.id, session.status]),
            [[firstSession!.id, "ready"]],
          );
          yield* Ref.set(backgroundWork, false);
        }

        yield* send(2, secondSelection);
        yield* worker.drain();
        const afterSecond = yield* waitForIdle(handoffThreadId);
        yield* worker.drain();
        const projection = yield* orchestrator.getThreadProjection(handoffThreadId);

        assert.deepEqual(
          projection.runs.map((run) => [run.providerInstanceId, run.status]),
          [
            [CLAUDE_MODEL_SELECTION.instanceId, "completed"],
            [secondSelection.instanceId, "completed"],
          ],
        );
        // An account switch resumes the shared native thread, so it hands nothing off.
        assert.lengthOf(afterSecond.contextHandoffs, sharedHistory ? 0 : 1);
        assert.deepEqual(
          projection.providerSessions.map((session) => session.providerInstanceId),
          [secondSelection.instanceId],
        );
        // The detached event alone hides the session; the runtime must also close.
        assert.deepEqual(yield* Ref.get(closedSessions), [firstSession!.id]);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name: "handoff-releases-session",
              runtimePolicyOverride: {
                cwd,
                approvalPolicy: "never",
                sandboxPolicy: {
                  type: "readOnly",
                  access: { type: "fullAccess" },
                  networkAccess: false,
                },
              },
            },
            layerRegistry,
            {
              settings: {
                providerInstances: {
                  [secondSelection.instanceId]: { driver: CLAUDE_DRIVER, enabled: true },
                },
              },
            },
          ),
        ),
      );
    }),
  );

  // regression: #16000 thread setting changes must not end a Claude session's background work
  it.live.each([
    ["runtime mode", "runtime-mode"],
    ["worktree", "worktree"],
    ["provider instance", "instance"],
  ] as const)("keeps background work alive when the %s changes on an idle thread", ([, change]) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace(`settings-background-${change}`);
      const nextCwd = yield* checkpointWorkspace(`settings-background-${change}-next`);
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const backgroundWork = yield* Ref.make(false);
      const closedSessions = yield* Ref.make<ReadonlyArray<string>>([]);
      const secondSelection: ModelSelection = {
        ...CLAUDE_MODEL_SELECTION,
        instanceId: ProviderInstanceId.make("claude-second-account"),
      };
      const threadId = ThreadId.make(`thread:settings-background-${change}`);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`command:settings-background-${change}:create`),
          threadId,
          projectId: ProjectId.make(`project:settings-background-${change}`),
          title: "Settings change with background work",
          modelSelection: CLAUDE_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`command:settings-background-${change}:send`),
          threadId,
          messageId: MessageId.make(`message:settings-background-${change}:send`),
          text: "Start background work",
          attachments: [],
          modelSelection: CLAUDE_MODEL_SELECTION,
          dispatchMode: { type: "start_immediately" },
        });
        yield* worker.drain();
        const afterFirst = yield* waitForIdle(threadId);
        const session = afterFirst.providerSessions[0];
        assert.equal(session?.status, "ready");
        // The turn ended but a background subagent keeps running in the CLI process.
        yield* Ref.set(backgroundWork, true);

        const commandId = CommandId.make(`command:settings-background-${change}:change`);
        yield* orchestrator
          .dispatch(
            change === "runtime-mode"
              ? {
                  type: "thread.runtime-mode.set",
                  commandId,
                  threadId,
                  runtimeMode: "auto-accept-edits",
                }
              : change === "worktree"
                ? { type: "thread.metadata.update", commandId, threadId, worktreePath: nextCwd }
                : {
                    type: "thread.model-selection.set",
                    commandId,
                    threadId,
                    modelSelection: secondSelection,
                  },
          )
          .pipe(Effect.ignore);
        yield* worker.drain();

        const projection = yield* orchestrator.getThreadProjection(threadId);
        // Refusing or deferring are both fine; closing the busy process is not.
        assert.deepEqual(yield* Ref.get(closedSessions), []);
        assert.deepEqual(
          projection.providerSessions.map((candidate) => [candidate.id, candidate.status]),
          [[session!.id, "ready"]],
        );
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name: `settings-background-${change}`,
              runtimePolicyOverride: {
                cwd,
                approvalPolicy: "never",
                sandboxPolicy: {
                  type: "readOnly",
                  access: { type: "fullAccess" },
                  networkAccess: false,
                },
              },
            },
            ProviderAdapterRegistry.layerFromAdapters([
              makeTestAdapter({
                instanceId: CLAUDE_MODEL_SELECTION.instanceId,
                driver: CLAUDE_DRIVER,
                capabilities: ClaudeProviderCapabilities,
                modelSelection: CLAUDE_MODEL_SELECTION,
                responseByRunOrdinal: { 1: "Background work started" },
                capturedTurns,
                backgroundWork,
                closedSessions,
              }),
              makeTestAdapter({
                instanceId: secondSelection.instanceId,
                driver: CLAUDE_DRIVER,
                capabilities: ClaudeProviderCapabilities,
                modelSelection: secondSelection,
                responseByRunOrdinal: {},
                capturedTurns,
              }),
            ]),
          ),
        ),
      );
    }),
  );

  // regression: a session kept by a queued hand-off is probed when a later change detaches it
  it.live(
    "refuses a later instance change while a retained hand-off session runs background work",
    () =>
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("retained-session-background");
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const codexBackgroundWork = yield* Ref.make(true);
        const firstStarted = yield* Deferred.make<void>();
        const releaseFirst = yield* Deferred.make<void>();
        const threadId = ThreadId.make("thread:retained-session-background");
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const send = (ordinal: number, modelSelection: ModelSelection) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`command:retained-session-background:${ordinal}`),
              threadId,
              messageId: MessageId.make(`message:retained-session-background:${ordinal}`),
              text: `Prompt ${ordinal}`,
              attachments: [],
              modelSelection,
              dispatchMode: { type: "queue_after_active" },
            });
          const selectGrok = (attempt: string) =>
            orchestrator.dispatch({
              type: "thread.model-selection.set",
              commandId: CommandId.make(`command:retained-session-background:select:${attempt}`),
              threadId,
              modelSelection: GROK_MODEL_SELECTION,
            });
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:retained-session-background:create"),
            threadId,
            projectId: ProjectId.make("project:retained-session-background"),
            title: "Retained session with background work",
            modelSelection: CODEX_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* send(1, CODEX_MODEL_SELECTION);
          yield* Deferred.await(firstStarted);
          yield* send(2, CLAUDE_MODEL_SELECTION);
          yield* Deferred.succeed(releaseFirst, undefined);
          yield* worker.drain();
          const afterHandoff = yield* waitForIdle(threadId);
          assert.deepEqual(
            afterHandoff.runs.map((run) => [run.providerInstanceId, run.status]),
            [
              [CODEX_MODEL_SELECTION.instanceId, "completed"],
              [CLAUDE_MODEL_SELECTION.instanceId, "completed"],
            ],
          );
          // The queued hand-off kept the busy Codex session attached.
          const codexSession = afterHandoff.providerSessions.find(
            (session) => session.providerInstanceId === CODEX_MODEL_SELECTION.instanceId,
          );
          assert.equal(codexSession?.status, "ready");

          const refused = yield* selectGrok("busy").pipe(Effect.flip);
          assert.include(String(refused.cause), "still running background agents or commands");
          yield* worker.drain();
          const unchanged = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(unchanged.thread.providerInstanceId, CLAUDE_MODEL_SELECTION.instanceId);
          assert.include(
            unchanged.providerSessions.map((session) => session.id),
            codexSession!.id,
          );

          yield* Ref.set(codexBackgroundWork, false);
          yield* selectGrok("idle");
          yield* worker.drain();
          const switched = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(switched.thread.providerInstanceId, GROK_MODEL_SELECTION.instanceId);
          assert.notInclude(
            switched.providerSessions.map((session) => session.id),
            codexSession!.id,
          );
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: "retained-session-background",
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: {
                    type: "readOnly",
                    access: { type: "fullAccess" },
                    networkAccess: false,
                  },
                },
              },
              ProviderAdapterRegistry.layerFromAdapters([
                makeTestAdapter({
                  instanceId: CODEX_MODEL_SELECTION.instanceId,
                  driver: CODEX_DRIVER,
                  capabilities: CodexProviderCapabilities,
                  modelSelection: CODEX_MODEL_SELECTION,
                  responseByRunOrdinal: { 1: "Codex started background work" },
                  capturedTurns,
                  pendingBackgroundWork: codexBackgroundWork,
                  holdFirstTurn: firstStarted,
                  releaseFirstTurn: releaseFirst,
                }),
                makeTestAdapter({
                  instanceId: CLAUDE_MODEL_SELECTION.instanceId,
                  driver: CLAUDE_DRIVER,
                  capabilities: ClaudeProviderCapabilities,
                  modelSelection: CLAUDE_MODEL_SELECTION,
                  responseByRunOrdinal: { 2: "Claude complete" },
                  capturedTurns,
                }),
                makeTestAdapter({
                  instanceId: GROK_MODEL_SELECTION.instanceId,
                  driver: GROK_DRIVER,
                  capabilities: AcpProviderCapabilities,
                  modelSelection: GROK_MODEL_SELECTION,
                  responseByRunOrdinal: {},
                  capturedTurns,
                }),
              ]),
            ),
          ),
        );
      }),
  );

  it.live.each([
    "immediately",
    "behind a running turn",
    "and recovers it after it breaks",
    "and recovers it after it breaks and the server restarts",
  ] as const)(
    "starts a fresh provider session %s and never hands earlier runs to a later provider",
    (variant) =>
      Effect.gen(function* () {
        const queued = variant === "behind a running turn";
        const restarted = variant === "and recovers it after it breaks and the server restarts";
        const broken = restarted || variant === "and recovers it after it breaks";
        const key = queued ? "queued" : restarted ? "restarted" : broken ? "broken" : "immediate";
        const cwd = yield* checkpointWorkspace(`fresh-context-${key}`);
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const closedSessions = yield* Ref.make<ReadonlyArray<string>>([]);
        const runtimeStarts = yield* Ref.make<ReadonlyArray<string>>([]);
        // A queued start has nobody to refuse, and it still ends the busy session.
        const backgroundWork = yield* Ref.make(queued);
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilities,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            closedSessions,
            runtimeStarts,
            backgroundWork,
            nativeThreadGeneration: yield* Ref.make(0),
            ...(queued
              ? { holdFirstTurn: started, releaseFirstTurn: release, holdRunOrdinal: 2 }
              : {}),
            ...(broken
              ? {
                  failedRunOrdinals: new Set([3]),
                  brokenRunOrdinals: new Set([3]),
                }
              : {}),
          }),
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilities,
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
          }),
        ]);
        const freshThreadId = ThreadId.make(`thread:fresh-context:${key}`);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const send = (
            name: string,
            modelSelection: ModelSelection,
            options: { readonly freshContext?: boolean } = {},
          ) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`command:fresh-context:${key}:${name}`),
              threadId: freshThreadId,
              messageId: MessageId.make(`message:fresh-context:${key}:${name}`),
              text: `Prompt ${name}`,
              attachments: [],
              modelSelection,
              ...options,
              // A fresh send must never steer the running turn.
              deliveryIntent: "auto",
              dispatchMode: { type: "start_immediately" },
            });
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:fresh-context:${key}:create`),
            threadId: freshThreadId,
            projectId: ProjectId.make(`project:fresh-context:${key}`),
            title: "Fresh context",
            modelSelection: CLAUDE_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          // Codex keeps a native thread from before the fresh run that must not resume.
          yield* send("zero", CODEX_MODEL_SELECTION);
          yield* worker.drain();
          yield* waitForIdle(freshThreadId);
          yield* send("alpha", CLAUDE_MODEL_SELECTION);
          if (queued) {
            yield* Deferred.await(started);
            yield* worker.drain();
          } else {
            yield* worker.drain();
            yield* waitForIdle(freshThreadId);
          }
          const firstSession = (yield* orchestrator.getThreadProjection(
            freshThreadId,
          )).providerSessions.find(
            (session) => session.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
          )!;
          yield* send("beta", CLAUDE_MODEL_SELECTION, { freshContext: true });
          if (queued) {
            // Queued before the fresh run started, so it is bound to the old conversation.
            yield* send("gamma", CLAUDE_MODEL_SELECTION);
            const waiting = yield* orchestrator.getThreadProjection(freshThreadId);
            assert.deepEqual(
              waiting.runs.map((run) => run.status),
              ["completed", "running", "queued", "queued"],
            );
            // Steering would send it into the conversation it is meant to leave.
            const promoted = yield* orchestrator
              .dispatch({
                type: "queued-message.promote-to-steer",
                commandId: CommandId.make(`command:fresh-context:${key}:promote`),
                threadId: freshThreadId,
                queuedRunId: waiting.runs.find((run) => run.freshContext === true)!.id,
                targetRunId: waiting.runs.find((run) => run.status === "running")!.id,
              })
              .pipe(Effect.flip);
            assert.instanceOf(promoted, Orchestrator.OrchestratorDispatchError);
            assert.include(String(promoted.cause), "fresh session");
            yield* Deferred.succeed(release, undefined);
          }
          yield* worker.drain();
          yield* waitForIdle(freshThreadId);
          // Claude hosts one native thread per session, so the old one is closed. A busy one
          // left running would wake on its background work outside the new conversation.
          assert.deepEqual(yield* Ref.get(closedSessions), [firstSession.id]);
          yield* Ref.set(backgroundWork, false);
          let startsBeforeRecovery = 0;
          if (broken) {
            if (restarted) {
              const brokenProjection = yield* orchestrator.getThreadProjection(freshThreadId);
              const brokenThread = brokenProjection.providerThreads.find(
                (thread) => thread.id === brokenProjection.thread.activeProviderThreadId,
              )!;
              assert.equal(brokenThread.status, "error");
              const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
              yield* sessions.close(brokenThread.providerSessionId!);
            }
            startsBeforeRecovery = (yield* Ref.get(runtimeStarts)).length;
            yield* send("epsilon", CLAUDE_MODEL_SELECTION);
            yield* worker.drain();
            yield* waitForIdle(freshThreadId);
          }
          yield* send("delta", CODEX_MODEL_SELECTION);
          yield* worker.drain();
          yield* waitForIdle(freshThreadId);
          yield* worker.drain();
          const projection = yield* orchestrator.getThreadProjection(freshThreadId);
          const turns = yield* Ref.get(capturedTurns);
          const turnFor = (name: string) =>
            turns.find((turn) => turn.text.endsWith(`Prompt ${name}`))!;

          const freshRun = projection.runs.find(
            (run) => run.userMessageId === `message:fresh-context:${key}:beta`,
          )!;
          assert.isTrue(freshRun.freshContext);
          assert.equal(freshRun.contextHandoffId, null);
          assert.isTrue(
            projection.turnItems.some(
              (item) =>
                item.type === "user_message" &&
                item.messageId === freshRun.userMessageId &&
                item.freshContext === true,
            ),
          );
          assert.notEqual(turnFor("beta").providerThreadId, turnFor("alpha").providerThreadId);
          assert.notEqual(turnFor("beta").nativeThreadId, turnFor("alpha").nativeThreadId);
          assert.equal(turnFor("beta").text, "Prompt beta");
          if (queued) {
            assert.equal(turnFor("gamma").providerThreadId, turnFor("beta").providerThreadId);
          }
          if (broken) {
            const recovered = turnFor("epsilon");
            assert.equal(recovered.providerThreadId, turnFor("beta").providerThreadId);
            assert.notEqual(recovered.nativeThreadId, turnFor("beta").nativeThreadId);
            assert.include(recovered.text, "Prompt beta");
            assert.notInclude(recovered.text, "Prompt alpha");
            assert.notInclude(recovered.text, "Prompt zero");
            // The broken native id is never reopened; a reopened session starts fresh only once.
            assert.deepEqual(
              (yield* Ref.get(runtimeStarts)).slice(startsBeforeRecovery),
              restarted ? ["new"] : ["replacement"],
            );
            const recoveredRun = projection.runs.find(
              (run) => run.userMessageId === `message:fresh-context:${key}:epsilon`,
            )!;
            assert.equal(
              projection.contextHandoffs.find((handoff) => handoff.targetRunId === recoveredRun.id)!
                .coveredRunOrdinals.from,
              3,
            );
          }
          const codexTurn = turnFor("delta");
          assert.notEqual(codexTurn.providerThreadId, turnFor("zero").providerThreadId);
          assert.include(codexTurn.text, "Prompt beta");
          assert.notInclude(codexTurn.text, "Prompt alpha");
          assert.notInclude(codexTurn.text, "Prompt zero");
          assert.equal(projection.contextHandoffs.at(-1)!.coveredRunOrdinals.from, 3);
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: `fresh-context-${key}`,
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: {
                    type: "readOnly",
                    access: { type: "fullAccess" },
                    networkAccess: false,
                  },
                },
              },
              layerRegistry,
            ),
          ),
        );
      }),
  );

  it.live(
    "starts a scheduled fresh run while the previous run's session still has background work",
    () =>
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("scheduled-fresh-background");
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const closedSessions = yield* Ref.make<ReadonlyArray<string>>([]);
        const backgroundWork = yield* Ref.make(false);
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilities,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            closedSessions,
            backgroundWork,
            nativeThreadGeneration: yield* Ref.make(0),
          }),
        ]);
        const threadId = ThreadId.make("thread:scheduled-fresh-background");
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          // The command ScheduledTaskService sends for a fresh-session schedule.
          const fire = (name: string) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`scheduled-task:scheduled-fresh-background:${name}`),
              threadId,
              messageId: MessageId.make(`message:scheduled-fresh-background:${name}`),
              scheduledTaskId: ScheduledTaskId.make("scheduled-fresh-background"),
              text: `Scheduled ${name}`,
              attachments: [],
              modelSelection: CLAUDE_MODEL_SELECTION,
              freshContext: true,
              dispatchMode: { type: "queue_after_active" },
            });
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:scheduled-fresh-background:create"),
            threadId,
            projectId: ProjectId.make("project:scheduled-fresh-background"),
            title: "Scheduled fresh session",
            modelSelection: CLAUDE_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* fire("first");
          yield* worker.drain();
          yield* waitForIdle(threadId);
          // The first run left a background command running after its turn ended.
          yield* Ref.set(backgroundWork, true);
          yield* fire("second");
          yield* worker.drain();
          yield* waitForIdle(threadId);
          const turns = yield* Ref.get(capturedTurns);
          const turnFor = (name: string) =>
            turns.find((turn) => turn.text.endsWith(`Scheduled ${name}`));
          assert.isDefined(turnFor("second"));
          assert.notEqual(turnFor("second")!.nativeThreadId, turnFor("first")!.nativeThreadId);
          // Closing the busy session would end its background work.
          assert.deepEqual(yield* Ref.get(closedSessions), []);
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: "scheduled-fresh-background",
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: {
                    type: "readOnly",
                    access: { type: "fullAccess" },
                    networkAccess: false,
                  },
                },
              },
              layerRegistry,
            ),
          ),
        );
      }),
  );

  it.live("keeps the user's conversation after a scheduled fresh run in the same thread", () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("scheduled-fresh-user-chat");
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilities,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: {},
          capturedTurns,
          nativeThreadGeneration: yield* Ref.make(0),
          failedRunOrdinals: new Set([5]),
          brokenRunOrdinals: new Set([5]),
        }),
      ]);
      const threadId = ThreadId.make("thread:scheduled-fresh-user-chat");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const send = (name: string, scheduled: boolean) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:scheduled-fresh-user-chat:${name}`),
            threadId,
            messageId: MessageId.make(`message:scheduled-fresh-user-chat:${name}`),
            text: name,
            attachments: [],
            modelSelection: CLAUDE_MODEL_SELECTION,
            dispatchMode: { type: "queue_after_active" },
            ...(scheduled
              ? {
                  scheduledTaskId: ScheduledTaskId.make("scheduled-fresh-user-chat"),
                  freshContext: true,
                }
              : {}),
          });
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:scheduled-fresh-user-chat:create"),
          threadId,
          projectId: ProjectId.make("project:scheduled-fresh-user-chat"),
          title: "User chat with a fresh-session schedule",
          modelSelection: CLAUDE_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        const eventSink = yield* EventSink.EventSinkV2;
        for (const [name, scheduled] of [
          ["user-first", false],
          ["scheduled", true],
          ["user-second", false],
          ["compaction", false],
          ["scheduled-after-compaction", true],
          ["user-third", false],
          ["user-fourth", false],
        ] as const) {
          if (name === "compaction") {
            // The user's run compacts, so later dispatches no longer read the first scheduled run's message.
            const run = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
            const compactedAt = yield* DateTime.now;
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make("event:scheduled-fresh-user-chat:compaction"),
                  type: "turn-item.updated",
                  threadId,
                  runId: run.id,
                  nodeId: run.rootNodeId!,
                  occurredAt: compactedAt,
                  payload: {
                    id: TurnItemId.make("item:scheduled-fresh-user-chat:compaction"),
                    threadId,
                    runId: run.id,
                    nodeId: run.rootNodeId,
                    providerThreadId: null,
                    providerTurnId: null,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: 1_000,
                    status: "completed",
                    title: null,
                    startedAt: compactedAt,
                    completedAt: compactedAt,
                    updatedAt: compactedAt,
                    type: "compaction",
                    driver: CLAUDE_DRIVER,
                  },
                },
              ],
            });
            continue;
          }
          yield* send(name, scheduled);
          yield* worker.drain();
          yield* waitForIdle(threadId);
        }
        const turns = yield* Ref.get(capturedTurns);
        const turnFor = (name: string) => turns.find((turn) => turn.text.endsWith(name));
        assert.notEqual(
          turnFor("scheduled")!.nativeThreadId,
          turnFor("user-first")!.nativeThreadId,
        );
        // The scheduled run's fresh session must not replace the user's conversation.
        assert.equal(turnFor("user-second")!.nativeThreadId, turnFor("user-first")!.nativeThreadId);
        assert.equal(turnFor("user-third")!.nativeThreadId, turnFor("user-first")!.nativeThreadId);
        // The user's session broke; recovery reads the whole thread, so scheduled runs do not cut
        // it, and leaves their output out, as the user's session never saw it.
        const recovered = turnFor("user-fourth")!;
        assert.equal(recovered.providerThreadId, turnFor("user-first")!.providerThreadId);
        assert.notEqual(recovered.nativeThreadId, turnFor("user-first")!.nativeThreadId);
        assert.include(recovered.text, "user-first");
        assert.include(recovered.text, "user-third");
        assert.notInclude(recovered.text, "scheduled-after-compaction");
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const recoveredRun = projection.runs.find(
          (run) => run.userMessageId === "message:scheduled-fresh-user-chat:user-fourth",
        )!;
        assert.equal(
          projection.contextHandoffs.find((handoff) => handoff.targetRunId === recoveredRun.id)!
            .coveredRunOrdinals.from,
          1,
        );

        // Idle compaction measured the scheduled session, but the next message resumes the main one.
        yield* send("scheduled-last", true);
        yield* worker.drain();
        yield* waitForIdle(threadId);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "server",
          commandId: CommandId.make("command:scheduled-fresh-user-chat:idle-compact"),
          threadId,
          messageId: MessageId.make("message:scheduled-fresh-user-chat:idle-compact"),
          text: IDLE_COMPACTION_TEXT,
          attachments: [],
          idleCompaction: "beforeCacheExpires",
          dispatchMode: { type: "start_immediately" },
        });
        yield* worker.drain();
        yield* waitForIdle(threadId);
        assert.isFalse(
          (yield* Ref.get(capturedTurns)).some((turn) => turn.text.includes(IDLE_COMPACTION_TEXT)),
        );

        // A client offering compaction on return read the scheduled session's usage.
        const turnsBeforeReturn = (yield* Ref.get(capturedTurns)).length;
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:scheduled-fresh-user-chat:compact-on-return"),
          threadId,
          messageId: MessageId.make("message:scheduled-fresh-user-chat:compact-on-return"),
          text: "/compact",
          attachments: [],
          idleCompaction: "onReturn",
          modelSelection: CLAUDE_MODEL_SELECTION,
          dispatchMode: { type: "queue_after_active" },
        });
        yield* worker.drain();
        yield* waitForIdle(threadId);
        assert.lengthOf(yield* Ref.get(capturedTurns), turnsBeforeReturn);
        assert.isFalse(
          (yield* orchestrator.getThreadProjection(threadId)).runs.some(
            (run) => run.userMessageId === "message:scheduled-fresh-user-chat:compact-on-return",
          ),
        );
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name: "scheduled-fresh-user-chat",
              runtimePolicyOverride: {
                cwd,
                approvalPolicy: "never",
                sandboxPolicy: {
                  type: "readOnly",
                  access: { type: "fullAccess" },
                  networkAccess: false,
                },
              },
            },
            layerRegistry,
          ),
        ),
      );
    }),
  );

  // regression: #50736 / #50969 / #55986 a follow-up in a thread a fresh-session schedule launched
  // goes to the latest scheduled run when nobody chatted in the launch session, while a user who
  // already chatted in the launch session keeps that conversation (and receives the preceding
  // scheduled run's answer as inline context).
  it.live.each([
    { name: "only scheduled runs", userChatsInLaunchSession: false },
    { name: "a user chat in the launch session", userChatsInLaunchSession: true },
  ])(
    "continues the conversation in a thread a fresh-session schedule launched, after $name",
    ({ userChatsInLaunchSession }) =>
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("scheduled-fresh-launched");
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilities,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {
              [userChatsInLaunchSession ? 4 : 3]: "Scheduled third report: PR #42 ready.",
            },
            capturedTurns,
            nativeThreadGeneration: yield* Ref.make(0),
          }),
        ]);
        const threadId = ThreadId.make("thread:scheduled-fresh-launched");
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:scheduled-fresh-launched:create"),
            threadId,
            projectId: ProjectId.make("project:scheduled-fresh-launched"),
            title: "Thread launched by a fresh-session schedule",
            modelSelection: CLAUDE_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          // The schedule's first run launches the thread without freshContext, like ThreadLaunchService.
          for (const [name, origin] of [
            ["scheduled-first", "launch"],
            ...(userChatsInLaunchSession ? ([["user-chat", "user"]] as const) : []),
            ["scheduled-second", "fresh"],
            ["scheduled-third", "fresh"],
            ["user-follow-up", "user"],
          ] as const) {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`command:scheduled-fresh-launched:${name}`),
              threadId,
              messageId: MessageId.make(`message:scheduled-fresh-launched:${name}`),
              text: name,
              attachments: [],
              modelSelection: CLAUDE_MODEL_SELECTION,
              dispatchMode: { type: "queue_after_active" },
              ...(origin === "user"
                ? {}
                : { scheduledTaskId: ScheduledTaskId.make("scheduled-fresh-launched") }),
              ...(origin === "fresh" ? { freshContext: true } : {}),
            });
            yield* worker.drain();
            yield* waitForIdle(threadId);
          }
          const turns = yield* Ref.get(capturedTurns);
          const turnFor = (name: string) => turns.find((turn) => turn.text.endsWith(name))!;
          assert.notEqual(
            turnFor("scheduled-third").nativeThreadId,
            turnFor("scheduled-first").nativeThreadId,
          );
          assert.equal(
            turnFor("user-follow-up").nativeThreadId,
            turnFor(userChatsInLaunchSession ? "user-chat" : "scheduled-third").nativeThreadId,
          );
          if (userChatsInLaunchSession) {
            assert.include(turnFor("user-follow-up").text, "Scheduled third report: PR #42 ready.");
          }
          const projection = yield* orchestrator.getThreadProjection(threadId);
          const followUpRun = projection.runs.find(
            (run) => run.userMessageId === "message:scheduled-fresh-launched:user-follow-up",
          )!;
          assert.isNull(followUpRun.contextHandoffId);
          const scheduledThirdRun = projection.runs.find(
            (run) => run.userMessageId === "message:scheduled-fresh-launched:scheduled-third",
          )!;
          const scheduledThirdThread = projection.providerThreads.find(
            (candidate) => candidate.id === scheduledThirdRun.providerThreadId,
          );
          assert.equal(scheduledThirdThread?.scheduledSession, true);
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: "scheduled-fresh-launched",
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: {
                    type: "readOnly",
                    access: { type: "fullAccess" },
                    networkAccess: false,
                  },
                },
              },
              layerRegistry,
            ),
          ),
        );
      }),
  );

  // regression: #44614 a delegated task's completion woke the scheduled fresh run's session
  it.live("wakes the thread's own session for a delegated task after a scheduled fresh run", () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("scheduled-fresh-delegated-wake");
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilities,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: {},
          capturedTurns,
          nativeThreadGeneration: yield* Ref.make(0),
        }),
      ]);
      const threadId = ThreadId.make("thread:scheduled-fresh-delegated-wake");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const settle = Effect.gen(function* () {
          yield* worker.drain();
          yield* waitForIdle(threadId);
        });
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:scheduled-fresh-delegated-wake:create"),
          threadId,
          projectId: ProjectId.make("project:scheduled-fresh-delegated-wake"),
          title: "Delegating thread with a fresh-session schedule",
          modelSelection: CLAUDE_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:scheduled-fresh-delegated-wake:user"),
          threadId,
          messageId: MessageId.make("message:scheduled-fresh-delegated-wake:user"),
          text: "user-first",
          attachments: [],
          modelSelection: CLAUDE_MODEL_SELECTION,
          dispatchMode: { type: "queue_after_active" },
        });
        yield* settle;
        // The user's run dispatched a delegated task that is still running.
        const parentRun = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
        const wakeMessageId = MessageId.make("message:scheduled-fresh-delegated-wake:wake");
        const taskId = NodeId.make("task:scheduled-fresh-delegated-wake");
        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("event:scheduled-fresh-delegated-wake:cohort"),
              type: "run.updated",
              threadId,
              runId: parentRun.id,
              occurredAt: now,
              payload: {
                ...parentRun,
                delegatedCompletion: {
                  disposition: "open",
                  nextGeneration: 2,
                  delivery: { generation: 1, messageId: wakeMessageId, taskIds: [taskId] },
                },
              },
            },
            {
              id: EventId.make("event:scheduled-fresh-delegated-wake:task"),
              type: "subagent.updated",
              threadId,
              runId: parentRun.id,
              nodeId: taskId,
              occurredAt: now,
              payload: {
                id: taskId,
                threadId,
                runId: parentRun.id,
                parentNodeId: parentRun.rootNodeId!,
                origin: "app_owned",
                createdBy: "agent",
                driver: CLAUDE_DRIVER,
                providerInstanceId: CLAUDE_MODEL_SELECTION.instanceId,
                providerThreadId: null,
                childThreadId: null,
                nativeTaskRef: null,
                prompt: "Do background work",
                title: "Background work",
                model: null,
                completionWake: "always",
                completionDelivery: { state: "claimed", observedByRunId: null },
                status: "completed",
                result: "done",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            },
          ],
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:scheduled-fresh-delegated-wake:scheduled"),
          threadId,
          messageId: MessageId.make("message:scheduled-fresh-delegated-wake:scheduled"),
          text: "scheduled",
          attachments: [],
          modelSelection: CLAUDE_MODEL_SELECTION,
          dispatchMode: { type: "queue_after_active" },
          scheduledTaskId: ScheduledTaskId.make("scheduled-fresh-delegated-wake"),
          freshContext: true,
        });
        yield* settle;
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "server",
          commandId: CommandId.make("command:scheduled-fresh-delegated-wake:wake"),
          threadId,
          messageId: wakeMessageId,
          text: "delegated-wake",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          delegatedCompletion: { parentRunId: parentRun.id, generation: 1, taskIds: [taskId] },
        });
        yield* settle;
        const turns = yield* Ref.get(capturedTurns);
        const turnFor = (name: string) => turns.find((turn) => turn.text.endsWith(name));
        assert.notEqual(
          turnFor("scheduled")!.nativeThreadId,
          turnFor("user-first")!.nativeThreadId,
        );
        // The task belongs to the user's session; the scheduled side session never saw it.
        const wake = turns.find((turn) => turn.text.startsWith(`Delegated task ${taskId}`));
        assert.equal(wake?.nativeThreadId, turnFor("user-first")!.nativeThreadId);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name: "scheduled-fresh-delegated-wake",
              runtimePolicyOverride: {
                cwd,
                approvalPolicy: "never",
                sandboxPolicy: {
                  type: "readOnly",
                  access: { type: "fullAccess" },
                  networkAccess: false,
                },
              },
            },
            layerRegistry,
          ),
        ),
      );
    }),
  );

  it.live("keeps follow-up tasks a scheduled fresh run's session dispatched on that session", () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("scheduled-fresh-follow-up-wake");
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilities,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: {},
          capturedTurns,
          nativeThreadGeneration: yield* Ref.make(0),
        }),
      ]);
      const threadId = ThreadId.make("thread:scheduled-fresh-follow-up-wake");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const settle = Effect.gen(function* () {
          yield* worker.drain();
          yield* waitForIdle(threadId);
        });
        // The latest run dispatched a delegated task that has since completed; its wake follows.
        const completeTaskOfLatestRun = (name: string) =>
          Effect.gen(function* () {
            const parentRun = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
            const wakeMessageId = MessageId.make(`message:scheduled-fresh-follow-up-wake:${name}`);
            const taskId = NodeId.make(`task:scheduled-fresh-follow-up-wake:${name}`);
            const now = yield* DateTime.now;
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make(`event:scheduled-fresh-follow-up-wake:${name}:cohort`),
                  type: "run.updated",
                  threadId,
                  runId: parentRun.id,
                  occurredAt: now,
                  payload: {
                    ...parentRun,
                    delegatedCompletion: {
                      disposition: "open",
                      nextGeneration: 2,
                      delivery: { generation: 1, messageId: wakeMessageId, taskIds: [taskId] },
                    },
                  },
                },
                {
                  id: EventId.make(`event:scheduled-fresh-follow-up-wake:${name}:task`),
                  type: "subagent.updated",
                  threadId,
                  runId: parentRun.id,
                  nodeId: taskId,
                  occurredAt: now,
                  payload: {
                    id: taskId,
                    threadId,
                    runId: parentRun.id,
                    parentNodeId: parentRun.rootNodeId!,
                    origin: "app_owned",
                    createdBy: "agent",
                    driver: CLAUDE_DRIVER,
                    providerInstanceId: CLAUDE_MODEL_SELECTION.instanceId,
                    providerThreadId: null,
                    childThreadId: null,
                    nativeTaskRef: null,
                    prompt: "Do background work",
                    title: "Background work",
                    model: null,
                    completionWake: "always",
                    completionDelivery: { state: "claimed", observedByRunId: null },
                    status: "completed",
                    result: "done",
                    startedAt: now,
                    completedAt: now,
                    updatedAt: now,
                  },
                },
              ],
            });
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "agent",
              creationSource: "server",
              commandId: CommandId.make(`command:scheduled-fresh-follow-up-wake:${name}`),
              threadId,
              messageId: wakeMessageId,
              text: name,
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
              delegatedCompletion: { parentRunId: parentRun.id, generation: 1, taskIds: [taskId] },
            });
            yield* settle;
            return taskId;
          });
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:scheduled-fresh-follow-up-wake:create"),
          threadId,
          projectId: ProjectId.make("project:scheduled-fresh-follow-up-wake"),
          title: "Fresh-session schedule that delegates follow-ups",
          modelSelection: CLAUDE_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:scheduled-fresh-follow-up-wake:user"),
          threadId,
          messageId: MessageId.make("message:scheduled-fresh-follow-up-wake:user"),
          text: "user-first",
          attachments: [],
          modelSelection: CLAUDE_MODEL_SELECTION,
          dispatchMode: { type: "queue_after_active" },
        });
        yield* settle;
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:scheduled-fresh-follow-up-wake:scheduled"),
          threadId,
          messageId: MessageId.make("message:scheduled-fresh-follow-up-wake:scheduled"),
          text: "scheduled",
          attachments: [],
          modelSelection: CLAUDE_MODEL_SELECTION,
          dispatchMode: { type: "queue_after_active" },
          scheduledTaskId: ScheduledTaskId.make("scheduled-fresh-follow-up-wake"),
          freshContext: true,
        });
        yield* settle;
        const firstTask = yield* completeTaskOfLatestRun("first");
        // The first wake's run dispatched a follow-up task from the scheduled session.
        const followUpTask = yield* completeTaskOfLatestRun("follow-up");
        const turns = yield* Ref.get(capturedTurns);
        const scheduledThread = turns.find((turn) =>
          turn.text.endsWith("scheduled"),
        )!.nativeThreadId;
        assert.notEqual(
          scheduledThread,
          turns.find((turn) => turn.text.endsWith("user-first"))!.nativeThreadId,
        );
        const wakeFor = (taskId: string) =>
          turns.find((turn) => turn.text.startsWith(`Delegated task ${taskId}`));
        assert.equal(wakeFor(firstTask)?.nativeThreadId, scheduledThread);
        assert.equal(wakeFor(followUpTask)?.nativeThreadId, scheduledThread);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name: "scheduled-fresh-follow-up-wake",
              runtimePolicyOverride: {
                cwd,
                approvalPolicy: "never",
                sandboxPolicy: {
                  type: "readOnly",
                  access: { type: "fullAccess" },
                  networkAccess: false,
                },
              },
            },
            layerRegistry,
          ),
        ),
      );
    }),
  );

  it.live("wakes the conversation on its new provider for an earlier delegated task", () =>
    Effect.gen(function* () {
      const key = "switched-provider-delegated-wake";
      const cwd = yield* checkpointWorkspace(key);
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilities,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: {},
          capturedTurns,
          // Native background work keeps the Claude session up past the queued switch.
          backgroundWork: yield* Ref.make(true),
          holdFirstTurn: started,
          releaseFirstTurn: release,
        }),
        makeTestAdapter({
          instanceId: CODEX_MODEL_SELECTION.instanceId,
          driver: CODEX_DRIVER,
          capabilities: CodexProviderCapabilities,
          modelSelection: CODEX_MODEL_SELECTION,
          responseByRunOrdinal: {},
          capturedTurns,
        }),
      ]);
      const threadId = ThreadId.make(`thread:${key}`);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const send = (name: string, modelSelection: ModelSelection) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:${key}:${name}`),
            threadId,
            messageId: MessageId.make(`message:${key}:${name}`),
            text: name,
            attachments: [],
            modelSelection,
            dispatchMode: { type: "queue_after_active" },
          });
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`command:${key}:create`),
          threadId,
          projectId: ProjectId.make(`project:${key}`),
          title: "Delegating thread that switches provider",
          modelSelection: CLAUDE_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        yield* send("user-first", CLAUDE_MODEL_SELECTION);
        yield* Deferred.await(started);
        yield* send("user-second", CODEX_MODEL_SELECTION);
        yield* Deferred.succeed(release, undefined);
        yield* worker.drain();
        const switched = yield* waitForIdle(threadId);
        // A run awaiting its capture still holds the queue; the wake must start, not queue.
        yield* worker.drain();
        // The Claude run dispatched the task; the conversation has moved to Codex since.
        const { taskId, dispatchWake } = yield* completeDelegatedTask(
          threadId,
          switched.runs[0]!.id,
          key,
        );
        yield* dispatchWake;
        yield* worker.drain();
        yield* waitForIdle(threadId);
        const turns = yield* Ref.get(capturedTurns);
        const codexTurn = turns.find((turn) => turn.text.endsWith("user-second"))!;
        assert.equal(codexTurn.driver, CODEX_DRIVER);
        const wake = turns.find((turn) => turn.text.includes(`Delegated task ${taskId}`));
        assert.equal(wake?.providerThreadId, codexTurn.providerThreadId);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name: key,
              runtimePolicyOverride: {
                cwd,
                approvalPolicy: "never",
                sandboxPolicy: {
                  type: "readOnly",
                  access: { type: "fullAccess" },
                  networkAccess: false,
                },
              },
            },
            layerRegistry,
          ),
        ),
      );
    }),
  );

  it.live.each(["immediately", "behind a running turn"] as const)(
    "moves a scheduled fresh session to the thread's new provider for its task's wake, %s",
    (variant) =>
      Effect.gen(function* () {
        const queued = variant === "behind a running turn";
        const key = `side-session-switched-wake-${queued ? "queued" : "immediate"}`;
        const cwd = yield* checkpointWorkspace(key);
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilities,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: { 2: "Side session report" },
            capturedTurns,
            nativeThreadGeneration: yield* Ref.make(0),
          }),
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilities,
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: { 4: "Side session wake report" },
            capturedTurns,
            nativeThreadGeneration: yield* Ref.make(0),
            ...(queued
              ? { holdFirstTurn: started, releaseFirstTurn: release, holdRunOrdinal: 3 }
              : {}),
          }),
        ]);
        const threadId = ThreadId.make(`thread:${key}`);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const settle = Effect.gen(function* () {
            yield* worker.drain();
            yield* waitForIdle(threadId);
          });
          const send = (name: string, modelSelection: ModelSelection, scheduled = false) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`command:${key}:${name}`),
              threadId,
              messageId: MessageId.make(`message:${key}:${name}`),
              text: name,
              attachments: [],
              modelSelection,
              dispatchMode: { type: "queue_after_active" },
              ...(scheduled
                ? { scheduledTaskId: ScheduledTaskId.make(key), freshContext: true }
                : {}),
            });
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:${key}:create`),
            threadId,
            projectId: ProjectId.make(`project:${key}`),
            title: "Fresh-session schedule whose task ends after a provider switch",
            modelSelection: CLAUDE_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* send("user-first", CLAUDE_MODEL_SELECTION);
          yield* settle;
          yield* send("side-run", CLAUDE_MODEL_SELECTION, true);
          yield* settle;
          const sideRun = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
          const { taskId, dispatchWake } = yield* completeDelegatedTask(threadId, sideRun.id, key);
          // The user moves the thread's own conversation to Codex before the task ends.
          yield* send("user-second", CODEX_MODEL_SELECTION);
          if (queued) {
            yield* Deferred.await(started);
            yield* dispatchWake;
            yield* Deferred.succeed(release, undefined);
          } else {
            yield* settle;
            // A run awaiting its capture still holds the queue; the wake must start, not queue.
            yield* worker.drain();
            yield* dispatchWake;
          }
          yield* settle;
          const turns = yield* Ref.get(capturedTurns);
          const userTurn = turns.find((turn) => turn.text.endsWith("user-second"))!;
          const wake = turns.find((turn) => turn.text.includes(`Delegated task ${taskId}`))!;
          assert.equal(wake.driver, CODEX_DRIVER);
          // The side session moves to Codex on a thread of its own, with only its own history.
          assert.notEqual(wake.providerThreadId, userTurn.providerThreadId);
          assert.include(wake.text, "Side session report");
          assert.notInclude(wake.text, "user-first");
          const projection = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(
            projection.providerThreads.find((thread) => thread.id === wake.providerThreadId)
              ?.firstRunOrdinal,
            sideRun.ordinal,
          );

          // A later task of the same run follows the session to Codex, so moving back to
          // Claude hands the session's Codex turn over.
          const later = yield* completeDelegatedTask(threadId, sideRun.id, `${key}:later`);
          yield* send("user-third", CLAUDE_MODEL_SELECTION);
          yield* settle;
          yield* worker.drain();
          yield* later.dispatchWake;
          yield* settle;
          const laterWake = (yield* Ref.get(capturedTurns)).find((turn) =>
            turn.text.includes(`Delegated task ${later.taskId}`),
          )!;
          assert.equal(laterWake.providerThreadId, sideRun.providerThreadId);
          assert.include(laterWake.text, "Side session wake report");
          assert.notInclude(laterWake.text, "user-third");
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: key,
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: {
                    type: "readOnly",
                    access: { type: "fullAccess" },
                    networkAccess: false,
                  },
                },
              },
              layerRegistry,
              {
                continuationRequests: Layer.succeed(
                  ProviderContinuationRequests.ProviderContinuationRequests,
                  { offer: () => Effect.void, take: Effect.never },
                ),
              },
            ),
          ),
        );
      }),
  );

  it.live.each(["completion", "question"] as const)(
    "queues a delegated task's %s behind a scheduled fresh session's running turn",
    (notice) =>
      Effect.gen(function* () {
        const key =
          notice === "completion" ? "side-session-turn-wake" : "side-session-turn-question";
        const cwd = yield* checkpointWorkspace(key);
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilities,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            nativeThreadGeneration: yield* Ref.make(0),
            holdFirstTurn: started,
            releaseFirstTurn: release,
            holdRunOrdinal: 2,
          }),
        ]);
        const threadId = ThreadId.make(`thread:${key}`);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const send = (name: string, scheduled = false) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`command:${key}:${name}`),
              threadId,
              messageId: MessageId.make(`message:${key}:${name}`),
              text: name,
              attachments: [],
              modelSelection: CLAUDE_MODEL_SELECTION,
              dispatchMode: { type: "queue_after_active" },
              ...(scheduled
                ? { scheduledTaskId: ScheduledTaskId.make(key), freshContext: true }
                : {}),
            });
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:${key}:create`),
            threadId,
            projectId: ProjectId.make(`project:${key}`),
            title: "Delegating thread whose schedule runs a fresh session",
            modelSelection: CLAUDE_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* send("user-first");
          yield* worker.drain();
          const firstRun = (yield* waitForIdle(threadId)).runs[0]!;
          const { taskId, wakeMessageId, questionMessageId, dispatchWake, askQuestion } =
            yield* completeDelegatedTask(threadId, firstRun.id, key, notice === "question");
          yield* send("side-run", true);
          yield* Deferred.await(started);
          yield* worker.drain();
          const sideRun = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
          const now = yield* DateTime.now;
          yield* eventSink.write({
            events: [
              {
                id: EventId.make(`event:${key}:side-turn-running`),
                type: "provider-turn.updated",
                threadId,
                runId: sideRun.id,
                nodeId: sideRun.rootNodeId!,
                driver: CLAUDE_DRIVER,
                providerInstanceId: CLAUDE_MODEL_SELECTION.instanceId,
                occurredAt: now,
                payload: {
                  // The adapter's own turn id, so its completion ends this turn.
                  id: ProviderTurnId.make(`provider-turn:${CLAUDE_DRIVER}:${threadId}:2`),
                  providerThreadId: sideRun.providerThreadId!,
                  nodeId: sideRun.rootNodeId!,
                  runAttemptId: sideRun.activeAttemptId!,
                  nativeTurnRef: null,
                  ordinal: 2,
                  status: "running",
                  startedAt: now,
                  completedAt: null,
                },
              },
            ],
          });
          yield* notice === "completion" ? dispatchWake : askQuestion;
          // Steering would hand the user's task to the side session's turn.
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).runs.find(
              (run) =>
                run.userMessageId === (notice === "completion" ? wakeMessageId : questionMessageId),
            )?.status,
            "queued",
          );
          yield* Deferred.succeed(release, undefined);
          yield* worker.drain();
          yield* waitForIdle(threadId);
          const turns = yield* Ref.get(capturedTurns);
          const wake = turns.find((turn) => turn.text.includes(`Delegated task ${taskId}`));
          assert.equal(
            wake?.nativeThreadId,
            turns.find((turn) => turn.text.endsWith("user-first"))!.nativeThreadId,
          );
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: key,
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: {
                    type: "readOnly",
                    access: { type: "fullAccess" },
                    networkAccess: false,
                  },
                },
              },
              layerRegistry,
            ),
          ),
        );
      }),
  );

  it.live("wakes a scheduled fresh session for its task after the main conversation's /clear", () =>
    Effect.gen(function* () {
      const key = "side-session-wake-after-clear";
      const cwd = yield* checkpointWorkspace(key);
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilities,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: {},
          capturedTurns,
          nativeThreadGeneration: yield* Ref.make(0),
        }),
      ]);
      const threadId = ThreadId.make(`thread:${key}`);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const settle = Effect.gen(function* () {
          yield* worker.drain();
          yield* waitForIdle(threadId);
          // A run awaiting its capture still holds the queue; the next message must start.
          yield* worker.drain();
        });
        const send = (name: string, start: "message" | "scheduled" | "clear") =>
          orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:${key}:${name}`),
            threadId,
            messageId: MessageId.make(`message:${key}:${name}`),
            text: name,
            attachments: [],
            modelSelection: CLAUDE_MODEL_SELECTION,
            dispatchMode: { type: "queue_after_active" },
            ...(start === "scheduled"
              ? { scheduledTaskId: ScheduledTaskId.make(key), freshContext: true }
              : start === "clear"
                ? { freshContext: true }
                : {}),
          });
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`command:${key}:create`),
          threadId,
          projectId: ProjectId.make(`project:${key}`),
          title: "Fresh-session schedule whose task ends after a /clear",
          modelSelection: CLAUDE_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        yield* send("user-first", "message");
        yield* settle;
        yield* send("side-run", "scheduled");
        yield* settle;
        const sideRun = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
        const { taskId, dispatchWake } = yield* completeDelegatedTask(threadId, sideRun.id, key);
        yield* send("user-clear", "clear");
        yield* settle;
        yield* dispatchWake;
        yield* settle;
        const wake = (yield* Ref.get(capturedTurns)).find((turn) =>
          turn.text.includes(`Delegated task ${taskId}`),
        );
        assert.equal(wake?.providerThreadId, sideRun.providerThreadId);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name: key,
              runtimePolicyOverride: {
                cwd,
                approvalPolicy: "never",
                sandboxPolicy: {
                  type: "readOnly",
                  access: { type: "fullAccess" },
                  networkAccess: false,
                },
              },
            },
            layerRegistry,
          ),
        ),
      );
    }),
  );

  it.live.each(["completion", "question"] as const)(
    "hands a scheduled fresh session's history to the new provider for a %s queued after a /clear",
    (notice) =>
      Effect.gen(function* () {
        const key = `side-session-queued-${notice}-after-clear`;
        const cwd = yield* checkpointWorkspace(key);
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilities,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: { 2: "Side session report" },
            capturedTurns,
            nativeThreadGeneration: yield* Ref.make(0),
          }),
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilities,
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            nativeThreadGeneration: yield* Ref.make(0),
            holdFirstTurn: started,
            releaseFirstTurn: release,
            holdRunOrdinal: 4,
          }),
        ]);
        const threadId = ThreadId.make(`thread:${key}`);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const settle = Effect.gen(function* () {
            yield* worker.drain();
            yield* waitForIdle(threadId);
            // A run awaiting its capture still holds the queue; the next message must start.
            yield* worker.drain();
          });
          const send = (
            name: string,
            modelSelection: ModelSelection,
            start: "message" | "scheduled" | "clear",
          ) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`command:${key}:${name}`),
              threadId,
              messageId: MessageId.make(`message:${key}:${name}`),
              text: name,
              attachments: [],
              modelSelection,
              dispatchMode: { type: "queue_after_active" },
              ...(start === "scheduled"
                ? { scheduledTaskId: ScheduledTaskId.make(key), freshContext: true }
                : start === "clear"
                  ? { freshContext: true }
                  : {}),
            });
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:${key}:create`),
            threadId,
            projectId: ProjectId.make(`project:${key}`),
            title: "Fresh-session schedule whose task reports after a /clear and a switch",
            modelSelection: CLAUDE_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* send("user-first", CLAUDE_MODEL_SELECTION, "message");
          yield* settle;
          yield* send("side-run", CLAUDE_MODEL_SELECTION, "scheduled");
          yield* settle;
          const sideRun = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
          const { taskId, dispatchWake, askQuestion } = yield* completeDelegatedTask(
            threadId,
            sideRun.id,
            key,
            notice === "question",
          );
          yield* send("user-clear", CLAUDE_MODEL_SELECTION, "clear");
          yield* settle;
          // The cleared conversation moves to Codex; the task reports while that turn runs.
          yield* send("user-codex", CODEX_MODEL_SELECTION, "message");
          yield* Deferred.await(started);
          yield* notice === "completion" ? dispatchWake : askQuestion;
          yield* Deferred.succeed(release, undefined);
          yield* settle;
          const turns = yield* Ref.get(capturedTurns);
          const userTurn = turns.find((turn) => turn.text.endsWith("user-codex"))!;
          const wake = turns.find((turn) => turn.text.includes(`Delegated task ${taskId}`))!;
          assert.equal(wake.driver, CODEX_DRIVER);
          assert.notEqual(wake.providerThreadId, userTurn.providerThreadId);
          // The session's own Claude turn comes along; the main conversation's does not.
          assert.include(wake.text, "Side session report");
          assert.notInclude(wake.text, "user-first");
          assert.notInclude(wake.text, "user-clear");
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: key,
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: {
                    type: "readOnly",
                    access: { type: "fullAccess" },
                    networkAccess: false,
                  },
                },
              },
              layerRegistry,
            ),
          ),
        );
      }),
  );
});
