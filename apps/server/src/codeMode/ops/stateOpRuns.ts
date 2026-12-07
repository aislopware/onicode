import { ExecId, oniError } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { OpRuns } from "../CodeModeRegistry.ts";
import { CodeModeStateStore } from "../CodeModeStateStore.ts";
import { EXEC_CALLS_MAX, type ExecCallResultInput, type ExecCallsInput } from "./stateOps.ts";

const textDecoder = new TextDecoder();
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/**
 * A recorded call result as the interpreter tags it: 0 JSON text, 1 raw bytes. Undefined for a
 * tag older builds wrote (2, a saved-state value) or text that does not parse.
 */
export const fromRecorded = (bytes: Uint8Array): unknown => {
  const body = bytes.subarray(1);
  if (bytes[0] === 1) return new Uint8Array(body);
  return bytes[0] === 0 ? Option.getOrUndefined(decodeJson(textDecoder.decode(body))) : undefined;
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
      return store.callResult(ctx.threadId, ExecId.make(input.execId), input.seq).pipe(
        Effect.flatMap((recorded) => {
          const value = fromRecorded(recorded.bytes);
          return value === undefined
            ? Effect.fail(
                oniError("not_found", "That call's result was recorded in an older format.", {
                  reason: "not_recorded",
                }),
              )
            : Effect.succeed(value);
        }),
      );
    },
  } satisfies OpRuns;
});
