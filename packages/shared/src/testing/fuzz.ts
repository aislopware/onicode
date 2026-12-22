// Deterministic PRNG, byte/string mutators, and reproducible fuzz loop for parser fuzz suites.
// Defaults keep PR runs under ~2s; set FUZZ_ITERATIONS=10000 (and optional FUZZ_SEED) for nightly sweeps.

const DEFAULT_FUZZ_SEED = 20261204;
const DEFAULT_FUZZ_ITERATIONS = 200;

export interface FuzzRng {
  /** Next unsigned 32-bit integer. */
  nextU32(): number;
  /** Uniform integer in `[0, maxExclusive)`. */
  int(maxExclusive: number): number;
  /** Uniform integer in `[min, max]`. */
  range(min: number, max: number): number;
  /** Random boolean with probability `trueProbability` (default 0.5). */
  bool(trueProbability?: number): boolean;
  /** Picks one item from a non-empty array. */
  pick<T>(items: ReadonlyArray<T>): T;
}

/** Deterministic xorshift32 PRNG (period 2^32 - 1, zero external state). */
function createFuzzRng(seed: number): FuzzRng {
  let state = seed >>> 0 || 0x9e3779b9;
  const nextU32 = (): number => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };
  const int = (maxExclusive: number): number => {
    if (maxExclusive <= 1) return 0;
    return nextU32() % maxExclusive;
  };
  return {
    nextU32,
    int,
    range: (min, max) => (max <= min ? min : min + int(max - min + 1)),
    bool: (trueProbability = 0.5) => nextU32() / 0x1_0000_0000 < trueProbability,
    pick: <T>(items: ReadonlyArray<T>): T => items[int(items.length)]!,
  };
}

export interface FuzzConfig {
  readonly seed: number;
  readonly iterations: number;
}

/** Reads `FUZZ_SEED` and `FUZZ_ITERATIONS` with deterministic PR-safe defaults. */
export function readFuzzConfig(defaultIterations = DEFAULT_FUZZ_ITERATIONS): FuzzConfig {
  const env =
    typeof process !== "undefined" && typeof process.env === "object" ? process.env : undefined;
  const rawSeed = env?.FUZZ_SEED?.trim();
  const parsedSeed = rawSeed ? Number.parseInt(rawSeed, 10) : Number.NaN;
  const rawIter = env?.FUZZ_ITERATIONS?.trim();
  const parsedIter = rawIter ? Number.parseInt(rawIter, 10) : Number.NaN;
  return {
    seed: Number.isFinite(parsedSeed) ? parsedSeed >>> 0 : DEFAULT_FUZZ_SEED,
    iterations:
      Number.isFinite(parsedIter) && parsedIter > 0
        ? Math.min(parsedIter, 100_000)
        : defaultIterations,
  };
}

const INTERESTING_U8 = [0x00, 0x01, 0x09, 0x0a, 0x0d, 0x1b, 0x20, 0x7f, 0x80, 0xfe, 0xff] as const;
const INTERESTING_U32_BE = [
  [0x00, 0x00, 0x00, 0x00],
  [0x00, 0x00, 0x00, 0x01],
  [0x00, 0x00, 0xff, 0xff],
  [0x7f, 0xff, 0xff, 0xff],
  [0x80, 0x00, 0x00, 0x00],
  [0xff, 0xff, 0xff, 0xfe],
  [0xff, 0xff, 0xff, 0xff],
] as const;

/**
 * Applies 1..4 deterministic structural/bit-level mutations to a binary seed, keeping output
 * bounded to `maxBytes` so fuzzing never blows test memory.
 */
export function mutateBytes(
  seed: Uint8Array,
  rng: FuzzRng,
  maxBytes = 128 * 1024,
): Uint8Array<ArrayBuffer> {
  const out = Array.from(seed.subarray(0, maxBytes));
  const rounds = rng.range(1, 4);
  for (let round = 0; round < rounds; round++) {
    const op = rng.int(8);
    if (out.length === 0 || op === 0) {
      // Insert 1..16 bytes.
      const count = Math.min(rng.range(1, 16), Math.max(0, maxBytes - out.length));
      const at = rng.int(out.length + 1);
      const inserted: number[] = [];
      for (let i = 0; i < count; i++) {
        inserted.push(rng.bool(0.35) ? rng.pick(INTERESTING_U8) : rng.int(256));
      }
      out.splice(at, 0, ...inserted);
    } else if (op === 1) {
      // Flip 1 bit.
      const at = rng.int(out.length);
      out[at] = out[at]! ^ (1 << rng.int(8));
    } else if (op === 2) {
      // Overwrite 1 byte with boundary value or random byte.
      const at = rng.int(out.length);
      out[at] = rng.bool(0.6) ? rng.pick(INTERESTING_U8) : rng.int(256);
    } else if (op === 3) {
      // Overwrite 4-byte integer (big or little endian) with interesting boundary value.
      if (out.length >= 4) {
        const at = rng.int(out.length - 3);
        const bytes = rng.pick(INTERESTING_U32_BE);
        const reverse = rng.bool();
        for (let i = 0; i < 4; i++) {
          out[at + i] = bytes[reverse ? 3 - i : i]!;
        }
      }
    } else if (op === 4) {
      // Delete a slice.
      const at = rng.int(out.length);
      const count = rng.range(1, Math.min(32, out.length - at));
      out.splice(at, count);
    } else if (op === 5) {
      // Truncate tail (tests unexpected EOF / short-header bounds).
      const nextLen = rng.int(out.length);
      out.length = nextLen;
    } else if (op === 6) {
      // Duplicate an internal slice (tests length/nesting/zip-table anomalies).
      const src = rng.int(out.length);
      const len = Math.min(rng.range(1, 24), out.length - src, Math.max(0, maxBytes - out.length));
      if (len > 0) {
        const dst = rng.int(out.length + 1);
        out.splice(dst, 0, ...out.slice(src, src + len));
      }
    } else {
      // Overwrite a short run with a repeated byte (0x00, 0xff, etc.).
      const at = rng.int(out.length);
      const len = Math.min(rng.range(1, 16), out.length - at);
      const fill = rng.pick(INTERESTING_U8);
      for (let i = 0; i < len; i++) out[at + i] = fill;
    }
  }
  const buffer = new ArrayBuffer(out.length);
  const view = new Uint8Array(buffer);
  view.set(out);
  return view;
}

const DEFAULT_STRING_TOKENS = [
  "\n",
  "\r\n",
  "\0",
  "\\",
  "{",
  "}",
  "```",
  "~~~",
  "---",
  "<!--",
  "-->",
  "$$",
  "| a | b |\n| - | - |\n",
  "[^1]",
  "[^1]: note\n",
  "\uD83D",
  "\uDE00",
  "\uD83D\uDE80",
  "\u200D",
  "\uFEFF",
  "\"'",
  "<>",
] as const;

/** Applies 1..4 deterministic mutations to a text seed using grammar-relevant tokens. */
export function mutateString(
  seed: string,
  rng: FuzzRng,
  tokens: ReadonlyArray<string> = DEFAULT_STRING_TOKENS,
  maxLength = 32_768,
): string {
  let text = seed.slice(0, maxLength);
  const rounds = rng.range(1, 4);
  for (let round = 0; round < rounds; round++) {
    const op = rng.int(6);
    if (text.length === 0 || op === 0) {
      const at = rng.int(text.length + 1);
      const token = rng.pick(tokens);
      const repeat = rng.bool(0.15) ? rng.range(2, 16) : 1;
      text = (text.slice(0, at) + token.repeat(repeat) + text.slice(at)).slice(0, maxLength);
    } else if (op === 1) {
      const at = rng.int(text.length);
      const count = rng.range(1, Math.min(24, text.length - at));
      text = text.slice(0, at) + text.slice(at + count);
    } else if (op === 2) {
      const start = rng.int(text.length);
      const len = rng.range(1, Math.min(32, text.length - start));
      const dst = rng.int(text.length + 1);
      text = (text.slice(0, dst) + text.slice(start, start + len) + text.slice(dst)).slice(
        0,
        maxLength,
      );
    } else if (op === 3) {
      text = text.slice(0, rng.int(text.length + 1));
    } else if (op === 4) {
      const at = rng.int(text.length);
      text = (text.slice(0, at) + rng.pick(tokens) + text.slice(at + 1)).slice(0, maxLength);
    } else {
      text = rng.bool() ? text.replaceAll("\n", "\r\n") : text.replaceAll("\r\n", "\n");
      text = text.slice(0, maxLength);
    }
  }
  return text;
}

/** Runs `iterations` deterministic fuzz steps, annotating any failure with seed & iteration. */
export function runFuzzSync(
  name: string,
  config: FuzzConfig,
  fn: (rng: FuzzRng, iteration: number) => void,
): void {
  const rng = createFuzzRng(config.seed);
  for (let iteration = 0; iteration < config.iterations; iteration++) {
    try {
      fn(rng, iteration);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `[fuzz:${name}] failed at iteration ${iteration} (FUZZ_SEED=${config.seed} FUZZ_ITERATIONS=${config.iterations}): ${message}`,
        { cause: error },
      );
    }
  }
}

/** Async variant of `runFuzzSync` for async parsers (`boundedZip`, `listDiskImage`). */
export async function runFuzzAsync(
  name: string,
  config: FuzzConfig,
  fn: (rng: FuzzRng, iteration: number) => Promise<void>,
): Promise<void> {
  const rng = createFuzzRng(config.seed);
  for (let iteration = 0; iteration < config.iterations; iteration++) {
    try {
      await fn(rng, iteration);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `[fuzz:${name}] failed at iteration ${iteration} (FUZZ_SEED=${config.seed} FUZZ_ITERATIONS=${config.iterations}): ${message}`,
        { cause: error },
      );
    }
  }
}
