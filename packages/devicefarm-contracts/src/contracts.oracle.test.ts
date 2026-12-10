// Behavioral oracles for `@onicode/devicefarm-contracts` (`LenPrefixDecoder` and `parseInputFrame`).
// Independently models chunked length-prefixed framing and serve-sim input frame parsing.
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import fc from "fast-check";

import {
  encodeLenPrefixed,
  InputTag,
  LenPrefixDecoder,
  MAX_INPUT_FRAME_BYTES,
  parseInputFrame,
  type InputFrame,
} from "./serveSim.ts";

const utf8Encoder = new TextEncoder();

const u32be = (value: number): Uint8Array => {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value >>> 0);
  return out;
};

const readU32be = (bytes: Uint8Array, offset: number): number =>
  new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0);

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

type DecoderSegment =
  | { readonly kind: "valid"; readonly payload: ReadonlyArray<number> }
  | {
      readonly kind: "oversized";
      readonly extraAboveCap: number;
      readonly trailing: ReadonlyArray<number>;
    }
  | {
      readonly kind: "truncated";
      readonly declaredLen: number;
      readonly partialBytes: ReadonlyArray<number>;
    };

interface DecoderHistory {
  readonly maxFrameBytes: number;
  readonly segments: ReadonlyArray<DecoderSegment>;
  readonly chunkSizes: ReadonlyArray<number>;
  readonly mutateReturned: boolean;
}

interface DecoderObservation {
  readonly frames: ReadonlyArray<string>;
  readonly overflowed: boolean;
  readonly pending: number;
  readonly postOverflowEmpty: boolean;
  readonly returnedStable: boolean;
}

function buildDecoderWire(history: DecoderHistory): Uint8Array {
  const parts: Array<Uint8Array> = [];
  for (const seg of history.segments) {
    if (seg.kind === "valid") {
      parts.push(encodeLenPrefixed(Uint8Array.from(seg.payload)));
    } else if (seg.kind === "oversized") {
      const declared = history.maxFrameBytes + Math.max(1, seg.extraAboveCap);
      parts.push(u32be(declared), Uint8Array.from(seg.trailing));
    } else {
      const clampedDeclared = Math.min(Math.max(1, seg.declaredLen), history.maxFrameBytes);
      const partial = seg.partialBytes.slice(0, clampedDeclared - 1);
      parts.push(u32be(clampedDeclared), Uint8Array.from(partial));
    }
  }
  return concatBytes(parts);
}

function buildChunkRanges(
  totalLength: number,
  chunkSizes: ReadonlyArray<number>,
): ReadonlyArray<readonly [start: number, end: number]> {
  if (totalLength === 0) return [[0, 0]];
  const ranges: Array<readonly [number, number]> = [];
  let offset = 0;
  let idx = 0;
  while (offset < totalLength) {
    const rawSize = chunkSizes[idx % chunkSizes.length] ?? 1;
    const size = Math.max(1, rawSize);
    const end = Math.min(totalLength, offset + size);
    ranges.push([offset, end]);
    offset = end;
    idx += 1;
  }
  return ranges;
}

function runLenPrefixReferenceModel(history: DecoderHistory) {
  const wire = buildDecoderWire(history);
  const ranges = buildChunkRanges(wire.length, history.chunkSizes);
  const boundaries = ranges.slice(0, -1).map(([, end]) => end);
  const hasBoundaryIn = (loExclusive: number, hiExclusive: number): boolean =>
    boundaries.some((b) => b > loExclusive && b < hiExclusive);

  const frames: Array<string> = [];
  const emittedPerChunk = new Map<number, number>();
  const reached = new Set<string>();
  let offset = 0;
  let overflowed = false;

  while (offset + 4 <= wire.length) {
    const headerStart = offset;
    const headerEnd = offset + 4;
    if (hasBoundaryIn(headerStart, headerEnd)) {
      reached.add("split-header");
    }
    const len = readU32be(wire, offset);
    if (len > history.maxFrameBytes) {
      overflowed = true;
      reached.add("oversized-rejected");
      break;
    }
    const frameEnd = headerEnd + len;
    if (frameEnd > wire.length) {
      break;
    }
    if (len === 0) {
      reached.add("zero-length-frame");
    } else if (hasBoundaryIn(headerEnd, frameEnd)) {
      reached.add("split-payload");
    }
    frames.push(toHex(wire.subarray(headerEnd, frameEnd)));
    const chunkIdx = ranges.findIndex(([, end]) => end >= frameEnd);
    if (chunkIdx >= 0) {
      emittedPerChunk.set(chunkIdx, (emittedPerChunk.get(chunkIdx) ?? 0) + 1);
    }
    offset = frameEnd;
  }

  const pending = overflowed ? 0 : wire.length - offset;
  if (frames.length === 1) {
    reached.add("single-frame");
  }
  for (const count of emittedPerChunk.values()) {
    if (count >= 2) {
      reached.add("multi-frame-in-one-chunk");
      break;
    }
  }
  if (history.mutateReturned && frames.length >= 2) {
    reached.add("copy-isolation");
  }

  return {
    expected: {
      frames,
      overflowed,
      pending,
      postOverflowEmpty: true,
      returnedStable: true,
    } satisfies DecoderObservation,
    reached,
  };
}

const decoderSegmentArb: fc.Arbitrary<DecoderSegment> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant("valid" as const),
      payload: fc.array(fc.integer({ min: 0, max: 255 }), { minLength: 0, maxLength: 24 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("oversized" as const),
      extraAboveCap: fc.constantFrom(1, 5, 1024, 0x7fff_0000),
      trailing: fc.array(fc.integer({ min: 0, max: 255 }), { minLength: 0, maxLength: 8 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("truncated" as const),
      declaredLen: fc.integer({ min: 2, max: 24 }),
      partialBytes: fc.array(fc.integer({ min: 0, max: 255 }), { minLength: 0, maxLength: 10 }),
    }),
  },
);

const decoderHistoryArb: fc.Arbitrary<DecoderHistory> = fc.record({
  maxFrameBytes: fc.constantFrom(8, 16, 32, 64),
  segments: fc.array(decoderSegmentArb, { minLength: 1, maxLength: 6 }),
  chunkSizes: fc.array(
    fc.oneof(
      { weight: 4, arbitrary: fc.integer({ min: 1, max: 40 }) },
      { weight: 1, arbitrary: fc.integer({ min: 41, max: 128 }) },
    ),
    { minLength: 1, maxLength: 6 },
  ),
  mutateReturned: fc.boolean(),
});

oracleProperty({
  id: "serve-sim.len-prefix-decoder",
  owns: ["src/serveSim.ts#LenPrefixDecoder.push"],
  law: {
    statement:
      "For every byte stream and arbitrary chunk split, LenPrefixDecoder emits the exact frame sequence parsed from the concatenated stream, accepts zero-length frames, preserves partial pending bytes, fails closed on any length > maxFrameBytes while keeping earlier frames and rejecting subsequent pushes, and returns isolated copies unaffected by later pushes or caller mutation.",
    authority: "packages/devicefarm-contracts/src/serveSim.ts LenPrefixDecoder wire contract",
    limits:
      "Uses small caps (8..64 bytes) so oversized headers and buffer growth trigger deterministically.",
  },
  histories: {
    arbitrary: decoderHistoryArb,
    runs: 80,
    fixedSeeds: [42, 1337],
    bases: 3,
    states: [
      "single-frame",
      "multi-frame-in-one-chunk",
      "split-header",
      "split-payload",
      "zero-length-frame",
      "oversized-rejected",
      "copy-isolation",
    ],
    constructed: [
      {
        name: "single-frame-with-trailing-partial",
        enters: ["single-frame"],
        build: (): DecoderHistory => ({
          maxFrameBytes: 64,
          segments: [
            { kind: "valid", payload: [10, 20, 30] },
            { kind: "truncated", declaredLen: 10, partialBytes: [1, 2] },
          ],
          chunkSizes: [64],
          mutateReturned: false,
        }),
      },
      {
        name: "multi-frame-with-zero-length-in-one-chunk",
        enters: ["multi-frame-in-one-chunk", "zero-length-frame"],
        build: (): DecoderHistory => ({
          maxFrameBytes: 64,
          segments: [
            { kind: "valid", payload: [] },
            { kind: "valid", payload: [1, 2] },
            { kind: "valid", payload: [3] },
          ],
          chunkSizes: [128],
          mutateReturned: false,
        }),
      },
      {
        name: "split-header-and-payload-copy-isolation",
        enters: ["split-header", "split-payload", "copy-isolation"],
        build: (): DecoderHistory => ({
          maxFrameBytes: 64,
          segments: [
            { kind: "valid", payload: [1, 2, 3, 4, 5] },
            { kind: "valid", payload: [6, 7, 8, 9] },
          ],
          chunkSizes: [2, 4, 3, 3, 5],
          mutateReturned: true,
        }),
      },
      {
        name: "oversized-after-valid-and-zero-length",
        enters: [
          "split-header",
          "zero-length-frame",
          "multi-frame-in-one-chunk",
          "oversized-rejected",
        ],
        build: (): DecoderHistory => ({
          maxFrameBytes: 16,
          segments: [
            { kind: "valid", payload: [] },
            { kind: "valid", payload: [9, 8] },
            { kind: "oversized", extraAboveCap: 1, trailing: [1, 2, 3] },
          ],
          chunkSizes: [3, 100],
          mutateReturned: false,
        }),
      },
    ],
  },
  model: (history) => runLenPrefixReferenceModel(history),
  reached: (_history, _trace, expected) => expected.reached,
  driver: (history, observe) => {
    try {
      const wire = buildDecoderWire(history);
      const ranges = buildChunkRanges(wire.length, history.chunkSizes);
      const decoder = new LenPrefixDecoder(history.maxFrameBytes);
      const frames: Array<string> = [];
      let keptFirstRef: Uint8Array | undefined;
      let keptFirstHex: string | undefined;

      for (const [start, end] of ranges) {
        const chunkCopy = wire.slice(start, end);
        const emitted = decoder.push(chunkCopy);
        // Corrupt the caller's input buffer after push to prove the decoder copied it.
        if (history.mutateReturned) chunkCopy.fill(0xcc);
        for (const frame of emitted) {
          const hex = toHex(frame);
          frames.push(hex);
          if (keptFirstRef === undefined) {
            keptFirstRef = frame;
            keptFirstHex = hex;
          } else if (history.mutateReturned) {
            frame.fill(0xee);
          }
        }
      }

      const returnedStable =
        keptFirstRef === undefined || keptFirstHex === undefined
          ? true
          : toHex(keptFirstRef) === keptFirstHex;
      const overflowed = decoder.overflowed;
      const pending = decoder.pending;
      let postOverflowEmpty = true;
      if (overflowed) {
        const afterOverflow = decoder.push(encodeLenPrefixed(Uint8Array.of(0xab)));
        postOverflowEmpty =
          afterOverflow.length === 0 && decoder.overflowed && decoder.pending === 0;
      }

      observe("decoder", {
        frames,
        overflowed,
        pending,
        postOverflowEmpty,
        returnedStable,
      } satisfies DecoderObservation);
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_history, observations, { expected }) => {
    const errorObs = observations.find((obs) => obs.checkpoint === "error");
    if (errorObs !== undefined) {
      return violation("error", `LenPrefixDecoder threw: ${String(errorObs.value)}`, "no-throw");
    }
    const actual = observations.find((obs) => obs.checkpoint === "decoder")?.value as
      | DecoderObservation
      | undefined;
    return (
      differs("decoder", "decoded-frames", actual?.frames, expected.frames) ??
      differs("decoder", "overflowed-state", actual?.overflowed, expected.overflowed) ??
      differs("decoder", "pending-bytes", actual?.pending, expected.pending) ??
      differs(
        "decoder",
        "post-overflow-closed",
        actual?.postOverflowEmpty,
        expected.postOverflowEmpty,
      ) ??
      differs("decoder", "copy-isolation", actual?.returnedStable, expected.returnedStable) ??
      pass
    );
  },
  calibrations: [
    {
      name: "rejects-corrupted-frame-bytes",
      law: "decoded-frames",
      history: { constructed: "split-header-and-payload-copy-isolation" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "decoder") return obs;
          const val = obs.value as DecoderObservation;
          return { ...obs, value: { ...val, frames: ["deadbeef", ...val.frames.slice(1)] } };
        }),
    },
    {
      name: "rejects-missed-overflow-flag",
      law: "overflowed-state",
      history: { constructed: "oversized-after-valid-and-zero-length" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "decoder"
            ? { ...obs, value: { ...(obs.value as DecoderObservation), overflowed: false } }
            : obs,
        ),
    },
    {
      name: "rejects-wrong-pending-count",
      law: "pending-bytes",
      history: { constructed: "single-frame-with-trailing-partial" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "decoder"
            ? { ...obs, value: { ...(obs.value as DecoderObservation), pending: 0 } }
            : obs,
        ),
    },
  ],
});

type FieldValue =
  | { readonly kind: "omit" }
  | { readonly kind: "num"; readonly value: number }
  | { readonly kind: "inf"; readonly sign: 1 | -1 }
  | { readonly kind: "str"; readonly value: string }
  | { readonly kind: "null" }
  | { readonly kind: "bool"; readonly value: boolean };

type InputCase =
  | {
      readonly case: "touch";
      readonly phase: string;
      readonly x: FieldValue;
      readonly y: FieldValue;
      readonly extra: boolean;
    }
  | {
      readonly case: "button";
      readonly hasButton: boolean;
      readonly buttonVal: string | number | null;
      readonly hasType: boolean;
      readonly typeVal: string | number | null;
    }
  | {
      readonly case: "key";
      readonly direction: string;
      readonly usage: FieldValue;
    }
  | {
      readonly case: "orientation";
      readonly orientation: string;
    }
  | {
      readonly case: "scroll";
      readonly x: FieldValue;
      readonly y: FieldValue;
      readonly dx: FieldValue;
      readonly dy: FieldValue;
    }
  | {
      readonly case: "boundary-64kib";
      readonly oversizeBy: 0 | 1;
    }
  | {
      readonly case: "invalid-utf8";
      readonly tag: number;
      readonly badBytes: ReadonlyArray<number>;
    }
  | {
      readonly case: "malformed-json";
      readonly tag: number;
      readonly rawText: string;
    }
  | {
      readonly case: "empty";
    }
  | {
      readonly case: "unknown-tag";
      readonly tag: number;
    };

const VALID_TOUCH_PHASES = new Set(["begin", "move", "end"]);
const VALID_BUTTONS = new Set(["home", "app_switcher", "lock", "back"]);
const VALID_KEY_DIRS = new Set(["down", "up"]);
const VALID_ORIENTATIONS = new Set([
  "portrait",
  "portrait_upside_down",
  "landscape_left",
  "landscape_right",
]);

function encodeFieldJson(field: FieldValue): string | undefined {
  switch (field.kind) {
    case "omit":
      return undefined;
    case "num":
      return JSON.stringify(field.value);
    case "inf":
      return field.sign > 0 ? "1e400" : "-1e400";
    case "str":
      return JSON.stringify(field.value);
    case "null":
      return "null";
    case "bool":
      return field.value ? "true" : "false";
  }
}

function buildJsonObject(entries: ReadonlyArray<readonly [string, string | undefined]>): string {
  const parts: Array<string> = [];
  for (const [key, encoded] of entries) {
    if (encoded !== undefined) {
      parts.push(`${JSON.stringify(key)}:${encoded}`);
    }
  }
  return `{${parts.join(",")}}`;
}

function buildInputBytes(input: InputCase): Uint8Array {
  switch (input.case) {
    case "touch": {
      const json = buildJsonObject([
        ["type", JSON.stringify(input.phase)],
        ["x", encodeFieldJson(input.x)],
        ["y", encodeFieldJson(input.y)],
        ["extra", input.extra ? '"ignored"' : undefined],
      ]);
      return concatBytes([Uint8Array.of(InputTag.touch), utf8Encoder.encode(json)]);
    }
    case "button": {
      const json = buildJsonObject([
        ["button", input.hasButton ? JSON.stringify(input.buttonVal) : undefined],
        ["type", input.hasType ? JSON.stringify(input.typeVal) : undefined],
      ]);
      return concatBytes([Uint8Array.of(InputTag.button), utf8Encoder.encode(json)]);
    }
    case "key": {
      const json = buildJsonObject([
        ["type", JSON.stringify(input.direction)],
        ["usage", encodeFieldJson(input.usage)],
      ]);
      return concatBytes([Uint8Array.of(InputTag.key), utf8Encoder.encode(json)]);
    }
    case "orientation": {
      const json = buildJsonObject([["orientation", JSON.stringify(input.orientation)]]);
      return concatBytes([Uint8Array.of(InputTag.orientation), utf8Encoder.encode(json)]);
    }
    case "scroll": {
      const json = buildJsonObject([
        ["x", encodeFieldJson(input.x)],
        ["y", encodeFieldJson(input.y)],
        ["dx", encodeFieldJson(input.dx)],
        ["dy", encodeFieldJson(input.dy)],
      ]);
      return concatBytes([Uint8Array.of(InputTag.scroll), utf8Encoder.encode(json)]);
    }
    case "boundary-64kib": {
      const prefix = '{"x":0.25,"y":0.75,"dx":1,"dy":-2,"pad":"';
      const suffix = '"}';
      const total = MAX_INPUT_FRAME_BYTES + input.oversizeBy;
      const padLen = total - 1 - prefix.length - suffix.length;
      const json = `${prefix}${"p".repeat(padLen)}${suffix}`;
      return concatBytes([Uint8Array.of(InputTag.scroll), utf8Encoder.encode(json)]);
    }
    case "invalid-utf8":
      return Uint8Array.from([input.tag, ...input.badBytes]);
    case "malformed-json":
      return concatBytes([Uint8Array.of(input.tag), utf8Encoder.encode(input.rawText)]);
    case "empty":
      return new Uint8Array(0);
    case "unknown-tag":
      return concatBytes([Uint8Array.of(input.tag), utf8Encoder.encode('{"button":"home"}')]);
  }
}

const isUnitCoord = (
  field: FieldValue,
): field is { readonly kind: "num"; readonly value: number } =>
  field.kind === "num" && Number.isFinite(field.value) && field.value >= 0 && field.value <= 1;

const resolveScrollField = (
  field: FieldValue,
  fallback: number,
  unitOnly: boolean,
): number | undefined => {
  if (field.kind === "inf") return undefined;
  if (field.kind === "num") {
    if (!Number.isFinite(field.value)) return undefined;
    if (unitOnly && (field.value < 0 || field.value > 1)) return undefined;
    return field.value;
  }
  return fallback;
};

function runParseInputReferenceModel(input: InputCase): {
  readonly expected: InputFrame | null;
  readonly reached: ReadonlySet<string>;
} {
  const reached = new Set<string>();
  let expected: InputFrame | null = null;

  switch (input.case) {
    case "touch": {
      if (VALID_TOUCH_PHASES.has(input.phase) && isUnitCoord(input.x) && isUnitCoord(input.y)) {
        expected = {
          tag: InputTag.touch,
          body: {
            type: input.phase as "begin" | "move" | "end",
            x: input.x.value,
            y: input.y.value,
          },
        };
        reached.add("touch-valid");
      } else {
        reached.add("invalid-payload-rejected");
      }
      break;
    }
    case "button": {
      const candidate = input.hasButton
        ? input.buttonVal
        : input.hasType
          ? input.typeVal
          : undefined;
      if (typeof candidate === "string" && VALID_BUTTONS.has(candidate)) {
        expected = {
          tag: InputTag.button,
          body: { button: candidate as "home" | "app_switcher" | "lock" | "back" },
        };
        if (!input.hasButton && input.hasType) {
          reached.add("button-type-fallback");
        }
      } else {
        if (
          input.hasButton &&
          input.hasType &&
          typeof input.typeVal === "string" &&
          VALID_BUTTONS.has(input.typeVal)
        ) {
          reached.add("button-key-precedence-rejected");
        }
        reached.add("invalid-payload-rejected");
      }
      break;
    }
    case "key": {
      const validUsage =
        input.usage.kind === "num" &&
        Number.isInteger(input.usage.value) &&
        input.usage.value >= 0 &&
        input.usage.value <= 255;
      if (VALID_KEY_DIRS.has(input.direction) && validUsage) {
        expected = {
          tag: InputTag.key,
          body: { type: input.direction as "down" | "up", usage: input.usage.value },
        };
        reached.add("key-valid");
      } else {
        reached.add("invalid-payload-rejected");
      }
      break;
    }
    case "orientation": {
      if (VALID_ORIENTATIONS.has(input.orientation)) {
        expected = {
          tag: InputTag.orientation,
          body: {
            orientation: input.orientation as
              | "portrait"
              | "portrait_upside_down"
              | "landscape_left"
              | "landscape_right",
          },
        };
        reached.add("orientation-valid");
      } else {
        reached.add("invalid-payload-rejected");
      }
      break;
    }
    case "scroll": {
      const x = resolveScrollField(input.x, 0.5, true);
      const y = resolveScrollField(input.y, 0.5, true);
      const dx = resolveScrollField(input.dx, 0, false);
      const dy = resolveScrollField(input.dy, 0, false);
      if (x !== undefined && y !== undefined && dx !== undefined && dy !== undefined) {
        expected = { tag: InputTag.scroll, body: { x, y, dx, dy } };
        const usedDefault = [input.x, input.y, input.dx, input.dy].some((f) => f.kind !== "num");
        if (usedDefault) reached.add("scroll-defaults-applied");
      } else {
        reached.add("invalid-payload-rejected");
      }
      break;
    }
    case "boundary-64kib": {
      if (input.oversizeBy === 0) {
        expected = { tag: InputTag.scroll, body: { x: 0.25, y: 0.75, dx: 1, dy: -2 } };
        reached.add("exact-64kib-accepted");
      } else {
        reached.add("over-64kib-rejected");
      }
      break;
    }
    case "invalid-utf8":
      reached.add("invalid-utf8-rejected");
      break;
    case "malformed-json":
    case "empty":
    case "unknown-tag":
      reached.add("invalid-payload-rejected");
      break;
  }

  return { expected, reached };
}

const coordFieldArb: fc.Arbitrary<FieldValue> = fc.oneof(
  fc.record({ kind: fc.constant("omit" as const) }),
  fc.record({
    kind: fc.constant("num" as const),
    value: fc.constantFrom(0, 0.25, 0.5, 1, -0.1, 1.25),
  }),
  fc.record({ kind: fc.constant("inf" as const), sign: fc.constantFrom(1 as const, -1 as const) }),
  fc.record({ kind: fc.constant("str" as const), value: fc.constantFrom("left", "0.5") }),
  fc.record({ kind: fc.constant("null" as const) }),
  fc.record({ kind: fc.constant("bool" as const), value: fc.boolean() }),
);

const deltaFieldArb: fc.Arbitrary<FieldValue> = fc.oneof(
  fc.record({ kind: fc.constant("omit" as const) }),
  fc.record({
    kind: fc.constant("num" as const),
    value: fc.constantFrom(-12.5, 0, 4, 100),
  }),
  fc.record({ kind: fc.constant("inf" as const), sign: fc.constantFrom(1 as const, -1 as const) }),
  fc.record({ kind: fc.constant("str" as const), value: fc.constant("fast") }),
  fc.record({ kind: fc.constant("null" as const) }),
);

const usageFieldArb: fc.Arbitrary<FieldValue> = fc.oneof(
  fc.record({ kind: fc.constant("omit" as const) }),
  fc.record({
    kind: fc.constant("num" as const),
    value: fc.constantFrom(0, 4, 225, 255, -1, 256, 4.5),
  }),
  fc.record({ kind: fc.constant("str" as const), value: fc.constant("4") }),
);

const inputCaseArb: fc.Arbitrary<InputCase> = fc.oneof(
  fc.record({
    case: fc.constant("touch" as const),
    phase: fc.constantFrom("begin", "move", "end", "tap", ""),
    x: coordFieldArb,
    y: coordFieldArb,
    extra: fc.boolean(),
  }),
  fc.record({
    case: fc.constant("button" as const),
    hasButton: fc.boolean(),
    buttonVal: fc.constantFrom("home", "app_switcher", "lock", "back", "power", 1, null),
    hasType: fc.boolean(),
    typeVal: fc.constantFrom("home", "app_switcher", "lock", "back", "invalid", null),
  }),
  fc.record({
    case: fc.constant("key" as const),
    direction: fc.constantFrom("down", "up", "press"),
    usage: usageFieldArb,
  }),
  fc.record({
    case: fc.constant("orientation" as const),
    orientation: fc.constantFrom(
      "portrait",
      "portrait_upside_down",
      "landscape_left",
      "landscape_right",
      "sideways",
    ),
  }),
  fc.record({
    case: fc.constant("scroll" as const),
    x: coordFieldArb,
    y: coordFieldArb,
    dx: deltaFieldArb,
    dy: deltaFieldArb,
  }),
  fc.record({
    case: fc.constant("boundary-64kib" as const),
    oversizeBy: fc.constantFrom(0 as const, 1 as const),
  }),
  fc.record({
    case: fc.constant("invalid-utf8" as const),
    tag: fc.constantFrom(InputTag.touch, InputTag.scroll, InputTag.button),
    badBytes: fc.oneof(
      fc.tuple(fc.constant(0xff), fc.constant(0xfe)),
      fc.tuple(fc.constant(0xc0), fc.constant(0xaf)),
      fc.tuple(fc.constant(0xed), fc.constant(0xa0), fc.constant(0x80)),
    ),
  }),
  fc.record({
    case: fc.constant("malformed-json" as const),
    tag: fc.constantFrom(InputTag.touch, InputTag.scroll),
    rawText: fc.constantFrom("{", "null", "[]", "42", '"str"', ""),
  }),
  fc.record({ case: fc.constant("empty" as const) }),
  fc.record({
    case: fc.constant("unknown-tag" as const),
    tag: fc.constantFrom(0x00, 0x05, 0x82, 0xff),
  }),
);

oracleProperty({
  id: "serve-sim.parse-input-frame",
  owns: ["src/serveSim.ts#parseInputFrame"],
  law: {
    statement:
      "For every client input byte frame, parseInputFrame never throws, accepts frames up to exactly 64 KiB and rejects frames above 64 KiB, rejects invalid UTF-8 and non-object JSON, enforces button-over-type precedence, fills missing or non-numeric scroll fields with defaults (x=0.5, y=0.5, dx=0, dy=0), and validates every tag's coordinate/usage/enum domain identically to the reference model.",
    authority: "packages/devicefarm-contracts/src/serveSim.ts parseInputFrame contract",
    limits:
      "Covers all 5 serve-sim InputTag variants, 64 KiB boundary, invalid UTF-8, and JSON edge cases.",
  },
  histories: {
    arbitrary: inputCaseArb,
    runs: 80,
    fixedSeeds: [42, 1337],
    bases: 3,
    states: [
      "touch-valid",
      "button-type-fallback",
      "button-key-precedence-rejected",
      "key-valid",
      "orientation-valid",
      "scroll-defaults-applied",
      "exact-64kib-accepted",
      "over-64kib-rejected",
      "invalid-utf8-rejected",
      "invalid-payload-rejected",
    ],
    constructed: [
      {
        name: "valid-touch-with-extra-key",
        enters: ["touch-valid"],
        build: (): InputCase => ({
          case: "touch",
          phase: "move",
          x: { kind: "num", value: 0.25 },
          y: { kind: "num", value: 1 },
          extra: true,
        }),
      },
      {
        name: "button-type-fallback-accepted",
        enters: ["button-type-fallback"],
        build: (): InputCase => ({
          case: "button",
          hasButton: false,
          buttonVal: null,
          hasType: true,
          typeVal: "home",
        }),
      },
      {
        name: "button-key-precedence-overrides-valid-type",
        enters: ["button-key-precedence-rejected", "invalid-payload-rejected"],
        build: (): InputCase => ({
          case: "button",
          hasButton: true,
          buttonVal: null,
          hasType: true,
          typeVal: "home",
        }),
      },
      {
        name: "valid-key-and-orientation",
        enters: ["key-valid"],
        build: (): InputCase => ({
          case: "key",
          direction: "down",
          usage: { kind: "num", value: 225 },
        }),
      },
      {
        name: "valid-orientation",
        enters: ["orientation-valid"],
        build: (): InputCase => ({
          case: "orientation",
          orientation: "landscape_left",
        }),
      },
      {
        name: "scroll-defaults-for-missing-and-non-numeric",
        enters: ["scroll-defaults-applied"],
        build: (): InputCase => ({
          case: "scroll",
          x: { kind: "str", value: "left" },
          y: { kind: "omit" },
          dx: { kind: "null" },
          dy: { kind: "num", value: 4 },
        }),
      },
      {
        name: "exact-64kib-frame-accepted",
        enters: ["exact-64kib-accepted"],
        build: (): InputCase => ({
          case: "boundary-64kib",
          oversizeBy: 0,
        }),
      },
      {
        name: "over-64kib-frame-rejected",
        enters: ["over-64kib-rejected"],
        build: (): InputCase => ({
          case: "boundary-64kib",
          oversizeBy: 1,
        }),
      },
      {
        name: "invalid-utf8-frame-rejected",
        enters: ["invalid-utf8-rejected"],
        build: (): InputCase => ({
          case: "invalid-utf8",
          tag: InputTag.touch,
          badBytes: [0xff, 0xfe],
        }),
      },
    ],
  },
  model: (history) => runParseInputReferenceModel(history),
  reached: (_history, _trace, expected) => expected.reached,
  driver: (history, observe) => {
    try {
      const bytes = buildInputBytes(history);
      const parsed = parseInputFrame(bytes);
      observe("parsed", parsed ?? null);
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_history, observations, { expected }) => {
    const errorObs = observations.find((obs) => obs.checkpoint === "error");
    if (errorObs !== undefined) {
      return violation("error", `parseInputFrame threw: ${String(errorObs.value)}`, "no-throw");
    }
    const actual = observations.find((obs) => obs.checkpoint === "parsed")?.value;
    return differs("parsed", "parsed-frame", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-over-64kib-acceptance",
      law: "parsed-frame",
      history: { constructed: "over-64kib-frame-rejected" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "parsed"
            ? { ...obs, value: { tag: InputTag.scroll, body: { x: 0.25, y: 0.75, dx: 1, dy: -2 } } }
            : obs,
        ),
    },
    {
      name: "rejects-wrong-scroll-defaults",
      law: "parsed-frame",
      history: { constructed: "scroll-defaults-for-missing-and-non-numeric" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "parsed"
            ? { ...obs, value: { tag: InputTag.scroll, body: { x: 0, y: 0.5, dx: 0, dy: 4 } } }
            : obs,
        ),
    },
    {
      name: "rejects-button-precedence-bypass",
      law: "parsed-frame",
      history: { constructed: "button-key-precedence-overrides-valid-type" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "parsed"
            ? { ...obs, value: { tag: InputTag.button, body: { button: "home" } } }
            : obs,
        ),
    },
  ],
});
