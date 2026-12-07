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
}

/** `html` drawn by headless Chromium at `width` x `height` pixels; undefined without Chromium. */
export const renderHtmlPng = (html: string, size: Size) => renderPng({ html }, size);

/** The page at `url` drawn by headless Chromium; undefined without Chromium or the page. */
export const renderUrlPng = (url: string, size: Size) => renderPng({ url }, size);

const renderPng = (source: { readonly html: string } | { readonly url: string }, size: Size) =>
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
        if ("html" in source) await page.setContent(source.html);
        else await page.goto(source.url, { timeout: 10_000 });
        return new Uint8Array(await page.screenshot());
      } finally {
        await browser.close();
      }
    },
    catch: () => "no_browser" as const,
  }).pipe(Effect.orElseSucceed(() => undefined));
