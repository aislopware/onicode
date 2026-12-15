import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderThread,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  TurnItemId,
} from "@onicode/contracts";
import * as IdAllocator from "@onicode/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@onicode/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@onicode/provider-core/server/ProviderContinuationRequests";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { AcpProviderCapabilitiesV2 } from "@onicode/provider-acp/server/adapter";
import { CLAUDE_PROVIDER, ClaudeProviderCapabilitiesV2 } from "./Adapters/ClaudeAdapterV2.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const codexInstanceId = ProviderInstanceId.make("codex");
const codexDriver = ProviderDriverKind.make("codex");
const codexModel: ModelSelection = { instanceId: codexInstanceId, model: "gpt-5.4" };

const claudeInstanceId = ProviderInstanceId.make("claude");
const claudeModel: ModelSelection = { instanceId: claudeInstanceId, model: "claude-opus-5-5" };

interface CapturedTurn {
  readonly driver: ProviderDriverKind;
  readonly runId: ProviderAdapter.ProviderAdapterV2TurnInput["runId"];
  readonly attemptId: ProviderAdapter.ProviderAdapterV2TurnInput["attemptId"];
  readonly runOrdinal: number;
  readonly providerTurnOrdinal: number;
  readonly providerThreadId: ProviderThreadId;
  readonly nativeThreadId: string | null | undefined;
  readonly nativeThreadHasTurns: boolean | undefined;
  readonly messageId: MessageId;
  readonly text: string;
  readonly creationSource: ProviderAdapter.ProviderAdapterV2TurnInput["message"]["creationSource"];
}

/**
 * Zero-mock in-memory provider adapter driven by real orchestration services.
 * Supports auto-completing turns (for switch/import/resume tests) or manually controlled
 * event queues (for capture/stop races).
 */
function makeAutoTestAdapter(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly capabilities: OrchestrationV2ProviderCapabilities;
  readonly capturedTurns: Ref.Ref<ReadonlyArray<CapturedTurn>>;
  readonly nativeThreadGeneration?: Ref.Ref<number>;
  readonly failResumeOnce?: Ref.Ref<boolean>;
  readonly rollbackMode?: "truncates" | "replaces_native_thread";
  readonly holdRollback?: {
    readonly held: Deferred.Deferred<void>;
    readonly release: Deferred.Deferred<void>;
  };
  readonly autoCompleteTurns?: boolean;
  readonly eventsQueueRef?: Ref.Ref<Queue.Queue<ProviderAdapter.ProviderAdapterV2Event> | null>;
}): ProviderAdapter.ProviderAdapterV2["Service"] {
  const autoComplete = input.autoCompleteTurns ?? true;
  const rollbackMode = input.rollbackMode ?? "replaces_native_thread";
  const nextNativeId = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const gen =
        input.nativeThreadGeneration === undefined
          ? 1
          : yield* Ref.updateAndGet(input.nativeThreadGeneration, (n) => n + 1);
      return `native:${input.instanceId}:${threadId}:gen:${gen}`;
    });

  return {
    instanceId: input.instanceId,
    driver: input.driver,
    getCapabilities: () => Effect.succeed(input.capabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: Effect.fn("OnicodeRegressions.openSession")(function* (session) {
      const now = yield* DateTime.now;
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      if (input.eventsQueueRef !== undefined) {
        yield* Ref.set(input.eventsQueueRef, events);
      }
      return {
        instanceId: input.instanceId,
        driver: input.driver,
        providerSessionId: session.providerSessionId,
        providerSession: {
          id: session.providerSessionId,
          driver: input.driver,
          providerInstanceId: input.instanceId,
          status: "ready",
          cwd: session.runtimePolicy.cwd ?? "/test",
          model: session.modelSelection.model,
          capabilities: input.capabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
        events: Stream.fromQueue(events),
        ensureThread: Effect.fn("OnicodeRegressions.ensureThread")(function* ({
          threadId,
          existingProviderThread,
        }) {
          if (input.failResumeOnce !== undefined) {
            yield* Ref.set(input.failResumeOnce, false);
          }
          const at = yield* DateTime.now;
          const nativeId = yield* nextNativeId(threadId);
          return {
            id:
              existingProviderThread?.id ??
              ProviderThreadId.make(`pt:${input.instanceId}:${threadId}:${nativeId}`),
            driver: input.driver,
            providerInstanceId: input.instanceId,
            providerSessionId: session.providerSessionId,
            appThreadId: threadId,
            ownerNodeId: null,
            nativeThreadRef: { driver: input.driver, nativeId, strength: "strong" },
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            createdAt: at,
            updatedAt: at,
          };
        }),
        resumeThread: Effect.fn("OnicodeRegressions.resumeThread")(function* ({ providerThread }) {
          if (input.failResumeOnce !== undefined && (yield* Ref.get(input.failResumeOnce))) {
            return yield* new ProviderAdapter.ProviderAdapterResumeThreadError({
              driver: input.driver,
              providerSessionId: session.providerSessionId,
              providerThreadId: providerThread.id,
              cause: new Error("Session not found"),
            });
          }
          return { ...providerThread, providerSessionId: session.providerSessionId };
        }),
        startTurn: Effect.fn("OnicodeRegressions.startTurn")(function* (turn) {
          const at = yield* DateTime.now;
          const turnId = ProviderTurnId.make(`turn:${turn.attemptId}`);
          yield* Ref.update(input.capturedTurns, (list) => [
            ...list,
            {
              driver: input.driver,
              runId: turn.runId,
              attemptId: turn.attemptId,
              runOrdinal: turn.runOrdinal,
              providerTurnOrdinal: turn.providerTurnOrdinal,
              providerThreadId: turn.providerThread.id,
              nativeThreadId: turn.providerThread.nativeThreadRef?.nativeId,
              nativeThreadHasTurns: turn.nativeThreadHasTurns,
              messageId: turn.message.messageId,
              text: turn.message.text,
              creationSource: turn.message.creationSource,
            },
          ]);
          yield* Queue.offer(events, {
            type: "provider_turn.updated",
            driver: input.driver,
            providerTurn: {
              id: turnId,
              providerThreadId: turn.providerThread.id,
              nodeId: turn.rootNodeId,
              runAttemptId: turn.attemptId,
              nativeTurnRef: {
                driver: input.driver,
                nativeId: `native-turn:${turn.attemptId}`,
                strength: "strong",
              },
              ordinal: turn.providerTurnOrdinal,
              status: "running",
              startedAt: at,
              completedAt: null,
            },
          });
          if (autoComplete) {
            yield* Queue.offerAll(events, [
              {
                type: "provider_turn.updated",
                driver: input.driver,
                providerTurn: {
                  id: turnId,
                  providerThreadId: turn.providerThread.id,
                  nodeId: turn.rootNodeId,
                  runAttemptId: turn.attemptId,
                  nativeTurnRef: {
                    driver: input.driver,
                    nativeId: `native-turn:${turn.attemptId}`,
                    strength: "strong",
                  },
                  ordinal: turn.providerTurnOrdinal,
                  status: "completed",
                  startedAt: at,
                  completedAt: at,
                },
              },
              {
                type: "turn.terminal",
                driver: input.driver,
                providerThreadId: turn.providerThread.id,
                providerTurnId: turnId,
                runOrdinal: turn.runOrdinal,
                status: "completed",
                failure: null,
                threadDisposition: "reusable",
              },
            ]);
          }
        }),
        steerTurn: () => Effect.void,
        interruptTurn: () => Effect.void,
        respondToRuntimeRequest: () => Effect.void,
        unloadThread: () => Effect.void,
        readThreadSnapshot: () => Effect.die("unused readThreadSnapshot"),
        rollbackThread: Effect.fn("OnicodeRegressions.rollbackThread")(function* ({
          providerThread,
        }) {
          if (input.holdRollback !== undefined) {
            yield* Deferred.succeed(input.holdRollback.held, undefined);
            yield* Deferred.await(input.holdRollback.release);
          }
          if (rollbackMode === "truncates") {
            return { providerThread, messages: [], runtimeRequests: [] };
          }
          const nativeId = yield* nextNativeId(
            providerThread.appThreadId ?? ThreadId.make("unknown"),
          );
          return {
            providerThread: {
              ...providerThread,
              nativeThreadRef: { driver: input.driver, nativeId, strength: "strong" },
            },
            messages: [],
            runtimeRequests: [],
          };
        }),
        forkThread: () => Effect.die("unused forkThread"),
      };
    }),
  };
}

function makeHarnessLayer(input: {
  readonly name: string;
  readonly adapters: ReadonlyArray<ProviderAdapter.ProviderAdapterV2["Service"]>;
  readonly runEffectWorker?: boolean;
  readonly continuationRequests?: ProviderReplayHarness.ProviderReplayLayerOptions["continuationRequests"];
}) {
  const layerDatabase = SqlitePersistence.layerMemory;
  return Layer.mergeAll(
    layerDatabase,
    ProviderReplayHarness.layerWithRegistry(
      { name: input.name },
      ProviderAdapterRegistry.layerFromAdapters(input.adapters),
      {
        databaseLayer: layerDatabase,
        runEffectWorker: input.runEffectWorker ?? false,
        ...(input.continuationRequests === undefined
          ? {}
          : { continuationRequests: input.continuationRequests }),
        settings: {
          providerInstances: Object.fromEntries(
            input.adapters.map((adapter) => [
              adapter.instanceId,
              { driver: adapter.driver, enabled: true },
            ]),
          ),
        },
      },
    ),
  );
}

describe("Regressions: Onicode real-store & harness", () => {
  it.effect(
    "[4d02f3c7ddb] thread.stop cleaning up stale native subagents on an idle settled thread preserves updatedAt",
    () =>
      Effect.gen(function* () {
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const layer = makeHarnessLayer({
          name: "stale-native-stop-preserves-updated-at",
          adapters: [
            makeAutoTestAdapter({
              instanceId: codexInstanceId,
              driver: codexDriver,
              capabilities: CodexProviderCapabilitiesV2,
              capturedTurns,
            }),
          ],
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const parentThreadId = ThreadId.make("thread:stale-native-stop-parent");
          const childThreadId = ThreadId.make("thread:stale-native-stop-child");
          const grandchildThreadId = ThreadId.make("thread:stale-native-stop-grandchild");

          for (const [id, title, createdBy, creationSource] of [
            [parentThreadId, "Parent", "user", "web"],
            [childThreadId, "Stale native child", "agent", "provider"],
            [grandchildThreadId, "Stale native grandchild", "agent", "provider"],
          ] as const) {
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make(`create:${id}`),
              threadId: id,
              projectId: ProjectId.make("project:thread-stop"),
              title,
              modelSelection: codexModel,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy,
              creationSource,
            });
          }

          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("send:stale-parent"),
            threadId: parentThreadId,
            messageId: MessageId.make("msg:stale-parent"),
            text: "owner",
            attachments: [],
            modelSelection: codexModel,
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          const run = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make("delegate:stale-native"),
            parentThreadId,
            parentRunId: run.id,
            parentNodeId: run.rootNodeId!,
            task: "stale-native-fixture",
            modelSelection: codexModel,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            createdBy: "agent",
            creationSource: "mcp",
          });

          const before = yield* orchestrator.getThreadProjection(parentThreadId);
          const original = before.subagents[0]!;
          const originalItem = before.turnItems.find(
            (item) => item.type === "subagent" && item.subagentId === original.id,
          )!;
          const now = yield* DateTime.now;

          // Mark owner run & subagent turn item completed, leaving only stale native records.
          yield* projections.apply({
            id: EventId.make("event:stale-native:run-completed"),
            type: "run.updated",
            threadId: parentThreadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed", startedAt: now, completedAt: now },
          });
          yield* projections.apply({
            id: EventId.make("event:stale-native:item-completed"),
            type: "turn-item.updated",
            threadId: parentThreadId,
            runId: run.id,
            nodeId: original.id,
            occurredAt: now,
            payload: { ...originalItem, status: "completed", completedAt: now, updatedAt: now },
          });
          const staleNative = {
            ...original,
            childThreadId,
            origin: "provider_native" as const,
            driver: CLAUDE_PROVIDER,
            providerInstanceId: claudeInstanceId,
            status: "running" as const,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
          };
          yield* projections.apply({
            id: EventId.make("event:stale-native:subagent"),
            type: "subagent.updated",
            threadId: parentThreadId,
            runId: run.id,
            nodeId: staleNative.id,
            occurredAt: now,
            payload: staleNative,
          });
          const childRoot = {
            ...before.nodes.find((node) => node.id === run.rootNodeId)!,
            id: NodeId.make("node:stale-native-child-root"),
            threadId: childThreadId,
            runId: null,
            parentNodeId: null,
            status: "running" as const,
            countsForRun: false,
            completedAt: null,
          };
          yield* projections.apply({
            id: EventId.make("event:stale-native:child-root"),
            type: "node.updated",
            threadId: childThreadId,
            nodeId: childRoot.id,
            occurredAt: now,
            payload: childRoot,
          });
          const childItemId = TurnItemId.make("turn-item:stale-native-child-cmd");
          yield* projections.apply({
            id: EventId.make("event:stale-native:child-item"),
            type: "turn-item.updated",
            threadId: childThreadId,
            nodeId: childRoot.id,
            occurredAt: now,
            payload: {
              id: childItemId,
              threadId: childThreadId,
              runId: null,
              nodeId: childRoot.id,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              type: "command_execution",
              status: "running",
              title: "sleep 60",
              input: "sleep 60",
              startedAt: now,
              completedAt: null,
              updatedAt: now,
            },
          });
          const childTurnId = ProviderTurnId.make("turn:stale-native-child");
          yield* projections.apply({
            id: EventId.make("event:stale-native:child-turn"),
            type: "provider-turn.updated",
            threadId: childThreadId,
            nodeId: childRoot.id,
            occurredAt: now,
            payload: {
              id: childTurnId,
              providerThreadId: ProviderThreadId.make("provider-thread:stale-native-child"),
              nodeId: childRoot.id,
              runAttemptId: null,
              nativeTurnRef: null,
              ordinal: 1,
              status: "running",
              startedAt: now,
              completedAt: null,
            },
          });
          const nestedSubagent = {
            ...staleNative,
            id: NodeId.make("node:stale-native-nested"),
            threadId: childThreadId,
            runId: null,
            parentNodeId: childRoot.id,
            childThreadId: grandchildThreadId,
          };
          yield* projections.apply({
            id: EventId.make("event:stale-native:nested-subagent"),
            type: "subagent.updated",
            threadId: childThreadId,
            nodeId: nestedSubagent.id,
            occurredAt: now,
            payload: nestedSubagent,
          });
          const grandchildRoot = {
            ...childRoot,
            id: NodeId.make("node:stale-native-grandchild-root"),
            threadId: grandchildThreadId,
          };
          yield* projections.apply({
            id: EventId.make("event:stale-native:grandchild-root"),
            type: "node.updated",
            threadId: grandchildThreadId,
            nodeId: grandchildRoot.id,
            occurredAt: now,
            payload: grandchildRoot,
          });

          for (const id of [parentThreadId, childThreadId, grandchildThreadId]) {
            yield* orchestrator.dispatch({
              type: "thread.settle",
              commandId: CommandId.make(`settle:${id}`),
              threadId: id,
            });
          }

          const parentBeforeStop = yield* orchestrator.getThreadProjection(parentThreadId);
          const childBeforeStop = yield* orchestrator.getThreadProjection(childThreadId);
          const grandchildBeforeStop = yield* orchestrator.getThreadProjection(grandchildThreadId);
          assert.isNotNull(parentBeforeStop.thread.settledAt);
          const parentAfterSeq = yield* eventSink.latestSequence({ threadId: parentThreadId });
          const childAfterSeq = yield* eventSink.latestSequence({ threadId: childThreadId });
          const grandchildAfterSeq = yield* eventSink.latestSequence({
            threadId: grandchildThreadId,
          });

          yield* TestClock.adjust("1 day");
          yield* orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("stop:stale-native-parent"),
            threadId: parentThreadId,
          });

          const parentAfterStop = yield* orchestrator.getThreadProjection(parentThreadId);
          const childAfterStop = yield* orchestrator.getThreadProjection(childThreadId);
          const grandchildAfterStop = yield* orchestrator.getThreadProjection(grandchildThreadId);
          assert.equal(
            parentAfterStop.subagents.find((entry) => entry.id === staleNative.id)?.status,
            "interrupted",
          );
          assert.equal(
            childAfterStop.nodes.find((node) => node.id === childRoot.id)?.status,
            "interrupted",
          );
          assert.equal(
            childAfterStop.turnItems.find((item) => item.id === childItemId)?.status,
            "interrupted",
          );
          assert.equal(
            childAfterStop.providerTurns.find((turn) => turn.id === childTurnId)?.status,
            "interrupted",
          );
          assert.equal(
            childAfterStop.subagents.find((entry) => entry.id === nestedSubagent.id)?.status,
            "interrupted",
          );
          assert.equal(
            grandchildAfterStop.nodes.find((node) => node.id === grandchildRoot.id)?.status,
            "interrupted",
          );

          for (const [id, afterSequence, beforeStop, afterStop] of [
            [parentThreadId, parentAfterSeq, parentBeforeStop, parentAfterStop],
            [childThreadId, childAfterSeq, childBeforeStop, childAfterStop],
            [grandchildThreadId, grandchildAfterSeq, grandchildBeforeStop, grandchildAfterStop],
          ] as const) {
            const written = yield* eventSink
              .stream({ threadId: id, afterSequence, throughSequence: Number.MAX_SAFE_INTEGER })
              .pipe(Stream.runCollect);
            assert.isAbove(written.length, 0);
            assert.isTrue(written.every(({ event }) => event.cleanup === true));
            assert.deepEqual(afterStop.thread.settledAt, beforeStop.thread.settledAt);
            assert.deepEqual(afterStop.thread.updatedAt, beforeStop.thread.updatedAt);
            assert.deepEqual(
              (yield* orchestrator.getThreadShell(id))?.updatedAt,
              beforeStop.thread.updatedAt,
            );
          }
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "[4d02f3c7ddb] thread.stop interrupting a live native subagent advances updatedAt without marking cleanup",
    () =>
      Effect.gen(function* () {
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const layer = makeHarnessLayer({
          name: "live-native-stop-advances-updated-at",
          adapters: [
            makeAutoTestAdapter({
              instanceId: codexInstanceId,
              driver: codexDriver,
              capabilities: CodexProviderCapabilitiesV2,
              capturedTurns,
            }),
          ],
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const parentThreadId = ThreadId.make("thread:live-native-stop-parent");

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create:live-native"),
            threadId: parentThreadId,
            projectId: ProjectId.make("project:thread-stop"),
            title: "Live native parent",
            modelSelection: codexModel,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("send:live-native"),
            threadId: parentThreadId,
            messageId: MessageId.make("msg:live-native"),
            text: "owner",
            attachments: [],
            modelSelection: codexModel,
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          const run = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make("delegate:live-native"),
            parentThreadId,
            parentRunId: run.id,
            parentNodeId: run.rootNodeId!,
            task: "live-native-fixture",
            modelSelection: codexModel,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            createdBy: "agent",
            creationSource: "mcp",
          });

          const before = yield* orchestrator.getThreadProjection(parentThreadId);
          const original = before.subagents[0]!;
          const originalItem = before.turnItems.find(
            (item) => item.type === "subagent" && item.subagentId === original.id,
          )!;
          assert.equal(originalItem.type, "subagent");
          if (originalItem.type !== "subagent") return;
          const now = yield* DateTime.now;
          const liveNative = {
            ...original,
            childThreadId: null,
            origin: "provider_native" as const,
            driver: CLAUDE_PROVIDER,
            providerInstanceId: claudeInstanceId,
            status: "running" as const,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
          };
          const providerThread = before.providerThreads.find(
            (thread) => thread.id === run.providerThreadId,
          )!;
          yield* projections.apply({
            id: EventId.make("event:live-native:provider-turn"),
            type: "provider-turn.updated",
            threadId: parentThreadId,
            occurredAt: now,
            payload: {
              id: ProviderTurnId.make("turn:live-native"),
              providerThreadId: providerThread.id,
              nodeId: run.rootNodeId!,
              runAttemptId: run.activeAttemptId!,
              nativeTurnRef: null,
              ordinal: 1,
              status: "completed",
              startedAt: now,
              completedAt: now,
            },
          });
          yield* projections.apply({
            id: EventId.make("event:live-native:run-completed"),
            type: "run.updated",
            threadId: parentThreadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed", startedAt: now, completedAt: now },
          });
          yield* projections.apply({
            id: EventId.make("event:live-native:subagent"),
            type: "subagent.updated",
            threadId: parentThreadId,
            runId: run.id,
            nodeId: liveNative.id,
            occurredAt: now,
            payload: liveNative,
          });
          yield* projections.apply({
            id: EventId.make("event:live-native:item"),
            type: "turn-item.updated",
            threadId: parentThreadId,
            runId: run.id,
            nodeId: liveNative.id,
            occurredAt: now,
            payload: {
              ...originalItem,
              origin: "provider_native",
              childThreadId: null,
              status: "running",
              completedAt: null,
              updatedAt: now,
            },
          });

          const beforeStop = yield* orchestrator.getThreadProjection(parentThreadId);
          const afterSeq = yield* eventSink.latestSequence({ threadId: parentThreadId });

          yield* TestClock.adjust("1 day");
          yield* orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("stop:live-native-parent"),
            threadId: parentThreadId,
          });

          const afterStop = yield* orchestrator.getThreadProjection(parentThreadId);
          assert.equal(
            afterStop.subagents.find((entry) => entry.id === liveNative.id)?.status,
            "interrupted",
          );
          const written = yield* eventSink
            .stream({
              threadId: parentThreadId,
              afterSequence: afterSeq,
              throughSequence: Number.MAX_SAFE_INTEGER,
            })
            .pipe(Stream.runCollect);
          const subagentUpdate = written.find(
            ({ event }) => event.type === "subagent.updated" && event.payload.id === liveNative.id,
          );
          assert.isDefined(subagentUpdate);
          assert.isUndefined(subagentUpdate?.event.cleanup);
          assert.isAbove(
            DateTime.toEpochMillis(afterStop.thread.updatedAt),
            DateTime.toEpochMillis(beforeStop.thread.updatedAt),
          );
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped),
  );

  it.effect.each(["usage limit", "restart continuation"] as const)(
    "stopDelegatedTasks stops an older child run that resumed from a held queue and ended last: %s",
    (ending) =>
      Effect.gen(function* () {
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const layer = makeHarnessLayer({
          name: `stop-delegated-older-${ending.replace(/\s+/g, "-")}`,
          adapters: [
            makeAutoTestAdapter({
              instanceId: codexInstanceId,
              driver: codexDriver,
              capabilities: CodexProviderCapabilitiesV2,
              capturedTurns,
            }),
          ],
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const threads = yield* ThreadManagementService.ThreadManagementService;
          const sql = yield* SqlClient.SqlClient;
          const parentThreadId = ThreadId.make(`thread:stop-resumed-parent:${ending}`);

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`create:${ending}`),
            threadId: parentThreadId,
            projectId: ProjectId.make("project:thread-stop"),
            title: "Parent",
            modelSelection: codexModel,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`send-parent:${ending}`),
            threadId: parentThreadId,
            messageId: MessageId.make(`msg-parent:${ending}`),
            text: "parent work",
            attachments: [],
            modelSelection: codexModel,
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make(`delegate:${ending}`),
            parentThreadId,
            parentRunId: parentRun.id,
            parentNodeId: parentRun.rootNodeId!,
            task: "child work",
            modelSelection: codexModel,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            createdBy: "agent",
            creationSource: "mcp",
          });
          const childId = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!
            .childThreadId!;
          const now = yield* DateTime.now;
          const later = DateTime.add(now, { seconds: 10 });

          const older = (yield* orchestrator.getThreadProjection(childId)).runs[0]!;
          yield* projections.apply({
            id: EventId.make(`event:older-completed:${ending}`),
            type: "run.updated",
            threadId: childId,
            runId: older.id,
            occurredAt: now,
            payload: { ...older, status: "completed", startedAt: now, completedAt: now },
          });
          for (const task of (yield* orchestrator.getThreadProjection(parentThreadId)).subagents) {
            yield* projections.apply({
              id: EventId.make(`event:task-acked:${ending}:${task.id}`),
              type: "subagent.updated",
              threadId: parentThreadId,
              runId: task.runId!,
              nodeId: task.id,
              providerInstanceId: codexInstanceId,
              occurredAt: now,
              payload: {
                ...task,
                status: "completed",
                result: "done",
                completedAt: now,
                completionDelivery: { state: "acknowledged", observedByRunId: null },
              },
            });
          }
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`send-newer:${ending}`),
            threadId: childId,
            messageId: MessageId.make(`msg-newer:${ending}`),
            text: "newer",
            attachments: [],
            modelSelection: codexModel,
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          const newer = (yield* orchestrator.getThreadProjection(childId)).runs.at(-1)!;
          yield* projections.apply({
            id: EventId.make(`event:newer-completed:${ending}`),
            type: "run.updated",
            threadId: childId,
            runId: newer.id,
            occurredAt: now,
            payload: { ...newer, status: "completed", startedAt: now, completedAt: now },
          });
          // Older run resumed from a held queue, so it ended last while the newer one is the tail.
          yield* projections.apply({
            id: EventId.make(`event:older-ended:${ending}`),
            type: "run.updated",
            threadId: childId,
            runId: older.id,
            occurredAt: later,
            payload: {
              ...older,
              status: ending === "usage limit" ? "failed" : "cancelled",
              startedAt: now,
              completedAt: later,
            },
          });
          if (ending === "usage limit") {
            yield* projections.apply({
              id: EventId.make("event:stop-resumed-child:usage-limit"),
              type: "turn-item.updated",
              threadId: childId,
              runId: older.id,
              nodeId: older.rootNodeId!,
              providerInstanceId: codexInstanceId,
              occurredAt: later,
              payload: {
                id: TurnItemId.make("turn-item:stop-resumed-child:usage-limit"),
                type: "error",
                threadId: childId,
                runId: older.id,
                nodeId: older.rootNodeId!,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1000,
                status: "failed",
                title: "Usage limit reached",
                startedAt: later,
                completedAt: later,
                updatedAt: later,
                failure: {
                  class: "usage_limit",
                  message: "Plan limit reached.",
                  code: "usageLimitExceeded",
                  retryable: null,
                  resetAt: DateTime.formatIso(DateTime.add(now, { minutes: 5 })),
                },
              },
            });
          } else {
            const at = DateTime.formatIso(later);
            yield* sql`
              INSERT INTO orchestration_v2_effect_outbox (
                effect_id, command_id, thread_id, effect_type, payload_json, status,
                attempt_count, available_at, created_at, updated_at
              ) VALUES (
                ${`effect:restart-continuation:${older.id}`}, 'command:restart', ${childId},
                'provider-runtime.continue',
                ${JSON.stringify({ type: "provider-runtime.continue", sourceRunId: older.id })},
                'pending', 0, ${at}, ${at}, ${at}
              )
            `;
          }

          yield* threads.stopDelegatedTasks({
            threadId: parentThreadId,
            commandId: CommandId.make(`stop-resumed-child:${ending}`),
          });

          if (ending === "usage limit") {
            const recovery = (yield* orchestrator.getThreadProjection(childId)).thread
              .limitRecovery;
            assert.equal(recovery?.runId, older.id);
            assert.isFalse(recovery?.autoResume);
            return;
          }
          assert.isTrue(
            (yield* orchestrator.getThreadProjection(childId)).turnItems.some(
              (item) => item.type === "run_interrupt_request" && item.runId === older.id,
            ),
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("stop-resumed-child:continuation"),
            threadId: childId,
            messageId: MessageId.make("message:stop-resumed-child:continuation"),
            text: "Continue.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "server",
            restartContinuationOfRunId: older.id,
          });
          assert.deepEqual(
            (yield* orchestrator.getThreadProjection(childId)).runs.map((r) => r.status),
            ["cancelled", "completed"],
          );
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped),
  );

  it.effect.each(["direct", "another cancelled", "stop"] as const)(
    "Send now landing before turn 1 capture picks the requested queued message: %s",
    (scenario) =>
      Effect.gen(function* () {
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const eventsQueueRef =
          yield* Ref.make<Queue.Queue<ProviderAdapter.ProviderAdapterV2Event> | null>(null);
        const layer = makeHarnessLayer({
          name: `send-now-before-capture-${scenario.replace(/\s+/g, "-")}`,
          adapters: [
            makeAutoTestAdapter({
              instanceId: codexInstanceId,
              driver: codexDriver,
              capabilities: CodexProviderCapabilitiesV2,
              capturedTurns,
              autoCompleteTurns: false,
              eventsQueueRef,
            }),
          ],
          runEffectWorker: false,
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const threadId = ThreadId.make(`thread:send-now-capture:${scenario}`);

          const runOf = Effect.fnUntraced(function* (text: string) {
            return (yield* orchestrator.getThreadProjection(threadId)).runs.find(
              (run) => run.userMessageId === MessageId.make(`message:${text}`),
            )!;
          });
          const queueMsg = (text: string) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`queue:${scenario}:${text}`),
              threadId,
              messageId: MessageId.make(`message:${text}`),
              text,
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
              createdBy: "user",
              creationSource: "web",
            });
          const settledAfter = (
            afterSequence: number,
            predicate: (event: OrchestrationV2DomainEvent) => boolean,
          ) =>
            eventSink.stream({ threadId, afterSequence }).pipe(
              Stream.filter(({ event }) => predicate(event)),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`create:${scenario}`),
            threadId,
            projectId: ProjectId.make("project:send-now-capture"),
            title: "Send now capture race",
            modelSelection: codexModel,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          const seqBeforeFirst = yield* eventSink.latestSequence({ threadId });
          const firstRunning = yield* settledAfter(
            seqBeforeFirst,
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`send-first:${scenario}`),
            threadId,
            messageId: MessageId.make("message:first"),
            text: "first",
            attachments: [],
            modelSelection: codexModel,
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(firstRunning);

          yield* queueMsg("second");
          yield* queueMsg("third");
          if (scenario === "another cancelled") yield* queueMsg("fourth");
          const second = yield* runOf("second");
          const third = yield* runOf("third");

          // Complete turn 1 WITHOUT draining worker so checkpoint.capture has not run yet.
          const first = (yield* Ref.get(capturedTurns))[0]!;
          const events = (yield* Ref.get(eventsQueueRef))!;
          const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns.find(
            (candidate) => candidate.runAttemptId === first.attemptId,
          )!;
          const seqBeforeEnd = yield* eventSink.latestSequence({ threadId });
          const firstEnded = yield* settledAfter(
            seqBeforeEnd,
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === first.runId &&
              event.payload.status === "completed",
          );
          yield* Queue.offerAll(events, [
            {
              type: "provider_turn.updated",
              driver: codexDriver,
              providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
            },
            {
              type: "turn.terminal",
              driver: codexDriver,
              providerThreadId: turn.providerThreadId,
              providerTurnId: turn.id,
              runOrdinal: first.runOrdinal,
              status: "completed",
              failure: null,
              threadDisposition: "reusable",
            },
          ]);
          yield* Fiber.join(firstEnded);

          // Dispatch Send now for "third" while turn 1's capture is still pending.
          yield* orchestrator.dispatch({
            type: "queued-run.start",
            commandId: CommandId.make(`send-third-now:${scenario}`),
            threadId,
            runId: third.id,
          });

          if (scenario === "another cancelled") {
            yield* orchestrator.dispatch({
              type: "queued-run.cancel",
              commandId: CommandId.make("cancel-fourth"),
              threadId,
              runId: (yield* runOf("fourth")).id,
            });
          } else if (scenario === "stop") {
            yield* orchestrator.dispatch({
              type: "thread.stop",
              commandId: CommandId.make("stop-during-capture"),
              threadId,
            });
            yield* queueMsg("fourth");
          }

          const seqBeforeNext = yield* eventSink.latestSequence({ threadId });
          const nextStarted = yield* settledAfter(
            seqBeforeNext,
            (event) =>
              event.type === "run.updated" &&
              (event.payload.id === second.id || event.payload.id === third.id) &&
              event.payload.status !== "queued",
          );
          yield* worker.drain();
          yield* Fiber.join(nextStarted);
          yield* worker.drain();

          const started = yield* Ref.get(capturedTurns);
          assert.equal(
            started[1]?.messageId,
            MessageId.make(scenario === "stop" ? "message:second" : "message:third"),
          );
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "[#51994] startup recovery reopens accepted unread delegated steers on terminal runs",
    () =>
      Effect.gen(function* () {
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const offeredContinuations: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
          [];
        const continuationLayer = Layer.succeed(
          ProviderContinuationRequests.ProviderContinuationRequests,
          {
            offer: (request) => Effect.sync(() => void offeredContinuations.push(request)),
            take: Effect.never,
          },
        );
        const layer = makeHarnessLayer({
          name: "startup-reopen-delegated-steers",
          adapters: [
            makeAutoTestAdapter({
              instanceId: codexInstanceId,
              driver: codexDriver,
              capabilities: CodexProviderCapabilitiesV2,
              capturedTurns,
              autoCompleteTurns: false,
            }),
          ],
          continuationRequests: continuationLayer,
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const threadId = ThreadId.make("thread:startup-reopen-delegated");

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create:startup-reopen"),
            threadId,
            projectId: ProjectId.make("project:startup-reopen"),
            title: "Startup reopen delegated steers",
            modelSelection: codexModel,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          const seqBeforeRun = yield* eventSink.latestSequence({ threadId });
          const turnRunning = yield* eventSink
            .stream({ threadId, afterSequence: seqBeforeRun })
            .pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "provider-turn.updated" && event.payload.status === "running",
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("send:startup-reopen"),
            threadId,
            messageId: MessageId.make("msg:startup-reopen"),
            text: "first",
            attachments: [],
            modelSelection: codexModel,
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(turnRunning);

          const proj = yield* orchestrator.getThreadProjection(threadId);
          const parentRun = proj.runs[0]!;
          const turn = proj.providerTurns[0]!;
          const now = yield* DateTime.now;
          const wake1Id = MessageId.make("message:crash-wake-cancelled");
          const wake2Id = MessageId.make("message:crash-wake-pending");
          const task1Id = NodeId.make("task:crash-wake-cancelled");
          const task2Id = NodeId.make("task:crash-wake-pending");

          const seedEvents: ReadonlyArray<OrchestrationV2DomainEvent> = [
            {
              id: EventId.make("event:crash-cohort"),
              type: "run.updated",
              threadId,
              runId: parentRun.id,
              occurredAt: now,
              payload: {
                ...parentRun,
                status: "interrupted",
                completedAt: now,
                delegatedCompletion: {
                  disposition: "open",
                  nextGeneration: 3,
                  delivery: null,
                },
              },
            },
            ...(
              [
                [task1Id, wake1Id, 1, "cancelled" as const],
                [task2Id, wake2Id, 2, "pending" as const],
              ] as const
            ).flatMap(
              ([
                id,
                messageId,
                generation,
                itemStatus,
              ]): ReadonlyArray<OrchestrationV2DomainEvent> => [
                {
                  id: EventId.make(`event:crash-task-${generation}`),
                  type: "subagent.updated",
                  threadId,
                  runId: parentRun.id,
                  nodeId: id,
                  occurredAt: now,
                  payload: {
                    id,
                    threadId,
                    runId: parentRun.id,
                    parentNodeId: parentRun.rootNodeId!,
                    origin: "app_owned",
                    createdBy: "agent",
                    driver: codexDriver,
                    providerInstanceId: codexInstanceId,
                    providerThreadId: null,
                    childThreadId: null,
                    nativeTaskRef: null,
                    prompt: "Do background work",
                    title: "Background test",
                    model: null,
                    completionWake: "always",
                    completionDelivery: { state: "delivered", observedByRunId: null },
                    status: "completed",
                    result: "done",
                    startedAt: now,
                    completedAt: now,
                    updatedAt: now,
                  },
                },
                {
                  id: EventId.make(`event:crash-msg-${generation}`),
                  type: "message.updated",
                  threadId,
                  runId: parentRun.id,
                  nodeId: parentRun.rootNodeId!,
                  occurredAt: now,
                  payload: {
                    id: messageId,
                    threadId,
                    runId: parentRun.id,
                    nodeId: parentRun.rootNodeId!,
                    role: "user",
                    text: "Delegated task completed",
                    attachments: [],
                    streaming: false,
                    createdBy: "agent",
                    creationSource: "server",
                    delegatedCompletion: {
                      parentRunId: parentRun.id,
                      generation,
                      taskIds: [id],
                    },
                    createdAt: now,
                    updatedAt: now,
                  },
                },
                {
                  id: EventId.make(`event:crash-item-${generation}`),
                  type: "turn-item.updated",
                  threadId,
                  runId: parentRun.id,
                  nodeId: parentRun.rootNodeId!,
                  occurredAt: now,
                  payload: {
                    id: IdAllocator.derive.userTurnItem({ messageId }),
                    threadId,
                    runId: parentRun.id,
                    nodeId: parentRun.rootNodeId!,
                    providerThreadId: turn.providerThreadId,
                    providerTurnId: turn.id,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: 50 + generation,
                    type: "notification" as const,
                    title: "Delegated task completed",
                    status: itemStatus,
                    summary: "Delegated task completed",
                    source: { kind: "delegated_task" as const, taskIds: [id] },
                    outcome: "completed" as const,
                    startedAt: now,
                    completedAt: itemStatus === "cancelled" ? now : null,
                    updatedAt: now,
                  },
                },
              ],
            ),
          ];
          for (const event of seedEvents) {
            yield* projections.apply(event);
          }
          offeredContinuations.length = 0;

          yield* orchestrator.recoverDelegatedTasks;

          const recovered = yield* orchestrator.getThreadProjection(threadId);
          const delivery = recovered.runs.find((run) => run.id === parentRun.id)
            ?.delegatedCompletion?.delivery;
          assert.equal(delivery?.generation, 3);
          assert.sameMembers([...(delivery?.taskIds ?? [])], [task1Id, task2Id]);
          for (const taskId of [task1Id, task2Id]) {
            assert.equal(
              recovered.subagents.find((task) => task.id === taskId)?.completionDelivery?.state,
              "claimed",
            );
          }
          for (const messageId of [wake1Id, wake2Id]) {
            assert.equal(
              recovered.turnItems.find(
                (item) => item.id === IdAllocator.derive.userTurnItem({ messageId }),
              )?.status,
              "interrupted",
            );
          }
          assert.isTrue(
            offeredContinuations.some(
              (request) =>
                request.threadId === threadId &&
                request.delegatedCompletion?.parentRunId === parentRun.id &&
                request.delegatedCompletion.generation === 3 &&
                request.delegatedCompletion.messageId === delivery!.messageId,
            ),
          );
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "[#51994] retires a Stop-dropped cancelled cohort.delivery during startup recovery without offering a wake",
    () =>
      Effect.gen(function* () {
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const offeredContinuations: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
          [];
        const continuationLayer = Layer.succeed(
          ProviderContinuationRequests.ProviderContinuationRequests,
          {
            offer: (request) => Effect.sync(() => void offeredContinuations.push(request)),
            take: Effect.never,
          },
        );
        const layer = makeHarnessLayer({
          name: "startup-retires-stopped-delivery",
          adapters: [
            makeAutoTestAdapter({
              instanceId: codexInstanceId,
              driver: codexDriver,
              capabilities: CodexProviderCapabilitiesV2,
              capturedTurns,
              autoCompleteTurns: false,
            }),
          ],
          continuationRequests: continuationLayer,
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const threadId = ThreadId.make("thread:startup-retires-stopped-delivery");

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create:startup-retires-stopped"),
            threadId,
            projectId: ProjectId.make("project:startup-retires-stopped"),
            title: "Startup retires stopped delivery",
            modelSelection: codexModel,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          const seqBeforeRun = yield* eventSink.latestSequence({ threadId });
          const turnRunning = yield* eventSink
            .stream({ threadId, afterSequence: seqBeforeRun })
            .pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "provider-turn.updated" && event.payload.status === "running",
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("send:startup-retires-stopped"),
            threadId,
            messageId: MessageId.make("msg:startup-retires-stopped"),
            text: "first",
            attachments: [],
            modelSelection: codexModel,
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(turnRunning);

          const proj = yield* orchestrator.getThreadProjection(threadId);
          const parentRun = proj.runs[0]!;
          const turn = proj.providerTurns[0]!;
          const now = yield* DateTime.now;
          const wakeId = MessageId.make("message:crash-stopped-delivery");
          const taskId = NodeId.make("task:crash-stopped-delivery");

          const seedEvents: ReadonlyArray<OrchestrationV2DomainEvent> = [
            {
              id: EventId.make("event:crash-stopped:cohort"),
              type: "run.updated",
              threadId,
              runId: parentRun.id,
              occurredAt: now,
              payload: {
                ...parentRun,
                status: "interrupted",
                completedAt: now,
                delegatedCompletion: {
                  disposition: "open",
                  nextGeneration: 2,
                  delivery: { generation: 1, messageId: wakeId, taskIds: [taskId] },
                },
              },
            },
            {
              id: EventId.make("event:crash-stopped:task"),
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
                driver: codexDriver,
                providerInstanceId: codexInstanceId,
                providerThreadId: null,
                childThreadId: null,
                nativeTaskRef: null,
                prompt: "Do background work",
                title: "Background test",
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
            {
              id: EventId.make("event:crash-stopped:msg"),
              type: "message.updated",
              threadId,
              runId: parentRun.id,
              nodeId: parentRun.rootNodeId!,
              occurredAt: now,
              payload: {
                id: wakeId,
                threadId,
                runId: parentRun.id,
                nodeId: parentRun.rootNodeId!,
                role: "user",
                text: "Delegated task completed",
                attachments: [],
                streaming: false,
                createdBy: "agent",
                creationSource: "server",
                delegatedCompletion: {
                  parentRunId: parentRun.id,
                  generation: 1,
                  taskIds: [taskId],
                },
                createdAt: now,
                updatedAt: now,
              },
            },
            {
              id: EventId.make("event:crash-stopped:item"),
              type: "turn-item.updated",
              threadId,
              runId: parentRun.id,
              nodeId: parentRun.rootNodeId!,
              occurredAt: now,
              payload: {
                id: IdAllocator.derive.userTurnItem({ messageId: wakeId }),
                threadId,
                runId: parentRun.id,
                nodeId: parentRun.rootNodeId!,
                providerThreadId: turn.providerThreadId,
                providerTurnId: turn.id,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 51,
                type: "notification",
                title: "Delegated task completed",
                status: "cancelled",
                summary: "Delegated task completed",
                source: { kind: "delegated_task", taskIds: [taskId] },
                outcome: "completed",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            },
            {
              id: EventId.make("event:crash-stopped:stop"),
              type: "turn-item.updated",
              threadId,
              runId: parentRun.id,
              nodeId: parentRun.rootNodeId!,
              occurredAt: now,
              payload: {
                id: IdAllocator.derive.runSignalTurnItem({
                  runId: parentRun.id,
                  signal: "interrupt-request",
                }),
                threadId,
                runId: parentRun.id,
                nodeId: parentRun.rootNodeId!,
                providerThreadId: turn.providerThreadId,
                providerTurnId: turn.id,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 52,
                type: "run_interrupt_request",
                title: "Stopped",
                status: "completed",
                message: "User stopped",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            },
          ];
          for (const event of seedEvents) {
            yield* projections.apply(event);
          }
          offeredContinuations.length = 0;

          yield* orchestrator.recoverDelegatedTasks;

          assert.deepEqual(offeredContinuations, []);
          const recovered = yield* orchestrator.getThreadProjection(threadId);
          const recoveredRun = recovered.runs.find((run) => run.id === parentRun.id);
          assert.isDefined(recoveredRun?.delegatedCompletion);
          assert.isNull(recoveredRun!.delegatedCompletion!.delivery);
          assert.equal(
            recovered.subagents.find((task) => task.id === taskId)?.completionDelivery?.state,
            "disposed",
          );
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped),
  );

  it.live.each([
    "edit-first-turn",
    "edit-first-turn-then-switch",
    "edit-first-turn-during-rollback",
    "edit-first-turn-truncating",
    "edit-imported-first-turn",
  ] as const)(
    "resends V1 import or imported-session history after Edit from here: %s",
    (scenario) =>
      Effect.gen(function* () {
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const generation = yield* Ref.make(0);
        const migratedFromV1 = scenario !== "edit-imported-first-turn";
        const racesRollback = scenario === "edit-first-turn-during-rollback";
        const holdRollback = {
          held: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
        };
        const layer = makeHarnessLayer({
          name: `imported-edit-from-here-${scenario}`,
          adapters: [
            makeAutoTestAdapter({
              instanceId: claudeInstanceId,
              driver: CLAUDE_PROVIDER,
              // ACP cannot truncate, so its rollback swaps in an empty session.
              capabilities:
                scenario === "edit-imported-first-turn"
                  ? AcpProviderCapabilitiesV2
                  : ClaudeProviderCapabilitiesV2,
              capturedTurns,
              nativeThreadGeneration: generation,
              ...(racesRollback ? { holdRollback } : {}),
              rollbackMode:
                scenario === "edit-first-turn-truncating" ? "truncates" : "replaces_native_thread",
            }),
            makeAutoTestAdapter({
              instanceId: codexInstanceId,
              driver: codexDriver,
              capabilities: CodexProviderCapabilitiesV2,
              capturedTurns,
            }),
          ],
          runEffectWorker: true,
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const threadId = ThreadId.make(`thread:imported-edit:${scenario}`);
          const projectId = ProjectId.make("project:imported-edit");

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`create:${scenario}`),
            threadId,
            projectId,
            createdBy: "system",
            creationSource: "server",
            title: "Imported Claude Code session",
            modelSelection: claudeModel,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          const created = yield* orchestrator.getThreadProjection(threadId);
          const at = created.thread.createdAt;
          const importedProviderThread: OrchestrationV2ProviderThread = {
            id: ProviderThreadId.make(`provider-thread:imported:${scenario}`),
            driver: CLAUDE_PROVIDER,
            providerInstanceId: claudeInstanceId,
            providerSessionId: null,
            appThreadId: threadId,
            ownerNodeId: null,
            nativeThreadRef: {
              driver: CLAUDE_PROVIDER,
              nativeId: "native-session",
              strength: "strong",
            },
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            createdAt: at,
            updatedAt: at,
          };
          const common = {
            threadId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            status: "completed" as const,
            title: null,
            startedAt: at,
            completedAt: at,
            updatedAt: at,
          };
          yield* eventSink.write({
            events: [
              {
                id: EventId.make(`imported:thread:${scenario}`),
                type: "thread.metadata-updated",
                threadId,
                providerInstanceId: claudeInstanceId,
                occurredAt: at,
                payload: {
                  ...created.thread,
                  historyOrigin: "v1_import",
                  activeProviderThreadId: migratedFromV1 ? null : importedProviderThread.id,
                },
              },
              {
                id: EventId.make(`imported:user-msg:${scenario}`),
                type: "message.updated",
                threadId,
                occurredAt: at,
                payload: {
                  createdBy: "user",
                  creationSource: "server",
                  id: MessageId.make(`imported:user:${scenario}`),
                  threadId,
                  runId: null,
                  nodeId: null,
                  role: "user",
                  text: "Remember the code word PELICAN.",
                  attachments: [],
                  streaming: false,
                  createdAt: at,
                  updatedAt: at,
                },
              },
              {
                id: EventId.make(`imported:user-item:${scenario}`),
                type: "turn-item.updated",
                threadId,
                occurredAt: at,
                payload: {
                  ...common,
                  id: TurnItemId.make(`imported:user:${scenario}`),
                  ordinal: 1,
                  createdBy: "user",
                  creationSource: "server",
                  type: "user_message",
                  messageId: MessageId.make(`imported:user:${scenario}`),
                  inputIntent: "turn_start",
                  text: "Remember the code word PELICAN.",
                  attachments: [],
                },
              },
              {
                id: EventId.make(`imported:assistant-item:${scenario}`),
                type: "turn-item.updated",
                threadId,
                occurredAt: at,
                payload: {
                  ...common,
                  id: TurnItemId.make(`imported:assistant:${scenario}`),
                  ordinal: 2,
                  type: "assistant_message",
                  messageId: MessageId.make(`imported:assistant:${scenario}`),
                  text: "OK",
                  streaming: false,
                },
              },
              ...(migratedFromV1
                ? []
                : [
                    {
                      id: EventId.make(`imported:pt:${scenario}`),
                      type: "provider-thread.updated" as const,
                      threadId,
                      driver: CLAUDE_PROVIDER,
                      providerInstanceId: claudeInstanceId,
                      occurredAt: at,
                      payload: importedProviderThread,
                    },
                  ]),
            ],
          });

          const startSend = (ordinal: number, modelSelection: ModelSelection) =>
            Effect.gen(function* () {
              const afterSequence = yield* eventSink.latestSequence({ threadId });
              const done = yield* eventSink.stream({ threadId, afterSequence }).pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "run.updated" &&
                    event.payload.ordinal === ordinal &&
                    (event.payload.status === "completed" || event.payload.status === "failed"),
                ),
                Stream.take(1),
                Stream.runDrain,
                Effect.forkScoped,
              );
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`imported:${scenario}:${ordinal}`),
                threadId,
                messageId: MessageId.make(`imported:${scenario}:${ordinal}`),
                createdBy: "user",
                creationSource: "web",
                text: "What was the code word?",
                attachments: [],
                modelSelection,
                dispatchMode: { type: "start_immediately" },
              });
              return done;
            });

          const send = (ordinal: number, modelSelection: ModelSelection) =>
            Effect.gen(function* () {
              const done = yield* startSend(ordinal, modelSelection);
              yield* Fiber.join(done);
              yield* worker.drain();
            });

          yield* send(1, claudeModel);
          const baseline = (yield* orchestrator.getThreadProjection(threadId)).checkpoints.find(
            (checkpoint) => (checkpoint.appRunOrdinal ?? 0) === 0 && checkpoint.status === "ready",
          );
          assert.isDefined(baseline);
          const seqBeforeRollback = yield* eventSink.latestSequence({ threadId });
          const rolledBack = yield* eventSink
            .stream({ threadId, afterSequence: seqBeforeRollback })
            .pipe(
              Stream.filter(
                ({ event }) =>
                  (event.type === "run.updated" &&
                    event.payload.ordinal === 1 &&
                    event.payload.status === "rolled_back") ||
                  (event.type === "thread.metadata-updated" &&
                    event.payload.rollbackFailure != null),
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );
          yield* orchestrator.dispatch({
            type: "checkpoint.rollback",
            commandId: CommandId.make(`imported:rollback:${scenario}`),
            threadId,
            scopeId: baseline!.scopeId,
            checkpointId: baseline!.id,
            restoreFiles: false,
          });
          if (racesRollback) {
            // Another client sends while the rollback is still emptying the session.
            yield* Deferred.await(holdRollback.held);
            const done2 = yield* Effect.gen(function* () {
              const done = yield* startSend(2, claudeModel);
              const mid = yield* orchestrator.getThreadProjection(threadId);
              assert.equal(mid.runs[0]?.status, "completed");
              assert.equal(mid.runs[1]?.status, "starting");
              return done;
            }).pipe(Effect.ensuring(Deferred.succeed(holdRollback.release, undefined)));
            yield* Fiber.join(rolledBack);
            yield* Fiber.join(done2);
            yield* worker.drain();
          } else {
            yield* Fiber.join(rolledBack);
            yield* worker.drain();
            if (scenario === "edit-first-turn-then-switch") {
              yield* send(2, codexModel);
              yield* send(3, claudeModel);
            } else {
              yield* send(2, claudeModel);
            }
          }

          const projection = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(projection.runs[0]?.status, "rolled_back");
          assert.equal(projection.runs.at(-1)?.status, "completed");
          const claudeTurn = (yield* Ref.get(capturedTurns)).findLast(
            (turn) => turn.driver === CLAUDE_PROVIDER,
          );
          assert.equal(
            (claudeTurn?.text ?? "").split("Remember the code word PELICAN.").length - 1,
            1,
          );
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped),
  );

  it.live.each(["native", "legacy", "buffered wake"] as const)(
    "starts a replacement native thread as new after resume fallback with %s attempts",
    (attempts) =>
      Effect.gen(function* () {
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const failResumeOnce = yield* Ref.make(false);
        const generation = yield* Ref.make(0);
        const layer = makeHarnessLayer({
          name: `resume-fallback-${attempts.replace(/\s+/g, "-")}`,
          adapters: [
            makeAutoTestAdapter({
              instanceId: claudeInstanceId,
              driver: CLAUDE_PROVIDER,
              capabilities: ClaudeProviderCapabilitiesV2,
              capturedTurns,
              failResumeOnce,
              nativeThreadGeneration: generation,
            }),
          ],
          runEffectWorker: true,
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const threadId = ThreadId.make(`thread:resume-fallback:${attempts}`);
          const projectId = ProjectId.make("project:resume-fallback");

          const runToCompletion = Effect.fn("resumeFallback.runToCompletion")(function* (
            ordinal: number,
            wake = false,
          ) {
            const afterSequence = yield* eventSink.latestSequence({ threadId });
            const done = yield* eventSink.stream({ threadId, afterSequence }).pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.payload.ordinal === ordinal &&
                  (event.payload.status === "completed" || event.payload.status === "failed"),
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`resume-fallback:${attempts}:${ordinal}`),
              threadId,
              messageId: MessageId.make(`resume-fallback:${attempts}:${ordinal}`),
              ...(wake
                ? {
                    createdBy: "agent" as const,
                    creationSource: "provider" as const,
                    notification: {
                      source: { kind: "background_task" as const },
                      outcome: "updated" as const,
                      summary: "Background task output",
                    },
                  }
                : {
                    createdBy: "user" as const,
                    creationSource: "web" as const,
                  }),
              text: wake ? "" : `Request ${ordinal}`,
              attachments: [],
              modelSelection: claudeModel,
              dispatchMode: wake ? { type: "queue_after_active" } : { type: "start_immediately" },
            });
            yield* Fiber.join(done);
            yield* worker.drain();
          });

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`resume-fallback:create:${attempts}`),
            threadId,
            projectId,
            createdBy: "user",
            creationSource: "web",
            title: "Resume fallback",
            modelSelection: claudeModel,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* runToCompletion(1);
          const providerThread = (yield* orchestrator.getThreadProjection(
            threadId,
          )).providerThreads.at(0);
          assert.isDefined(providerThread?.providerSessionId);

          yield* orchestrator.dispatch({
            type: "provider-session.detach",
            commandId: CommandId.make(`resume-fallback:detach:${attempts}`),
            threadId,
            providerSessionId: providerThread!.providerSessionId!,
          });
          yield* worker.drain();

          if (attempts === "legacy") {
            const existing = yield* orchestrator.getThreadProjection(threadId);
            yield* eventSink.write({
              events: existing.attempts.map(
                ({ nativeThreadId: _nativeThreadId, ...legacy }, index) => ({
                  id: EventId.make(`resume-fallback-legacy-attempt:${index}`),
                  type: "run-attempt.updated" as const,
                  threadId,
                  occurredAt: existing.thread.createdAt,
                  payload: legacy,
                }),
              ),
            });
          }

          yield* Ref.set(failResumeOnce, true);
          yield* runToCompletion(2, attempts === "buffered wake");
          yield* runToCompletion(3);

          const turns = yield* Ref.get(capturedTurns);
          assert.equal(turns.length, 3);
          assert.equal(yield* Ref.get(generation), 2);
          assert.notEqual(turns[1]?.nativeThreadId, turns[0]?.nativeThreadId);
          assert.isAbove(turns[1]?.providerTurnOrdinal ?? 0, 1);
          assert.isFalse(turns[1]?.nativeThreadHasTurns);
          assert.equal(turns[2]?.nativeThreadId, turns[1]?.nativeThreadId);
          assert.isTrue(turns[2]?.nativeThreadHasTurns);

          if (attempts === "buffered wake") {
            assert.equal(turns[1]?.creationSource, "server");
            assert.include(turns[1]?.text, "Request 1");
            assert.include(turns[1]?.text, "can no longer be resumed");
          }

          const projection = yield* orchestrator.getThreadProjection(threadId);
          const run2 = projection.runs[1]!;
          const handoff = projection.contextHandoffs.find(
            (candidate) => candidate.targetRunId === run2.id,
          );
          assert.deepEqual(
            projection.turnItems
              .filter((item) => item.runId === run2.id)
              .toSorted((left, right) => left.ordinal - right.ordinal)
              .slice(0, 2)
              .map((item) => (item.type === "handoff" ? item.contextHandoffId : item.type)),
            [handoff?.id, attempts === "buffered wake" ? "notification" : "user_message"],
          );
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped),
  );
});
