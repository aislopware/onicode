import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  IDLE_COMPACTION_TEXT,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2Command,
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
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { ClaudeProviderCapabilitiesV2 } from "../Adapters/ClaudeAdapterV2.ts";
import { CodexProviderCapabilitiesV2 } from "../Adapters/CodexAdapterV2.ts";
import { AcpProviderCapabilitiesV2 } from "@onicode/provider-acp/server/adapter";
import * as EventSink from "../EventSink.ts";
import * as EventStore from "../EventStore.ts";
import * as LegacyV1ThreadImporter from "../legacy/LegacyV1ThreadImporter.ts";
import { delegatedTaskQuestionMessageId } from "../NotificationMailbox.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as EffectWorker from "../EffectWorker.ts";
import * as ProjectionReplay from "./ProjectionReplay.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../ProviderSessionManager.ts";
import { makeProviderFailure } from "@onicode/provider-core/server/failure";
import {
  CLAUDE_MODEL_SELECTION,
  CODEX_MODEL_SELECTION,
  GROK_MODEL_SELECTION,
} from "./fixtures/shared.ts";
import * as ProviderReplayHarness from "./ProviderReplayHarness.ts";
import { checkpointWorkspace } from "@onicode/provider-testing/replayWorkspace";
import * as ProviderContinuationRequests from "@onicode/provider-core/server/ProviderContinuationRequests";

import {
  type CapturedTurn,
  CLAUDE_DRIVER,
  CODEX_DRIVER,
  GROK_DRIVER,
  makeTestAdapter,
  projectId,
  threadId,
} from "./providerSwitchTestHelpers.ts";

const waitForIdle = Effect.fn("ProviderSwitchTest.waitForIdle")(function* (
  targetThreadId: ThreadId,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const isIdle = (projection: OrchestrationV2ThreadProjection) =>
    projection.runs.every(
      (run) => !["queued", "starting", "running", "waiting"].includes(run.status),
    );
  const afterSequence = yield* eventSink.latestSequence();
  const current = yield* orchestrator.getThreadProjection(targetThreadId);
  if (isIdle(current)) {
    return current;
  }
  // Projections commit with their events, so each later event is the only time to re-read.
  const [idle] = yield* eventSink.stream({ afterSequence }).pipe(
    Stream.mapEffect(() => orchestrator.getThreadProjection(targetThreadId)),
    Stream.filter(isIdle),
    Stream.take(1),
    Stream.runCollect,
  );
  if (idle === undefined) {
    return yield* Effect.die(
      new Error("Provider switch test event stream ended before the thread went idle"),
    );
  }
  return idle;
});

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
          capabilities: ClaudeProviderCapabilitiesV2,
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
          capabilities: ClaudeProviderCapabilitiesV2,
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
                      capabilities: ClaudeProviderCapabilitiesV2,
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
                capabilities: ClaudeProviderCapabilitiesV2,
                modelSelection: CLAUDE_MODEL_SELECTION,
                responseByRunOrdinal: { 1: "Background work started" },
                capturedTurns,
                backgroundWork,
                closedSessions,
              }),
              makeTestAdapter({
                instanceId: secondSelection.instanceId,
                driver: CLAUDE_DRIVER,
                capabilities: ClaudeProviderCapabilitiesV2,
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
                  capabilities: CodexProviderCapabilitiesV2,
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
                  capabilities: ClaudeProviderCapabilitiesV2,
                  modelSelection: CLAUDE_MODEL_SELECTION,
                  responseByRunOrdinal: { 2: "Claude complete" },
                  capturedTurns,
                }),
                makeTestAdapter({
                  instanceId: GROK_MODEL_SELECTION.instanceId,
                  driver: GROK_DRIVER,
                  capabilities: AcpProviderCapabilitiesV2,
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
            capabilities: ClaudeProviderCapabilitiesV2,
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
            capabilities: CodexProviderCapabilitiesV2,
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
            capabilities: ClaudeProviderCapabilitiesV2,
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
          capabilities: ClaudeProviderCapabilitiesV2,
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

  // Each fresh run of the schedule that launched a thread starts that thread's next cycle, even
  // when the user chatted in an earlier cycle (and even across provider switches): follow-ups
  // continue the latest cycle instead of time-travelling back to the launch session.
  it.live.each([
    { name: "only scheduled runs", userChatsInLaunchSession: false, switchProvider: false },
    {
      name: "a user chat in the launch session",
      userChatsInLaunchSession: true,
      switchProvider: false,
    },
    {
      name: "a user chat in the launch session and a provider switch on the fresh run",
      userChatsInLaunchSession: true,
      switchProvider: true,
    },
  ])(
    "continues the latest cycle in a thread a fresh-session schedule launched, after $name",
    ({ userChatsInLaunchSession, switchProvider }) =>
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("scheduled-fresh-launched");
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            nativeThreadGeneration: yield* Ref.make(0),
          }),
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilitiesV2,
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: {},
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
          const latestSelection = switchProvider ? CODEX_MODEL_SELECTION : CLAUDE_MODEL_SELECTION;
          // The schedule's first run launches the thread without freshContext, like ThreadLaunchService.
          for (const [name, origin, selection] of [
            ["scheduled-first", "launch", CLAUDE_MODEL_SELECTION],
            ...(userChatsInLaunchSession
              ? ([["user-chat", "user", CLAUDE_MODEL_SELECTION]] as const)
              : []),
            ["scheduled-second", "fresh", CLAUDE_MODEL_SELECTION],
            ["scheduled-third", "fresh", latestSelection],
            ["user-follow-up", "user", latestSelection],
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
              modelSelection: selection,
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
            turnFor("scheduled-third").nativeThreadId,
          );
          const projection = yield* orchestrator.getThreadProjection(threadId);
          const followUpRun = projection.runs.find(
            (run) => run.userMessageId === "message:scheduled-fresh-launched:user-follow-up",
          )!;
          assert.isNull(followUpRun.contextHandoffId);
          const activeThread = projection.providerThreads.find(
            (candidate) => candidate.id === projection.thread.activeProviderThreadId,
          );
          assert.isUndefined(activeThread?.scheduledSession);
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
          capabilities: ClaudeProviderCapabilitiesV2,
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
          capabilities: ClaudeProviderCapabilitiesV2,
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
          capabilities: ClaudeProviderCapabilitiesV2,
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
          capabilities: CodexProviderCapabilitiesV2,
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
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: { 2: "Side session report" },
            capturedTurns,
            nativeThreadGeneration: yield* Ref.make(0),
          }),
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilitiesV2,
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
            capabilities: ClaudeProviderCapabilitiesV2,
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
          capabilities: ClaudeProviderCapabilitiesV2,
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
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: { 2: "Side session report" },
            capturedTurns,
            nativeThreadGeneration: yield* Ref.make(0),
          }),
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilitiesV2,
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

  it.live.each(["immediately", "behind the scheduled run"] as const)(
    "hands the user's conversation to the provider a scheduled fresh run used, %s",
    (variant) =>
      Effect.gen(function* () {
        const queued = variant === "behind the scheduled run";
        const key = queued ? "queued" : "immediate";
        const cwd = yield* checkpointWorkspace(`scheduled-fresh-switch-${key}`);
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            nativeThreadGeneration: yield* Ref.make(0),
          }),
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilitiesV2,
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            nativeThreadGeneration: yield* Ref.make(0),
            holdFirstTurn: started,
            releaseFirstTurn: release,
            holdRunOrdinal: 2,
          }),
        ]);
        const threadId = ThreadId.make(`thread:scheduled-fresh-switch:${key}`);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const send = (name: string, modelSelection: ModelSelection, scheduled: boolean) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`command:scheduled-fresh-switch:${key}:${name}`),
              threadId,
              messageId: MessageId.make(`message:scheduled-fresh-switch:${key}:${name}`),
              text: name,
              attachments: [],
              modelSelection,
              dispatchMode: { type: "queue_after_active" },
              ...(scheduled
                ? {
                    scheduledTaskId: ScheduledTaskId.make(`scheduled-fresh-switch-${key}`),
                    freshContext: true,
                  }
                : {}),
            });
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:scheduled-fresh-switch:${key}:create`),
            threadId,
            projectId: ProjectId.make(`project:scheduled-fresh-switch:${key}`),
            title: "Switch after a scheduled fresh run",
            modelSelection: CLAUDE_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* send("user-first", CLAUDE_MODEL_SELECTION, false);
          yield* worker.drain();
          yield* waitForIdle(threadId);
          // The schedule's fresh session runs on the provider the user switches to next.
          yield* send("scheduled-report", CODEX_MODEL_SELECTION, true);
          yield* Deferred.await(started);
          if (queued) yield* send("user-second", CODEX_MODEL_SELECTION, false);
          yield* Deferred.succeed(release, undefined);
          yield* worker.drain();
          yield* waitForIdle(threadId);
          if (!queued) {
            yield* send("user-second", CODEX_MODEL_SELECTION, false);
            yield* worker.drain();
            yield* waitForIdle(threadId);
          }
          const turns = yield* Ref.get(capturedTurns);
          const turnFor = (name: string) => turns.find((turn) => turn.text.endsWith(name))!;
          const switched = turnFor("user-second");
          assert.equal(switched.driver, CODEX_DRIVER);
          assert.notEqual(switched.providerThreadId, turnFor("scheduled-report").providerThreadId);
          assert.include(switched.text, "user-first");
          assert.notInclude(switched.text, "scheduled-report");
          const projection = yield* orchestrator.getThreadProjection(threadId);
          const switchedRun = projection.runs.find(
            (run) => run.userMessageId === `message:scheduled-fresh-switch:${key}:user-second`,
          )!;
          assert.equal(
            projection.contextTransfers.find((transfer) => transfer.targetRunId === switchedRun.id)
              ?.sourceProviderInstanceId,
            CLAUDE_MODEL_SELECTION.instanceId,
          );
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: `scheduled-fresh-switch-${key}`,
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
    "keeps the post-clear conversation when the pre-clear session's background task settles",
    () =>
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("fresh-context-old-session-wake");
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const backgroundWork = yield* Ref.make(false);
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            backgroundWork,
            nativeThreadGeneration: yield* Ref.make(0),
            holdFirstTurn: started,
            releaseFirstTurn: release,
          }),
        ]);
        const threadId = ThreadId.make("thread:fresh-context-old-session-wake");
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const dispatch = (name: string, freshContext = false) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`command:fresh-context-old-session-wake:${name}`),
              threadId,
              messageId: MessageId.make(`message:fresh-context-old-session-wake:${name}`),
              text: name,
              attachments: [],
              modelSelection: CLAUDE_MODEL_SELECTION,
              dispatchMode: { type: "queue_after_active" },
              ...(freshContext ? { freshContext: true } : {}),
            });
          const send = (name: string) =>
            Effect.gen(function* () {
              yield* dispatch(name);
              yield* worker.drain();
              yield* waitForIdle(threadId);
            });
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:fresh-context-old-session-wake:create"),
            threadId,
            projectId: ProjectId.make("project:fresh-context-old-session-wake"),
            title: "Fresh context with an old session's background task",
            modelSelection: CLAUDE_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* dispatch("before-clear");
          yield* Deferred.await(started);
          // Queued behind a running turn, the fresh run starts without waiting for its background work.
          yield* dispatch("after-clear", true);
          // The turn ends with a run_in_background command still running in its session.
          yield* Ref.set(backgroundWork, true);
          yield* Deferred.succeed(release, undefined);
          yield* worker.drain();
          yield* waitForIdle(threadId);
          yield* send("after-clear-reply");
          const turns = () => Ref.get(capturedTurns);
          const turnFor = (all: ReadonlyArray<CapturedTurn>, name: string) =>
            all.find((turn) => turn.text.endsWith(name))!;
          const oldProviderThreadId = turnFor(yield* turns(), "before-clear").providerThreadId;
          assert.notEqual(
            turnFor(yield* turns(), "after-clear").providerThreadId,
            oldProviderThreadId,
          );
          assert.equal(
            turnFor(yield* turns(), "after-clear-reply").nativeThreadId,
            turnFor(yield* turns(), "after-clear").nativeThreadId,
          );
          // The old Claude session reports its background task settled, as on task_notification.
          const oldProviderThread = (yield* orchestrator.getThreadProjection(
            threadId,
          )).providerThreads.find((providerThread) => providerThread.id === oldProviderThreadId)!;
          const settledAt = yield* DateTime.now;
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("event:fresh-context-old-session-wake:old-session-settled"),
                type: "provider-thread.updated",
                threadId,
                occurredAt: settledAt,
                payload: { ...oldProviderThread, pendingBackgroundTasks: [], updatedAt: settledAt },
              },
            ],
          });
          yield* send("next-user-message");
          const all = yield* turns();
          assert.equal(
            turnFor(all, "next-user-message").nativeThreadId,
            turnFor(all, "after-clear").nativeThreadId,
          );
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: "fresh-context-old-session-wake",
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

  it.live.each(["return", "steer", "restart"] as const)(
    "keeps a scheduled fresh session's thread apart from the conversation on a provider %s",
    (path) =>
      Effect.gen(function* () {
        const name = `scheduled-fresh-provider-${path}`;
        const cwd = yield* checkpointWorkspace(name);
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const started = yield* Deferred.make<void>();
        const failResumeOnce = yield* Ref.make(false);
        // Another Codex account resumes the same native history after a session restart.
        const alternateSelection: ModelSelection = {
          ...CODEX_MODEL_SELECTION,
          instanceId: ProviderInstanceId.make("codex-alternate"),
        };
        const adapters = [
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            nativeThreadGeneration: yield* Ref.make(0),
          }),
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilitiesV2,
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            // Claude queues a steer that switches provider; Codex restarts its turn for one.
            ...(path === "return"
              ? {}
              : { holdFirstTurn: started, holdRunOrdinal: path === "steer" ? 4 : 2 }),
          }),
          makeTestAdapter({
            instanceId: alternateSelection.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilitiesV2,
            modelSelection: alternateSelection,
            responseByRunOrdinal: {},
            capturedTurns,
            failResumeOnce,
            // A replacement session gets a new native id, as Codex does.
            nativeThreadGeneration: yield* Ref.make(0),
          }),
        ];
        const layerRegistry = Layer.succeed(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
            get: (instanceId) => {
              const adapter = adapters.find((candidate) => candidate.instanceId === instanceId);
              return adapter === undefined
                ? Effect.fail(
                    new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId }),
                  )
                : Effect.succeed(adapter);
            },
            list: () => Effect.succeed(adapters.map((adapter) => adapter.instanceId)),
            getMetadata: (instanceId) => {
              const adapter = adapters.find((candidate) => candidate.instanceId === instanceId);
              return adapter === undefined
                ? Effect.fail(
                    new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId }),
                  )
                : Effect.succeed({
                    driver: adapter.driver,
                    continuationKey:
                      adapter.driver === CODEX_DRIVER
                        ? "codex:shared-native-account-history"
                        : `${adapter.driver}:${instanceId}`,
                    enabled: true,
                    capabilities:
                      adapter.driver === CODEX_DRIVER
                        ? CodexProviderCapabilitiesV2
                        : ClaudeProviderCapabilitiesV2,
                  });
            },
          }),
        );
        // The user's provider, which runs the schedule; the steer moves the schedule to the other.
        const home = path === "return" ? CLAUDE_MODEL_SELECTION : CODEX_MODEL_SELECTION;
        const homeDriver = path === "return" ? CLAUDE_DRIVER : CODEX_DRIVER;
        const threadId = ThreadId.make(`thread:${name}`);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const dispatch = (
            key: string,
            modelSelection: ModelSelection,
            options: Partial<
              Pick<
                Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
                | "dispatchMode"
                | "scheduledTaskId"
                | "freshContext"
                | "notification"
                | "createdBy"
                | "creationSource"
              >
            > = {},
          ) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`command:${name}:${key}`),
              threadId,
              messageId: MessageId.make(`message:${name}:${key}`),
              text: key,
              attachments: [],
              modelSelection,
              dispatchMode: { type: "queue_after_active" },
              ...options,
            });
          const settle = Effect.gen(function* () {
            yield* worker.drain();
            yield* waitForIdle(threadId);
          });
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:${name}:create`),
            threadId,
            projectId: ProjectId.make(`project:${name}`),
            title: "Scheduled fresh session beside the conversation",
            modelSelection: home,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* dispatch("user-first", home);
          yield* settle;
          const scheduled = {
            scheduledTaskId: ScheduledTaskId.make(name),
            freshContext: true,
          } as const;
          const turnFor = (text: string) =>
            Ref.get(capturedTurns).pipe(
              Effect.map((turns) => turns.find((turn) => turn.text.endsWith(text))!),
            );
          if (path === "return") {
            yield* dispatch("scheduled", CLAUDE_MODEL_SELECTION, scheduled);
            yield* settle;
            yield* dispatch("on-codex", CODEX_MODEL_SELECTION);
            yield* settle;
            yield* dispatch("back-on-claude", CLAUDE_MODEL_SELECTION);
            yield* settle;
            const back = yield* turnFor("back-on-claude");
            // The schedule's native session never saw the user's first message.
            assert.equal(back.nativeThreadId, (yield* turnFor("user-first")).nativeThreadId);
            assert.include(back.text, "]\non-codex");
            return;
          }
          // The steer's target already holds the user's conversation, and the steer lands on a
          // later wake of the session rather than its first run.
          if (path === "steer") {
            yield* dispatch("user-on-claude-first", CLAUDE_MODEL_SELECTION);
            yield* settle;
            yield* dispatch("scheduled", home, scheduled);
            yield* settle;
          }
          yield* dispatch(
            path === "steer" ? "wake" : "scheduled",
            home,
            path === "steer"
              ? {
                  notification: {
                    source: { kind: "monitor" },
                    outcome: "updated",
                    summary: "wake",
                  },
                  createdBy: "agent",
                  creationSource: "server",
                }
              : { ...scheduled, dispatchMode: { type: "start_immediately" } },
          );
          yield* Deferred.await(started);
          yield* worker.drain();
          const running = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
          const now = yield* DateTime.now;
          const providerTurn = {
            id: ProviderTurnId.make(`provider-turn:${name}:scheduled`),
            providerThreadId: running.providerThreadId!,
            nodeId: running.rootNodeId!,
            runAttemptId: running.activeAttemptId!,
            nativeTurnRef: null,
            ordinal: 1,
            status: "running" as const,
            startedAt: now,
            completedAt: null,
          };
          yield* eventSink.write({
            events: [
              {
                id: EventId.make(`event:${name}:scheduled-running`),
                type: "provider-turn.updated",
                threadId,
                runId: running.id,
                nodeId: running.rootNodeId!,
                driver: homeDriver,
                providerInstanceId: home.instanceId,
                occurredAt: now,
                payload: providerTurn,
              },
            ],
          });
          const restartedCompleted = yield* orchestrator.streamStoredEvents.pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.runId === running.id &&
                event.payload.status === "completed",
            ),
            Stream.runHead,
            Effect.forkScoped,
          );
          // The other account's new session cannot resume the history, so it recovers from a summary.
          if (path === "restart") yield* Ref.set(failResumeOnce, true);
          const steerText = path === "steer" ? "steer-to-claude" : "steer-to-other-account";
          yield* dispatch(
            steerText,
            path === "steer" ? CLAUDE_MODEL_SELECTION : alternateSelection,
            { dispatchMode: { type: "steer_active", targetRunId: running.id } },
          );
          const steered = yield* orchestrator.getThreadProjection(threadId);
          const attempt = steered.attempts.find((source) => source.id === running.activeAttemptId)!;
          const interruptedAt = yield* DateTime.now;
          yield* eventSink.write({
            events: [
              {
                id: EventId.make(`event:${name}:scheduled-interrupted`),
                type: "provider-turn.updated",
                threadId,
                runId: running.id,
                nodeId: running.rootNodeId!,
                driver: homeDriver,
                providerInstanceId: home.instanceId,
                occurredAt: interruptedAt,
                payload: { ...providerTurn, status: "interrupted", completedAt: interruptedAt },
              },
              {
                id: EventId.make(`event:${name}:scheduled-attempt-interrupted`),
                type: "run-attempt.updated",
                threadId,
                runId: running.id,
                nodeId: running.rootNodeId!,
                providerInstanceId: home.instanceId,
                occurredAt: interruptedAt,
                payload: { ...attempt, status: "interrupted", completedAt: interruptedAt },
              },
            ],
          });
          yield* worker.drain();
          yield* Fiber.join(restartedCompleted);
          const restarted = yield* turnFor(steerText);
          assert.equal(restarted.driver, path === "steer" ? CLAUDE_DRIVER : CODEX_DRIVER);
          // The handoff carries the schedule's own prompt, not the user's chat before it.
          assert.include(restarted.text, "not the user typing in this chat.]\n\nscheduled\n");
          assert.notInclude(restarted.text, "]\nuser-first\n");
          if (path === "restart") {
            assert.isFalse(yield* Ref.get(failResumeOnce));
            return;
          }
          assert.notEqual(
            restarted.providerThreadId,
            (yield* turnFor("user-on-claude-first")).providerThreadId,
          );
          assert.notInclude(restarted.text, "user-on-claude-first");
          // The new row still starts at the schedule, so the wake stays in its session.
          const moved = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(
            moved.providerThreads.find((thread) => thread.id === restarted.providerThreadId)
              ?.firstRunOrdinal,
            moved.runs.find(
              (run) => run.userMessageId === MessageId.make(`message:${name}:scheduled`),
            )?.ordinal,
          );
          // The user's next Claude message continues their conversation, not the schedule's.
          yield* dispatch("user-on-claude", CLAUDE_MODEL_SELECTION);
          yield* settle;
          assert.notEqual(
            (yield* turnFor("user-on-claude")).providerThreadId,
            restarted.providerThreadId,
          );
        }).pipe(
          Effect.scoped,
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name,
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

  it.live.each([
    { name: "compacted-since-usage", at: "after", resumes: true },
    { name: "compacted-with-usage", at: "with", resumes: true },
    // With no usage report, the transcript the compaction replaced no longer counts.
    { name: "compacted-unmeasured", at: "after", unmeasured: true, resumes: true },
    // A 0 count measured nothing; the summary the session kept still fills its window.
    {
      name: "compacted-to-summary",
      at: "after",
      afterTokenCount: 0,
      summary: "s".repeat(64_000),
      resumes: false,
    },
  ] as const)("returns to a native session compacted $at its last reported usage ($name)", (row) =>
    Effect.gen(function* () {
      const name = row.name;
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const generation = yield* Ref.make(0);
      const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilitiesV2,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: "unmeasured" in row ? { 1: "r".repeat(64_000) } : {},
          capturedTurns,
          nativeThreadGeneration: generation,
          getModelContextWindow: () => 32_000,
          tokenUsageByRunOrdinal:
            "unmeasured" in row ? {} : { 1: { usedTokens: 30_000, maxTokens: 32_000 } },
        }),
        makeTestAdapter({
          instanceId: CODEX_MODEL_SELECTION.instanceId,
          driver: CODEX_DRIVER,
          capabilities: CodexProviderCapabilitiesV2,
          modelSelection: CODEX_MODEL_SELECTION,
          responseByRunOrdinal: {},
          capturedTurns,
        }),
      ]);
      const threadId = ThreadId.make(`thread:${name}`);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const send = (key: string, modelSelection: ModelSelection) =>
          Effect.gen(function* () {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`command:${name}:${key}`),
              threadId,
              messageId: MessageId.make(`message:${name}:${key}`),
              text: key,
              attachments: [],
              modelSelection,
              dispatchMode: { type: "queue_after_active" },
            });
            yield* worker.drain();
            yield* waitForIdle(threadId);
          });
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`command:${name}:create`),
          threadId,
          projectId: ProjectId.make(`project:${name}`),
          title: "Compacted since its usage",
          modelSelection: CLAUDE_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        yield* send("claude-first", CLAUDE_MODEL_SELECTION);
        // The session compacts after its last usage report and reports no new count.
        const first = yield* orchestrator.getThreadProjection(threadId);
        const run = first.runs.at(-1)!;
        const reportedAt =
          first.providerTurns.find((turn) => turn.tokenUsage)?.tokenUsage?.updatedAt ??
          DateTime.formatIso(yield* DateTime.now);
        const compactedAt =
          row.at === "with"
            ? DateTime.makeUnsafe(reportedAt)
            : DateTime.add(DateTime.makeUnsafe(reportedAt), { seconds: 1 });
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`event:${name}:compaction`),
              type: "turn-item.updated",
              threadId,
              runId: run.id,
              nodeId: run.rootNodeId!,
              occurredAt: compactedAt,
              payload: {
                id: TurnItemId.make(`item:${name}:compaction`),
                threadId,
                runId: run.id,
                nodeId: run.rootNodeId,
                providerThreadId: run.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: Math.max(...first.turnItems.map((item) => item.ordinal)) + 1,
                status: "completed",
                title: null,
                startedAt: compactedAt,
                completedAt: compactedAt,
                updatedAt: compactedAt,
                type: "compaction",
                driver: CLAUDE_DRIVER,
                ...("afterTokenCount" in row ? { afterTokenCount: row.afterTokenCount } : {}),
                ...("summary" in row ? { summary: row.summary } : {}),
              },
            },
          ],
        });
        yield* send("on-codex", CODEX_MODEL_SELECTION);
        yield* send("back-on-claude", CLAUDE_MODEL_SELECTION);
        const turns = yield* Ref.get(capturedTurns);
        const back = turns.find((turn) => turn.text.endsWith("back-on-claude"))!;
        // The pre-compaction count would leave no room for the Codex turn and replace the session.
        assert.equal(yield* Ref.get(generation), row.resumes ? 1 : 2);
        assert.equal(
          back.nativeThreadId ===
            turns.find((turn) => turn.text.endsWith("claude-first"))!.nativeThreadId,
          row.resumes,
        );
        assert.include(back.text, row.resumes ? "]\non-codex" : "on-codex");
        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.isNull(
          projection.providerThreads.find((thread) => thread.id === run.providerThreadId)!
            .contextUsage ?? null,
        );
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name,
              runtimePolicyOverride: {
                cwd: process.cwd(),
                approvalPolicy: "never",
                sandboxPolicy: { type: "readOnly" },
              },
            },
            layerRegistry,
          ),
        ),
      );
    }),
  );

  it.live("keeps the thread a queued fresh run reserved for that run", () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("fresh-context-reserved");
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilitiesV2,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: {},
          capturedTurns,
          nativeThreadGeneration: yield* Ref.make(0),
          holdFirstTurn: started,
          releaseFirstTurn: release,
          holdRunOrdinal: 2,
        }),
        makeTestAdapter({
          instanceId: CODEX_MODEL_SELECTION.instanceId,
          driver: CODEX_DRIVER,
          capabilities: CodexProviderCapabilitiesV2,
          modelSelection: CODEX_MODEL_SELECTION,
          responseByRunOrdinal: {},
          capturedTurns,
          nativeThreadGeneration: yield* Ref.make(0),
        }),
      ]);
      const reservedThreadId = ThreadId.make("thread:fresh-context-reserved");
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
            commandId: CommandId.make(`command:fresh-context-reserved:${name}`),
            threadId: reservedThreadId,
            messageId: MessageId.make(`message:fresh-context-reserved:${name}`),
            text: `Prompt ${name}`,
            attachments: [],
            modelSelection,
            ...options,
            dispatchMode: { type: "queue_after_active" },
          });
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:fresh-context-reserved:create"),
          threadId: reservedThreadId,
          projectId: ProjectId.make("project:fresh-context-reserved"),
          title: "Fresh context reserved",
          modelSelection: CODEX_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        yield* send("zero", CODEX_MODEL_SELECTION);
        yield* worker.drain();
        yield* waitForIdle(reservedThreadId);
        yield* send("alpha", CLAUDE_MODEL_SELECTION);
        yield* Deferred.await(started);
        yield* worker.drain();
        // Queued while no fresh run has started: gamma binds to zero's Codex thread, and
        // delta reserves its own. Once beta starts, gamma must not take delta's thread.
        yield* send("beta", CLAUDE_MODEL_SELECTION, { freshContext: true });
        yield* send("gamma", CODEX_MODEL_SELECTION);
        yield* send("delta", CODEX_MODEL_SELECTION, { freshContext: true });
        yield* Deferred.succeed(release, undefined);
        yield* worker.drain();
        yield* waitForIdle(reservedThreadId);
        yield* worker.drain();
        const turns = yield* Ref.get(capturedTurns);
        const turnFor = (name: string) =>
          turns.find((turn) => turn.text.endsWith(`Prompt ${name}`))!;

        assert.notEqual(turnFor("gamma").providerThreadId, turnFor("zero").providerThreadId);
        assert.notEqual(turnFor("delta").providerThreadId, turnFor("gamma").providerThreadId);
        assert.notEqual(turnFor("delta").nativeThreadId, turnFor("gamma").nativeThreadId);
        assert.equal(turnFor("delta").text, "Prompt delta");
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name: "fresh-context-reserved",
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

  // regression: #21314 a queued PR update must follow the provider that took over the thread
  it.live.each([
    ["automatic", "Claude"],
    ["queue.resume", "compatible Codex"],
    ["queue.resume", "broken compatible Codex"],
  ] as const)(
    "delivers a queued PR update on the current provider through %s (%s)",
    ([delivery, target]) =>
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace(`pr-wake-${delivery}`);
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const compatible = target !== "Claude";
        const broken = target === "broken compatible Codex";
        const generation = yield* Ref.make(0);
        const selection = {
          ...(compatible
            ? { ...CODEX_MODEL_SELECTION, instanceId: ProviderInstanceId.make("codex-alternate") }
            : CLAUDE_MODEL_SELECTION),
          options: [{ id: "reasoningEffort", value: "low" }],
        };
        const targetCapabilities = compatible
          ? {
              ...CodexProviderCapabilitiesV2,
              context: {
                ...CodexProviderCapabilitiesV2.context,
                canConsumeHandoffSummaries: broken,
              },
            }
          : ClaudeProviderCapabilitiesV2;
        const adapters = [
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilitiesV2,
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            holdFirstTurn: started,
            releaseFirstTurn: release,
            failedRunOrdinals: new Set([1]),
            ...(broken
              ? { brokenRunOrdinals: new Set([1]), nativeThreadGeneration: generation }
              : {}),
            failure: makeProviderFailure({
              message: "Usage limit reached",
              class: "usage_limit",
              code: "usage_limit",
            }),
          }),
          makeTestAdapter({
            instanceId: selection.instanceId,
            driver: compatible ? CODEX_DRIVER : CLAUDE_DRIVER,
            capabilities: targetCapabilities,
            modelSelection: selection,
            responseByRunOrdinal: {},
            capturedTurns,
            ...(broken
              ? { brokenRunOrdinals: new Set<number>(), nativeThreadGeneration: generation }
              : {}),
          }),
        ];
        const layerRegistry = compatible
          ? Layer.succeed(
              ProviderAdapterRegistry.ProviderAdapterRegistryV2,
              ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
                get: (instanceId) => {
                  const adapter = adapters.find((candidate) => candidate.instanceId === instanceId);
                  return adapter === undefined
                    ? Effect.fail(
                        new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({
                          instanceId,
                        }),
                      )
                    : Effect.succeed(adapter);
                },
                list: () => Effect.succeed(adapters.map((adapter) => adapter.instanceId)),
                getMetadata: (instanceId) =>
                  Effect.succeed({
                    driver: CODEX_DRIVER,
                    continuationKey: "codex:shared-native-account-history",
                    enabled: true,
                    capabilities:
                      instanceId === selection.instanceId
                        ? targetCapabilities
                        : CodexProviderCapabilitiesV2,
                  }),
              }),
            )
          : ProviderAdapterRegistry.layerFromAdapters(adapters);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const dispatch = (text: string, modelSelection: ModelSelection) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(text),
              messageId: MessageId.make(text),
              threadId,
              text,
              modelSelection,
              attachments: [],
              createdBy: "user",
              creationSource: "web",
              dispatchMode: { type: "start_immediately" },
            });
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create"),
            threadId,
            projectId,
            createdBy: "user",
            creationSource: "web",
            title: "PR wake",
            modelSelection: CODEX_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* dispatch("Original work", CODEX_MODEL_SELECTION);
          yield* Deferred.await(started);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("wake"),
            messageId: MessageId.make("wake"),
            threadId,
            text: "Review the new PR comments",
            attachments: [],
            createdBy: "agent",
            creationSource: "server",
            dispatchMode: { type: "queue_after_active" },
            notification: {
              source: { kind: "monitor" },
              outcome: "updated",
              summary: "New PR comments",
            },
          });
          const [active, wake] = (yield* orchestrator.getThreadProjection(threadId)).runs;
          assert.isDefined(active);
          assert.isDefined(wake);
          assert.equal(wake.status, "queued");
          yield* Deferred.succeed(release, undefined);
          yield* orchestrator.streamStoredEvents.pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.runId === active.id &&
                event.payload.status === "failed",
            ),
            Stream.runHead,
          );
          yield* worker.drain();

          if (delivery === "automatic") {
            yield* dispatch("Take over the work", selection);
          } else {
            yield* orchestrator.dispatch({
              type: "thread.model-selection.set",
              commandId: CommandId.make("select"),
              threadId,
              modelSelection: selection,
            });
            yield* orchestrator.dispatch({
              type: "queue.resume",
              commandId: CommandId.make("resume"),
              threadId,
            });
          }
          yield* orchestrator.streamStoredEvents.pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.runId === wake.id &&
                (event.payload.status === "completed" || event.payload.status === "failed"),
            ),
            Stream.runHead,
          );
          yield* worker.drain();
          const after = yield* orchestrator.getThreadProjection(threadId);
          const turns = yield* Ref.get(capturedTurns);
          assert.lengthOf(turns, delivery === "automatic" ? 3 : 2);
          const executed = turns.at(-1)!;
          assert.equal(executed.driver, compatible ? CODEX_DRIVER : CLAUDE_DRIVER);
          assert.include(executed.text, "Review the new PR comments");
          assert.deepEqual(executed.modelSelection, selection);
          assert.deepEqual(after.thread.modelSelection, selection);
          const delivered = after.runs.find((run) => run.id === wake.id)!;
          assert.equal(delivered.status, "completed");
          assert.deepEqual(delivered.modelSelection, selection);
          assert.equal(delivered.providerInstanceId, selection.instanceId);
          assert.equal(delivered.providerThreadId, executed.providerThreadId);
          assert.equal(after.thread.activeProviderThreadId, delivered.providerThreadId);
          if (delivery === "automatic") {
            assert.equal(executed.providerThreadId, turns[1]!.providerThreadId);
            assert.equal(executed.nativeThreadId, turns[1]!.nativeThreadId);
          }
          if (broken) {
            assert.notEqual(executed.nativeThreadId, turns[0]!.nativeThreadId);
            assert.isFalse(executed.nativeThreadHasTurns);
            assert.include(executed.text, "Original work");
          }
          if (compatible && !broken) {
            assert.equal(executed.nativeThreadId, turns[0]!.nativeThreadId);
            assert.isEmpty(after.contextHandoffs);
          }
          assert.equal(
            after.providerThreads.find((entry) => entry.id === delivered.providerThreadId)
              ?.providerInstanceId,
            selection.instanceId,
          );
          assert.equal(
            after.turnItems.find(
              (entry) => entry.type === "notification" && entry.runId === wake.id,
            )?.providerThreadId,
            delivered.providerThreadId,
          );
          const attempt = after.attempts.find((entry) => entry.id === delivered.activeAttemptId);
          const root = after.nodes.find((entry) => entry.id === delivered.rootNodeId);
          assert.equal(attempt?.providerInstanceId, selection.instanceId);
          assert.equal(attempt?.providerThreadId, delivered.providerThreadId);
          assert.equal(root?.providerThreadId, delivered.providerThreadId);
          assert.equal(
            after.checkpointScopes.find((entry) => entry.id === root?.checkpointScopeId)
              ?.providerThreadId,
            delivered.providerThreadId,
          );
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              { name: `pr-wake-${delivery}`, runtimePolicyOverride: { cwd } },
              layerRegistry,
            ),
          ),
        );
      }),
  );

  it.live("fails an unsupported queued handoff and advances to the next queued provider", () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("queued-handoff-rejection");
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const started = yield* Deferred.make<void>();
      const rejectedThreadId = ThreadId.make("thread:queued-handoff-rejection");
      const rejectedMessageId = MessageId.make("message:queued-handoff-rejection:claude");
      const unsupportedClaudeCapabilities = {
        ...ClaudeProviderCapabilitiesV2,
        context: {
          ...ClaudeProviderCapabilitiesV2.context,
          canConsumeHandoffSummaries: false,
        },
      };
      const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: CODEX_MODEL_SELECTION.instanceId,
          driver: CODEX_DRIVER,
          capabilities: CodexProviderCapabilitiesV2,
          modelSelection: CODEX_MODEL_SELECTION,
          responseByRunOrdinal: { 3: "Later Codex queued turn complete" },
          capturedTurns,
          holdFirstTurn: started,
        }),
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: unsupportedClaudeCapabilities,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: {},
          capturedTurns,
        }),
      ]);
      const projection = yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:queued-handoff-rejection:create"),
          threadId: rejectedThreadId,
          projectId: ProjectId.make("project:queued-handoff-rejection"),
          title: "Queued handoff rejection",
          modelSelection: CODEX_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:queued-handoff-rejection:first"),
          threadId: rejectedThreadId,
          messageId: MessageId.make("message:queued-handoff-rejection:first"),
          text: "First Codex turn",
          attachments: [],
          modelSelection: CODEX_MODEL_SELECTION,
          dispatchMode: { type: "start_immediately" },
        });
        yield* Deferred.await(started);
        const active = yield* orchestrator.getThreadProjection(rejectedThreadId);
        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("event:queued-handoff-rejection:existing-item"),
              type: "turn-item.updated",
              threadId: rejectedThreadId,
              runId: active.runs[0]!.id,
              nodeId: active.runs[0]!.rootNodeId!,
              providerInstanceId: CODEX_MODEL_SELECTION.instanceId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make("turn-item:queued-handoff-rejection:existing-item"),
                threadId: rejectedThreadId,
                runId: active.runs[0]!.id,
                nodeId: active.runs[0]!.rootNodeId!,
                providerThreadId: active.runs[0]!.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 150,
                status: "completed",
                title: null,
                inputIntent: "turn_start",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                type: "user_message",
                messageId: rejectedMessageId,
                text: "Unsupported Claude turn",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
              },
            },
          ],
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:queued-handoff-rejection:claude"),
          threadId: rejectedThreadId,
          messageId: rejectedMessageId,
          text: "Unsupported Claude turn",
          attachments: [],
          modelSelection: CLAUDE_MODEL_SELECTION,
          dispatchMode: { type: "queue_after_active" },
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:queued-handoff-rejection:later"),
          threadId: rejectedThreadId,
          messageId: MessageId.make("message:queued-handoff-rejection:later"),
          text: "Later Codex turn",
          attachments: [],
          modelSelection: CODEX_MODEL_SELECTION,
          dispatchMode: { type: "queue_after_active" },
        });
        const queued = yield* orchestrator.getThreadProjection(rejectedThreadId);
        assert.deepEqual(
          queued.runs.map((run) => run.status),
          ["running", "queued", "queued"],
        );
        const queuedItem = queued.turnItems.find(
          (item) => item.type === "user_message" && item.messageId === rejectedMessageId,
        );
        assert.equal(queuedItem?.runId, queued.runs[1]?.id);
        assert.equal(queuedItem?.providerThreadId, queued.runs[1]?.providerThreadId);
        assert.equal(queuedItem?.status, "pending");
        assert.isNull(queuedItem?.startedAt);
        assert.isNull(queuedItem?.completedAt);
        assert.isFalse(queued.visibleTurnItems.some((row) => row.item.id === queuedItem?.id));
        const queuedSequence = yield* eventSink.latestSequence({ threadId: rejectedThreadId });
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("event:queued-handoff-rejection:first-complete"),
              type: "run.updated",
              threadId: rejectedThreadId,
              runId: queued.runs[0]!.id,
              providerInstanceId: CODEX_MODEL_SELECTION.instanceId,
              occurredAt: now,
              payload: { ...queued.runs[0]!, status: "completed", completedAt: now },
            },
          ],
        });
        yield* orchestrator.resumeQueuedRuns;
        yield* orchestrator.streamStoredEvents.pipe(
          Stream.filter(
            (event) =>
              event.event.type === "run.updated" &&
              event.event.runId === queued.runs[2]?.id &&
              event.event.payload.status === "completed",
          ),
          Stream.runHead,
        );
        yield* worker.drain();
        // Clients whose bounded snapshot omitted the hidden queued item must
        // receive it while the run is still queued, before it fails.
        const throughSequence = yield* eventSink.latestSequence({ threadId: rejectedThreadId });
        const failureEvents = yield* eventSink
          .stream({ threadId: rejectedThreadId, afterSequence: queuedSequence })
          .pipe(
            Stream.takeUntil((stored) => stored.sequence === throughSequence),
            Stream.map(({ event }) => event),
            Stream.filter((event) => event.runId === queued.runs[1]!.id),
            Stream.runCollect,
          );
        const republished = failureEvents.findIndex(
          (event) =>
            event.type === "turn-item.updated" &&
            event.payload.type === "user_message" &&
            event.payload.messageId === rejectedMessageId,
        );
        assert.isAtLeast(republished, 0);
        const restored = failureEvents[republished];
        assert.equal(restored?.type, "turn-item.updated");
        if (restored?.type === "turn-item.updated") {
          assert.deepEqual(restored.payload, {
            ...queuedItem,
            // Its run is now the second one, so it moves into that run's positions.
            ordinal: 2_000_001,
            status: "failed",
            completedAt: restored.occurredAt,
            updatedAt: restored.occurredAt,
          });
        }
        assert.isBelow(
          republished,
          failureEvents.findIndex(
            (event) => event.type === "run.updated" && event.payload.status === "failed",
          ),
        );
        return yield* orchestrator.getThreadProjection(rejectedThreadId);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name: "queued-handoff-rejection",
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
      assert.deepEqual(
        projection.runs.map((run) => run.status),
        ["completed", "failed", "completed"],
      );
      assert.equal(projection.runs[1]?.queuePosition, null);
      assert.equal(
        projection.attempts.find((attempt) => attempt.runId === projection.runs[1]?.id)?.status,
        "failed",
      );
      assert.equal(
        projection.nodes.find((node) => node.runId === projection.runs[1]?.id)?.status,
        "failed",
      );
      assert.equal(projection.thread.providerInstanceId, CODEX_MODEL_SELECTION.instanceId);
      assert.lengthOf(projection.contextHandoffs, 1);
      assert.include((yield* Ref.get(capturedTurns)).at(-1)!.text, "Unsupported Claude turn");
      const failureItem = projection.turnItems.find(
        (item) => item.type === "error" && item.runId === projection.runs[1]?.id,
      );
      assert.equal(
        failureItem?.type === "error" ? failureItem.failure.code : null,
        "context_handoff_unsupported",
      );
      assert.isBelow(
        projection.turnItems.find(
          (item) => item.type === "user_message" && item.messageId === rejectedMessageId,
        )!.ordinal,
        failureItem!.ordinal,
      );
      assert.isTrue(
        projection.visibleTurnItems.some(
          ({ item }) => item.type === "user_message" && item.messageId === rejectedMessageId,
        ),
      );
      assert.deepEqual(
        (yield* Ref.get(capturedTurns)).map((turn) => turn.driver),
        [CODEX_DRIVER, CODEX_DRIVER],
      );
    }),
  );

  const importedFailureScenario = (queueBeforeFailure: boolean) =>
    Effect.scoped(
      Effect.gen(function* () {
        const importedThreadId = ThreadId.make("thread:provider-switch:legacy-import");
        const importedProjectId = ProjectId.make("project:provider-switch:legacy-import");
        const failedPrompt = "This first provider attempt should fail.";
        const recoveryPrompt = "What was the imported release marker?";
        const cwd = yield* checkpointWorkspace("provider-switch-legacy-import");
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const firstTurnStarted = yield* Deferred.make<void>();
        const releaseFirstTurn = yield* Deferred.make<void>();
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: ProviderInstanceId.make("codex"),
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilitiesV2,
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            failedRunOrdinals: new Set([1]),
            ...(queueBeforeFailure ? { holdFirstTurn: firstTurnStarted, releaseFirstTurn } : {}),
          }),
          makeTestAdapter({
            instanceId: ProviderInstanceId.make("claudeAgent"),
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: { 2: "The imported release marker is violet." },
            capturedTurns,
          }),
        ]);
        const layerDatabase = SqlitePersistence.layerMemory;
        const layerEventStoreProvided = EventStore.layer.pipe(Layer.provideMerge(layerDatabase));
        const layerProjectionStoreProvided = ProjectionStore.layer.pipe(
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provideMerge(layerDatabase),
        );
        const layerStoresProvided = Layer.mergeAll(
          layerDatabase,
          layerEventStoreProvided,
          layerProjectionStoreProvided,
        );
        const layerEventSinkProvided = EventSink.layer.pipe(Layer.provide(layerStoresProvided));
        const layerImporterProvided = LegacyV1ThreadImporter.layer.pipe(
          Layer.provide(Layer.mergeAll(layerStoresProvided, layerEventSinkProvided)),
        );
        const layerMaintenanceProvided = ProjectionReplay.layer.pipe(
          Layer.provide(layerStoresProvided),
        );
        const layerOrchestratorProvided = ProviderReplayHarness.layerWithRegistry(
          {
            name: "provider-switch-legacy-import",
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
          { databaseLayer: layerDatabase },
        );
        const layerTest = Layer.mergeAll(
          layerStoresProvided,
          layerImporterProvided,
          layerMaintenanceProvided,
          layerOrchestratorProvided,
        );

        const projection = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const importer = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
          const maintenance = yield* ProjectionReplay.ProjectionReplay;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;

          yield* sql`
        INSERT INTO projection_projects (
          project_id,
          title,
          workspace_root,
          default_model_selection_json,
          scripts_json,
          created_at,
          updated_at,
          deleted_at
        ) VALUES (
          ${importedProjectId},
          'Imported provider switch project',
          ${cwd},
          '{"instanceId":"codex","model":"gpt-5.4"}',
          '[]',
          '2026-01-01T00:00:00.000Z',
          '2026-01-01T00:00:00.000Z',
          NULL
        )
      `;
          yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          branch,
          worktree_path,
          latest_turn_id,
          created_at,
          updated_at,
          archived_at,
          settled_override,
          settled_at,
          deleted_at
        ) VALUES (
          ${importedThreadId},
          ${importedProjectId},
          'Imported provider switch thread',
          '{"instanceId":"codex","model":"gpt-5.4"}',
          'full-access',
          'default',
          'main',
          ${cwd},
          NULL,
          '2026-01-01T00:00:00.000Z',
          '2026-01-01T00:00:00.000Z',
          NULL,
          NULL,
          NULL,
          NULL
        )
      `;
          yield* sql`
        INSERT INTO projection_thread_messages (
          message_id,
          thread_id,
          turn_id,
          role,
          text,
          attachments_json,
          is_streaming,
          created_at,
          updated_at
        ) VALUES
          (
            'message:provider-switch:legacy-import:user',
            ${importedThreadId},
            NULL,
            'user',
            'Remember that the imported release marker is violet.',
            '[]',
            0,
            '2026-01-01T01:00:00.000Z',
            '2026-01-01T01:00:00.000Z'
          ),
          (
            'message:provider-switch:legacy-import:assistant',
            ${importedThreadId},
            NULL,
            'assistant',
            'I will remember violet.',
            '[]',
            0,
            '2026-01-01T01:01:00.000Z',
            '2026-01-01T01:01:00.000Z'
          )
      `;

          yield* importer.reconcileShells;
          yield* maintenance.rebuild;
          yield* importer.ensureTranscript(importedThreadId);

          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:provider-switch:legacy-import:failed"),
            threadId: importedThreadId,
            messageId: MessageId.make("message:provider-switch:legacy-import:failed"),
            text: failedPrompt,
            attachments: [],
            modelSelection: CODEX_MODEL_SELECTION,
            dispatchMode: { type: "start_immediately" },
          });
          if (queueBeforeFailure) {
            yield* Deferred.await(firstTurnStarted);
          } else {
            yield* waitForIdle(importedThreadId);
          }
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:provider-switch:legacy-import:recovery"),
            threadId: importedThreadId,
            messageId: MessageId.make("message:provider-switch:legacy-import:recovery"),
            text: recoveryPrompt,
            attachments: [],
            modelSelection: CLAUDE_MODEL_SELECTION,
            dispatchMode: {
              type: queueBeforeFailure ? "queue_after_active" : "start_immediately",
            },
          });
          if (queueBeforeFailure) {
            const queued = yield* orchestrator.getThreadProjection(importedThreadId);
            assert.deepEqual(
              queued.runs.map((run) => run.status),
              ["running", "queued"],
            );
            assert.deepEqual(
              queued.contextHandoffs.map((handoff) => handoff.targetRunId),
              [queued.runs[0]?.id],
            );
            yield* Deferred.succeed(releaseFirstTurn, undefined);
            yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                (event) =>
                  event.event.type === "run.updated" &&
                  event.event.runId === queued.runs[1]?.id &&
                  event.event.payload.status === "completed",
              ),
              Stream.runHead,
            );
            yield* worker.drain();
          } else {
            yield* waitForIdle(importedThreadId);
          }
          const beforeRebuild = yield* orchestrator.getThreadProjection(importedThreadId);
          for (const attempt of beforeRebuild.attempts) {
            const nativeId = beforeRebuild.providerThreads.find(
              (thread) => thread.id === attempt.providerThreadId,
            )?.nativeThreadRef?.nativeId;
            assert.isDefined(nativeId);
            assert.equal(attempt.nativeThreadId, nativeId);
          }
          yield* maintenance.rebuild;
          const rebuilt = yield* orchestrator.getThreadProjection(importedThreadId);
          assert.deepEqual(rebuilt.attempts, beforeRebuild.attempts);
          return rebuilt;
        }).pipe(Effect.provide(layerTest));

        const turns = yield* Ref.get(capturedTurns);
        assert.deepEqual(
          projection.runs.map((run) => [run.providerInstanceId, run.status]),
          [
            ["codex", "failed"],
            ["claudeAgent", "completed"],
          ],
        );
        assert.sameDeepMembers(
          projection.contextHandoffs.map((handoff) => [
            handoff.targetRunId,
            handoff.strategy,
            handoff.status,
          ]),
          [
            [projection.runs[0]?.id, "manual_context", "ready"],
            [projection.runs[1]?.id, "manual_context", "ready"],
            [projection.runs[1]?.id, "full_thread_summary", "ready"],
          ],
        );
        const recoveryHandoff = projection.contextHandoffs.find(
          (handoff) => handoff.id === projection.runs[1]?.contextHandoffId,
        );
        assert.equal(recoveryHandoff?.strategy, "full_thread_summary");
        assert.include(recoveryHandoff?.summaryText ?? "", failedPrompt);
        if (queueBeforeFailure) {
          const handoffItem = projection.turnItems.find(
            (item) => item.type === "handoff" && item.runId === projection.runs[1]?.id,
          );
          assert.equal(
            handoffItem?.type === "handoff" ? handoffItem.contextHandoffId : null,
            recoveryHandoff?.id,
          );
        }
        assert.include(turns[1]?.text ?? "", "Context handoff (manual_context):");
        assert.include(turns[1]?.text ?? "", "imported release marker is violet");
        assert.include(turns[1]?.text ?? "", "I will remember violet.");
        assert.include(turns[1]?.text ?? "", recoveryPrompt);
        assert.include(turns[1]?.text ?? "", failedPrompt);
      }),
    );
  it.live(
    "reissues imported v1 context when a queued provider starts after the first provider fails",
    () => importedFailureScenario(true),
  );

  it.live.each([
    "immediately",
    "behind a running turn",
    "after a cancelled queued switch",
  ] as const)(
    "hands a portable fork's inherited conversation to a provider switched %s",
    (variant) =>
      Effect.gen(function* () {
        const queued = variant !== "immediately";
        const cancelled = variant === "after a cancelled queued switch";
        const key = cancelled ? "cancelled" : queued ? "queued" : "immediate";
        const cwd = yield* checkpointWorkspace(`fork-switch-history-${key}`);
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilitiesV2,
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: { 1: "The release marker is violet." },
            capturedTurns,
          }),
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            ...(queued ? { holdFirstTurn: started, releaseFirstTurn: release } : {}),
          }),
        ]);
        const sourceThreadId = ThreadId.make(`thread:fork-switch-history:${key}:source`);
        const forkThreadId = ThreadId.make(`thread:fork-switch-history:${key}:fork`);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const send = (threadId: ThreadId, name: string, modelSelection: ModelSelection) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`command:fork-switch-history:${key}:${name}`),
              threadId,
              messageId: MessageId.make(`message:fork-switch-history:${key}:${name}`),
              text: `Prompt ${name}`,
              attachments: [],
              modelSelection,
              dispatchMode: { type: "start_immediately" },
            });
          const settle = (threadId: ThreadId) =>
            worker.drain().pipe(
              Effect.andThen(waitForIdle(threadId)),
              Effect.tap(() => worker.drain()),
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:fork-switch-history:${key}:create`),
            threadId: sourceThreadId,
            projectId,
            title: "Fork switch history",
            modelSelection: CODEX_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* send(sourceThreadId, "source", CODEX_MODEL_SELECTION);
          const source = yield* settle(sourceThreadId);
          yield* orchestrator.dispatch({
            type: "thread.fork",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:fork-switch-history:${key}:fork`),
            sourceThreadId,
            targetThreadId: forkThreadId,
            sourcePoint: { type: "run", runId: source.runs[0]!.id },
            title: "Fork",
          });
          // A first turn on another provider resolves the fork through portable context.
          yield* send(forkThreadId, "fork-claude", CLAUDE_MODEL_SELECTION);
          if (queued) {
            yield* Deferred.await(started);
            yield* worker.drain();
            yield* send(
              forkThreadId,
              cancelled ? "fork-codex-cancelled" : "fork-codex",
              CODEX_MODEL_SELECTION,
            );
            if (cancelled) {
              // The cancelled run leaves its reserved Codex row behind without a native thread.
              const pending = (yield* orchestrator.getThreadProjection(forkThreadId)).runs.at(-1)!;
              yield* orchestrator.dispatch({
                type: "queued-run.cancel",
                commandId: CommandId.make(`command:fork-switch-history:${key}:cancel`),
                threadId: forkThreadId,
                runId: pending.id,
              });
            }
            yield* Deferred.succeed(release, undefined);
            if (cancelled) {
              yield* settle(forkThreadId);
              yield* send(forkThreadId, "fork-codex", CODEX_MODEL_SELECTION);
            }
          } else {
            yield* settle(forkThreadId);
            yield* send(forkThreadId, "fork-codex", CODEX_MODEL_SELECTION);
          }
          yield* settle(forkThreadId);
          yield* send(forkThreadId, "fork-claude-again", CLAUDE_MODEL_SELECTION);
          yield* settle(forkThreadId);

          const turns = yield* Ref.get(capturedTurns);
          const turnFor = (name: string) =>
            turns.find((turn) => turn.text.endsWith(`Prompt ${name}`))!.text;
          const switched = turnFor("fork-codex");
          // The switched provider gets the conversation the fork shows, oldest first.
          assert.include(switched, "Prompt source");
          const positions = ["Prompt source", "release marker is violet", "Prompt fork-claude"].map(
            (text) => switched.indexOf(text),
          );
          assert.deepEqual(
            positions,
            positions.toSorted((a, b) => a - b),
          );
          // Claude already saw the inherited rows, so its return only carries the Codex run.
          const returned = turnFor("fork-claude-again");
          assert.include(returned, "Prompt fork-codex");
          assert.notInclude(returned, "Prompt source");
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: `fork-switch-history-${key}`,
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

  // regression: #44279 a portable fork's first /compact reached a fresh native session without the fork's history.
  it.live.each([
    { name: "portable", text: "/compact", source: CODEX_MODEL_SELECTION },
    {
      name: "instructions",
      text: "/compact keep the release marker",
      source: CODEX_MODEL_SELECTION,
    },
    // The native fork fails, so the turn falls back to a fresh session after the start guard.
    { name: "native-fork-fallback", text: "/compact", source: CLAUDE_MODEL_SELECTION },
  ])(
    "compacts a fork's first turn only after its session has the inherited history ($name)",
    ({ name, text, source: sourceSelection }) =>
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace(`fork-first-compact-${name}`);
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilitiesV2,
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: { 1: "The release marker is violet." },
            capturedTurns,
          }),
          // No injectHistory, like Antigravity: the history can only reach the session in a prompt.
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilitiesV2,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByThreadId: {
              "thread:fork-first-compact:source": { 1: "The release marker is violet." },
            },
            responseByRunOrdinal: {},
            capturedTurns,
          }),
        ]);
        const sourceThreadId = ThreadId.make("thread:fork-first-compact:source");
        const forkThreadId = ThreadId.make("thread:fork-first-compact:fork");
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const send = (
            threadId: ThreadId,
            name: string,
            text: string,
            modelSelection: ModelSelection,
          ) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`command:fork-first-compact:${name}`),
              threadId,
              messageId: MessageId.make(`message:fork-first-compact:${name}`),
              text,
              attachments: [],
              modelSelection,
              dispatchMode: { type: "start_immediately" },
            });
          const settle = (threadId: ThreadId) =>
            worker.drain().pipe(
              Effect.andThen(waitForIdle(threadId)),
              Effect.tap(() => worker.drain()),
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:fork-first-compact:create"),
            threadId: sourceThreadId,
            projectId,
            title: "Fork first compact",
            modelSelection: sourceSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* send(sourceThreadId, "source", "Prompt source", sourceSelection);
          const source = yield* settle(sourceThreadId);
          yield* orchestrator.dispatch({
            type: "thread.fork",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:fork-first-compact:fork"),
            sourceThreadId,
            targetThreadId: forkThreadId,
            sourcePoint: { type: "run", runId: source.runs[0]!.id },
            title: "Fork",
          });
          yield* send(forkThreadId, "compact", text, CLAUDE_MODEL_SELECTION);
          const compacted = yield* settle(forkThreadId);
          const forkTurns = () =>
            Ref.get(capturedTurns).pipe(
              Effect.map((turns) => turns.filter((turn) => turn.threadId === forkThreadId)),
            );
          // Compacting the fork's empty native session would summarize nothing.
          assert.isEmpty(yield* forkTurns());
          assert.equal(compacted.runs.at(-1)?.status, "failed");
          // Shown as a failed compaction, like a provider's own, not as a thread error.
          assert.isTrue(
            compacted.turnItems.some(
              (item) => item.type === "compaction" && item.status === "failed",
            ),
          );
          assert.isFalse(compacted.turnItems.some((item) => item.type === "error"));

          yield* send(forkThreadId, "next", "Continue", CLAUDE_MODEL_SELECTION);
          yield* settle(forkThreadId);
          const [next] = yield* forkTurns();
          assert.include(next!.text, "Prompt source");
          assert.include(next!.text, "release marker is violet");
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: `fork-first-compact-${name}`,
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

  it.effect.each([
    "same-provider-retry",
    "cancelled-dropped",
    "cancelled-by-restart",
    "switch-away-and-return",
    "persisted-failure",
  ] as const)("handles an inline context handoff after a failed returning turn (%s)", (variant) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace(`dropped-handoff-${variant}`);
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      // A restart cancels the turn with no adapter left to report the drop.
      const cutByRestart = variant === "cancelled-by-restart";
      const dropped = variant !== "persisted-failure" && !cutByRestart;
      const cancelled = variant === "cancelled-dropped" || cutByRestart;
      const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: CODEX_MODEL_SELECTION.instanceId,
          driver: CODEX_DRIVER,
          capabilities: CodexProviderCapabilitiesV2,
          modelSelection: CODEX_MODEL_SELECTION,
          responseByRunOrdinal: {
            1: "Morning Codex summary.",
            3: "",
            4: "Recovered Codex answer.",
            5: "Recovered Codex after round-trip.",
          },
          capturedTurns,
          ...(cancelled
            ? { cancelledRunOrdinals: new Set([3]) }
            : { failedRunOrdinals: new Set([3]) }),
          ...(dropped ? { promptDroppedRunOrdinals: new Set([3]) } : {}),
          ...(cutByRestart
            ? { nativeTurnKept: (nativeTurnId: string) => !nativeTurnId.endsWith(":3") }
            : {}),
        }),
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilitiesV2,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: {
            2: "Afternoon Claude shipped b63 live draft.",
            4: "Extra Claude turn after dropped handoff.",
          },
          capturedTurns,
        }),
      ]);

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const testThreadId = ThreadId.make(`thread:dropped-handoff:${variant}`);
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`command:dropped-handoff:${variant}:create`),
          threadId: testThreadId,
          projectId,
          title: `Dropped handoff ${variant}`,
          modelSelection: CODEX_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        let step = 0;
        const send = (text: string, modelSelection: ModelSelection) =>
          Effect.gen(function* () {
            step += 1;
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`command:dropped-handoff:${variant}:msg-${step}`),
              threadId: testThreadId,
              messageId: MessageId.make(`message:dropped-handoff:${variant}:${step}`),
              text,
              attachments: [],
              modelSelection,
              dispatchMode: { type: "start_immediately" },
            });
            yield* worker.drain();
            yield* waitForIdle(testThreadId);
            yield* worker.drain();
            return yield* orchestrator.getThreadProjection(testThreadId);
          });

        // Run 1: establish native session on Codex.
        yield* send("Morning task", CODEX_MODEL_SELECTION);
        // Run 2: switch to Claude and do real work.
        yield* send("Build live draft b63", CLAUDE_MODEL_SELECTION);
        // Run 3: switch back to Codex (delta handoff covering run 2); fails.
        const afterRun3 = yield* send("Resume after failure", CODEX_MODEL_SELECTION);
        const run3 = afterRun3.runs.find((run) => run.ordinal === 3)!;
        assert.equal(run3.status, cancelled ? "cancelled" : "failed");
        const run3Handoff = afterRun3.contextHandoffs.find(
          (handoff) => handoff.targetRunId === run3.id,
        );
        assert.isDefined(run3Handoff);
        assert.deepEqual(run3Handoff?.coveredRunOrdinals, { from: 2, to: 2 });

        if (dropped) {
          assert.isUndefined(
            run3Handoff?.delivery,
            "dropping the failed prompt must clear inline handoff delivery",
          );
          const run3Turn = afterRun3.providerTurns.find(
            (turn) => turn.runAttemptId === run3.activeAttemptId,
          );
          assert.equal(run3Turn?.promptDropped, true);
        } else {
          assert.equal(run3Handoff?.delivery?.status, "inline");
        }

        if (variant === "same-provider-retry" || variant === "cancelled-dropped" || cutByRestart) {
          // Run 4: stay on Codex; must re-deliver run 2's handoff.
          const afterRun4 = yield* send("Resume", CODEX_MODEL_SELECTION);
          const turns = yield* Ref.get(capturedTurns);
          const run4Turn = turns.at(-1)!;
          assert.include(run4Turn.text, "Afternoon Claude shipped b63 live draft.");
          assert.include(run4Turn.text, "Resume after failure");
          assert.include(run4Turn.text, "User message:\nResume");
          const updatedHandoff = afterRun4.contextHandoffs.find(
            (handoff) => handoff.id === run3Handoff!.id,
          );
          assert.equal(updatedHandoff?.delivery?.status, "inline");
          const run3Turn = afterRun4.providerTurns.find(
            (turn) => turn.runAttemptId === run3.activeAttemptId,
          );
          assert.equal(run3Turn?.promptDropped, true);
        } else if (variant === "switch-away-and-return") {
          // Run 4: bounce back to Claude, then Run 5: return to Codex.
          yield* send("Continue on Claude", CLAUDE_MODEL_SELECTION);
          const afterRun5 = yield* send("Back to Codex", CODEX_MODEL_SELECTION);
          const run5 = afterRun5.runs.find((run) => run.ordinal === 5)!;
          const run5Handoff = afterRun5.contextHandoffs.find(
            (handoff) => handoff.targetRunId === run5.id,
          );
          assert.isDefined(run5Handoff);
          assert.deepEqual(run5Handoff?.coveredRunOrdinals, { from: 2, to: 4 });
          const run5Turn = (yield* Ref.get(capturedTurns)).at(-1)!;
          assert.include(run5Turn.text, "Afternoon Claude shipped b63 live draft.");
          assert.include(run5Turn.text, "Extra Claude turn after dropped handoff.");
        } else {
          // Control: run 3 persisted its prompt before failing, so run 4 must not re-send run 2.
          yield* send("Resume", CODEX_MODEL_SELECTION);
          const run4Turn = (yield* Ref.get(capturedTurns)).at(-1)!;
          assert.notInclude(run4Turn.text, "Afternoon Claude shipped b63 live draft.");
        }
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name: `dropped-handoff-${variant}`,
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

  it.effect("resends a stopped request the provider dropped once its session closed", () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("stopped-request-dropped");
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: CODEX_MODEL_SELECTION.instanceId,
          driver: CODEX_DRIVER,
          capabilities: CodexProviderCapabilitiesV2,
          modelSelection: CODEX_MODEL_SELECTION,
          responseByRunOrdinal: { 1: "hello", 2: "", 3: "Answer." },
          capturedTurns,
          interruptedRunOrdinals: new Set([2]),
          // Stopped before its first checkpoint: the provider never kept run 2.
          nativeTurnKept: (nativeTurnId) => !nativeTurnId.endsWith(":2"),
        }),
      ]);

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const testThreadId = ThreadId.make("thread:stopped-request-dropped");
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:stopped-request-dropped:create"),
          threadId: testThreadId,
          projectId,
          title: "Stopped request dropped",
          modelSelection: CODEX_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        let step = 0;
        const send = (text: string) =>
          Effect.gen(function* () {
            step += 1;
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`command:stopped-request-dropped:msg-${step}`),
              threadId: testThreadId,
              messageId: MessageId.make(`message:stopped-request-dropped:${step}`),
              text,
              attachments: [],
              modelSelection: CODEX_MODEL_SELECTION,
              dispatchMode: { type: "start_immediately" },
            });
            yield* worker.drain();
            yield* waitForIdle(testThreadId);
            yield* worker.drain();
            return yield* orchestrator.getThreadProjection(testThreadId);
          });

        yield* send("Say hello");
        const afterStop = yield* send("List every prime number below 300");
        const stopped = afterStop.runs.find((run) => run.ordinal === 2)!;
        assert.equal(stopped.status, "interrupted");

        const afterNext = yield* send("Did I ask you anything about math?");
        const nextTurn = (yield* Ref.get(capturedTurns)).at(-1)!;
        assert.include(nextTurn.text, "List every prime number below 300");
        const stoppedTurn = afterNext.providerTurns.find(
          (turn) => turn.runAttemptId === stopped.activeAttemptId,
        );
        assert.equal(stoppedTurn?.promptDropped, true);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name: "stopped-request-dropped",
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

  it.effect("restores a handoff that a turn cut by a restart carried from an earlier run", () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("carried-handoff-cut-by-restart");
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const refuseStarts = yield* Ref.make(0);
      const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: CODEX_MODEL_SELECTION.instanceId,
          driver: CODEX_DRIVER,
          capabilities: CodexProviderCapabilitiesV2,
          modelSelection: CODEX_MODEL_SELECTION,
          responseByRunOrdinal: { 1: "Morning Codex summary.", 4: "", 5: "Recovered." },
          capturedTurns,
          refuseStarts,
          // A restart cancels run 4 before the provider keeps its request.
          cancelledRunOrdinals: new Set([4]),
          nativeTurnKept: (nativeTurnId) => !nativeTurnId.endsWith(":4"),
        }),
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilitiesV2,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: { 2: "Afternoon Claude shipped b63 live draft." },
          capturedTurns,
        }),
      ]);

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const testThreadId = ThreadId.make("thread:carried-handoff-cut-by-restart");
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:carried-handoff-cut:create"),
          threadId: testThreadId,
          projectId,
          title: "Carried handoff cut by restart",
          modelSelection: CODEX_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        let step = 0;
        const send = (text: string, modelSelection: ModelSelection) =>
          Effect.gen(function* () {
            step += 1;
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`command:carried-handoff-cut:msg-${step}`),
              threadId: testThreadId,
              messageId: MessageId.make(`message:carried-handoff-cut:${step}`),
              text,
              attachments: [],
              modelSelection,
              dispatchMode: { type: "start_immediately" },
            });
            yield* worker.drain();
            yield* waitForIdle(testThreadId);
            yield* worker.drain();
            return yield* orchestrator.getThreadProjection(testThreadId);
          });

        yield* send("Morning task", CODEX_MODEL_SELECTION);
        yield* send("Build live draft b63", CLAUDE_MODEL_SELECTION);
        // Codex refuses run 3 before its prompt, so run 4 carries the handoff made for run 3.
        yield* Ref.set(refuseStarts, 1);
        const afterRun3 = yield* send("Resume after failure", CODEX_MODEL_SELECTION);
        const run3 = afterRun3.runs.find((run) => run.ordinal === 3)!;
        assert.equal(run3.status, "failed");
        const afterRun4 = yield* send("Carry the draft forward", CODEX_MODEL_SELECTION);
        const run4 = afterRun4.runs.find((run) => run.ordinal === 4)!;
        assert.equal(run4.status, "cancelled");
        const carried = afterRun4.contextHandoffs.find(
          (handoff) => handoff.targetRunId === run3.id,
        );
        assert.equal(carried?.delivery?.status, "inline");
        assert.include(
          (yield* Ref.get(capturedTurns)).at(-1)!.text,
          "Afternoon Claude shipped b63 live draft.",
        );

        const afterRun5 = yield* send("Resume", CODEX_MODEL_SELECTION);
        const run5Turn = (yield* Ref.get(capturedTurns)).at(-1)!;
        assert.include(run5Turn.text, "Afternoon Claude shipped b63 live draft.");
        assert.include(run5Turn.text, "Carry the draft forward");
        const run4Turn = afterRun5.providerTurns.find(
          (turn) => turn.runAttemptId === run4.activeAttemptId,
        );
        assert.equal(run4Turn?.promptDropped, true);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name: "carried-handoff-cut-by-restart",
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

  it.effect("resends every stopped request that a closed session was carrying", () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("stopped-twice-session-closed");
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      // The session that saw run 2's Stop carries its request into run 3. Once the session
      // closes, neither stopped request is in the provider's history.
      let sessionOpen = true;
      const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: CODEX_MODEL_SELECTION.instanceId,
          driver: CODEX_DRIVER,
          capabilities: CodexProviderCapabilitiesV2,
          modelSelection: CODEX_MODEL_SELECTION,
          responseByRunOrdinal: { 1: "Morning Codex summary.", 2: "", 3: "", 4: "Recovered." },
          capturedTurns,
          interruptedRunOrdinals: new Set([2, 3]),
          nativeTurnKept: (nativeTurnId) =>
            !(nativeTurnId.endsWith(":2") || nativeTurnId.endsWith(":3")) ||
            (sessionOpen && nativeTurnId.endsWith(":2")),
        }),
      ]);

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const testThreadId = ThreadId.make("thread:stopped-twice-session-closed");
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:stopped-twice:create"),
          threadId: testThreadId,
          projectId,
          title: "Stopped twice, session closed",
          modelSelection: CODEX_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        let step = 0;
        const send = (text: string) =>
          Effect.gen(function* () {
            step += 1;
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`command:stopped-twice:msg-${step}`),
              threadId: testThreadId,
              messageId: MessageId.make(`message:stopped-twice:${step}`),
              text,
              attachments: [],
              modelSelection: CODEX_MODEL_SELECTION,
              dispatchMode: { type: "start_immediately" },
            });
            yield* worker.drain();
            yield* waitForIdle(testThreadId);
            yield* worker.drain();
            return yield* orchestrator.getThreadProjection(testThreadId);
          });

        yield* send("Morning task");
        yield* send("First stopped question");
        const afterRun3 = yield* send("Second stopped question");
        // The live session carries run 2's request itself, so the server sends nothing extra.
        assert.notInclude((yield* Ref.get(capturedTurns)).at(-1)!.text, "First stopped question");

        sessionOpen = false;
        const afterRun4 = yield* send("Resume");
        const run4Turn = (yield* Ref.get(capturedTurns)).at(-1)!;
        assert.include(run4Turn.text, "First stopped question");
        assert.include(run4Turn.text, "Second stopped question");
        for (const ordinal of [2, 3]) {
          const stoppedRun = afterRun3.runs.find((run) => run.ordinal === ordinal)!;
          assert.equal(stoppedRun.status, "interrupted");
          const stoppedTurn = afterRun4.providerTurns.find(
            (turn) => turn.runAttemptId === stoppedRun.activeAttemptId,
          );
          assert.equal(stoppedTurn?.promptDropped, true);
        }
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name: "stopped-twice-session-closed",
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
