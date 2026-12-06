import { ExecId, type ThreadId } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { CODE_MODE_OP_CATALOGUE } from "../codeModeCatalogue.ts";
import type { OpRuns } from "../CodeModeRegistry.ts";
import { CodeModeStateStore } from "../CodeModeStateStore.ts";
import { UpstreamMcpAdapter } from "../upstream/UpstreamMcpAdapter.ts";
import { CodecValue } from "../ValueCodec.ts";
import {
  EXEC_CALLS_MAX,
  type ExecCallResultInput,
  type ExecCallsInput,
  VARS_HISTORY_MAX,
  type VarsGetInput,
  type VarsHistoryInput,
  type VarsNameInput,
} from "./stateOps.ts";

const textDecoder = new TextDecoder();

/** A recorded call result as the interpreter tagged it: 0 JSON text, 1 bytes, 2 a codec value. */
const fromRecorded = (bytes: Uint8Array) => {
  const body = bytes.subarray(1);
  switch (bytes[0]) {
    case 1:
      return new Uint8Array(body);
    case 2:
      return new CodecValue(textDecoder.decode(body));
    default:
      return JSON.parse(textDecoder.decode(body)) as unknown;
  }
};

const CATALOGUE = new Map(CODE_MODE_OP_CATALOGUE.map((meta) => [meta.op, meta]));

/** Ops whose result is another call's or exec's, or depends on the URL: their source is unknown. */
const FORWARDING_OPS: ReadonlySet<string> = new Set([
  "oni.exec.status",
  "oni.exec.wait",
  "oni.exec.stop",
  "oni.exec.callResult",
]);

export const makeRuns = Effect.gen(function* () {
  const upstream = yield* Effect.serviceOption(UpstreamMcpAdapter);
  /** Whether a recorded call's result may hold untrusted content, as its op's live read would. */
  const untrustedResult = (threadId: ThreadId, op: string) => {
    if (FORWARDING_OPS.has(op) || op.startsWith("oni.fetch.")) return true;
    const meta = op.startsWith("mcp.")
      ? Option.isSome(upstream)
        ? upstream.value.op(threadId, op)
        : undefined
      : CATALOGUE.get(op);
    return meta === undefined || meta.taintSource === true;
  };
  const store = yield* CodeModeStateStore;
  return {
    "oni.vars.list": (ctx) =>
      store.list(ctx.threadId).pipe(
        Effect.map((values) =>
          values.map(({ name, type, size, exec, pinned }) => ({
            name,
            type,
            size,
            exec,
            pinned,
          })),
        ),
      ),
    "oni.vars.history": (ctx, args) => {
      const input = args as VarsHistoryInput;
      return store.history(ctx.threadId, input.name, input.limit ?? VARS_HISTORY_MAX);
    },
    "oni.vars.get": (ctx, args) => {
      const input = args as VarsGetInput;
      return store
        .get(ctx.threadId, input.name, {
          execId: input.exec === undefined ? undefined : ExecId.make(input.exec),
          seq: input.seq,
        })
        .pipe(Effect.map((value) => new CodecValue(textDecoder.decode(value.bytes))));
    },
    "oni.vars.delete": (ctx, args) =>
      store
        .remove({
          threadId: ctx.threadId,
          execId: ctx.execId,
          runId: ctx.runId,
          name: (args as VarsNameInput).name,
        })
        .pipe(Effect.as(null)),
    "oni.vars.pin": (ctx, args) =>
      store.pin(ctx.threadId, (args as VarsNameInput).name).pipe(Effect.as(null)),
    "oni.exec.calls": (ctx, args) => {
      const input = args as ExecCallsInput;
      return store.calls(ctx.threadId, ExecId.make(input.execId), {
        cursor: input.cursor,
        limit: input.limit ?? EXEC_CALLS_MAX,
      });
    },
    "oni.exec.callResult": (ctx, args) => {
      const input = args as ExecCallResultInput;
      return store.callResult(ctx.threadId, ExecId.make(input.execId), input.seq).pipe(
        Effect.map((recorded) => {
          if (untrustedResult(ctx.threadId, recorded.op)) ctx.markTainted();
          return fromRecorded(recorded.bytes);
        }),
      );
    },
  } satisfies OpRuns;
});
