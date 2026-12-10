import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import type * as Alerts from "../browser/alerts.ts";
import { toObuWorkerError } from "../cdp/errors.ts";
import { at, encodeJsLiteral, isJsonObject, numberAt, quoteString } from "../cdp/json.ts";
import type { Page } from "../page/model.ts";
import type { ScreenshotClip } from "../page/perception/capture.ts";
import { isUnansweredCapture } from "../page/refs.ts";
import { ObuWorkerError } from "../rpc/errors.ts";
import type { ObuVisionPayload, ObuVisionResult } from "../rpc/schemas.ts";
import type * as Session from "../session/Session.ts";
import { appendTextNotices, drainNotices } from "./notices.ts";
import { validateVisionArgs } from "./validate.ts";

let marksSeq = 0;

const encodeJsString = (value: string): string => encodeJsLiteral(value);
const encodeJsonValue = (value: unknown): string => encodeJsLiteral(value);

// Untraced: internal helper called inside Tools.vision span.
const resolveCropClip = Effect.fnUntraced(function* (
  page: Page,
  options: { readonly ref?: string; readonly selector?: string },
) {
  if (options.ref !== undefined) {
    const entry = page.state.model.refTable.lookup(options.ref);
    if (entry?.box !== undefined && entry.box.width >= 1 && entry.box.height >= 1) {
      const clip: ScreenshotClip = {
        x: entry.box.x + page.state.model.capture.scrollX,
        y: entry.box.y + page.state.model.capture.scrollY,
        width: entry.box.width,
        height: entry.box.height,
      };
      return clip;
    }
    const rawBox = yield* Effect.result(
      page.locator.read(page.session, options.ref, "boundingBox", 5_000),
    );
    if (Result.isSuccess(rawBox) && Array.isArray(rawBox.success) && rawBox.success.length >= 4) {
      const [x, y, width, height] = rawBox.success;
      if (
        typeof x === "number" &&
        typeof y === "number" &&
        typeof width === "number" &&
        typeof height === "number" &&
        width >= 1 &&
        height >= 1
      ) {
        const clip: ScreenshotClip = { x, y, width, height };
        return clip;
      }
    }
    return yield* new ObuWorkerError({
      code: "BAD_ARGUMENT",
      message: `vision ref '${options.ref}' not found or has empty bounds`,
      dispatched: "no",
    });
  }

  if (options.selector !== undefined) {
    const expr =
      `(()=>{const el=document.querySelector(${encodeJsString(options.selector)});` +
      `if(!el)return null;` +
      `let r=el.getBoundingClientRect();` +
      `if(r.bottom<0||r.top>window.innerHeight||r.right<0||r.left>window.innerWidth){` +
      `el.scrollIntoView({block:'center',inline:'center',behavior:'instant'});` +
      `r=el.getBoundingClientRect();}` +
      `return {x:r.x+(window.scrollX||0),y:r.y+(window.scrollY||0),width:r.width,height:r.height};})()`;
    const reply = yield* page.session
      .evalIsolated(expr, { returnByValue: true, awaitPromise: false, timeoutMs: 5_000 })
      .pipe(Effect.mapError((error) => toObuWorkerError(error, "no")));
    const val = at(reply, "result", "value");
    if (isJsonObject(val)) {
      const x = numberAt(val, "x");
      const y = numberAt(val, "y");
      const width = numberAt(val, "width");
      const height = numberAt(val, "height");
      if (
        x !== undefined &&
        y !== undefined &&
        width !== undefined &&
        height !== undefined &&
        width >= 1 &&
        height >= 1
      ) {
        const clip: ScreenshotClip = { x, y, width, height };
        return clip;
      }
    }
    return yield* new ObuWorkerError({
      code: "BAD_ARGUMENT",
      message: `vision selector ${quoteString(options.selector)} matched no visible element`,
      dispatched: "no",
    });
  }

  return undefined;
});

// Untraced: internal helper called inside Tools.vision span.
const mountMarksOverlay = Effect.fnUntraced(function* (page: Page) {
  marksSeq += 1;
  const overlayId = `obu-marks-${process.pid}-${marksSeq}`;
  const items = [...page.state.model.refTable.entries.values()]
    .filter((entry) => entry.box !== undefined && entry.box.width > 0 && entry.box.height > 0)
    .slice(0, 120)
    .map((entry) => ({
      id: entry.id,
      x: entry.box!.x,
      y: entry.box!.y,
    }));

  const expr =
    `(()=>{const old=document.getElementById(${encodeJsString(overlayId)});if(old)old.remove();` +
    `const wrap=document.createElement('div');wrap.id=${encodeJsString(overlayId)};` +
    `wrap.style.cssText='position:fixed;inset:0;pointer-events:none;z-index:2147483647;';` +
    `const items=${encodeJsonValue(items)};` +
    `for(const it of items){const b=document.createElement('div');b.textContent=it.id;` +
    `b.style.cssText='position:fixed;left:'+Math.max(0,it.x)+'px;top:'+Math.max(0,it.y)+'px;background:rgba(220,0,110,.92);color:#fff;font:bold 11px monospace;padding:1px 3px;border-radius:2px;';` +
    `wrap.appendChild(b);}(document.documentElement||document.body).appendChild(wrap);return true;})()`;

  yield* page.session
    .evalIsolated(expr, { returnByValue: true, awaitPromise: false, timeoutMs: 3_000 })
    .pipe(Effect.ignore);
  return overlayId;
});

// Untraced: internal helper called inside Tools.vision span.
const removeMarksOverlay = Effect.fnUntraced(function* (page: Page, overlayId: string) {
  const expr = `(()=>{const el=document.getElementById(${encodeJsString(overlayId)});if(el)el.remove();return true;})()`;
  yield* page.session
    .evalIsolated(expr, { returnByValue: true, awaitPromise: false, timeoutMs: 2_000 })
    .pipe(Effect.ignore);
});

export interface VisionDeps {
  readonly session: Session.Session["Service"];
  readonly alerts: Alerts.Alerts["Service"];
}

export const runVision = Effect.fn("Tools.vision")(function* (
  deps: VisionDeps,
  payload: typeof ObuVisionPayload.Type,
): Effect.fn.Return<typeof ObuVisionResult.Type, ObuWorkerError> {
  const parsedSize = validateVisionArgs(payload.args, payload.format);
  if (Result.isFailure(parsedSize)) return yield* parsedSize.failure;
  const size = parsedSize.success;

  const tab = yield* deps.session.resolveTab(payload.tab);
  const { page } = tab;

  return yield* tab.withLock(
    page.withBusy(
      Effect.gen(function* () {
        let overlayId: string | undefined;
        let metricsOverridden = false;

        const clearOverride = Effect.gen(function* () {
          if (!metricsOverridden) return;
          const savedViewport = page.state.emulation.viewport;
          if (savedViewport !== undefined) {
            yield* page.session
              .send(
                "Emulation.setDeviceMetricsOverride",
                {
                  width: savedViewport.width,
                  height: savedViewport.height,
                  deviceScaleFactor: savedViewport.deviceScaleFactor ?? 1,
                  mobile: false,
                },
                3_000,
              )
              .pipe(Effect.ignore);
            return;
          }
          const first = yield* Effect.result(
            page.session.send("Emulation.clearDeviceMetricsOverride", undefined, 3_000),
          );
          if (Result.isSuccess(first)) return;
          const second = yield* Effect.result(
            page.session.send("Emulation.clearDeviceMetricsOverride", undefined, 3_000),
          );
          if (Result.isFailure(second)) {
            page.state.pushNotice({
              kind: "capture",
              text: "the page is still at the capture's size (clearDeviceMetricsOverride failed)",
              timestampMs: yield* Clock.currentTimeMillis,
            });
          }
        });

        const shot = yield* Effect.gen(function* () {
          if (size !== undefined) {
            yield* page.session
              .send(
                "Emulation.setDeviceMetricsOverride",
                {
                  width: size.width,
                  height: size.height,
                  deviceScaleFactor: size.scale,
                  mobile: false,
                },
                5_000,
              )
              .pipe(Effect.mapError((error) => toObuWorkerError(error, "no")));
            metricsOverridden = true;
            for (let poll = 0; poll < 8; poll += 1) {
              const reply = yield* page.session
                .evalIsolated("[window.innerWidth,window.innerHeight]", {
                  returnByValue: true,
                  awaitPromise: false,
                  timeoutMs: 1_500,
                })
                .pipe(Effect.orElseSucceed(() => undefined));
              const dims = at(reply, "result", "value");
              if (Array.isArray(dims) && dims[0] === size.width && dims[1] === size.height) {
                break;
              }
              yield* Effect.sleep(Duration.millis(25));
            }
          }

          if (payload.args.marks === true) {
            if (
              isUnansweredCapture(page.state.model.capture) ||
              page.state.model.refTable.entries.size === 0
            ) {
              yield* page.capture().pipe(Effect.mapError((error) => toObuWorkerError(error, "no")));
            }
            overlayId = yield* mountMarksOverlay(page);
          }

          const clip = yield* resolveCropClip(page, {
            ...(payload.args.ref === undefined ? {} : { ref: payload.args.ref }),
            ...(payload.args.selector === undefined ? {} : { selector: payload.args.selector }),
          });

          return yield* page
            .screenshot({
              path: payload.path,
              format: payload.format,
              ...(payload.args.quality === undefined ? {} : { quality: payload.args.quality }),
              ...(payload.args.full === true || clip !== undefined ? { fullPage: true } : {}),
              ...(clip === undefined ? {} : { clip }),
              ...(size === undefined ? {} : { dpr: size.scale }),
            })
            .pipe(
              Effect.mapError((error) =>
                error._tag === "CaptureError"
                  ? new ObuWorkerError({
                      code: "DRIVER_ERROR",
                      message: error.message,
                      dispatched: "no",
                    })
                  : toObuWorkerError(error, "no"),
              ),
            );
        }).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              if (overlayId !== undefined) {
                yield* removeMarksOverlay(page, overlayId);
              }
              yield* clearOverride;
            }),
          ),
        );

        const notices = yield* drainNotices(page, deps.alerts);
        const kb = Math.max(1, Math.round(shot.bytes / 1024));
        const baseText = `screenshot saved to ${shot.path} (${shot.width}x${shot.height} px, ${kb} KB)`;
        const text = appendTextNotices(baseText, notices);

        return {
          text,
          path: shot.path,
          width: shot.width,
          height: shot.height,
        };
      }),
    ),
  );
});
