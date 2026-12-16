import type { Element, Root } from "hast";
import { describe, expect, it } from "vite-plus/test";

import { wordsHast } from "~/markdown/wordsHast";
import {
  pullRequestCommentPreview,
  pullRequestFootnoteExtensions,
  pullRequestMarkdownExtensions,
  splitPullRequestBody,
  type PullRequestBodySegment,
} from "./pullRequestMarkdown.logic";

function links(markdown: string) {
  const extensions = pullRequestMarkdownExtensions({
    provider: "github",
    url: "https://github.com/team/repo/pull/8",
  });
  const tree = wordsHast(markdown, {
    math: false,
    breaks: false,
    escapeHtml: false,
    insights: false,
    extensions,
  });
  const found: Array<[string, unknown, unknown]> = [];
  const visit = (node: Root | Element) => {
    for (const child of node.children) {
      if (child.type !== "element") continue;
      if (child.tagName === "a") {
        const label = child.children[0];
        found.push([
          label?.type === "text" ? label.value : "",
          child.properties.href,
          child.properties.dataPullRequestAutolink,
        ]);
      }
      visit(child);
    }
  };
  visit(tree);
  return found;
}

function renderFootnotes(segment: PullRequestBodySegment) {
  if (segment.kind !== "markdown") return { anchors: [], text: "" };
  const tree = wordsHast(segment.text, {
    math: false,
    breaks: false,
    escapeHtml: false,
    insights: false,
    extensions: pullRequestFootnoteExtensions(undefined, segment.footnotes!),
  });
  const anchors: Array<[unknown, unknown]> = [];
  let text = "";
  const visit = (node: Root | Element) => {
    for (const child of node.children) {
      if (child.type === "text") text += child.value;
      if (child.type !== "element") continue;
      if (child.tagName === "a") anchors.push([child.properties.id, child.properties.href]);
      visit(child);
    }
  };
  visit(tree);
  return { anchors, text };
}

describe("splitPullRequestBody", () => {
  it("numbers footnotes across lifted video once, from one trailing section", () => {
    const body = [
      "See[^a].",
      "https://example.com/demo.mp4",
      "    npm test",
      "Also[^b] and[^a] [docs](https://example.com).",
      "> [^a]: First note",
      "- [^b]: Second note",
    ].join("\n\n");
    const segments = splitPullRequestBody(body);
    expect(segments.map((segment) => [segment.kind, segment.footnotes])).toEqual([
      ["markdown", "omit"],
      ["attachment", undefined],
      ["markdown", "omit-seeded"],
      ["markdown", "only"],
    ]);
    const rendered = segments.map(renderFootnotes);
    expect(rendered[0]!.anchors).toEqual([
      ["user-content-user-content-fnref-1", "#user-content-fn-1"],
    ]);
    expect(rendered[2]!.anchors).toEqual([
      ["user-content-user-content-fnref-2", "#user-content-fn-2"],
      ["user-content-user-content-fnref-1-2", "#user-content-fn-1"],
      [undefined, "https://example.com"],
    ]);
    expect(rendered[2]!.text).toContain("npm test");
    expect(rendered[3]!.anchors.map(([, href]) => href)).toEqual([
      "#user-content-fnref-1",
      "#user-content-fnref-1-2",
      "#user-content-fnref-2",
    ]);
    expect(rendered[3]!.text).toContain("First note");
    expect(rendered[3]!.text).toContain("Second note");

    const after = segments[2];
    const offset =
      after?.kind === "markdown" ? after.sourceOffset + after.text.indexOf("Also") : -1;
    expect(offset).toBe(body.indexOf("Also"));
  });

  it("numbers a footnote cited in a media table cell where the cell sits", () => {
    const table = ["<table>", "<tr><td>", "", "Before[^a]", "", "</td><td>", ""];
    const video = ["https://example.com/after.mp4", "", "</td></tr>", "</table>", ""];
    const body = [...table, ...video, "Then[^b].", "", "[^a]: First", "", "[^b]: Second"];
    const segments = splitPullRequestBody(body.join("\n"));
    const cell = segments[0]?.kind === "table" ? segments[0].rows[0]![0]!.segments[0]! : null;
    expect(renderFootnotes(cell!).anchors).toEqual([
      ["user-content-user-content-fnref-1", "#user-content-fn-1"],
    ]);
    expect(renderFootnotes(segments[1]!).anchors).toEqual([
      ["user-content-user-content-fnref-2", "#user-content-fn-2"],
    ]);
    expect(renderFootnotes(segments[2]!).text).toMatch(/First.*Second/su);

    const cellOnly = [...table, ...video, "[^a]: First"].join("\n");
    expect(renderFootnotes(splitPullRequestBody(cellOnly).at(-1)!).text).toContain("First");

    // GitHub reads a cell with no blank lines as raw HTML, so it cites nothing.
    const raw = ["<table>", "<tr><td>Before[^a]</td><td>", "", ...video, "Then[^a] and[^b]."];
    const rawCell = splitPullRequestBody(
      [...raw, "", "[^a]: First", "", "[^b]: Second"].join("\n"),
    );
    expect(rawCell[0]?.kind === "table" && rawCell[0].rows[0]![0]!.segments[0]).toMatchObject({
      text: "Before[^a]",
    });
    expect(renderFootnotes(rawCell[1]!).anchors).toEqual([
      ["user-content-user-content-fnref-1", "#user-content-fn-1"],
      ["user-content-user-content-fnref-2", "#user-content-fn-2"],
    ]);
  });

  it("keeps a media table cell in Markdown after lifted media", () => {
    const cell = (open: string) =>
      [
        `<table>\n<tr><td>${open}https://example.com/demo.mp4\nAfter[^a]\n\n</td></tr>\n</table>`,
        "Then[^b].",
        "[^a]: First",
        "[^b]: Second",
      ].join("\n\n");
    const segments = splitPullRequestBody(cell("\n\n"));
    const after = segments[0]?.kind === "table" ? segments[0].rows[0]![0]!.segments[1]! : null;
    expect(renderFootnotes(after!).anchors).toEqual([
      ["user-content-user-content-fnref-1", "#user-content-fn-1"],
    ]);
    expect(renderFootnotes(segments[1]!).anchors).toEqual([
      ["user-content-user-content-fnref-2", "#user-content-fn-2"],
    ]);
    expect(renderFootnotes(segments[2]!).text).toMatch(/First.*Second/su);

    // Without a blank line the cell stays raw HTML across the video.
    const raw = splitPullRequestBody(cell("\n"));
    expect(renderFootnotes(raw[1]!).anchors).toEqual([
      ["user-content-user-content-fnref-1", "#user-content-fn-1"],
    ]);
  });
});

describe("pullRequestMarkdownExtensions", () => {
  it("links the host's references in prose and leaves links and code alone", () => {
    expect(
      links(
        'Fixes #12 in **abcdef1**. [#13](https://example.com) `#14` <code>#15</code> <a href="https://example.com">#16</a> #17',
      ),
    ).toEqual([
      ["#12", "https://github.com/team/repo/issues/12", "reference"],
      ["abcdef1", "https://github.com/team/repo/commit/abcdef1", "commit"],
      ["#13", "https://example.com", undefined],
      // Raw HTML anchors render as links of their own, never autolinked again.
      ["#16", "https://example.com", undefined],
      ["#17", "https://github.com/team/repo/issues/17", "reference"],
    ]);
    expect(links('<code title="<!--">#19</code> <!--> <code>#20</code>')).toEqual([]);
    expect(links("<!-- <code> -->\n\n#18")).toEqual([
      ["#18", "https://github.com/team/repo/issues/18", "reference"],
    ]);
  });
  it.each([
    ["github", "https://github.com/team/repo/pull/8"],
    ["gitlab", "https://gitlab.com/team/repo/-/merge_requests/8"],
  ])("renders %s emoji shortcodes in prose and leaves code literal", (provider, url) => {
    const extensions = pullRequestMarkdownExtensions({ provider, url });
    const tree = wordsHast("Ship it :tada: :+1: `:tada:` Use <code>:smile:</code> here :smile:", {
      math: false,
      breaks: false,
      escapeHtml: false,
      insights: false,
      extensions,
    });
    const text = (node: Root | Element | Root["children"][number]): string => {
      if (node.type === "text") return node.value;
      if (node.type === "element" && node.tagName === "code") {
        return `\`${node.children.map(text).join("")}\``;
      }
      return "children" in node ? node.children.map(text).join("") : "";
    };
    expect(text(tree)).toBe("Ship it 🎉 👍 `:tada:` Use `:smile:` here 😄");
  });
});

describe("pullRequestCommentPreview", () => {
  it.each([
    ["<!-- hidden -->\n> [!WARNING]\n**Guard** [this](https://example.com).", "Guard this."],
    ["> [!WARNING]\\\n> **Guard** [this](https://example.com).", "Guard this."],
    [
      '<a href="https://example.com"><img src="badge.svg" /></a>\n<strong>Tasks keep the wrong computer</strong>',
      "Tasks keep the wrong computer",
    ],
    [
      "<details><summary>Review &amp; fixes</summary><p>First<br>Second</p></details>",
      "Review & fixes First Second",
    ],
    ['<p title="value > limit">Keep <strong>this</strong> readable.</p>', "Keep this readable."],
    [
      "Use `<div>` and `Promise<void>`.\n\n```html\n<span>example</span>\n```",
      "Use <div> and Promise<void>. <span>example</span>",
    ],
    ["![badge](https://example.com/badge.svg) **Review**", "badge Review"],
    ["```md\n[!TIP]\n> [!WARNING]\n```\n\n    [!NOTE]", "[!TIP] > [!WARNING] [!NOTE]"],
    [
      "Review :codex-file-citation{purpose='output'} safely.",
      "Review :codex-file-citation{purpose='output'} safely.",
    ],
    [":codex-followup[Prepare **print** version]", ":codex-followup[Prepare **print** version]"],
    ["Approved :thumbsup: `:warning:`", "Approved 👍 :warning:"],
    ["Approved :thumbsup:", "Approved 👍", "gitlab"],
    ["Approved :thumbsup:", "Approved :thumbsup:", "bitbucket"],
    ["Guard the null case[^1].\n\n[^1]: Seen in production logs.", "Guard the null case."],
    ['Linux<img src="linux.svg">Windows', "Linux Windows"],
    ['Fixed.<img alt="Screenshot" src="a.png">Done', "Fixed. Screenshot Done"],
  ])("extracts readable text from %s", (body, expected, provider = "github") => {
    expect(pullRequestCommentPreview(body, provider)).toBe(expected);
  });
});
