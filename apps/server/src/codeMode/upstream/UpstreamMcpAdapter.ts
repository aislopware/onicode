import { type ImageRef, oniError, type OniError, type ThreadId } from "@onicode/contracts";
import { mcpAppToolResourceUri } from "@onicode/shared/mcpApp";
import { graphemeFloor } from "@onicode/shared/String";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { McpClientError, McpSchema } from "effect/ai";

import { McpSignInNotices } from "../../mcp/McpSignInNotices.ts";
import type { ExecContext } from "../CodeModeContext.ts";
import { CodeModeMcpApps } from "../CodeModeMcpApps.ts";
import { CodeModeMedia } from "../CodeModeMedia.ts";
import type { OpMeta, OpSpec } from "../CodeModeRegistry.ts";
import { HubApprovalRegistry, unsupportedInputRequest } from "../HubApprovalRegistry.ts";
import { HubExecControl } from "../HubExecControl.ts";
import { UpstreamMcpPool } from "./UpstreamMcpPool.ts";
import {
  parseUpstreamOp,
  RESOURCES_LIST,
  RESOURCES_READ,
  type ReadArgs,
  upstreamListingError,
  upstreamOpMeta,
  upstreamOpMetas,
} from "./upstreamOps.ts";

const ERROR_TEXT_MAX = 4_096;
/** A server that answers every retry with another input request is broken, not slow. */
const INPUT_ROUNDS_MAX = 16;
/** Bounds the `ui://` read an app call adds to the script's call. */
const MCP_APP_CAPTURE_TIMEOUT = "20 seconds";
const decodeJsonText = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const textOf = (content: ReadonlyArray<McpSchema.ContentBlock>) => {
  const text = content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
  return text.slice(0, graphemeFloor(text, ERROR_TEXT_MAX));
};

/** Scripts get JSON: bytes the schema decoded go back as the base64 the server sent. */
export const jsonNative = (value: unknown): unknown => {
  if (value instanceof Uint8Array) return Base64.encode(value);
  if (Array.isArray(value)) return value.map(jsonNative);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, jsonNative(item)]));
  }
  return value;
};

/** `Retry-After` as delta-seconds or an HTTP-date; absent when it is neither. */
const retryAfterMs = (header: string | undefined, now: number): number | undefined => {
  if (header === undefined) return undefined;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const at = Date.parse(trimmed);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
};

export class UpstreamMcpAdapter extends Context.Service<
  UpstreamMcpAdapter,
  {
    /** Synchronous: a long script keeps resolving its ops after the thread's list expires. */
    readonly op: (threadId: ThreadId, name: string) => OpSpec | undefined;
    /**
     * `op`, listing the server's tools first when its list lacks the name: servers connect on a
     * script's first call, and a tool added since the last listing is found by one re-list.
     */
    readonly resolve: (
      threadId: ThreadId,
      name: string,
    ) => Effect.Effect<OpSpec | undefined, OniError>;
    /** The thread's upstream ops, or one server's, from the last listings. */
    readonly ops: (threadId: ThreadId, server?: string) => ReadonlyArray<OpMeta>;
  }
>()("onicode/codeMode/upstream/UpstreamMcpAdapter") {}

const make = Effect.gen(function* () {
  const pool = yield* Effect.serviceOption(UpstreamMcpPool);
  const approvals = yield* Effect.serviceOption(HubApprovalRegistry);
  const hub = yield* Effect.serviceOption(HubExecControl);
  const notices = yield* Effect.serviceOption(McpSignInNotices);
  const media = yield* CodeModeMedia;
  const mcpApps = yield* CodeModeMcpApps;

  const failure = (
    code: OniError["code"],
    message: string,
    server: string,
    tool: string,
    extra: { readonly reason?: string; readonly data?: Record<string, unknown> } = {},
  ) =>
    oniError(code, message, {
      ...(extra.reason === undefined ? {} : { reason: extra.reason }),
      tool: `mcp.${server}.${tool}`,
      data: { server, tool, ...extra.data },
    });

  const mapError = Effect.fnUntraced(function* (
    ctx: ExecContext,
    server: string,
    tool: string,
    error: McpClientError.McpClientError,
  ) {
    const reason = error.reason;
    switch (reason._tag) {
      case "HttpError": {
        if (reason.status === 401) {
          if (Option.isSome(notices)) yield* notices.value.announce(ctx.threadId, server);
          return failure("unavailable", `${server} needs you to sign in again.`, server, tool, {
            reason: "sign_in_required",
          });
        }
        if (reason.status === 429) {
          const wait = retryAfterMs(reason.retryAfter, yield* Clock.currentTimeMillis);
          return failure(
            "rate_limited",
            `${server} is rate limiting calls.`,
            server,
            tool,
            wait === undefined ? {} : { data: { retryAfterMs: wait } },
          );
        }
        return failure("upstream_error", `${server}: ${reason.message}`, server, tool, {
          data: { status: reason.status },
        });
      }
      case "TimeoutError":
        return failure("unavailable", `${server} did not answer in time.`, server, tool, {
          reason: "upstream_timeout",
        });
      case "TransportError":
      case "ClosedError":
        return failure("unavailable", `${server} is unreachable: ${reason.message}`, server, tool, {
          reason: "upstream_unreachable",
        });
      case "ToolError":
        return failure("upstream_error", `${server}/${tool} failed.`, server, tool, {
          data: { text: textOf(reason.result.content) },
        });
      case "InputRequiredError":
        return failure(
          "upstream_error",
          `${server} asked for input where Onicode cannot answer it.`,
          server,
          tool,
          { reason: "unsupported_input_request" },
        );
      default:
        return failure("upstream_error", `${server}: ${reason.message}`, server, tool);
    }
  });

  const failWith = (
    ctx: ExecContext,
    server: string,
    tool: string,
    error: McpClientError.McpClientError,
  ): Effect.Effect<never, OniError> =>
    Effect.flatMap(mapError(ctx, server, tool, error), Effect.fail);

  /** An image type the media store does not keep reaches the script as the server sent it. */
  const imageOf = (ctx: ExecContext, bytes: Uint8Array, mimeType: string) =>
    media.ingestBytes(ctx, bytes, mimeType).pipe(
      Effect.map((ref): ImageRef | undefined => ref),
      Effect.catchIf(
        (error) => error.code === "invalid_arguments",
        () => Effect.undefined,
      ),
    );

  const mapResult = Effect.fnUntraced(function* (
    ctx: ExecContext,
    server: string,
    tool: string,
    result: McpSchema.CallToolResult,
  ) {
    if (result.isError === true) {
      return yield* failure("upstream_error", `${server}/${tool} failed.`, server, tool, {
        data: { text: textOf(result.content) },
      });
    }
    if (result.structuredContent !== undefined) return result.structuredContent;
    const [only, ...rest] = result.content;
    if (only !== undefined && rest.length === 0 && only.type === "text") {
      return Option.getOrElse(decodeJsonText(only.text), () => only.text);
    }
    const content = yield* Effect.forEach(
      result.content,
      (block): Effect.Effect<unknown, OniError> =>
        block.type === "image"
          ? imageOf(ctx, block.data, block.mimeType).pipe(
              Effect.map((ref) => ref ?? jsonNative(block)),
            )
          : Effect.succeed(jsonNative(block)),
    );
    return { content };
  });

  /** A tool that declares an MCP App (`_meta.ui.resourceUri`) puts its app on the script's item. */
  const captureApp = (
    ctx: ExecContext,
    server: string,
    tool: string,
    args: unknown,
    result: McpSchema.CallToolResult,
  ): Effect.Effect<void> => {
    if (Option.isNone(pool) || result.isError === true) return Effect.void;
    const listed = pool.value.listed(ctx.threadId).get(server);
    const resourceUri = mcpAppToolResourceUri(
      listed?.tools.find((candidate) => candidate.name === tool)?._meta,
    );
    if (resourceUri === undefined) return Effect.void;
    return pool.value.readResource(ctx.threadId, server, resourceUri).pipe(
      Effect.timeout(MCP_APP_CAPTURE_TIMEOUT),
      Effect.flatMap(({ contents }) =>
        mcpApps.capture(ctx, {
          server,
          tool,
          resourceUri,
          contents: contents.map(jsonNative),
          arguments: args,
          result: jsonNative(result),
        }),
      ),
      Effect.catch((cause) =>
        Effect.logWarning("Failed to read an MCP app; the call keeps its plain result.", {
          server,
          resourceUri,
          cause,
        }),
      ),
    );
  };

  const call = Effect.fnUntraced(function* (
    ctx: ExecContext,
    server: string,
    tool: string,
    args: unknown,
  ) {
    if (Option.isNone(pool)) {
      return yield* failure("unavailable", `${server} is not available.`, server, tool, {
        reason: "upstream_unreachable",
      });
    }
    let inputResponses: Record<string, McpSchema.McpInputResponse> | undefined;
    let requestState: string | undefined;
    for (let round = 0; ; round += 1) {
      const attempt = yield* pool.value
        .call({
          threadId: ctx.threadId,
          server,
          tool,
          args,
          ...(inputResponses === undefined ? {} : { inputResponses }),
          ...(requestState === undefined ? {} : { requestState }),
        })
        .pipe(Effect.result);
      if (attempt._tag === "Success") {
        const value = yield* mapResult(ctx, server, tool, attempt.success);
        yield* captureApp(ctx, server, tool, args, attempt.success);
        return value;
      }
      const reason = attempt.failure.reason;
      if (reason._tag !== "InputRequiredError" || Option.isNone(approvals)) {
        return yield* failWith(ctx, server, tool, attempt.failure);
      }
      if (round >= INPUT_ROUNDS_MAX) {
        return yield* failure(
          "upstream_error",
          `${server}/${tool} kept asking for input.`,
          server,
          tool,
          { reason: "unsupported_input_request" },
        );
      }
      const requests = Object.entries(reason.result.inputRequests ?? {});
      // Refused in the foreground: a request no card can answer must not move the script first.
      for (const [, request] of requests) {
        const refused = unsupportedInputRequest({ server, tool, request });
        if (refused !== undefined) return yield* refused;
      }
      // Canon 46: a foreground script moves to the background in place before anyone is asked.
      // A call made while another call's detach is still under way waits for that detach too,
      // so its card lands on the script's item.
      if (Option.isSome(hub)) {
        const detached = yield* hub.value
          .detach(ctx.execId, "input_request", { server, tool })
          .pipe(Effect.result);
        if (detached._tag === "Failure") {
          return yield* failure(
            "unavailable",
            `${server}/${tool} asked for input, but too many background scripts are running to wait for it. The script continues; retry the call later.`,
            server,
            tool,
            { reason: "background_full" },
          );
        }
      }
      const answers: Record<string, McpSchema.McpInputResponse> = {};
      const askAll = Effect.forEach(
        requests,
        ([key, request]) =>
          approvals.value
            .ask({
              execId: ctx.execId,
              threadId: ctx.threadId,
              runId: ctx.runId,
              server,
              tool,
              request,
            })
            .pipe(
              Effect.tap((answer) =>
                Effect.sync(() => {
                  answers[key] = answer;
                }),
              ),
            ),
        { discard: true },
      );
      yield* Option.isSome(hub) ? hub.value.waitingOnUser(ctx.execId, askAll) : askAll;
      inputResponses = answers;
      requestState = reason.result.requestState;
    }
  });

  const listResources = Effect.fnUntraced(function* (ctx: ExecContext, server: string) {
    if (Option.isNone(pool)) {
      return yield* failure("unavailable", `${server} is not available.`, server, RESOURCES_LIST, {
        reason: "upstream_unreachable",
      });
    }
    const resources = yield* pool.value
      .listResources(ctx.threadId, server)
      .pipe(Effect.catch((error) => failWith(ctx, server, RESOURCES_LIST, error)));
    return resources.map(jsonNative);
  });

  const readResource = Effect.fnUntraced(function* (ctx: ExecContext, server: string, uri: string) {
    if (Option.isNone(pool)) {
      return yield* failure("unavailable", `${server} is not available.`, server, RESOURCES_READ, {
        reason: "upstream_unreachable",
      });
    }
    const result = yield* pool.value
      .readResource(ctx.threadId, server, uri)
      .pipe(Effect.catch((error) => failWith(ctx, server, RESOURCES_READ, error)));
    return yield* Effect.forEach(result.contents, (entry): Effect.Effect<unknown, OniError> => {
      const blob = "blob" in entry ? entry.blob : undefined;
      const mimeType = entry.mimeType;
      if (blob === undefined || mimeType === undefined || !mimeType.startsWith("image/")) {
        return Effect.succeed(jsonNative(entry));
      }
      return imageOf(ctx, blob, mimeType).pipe(
        Effect.map((image) =>
          image === undefined ? jsonNative(entry) : { uri: entry.uri, mimeType, image },
        ),
      );
    });
  });

  const op = (threadId: ThreadId, name: string): OpSpec | undefined => {
    if (Option.isNone(pool)) return undefined;
    const meta = upstreamOpMeta(pool.value.listed(threadId), name);
    const parsed = parseUpstreamOp(name);
    if (meta === undefined || parsed === undefined) return undefined;
    const { server, tool } = parsed;
    if (tool === RESOURCES_LIST) return { ...meta, run: (ctx) => listResources(ctx, server) };
    if (tool === RESOURCES_READ) {
      // The interpreter decoded `args` with `ReadArgs` before `run`.
      return {
        ...meta,
        run: (ctx, args) => readResource(ctx, server, (args as typeof ReadArgs.Type).uri),
      };
    }
    return { ...meta, run: (ctx, args) => call(ctx, server, tool, args) };
  };

  const resolve = Effect.fn("UpstreamMcpAdapter.resolve")(function* (
    threadId: ThreadId,
    name: string,
  ) {
    const known = op(threadId, name);
    const parsed = parseUpstreamOp(name);
    if (known !== undefined || parsed === undefined || Option.isNone(pool)) return known;
    const { server } = parsed;
    if (!(yield* pool.value.serversForThread(threadId)).includes(server)) return undefined;
    const list = (options?: { readonly refresh: true }) =>
      pool.value.tools(threadId, server, options).pipe(
        Effect.tapError((error) =>
          error.reason._tag === "HttpError" && error.reason.status === 401 && Option.isSome(notices)
            ? notices.value.announce(threadId, server)
            : Effect.void,
        ),
        Effect.mapError((error) => upstreamListingError(server, error)),
      );
    const before = pool.value.listed(threadId).get(server)?.tools;
    const tools = yield* list();
    const listed = op(threadId, name);
    // A cached list may predate the tool; a list fetched just now is current.
    if (listed !== undefined || tools !== before) return listed;
    yield* list({ refresh: true });
    return op(threadId, name);
  });

  return UpstreamMcpAdapter.of({
    op,
    resolve,
    ops: (threadId, server) =>
      Option.isNone(pool) ? [] : upstreamOpMetas(pool.value.listed(threadId), server),
  });
});

export const layer = Layer.effect(UpstreamMcpAdapter, make);
