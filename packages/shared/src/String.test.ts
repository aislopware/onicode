import { describe, expect, it, vi } from "vite-plus/test";

import { graphemeCeil, graphemeFloor, truncate, wordCutEnd, wordCutStart } from "./String.ts";

describe("truncate", () => {
  it("counts code points and keeps characters whole", () => {
    expect(truncate("👍👍👍", 5)).toBe("👍👍👍");
    expect(truncate("👍👍👍👍", 3)).toBe("👍👍👍...");
    expect(truncate("👍🏽".repeat(3), 3)).toBe("👍🏽...");
  });

  it("drops whitespace at the cut before the ellipsis", () => {
    expect(truncate("hello world", 6)).toBe("hello...");
  });

  it("keeps marks, skin tones and ZWJ emoji whole without Intl.Segmenter, as on Hermes", async () => {
    vi.stubGlobal("Intl", { ...Intl, Segmenter: undefined });
    vi.resetModules();
    try {
      const {
        graphemeCeil: hermesCeil,
        graphemeFloor: hermesFloor,
        truncate: hermesTruncate,
      } = await import("./String.ts");
      expect(hermesTruncate("cafe\u0301!", 4)).toBe("caf...");
      expect(hermesTruncate("नमस्ते", 3)).toBe("नम...");
      expect(hermesTruncate("नमस्ते", 4)).toBe("नम...");
      expect(hermesTruncate("Go क्ष्मा notes", 7)).toBe("Go...");
      expect(hermesTruncate("Go ক্ষমা notes", 5)).toBe("Go...");
      expect(hermesTruncate("Go क्षमा notes", 6)).toBe("Go क्ष...");
      expect(hermesTruncate("Go क्\u200dष notes", 5)).toBe("Go...");
      expect(hermesTruncate("Go क्\u200dष notes", 6)).toBe("Go...");
      expect(hermesTruncate("Go क्\u200cष notes", 6)).toBe("Go क्\u200c...");
      expect(hermesTruncate("บ้านที่", 6)).toBe("บ้าน...");
      expect(hermesTruncate("Go \u0e01\u0e33 notes", 4)).toBe("Go...");
      expect(hermesTruncate("Go \u0e81\u0eb3 notes", 4)).toBe("Go...");
      expect(hermesTruncate("Go \u0e01\u0e33 notes", 5)).toBe("Go \u0e01\u0e33...");
      expect(hermesTruncate("👍🏽".repeat(3), 3)).toBe("👍🏽...");
      expect(hermesTruncate("👩\u200d👩\u200d👦!", 3)).toBe("...");
      expect(hermesTruncate("Trip 🇯🇵🇰🇷 plans", 6)).toBe("Trip...");
      expect(hermesTruncate("Trip 🇯🇵🇰🇷 plans", 7)).toBe("Trip 🇯🇵...");
      const england = "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}";
      expect(hermesTruncate(`Go ${england}!`, 5)).toBe("Go...");
      expect(hermesCeil(`${england}!`, 4)).toBe(14);
      expect(hermesCeil("cafe\u0301!", 4)).toBe(5);
      expect(hermesCeil("e\u0301e\u0301", 2)).toBe(2);
      expect(hermesCeil("😀x", 1)).toBe(2);
      expect(hermesCeil("👍🏽!", 2)).toBe(4);
      expect(hermesCeil("👩\u200d👦!", 3)).toBe(5);
      expect(hermesCeil("aကာb", 2)).toBe(3);
      // UAX #29 GB3: CR + LF stays whole on Hermes too.
      expect([hermesFloor("a\r\nb", 2), hermesCeil("a\r\nb", 2)]).toEqual([1, 3]);
      // Flag followed by combining mark stays whole from both the mark and inside the flag.
      expect([hermesFloor("x🇻🇳\u0301", 5), hermesCeil("x🇻🇳\u0301", 5)]).toEqual([1, 6]);
      expect([hermesFloor("x🇻🇳\u0301", 3), hermesCeil("x🇻🇳\u0301", 3)]).toEqual([1, 6]);
      expect([hermesFloor("x🇻🇳\u0301", 2), hermesCeil("x🇻🇳\u0301", 2)]).toEqual([1, 6]);
      expect([hermesFloor("x🇻🇳\u0301", 1), hermesCeil("x🇻🇳\u0301", 1)]).toEqual([1, 1]);
      // UAX #29 GB4 & GB5: marks do not merge across control/CR/LF, nor does ZWJ join LF.
      expect([hermesFloor("a\n\u0301", 2), hermesCeil("a\n\u0301", 2)]).toEqual([2, 2]);
      expect([hermesFloor("a\r\n\u0301", 2), hermesCeil("a\r\n\u0301", 2)]).toEqual([1, 3]);
      expect([hermesFloor("a\r\n\u0301", 3), hermesCeil("a\r\n\u0301", 3)]).toEqual([3, 3]);
      expect([hermesFloor("a\u200d\nb", 2), hermesCeil("a\u200d\nb", 2)]).toEqual([2, 2]);
      // UAX #29 GB11: ZWJ does not join a following regional indicator, keeping flags whole and idempotent.
      expect([hermesFloor("a\u200d🇻🇳", 2), hermesCeil("a\u200d🇻🇳", 2)]).toEqual([2, 2]);
      expect([hermesFloor("a\u200d🇻🇳", 4), hermesCeil("a\u200d🇻🇳", 4)]).toEqual([2, 6]);
      expect([hermesFloor("👩\u200d🇻🇳", 3), hermesCeil("👩\u200d🇻🇳", 3)]).toEqual([3, 3]);
      expect([hermesFloor("👩\u200d🇻🇳", 5), hermesCeil("👩\u200d🇻🇳", 5)]).toEqual([3, 7]);
      expect([hermesFloor("🇻\u200d🇳", 3), hermesCeil("🇻\u200d🇳", 3)]).toEqual([3, 3]);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});

describe("wordCutEnd", () => {
  it("cuts at the last space unless that drops more than half", () => {
    expect(wordCutEnd("one two three four", 10)).toBe(7);
    // An early space, as in `**结论：** ` before text with no spaces, is not a word end.
    const said = `**结论：** ${"这个问题出现在解析器中。".repeat(5)}`;
    expect(wordCutEnd(said, 20)).toBe(20);
    expect(wordCutEnd("😀".repeat(10), 9)).toBe(8);
    expect(wordCutEnd("hello world ok", 14)).toBe(14);
    expect(wordCutEnd("hi", 10)).toBe(2);
    expect(wordCutEnd(`hello world   ${"x".repeat(20)}`, 13)).toBe(11);
    expect(wordCutEnd(`first line\n${"y".repeat(20)}`, 14)).toBe(10);
    expect(wordCutEnd("hi 😀x", 4)).toBe(2);
    // Whole characters: a mark, a flag, a skin tone and a ZWJ family stay with what they join.
    expect(wordCutEnd("e\u0301".repeat(10), 9)).toBe(8);
    expect(wordCutEnd("🇻🇳".repeat(5), 6)).toBe(4);
    expect(wordCutEnd("👍🏽".repeat(5), 10)).toBe(8);
    expect(wordCutEnd("👩‍👩‍👧".repeat(3), 12)).toBe(8);
  });
});

describe("wordCutStart", () => {
  it("starts after the first space unless that drops more than half", () => {
    expect(wordCutStart("one two three four", 10)).toBe(8);
    // Starting after "three" would keep only 4 of 9.
    expect(wordCutStart("one two three four", 9)).toBe(9);
    expect(wordCutStart("more   hello world", 12)).toBe(7);
    expect(wordCutStart("x😀 hi", 4)).toBe(4);
    const text = `${"这个问题出现在解析器中。".repeat(5)} 末尾`;
    expect(wordCutStart(text, 20)).toBe(text.length - 20);
    expect(wordCutStart("😀".repeat(10), 9)).toBe(12);
    expect(wordCutStart("e\u0301".repeat(10), 9)).toBe(12);
    expect(wordCutStart("🇻🇳".repeat(5), 6)).toBe(16);
  });
});

describe("graphemeFloor and graphemeCeil", () => {
  it("move a cut out of the character it falls inside", () => {
    expect([graphemeFloor("a\r\nb", 2), graphemeCeil("a\r\nb", 2)]).toEqual([1, 3]);
    expect([graphemeFloor("ab", 1), graphemeCeil("ab", 1)]).toEqual([1, 1]);
    expect([graphemeFloor("ab", 5), graphemeCeil("ab", -1)]).toEqual([2, 0]);
    // Flags far into a run still pair from the run's start.
    const flags = `x${"🇻🇳".repeat(40)}`;
    expect([graphemeFloor(flags, 143), graphemeCeil(flags, 143)]).toEqual([141, 145]);
    expect([graphemeFloor(flags, 141), graphemeCeil(flags, 141)]).toEqual([141, 141]);
    // Characters longer than the segmenting window, across either of its edges.
    const tones = `👍${"🏽".repeat(40)}`;
    expect([graphemeFloor(tones, 80), graphemeCeil(tones, 3)]).toEqual([0, tones.length]);
    const family = `👩${"\u200d👩".repeat(30)}`;
    expect([graphemeFloor(family, 69), graphemeCeil(family, 69)]).toEqual([0, family.length]);
    // Spacing marks that UAX #29 puts in their own cluster (e.g. Myanmar tall AA U+102B) stay with their base.
    expect([graphemeFloor("a\u1000\u102Bb", 2), graphemeCeil("a\u1000\u102Bb", 2)]).toEqual([1, 3]);
    expect([graphemeFloor("a\u1000\u102Bb", 1), graphemeCeil("a\u1000\u102Bb", 1)]).toEqual([1, 1]);
    // Katakana with a combining voice mark (U+3099 < U+30A0) stays whole.
    expect([graphemeFloor("カ\u3099", 1), graphemeCeil("カ\u3099", 1)]).toEqual([0, 2]);
    // Long trailing spacing/combining-mark runs do not scan past the cut index.
    const longSpacingMarks = `a\u1000${"\u102B".repeat(100_000)}`;
    expect(graphemeFloor(longSpacingMarks, 200)).toBe(1);
    expect(graphemeFloor(`a${"\u0301".repeat(100_000)}`, 200)).toBe(0);
    const segmentSpy = vi.spyOn(Intl.Segmenter.prototype, "segment");
    try {
      expect(graphemeCeil(longSpacingMarks, 1)).toBe(1);
      expect(segmentSpy.mock.calls.length).toBeLessThanOrEqual(2);
      segmentSpy.mockClear();
      expect(graphemeCeil(longSpacingMarks, 200)).toBe(longSpacingMarks.length);
      expect(segmentSpy.mock.calls.length).toBeLessThanOrEqual(4);
    } finally {
      segmentSpy.mockRestore();
    }
    // UAX #29 GB4: marks do not merge across control, CR, or LF boundaries.
    expect([graphemeFloor("a\n\u0301", 2), graphemeCeil("a\n\u0301", 2)]).toEqual([2, 2]);
    expect([graphemeFloor("a\n\u102B", 2), graphemeCeil("a\n\u102B", 2)]).toEqual([2, 2]);
    expect([graphemeFloor("a\n\u102B\u102B", 3), graphemeCeil("a\n\u102B\u102B", 3)]).toEqual([
      2, 4,
    ]);
    expect([graphemeFloor("a\r\n\u0301", 2), graphemeCeil("a\r\n\u0301", 2)]).toEqual([1, 3]);
    expect([graphemeFloor("a\r\n\u0301", 3), graphemeCeil("a\r\n\u0301", 3)]).toEqual([3, 3]);
    expect([graphemeFloor("a\u2028\u0301", 2), graphemeCeil("a\u2028\u0301", 2)]).toEqual([2, 2]);
    expect([graphemeFloor("a\0\u0301", 2), graphemeCeil("a\0\u0301", 2)]).toEqual([2, 2]);
  });
});
