import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";

import * as BrowserLauncher from "../browser/BrowserLauncher.ts";
import * as CdpClient from "../cdp/CdpClient.ts";
import { CdpSession } from "../cdp/CdpSession.ts";
import { listPageTargets, waitForTargetClosed } from "../cdp/discovery.ts";
import { toObuWorkerError } from "../cdp/errors.ts";
import { booleanAt, stringAt } from "../cdp/json.ts";
import * as WsTransport from "../cdp/transports/WsTransport.ts";
import * as Behavior from "../core/Behavior.ts";
import * as Rng from "../core/Rng.ts";
import * as WorkerConfig from "../core/WorkerConfig.ts";
import type { PageAttachHooks } from "../page/model.ts";
import { ObuWorkerError } from "../rpc/errors.ts";
import { startHum } from "../stealth/hum.ts";
import * as StealthInjector from "../stealth/StealthInjector.ts";
import {
  LOGIN_SNAPSHOT_INTERVAL_MS,
  type LaneConnection,
  type LaneEnsureResult,
  LaneRuntime,
  type LaneTarget,
  type LaneTickOutcome,
  aggregateCdpStats,
  makeHumStateAdapter,
  mapTransportErrorToWorker,
} from "./LaneRuntime.ts";

interface ActiveIsolatedBrowser {
  readonly browser: BrowserLauncher.LaunchedBrowser;
  readonly browserClient: CdpClient.CdpClient | undefined;
  readonly scope: Scope.Closeable;
}

const make = Effect.gen(function* () {
  const config = yield* WorkerConfig.WorkerConfig;
  const launcher = yield* BrowserLauncher.BrowserLauncher;
  const stealth = yield* StealthInjector.StealthInjector;
  const behavior = yield* Behavior.Behavior;
  const rngService = yield* Rng.Rng;

  let active: ActiveIsolatedBrowser | undefined;
  let lastSnapshotMs = 0;
  const liveClients = new Set<CdpClient.CdpClient>();

  const teardownActive = Effect.fn("IsolatedLane.teardownActive")(function* () {
    const current = active;
    if (current === undefined) return;
    active = undefined;
    if (current.browserClient !== undefined) {
      liveClients.delete(current.browserClient);
    }
    yield* current.browser.shutdownGracefully.pipe(Effect.ignore);
    yield* Scope.close(current.scope, Exit.void);
  });

  yield* Effect.addFinalizer(() => teardownActive());

  const ensure: Effect.Effect<LaneEnsureResult, ObuWorkerError> = Effect.gen(function* () {
    let relaunched = false;
    if (active !== undefined) {
      const exited = yield* active.browser.hasExited;
      if (!exited) {
        return {
          launched: true,
          relaunched: false,
          attached: false,
          base: active.browser.base,
        } satisfies LaneEnsureResult;
      }
      yield* teardownActive();
      relaunched = true;
    }

    const childScope = yield* Scope.make();
    const { browser, browserClient } = yield* Effect.gen(function* () {
      const launchedBrowser = yield* launcher.launchIsolated({ noActivate: true }).pipe(
        Effect.mapError(
          (error) =>
            new ObuWorkerError({
              code: "BROWSER_CLOSED",
              message: error.message,
              dispatched: "no",
              detail: error.reason,
            }),
        ),
      );

      let client: CdpClient.CdpClient | undefined;
      if (launchedBrowser.wsUrl !== undefined && launchedBrowser.wsUrl.length > 0) {
        const transport = yield* WsTransport.connect(launchedBrowser.wsUrl).pipe(
          Effect.mapError((error) => mapTransportErrorToWorker(error, "no")),
        );
        client = yield* CdpClient.make(transport);
      }
      return { browser: launchedBrowser, browserClient: client };
    }).pipe(
      Scope.provide(childScope),
      Effect.onError(() => Scope.close(childScope, Exit.void)),
    );
    if (browserClient !== undefined) liveClients.add(browserClient);
    active = { browser, browserClient, scope: childScope };
    lastSnapshotMs = yield* Clock.currentTimeMillis;

    return {
      launched: true,
      relaunched,
      attached: false,
      base: browser.base,
    } satisfies LaneEnsureResult;
  }).pipe(Effect.withSpan("IsolatedLane.ensure"));

  const requireActive = Effect.suspend(() =>
    active !== undefined
      ? Effect.succeed(active)
      : Effect.fail(
          new ObuWorkerError({
            code: "BROWSER_CLOSED",
            message: "isolated browser is not launched",
            dispatched: "no",
          }),
        ),
  );

  const listTargets: Effect.Effect<ReadonlyArray<LaneTarget>, ObuWorkerError> = Effect.gen(
    function* () {
      const current = yield* requireActive;
      const pages = yield* listPageTargets(current.browser.base).pipe(
        Effect.mapError((error) => toObuWorkerError(error, "no")),
      );
      return pages.map((target) => ({
        id: target.id,
        url: target.url,
        title: target.title,
        ...(target.webSocketDebuggerUrl === undefined
          ? {}
          : { wsUrl: target.webSocketDebuggerUrl }),
      }));
    },
  ).pipe(Effect.withSpan("IsolatedLane.listTargets"));

  const connect = Effect.fn("IsolatedLane.connect")(function* (
    targetId: string,
    wsUrl?: string,
  ): Effect.fn.Return<LaneConnection, ObuWorkerError, Scope.Scope> {
    const current = yield* requireActive;
    let resolvedUrl = wsUrl;
    if (resolvedUrl === undefined) {
      const targets = yield* listTargets;
      const match = targets.find((candidate) => candidate.id === targetId);
      if (match === undefined) {
        return yield* new ObuWorkerError({
          code: "TAB_NOT_FOUND",
          message: `no tab ${targetId} in this session; list them with tabs.list`,
          dispatched: "no",
        });
      }
      resolvedUrl = match.wsUrl;
    }
    if (resolvedUrl === undefined || resolvedUrl.length === 0) {
      return yield* new ObuWorkerError({
        code: "DRIVER_ERROR",
        message: `tab ${targetId} has no WebSocket debugger URL`,
        dispatched: "no",
      });
    }

    const transport = yield* WsTransport.connect(resolvedUrl).pipe(
      Effect.mapError((error) => mapTransportErrorToWorker(error, "no")),
    );
    const client = yield* CdpClient.make(transport);
    liveClients.add(client);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        liveClients.delete(client);
      }),
    );

    const session = CdpSession.root(client);
    const connection: LaneConnection = {
      targetId,
      client,
      session,
      ...(current.browserClient === undefined ? {} : { browserClient: current.browserClient }),
    };
    return connection;
  });

  const openTarget = Effect.fn("IsolatedLane.openTarget")(function* (
    url: string,
    options?: { readonly background?: boolean },
  ) {
    const current = yield* requireActive;
    const browserClient = current.browserClient;
    if (browserClient === undefined) {
      return yield* new ObuWorkerError({
        code: "BROWSER_CLOSED",
        message: "the browser has no control connection to open a tab from",
        dispatched: "no",
      });
    }

    const bgParams = options?.background === false ? { url } : { url, background: true };
    const created = yield* Effect.result(browserClient.send("Target.createTarget", bgParams));
    const reply = Result.isSuccess(created)
      ? created.success
      : yield* browserClient
          .send("Target.createTarget", { url })
          .pipe(Effect.mapError((error) => toObuWorkerError(error, "unknown")));

    const targetId = stringAt(reply, "targetId");
    if (targetId === undefined || targetId.length === 0) {
      return yield* new ObuWorkerError({
        code: "DRIVER_ERROR",
        message: "Target.createTarget returned no targetId",
        dispatched: "unknown",
      });
    }
    const target: LaneTarget = { id: targetId, url, title: "", own: true };
    return target;
  });

  const closeTarget = Effect.fn("IsolatedLane.closeTarget")(function* (targetId: string) {
    const current = yield* requireActive;
    const browserClient = current.browserClient;
    if (browserClient === undefined) {
      return yield* new ObuWorkerError({
        code: "BROWSER_CLOSED",
        message: "the browser control connection is closed",
        dispatched: "no",
      });
    }
    const reply = yield* browserClient
      .send("Target.closeTarget", { targetId })
      .pipe(Effect.mapError((error) => toObuWorkerError(error, "unknown")));
    const closed = booleanAt(reply, "success") ?? true;
    if (closed) yield* waitForTargetClosed(current.browser.base, targetId);
    return closed;
  });

  const pageHooks = (_connection: LaneConnection): PageAttachHooks => ({
    applyStealth: (session, ctx) =>
      stealth.apply(session, { locale: ctx.locale }).pipe(Effect.as({ injected: true })),
    attachWorkers: (session, _mainFrameId, childScope) =>
      stealth.attachWorkers(session).pipe(Scope.provide(childScope)),
    startHum: (session, state, childScope) =>
      rngService.create.pipe(
        Effect.flatMap((rng) =>
          startHum(session, makeHumStateAdapter(state), behavior.profile, rng).pipe(
            Scope.provide(childScope),
          ),
        ),
        Effect.asVoid,
      ),
  });

  const tick = Effect.fn("IsolatedLane.tick")(function* (idleMs: number) {
    if (active === undefined) {
      return { resetTabs: false, snapshotLogins: false } satisfies LaneTickOutcome;
    }
    if (yield* active.browser.hasExited) {
      yield* teardownActive();
      return { resetTabs: true, snapshotLogins: false } satisfies LaneTickOutcome;
    }
    if (config.idleTimeoutSecs > 0 && idleMs >= config.idleTimeoutSecs * 1000) {
      yield* teardownActive();
      return { resetTabs: true, snapshotLogins: false } satisfies LaneTickOutcome;
    }
    const nowMs = yield* Clock.currentTimeMillis;
    if (nowMs - lastSnapshotMs >= LOGIN_SNAPSHOT_INTERVAL_MS) {
      lastSnapshotMs = nowMs;
      return { resetTabs: false, snapshotLogins: true } satisfies LaneTickOutcome;
    }
    return { resetTabs: false, snapshotLogins: false } satisfies LaneTickOutcome;
  });

  return LaneRuntime.of({
    target: "isolated",
    lane: "agent",
    stealth: true,
    attached: () => false,
    beforeUnloadHandledByHost: false,
    isLaunched: () => active !== undefined,
    endpointKey: () => active?.browser.base ?? "isolated",
    flatpakStagingDir: () => active?.browser.flatpakStagingDir,
    tryAttachExisting: Effect.fn("IsolatedLane.tryAttachExisting")(() =>
      Effect.sync(() => active !== undefined),
    ),
    ensure,
    listTargets,
    connect,
    openTarget,
    closeTarget,
    pageHooks,
    tick,
    shutdown: teardownActive(),
    cdpStats: () => aggregateCdpStats(liveClients),
  });
});

export const layer = Layer.effect(LaneRuntime, make);
