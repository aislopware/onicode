import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { describe, expect, it } from "vite-plus/test";

import {
  detectComposerTrigger,
  parseSideChatCommand,
  serializeComposerFileLink,
} from "./composerTrigger.ts";

interface MarkdownNode {
  readonly type: string;
  readonly value?: string;
  readonly children?: ReadonlyArray<MarkdownNode>;
}

function parsedLinkLabel(markdown: string): string | undefined {
  const find = (node: MarkdownNode): MarkdownNode | undefined =>
    node.type === "link" ? node : node.children?.map(find).find(Boolean);
  const link = find(unified().use(remarkParse).use(remarkGfm).parse(markdown) as MarkdownNode);
  const children = link?.children ?? [];
  return children.length === 1 && children[0]?.type === "text" ? children[0].value : undefined;
}

describe("detectComposerTrigger", () => {
  it.each(["\u3000", "\u00a0"])("detects completion after Unicode space %j", (space) => {
    for (const [token, kind, query] of [
      ["@src", "path", "src"],
      ["#123", "pull-request", "123"],
      ["$review", "skill", "review"],
      ["/model", "slash-command", "model"],
    ]) {
      const prefix = `日本語${space}`;
      const text = `${prefix}${token}`;
      expect(detectComposerTrigger(text, text.length)).toEqual({
        kind,
        query,
        rangeStart: prefix.length,
        rangeEnd: text.length,
      });
    }
  });

  it("finds the last space before a mention in long unbroken text", () => {
    const lengths = [1, 1022, 1023, 1024, 1025, 2047, 2048, 2049];
    for (const before of lengths) {
      for (const after of lengths) {
        const prefix = `${"b".repeat(before)} `;
        const text = `${prefix}@${"a".repeat(after)}`;
        expect(detectComposerTrigger(text, text.length)?.rangeStart).toBe(prefix.length);
      }
    }
  });

  it.each([
    ["Run /tmp/build.sh", "Run /tmp/build.sh".length],
    ["/etc/hosts", "/etc/hosts".length],
    ["Use /etc/hosts now", "Use /et".length],
    ["cmd /foo\\bar", "cmd /foo\\bar".length],
    ["/Windows\\System32", "/Windows\\System32".length],
  ])("keeps the path in %j out of the slash menu", (text, cursor) => {
    expect(detectComposerTrigger(text, cursor)).toBeNull();
  });

  it.each([
    ["/model", 0],
    ["Question\n/MODEL", 9],
  ])("offers typed %j as a slash command", (text, rangeStart) => {
    expect(detectComposerTrigger(text, text.length)).toEqual({
      kind: "slash-command",
      query: text.slice(rangeStart + 1),
      rangeStart,
      rangeEnd: text.length,
    });
  });

  it.each(["Use /", "Use /review"])("detects the inline slash token in %j", (text) => {
    expect(detectComposerTrigger(text, text.length)).toEqual({
      kind: "slash-command",
      query: text.slice(5),
      rangeStart: 4,
      rangeEnd: text.length,
    });
  });

  it.each([
    "Use/review",
    "https://example.com/review",
    "Use /review ",
    "@app/_components/table.tsx:266-271???",
    "Check @terminal-1:12",
    "Check @table.tsx:266.",
    "Check @app/_components/table.tsx:266-271.",
    "Check @table.tsx:266).",
    "Check @table.tsx:266...",
    "Check @table.tsx:266:10.",
    "Check @table.tsx:266:",
    "Check @table.tsx:266。",
    "Check @table.tsx:266🙂",
    "See @app.ts:42.",
  ])("does not trigger for %j", (text) =>
    expect(detectComposerTrigger(text, text.length)).toBeNull(),
  );

  it.each([
    ["Check @foo:123.ts", "foo:123.ts"],
    ["Check @foo:123.日本語", "foo:123.日本語"],
    ["Check @foo:123/bar", "foo:123/bar"],
    ["Check @foo:123/.", "foo:123/."],
    ["Check @a::123", "a::123"],
    ["Check @src/table.tsx", "src/table.tsx"],
  ])("still detects a path trigger for %j", (text, query) => {
    expect(detectComposerTrigger(text, text.length)).toEqual({
      kind: "path",
      query,
      rangeStart: "Check ".length,
      rangeEnd: text.length,
    });
  });

  it.each([
    ["", "", ""],
    ["Compare ", "8737", ""],
    ["Compare (", "", ")"],
    ["Compare(", "fix-name", ")"],
    ["((", "fix_name", "))"],
    ["[", "8737", "]"],
    ["{", "8737", "}"],
    ["【", "修正", "】"],
  ])("keeps brackets outside the PR range after %j", (prefix, query, suffix) => {
    const text = `${prefix}#${query}`;
    expect(detectComposerTrigger(`${text}${suffix}`, text.length)).toEqual({
      kind: "pull-request",
      query,
      rangeStart: prefix.length,
      rangeEnd: text.length,
    });
  });

  it.each([
    "# Heading",
    "#\u0301",
    "issue#123",
    "https://example.com/#123",
    "(#123)",
    "[issue#123",
    "[#_fix",
    "]#123",
  ])("does not detect a pull request in %j", (text) => {
    expect(detectComposerTrigger(text, text.length)).toBeNull();
  });

  it.each(["$", ":", "€", "𑿝"])("detects %s skill prefixes and their source range", (prefix) => {
    const text = `Use ${prefix}review`;
    expect(detectComposerTrigger(text, text.length)).toEqual({
      kind: "skill",
      query: "review",
      rangeStart: 4,
      rangeEnd: text.length,
    });
  });

  it("detects a skill right after full-width punctuation", () => {
    const text = "请用，$review";
    expect(detectComposerTrigger(text, text.length)).toEqual({
      kind: "skill",
      query: "review",
      rangeStart: "请用，".length,
      rangeEnd: text.length,
    });
    expect(detectComposerTrigger("价格，$5", "价格，$5".length)).toBeNull();
  });

  it("detects a path right after full-width punctuation", () => {
    const text = "请看，@src";
    expect(detectComposerTrigger(text, text.length)).toEqual({
      kind: "path",
      query: "src",
      rangeStart: "请看，".length,
      rangeEnd: text.length,
    });
  });

  it("picks the last eligible @ boundary after full-width punctuation while keeping punctuation inside filenames", () => {
    const secondAfterLineRef = "请看，@a.ts:12，@src";
    expect(detectComposerTrigger(secondAfterLineRef, secondAfterLineRef.length)).toEqual({
      kind: "path",
      query: "src",
      rangeStart: "请看，@a.ts:12，".length,
      rangeEnd: secondAfterLineRef.length,
    });

    const multiplePaths = "@a.ts，@b.ts，@src/index.ts";
    expect(detectComposerTrigger(multiplePaths, multiplePaths.length)).toEqual({
      kind: "path",
      query: "src/index.ts",
      rangeStart: "@a.ts，@b.ts，".length,
      rangeEnd: multiplePaths.length,
    });

    const filenameWithFullWidthPunctuation = "@报告（最终）.md";
    expect(
      detectComposerTrigger(
        filenameWithFullWidthPunctuation,
        filenameWithFullWidthPunctuation.length,
      ),
    ).toEqual({
      kind: "path",
      query: "报告（最终）.md",
      rangeStart: 0,
      rangeEnd: filenameWithFullWidthPunctuation.length,
    });

    const secondFilenameWithFullWidthPunctuation = "请看，@a.ts，@报告（最终）.md";
    expect(
      detectComposerTrigger(
        secondFilenameWithFullWidthPunctuation,
        secondFilenameWithFullWidthPunctuation.length,
      ),
    ).toEqual({
      kind: "path",
      query: "报告（最终）.md",
      rangeStart: "请看，@a.ts，".length,
      rangeEnd: secondFilenameWithFullWidthPunctuation.length,
    });

    const pathWithInnerAt = "@foo/bar@2x.png";
    expect(detectComposerTrigger(pathWithInnerAt, pathWithInnerAt.length)).toEqual({
      kind: "path",
      query: "foo/bar@2x.png",
      rangeStart: 0,
      rangeEnd: pathWithInnerAt.length,
    });

    expect(
      detectComposerTrigger("请看，@a.ts:12，@b.ts:34", "请看，@a.ts:12，@b.ts:34".length),
    ).toBeNull();

    const manyAts = `${"a@".repeat(500)}foo`;
    expect(detectComposerTrigger(manyAts, manyAts.length)).toBeNull();
  });

  it.each([
    "budget $9.99",
    "only $.99",
    "about €20",
    "raise $10k",
    "$1,000",
    "£2e6",
    "raise $10k.",
    "*about $20/month*",
    "**Total: $5**",
    "~~was $10~~",
    'it costs "around $5k"',
    "it costs “around $5k”",
    "budget $5k…",
    "es kostet „rund €50“",
    "es kostet »rund €50«",
    "a £1.2bn",
    "about $40mn",
    "worth $3tn.",
    "a £1.2BN",
    "about $40MN",
    "worth $3TN.",
    "only $5+tax",
    "£20+VAT/month",
    "at 12:30",
    "smile :)",
    "pause :...",
  ])("does not open the skill menu for the amount in %j", (text) =>
    expect(detectComposerTrigger(text, text.length)).toBeNull(),
  );

  it.each(["$", ":", "$1password", "$2fa", ":2fa", ":123"])(
    "still detects the skill prefix %j",
    (text) => {
      expect(detectComposerTrigger(text, text.length)).toMatchObject({
        kind: "skill",
        query: text.slice(1),
      });
    },
  );
});

describe("serializeComposerFileLink", () => {
  it("encodes markdown-sensitive destination characters", () => {
    expect(serializeComposerFileLink("docs/My File (draft).md")).toBe(
      "[My File (draft).md](docs/My%20File%20%28draft%29.md)",
    );
  });

  it("supports windows paths", () => {
    expect(serializeComposerFileLink("C:\\repo\\src\\index.ts")).toBe(
      "[index.ts](C:%5Crepo%5Csrc%5Cindex.ts)",
    );
  });

  it.each([
    ["pkg/__init__.py", "__init__.py"],
    ["notes/*draft*.md", "*draft*.md"],
    ["notes/[TODO].md", "[TODO].md"],
    ["notes/~~draft~~.md", "~~draft~~.md"],
    ["notes/&#91;TODO&#93;.md", "&#91;TODO&#93;.md"],
    ["src/a` b `.txt", "a` b `.txt"],
    ["src/a<T>.ts", "a<T>.ts"],
    ["src/a<x@y.com>b.ts", "a<x@y.com>b.ts"],
  ])("renders the mention of %j with its file name as the label", (path, basename) => {
    expect(parsedLinkLabel(serializeComposerFileLink(path))).toBe(basename);
  });
});

describe("parseSideChatCommand", () => {
  it("reads an optional prompt after /side or /btw", () => {
    expect(parseSideChatCommand("/side")).toEqual({ prompt: "" });
    expect(parseSideChatCommand("  /SIDE  why does this fail?\nline two ")).toEqual({
      prompt: "why does this fail?\nline two",
    });
    expect(parseSideChatCommand("/btw check @src/a.ts")).toEqual({ prompt: "check @src/a.ts" });
  });

  it("reads /side after context added to an empty composer, and keeps that context", () => {
    const terminal = "[Terminal 1 lines 1-4](oni-context://v1/terminal/term-1)";
    const file = "[log.txt](oni-context://v1/file/file-1)";
    expect(parseSideChatCommand(`${terminal} /side why did this fail?`)).toEqual({
      prompt: `${terminal} why did this fail?`,
    });
    expect(parseSideChatCommand(`${terminal} ${file}\n/btw`)).toEqual({
      prompt: `${terminal} ${file}`,
    });
    expect(parseSideChatCommand(`${terminal} ask /side later`)).toBeNull();
    expect(parseSideChatCommand("[notes](https://example.com) /side why?")).toBeNull();
  });

  it("keeps the first line's indentation of a fragment on the lines after /side", () => {
    expect(parseSideChatCommand('/side\n    if ready:\n        print("go")\n')).toEqual({
      prompt: '    if ready:\n        print("go")',
    });
    expect(parseSideChatCommand("/btw \n\n  retries: 3\n  timeout: 30")).toEqual({
      prompt: "  retries: 3\n  timeout: 30",
    });
  });
});
