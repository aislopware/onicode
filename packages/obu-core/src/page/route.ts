import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import type { CdpEvent } from "../cdp/CdpClient.ts";
import type { CdpSession } from "../cdp/CdpSession.ts";
import { CdpTimeout } from "../cdp/errors.ts";
import { Lagged } from "../cdp/EventBus.ts";
import { stringAt } from "../cdp/json.ts";
import type { NetworkTrackerState } from "./logs.ts";
import { waitForSettleAdaptive } from "./perception/wait.ts";

export const ROUTE_BUDGET_MS = 2_500;
export const NAVIGATION_WINDOW_MS = 300;
export const PATIENCE_MS = 1_050;
export const TAIL_MS = 160;
export const SETTLE_CAP_MS = 1_500;
export const NOTE_TTL_MS = 2_000;

export type NavigationKind = "none" | "same-document" | "cross-document";

export interface RouteSettle {
  readonly kind: NavigationKind;
  readonly url?: string;
  readonly settled: boolean;
  readonly elapsedMs: number;
}

export interface RouteEpoch {
  epoch: number;
  lastNavigationKind: NavigationKind;
  lastNavigatedAtMs: number;
  lastUrl: string;
  readonly bump: (kind: "same-document" | "cross-document", url: string, nowMs: number) => number;
  readonly withinNavWindow: (nowMs: number, windowMs?: number) => boolean;
}

export const makeRouteEpoch = (): RouteEpoch => {
  const state: RouteEpoch = {
    epoch: 0,
    lastNavigationKind: "none",
    lastNavigatedAtMs: 0,
    lastUrl: "",
    bump: (kind, url, nowMs) => {
      state.epoch += 1;
      state.lastNavigationKind = kind;
      state.lastNavigatedAtMs = nowMs;
      state.lastUrl = url;
      return state.epoch;
    },
    withinNavWindow: (nowMs, windowMs = NAVIGATION_WINDOW_MS) =>
      state.lastNavigatedAtMs > 0 && nowMs - state.lastNavigatedAtMs <= windowMs,
  };
  return state;
};

export const isMainFrameNavigation = (
  event: CdpEvent,
  mainFrameId: string | undefined,
):
  | { readonly kind: "started" | "same-document" | "cross-document"; readonly url?: string }
  | undefined => {
  if (event.method === "Page.frameStartedNavigating") {
    const frameId = stringAt(event.params, "frameId");
    if (mainFrameId !== undefined && frameId !== undefined && frameId !== mainFrameId) {
      return undefined;
    }
    const url = stringAt(event.params, "url");
    return { kind: "started", ...(url === undefined ? {} : { url }) };
  }
  if (event.method === "Page.navigatedWithinDocument") {
    const frameId = stringAt(event.params, "frameId");
    if (mainFrameId !== undefined && frameId !== undefined && frameId !== mainFrameId) {
      return undefined;
    }
    const url = stringAt(event.params, "url");
    return { kind: "same-document", ...(url === undefined ? {} : { url }) };
  }
  if (event.method === "Page.frameNavigated") {
    const frameId = stringAt(event.params, "frame", "id");
    const parentId = stringAt(event.params, "frame", "parentId");
    if (parentId !== undefined) return undefined;
    if (mainFrameId !== undefined && frameId !== undefined && frameId !== mainFrameId) {
      return undefined;
    }
    const url = stringAt(event.params, "frame", "url");
    return { kind: "cross-document", ...(url === undefined ? {} : { url }) };
  }
  return undefined;
};

const ALLOWED_SCHEMES = new Set(["http:", "https:", "about:", "data:"]);

export const isAllowedNavigationUrl = (rawUrl: string): boolean => {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) return false;
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed);
  if (schemeMatch === null) return true;
  return ALLOWED_SCHEMES.has(`${schemeMatch[1]!.toLowerCase()}:`);
};

export interface NavWatchOptions {
  readonly windowMs?: number;
  readonly settleBudgetMs?: number;
  readonly tracker?: NetworkTrackerState;
  readonly routeEpoch?: RouteEpoch;
}

export interface NavWatch {
  readonly waitForOutcome: (options?: NavWatchOptions) => Effect.Effect<RouteSettle>;
}

/** Subscribes before an input runs so navigation events triggered by that input are never missed. */
export const startNavWatch = Effect.fn("Route.startNavWatch")(function* (
  session: CdpSession,
  mainFrameId: () => string | undefined,
) {
  const sub = yield* session.subscribe;

  const waitForOutcome = Effect.fn("Route.waitForOutcome")(function* (options?: NavWatchOptions) {
    const windowMs = options?.windowMs ?? NAVIGATION_WINDOW_MS;
    const settleBudgetMs = Math.min(SETTLE_CAP_MS, options?.settleBudgetMs ?? SETTLE_CAP_MS);
    const startMs = yield* Clock.currentTimeMillis;
    let deadlineMs = startMs + windowMs;
    let detectedKind: NavigationKind = "none";
    let detectedUrl: string | undefined;
    let sawStarted = false;

    while (true) {
      const nowMs = yield* Clock.currentTimeMillis;
      const remaining = deadlineMs - nowMs;
      if (remaining <= 0) break;

      const next = yield* Effect.result(
        sub.recv.pipe(
          Effect.timeoutOrElse({
            duration: Duration.millis(remaining),
            orElse: () => Effect.fail(new CdpTimeout({ timeoutMs: remaining })),
          }),
        ),
      );
      if (Result.isFailure(next)) break;
      const event = next.success;
      if (event === Lagged) continue;

      const nav = isMainFrameNavigation(event, mainFrameId());
      if (nav !== undefined) {
        if (nav.url !== undefined) detectedUrl = nav.url;
        if (nav.kind === "started") {
          if (!sawStarted) {
            sawStarted = true;
            deadlineMs = Math.max(deadlineMs, (yield* Clock.currentTimeMillis) + PATIENCE_MS);
          }
          continue;
        }
        if (nav.kind === "cross-document") {
          detectedKind = "cross-document";
          const commitMs = yield* Clock.currentTimeMillis;
          options?.routeEpoch?.bump("cross-document", detectedUrl ?? "", commitMs);
          break;
        }
        if (nav.kind === "same-document") {
          detectedKind = "same-document";
          const commitMs = yield* Clock.currentTimeMillis;
          options?.routeEpoch?.bump("same-document", detectedUrl ?? "", commitMs);
          break;
        }
      }
      if (sawStarted && event.method === "Page.loadEventFired") {
        detectedKind = "cross-document";
        const commitMs = yield* Clock.currentTimeMillis;
        options?.routeEpoch?.bump("cross-document", detectedUrl ?? "", commitMs);
        break;
      }
    }

    let settled = true;
    if (detectedKind === "cross-document" && options?.tracker !== undefined) {
      const report = yield* waitForSettleAdaptive(session, options.tracker, settleBudgetMs);
      settled = report.settled;
    } else if (detectedKind === "same-document") {
      yield* Effect.sleep(Duration.millis(TAIL_MS));
    }

    const elapsedMs = (yield* Clock.currentTimeMillis) - startMs;
    const outcome: RouteSettle = {
      kind: detectedKind,
      ...(detectedUrl === undefined ? {} : { url: detectedUrl }),
      settled,
      elapsedMs,
    };
    return outcome;
  });

  const watch: NavWatch = { waitForOutcome };
  return watch;
});
