import { oniError, type OniError } from "@onicode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { ExecContext } from "./CodeModeContext.ts";
import { canonicalJson } from "./codeModeHash.ts";

const IDENTICAL_CALL_LIMIT = 20;
const WRITE_BREAKER_MIN_CALLS = 50;
const WRITE_BREAKER_FAILURE_RATE = 0.2;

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
  readonly write?: boolean;
}

export class CodeModeBreakers extends Context.Service<
  CodeModeBreakers,
  {
    /**
     * Refuses the 21st and later consecutive identical call in one exec, and every write once more
     * than 50 writes ran and over 20% of them failed.
     */
    readonly admit: (ctx: ExecContext, call: BreakerCall) => Effect.Effect<void, OniError>;
    /** Counts write outcomes for the write breaker. */
    readonly record: (
      ctx: ExecContext,
      call: BreakerCall,
      outcome: "ok" | OniError,
    ) => Effect.Effect<void>;
  }
>()("onicode/codeMode/CodeModeBreakers") {}

const make = Effect.sync(() => {
  const streaks = new WeakMap<ExecContext, { key: string; count: number }>();
  const writes = new WeakMap<ExecContext, { calls: number; failed: number }>();
  return CodeModeBreakers.of({
    admit: Effect.fn("CodeModeBreakers.admit")(function* (ctx: ExecContext, call: BreakerCall) {
      const written = writes.get(ctx);
      if (
        call.write === true &&
        written !== undefined &&
        written.calls > WRITE_BREAKER_MIN_CALLS &&
        written.failed / written.calls > WRITE_BREAKER_FAILURE_RATE
      ) {
        return yield* oniError(
          "call_limit",
          `${written.failed} of this script's ${written.calls} writes failed, so it may write no more.`,
          { reason: "breaker_write_failures", tool: call.op },
        );
      }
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
    record: Effect.fn("CodeModeBreakers.record")(
      (ctx: ExecContext, call: BreakerCall, outcome: "ok" | OniError) =>
        Effect.sync(() => {
          if (call.write !== true) return;
          const written = writes.get(ctx) ?? { calls: 0, failed: 0 };
          writes.set(ctx, {
            calls: written.calls + 1,
            failed: written.failed + (outcome === "ok" ? 0 : 1),
          });
        }),
    ),
  });
});

export const layer = Layer.effect(CodeModeBreakers, make);
