import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { Rng, RngState, layerSeeded, seedFrom } from "./Rng.ts";

describe("seedFrom", () => {
  it("matches SplitMix64's finalizer and is always odd", () => {
    assert.strictEqual(seedFrom(0n, 1n), 0xe220a8397b1dcdafn);
    for (let counter = 0n; counter < 64n; counter += 1n) {
      assert.strictEqual(seedFrom(1_700_000_000_000_000_000n, counter) & 1n, 1n);
    }
  });

  it("diverges for the same nanosecond on a new counter", () => {
    assert.notStrictEqual(seedFrom(42n, 1n), seedFrom(42n, 2n));
  });
});

describe("RngState", () => {
  it("produces the reference xorshift64* sequence", () => {
    const rng = new RngState(1n);
    assert.deepStrictEqual(
      [rng.nextU64(), rng.nextU64(), rng.nextU64()],
      [0x47e4ce4b896cdd1dn, 0xabcfa6a8e079651dn, 0xb9d10d8feb731f57n],
    );
  });

  it("never starts from the zero state", () => {
    assert.notStrictEqual(new RngState(0n).nextU64(), 0n);
  });

  it("keeps uniform in [0, 1) and range within its bounds", () => {
    const rng = new RngState(seedFrom(7n, 1n));
    for (let draw = 0; draw < 10_000; draw += 1) {
      const value = rng.uniform();
      assert.isTrue(value >= 0 && value < 1);
      const picked = rng.range(3, 9);
      assert.isTrue(Number.isInteger(picked) && picked >= 3 && picked <= 9);
    }
    assert.strictEqual(rng.range(5, 5), 5);
    assert.strictEqual(rng.range(9, 3), 9);
  });
});

describe("Rng", () => {
  const draws = Effect.gen(function* () {
    const rng = yield* Rng;
    const first = yield* rng.create;
    const second = yield* rng.create;
    return [first.nextU64(), second.nextU64()] as const;
  });

  it.effect("repeats the same generators for the same seed", () =>
    Effect.gen(function* () {
      const once = yield* draws.pipe(Effect.provide(layerSeeded(99n)));
      const again = yield* draws.pipe(Effect.provide(layerSeeded(99n)));
      assert.deepStrictEqual(once, again);
      assert.notStrictEqual(once[0], once[1]);
    }),
  );
});
