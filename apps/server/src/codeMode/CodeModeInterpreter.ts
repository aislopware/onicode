import {
  type ExecJournal,
  type ExecJournalRow,
  ImageRef,
  OniError,
  oniError,
} from "@onicode/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpSchema } from "effect/ai";

import packageJson from "../../package.json" with { type: "json" };
import * as McpClientInput from "../mcp/McpClientInput.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { isOpWithheld } from "../mcp/McpToolExposure.ts";
import { PushHooksPolicy } from "../mcp/PushHooksPolicy.ts";
import * as CodeModeBreakers from "./CodeModeBreakers.ts";
import { type ExecContext, innerCallScope } from "./CodeModeContext.ts";
import * as CodeModeLanes from "./CodeModeLanes.ts";
import * as CodeModeMedia from "./CodeModeMedia.ts";
import { CODE_MODE_BUILT_IN_TOOLS } from "./codeModeOps.ts";
import * as CodeModeRegistry from "./CodeModeRegistry.ts";
import * as CodeModeSpills from "./CodeModeSpills.ts";
import type { RecordedCall } from "./CodeModeStateStore.ts";
import { STATE_CALL_RESULT_BYTES, STATE_RUN_RAW_BYTES } from "./codeModeVmLimits.ts";
import { CODE_MODE_VM_LIMITS, type GateMessage, type GateReply } from "./CodeModeVmRunner.ts";
import { CodecValue } from "./ValueCodec.ts";
import * as HubPolicy from "./HubPolicy.ts";
import { FETCH_READ_OP, FETCH_WRITE_OP, latchesOnSuccess } from "./taint.ts";
import { parseUpstreamOp } from "./upstream/upstreamOps.ts";

const CALL_CAP = 1_000;
/** Background scripts poll, so they get a larger cap; a detached exec moves to it at the detach. */
const BACKGROUND_CALL_CAP = 10_000;
const EXEC_JOURNAL_MAX_ROWS = 100;
const EXEC_JOURNAL_MAX_TEXT = 2_048;
const isOniError = Schema.is(OniError);
const decodeImageRef = Schema.decodeUnknownEffect(ImageRef);
/** The reserved gate op `image(ref)` emits; never in a manifest, counted against the cap. */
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
  charged: number;
  readonly rows: Array<ExecJournalRow>;
  dropped: number;
  readonly calls: Array<RecordedCall>;
  recordedBytes: number;
}

/** Spec §2.3: a result over 2 MiB is not recorded; an exec records at most its capture budget. */
const RECORDED_RESULTS_MAX_BYTES = STATE_RUN_RAW_BYTES;
const textEncoder = new TextEncoder();

/** A recorded result: one tag byte (0 JSON text, 1 raw bytes, 2 codec text), then the payload. */
const recordedResult = (reply: GateReply): Uint8Array => {
  const body =
    reply._tag === "Bytes"
      ? reply.value
      : textEncoder.encode(
          reply._tag === "Codec" ? reply.value : JSON.stringify(reply.value ?? null),
        );
  const out = new Uint8Array(body.byteLength + 1);
  out[0] = reply._tag === "Bytes" ? 1 : reply._tag === "Codec" ? 2 : 0;
  out.set(body, 1);
  return out;
};

const capOf = (ctx: ExecContext) => (ctx.isBackground() ? BACKGROUND_CALL_CAP : CALL_CAP);

const callCap = (ctx: ExecContext, op: string) =>
  oniError("call_limit", `A script makes at most ${capOf(ctx)} calls.`, {
    reason: "call_cap",
    tool: op,
  });

const decodeFailed = (op: string, message: string) =>
  oniError("invalid_arguments", message, { reason: "decode_failed", tool: op, data: { message } });

export const laneOf = (
  op: Pick<CodeModeRegistry.OpSpec, "op" | "server" | "tool">,
  args: unknown,
): CodeModeLanes.LaneKey | undefined => {
  if (op.op.startsWith("oni.fs.")) return "fds";
  if (op.op === FETCH_READ_OP || op.op === FETCH_WRITE_OP) return "fetches";
  const waits =
    WAITING_OPS.has(op.op) ||
    (op.op === "oni.tasks.status" &&
      typeof args === "object" &&
      args !== null &&
      (args as { timeoutMs?: unknown }).timeoutMs !== undefined);
  if (waits) return "waits";
  return op.server === "onicode" && op.tool !== op.op ? "builtins" : undefined;
};

const journalText = (rows: ReadonlyArray<ExecJournalRow>, dropped: number) => {
  const lines = rows.map((row) => `${row.seq} ${row.op} ${row.outcome} ${row.ms}ms`);
  if (dropped > 0) lines.unshift(`${dropped} earlier calls not shown`);
  let text = lines.join("\n");
  if (text.length > EXEC_JOURNAL_MAX_TEXT) text = text.slice(text.length - EXEC_JOURNAL_MAX_TEXT);
  return text;
};

export class CodeModeInterpreter extends Context.Service<
  CodeModeInterpreter,
  {
    readonly gate: (ctx: ExecContext, call: GateMessage) => Effect.Effect<GateReply, OniError>;
    /** What the exec has called so far, newest rows kept. */
    readonly journal: (ctx: ExecContext) => ExecJournal;
    /** Calls charged so far. */
    readonly callCount: (ctx: ExecContext) => number;
    /** Every call so far with its result when recorded, for `code_mode_calls`. */
    readonly calls: (ctx: ExecContext) => ReadonlyArray<RecordedCall>;
  }
>()("onicode/codeMode/CodeModeInterpreter") {}

const make = Effect.gen(function* () {
  const registry = yield* CodeModeRegistry.CodeModeRegistry;
  const policy = yield* HubPolicy.HubPolicy;
  const lanes = yield* CodeModeLanes.CodeModeLanes;
  const breakers = yield* CodeModeBreakers.CodeModeBreakers;
  const spills = yield* CodeModeSpills.CodeModeSpills;
  const media = yield* CodeModeMedia.CodeModeMedia;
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
      state = { charged: 0, rows: [], dropped: 0, calls: [], recordedBytes: 0 };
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
   * An inner op runs as the exec's caller and can never ask mid-script: a push runs only hooks
   * approved before the script ran.
   */
  const asInnerCall = <A>(ctx: ExecContext, effect: Effect.Effect<A, OniError>) =>
    effect.pipe(
      Effect.updateContext((context: Context.Context<never>) =>
        Context.omit(McpClientInput.McpClientInput, McpSchema.McpServerClient)(context),
      ),
      Effect.provideService(McpInvocationContext.McpInvocationContext, innerCallScope(ctx)),
      Effect.provideService(PushHooksPolicy, {
        _tag: "refuse",
        approvedDigests: ctx.grant?.approvedPushDigests ?? {},
      }),
      Effect.catchCause((cause) => {
        const failure = cause.reasons.find(Cause.isFailReason);
        if (failure !== undefined && isOniError(failure.error)) {
          return Effect.fail(failure.error);
        }
        if (Cause.hasInterrupts(cause)) return Effect.failCause(cause);
        return Effect.logError("code mode op defect", { cause: Cause.pretty(cause) }).pipe(
          Effect.andThen(Effect.fail(oniError("internal", "The call failed unexpectedly."))),
        );
      }),
    );

  const enabledInThread = (ctx: ExecContext, op: CodeModeRegistry.OpSpec) => {
    if (op.server === "upstream") return Effect.succeed(true);
    const annotations = CODE_MODE_BUILT_IN_TOOLS[op.tool]?.annotations;
    const enabledWhen =
      annotations === undefined
        ? undefined
        : Context.getOrUndefined(annotations, McpSchema.EnabledWhen);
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

  const hidden = (op: string) =>
    oniError("permission_denied", `${op} is not available in this thread.`, {
      reason: "hidden_in_thread",
      tool: op,
    });

  const toReply = Effect.fnUntraced(function* (
    ctx: ExecContext,
    call: GateMessage,
    value: unknown,
  ) {
    if (value instanceof Uint8Array) return { _tag: "Bytes", value } satisfies GateReply;
    if (value instanceof CodecValue)
      return { _tag: "Codec", value: value.text } satisfies GateReply;
    const admission = spills.admit(value, {
      allocated: call.allocated,
      heapBytes: CODE_MODE_VM_LIMITS.heapBytes,
    });
    if (admission.admitted) return { _tag: "Json", value } satisfies GateReply;
    const spilled = yield* spills.spill({ threadId: ctx.threadId, execId: ctx.execId }, value);
    return yield* oniError(
      "result_too_large",
      `${call.op} returned about ${admission.estimate} bytes; it was spilled to ${spilled.path}.`,
      {
        reason: "spilled",
        tool: call.op,
        hint: "Read it with oni.fs.read or oni.fs.lines.",
        data: { spilled: spilled.path, bytes: spilled.bytes, format: spilled.format },
      },
    );
  });

  const dispatch = Effect.fnUntraced(function* (
    ctx: ExecContext,
    call: GateMessage,
    state: ExecState,
  ) {
    // 1. Every call is charged before anything else can refuse it.
    state.charged += 1;
    if (state.charged > capOf(ctx)) return yield* callCap(ctx, call.op);
    if (call.op === IMAGE_GATE_OP) {
      const ref = yield* decodeImageRef(call.args).pipe(
        Effect.mapError(() => decodeFailed("image", "image() takes an image reference.")),
      );
      const image = yield* media.attach(ctx, ref);
      return {
        _tag: "Json",
        value: { attached: true, attachmentId: image.attachmentId },
      } satisfies GateReply;
    }
    // 2. Manifest membership, the registry, the thread's own exposure.
    if (!ctx.admitted.has(call.op)) {
      return yield* oniError("permission_denied", `${call.op} is not in the script's manifest.`, {
        reason: "op_not_in_manifest",
        tool: call.op,
      });
    }
    const op = registry.op(call.op, ctx.threadId);
    if (op === undefined) {
      const upstream = parseUpstreamOp(call.op);
      // The server left the thread, or a re-list dropped the tool, after the script was admitted.
      if (upstream !== undefined) {
        return yield* oniError(
          "unavailable",
          `${call.op} is no longer offered by ${upstream.server}.`,
          {
            reason: "upstream_unreachable",
            tool: call.op,
            data: upstream,
          },
        );
      }
      return yield* oniError("internal", `${call.op} has no implementation.`, { tool: call.op });
    }
    if (!(yield* enabledInThread(ctx, op)) || isOpWithheld(ctx.capabilities(), op)) {
      return yield* hidden(call.op);
    }
    // 3. Decode, then charge the rest of the op's cost.
    const decoded = yield* decoderOf(op)(call.args, {
      onExcessProperty: "error",
      errors: "all",
    }).pipe(Effect.mapError((error) => decodeFailed(call.op, error.message)));
    const extra = Math.max(0, (op.callCost?.(decoded) ?? 1) - 1);
    if (state.charged + extra > capOf(ctx)) return yield* callCap(ctx, call.op);
    state.charged += extra;
    // 4. Policy; a refused write counts toward the write breaker too.
    const breakerCall = { op: call.op, args: decoded, write: op.access === "write" };
    yield* policy
      .check(ctx, op, decoded)
      .pipe(Effect.tapError((error) => breakers.record(ctx, breakerCall, error)));
    // 5–8. Lane, breaker, run, record.
    yield* breakers.admit(ctx, breakerCall);
    const lane = laneOf(op, decoded);
    const running = asInnerCall(ctx, op.run(ctx, decoded));
    const exit = yield* (lane === undefined ? running : lanes.withLane(ctx, lane, running)).pipe(
      Effect.exit,
    );
    yield* breakers.record(
      ctx,
      breakerCall,
      exit._tag === "Success"
        ? "ok"
        : Option.getOrElse(Cause.findErrorOption(exit.cause), () =>
            oniError("internal", "The call failed."),
          ),
    );
    const value = yield* exit;
    // The latch only marks: the background wake of a tainted exec carries no result.
    if (latchesOnSuccess(op)) ctx.markTainted();
    // 9. Bytes go back as bytes; anything too large for the VM is spilled.
    return yield* toReply(ctx, call, value);
  });

  const gate = Effect.fn("CodeMode.gate")(function* (ctx: ExecContext, call: GateMessage) {
    const state = stateOf(ctx);
    const started = yield* Clock.currentTimeMillis;
    const exit = yield* dispatch(ctx, call, state).pipe(Effect.exit);
    const ended = yield* Clock.currentTimeMillis;
    let result: Uint8Array | undefined;
    if (exit._tag === "Success" && call.op !== IMAGE_GATE_OP) {
      const bytes = recordedResult(exit.value);
      if (
        bytes.byteLength <= STATE_CALL_RESULT_BYTES &&
        state.recordedBytes + bytes.byteLength <= RECORDED_RESULTS_MAX_BYTES
      ) {
        result = bytes;
        state.recordedBytes += bytes.byteLength;
      }
    }
    state.calls.push({
      seq: call.seq,
      op: call.op,
      status:
        exit._tag === "Success"
          ? "ok"
          : Option.match(Cause.findErrorOption(exit.cause), {
              onNone: () => "internal",
              onSome: (error) => error.code,
            }),
      result,
      startedAt: started,
      completedAt: ended,
    });
    // 10. One summary row per call, refusals included.
    record(state, {
      seq: call.seq,
      op: call.op,
      outcome:
        exit._tag === "Success"
          ? "ok"
          : Option.match(Cause.findErrorOption(exit.cause), {
              onNone: () => "internal" as const,
              onSome: (error) => error.code,
            }),
      ms: Math.max(0, ended - started),
    });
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
    callCount: (ctx) => stateOf(ctx).charged,
    calls: (ctx) => [...stateOf(ctx).calls],
  });
});

export const layer = Layer.effect(CodeModeInterpreter, make);
