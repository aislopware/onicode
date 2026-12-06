import * as Schema from "effect/Schema";

import type { OpMeta } from "../CodeModeRegistry.ts";

export const EXEC_WAIT_MAX_MS = 120_000;

/** Ops that return another exec's result: `oni.exec.status`, `wait`, `stop` and `callResult`. */
export const EXEC_READ_OPS: ReadonlySet<string> = new Set([
  "oni.exec.status",
  "oni.exec.wait",
  "oni.exec.stop",
  "oni.exec.callResult",
]);

export const ExecRefInput = Schema.Struct({ execId: Schema.String });
export type ExecRefInput = typeof ExecRefInput.Type;

export const ExecWaitInput = Schema.Struct({
  execId: Schema.String,
  timeoutMs: Schema.optional(
    Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(0),
      Schema.isLessThanOrEqualTo(EXEC_WAIT_MAX_MS),
    ),
  ),
});
export type ExecWaitInput = typeof ExecWaitInput.Type;

/**
 * Each returns another exec's result, which carries what that exec read: a source unless the
 * boundary proves every exec the script reads ended clean (`Manifest.execReads`).
 */
const execOp = (op: string, access: OpMeta["access"], inputSchema: Schema.Top): OpMeta => ({
  op,
  tool: op,
  server: "onicode",
  access,
  taint: "source",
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
