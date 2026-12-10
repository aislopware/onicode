import * as Effect from "effect/Effect";

import { toObuWorkerError } from "../cdp/errors.ts";
import type { InvalidKeyError } from "../input/keys.ts";
import type { LocatorBridgeError } from "../locator/LocatorBridge.ts";
import { type Dispatched, ObuWorkerError } from "../rpc/errors.ts";
import type { Observation, ObservePayload } from "../rpc/schemas.ts";
import type * as Session from "../session/Session.ts";

export const mapLocatorError = (
  error: LocatorBridgeError,
  dispatched: Dispatched,
  options?: { readonly goneAsNavFailed?: boolean },
): ObuWorkerError => {
  switch (error._tag) {
    case "LocatorRefusal":
      return new ObuWorkerError({
        code: error.code,
        message: error.message,
        dispatched,
        ...(error.detail === undefined ? {} : { detail: error.detail }),
        ...(error.by === undefined ? {} : { by: error.by }),
      });
    case "LocatorPageError":
      return new ObuWorkerError({
        code: error.code,
        message: error.message,
        dispatched,
        detail: error.detail,
      });
    case "DocumentGone":
      return new ObuWorkerError({
        code: options?.goneAsNavFailed === true ? "NAVIGATION_FAILED" : "NODE_STALE",
        message: error.message,
        dispatched,
        detail: error.detail,
      });
    case "ReaderError":
      return new ObuWorkerError({
        code: "DRIVER_ERROR",
        message: error.message,
        dispatched,
      });
    default:
      return toObuWorkerError(error, dispatched);
  }
};

export const mapKeyError = (
  error: Parameters<typeof toObuWorkerError>[0] | InvalidKeyError,
): ObuWorkerError => {
  if (error._tag === "InvalidKeyError") {
    return new ObuWorkerError({
      code: "BAD_ARGUMENT",
      message: error.message,
      dispatched: "no",
    });
  }
  const mapped = toObuWorkerError(error, "unknown");
  if (mapped.code === "PANEL_RESTRICTED") {
    return new ObuWorkerError({
      code: mapped.code,
      message: mapped.message,
      dispatched: "no",
      ...(mapped.controlReason === undefined ? {} : { controlReason: mapped.controlReason }),
    });
  }
  return mapped;
};

/** Observe runs concurrently without taking the tab's page lock. */
export const runObserve = Effect.fn("Actions.observe")(function* (
  session: Session.Session["Service"],
  payload: ObservePayload,
): Effect.fn.Return<Observation, ObuWorkerError> {
  const tab = yield* session.resolveTab(payload.tab);
  return yield* tab.page.locator
    .observe(tab.page.session, {
      expr: payload.expr,
      waitMs: payload.waitMs,
      ...(payload.sinceRev === undefined ? {} : { sinceRev: payload.sinceRev }),
      ...(payload.nearest === undefined ? {} : { nearest: payload.nearest }),
    })
    .pipe(Effect.mapError((error) => mapLocatorError(error, "no", { goneAsNavFailed: true })));
});
