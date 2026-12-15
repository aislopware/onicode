import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@onicode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import { hubExecSessionId } from "../codeMode/hubExecSession.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@onicode/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for record controls"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "code-exec-request-record" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

const threadId = ThreadId.make("thread:code-exec-request");
const runId = RunId.make("run:code-exec-request");
const rootNodeId = NodeId.make("node:code-exec-request:root");
const execNodeId = NodeId.make("node:code-exec-request:exec");
const execItemId = TurnItemId.make("turn-item:code-exec-request:exec");
const execId = "exec_7f3a";
const now = DateTime.makeUnsafe("2026-12-06T10:00:00.000Z");
const options = [
  { decision: "cancel" as const, label: "Cancel" },
  { decision: "decline" as const, label: "Decline" },
  { decision: "accept" as const, label: "Approve" },
];

const card = (name: string) => ({
  nodeId: NodeId.make(`node:code-exec-request:${name}`),
  turnItemId: TurnItemId.make(`turn-item:code-exec-request:${name}`),
  requestId: RuntimeRequestId.make(`request:code-exec-request:${name}`),
});

/**
 * A background script outlives the turn that launched it: its upstream server's input request
 * opens a card in the completed run, and the answer goes back through Onicode, not a provider
 * session the thread may no longer hold.
 */
it.effect("opens, answers and closes an upstream input card for a background script", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-code-exec-request"),
      threadId,
      projectId: ProjectId.make("project:code-exec-request"),
      title: "Background script",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* projections.apply({
      id: EventId.make("code-exec-request:run"),
      type: "run.created",
      threadId,
      occurredAt: now,
      payload: {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make("message:code-exec-request"),
        rootNodeId,
        activeAttemptId: null,
        status: "completed",
        requestedAt: now,
        startedAt: now,
        completedAt: now,
        checkpointId: null,
        contextHandoffId: null,
      },
    });
    yield* projections.apply({
      id: EventId.make("code-exec-request:exec-item"),
      type: "turn-item.updated",
      threadId,
      runId,
      nodeId: execNodeId,
      occurredAt: now,
      payload: {
        id: execItemId,
        threadId,
        runId,
        nodeId: execNodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: { driver: adapter.driver, nativeId: `exec:${execId}`, strength: "strong" },
        parentItemId: null,
        ordinal: 1,
        status: "running",
        title: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "dynamic_tool",
        toolName: "code_exec",
        input: { background: true },
      },
    });

    const record = (
      commandId: string,
      target: ReturnType<typeof card>,
      status: "pending" | "resolved" | "expired" | "cancelled",
      decision?: "accept" | "decline",
      withdrawsApproval?: true,
    ) =>
      orchestrator.dispatch({
        type: "code_exec_request.record",
        commandId: CommandId.make(commandId),
        threadId,
        runId,
        ...target,
        execId,
        status,
        appName: "linear",
        prompt: "Which team should the issue go to?",
        options,
        // A tier-2 script card carries the script for the client's code-mode card.
        codeMode: { script: "await oni.threads.list()", manifest: [] },
        ...(decision === undefined ? {} : { decision }),
        ...(withdrawsApproval === undefined ? {} : { withdrawsApproval }),
      });
    const read = Effect.gen(function* () {
      const records = yield* projections.getThreadRecords(threadId, [
        "nodes",
        "turnItems",
        "runtimeRequests",
      ]);
      return records;
    });

    const answered = card("answered");
    yield* record("code-exec-request:open", answered, "pending");
    // A retried record finds its card open and changes nothing.
    yield* record("code-exec-request:open-again", answered, "pending");
    const opened = yield* read;
    const node = opened.nodes.find((candidate) => candidate.id === answered.nodeId);
    assert.deepInclude(node, {
      kind: "approval_request",
      status: "waiting",
      parentNodeId: execNodeId,
      rootNodeId,
      runtimeRequestId: answered.requestId,
    });
    const request = opened.runtimeRequests.find((candidate) => candidate.id === answered.requestId);
    assert.deepInclude(request, { kind: "mcp-elicitation", status: "pending" });
    assert.deepEqual(request?.responseCapability, {
      type: "live",
      providerSessionId: hubExecSessionId(execId),
      supportsFeedback: false,
    });
    const items = opened.turnItems.filter((item) => item.type === "approval_request");
    assert.equal(items.length, 1);
    assert.deepInclude(items[0], {
      id: answered.turnItemId,
      parentItemId: execItemId,
      status: "waiting",
      requestId: answered.requestId,
      requestKind: "mcp-elicitation",
      appName: "linear",
      prompt: "Which team should the issue go to?",
      codeMode: { script: "await oni.threads.list()", manifest: [] },
    });

    // No provider session is attached; the answer still reaches the script's registry.
    const respondId = CommandId.make("code-exec-request:respond");
    yield* orchestrator.dispatch({
      type: "runtime-request.respond",
      commandId: respondId,
      threadId,
      requestId: answered.requestId,
      decision: "accept",
    });
    assert.deepEqual(
      (yield* outbox.listByCommandId(respondId)).map((effect) => effect.request),
      [
        {
          type: "runtime-request.respond",
          providerSessionId: hubExecSessionId(execId),
          requestId: answered.requestId,
          decision: "accept",
        },
      ],
    );
    // The registry's own close after the answer finds nothing left to close.
    yield* record("code-exec-request:close-answered", answered, "resolved", "decline");
    const afterAnswer = yield* read;
    assert.deepInclude(
      afterAnswer.runtimeRequests.find((candidate) => candidate.id === answered.requestId),
      { status: "resolved", decision: "accept" },
    );
    assert.equal(
      afterAnswer.turnItems.find((item) => item.id === answered.turnItemId)?.status,
      "completed",
    );
    // A plain late expiry cannot relabel the answer either.
    yield* record("code-exec-request:expire-answered", answered, "expired");
    assert.deepInclude(
      (yield* read).runtimeRequests.find((candidate) => candidate.id === answered.requestId),
      { status: "resolved", decision: "accept" },
    );
    // An approval its asker could not apply closes as expired, so the card does not read as done.
    yield* record("code-exec-request:withdraw", answered, "expired", undefined, true);
    const withdrawn = yield* read;
    const withdrawnRequest = withdrawn.runtimeRequests.find(
      (candidate) => candidate.id === answered.requestId,
    );
    assert.equal(withdrawnRequest?.status, "expired");
    assert.isUndefined(withdrawnRequest?.decision);
    assert.equal(
      withdrawn.nodes.find((candidate) => candidate.id === answered.nodeId)?.status,
      "cancelled",
    );
    assert.equal(
      withdrawn.turnItems.find((item) => item.id === answered.turnItemId)?.status,
      "cancelled",
    );

    // A script that ends or times out first takes its card down unanswered.
    const expired = card("expired");
    yield* record("code-exec-request:open-expired", expired, "pending");
    yield* record("code-exec-request:expire", expired, "expired");
    const closed = yield* read;
    assert.equal(
      closed.runtimeRequests.find((candidate) => candidate.id === expired.requestId)?.status,
      "expired",
    );
    assert.equal(
      closed.nodes.find((candidate) => candidate.id === expired.nodeId)?.status,
      "cancelled",
    );
    assert.equal(
      closed.turnItems.find((item) => item.id === expired.turnItemId)?.status,
      "cancelled",
    );
    const late = yield* Effect.flip(
      orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("code-exec-request:respond-expired"),
        threadId,
        requestId: expired.requestId,
        decision: "accept",
      }),
    );
    assert.match(String((late as { cause?: unknown }).cause ?? ""), /is expired/);
  }).pipe(Effect.provide(layerTest)),
);
