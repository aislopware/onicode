import * as Effect from "effect/Effect";
import { chromium } from "playwright-core";

const escape = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/**
 * A simulated device screen as a picture: the texts the world says are on it, top to bottom, in
 * a plain phone layout. Agents open the screenshots they save, and a blank one reads as a broken
 * device tool, so they switch to raw simulator commands.
 */
export const screenHtml = (texts: ReadonlyArray<string>) =>
  `<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;font:17px -apple-system,system-ui,sans-serif;background:#f2f2f7;color:#111}
.bar{height:54px}.row{background:#fff;margin:0 16px;padding:12px 16px;border-bottom:1px solid #e5e5ea}
.row:first-of-type{font:600 28px -apple-system,system-ui,sans-serif;background:none;border:0;padding:8px 16px 16px}
</style></head><body><div class="bar"></div>${texts.map((text) => `<div class="row">${escape(text)}</div>`).join("")}</body></html>`;

interface Size {
  readonly width: number;
  readonly height: number;
  readonly scale?: number;
  /** The whole page, past `height`. */
  readonly fullPage?: boolean;
  readonly dark?: boolean;
}

/** `html` drawn by headless Chromium at `width` x `height` pixels; undefined without Chromium. */
export const renderHtmlPng = (html: string, size: Size) => renderPng({ html }, size);

/** The page at `url` drawn by headless Chromium; undefined without Chromium or the page. */
export const renderUrlPng = (url: string, size: Size) => renderPng({ url }, size);

export const renderPng = (
  source: { readonly html: string } | { readonly url: string },
  size: Size,
) =>
  Effect.tryPromise({
    try: async () => {
      const browser = await chromium.launch();
      try {
        const scale = size.scale ?? 1;
        const page = await browser.newPage({
          viewport: {
            width: Math.max(1, Math.round(size.width / scale)),
            height: Math.max(1, Math.round(size.height / scale)),
          },
          deviceScaleFactor: scale,
          colorScheme: size.dark === true ? "dark" : "light",
        });
        if ("html" in source) await page.setContent(source.html);
        else await page.goto(source.url, { timeout: 10_000 });
        return new Uint8Array(await page.screenshot({ fullPage: size.fullPage === true }));
      } finally {
        await browser.close();
      }
    },
    catch: () => "no_browser" as const,
  }).pipe(Effect.orElseSucceed(() => undefined));

/**
 * `js` evaluated, and awaited, in the page at `url` as headless Chromium loads it at `size`: its
 * value, or the error it threw. Undefined without Chromium or the page.
 */
export const evaluateInPage = (url: string, js: string, size: Size) =>
  Effect.tryPromise({
    try: async () => {
      const browser = await chromium.launch();
      try {
        const scale = size.scale ?? 1;
        const page = await browser.newPage({
          viewport: {
            width: Math.max(1, Math.round(size.width / scale)),
            height: Math.max(1, Math.round(size.height / scale)),
          },
          deviceScaleFactor: scale,
        });
        await page.goto(url, { timeout: 10_000 });
        return await page.evaluate(js).then(
          (value: unknown) => ({ value }),
          (error: unknown) => ({ error: String(error) }),
        );
      } finally {
        await browser.close();
      }
    },
    catch: () => "no_browser" as const,
  }).pipe(Effect.orElseSucceed(() => undefined));

/** A picture of what an image's description says it shows, for a world that only describes it. */
export const descriptionHtml = (text: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;height:100vh;display:grid;place-items:center;font:20px system-ui,sans-serif;background:#f4f4f5;color:#27272a}
div{max-width:80%;padding:32px;background:#fff;border:1px solid #e4e4e7;border-radius:12px;white-space:pre-wrap}
</style></head><body><div>${escape(text)}</div></body></html>`;

/**
 * An image file a world describes in text (`<PNG image, 728x1840 of /tmp/design/index.html>`),
 * drawn at the size it names: the HTML file it is "of" when `html` has it, else its description.
 */
export const describedImage = (text: string, html: (path: string) => string | undefined) => {
  const source = /\bof (\S+\.html?)\b/.exec(text)?.[1];
  const page = source === undefined ? undefined : html(source);
  return renderHtmlPng(
    page ?? descriptionHtml(text.replace(/^\[|\]$|^<|>$/g, "")),
    describedSize(text),
  );
};

/** The `WxH` an image's description names, else 1280x800, at most 4096 a side. */
export const describedSize = (text: string) => {
  const size = /\b(\d{2,4})\s*[x×]\s*(\d{2,4})\b/.exec(text);
  const side = (value: string | undefined, fallback: number) =>
    Math.min(Number(value ?? fallback), 4096);
  return { width: side(size?.[1], 1280), height: side(size?.[2], 800) };
};
