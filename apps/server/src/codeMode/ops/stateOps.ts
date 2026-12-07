import * as Schema from "effect/Schema";

import type { OpMeta } from "../CodeModeRegistry.ts";

const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const EXEC_CALLS_MAX = 500;

export const ExecCallsInput = Schema.Struct({
  execId: Schema.String,
  cursor: Schema.optional(NonNegativeInt),
  // Past the cap it pages, not fails: `nextCursor` carries on.
  limit: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
});
export type ExecCallsInput = typeof ExecCallsInput.Type;
export const ExecCallResultInput = Schema.Struct({ execId: Schema.String, seq: NonNegativeInt });
export type ExecCallResultInput = typeof ExecCallResultInput.Type;

const journalOp = (op: string, inputSchema: Schema.Top): OpMeta => ({
  op,
  tool: op,
  server: "onicode",
  access: "read",
  directOnly: false,
  inputSchema,
});

/** The per-exec call journal of the thread's own execs. */
export const STATE_OPS: ReadonlyArray<OpMeta> = [
  journalOp("oni.exec.calls", ExecCallsInput),
  journalOp("oni.exec.callResult", ExecCallResultInput),
];
