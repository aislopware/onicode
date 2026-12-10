// Differential oracle for `packages/shared/src/String.ts` grapheme and truncation utilities.
// Judges fast-path and windowed segmentation against full-string Intl.Segmenter + UAX #29 mark rules.
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import fc from "fast-check";

import {
  graphemeCeil,
  graphemeFloor,
  trimCutPrefix,
  truncate,
  wordCutEnd,
  wordCutStart,
} from "./String.ts";

const SURROGATE_MIN = String.fromCharCode(0xd800, 0xdc00);
const SURROGATE_MAX = String.fromCharCode(0xdbff, 0xdfff);
const RI_MIN = String.fromCodePoint(0x1f1e6);
const RI_MAX = String.fromCodePoint(0x1f1ff);

const UNICODE_ATOMS = [
  "a",
  " ",
  "   ",
  "\r\n",
  "\u02ff",
  "\u0300",
  "\u30a0",
  "\u30ff",
  "\u4e00",
  "\u9fff",
  "漢",
  "カ",
  "e\u0301",
  "👨‍👩‍👧‍👦",
  "👋🏽",
  "🇺🇸",
  "🇻🇳",
  `${RI_MIN}${RI_MAX}`,
  SURROGATE_MIN,
  SURROGATE_MAX,
  "กำ",
  "ກຳ",
  "क्ष",
  "\u1000\u102b",
  "\u1100\u1161\u11a8",
  "\u1a20\u1a60\u1a21",
  "\u0600",
  "\u{110BD}",
  "\u0007",
  "\u200d",
  "مَرْحَبًا",
  "x".repeat(40),
] as const;

type UnicodeAtom = (typeof UNICODE_ATOMS)[number];

const TRIM_NEXT_ATOMS = ["", "a", " ", "\u0007", "\u0600", "\u0301", "\u200d"] as const;
type TrimNextAtom = (typeof TRIM_NEXT_ATOMS)[number];

interface GraphemeHistory {
  readonly atoms: ReadonlyArray<UnicodeAtom>;
  readonly rawIndex: number;
  readonly maxLength: number;
  readonly wordLimit: number;
  readonly trimNext: TrimNextAtom;
}

interface GraphemePlan {
  readonly text: string;
  readonly index: number;
  readonly maxLength: number;
  readonly wordLimit: number;
  readonly trimNext: string;
}

const fullSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const UNICODE_MARK = /\p{M}/u;
const PREPEND_CHAR =
  /[\u0600-\u0605\u06DD\u070F\u0890\u0891\u08E2\u0D4E\u{110BD}\u{110CD}\u{111C2}\u{111C3}\u{113D1}\u{1193F}\u{11941}\u{11A84}-\u{11A89}\u{11D46}\u{11F02}]/u;
const CONTROL_CHAR = /^(?:[\p{Cc}\p{Zl}\p{Zp}\p{Cf}]|(?=\p{Cn})\p{Default_Ignorable_Code_Point})$/u;
const EXTENDER_CHAR = /[\p{M}\p{Grapheme_Extend}\p{Emoji_Modifier}\u0e33\u0eb3]/u;

function isReferenceBreakControl(cp: number): boolean {
  if (cp === 0x200c || cp === 0x200d || (cp >= 0xe0020 && cp <= 0xe007f)) return false;
  const ch = String.fromCodePoint(cp);
  return CONTROL_CHAR.test(ch) && !PREPEND_CHAR.test(ch) && !EXTENDER_CHAR.test(ch);
}

function referenceClusterBoundaries(text: string): Array<number> {
  const boundaries: Array<number> = [0];
  let prevLastPoint: number | undefined;
  for (const seg of fullSegmenter.segment(text)) {
    const start = seg.index;
    const end = start + seg.segment.length;
    const firstPoint = seg.segment.codePointAt(0);
    const startsWithMark =
      firstPoint !== undefined && UNICODE_MARK.test(String.fromCodePoint(firstPoint));
    const prevWasBreakControl =
      prevLastPoint !== undefined && isReferenceBreakControl(prevLastPoint);
    if (start > 0 && startsWithMark && !prevWasBreakControl) {
      boundaries[boundaries.length - 1] = end;
    } else {
      boundaries.push(end);
    }
    const segPoints = Array.from(seg.segment);
    prevLastPoint = segPoints.at(-1)?.codePointAt(0);
  }
  return boundaries;
}

function referenceFloor(text: string, index: number): number {
  if (index <= 0) return 0;
  if (index >= text.length) return text.length;
  const bounds = referenceClusterBoundaries(text);
  let best = 0;
  for (const bound of bounds) {
    if (bound <= index) best = bound;
    else break;
  }
  return best;
}

function referenceCeil(text: string, index: number): number {
  if (index <= 0) return 0;
  if (index >= text.length) return text.length;
  const bounds = referenceClusterBoundaries(text);
  for (const bound of bounds) {
    if (bound >= index) return bound;
  }
  return text.length;
}

function referenceTrimCutPrefix(prefix: string, next: string): string {
  const trimmed = prefix.trimEnd();
  const after = trimmed.length < prefix.length ? prefix.slice(trimmed.length) : next;
  const cp = after.codePointAt(0);
  if (cp === undefined || isReferenceBreakControl(cp)) {
    return trimmed;
  }
  const chars = Array.from(trimmed);
  let keep = chars.length;
  while (keep > 0 && PREPEND_CHAR.test(chars[keep - 1]!)) keep -= 1;
  if (keep === chars.length) return trimmed;
  const shortened = chars.slice(0, keep).join("");
  return referenceTrimCutPrefix(shortened, chars.slice(keep).join(""));
}

function referenceTruncate(text: string, maxLength: number): string {
  const trimmed = text.trim();
  const points = Array.from(trimmed);
  if (points.length <= maxLength) return trimmed;
  const offset = points.slice(0, Math.max(0, maxLength)).join("").length;
  const cut = referenceFloor(trimmed, offset);
  return `${referenceTrimCutPrefix(trimmed.slice(0, cut), trimmed.slice(cut))}...`;
}

function referenceWordCutEnd(text: string, limit: number): number {
  if (text.length <= limit) return text.length;
  let end = limit;
  while (end > 0 && !/\s/.test(text.charAt(end))) end -= 1;
  while (end > 0 && /\s/.test(text.charAt(end - 1))) end -= 1;
  if (end > limit / 2) return end;
  end = referenceFloor(text, limit);
  while (end > 1 && /\s/.test(text.charAt(end - 1))) end -= 1;
  return end;
}

function referenceWordCutStart(text: string, limit: number): number {
  const from = Math.max(0, text.length - limit);
  if (from === 0) return 0;
  let start = from;
  if (!/\s/.test(text.charAt(from - 1))) {
    while (start < text.length && !/\s/.test(text.charAt(start))) start += 1;
  }
  while (start < text.length && /\s/.test(text.charAt(start))) start += 1;
  if (start < from + limit / 2) return start;
  start = referenceCeil(text, from);
  while (start < text.length - 1 && /\s/.test(text.charAt(start))) start += 1;
  return start;
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

const historyArb: fc.Arbitrary<GraphemeHistory> = fc.record({
  atoms: fc.array(fc.constantFrom(...UNICODE_ATOMS), { minLength: 0, maxLength: 20 }),
  rawIndex: fc.integer({ min: -2, max: 180 }),
  maxLength: fc.integer({ min: 0, max: 24 }),
  wordLimit: fc.integer({ min: 1, max: 40 }),
  trimNext: fc.constantFrom(...TRIM_NEXT_ATOMS),
});

oracleProperty({
  id: "shared-string.grapheme-and-cut-differential",
  owns: [
    "src/String.ts#graphemeFloor",
    "src/String.ts#graphemeCeil",
    "src/String.ts#trimCutPrefix",
    "src/String.ts#truncate",
    "src/String.ts#wordCutEnd",
    "src/String.ts#wordCutStart",
  ],
  work: { ratio: 1.3 },
  law: {
    statement:
      "For every Unicode string (ASCII, CRLF, Han/Katakana fast paths, surrogate/RI boundaries, ZWJ emoji, flags, combining/spacing marks, Indic/Thai/Khmer/Myanmar/Hangul/Tai Tham clusters, Prepend characters, and >64-unit runs), graphemeFloor/graphemeCeil match full-string Intl.Segmenter + UAX #29 mark boundaries in bounded fast-path work, are idempotent, never split surrogate pairs, and trimCutPrefix/truncate/wordCutEnd/wordCutStart match the independent reference definitions.",
    authority: "packages/shared/src/String.ts and String.test.ts contract",
    limits:
      "Node runtime always provides Intl.Segmenter; Hermes fallback (segments === null) is outside Node execution. Inputs contain well-formed UTF-16.",
  },
  histories: {
    arbitrary: historyArb,
    runs: 100,
    fixedSeeds: [42, 2026],
    bases: 3,
    states: [
      "mid-cluster-cut",
      "fast-path-split",
      "crlf-pair",
      "prepend-trimmed",
      "control-keeps-prepend",
      "word-boundary-cut",
      "fallback-cluster-cut",
      "wide-window-flag",
      "surrogate-window-edge",
    ],
    constructed: [
      {
        name: "zwj-emoji-and-myanmar-mid-cluster",
        enters: ["mid-cluster-cut", "fallback-cluster-cut"],
        build: (base): GraphemeHistory => ({
          ...base,
          atoms: ["👨‍👩‍👧‍👦", "\u1000\u102b", "क्ष", "e\u0301"],
          rawIndex: 3,
          maxLength: 2,
          wordLimit: 5,
          trimNext: "a",
        }),
      },
      {
        name: "ascii-han-katakana-fast-path",
        enters: ["fast-path-split", "word-boundary-cut"],
        build: (base): GraphemeHistory => ({
          ...base,
          atoms: ["\u02ff", "\u30a0", "\u30ff", "\u4e00", "\u9fff", "   ", "a", "a", "a", "a"],
          rawIndex: 2,
          maxLength: 5,
          wordLimit: 9,
          trimNext: "a",
        }),
      },
      {
        name: "crlf-pair-stays-whole",
        enters: ["crlf-pair"],
        build: (base): GraphemeHistory => ({
          ...base,
          atoms: ["a", "漢", "カ", "\r\n", "a"],
          rawIndex: 4,
          maxLength: 5,
          wordLimit: 8,
          trimNext: "\u200d",
        }),
      },
      {
        name: "prepend-before-arabic-trimmed",
        enters: ["prepend-trimmed"],
        build: (base): GraphemeHistory => ({
          ...base,
          atoms: ["a", "   ", "\u0600", "\u{110BD}", "   "],
          rawIndex: 5,
          maxLength: 2,
          wordLimit: 6,
          trimNext: "a",
        }),
      },
      {
        name: "control-after-prepend-keeps-prepend",
        enters: ["control-keeps-prepend"],
        build: (base): GraphemeHistory => ({
          ...base,
          atoms: ["a", "\u0600", "\u{110BD}"],
          rawIndex: 2,
          maxLength: 2,
          wordLimit: 4,
          trimNext: "\u0007",
        }),
      },
      {
        name: "long-flag-run-and-surrogate-window-edges",
        enters: ["mid-cluster-cut", "wide-window-flag", "surrogate-window-edge"],
        build: (base): GraphemeHistory => ({
          ...base,
          atoms: [
            "a",
            SURROGATE_MIN,
            `${RI_MIN}${RI_MAX}`,
            "🇺🇸",
            "🇻🇳",
            "🇺🇸",
            "🇻🇳",
            "🇺🇸",
            "🇻🇳",
            "🇺🇸",
            "🇻🇳",
            "🇺🇸",
            "🇻🇳",
            "🇺🇸",
            "🇻🇳",
            "🇺🇸",
            "🇻🇳",
            "🇺🇸",
            SURROGATE_MAX,
            "x".repeat(40),
          ],
          rawIndex: 66,
          maxLength: 10,
          wordLimit: 19,
          trimNext: "\u0301",
        }),
      },
      {
        name: "word-cut-consecutive-spaces-and-start-after-space",
        enters: ["word-boundary-cut"],
        build: (base): GraphemeHistory => ({
          ...base,
          atoms: ["a", "a", "a", "a", "   ", "a", "a", " ", "a", "a", "a", "a"],
          rawIndex: 3,
          maxLength: 4,
          wordLimit: 7,
          trimNext: "",
        }),
      },
    ],
  },
  resolve: (history): GraphemePlan => ({
    text: history.atoms.join(""),
    index: history.rawIndex,
    maxLength: history.maxLength,
    wordLimit: history.wordLimit,
    trimNext: history.trimNext,
  }),
  model: (plan) => {
    const floor = referenceFloor(plan.text, plan.index);
    const ceil = referenceCeil(plan.text, plan.index);
    const trimmedCut = referenceTrimCutPrefix(plan.text, plan.trimNext);
    const truncated = referenceTruncate(plan.text, plan.maxLength);
    const cutEnd = referenceWordCutEnd(plan.text, plan.wordLimit);
    const cutStart = referenceWordCutStart(plan.text, plan.wordLimit);

    const reached = new Set<string>();
    if (plan.index > 0 && plan.index < plan.text.length) {
      if (floor < plan.index && ceil > plan.index) reached.add("mid-cluster-cut");
      if (plan.text.charCodeAt(plan.index - 1) === 13 && plan.text.charCodeAt(plan.index) === 10) {
        reached.add("crlf-pair");
      }
      if (
        floor === plan.index &&
        ceil === plan.index &&
        (plan.text.includes("漢") || plan.text.includes("カ") || plan.text.includes("\u30a0"))
      ) {
        reached.add("fast-path-split");
      }
    }
    if (
      (plan.text.includes("\u0600") || plan.text.includes("\u{110BD}")) &&
      trimmedCut.length < plan.text.trimEnd().length
    ) {
      reached.add("prepend-trimmed");
    }
    if (
      plan.trimNext === "\u0007" &&
      (plan.text.endsWith("\u0600") || plan.text.endsWith("\u{110BD}")) &&
      trimmedCut === plan.text.trimEnd()
    ) {
      reached.add("control-keeps-prepend");
    }
    if (plan.text.length > plan.wordLimit) {
      if (cutEnd < plan.wordLimit && /\s/.test(plan.text.charAt(cutEnd))) {
        reached.add("word-boundary-cut");
      } else {
        reached.add("fallback-cluster-cut");
      }
    }
    if (plan.text.includes("🇺🇸🇻🇳") && plan.text.length > 64 && floor < plan.index) {
      reached.add("wide-window-flag");
    }
    if (plan.index > 64 && plan.text.includes(SURROGATE_MIN) && plan.text.includes(SURROGATE_MAX)) {
      reached.add("surrogate-window-edge");
    }

    return { floor, ceil, trimmedCut, truncated, cutEnd, cutStart, reached };
  },
  reached: (_plan, _trace, expected) => expected.reached,
  driver: (plan, observe) => {
    try {
      const floor = graphemeFloor(plan.text, plan.index);
      const ceil = graphemeCeil(plan.text, plan.index);
      const floorAgain = graphemeFloor(plan.text, floor);
      const ceilAgain = graphemeCeil(plan.text, ceil);
      const trimmedCut = trimCutPrefix(plan.text, plan.trimNext);
      const truncated = truncate(plan.text, plan.maxLength);
      const cutEnd = wordCutEnd(plan.text, plan.wordLimit);
      const cutStart = wordCutStart(plan.text, plan.wordLimit);

      observe("result", {
        floor,
        ceil,
        floorIdempotent: floorAgain === floor,
        ceilIdempotent: ceilAgain === ceil,
        trimmedCut,
        truncated,
        cutEnd,
        cutStart,
        anyLoneSurrogate:
          hasLoneSurrogate(plan.text.slice(0, floor)) ||
          hasLoneSurrogate(plan.text.slice(ceil)) ||
          hasLoneSurrogate(trimmedCut) ||
          hasLoneSurrogate(truncated) ||
          hasLoneSurrogate(plan.text.slice(0, cutEnd)) ||
          hasLoneSurrogate(plan.text.slice(cutStart)),
      });
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_plan, observations, expected) => {
    const errorObs = observations.find((obs) => obs.checkpoint === "error");
    if (errorObs !== undefined) {
      return violation("error", `string helper threw: ${String(errorObs.value)}`, "no-throw", {
        actual: errorObs.value,
        expected: null,
      });
    }
    const actual = observations.find((obs) => obs.checkpoint === "result")?.value as
      | {
          readonly floor: number;
          readonly ceil: number;
          readonly floorIdempotent: boolean;
          readonly ceilIdempotent: boolean;
          readonly trimmedCut: string;
          readonly truncated: string;
          readonly cutEnd: number;
          readonly cutStart: number;
          readonly anyLoneSurrogate: boolean;
        }
      | undefined;

    return (
      differs("result", "grapheme-floor", actual?.floor, expected.floor) ??
      differs("result", "grapheme-ceil", actual?.ceil, expected.ceil) ??
      differs("result", "idempotence", actual?.floorIdempotent, true) ??
      differs("result", "idempotence", actual?.ceilIdempotent, true) ??
      differs("result", "no-lone-surrogate", actual?.anyLoneSurrogate, false) ??
      differs("result", "trim-cut-prefix", actual?.trimmedCut, expected.trimmedCut) ??
      differs("result", "truncate", actual?.truncated, expected.truncated) ??
      differs("result", "word-cut-end", actual?.cutEnd, expected.cutEnd) ??
      differs("result", "word-cut-start", actual?.cutStart, expected.cutStart) ??
      pass
    );
  },
  calibrations: [
    {
      name: "rejects-split-emoji-floor",
      law: "grapheme-floor",
      history: { constructed: "zwj-emoji-and-myanmar-mid-cluster" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "result"
            ? { ...obs, value: { ...(obs.value as Record<string, unknown>), floor: 3 } }
            : obs,
        ),
    },
    {
      name: "rejects-untrimmed-prepend-in-trim-cut-prefix",
      law: "trim-cut-prefix",
      history: { constructed: "prepend-before-arabic-trimmed" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "result"
            ? {
                ...obs,
                value: { ...(obs.value as Record<string, unknown>), trimmedCut: "a   \u0600" },
              }
            : obs,
        ),
    },
  ],
});
