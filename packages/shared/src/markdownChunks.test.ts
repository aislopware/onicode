import { describe, expect, it } from "vite-plus/test";

import { toHtml } from "hast-util-to-html";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";

import {
  buildMarkdownFootnotesSection,
  cutSourceLines,
  extendMarkdownSplit,
  findFootnoteRefChunkIndex,
  githubHeadingSlug,
  LARGE_MARKDOWN_CHUNK_MAX_CHARS,
  markdownHeadingPiece,
  prepareMarkdownChunk,
  splitMarkdown,
  withMarkdownDefinitions,
} from "./markdownChunks.ts";
import { maskMarkdownFrontmatter } from "./markdownFrontmatter.ts";
import { taskListMarkerOffset } from "./markdownTaskEdits.ts";

const splitLargeMarkdown = (text: string, targetChars?: number) =>
  splitMarkdown(text, targetChars).chunks;

const starts = (text: string, complete?: boolean) =>
  splitMarkdown(text, 1, complete).chunks.map((chunk) => chunk.text.split("\n")[0]);

describe("splitMarkdown", () => {
  it("cuts only where a new top-level block starts, and keeps every byte", () => {
    const text = [
      "# Title",
      "Intro paragraph",
      "",
      "- item one",
      "",
      "  continued item",
      "- item two",
      "",
      "2. ordered",
      "",
      "```md",
      "# not a heading",
      "",
      "Not a paragraph",
      "```",
      "",
      "> quote",
      "",
      "Closing paragraph",
      "## Next",
      "---",
      "",
      "| a | b |",
      "",
    ].join("\n");
    const chunks = splitLargeMarkdown(text, 1);
    expect(chunks.map((chunk) => chunk.text).join("\n")).toBe(text);
    expect(chunks.reduce((sum, chunk) => sum + chunk.lines, 0)).toBe(text.split("\n").length);
    expect(starts(text)).toEqual([
      "# Title",
      "```md",
      "> quote",
      "Closing paragraph",
      "## Next",
      "| a | b |",
    ]);
  });

  it("keeps a fence open until a matching closer", () => {
    const text = ["````", "```", "", "# inside", "````", "", "after", ""].join("\n");
    expect(starts(text)).toEqual(["````", "after"]);
  });

  it("still closes fences and recognizes blank lines with ASCII spaces, tabs, and CRLF", () => {
    // A trailing line break, so the last line is whole and may be a cut.
    const fence = ["```md", "x".repeat(4100), "``` \t", "# heading", ""].join("\r\n");
    expect(splitLargeMarkdown(fence).map((chunk) => chunk.text.split("\r\n")[0])).toEqual([
      "```md",
      "# heading",
    ]);

    const prose = ["a".repeat(4100), " \t", "next paragraph", ""].join("\r\n");
    expect(splitLargeMarkdown(prose).map((chunk) => chunk.text.split("\r\n")[0])).toEqual([
      "a".repeat(4100),
      "next paragraph",
    ]);

    const htmlBlock = ["<div>", "x".repeat(4100), " \t", "# heading", ""].join("\r\n");
    expect(splitLargeMarkdown(htmlBlock).map((chunk) => chunk.text.split("\r\n")[0])).toEqual([
      "<div>",
      "# heading",
    ]);
  });

  it("keeps raw HTML after quoted display math in one chunk when math HTML blocks are on", () => {
    const text = ["Intro", "> $$", "> x", "> $$", "<span>", "# literal", "</span>"].join("\n");
    const split = (mathHtmlBlocks: boolean) =>
      splitMarkdown(text, 1, { mathHtmlBlocks }).chunks.map((chunk) => chunk.text);
    expect(split(true)).toEqual([text]);
    expect(split(false)).toEqual(["Intro\n> $$\n> x\n> $$\n<span>", "# literal\n</span>"]);
  });

  it("does not share a bracket math opener as a definition destination when web math is on", () => {
    const text = "[label]:\n\\[\nx = 1\n\\]\n\n[label] here";
    expect(splitMarkdown(text, 1, { math: true, mathHtmlBlocks: true }).definitions).toBe("");
    expect(splitMarkdown(text, 1).definitions).toBe("[label]:\n\\[");
  });

  it("keeps HTML blocks and display math open across blank lines", () => {
    const text = [
      "<!--",
      "",
      "# hidden",
      "-->",
      "",
      "$$",
      "",
      "Inside math",
      "$$",
      "",
      "\\[",
      "",
      "\\] stays open",
      "",
      "Inside bracket math",
      "y = 2 \\]",
      "",
      "<pre>",
      "",
      "Preformatted",
      "</pre>",
      "",
      "<!-- one line -->",
      "",
      "<div>",
      "# literal",
      "</div>",
      "",
      '<p class="lead">text',
      "# literal",
      "</p>",
      "",
      '<span class="box">',
      "# literal",
      "</span>",
      "",
      "<details>",
      "<summary>Answer</summary>",
      "",
      "Inside details",
      "",
      "</details>",
      "",
      "<table><tr><td>",
      "",
      "```ts",
      "inside a cell",
      "```",
      "",
      "</td></tr></table>",
      "",
      '<ol start="10">',
      "",
      "<li>one</li>",
      "",
      "<li>two</li>",
      "",
      "</ol>",
      "",
      "```html",
      "<details>",
      "```",
      "",
      "after",
      "",
    ].join("\n");
    expect(starts(text)).toEqual(["<!--", "<details>", "<table><tr><td>", "```html", "after"]);
    const multiline = [
      "<details",
      '  class="faq"><!-- </details> -->',
      "",
      "Inside details",
      "",
      "</details>",
      "",
      "after",
      "",
    ].join("\n");
    expect(starts(multiline)).toEqual(["<details", "after"]);
    const unclosed = ["<details>", "", "x".repeat(32 * 1024), "", "after", ""].join("\n");
    expect(starts(unclosed)).toEqual(["<details>", "after"]);
    const afterBigFence = [
      "```",
      "x".repeat(34 * 1024),
      "```",
      "",
      "<details>",
      "<summary>Small</summary>",
      "",
      "Inside",
      "",
      "</details>",
      "",
      "after",
      "",
    ].join("\n");
    expect(starts(afterBigFence)).toEqual(["```", "<details>", "after"]);
    const closedInParagraph = [
      "<details>",
      "<summary>Plan</summary>",
      "",
      "Done </details>",
      "",
      "next",
      "",
      "last",
      "",
    ].join("\n");
    expect(starts(closedInParagraph)).toEqual(["<details>", "next", "last"]);
    const afterComment = [
      "<!-- note --> <details>",
      "",
      "Inside",
      "",
      "</details>",
      "",
      "after",
      "",
    ];
    expect(starts(afterComment.join("\n"))).toEqual(["<!-- note --> <details>", "after"]);
    const closerInComment = [
      "<details> <!-- </details>",
      "still a comment -->",
      "",
      "Inside",
      "",
      "</details>",
      "",
      "after",
      "",
    ].join("\n");
    expect(starts(closerInComment)).toEqual(["<details> <!-- </details>", "after"]);
    const literalTags = [
      "<details>",
      "",
      "<pre><details></pre>",
      "",
      "Use `</details>` to close it.",
      "",
      "    </details>",
      "",
      "<https://example.com> <details> in prose",
      "",
      "Inside",
      "",
      "</details>",
      "",
      "after",
      "",
    ];
    expect(starts(literalTags.join("\n"))).toEqual(["<details>", "after"]);
    const oneLineScript = ['<script>let s = "<details>";</script>', "", "next", ""];
    expect(starts(oneLineScript.join("\n"))).toEqual([
      '<script>let s = "<details>";</script>',
      "next",
    ]);
    const commentsAcrossLines = [
      "<details> <!-- start",
      "</details> -->",
      "",
      "Inside",
      "",
      "<!--",
      "</details>",
      "--> </details>",
      "",
      "after",
      "",
    ];
    expect(starts(commentsAcrossLines.join("\n"))).toEqual(["<details> <!-- start", "after"]);
    const closesInWrapper = (line: string) => ["<details>", "", line, "", "next", "", "last", ""];
    for (const line of [
      "<https://example.com> closes it </details>",
      "Write `<!--` then </details>",
      "Close ``</details>` here",
    ]) {
      expect(starts(closesInWrapper(line).join("\n"))).toEqual(["<details>", "next", "last"]);
    }
    // An HTML block ends the paragraph, so its unclosed comment was literal text.
    const literalComment = ["<details>", "", "Intro <!-- start", "</details> -->", "", "next", ""];
    expect(starts(literalComment.join("\n"))).toEqual(["<details>", "next"]);
    const staysOpen = (lines: string[]) => [
      ...lines,
      "",
      "Inside",
      "",
      "</details>",
      "",
      "after",
      "",
    ];
    for (const lines of [
      ["<details>", "", "$$ \\text{</details>} $$"],
      ["<details>", "", "Intro <!-- start", "more </details> -->"],
      ["<!-- note --> <details> <!-- start", "</details> -->"],
    ]) {
      expect(starts(staysOpen(lines).join("\n"))).toEqual([lines[0], "after"]);
    }
    const shortComment = ["<!--> <details>", "", "Inside", "", "</details>", "", "after", ""];
    expect(starts(shortComment.join("\n"))).toEqual(["<!--> <details>", "after"]);
    // A wrapper after a big fence, with no blank line to cut at before it.
    const wrapperAfterBigFence = [
      "```",
      "x".repeat(34 * 1024),
      "```",
      " <details>",
      "",
      "Inside",
      "",
      "</details>",
      "",
      "after",
      "",
    ];
    expect(starts(wrapperAfterBigFence.join("\n"))).toEqual(["```", "after"]);
    const closerInFence = [
      "<details>",
      "",
      "```",
      "</details>",
      "```",
      "",
      "Inside",
      "",
      "</details>",
      "",
      "after",
      "",
    ];
    expect(starts(closerInFence.join("\n"))).toEqual(["<details>", "after"]);
    // A piece held open past the render limit goes back to the held cut once its line ends.
    const head = ["<details>", "", "a".repeat(8 * 1024), "", ""].join("\n");
    const longLine = "x".repeat(LARGE_MARKDOWN_CHUNK_MAX_CHARS - head.length);
    expect(starts(head + longLine)).toEqual(["<details>"]);
    expect(starts(`${head}${longLine}x`)).toEqual(["<details>"]);
    expect(starts(`${head}${longLine}x`, true)).toEqual(["<details>", `${longLine}x`]);
    expect(starts(`${head}${longLine}x\n`)).toEqual(["<details>", `${longLine}x`]);
    expect(starts(`${head}\`\`\`json\n${longLine}\n\`\`\`\n\n</details>`)).toEqual([
      "<details>",
      "```json",
    ]);
    const closedThenLong = ["<details>", "", "intro", "", "para", "", "</details>", "", "- "];
    expect(
      starts(
        `${closedThenLong.join("\n")}${"x".repeat(LARGE_MARKDOWN_CHUNK_MAX_CHARS)}\n\nafter\n`,
      ),
    ).toEqual(["<details>", "after"]);
    const reopened = ["<details>", "", "intro", "", "para", "", "</details><details>", ""];
    expect(
      starts(
        `${reopened.join("\n")}${"x".repeat(LARGE_MARKDOWN_CHUNK_MAX_CHARS)}\n\n</details>\n\nafter\n`,
      ),
    ).toEqual(["<details>", "after"]);
    // A wrapper that opens and closes on one line, after an unclosed one stopped counting, closes
    // nothing that holds a cut.
    const stopped = [
      "<details>",
      "",
      "intro",
      "",
      "y".repeat(33 * 1024),
      "",
      "<span><table></table></span>",
      "",
    ];
    expect(
      starts(`${stopped.join("\n")}1. ${"z".repeat(LARGE_MARKDOWN_CHUNK_MAX_CHARS)}\n\nafter\n`),
    ).toEqual(["<details>", "y".repeat(33 * 1024), "after"]);
  });

  it("waits for the target size before cutting", () => {
    const text = ["# a", "", "b", "", "# c", "", "d"].join("\n");
    expect(splitLargeMarkdown(text, 6).map((chunk) => chunk.text)).toEqual([
      "# a\n\nb\n",
      "# c\n\nd",
    ]);
  });

  it("never cuts at the last line, which may still be growing", () => {
    expect(starts("# a\n# b")).toEqual(["# a"]);
    expect(starts("# a\n# b\n")).toEqual(["# a", "# b"]);
    expect(starts("# a\n# b", true)).toEqual(["# a", "# b"]);
  });

  it("keeps leading frontmatter in the first piece", () => {
    const text = ["---", "title: x", "", "# not a heading", "---", "", "# Heading", ""].join("\n");
    expect(starts(text)).toEqual(["---", "# Heading"]);
  });

  it("cuts after a leading horizontal rule with no frontmatter closer", () => {
    const md =
      "---\n\n" +
      Array.from({ length: 300 }, (_, i) => `## Part ${i}\n${"a".repeat(450)}`).join("\n\n");
    const { chunks } = splitMarkdown(md);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => chunk.text.length <= LARGE_MARKDOWN_CHUNK_MAX_CHARS)).toBe(true);
    expect(chunks.map((chunk) => chunk.text).join("\n")).toBe(md);
  });

  it("agrees with the frontmatter mask on where frontmatter ends", () => {
    const withCloserAfter = (lines: number) =>
      [
        "---",
        "# inside",
        ...Array.from({ length: lines - 2 }, () => "a: 1"),
        "---",
        "# after",
        "",
      ].join("\n");
    for (const [closerLine, expected] of [
      [1000, ["---", "# after"]],
      [1001, ["---", "# inside", "# after"]],
    ] as const) {
      const text = withCloserAfter(closerLine);
      expect(starts(text)).toEqual(expected);
      // Desktop masks each piece, mobile the whole file.
      const [first] = splitLargeMarkdown(text, 1);
      expect(maskMarkdownFrontmatter(first!.text)).toBe(
        maskMarkdownFrontmatter(text).slice(0, first!.text.length),
      );
    }
  });

  it("keeps a file that defines a footnote whole, with whole footnotes, until it is too large to parse at once", () => {
    const text = [
      "# One",
      "",
      "See [^note].",
      "",
      "# Two",
      "",
      "[^note]: In another piece.",
      "",
    ].join("\n");
    expect(splitMarkdown(text, 1, false, "whole")).toEqual({
      chunks: [{ text, lines: 8 }],
      definitions: "",
    });
    expect(splitMarkdown(text, 1).chunks.length).toBeGreaterThan(1);
    const filler = "# Filler\n\nparagraph\n\n";
    const large = text + filler.repeat(LARGE_MARKDOWN_CHUNK_MAX_CHARS / filler.length);
    expect(splitMarkdown(large, 1, false, "whole").chunks.length).toBeGreaterThan(1);
  });

  it.each(["", " ", "  ", "   "])(
    "collects link definitions outside code with fence indent %j",
    (indent) => {
      const text = [
        "[![badge][b]][site]",
        "",
        "```md",
        "[fake]: /not-a-definition",
        "```",
        "",
        "Paragraph",
        "[inline]: /continues-the-paragraph",
        "",
        "[site]: https://example.com",
        "[b]: https://example.com/badge.svg 'Badge'",
        "[^n]: note",
        "[^note]: a footnote",
        "",
        '[x]: /url "title" is paragraph text',
        "",
        "# Heading",
        "[h]: /after-heading",
        "",
        "---",
        "[t]: /after-break",
        "",
        "> # Note",
        "[qh]: /after-a-quoted-heading",
        "",
        "> ```sh",
        "> npm i",
        "> ```",
        "[qf]: /after-a-quoted-fence",
        "",
        "> ```",
        "> $$",
        "> ```",
        "[qfm]: /after-a-quoted-fence-with-dollars",
        "",
        "> ***",
        "[qt]: /after-a-quoted-break",
        "",
        "> Quoted heading",
        "with a lazy line",
        "> ===",
        "[qs]: /after-a-quoted-setext-heading",
        "",
        "> - quoted item",
        "with a lazy line",
        "> continued",
        "> ===",
        "[ql]: /continues-the-quoted-list-item",
        "",
        "> [qd]: /a-quoted-definition",
        "> ===",
        "[qx]: /continues-the-quoted-paragraph",
        "",
        "> Quoted text",
        "[qp]: /continues-the-quoted-paragraph",
        "",
        "> Quoted text",
        ">\t  # not a heading",
        "[qtab]: /continues-the-quoted-paragraph",
        "",
        "$$",
        "> # $$ trailing",
        "[qmath]: /continues-the-math-paragraph",
        "",
        "> $$",
        "> > # Note",
        "[qdollar]: /continues-the-quoted-math-paragraph",
        "",
        "===",
        "[p]: /paragraph-text",
        "",
        `${indent}\`\`\`sh`,
        "npm install",
        `${indent}\`\`\``,
        "[fence]: /after-fence",
        "~~~",
        "~~~",
        "Text after a fence",
        "[q]: /continues-the-paragraph",
        "",
        "$$",
        "x",
        "$$ trailing",
        "[math]: /inside-math",
        "",
        "<!-->",
        "```",
        "-->",
        "```",
        "[comment]: /after-a-closed-comment",
        "```",
        "[code]: /inside-a-fence-after-a-comment",
        "```",
        "",
        `${indent}<!-- Links`,
        `${indent}[hidden]: /inside-a-comment`,
        `${indent}-->`,
        "[html]: /after-an-html-block",
        "",
        `${indent}<!-- Links -->`,
        "[one-line]: /after-a-one-line-comment",
        "",
        `${indent}<pre></pre>`,
        "[pre]: /after-a-one-line-html-block",
        "",
        "- ```md",
        "  ~~~",
        "  ~~~",
        "  [list]: /inside-a-list-fence",
        "  ```",
        "",
        // Past the whole-file limit, so the footnote does not keep the file one piece.
        "filler ".repeat(LARGE_MARKDOWN_CHUNK_MAX_CHARS / 7 + 1),
      ].join("\n");
      expect(splitMarkdown(text).definitions).toBe(
        "[site]: https://example.com\n[b]: https://example.com/badge.svg 'Badge'\n[h]: /after-heading\n[t]: /after-break\n[qh]: /after-a-quoted-heading\n[qf]: /after-a-quoted-fence\n[qfm]: /after-a-quoted-fence-with-dollars\n[qt]: /after-a-quoted-break\n[qs]: /after-a-quoted-setext-heading\n[qd]: </a-quoted-definition>\n[fence]: /after-fence\n[comment]: /after-a-closed-comment\n[html]: /after-an-html-block\n[one-line]: /after-a-one-line-comment\n[pre]: /after-a-one-line-html-block",
      );
      const frontmatter = ["---", "title: x", "...", "[fm]: /after-frontmatter", "", "# A"];
      expect(splitMarkdown(frontmatter.join("\n")).definitions).toBe("[fm]: /after-frontmatter");
      const unclosed = ["---", ...Array<string>(1000).fill("text"), "[u]: /paragraph-text"];
      expect(splitMarkdown(unclosed.join("\n")).definitions).toBe("");
      expect(splitMarkdown("---\n[rule]: /after-leading-rule\n\n# A").definitions).toBe(
        "[rule]: /after-leading-rule",
      );
      const unbalanced = [
        "[x]: /docs/example)",
        "[after]: /continues-paragraph",
        "",
        "[open]: /docs/example(",
        "",
        "[bs]: /docs/example\\\\)",
        "",
        "[win]: <C:\\dir\\>",
        "",
        "[ctl]: /docs/ex\u0001ample",
        "",
        "[balanced]: /docs/example(a(b))",
        "[escaped]: /docs/example\\)",
        "[angle]: </docs/example)>",
      ];
      expect(splitMarkdown(unbalanced.join("\n")).definitions).toBe(
        "[balanced]: /docs/example(a(b))\n[escaped]: /docs/example\\)\n[angle]: </docs/example)>",
      );
    },
  );
});

const footnoteFiller = "# Section\n\nparagraph text\n\n";
const largeFootnoteText =
  "[^n]: note\n\n" +
  footnoteFiller.repeat(Math.ceil(LARGE_MARKDOWN_CHUNK_MAX_CHARS / footnoteFiller.length) + 2);

describe("extendMarkdownSplit", () => {
  it("splits again for a shorter text, another piece size, or no line break at the resume point", () => {
    const previous = splitMarkdown("# A\n\nfirst text\n\n# B\n\nmore\n", 8);
    for (const text of ["# A\n\nfirst", "# Other\n\nsecond text\n\n# B\n\nmore and more\n"]) {
      expect(extendMarkdownSplit(previous, text, 8)).toEqual(splitMarkdown(text, 8));
    }
    // At 4 the text is cut before `# B`; at 16 it is not, so the earlier piece cannot be reused.
    const small = splitMarkdown("# A\n\nab\n\n# B\n\ncd\n", 4);
    expect(small.chunks.length).toBeGreaterThan(1);
    const longer = "# A\n\nab\n\n# B\n\ncd\n\n# C\n";
    expect(extendMarkdownSplit(small, longer, 16)).toEqual(splitMarkdown(longer, 16));
  });

  // Cuts before `reusesFrom` change earlier pieces: the tail closes the frontmatter or makes the
  // text one piece.
  const frontmatter = "---\ntitle: x\n\n# not\n---\n\n# Heading\n\nbody\n\n# Next\n";
  const footnote = "# A\n\nsee [^n]\n\n# B\n\ntext\n\n[^n]: note\n";
  const lines = (count: number) => "x\n".repeat(count);
  // The heading inside is cut before the closer arrives. A closer on the 1,000th line after the
  // opener makes the block frontmatter; one line later it is a thematic break.
  const lateFrontmatter = `---\na: 12345\n# inside\n${lines(997)}---\n\n# H\n\npara\n\n# I\n`;
  const noFrontmatter = `---\na: 12345\n# inside\n${lines(997)}# late\n---\n\n# H\n\npara\n\n# I\n`;
  // The first definition fits under the shared cap, so the cap is nearly spent past the cut: the
  // longer one after it no longer fits, the short one does.
  const cappedDefinitions = `# A\n\n[a]: /${"a".repeat(16_000)}\n\n# B\n\n[b]: /${"b".repeat(400)}\n\n[c]: /c\n\n# C\n`;
  // Each flow parses about 8 KB, so the third finds the document's parse budget spent.
  const spentParseBudget = [0, 1, 2]
    .map((index) => `p${index}\n<span>\n${"x".repeat(8000)}\n\n# H${index}\n`)
    .join("\n");
  // The first [id] is too large to share; the later one must not take its place after a cut.
  const omittedDefinition = `# A\n\n[id]:\n  /first\n  "${"t".repeat(16 * 1024)}"\n\n# B\n\n[ID]: /later\n\n[id]\n\n# C\n`;
  const heldPastLimit = `<details>\n\nintro\n\npara ${"x".repeat(LARGE_MARKDOWN_CHUNK_MAX_CHARS)}\n\n</details>\n\n# B\n`;
  const finishedPastLimit = `<details>\n\nintro\n\npara ${"x".repeat(LARGE_MARKDOWN_CHUNK_MAX_CHARS)}`;
  const near = (text: string, marker: string, offsets: readonly number[]) =>
    offsets.map((offset) => text.indexOf(marker) + offset);
  it.each([
    {
      name: "headings",
      text: "# A\n\npara one\n\n# B\n\npara two\n\n## C\ntext\n\n- list\n\n# D\n",
    },
    {
      name: "a fence spanning the cut",
      text: "# A\n\nintro\n\n```md\n# not\n\nnot a paragraph\n```\n\nafter\n\n# B\n",
    },
    { name: "comments and math", text: "<!--\n\n# hidden\n-->\n\n$$\n\nx\n$$\n\n# After\n\nend" },
    {
      name: "a details block spanning blank lines",
      text: "# A\n\nintro\n\n<details>\n<summary>S</summary>\n\nInside\n\n# kept\n\n</details>\n\nafter\n\n# B\n",
    },
    {
      name: "definitions in the last piece",
      text: "# A\n\n[a]: /one\n\nuse [a] and [b]\n\n# B\n\ntext\n\n[b]: /two 'Two'\n[c]: /three\n",
    },
    {
      name: "ambiguous standalone HTML",
      text: 'intro\n<span>\n```md\n# not\n```\n\n# B\n\nmore <b>\n<span class="a">\ntext\n\n# C\n',
    },
    {
      name: "a spent HTML parse budget",
      text: spentParseBudget,
      cuts: [
        ...near(spentParseBudget, "# H0", [0, 3]),
        ...near(spentParseBudget, "p1", [0, 3, 9]),
        ...near(spentParseBudget, "# H1", [0, 3]),
        ...near(spentParseBudget, "p2", [0, 3, 9, 100]),
        spentParseBudget.length - 1,
      ],
    },
    {
      name: "a wrapped label with a next-line destination",
      text: "# A\n\n[release\nnotes]:\n  /first\n\n# B\n[other\nlabel]:\n  /other 'Other'\n\nuse [release notes]\n\n# C\n",
    },
    {
      name: "an omitted oversized definition",
      text: omittedDefinition,
      cuts: [
        ...near(omittedDefinition, "[id]:", [0, 3, 8, 16 * 1024]),
        ...near(omittedDefinition, "# B", [0, 2]),
        ...near(omittedDefinition, "[ID]", [0, 5, 12]),
        omittedDefinition.length - 1,
      ],
    },
    {
      name: "footnotes shared across pieces",
      text: "# A\n\nsee [^n] and [^m]\n\n# B\n\n- item\n    code [^n]\n\n[^n]: note\n    more\n\n[^m]: other\n[^n]: again\n\n# C\n\nlast [^m]\n",
    },
    {
      name: "a list and an indented fence before a definition",
      text: "# A\n\n- item\n  - nested\n\n  ```sh\n  [fake]: /x\n  ```\n[ref]: /target\n\n# B\n\nuse [ref]\n\n# C\n",
    },
    { name: "frontmatter", text: frontmatter, reusesFrom: frontmatter.indexOf("\n\n# Heading") },
    { name: "CRLF line ends", text: "# A\r\n\r\ntext\r\n\r\n# B\r\n\r\nmore\r\n" },
    { name: "CR-only line ends", text: "# A\r\rtext\r\r# B\r\rmore\r\n# C\r" },
    { name: "a footnote in the last piece", text: footnote, reusesFrom: footnote.length + 1 },
    {
      name: "a frontmatter closer at its last allowed line",
      text: lateFrontmatter,
      reusesFrom: lateFrontmatter.indexOf("\n\n# H"),
      cuts: [
        0,
        1,
        2,
        3,
        4,
        ...near(lateFrontmatter, "# inside", [-1, 0, 2, 8, 9]),
        ...near(lateFrontmatter, "x\n", [2, 200]),
        ...near(lateFrontmatter, "\n---\n", [-4, -2, -1, 0, 1, 2, 3]),
        ...near(lateFrontmatter, "\n\n# H", [0, 1, 2, 5, 6]),
        ...near(lateFrontmatter, "# I", [-2, 0, 2, 3]),
        lateFrontmatter.length,
      ],
    },
    {
      name: "a frontmatter closer past its last allowed line",
      text: noFrontmatter,
      cuts: [
        0,
        1,
        2,
        3,
        4,
        ...near(noFrontmatter, "# inside", [-1, 0, 2, 8, 9]),
        ...near(noFrontmatter, "x\n", [2, 200]),
        ...near(noFrontmatter, "# late", [-4, -2, -1, 0, 2, 6, 7, 8, 9, 10]),
        ...near(noFrontmatter, "\n\n# H", [0, 1, 2, 5, 6]),
        ...near(noFrontmatter, "# I", [-2, 0, 2, 3]),
        noFrontmatter.length,
      ],
    },
    {
      name: "definitions past the shared cap",
      text: cappedDefinitions,
      cuts: [
        ...near(cappedDefinitions, "# B", [0, 2]),
        ...near(cappedDefinitions, "[b]", [10, 410]),
        ...near(cappedDefinitions, "[c]", [3, 9]),
        ...near(cappedDefinitions, "# C", [0, 3]),
      ],
    },
    {
      name: "a footnote file crossing the whole-file limit",
      text: largeFootnoteText,
      cuts: [
        LARGE_MARKDOWN_CHUNK_MAX_CHARS - 7,
        LARGE_MARKDOWN_CHUNK_MAX_CHARS,
        LARGE_MARKDOWN_CHUNK_MAX_CHARS + 5,
        largeFootnoteText.length - 3,
      ],
    },
    {
      name: "a details piece held past the render limit",
      text: heldPastLimit,
      cuts: [
        ...near(heldPastLimit, "para", [0, 3, LARGE_MARKDOWN_CHUNK_MAX_CHARS - 20]),
        ...near(heldPastLimit, "\n\n</details>", [0, 1, 2, 3]),
        heldPastLimit.length - 2,
      ],
    },
    {
      name: "a finished text whose last line passes the render limit",
      text: finishedPastLimit,
      complete: true,
      cuts: [
        ...near(finishedPastLimit, "para", [0, 3, LARGE_MARKDOWN_CHUNK_MAX_CHARS - 20]),
        finishedPastLimit.length,
      ],
    },
  ])("splits $name as if split whole", ({ text, cuts, reusesFrom = 0, complete }) => {
    const whole = splitMarkdown(text, 8, complete);
    let streamed = splitMarkdown("", 8);
    for (const cut of cuts ?? Array.from({ length: text.length + 1 }, (_, index) => index)) {
      const previous = splitMarkdown(text.slice(0, cut), 8);
      const extended = extendMarkdownSplit(previous, text, 8, complete);
      expect(extended).toEqual(whole);
      if (cut >= reusesFrom) {
        for (const [index, chunk] of previous.chunks.slice(0, -1).entries()) {
          expect(extended.chunks[index]).toBe(chunk);
        }
      }
      streamed = extendMarkdownSplit(streamed, text.slice(0, cut), 8);
      expect(streamed).toEqual(previous);
    }
  });
});

describe("cutSourceLines", () => {
  it("cuts at line breaks, and inside a line only when it is too long", () => {
    expect(cutSourceLines("ab\ncd\nef", 5)).toEqual(["ab\ncd", "ef"]);
    expect(cutSourceLines("abcdefg\nh", 3)).toEqual(["abc", "def", "g\nh"]);
    expect(cutSourceLines("a\u{1F600}b", 2)).toEqual(["a", "\u{1F600}", "b"]);
    // A run too short for a surrogate pair still moves on.
    expect(cutSourceLines("\u{1F600}", 1).join("")).toBe("\u{1F600}");
  });
});

describe("markdownHeadingPiece", () => {
  // regression: a link to a heading in a piece the list had not mounted did not scroll
  it("finds the piece of a linked heading, numbering duplicates across the whole file", () => {
    const chunks = [
      "---\ntitle: Intro\n---\n# Intro\n\nSee [setup](#setup-1).",
      "## Setup\n\n```md\n# Setup\nSetup\n---\n```",
      "# Intro\n\nSetup\n=====",
      "## **Bold** [link](https://example.com) `snake_case` _em_\n\nIntro\n---\n\n- Intro\n---",
    ].map((text) => ({ text, lines: text.split("\n").length }));
    expect(markdownHeadingPiece(chunks, "intro")).toEqual({ index: 0, id: "intro" });
    expect(markdownHeadingPiece(chunks, "setup-1")).toEqual({ index: 2, id: "setup" });
    expect(markdownHeadingPiece(chunks, "bold-link-snake_case-em")).toEqual({
      index: 3,
      id: "bold-link-snake_case-em",
    });
    // Each piece renders alone, so it numbers its own duplicates from the start.
    expect(markdownHeadingPiece(chunks, "intro-2")).toEqual({ index: 3, id: "intro" });
    expect(markdownHeadingPiece(chunks, "intro-3")).toBeNull();
    // Rendered text decodes character references; code spans keep them literal.
    const entities = [{ text: "# Caf&eacute; &#x2014; `&amp;`", lines: 1 }];
    expect(markdownHeadingPiece(entities, "café--amp")).toEqual({ index: 0, id: "café--amp" });
    // A decoded underscore is text, never emphasis.
    const underscores = [{ text: "# &#95;init&#x5f;", lines: 1 }];
    expect(markdownHeadingPiece(underscores, "_init_")).toEqual({ index: 0, id: "_init_" });
    const crOnly = [{ text: "Intro\r\r## Setup\r\rText", lines: 5 }];
    expect(markdownHeadingPiece(crOnly, "setup")).toEqual({ index: 0, id: "setup" });
  });
});

describe("withMarkdownDefinitions", () => {
  const html = (text: string) => {
    const processor = unified().use(remarkParse).use(remarkRehype);
    return toHtml(processor.runSync(processor.parse(text)));
  };

  it("keeps the first document definition ahead of later chunk definitions", () => {
    const text = "[id]: /first\n\n" + "x".repeat(4100) + "\n\n# Next\n[id]: /later\n\n[id]";
    const { chunks, definitions } = splitMarkdown(text);
    expect(html(text)).toContain('href="/first"');
    expect(chunks).toHaveLength(2);
    expect(html(withMarkdownDefinitions(chunks[1]!.text, definitions))).toContain('href="/first"');
    expect(chunks.map((chunk) => chunk.text).join("\n")).toBe(text);
  });

  it("keeps frontmatter hidden and task offsets shifted by exactly the prefix", () => {
    const text = "\uFEFF---\r\ntitle: hidden\r\n---\r\n\r\n[ref]: /x\r\n\r\n- [ ] task";
    const { definitions } = splitMarkdown(text);
    const rendered = withMarkdownDefinitions(text, definitions);
    expect(html(rendered)).not.toContain("hidden");
    const list = unified()
      .use(remarkParse)
      .use(remarkGfm)
      .parse(rendered)
      .children.find((node) => node.type === "list");
    const marker = taskListMarkerOffset(rendered, list!.position!.start.offset!);
    expect(marker! - (definitions.length + 2)).toBe(text.indexOf("[ ]"));
  });

  it("keeps contained definitions across incremental resume and held wrapper rewinds", () => {
    const firstPart = `> [dup]: /first "${"a".repeat(200)}"\n\n# Mid\n\n`;
    const full = `${firstPart}> [dup]: /second "${"b".repeat(200)}"\n\n[other]: /other\n`;
    const initial = splitMarkdown(firstPart, 16);
    const extended = extendMarkdownSplit(initial, full, 16);
    expect(extended).toEqual(splitMarkdown(full, 16));
    expect(extended.definitions).toBe(`[dup]: </first> "${"a".repeat(200)}"\n[other]: /other`);

    const wrapped = [
      "<details>",
      "",
      "intro paragraph",
      "",
      "# Held",
      "",
      "> [after]: /kept",
      "",
      `para ${"x".repeat(LARGE_MARKDOWN_CHUNK_MAX_CHARS)}`,
      "",
      "</details>",
      "",
      "[Release][after]",
      "",
    ].join("\n");
    const rewound = splitMarkdown(wrapped, 16);
    expect(rewound.chunks.length).toBeGreaterThan(1);
    expect(rewound.definitions).toBe("[after]: </kept>");
  });
});

describe("chunked Markdown footnotes", () => {
  it.each([
    ["> [^1]: Footnote one\n> $$x = 1$$ continues the note.", false],
    ["> [^1]: Footnote one\n> $$x = 1$$ continues the note.", true],
    ["> [^1]: Footnote one\n$$x = 1$$ continues the note.", false],
    ["> [^1]: Footnote one\n$$x = 1$$ continues the note.", true],
  ] as const)(
    "keeps a quoted footnote line that starts with inline double-dollar math: %j, math %s",
    (note, math) => {
      const filler = "Filler words here. ".repeat(300);
      const { chunks, definitions, footnotes } = splitMarkdown(
        `Body ref[^1].\n\n${filler}\n\n${note}\n`,
        undefined,
        { math },
      );
      expect(chunks.length).toBeGreaterThan(1);
      expect(footnotes!.definitions).toBe(note);
      expect(buildMarkdownFootnotesSection(definitions, footnotes)?.text).toContain(
        "$$x = 1$$ continues the note.",
      );
    },
  );

  it("collects footnote definitions and per-chunk references across pieces", () => {
    const paragraphs = Array.from(
      { length: 60 },
      (_, i) =>
        `Paragraph ${i}. ${"Lorem ipsum dolor sit amet, consectetur adipiscing elit. ".repeat(2)}`,
    );
    const text = [
      "A footnote reference.[^1] Escaped \\[^1], code `[^1]`, [link](https://example.com/[^1]), HTML <?x [^1] ?><![CDATA[ [^1] ]]><!X [^1]>.",
      `[a](/u "See [^1]") [b](/u 'See [^1]') [c](/u (See [^1])) [d](<a b> "[^1]") [e]( /u#[^1] )`,
      "[f](https://en.wikipedia.org/wiki/Markdown_(markup)#[^1])",
      "",
      ...paragraphs.slice(0, 35).flatMap((p) => [p, ""]),
      'Second [ref[^note]](/u "[^1]") and repeat[^1].',
      "",
      ...paragraphs.slice(35).flatMap((p) => [p, ""]),
      "```md",
      "[^fake]: inside code fence",
      "```",
      "",
      "[^1]: The footnote text.",
      "    Second paragraph of footnote 1.",
      "",
      "[^note]: First note definition.",
      "",
      "[^note]: Duplicate ignored.",
    ].join("\n");

    const { chunks, definitions, footnotes } = splitMarkdown(text);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.map((chunk) => chunk.text).join("\n")).toBe(text);
    expect(footnotes).toBeDefined();
    expect(footnotes!.stubs).toBe("[^1]: .\n[^note]: .");
    expect(footnotes!.definitions).toBe(
      "[^1]: The footnote text.\n    Second paragraph of footnote 1.\n\n[^note]: First note definition.",
    );
    expect(footnotes!.chunkRefs.flat()).toEqual(["1", "note", "1"]);

    const firstRefChunk = footnotes!.chunkRefs.findIndex((refs) => refs.length > 0);
    const secondRefChunk = footnotes!.chunkRefs.findIndex(
      (refs, index) => index > firstRefChunk && refs.length > 0,
    );
    expect(firstRefChunk).toBe(0);
    expect(secondRefChunk).toBeGreaterThan(0);

    const preparedFirst = prepareMarkdownChunk(
      chunks[firstRefChunk]!.text,
      firstRefChunk,
      definitions,
      footnotes,
    );
    expect(preparedFirst.footnotesMode).toBe("omit");

    const preparedSecond = prepareMarkdownChunk(
      chunks[secondRefChunk]!.text,
      secondRefChunk,
      definitions,
      footnotes,
    );
    expect(preparedSecond.footnotesMode).toBe("omit-seeded");
    expect(preparedSecond.text).toContain("[^1]\n\n");

    const section = buildMarkdownFootnotesSection(definitions, footnotes)?.text;
    expect(section).toContain("[^1] [^note] [^1]");
    expect(section).toContain("Second paragraph of footnote 1.");
    expect(section).not.toContain("Duplicate ignored.");

    expect(findFootnoteRefChunkIndex(footnotes!, 1, 1)).toBe(firstRefChunk);
    expect(findFootnoteRefChunkIndex(footnotes!, 2, 1)).toBe(secondRefChunk);
    expect(findFootnoteRefChunkIndex(footnotes!, 1, 2)).toBe(secondRefChunk);
    expect(findFootnoteRefChunkIndex(footnotes!, 1, 3)).toBeNull();
  });

  it("keeps a footnote line that starts with inline double-dollar math in its definition", () => {
    const filler = "Filler words here. ".repeat(300);
    const text = `Body ref[^1].\n\n${filler}\n\n[^1]: Footnote one\n$$x = 1$$ continues the note.\n`;

    const { chunks, definitions, footnotes } = splitMarkdown(text);
    expect(chunks.length).toBeGreaterThan(1);
    expect(footnotes!.definitions).toBe("[^1]: Footnote one\n$$x = 1$$ continues the note.");
    expect(buildMarkdownFootnotesSection(definitions, footnotes)?.text).toContain(
      "$$x = 1$$ continues the note.",
    );
  });

  it.each(["[^1]: # Heading", "[^1]: Footnote one\n    # Heading"])(
    "leaves an inline double-dollar math paragraph after a footnote ending in a heading in the body: %j",
    (definition) => {
      const filler = "Filler words. ".repeat(500);
      const text = `Body ref[^1].\n\n${filler}\n\n${definition}\n$$x = 1$$ body reference[^2].\n\n[^2]: Second note.\n`;

      const { footnotes } = splitMarkdown(text);
      expect(footnotes!.chunkRefs).toEqual([["1"], ["2"]]);
      expect(footnotes!.definitions).toBe(`${definition}\n\n[^2]: Second note.`);
    },
  );

  it("keeps task list offsets exact when footnote seed prefix is prepended", () => {
    const filler = Array.from({ length: 40 }, (_, i) => `Section ${i} ${"x".repeat(120)}`).join(
      "\n\n",
    );
    const text = [
      "[site]: https://example.com",
      "",
      "Lead[^1] with [site].",
      "",
      filler,
      "",
      "- [ ] task in chunk with seeded ref[^1]",
      "",
      "[^1]: Footnote body.",
    ].join("\n");
    const { chunks, definitions, footnotes } = splitMarkdown(text);
    const taskChunkIndex = chunks.findIndex((chunk) => chunk.text.includes("- [ ] task"));
    expect(taskChunkIndex).toBeGreaterThan(0);
    const prepared = prepareMarkdownChunk(
      chunks[taskChunkIndex]!.text,
      taskChunkIndex,
      definitions,
      footnotes,
    );
    const list = unified()
      .use(remarkParse)
      .use(remarkGfm)
      .parse(prepared.text)
      .children.find((node) => node.type === "list");
    const marker = taskListMarkerOffset(prepared.text, list!.position!.start.offset!);
    let chunkStart = 0;
    for (let i = 0; i < taskChunkIndex; i++) {
      chunkStart += chunks[i]!.text.length + 1;
    }
    expect(chunkStart + marker! - prepared.offsetShift).toBe(text.indexOf("[ ]"));
  });

  it.each([
    ["a price range in a table", "| Price |\n| --- |\n| $5[^1]-$10 |", ["1"]],
    ["a price range before inline math", "Tickets cost $5[^1]-$10 and $x[^2]$.", ["1"]],
    ["a price range before double-dollar math", "$5[^1]-$10 and $$x[^2]$$.", ["1"]],
    ["a dollar before a code span", "Run echo $HOME[^1] and see `$PATH`", ["1"]],
    ["double dollars around a code span", "a $$ `x` [^1] $$", ["1"]],
    ["a comma closer at a line end", "$x[^1],$\nmore", []],
    ["a comma closer at a CRLF line end", "$x[^1],$\r\nmore", []],
    ["multiline double-dollar math before a footnote", "a $$x[^1]\ny$$ z[^2] $$", ["2"]],
    ["double dollars followed by a line ending", "a $$\n[^1]\ny$$ z", ["1"]],
    ["double dollars across a quoted blank line", "> a $$x[^1]\n>\n> y$$ z", ["1"]],
    ["multiline TeX math in prose", "See \\( x\n[^1] \\) and \\[\ny[^1]\n\\] plus[^2].", ["2"]],
    ["escaped backslash before TeX paren", "See \\\\( x[^1] \\) and real[^2].", ["1", "2"]],
    ["inline math pipes in body", "| a | b |\n| --- | --- |\n| $|x|$ | [^1] |", ["1"]],
    ["escaped pipe in body", "| a | b |\n| --- | --- |\n| x \\| y | [^1] |", ["1"]],
    [
      "math after a short HTML comment",
      "| a | b |\n| --- | --- |\n| <!--> $x|y$ --> | [^1] |",
      ["1"],
    ],
    [
      "footnote text inside TeX parens",
      "| a | b |\n| --- | --- |\n| `open | \\(x[^1]\\) | ` |",
      [],
    ],
    [
      "footnote after TeX brackets",
      "| a | b |\n| --- | --- |\n| `open | \\[x[^1]\\] [^1] | ` |",
      ["1"],
    ],
    ["double-dollar math pipes in body", "| a | b |\n| --- | --- |\n| $$|x|$$ | [^1] |", ["1"]],
    ["unclosed dollar before pipes", "| a | b |\n| --- | --- |\n| $|x | [^1] |", []],
    ["math pipes inside code span", "| `$|$` | b |\n| --- | --- |\n| y | z | [^1] |", ["1"]],
    [
      "math pipes inside link destination",
      "| [a](https://example.com/$|$) | b |\n| --- | --- |\n| y | z | [^1] |",
      ["1"],
    ],
    [
      "footnote after an unclosed angle link destination",
      "| a | b |\n| --- | --- |\n| [a](<x[^1]) | y |",
      ["1"],
    ],
    [
      "footnote after an empty angle destination with trailing characters",
      '| a | b |\n| --- | --- |\n| [a](<>[^1]) [b](<>x "[^1]") [c](<> "[^1]") | y |',
      ["1", "1"],
    ],
    [
      "math pipes inside autolink",
      "| <https://example.com/$|$> | b |\n| --- | --- |\n| y | z | [^1] |",
      ["1"],
    ],
    [
      "math pipes inside HTML text",
      '| <span data-x="$|$">a</span> | b |\n| --- | --- |\n| y | z | [^1] |',
      ["1"],
    ],
    [
      "numeric closer after single dollar",
      "| $x|y$2 | b |\n| --- | --- |\n| y | z | [^1] |",
      ["1"],
    ],
    ["URL in single-dollar math", "| $https://x|y$ | b |\n| --- | --- |\n| y | z | [^1] |", ["1"]],
    [
      "comma before single-dollar closer followed by text",
      "| $x|y,$z | b |\n| --- | --- |\n| y | z | [^1] |",
      ["1"],
    ],
    [
      "comma before closer followed by allowed punctuation",
      "| a | b |\n| --- | --- |\n| $x|y,$. | [^1] |",
      ["1"],
    ],
    [
      "math consuming HTML tag start before second math span",
      '| a | b |\n| --- | --- |\n| $<span title="$ $x|y$"> | [^1] |',
      ["1"],
    ],
    ["triple-dollar math pipes in body", "| a | b |\n| --- | --- |\n| $$$x|y$$$ | [^1] |", ["1"]],
    [
      "triple-dollar math with matching spaces",
      "| a | b |\n| --- | --- |\n| $$$ x|y $$$ | [^1] |",
      ["1"],
    ],
    [
      "triple-dollar math with mismatched spaces",
      "| a | b |\n| --- | --- |\n| $$$ x|y$$$ | [^1] |",
      [],
    ],
  ])("matches inline math footnote boundaries: %s", (_name, body, refs) => {
    const filler = "filler paragraph text.\n\n".repeat(10);
    const text = `${filler}${body}\n\n${filler}[^1]: note\n[^2]: hidden\n`;
    const parser = unified()
      .use(remarkParse)
      .use(remarkGfm)
      .use(remarkMath, { singleDollarTextMath: true })
      .use(remarkRehype);
    const html = toHtml(parser.runSync(parser.parse(text)));
    expect(
      Array.from(html.matchAll(/href="#user-content-fn-(\d+)"/g), (match) => match[1]),
    ).toEqual(refs);
    expect(splitMarkdown(text, 100).footnotes?.chunkRefs.flat() ?? []).toEqual(refs);
  });

  // The preview renders these as paragraphs; plain Remark would open display math, so no parity check.
  it("finds footnotes after a double-dollar opener whose closing line carries text", () => {
    const filler = "filler paragraph text.\n\n".repeat(10);
    const notes = "[^1]: note\n[^2]: hidden\n";
    const inline = `${filler}$$x[^2]\ny$$ z[^1]\n\n${filler}${notes}`;
    expect(splitMarkdown(inline, 100).footnotes?.chunkRefs.flat()).toEqual(["1"]);
    const code = `${filler}$$x\n\n    [^2]\n\n$$ z\n\nSee[^1].\n\n${filler}${notes}`;
    expect(splitMarkdown(code, 100).footnotes?.chunkRefs.flat()).toEqual(["1"]);
  });

  it.each([
    ["dollar math", "Tickets cost $5[^1]-$10 and $x[^2]+y$.", ["1", "2"]],
    ["TeX math in prose", "See \\( x[^1] \\) and \\[ y[^2] \\].", ["1", "2"]],
    ["TeX math in a table", "| a | b |\n| --- | --- |\n| \\([^1]\\) | $[^2]$ |", ["1", "2"]],
    ["a table pipe inside dollars", "| a | b |\n| --- | --- |\n| $x|y|[^2]z$ |\n\nSee[^1].", ["1"]],
    ["a self-closed double-dollar line", "$$ x[^1] $$\nthen[^2].", ["1", "2"]],
    ["prose after an unclosed double-dollar line", "$$ x\n\nthen[^1] and[^2].", ["1", "2"]],
  ])("matches footnotes in %s when math rendering is off", (_name, body, refs) => {
    const filler = "filler paragraph text.\n\n".repeat(10);
    const text = `${filler}${body}\n\n${filler}[^1]: note\n[^2]: other\n`;
    expect(splitMarkdown(text, 100, { math: false }).footnotes?.chunkRefs.flat()).toEqual(refs);
  });
});

describe("githubHeadingSlug", () => {
  it.each([
    ["Area of r²", "area-of-r"],
    ["Ⓜ\uFE0F Metro", "ⓜ\uFE0F-metro"],
    ["می\u200Cخواهم", "می\u200Cخواهم"],
  ])("slugs %j like GitHub", (heading, expected) => {
    expect(githubHeadingSlug(heading)).toBe(expected);
  });
});
