import * as Schema from "effect/Schema";

import type { OpMeta } from "../CodeModeRegistry.ts";
import type { TaintClass } from "../taint.ts";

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

/** Saved values carry no taint (canon 49); a recorded call result is another exec's result. */
const stateOp = (
  op: string,
  access: OpMeta["access"],
  inputSchema: Schema.Top,
  taint: TaintClass,
): OpMeta => ({
  op,
  tool: op,
  server: "onicode",
  access,
  taint,
  directOnly: false,
  inputSchema,
});

/**
 * The thread's own saved state (§2.2). Reads change nothing; delete and pin touch only script
 * state, never the workspace, so plan allows them.
 */
export const STATE_OPS: ReadonlyArray<OpMeta> = [
  stateOp("oni.vars.list", "read", VarsListInput, "none"),
  stateOp("oni.vars.history", "read", VarsHistoryInput, "none"),
  stateOp("oni.vars.get", "read", VarsGetInput, "none"),
  stateOp("oni.vars.delete", "plan_safe", VarsNameInput, "none"),
  stateOp("oni.vars.pin", "plan_safe", VarsNameInput, "none"),
  stateOp("oni.exec.calls", "read", ExecCallsInput, "none"),
  stateOp("oni.exec.callResult", "read", ExecCallResultInput, "source"),
];
