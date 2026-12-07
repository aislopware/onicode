import {
  McpAppRequestError,
  type McpAppCallToolInput,
  type McpAppCallToolResult,
  type McpAppReadResourceInput,
  type McpAppReadResourceResult,
  type McpAppToolInfo,
  type McpAppToolInfoInput,
  type McpAppUpdateModelContextInput,
  type OrchestrationV2AppThread,
  type ThreadId,
  type TurnItemId,
} from "@onicode/contracts";
import { mcpAppToolCallableByApp, type McpAppReference } from "@onicode/shared/mcpApp";
import { mcpAppFromToolItem } from "@onicode/shared/toolOutput";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type { McpSchema } from "effect/ai";

import { jsonNative } from "../codeMode/upstream/UpstreamMcpAdapter.ts";
import { UpstreamMcpPool } from "../codeMode/upstream/UpstreamMcpPool.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as McpAppModelContext from "./McpAppModelContext.ts";

/**
 * Serves an app through code mode's connection to its server, which lasts while the app's thread
 * has a provider session or a running script. Never starts one: app views must not spend turns.
 */
export class McpAppRequests extends Context.Service<
  McpAppRequests,
  {
    readonly callTool: (
      input: McpAppCallToolInput,
    ) => Effect.Effect<McpAppCallToolResult, McpAppRequestError>;
    readonly toolInfo: (
      input: McpAppToolInfoInput,
    ) => Effect.Effect<McpAppToolInfo, McpAppRequestError>;
    readonly readResource: (
      input: McpAppReadResourceInput,
    ) => Effect.Effect<McpAppReadResourceResult, McpAppRequestError>;
    readonly updateModelContext: (
      input: McpAppUpdateModelContextInput,
    ) => Effect.Effect<void, McpAppRequestError>;
  }
>()("onicode/mcpApps/McpAppRequests") {}

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const utf8 = new TextEncoder();

const toolTitle = (tool: McpSchema.Tool) => tool.annotations?.title ?? tool.title;

const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const modelContext = yield* McpAppModelContext.McpAppModelContext;
  // Provided below the runtime; graphs without it serve no app.
  const pool = yield* Effect.serviceOption(UpstreamMcpPool);

  const fail = (threadId: ThreadId, reason: McpAppRequestError["reason"], cause?: unknown) =>
    new McpAppRequestError({ threadId, reason, ...(cause === undefined ? {} : { cause }) });
  const requestFailed = (threadId: ThreadId) => (cause: unknown) =>
    fail(threadId, "request-failed", cause);

  const resolveApp = Effect.fn("McpAppRequests.resolveApp")(function* (input: {
    readonly threadId: ThreadId;
    readonly itemId: TurnItemId;
  }) {
    const item = yield* orchestrator
      .getTurnItem({ threadId: input.threadId, itemId: input.itemId })
      .pipe(Effect.mapError((cause) => fail(input.threadId, "request-failed", cause)));
    const app: McpAppReference | undefined =
      item?.type === "dynamic_tool" ? mcpAppFromToolItem(item) : undefined;
    if (item === null || app === undefined) return yield* fail(input.threadId, "not-an-app");
    return { app };
  });

  const resolve = Effect.fn("McpAppRequests.resolve")(function* (input: {
    readonly threadId: ThreadId;
    readonly itemId: TurnItemId;
  }) {
    const { app } = yield* resolveApp(input);
    if (Option.isNone(pool)) return yield* fail(input.threadId, "session-stopped");
    // The thread holds its servers only while a session or script of it runs.
    if (!(yield* pool.value.serversForThread(input.threadId)).includes(app.server)) {
      return yield* fail(input.threadId, "session-stopped");
    }
    return { app, pool: pool.value };
  });

  const findTool = Effect.fn("McpAppRequests.findTool")(function* (
    threadId: ThreadId,
    resolved: Effect.Success<ReturnType<typeof resolve>>,
    name: string,
  ) {
    const tools = yield* resolved.pool
      .tools(threadId, resolved.app.server)
      .pipe(Effect.mapError(requestFailed(threadId)));
    return tools.find((tool) => tool.name === name);
  });

  const toolInfo = Effect.fn("McpAppRequests.toolInfo")(function* (input: McpAppToolInfoInput) {
    const resolved = yield* resolve(input);
    const tool = yield* findTool(input.threadId, resolved, input.name);
    const title = tool === undefined ? undefined : toolTitle(tool);
    return {
      callable: tool !== undefined && mcpAppToolCallableByApp(tool._meta),
      readOnly: tool?.annotations?.readOnlyHint === true,
      ...(title === undefined ? {} : { title }),
      ...(tool === undefined ? {} : { tool: jsonNative(tool) }),
    } satisfies McpAppToolInfo;
  });

  const callTool = Effect.fn("McpAppRequests.callTool")(function* (input: McpAppCallToolInput) {
    const resolved = yield* resolve(input);
    // Enforce hidden-tool restrictions server-side; client checks cannot enforce the spec.
    const tool = yield* findTool(input.threadId, resolved, input.name);
    if (tool === undefined || !mcpAppToolCallableByApp(tool._meta)) {
      return yield* fail(input.threadId, "tool-not-callable");
    }
    const result = yield* resolved.pool
      .call({
        threadId: input.threadId,
        server: resolved.app.server,
        tool: input.name,
        args: input.arguments,
      })
      .pipe(Effect.mapError(requestFailed(input.threadId)));
    return {
      content: result.content.map(jsonNative),
      ...(result.structuredContent === undefined
        ? {}
        : { structuredContent: jsonNative(result.structuredContent) }),
      ...(result.isError === undefined ? {} : { isError: result.isError }),
      ...(result._meta === undefined ? {} : { _meta: jsonNative(result._meta) }),
    } satisfies McpAppCallToolResult;
  });

  const readResource = Effect.fn("McpAppRequests.readResource")(function* (
    input: McpAppReadResourceInput,
  ) {
    const resolved = yield* resolve(input);
    const result = yield* resolved.pool
      .readResource(input.threadId, resolved.app.server, input.uri)
      .pipe(Effect.mapError(requestFailed(input.threadId)));
    return { contents: result.contents.map(jsonNative) } satisfies McpAppReadResourceResult;
  });

  const descendsFrom = Effect.fn("McpAppRequests.descendsFrom")(function* (
    threadId: ThreadId,
    ancestorId: ThreadId,
  ) {
    const seen = new Set<ThreadId>();
    let current: ThreadId | null = threadId;
    while (current !== null && !seen.has(current)) {
      // Only `threadId` must be live: a fork keeps showing the deleted threads it came from.
      const records: { readonly thread: OrchestrationV2AppThread } = yield* (
        current === threadId
          ? threadManagement.getLiveThreadRecords(current, [])
          : threadManagement.getThreadRecords(current, [])
      ).pipe(Effect.mapError((cause) => fail(threadId, "request-failed", cause)));
      if (current === ancestorId) return true;
      seen.add(current);
      const { lineage } = records.thread;
      current = lineage.relationshipToParent === "fork" ? lineage.parentThreadId : null;
    }
    return false;
  });

  const updateModelContext = Effect.fn("McpAppRequests.updateModelContext")(function* (
    input: McpAppUpdateModelContextInput,
  ) {
    const { app } = yield* resolveApp(input);
    // Context belongs only to the app's thread or its descendants.
    if (!(yield* descendsFrom(input.conversationThreadId, input.threadId))) {
      return yield* fail(input.threadId, "not-an-app");
    }
    const texts: Array<string> = [];
    for (const block of input.content ?? []) {
      if (!Predicate.isObject(block) || block.type !== "text" || typeof block.text !== "string") {
        return yield* fail(input.threadId, "unsupported-content");
      }
      texts.push(block.text);
    }
    if (input.structuredContent !== undefined) {
      texts.push(encodeJson(input.structuredContent));
    }
    const text = texts.join("\n");
    if (utf8.encode(text).byteLength > McpAppModelContext.MCP_APP_MODEL_CONTEXT_MAX_BYTES) {
      return yield* fail(
        input.threadId,
        "request-failed",
        new Error("Model context is too large."),
      );
    }
    yield* modelContext
      .set({
        threadId: input.conversationThreadId,
        itemId: input.itemId,
        server: app.server,
        tool: app.tool,
        text,
      })
      .pipe(Effect.mapError((cause) => fail(input.threadId, "request-failed", cause)));
  });

  return McpAppRequests.of({ callTool, toolInfo, readResource, updateModelContext });
});

export const layer = Layer.effect(McpAppRequests, make);
