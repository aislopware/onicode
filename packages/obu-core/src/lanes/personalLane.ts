import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";

import * as CdpClient from "../cdp/CdpClient.ts";
import { CdpSession } from "../cdp/CdpSession.ts";
import { listPageTargets, waitForTargetClosed } from "../cdp/discovery.ts";
import { toObuWorkerError } from "../cdp/errors.ts";
import { booleanAt, stringAt } from "../cdp/json.ts";
import * as WsTransport from "../cdp/transports/WsTransport.ts";
import * as Behavior from "../core/Behavior.ts";
import * as LaunchFacts from "../core/LaunchFacts.ts";
import * as Rng from "../core/Rng.ts";
import * as WorkerConfig from "../core/WorkerConfig.ts";
import type { PageAttachHooks } from "../page/model.ts";
import * as RealBrowserAttacher from "../realbrowser/RealBrowserAttacher.ts";
import { ObuWorkerError } from "../rpc/errors.ts";
import { startHum } from "../stealth/hum.ts";
import {
  type LaneConnection,
  type LaneEnsureResult,
  LaneRuntime,
  type LaneTarget,
  type LaneTickOutcome,
  aggregateCdpStats,
  makeHumStateAdapter,
  mapTransportErrorToWorker,
} from "./LaneRuntime.ts";

interface ActivePersonalBrowser {
  readonly browser: RealBrowserAttacher.AttachedBrowser;
  readonly scope: Scope.Closeable;
}

const make = Effect.gen(function* () {
  const config = yield* WorkerConfig.WorkerConfig;
  const attacher = yield* RealBrowserAttacher.RealBrowserAttacher;
  const launchFacts = yield* LaunchFacts.LaunchFacts;
  const behavior = yield* Behavior.Behavior;
  const rngService = yield* Rng.Rng;

  let active: ActivePersonalBrowser | undefined;
  const liveClients = new Set<CdpClient.CdpClient>();

  const teardownActive = Effect.fn("PersonalLane.teardownActive")(function* () {
    const current = active;
    if (current === undefined) return;
    active = undefined;
    liveClients.delete(current.browser.browserClient);
    // Attached personal browsers belong to the user and must never be closed or killed.
    if (!current.browser.attached && current.browser.launched !== undefined) {
      yield* current.browser.launched.shutdownGracefully.pipe(Effect.ignore);
    }
    yield* Scope.close(current.scope, Exit.void);
  });

  yield* Effect.addFinalizer(() => teardownActive());

  const mapRealBrowserError = (error: RealBrowserAttacher.RealBrowserError): ObuWorkerError => {
    if (error.reason.includes("403")) {
      return new ObuWorkerError({
        code: "CONSENT_DECLINED",
        message: error.message,
        dispatched: "no",
        detail: error.reason,
      });
    }
    return new ObuWorkerError({
      code: "BROWSER_CLOSED",
      message: error.message,
      dispatched: "no",
      detail: error.reason,
    });
  };

  const ensure: Effect.Effect<LaneEnsureResult, ObuWorkerError> = Effect.gen(function* () {
    let relaunched = false;
    if (active !== undefined) {
      const current = active.browser;
      const clientGone = current.browserClient.isClosed();
      const childExited =
        !current.attached && current.launched !== undefined
          ? yield* current.launched.hasExited
          : false;
      if (!clientGone && !childExited) {
        return {
          launched: true,
          relaunched: false,
          attached: current.attached,
          base: current.base,
        } satisfies LaneEnsureResult;
      }
      yield* teardownActive();
      relaunched = true;
    }

    const childScope = yield* Scope.make();
    const browser = yield* attacher.connect({ visible: true }).pipe(
      Effect.mapError(mapRealBrowserError),
      Scope.provide(childScope),
      Effect.onError(() => Scope.close(childScope, Exit.void)),
    );
    liveClients.add(browser.browserClient);
    active = { browser, scope: childScope };

    return {
      launched: true,
      relaunched,
      attached: browser.attached,
      base: browser.base,
    } satisfies LaneEnsureResult;
  }).pipe(Effect.withSpan("PersonalLane.ensure"));

  const tryAttachExisting = Effect.fn("PersonalLane.tryAttachExisting")(
    function* (): Effect.fn.Return<boolean, ObuWorkerError> {
      if (active !== undefined) {
        const current = active.browser;
        const clientGone = current.browserClient.isClosed();
        const childExited =
          !current.attached && current.launched !== undefined
            ? yield* current.launched.hasExited
            : false;
        if (!clientGone && !childExited) {
          return true;
        }
        yield* teardownActive();
      }

      const childScope = yield* Scope.make();
      const browser = yield* attacher.tryAttachExisting().pipe(
        Effect.mapError(mapRealBrowserError),
        Scope.provide(childScope),
        Effect.onError(() => Scope.close(childScope, Exit.void)),
      );
      if (browser === undefined) {
        yield* Scope.close(childScope, Exit.void);
        return false;
      }

      liveClients.add(browser.browserClient);
      active = { browser, scope: childScope };
      return true;
    },
  );

  const requireActive = Effect.suspend(() =>
    active !== undefined
      ? Effect.succeed(active)
      : Effect.fail(
          new ObuWorkerError({
            code: "BROWSER_CLOSED",
            message: "personal browser is not connected",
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
  ).pipe(Effect.withSpan("PersonalLane.listTargets"));

  const connect = Effect.fn("PersonalLane.connect")(function* (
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
      browserClient: current.browser.browserClient,
    };
    return connection;
  });

  const openTarget = Effect.fn("PersonalLane.openTarget")(function* (
    url: string,
    options?: { readonly background?: boolean },
  ) {
    const current = yield* requireActive;
    const browserClient = current.browser.browserClient;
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

  const closeTarget = Effect.fn("PersonalLane.closeTarget")(function* (targetId: string) {
    const current = yield* requireActive;
    const reply = yield* current.browser.browserClient
      .send("Target.closeTarget", { targetId })
      .pipe(Effect.mapError((error) => toObuWorkerError(error, "unknown")));
    const closed = booleanAt(reply, "success") ?? true;
    if (closed) yield* waitForTargetClosed(current.browser.base, targetId);
    return closed;
  });

  const pageHooks = (_connection: LaneConnection): PageAttachHooks => ({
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

  const tick = Effect.fn("PersonalLane.tick")(function* (idleMs: number) {
    if (active === undefined) {
      return { resetTabs: false, snapshotLogins: false } satisfies LaneTickOutcome;
    }
    const current = active.browser;
    if (current.browserClient.isClosed()) {
      yield* teardownActive();
      return { resetTabs: true, snapshotLogins: false } satisfies LaneTickOutcome;
    }
    if (!current.attached && current.launched !== undefined) {
      if (yield* current.launched.hasExited) {
        yield* teardownActive();
        return { resetTabs: true, snapshotLogins: false } satisfies LaneTickOutcome;
      }
      const facts = yield* launchFacts.get;
      if (
        facts.launchedHeadless &&
        config.idleTimeoutSecs > 0 &&
        idleMs >= config.idleTimeoutSecs * 1000
      ) {
        yield* teardownActive();
        return { resetTabs: true, snapshotLogins: false } satisfies LaneTickOutcome;
      }
    }
    return { resetTabs: false, snapshotLogins: false } satisfies LaneTickOutcome;
  });

  return LaneRuntime.of({
    target: "personal",
    lane: "real",
    stealth: false,
    attached: () => active?.browser.attached ?? true,
    beforeUnloadHandledByHost: false,
    isLaunched: () => active !== undefined,
    endpointKey: () => active?.browser.base ?? "personal",
    flatpakStagingDir: () => active?.browser.launched?.flatpakStagingDir,
    tryAttachExisting,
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
