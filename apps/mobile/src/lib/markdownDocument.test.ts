import { describe, expect, it } from "vite-plus/test";

import { splitMarkdown } from "@onicode/shared/markdownChunks";

import { ENRICHED_INLINE_FILE_LINK_REGEX } from "./enrichedLinkPresentation";
import {
  inlineMarkdownImageHrefs,
  markdownForNativeRendering,
  markdownWithFileEmbeds,
  markdownWithImageRevisions,
  parseMarkdownDocument,
  splitMarkdownFootnotes,
  splitMarkdownPiece,
  withoutImageRevision,
} from "./markdownDocument";
import { parseEnrichedMarkdown } from "./parseEnrichedMarkdown.test-support";

const BOM = "\uFEFF";
const render = (markdown: string) =>
  markdownForNativeRendering(markdown, ENRICHED_INLINE_FILE_LINK_REGEX);
const embed = (markdown: string) =>
  markdownWithFileEmbeds(markdown, (href) => (href.endsWith(".pdf") ? "report.pdf" : null))
    .markdown;

it.each([
  ["LF", "\n"],
  ["CRLF", "\r\n"],
])("links an inline file path split by %s", async (_name, separator) => {
  const markdown = "`/home/alice/my" + separator + "report.pdf`";
  const tree = await parseEnrichedMarkdown(render(markdown));
  expect(tree.children?.[0]?.children?.[0]).toMatchObject({
    type: "Link",
    attributes: { url: "/home/alice/my report.pdf" },
  });
});

it("links an inline file path after an unmatched backtick", async () => {
  const tree = await parseEnrichedMarkdown(render("a ` b\n\n`/home/alice/my\nreport.pdf`"));
  expect(tree.children?.[1]?.children?.[0]).toMatchObject({
    type: "Link",
    attributes: { url: "/home/alice/my report.pdf" },
  });
});

it("links an inline file path split across blockquote lines", async () => {
  const tree = await parseEnrichedMarkdown(render("> `/home/alice/my\n> report.pdf`"));
  expect(tree.children?.[0]?.children?.[0]?.children?.[0]).toMatchObject({
    type: "Link",
    attributes: { url: "/home/alice/my report.pdf" },
  });
});

describe("a leading byte-order mark", () => {
  it.each([
    ["HTML links", render, 'Hello <a href="https://example.com">world</a>!'],
    ["HTML link labels", render, '<a href="https://example.com">a[b]</a>'],
    ["HTML links after a bang", render, '!<a href="https://example.com">world</a>'],
    ["inline file links", render, "See `src/app.ts` now"],
    ["prose file paths", render, "See /tmp/notes.md"],
    ["table breaks", render, "Intro\n| a | b |\n| - | - |\n| 1 | 2 |"],
    ["Windows path destinations", render, "Open [app](C:\\work\\app.ts) now"],
    ["angled Windows path destinations", render, "Open [app](<C:\\work\\app.ts>) now"],
    ["image paragraphs", render, "Caption\n![shot](https://example.com/a.png)"],
    ["file embeds", embed, "See ![doc](files/report.pdf) now"],
    ["CJK-bounded autolinks", render, "参考链接：https://example.com/a"],
  ])("leaves %s where they are", (_name, transform, markdown) => {
    expect(transform(markdown)).not.toBe(markdown);
    expect(transform(`${BOM}${markdown}`)).toBe(`${BOM}${transform(markdown)}`);
  });

  it("is kept when the rewrite ends in a second table-break pass", () => {
    const markdown = "Intro text\n| a | c |\n|---|---|\n| `./a\\|b.ts` | b |";
    const rendered = render(markdown);
    expect(rendered).toContain("Intro text\n\n| a | c |");
    const table = parseMarkdownDocument(rendered).children[1];
    expect(table?.type === "table" && table.children[1]?.children).toMatchObject([
      { children: [{ type: "link", url: "./a|b.ts", children: [{ value: "./a|b.ts" }] }] },
      { children: [{ type: "text", value: "b" }] },
    ]);
    expect(render(`${BOM}${markdown}`)).toBe(`${BOM}${rendered}`);
  });
});

describe("footnotes", () => {
  it("number references and list the definitions they use at the end", () => {
    expect(
      render(
        "One[^b] and two[^a], one again[^b], [^missing].\n\n[^a]: Ay\n    more.\n\n[^b]: Bee.\n\n[^unused]: Gone.",
      ),
    ).toBe("One¹ and two², one again¹, [^missing].\n\n---\n\n1. Bee.\n2. Ay\n   more.");
  });

  it("list a definition nested in another as its own note", () => {
    expect(render("Text[^a].\n\n[^a]: Outer[^b].\n\n    [^b]: Inner.\n\n    More of b.\n")).toBe(
      "Text¹.\n\n---\n\n1. Outer².\n2. Inner.\n\n   More of b.",
    );
    // A nested definition can end the outer note's last block, here a list item.
    expect(render("Text[^a].\n\n[^a]: Outer[^b].\n\n    - Item.\n\n      [^b]: Inner.\n")).toBe(
      "Text¹.\n\n---\n\n1. Outer².\n\n   - Item.\n2. Inner.",
    );
  });

  it("leave a call inside raw HTML literal, as desktop and GitHub do", () => {
    const rendered = render("<div>Raw[^a]</div>\n\nText[^b].\n\n[^a]: Ay.\n\n[^b]: Bee.");
    expect(rendered).toContain("Raw[^a]");
    expect(rendered).toMatch(/Text¹\.\n\n---\n\n1\. Bee\.$/);
  });

  it("close an unfinished fence before the list", () => {
    expect(render("Note[^1].\n\n[^1]: Detail.\n\n```ts\nconst a = 1;")).toBe(
      "Note¹.\n\n```ts\nconst a = 1;\n```\n\n---\n\n1. Detail.",
    );
  });

  it("number across the pieces of a split file and list once after the last", () => {
    const split = splitMarkdown(
      "First[^b] para.\n\nSecond[^a] para.\n\nThird[^b] para.\n\n[^a]: Ay.\n\n[^b]: Bee.\n",
      16,
      true,
    );
    expect(split.footnotes).toBeDefined();
    // The native renderer drops the HTML comment that closes the stub definitions.
    const pieces = split.chunks.map((_chunk, index) =>
      splitMarkdownPiece(split, index).replace("<!-- -->", "").trim(),
    );
    expect(pieces.filter(Boolean).join("\n\n")).toBe(
      "First¹ para.\n\nSecond² para.\n\nThird¹ para.",
    );
    expect(splitMarkdownFootnotes(split)).toBe("---\n\n1. Bee.\n2. Ay.");
  });
});

describe("image revisions", () => {
  it("give each image native draws inline a new href, written as authored, and no block image", () => {
    const markdown = [
      "![block](a.png)",
      "",
      "> ![quoted](a.png)",
      "",
      "> [!NOTE]",
      "> ![noted](a.png)",
      "",
      'See ![inline](b.png "Shot") here.',
      "",
      "![first](c.png) then text",
      "",
      "- ![listed](d.png)",
      "",
      "By ![ref][shot] reference.",
      "",
      "At ![drive](<C:\\\\work\\\\.onicode\\\\e.png>) too.",
      "",
      '[shot]: <f.png> "Ref"',
    ].join("\n");
    const hrefs = ["b.png", "c.png", "d.png", "f.png", "C:\\work\\.onicode\\e.png"];
    expect(inlineMarkdownImageHrefs(markdown)).toEqual(hrefs);
    const revised = markdownWithImageRevisions(
      markdown,
      new Map(["a.png", ...hrefs].map((href) => [href, "k"])),
    );
    expect(revised).toBe(
      markdown
        .replace('b.png "', 'b.png#oni-image=k "')
        .replace("c.png)", "c.png#oni-image=k)")
        .replace("d.png)", "d.png#oni-image=k)")
        .replace("![ref][shot]", '![ref](<f.png#oni-image=k> "Ref")')
        .replace("e.png>", "e.png#oni-image=k>"),
    );
    expect(withoutImageRevision("b.png#oni-image=k")).toBe("b.png");
  });
});

describe("CJK emphasis", () => {
  it("closes next to CJK punctuation, as desktop and the native renderer do", () => {
    const [strong, strike] = parseMarkdownDocument("**「重要」**です\n\n~~「削除」~~です").children;
    expect(strong).toMatchObject({
      children: [{ type: "strong" }, { type: "text", value: "です" }],
    });
    expect(strike).toMatchObject({
      children: [{ type: "delete" }, { type: "text", value: "です" }],
    });
  });
});

describe("bare URLs next to CJK text", () => {
  it.each([
    [
      "参考链接：https://github.com/aislopware/onicode",
      "参考链接：<https://github.com/aislopware/onicode>",
    ],
    ["（https://github.com/aislopware/onicode）", "（<https://github.com/aislopware/onicode>）"],
    [
      "详见 https://github.com/aislopware/onicode，这里有说明",
      "详见 <https://github.com/aislopware/onicode>，这里有说明",
    ],
    ["见https://example.com/a?b=1。", "见<https://example.com/a?b=1>。"],
    [
      "**https://example.com**，和 https://a.com，https://b.com",
      "**https://example.com**，和 <https://a.com>，<https://b.com>",
    ],
    [
      "| 链接 |\n| - |\n| 见：https://example.com |",
      "| 链接 |\n| - |\n| 见：<https://example.com> |",
    ],
  ])("are wrapped for the native renderer: %s", (markdown, expected) => {
    expect(render(markdown)).toBe(expected);
  });

  it.each([
    "Control: see https://github.com/aislopware/onicode here",
    "中文 https://example.com 中文",
    "参考：<https://example.com>",
    "参考：[link](https://example.com)",
    "参考：`https://example.com`",
    "参考：www.example.com",
    "$参考：https://example.com$",
    "$$\n参考：https://example.com\n$$",
    "| 价格 |\n| - |\n| $参考：https://example.com$ |",
    "\\(\\text{参考：https://example.com } + x\\)",
    "\\[\\text{参考：https://example.com } + x\\]",
    "\\[\n\\text{参考：https://example.com } + x\n\\]",
  ])("are left alone when md4c already decides them: %s", (markdown) => {
    expect(render(markdown)).toBe(markdown);
  });
});
