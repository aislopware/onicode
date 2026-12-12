import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { PRIMARY_LOCAL_ENVIRONMENT_ID } from "@onicode/contracts";
import {
  currentDesktopBootstrapToken,
  DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS,
} from "@onicode/shared/desktopBootstrapToken";
import * as NetService from "@onicode/shared/Net";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Mac from "effect/crypto/Mac";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as DesktopBrowserHost from "../preview/DesktopBrowserHost.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopTelemetryPublisher from "../telemetry/DesktopTelemetryPublisher.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as DesktopWslEnvironment from "../wsl/DesktopWslEnvironment.ts";
import * as DesktopBackendConfiguration from "./DesktopBackendConfiguration.ts";
import type {
  DesktopBackendInstance,
  DesktopBackendSnapshot,
  DesktopBackendStartConfig,
} from "./DesktopBackendManager.ts";
import * as DesktopBackendPool from "./DesktopBackendPool.ts";
import * as DesktopLocalBootstraps from "./DesktopLocalBootstraps.ts";

const baseConfig: DesktopBackendStartConfig = {
  executablePath: "/electron",
  args: [],
  entryPath: "/server/bin.mjs",
  cwd: "/server",
  env: {},
  bootstrap: {
    mode: "desktop",
    port: 3774,
    oniHome: "/tmp/onicode",
    host: "127.0.0.1",
    desktopBootstrapToken: "launch-token",
    desktopBootstrapSecret: "bootstrap-secret",
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
  },
  bootstrapDelivery: "stdin",
  extendEnv: true,
  httpBaseUrl: new URL("http://127.0.0.1:3774"),
  captureOutput: false,
  preflightFailure: Option.none(),
  runningDistro: "Ubuntu",
};

const makeControlledSpawner = () =>
  ChildProcessSpawner.make(() =>
    Effect.gen(function* () {
      const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const exit = Deferred.succeed(exited, ChildProcessSpawner.ExitCode(0)).pipe(Effect.asVoid);
      yield* Effect.addFinalizer(() => exit);
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(42),
        stdout: Stream.empty,
        stderr: Stream.empty,
        all: Stream.empty,
        stdin: Sink.drain,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        exitCode: Deferred.await(exited),
        exitStatus: Effect.map(Deferred.await(exited), (code) => ({
          _tag: "Exited",
          code,
        })),
        isRunning: Effect.succeed(true),
        kill: () => exit,
        unref: Effect.succeed(Effect.void),
      });
    }),
  );

function makeControlledPowerMonitor() {
  const listeners = new Map<string, Set<() => void>>();
  const registeredWaiters = new Map<string, Array<() => void>>();
  const layer = Layer.succeed(
    ElectronPowerMonitor.ElectronPowerMonitor,
    ElectronPowerMonitor.ElectronPowerMonitor.of({
      isOnBatteryPower: Effect.succeed(false),
      getSystemIdleTime: Effect.succeed(0),
      getSystemIdleState: () => Effect.succeed("active"),
      getCurrentThermalState: Effect.succeed("nominal"),
      onSimpleEvent: (eventName, listener) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            let set = listeners.get(eventName);
            if (set === undefined) {
              set = new Set();
              listeners.set(eventName, set);
            }
            set.add(listener);
            const waiters = registeredWaiters.get(eventName);
            if (waiters !== undefined) {
              registeredWaiters.delete(eventName);
              for (const resolve of waiters) resolve();
            }
          }),
          () =>
            Effect.sync(() => {
              listeners.get(eventName)?.delete(listener);
            }),
        ).pipe(Effect.asVoid),
      onThermalStateChange: () => Effect.void,
      onSpeedLimitChange: () => Effect.void,
    }),
  );
  const waitForListener = (eventName: "resume" | "unlock-screen") =>
    Effect.callback<void>((resume) => {
      if ((listeners.get(eventName)?.size ?? 0) > 0) {
        resume(Effect.void);
        return;
      }
      const list = registeredWaiters.get(eventName) ?? [];
      list.push(() => resume(Effect.void));
      registeredWaiters.set(eventName, list);
    });
  const emit = (eventName: "resume" | "unlock-screen") => {
    for (const listener of Array.from(listeners.get(eventName) ?? [])) {
      listener();
    }
  };
  return { layer, emit, waitForListener };
}

function makeIntegrationLayer(options?: {
  readonly allowReady?: Deferred.Deferred<void>;
  readonly initialSettings?: DesktopAppSettings.DesktopSettings;
  readonly powerMonitorLayer?: Layer.Layer<ElectronPowerMonitor.ElectronPowerMonitor>;
}) {
  const layerSettings = DesktopAppSettings.layerTest(options?.initialSettings);
  const layerConfig = Layer.effect(
    DesktopBackendConfiguration.DesktopBackendConfiguration,
    Effect.gen(function* () {
      const settings = yield* DesktopAppSettings.DesktopAppSettings;
      const mac = yield* Mac.Mac;
      return DesktopBackendConfiguration.DesktopBackendConfiguration.of({
        resolvePrimary: Effect.succeed({
          ...(() => {
            const { runningDistro: _ignored, ...rest } = baseConfig;
            return rest;
          })(),
          bootstrap: { ...baseConfig.bootstrap, port: 3773 },
          httpBaseUrl: new URL("http://127.0.0.1:3773"),
        }),
        resolvePrimaryLabel: Effect.map(settings.get, (current) =>
          current.wslOnly && current.wslBackendEnabled
            ? current.wslDistro
              ? `WSL (${current.wslDistro})`
              : "WSL"
            : "Windows",
        ),
        resolveWsl: () => Effect.die("unexpected resolveWsl"),
        currentBootstrapToken: Clock.currentTimeMillis.pipe(
          Effect.flatMap((nowMs) => currentDesktopBootstrapToken("bootstrap-secret", nowMs)),
          Effect.provideService(Mac.Mac, mac),
        ),
      });
    }),
  ).pipe(Layer.provideMerge(layerSettings), Layer.provide(NodeCrypto.layer));

  const layerPool = DesktopBackendPool.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        DesktopEnvironment.layer({
          dirname: "/repo/apps/desktop/src",
          homeDirectory: "/test-home",
          platform: "win32",
          processArch: "x64",
          appVersion: "1.2.3",
          appPath: "/repo",
          isPackaged: true,
          resourcesPath: "/missing/resources",
          runningUnderArm64Translation: false,
        }).pipe(
          Layer.provide(
            Layer.mergeAll(Path.layer, DesktopConfig.layerTest({ ONICODE_HOME: "/test-home" })),
          ),
          Layer.orDie,
        ),
        FileSystem.layerNoop({ exists: () => Effect.succeed(true) }),
        Path.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, makeControlledSpawner()),
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            (options?.allowReady ? Deferred.await(options.allowReady) : Effect.void).pipe(
              Effect.as(HttpClientResponse.fromWeb(request, new Response(null, { status: 200 }))),
            ),
          ),
        ),
        Layer.succeed(DesktopObservability.DesktopBackendOutputLogFactory, {
          forInstance: () =>
            Effect.succeed({
              beginSession: () => Effect.void,
              writeOutputChunk: () => Effect.void,
              persistFailureSnapshot: () => Effect.void,
              persistFailure: () => Effect.void,
              discardSession: Effect.void,
            } satisfies DesktopObservability.DesktopBackendOutputLogShape),
        }),
        Layer.succeed(DesktopTelemetryPublisher.DesktopTelemetryPublisher, {
          latest: Effect.succeedNone,
          changes: Stream.empty,
          encoded: Stream.empty,
          handleControlForSource: () => Effect.void,
          removeControlSource: () => Effect.void,
          publishUpdateReport: () => Effect.void,
          updateRequests: Stream.empty,
          updateCommits: Stream.empty,
          updateCancellations: Stream.empty,
        }),
        DesktopBrowserHost.layer,
        NetService.layer,
        layerConfig,
        DesktopState.layer,
        DesktopWslEnvironment.layerTest(),
        Layer.succeed(ElectronDialog.ElectronDialog, {
          pickFolder: () => Effect.die("unexpected folder picker"),
          pickFiles: () => Effect.die("unexpected file picker"),
          showMessageBox: () => Effect.die("unexpected message box"),
          showMessageBoxSync: () => Effect.die("unexpected message box"),
          showErrorBox: () => Effect.void,
        }),
        ElectronApp.layer,
        Layer.succeed(DesktopWindow.DesktopWindow, {
          createMain: Effect.die("unexpected createMain"),
          ensureMain: Effect.die("unexpected ensureMain"),
          revealOrCreateMain: Effect.die("unexpected revealOrCreateMain"),
          activate: Effect.die("unexpected activate"),
          createMainIfBackendReady: Effect.die("unexpected createMainIfBackendReady"),
          showConnectingSplash: Effect.void,
          handleBackendReady: () => Effect.void,
          handleBackendNotReady: Effect.void,
          flushMainWindowBounds: Effect.void,
          prepareCaptureReveal: Effect.void,
          dispatchMenuAction: () => Effect.die("unexpected menu action"),
          dispatchSnapShotEvent: () => Effect.void,
          dispatchLocalEnvironmentBootstrapsChanged: Effect.void,
          zoomMain: () => Effect.die("unexpected zoom"),
          allowThreadPopout: () => Effect.void,
          threadPopout: () => Effect.succeedNone,
          revealThreadPopout: () => Effect.void,
          runMainContentsCommand: () => Effect.die("unexpected main contents command"),
          syncAppearance: Effect.void,
        }),
      ),
    ),
  );

  return options?.powerMonitorLayer
    ? DesktopLocalBootstraps.layer.pipe(
        Layer.provide(options.powerMonitorLayer),
        Layer.provideMerge(layerPool),
      )
    : DesktopLocalBootstraps.layer.pipe(Layer.provideMerge(layerPool));
}

describe("DesktopLocalBootstraps", () => {
  it.effect("emits bare signals on register, ready flip, and unregister", () =>
    Effect.gen(function* () {
      const allowReady = yield* Deferred.make<void>();
      const layer = makeIntegrationLayer({ allowReady });

      yield* Effect.gen(function* () {
        const pool = yield* DesktopBackendPool.DesktopBackendPool;
        const bootstraps = yield* DesktopLocalBootstraps.DesktopLocalBootstraps;
        const events = yield* Queue.unbounded<void>();
        yield* Effect.forkScoped(
          bootstraps.changes.pipe(
            Stream.runForEach((value) => Queue.offer(events, value).pipe(Effect.asVoid)),
          ),
          { startImmediately: true },
        );
        yield* Effect.yieldNow;
        assert.isTrue(Option.isNone(yield* Queue.poll(events)));

        const id = DesktopBackendPool.BackendInstanceId("wsl:Ubuntu");
        const wsl = yield* pool.register({
          id,
          label: Effect.succeed("WSL (Ubuntu)"),
          configResolve: Effect.succeed(baseConfig),
        });
        // Registration surfaces the pending secondary entry immediately.
        const registeredSignal = yield* Queue.take(events);
        assert.isUndefined(registeredSignal);
        assert.deepEqual(yield* bootstraps.read, [
          {
            id: "wsl:Ubuntu",
            label: "WSL (Ubuntu)",
            runningDistro: null,
            httpBaseUrl: null,
            wsBaseUrl: null,
          },
        ]);

        // Start resolves URLs before readiness (still without a bootstrap token).
        yield* wsl.start;
        assert.isUndefined(yield* Queue.take(events));
        const starting = yield* bootstraps.read;
        assert.equal(starting.length, 1);
        assert.equal(starting[0]?.httpBaseUrl, "http://127.0.0.1:3774/");
        assert.isUndefined(starting[0]?.bootstrapToken);

        // Becoming ready publishes the token via read while emitting only a bare signal.
        yield* Deferred.succeed(allowReady, undefined);
        assert.isUndefined(yield* Queue.take(events));
        const ready = yield* bootstraps.read;
        assert.isDefined(ready[0]?.bootstrapToken);

        // Unregistering removes the backend and emits a change.
        yield* pool.unregister(id);
        assert.isUndefined(yield* Queue.take(events));
        assert.deepEqual(yield* bootstraps.read, []);
      }).pipe(Effect.scoped, Effect.provide(layer));
    }),
  );

  it.effect("emits changes across a transient preflight failure and retry to readiness", () =>
    Effect.gen(function* () {
      const layer = makeIntegrationLayer();

      yield* Effect.gen(function* () {
        const pool = yield* DesktopBackendPool.DesktopBackendPool;
        const bootstraps = yield* DesktopLocalBootstraps.DesktopLocalBootstraps;
        const events = yield* Queue.unbounded<void>();
        yield* Effect.forkScoped(
          bootstraps.changes.pipe(
            Stream.runForEach((value) => Queue.offer(events, value).pipe(Effect.asVoid)),
          ),
          { startImmediately: true },
        );
        yield* Effect.yieldNow;

        const attempts = yield* Ref.make(0);
        const id = DesktopBackendPool.BackendInstanceId("wsl:Ubuntu");
        const wsl = yield* pool.register({
          id,
          label: Effect.succeed("WSL (Ubuntu)"),
          configResolve: Ref.updateAndGet(attempts, (count) => count + 1).pipe(
            Effect.map((attempt) =>
              attempt === 1
                ? {
                    ...baseConfig,
                    preflightFailure: Option.some({ reason: "WSL booting", fatal: false }),
                  }
                : baseConfig,
            ),
          ),
        });
        yield* Queue.take(events);

        yield* wsl.start;
        // Transient preflight failure keeps a restart scheduled so the placeholder stays visible.
        assert.equal((yield* wsl.snapshot).restartScheduled, true);

        // Advance past the 500ms initial restart backoff so retry runs and becomes ready.
        yield* TestClock.adjust(Duration.millis(500));
        const waitUntilReady = Effect.gen(function* () {
          let current = yield* bootstraps.read;
          while (current[0]?.bootstrapToken === undefined) {
            yield* Queue.take(events);
            current = yield* bootstraps.read;
          }
          return current;
        });
        const ready = yield* waitUntilReady;
        assert.equal(ready.length, 1);
        assert.equal(ready[0]?.httpBaseUrl, "http://127.0.0.1:3774/");
        assert.isDefined(ready[0]?.bootstrapToken);
      }).pipe(Effect.scoped, Effect.provide(layer));
    }),
  );

  it.effect("triggers a change at the 12 h bootstrap token rotation boundary", () =>
    Effect.gen(function* () {
      const layer = makeIntegrationLayer();

      yield* Effect.gen(function* () {
        const pool = yield* DesktopBackendPool.DesktopBackendPool;
        const bootstraps = yield* DesktopLocalBootstraps.DesktopLocalBootstraps;
        const primary = yield* pool.primary;
        yield* primary.start;
        assert.isTrue(yield* primary.waitForReady(Duration.seconds(5)));

        const initial = yield* bootstraps.read;
        const initialToken = initial[0]?.bootstrapToken;
        assert.isDefined(initialToken);

        const events = yield* Queue.unbounded<void>();
        yield* Effect.forkScoped(
          bootstraps.changes.pipe(
            Stream.runForEach((value) => Queue.offer(events, value).pipe(Effect.asVoid)),
          ),
          { startImmediately: true },
        );
        yield* Effect.yieldNow;

        // Before the 12 h window boundary, no change fires.
        yield* TestClock.adjust(Duration.millis(DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS - 1_000));
        yield* Effect.yieldNow;
        assert.isTrue(Option.isNone(yield* Queue.poll(events)));

        // Crossing the 12 h boundary emits a bare signal and read returns the rotated token.
        yield* TestClock.adjust(Duration.seconds(1));
        assert.isUndefined(yield* Queue.take(events));
        const rotated = yield* bootstraps.read;
        const rotatedToken = rotated[0]?.bootstrapToken;
        assert.isDefined(rotatedToken);
        assert.notEqual(rotatedToken, initialToken);
      }).pipe(Effect.scoped, Effect.provide(layer));
    }),
  );

  it.effect.each(["resume", "unlock-screen"] as const)(
    "emits invalidation and realigns the token-boundary timer on powerMonitor %s after sleep",
    (eventName) =>
      Effect.gen(function* () {
        const baseClock = yield* Clock.Clock;
        let wallClockOffsetMs = 0;
        const sleepPausedClock: Clock.Clock = {
          currentTimeMillisUnsafe: () => baseClock.currentTimeMillisUnsafe() + wallClockOffsetMs,
          currentTimeMillis: Effect.map(
            baseClock.currentTimeMillis,
            (ms) => ms + wallClockOffsetMs,
          ),
          currentTimeNanosUnsafe: () =>
            baseClock.currentTimeNanosUnsafe() + BigInt(wallClockOffsetMs) * 1_000_000n,
          currentTimeNanos: Effect.map(
            baseClock.currentTimeNanos,
            (ns) => ns + BigInt(wallClockOffsetMs) * 1_000_000n,
          ),
          monotonicTimeNanosUnsafe: () => baseClock.monotonicTimeNanosUnsafe(),
          monotonicTimeNanos: baseClock.monotonicTimeNanos,
          sleep: (duration) => baseClock.sleep(duration),
        };
        const adjustMonotonic = (duration: Duration.Input) =>
          TestClock.adjust(duration).pipe(Effect.provideService(Clock.Clock, baseClock));
        const powerMonitor = makeControlledPowerMonitor();
        const layer = makeIntegrationLayer({
          powerMonitorLayer: powerMonitor.layer,
        }).pipe(Layer.provideMerge(Layer.succeed(Clock.Clock, sleepPausedClock)));

        yield* Effect.gen(function* () {
          const pool = yield* DesktopBackendPool.DesktopBackendPool;
          const bootstraps = yield* DesktopLocalBootstraps.DesktopLocalBootstraps;
          const primary = yield* pool.primary;
          yield* primary.start;
          assert.isTrue(yield* primary.waitForReady(Duration.seconds(5)));

          const initialToken = (yield* bootstraps.read)[0]?.bootstrapToken;
          assert.isDefined(initialToken);

          const events = yield* Queue.unbounded<void>();
          yield* Effect.forkScoped(
            bootstraps.changes.pipe(
              Stream.runForEach((value) => Queue.offer(events, value).pipe(Effect.asVoid)),
            ),
            { startImmediately: true },
          );
          yield* powerMonitor.waitForListener(eventName);
          yield* Effect.yieldNow;
          assert.isTrue(Option.isNone(yield* Queue.poll(events)));

          // Simulate 4 h of OS sleep: wall clock jumps forward while monotonic sleep stays paused.
          const sleepDurationMs = 4 * 60 * 60 * 1_000;
          wallClockOffsetMs += sleepDurationMs;
          powerMonitor.emit(eventName);

          // Wake emits an immediate invalidation signal even within the same 12 h window.
          assert.isUndefined(yield* Queue.take(events));
          yield* Effect.yieldNow;

          // The realigned timer now fires 8 h later (at true wall-clock 12 h), not 12 h later.
          const remainingToBoundaryMs = DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS - sleepDurationMs;
          yield* adjustMonotonic(Duration.millis(remainingToBoundaryMs - 1_000));
          yield* Effect.yieldNow;
          assert.isTrue(Option.isNone(yield* Queue.poll(events)));

          yield* adjustMonotonic(Duration.seconds(1));
          assert.isUndefined(yield* Queue.take(events));
          const rotatedToken = (yield* bootstraps.read)[0]?.bootstrapToken;
          assert.isDefined(rotatedToken);
          assert.notEqual(rotatedToken, initialToken);

          // Sleeping past another 12 h boundary emits immediately on wake with the rotated token
          // and schedules the next boundary for the remaining time in the new window.
          wallClockOffsetMs += DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS + 60 * 60 * 1_000;
          powerMonitor.emit(eventName);
          assert.isUndefined(yield* Queue.take(events));
          yield* Effect.yieldNow;
          const postSleepToken = (yield* bootstraps.read)[0]?.bootstrapToken;
          assert.isDefined(postSleepToken);
          assert.notEqual(postSleepToken, rotatedToken);

          const remainingAfterPostSleepMs = DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS - 60 * 60 * 1_000;
          yield* adjustMonotonic(Duration.millis(remainingAfterPostSleepMs - 1_000));
          yield* Effect.yieldNow;
          assert.isTrue(Option.isNone(yield* Queue.poll(events)));

          yield* adjustMonotonic(Duration.seconds(1));
          assert.isUndefined(yield* Queue.take(events));
          const nextWindowToken = (yield* bootstraps.read)[0]?.bootstrapToken;
          assert.isDefined(nextWindowToken);
          assert.notEqual(nextWindowToken, postSleepToken);
        }).pipe(Effect.scoped, Effect.provide(layer));
      }),
  );

  it.effect("dedupes unchanged snapshots and emits when WSL primary label settings change", () =>
    Effect.gen(function* () {
      const pulse = yield* SubscriptionRef.make(0);
      const snapshot: DesktopBackendSnapshot = {
        desiredRunning: true,
        ready: true,
        activePid: Option.some(99),
        restartAttempt: 0,
        restartScheduled: false,
      };
      const settingsLayer = DesktopAppSettings.layerTest({
        ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
        wslBackendEnabled: true,
        wslOnly: true,
        wslDistro: "Ubuntu",
      });
      const layer = Effect.gen(function* () {
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        const primary: DesktopBackendInstance = {
          id: DesktopBackendPool.BackendInstanceId(PRIMARY_LOCAL_ENVIRONMENT_ID),
          label: Effect.map(settings.get, (current) =>
            current.wslOnly && current.wslBackendEnabled
              ? current.wslDistro
                ? `WSL (${current.wslDistro})`
                : "WSL"
              : "Windows",
          ),
          start: Effect.void,
          stop: () => Effect.void,
          currentConfig: Effect.succeedSome(
            (() => {
              const { runningDistro: _ignored, ...rest } = baseConfig;
              return rest;
            })(),
          ),
          snapshot: Effect.succeed(snapshot),
          changes: SubscriptionRef.changes(pulse).pipe(Stream.as<void>(undefined)),
          waitForReady: () => Effect.succeed(true),
        };
        return DesktopLocalBootstraps.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              DesktopBackendPool.layerTest([primary]),
              Layer.succeed(DesktopBackendConfiguration.DesktopBackendConfiguration, {
                resolvePrimary: Effect.die("unexpected resolvePrimary"),
                resolvePrimaryLabel: primary.label,
                resolveWsl: () => Effect.die("unexpected resolveWsl"),
                currentBootstrapToken: Effect.succeed("stable-token"),
              }),
              Layer.succeed(DesktopAppSettings.DesktopAppSettings, settings),
            ),
          ),
        );
      }).pipe(Layer.unwrap, Layer.provide(settingsLayer));

      yield* Effect.gen(function* () {
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        const bootstraps = yield* DesktopLocalBootstraps.DesktopLocalBootstraps;
        const events = yield* Queue.unbounded<void>();
        yield* Effect.forkScoped(
          bootstraps.changes.pipe(
            Stream.runForEach((value) => Queue.offer(events, value).pipe(Effect.asVoid)),
          ),
          { startImmediately: true },
        );
        yield* Effect.yieldNow;

        // Repeated unchanged instance notifications and non-label settings are deduped.
        yield* SubscriptionRef.update(pulse, (n) => n + 1);
        yield* SubscriptionRef.update(pulse, (n) => n + 1);
        yield* settings.setMainWindowBounds({ x: 10, y: 20, width: 1200, height: 800 }, false);
        yield* Effect.yieldNow;
        assert.isTrue(Option.isNone(yield* Queue.poll(events)));

        // Updating wslDistro changes the primary label and emits exactly once.
        yield* settings.setWslDistro("Debian");
        assert.isUndefined(yield* Queue.take(events));
        assert.equal((yield* bootstraps.read)[0]?.label, "WSL (Debian)");
        yield* Effect.yieldNow;
        assert.isTrue(Option.isNone(yield* Queue.poll(events)));
      }).pipe(Effect.scoped, Effect.provide(layer));
    }),
  );
});
