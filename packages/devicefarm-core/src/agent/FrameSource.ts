// oxlint-disable-next-line effecttsgo/node-builtin-import -- synchronous SHA-256 frame deduplication uses node:crypto
import * as NodeCrypto from "node:crypto";

import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import * as PubSub from "effect/PubSub";
import * as RcMap from "effect/RcMap";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";

export const FRAME_INTERVAL = Duration.millis(200);
export const FRESH_FRAME_MAX_AGE_MS = 200;
export const CAPTURE_ERROR_BACKOFF = Duration.millis(500);
export const STREAM_KEEPALIVE_INTERVAL_MS = 5_000;
export const STREAM_KEEPALIVE_INTERVAL = Duration.millis(STREAM_KEEPALIVE_INTERVAL_MS);

export type FrameFormat = "live" | "png";

export type FrameCaptureFn<E = never> = (
  deviceId: string,
  format: FrameFormat,
) => Effect.Effect<Uint8Array, E>;

export interface FrameSourceOptions<E = never> {
  readonly capture: FrameCaptureFn<E>;
  readonly interval?: Duration.Input | undefined;
  readonly errorBackoff?: Duration.Input | undefined;
}

export interface FrameSourceHandle {
  /** Subscribes to the shared capture loop for `(deviceId, format)` within the caller's scope. */
  readonly subscribe: (
    deviceId: string,
    format: FrameFormat,
  ) => Effect.Effect<PubSub.Subscription<Uint8Array>, never, Scope.Scope>;
  /** Returns the latest frame from an active source if its age is strictly below `maxAgeMs`. */
  readonly freshFrame: (
    deviceId: string,
    format: FrameFormat,
    maxAgeMs?: number,
  ) => Effect.Effect<Uint8Array | undefined>;
  readonly activeKeys: Effect.Effect<ReadonlyArray<string>>;
}

/** Suppresses byte-identical consecutive frames while allowing a keepalive frame every `keepaliveMs`. */
export class FrameDeduper {
  readonly #keepaliveMs: number;
  #lastHash: string | undefined;
  #lastSentMs: number | undefined;

  constructor(keepaliveMs: number = STREAM_KEEPALIVE_INTERVAL_MS) {
    this.#keepaliveMs = Math.max(0, keepaliveMs);
  }

  shouldSend(frame: Uint8Array, nowMs: number): boolean {
    const hash = NodeCrypto.createHash("sha256").update(frame).digest("hex");
    const changed = this.#lastHash !== hash;
    const keepaliveDue =
      this.#lastSentMs === undefined || Math.max(0, nowMs - this.#lastSentMs) >= this.#keepaliveMs;
    if (changed || keepaliveDue) {
      this.#lastHash = hash;
      this.#lastSentMs = nowMs;
      return true;
    }
    return false;
  }
}

interface SourceEntry {
  readonly pubsub: PubSub.PubSub<Uint8Array>;
  readonly started: Latch.Latch;
}

const makeKey = (deviceId: string, format: FrameFormat): string => `${deviceId}\0${format}`;

const splitKey = (key: string): readonly [string, FrameFormat] => {
  const sep = key.lastIndexOf("\0");
  const deviceId = sep < 0 ? key : key.slice(0, sep);
  const rawFormat = sep < 0 ? "live" : key.slice(sep + 1);
  return [deviceId, rawFormat === "png" ? "png" : "live"];
};

/**
 * Shares one 200ms `Schedule.spaced` capture loop per `(deviceId, format)` across all viewers
 * via `RcMap` + `PubSub.sliding(1)`. Each capture runs in a child fiber so closing the last
 * viewer interrupts an in-flight capture immediately.
 */
export const make = Effect.fn("FrameSource.make")(function* <E>(options: FrameSourceOptions<E>) {
  const interval = Duration.fromInputUnsafe(options.interval ?? FRAME_INTERVAL);
  const errorBackoff = Duration.fromInputUnsafe(options.errorBackoff ?? CAPTURE_ERROR_BACKOFF);
  const extraErrorMs = Math.max(0, Duration.toMillis(errorBackoff) - Duration.toMillis(interval));

  const latestFrames = new Map<
    string,
    { readonly bytes: Uint8Array; readonly capturedAtMs: number }
  >();

  const sources = yield* RcMap.make({
    lookup: Effect.fn("FrameSource.lookup")(function* (key: string) {
      const [deviceId, format] = splitKey(key);
      const pubsub = yield* PubSub.sliding<Uint8Array>(1);
      const started = yield* Latch.make();
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          latestFrames.delete(key);
        }).pipe(Effect.andThen(PubSub.shutdown(pubsub))),
      );

      const tick = Effect.gen(function* () {
        const captureFiber = yield* Effect.forkChild(options.capture(deviceId, format));
        const exit = yield* Fiber.await(captureFiber);
        if (Exit.isSuccess(exit)) {
          if (exit.value.length > 0) {
            latestFrames.set(key, {
              bytes: exit.value,
              capturedAtMs: yield* Clock.currentTimeMillis,
            });
            yield* PubSub.publish(pubsub, exit.value);
          }
        } else if (extraErrorMs > 0) {
          yield* Effect.sleep(Duration.millis(extraErrorMs));
        }
      });

      yield* started.await.pipe(
        Effect.andThen(Effect.repeat(tick, Schedule.spaced(interval))),
        Effect.asVoid,
        Effect.forkScoped,
      );

      return { pubsub, started } satisfies SourceEntry;
    }),
  });

  const subscribe = Effect.fn("FrameSource.subscribe")(function* (
    deviceId: string,
    format: FrameFormat,
  ) {
    const entry = yield* RcMap.get(sources, makeKey(deviceId, format));
    const subscription = yield* PubSub.subscribe(entry.pubsub);
    yield* entry.started.open;
    return subscription;
  });

  const freshFrame = Effect.fn("FrameSource.freshFrame")(function* (
    deviceId: string,
    format: FrameFormat,
    maxAgeMs: number = FRESH_FRAME_MAX_AGE_MS,
  ) {
    const entry = latestFrames.get(makeKey(deviceId, format));
    if (entry === undefined) return undefined;
    const ageMs = (yield* Clock.currentTimeMillis) - entry.capturedAtMs;
    return ageMs >= 0 && ageMs < maxAgeMs ? entry.bytes : undefined;
  });

  const activeKeys = Effect.map(RcMap.keys(sources), (keys) => [...keys]);

  return { subscribe, freshFrame, activeKeys } satisfies FrameSourceHandle;
});
