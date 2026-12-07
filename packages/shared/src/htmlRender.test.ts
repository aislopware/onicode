import { describe, expect, it } from "vite-plus/test";

import {
  findStoredHtmlRenderBootstrap,
  htmlRenderFileName,
  htmlRenderFrameHeight,
  injectHtmlRenderBootstrap,
  readHtmlRenderImageRequest,
  readHtmlRenderLinkRequest,
  htmlRenderTheme,
} from "./htmlRender.ts";
import { ONICODE_CODE_DARK_THEME_COLORS } from "./themePalettes.ts";
import { htmlRenderFromToolItem } from "./toolOutput.ts";

const reference = { attachmentId: "thread-abc-123.html", title: "Chart", height: 420 };

describe("htmlRenderFileName", () => {
  it("never ends on half of an emoji at the length limit", () => {
    const fits = "a".repeat(118);
    const crosses = "a".repeat(119);
    expect(htmlRenderFileName(`${fits}🚀 report`)).toBe(`${fits}🚀.html`);
    expect(htmlRenderFileName(`${crosses}🚀 report`)).toBe(`${crosses}.html`);
  });
});

describe("htmlRenderFrameHeight", () => {
  const responsive = {
    attachmentId: "a",
    title: "Report",
    height: 600,
    heights: [
      [728, 350],
      [1000, 700],
      [1144, 250],
    ],
  } as const;

  it("uses the last measured height at and above the widest sampled width", () => {
    expect(
      [1143, 1144, 1145, 1300].map((width) => htmlRenderFrameHeight(responsive, width)),
    ).toEqual([700, 250, 250, 250]);
  });
});

describe("injectHtmlRenderBootstrap", () => {
  it("puts the theme ahead of the page's own head content", () => {
    const html =
      "<!doctype html><html><head><style>:root{--background:red}</style></head><body>x</body></html>";
    const injected = injectHtmlRenderBootstrap(html);
    const themeAt = injected.indexOf('<style id="oni-theme">');
    expect(themeAt).toBeGreaterThan(injected.indexOf("<head>"));
    expect(themeAt).toBeLessThan(injected.indexOf(":root{--background:red}"));
    expect(injected).toContain('<meta charset="utf-8">');
    expect(injected).toContain('name="viewport"');
  });

  it.each([
    "<html><head data-condition='x > 0'>",
    '<html><head data-condition="x > 0" data-label=\'it "works"\'>',
    "<html data-condition='x > 0'>",
    '<html data-condition="x > 0" data-label="it \'works\'">',
    "<html><head data-x=it's>",
    "<html data-x=it's>",
  ])("keeps the bootstrap after the complete opening tag: %s", (opening) => {
    const prefix = `<!doctype html>${opening}`;
    const head = opening.startsWith("<html><head") ? "" : "<head>";
    const content = `${head ? "" : "<title>Report</title></head>"}<body><p>Report</p></body></html>`;
    const injected = injectHtmlRenderBootstrap(prefix + content);
    expect(injected.startsWith(`${prefix}${head}<meta charset="utf-8">`)).toBe(true);
    expect(injected.indexOf('<style id="oni-theme">')).toBeGreaterThan(prefix.length);
    expect(injected).toContain("<script>");
    expect(injected.endsWith(content)).toBe(true);
  });

  it("wraps fragments without a head and keeps existing meta tags", () => {
    const fragment =
      '<meta charset="utf-8"><meta data-if="a<b" name="viewport" content="width=device-width"><p>hi</p>';
    const injected = injectHtmlRenderBootstrap(fragment);
    expect(injected.startsWith("<!doctype html><head>")).toBe(true);
    expect(injected.match(/charset/g)).toHaveLength(1);
    expect(injected.match(/name="viewport"/g)).toHaveLength(1);
    expect(injected.endsWith("<p>hi</p>")).toBe(true);
  });

  it.each([
    '<meta data-name="viewport" content="card">',
    '<meta name="viewport-fit" content="cover">',
    "<meta name=viewport-fit content=cover>",
    '<meta name="viewport" content="width=600"',
    '<script data-x="</script>"><meta name="viewport" content="width=600"></script>',
  ])("injects a default viewport when metadata is only viewport-like: %s", (fragment) => {
    const injected = injectHtmlRenderBootstrap(fragment);
    expect(injected).toContain(
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
    );
    expect(injected.endsWith(fragment)).toBe(true);
  });

  it.each([
    "<meta name='viewport' content='width=600'>",
    "<meta name=viewport />",
    '<meta data-x="1"name="viewport" content="width=600">',
    '<meta data-if="a>b" name="viewport" content="width=600">',
    `<meta data-x=it's name="viewport" content="width=600">`,
    '<!--><meta name="viewport" content="width=600"><p>a --> b</p>',
    '<!---><meta name="viewport" content="width=600"><p>a --> b</p>',
    '<!-- note --!><meta name="viewport" content="width=600"><p>a --> b</p>',
    '<style-guide></style-guide><meta name="viewport" content="width=600">',
    '<meta content="<!--"><meta name="viewport" content="width=600">',
    '<svg><title/><title data-x/><title a="x=y"/></svg><meta name="viewport" content="width=600">',
  ])("preserves a genuine viewport declaration: %s", (fragment) => {
    const injected = injectHtmlRenderBootstrap(fragment);
    expect(injected).not.toContain(
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
    );
    expect(injected.endsWith(fragment)).toBe(true);
  });

  it.each(["textarea", "iframe", "plaintext"])("keeps the bootstrap outside %s content", (tag) => {
    const fragment = `<${tag}><head><meta name="viewport"></head></${tag}>`;
    const injected = injectHtmlRenderBootstrap(fragment);
    expect(injected.startsWith("<!doctype html><head>")).toBe(true);
    expect(injected.indexOf('<style id="oni-theme">')).toBeLessThan(injected.indexOf(`<${tag}>`));
    expect(injected).toContain('<meta name="viewport" content="width=device-width');
    expect(injected.endsWith(fragment)).toBe(true);
  });

  it.each([
    '<template><head><meta name="viewport"></head></template>',
    '<template><template>inner</template><head><meta name="viewport"></head></template>',
    '<template data-if="a<b"><head><meta name="viewport"></head></template>',
    `<template data-x=it's><head><meta name="viewport"></head></template>`,
  ])("keeps the bootstrap outside inert template content: %s", (fragment) => {
    const injected = injectHtmlRenderBootstrap(fragment);
    expect(injected.startsWith("<!doctype html><head>")).toBe(true);
    expect(injected.indexOf('<style id="oni-theme">')).toBeLessThan(injected.indexOf("<template"));
    expect(injected).toContain('<meta name="viewport" content="width=device-width');
    expect(injected.endsWith(fragment)).toBe(true);
  });

  it.each([
    "<template ",
    "<template '",
    "<meta ",
    "<meta name ",
    '<meta "',
    "<head ",
    "<head '",
    '<html a="b" ',
  ])("scans a run of unclosed %s tags in one pass", (tag) => {
    const fragment = tag.repeat(2_000_000 / tag.length);
    const injected = injectHtmlRenderBootstrap(fragment);
    expect(injected.startsWith("<!doctype html><head>")).toBe(true);
    expect(injected.endsWith(fragment)).toBe(true);
  });

  it("ignores tags written inside comments, scripts and attribute values", () => {
    const html =
      '<!-- copy <head> and <meta name="viewport"> here --><html data-note="<head>"><head>' +
      "<script>const tag = '<meta name=\"viewport\">';</script></head><body>x</body></html>";
    const injected = injectHtmlRenderBootstrap(html);
    expect(injected.indexOf('<style id="oni-theme">')).toBeGreaterThan(
      injected.indexOf('"><head>'),
    );
    expect(injected).toContain('<meta name="viewport" content="width=device-width');
  });
});

describe("findStoredHtmlRenderBootstrap", () => {
  const injected = injectHtmlRenderBootstrap("<head>");
  const current = injected.slice(injected.indexOf("<style"));
  const older = (id: string) =>
    `<style id="${id}">:root{}</style><script>(function(){var s=document.getElementById("${id}"),n=0;})();</script>`;

  it.each([
    "<!doctype html><html><head><title>Report</title></head><body>x</body></html>",
    "<p>fragment without a head</p>",
    `<!-- an older render pasted here: ${older("oni-theme")} --><html><head></head><body>x</body></html>`,
  ])("locates only the bootstrap the publisher wrote after the head tag: %s", (page) => {
    const published = injectHtmlRenderBootstrap(page);
    const at = published.lastIndexOf(current);
    expect(findStoredHtmlRenderBootstrap(published)).toBeUndefined();
    for (const id of ["oni-theme", "t3-theme"]) {
      const stored = published.slice(0, at) + older(id) + published.slice(at + current.length);
      expect(findStoredHtmlRenderBootstrap(stored)).toEqual({
        start: at,
        end: at + older(id).length,
        current,
      });
    }
  });

  it("ignores a bootstrap that is page content", () => {
    expect(
      findStoredHtmlRenderBootstrap(
        `<html><head><title>Tutorial</title></head><body><textarea>${older("oni-theme")}</textarea></body></html>`,
      ),
    ).toBeUndefined();
    expect(
      findStoredHtmlRenderBootstrap(`<textarea><head>${older("oni-theme")}</textarea>`),
    ).toBeUndefined();
    expect(
      findStoredHtmlRenderBootstrap(`<head><meta content='x>${older("oni-theme")}'></head>`),
    ).toBeUndefined();
  });
});

describe("readHtmlRenderLinkRequest", () => {
  it("accepts only http(s) URLs in an MCP Apps ui/open-link request", () => {
    const link = (url: unknown, modifiers = {}) => ({
      jsonrpc: "2.0",
      id: 1,
      method: "ui/open-link",
      params: { url, ...modifiers },
    });
    expect(readHtmlRenderLinkRequest(link("https://example.com/a"))).toEqual({
      id: 1,
      url: "https://example.com/a",
      metaKey: false,
      ctrlKey: false,
    });
    expect(
      readHtmlRenderLinkRequest(link("https://example.com/a", { metaKey: true, ctrlKey: "yes" })),
    ).toEqual({ id: 1, url: "https://example.com/a", metaKey: true, ctrlKey: false });
    expect(readHtmlRenderLinkRequest(link("javascript:alert(1)"))).toBeUndefined();
    expect(readHtmlRenderLinkRequest(link("file:///etc/passwd"))).toBeUndefined();
    expect(
      readHtmlRenderLinkRequest({
        jsonrpc: "2.0",
        method: "ui/open-link",
        params: { url: "https://example.com" },
      }),
    ).toBeUndefined();
    expect(
      readHtmlRenderLinkRequest({ type: "oni-html-render-link", url: "https://example.com" }),
    ).toBeUndefined();
  });
});

describe("readHtmlRenderImageRequest", () => {
  it("accepts http(s) and inline image URLs in an open-image notification", () => {
    const image = (params: unknown) => ({
      jsonrpc: "2.0",
      method: "onicode/notifications/open-image",
      params,
    });
    expect(
      readHtmlRenderImageRequest(image({ src: "data:image/png;base64,AA", name: " Chart " })),
    ).toEqual({ images: [{ src: "data:image/png;base64,AA", name: "Chart" }], index: 0 });
    expect(readHtmlRenderImageRequest(image({ src: "https://example.com/a.png" }))).toEqual({
      images: [{ src: "https://example.com/a.png", name: "Image" }],
      index: 0,
    });
    const boundaryImage = readHtmlRenderImageRequest(
      image({ src: "https://example.com/a.png", name: "a".repeat(199) + "😀" }),
    );
    expect(boundaryImage?.images[0]?.name.isWellFormed()).toBe(true);
    expect(boundaryImage?.images[0]?.name).toBe("a".repeat(199));
    expect(readHtmlRenderImageRequest(image({ src: "javascript:alert(1)" }))).toBeUndefined();
    expect(readHtmlRenderImageRequest(image({ src: "data:text/html,<p>" }))).toBeUndefined();
    expect(readHtmlRenderImageRequest(image({ src: "blob:null/1" }))).toBeUndefined();
  });

  it("keeps the page's other images, dropping unsafe ones, around the clicked image", () => {
    const b = { src: "https://example.com/b.png", name: "B" };
    const params = {
      ...b,
      images: [{ src: "https://example.com/a.png", name: "A" }, { src: "blob:null/1" }, b, null],
      index: 2,
    };
    const request = (overrides: object) =>
      readHtmlRenderImageRequest({
        jsonrpc: "2.0",
        method: "onicode/notifications/open-image",
        params: { ...params, ...overrides },
      });
    expect(request({})).toEqual({
      images: [{ src: "https://example.com/a.png", name: "A" }, b],
      index: 1,
    });
    // An index that does not point at the clicked image falls back to that image alone.
    expect(request({ index: 0 })).toEqual({ images: [b], index: 0 });
    expect(request({ index: -1 })).toEqual({ images: [b], index: 0 });
  });
});

describe("htmlRenderFromToolItem", () => {
  const result = { htmlRender: reference, message: "Rendered above your reply." };

  it("reads the reference from each provider's result envelope", () => {
    const terminal = (stdout: string) => ({
      output: `Created At: 2026-11-19T02:54:02Z\nCompleted At: 2026-11-19T02:54:02Z\nCommand exited with code 0.\n\nCommand output:\n${stdout}\r\n`,
      exit_code: 0,
    });
    const stdout = (padding = "") =>
      JSON.stringify({ content: [], structuredContent: result, isError: false, padding });
    for (const [toolName, output] of [
      ["mcp__onicode__html_render", [{ type: "text", text: JSON.stringify(result) }]],
      ["onicode.html_render", { structuredContent: result, content: [] }],
      ["onicode-thread_1_html_render", JSON.stringify(result)],
      ["html_render", result],
      // OpenCode 2 Code Mode reports a script's nested html_render call as one `execute` item.
      ["execute", JSON.stringify(result)],
      // A run_code envelope carries the script's return value as text, up to 32 KB: before Bun
      // its JSON alone, since then after a status line and the script's output.
      [
        "mcp__onicode__run_code",
        [
          {
            type: "text",
            text: JSON.stringify({
              ok: true,
              execId: "exec-1",
              text: JSON.stringify({ ...result, padding: "x".repeat(30_000) }),
            }),
          },
        ],
      ],
      [
        "mcp__onicode__run_code",
        [
          {
            type: "text",
            text: JSON.stringify({
              ok: true,
              execId: "exec-1",
              text: `[ok · 2.40 s]\nrendered\n${JSON.stringify({ ...result, padding: "x".repeat(30_000) }, null, 2)}`,
            }),
          },
        ],
      ],
      // Antigravity runs the `acp-mcp-call` terminal fallback and wraps its stdout.
      ["onicode.html_render", terminal(stdout())],
      // Only the stdout counts against the parse budget, not the header before it.
      ["onicode.html_render", terminal(stdout("x".repeat(16_382 - stdout().length)))],
    ] as const) {
      expect(htmlRenderFromToolItem({ toolName, output })).toEqual(reference);
    }
  });
});

function contrastRatio(a: string, b: string): number {
  const luminance = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => {
      const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

describe("htmlRenderTheme", () => {
  it("keeps accent-based graphic colors visible on the canvas when the theme accent is dark", () => {
    const { variables } = htmlRenderTheme(
      { ...ONICODE_CODE_DARK_THEME_COLORS, canvas: "#161515", accent: "#21180e" },
      "dark",
    );
    for (const name of ["--chart-1", "--accent"]) {
      expect(contrastRatio(variables[name]!, variables["--background"]!)).toBeGreaterThanOrEqual(3);
    }
  });
});
