// Deterministic wrapper around `effect/Arbitrary` sampling for contract property oracles.
// Kept outside `*.test.ts` so test files never invoke Effect runtimes directly.
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";

export function sampleSchemaValues<S extends Schema.Top>(
  schema: S,
  options: { readonly seed: number; readonly count: number; readonly size?: number },
): ReadonlyArray<S["Type"]> {
  const arbitrary = Arbitrary.schema(schema as never) as Arbitrary.Arbitrary<S["Type"]>;
  return Effect.runSync(
    Arbitrary.sampleEffect(arbitrary, {
      seed: options.seed,
      count: options.count,
      size: options.size ?? 3,
      maxDiscards: 200,
    }),
  );
}
