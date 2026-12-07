import { ExecId, oniError } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { OpRuns } from "../CodeModeRegistry.ts";
import { callResultIn, CodeModeStateStore, pageCalls } from "../CodeModeStateStore.ts";
import { HubExecControl } from "../HubExecControl.ts";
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
  const hub = yield* HubExecControl;
  return {
    "oni.exec.calls": Effect.fnUntraced(function* (ctx, args) {
      const input = args as ExecCallsInput;
      const execId = ExecId.make(input.execId);
      const page = { cursor: input.cursor, limit: input.limit ?? EXEC_CALLS_MAX };
      const live = yield* hub.liveCalls(ctx.threadId, execId);
      if (live === undefined) return yield* store.calls(ctx.threadId, execId, page);
      return { ...pageCalls(live, page), running: true };
    }),
    "oni.exec.callResult": Effect.fnUntraced(function* (ctx, args) {
      const input = args as ExecCallResultInput;
      const execId = ExecId.make(input.execId);
      const live = yield* hub.liveCalls(ctx.threadId, execId);
      if (live !== undefined && !live.some((call) => call.seq === input.seq)) {
        return yield* oniError(
          "not_found",
          `Call ${input.seq} of exec ${execId} has not finished; the exec is still running.`,
          { reason: "not_recorded", data: { execId, seq: input.seq, running: true } },
        );
      }
      const recorded = yield* live === undefined
        ? store.callResult(ctx.threadId, execId, input.seq)
        : callResultIn(live, execId, input.seq);
      const value = fromRecorded(recorded.bytes);
      if (value === undefined) {
        return yield* oniError("not_found", "That call's result was recorded in an older format.", {
          reason: "not_recorded",
        });
      }
      return value;
    }),
  } satisfies OpRuns;
});
