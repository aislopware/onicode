import { OrchestratorMcpFailure, type OniError, oniError } from "@onicode/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as SchemaAST from "effect/SchemaAST";
import * as Stream from "effect/Stream";
import { AiError, McpSchema, Tool, Toolkit } from "effect/ai";

import type * as ServerConfig from "../config.ts";
import { type BuiltInToolkit, decodeAsAdvertised } from "../mcp/builtInToolkits.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { saveScreenshot, screenshotPixels } from "../mcp/screenshotResults.ts";
import { type ExecContext, innerCallScope } from "./CodeModeContext.ts";
import * as CodeModeMedia from "./CodeModeMedia.ts";
import { ForgeRetryInFlightError } from "./ForgeRetryKeys.ts";
import type { CodeModeOpRow } from "./codeModeOps.ts";
import type { OpRuns } from "./CodeModeRegistry.ts";

const isOrchestratorMcpFailure = Schema.is(OrchestratorMcpFailure);
const isInvalidParams = Schema.is(McpSchema.InvalidParams);
const isRetryInFlight = Schema.is(ForgeRetryInFlightError);

const NOT_FOUND_CODES: ReadonlySet<string> = new Set(["not_found"]);
const CONFLICT_CODES: ReadonlySet<string> = new Set([
  "conflict",
  "thread_not_sendable",
  "thread_not_interruptible",
  "task_not_cancellable",
]);

/** §3.14: an `OrchestratorMcpFailure` code as an `OniError`. */
const orchestratorFailure = (tool: string, failure: OrchestratorMcpFailure): OniError => {
  const { code, message } = failure;
  if (NOT_FOUND_CODES.has(code) || code.endsWith("_not_found")) {
    return oniError("not_found", message, { tool });
  }
  if (CONFLICT_CODES.has(code)) return oniError("conflict", message, { tool });
  if (code === "capability_denied" || code.endsWith("_escalation_denied")) {
    return oniError("permission_denied", message, { tool });
  }
  if (code === "invalid_request") return oniError("invalid_arguments", message, { tool });
  if (code === "provider_unavailable" || code === "model_unavailable") {
    return oniError("unavailable", message, { tool });
  }
  if (code === "peer_too_old") {
    return oniError("unavailable", message, { tool, reason: "peer_too_old" });
  }
  return oniError("upstream_error", message, { tool });
};

interface ReasonedFailure {
  readonly _tag: string;
  readonly message: string;
  readonly reason?: unknown;
  readonly retryAt?: unknown;
}

const isTagged = (error: unknown): error is ReasonedFailure =>
  typeof error === "object" &&
  error !== null &&
  typeof (error as { readonly _tag?: unknown })._tag === "string" &&
  typeof (error as { readonly message?: unknown }).message === "string";

/** A forge or tracker failure by its `reason`; 3.1 adds the reasons pull requests report. */
const reasonedFailure = (tool: string, error: ReasonedFailure, now: number): OniError => {
  switch (error.reason) {
    case "not-found":
      return oniError("not_found", error.message, { tool });
    case "conflict":
      return oniError("conflict", error.message, { tool });
    case "rate-limited":
      return oniError("rate_limited", error.message, {
        tool,
        ...(typeof error.retryAt === "number"
          ? { data: { retryAfterMs: Math.max(0, error.retryAt - now) } }
          : {}),
      });
    case "push-hooks-unapproved":
      return oniError("permission_denied", error.message, {
        tool,
        reason: "push_hooks_unapproved",
      });
    case "read-only":
      return oniError("permission_denied", error.message, { tool });
    default:
      return oniError("upstream_error", error.message, { tool });
  }
};

const decodeFailed = (tool: string, message: string) =>
  oniError("invalid_arguments", message, { reason: "decode_failed", tool, data: { message } });

const parameterMessage = (error: unknown) =>
  AiError.isAiError(error) && error.reason._tag === "ToolParameterValidationError"
    ? error.reason.message
    : undefined;

const INVALID_ARGUMENT_TAGS: ReadonlySet<string> = new Set([
  "PullRequestUrlInvalidError",
  "PullRequestTargetIncompleteError",
  "PullRequestHostRequiredError",
  "PullRequestUrlUnavailableError",
  "PullRequestRepositoryInvalidError",
  "PullRequestHostInvalidError",
  "PullRequestThreadRequiredError",
  "PullRequestCursorInvalidError",
  "PullRequestNothingToDoError",
]);

/** A built-in tool's failure, typed or from the error channel, as the script sees it. */
const mapBuiltInFailure = Effect.fnUntraced(function* (
  tool: string,
  error: unknown,
  origin: Tool.FailureOrigin | undefined,
) {
  if (origin === "parameters" || isInvalidParams(error)) {
    const message =
      parameterMessage(error) ??
      (isTagged(error) ? error.message : `The arguments to ${tool} are invalid.`);
    return decodeFailed(tool, message);
  }
  if (isOrchestratorMcpFailure(error)) return orchestratorFailure(tool, error);
  if (isRetryInFlight(error)) {
    return oniError("conflict", error.message, { tool, reason: "retry_in_flight" });
  }
  if (isTagged(error) && !AiError.isAiError(error)) {
    if (INVALID_ARGUMENT_TAGS.has(error._tag)) {
      return oniError("invalid_arguments", error.message, { tool });
    }
    if (typeof error.reason === "string") {
      return reasonedFailure(tool, error, yield* Clock.currentTimeMillis);
    }
    return oniError("upstream_error", error.message, { tool });
  }
  yield* Effect.logError("code mode built-in tool failed", { tool, error });
  return oniError("internal", `${tool} failed.`, { tool });
});

const withoutKeys = (result: unknown, row: CodeModeOpRow) => {
  if (row.omitResult === undefined || typeof result !== "object" || result === null) return result;
  const kept: Record<string, unknown> = { ...result };
  for (const key of row.omitResult) delete kept[key];
  return kept;
};

const IMAGE_TOOLS: ReadonlySet<string> = new Set(["preview_snapshot", "html_preview"]);

type AnyTools = Record<string, Tool.Any>;
type HandleOutcome = { readonly encodedResult: unknown };
/** Every built-in failure is a tagged error or an `AiError`. */
interface HandleFailure {
  readonly _tag: string;
}
/**
 * `Toolkit.WithHandler` with its call-time services erased: the run merges the captured services
 * and the exec's invocation scope into each call's context itself.
 */
interface BuiltHandle {
  readonly handle: (
    name: string,
    params: Schema.Json,
    toolCallId: undefined,
    options: SchemaAST.ParseOptions,
  ) => Effect.Effect<Stream.Stream<Tool.HandlerResult<Tool.Any>, HandleFailure>, HandleFailure>;
}

/**
 * One run per `rows` entry whose tool `entry` holds. Each call decodes and handles through the
 * same `Toolkit` handlers and advertised codec the MCP server registers, never through
 * `McpServer.callTool`, so access checks, peer forwarding and decode messages match the direct call.
 */
export const makeRuns = Effect.fnUntraced(function* <Tools extends AnyTools, EX, RX>(
  entry: BuiltInToolkit<Tools, EX, RX>,
  rows: ReadonlyArray<CodeModeOpRow>,
) {
  {
    const built = (yield* decodeAsAdvertised(entry.toolkit)) as unknown as BuiltHandle;
    const services =
      yield* Effect.context<
        Exclude<Tool.Requirements<Tools[keyof Tools]>, McpInvocationContext.McpInvocationContext>
      >();
    const media = yield* CodeModeMedia.CodeModeMedia;
    const saveServices = yield* Effect.context<
      ServerConfig.ServerConfig | FileSystem.FileSystem | Path.Path | SecureRandom.SecureRandom
    >();
    const tools: AnyTools = entry.toolkit.tools;

    const handle = (ctx: ExecContext, tool: string, params: Record<string, unknown>) => {
      const definition = tools[tool]!;
      const strict = Tool.getStrictMode(definition) === true;
      const call = built
        .handle(tool, params as Schema.Json, undefined, {
          onExcessProperty: strict ? "error" : "ignore",
          errors: "all",
        })
        .pipe(Stream.unwrap, Stream.runLast);
      return call.pipe(
        Effect.updateContext((context: Context.Context<never>) => Context.merge(services, context)),
        Effect.provideService(McpInvocationContext.McpInvocationContext, innerCallScope(ctx)),
        Effect.catchCause((cause) => {
          const failure = cause.reasons.find(Cause.isFailReason);
          if (failure === undefined) return Effect.failCause(cause as Cause.Cause<never>);
          const origin = Context.get(Cause.annotations(cause), Toolkit.FailureOrigin);
          return mapBuiltInFailure(tool, failure.error, origin).pipe(Effect.flatMap(Effect.fail));
        }),
        Effect.flatMap((last) => {
          if (last._tag === "None") {
            return Effect.fail(oniError("internal", `${tool} returned nothing.`, { tool }));
          }
          const result = last.value;
          if (result.isFailure) {
            return mapBuiltInFailure(tool, result.result, result.failureOrigin).pipe(
              Effect.flatMap(Effect.fail),
            );
          }
          return Effect.succeed<HandleOutcome>({ encodedResult: result.encodedResult });
        }),
      );
    };

    const imageResult = Effect.fnUntraced(function* (
      ctx: ExecContext,
      row: CodeModeOpRow,
      params: Record<string, unknown>,
      encodedResult: unknown,
    ) {
      const save = row.op === "oni.preview.saveSnapshot";
      const needsPixels = row.tool !== "preview_snapshot" || save || params.includeImage === true;
      const pixels = yield* screenshotPixels(encodedResult, { needsPixels }).pipe(
        Effect.catch((failure) =>
          mapBuiltInFailure(row.tool, failure, undefined).pipe(Effect.flatMap(Effect.fail)),
        ),
      );
      const image =
        needsPixels && pixels.png !== undefined
          ? yield* media.ingestBytes(ctx, pixels.png, pixels.mimeType ?? "image/png")
          : undefined;
      const url = (pixels.metadata as { readonly url?: unknown }).url;
      const screenshotPath =
        save && pixels.png !== undefined
          ? yield* saveScreenshot(
              typeof url === "string" ? url : "",
              pixels.savePng ?? pixels.png,
            ).pipe(
              Effect.provide(saveServices),
              Effect.mapError((failure) =>
                oniError("upstream_error", failure.message, { tool: row.tool }),
              ),
            )
          : undefined;
      return {
        ...pixels.metadata,
        // The screenshot itself is the image reference, so `image(result.screenshot)` shows it.
        ...(image === undefined ? {} : { screenshot: image }),
        ...(screenshotPath === undefined ? {} : { screenshotPath }),
      };
    });

    const runs: Record<string, OpRuns[string]> = {};
    for (const row of rows) {
      if (tools[row.tool] === undefined) continue;
      runs[row.op] = (ctx, args) => {
        const params = { ...(args as Record<string, unknown>), ...row.fixed };
        const handled = handle(ctx, row.tool, params);
        return IMAGE_TOOLS.has(row.tool)
          ? handled.pipe(
              Effect.flatMap(({ encodedResult }) => imageResult(ctx, row, params, encodedResult)),
            )
          : handled.pipe(Effect.map(({ encodedResult }) => withoutKeys(encodedResult, row)));
      };
    }
    return runs as OpRuns;
  }
});
