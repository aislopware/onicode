// Deterministic fuzz & regression corpus for shared text/diff parsers (`markdownChunks`, `diffExcerpt`).
// Runs fast on PRs (200 iterations); scale via `FUZZ_ITERATIONS=10000` (and optional `FUZZ_SEED`) on nightly.
import { describe, expect, it } from "vite-plus/test";

import { formatDiffExcerpt, type DiffExcerptLine } from "./diffExcerpt.ts";
import {
  cutSourceLines,
  extendMarkdownSplit,
  joinMarkdownChunks,
  splitMarkdown,
} from "./markdownChunks.ts";
import { mutateString, readFuzzConfig, runFuzzSync, type FuzzRng } from "./testing/fuzz.ts";

const MARKDOWN_CORPUS: ReadonlyArray<string> = [
  "",
  "# Heading\n\nParagraph with **bold** and `code`.",
  "---\ntitle: frontmatter\ntags: [a, b]\n---\n\n# Body\n\nText[^1]\n\n[^1]: Footnote body",
  "```ts\nconst x = 1;\n// unclosed fence\n# Not a heading",
  "> > > deeply nested quote\n> - list item\n>   1. nested\n>   ```sh\n>   echo hi\n>   ```",
  "<!-- unclosed html comment\n\n# Hidden?\n\n$$x^2 + y^2 = z^2$$\n\n| A | B |\n| --- | --- |\n| 1 | 2 |",
  "CRLF\r\n\r\n## Section\r\n\r\nLine 1\r\nLine 2\r\n",
  "Surrogate pairs 🚀👨‍👩‍👧‍👦 and lone surrogates \uD83D mid-line \uDE00 end",
  "~~~~\n~~~\n~~~~\n```",
  `${"# H\n\nBody paragraph.\n\n".repeat(12)}`,
];

const MARKDOWN_TOKENS = [
  "\n",
  "\r\n",
  "\n\n",
  "# ",
  "## ",
  "```",
  "~~~",
  "> ",
  "- ",
  "1. ",
  "---",
  "<!--",
  "-->",
  "$$",
  "| a | b |\n| - | - |\n",
  "[^n]",
  "[^n]: foot\n",
  "\uD83D\uDE80",
  "\uD83D",
  "\uDE00",
  "\u200D",
  "\\",
  "`",
] as const;

function hasBrokenSurrogateSplit(source: string, parts: ReadonlyArray<string>): boolean {
  let offset = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    const end = offset + part.length;
    if (
      i < parts.length - 1 &&
      end > 0 &&
      end < source.length &&
      source.charCodeAt(end - 1) >= 0xd800 &&
      source.charCodeAt(end - 1) <= 0xdbff &&
      source.charCodeAt(end) >= 0xdc00 &&
      source.charCodeAt(end) <= 0xdfff
    ) {
      return true;
    }
    offset = end;
  }
  return false;
}

function generateDiffLines(rng: FuzzRng, count: number): DiffExcerptLine[] {
  const lines: DiffExcerptLine[] = [];
  let oldPos = rng.range(1, 20);
  let newPos = rng.range(1, 20);
  for (let i = 0; i < count; i++) {
    // Occasionally jump forward to create discontiguous hunk gaps.
    if (i > 0 && rng.bool(0.25)) {
      oldPos += rng.range(1, 8);
      newPos += rng.range(1, 8);
    }
    const kindRoll = rng.int(4);
    const content = rng.pick(["", "const a = 1;", "+leading plus", "-leading minus", "@@ fake @@"]);
    if (kindRoll === 0) {
      lines.push({
        change: "context",
        oldLineNumber: oldPos,
        newLineNumber: newPos,
        oldPosition: oldPos,
        newPosition: newPos,
        content,
      });
      oldPos += 1;
      newPos += 1;
    } else if (kindRoll === 1) {
      // Guide excerpt context without an old line number.
      lines.push({
        change: "context",
        oldLineNumber: null,
        newLineNumber: newPos,
        oldPosition: oldPos,
        newPosition: newPos,
        content,
      });
      newPos += 1;
    } else if (kindRoll === 2) {
      lines.push({
        change: "add",
        oldLineNumber: null,
        newLineNumber: newPos,
        oldPosition: oldPos,
        newPosition: newPos,
        content,
      });
      newPos += 1;
    } else {
      lines.push({
        change: "delete",
        oldLineNumber: oldPos,
        newLineNumber: null,
        oldPosition: oldPos,
        newPosition: newPos,
        content,
      });
      oldPos += 1;
    }
  }
  return lines;
}

function verifyUnifiedDiffHeaders(formatted: string, input: ReadonlyArray<DiffExcerptLine>): void {
  if (input.length === 0) {
    expect(formatted).toBe("");
    return;
  }
  const outputLines = formatted.split("\n");
  let bodyCount = 0;
  let index = 0;
  while (index < outputLines.length) {
    const header = outputLines[index]!;
    const match = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/.exec(header);
    expect(match).not.toBeNull();
    const oldCount = Number(match![2]);
    const newCount = Number(match![4]);
    index += 1;
    let seenOld = 0;
    let seenNew = 0;
    while (index < outputLines.length && !outputLines[index]!.startsWith("@@ -")) {
      const prefix = outputLines[index]![0];
      expect([" ", "+", "-"]).toContain(prefix);
      if (prefix === " ") {
        seenOld += 1;
        seenNew += 1;
      } else if (prefix === "-") {
        seenOld += 1;
      } else {
        seenNew += 1;
      }
      bodyCount += 1;
      index += 1;
    }
    expect(seenOld).toBe(oldCount);
    expect(seenNew).toBe(newCount);
  }
  expect(bodyCount).toBe(input.length);
}

describe("shared parsers fuzz corpus", () => {
  const config = readFuzzConfig(200);

  it("reconstructs markdown losslessly and streams equivalently across adversarial corpus and mutations", () => {
    for (const seedDoc of MARKDOWN_CORPUS) {
      const split = splitMarkdown(seedDoc, 64, false);
      expect(joinMarkdownChunks(split.chunks)).toBe(seedDoc);
    }

    runFuzzSync("markdownChunks", config, (rng) => {
      const base = rng.pick(MARKDOWN_CORPUS);
      const doc = mutateString(base, rng, MARKDOWN_TOKENS, 4096);
      const targetChars = rng.pick([32, 64, 128, 256]);
      const complete = rng.bool(0.5);
      const whole = splitMarkdown(doc, targetChars, complete);
      expect(joinMarkdownChunks(whole.chunks)).toBe(doc);

      if (doc.length > 0) {
        const cut = rng.range(0, doc.length);
        const prefix = splitMarkdown(doc.slice(0, cut), targetChars, false);
        const extended = extendMarkdownSplit(prefix, doc, targetChars, complete);
        expect(joinMarkdownChunks(extended.chunks)).toBe(doc);
        expect(extended.chunks.map((chunk) => chunk.text)).toEqual(
          whole.chunks.map((chunk) => chunk.text),
        );
      }

      const maxChars = rng.pick([8, 24, 64]);
      const cutLines = cutSourceLines(doc, maxChars);
      expect(cutLines.length).toBeGreaterThanOrEqual(1);
      // Every run is bounded by `maxChars`, drops LF only on newline cuts, and never splits a surrogate pair.
      let cursor = 0;
      for (let i = 0; i < cutLines.length; i++) {
        const piece = cutLines[i]!;
        expect(piece.length).toBeLessThanOrEqual(maxChars);
        expect(doc.startsWith(piece, cursor)).toBe(true);
        const end = cursor + piece.length;
        if (i < cutLines.length - 1) {
          const wasNewlineCut = piece.length > 0 && doc.charCodeAt(end) === 10;
          if (!wasNewlineCut) {
            expect(hasBrokenSurrogateSplit(doc.slice(cursor), [piece, doc.slice(end)])).toBe(false);
          }
          cursor = end + (wasNewlineCut ? 1 : 0);
        } else {
          cursor = end;
        }
      }
      expect(cursor).toBe(doc.length);
    });
  });

  it("emits structurally valid unified diff hunk headers across adversarial and mutated selections", () => {
    // Regression seeds: empty, pure-add, pure-delete, discontiguous gap, guide-context without oldLineNumber.
    const regressionSeeds: ReadonlyArray<ReadonlyArray<DiffExcerptLine>> = [
      [],
      [
        {
          change: "add",
          oldLineNumber: null,
          newLineNumber: 1,
          oldPosition: 1,
          newPosition: 1,
          content: "first",
        },
      ],
      [
        {
          change: "delete",
          oldLineNumber: 5,
          newLineNumber: null,
          oldPosition: 5,
          newPosition: 5,
          content: "gone",
        },
      ],
      [
        {
          change: "context",
          oldLineNumber: null,
          newLineNumber: 3,
          oldPosition: 2,
          newPosition: 3,
          content: "guide-only",
        },
        {
          change: "context",
          oldLineNumber: 10,
          newLineNumber: 12,
          oldPosition: 10,
          newPosition: 12,
          content: "after-gap",
        },
      ],
    ];
    for (const seed of regressionSeeds) {
      verifyUnifiedDiffHeaders(formatDiffExcerpt(seed), seed);
    }

    runFuzzSync("diffExcerpt", config, (rng) => {
      const lines = generateDiffLines(rng, rng.range(0, 25));
      const formatted = formatDiffExcerpt(lines);
      verifyUnifiedDiffHeaders(formatted, lines);
    });
  });
});
