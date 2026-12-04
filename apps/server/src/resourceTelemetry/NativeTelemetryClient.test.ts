import * as NodeServices from "@effect/platform-node/NodeServices";
import { type HostPowerSnapshot, RESOURCE_MONITOR_PROTOCOL_VERSION } from "@onicode/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as TestClock from "effect/testing/TestClock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";

import * as Config from "../config.ts";
import {
  layer as nativeTelemetryLayer,
  NativeTelemetryClient,
  requestProcessTable,
  commitCollectionControlUpdate,
  synchronizeCollectionControlOnStart,
} from "./NativeTelemetryClient.ts";
import * as ResourceMonitorBinary from "./ResourceMonitorBinary.ts";

const basePower: HostPowerSnapshot = {
  source: "electron-main",
  idle: "false",
  idleSeconds: 0,
  locked: "false",
  suspended: false,
  onBattery: "false",
  lowPowerMode: "false",
  thermalState: "nominal",
  stale: false,
  updatedAt: DateTime.makeUnsafe("2026-06-17T12:00:00.000Z"),
};

describe("commitCollectionControlUpdate", () => {
  it.effect("retains desired demand and retries unapplied sidecar state", () =>
    Effect.gen(function* () {
      const initial = {
        hostPower: basePower,
        liveSubscriberCount: 0,
        sampleIntervalMs: 5_000,
      };
      const desired = yield* Ref.make(initial);
      const applied = yield* Ref.make(initial);
      const failure = new Error("sidecar write failed");
      const receivedStates: Array<readonly [number, number]> = [];

      const received = yield* commitCollectionControlUpdate(
        desired,
        applied,
        (current) => ({
          ...current,
          liveSubscriberCount: 1,
          sampleIntervalMs: 1_000,
        }),
        (previous, next) => {
          receivedStates.push([previous.sampleIntervalMs, next.sampleIntervalMs]);
          return Effect.fail(failure);
        },
      ).pipe(Effect.flip);

      expect(received).toBe(failure);
      expect(yield* Ref.get(desired)).toEqual({
        ...initial,
        liveSubscriberCount: 1,
        sampleIntervalMs: 1_000,
      });
      expect(yield* Ref.get(applied)).toEqual(initial);

      yield* commitCollectionControlUpdate(
        desired,
        applied,
        (current) => current,
        (previous, next) => {
          receivedStates.push([previous.sampleIntervalMs, next.sampleIntervalMs]);
          return Effect.void;
        },
      );
      expect(receivedStates).toEqual([
        [5_000, 1_000],
        [5_000, 1_000],
      ]);
      expect(yield* Ref.get(applied)).toEqual(yield* Ref.get(desired));
    }),
  );

  it.effect("serializes startup synchronization with runtime control updates", () =>
    Effect.gen(function* () {
      const initial = {
        hostPower: basePower,
        liveSubscriberCount: 0,
        sampleIntervalMs: 5_000,
      };
      const desired = yield* Ref.make(initial);
      const applied = yield* Ref.make(initial);
      const ready = yield* Ref.make(false);
      const mutex = yield* Semaphore.make(1);
      const startupApplying = yield* Deferred.make<void>();
      const releaseStartup = yield* Deferred.make<void>();
      const appliedIntervals: Array<number> = [];

      const startupFiber = yield* synchronizeCollectionControlOnStart(
        mutex,
        desired,
        applied,
        (control) =>
          Effect.sync(() => {
            appliedIntervals.push(control.sampleIntervalMs);
          }).pipe(
            Effect.andThen(Deferred.succeed(startupApplying, undefined)),
            Effect.andThen(Deferred.await(releaseStartup)),
            Effect.asVoid,
          ),
        Ref.set(ready, true),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(startupApplying);

      const updateFiber = yield* mutex
        .withPermits(1)(
          commitCollectionControlUpdate(
            desired,
            applied,
            (current) => ({
              ...current,
              liveSubscriberCount: 1,
              sampleIntervalMs: 1_000,
            }),
            (_previous, next) =>
              Effect.gen(function* () {
                expect(yield* Ref.get(ready)).toBe(true);
                appliedIntervals.push(next.sampleIntervalMs);
              }),
          ),
        )
        .pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      expect(yield* Ref.get(desired)).toEqual(initial);

      yield* Deferred.succeed(releaseStartup, undefined);
      yield* Fiber.join(startupFiber);
      yield* Fiber.join(updateFiber);

      expect(appliedIntervals).toEqual([5_000, 1_000]);
      expect(yield* Ref.get(applied)).toEqual(yield* Ref.get(desired));
    }),
  );
});

it.effect("bounds a process-table write that outlasts the deadline", () =>
  Effect.gen(function* () {
    const response = yield* Deferred.make<void>();
    const writing = yield* Deferred.make<void>();
    const fiber = yield* requestProcessTable(
      Deferred.succeed(writing, undefined).pipe(Effect.andThen(Effect.sleep(300))),
      response,
      Duration.millis(250),
    ).pipe(Effect.flip, Effect.forkChild);
    yield* Deferred.await(writing);
    yield* TestClock.adjust(250);
    expect(fiber.pollUnsafe()?._tag).toBe("Success");
    expect((yield* Fiber.join(fiber)).timeoutMs).toBe(250);
  }),
);

it.effect("does not ask a monitor built before memory pressure for it", () => {
  const written: Array<string> = [];
  const decoder = new TextDecoder();
  const hello = {
    version: RESOURCE_MONITOR_PROTOCOL_VERSION,
    type: "hello",
    sidecarVersion: "0.1.0",
    sidecarPid: 4242,
    platform: "macos",
    arch: "aarch64",
    capabilities: {
      cumulativeCpuTime: true,
      currentCpuPercent: true,
      residentMemory: true,
      virtualMemory: true,
      ioBytes: true,
      processStartTime: true,
      processTree: true,
      processIdentities: true,
    },
  };
  const monitor = ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(4242),
    exitCode: Effect.never,
    exitStatus: Effect.never,
    isRunning: Effect.succeed(true),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.forEach((chunk: Uint8Array) =>
      Effect.sync(() => written.push(decoder.decode(chunk))),
    ),
    stdout: Stream.encodeText(Stream.make(`${JSON.stringify(hello)}\n`)).pipe(
      Stream.concat(Stream.never),
    ),
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
  return Effect.gen(function* () {
    const client = yield* NativeTelemetryClient;
    const { latest, changes } = yield* client.subscribeHealth;
    yield* Stream.make(latest).pipe(
      Stream.concat(changes),
      Stream.filter((health) => health.status === "healthy"),
      Stream.runHead,
    );

    const asked = yield* client.memoryPressureLevel.pipe(Effect.flip, Effect.forkChild);
    yield* TestClock.adjust("1 second");
    expect((yield* Fiber.join(asked))._tag).toBe("NativeTelemetryUnavailable");
    expect(written.join("")).not.toContain('"memoryPressure"');
  }).pipe(
    Effect.provide(
      nativeTelemetryLayer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(
              ResourceMonitorBinary.ResourceMonitorBinary,
              ResourceMonitorBinary.ResourceMonitorBinary.of({
                resolve: Effect.succeed("/opt/oni-resource-monitor"),
              }),
            ),
            Layer.succeed(
              ChildProcessSpawner.ChildProcessSpawner,
              ChildProcessSpawner.make(() => Effect.succeed(monitor)),
            ),
            Layer.succeed(
              SecureRandom.SecureRandom,
              SecureRandom.make((size) => new Uint8Array(size).fill(7)),
            ),
            Config.layerTest(process.cwd(), { prefix: "native-telemetry-" }).pipe(
              Layer.provide(NodeServices.layer),
            ),
          ),
        ),
      ),
    ),
  );
});
