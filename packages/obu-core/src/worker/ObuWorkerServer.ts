import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as ActionService from "../actions/ActionService.ts";
import * as Alerts from "../browser/alerts.ts";
import * as BrowserLauncher from "../browser/BrowserLauncher.ts";
import * as ChromeDiscovery from "../browser/ChromeDiscovery.ts";
import * as Display from "../browser/Display.ts";
import * as Artifacts from "../core/Artifacts.ts";
import * as Behavior from "../core/Behavior.ts";
import * as Fingerprint from "../core/Fingerprint.ts";
import * as HostLaunchMemory from "../core/HostLaunchMemory.ts";
import * as LaunchFacts from "../core/LaunchFacts.ts";
import * as Logins from "../core/Logins.ts";
import * as ObuPaths from "../core/ObuPaths.ts";
import * as Rng from "../core/Rng.ts";
import * as SecureFs from "../core/SecureFs.ts";
import * as WorkerConfig from "../core/WorkerConfig.ts";
import * as InputDispatcher from "../input/InputDispatcher.ts";
import * as IsolatedLane from "../lanes/isolatedLane.ts";
import type * as LaneRuntime from "../lanes/LaneRuntime.ts";
import * as PanelLane from "../lanes/panelLane.ts";
import * as PersonalLane from "../lanes/personalLane.ts";
import * as LocatorBridge from "../locator/LocatorBridge.ts";
import * as Page from "../page/Page.ts";
import * as OrphanReaper from "../profile/OrphanReaper.ts";
import * as ProfileManager from "../profile/ProfileManager.ts";
import * as RealBrowserAttacher from "../realbrowser/RealBrowserAttacher.ts";
import { ObuWorkerError } from "../rpc/errors.ts";
import {
  type InProcessLinkPair,
  type IpcLink,
  makeInProcessLinkPair,
  makeServerProtocol,
} from "../rpc/ipcProtocol.ts";
import { ObuWorkerRpcs, UNBOUNDED_REPLIES } from "../rpc/ObuWorkerRpcs.ts";
import type { InitPayload, WorkerLane } from "../rpc/schemas.ts";
import * as Session from "../session/Session.ts";
import * as TabRegistry from "../session/TabRegistry.ts";
import * as StealthInjector from "../stealth/StealthInjector.ts";
import * as ObuTools from "../tools/ObuTools.ts";

export const OBU_CORE_VERSION = "0.1.0";

export interface ServeOnLinkOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly secureFsLayer?: Layer.Layer<SecureFs.SecureFs>;
  readonly rngLayer?: Layer.Layer<Rng.Rng>;
  readonly laneLayer?: Layer.Layer<LaneRuntime.LaneRuntime>;
  readonly actionOptions?: ActionService.ActionServiceOptions;
}

export interface WorkerServerHandle {
  readonly initialized: Effect.Effect<InitPayload>;
  readonly shutdownComplete: Effect.Effect<void>;
}

export interface InProcessWorkerHandle extends WorkerServerHandle, InProcessLinkPair {}

interface InitializedRuntime {
  readonly init: InitPayload;
  readonly lane: WorkerLane;
  readonly scope: Scope.Closeable;
  readonly session: Session.Session["Service"];
  readonly actions: ActionService.ActionService["Service"];
  readonly tools: ObuTools.ObuTools["Service"];
}

const sameInitConfig = (a: InitPayload, b: InitPayload): boolean =>
  a.home === b.home &&
  a.sessionName === b.sessionName &&
  a.target === b.target &&
  a.buildHash === b.buildHash;

const buildRuntime = Effect.fn("ObuWorkerServer.buildRuntime")(function* (
  init: InitPayload,
  link: IpcLink,
  options?: ServeOnLinkOptions,
) {
  const env = options?.env ?? {};
  const l1Root = Layer.mergeAll(
    WorkerConfig.layer(init, env),
    options?.secureFsLayer ?? SecureFs.layer,
    options?.rngLayer ?? Rng.layer,
    LaunchFacts.layer,
    LocatorBridge.layer,
  );
  const l1WithPaths = ObuPaths.layer.pipe(Layer.provideMerge(l1Root));
  const l1 = Layer.mergeAll(
    Behavior.layer,
    Fingerprint.layer,
    Artifacts.layer,
    Logins.layer,
    HostLaunchMemory.layer,
  ).pipe(Layer.provideMerge(l1WithPaths));

  const l2aBase = Layer.mergeAll(
    Alerts.layer,
    ChromeDiscovery.layer,
    OrphanReaper.layer,
    StealthInjector.layer,
    InputDispatcher.layer,
  ).pipe(Layer.provideMerge(l1));

  const l2a = Layer.mergeAll(Display.layer, ProfileManager.layer, Page.layer).pipe(
    Layer.provideMerge(l2aBase),
  );

  const l2b = RealBrowserAttacher.layer.pipe(
    Layer.provideMerge(BrowserLauncher.layer.pipe(Layer.provideMerge(l2a))),
  );

  const selectedLane: Layer.Layer<
    LaneRuntime.LaneRuntime,
    never,
    Layer.Success<typeof l2b>
  > = options?.laneLayer !== undefined
    ? options.laneLayer
    : init.target === "panel"
      ? PanelLane.layer(link)
      : init.target === "isolated"
        ? IsolatedLane.layer
        : PersonalLane.layer;

  const l2c = selectedLane.pipe(Layer.provideMerge(l2b));
  const l2e = TabRegistry.layer.pipe(Layer.provideMerge(l2c));
  const l2i = Session.layer.pipe(Layer.provideMerge(l2e));
  const fullLayer = Layer.mergeAll(
    ActionService.layerWithOptions(options?.actionOptions ?? {}),
    ObuTools.layer,
  ).pipe(Layer.provideMerge(l2i));

  const runtimeScope = yield* Scope.make();
  const ctx = yield* Layer.buildWithScope(fullLayer, runtimeScope).pipe(
    Effect.mapError(
      (error) =>
        new ObuWorkerError({
          code: "BAD_ARGUMENT",
          message: error.message,
          dispatched: "no",
        }),
    ),
    Effect.onError(() => Scope.close(runtimeScope, Exit.void)),
  );
  const config = Context.get(ctx, WorkerConfig.WorkerConfig);
  const session = Context.get(ctx, Session.Session);
  const actions = Context.get(ctx, ActionService.ActionService);
  const tools = Context.get(ctx, ObuTools.ObuTools);

  const runtime: InitializedRuntime = {
    init,
    lane: config.lane,
    scope: runtimeScope,
    session,
    actions,
    tools,
  };
  return runtime;
});

/**
 * Serves `ObuWorkerRpcs` over an `IpcLink` on forward channel `"f"` (and panel reverse channel `"r"`).
 * Builds the worker's lane/session layer lazily when `Init` arrives; non-`Init` calls before `Init`
 * fail with `NOT_INITIALIZED` (`dispatched: "no"`).
 */
export const serveOnLink = Effect.fn("ObuWorkerServer.serveOnLink")(function* (
  link: IpcLink,
  options?: ServeOnLinkOptions,
): Effect.fn.Return<WorkerServerHandle, never, Scope.Scope> {
  const initDeferred = yield* Deferred.make<InitPayload>();
  const shutdownDeferred = yield* Deferred.make<void>();
  const initLock = Semaphore.makeUnsafe(1);

  let runtime: InitializedRuntime | undefined;
  let shutDown = false;

  // Untraced: teardown helper called under Shutdown and scope finalizer.
  const closeRuntime = Effect.fnUntraced(function* () {
    const current = runtime;
    if (current === undefined) return;
    runtime = undefined;
    yield* current.session.shutdown.pipe(Effect.ignore);
    yield* Scope.close(current.scope, Exit.void);
  });

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      yield* closeRuntime();
      yield* Deferred.succeed(shutdownDeferred, undefined).pipe(Effect.ignore);
    }),
  );

  const requireRuntime = Effect.suspend(() => {
    if (runtime !== undefined) return Effect.succeed(runtime);
    if (shutDown) {
      return Effect.fail(
        new ObuWorkerError({
          code: "BROWSER_CLOSED",
          message: "worker has shut down",
          dispatched: "no",
        }),
      );
    }
    return Effect.fail(
      new ObuWorkerError({
        code: "NOT_INITIALIZED",
        message: "worker is not initialized; send Init first",
        dispatched: "no",
      }),
    );
  });

  const withTrackedRuntime = <A>(
    run: (rt: InitializedRuntime) => Effect.Effect<A, ObuWorkerError>,
  ): Effect.Effect<A, ObuWorkerError> =>
    Effect.flatMap(requireRuntime, (rt) => rt.session.trackInFlight(run(rt)));

  const handlersLayer = ObuWorkerRpcs.toLayer({
    Init: (payload) =>
      initLock.withPermits(1)(
        Effect.gen(function* () {
          if (shutDown) {
            return yield* new ObuWorkerError({
              code: "BROWSER_CLOSED",
              message: "worker has already shut down",
              dispatched: "no",
            });
          }
          if (runtime !== undefined) {
            if (sameInitConfig(runtime.init, payload)) {
              return { version: OBU_CORE_VERSION, lane: runtime.lane };
            }
            return yield* new ObuWorkerError({
              code: "ALREADY_INITIALIZED",
              message: "worker already initialized with a different configuration",
              dispatched: "no",
            });
          }
          const built = yield* buildRuntime(payload, link, options);
          runtime = built;
          yield* Deferred.succeed(initDeferred, payload).pipe(Effect.ignore);
          return { version: OBU_CORE_VERSION, lane: built.lane };
        }),
      ),

    Observe: (payload) => withTrackedRuntime((rt) => rt.actions.observe(payload)),
    Perform: (payload) => withTrackedRuntime((rt) => rt.actions.perform(payload)),
    Read: (payload) => withTrackedRuntime((rt) => rt.actions.read(payload)),
    ReadAll: (payload) => withTrackedRuntime((rt) => rt.actions.readAll(payload)),
    Keyboard: (payload) => withTrackedRuntime((rt) => rt.actions.keyboard(payload)),
    Navigate: (payload) => withTrackedRuntime((rt) => rt.actions.navigate(payload)),
    TabsList: () =>
      withTrackedRuntime((rt) =>
        rt.session.listTabs.pipe(Effect.map((tabs) => ({ tabs: [...tabs] }))),
      ),
    TabsOpen: (payload) =>
      withTrackedRuntime((rt) =>
        rt.session.openTab(
          payload.url,
          payload.waitUntil === undefined ? undefined : { waitUntil: payload.waitUntil },
        ),
      ),
    TabsClose: (payload) =>
      withTrackedRuntime((rt) => rt.session.closeTab(payload.id).pipe(Effect.as({}))),
    TabMeta: (payload) => withTrackedRuntime((rt) => rt.actions.tabMeta(payload)),
    DialogPolicy: (payload) => withTrackedRuntime((rt) => rt.actions.dialogPolicy(payload)),
    ExpectDialog: (payload) => withTrackedRuntime((rt) => rt.actions.expectDialog(payload)),
    DialogsList: (payload) => withTrackedRuntime((rt) => rt.actions.dialogsList(payload)),
    DownloadsList: (payload) => withTrackedRuntime((rt) => rt.actions.downloadsList(payload)),
    WaitForDownload: (payload) => withTrackedRuntime((rt) => rt.actions.waitForDownload(payload)),
    WaitFor: (payload) => withTrackedRuntime((rt) => rt.actions.waitFor(payload)),
    ViewportSet: (payload) => withTrackedRuntime((rt) => rt.actions.viewportSet(payload)),
    EmulateMedia: (payload) => withTrackedRuntime((rt) => rt.actions.emulateMedia(payload)),
    PageLogs: (payload) => withTrackedRuntime((rt) => rt.actions.pageLogs(payload)),
    BlockUrls: (payload) => withTrackedRuntime((rt) => rt.actions.blockUrls(payload)),
    Screenshot: (payload) => withTrackedRuntime((rt) => rt.actions.screenshot(payload)),
    ObuSee: (payload) => withTrackedRuntime((rt) => rt.tools.see(payload)),
    ObuVision: (payload) => withTrackedRuntime((rt) => rt.tools.vision(payload)),
    ObuState: (payload) => withTrackedRuntime((rt) => rt.tools.state(payload)),
    ObuEvaluate: (payload) => withTrackedRuntime((rt) => rt.tools.evaluate(payload)),
    CloseOwnTabs: (payload) => withTrackedRuntime((rt) => rt.session.closeOwnTabs(payload.forget)),
    Shutdown: () =>
      initLock.withPermits(1)(
        Effect.gen(function* () {
          if (shutDown) return {};
          if (runtime === undefined) {
            return yield* new ObuWorkerError({
              code: "NOT_INITIALIZED",
              message: "worker is not initialized; send Init first",
              dispatched: "no",
            });
          }
          shutDown = true;
          yield* closeRuntime();
          yield* Deferred.succeed(shutdownDeferred, undefined).pipe(Effect.ignore);
          return {};
        }),
      ),
    Status: () => Effect.flatMap(requireRuntime, (rt) => rt.session.status),
  });

  const serverProtocol = yield* makeServerProtocol(link, "f", { capped: UNBOUNDED_REPLIES });
  yield* RpcServer.make(ObuWorkerRpcs).pipe(
    Effect.provide(handlersLayer),
    Effect.provideService(RpcServer.Protocol, serverProtocol),
    Effect.forkScoped,
  );

  return {
    initialized: Deferred.await(initDeferred),
    shutdownComplete: Deferred.await(shutdownDeferred),
  } satisfies WorkerServerHandle;
});

/**
 * Runs an `ObuWorkerServer` in-process over an in-memory `IpcLink` pair with zero child process
 * and zero JSON serialization overhead.
 */
export const serveWorkerInProcess = Effect.fn("ObuWorkerServer.serveWorkerInProcess")(function* (
  options?: ServeOnLinkOptions,
): Effect.fn.Return<InProcessWorkerHandle, never, Scope.Scope> {
  const pair = yield* makeInProcessLinkPair();
  const handle = yield* serveOnLink(pair.workerLink, options);
  // Registered after serveOnLink so LIFO teardown closes the pair first, failing any pending PanelDetach.
  yield* Effect.addFinalizer(() => Effect.sync(pair.close));
  return {
    ...handle,
    serverLink: pair.serverLink,
    workerLink: pair.workerLink,
    close: pair.close,
  };
});

export const ObuWorkerServer = {
  version: OBU_CORE_VERSION,
  serveOnLink,
  serveWorkerInProcess,
} as const;
