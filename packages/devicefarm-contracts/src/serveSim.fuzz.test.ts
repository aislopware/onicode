// Deterministic fuzz & regression corpus for `serveSim` binary framing (`LenPrefixDecoder`, `parseInputFrame`).
// Runs fast on PRs (250 iterations); scale via `FUZZ_ITERATIONS=10000` (and optional `FUZZ_SEED`) on nightly.
import {
  mutateBytes,
  mutateString,
  readFuzzConfig,
  runFuzzSync,
  type FuzzRng,
} from "@onicode/shared/testing/fuzz";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  encodeInputFrame,
  encodeLenPrefixed,
  encodeTaggedJson,
  InputFrame,
  InputTag,
  LenPrefixDecoder,
  MAX_FRAME_BYTES,
  MAX_INPUT_FRAME_BYTES,
  parseInputFrame,
} from "./serveSim.ts";

const utf8Encoder = new TextEncoder();
const isInputFrame = Schema.is(InputFrame);

const u32be = (value: number): Uint8Array => {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value >>> 0);
  return out;
};

const concatBytes = (parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

const toHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const splitChunks = (
  wire: Uint8Array,
  rng: FuzzRng,
  mode: "one-byte" | "random",
): ReadonlyArray<Uint8Array> => {
  if (wire.length === 0) return [new Uint8Array(0)];
  if (mode === "one-byte") {
    const chunks: Array<Uint8Array> = [];
    for (let i = 0; i < wire.length; i++) {
      chunks.push(wire.subarray(i, i + 1));
    }
    return chunks;
  }
  const chunks: Array<Uint8Array> = [];
  let offset = 0;
  while (offset < wire.length) {
    if (rng.bool(0.12)) {
      chunks.push(new Uint8Array(0));
    }
    const size = rng.range(1, Math.min(23, wire.length - offset));
    chunks.push(wire.subarray(offset, offset + size));
    offset += size;
  }
  return chunks;
};

const feedChunks = (
  chunks: ReadonlyArray<Uint8Array>,
  maxFrameBytes: number,
): {
  readonly frames: ReadonlyArray<string>;
  readonly overflowed: boolean;
  readonly pending: number;
  readonly decoder: LenPrefixDecoder;
} => {
  const decoder = new LenPrefixDecoder(maxFrameBytes);
  const frames: Array<string> = [];
  for (const chunk of chunks) {
    const out = decoder.push(chunk);
    for (const frame of out) {
      expect(frame.length).toBeLessThanOrEqual(maxFrameBytes);
      frames.push(toHex(frame));
    }
  }
  return {
    frames,
    overflowed: decoder.overflowed,
    pending: decoder.pending,
    decoder,
  };
};

const buildExactSizedScrollFrame = (totalBytes: number): Uint8Array => {
  const prefix = '{"x":0.5,"y":0.5,"dx":1,"dy":-2,"pad":"';
  const suffix = '"}';
  const padLen = totalBytes - 1 - prefix.length - suffix.length;
  const json = `${prefix}${"a".repeat(Math.max(0, padLen))}${suffix}`;
  return concatBytes([Uint8Array.of(InputTag.scroll), utf8Encoder.encode(json)]);
};

const LEN_PREFIX_SEEDS: ReadonlyArray<Uint8Array> = [
  new Uint8Array(0),
  u32be(0),
  concatBytes([u32be(0), u32be(0), encodeLenPrefixed(Uint8Array.of(1, 2, 3))]),
  encodeLenPrefixed(Uint8Array.of(0x01, 0x02, 0x03, 0x04)),
  Uint8Array.of(0x00, 0x00, 0x00),
  Uint8Array.of(0x00, 0x00, 0x00, 0x10, 0xaa, 0xbb),
  u32be(0x7fff_ffff),
  u32be(0x8000_0000),
  u32be(0xffff_ffff),
  concatBytes([
    encodeLenPrefixed(Uint8Array.of(9, 8)),
    u32be(MAX_FRAME_BYTES + 1),
    Uint8Array.of(1),
  ]),
];

const JSON_INPUT_CORPUS: ReadonlyArray<string> = [
  '{"type":"begin","x":0,"y":1}',
  '{"type":"move","x":0.5,"y":0.25}',
  '{"type":"end","x":1,"y":0}',
  '{"button":"home"}',
  '{"type":"app_switcher"}',
  '{"button":"lock","type":"back"}',
  '{"button":null,"type":"home"}',
  '{"type":"down","usage":0}',
  '{"type":"up","usage":255}',
  '{"orientation":"portrait"}',
  '{"orientation":"landscape_right"}',
  '{"x":0.5,"y":0.5,"dx":-3.5,"dy":12}',
  "{}",
  '{"x":"bad","dx":null,"dy":4.5}',
  '{"type":"\\uD800","x":0.5,"y":0.5}',
  '{"x":1e400,"y":0.5,"dx":-1e400,"dy":0}',
  "null",
  "[]",
  "123",
  '"touch"',
];

const JSON_MUTATION_TOKENS = [
  "{",
  "}",
  "[",
  "]",
  ":",
  ",",
  '"',
  "null",
  "true",
  "false",
  "0",
  "-0",
  "1",
  "-1",
  "0.5",
  "1.5",
  "256",
  "4.5",
  "1e400",
  "-1e400",
  "NaN",
  "Infinity",
  '"begin"',
  '"home"',
  '"down"',
  '"portrait"',
  '"unknown"',
  '"button"',
  '"type"',
  '"usage"',
  '"orientation"',
  '"x"',
  '"y"',
  '"dx"',
  '"dy"',
  "\\uD800",
  "\\uDC00",
  "\uD83D",
  "\uDE00",
  "\uFEFF",
  "\0",
] as const;

const RAW_INPUT_SEEDS: ReadonlyArray<Uint8Array> = [
  new Uint8Array(0),
  Uint8Array.of(InputTag.touch),
  Uint8Array.of(InputTag.touch, 0xff, 0xfe),
  Uint8Array.of(InputTag.scroll, 0xc0, 0xaf),
  Uint8Array.of(InputTag.key, 0xed, 0xa0, 0x80),
  Uint8Array.of(InputTag.button, 0xef, 0xbb, 0xbf, 0x7b, 0x7d),
  encodeInputFrame({ tag: InputTag.touch, body: { type: "begin", x: 0.25, y: 0.75 } }),
  encodeInputFrame({ tag: InputTag.button, body: { button: "back" } }),
  encodeInputFrame({ tag: InputTag.key, body: { type: "down", usage: 42 } }),
  encodeInputFrame({ tag: InputTag.orientation, body: { orientation: "portrait_upside_down" } }),
  encodeInputFrame({ tag: InputTag.scroll, body: { x: 0.5, y: 0.5, dx: -1, dy: 2 } }),
];

const VALID_INPUT_TAGS = [
  InputTag.touch,
  InputTag.button,
  InputTag.key,
  InputTag.orientation,
  InputTag.scroll,
] as const;

describe("serveSim fuzz corpus", () => {
  const config = readFuzzConfig(250);

  it("enforces LenPrefixDecoder bounds, fail-closed overflow, and metamorphic chunk-split invariance", () => {
    // Regression seeds: zero-length, exact cap, oversized u32 headers, truncated tail, post-overflow stickiness.
    const exactCap = new LenPrefixDecoder(4);
    expect(exactCap.push(encodeLenPrefixed(Uint8Array.of(1, 2, 3, 4))).map(toHex)).toEqual([
      "01020304",
    ]);
    expect(exactCap.overflowed).toBe(false);
    expect(exactCap.pending).toBe(0);

    const zeroFrames = new LenPrefixDecoder(0);
    expect(zeroFrames.push(concatBytes([u32be(0), u32be(0)])).map(toHex)).toEqual(["", ""]);
    expect(zeroFrames.overflowed).toBe(false);
    expect(zeroFrames.push(u32be(1))).toEqual([]);
    expect(zeroFrames.overflowed).toBe(true);
    expect(zeroFrames.pending).toBe(0);

    for (const huge of [MAX_FRAME_BYTES + 1, 0x7fff_ffff, 0x8000_0000, 0xffff_ffff]) {
      const dec = new LenPrefixDecoder(MAX_FRAME_BYTES);
      const wire = concatBytes([
        encodeLenPrefixed(Uint8Array.of(7)),
        u32be(huge),
        Uint8Array.of(1),
      ]);
      expect(dec.push(wire).map(toHex)).toEqual(["07"]);
      expect(dec.overflowed).toBe(true);
      expect(dec.pending).toBe(0);
      expect(dec.push(encodeLenPrefixed(Uint8Array.of(8)))).toEqual([]);
      expect(dec.overflowed).toBe(true);
      expect(dec.pending).toBe(0);
    }

    runFuzzSync("serveSim.LenPrefixDecoder", config, (rng) => {
      if (rng.bool(0.55)) {
        const cap = rng.pick([8, 32, 128, 256]);
        const frameCount = rng.range(0, 10);
        const parts: Array<Uint8Array> = [];
        for (let i = 0; i < frameCount; i++) {
          const len = rng.bool(0.2) ? 0 : rng.range(1, Math.min(cap, 64));
          const payload = new Uint8Array(len);
          for (let j = 0; j < len; j++) payload[j] = rng.int(256);
          parts.push(encodeLenPrefixed(payload));
        }
        const tailMode = rng.int(4);
        if (tailMode === 1) {
          // Truncated header (1..3 bytes).
          parts.push(u32be(rng.range(1, cap)).subarray(0, rng.range(1, 3)));
        } else if (tailMode === 2) {
          // Truncated payload.
          const declared = rng.range(2, cap);
          const partial = new Uint8Array(rng.range(0, declared - 1));
          parts.push(u32be(declared), partial);
        } else if (tailMode === 3) {
          // Adversarial oversized length header followed by trailing valid-looking bytes.
          const huge = rng.pick([cap + 1, cap + 1024, 0x7fff_ffff, 0x8000_0000, 0xffff_ffff]);
          parts.push(u32be(huge), encodeLenPrefixed(Uint8Array.of(1, 2, 3)));
        }

        const wire = concatBytes(parts);
        const whole = feedChunks([wire], cap);
        const splitMode = rng.bool(0.35) ? "one-byte" : "random";
        const chunked = feedChunks(splitChunks(wire, rng, splitMode), cap);

        expect(chunked.frames).toEqual(whole.frames);
        expect(chunked.overflowed).toBe(whole.overflowed);
        expect(chunked.pending).toBe(whole.pending);

        if (chunked.overflowed) {
          expect(chunked.pending).toBe(0);
          expect(chunked.decoder.push(encodeLenPrefixed(Uint8Array.of(0x55)))).toEqual([]);
          expect(chunked.decoder.overflowed).toBe(true);
          expect(chunked.decoder.pending).toBe(0);
        }
      } else {
        const cap = rng.pick([16, 64, 256]);
        const seed = rng.pick(LEN_PREFIX_SEEDS);
        const mutated = mutateBytes(seed, rng, 2048);
        const whole = feedChunks([mutated], cap);
        const chunked = feedChunks(splitChunks(mutated, rng, "random"), cap);

        expect(chunked.frames).toEqual(whole.frames);
        expect(chunked.overflowed).toBe(whole.overflowed);
        expect(chunked.pending).toBe(whole.pending);
        if (chunked.overflowed) {
          expect(chunked.pending).toBe(0);
          expect(chunked.decoder.push(encodeLenPrefixed(Uint8Array.of(1)))).toEqual([]);
        }
      }
    });
  });

  it("enforces parseInputFrame 64 KiB cap, UTF-8/JSON safety, and schema invariants on mutated inputs", () => {
    const exact64k = buildExactSizedScrollFrame(MAX_INPUT_FRAME_BYTES);
    expect(exact64k.length).toBe(MAX_INPUT_FRAME_BYTES);
    expect(parseInputFrame(exact64k)).toStrictEqual({
      tag: InputTag.scroll,
      body: { x: 0.5, y: 0.5, dx: 1, dy: -2 },
    });

    const over64k = buildExactSizedScrollFrame(MAX_INPUT_FRAME_BYTES + 1);
    expect(over64k.length).toBe(MAX_INPUT_FRAME_BYTES + 1);
    expect(parseInputFrame(over64k)).toBeUndefined();

    const rejectedSeeds: ReadonlyArray<Uint8Array> = [
      new Uint8Array(0),
      Uint8Array.of(InputTag.scroll),
      Uint8Array.of(InputTag.touch, 0xff, 0xfe),
      Uint8Array.of(InputTag.touch, 0xc0, 0xaf),
      Uint8Array.of(InputTag.touch, 0xe2, 0x82),
      Uint8Array.of(InputTag.touch, 0xed, 0xa0, 0x80),
      concatBytes([Uint8Array.of(InputTag.scroll, 0xef, 0xbb, 0xbf), utf8Encoder.encode("{}")]),
      concatBytes([
        Uint8Array.of(InputTag.touch),
        utf8Encoder.encode('{"type":"\\uD800","x":0.5,"y":0.5}'),
      ]),
      concatBytes([
        Uint8Array.of(InputTag.touch),
        utf8Encoder.encode('{"type":"begin","x":1e400,"y":0.5}'),
      ]),
      concatBytes([
        Uint8Array.of(InputTag.scroll),
        utf8Encoder.encode('{"x":0.5,"y":0.5,"dx":1e400,"dy":0}'),
      ]),
      concatBytes([
        Uint8Array.of(InputTag.scroll),
        utf8Encoder.encode('{"x":0.5,"y":0.5,"dx":0,"dy":-1e400}'),
      ]),
      encodeTaggedJson(InputTag.touch, { type: "begin", x: -0.0001, y: 0.5 }),
      encodeTaggedJson(InputTag.touch, { type: "begin", x: 0.5, y: 1.0001 }),
      encodeTaggedJson(InputTag.key, { type: "down", usage: -1 }),
      encodeTaggedJson(InputTag.key, { type: "down", usage: 256 }),
      encodeTaggedJson(InputTag.key, { type: "down", usage: 4.5 }),
      encodeTaggedJson(InputTag.button, { button: null, type: "home" }),
      encodeTaggedJson(InputTag.orientation, { orientation: "upside_down" }),
      encodeTaggedJson(0x00, { type: "begin", x: 0, y: 0 }),
      encodeTaggedJson(0xff, {}),
      encodeTaggedJson(InputTag.touch, null),
      encodeTaggedJson(InputTag.touch, []),
      encodeTaggedJson(InputTag.touch, 42),
      encodeTaggedJson(InputTag.touch, "begin"),
    ];
    for (const seed of rejectedSeeds) {
      expect(parseInputFrame(seed)).toBeUndefined();
    }

    runFuzzSync("serveSim.parseInputFrame", config, (rng) => {
      let raw: Uint8Array;
      const mode = rng.int(3);
      if (mode === 0) {
        const tag = rng.bool(0.8) ? rng.pick(VALID_INPUT_TAGS) : rng.int(256);
        const mutatedJson = mutateString(
          rng.pick(JSON_INPUT_CORPUS),
          rng,
          JSON_MUTATION_TOKENS,
          4096,
        );
        raw = concatBytes([Uint8Array.of(tag), utf8Encoder.encode(mutatedJson)]);
      } else if (mode === 1) {
        raw = mutateBytes(rng.pick(RAW_INPUT_SEEDS), rng, 4096);
      } else {
        const delta = rng.pick([-2, -1, 0, 1, 2, 16]);
        raw = buildExactSizedScrollFrame(MAX_INPUT_FRAME_BYTES + delta);
        if (rng.bool(0.3)) {
          raw[0] = rng.pick([...VALID_INPUT_TAGS, 0x00, 0x99]);
        }
      }

      const parsed = parseInputFrame(raw);
      if (raw.length === 0 || raw.length > MAX_INPUT_FRAME_BYTES) {
        expect(parsed).toBeUndefined();
        return;
      }
      if (parsed !== undefined) {
        expect(isInputFrame(parsed)).toBe(true);
        // Any accepted frame must round-trip canonically through encodeInputFrame -> parseInputFrame.
        expect(parseInputFrame(encodeInputFrame(parsed))).toStrictEqual(parsed);
      }
    });
  });
});
