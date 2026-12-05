// Seeded fuzz of the locator text rules against an independent reference model.
// Runs fast on PRs; scale via `FUZZ_ITERATIONS=10000` (and optional `FUZZ_SEED`) on nightly.
import {
  mutateString,
  readFuzzConfig,
  runFuzzSync,
  type FuzzRng,
} from "@onicode/shared/testing/fuzz";
import { describe, expect, it } from "vite-plus/test";

import {
  createAttributeMatcher,
  createNameMatcher,
  createTextMatcher,
  elementTextOf,
  normalizeWhiteSpace,
} from "./text.ts";

// ECMAScript WhiteSpace and LineTerminator code points: what `\s` and `trim` both use.
const WHITESPACE = new Set([
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005,
  0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff,
]);
const DROPPED = new Set([0x200b, 0x00ad]);

const referenceNormalize = (text: string): string => {
  const words: Array<string> = [];
  let word = "";
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (DROPPED.has(code)) continue;
    if (WHITESPACE.has(code)) {
      if (word !== "") words.push(word);
      word = "";
    } else word += char;
  }
  if (word !== "") words.push(word);
  return words.join(" ");
};

const TOKENS = [
  " ",
  "  ",
  "\t",
  "\n",
  "\r\n",
  " ",
  " ",
  "　",
  "﻿",
  "​",
  "­",
  "Save",
  "SAVE",
  "save",
  "ß",
  "SS",
  "İ",
  "ı",
  "Σ",
  "ς",
  "😀",
  "\uD83D",
  "x",
];

const corpus = ["", " Save  changes ", "Saved!", "​Save­", "a b", "ÉCOLE école"];

const randomText = (rng: FuzzRng) => {
  let text = rng.pick(corpus);
  const rounds = rng.range(0, 3);
  for (let round = 0; round < rounds; round++) text = mutateString(text, rng, TOKENS, 64);
  return text;
};

describe("locator text rules", () => {
  it("normalise whitespace and fold case as the reference model does", () => {
    runFuzzSync("locator-text", readFuzzConfig(), (rng) => {
      const text = randomText(rng);
      const wanted = randomText(rng);
      const normalizedText = referenceNormalize(text);
      const normalizedWanted = referenceNormalize(wanted);
      expect(normalizeWhiteSpace(text)).toBe(normalizedText);

      const element = elementTextOf(text);
      expect(createTextMatcher({ s: wanted }, false).matches(element)).toBe(
        normalizedText.toLowerCase().includes(normalizedWanted.toLowerCase()),
      );
      expect(createTextMatcher({ s: wanted }, true).matches(element)).toBe(
        normalizedText === normalizedWanted,
      );
      expect(createNameMatcher({ s: wanted }, false)(normalizedText)).toBe(
        normalizedText.toUpperCase().includes(normalizedWanted.toUpperCase()),
      );
      expect(createNameMatcher({ s: wanted }, true)(normalizedText)).toBe(
        normalizedText === normalizedWanted,
      );
      expect(createAttributeMatcher({ s: wanted }, false)(text)).toBe(
        text.toLowerCase().includes(wanted.toLowerCase()),
      );
      expect(createAttributeMatcher({ s: wanted }, true)(text)).toBe(text === wanted);
    });
  });

  it("test regexes from the start every time, on the raw text", () => {
    const matcher = createTextMatcher({ re: "save", flags: "gi" }, false);
    const element = elementTextOf("  Save\n");
    expect(matcher.matches(element)).toBe(true);
    expect(matcher.matches(element)).toBe(true);
    expect(createTextMatcher({ re: "^Save$", flags: "" }, false).matches(element)).toBe(false);
  });
});
