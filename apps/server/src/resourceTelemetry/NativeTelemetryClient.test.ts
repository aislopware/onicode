import * as NodeServices from "@effect/platform-node/NodeServices";
import { type HostPowerSnapshot, RESOURCE_MONITOR_PROTOCOL_VERSION } from "@onicode/contracts";
import { expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as TestClock from "effect/testing/TestClock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";

import * as Config from "../config.ts";
import { layer as nativeTelemetryLayer, NativeTelemetryClient } from "./NativeTelemetryClient.ts";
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
