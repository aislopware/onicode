import { describe, expect, it } from "vite-plus/test";
import {
  chatMarkdownClipboardPayload,
  restorePastedMarkdownLinks,
  serializeRenderedMarkdownFragment,
} from "./markdown-clipboard";

describe("restoring pasted Markdown links", () => {
  it.each([
    {
      case: "repeated labels with distinct destinations",
      plain: "Guide: Guide, Guide.",
      html: '<p>Guide: <a href="https://example.com/start">Guide</a>, <a href="https://example.com/end">Guide</a>.</p>',
      expected: "Guide: [Guide](https://example.com/start), [Guide](https://example.com/end).",
    },
    {
      case: "line breaks within a link",
      plain: "First\nSecond",
      html: '<a href="https://example.com/">First<br>Second</a>',
      expected: "[First](https://example.com/)\n[Second](https://example.com/)",
    },
    {
      case: "a backslash immediately before a link",
      plain: "\\Guide",
      html: '\\<a href="https://example.com/">Guide</a>',
      expected: "\\\\[Guide](https://example.com/)",
    },
    {
      case: "nested labels, punctuation and native clipboard line breaks",
      plain: "First line\n\nRead [the guide] & notes",
      html: '<p>First line</p><p>Read <a href="https://example.com/guide(part)?a=1&amp;b=2"><strong>[the guide]</strong></a> &amp; notes</p>',
      expected:
        "First line\n\nRead [&#91;the guide&#93;](https://example.com/guide\\(part\\)?a=1&amp;b=2) & notes",
    },
    {
      case: "visible labels surrounded by hidden content",
      plain: "Read the guide.",
      html: '<span hidden>Skip</span>Read <a href="https://example.com/guide">the <span style="display: none">hidden </span>guide</a>.',
      expected: "Read [the guide](https://example.com/guide).",
    },
    {
      case: "visible link overrides inside a hidden ancestor",
      plain: "Guide",
      html: '<span style="visibility:hidden">Skip <a style="visibility:visible" href="https://example.com/"><span style="display:none;visibility:visible">Skip </span>Guide</a></span>',
      expected: "[Guide](https://example.com/)",
    },
    {
      case: "destinations without an external link scheme and anchors with no label",
      plain: "Local, unavailable, and !Guide",
      html: '<a href="/local">Local</a>, <a>unavailable</a>, and !<a href="https://example.com/guide">Guide</a><a href="https://example.com/empty"></a>',
      expected: "Local, unavailable, and \\![Guide](https://example.com/guide)",
    },
    {
      case: "linked identifiers inside code samples as code",
      plain: "pub fn new(v: Vec<u8>) -> Self",
      html: '<pre><code>pub fn new(v: <a href="https://doc.rust-lang.org/std/vec/struct.Vec.html">Vec</a>&lt;<a href="https://doc.rust-lang.org/std/primitive.u8.html">u8</a>&gt;) -&gt; Self</code></pre>',
      expected: "pub fn new(v: Vec<u8>) -> Self",
    },
    {
      case: "mailto links whose address has spaces",
      plain: "Email Jane today",
      html: '<p><a href="mailto:Jane Doe &lt;jane@example.com&gt;">Email Jane</a> today</p>',
      expected: "[Email Jane](mailto:Jane%20Doe%20%3Cjane@example.com%3E) today",
    },
    {
      case: "query-like text outside a pasted link",
      plain: "See https://example.com/api/?view=full",
      html: '<p>See <a href="https://example.com/api/">https://example.com/api/</a>?view=full</p>',
      expected: "See [https://example.com/api/](https://example.com/api/)?view=full",
    },
    {
      case: "bare web addresses that URL normalization rewrites",
      plain:
        "See https://example.com, https://de.wikipedia.org/wiki/Straße, https://EXAMPLE.COM/docs, https://example.com:443/docs, http://example.com:80/docs, https://example.com?q=1, and https://example.com#top.",
      html: '<p>See <a href="https://example.com/">https://example.com</a>, <a href="https://de.wikipedia.org/wiki/Stra%C3%9Fe">https://de.wikipedia.org/wiki/Straße</a>, <a href="https://example.com/docs">https://EXAMPLE.COM/docs</a>, <a href="https://example.com/docs">https://example.com:443/docs</a>, <a href="http://example.com/docs">http://example.com:80/docs</a>, <a href="https://example.com/?q=1">https://example.com?q=1</a>, and <a href="https://example.com/#top">https://example.com#top</a>.</p>',
      expected:
        "See https://example.com, https://de.wikipedia.org/wiki/Straße, https://EXAMPLE.COM/docs, https://example.com:443/docs, http://example.com:80/docs, https://example.com?q=1, and https://example.com#top.",
    },
    {
      case: "URL-shaped labels whose destination differs or cannot autolink bare",
      plain:
        "Check https://example.com, https://example.com/docs, http://example.com, https://EXAMPLE.COM/docs., and https://example.com/a b.",
      html: '<p>Check <a href="https://example.org/other">https://example.com</a>, <a href="https://example.com/docs/">https://example.com/docs</a>, <a href="https://example.com/">http://example.com</a>, <a href="https://example.com/docs.">https://EXAMPLE.COM/docs.</a>, and <a href="https://example.com/a%20b">https://example.com/a b</a>.</p>',
      expected:
        "Check [https://example.com](https://example.org/other), [https://example.com/docs](https://example.com/docs/), [http://example.com](https://example.com/), [https://EXAMPLE.COM/docs.](https://example.com/docs.), and [https://example.com/a b](https://example.com/a%20b).",
    },
    {
      case: "links inside a numbered list whose plain text writes the numbers",
      plain: "1. Docs\n2. Site",
      html: '<ol><li><a href="https://example.com/docs">Docs</a></li><li><a href="https://example.com/site">Site</a></li></ol>',
      expected: "1. [Docs](https://example.com/docs)\n2. [Site](https://example.com/site)",
    },
    {
      case: "links inside a bulleted list whose plain text writes the bullets",
      plain: "• Docs\n• Site",
      html: '<ul><li><a href="https://example.com/docs">Docs</a></li><li><a href="https://example.com/site">Site</a></li></ul>',
      expected: "• [Docs](https://example.com/docs)\n• [Site](https://example.com/site)",
    },
  ])("keeps $case", ({ plain, html, expected }) => {
    expect(restorePastedMarkdownLinks(plain, html)).toBe(expected);
  });
});

describe("copying rendered links", () => {
  it("keeps query-like text after chat's link wrapper outside the URL", () => {
    const container = document.createElement("div");
    container.innerHTML =
      '<p>See <span><a href="https://example.com/api/">https://example.com/api/</a></span>?view=full</p>';
    expect(serializeRenderedMarkdownFragment(container)).toBe(
      "See [https://example.com/api/](https://example.com/api/)?view=full",
    );
  });

  it.each([
    ['<a href="https://example.com/docs">docs</a>', "[docs](https://example.com/docs)"],
    ["<strong>(beta)</strong>", "**(beta)**"],
  ])("keeps adjacent %s outside a copied URL", (html, markdown) => {
    const url = "https://example.com/";
    const container = document.createElement("div");
    container.innerHTML = `<p><a href="${url}">${url}</a>${html}</p>`;
    expect(serializeRenderedMarkdownFragment(container)).toBe(`[${url}](${url})${markdown}`);
  });
});

describe("copying a selection with a diagram at its edge", () => {
  const diagramSource = "```mermaid\ngraph TD\n```";
  it.each([
    ["ends after", "Intro\n\n" + diagramSource],
    ["starts at", diagramSource + "\n\nAfter"],
  ])("keeps the source of a diagram it %s", (edge, expected) => {
    const root = document.createElement("div");
    root.innerHTML = `<p>Intro</p><div data-language="mermaid"><div class="select-none"><button type="button">Copy</button></div><div data-markdown-mermaid="" data-markdown-copy="${diagramSource}"><button type="button"><span><svg></svg></span></button></div></div><p>After</p>`;
    document.body.append(root);
    const diagram = root.querySelector("[data-markdown-mermaid]")!;
    const [intro, after] = root.querySelectorAll("p");
    const range = document.createRange();
    if (edge === "ends after") {
      range.setStart(intro!.firstChild!, 0);
      range.setEnd(diagram, diagram.childNodes.length);
    } else {
      range.setStart(diagram, 0);
      range.setEnd(after!.firstChild!, 5);
    }
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    expect(chatMarkdownClipboardPayload(selection)?.text).toBe(expected);
    root.remove();
  });
});
