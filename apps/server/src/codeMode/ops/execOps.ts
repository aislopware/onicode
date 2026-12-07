import * as Schema from "effect/Schema";

import type { OpMeta } from "../CodeModeRegistry.ts";

export const EXEC_WAIT_MAX_MS = 120_000;

export const ExecRefInput = Schema.Struct({ execId: Schema.String });
export type ExecRefInput = typeof ExecRefInput.Type;

export const ExecWaitInput = Schema.Struct({
  execId: Schema.String,
  // A longer wait is clamped, not rejected: the model asks again when the exec is still running.
  timeoutMs: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});
export type ExecWaitInput = typeof ExecWaitInput.Type;

const execOp = (op: string, access: OpMeta["access"], inputSchema: Schema.Top): OpMeta => ({
  op,
  tool: op,
  server: "onicode",
  access,
  directOnly: false,
  inputSchema,
});

/** The calling thread's own execs only; another thread's id is not found. */
export const EXEC_OPS: ReadonlyArray<OpMeta> = [
  execOp("oni.exec.status", "read", ExecRefInput),
  execOp("oni.exec.wait", "read", ExecWaitInput),
  // Plan allows it on both providers: stopping a script changes nothing in the workspace.
  execOp("oni.exec.stop", "plan_safe", ExecRefInput),
];
