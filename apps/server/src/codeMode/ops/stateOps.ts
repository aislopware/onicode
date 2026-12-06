import * as Schema from "effect/Schema";

import type { OpMeta } from "../CodeModeRegistry.ts";

const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const limit = (max: number) =>
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(max));

export const VARS_HISTORY_MAX = 100;
export const EXEC_CALLS_MAX = 500;

export const VarsListInput = Schema.Struct({});
export const VarsNameInput = Schema.Struct({ name: Schema.String });
export type VarsNameInput = typeof VarsNameInput.Type;
export const VarsHistoryInput = Schema.Struct({
  name: Schema.String,
  limit: Schema.optional(limit(VARS_HISTORY_MAX)),
});
export type VarsHistoryInput = typeof VarsHistoryInput.Type;
export const VarsGetInput = Schema.Struct({
  name: Schema.String,
  exec: Schema.optional(Schema.String),
  seq: Schema.optional(NonNegativeInt),
});
export type VarsGetInput = typeof VarsGetInput.Type;
export const ExecCallsInput = Schema.Struct({
  execId: Schema.String,
  cursor: Schema.optional(NonNegativeInt),
  limit: Schema.optional(limit(EXEC_CALLS_MAX)),
});
export type ExecCallsInput = typeof ExecCallsInput.Type;
export const ExecCallResultInput = Schema.Struct({ execId: Schema.String, seq: NonNegativeInt });
export type ExecCallResultInput = typeof ExecCallResultInput.Type;

const stateOp = (op: string, access: OpMeta["access"], inputSchema: Schema.Top): OpMeta => ({
  op,
  tool: op,
  server: "onicode",
  access,
  directOnly: false,
  inputSchema,
});

/**
 * The thread's own saved state (§2.2). Reads change nothing; delete and pin touch only script
 * state, never the workspace, so plan allows them.
 */
export const STATE_OPS: ReadonlyArray<OpMeta> = [
  stateOp("oni.vars.list", "read", VarsListInput),
  stateOp("oni.vars.history", "read", VarsHistoryInput),
  stateOp("oni.vars.get", "read", VarsGetInput),
  stateOp("oni.vars.delete", "plan_safe", VarsNameInput),
  stateOp("oni.vars.pin", "plan_safe", VarsNameInput),
  stateOp("oni.exec.calls", "read", ExecCallsInput),
  stateOp("oni.exec.callResult", "read", ExecCallResultInput),
];
