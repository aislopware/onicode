import { type ExecJournal, type ExecJournalRow, OniError, oniError } from "@onicode/contracts";
import { graphemeCeil, graphemeFloor } from "@onicode/shared/String";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpSchema, Tool } from "effect/ai";

import packageJson from "../../package.json" with { type: "json" };
import * as McpClientInput from "../mcp/McpClientInput.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { hiddenOpHint, isOpWithheld } from "../mcp/McpToolExposure.ts";
import { PushHooksPolicy } from "../mcp/PushHooksPolicy.ts";
import { type ExecContext, innerCallScope } from "./CodeModeContext.ts";
import { rewriteFlatToolNames } from "./CodeModeDocs.ts";
import { CodeModeEffects } from "./CodeModeEffects.ts";
import * as CodeModeLanes from "./CodeModeLanes.ts";
import { CodeModeLiveProgress } from "./CodeModeLiveProgress.ts";
import * as CodeModeMedia from "./CodeModeMedia.ts";
import { CODE_MODE_BUILT_IN_TOOLS } from "./codeModeOps.ts";
import * as CodeModeRegistry from "./CodeModeRegistry.ts";
import type { GateMessage, GateReply } from "./CodeModeRunner.ts";
import * as CodeModeSpills from "./CodeModeSpills.ts";
import { inputShapeLine } from "./codeModeTypings.ts";
import {
  EXEC_RECORDED_CALLS,
  EXEC_RECORDED_RESULTS_BYTES,
  type RecordedCall,
  STATE_CALL_RESULT_BYTES,
} from "./CodeModeStateStore.ts";
import { classifyRuntimeCodeModeOp } from "./scriptSummary.ts";
import { UpstreamMcpAdapter } from "./upstream/UpstreamMcpAdapter.ts";
import { parseUpstreamOp } from "./upstream/upstreamOps.ts";

const EXEC_JOURNAL_MAX_ROWS = 100;
const EXEC_JOURNAL_MAX_TEXT = 2_048;
const isOniError = Schema.is(OniError);
const decodeImageSource = Schema.decodeUnknownEffect(CodeModeMedia.ImageSource);
/** The reserved gate op `image(ref)` emits. */
const IMAGE_GATE_OP = "image";

const WAITING_OPS: ReadonlySet<string> = new Set([
  "oni.threads.wait",
  "oni.preview.waitFor",
  "oni.exec.wait",
]);

const enabledWhenClient = {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "onicode", version: packageJson.version },
} as const;

interface ExecState {
  count: number;
  inFlight: number;
  readonly rows: Array<ExecJournalRow>;
  dropped: number;
  readonly calls: Array<RecordedCall>;
  recordedBytes: number;
}

const textEncoder = new TextEncoder();

/** A recorded result: one tag byte (0 JSON text, 1 raw bytes), then the payload. */
const recordedResult = (reply: GateReply): Uint8Array => {
  const body =
    reply._tag === "Bytes" ? reply.value : textEncoder.encode(JSON.stringify(reply.value ?? null));
  const out = new Uint8Array(body.byteLength + 1);
  out[0] = reply._tag === "Bytes" ? 1 : 0;
  out.set(body, 1);
  return out;
};

const decodeFailed = (op: string, message: string, hint?: string) =>
  oniError("invalid_arguments", message, {
    reason: "decode_failed",
    tool: op,
    ...(hint === undefined ? {} : { hint }),
    data: { message },
  });

/** What an op takes, so a script that guessed a key's name sees the right one. */
const shapes = new WeakMap<Schema.Top, string>();
export const takesHint = (op: Pick<CodeModeRegistry.OpSpec, "op" | "inputSchema">) => {
  let shape = shapes.get(op.inputSchema);
  if (shape === undefined) {
    shape = inputShapeLine(
      Tool.getJsonSchemaFromSchema(op.inputSchema as Schema.Codec<unknown>) as Record<
        string,
        unknown
      >,
      { expandDepth: 1 },
    );
    shapes.set(op.inputSchema, shape);
  }
  const cut = shape.length <= 600 ? shape : `${shape.slice(0, graphemeFloor(shape, 599))}…`;
  return `${op.op} takes ${cut}`;
};

const isWaitingOp = (opName: string, args: unknown): boolean => {
  if (WAITING_OPS.has(opName)) return true;
  if (typeof args !== "object" || args === null) return false;
  if (opName === "oni.tasks.status" || opName === "oni.tasks.acknowledge") {
    return (args as { timeoutMs?: unknown }).timeoutMs !== undefined;
  }
  if (opName === "oni.tasks.delegate") {
    return (args as { mode?: unknown }).mode === "wait";
  }
  return false;
};

const laneOf = (
  op: Pick<CodeModeRegistry.OpSpec, "op" | "server" | "tool">,
  args: unknown,
): CodeModeLanes.LaneKey | undefined => {
  if (isWaitingOp(op.op, args)) return "waits";
  return op.server === "onicode" && op.tool !== op.op ? "builtins" : undefined;
};

const journalText = (rows: ReadonlyArray<ExecJournalRow>, dropped: number) => {
  const lines = rows.map((row) => `${row.seq} ${row.op} ${row.outcome} ${row.ms}ms`);
  if (dropped > 0) lines.unshift(`${dropped} earlier calls not shown`);
  let text = lines.join("\n");
  if (text.length > EXEC_JOURNAL_MAX_TEXT) {
    text = text.slice(graphemeCeil(text, text.length - EXEC_JOURNAL_MAX_TEXT));
  }
  return text;
};

/** A path as a JS string literal for the hint. */
const encodeJsonString = (path: string): string => JSON.stringify(path);

/** What a refused call says when a thread gate the user or agent can open hid its op. */
export const THREAD_GATE_HINTS = {
  forge:
    "The project has no remote on a forge Onicode supports, such as GitHub or GitLab; one added with `git remote add` counts within a minute. Use a forge CLI (e.g. `gh`) for pull requests on another repository.",
  links: "Linked environments are disabled by your organization's policy.",
};

export class CodeModeInterpreter extends Context.Service<
  CodeModeInterpreter,
  {
    readonly gate: (ctx: ExecContext, call: GateMessage) => Effect.Effect<GateReply, OniError>;
    /** What the exec has called so far, newest rows kept. */
    readonly journal: (ctx: ExecContext) => ExecJournal;
    /** Calls made so far. */
    readonly callCount: (ctx: ExecContext) => number;
    /** Every call so far with its result when recorded, for `code_mode_calls`. */
    readonly calls: (ctx: ExecContext) => ReadonlyArray<RecordedCall>;
  }
>()("onicode/codeMode/CodeModeInterpreter") {}

const make = Effect.gen(function* () {
  const registry = yield* CodeModeRegistry.CodeModeRegistry;
  const lanes = yield* CodeModeLanes.CodeModeLanes;
  const upstream = yield* Effect.serviceOption(UpstreamMcpAdapter);
  const spills = yield* CodeModeSpills.CodeModeSpills;
  const media = yield* CodeModeMedia.CodeModeMedia;
  const effects = yield* Effect.serviceOption(CodeModeEffects);
  const liveProgress = yield* Effect.serviceOption(CodeModeLiveProgress);
  const states = new WeakMap<ExecContext, ExecState>();
  const decoders = new WeakMap<
    Schema.Top,
    ReturnType<typeof Schema.decodeUnknownEffect<Schema.Codec<unknown>>>
  >();
  /** One compiled decoder per op schema. */
  const decoderOf = (op: CodeModeRegistry.OpSpec) => {
    let decoder = decoders.get(op.inputSchema);
    if (decoder === undefined) {
      decoder = Schema.decodeUnknownEffect(op.inputSchema as Schema.Codec<unknown>);
      decoders.set(op.inputSchema, decoder);
    }
    return decoder;
  };
  const stateOf = (ctx: ExecContext) => {
    let state = states.get(ctx);
    if (state === undefined) {
      state = { count: 0, inFlight: 0, rows: [], dropped: 0, calls: [], recordedBytes: 0 };
      states.set(ctx, state);
    }
    return state;
  };

  const record = (state: ExecState, row: ExecJournalRow) => {
    state.rows.push(row);
    if (state.rows.length > EXEC_JOURNAL_MAX_ROWS) {
      state.rows.shift();
      state.dropped += 1;
    }
  };

  /**
   * An inner op runs as the exec's caller and never asks through the provider's client: the script
   * was approved whole, so a push runs its hooks as `git push` from a shell would.
   */
  const asInnerCall = <A>(
    ctx: ExecContext,
    effect: Effect.Effect<A, OniError>,
    rewriteBuiltInNames: boolean,
  ) =>
    effect.pipe(
      Effect.updateContext((context: Context.Context<never>) =>
        Context.omit(McpClientInput.McpClientInput, McpSchema.McpServerClient)(context),
      ),
      Effect.provideService(McpInvocationContext.McpInvocationContext, innerCallScope(ctx)),
      Effect.provideService(PushHooksPolicy, { _tag: "run" }),
      Effect.catchCause((cause) => {
        const failure = cause.reasons.find(Cause.isFailReason);
        if (failure !== undefined && isOniError(failure.error)) {
          const err = failure.error;
          if (!rewriteBuiltInNames) return Effect.fail(err);
          const message = rewriteFlatToolNames(err.message);
          const hint = err.hint === undefined ? undefined : rewriteFlatToolNames(err.hint);
          return Effect.fail(
            message === err.message && hint === err.hint
              ? err
              : oniError(err.code, message, {
                  ...(err.reason === undefined ? {} : { reason: err.reason }),
                  ...(err.tool === undefined ? {} : { tool: err.tool }),
                  ...(hint === undefined ? {} : { hint }),
                  ...(err.data === undefined ? {} : { data: err.data }),
                }),
          );
        }
        if (Cause.hasInterrupts(cause)) return Effect.failCause(cause);
        return Effect.logError("code mode op defect", { cause }).pipe(
          Effect.andThen(Effect.fail(oniError("internal", "The call failed unexpectedly."))),
        );
      }),
    );

  const enabledWhenOf = (op: CodeModeRegistry.OpSpec) => {
    const annotations = CODE_MODE_BUILT_IN_TOOLS[op.tool]?.annotations;
    return annotations === undefined
      ? undefined
      : Context.getOrUndefined(annotations, McpSchema.EnabledWhen);
  };

  const enabledInThread = (ctx: ExecContext, op: CodeModeRegistry.OpSpec) => {
    if (op.server === "upstream") return Effect.succeed(true);
    const enabledWhen = enabledWhenOf(op);
    if (enabledWhen === undefined) return Effect.succeed(true);
    // The direct call gate's rule: a stable list's per-thread rules apply to the call itself.
    return Effect.sync(() => enabledWhen(enabledWhenClient)).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        ...ctx.scope,
        capabilities: ctx.capabilities(),
      }),
      Effect.provideService(McpInvocationContext.ScopeGateStrict, true),
    );
  };

  /** Why a thread gate hid an op, where the reason is one the user or the agent can act on. */
  const gateHint = (ctx: ExecContext, op: CodeModeRegistry.OpSpec) => {
    const enabledWhen = enabledWhenOf(op);
    if (enabledWhen === McpInvocationContext.hiddenWithoutForge && ctx.scope.forge === false)
      return THREAD_GATE_HINTS.forge;
    if (
      enabledWhen === McpInvocationContext.hiddenWhileLinksOff &&
      ctx.scope.linkedEnvironments === false
    )
      return THREAD_GATE_HINTS.links;
    return undefined;
  };

  const hidden = (op: string, hint?: string) =>
    oniError("permission_denied", `${op} is not available in this thread.`, {
      reason: "hidden_in_thread",
      tool: op,
      ...(hint === undefined ? {} : { hint }),
    });

  const toReply = Effect.fnUntraced(function* (
    ctx: ExecContext,
    call: GateMessage,
    value: unknown,
    sensitive: boolean,
  ) {
    if (value instanceof Uint8Array) return { _tag: "Bytes", value } satisfies GateReply;
    const admission = spills.admit(value);
    if (admission.admitted) return { _tag: "Json", value } satisfies GateReply;
    // Sensitive ops (such as oni.secrets.*) must never spill responses to disk.
    if (sensitive) {
      return yield* oniError(
        "result_too_large",
        `${call.op} returned about ${admission.estimate} bytes; sensitive results are never spilled to disk.`,
        {
          reason: "sensitive_too_large",
          tool: call.op,
          hint: "Narrow the query or request a smaller response body.",
        },
      );
    }
    const spilled = yield* spills.spill({ threadId: ctx.threadId, execId: ctx.execId }, value);
    const file = encodeJsonString(spilled.path);
    return yield* oniError(
      "result_too_large",
      `${call.op} returned about ${admission.estimate} bytes; it was spilled to ${spilled.path}.`,
      {
        reason: "spilled",
        tool: call.op,
        hint:
          spilled.format === "jsonl"
            ? `Read it with \`(await Bun.file(${file}).text()).trim().split("\\n").map((line) => JSON.parse(line))\`.`
            : `Read it with \`await Bun.file(${file}).json()\`.`,
        data: { spilled: spilled.path, bytes: spilled.bytes, format: spilled.format },
      },
    );
  });

  const reportLiveOp = (
    ctx: ExecContext,
    call: GateMessage,
    resolvedTool: string | undefined,
    waiting: boolean,
  ) => {
    if (Option.isNone(liveProgress)) return Effect.void;
    const action = classifyRuntimeCodeModeOp(call.op, call.args, resolvedTool);
    const toolUseId = ctx.isBackground() ? `exec:${ctx.execId}` : ctx.toolUseId;
    return liveProgress.value.report(ctx.threadId, {
      execId: ctx.execId,
      runId: ctx.runId,
      ...(toolUseId === undefined ? {} : { toolUseId }),
      ...(ctx.codeHash === undefined ? {} : { codeHash: ctx.codeHash }),
      seq: call.seq,
      action,
      ...(waiting ? { waiting: true } : {}),
      phase: "running",
    });
  };

  const dispatch = Effect.fnUntraced(function* (
    ctx: ExecContext,
    call: GateMessage,
    state: ExecState,
  ) {
    state.count += 1;
    if (call.op === IMAGE_GATE_OP) {
      if (Option.isSome(effects)) yield* effects.value.recordOtherOp(ctx.execId);
      yield* reportLiveOp(ctx, call, undefined, false);
      const source = yield* decodeImageSource(call.args).pipe(
        Effect.mapError(() =>
          decodeFailed("image", "image() takes a path, bytes or an image reference."),
        ),
      );
      const image = yield* media.attach(ctx, yield* media.refOf(ctx, source));
      return {
        _tag: "Json",
        value: { attached: true, attachmentId: image.attachmentId },
      } satisfies GateReply;
    }
    const parsed = parseUpstreamOp(call.op);
    const op =
      registry.op(call.op, ctx.threadId) ??
      (parsed !== undefined && Option.isSome(upstream)
        ? yield* upstream.value.resolve(ctx.threadId, call.op)
        : undefined);
    if (op === undefined) {
      if (parsed !== undefined) {
        if (Option.isSome(upstream) && upstream.value.describeMissing !== undefined) {
          const missing = yield* upstream.value.describeMissing(
            ctx.threadId,
            parsed.server,
            parsed.tool,
          );
          if (missing !== undefined) return yield* missing;
        }
        return yield* oniError(
          "unavailable",
          `${parsed.server} offers no ${parsed.tool} in this thread.`,
          { reason: "upstream_unreachable", tool: call.op, data: parsed },
        );
      }
      return yield* oniError("not_found", `${call.op} is not an Onicode function.`, {
        tool: call.op,
      });
    }
    if (
      op.directOnly ||
      !(yield* enabledInThread(ctx, op)) ||
      isOpWithheld(ctx.capabilities(), op)
    ) {
      return yield* hidden(call.op, hiddenOpHint(ctx.capabilities(), op) ?? gateHint(ctx, op));
    }
    const decoded = yield* decoderOf(op)(call.args, {
      onExcessProperty: "error",
      errors: "all",
    }).pipe(Effect.mapError((error) => decodeFailed(call.op, error.message, takesHint(op))));
    const lane = laneOf(op, decoded);
    if (Option.isSome(effects) && op.op !== "oni.tasks.delegate") {
      yield* effects.value.recordOtherOp(ctx.execId);
    }
    yield* reportLiveOp(ctx, call, op.server === "onicode" ? op.tool : undefined, lane === "waits");
    const running = asInnerCall(ctx, op.run(ctx, decoded), op.server !== "upstream");
    const value = yield* lane === undefined ? running : lanes.withLane(ctx, lane, running);
    if (Option.isSome(effects)) {
      yield* effects.value.recordOp(ctx.execId, op.op, decoded, value);
    }
    // Bytes go back as bytes; anything too large for the IPC is spilled (unless sensitive).
    return yield* toReply(ctx, call, value, op.sensitive === true);
  });

  const gateTraced = Effect.fn("CodeMode.gate")(function* (ctx: ExecContext, call: GateMessage) {
    const state = stateOf(ctx);
    const started = yield* Clock.currentTimeMillis;
    state.inFlight += 1;
    const exit = yield* dispatch(ctx, call, state).pipe(
      Effect.ensuring(
        Effect.suspend(() => {
          state.inFlight = Math.max(0, state.inFlight - 1);
          return state.inFlight === 0 && Option.isSome(liveProgress)
            ? liveProgress.value.scheduleIdle(ctx.threadId, ctx.execId)
            : Effect.void;
        }),
      ),
      Effect.exit,
    );
    const ended = yield* Clock.currentTimeMillis;
    let result: Uint8Array | undefined;
    const isSensitive =
      call.op !== IMAGE_GATE_OP && registry.op(call.op, ctx.threadId)?.sensitive === true;
    // Skip raw binary replies and sensitive ops so secret-bearing responses are never persisted to SQLite.
    if (
      exit._tag === "Success" &&
      call.op !== IMAGE_GATE_OP &&
      exit.value._tag !== "Bytes" &&
      !isSensitive
    ) {
      const bytes = recordedResult(exit.value);
      if (
        bytes.byteLength <= STATE_CALL_RESULT_BYTES &&
        state.recordedBytes + bytes.byteLength <= EXEC_RECORDED_RESULTS_BYTES
      ) {
        result = bytes;
        state.recordedBytes += bytes.byteLength;
      }
    }
    const outcome =
      exit._tag === "Success"
        ? ("ok" as const)
        : Option.match(Cause.findErrorOption(exit.cause), {
            onNone: () => "internal" as const,
            onSome: (error) => error.code,
          });
    state.calls.push({
      seq: call.seq,
      op: call.op,
      status: outcome,
      result,
      startedAt: started,
      completedAt: ended,
    });
    if (state.calls.length > EXEC_RECORDED_CALLS) {
      state.recordedBytes -= state.calls.shift()?.result?.byteLength ?? 0;
    }
    // One summary row per call, refusals included.
    record(state, {
      seq: call.seq,
      op: call.op,
      outcome,
      ms: Math.max(0, ended - started),
    });
    yield* Effect.annotateCurrentSpan({
      "code_mode.op": call.op,
      "code_mode.outcome": outcome,
    });
    // Expected script errors (invalid_arguments, not_found, permission_denied, etc.) still fail
    // for the script caller outside the span without inflating error-span telemetry.
    if (exit._tag === "Failure" && outcome === "internal") {
      return yield* Effect.failCause(exit.cause);
    }
    return exit;
  });

  const gate = Effect.fnUntraced(function* (ctx: ExecContext, call: GateMessage) {
    const exit = yield* gateTraced(ctx, call);
    return yield* exit;
  });

  return CodeModeInterpreter.of({
    gate,
    journal: (ctx) => {
      const state = stateOf(ctx);
      return {
        execId: ctx.execId,
        rows: [...state.rows],
        text: journalText(state.rows, state.dropped),
      };
    },
    callCount: (ctx) => stateOf(ctx).count,
    calls: (ctx) => [...stateOf(ctx).calls],
  });
});

export const layer = Layer.effect(CodeModeInterpreter, make);
