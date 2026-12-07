import { ExecId } from "@onicode/contracts";
import * as Effect from "effect/Effect";

import type { OpRuns } from "../CodeModeRegistry.ts";
import { CodeModeStateStore } from "../CodeModeStateStore.ts";
import { EXEC_CALLS_MAX, type ExecCallResultInput, type ExecCallsInput } from "./stateOps.ts";

const textDecoder = new TextDecoder();

/** A recorded call result as the interpreter tagged it: 1 raw bytes, else JSON text. */
export const fromRecorded = (bytes: Uint8Array): unknown => {
  const body = bytes.subarray(1);
  return bytes[0] === 1 ? new Uint8Array(body) : (JSON.parse(textDecoder.decode(body)) as unknown);
};

export const makeRuns = Effect.gen(function* () {
  const store = yield* CodeModeStateStore;
  return {
    "oni.exec.calls": (ctx, args) => {
      const input = args as ExecCallsInput;
      return store.calls(ctx.threadId, ExecId.make(input.execId), {
        cursor: input.cursor,
        limit: input.limit ?? EXEC_CALLS_MAX,
      });
    },
    "oni.exec.callResult": (ctx, args) => {
      const input = args as ExecCallResultInput;
      return store
        .callResult(ctx.threadId, ExecId.make(input.execId), input.seq)
        .pipe(Effect.map((recorded) => fromRecorded(recorded.bytes)));
    },
  } satisfies OpRuns;
});
