import { PRIMARY_LOCAL_ENVIRONMENT_ID, type DesktopEnvironmentBootstrap } from "@onicode/contracts";
import { DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS } from "@onicode/shared/desktopBootstrapToken";
import { routineSpan } from "@onicode/shared/routineSpan";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopBackendConfiguration from "./DesktopBackendConfiguration.ts";
import * as DesktopBackendPool from "./DesktopBackendPool.ts";

function toWebSocketBaseUrl(httpBaseUrl: URL): string {
  const url = new URL(httpBaseUrl.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.href;
}

function areDesktopEnvironmentBootstrapsEqual(
  left: ReadonlyArray<DesktopEnvironmentBootstrap>,
  right: ReadonlyArray<DesktopEnvironmentBootstrap>,
): boolean {
  return (
    left.length === right.length &&
    left.every((entry, index) => {
      const other = right[index];
      return (
        other !== undefined &&
        entry.id === other.id &&
        entry.label === other.label &&
        entry.runningDistro === other.runningDistro &&
        entry.httpBaseUrl === other.httpBaseUrl &&
        entry.wsBaseUrl === other.wsBaseUrl &&
        entry.bootstrapToken === other.bootstrapToken
      );
    })
  );
}

const sleepUntilEpochMs = (targetMs: number): Effect.Effect<void> =>
  Clock.currentTimeMillis.pipe(
    Effect.flatMap((nowMs) => {
      const remainingMs = targetMs - nowMs;
      return remainingMs <= 0
        ? Effect.void
        : Effect.sleep(Duration.millis(remainingMs)).pipe(
            Effect.andThen(sleepUntilEpochMs(targetMs)),
          );
    }),
  );

const sleepUntilNextBootstrapTokenBoundary: Effect.Effect<void> = Clock.currentTimeMillis.pipe(
  Effect.flatMap((startMs) => {
    const targetBoundaryMs =
      (Math.floor(startMs / DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS) + 1) *
      DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS;
    return sleepUntilEpochMs(targetBoundaryMs);
  }),
);

export class DesktopLocalBootstraps extends Context.Service<
  DesktopLocalBootstraps,
  {
    readonly read: Effect.Effect<
      ReadonlyArray<DesktopEnvironmentBootstrap>,
      PlatformError.PlatformError
    >;
    readonly changes: Stream.Stream<void>;
  }
>()("@onicode/desktop/backend/DesktopLocalBootstraps") {}

/** @public */
export const make = Effect.gen(function* () {
  const pool = yield* DesktopBackendPool.DesktopBackendPool;
  const configuration = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;
  const appSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const powerMonitor = yield* Effect.serviceOption(ElectronPowerMonitor.ElectronPowerMonitor);

  const read = Effect.gen(function* () {
    const instances = yield* pool.list;
    const bootstraps: DesktopEnvironmentBootstrap[] = [];
    for (const instance of instances) {
      const isPrimary = instance.id === PRIMARY_LOCAL_ENVIRONMENT_ID;
      const config = yield* instance.currentConfig;
      const snapshot = yield* instance.snapshot;
      if (Option.isNone(config) || Option.isSome(config.value.preflightFailure)) {
        const fatalPreflight =
          Option.isSome(config) &&
          Option.isSome(config.value.preflightFailure) &&
          config.value.preflightFailure.value.fatal;
        const stoppedPreflight =
          Option.isSome(config) &&
          Option.isSome(config.value.preflightFailure) &&
          (!snapshot.desiredRunning || !snapshot.restartScheduled);
        if (isPrimary || fatalPreflight || stoppedPreflight) continue;
        bootstraps.push({
          id: instance.id,
          label: yield* instance.label,
          runningDistro: null,
          httpBaseUrl: null,
          wsBaseUrl: null,
        });
        continue;
      }
      const { bootstrap, httpBaseUrl } = config.value;
      const runningDistro = config.value.runningDistro ?? null;
      bootstraps.push({
        id: instance.id,
        label: runningDistro === null ? yield* instance.label : `WSL (${runningDistro})`,
        runningDistro,
        httpBaseUrl: httpBaseUrl.href,
        wsBaseUrl: toWebSocketBaseUrl(httpBaseUrl),
        // The renderer uses this token with httpBaseUrl once the backend has reported ready.
        // Use the current window's derived token; the launch config's token may be stale.
        ...(!snapshot.ready
          ? {}
          : bootstrap.desktopBootstrapSecret
            ? { bootstrapToken: yield* configuration.currentBootstrapToken }
            : bootstrap.desktopBootstrapToken
              ? { bootstrapToken: bootstrap.desktopBootstrapToken }
              : {}),
      });
    }
    return bootstraps;
  }).pipe(Effect.withSpan("desktop.localBootstraps.read", { attributes: routineSpan }));

  const poolAndInstanceSignals: Stream.Stream<void> = pool.changes.pipe(
    Stream.switchMap((instances) =>
      Stream.mergeAll(
        [Stream.fromEffect(Effect.void), ...instances.map((instance) => instance.changes)],
        { concurrency: "unbounded" },
      ),
    ),
  );

  const labelSettingsSignals: Stream.Stream<void> = appSettings.changes.pipe(
    Stream.changesWith(
      (previous, next) =>
        previous.wslBackendEnabled === next.wslBackendEnabled &&
        previous.wslDistro === next.wslDistro &&
        previous.wslOnly === next.wslOnly,
    ),
    Stream.as<void>(undefined),
  );

  type BootstrapChangeTrigger = "check" | "force";

  const nextTokenBoundaryLoop: Stream.Stream<BootstrapChangeTrigger> = Stream.fromEffect(
    sleepUntilNextBootstrapTokenBoundary,
  ).pipe(Stream.repeat(Schedule.forever), Stream.as<BootstrapChangeTrigger>("check"));

  // Restart the boundary sleep on system wake/unlock so timers paused during OS sleep realign
  // immediately to the true wall-clock 12 h window boundary, and always emit a wake invalidation.
  const tokenBoundaryAndWakeSignals: Stream.Stream<BootstrapChangeTrigger> = Option.isNone(
    powerMonitor,
  )
    ? nextTokenBoundaryLoop
    : Stream.callback<boolean>(
        (queue) => {
          const notifyWake = () => {
            Queue.offerUnsafe(queue, true);
          };
          return Effect.all(
            [
              powerMonitor.value.onSimpleEvent("resume", notifyWake),
              powerMonitor.value.onSimpleEvent("unlock-screen", notifyWake),
            ],
            { discard: true },
          ).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                Queue.offerUnsafe(queue, false);
              }),
            ),
          );
        },
        { bufferSize: 1, strategy: "sliding" },
      ).pipe(
        Stream.switchMap((fromWake) =>
          fromWake
            ? Stream.concat(Stream.succeed<BootstrapChangeTrigger>("force"), nextTokenBoundaryLoop)
            : nextTokenBoundaryLoop,
        ),
      );

  const rawTriggers: Stream.Stream<BootstrapChangeTrigger> = Stream.mergeAll(
    [
      poolAndInstanceSignals.pipe(Stream.as<BootstrapChangeTrigger>("check")),
      labelSettingsSignals.pipe(Stream.as<BootstrapChangeTrigger>("check")),
      tokenBoundaryAndWakeSignals,
    ],
    { concurrency: "unbounded" },
  );

  const changes: Stream.Stream<void> = Stream.unwrap(
    Effect.gen(function* () {
      const initial = yield* read.pipe(Effect.option);
      const lastRef = yield* Ref.make(initial);
      return rawTriggers.pipe(
        Stream.mapEffect((trigger) =>
          Effect.gen(function* () {
            const next = yield* read.pipe(Effect.option);
            if (Option.isNone(next)) return trigger === "force";
            const previous = yield* Ref.get(lastRef);
            if (
              trigger !== "force" &&
              Option.isSome(previous) &&
              areDesktopEnvironmentBootstrapsEqual(previous.value, next.value)
            ) {
              return false;
            }
            yield* Ref.set(lastRef, next);
            return true;
          }),
        ),
        Stream.filter((changed) => changed),
        Stream.as<void>(undefined),
      );
    }),
  );

  return DesktopLocalBootstraps.of({ read, changes });
});

export const layer = Layer.effect(DesktopLocalBootstraps, make);
