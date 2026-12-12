import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { UI_SURFACE_SECTION_PARAMS, uiSurfaceSection } from "../codeModePreload.ts";
import { UI_SURFACES, type UiSurfaceSpec } from "../UiSurfaceSpec.ts";

export interface SentCall {
  readonly op: string;
  readonly args: unknown;
}

// The script-side OniError is a plain JS Error, as the preload defines it.
// oxlint-disable-next-line effecttsgo/extends-native-error
class TestOniError extends Error {
  readonly reason: unknown;
  constructor(fields: { readonly message?: string; readonly reason?: unknown }) {
    super(fields.message ?? "");
    this.reason = fields.reason;
  }
}

/**
 * Runs `code` (an async function body) against the preload's surface section in Node, as Bun would
 * run it, with `call` recorded and answered by `reply`. A thrown reply rejects the call with an
 * OniError of its fields. Timers and `dateNow` run on the fiber's clock, so `TestClock` drives
 * `expect.poll`.
 */
export const runSurfaceScript = Effect.fn("test.runSurfaceScript")(function* (
  code: string,
  options: {
    readonly reply?: (op: string, args: unknown) => unknown;
    readonly surfaces?: ReadonlyArray<UiSurfaceSpec>;
  } = {},
) {
  const run = Effect.runForkWith(yield* Effect.context<never>());
  const clock = yield* Clock.Clock;
  const calls: Array<SentCall> = [];
  const call = (op: string, args: unknown) =>
    new Promise((resolve, reject) => {
      calls.push({ op, args });
      try {
        resolve(options.reply === undefined ? null : options.reply(op, args));
      } catch (error) {
        reject(new TestOniError(error as { readonly message?: string; readonly reason?: unknown }));
      }
    });
  const addTimer = (fn: (...args: Array<unknown>) => void, ms: number, args: Array<unknown>) => {
    run(Effect.sleep(ms).pipe(Effect.andThen(Effect.sync(() => fn(...args)))));
  };
  const section = new Function(
    ...UI_SURFACE_SECTION_PARAMS,
    uiSurfaceSection(options.surfaces ?? UI_SURFACES),
  ) as (...params: Array<unknown>) => Readonly<Record<string, unknown>>;
  const globals = section(call, addTimer, () => clock.currentTimeMillisUnsafe(), TestOniError);
  const script = new Function(...Object.keys(globals), `return (async () => {\n${code}\n})();`) as (
    ...values: Array<unknown>
  ) => Promise<unknown>;
  const value = yield* Effect.promise(() => script(...Object.values(globals)));
  return { value, calls };
});
