import {
  ProviderThreadId,
  ThreadId,
  TurnItemId,
  type McpAppRequestError,
  type OrchestrationV2TurnItem,
} from "@onicode/contracts";
import { runCodeItemOutput } from "@onicode/shared/toolOutput";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { McpSchema } from "effect/ai";

import { UpstreamMcpPool } from "../codeMode/upstream/UpstreamMcpPool.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as McpAppModelContext from "./McpAppModelContext.ts";
import * as McpAppRequests from "./McpAppRequests.ts";

const threadId = ThreadId.make("thread-app");
const itemId = TurnItemId.make("item-app");
const providerThreadId = ProviderThreadId.make("provider-thread-app");
const forkId = ThreadId.make("thread-fork");
const unrelatedId = ThreadId.make("thread-unrelated");
const deepForkId = (depth: number) => ThreadId.make(`thread-deep-${depth}`);
const deepParent = (id: ThreadId): ThreadId | null => {
  const match = /^thread-deep-(\d+)$/.exec(id);
  if (match === null) return null;
  const depth = Number(match[1]);
  return depth === 1 ? threadId : deepForkId(depth - 1);
};

const appItem = (output: unknown, toolName = "weather.get_weather"): OrchestrationV2TurnItem => ({
  id: itemId,
  threadId,
  runId: null,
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
  updatedAt: DateTime.makeUnsafe(0),
  type: "dynamic_tool",
  toolName,
  input: {},
  output,
});

const app = {
  attachmentId: "thread-app-00000000-0000-0000-0000-000000000000-html",
  server: "weather",
  tool: "get_weather",
  resourceUri: "ui://weather/dashboard",
};

/** A script's item, whose envelope carries the app its hub call returned. */
const scriptItem = appItem(
  runCodeItemOutput([{ type: "text", text: "[ok · 0.10 s · exec-1]" }], {
    ok: true,
    execId: "exec-1",
    mcpApp: { oniMcpApp: app, arguments: {}, result: { content: [] } },
  }),
  "mcp__onicode__run_code",
);

const storedContext = new Map<string, string>();
const calls: Array<{ server: string; tool: string }> = [];

function makeLayer(input: {
  readonly item: OrchestrationV2TurnItem | null;
  /** The thread holds its servers in code mode's pool; false once its session and scripts end. */
  readonly live?: boolean;
  readonly deleted?: ReadonlyArray<ThreadId>;
}) {
  const threadRecords = (id: ThreadId) =>
    Effect.succeed({
      thread: {
        lineage:
          deepParent(id) !== null
            ? {
                parentThreadId: deepParent(id),
                relationshipToParent: "fork",
                rootThreadId: threadId,
              }
            : id === forkId
              ? {
                  parentThreadId: threadId,
                  relationshipToParent: "fork",
                  rootThreadId: threadId,
                }
              : { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
      },
    } as never);
  return McpAppRequests.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(McpAppModelContext.McpAppModelContext)({
          set: (entry) =>
            Effect.sync(() => {
              const key = `${entry.threadId}/${entry.itemId}`;
              if (entry.text.trim() === "") storedContext.delete(key);
              else storedContext.set(key, entry.text);
            }),
        }),
        Layer.mock(Orchestrator.OrchestratorV2)({
          getTurnItem: () => Effect.succeed(input.item),
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: threadRecords,
          getLiveThreadRecords: (id: ThreadId) =>
            input.deleted?.includes(id)
              ? Effect.fail(new Error("thread deleted") as never)
              : threadRecords(id),
        }),
        Layer.mock(UpstreamMcpPool)({
          listed: () => new Map(),
          serversForThread: () => Effect.succeed(input.live === false ? [] : ["weather"]),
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
          call: (call) =>
            Effect.sync(() => {
              calls.push({ server: call.server, tool: call.tool });
              return new McpSchema.CallToolResult({ content: [{ type: "text", text: "ok" }] });
            }),
          readResource: () => Effect.succeed({ contents: [] } as McpSchema.ReadResourceResult),
        }),
      ),
    ),
  );
}

const reason = <A, R>(effect: Effect.Effect<A, McpAppRequestError, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.reason),
  );

describe("McpAppRequests", () => {
  it.effect("calls a script app's tools on its own server through code mode's connection", () =>
    Effect.gen(function* () {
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
    }).pipe(Effect.provide(makeLayer({ item: scriptItem }))),
  );

  it.effect("refuses tools hidden from apps or missing from the server", () =>
    Effect.gen(function* () {
      const requests = yield* McpAppRequests.McpAppRequests;
      const before = calls.length;
      for (const name of ["model_only", "unknown"]) {
        assert.equal(
          yield* reason(requests.callTool({ threadId, itemId, name, arguments: {} })),
          "tool-not-callable",
        );
      }
      assert.equal(calls.length, before);
    }).pipe(Effect.provide(makeLayer({ item: appItem({ oniMcpApp: app }) }))),
  );

  it.effect("reports a thread whose session and scripts have ended as a stopped session", () =>
    Effect.gen(function* () {
      const requests = yield* McpAppRequests.McpAppRequests;
      assert.equal(
        yield* reason(requests.readResource({ threadId, itemId, uri: "ui://weather/app.html" })),
        "session-stopped",
      );
    }).pipe(Effect.provide(makeLayer({ item: appItem({ oniMcpApp: app }), live: false }))),
  );

  it.effect("keeps each app's latest model context, without a live session", () =>
    Effect.gen(function* () {
      const requests = yield* McpAppRequests.McpAppRequests;
      const own = { threadId, itemId, conversationThreadId: threadId };
      yield* requests.updateModelContext({
        ...own,
        content: [{ type: "text", text: "  indented value  " }],
      });
      assert.equal(storedContext.get(`${threadId}/${itemId}`), "  indented value  ");
      yield* requests.updateModelContext({
        ...own,
        content: [{ type: "text", text: "Filtered to overdue" }],
        structuredContent: { filter: "overdue" },
      });
      assert.equal(
        storedContext.get(`${threadId}/${itemId}`),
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
      assert.isFalse(storedContext.has(`${threadId}/${itemId}`));
    }).pipe(Effect.provide(makeLayer({ item: appItem({ oniMcpApp: app }), live: false }))),
  );

  it.effect("stores a fork's model context under the live fork, and refuses other threads", () =>
    Effect.gen(function* () {
      const requests = yield* McpAppRequests.McpAppRequests;
      const content = [{ type: "text", text: "Seen from the fork" }];
      yield* requests.updateModelContext({
        threadId,
        itemId,
        conversationThreadId: forkId,
        content,
      });
      assert.equal(storedContext.get(`${forkId}/${itemId}`), "Seen from the fork");
      assert.isFalse(storedContext.has(`${threadId}/${itemId}`));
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
      assert.isTrue(storedContext.has(`${deepForkId(70)}/${itemId}`));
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
      assert.isFalse(storedContext.has(`${deepForkId(1)}/${itemId}`));
    }).pipe(
      Effect.provide(
        makeLayer({
          item: appItem({ oniMcpApp: app }),
          live: false,
          // The app's thread and a fork between it and the deep fork are deleted.
          deleted: [threadId, deepForkId(1)],
        }),
      ),
    ),
  );
});
