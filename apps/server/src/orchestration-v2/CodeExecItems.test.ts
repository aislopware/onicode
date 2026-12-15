import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  ExecId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  type RunId,
  ThreadId,
  TurnItemId,
} from "@onicode/contracts";
import type * as ProviderAdapter from "@onicode/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { makeCells } from "../codeMode/CodeModeContext.ts";
import * as CodeModeThreadReactor from "../codeMode/CodeModeThreadReactor.ts";
import * as HubExecControl from "../codeMode/HubExecControl.ts";
import * as McpSessionRegistryTest from "../mcp/McpSessionRegistry.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventStore from "./EventStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Runs here never reach a provider"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = ThreadManagementService.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(layerDatabase),
      ),
      EventStore.layer.pipe(Layer.provide(layerDatabase)),
      EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "code-exec-items" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      ),
    ),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
);

/** A thread whose running run has a provider thread, as a run that called `run_code` has. */
const threadWithRun = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:code-exec"),
      title: threadId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`send:${threadId}`),
      threadId,
      messageId: MessageId.make(`message:${threadId}`),
      text: "run a script",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const run = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
    const now = yield* DateTime.now;
    const providerThreadId = ProviderThreadId.make(`provider-thread:${threadId}`);
    yield* projections.apply({
      id: EventId.make(`event:${threadId}:provider-thread`),
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: providerThreadId,
        driver,
        providerInstanceId: instanceId,
        providerSessionId: ProviderSessionId.make("session"),
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: run.ordinal,
        lastRunOrdinal: run.ordinal,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      },
    });
    yield* projections.apply({
      id: EventId.make(`event:${threadId}:run`),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, providerThreadId },
    });
    return run;
  });

const record = (
  threadId: ThreadId,
  run: { readonly id: RunId },
  execId: string,
  n: number,
  status: "pending" | "running" | "completed" | "failed" | "interrupted",
  wake?: string,
) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "code_exec.record",
      commandId: CommandId.make(`code-exec:${execId}:${n}`),
      threadId,
      runId: run.id,
      nodeId: NodeId.make(`exec-node:${execId}`),
      turnItemId: TurnItemId.make(`exec-item:${execId}`),
      execId: ExecId.make(execId),
      status,
      title: "Script: poll CI",
      input: { code: "// poll CI\nreturn 1;", background: true },
      output: { execId, status, callCount: n },
      ...(wake === undefined
        ? {}
        : {
            wake: {
              messageId: MessageId.make(`message:code-exec:${execId}`),
              text: wake,
              notification: {
                source: { kind: "background_task" as const },
                outcome: status === "completed" ? ("completed" as const) : ("failed" as const),
                summary: "Background script finished",
              },
            },
          }),
    }),
  );

/** A Stop that reached the run before its provider stopped. */
const requestStop = (
  threadId: ThreadId,
  run: { readonly id: RunId; readonly rootNodeId: NodeId | null },
) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    assert.isNotNull(run.rootNodeId);
    yield* projections.apply({
      id: EventId.make(`event:${threadId}:stop`),
      type: "turn-item.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: {
        id: TurnItemId.make(`interrupt:${run.id}`),
        threadId,
        runId: run.id,
        nodeId: run.rootNodeId,
        providerThreadId: ProviderThreadId.make(`provider-thread:${threadId}`),
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 100,
        status: "completed",
        title: "Interrupt requested",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "run_interrupt_request",
        message: "Stopped",
      },
    });
  });

const endRun = (threadId: ThreadId, run: { readonly id: RunId }) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
    yield* projections.apply({
      id: EventId.make(`event:${threadId}:ended`),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: yield* DateTime.now,
      payload: { ...runs.find((candidate) => candidate.id === run.id)!, status: "completed" },
    });
  });

const execItem = (threadId: ThreadId, execId: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projection = yield* orchestrator.getThreadProjection(threadId);
    const item = projection.turnItems.find((candidate) => candidate.id === `exec-item:${execId}`);
    const node = projection.nodes.find((candidate) => candidate.id === `exec-node:${execId}`);
    return { item, node, projection };
  });

it.effect("code_exec.record writes a server-owned exec: item and its tool_call node", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:code-exec-record");
    const run = yield* threadWithRun(threadId);
    yield* record(threadId, run, "exec-1", 1, "pending");
    yield* record(threadId, run, "exec-1", 2, "running");
    const { item, node } = yield* execItem(threadId, "exec-1");
    assert.strictEqual(item?.type, "dynamic_tool");
    assert.strictEqual(item?.status, "running");
    assert.strictEqual(item?.providerThreadId, null);
    assert.deepEqual(item?.nativeItemRef, { driver, nativeId: "exec:exec-1", strength: "strong" });
    assert.strictEqual(item?.type === "dynamic_tool" ? item.toolName : undefined, "run_code");
    assert.strictEqual(node?.kind, "tool_call");
    assert.strictEqual(node?.countsForRun, false);
    assert.strictEqual(node?.parentNodeId, run.rootNodeId);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a completed exec wakes the thread once; an ended item takes no later record", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:code-exec-wake");
    const run = yield* threadWithRun(threadId);
    yield* record(threadId, run, "exec-2", 1, "running");
    yield* record(
      threadId,
      run,
      "exec-2",
      2,
      "completed",
      "Background script exec:exec-2 finished",
    );
    yield* record(threadId, run, "exec-2", 3, "running");
    const { item, projection } = yield* execItem(threadId, "exec-2");
    assert.strictEqual(item?.status, "completed");
    const wakes = projection.messages.filter(
      (message) => message.id === "message:code-exec:exec-2",
    );
    assert.lengthOf(wakes, 1);
    assert.strictEqual(wakes[0]?.text, "Background script exec:exec-2 finished");
    assert.strictEqual(wakes[0]?.createdBy, "agent");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("code-exec.stop ends that exec's item and node, once, with no wake", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:code-exec-stop");
    const run = yield* threadWithRun(threadId);
    yield* record(threadId, run, "exec-3", 1, "running");
    yield* record(threadId, run, "exec-4", 1, "pending");
    const stop = (n: number) =>
      orchestrator.dispatch({
        type: "code-exec.stop",
        commandId: CommandId.make(`stop:exec-3:${n}`),
        threadId,
        execId: "exec-3",
      });
    yield* stop(1);
    const stopped = yield* execItem(threadId, "exec-3");
    assert.strictEqual(stopped.item?.status, "interrupted");
    assert.strictEqual(stopped.node?.status, "interrupted");
    assert.strictEqual((yield* execItem(threadId, "exec-4")).item?.status, "pending");
    const before = stopped.projection.turnItems.length;
    yield* stop(2);
    const after = yield* execItem(threadId, "exec-3");
    assert.strictEqual(after.projection.turnItems.length, before);
    assert.isFalse(
      after.projection.messages.some((message) => message.id === "message:code-exec:exec-3"),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("thread Stop ends every active exec item; a plain run interrupt keeps them", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:code-exec-thread-stop");
    const run = yield* threadWithRun(threadId);
    yield* record(threadId, run, "exec-5", 1, "running");
    yield* orchestrator.dispatch({
      type: "run.interrupt",
      commandId: CommandId.make("interrupt:code-exec"),
      threadId,
      runId: run.id,
    });
    assert.strictEqual((yield* execItem(threadId, "exec-5")).item?.status, "running");
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop:code-exec-thread"),
      threadId,
    });
    const { item, node } = yield* execItem(threadId, "exec-5");
    assert.strictEqual(item?.status, "interrupted");
    assert.strictEqual(node?.status, "interrupted");
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  ["Stop reached the run, its provider not yet stopped", "stop"],
  ["the run ended", "ended"],
] as const)("a new exec item is refused once %s; existing items still end", ([, closed]) =>
  Effect.gen(function* () {
    const threadId = ThreadId.make(`thread:code-exec-late-${closed}`);
    const run = yield* threadWithRun(threadId);
    yield* record(threadId, run, "exec-13", 1, "running");
    if (closed === "stop") {
      yield* requestStop(threadId, run);
    } else {
      yield* endRun(threadId, run);
    }
    // A launch admitted before the Stop committed records its item after it.
    const refused = yield* record(threadId, run, "exec-14", 1, "running").pipe(Effect.flip);
    assert.strictEqual(refused._tag, "OrchestratorDispatchError");
    assert.isUndefined((yield* execItem(threadId, "exec-14")).item);
    yield* record(threadId, run, "exec-13", 2, "completed");
    assert.strictEqual((yield* execItem(threadId, "exec-13")).item?.status, "completed");
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "a settled run takes new exec items while its background subagent works, until Stop reaches it",
  () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:code-exec-background-subagent");
      const run = yield* threadWithRun(threadId);
      const shell = yield* projections.getThreadShell(threadId);
      const { providerThreads, runs } = yield* projections.getThreadRecords(threadId, [
        "providerThreads",
        "runs",
      ]);
      // A run that never started owns no background work, so this one started before it ended.
      yield* projections.apply({
        id: EventId.make(`event:${threadId}:ended`),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: yield* DateTime.now,
        payload: {
          ...runs.find((candidate) => candidate.id === run.id)!,
          status: "completed",
          startedAt: yield* DateTime.now,
        },
      });
      yield* projections.apply({
        id: EventId.make(`event:${threadId}:background-subagent`),
        type: "provider-thread.updated",
        threadId,
        occurredAt: yield* DateTime.now,
        payload: {
          ...providerThreads.find((thread) => thread.id === shell?.activeProviderThreadId)!,
          pendingBackgroundTasks: [{ taskId: "subagent-1", kind: "subagent" }],
        },
      });
      yield* record(threadId, run, "exec-15", 1, "running");
      assert.strictEqual((yield* execItem(threadId, "exec-15")).item?.status, "running");
      yield* requestStop(threadId, run);
      const refused = yield* record(threadId, run, "exec-16", 1, "running").pipe(Effect.flip);
      assert.strictEqual(refused._tag, "OrchestratorDispatchError");
      assert.isUndefined((yield* execItem(threadId, "exec-16")).item);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("the item's Stop reaches the exec through the reactor; archive stops the rest", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const hub = yield* HubExecControl.HubExecControl;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* Effect.flatMap(CodeModeThreadReactor.make, (reactor) => reactor.start());
    const threadId = ThreadId.make("thread:code-exec-reactor");
    const run = yield* threadWithRun(threadId);
    const started: Array<string> = [];
    const launch = (execId: string) =>
      hub.launch(
        {
          execId: ExecId.make(execId),
          threadId,
          runId: run.id,
          cells: makeCells({ background: true, capabilities: new Set(["code-mode"]) }),
          threadClosed: HubExecControl.threadClosedFrom(projections, threadId),
        },
        Effect.sync(() => void started.push(execId)).pipe(Effect.andThen(Effect.never)),
      );
    const refusal = (execId: string) =>
      Effect.gen(function* () {
        const error = yield* launch(execId).pipe(Effect.asVoid, Effect.flip);
        assert.isUndefined(yield* hub.phase(ExecId.make(execId)));
        assert.notInclude(started, execId);
        return [error.reason, error.data];
      });
    const stopped = yield* launch("exec-6");
    const archived = yield* launch("exec-7");
    yield* record(threadId, run, "exec-6", 1, "running");
    yield* orchestrator.dispatch({
      type: "code-exec.stop",
      commandId: CommandId.make("stop:exec-6"),
      threadId,
      execId: "exec-6",
    });
    const stopError = yield* Effect.flip(stopped);
    assert.deepEqual([stopError.reason, stopError.data], ["stopped", { cause: "stop" }]);
    assert.strictEqual(yield* hub.phase(ExecId.make("exec-7")), "running");
    yield* orchestrator.dispatch({
      type: "thread.archive",
      commandId: CommandId.make("archive:code-exec-reactor"),
      threadId,
    });
    const archiveError = yield* Effect.flip(archived);
    assert.deepEqual(archiveError.data, { cause: "archive" });
    // A start recorded after the archive, or the delete, adds no item no reactor would stop.
    yield* record(threadId, run, "exec-8", 1, "running");
    assert.isUndefined((yield* execItem(threadId, "exec-8")).item);
    // A launch after the reactor's stop is refused; once unarchived the thread launches again.
    assert.deepEqual(yield* refusal("exec-10"), ["stopped", { cause: "archive" }]);
    yield* orchestrator.dispatch({
      type: "thread.unarchive",
      commandId: CommandId.make("unarchive:code-exec-reactor"),
      threadId,
    });
    const reopened = yield* launch("exec-11");
    assert.strictEqual(yield* hub.phase(ExecId.make("exec-11")), "running");
    yield* orchestrator.dispatch({
      type: "thread.delete",
      commandId: CommandId.make("delete:code-exec-reactor"),
      threadId,
    });
    assert.deepEqual((yield* Effect.flip(reopened)).data, { cause: "delete" });
    assert.deepEqual(yield* refusal("exec-12"), ["stopped", { cause: "delete" }]);
    yield* record(threadId, run, "exec-9", 1, "running");
    assert.isUndefined((yield* execItem(threadId, "exec-9")).item);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(HubExecControl.layer, McpSessionRegistryTest.layer).pipe(
        Layer.provideMerge(layerTest),
      ),
    ),
  ),
);

it.effect("a record that lands after its thread is deleted writes nothing", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:code-exec-deleted");
    const run = yield* threadWithRun(threadId);
    yield* record(threadId, run, "exec-8", 1, "running");
    yield* orchestrator.dispatch({
      type: "thread.delete",
      commandId: CommandId.make("delete:code-exec-deleted"),
      threadId,
    });

    yield* record(threadId, run, "exec-8", 2, "interrupted");
    yield* record(threadId, run, "exec-9", 1, "running");

    const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"]);
    assert.deepEqual(
      turnItems
        .filter((item) => item.id.startsWith("exec-item:"))
        .map((item) => [item.id, item.status]),
      [["exec-item:exec-8", "running"]],
    );
  }).pipe(Effect.provide(layerTest)),
);
