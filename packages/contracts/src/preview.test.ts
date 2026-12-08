import { Schema } from "effect";
import { describe, expect, it, vi } from "vite-plus/test";

import { truncatePreviewTitle } from "./preview.ts";
import { PreviewAutomationHost, PreviewAutomationPressInput, PreviewAutomationStatus, PreviewAutomationUploadInput, PreviewAutomationWaitForInput } from "./previewAutomation.ts";

const decodeAutomationHost = Schema.decodeUnknownSync(PreviewAutomationHost);
const decodeAutomationStatus = Schema.decodeUnknownSync(PreviewAutomationStatus);
const decodePressInput = Schema.decodeUnknownSync(PreviewAutomationPressInput);
const decodeUploadInput = Schema.decodeUnknownSync(PreviewAutomationUploadInput);
const decodeWaitForInput = Schema.decodeUnknownSync(PreviewAutomationWaitForInput);
const encodeWaitForInput = Schema.encodeSync(PreviewAutomationWaitForInput);

describe("truncatePreviewTitle", () => {
  const flag = "\uD83C\uDDEF\uD83C\uDDF5";
  const skinTone = "\uD83D\uDC4D\uD83C\uDFFD";
  const family = "\uD83D\uDC68\u200D\uD83D\uDC69\u200D\uD83D\uDC67\u200D\uD83D\uDC66";
  const keycap = "1\uFE0F\u20E3";
  const scotland =
    "\uD83C\uDFF4\uDB40\uDC67\uDB40\uDC62\uDB40\uDC73\uDB40\uDC63\uDB40\uDC74\uDB40\uDC7F";

  const cases: ReadonlyArray<readonly [string, string]> = [
    [`${"a".repeat(510)}${flag}END`, "a".repeat(510)],
    [`${"a".repeat(508)}${flag}END`, `${"a".repeat(508)}${flag}`],
    [`${"a".repeat(510)}${skinTone}END`, "a".repeat(510)],
    [`${"a".repeat(508)}${skinTone}END`, `${"a".repeat(508)}${skinTone}`],
    [`${"a".repeat(510)}${family}END`, "a".repeat(510)],
    [`${"a".repeat(505)}${family}END`, "a".repeat(505)],
    [`${"a".repeat(501)}${family}END`, `${"a".repeat(501)}${family}`],
    [`${"a".repeat(511)}${keycap}END`, "a".repeat(511)],
    [`${"a".repeat(510)}${keycap}END`, "a".repeat(510)],
    [`${"a".repeat(509)}${keycap}END`, `${"a".repeat(509)}${keycap}`],
    [`${"a".repeat(510)}${scotland}END`, "a".repeat(510)],
    [`${"a".repeat(498)}${scotland}END`, `${"a".repeat(498)}${scotland}`],
    [`${"a".repeat(511)}e\u0301END`, "a".repeat(511)],
    [`${"a".repeat(511)}\u1000\u102BEND`, "a".repeat(511)],
    [`${"a".repeat(511)}\r\nEND`, "a".repeat(511)],
    [`${"a".repeat(508)}${flag}\u0301END`, "a".repeat(508)],
  ];

  it("keeps grapheme clusters whole across the 512-unit limit", () => {
    for (const [input, expected] of cases) {
      expect(truncatePreviewTitle(input)).toBe(expected);
    }
    expect(truncatePreviewTitle(`${"a".repeat(510)}\u1780\u17D2\u1781END`)).toBe("a".repeat(510));
  });

  it("keeps grapheme clusters whole without Intl.Segmenter, as on Hermes", () => {
    vi.stubGlobal("Intl", { ...Intl, Segmenter: undefined });
    try {
      for (const [input, expected] of cases) {
        expect(truncatePreviewTitle(input)).toBe(expected);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
