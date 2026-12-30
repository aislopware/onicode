// oxlint-disable effecttsgo/global-timers -- CDP callbacks run outside the Effect runtime.
import * as Function from "effect/Function";
import type { CDPSession } from "playwright-core";

import { type CaptureClip, joinTiles, tileClip } from "./pngTiles.ts";
import {
  captureViewport,
  pngSize,
  readPageMetrics,
  ServerBrowserOperationError,
} from "./ServerBrowserPage.ts";

// Captures a browser driver such as obu asks of a Browser panel page.
const SCREENSHOT_TIMEOUT_MS = 3_000;
const NO_FRAMES =
  "The browser is not producing screenshot frames. For a desktop tab the Onicode window is hidden: close the tab and open the page in a new one, which captures without the window.";

/** What a capture of a page that paints nothing fails with. */
export const noFrames = (message = NO_FRAMES) =>
  new ServerBrowserOperationError({ tag: "PreviewAutomationExecutionError", message });

/** `onExpired` is handed a promise that settles once the abandoned work is answered after all. */
const withinFrameDeadline = <A>(
  capture: Promise<A>,
  onExpired?: (answered: Promise<void>) => void,
  message = NO_FRAMES,
) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onExpired?.(capture.then(Function.constVoid, Function.constVoid));
      reject(noFrames(message));
    }, SCREENSHOT_TIMEOUT_MS);
  });
  return Promise.race([capture, expired]).finally(() => clearTimeout(timer));
};

// A page whose script is busy answers no read. A capture waits its turn behind this one.
const measuredForCapture = (cdp: CDPSession) =>
  withinFrameDeadline(
    readPageMetrics(cdp),
    undefined,
    "The page did not answer in time to be measured for a capture. Try again once it is idle.",
  );

// The app's smallest window, which every desktop page paints at least.
const SMALLEST_PAINTED = { width: 400, height: 360 };

/**
 * How much of a desktop page Chromium paints, in display-independent pixels. Fails when the page
 * paints nothing, as in a hidden window: no capture of it would answer either.
 */
export const paintedSize = async (cdp: CDPSession) => {
  const page = await measuredForCapture(cdp);
  const shown = pngSize(await captureViewport(cdp, { format: "png" }));
  const display = page.ratio / page.zoom;
  return {
    width: Math.max(SMALLEST_PAINTED.width, Math.floor(shown.width / display)),
    height: Math.max(SMALLEST_PAINTED.height, Math.floor(shown.height / display)),
  };
};

/** Runs in the page's own isolated world, as the server has no image library. */
const REDRAW_PNG = `async function (png, width, height, type, quality) {
  const bytes = Uint8Array.from(atob(png), (char) => char.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
  // Namespaced, as an XML document's createElement makes a plain element with no getContext.
  const canvas = document.createElementNS("http://www.w3.org/1999/xhtml", "canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  context.imageSmoothingQuality = "high";
  context.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();
  const url = canvas.toDataURL(type, quality);
  // A canvas too large to encode, or a type it cannot write, gives an empty or PNG URL instead.
  if (!url.startsWith("data:" + type + ";base64,")) throw new Error("not encoded");
  return url.slice(url.indexOf(",") + 1);
}`;

const redrawInPage = async (
  cdp: CDPSession,
  png: string,
  target: {
    readonly width: number;
    readonly height: number;
    readonly type: string;
    readonly quality?: number;
  },
  failure: string,
) => {
  const { frameTree } = await cdp.send("Page.getFrameTree");
  const { executionContextId } = await cdp.send("Page.createIsolatedWorld", {
    frameId: frameTree.frame.id,
    worldName: "oni-preview-screenshot",
  });
  const { result, exceptionDetails } = await cdp.send("Runtime.callFunctionOn", {
    functionDeclaration: REDRAW_PNG,
    executionContextId,
    arguments: [
      { value: png },
      { value: target.width },
      { value: target.height },
      { value: target.type },
      { value: target.quality },
    ],
    awaitPromise: true,
    returnByValue: true,
  });
  if (exceptionDetails) throw new Error(failure);
  return result.value as string;
};

const finite = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

const clipOf = (value: unknown): CaptureClip | null => {
  const clip =
    typeof value === "object" && value !== null ? (value as Readonly<Record<string, unknown>>) : {};
  const x = finite(clip.x);
  const y = finite(clip.y);
  const width = finite(clip.width);
  const height = finite(clip.height);
  const scale = clip.scale === undefined ? 1 : finite(clip.scale);
  if (x === null || y === null || width === null || height === null || scale === null) return null;
  return width > 0 && height > 0 && scale > 0 ? { x, y, width, height, scale } : null;
};

/**
 * A driver's `Page.captureScreenshot` on a desktop page. A clip larger than the page paints is
 * captured in tiles and joined, since Chromium repeats the page across a capture it cannot paint.
 * `onExpired` is told of a capture that missed its deadline: when Chromium answers it after all,
 * it puts back the emulation it saved when that capture began.
 */
export const captureDesktopPage = async (
  cdp: CDPSession,
  params: Readonly<Record<string, unknown>>,
  painted: () => Promise<{ readonly width: number; readonly height: number }>,
  onExpired: (answered: Promise<void>) => void,
) => {
  const send = (clip?: CaptureClip) =>
    withinFrameDeadline(
      cdp.send("Page.captureScreenshot", { ...params, ...(clip ? { format: "png", clip } : {}) }),
      onExpired,
    );
  const clip = clipOf(params.clip);
  if (clip === null) return send();
  const page = await measuredForCapture(cdp);
  const plan = tileClip(clip, page.ratio / page.zoom, await painted());
  if (plan.tiles.length === 1) return send();
  const format = params.format ?? "png";
  if (format !== "png" && format !== "jpeg" && format !== "webp") {
    throw new Error(`The Browser panel cannot capture a region this large as ${String(format)}.`);
  }
  const tiles: Array<{ left: number; top: number; png: Buffer }> = [];
  // As large as its tiles came back: how Chromium rounds a clip's last part pixel is its own.
  let width = 0;
  let height = 0;
  for (const tile of plan.tiles) {
    const { data } = await send(tile.clip);
    const size = pngSize(data);
    width = Math.max(width, tile.left + size.width);
    height = Math.max(height, tile.top + size.height);
    tiles.push({ left: tile.left, top: tile.top, png: Buffer.from(data, "base64") });
  }
  const joined = (await joinTiles(width, height, tiles)).toString("base64");
  if (format === "png") return { data: joined };
  const quality = finite(params.quality);
  return {
    data: await redrawInPage(
      cdp,
      joined,
      {
        width,
        height,
        type: `image/${format}`,
        ...(quality === null ? {} : { quality: quality / 100 }),
      },
      `The page could not encode a region this large as ${format}. Capture it as PNG.`,
    ),
  };
};

// obu closes its connection on a CDP message above 224 MiB, and a capture travels in base64.
const MAX_CAPTURE_REPLY_CHARS = 215 * 1024 * 1024;

/** A capture a driver's connection carries, refused when its reply would close that connection. */
export const carried = <A extends { readonly data: string }>(
  shot: A,
  limit = MAX_CAPTURE_REPLY_CHARS,
) => {
  if (shot.data.length <= limit) return shot;
  throw new Error(
    `The capture is ${Math.round((shot.data.length * 0.75) / 1_000_000)} MB as an image, more than the driver's connection carries. Capture a smaller size or scale.`,
  );
};
