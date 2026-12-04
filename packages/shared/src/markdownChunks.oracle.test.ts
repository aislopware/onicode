// Metamorphic and differential oracle for `packages/shared/src/markdownChunks.ts`.
// Verifies streaming split equivalence, lossless reconstruction, heading piece mapping, and surrogate-safe line cutting.
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import fc from "fast-check";

import {
  cutSourceLines,
  extendMarkdownSplit,
  githubHeadingSlug,
  joinMarkdownChunks,
  markdownHeadingPiece,
  splitMarkdown,
  type MarkdownFootnoteMode,
  type SplitMarkdown,
} from "./markdownChunks.ts";

type DocBlock =
  | { readonly kind: "paragraph"; readonly body: string }
  | { readonly kind: "heading"; readonly level: 1 | 2 | 3; readonly title: string }
  | { readonly kind: "fence"; readonly marker: "```" | "~~~"; readonly body: string }
  | { readonly kind: "table"; readonly rows: number }
  | { readonly kind: "math"; readonly expr: string }
  | { readonly kind: "details"; readonly summary: string; readonly body: string }
  | { readonly kind: "comment"; readonly body: string }
  | { readonly kind: "link-def"; readonly label: string; readonly url: string }
  | { readonly kind: "footnote-ref"; readonly label: "fn1" | "fn2" }
  | { readonly kind: "footnote-def"; readonly label: "fn1" | "fn2"; readonly body: string }
  | { readonly kind: "list"; readonly items: number };

interface StreamHistory {
  readonly frontmatter: boolean;
  readonly lineEnding: "\n" | "\r\n";
  readonly targetChars: number;
  readonly footnoteMode: MarkdownFootnoteMode;
  readonly blocks: ReadonlyArray<DocBlock>;
  readonly cutPercents: ReadonlyArray<number>;
}

const blockArb: fc.Arbitrary<DocBlock> = fc.oneof(
  fc.record({
    kind: fc.constant("paragraph" as const),
    body: fc.constantFrom(
      "Alpha paragraph line one.\nAlpha paragraph line two with [ref1] link.",
      "Beta paragraph with `inline code` and plain words.",
      "Gamma prose describing streaming markdown splitting behavior.",
    ),
  }),
  fc.record({
    kind: fc.constant("heading" as const),
    level: fc.constantFrom(1 as const, 2 as const, 3 as const),
    title: fc.constantFrom("Overview", "Details", "API `code_name`", "Details"),
  }),
  fc.record({
    kind: fc.constant("fence" as const),
    marker: fc.constantFrom("```" as const, "~~~" as const),
    body: fc.constantFrom(
      "# Not a heading\nconst value = 42;\nreturn value;",
      "line one\n\nline after blank inside fence",
    ),
  }),
  fc.record({
    kind: fc.constant("table" as const),
    rows: fc.integer({ min: 1, max: 3 }),
  }),
  fc.record({
    kind: fc.constant("math" as const),
    expr: fc.constantFrom("x^2 + y^2 = z^2", "\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}"),
  }),
  fc.record({
    kind: fc.constant("details" as const),
    summary: fc.constantFrom("Expand me", "Logs"),
    body: fc.constantFrom(
      "First inner paragraph.\n\nSecond inner paragraph.",
      "Compact inner body.",
    ),
  }),
  fc.record({
    kind: fc.constant("comment" as const),
    body: fc.constantFrom("single line comment", "multi\n\nline comment"),
  }),
  fc.record({
    kind: fc.constant("link-def" as const),
    label: fc.constantFrom("ref1", "ref2"),
    url: fc.constantFrom("https://example.com/a", "https://example.com/b"),
  }),
  fc.record({
    kind: fc.constant("footnote-ref" as const),
    label: fc.constantFrom("fn1" as const, "fn2" as const),
  }),
  fc.record({
    kind: fc.constant("footnote-def" as const),
    label: fc.constantFrom("fn1" as const, "fn2" as const),
    body: fc.constantFrom("First note line.\n    Indented continuation.", "Compact footnote body."),
  }),
  fc.record({
    kind: fc.constant("list" as const),
    items: fc.integer({ min: 2, max: 3 }),
  }),
);

const streamHistoryArb: fc.Arbitrary<StreamHistory> = fc.record({
  frontmatter: fc.boolean(),
  lineEnding: fc.constantFrom("\n" as const, "\r\n" as const),
  targetChars: fc.constantFrom(40, 90, 220, 4096),
  footnoteMode: fc.constantFrom("shared" as const, "whole" as const),
  blocks: fc.array(blockArb, { minLength: 1, maxLength: 10 }),
  cutPercents: fc.array(fc.integer({ min: 1, max: 99 }), { minLength: 1, maxLength: 6 }),
});

function renderDocument(history: StreamHistory): {
  readonly text: string;
  readonly splitOffsets: ReadonlyArray<number>;
  readonly expectedHeadings: ReadonlyArray<string>;
  readonly hasFootnoteDef: boolean;
} {
  const parts: Array<string> = [];
  const expectedHeadings: Array<string> = [];
  let hasFootnoteDef = false;

  if (history.frontmatter) {
    parts.push("---\ntitle: Oracle Doc\n---");
  }
  for (const block of history.blocks) {
    switch (block.kind) {
      case "paragraph":
        parts.push(block.body);
        break;
      case "heading": {
        parts.push(`${"#".repeat(block.level)} ${block.title}`);
        const plain = block.title.replace(/`/g, "");
        expectedHeadings.push(githubHeadingSlug(plain));
        break;
      }
      case "fence":
        parts.push(`${block.marker}ts\n${block.body}\n${block.marker}`);
        break;
      case "table": {
        const rows = Array.from({ length: block.rows }, (_, idx) => `| row ${idx} | val ${idx} |`);
        parts.push(["| Col A | Col B |", "| --- | --- |", ...rows].join("\n"));
        break;
      }
      case "math":
        parts.push(`$$\n${block.expr}\n$$`);
        break;
      case "details":
        parts.push(`<details>\n<summary>${block.summary}</summary>\n\n${block.body}\n\n</details>`);
        break;
      case "comment":
        parts.push(`<!-- ${block.body} -->`);
        break;
      case "link-def":
        parts.push(`[${block.label}]: ${block.url} "Doc title"`);
        break;
      case "footnote-ref":
        parts.push(`See note[^${block.label}] in prose.`);
        break;
      case "footnote-def":
        hasFootnoteDef = true;
        parts.push(`[^${block.label}]: ${block.body}`);
        break;
      case "list": {
        const items = Array.from({ length: block.items }, (_, idx) => `- Item ${idx + 1} detail`);
        parts.push(items.join("\n"));
        break;
      }
    }
  }
  const lfText = parts.join("\n\n");
  const text = history.lineEnding === "\r\n" ? lfText.replaceAll("\n", "\r\n") : lfText;
  const offsets = [
    ...new Set(
      history.cutPercents
        .map((pct) => Math.floor((text.length * pct) / 100))
        .filter((off) => off > 0 && off < text.length),
    ),
  ].sort((a, b) => a - b);

  return { text, splitOffsets: offsets, expectedHeadings, hasFootnoteDef };
}

function normalizeSplit(split: SplitMarkdown) {
  return {
    chunks: split.chunks,
    definitions: split.definitions,
    footnotes: split.footnotes ?? null,
  };
}

function expectedFileHeadingIds(slugs: ReadonlyArray<string>): ReadonlyArray<string> {
  const taken = new Set<string>();
  const nextSuffix = new Map<string, number>();
  return slugs.map((slug) => {
    let count = nextSuffix.get(slug) ?? 0;
    let id = slug;
    while (taken.has(id)) {
      count += 1;
      id = `${slug}-${count}`;
    }
    nextSuffix.set(slug, count);
    taken.add(id);
    return id;
  });
}

oracleProperty({
  id: "markdown-chunks.streaming-metamorphic-and-reconstruction",
  owns: [
    "src/markdownChunks.ts#splitMarkdown",
    "src/markdownChunks.ts#extendMarkdownSplit",
    "src/markdownChunks.ts#joinMarkdownChunks",
    "src/markdownChunks.ts#githubHeadingSlug",
    "src/markdownChunks.ts#markdownHeadingPiece",
  ],
  law: {
    statement:
      "For every Markdown document (with optional frontmatter, CRLF/LF endings, headings, fences, tables, math, comments, <details> wrappers, link definitions, and footnotes), incremental extendMarkdownSplit over arbitrary split prefixes equals one-shot splitMarkdown, joinMarkdownChunks losslessly reconstructs the exact source text, chunk line counts sum to total lines, whole footnoteMode keeps footnote documents as one chunk, and markdownHeadingPiece locates every heading ID.",
    authority: "packages/shared/src/markdownChunks.ts and markdownChunks.test.ts contract",
    limits: "Documents stay below LARGE_MARKDOWN_CHUNK_MAX_CHARS and use standard ATX headings.",
  },
  histories: {
    arbitrary: streamHistoryArb,
    runs: 60,
    fixedSeeds: [42, 2026],
    bases: 2,
    states: [
      "multi-chunk-split",
      "shared-footnotes",
      "whole-mode-single-chunk",
      "crlf-streaming",
      "duplicate-headings",
      "frontmatter-preserved",
    ],
    constructed: [
      {
        name: "streaming-multi-chunk-mixed-blocks",
        enters: ["multi-chunk-split", "shared-footnotes", "frontmatter-preserved"],
        build: (base): StreamHistory => ({
          ...base,
          frontmatter: true,
          lineEnding: "\n",
          targetChars: 90,
          footnoteMode: "shared",
          blocks: [
            { kind: "heading", level: 1, title: "Overview" },
            { kind: "footnote-ref", label: "fn1" },
            { kind: "link-def", label: "ref1", url: "https://example.com/a" },
            { kind: "table", rows: 2 },
            { kind: "math", expr: "x^2 + y^2 = z^2" },
            {
              kind: "details",
              summary: "Expand me",
              body: "First inner paragraph.\n\nSecond inner paragraph.",
            },
            {
              kind: "footnote-def",
              label: "fn1",
              body: "First note line.\n    Indented continuation.",
            },
          ],
          cutPercents: [15, 35, 55, 78, 92],
        }),
      },
      {
        name: "whole-mode-keeps-footnote-doc-single-piece",
        enters: ["whole-mode-single-chunk"],
        build: (base): StreamHistory => ({
          ...base,
          frontmatter: false,
          lineEnding: "\n",
          targetChars: 40,
          footnoteMode: "whole",
          blocks: [
            {
              kind: "paragraph",
              body: "Alpha paragraph line one.\nAlpha paragraph line two with [ref1] link.",
            },
            { kind: "footnote-ref", label: "fn1" },
            { kind: "footnote-def", label: "fn1", body: "Compact footnote body." },
            {
              kind: "paragraph",
              body: "Gamma prose describing streaming markdown splitting behavior.",
            },
          ],
          cutPercents: [25, 60, 85],
        }),
      },
      {
        name: "crlf-streaming-with-duplicate-headings",
        enters: ["multi-chunk-split", "crlf-streaming", "duplicate-headings"],
        build: (base): StreamHistory => ({
          ...base,
          frontmatter: false,
          lineEnding: "\r\n",
          targetChars: 40,
          footnoteMode: "shared",
          blocks: [
            { kind: "heading", level: 2, title: "Details" },
            { kind: "paragraph", body: "Beta paragraph with `inline code` and plain words." },
            {
              kind: "fence",
              marker: "```",
              body: "# Not a heading\nconst value = 42;\nreturn value;",
            },
            { kind: "heading", level: 2, title: "Details" },
            {
              kind: "paragraph",
              body: "Gamma prose describing streaming markdown splitting behavior.",
            },
          ],
          cutPercents: [20, 48, 73],
        }),
      },
    ],
  },
  model: (history) => {
    const doc = renderDocument(history);
    const totalLines = doc.text.split("\n").length;
    const expectedIds = expectedFileHeadingIds(doc.expectedHeadings);
    return {
      text: doc.text,
      totalLines,
      expectedIds,
      hasFootnoteDef: doc.hasFootnoteDef,
      expectSingleChunk: history.footnoteMode === "whole" && doc.hasFootnoteDef,
    };
  },
  reached: (history, trace) => {
    const reached = new Set<string>();
    const result = trace.find((obs) => obs.checkpoint === "split")?.value as
      | {
          readonly chunkCount: number;
          readonly hasSharedFootnotes: boolean;
        }
      | undefined;
    if ((result?.chunkCount ?? 0) > 1) reached.add("multi-chunk-split");
    if (result?.hasSharedFootnotes) reached.add("shared-footnotes");
    if (
      history.footnoteMode === "whole" &&
      history.blocks.some((b) => b.kind === "footnote-def") &&
      result?.chunkCount === 1
    ) {
      reached.add("whole-mode-single-chunk");
    }
    if (history.lineEnding === "\r\n") reached.add("crlf-streaming");
    if (history.frontmatter) reached.add("frontmatter-preserved");
    const headings = history.blocks.filter((b) => b.kind === "heading").map((b) => b.title);
    if (new Set(headings).size < headings.length) reached.add("duplicate-headings");
    return reached;
  },
  driver: (history, observe) => {
    try {
      const doc = renderDocument(history);
      const whole = splitMarkdown(doc.text, history.targetChars, true, history.footnoteMode);

      let streamed: SplitMarkdown | undefined;
      for (const offset of doc.splitOffsets) {
        const prefix = doc.text.slice(0, offset);
        streamed =
          streamed === undefined
            ? splitMarkdown(prefix, history.targetChars, false, history.footnoteMode)
            : extendMarkdownSplit(
                streamed,
                prefix,
                history.targetChars,
                false,
                history.footnoteMode,
              );
      }
      streamed =
        streamed === undefined
          ? splitMarkdown(doc.text, history.targetChars, true, history.footnoteMode)
          : extendMarkdownSplit(
              streamed,
              doc.text,
              history.targetChars,
              true,
              history.footnoteMode,
            );

      const expectedIds = expectedFileHeadingIds(doc.expectedHeadings);
      const foundAllHeadings = expectedIds.every((id) => {
        const located = markdownHeadingPiece(whole.chunks, id);
        return located !== null && located.index >= 0 && located.index < whole.chunks.length;
      });
      const missingHeadingIsNull =
        markdownHeadingPiece(whole.chunks, "nonexistent-heading-xyz") === null;

      observe("split", {
        wholeJoined: joinMarkdownChunks(whole.chunks),
        streamedJoined: joinMarkdownChunks(streamed.chunks),
        streamingMatchesWhole:
          JSON.stringify(normalizeSplit(streamed)) === JSON.stringify(normalizeSplit(whole)),
        totalLines: whole.chunks.reduce((acc, chunk) => acc + chunk.lines, 0),
        chunkCount: whole.chunks.length,
        hasSharedFootnotes: whole.footnotes !== undefined,
        foundAllHeadings,
        missingHeadingIsNull,
      });
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_history, observations, expected) => {
    const errorObs = observations.find((obs) => obs.checkpoint === "error");
    if (errorObs !== undefined) {
      return violation("error", `markdownChunks threw: ${String(errorObs.value)}`, "no-throw");
    }
    const actual = observations.find((obs) => obs.checkpoint === "split")?.value as
      | {
          readonly wholeJoined: string;
          readonly streamedJoined: string;
          readonly streamingMatchesWhole: boolean;
          readonly totalLines: number;
          readonly chunkCount: number;
          readonly foundAllHeadings: boolean;
          readonly missingHeadingIsNull: boolean;
        }
      | undefined;

    return (
      differs("split", "lossless-whole-join", actual?.wholeJoined, expected.text) ??
      differs("split", "lossless-streamed-join", actual?.streamedJoined, expected.text) ??
      differs("split", "streaming-equivalence", actual?.streamingMatchesWhole, true) ??
      differs("split", "line-count-conservation", actual?.totalLines, expected.totalLines) ??
      (expected.expectSingleChunk
        ? differs("split", "whole-footnote-mode", actual?.chunkCount, 1)
        : null) ??
      differs("split", "heading-piece-lookup", actual?.foundAllHeadings, true) ??
      differs("split", "heading-missing-null", actual?.missingHeadingIsNull, true) ??
      pass
    );
  },
  calibrations: [
    {
      name: "rejects-streaming-drift",
      law: "streaming-equivalence",
      history: { constructed: "streaming-multi-chunk-mixed-blocks" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "split"
            ? {
                ...obs,
                value: { ...(obs.value as Record<string, unknown>), streamingMatchesWhole: false },
              }
            : obs,
        ),
    },
    {
      name: "rejects-lossy-reconstruction",
      law: "lossless-whole-join",
      history: { constructed: "crlf-streaming-with-duplicate-headings" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "split"
            ? {
                ...obs,
                value: {
                  ...(obs.value as Record<string, unknown>),
                  wholeJoined: `${String((obs.value as { wholeJoined: string }).wholeJoined)}!`,
                },
              }
            : obs,
        ),
    },
  ],
});

const SOURCE_ATOMS = ["abc", "\n", "\r\n", "😀", "x".repeat(12), "😀".repeat(7), ""] as const;

interface CutLinesHistory {
  readonly atoms: ReadonlyArray<(typeof SOURCE_ATOMS)[number]>;
  readonly targetChars: number;
}

const cutLinesArb: fc.Arbitrary<CutLinesHistory> = fc.record({
  atoms: fc.array(fc.constantFrom(...SOURCE_ATOMS), { minLength: 0, maxLength: 14 }),
  targetChars: fc.integer({ min: 3, max: 24 }),
});

function referenceCutSourceLines(text: string, targetChars: number): Array<string> {
  const runs: Array<string> = [];
  let start = 0;
  while (text.length - start > targetChars) {
    let end = start + targetChars;
    let nl = end;
    while (nl > start && text.charCodeAt(nl) !== 10) nl -= 1;
    if (nl > start) {
      runs.push(text.slice(start, nl));
      start = nl + 1;
      continue;
    }
    const lastCode = text.charCodeAt(end - 1);
    if (end - 1 > start && lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
    runs.push(text.slice(start, end));
    start = end;
  }
  runs.push(text.slice(start));
  return runs;
}

function containsLoneSurrogate(value: string): boolean {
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

oracleProperty({
  id: "markdown-chunks.cut-source-lines-invariants",
  owns: ["src/markdownChunks.ts#cutSourceLines"],
  law: {
    statement:
      "For every text and targetChars >= 3, cutSourceLines matches the line-preferring reference cutter, caps every run at targetChars, and never splits a UTF-16 surrogate pair.",
    authority: "packages/shared/src/markdownChunks.ts cutSourceLines contract",
    limits: "Input atoms contain well-formed UTF-16 code units and targetChars >= 3.",
  },
  histories: {
    arbitrary: cutLinesArb,
    runs: 80,
    fixedSeeds: [42, 99],
    bases: 2,
    states: ["newline-cut", "surrogate-safe-midline-cut", "single-short-run"],
    constructed: [
      {
        name: "newline-and-surrogate-midline-cuts",
        enters: ["newline-cut", "surrogate-safe-midline-cut"],
        build: (): CutLinesHistory => ({
          atoms: ["abc", "\n", "abc", "😀", "😀", "😀", "😀", "😀"],
          targetChars: 5,
        }),
      },
      {
        name: "short-input-single-run",
        enters: ["single-short-run"],
        build: (): CutLinesHistory => ({
          atoms: ["abc"],
          targetChars: 10,
        }),
      },
    ],
  },
  model: (history) => {
    const text = history.atoms.join("");
    const runs = referenceCutSourceLines(text, history.targetChars);
    const reached = new Set<string>();
    if (runs.length === 1) reached.add("single-short-run");
    if (runs.length > 1 && text.includes("\n")) reached.add("newline-cut");
    if (runs.some((r) => r.length < history.targetChars && r.includes("😀"))) {
      reached.add("surrogate-safe-midline-cut");
    }
    return { runs, reached };
  },
  reached: (_history, _trace, expected) => expected.reached,
  driver: (history, observe) => {
    try {
      const text = history.atoms.join("");
      const runs = cutSourceLines(text, history.targetChars);
      observe("runs", {
        runs,
        allBounded: runs.every((run) => run.length <= history.targetChars),
        anyLoneSurrogate: runs.some(containsLoneSurrogate),
      });
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_history, observations, expected) => {
    const errorObs = observations.find((obs) => obs.checkpoint === "error");
    if (errorObs !== undefined) {
      return violation("error", `cutSourceLines threw: ${String(errorObs.value)}`, "no-throw");
    }
    const actual = observations.find((obs) => obs.checkpoint === "runs")?.value as
      | {
          readonly runs: ReadonlyArray<string>;
          readonly allBounded: boolean;
          readonly anyLoneSurrogate: boolean;
        }
      | undefined;

    return (
      differs("runs", "cut-source-lines-reference", actual?.runs, expected.runs) ??
      differs("runs", "run-length-bound", actual?.allBounded, true) ??
      differs("runs", "surrogate-integrity", actual?.anyLoneSurrogate, false) ??
      pass
    );
  },
  calibrations: [
    {
      name: "rejects-surrogate-split",
      law: "surrogate-integrity",
      history: { constructed: "newline-and-surrogate-midline-cuts" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "runs"
            ? {
                ...obs,
                value: { ...(obs.value as Record<string, unknown>), anyLoneSurrogate: true },
              }
            : obs,
        ),
    },
  ],
});
