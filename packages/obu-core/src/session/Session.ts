import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";

import * as Logins from "../core/Logins.ts";
import * as WorkerConfig from "../core/WorkerConfig.ts";
import * as LaneRuntime from "../lanes/LaneRuntime.ts";
import { validateNavUrl } from "../page/navigate.ts";
import { ObuWorkerError } from "../rpc/errors.ts";
import type { TabSummary, WaitUntil, WorkerStatus } from "../rpc/schemas.ts";
import * as TabRegistry from "./TabRegistry.ts";

export const IDLE_TICK_INTERVAL_MS = 15_000;

export class Session extends Context.Service<
  Session,
  {
    readonly touch: Effect.Effect<void>;
    readonly trackInFlight: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
    readonly ensure: Effect.Effect<LaneRuntime.LaneEnsureResult, ObuWorkerError>;
    readonly resolveTab: (tabId?: string) => Effect.Effect<TabRegistry.TabHandle, ObuWorkerError>;
    readonly listTabs: Effect.Effect<ReadonlyArray<typeof TabSummary.Type>, ObuWorkerError>;
    readonly openTab: (
      url?: string,
      options?: { readonly waitUntil?: WaitUntil },
    ) => Effect.Effect<{ readonly id: string }, ObuWorkerError>;
    readonly closeTab: (id: string) => Effect.Effect<void, ObuWorkerError>;
    readonly closeOwnTabs: (
      forget: boolean,
    ) => Effect.Effect<TabRegistry.CloseOwnTabsOutcome, ObuWorkerError>;
    readonly tickOnce: Effect.Effect<void>;
    readonly shutdown: Effect.Effect<void>;
    readonly status: Effect.Effect<WorkerStatus>;
    readonly inFlightCount: () => number;
  }
>()("@onicode/obu-core/session/Session") {}

const make = Effect.gen(function* () {
  const config = yield* WorkerConfig.WorkerConfig;
  const lane = yield* LaneRuntime.LaneRuntime;
  const tabs = yield* TabRegistry.TabRegistry;
  const logins = yield* Logins.Logins;

  const ensureLock = Semaphore.makeUnsafe(1);
  let inFlight = 0;
  let lastActivityMs = yield* Clock.currentTimeMillis;
  let loginsRestored = false;

  const touch = Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
    Effect.sync(() => {
      lastActivityMs = nowMs;
    }),
  );

  const trackInFlight = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        inFlight += 1;
      }),
      () => effect,
      () =>
        Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
          Effect.sync(() => {
            inFlight = Math.max(0, inFlight - 1);
            lastActivityMs = nowMs;
          }),
        ),
    );

  // Untraced: called inside ensureLock under the public Session operation span.
  const ensureLocked = Effect.fnUntraced(function* () {
    const ensured = yield* lane.ensure;
    if (ensured.relaunched) {
      yield* tabs.clearAll;
      loginsRestored = false;
    }
    if (lane.lane === "agent" && !lane.attached() && !loginsRestored) {
      loginsRestored = true;
      const initial = yield* Effect.result(tabs.resolve());
      if (Result.isSuccess(initial)) {
        yield* logins.restore(initial.success.page.session).pipe(Effect.ignore);
      }
    }
    return ensured;
  });

  const ensure: Effect.Effect<LaneRuntime.LaneEnsureResult, ObuWorkerError> = ensureLock
    .withPermits(1)(ensureLocked())
    .pipe(Effect.withSpan("Session.ensure"));

  const resolveTab = Effect.fn("Session.resolveTab")(function* (tabId?: string) {
    return yield* ensureLock.withPermits(1)(
      Effect.gen(function* () {
        yield* ensureLocked();
        return yield* tabs.resolve(tabId);
      }),
    );
  });

  const listTabs: Effect.Effect<ReadonlyArray<typeof TabSummary.Type>, ObuWorkerError> = ensureLock
    .withPermits(1)(
      Effect.gen(function* () {
        yield* ensureLocked();
        return yield* tabs.listTabs;
      }),
    )
    .pipe(Effect.withSpan("Session.listTabs"));

  const openTab = Effect.fn("Session.openTab")(function* (
    url?: string,
    options?: { readonly waitUntil?: WaitUntil },
  ) {
    // Validate URL before launching a browser so invalid arguments never spawn Chrome.
    const trimmed = url?.trim() ?? "";
    if (trimmed.length > 0 && trimmed.toLowerCase() !== "about:blank") {
      const validated = validateNavUrl(trimmed);
      if (Result.isFailure(validated)) {
        return yield* new ObuWorkerError({
          code: "BAD_ARGUMENT",
          message: validated.failure.message,
          dispatched: "no",
        });
      }
    }
    return yield* ensureLock.withPermits(1)(
      Effect.gen(function* () {
        yield* ensureLocked();
        return yield* tabs.openTab(url, {
          background: true,
          ...(options?.waitUntil === undefined ? {} : { waitUntil: options.waitUntil }),
        });
      }),
    );
  });

  const closeTab = Effect.fn("Session.closeTab")(function* (id: string) {
    yield* ensureLock.withPermits(1)(
      Effect.gen(function* () {
        yield* ensureLocked();
        yield* tabs.closeTab(id);
      }),
    );
  });

  const closeOwnTabs = Effect.fn("Session.closeOwnTabs")(function* (forget: boolean) {
    return yield* ensureLock.withPermits(1)(tabs.closeOwnTabs(forget));
  });

  // Untraced: called under Session.tickOnce and Session.shutdown spans.
  const snapshotLoginsIfOwned = Effect.fnUntraced(function* () {
    if (lane.lane !== "agent" || lane.attached() || !lane.isLaunched()) return;
    const lead = tabs.leadTab();
    if (lead === undefined || lead.page.isClosed()) return;
    yield* logins.snapshot(lead.page.session).pipe(Effect.ignore);
  });

  const tickOnce: Effect.Effect<void> = Effect.gen(function* () {
    if (inFlight > 0) return;
    const nowMs = yield* Clock.currentTimeMillis;
    const idleMs = Math.max(0, nowMs - lastActivityMs);
    const outcome = yield* lane.tick(idleMs);
    if (outcome.resetTabs) {
      yield* ensureLock.withPermits(1)(
        Effect.gen(function* () {
          yield* tabs.clearAll;
          loginsRestored = false;
        }),
      );
      return;
    }
    if (outcome.snapshotLogins) {
      yield* ensureLock.withPermits(1)(snapshotLoginsIfOwned());
    }
  }).pipe(Effect.withSpan("Session.tickOnce"));

  const shutdown: Effect.Effect<void> = ensureLock
    .withPermits(1)(
      Effect.gen(function* () {
        yield* snapshotLoginsIfOwned();
        yield* tabs.clearAll;
        yield* lane.shutdown;
        loginsRestored = false;
      }),
    )
    .pipe(Effect.withSpan("Session.shutdown"));

  // Periodic 15s idle tick; runs only while no RPC is in flight.
  yield* Effect.forever(
    Effect.sleep(Duration.millis(IDLE_TICK_INTERVAL_MS)).pipe(Effect.andThen(tickOnce)),
  ).pipe(Effect.forkScoped);

  yield* Effect.addFinalizer(() => shutdown);

  const status: Effect.Effect<WorkerStatus> = Effect.sync(() => {
    const cdp = lane.cdpStats();
    return {
      rssBytes: process.memoryUsage().rss,
      inFlight,
      tabs: tabs.count(),
      lane: config.target,
      launched: lane.isLaunched(),
      cdpLagged: cdp.lagged,
      cdpShrunk: cdp.shrunk,
    };
  });

  return Session.of({
    touch,
    trackInFlight,
    ensure,
    resolveTab,
    listTabs,
    openTab,
    closeTab,
    closeOwnTabs,
    tickOnce,
    shutdown,
    status,
    inFlightCount: () => inFlight,
  });
});

export const layer = Layer.effect(Session, make);
