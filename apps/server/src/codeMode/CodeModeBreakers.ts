import { oniError, type OniError } from "@onicode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { ExecContext } from "./CodeModeContext.ts";
import { canonicalJson } from "./codeModeHash.ts";

export const IDENTICAL_CALL_LIMIT = 20;

/** Reads that page through one source, and polling, repeat by design. */
const IDENTICAL_EXEMPT: ReadonlySet<string> = new Set([
  "oni.fs.read",
  "oni.fs.lines",
  "oni.tasks.status",
]);

const isExempt = (op: string) => IDENTICAL_EXEMPT.has(op) || op.includes(".expect.");

export interface BreakerCall {
  readonly op: string;
  readonly args: unknown;
}

export class CodeModeBreakers extends Context.Service<
  CodeModeBreakers,
  {
    /** Refuses the 21st and later consecutive identical call in one exec. */
    readonly admit: (ctx: ExecContext, call: BreakerCall) => Effect.Effect<void, OniError>;
    /** 3.1's write breaker counts outcomes here. */
    readonly record: (
      ctx: ExecContext,
      call: BreakerCall,
      outcome: "ok" | OniError,
    ) => Effect.Effect<void>;
  }
>()("onicode/codeMode/CodeModeBreakers") {}

const make = Effect.sync(() => {
  const streaks = new WeakMap<ExecContext, { key: string; count: number }>();
  return CodeModeBreakers.of({
    admit: Effect.fn("CodeModeBreakers.admit")(function* (ctx: ExecContext, call: BreakerCall) {
      if (isExempt(call.op)) return;
      const key = `${call.op}\u0000${canonicalJson(call.args)}`;
      const streak = streaks.get(ctx);
      if (streak === undefined || streak.key !== key) {
        streaks.set(ctx, { key, count: 1 });
        return;
      }
      streak.count += 1;
      if (streak.count > IDENTICAL_CALL_LIMIT) {
        return yield* oniError(
          "call_limit",
          `${call.op} was called ${IDENTICAL_CALL_LIMIT} times in a row with the same arguments.`,
          { reason: "breaker_identical", tool: call.op, data: { op: call.op } },
        );
      }
    }),
    record: Effect.fn("CodeModeBreakers.record")(function* () {}),
  });
});

export const layer = Layer.effect(CodeModeBreakers, make);
