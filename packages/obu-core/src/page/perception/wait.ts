import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import type { CdpSession, SessionSubscription } from "../../cdp/CdpSession.ts";
import { type CdpClosed, type CdpFailure, CdpTimeout } from "../../cdp/errors.ts";
import { Lagged } from "../../cdp/EventBus.ts";
import { booleanAt, stringAt } from "../../cdp/json.ts";
import type { NetworkTrackerState } from "../logs.ts";

export type WaitUntil = "commit" | "domcontentloaded" | "load" | "networkidle";

export interface SettleReport {
  readonly settled: boolean;
  readonly elapsedMs: number;
  readonly reason: "quiet" | "budget" | "dom-stable" | "network-idle";
}

const POLL_INTERVAL_MS = 50;

export const parseWaitUntil = (raw: string | undefined): WaitUntil => {
  switch (raw?.trim().toLowerCase()) {
    case "commit":
      return "commit";
    case "domcontentloaded":
    case "dcl":
      return "domcontentloaded";
    case "networkidle":
    case "networkidle0":
    case "networkidle2":
      return "networkidle";
    default:
      return "load";
  }
};

const encodeLiteral = (value: unknown): string => JSON.stringify(value);

const readReadyState = Effect.fnUntraced(function* (session: CdpSession) {
  const reply = yield* session
    .evalIsolated("document.readyState", {
      returnByValue: true,
      awaitPromise: false,
      timeoutMs: 2_000,
    })
    .pipe(Effect.orElseSucceed(() => undefined));
  return stringAt(reply, "result", "value");
});

export const waitForLoad = Effect.fn("Perception.waitForLoad")(function* (
  session: CdpSession,
  timeoutMs = 10_000,
  options?: { readonly requireComplete?: boolean },
) {
  const requireComplete = options?.requireComplete ?? true;
  const startMs = yield* Clock.currentTimeMillis;
  const deadlineMs = startMs + Math.max(0, timeoutMs);

  while (true) {
    const state = yield* readReadyState(session);
    if (state === "complete" || (!requireComplete && state === "interactive")) {
      return true;
    }
    const nowMs = yield* Clock.currentTimeMillis;
    const remaining = deadlineMs - nowMs;
    if (remaining <= 0) return false;
    yield* Effect.sleep(Duration.millis(Math.min(POLL_INTERVAL_MS, remaining)));
  }
});

export const waitForLoadEvent = Effect.fn("Perception.waitForLoadEvent")(function* (
  subscription: SessionSubscription,
  eventMethod: "Page.loadEventFired" | "Page.domContentEventFired" | "Page.frameNavigated",
  timeoutMs: number,
) {
  const startMs = yield* Clock.currentTimeMillis;
  const deadlineMs = startMs + Math.max(0, timeoutMs);

  const loop: Effect.Effect<boolean, CdpClosed> = Effect.gen(function* () {
    while (true) {
      const nowMs = yield* Clock.currentTimeMillis;
      const remaining = deadlineMs - nowMs;
      if (remaining <= 0) return false;

      const next = yield* Effect.result(
        subscription.recv.pipe(
          Effect.timeoutOrElse({
            duration: Duration.millis(remaining),
            orElse: () => Effect.fail(new CdpTimeout({ timeoutMs })),
          }),
        ),
      );
      if (Result.isFailure(next)) {
        if (next.failure._tag === "CdpTimeout") return false;
        return yield* next.failure;
      }
      const event = next.success;
      if (event === Lagged) continue;
      if (event.method === eventMethod) return true;
    }
  });

  return yield* loop;
});

export const waitForNetworkIdle = Effect.fn("Perception.waitForNetworkIdle")(function* (
  tracker: NetworkTrackerState,
  options?: {
    readonly quietMs?: number;
    readonly timeoutMs?: number;
    readonly maxInflight?: number;
  },
) {
  const quietMs = Math.max(0, options?.quietMs ?? 500);
  const timeoutMs = Math.max(0, options?.timeoutMs ?? 5_000);
  const maxInflight = Math.max(0, options?.maxInflight ?? 0);
  const startMs = yield* Clock.currentTimeMillis;
  const deadlineMs = startMs + timeoutMs;
  let quietSinceMs: number | undefined;

  while (true) {
    const nowMs = yield* Clock.currentTimeMillis;
    const inflight = tracker.snapshotOpenCount();
    if (inflight <= maxInflight) {
      const reference = Math.max(tracker.lastActivityMs, quietSinceMs ?? nowMs);
      if (quietSinceMs === undefined) quietSinceMs = nowMs;
      if (nowMs - reference >= quietMs && nowMs - quietSinceMs >= quietMs) {
        return {
          settled: true,
          elapsedMs: nowMs - startMs,
          reason: "network-idle" as const,
        } satisfies SettleReport;
      }
    } else {
      quietSinceMs = undefined;
    }

    const remaining = deadlineMs - nowMs;
    if (remaining <= 0) {
      return {
        settled: false,
        elapsedMs: nowMs - startMs,
        reason: "budget" as const,
      } satisfies SettleReport;
    }
    yield* Effect.sleep(Duration.millis(Math.min(POLL_INTERVAL_MS, remaining)));
  }
});

export const waitUntil = Effect.fn("Perception.waitUntil")(function* (
  session: CdpSession,
  tracker: NetworkTrackerState,
  kind: WaitUntil,
  timeoutMs = 15_000,
) {
  switch (kind) {
    case "commit":
      return true;
    case "domcontentloaded":
      return yield* waitForLoad(session, timeoutMs, { requireComplete: false });
    case "load":
      return yield* waitForLoad(session, timeoutMs, { requireComplete: true });
    case "networkidle": {
      const startMs = yield* Clock.currentTimeMillis;
      yield* waitForLoad(session, Math.min(timeoutMs, 10_000), { requireComplete: true });
      const elapsed = (yield* Clock.currentTimeMillis) - startMs;
      const remaining = Math.max(0, timeoutMs - elapsed);
      const report = yield* waitForNetworkIdle(tracker, { quietMs: 500, timeoutMs: remaining });
      return report.settled;
    }
  }
});

const buildDomStableScript = (quietMs: number, maxWaitMs: number): string =>
  `new Promise(function(resolve){` +
  `var done=false;var obs=null;var qTimer=null;var capTimer=null;` +
  `function finish(v){if(done)return;done=true;if(obs)obs.disconnect();if(qTimer)clearTimeout(qTimer);if(capTimer)clearTimeout(capTimer);resolve(v);}` +
  `function arm(){if(qTimer)clearTimeout(qTimer);qTimer=setTimeout(function(){finish(true);},${Math.max(10, Math.round(quietMs))});}` +
  `capTimer=setTimeout(function(){finish(false);},${Math.max(20, Math.round(maxWaitMs))});` +
  `var root=document.documentElement||document.body;` +
  `if(!root||typeof MutationObserver!=='function'){arm();return;}` +
  `obs=new MutationObserver(function(){arm();});` +
  `obs.observe(root,{subtree:true,childList:true,attributes:true,characterData:true});` +
  `arm();` +
  `})`;

export const waitForDomStable = Effect.fn("Perception.waitForDomStable")(function* (
  session: CdpSession,
  quietMs = 200,
  timeoutMs = 1_500,
) {
  const startMs = yield* Clock.currentTimeMillis;
  const reply = yield* session
    .evalIsolated(buildDomStableScript(quietMs, timeoutMs), {
      returnByValue: true,
      awaitPromise: true,
      timeoutMs: timeoutMs + 1_000,
    })
    .pipe(Effect.orElseSucceed(() => undefined));
  const elapsedMs = (yield* Clock.currentTimeMillis) - startMs;
  const settled = booleanAt(reply, "result", "value") === true;
  const report: SettleReport = {
    settled,
    elapsedMs,
    reason: settled ? "dom-stable" : "budget",
  };
  return report;
});

export const waitForSettleWithNetwork = Effect.fn("Perception.waitForSettleWithNetwork")(function* (
  session: CdpSession,
  tracker: NetworkTrackerState,
  options?: {
    readonly quietMs?: number;
    readonly budgetMs?: number;
    readonly skipDomStable?: boolean;
  },
) {
  const quietMs = options?.quietMs ?? 200;
  const budgetMs = options?.budgetMs ?? 1_500;
  const startMs = yield* Clock.currentTimeMillis;
  const netBudgetMs = Math.min(budgetMs, Math.max(quietMs * 2, 600));

  if (options?.skipDomStable === true) {
    const net = yield* waitForNetworkIdle(tracker, { quietMs, timeoutMs: netBudgetMs });
    const totalMs = (yield* Clock.currentTimeMillis) - startMs;
    return {
      settled: net.settled,
      elapsedMs: totalMs,
      reason: net.settled ? "quiet" : "budget",
    } satisfies SettleReport;
  }

  const [net, dom] = yield* Effect.all(
    [
      waitForNetworkIdle(tracker, { quietMs, timeoutMs: netBudgetMs }),
      waitForDomStable(session, quietMs, budgetMs),
    ],
    { concurrency: "unbounded" },
  );
  const totalMs = (yield* Clock.currentTimeMillis) - startMs;
  const settled = net.settled && dom.settled;
  return {
    settled,
    elapsedMs: totalMs,
    reason: settled ? "quiet" : "budget",
  } satisfies SettleReport;
});

export const waitForSettleAdaptive = Effect.fn("Perception.waitForSettleAdaptive")(function* (
  session: CdpSession,
  tracker: NetworkTrackerState,
  budgetMs = 1_500,
  options?: { readonly skipDomStable?: boolean },
) {
  const quietMs = tracker.snapshotOpenCount() > 0 ? 250 : 140;
  return yield* waitForSettleWithNetwork(session, tracker, {
    quietMs,
    budgetMs,
    ...(options?.skipDomStable === undefined ? {} : { skipDomStable: options.skipDomStable }),
  });
});

export const waitForSettle = Effect.fn("Perception.waitForSettle")(function* (
  session: CdpSession,
  tracker: NetworkTrackerState,
  budgetMs = 1_500,
) {
  return yield* waitForSettleAdaptive(session, tracker, budgetMs);
});

export const reSettle = Effect.fn("Perception.reSettle")(function* (
  session: CdpSession,
  tracker: NetworkTrackerState,
  budgetMs = 800,
) {
  return yield* waitForSettleWithNetwork(session, tracker, { quietMs: 120, budgetMs });
});

export const waitForSelector = Effect.fn("Perception.waitForSelector")(function* (
  session: CdpSession,
  selector: string,
  timeoutMs = 10_000,
  options?: { readonly visible?: boolean; readonly hidden?: boolean },
) {
  const startMs = yield* Clock.currentTimeMillis;
  const deadlineMs = startMs + Math.max(0, timeoutMs);
  const checkVisible = options?.visible === true;
  const checkHidden = options?.hidden === true;
  const expr =
    `(()=>{var el=document.querySelector(${encodeLiteral(selector)});` +
    (checkHidden
      ? `if(!el)return true;var s=getComputedStyle(el);var r=el.getBoundingClientRect();return s.display==='none'||s.visibility==='hidden'||r.width===0||r.height===0;})()`
      : checkVisible
        ? `if(!el)return false;var s=getComputedStyle(el);var r=el.getBoundingClientRect();return s.display!=='none'&&s.visibility!=='hidden'&&s.opacity!=='0'&&r.width>0&&r.height>0;})()`
        : `return !!el;})()`);

  while (true) {
    const reply = yield* session
      .evalIsolated(expr, { returnByValue: true, awaitPromise: false, timeoutMs: 2_000 })
      .pipe(Effect.orElseSucceed(() => undefined));
    if (booleanAt(reply, "result", "value") === true) return true;
    const nowMs = yield* Clock.currentTimeMillis;
    const remaining = deadlineMs - nowMs;
    if (remaining <= 0) return false;
    yield* Effect.sleep(Duration.millis(Math.min(POLL_INTERVAL_MS, remaining)));
  }
});

export const waitForText = Effect.fn("Perception.waitForText")(function* (
  session: CdpSession,
  text: string,
  timeoutMs = 10_000,
) {
  const startMs = yield* Clock.currentTimeMillis;
  const deadlineMs = startMs + Math.max(0, timeoutMs);
  const needle = text.toLowerCase();
  const expr =
    `(()=>{var t=((document.body&&(document.body.innerText||document.body.textContent))||'').toLowerCase();` +
    `return t.indexOf(${encodeLiteral(needle)})>=0;})()`;

  while (true) {
    const reply = yield* session
      .evalIsolated(expr, { returnByValue: true, awaitPromise: false, timeoutMs: 2_000 })
      .pipe(Effect.orElseSucceed(() => undefined));
    if (booleanAt(reply, "result", "value") === true) return true;
    const nowMs = yield* Clock.currentTimeMillis;
    const remaining = deadlineMs - nowMs;
    if (remaining <= 0) return false;
    yield* Effect.sleep(Duration.millis(Math.min(POLL_INTERVAL_MS, remaining)));
  }
});

export const waitForUrl = Effect.fn("Perception.waitForUrl")(function* (
  session: CdpSession,
  matcher: string | RegExp | ((url: string) => boolean),
  timeoutMs = 10_000,
) {
  const startMs = yield* Clock.currentTimeMillis;
  const deadlineMs = startMs + Math.max(0, timeoutMs);
  const matches = (url: string): boolean => {
    if (typeof matcher === "string") return url.includes(matcher);
    if (matcher instanceof RegExp) return matcher.test(url);
    return matcher(url);
  };

  while (true) {
    const reply = yield* session
      .evalIsolated("location.href", { returnByValue: true, awaitPromise: false, timeoutMs: 2_000 })
      .pipe(Effect.orElseSucceed(() => undefined));
    const url = stringAt(reply, "result", "value");
    if (url !== undefined && matches(url)) return url;
    const nowMs = yield* Clock.currentTimeMillis;
    const remaining = deadlineMs - nowMs;
    if (remaining <= 0) return undefined;
    yield* Effect.sleep(Duration.millis(Math.min(POLL_INTERVAL_MS, remaining)));
  }
});

export type WaitError = CdpFailure;
