// @effect-diagnostics nodeBuiltinImport:off - NodeBuffer decodes CDP base64 screenshots without copying through binary strings.
import * as NodeBuffer from "node:buffer";

import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type { CdpSession } from "../../cdp/CdpSession.ts";
import type { CdpFailure } from "../../cdp/errors.ts";
import {
  type Json,
  type JsonObject,
  at,
  booleanAt,
  isJsonObject,
  numberAt,
  stringAt,
} from "../../cdp/json.ts";
import { MAX_CAPTURE_BYTES_B64 } from "../../cdp/transports/WsTransport.ts";
import * as SecureFs from "../../core/SecureFs.ts";
import { PAGE_SCRIPTS } from "../../pageScripts.generated.ts";
import {
  type PageCapture,
  type RawElement,
  type SelectOptionItem,
  type SelectOptions,
  unansweredCapture,
} from "../refs.ts";

export { MAX_CAPTURE_BYTES_B64 };

/**
 * 24 MP ceiling for WebSocket-lane captures: worst-case PNG/RGBA base64 stays safely below
 * `MAX_CAPTURE_BYTES_B64` (120 MiB) so Bun's 128 MiB WebSocket frame limit is never breached.
 */
export const MAX_WS_CAPTURE_PIXELS = 24_000_000;

export class CaptureError extends Schema.TaggedError<CaptureError>()("CaptureError", {
  reason: Schema.String,
}) {
  override get message(): string {
    return `capture failed: ${this.reason}`;
  }
}

export interface CaptureResult {
  readonly path: string;
  readonly width: number;
  readonly height: number;
  readonly bytes: number;
  readonly mimeType: string;
  readonly scaled?: number;
  readonly note?: string;
}

export type CaptureSink = (
  params: JsonObject,
  path: string,
) => Effect.Effect<CaptureResult, CaptureError | CdpFailure>;

export interface ScreenshotClip {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly scale?: number;
}

export interface ScreenshotOptions {
  readonly path: string;
  readonly format?: "png" | "jpeg" | "webp";
  readonly quality?: number;
  readonly fullPage?: boolean;
  readonly clip?: ScreenshotClip;
  readonly captureSink?: CaptureSink;
  readonly dpr?: number;
}

export interface CaptureScalePlan {
  readonly scale: number;
  readonly scaled: boolean;
  readonly note?: string;
}

export const computeWsCaptureScale = (
  cssWidth: number,
  cssHeight: number,
  dpr = 1,
  requestedScale = 1,
): CaptureScalePlan => {
  const safeDpr = Math.max(0.25, Number.isFinite(dpr) ? dpr : 1);
  const safeReq = Math.max(0.05, Number.isFinite(requestedScale) ? requestedScale : 1);
  const w = Math.max(1, cssWidth);
  const h = Math.max(1, cssHeight);
  const basePixels = w * h * safeDpr * safeDpr * safeReq * safeReq;
  if (basePixels <= MAX_WS_CAPTURE_PIXELS) {
    return { scale: safeReq, scaled: false };
  }
  const factor = Math.sqrt(MAX_WS_CAPTURE_PIXELS / basePixels);
  const scale = Math.max(0.05, Math.floor(safeReq * factor * 1000) / 1000);
  const scaledW = Math.round(w * safeDpr * scale);
  const scaledH = Math.round(h * safeDpr * scale);
  return {
    scale,
    scaled: true,
    note: `screenshot downscaled to ${Math.round(scale * 100)}% (${scaledW}x${scaledH}) to stay within the 24 MP / 120 MiB WebSocket capture limit`,
  };
};

const readU16BE = (bytes: Uint8Array, offset: number): number =>
  ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);

const readU16LE = (bytes: Uint8Array, offset: number): number =>
  (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);

const readU32BE = (bytes: Uint8Array, offset: number): number =>
  (((bytes[offset] ?? 0) << 24) >>> 0) |
  ((bytes[offset + 1] ?? 0) << 16) |
  ((bytes[offset + 2] ?? 0) << 8) |
  (bytes[offset + 3] ?? 0);

/** Extracts pixel dimensions from PNG, JPEG, or WebP headers without external image libraries. */
export const imageSize = (
  bytes: Uint8Array,
): { readonly width: number; readonly height: number } | undefined => {
  // PNG signature + IHDR chunk.
  if (
    bytes.length >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return { width: readU32BE(bytes, 16), height: readU32BE(bytes, 20) };
  }

  // JPEG SOF marker scan.
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 < bytes.length) {
      if (bytes[offset] !== 0xff) break;
      const marker = bytes[offset + 1] ?? 0;
      if (marker === 0xd9 || marker === 0xda) break;
      const segLen = readU16BE(bytes, offset + 2);
      if (segLen < 2) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && offset + 9 <= bytes.length) {
        return { width: readU16BE(bytes, offset + 7), height: readU16BE(bytes, offset + 5) };
      }
      offset += 2 + segLen;
    }
  }

  // WebP RIFF header (VP8X / VP8 / VP8L).
  if (
    bytes.length >= 30 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    const chunk = String.fromCharCode(
      bytes[12] ?? 0,
      bytes[13] ?? 0,
      bytes[14] ?? 0,
      bytes[15] ?? 0,
    );
    if (chunk === "VP8X") {
      const w = 1 + ((bytes[24] ?? 0) | ((bytes[25] ?? 0) << 8) | ((bytes[26] ?? 0) << 16));
      const h = 1 + ((bytes[27] ?? 0) | ((bytes[28] ?? 0) << 8) | ((bytes[29] ?? 0) << 16));
      return { width: w, height: h };
    }
    if (chunk === "VP8 " && bytes.length >= 30) {
      return { width: readU16LE(bytes, 26) & 0x3fff, height: readU16LE(bytes, 28) & 0x3fff };
    }
    if (chunk === "VP8L" && bytes.length >= 25) {
      const bits =
        (bytes[21] ?? 0) |
        ((bytes[22] ?? 0) << 8) |
        ((bytes[23] ?? 0) << 16) |
        ((bytes[24] ?? 0) << 24);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
  }

  return undefined;
};

const mimeTypeForFormat = (format: "png" | "jpeg" | "webp"): string => {
  switch (format) {
    case "jpeg":
      return "image/jpeg";
    case "webp":
      return "image/webp";
    default:
      return "image/png";
  }
};

export const captureScreenshot = Effect.fn("Perception.captureScreenshot")(function* (
  session: CdpSession,
  options: ScreenshotOptions,
) {
  const format = options.format ?? "png";
  const quality = format === "png" ? undefined : options.quality;

  let clip: ScreenshotClip | undefined = options.clip;
  let measureWidth = clip?.width;
  let measureHeight = clip?.height;
  let dpr = options.dpr ?? 1;

  if (options.fullPage === true || clip === undefined) {
    const metrics = yield* session
      .send("Page.getLayoutMetrics", undefined, 5_000)
      .pipe(Effect.orElseSucceed(() => undefined));
    const cssContent = at(metrics, "cssContentSize") ?? at(metrics, "contentSize");
    const cssVisual = at(metrics, "cssVisualViewport") ?? at(metrics, "visualViewport");
    const layoutViewport = at(metrics, "cssLayoutViewport") ?? at(metrics, "layoutViewport");
    const measuredScale = numberAt(cssVisual, "scale");
    if (options.dpr === undefined && measuredScale !== undefined && measuredScale > 0) {
      dpr = measuredScale;
    }
    if (options.fullPage === true && clip === undefined) {
      const cw = numberAt(cssContent, "width") ?? numberAt(layoutViewport, "clientWidth") ?? 1280;
      const ch = numberAt(cssContent, "height") ?? numberAt(layoutViewport, "clientHeight") ?? 720;
      clip = { x: 0, y: 0, width: cw, height: ch, scale: 1 };
      measureWidth = cw;
      measureHeight = ch;
    } else if (clip === undefined) {
      measureWidth =
        numberAt(cssVisual, "clientWidth") ?? numberAt(layoutViewport, "clientWidth") ?? 1280;
      measureHeight =
        numberAt(cssVisual, "clientHeight") ?? numberAt(layoutViewport, "clientHeight") ?? 720;
    }
  }

  const scalePlan = computeWsCaptureScale(
    measureWidth ?? 1280,
    measureHeight ?? 720,
    dpr,
    clip?.scale ?? 1,
  );

  const effectiveClip: ScreenshotClip | undefined =
    clip !== undefined
      ? { ...clip, scale: scalePlan.scale }
      : scalePlan.scaled
        ? {
            x: 0,
            y: 0,
            width: measureWidth ?? 1280,
            height: measureHeight ?? 720,
            scale: scalePlan.scale,
          }
        : undefined;

  const params: JsonObject = {
    format,
    ...(quality === undefined ? {} : { quality }),
    ...(options.fullPage === true ? { captureBeyondViewport: true } : {}),
    ...(effectiveClip === undefined
      ? {}
      : {
          clip: {
            x: effectiveClip.x,
            y: effectiveClip.y,
            width: effectiveClip.width,
            height: effectiveClip.height,
            scale: effectiveClip.scale ?? 1,
          },
        }),
  };

  // Panel lane delegates screenshot capture and disk write to the server-side PanelCapture sink.
  if (options.captureSink !== undefined) {
    const captured = yield* options.captureSink(params, options.path);
    if (!scalePlan.scaled) return captured;
    return {
      ...captured,
      scaled: captured.scaled ?? scalePlan.scale,
      ...(captured.note !== undefined || scalePlan.note === undefined
        ? {}
        : { note: scalePlan.note }),
    } satisfies CaptureResult;
  }

  const fs = yield* SecureFs.SecureFs;

  const reply = yield* session.send("Page.captureScreenshot", params, 30_000);
  const data = stringAt(reply, "data");
  if (data === undefined || data.length === 0) {
    return yield* new CaptureError({
      reason: "CDP Page.captureScreenshot returned empty image data",
    });
  }
  if (data.length > MAX_CAPTURE_BYTES_B64) {
    return yield* new CaptureError({
      reason: `captured image (${data.length} base64 bytes) exceeded the 120 MiB WebSocket frame cap`,
    });
  }

  const bytes = new Uint8Array(NodeBuffer.Buffer.from(data, "base64"));
  yield* fs
    .writeFile(options.path, bytes)
    .pipe(Effect.mapError((error) => new CaptureError({ reason: error.message })));

  const dims = imageSize(bytes);
  const width = dims?.width ?? Math.round((measureWidth ?? 0) * scalePlan.scale);
  const height = dims?.height ?? Math.round((measureHeight ?? 0) * scalePlan.scale);

  const result: CaptureResult = {
    path: options.path,
    width,
    height,
    bytes: bytes.byteLength,
    mimeType: mimeTypeForFormat(format),
    ...(scalePlan.scaled ? { scaled: scalePlan.scale } : {}),
    ...(scalePlan.note === undefined ? {} : { note: scalePlan.note }),
  };
  return result;
});

export const JS_SELECTOR =
  'a[href],button,input:not([type="hidden"]),textarea,select,[role="button"],[role="link"],[role="checkbox"],[role="radio"],[role="switch"],[role="tab"],[role="menuitem"],[role="option"],[role="combobox"],[role="textbox"],[role="searchbox"],[role="slider"],[role="spinbutton"],[contenteditable="true"],[contenteditable=""],summary';

export const JS_PREAMBLE =
  `const sel=${JSON.stringify(JS_SELECTOR)};` +
  PAGE_SCRIPTS.pageVisFn +
  PAGE_SCRIPTS.pageLabelProxy +
  PAGE_SCRIPTS.pageStateFn +
  PAGE_SCRIPTS.pageEscFn +
  PAGE_SCRIPTS.pageRoleFn +
  PAGE_SCRIPTS.pageLabelCache +
  PAGE_SCRIPTS.pageNameFn +
  PAGE_SCRIPTS.pageLandmarkFn +
  PAGE_SCRIPTS.pageCtxFn +
  PAGE_SCRIPTS.pageDeepAll +
  PAGE_SCRIPTS.pageFnvFn +
  PAGE_SCRIPTS.pageNcFn;

export const CAPTURE_SCRIPT =
  `(()=>{${JS_PREAMBLE}` +
  `const d=document;const els=[];const seen=new Map();` +
  `const nodes=deepAll(d,sel);` +
  `for(let i=0;i<nodes.length&&els.length<400;i++){` +
  `const n=nodes[i];if(!vis(n))continue;` +
  `const r=n.getBoundingClientRect();` +
  `const elRole=role(n);if(elRole==='hidden')continue;` +
  `const elName=(name(n,false)||'').trim().slice(0,160);` +
  `const tag=(n.tagName||'').toLowerCase();` +
  `const lm=landmarkOf(n)||'';const cx=ctxOf(n)||'';` +
  `const key=elRole+'|'+elName+'|'+lm+'|'+cx;` +
  `const occ=(seen.get(key)||0)+1;seen.set(key,occ);` +
  `const sig=fnv(key+'|'+occ+'|'+tag).toString(16);` +
  `const ctrl=lp(n)||n;` +
  `const item={sig,role:elRole,name:elName,box:{x:Math.round(r.x),y:Math.round(r.y),width:Math.round(r.width),height:Math.round(r.height)}};` +
  `const st=stateOf(ctrl);if(st)item.state=st;` +
  `if(ctrl.tagName==='INPUT'||ctrl.tagName==='TEXTAREA'||ctrl.tagName==='SELECT'){item.value=String(ctrl.value==null?'':ctrl.value).slice(0,200);}` +
  `if(ctrl.tagName==='INPUT'&&ctrl.type)item.inputType=String(ctrl.type).toLowerCase();` +
  `if(ctrl.placeholder)item.placeholder=String(ctrl.placeholder).slice(0,120);` +
  `if(tag==='a'&&n.href)item.href=String(n.href).slice(0,240);` +
  `if(lm)item.landmark=lm;if(cx)item.ctx=cx;` +
  `if(ctrl.tagName==='SELECT'){` +
  `const opts=[];const total=ctrl.options.length;const lim=Math.min(total,24);` +
  `for(let k=0;k<lim;k++){const o=ctrl.options[k];opts.push({label:String(o.label||o.text||''),value:String(o.value||''),selected:!!o.selected,disabled:!!o.disabled});}` +
  `item.select={options:opts,total,multiple:!!ctrl.multiple};}` +
  `els.push(item);}` +
  `const bodyTxt=(d.body&&(d.body.innerText||d.body.textContent)||'').replace(/\\s+/g,' ').trim().slice(0,2400);` +
  `return {url:location.href||'',title:d.title||'',text:bodyTxt,elements:els,readyState:d.readyState||'unknown',` +
  `viewportWidth:window.innerWidth||0,viewportHeight:window.innerHeight||0,` +
  `scrollX:Math.round(window.scrollX||0),scrollY:Math.round(window.scrollY||0),` +
  `scrollHeight:Math.round((d.documentElement&&d.documentElement.scrollHeight)||(d.body&&d.body.scrollHeight)||0)};})()`;

export const isInternalPage = (url: string): boolean => {
  const lower = url.trim().toLowerCase();
  return (
    lower.length === 0 ||
    lower === "about:blank" ||
    lower.startsWith("chrome://") ||
    lower.startsWith("chrome-error://") ||
    lower.startsWith("devtools://") ||
    lower.startsWith("edge://")
  );
};

const parseSelect = (raw: unknown): SelectOptions | undefined => {
  if (!isJsonObject(raw) || !Array.isArray(raw.options)) return undefined;
  const options: Array<SelectOptionItem> = [];
  for (const item of raw.options) {
    if (!isJsonObject(item)) continue;
    options.push({
      label: stringAt(item, "label") ?? "",
      value: stringAt(item, "value") ?? "",
      selected: booleanAt(item, "selected") ?? false,
      disabled: booleanAt(item, "disabled") ?? false,
    });
  }
  return {
    options,
    total: numberAt(raw, "total") ?? options.length,
    multiple: booleanAt(raw, "multiple") ?? false,
  };
};

const parseRawElement = (raw: unknown): RawElement | undefined => {
  if (!isJsonObject(raw)) return undefined;
  const sig = stringAt(raw, "sig");
  const role = stringAt(raw, "role");
  if (sig === undefined || role === undefined) return undefined;
  const name = stringAt(raw, "name") ?? "";
  const value = stringAt(raw, "value");
  const placeholder = stringAt(raw, "placeholder");
  const state = stringAt(raw, "state");
  const href = stringAt(raw, "href");
  const ctx = stringAt(raw, "ctx");
  const landmark = stringAt(raw, "landmark");
  const inputType = stringAt(raw, "inputType");
  const backendNodeId = numberAt(raw, "backendNodeId");
  const frameId = stringAt(raw, "frameId");
  const select = parseSelect(raw.select);

  let box: RawElement["box"];
  const rawBox = raw.box;
  if (isJsonObject(rawBox)) {
    const x = numberAt(rawBox, "x");
    const y = numberAt(rawBox, "y");
    const width = numberAt(rawBox, "width");
    const height = numberAt(rawBox, "height");
    if (x !== undefined && y !== undefined && width !== undefined && height !== undefined) {
      box = { x, y, width, height };
    }
  }

  return {
    sig,
    role,
    name,
    ...(value === undefined ? {} : { value }),
    ...(placeholder === undefined ? {} : { placeholder }),
    ...(state === undefined ? {} : { state }),
    ...(href === undefined ? {} : { href }),
    ...(ctx === undefined ? {} : { ctx }),
    ...(landmark === undefined ? {} : { landmark }),
    ...(inputType === undefined ? {} : { inputType }),
    ...(backendNodeId === undefined ? {} : { backendNodeId }),
    ...(frameId === undefined ? {} : { frameId }),
    ...(box === undefined ? {} : { box }),
    ...(select === undefined ? {} : { select }),
  };
};

const parseCaptureReply = (reply: JsonObject): PageCapture => {
  const value = at(reply, "result", "value");
  if (!isJsonObject(value)) return unansweredCapture();
  const rawEls = Array.isArray(value.elements) ? value.elements : [];
  const elements: Array<RawElement> = [];
  for (const raw of rawEls) {
    const parsed = parseRawElement(raw);
    if (parsed !== undefined) elements.push(parsed);
  }
  return {
    url: stringAt(value, "url") ?? "",
    title: stringAt(value, "title") ?? "",
    text: stringAt(value, "text") ?? "",
    elements,
    readyState: stringAt(value, "readyState") ?? "unknown",
    viewportWidth: numberAt(value, "viewportWidth") ?? 0,
    viewportHeight: numberAt(value, "viewportHeight") ?? 0,
    scrollX: numberAt(value, "scrollX") ?? 0,
    scrollY: numberAt(value, "scrollY") ?? 0,
    scrollHeight: numberAt(value, "scrollHeight") ?? 0,
  };
};

export const capturePage = Effect.fn("Perception.capturePage")(function* (
  session: CdpSession,
  timeoutMs = 8_000,
) {
  const reply = yield* session.evalIsolated(CAPTURE_SCRIPT, {
    returnByValue: true,
    awaitPromise: false,
    timeoutMs,
  });
  return parseCaptureReply(reply);
});

const parseJsonSafe = (raw: string): Json | undefined => {
  try {
    return JSON.parse(raw) as Json;
  } catch {
    return undefined;
  }
};

const buildExtractBasicExpr = (kind: "links" | "forms", limit: number): string =>
  `${PAGE_SCRIPTS.pageExtractBasic}(${JSON.stringify(kind)}, ${limit})`;

export const extractBasic = Effect.fn("Perception.extractBasic")(function* (
  session: CdpSession,
  kind: "links" | "forms",
  limit = 50,
) {
  const safeLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
  const expr = buildExtractBasicExpr(kind, safeLimit);
  const reply = yield* session.evalIsolated(expr, {
    returnByValue: true,
    awaitPromise: false,
    timeoutMs: 8_000,
  });
  const text = stringAt(reply, "result", "value");
  if (text === undefined) return [] as Json;
  return parseJsonSafe(text) ?? ([] as Json);
});

export interface TreeSummaryNode {
  readonly tag: string;
  readonly role: string;
  readonly text: string;
}

export const readTreeSummary = Effect.fn("Perception.readTreeSummary")(function* (
  session: CdpSession,
  maxNodes = 120,
) {
  const safeMax = Math.max(1, Math.min(400, Math.trunc(maxNodes)));
  const expr =
    `(()=>{${JS_PREAMBLE}${PAGE_SCRIPTS.pageReadTree}` +
    `const out=[];` +
    `walkReadTree(document.body||document.documentElement,function(n){` +
    `if(out.length>=${safeMax})return false;` +
    `if(n.nodeType!==1)return;` +
    `const tag=(n.tagName||'').toLowerCase();` +
    `const elRole=role(n);` +
    `if(!/^(h[1-6]|main|nav|header|footer|aside|section|article|form|table|dialog|a|button|input|select|textarea)$/.test(tag)&&elRole==='generic')return;` +
    `const text=(name(n,false)||n.textContent||'').replace(/\\s+/g,' ').trim().slice(0,120);` +
    `if(!text&&elRole==='generic')return;` +
    `out.push({tag,role:elRole==='generic'?tag:elRole,text});` +
    `});return out;})()`;

  const outcome = yield* Effect.result(
    session.evalIsolated(expr, { returnByValue: true, awaitPromise: false, timeoutMs: 6_000 }),
  );
  if (Result.isFailure(outcome)) return [] as ReadonlyArray<TreeSummaryNode>;
  const raw = at(outcome.success, "result", "value");
  if (!Array.isArray(raw)) return [] as ReadonlyArray<TreeSummaryNode>;
  const out: Array<TreeSummaryNode> = [];
  for (const item of raw) {
    if (!isJsonObject(item)) continue;
    out.push({
      tag: stringAt(item, "tag") ?? "",
      role: stringAt(item, "role") ?? "",
      text: stringAt(item, "text") ?? "",
    });
  }
  return out;
});
