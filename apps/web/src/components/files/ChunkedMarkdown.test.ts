import { splitMarkdown } from "@onicode/shared/markdownChunks";
import { countThreadSearchOccurrences } from "@onicode/shared/threadSearch";
import { expect, it } from "vite-plus/test";
import { wordsHast } from "~/markdown/wordsHast";
import { renderedMarkdownFragmentId } from "~/components/chat/markdownFragments";
import {
  chunkedMarkdownFragmentIds,
  renderedMarkdownText,
  resolveChunkedMarkdownTarget,
} from "./ChunkedMarkdown";

const count = (
  markdown: string,
  query: string,
  extensions?: Parameters<typeof renderedMarkdownText>[3],
) =>
  countThreadSearchOccurrences(
    renderedMarkdownText(markdown, false, { cwd: "/repo", dir: "/repo" }, extensions),
    query,
  );

it("counts a phrase across repeated spaces in a block, but not across two blocks", () => {
  expect(count("Please deploy  Café today", "deploy Café")).toBe(1);
  expect(count("deploy\n\nCafé", "deploy Café")).toBe(0);
});

it("skips the footnotes label that only screen readers get", () => {
  const markdown = "Release notes are out.[^1]\n\n[^1]: Footnotes live here.";
  expect(count(markdown, "notes")).toBe(2);
  expect(count(markdown, "Footnotes")).toBe(1);
  expect(count("[^1]\n\n[^1]: Detail here.", "Footnotes", { footnotes: "only" })).toBe(0);
  expect(count("[^1]\n\n[^1]: Detail here.", "Detail", { footnotes: "only" })).toBe(1);
});

it("searches a descriptive file link's label, not its hidden filename", () => {
  const markdown = "[Get the `notes.ts` packet](/repo/cases.zip) and [notes.ts](/repo/notes.ts)";
  expect(renderedMarkdownText(markdown, false, { cwd: "/repo", dir: "/repo" })).toBe(
    "Get the notes.ts packet and notes.ts",
  );
  expect(
    renderedMarkdownText("[Get ![the manifest](./manifest.json)](/repo/cases.zip)", false, {
      cwd: "/repo",
      dir: "/repo",
    }),
  ).toBe("Get the manifest");
});

it.each([
  { windowsDrivePaths: false, text: "See C:\\ci\\src\\app.ts, c:\\x\\app.ts and app.ts." },
  { windowsDrivePaths: true, text: "See app.ts · ci/src, app.ts · c:/x and app.ts · repo/src." },
])("keeps inline drive paths as code when windowsDrivePaths is $windowsDrivePaths", (row) => {
  const markdown = "See `C:\\ci\\src\\app.ts`, `c:\\x\\app.ts` and `src/app.ts`.";
  expect(
    renderedMarkdownText(markdown, false, {
      cwd: "/repo",
      dir: "/repo",
      windowsDrivePaths: row.windowsDrivePaths,
    }),
  ).toBe(row.text);
});

const fragmentHast = (markdown: string) =>
  wordsHast(markdown, {
    math: false,
    breaks: false,
    escapeHtml: false,
    insights: false,
    extensions: {},
  });

function splitDoc(markdown: string) {
  return splitMarkdown(markdown, undefined, { math: false, mathHtmlBlocks: true });
}

function resolveDocTarget(markdown: string, href: string) {
  const { chunks, footnotes } = splitDoc(markdown);
  return {
    chunks,
    target: resolveChunkedMarkdownTarget({
      href,
      chunks,
      footnotes,
      footnotesIndex: footnotes ? chunks.length : null,
    }),
  };
}

it.each([false, true])(
  "resolves literal heading IDs without confusing them with aliases (split: %s)",
  (split) => {
    const padding = split ? "Words. ".repeat(870) + "\n\n" : "";
    const markdown = "# Deployment\n\n" + padding + "# User Content Deployment\n";
    const { chunks, target: deploy } = resolveDocTarget(markdown, "#deployment");
    expect(chunks.length > 1).toBe(split);
    expect(deploy).toEqual({ index: 0, id: "deployment" });
    expect(resolveDocTarget(markdown, "#user-content-deployment").target).toEqual({
      index: chunks.length - 1,
      id: "user-content-deployment",
    });
  },
);

it("preserves legacy aliases but does not treat an empty fallback as a match", () => {
  expect(resolveDocTarget("# Deployment", "#user-content-deployment").target).toEqual({
    index: 0,
    id: "deployment",
  });
  expect(resolveDocTarget("# User Content Deployment", "#deployment").target).toEqual({
    index: 0,
    id: "user-content-deployment",
  });
  expect(resolveDocTarget("# User Content", "#user-content-user-content-").target).toBeNull();
  // Legacy fallback handles repeated user-content- prefixes and preserves document order.
  expect(resolveDocTarget("# User Content User Content Foo", "#foo").target).toEqual({
    index: 0,
    id: "user-content-user-content-foo",
  });
  expect(
    resolveDocTarget(
      "# User Content Deployment\n\n# Deployment",
      "#user-content-user-content-deployment",
    ).target,
  ).toEqual({
    index: 0,
    id: "user-content-deployment",
  });
});

it("prefers exact decoded heading IDs when falling through from a missing footnote link", () => {
  const markdown = [
    "Note[^a].",
    "Words. ".repeat(1100),
    "# fn-2",
    "# User Content fn-2",
    "[^a]: Only note.",
  ].join("\n\n");
  const { chunks, footnotes } = splitDoc(markdown);
  expect(footnotes).toBeDefined();
  expect(
    resolveChunkedMarkdownTarget({
      href: "#fn-2",
      chunks,
      footnotes,
      footnotesIndex: chunks.length,
    }),
  ).toEqual({
    index: chunks.length - 1,
    id: "fn-2",
  });
});

it("uses the file preview lookup IDs for both directions of a footnote link and ignores missing notes", () => {
  const tree = fragmentHast("See note[^a].\n\n[^a]: Details.");
  const hrefs = new Set<string>();
  const ids = new Set<string>();
  function visit(node: typeof tree | (typeof tree.children)[number]) {
    if (node.type === "element") {
      if (typeof node.properties.href === "string") hrefs.add(node.properties.href);
      if (typeof node.properties.id === "string") {
        ids.add(renderedMarkdownFragmentId(node.properties.id));
      }
    }
    if ("children" in node) {
      for (const child of node.children) visit(child);
    }
  }
  visit(tree);
  expect([...hrefs]).toEqual(["#user-content-fn-1", "#user-content-fnref-1"]);
  const note = chunkedMarkdownFragmentIds("#user-content-fn-1", true);
  const backlink = chunkedMarkdownFragmentIds("#user-content-fnref-1", true);
  expect(note.isFootnoteTarget).toBe(true);
  expect(backlink.refMatch?.[1]).toBe("1");
  expect(note.id).toBe("user-content-fn-1");
  expect(backlink.id).toBe("user-content-fnref-1");
  expect(ids.has(note.id)).toBe(true);
  expect(ids.has(backlink.id)).toBe(true);

  // A missing note does not claim the footnotes row, while an existing note routes there.
  const file = [
    "[Jump](#user-content-fn-2)",
    "Words. ".repeat(180),
    '<span id="fn-2">Target</span>',
    "Note[^a].",
    "More. ".repeat(1100),
    "# End",
    "[^a]: Only note.",
  ].join("\n\n");
  const { chunks, footnotes } = splitDoc(file);
  expect(chunks.length).toBeGreaterThan(1);
  expect(
    resolveChunkedMarkdownTarget({
      href: "#user-content-fn-2",
      chunks,
      footnotes,
      footnotesIndex: chunks.length,
    }),
  ).toBeNull();
  expect(
    resolveChunkedMarkdownTarget({
      href: "#user-content-fn-1",
      chunks,
      footnotes,
      footnotesIndex: chunks.length,
    }),
  ).toEqual({
    index: chunks.length,
    id: "user-content-fn-1",
  });
});
