import { type ImageRef, oniError, type OniError, type ThreadId } from "@onicode/contracts";
import { claudeMcpToolName, claudeMcpToolPrefix } from "@onicode/shared/mcpApp";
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
import { CodeModeMedia } from "../CodeModeMedia.ts";
import type { OpMeta, OpSpec } from "../CodeModeRegistry.ts";
import { HubApprovalRegistry } from "../HubApprovalRegistry.ts";
import { HubPolicy } from "../HubPolicy.ts";
import { UpstreamMcpPool } from "./UpstreamMcpPool.ts";
import type { UpstreamListing } from "./UpstreamMcpTypings.ts";

const RESOURCES_LIST = "$resources.list";
const RESOURCES_READ = "$resources.read";
const ERROR_TEXT_MAX = 4_096;
/** A server that answers every retry with another input request is broken, not slow. */
const INPUT_ROUNDS_MAX = 16;

const ToolArgs = Schema.Record(Schema.String, Schema.Unknown);
const decodeJsonText = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const ListArgs = Schema.Struct({});
const ReadArgs = Schema.Struct({ uri: Schema.String });

/** `mcp.<server>.<tool>`: server names hold no dot, so the first dot after the root ends the server. */
export const parseUpstreamOp = (
  name: string,
): { readonly server: string; readonly tool: string } | undefined => {
  if (!name.startsWith("mcp.")) return undefined;
  const rest = name.slice(4);
  const dot = rest.indexOf(".");
  if (dot <= 0 || dot === rest.length - 1) return undefined;
  return { server: rest.slice(0, dot), tool: rest.slice(dot + 1) };
};

const toolMeta = (server: string, tool: McpSchema.Tool): OpMeta => ({
  op: `mcp.${server}.${tool.name}`,
  tool: tool.name,
  server: "upstream",
  access: tool.annotations?.readOnlyHint === true ? "read" : "write",
  directOnly: false,
  directEquivalent: claudeMcpToolName(server, tool.name),
  inputSchema: ToolArgs,
});

const resourceMetas = (server: string): ReadonlyArray<OpMeta> => [
  {
    op: `mcp.${server}.${RESOURCES_LIST}`,
    tool: RESOURCES_LIST,
    server: "upstream",
    access: "read",
    directOnly: false,
    directEquivalent: `${claudeMcpToolPrefix(server)}$resources_list`,
    inputSchema: ListArgs,
  },
  {
    op: `mcp.${server}.${RESOURCES_READ}`,
    tool: RESOURCES_READ,
    server: "upstream",
    access: "read",
    directOnly: false,
    directEquivalent: `${claudeMcpToolPrefix(server)}$resources_read`,
    inputSchema: ReadArgs,
  },
];

/**
 * The ops the thread's last listings give, sorted: one per tool (a name starting with `$` is
 * Onicode's and left out) and `$resources` for a server that declared resources.
 */
const upstreamOpMetas = (
  listed: ReadonlyMap<string, UpstreamListing>,
  server?: string,
): ReadonlyArray<OpMeta> => {
  const metas: Array<OpMeta> = [];
  for (const [name, listing] of listed) {
    if (server !== undefined && name !== server) continue;
    for (const tool of listing.tools) {
      if (!tool.name.startsWith("$")) metas.push(toolMeta(name, tool));
    }
    if (listing.resources) metas.push(...resourceMetas(name));
  }
  return metas.toSorted((a, b) => (a.op < b.op ? -1 : a.op > b.op ? 1 : 0));
};

/** One op by name from the listings, or undefined when the list no longer has it. */
const upstreamOpMeta = (
  listed: ReadonlyMap<string, UpstreamListing>,
  name: string,
): OpMeta | undefined => {
  const parsed = parseUpstreamOp(name);
  if (parsed === undefined) return undefined;
  const listing = listed.get(parsed.server);
  if (listing === undefined) return undefined;
  if (parsed.tool === RESOURCES_LIST || parsed.tool === RESOURCES_READ) {
    return listing.resources
      ? resourceMetas(parsed.server).find((meta) => meta.tool === parsed.tool)
      : undefined;
  }
  if (parsed.tool.startsWith("$")) return undefined;
  const tool = listing.tools.find((candidate) => candidate.name === parsed.tool);
  return tool === undefined ? undefined : toolMeta(parsed.server, tool);
};

const textOf = (content: ReadonlyArray<McpSchema.ContentBlock>) =>
  content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n")
    .slice(0, ERROR_TEXT_MAX);

/** Scripts get JSON: bytes the schema decoded go back as the base64 the server sent. */
const jsonNative = (value: unknown): unknown => {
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
    /** The thread's upstream ops, or one server's, from the last listings. */
    readonly ops: (threadId: ThreadId, server?: string) => ReadonlyArray<OpMeta>;
  }
>()("onicode/codeMode/upstream/UpstreamMcpAdapter") {}

const make = Effect.gen(function* () {
  const pool = yield* Effect.serviceOption(UpstreamMcpPool);
  const approvals = yield* Effect.serviceOption(HubApprovalRegistry);
  const notices = yield* Effect.serviceOption(McpSignInNotices);
  const policy = yield* HubPolicy;
  const media = yield* CodeModeMedia;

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

  /** An image type the media store does not keep reaches the script as the server sent it. */
  const failWith = (
    ctx: ExecContext,
    server: string,
    tool: string,
    error: McpClientError.McpClientError,
  ): Effect.Effect<never, OniError> =>
    Effect.flatMap(mapError(ctx, server, tool, error), Effect.fail);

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

  const call = Effect.fnUntraced(function* (
    ctx: ExecContext,
    spec: OpMeta,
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
      if (attempt._tag === "Success") return yield* mapResult(ctx, server, tool, attempt.success);
      const reason = attempt.failure.reason;
      if (reason._tag !== "InputRequiredError" || Option.isNone(approvals)) {
        return yield* mapError(ctx, server, tool, attempt.failure);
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
      const answers: Record<string, McpSchema.McpInputResponse> = {};
      for (const [key, request] of requests) {
        answers[key] = yield* approvals.value.ask({
          execId: ctx.execId,
          threadId: ctx.threadId,
          runId: ctx.runId,
          server,
          tool,
          request,
        });
      }
      // §3.6 step 6: the user answered, but the op must still be allowed when it resumes.
      const allowed = yield* policy.check(ctx, spec, args).pipe(Effect.result);
      if (allowed._tag === "Failure") {
        yield* pool.value
          .call({
            threadId: ctx.threadId,
            server,
            tool,
            args,
            inputResponses: Object.fromEntries(
              requests.map(([key]) => [key, { action: "cancel" }]),
            ),
            ...(reason.result.requestState === undefined
              ? {}
              : { requestState: reason.result.requestState }),
          })
          .pipe(Effect.ignore);
        return yield* allowed.failure;
      }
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
    return { ...meta, run: (ctx, args) => call(ctx, meta, server, tool, args) };
  };

  return UpstreamMcpAdapter.of({
    op,
    ops: (threadId, server) =>
      Option.isNone(pool) ? [] : upstreamOpMetas(pool.value.listed(threadId), server),
  });
});

export const layer = Layer.effect(UpstreamMcpAdapter, make);
