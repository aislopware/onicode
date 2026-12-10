import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

const u64 = (value: bigint): bigint => BigInt.asUintN(64, value);

const GOLDEN = 0x9e3779b97f4a7c15n;
const TWO_POW_53 = 2 ** 53;

/** SplitMix64's finalizer over `nanos + counter·φ`, odd so the xorshift state is never zero. */
export const seedFrom = (nanos: bigint, counter: bigint): bigint => {
  let z = u64(nanos + u64(counter * GOLDEN));
  z = u64((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n);
  z = u64((z ^ (z >> 27n)) * 0x94d049bb133111ebn);
  z ^= z >> 31n;
  return z | 1n;
};

/** XorShift64*: fast and statistically adequate for human-like timing. Not cryptographic. */
export class RngState {
  #state: bigint;

  constructor(seed: bigint) {
    const state = u64(seed);
    this.#state = state === 0n ? 1n : state;
  }

  nextU64(): bigint {
    let x = this.#state;
    x ^= x >> 12n;
    x = u64(x ^ (x << 25n));
    x ^= x >> 27n;
    this.#state = x;
    return u64(x * 0x2545f4914f6cdd1dn);
  }

  /** Uniform in [0, 1). */
  uniform(): number {
    return Number(this.nextU64() >> 11n) / TWO_POW_53;
  }

  /** Uniform integer in [lo, hi]; an inverted range (a hand-edited profile) returns `lo`. */
  range(lo: number, hi: number): number {
    if (hi <= lo) return lo;
    return lo + Number(this.nextU64() % BigInt(hi - lo + 1));
  }
}

export class Rng extends Context.Service<
  Rng,
  {
    /** A fresh generator; two made in the same nanosecond still diverge. */
    readonly create: Effect.Effect<RngState>;
  }
>()("@onicode/obu-core/core/Rng") {}

export const layer = Layer.sync(Rng, () => {
  let counter = 0n;
  return Rng.of({
    create: Effect.map(Clock.currentTimeNanos, (nanos) => {
      counter += 1n;
      return new RngState(seedFrom(nanos, counter));
    }),
  });
});

/** Generators seeded from `seed` and a counter: the same sequence on every run. */
export const layerSeeded = (seed: bigint) =>
  Layer.sync(Rng, () => {
    let counter = 0n;
    return Rng.of({
      create: Effect.sync(() => {
        counter += 1n;
        return new RngState(seedFrom(seed, counter));
      }),
    });
  });
