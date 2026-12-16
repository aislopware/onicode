import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  ContextTransferId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type McpAppRequestError,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2TurnItem,
} from "@onicode/contracts";
import * as ProviderAdapter from "@onicode/provider-core/server/ProviderAdapter";
import { runCodeItemOutput } from "@onicode/shared/toolOutput";
import { assert, describe, it } from "@effect/vitest";
import { McpSchema } from "effect/ai";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { UpstreamMcpPool } from "../codeMode/upstream/UpstreamMcpPool.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpAppModelContext from "./McpAppModelContext.ts";
import * as McpAppRequests from "./McpAppRequests.ts";

const now = DateTime.makeUnsafe(0);
const projectId = ProjectId.make("project-app");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const threadId = ThreadId.make("thread-app");
const appRunId = RunId.make("run-app");
const itemId = TurnItemId.make("item-app");
const providerThreadId = ProviderThreadId.make("provider-thread-app");
const providerSessionId = ProviderSessionId.make("provider-session-app");
const forkId = ThreadId.make("thread-fork");
const unrelatedId = ThreadId.make("thread-unrelated");
const deepForkId = (depth: number) => ThreadId.make(`thread-deep-${depth}`);

const makeAppThread = (
  id: ThreadId,
  lineage: OrchestrationV2AppThread["lineage"],
  forkedFrom: OrchestrationV2AppThread["forkedFrom"] = null,
): OrchestrationV2AppThread => ({
  id,
  projectId,
  title: id,
  providerInstanceId: instanceId,
  modelSelection,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  createdBy: "user",
  creationSource: "web",
  activeProviderThreadId: id === threadId ? providerThreadId : null,
  lineage,
  forkedFrom,
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
});

const appProviderThread: OrchestrationV2ProviderThread = {
  id: providerThreadId,
  driver,
  providerInstanceId: instanceId,
  providerSessionId,
  appThreadId: threadId,
  ownerNodeId: null,
  nativeThreadRef: { driver, nativeId: "native-thread-app", strength: "strong" },
  nativeConversationHeadRef: null,
  status: "idle",
  firstRunOrdinal: 1,
  lastRunOrdinal: 1,
  handoffIds: [],
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
};

const app = {
  attachmentId: "thread-app-00000000-0000-0000-0000-000000000000-html",
  server: "weather",
  tool: "get_weather",
  resourceUri: "ui://weather/dashboard",
};

const makeAppItem = (
  output: unknown,
  toolName = "weather.get_weather",
): OrchestrationV2TurnItem => ({
  id: itemId,
  threadId,
  runId: appRunId,
  nodeId: null,
  providerThreadId,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 0,
  status: "completed",
  title: null,
  startedAt: null,
  completedAt: null,
  updatedAt: now,
  type: "dynamic_tool",
  toolName,
  input: {},
  output,
});

const appItem = makeAppItem({ oniMcpApp: app });

/** A script's item, whose envelope carries the app its hub call returned. */
const scriptItem = makeAppItem(
  runCodeItemOutput([{ type: "text", text: "[ok · 0.10 s · exec-1]" }], {
    ok: true,
    execId: "exec-1",
    mcpApp: { oniMcpApp: app, arguments: {}, result: { content: [] } },
  }),
  "mcp__onicode__run_code",
);

const makeUpstreamMcpPool = (options: {
  readonly calls: Array<{ server: string; tool: string }>;
  readonly live?: boolean;
}) => {
  const unused = () => Effect.die("unused in McpAppRequests.test");
  return Layer.succeed(
    UpstreamMcpPool,
    UpstreamMcpPool.of({
      prime: unused,
      tools: () =>
        Effect.succeed([
          new McpSchema.Tool({
            name: "refresh",
            inputSchema: { type: "object" },
            annotations: { readOnlyHint: true },
          }),
          new McpSchema.Tool({
            name: "model_only",
            inputSchema: { type: "object" },
            _meta: { ui: { visibility: ["model"] } },
          }),
        ]),
      serversForThread: () => Effect.succeed(options.live === false ? [] : ["weather"]),
      fingerprint: unused,
      listed: () => new Map(),
      call: (call) =>
        Effect.sync(() => {
          options.calls.push({ server: call.server, tool: call.tool });
          return new McpSchema.CallToolResult({ content: [{ type: "text", text: "ok" }] });
        }),
      listResources: unused,
      readResource: () => Effect.succeed({ contents: [] } as McpSchema.ReadResourceResult),
      forgetThread: unused,
      sessionEnded: unused,
      execEnded: unused,
      serverChanged: unused,
      policyChanged: Effect.void,
      threadChanged: unused,
      signInTarget: unused,
      statusForThread: unused,
    }),
  );
};

const makeAdapter = (): ProviderAdapter.ProviderAdapter["Service"] => ({
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: (input) => {
    const unsupported = () => Effect.die("unused in McpAppRequests.test");
    const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
      instanceId,
      driver,
      providerSessionId: input.providerSessionId,
      providerSession: {
        id: input.providerSessionId,
        driver,
        providerInstanceId: instanceId,
        status: "ready",
        cwd: input.runtimePolicy.cwd ?? process.cwd(),
        model: input.modelSelection.model,
        capabilities: CodexProviderCapabilities,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
      events: Stream.never,
      ensureThread: unsupported,
      resumeThread: unsupported,
      startTurn: unsupported,
      steerTurn: unsupported,
      interruptTurn: unsupported,
      respondToRuntimeRequest: unsupported,
      readThreadSnapshot: unsupported,
      rollbackThread: unsupported,
      forkThread: unsupported,
    };
    return Effect.succeed(runtime);
  },
});

const makeLayer = (options?: {
  readonly calls?: Array<{ server: string; tool: string }>;
  readonly live?: boolean;
}) => {
  const calls = options?.calls ?? [];
  const layerDb = SqlitePersistence.layerMemory;
  const layerSettings = ServerSettings.layerTest();
  const layerCore = ProviderReplayHarness.layerWithRegistry(
    { name: "mcp-app-requests" },
    ProviderAdapterRegistry.layerFromAdapters([makeAdapter()]),
    { databaseLayer: layerDb, runEffectWorker: false },
  );
  const layerThreads = ThreadManagementService.layer.pipe(
    Layer.provideMerge(layerCore),
    Layer.provide(LegacyV1ThreadImporter.layer.pipe(Layer.provide(layerCore))),
    Layer.provide(CommandReceiptStore.layer),
    Layer.provideMerge(layerSettings),
  );
  const layerModelContext = McpAppModelContext.layer;
  const layerPool = makeUpstreamMcpPool({
    calls,
    ...(options?.live === false ? { live: false } : {}),
  });
  const layerRequests = Layer.fresh(McpAppRequests.layer).pipe(
    Layer.provide(Layer.mergeAll(layerCore, layerThreads, layerModelContext, layerPool)),
  );
  return Layer.mergeAll(layerCore, layerThreads, layerModelContext, layerRequests).pipe(
    Layer.provideMerge(layerDb),
    Layer.provideMerge(NodeCrypto.layerDigest),
  );
};

const seedAppThread = Effect.fn("seedAppThread")(function* (
  options: {
    readonly item?: OrchestrationV2TurnItem;
    readonly live?: boolean;
    readonly seedLineage?: boolean;
    readonly deleted?: ReadonlyArray<ThreadId>;
  } = {},
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const deleted = new Set(options.deleted ?? []);
  const putThread = (thread: OrchestrationV2AppThread) =>
    projections.apply({
      id: EventId.make(`event:thread:${thread.id}`),
      type: "thread.created",
      threadId: thread.id,
      occurredAt: now,
      payload: deleted.has(thread.id) ? { ...thread, deletedAt: now } : thread,
    });
  yield* putThread(
    makeAppThread(threadId, {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadId,
    }),
  );
  yield* projections.apply({
    id: EventId.make("event:provider-thread"),
    type: "provider-thread.updated",
    threadId,
    occurredAt: now,
    payload: appProviderThread,
  });
  yield* projections.apply({
    id: EventId.make("event:run"),
    type: "run.created",
    threadId,
    runId: appRunId,
    occurredAt: now,
    payload: {
      id: appRunId,
      threadId,
      ordinal: 1,
      providerInstanceId: instanceId,
      modelSelection,
      providerThreadId,
      userMessageId: MessageId.make("msg-app"),
      rootNodeId: null,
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
    id: EventId.make("event:turn-item"),
    type: "turn-item.updated",
    threadId,
    runId: appRunId,
    occurredAt: now,
    payload: options.item ?? appItem,
  });
  if (options.live !== false) {
    yield* providerSessions.open({
      threadId,
      providerSessionId,
      modelSelection,
      runtimePolicy: {
        cwd: process.cwd(),
        runtimeMode: "full-access",
        interactionMode: "default",
      },
    });
  }
  if (options.seedLineage) {
    const putFork = (childId: ThreadId, parentId: ThreadId) =>
      Effect.gen(function* () {
        yield* putThread(
          makeAppThread(
            childId,
            {
              parentThreadId: parentId,
              relationshipToParent: "fork",
              rootThreadId: threadId,
            },
            { type: "run", threadId: parentId, runId: appRunId },
          ),
        );
        yield* projections.apply({
          id: EventId.make(`event:transfer:${childId}`),
          type: "context-transfer.created",
          threadId: childId,
          occurredAt: now,
          payload: {
            id: ContextTransferId.make(`transfer:${childId}`),
            type: "fork",
            sourceThreadId: parentId,
            targetThreadId: childId,
            sourcePoint: { threadId: parentId, runId: appRunId },
            basePoint: null,
            sourceProviderInstanceId: instanceId,
            targetProviderInstanceId: instanceId,
            targetRunId: null,
            status: "consumed",
            resolution: null,
            createdBy: "user",
            error: null,
            createdAt: now,
            updatedAt: now,
            consumedAt: now,
          },
        });
      });
    yield* putFork(forkId, threadId);
    yield* putThread(
      makeAppThread(unrelatedId, {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: unrelatedId,
      }),
    );
    for (let depth = 1; depth <= 70; depth += 1) {
      yield* putFork(deepForkId(depth), depth === 1 ? threadId : deepForkId(depth - 1));
    }
  }
});

const storedTextFor = (targetThreadId: ThreadId, targetItemId: TurnItemId) =>
  Effect.gen(function* () {
    const modelContext = yield* McpAppModelContext.McpAppModelContext;
    const entries = yield* modelContext.forThread(targetThreadId, RunId.make("run:check"));
    return entries.find((entry) => entry.itemId === targetItemId)?.text;
  });

const reason = <A, R>(effect: Effect.Effect<A, McpAppRequestError, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.reason),
  );

describe("McpAppRequests", () => {
  it.effect("calls a script app's tools on its own server through code mode's connection", () => {
    const calls: Array<{ server: string; tool: string }> = [];
    return Effect.gen(function* () {
      yield* seedAppThread({ item: scriptItem });
      const requests = yield* McpAppRequests.McpAppRequests;
      const result = yield* requests.callTool({
        threadId,
        itemId,
        name: "refresh",
        arguments: {},
      });
      assert.deepEqual(result, { content: [{ type: "text", text: "ok" }] });
      assert.deepEqual(calls.at(-1), { server: "weather", tool: "refresh" });
      const info = yield* requests.toolInfo({ threadId, itemId, name: "refresh" });
      assert.isTrue(info.callable);
      assert.isTrue(info.readOnly);
      assert.deepInclude(info.tool as object, { name: "refresh", inputSchema: { type: "object" } });
    }).pipe(Effect.provide(makeLayer({ calls })));
  });

  it.effect("refuses tools hidden from apps or missing from the server", () => {
    const calls: Array<{ server: string; tool: string }> = [];
    return Effect.gen(function* () {
      yield* seedAppThread();
      const requests = yield* McpAppRequests.McpAppRequests;
      const before = calls.length;
      for (const name of ["model_only", "unknown"]) {
        assert.equal(
          yield* reason(requests.callTool({ threadId, itemId, name, arguments: {} })),
          "tool-not-callable",
        );
      }
      assert.equal(calls.length, before);
    }).pipe(Effect.provide(makeLayer({ calls })));
  });

  it.effect("reports a thread whose session and scripts have ended as a stopped session", () =>
    Effect.gen(function* () {
      yield* seedAppThread({ live: false });
      const requests = yield* McpAppRequests.McpAppRequests;
      assert.equal(
        yield* reason(requests.readResource({ threadId, itemId, uri: "ui://weather/app.html" })),
        "session-stopped",
      );
    }).pipe(Effect.provide(makeLayer({ live: false }))),
  );

  it.effect("keeps each app's latest model context, without a live session", () =>
    Effect.gen(function* () {
      yield* seedAppThread({ live: false });
      const requests = yield* McpAppRequests.McpAppRequests;
      const own = { threadId, itemId, conversationThreadId: threadId };
      yield* requests.updateModelContext({
        ...own,
        content: [{ type: "text", text: "  indented value  " }],
      });
      assert.equal(yield* storedTextFor(threadId, itemId), "  indented value  ");
      yield* requests.updateModelContext({
        ...own,
        content: [{ type: "text", text: "Filtered to overdue" }],
        structuredContent: { filter: "overdue" },
      });
      assert.equal(
        yield* storedTextFor(threadId, itemId),
        'Filtered to overdue\n{"filter":"overdue"}',
      );
      assert.equal(
        yield* reason(
          requests.updateModelContext({ ...own, content: [{ type: "image", data: "x" }] }),
        ),
        "unsupported-content",
      );
      assert.equal(
        yield* reason(
          requests.updateModelContext({
            ...own,
            content: [{ type: "text", text: "表".repeat(6000) }],
          }),
        ),
        "request-failed",
      );
      yield* requests.updateModelContext(own);
      assert.isUndefined(yield* storedTextFor(threadId, itemId));
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("stores a fork's model context under the live fork, and refuses other threads", () =>
    Effect.gen(function* () {
      // The app's thread and a fork between it and the deep fork are deleted.
      yield* seedAppThread({ live: false, seedLineage: true, deleted: [threadId, deepForkId(1)] });
      const requests = yield* McpAppRequests.McpAppRequests;
      const content = [{ type: "text", text: "Seen from the fork" }];
      yield* requests.updateModelContext({
        threadId,
        itemId,
        conversationThreadId: forkId,
        content,
      });
      assert.equal(yield* storedTextFor(forkId, itemId), "Seen from the fork");
      assert.isUndefined(yield* storedTextFor(threadId, itemId));
      assert.equal(
        yield* reason(
          requests.updateModelContext({
            threadId,
            itemId,
            conversationThreadId: unrelatedId,
            content,
          }),
        ),
        "not-an-app",
      );
      yield* requests.updateModelContext({
        threadId,
        itemId,
        conversationThreadId: deepForkId(70),
        content,
      });
      assert.equal(yield* storedTextFor(deepForkId(70), itemId), "Seen from the fork");
      assert.equal(
        yield* reason(
          requests.updateModelContext({
            threadId,
            itemId,
            conversationThreadId: deepForkId(1),
            content,
          }),
        ),
        "request-failed",
      );
      assert.isUndefined(yield* storedTextFor(deepForkId(1), itemId));
    }).pipe(Effect.provide(makeLayer({ live: false }))),
  );
});
