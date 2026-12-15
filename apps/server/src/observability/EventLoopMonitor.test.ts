import type * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as EventLoopMonitor from "./EventLoopMonitor.ts";
import * as HeapAttribution from "./HeapAttribution.ts";

// A 2-CPU container on an 8-CPU host whose load is falling.
vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof NodeOS>()),
  loadavg: () => [12, 9, 6],
  availableParallelism: () => 2,
  cpus: () => Array.from({ length: 8 }, () => ({ model: "test", speed: 1, times: {} })),
}));

// Lag is measured directly in milliseconds past the 1 s lag timer.
const makeReadings = (
  overrides: Partial<EventLoopMonitor.EventLoopReadings> = {},
): EventLoopMonitor.EventLoopReadings => {
  const windowStartMs = overrides.windowStartMs ?? 0;
  const elapsedMs = overrides.elapsedMs ?? 30_000;
  return {
    delayMaxMs: 100,
    activeMs: 50,
    utilization: 0.05,
    usage: {
      userCPUTime: 40_000,
      systemCPUTime: 10_000,
      majorPageFault: 0,
      minorPageFault: 10,
      involuntaryContextSwitches: 5,
    },
    mainThreadCpuUs: 50_000,
    rssBytes: 256 * 1024 * 1024,
    heapUsedBytes: 64 * 1024 * 1024,
    windowStartMs,
    windowEndMs: overrides.windowEndMs ?? windowStartMs + elapsedMs,
    elapsedMs,
    loadAverage: 1.5,
    cpuCount: 8,
    ...overrides,
  };
};

const makeSpanRecorder = () => {
  const recorded: Array<{
    readonly name: string;
    readonly attributes: ReadonlyMap<string, unknown>;
  }> = [];
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        recorded.push({ name: span.name, attributes: new Map(span.attributes) });
        end(endTime, exit);
      };
      return span;
    },
  });
  return { tracer, recorded };
};

const openSpan = (tracer: Tracer.Tracer, name: string) =>
  tracer.span({
    name,
    parent: Option.none(),
    annotations: Context.empty(),
    links: [],
    startTime: 0n,
    kind: "internal",
    root: true,
    sampled: true,
  });

describe("EventLoopMonitor", () => {
  it.effect("reads the load the CPU pressure reads: lower average over every host CPU", () =>
    Effect.gen(function* () {
      const readings = yield* Effect.flatten(EventLoopMonitor.makeNodeSampler);
      assert.deepStrictEqual(
        { loadAverage: readings.loadAverage, cpuCount: readings.cpuCount },
        { loadAverage: 9, cpuCount: 8 },
      );
      assert.isAtLeast(readings.elapsedMs, 0);
      assert.isDefined(readings.windowEndMs);
      assert.isAtLeast(readings.windowEndMs!, readings.windowStartMs);
      if (readings.mainThreadCpuUs !== undefined) {
        assert.isAtLeast(readings.mainThreadCpuUs, 0);
      }
    }).pipe(Effect.scoped),
  );

  it("classifies js_blocked, host_starved, blocked_off_cpu, and unknown stalls accurately", () => {
    const cases: ReadonlyArray<{
      readonly name: string;
      readonly input: EventLoopMonitor.StallClassificationInput;
      readonly expected: EventLoopMonitor.StallCause;
    }> = [
      {
        name: "real 3.2 s JS stall in tight sample with 3.6 s main-thread CPU",
        input: {
          stallMs: 3_200,
          elapsedMs: 3_500,
          mainThreadCpuMs: 3_600,
          loadAverage: 10,
          cpuCount: 8,
          involuntarySwitches: 500,
          majorFaults: 0,
        },
        expected: "js_blocked",
      },
      {
        name: "real 90.9 s host-starved stall with 2.2 s CPU and 41.9K involuntary switches",
        input: {
          stallMs: 90_900,
          elapsedMs: 92_000,
          mainThreadCpuMs: 2_200,
          loadAverage: 4,
          cpuCount: 8,
          involuntarySwitches: 41_900,
          majorFaults: 0,
        },
        expected: "host_starved",
      },
      {
        name: "real 90.9 s host-starved stall without load average (e.g. Windows)",
        input: {
          stallMs: 90_900,
          elapsedMs: 92_000,
          mainThreadCpuMs: 2_200,
          loadAverage: undefined,
          cpuCount: 8,
          involuntarySwitches: 41_900,
          majorFaults: 0,
        },
        expected: "host_starved",
      },
      {
        name: "host-starved from load average meeting cpuCount",
        input: {
          stallMs: 5_000,
          elapsedMs: 30_000,
          mainThreadCpuMs: 300,
          loadAverage: 8,
          cpuCount: 8,
          involuntarySwitches: 20,
          majorFaults: 0,
        },
        expected: "host_starved",
      },
      {
        name: "host-starved from major page faults (swap thrashing)",
        input: {
          stallMs: 4_000,
          elapsedMs: 30_000,
          mainThreadCpuMs: 200,
          loadAverage: 2,
          cpuCount: 8,
          involuntarySwitches: 50,
          majorFaults: 64,
        },
        expected: "host_starved",
      },
      {
        name: "blocked_off_cpu for sync I/O or spawnSync in a tight sample on a calm host",
        input: {
          stallMs: 5_000,
          elapsedMs: 5_500,
          mainThreadCpuMs: 120,
          loadAverage: 2,
          cpuCount: 8,
          involuntarySwitches: 40,
          majorFaults: 0,
        },
        expected: "blocked_off_cpu",
      },
      {
        name: "blocked_off_cpu in tight sample when loadAverage is unavailable and switches/faults are low",
        input: {
          stallMs: 3_500,
          elapsedMs: 4_000,
          mainThreadCpuMs: 100,
          loadAverage: undefined,
          cpuCount: 8,
          involuntarySwitches: 0,
          majorFaults: 0,
        },
        expected: "blocked_off_cpu",
      },
      {
        name: "1250 involuntary switches over a 30 s sample (41.7/s) with a 5 s stall does not trigger host_starved",
        input: {
          stallMs: 5_000,
          elapsedMs: 30_000,
          mainThreadCpuMs: 120,
          loadAverage: 2,
          cpuCount: 8,
          involuntarySwitches: 1_250,
          majorFaults: 0,
        },
        expected: "unknown",
      },
      {
        name: "1250 involuntary switches over a 5 s stall interval (250/s) triggers host_starved",
        input: {
          stallMs: 5_000,
          elapsedMs: 30_000,
          mainThreadCpuMs: 300,
          loadAverage: 2,
          cpuCount: 8,
          involuntarySwitches: 1_250,
          majorFaults: 0,
          stallInterval: {
            startedAtMs: 10_000,
            endedAtMs: 15_000,
            elapsedMs: 5_000,
            lateMs: 4_000,
            mainThreadCpuMs: 120,
            involuntarySwitches: 1_250,
            majorFaults: 0,
          },
        },
        expected: "host_starved",
      },
      {
        name: "3 s of CPU over a 30 s sample with a 5 s off-CPU stall and no per-stall interval does not guess js_blocked",
        input: {
          stallMs: 5_000,
          elapsedMs: 30_000,
          mainThreadCpuMs: 3_000,
          loadAverage: 1.5,
          cpuCount: 8,
          involuntarySwitches: 40,
          majorFaults: 0,
        },
        expected: "unknown",
      },
      {
        name: "late-tick per-stall delta classifies blocked_off_cpu despite 3 s cumulative 30 s CPU",
        input: {
          stallMs: 5_000,
          elapsedMs: 30_000,
          mainThreadCpuMs: 3_000,
          loadAverage: 1.5,
          cpuCount: 8,
          involuntarySwitches: 1_250,
          majorFaults: 0,
          stallInterval: {
            startedAtMs: 10_000,
            endedAtMs: 15_200,
            elapsedMs: 5_200,
            lateMs: 4_200,
            mainThreadCpuMs: 120,
            involuntarySwitches: 15,
            majorFaults: 0,
          },
        },
        expected: "blocked_off_cpu",
      },
      {
        name: "late-tick per-stall delta classifies js_blocked when main thread burns CPU during stall",
        input: {
          stallMs: 5_000,
          elapsedMs: 30_000,
          mainThreadCpuMs: 3_500,
          loadAverage: 1.5,
          cpuCount: 8,
          involuntarySwitches: 20,
          majorFaults: 0,
          stallInterval: {
            startedAtMs: 10_000,
            endedAtMs: 15_200,
            elapsedMs: 5_200,
            lateMs: 4_200,
            mainThreadCpuMs: 3_400,
            involuntarySwitches: 15,
            majorFaults: 0,
          },
        },
        expected: "js_blocked",
      },
      {
        name: "late-tick per-stall delta classifies host_starved on major page faults",
        input: {
          stallMs: 5_000,
          elapsedMs: 30_000,
          mainThreadCpuMs: 200,
          loadAverage: 1.5,
          cpuCount: 8,
          involuntarySwitches: 40,
          majorFaults: 60,
          stallInterval: {
            startedAtMs: 10_000,
            endedAtMs: 15_200,
            elapsedMs: 5_200,
            lateMs: 4_200,
            mainThreadCpuMs: 100,
            involuntarySwitches: 20,
            majorFaults: 55,
          },
        },
        expected: "host_starved",
      },
      {
        name: "missing process.threadCpuUsage returns unknown when host is calm",
        input: {
          stallMs: 5_000,
          elapsedMs: 30_000,
          mainThreadCpuMs: undefined,
          loadAverage: 1.5,
          cpuCount: 8,
          involuntarySwitches: 30,
          majorFaults: 0,
          stallInterval: {
            startedAtMs: 10_000,
            endedAtMs: 15_200,
            elapsedMs: 5_200,
            lateMs: 4_200,
            mainThreadCpuMs: undefined,
            involuntarySwitches: 10,
            majorFaults: 0,
          },
        },
        expected: "unknown",
      },
      {
        name: "missing process.threadCpuUsage still classifies host_starved when switches spike",
        input: {
          stallMs: 5_000,
          elapsedMs: 30_000,
          mainThreadCpuMs: undefined,
          loadAverage: 1.5,
          cpuCount: 8,
          involuntarySwitches: 1_300,
          majorFaults: 0,
          stallInterval: {
            startedAtMs: 10_000,
            endedAtMs: 15_200,
            elapsedMs: 5_200,
            lateMs: 4_200,
            mainThreadCpuMs: undefined,
            involuntarySwitches: 1_250,
            majorFaults: 0,
          },
        },
        expected: "host_starved",
      },
    ];

    for (const tc of cases) {
      assert.strictEqual(EventLoopMonitor.classifyStall(tc.input), tc.expected, tc.name);
    }
  });

  it.effect(
    "captures a blocking span that ended before the 1 s sampler and logs attribution to span and NDJSON",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "oni-event-loop-monitor-" });
        const stallLogPath = path.join(dir, "event-loop-stalls.ndjson");

        let now = 0;
        let threadCpuUs = 0;
        let switches = 0;
        const recorder = makeSpanRecorder();
        const heapAttribution = yield* HeapAttribution.make(recorder.tracer, {
          nowMs: () => now,
          heapUsed: () => 64 * 1024 * 1024,
          threadCpuUsage: () => ({ user: threadCpuUs, system: 0 }),
          resourceUsage: () => ({ involuntaryContextSwitches: switches, majorPageFault: 0 }),
        });

        // A long-lived background span opened 2 minutes before the stall must not be blamed.
        const backgroundSpan = openSpan(heapAttribution.tracer, "Server.wsSubscription");
        for (let elapsed = 1_000; elapsed <= 120_000; elapsed += 1_000) {
          now = elapsed;
          yield* heapAttribution.sample();
        }

        // A parent span stays open while the blocking child finishes just before the 1 s tick.
        now = 120_100;
        const parentSpan = openSpan(heapAttribution.tracer, "OrchestratorV2.dispatch");
        now = 120_200;
        const blockingSpan = openSpan(heapAttribution.tracer, "ProjectionStore.writeBatch");
        now = 123_400;
        threadCpuUs += 3_400_000;
        switches += 40;
        blockingSpan.end(0n, Exit.void);

        // The 1 s sampler wakes up 3.4 s late and snapshots suspects and CPU delta immediately.
        now = 123_405;
        yield* heapAttribution.sample();
        parentSpan.end(0n, Exit.void);

        // Rotate the recent-long-span ring buffer before the 30 s sample arrives.
        for (let i = 0; i < 70; i++) {
          now += 50;
          const filler = openSpan(heapAttribution.tracer, `Background.noise-${i}`);
          now += 150;
          filler.end(0n, Exit.void);
        }

        const queue: Array<EventLoopMonitor.EventLoopReadings> = [
          makeReadings({ windowStartMs: 0, windowEndMs: 107_405, elapsedMs: 30_000 }),
          makeReadings({
            delayMaxMs: 3_200,
            activeMs: 4_200,
            utilization: 0.85,
            usage: {
              userCPUTime: 3_400_000,
              systemCPUTime: 200_000,
              majorPageFault: 0,
              minorPageFault: 50,
              involuntaryContextSwitches: 40,
            },
            mainThreadCpuUs: 3_600_000,
            windowStartMs: 107_405,
            windowEndMs: 137_405,
            elapsedMs: 30_000,
            loadAverage: 1.5,
            cpuCount: 8,
          }),
        ];
        let sampleIndex = 0;
        const monitorLayer = EventLoopMonitor.layerWith(
          Effect.succeed(Effect.sync(() => queue[Math.min(sampleIndex++, queue.length - 1)]!)),
          { filePath: stallLogPath, maxBytes: 256 * 1024 },
        );

        yield* Effect.gen(function* () {
          yield* Effect.yieldNow;
          yield* TestClock.adjust("30 seconds");
          yield* Effect.yieldNow;
          yield* TestClock.adjust("30 seconds");
          yield* Effect.yieldNow;
        }).pipe(
          Effect.provide(
            monitorLayer.pipe(
              Layer.provideMerge(
                Layer.mergeAll(
                  Layer.succeed(Tracer.Tracer, heapAttribution.tracer),
                  Layer.succeed(HeapAttribution.ActiveSpanTracker, heapAttribution.spanTracker),
                ),
              ),
            ),
          ),
        );

        backgroundSpan.end(0n, Exit.void);

        const stallSpan = recorder.recorded.find((span) => span.name === "server.eventLoop.stall");
        assert.isDefined(stallSpan);
        assert.strictEqual(stallSpan!.attributes.get("cause"), "js_blocked");
        assert.strictEqual(stallSpan!.attributes.get("delayMaxMs"), 3200);
        assert.strictEqual(stallSpan!.attributes.get("cpuMs"), 3600);
        assert.strictEqual(stallSpan!.attributes.get("mainThreadCpuMs"), 3600);
        assert.strictEqual(stallSpan!.attributes.get("stallIntervalMs"), 3405);
        assert.strictEqual(stallSpan!.attributes.get("stallIntervalMainThreadCpuMs"), 3400);
        assert.strictEqual(stallSpan!.attributes.get("loadAverage"), 1.5);
        assert.strictEqual(stallSpan!.attributes.get("cpuCount"), 8);
        const spanSuspects = stallSpan!.attributes.get("suspectSpans") as ReadonlyArray<string>;
        assert.include(spanSuspects, "ProjectionStore.writeBatch 3200ms (ended)");
        assert.include(spanSuspects, "OrchestratorV2.dispatch 3305ms (open)");
        assert.isFalse(spanSuspects.some((entry) => entry.startsWith("Server.wsSubscription")));

        const lines = (yield* fs.readFileString(stallLogPath))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        assert.lengthOf(lines, 1);
        assert.include(lines[0]!, {
          cause: "js_blocked",
          delayMaxMs: 3200,
          cpuMs: 3600,
          mainThreadCpuMs: 3600,
          stallIntervalMs: 3405,
          stallIntervalMainThreadCpuMs: 3400,
          loadAverage: 1.5,
          cpuCount: 8,
        });
        assert.deepStrictEqual(lines[0]!.suspectSpans, spanSuspects);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "captures a recently ended blocking span even when sampled before the 1 s ticker wakes up",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "oni-event-loop-direct-" });
        const stallLogPath = path.join(dir, "event-loop-stalls.ndjson");

        let now = 50_000;
        const recorder = makeSpanRecorder();
        const heapAttribution = yield* HeapAttribution.make(recorder.tracer, {
          nowMs: () => now,
          heapUsed: () => 64 * 1024 * 1024,
          threadCpuUsage: () => ({ user: 0, system: 0 }),
          resourceUsage: () => ({ involuntaryContextSwitches: 0, majorPageFault: 0 }),
        });

        const queue: Array<EventLoopMonitor.EventLoopReadings> = [
          makeReadings({ windowStartMs: 0, windowEndMs: 50_000, elapsedMs: 30_000 }),
          makeReadings({
            delayMaxMs: 90_900,
            activeMs: 91_900,
            utilization: 0.99,
            usage: {
              userCPUTime: 4_000_000,
              systemCPUTime: 1_000_000,
              majorPageFault: 12,
              minorPageFault: 200,
              involuntaryContextSwitches: 41_900,
            },
            mainThreadCpuUs: 2_200_000,
            windowStartMs: 50_000,
            windowEndMs: 56_010,
            elapsedMs: 92_000,
            loadAverage: 12.4,
            cpuCount: 8,
          }),
        ];
        let sampleIndex = 0;
        const monitorLayer = EventLoopMonitor.layerWith(
          Effect.succeed(Effect.sync(() => queue[Math.min(sampleIndex++, queue.length - 1)]!)),
          { filePath: stallLogPath, maxBytes: 256 * 1024 },
        );

        const noticeable = yield* Effect.gen(function* () {
          yield* Effect.yieldNow;
          yield* TestClock.adjust("30 seconds");
          yield* Effect.yieldNow;
          const blocking = openSpan(heapAttribution.tracer, "SqlClient.syncCheckpoint");
          now += 6_000;
          blocking.end(0n, Exit.void);
          now += 10;
          const monitor = yield* EventLoopMonitor.EventLoopMonitor;
          return yield* monitor.latestNoticeableStall;
        }).pipe(
          Effect.provide(
            monitorLayer.pipe(
              Layer.provideMerge(
                Layer.mergeAll(
                  Layer.succeed(Tracer.Tracer, heapAttribution.tracer),
                  Layer.succeed(HeapAttribution.ActiveSpanTracker, heapAttribution.spanTracker),
                ),
              ),
            ),
          ),
        );

        assert.isDefined(noticeable);
        assert.strictEqual(noticeable!.durationMs, 90_900);
        assert.strictEqual(noticeable!.loadAverage, 12.4);
        assert.strictEqual(noticeable!.cpuCount, 8);

        const lines = (yield* fs.readFileString(stallLogPath))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        assert.lengthOf(lines, 1);
        assert.include(lines[0]!, {
          cause: "host_starved",
          delayMaxMs: 90_900,
          cpuMs: 5000,
          mainThreadCpuMs: 2200,
          loadAverage: 12.4,
          cpuCount: 8,
        });
        assert.include(
          lines[0]!.suspectSpans as ReadonlyArray<string>,
          "SqlClient.syncCheckpoint 6000ms (ended)",
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "classifies a 5 s off-CPU stall with 3 s normal 30 s CPU and 1250 30 s switches via the late-tick delta",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "oni-event-loop-offcpu-" });
        const stallLogPath = path.join(dir, "event-loop-stalls.ndjson");

        let now = 0;
        let threadCpuUs = 0;
        let switches = 0;
        const recorder = makeSpanRecorder();
        const heapAttribution = yield* HeapAttribution.make(recorder.tracer, {
          nowMs: () => now,
          heapUsed: () => 64 * 1024 * 1024,
          threadCpuUsage: () => ({ user: threadCpuUs, system: 0 }),
          resourceUsage: () => ({ involuntaryContextSwitches: switches, majorPageFault: 0 }),
        });

        // Normal 1 s ticks burn 3 s of CPU and 1200 switches across 24 s of short callbacks.
        for (let i = 1; i <= 24; i++) {
          now = i * 1_000;
          threadCpuUs += 125_000;
          switches += 50;
          yield* heapAttribution.sample();
        }

        // Then a 5 s off-CPU stall blocks with only 80 ms of main-thread CPU and 15 switches.
        now = 29_200;
        threadCpuUs += 80_000;
        switches += 15;
        yield* heapAttribution.sample();
        now = 30_000;
        switches += 35;
        yield* heapAttribution.sample();

        const queue: Array<EventLoopMonitor.EventLoopReadings> = [
          makeReadings({ windowStartMs: 0, windowEndMs: 0, elapsedMs: 30_000 }),
          makeReadings({
            delayMaxMs: 5_000,
            activeMs: 6_000,
            utilization: 0.3,
            usage: {
              userCPUTime: 3_080_000,
              systemCPUTime: 0,
              majorPageFault: 0,
              minorPageFault: 20,
              involuntaryContextSwitches: 1_250,
            },
            mainThreadCpuUs: 3_080_000,
            windowStartMs: 0,
            windowEndMs: 30_000,
            elapsedMs: 30_000,
            loadAverage: 1.5,
            cpuCount: 8,
          }),
        ];
        let sampleIndex = 0;
        const monitorLayer = EventLoopMonitor.layerWith(
          Effect.succeed(Effect.sync(() => queue[Math.min(sampleIndex++, queue.length - 1)]!)),
          { filePath: stallLogPath, maxBytes: 256 * 1024 },
        );

        yield* Effect.gen(function* () {
          yield* Effect.yieldNow;
          yield* TestClock.adjust("30 seconds");
          yield* Effect.yieldNow;
          yield* TestClock.adjust("30 seconds");
          yield* Effect.yieldNow;
        }).pipe(
          Effect.provide(
            monitorLayer.pipe(
              Layer.provideMerge(
                Layer.mergeAll(
                  Layer.succeed(Tracer.Tracer, heapAttribution.tracer),
                  Layer.succeed(HeapAttribution.ActiveSpanTracker, heapAttribution.spanTracker),
                ),
              ),
            ),
          ),
        );

        const stallSpan = recorder.recorded.find((span) => span.name === "server.eventLoop.stall");
        assert.isDefined(stallSpan);
        assert.strictEqual(stallSpan!.attributes.get("cause"), "blocked_off_cpu");
        assert.strictEqual(stallSpan!.attributes.get("stallIntervalMs"), 5200);
        assert.strictEqual(stallSpan!.attributes.get("stallIntervalMainThreadCpuMs"), 80);
        assert.strictEqual(
          stallSpan!.attributes.get("stallIntervalInvoluntaryContextSwitches"),
          15,
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "does not substitute worker-thread process CPU when process.threadCpuUsage is absent",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "oni-event-loop-no-tcpu-" });
        const stallLogPath = path.join(dir, "event-loop-stalls.ndjson");

        let now = 0;
        let switches = 0;
        const recorder = makeSpanRecorder();
        const heapAttribution = yield* HeapAttribution.make(recorder.tracer, {
          nowMs: () => now,
          heapUsed: () => 64 * 1024 * 1024,
          threadCpuUsage: () => undefined,
          resourceUsage: () => ({ involuntaryContextSwitches: switches, majorPageFault: 0 }),
        });

        now = 1_000;
        yield* heapAttribution.sample();
        now = 6_200;
        switches += 20;
        yield* heapAttribution.sample();

        const queue: Array<EventLoopMonitor.EventLoopReadings> = [
          makeReadings({ windowStartMs: 0, windowEndMs: 0, elapsedMs: 30_000 }),
          makeReadings({
            delayMaxMs: 5_000,
            activeMs: 6_000,
            utilization: 0.4,
            usage: {
              userCPUTime: 10_000_000,
              systemCPUTime: 2_000_000,
              majorPageFault: 0,
              minorPageFault: 20,
              involuntaryContextSwitches: 40,
            },
            mainThreadCpuUs: undefined,
            windowStartMs: 0,
            windowEndMs: 30_000,
            elapsedMs: 30_000,
            loadAverage: 2,
            cpuCount: 8,
          }),
        ];
        let sampleIndex = 0;
        const monitorLayer = EventLoopMonitor.layerWith(
          Effect.succeed(Effect.sync(() => queue[Math.min(sampleIndex++, queue.length - 1)]!)),
          { filePath: stallLogPath, maxBytes: 256 * 1024 },
        );

        yield* Effect.gen(function* () {
          yield* Effect.yieldNow;
          yield* TestClock.adjust("30 seconds");
          yield* Effect.yieldNow;
          yield* TestClock.adjust("30 seconds");
          yield* Effect.yieldNow;
        }).pipe(
          Effect.provide(
            monitorLayer.pipe(
              Layer.provideMerge(
                Layer.mergeAll(
                  Layer.succeed(Tracer.Tracer, heapAttribution.tracer),
                  Layer.succeed(HeapAttribution.ActiveSpanTracker, heapAttribution.spanTracker),
                ),
              ),
            ),
          ),
        );

        const stallSpan = recorder.recorded.find((span) => span.name === "server.eventLoop.stall");
        assert.isDefined(stallSpan);
        assert.strictEqual(stallSpan!.attributes.get("cause"), "unknown");
        assert.strictEqual(stallSpan!.attributes.get("cpuMs"), 12_000);
        assert.isUndefined(stallSpan!.attributes.get("mainThreadCpuMs"));
        assert.isUndefined(stallSpan!.attributes.get("stallIntervalMainThreadCpuMs"));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "retains in-window suspect spans across a fiber delay between sample() and takeStallSuspects",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "oni-event-loop-delay-" });
        const stallLogPath = path.join(dir, "event-loop-stalls.ndjson");

        let now = 10_000;
        const recorder = makeSpanRecorder();
        const heapAttribution = yield* HeapAttribution.make(recorder.tracer, {
          nowMs: () => now,
          heapUsed: () => 64 * 1024 * 1024,
          threadCpuUsage: () => ({ user: 0, system: 0 }),
          resourceUsage: () => ({ involuntaryContextSwitches: 0, majorPageFault: 0 }),
        });

        now = 11_000;
        const inWindowSpan = openSpan(heapAttribution.tracer, "EarlyWindow.blocker");
        now = 15_000;
        inWindowSpan.end(0n, Exit.void);
        now = 40_000;

        let sampleIndex = 0;
        const monitorLayer = EventLoopMonitor.layerWith(
          Effect.succeed(
            Effect.sync(() => {
              sampleIndex++;
              if (sampleIndex === 1) {
                return makeReadings({ windowStartMs: 0, windowEndMs: 10_000, elapsedMs: 10_000 });
              }
              const readings = makeReadings({
                delayMaxMs: 4_000,
                activeMs: 5_000,
                windowStartMs: 10_000,
                windowEndMs: 40_000,
                elapsedMs: 30_000,
                loadAverage: 1.5,
                cpuCount: 8,
              });
              // Simulate a 25 s fiber suspension and an unrelated next-window span before draining.
              now = 45_000;
              const nextWindowSpan = openSpan(heapAttribution.tracer, "NextWindow.unrelated");
              now = 50_000;
              nextWindowSpan.end(0n, Exit.void);
              now = 65_000;
              return readings;
            }),
          ),
          { filePath: stallLogPath, maxBytes: 256 * 1024 },
        );

        yield* Effect.gen(function* () {
          yield* Effect.yieldNow;
          yield* TestClock.adjust("30 seconds");
          yield* Effect.yieldNow;
          yield* TestClock.adjust("30 seconds");
          yield* Effect.yieldNow;
        }).pipe(
          Effect.provide(
            monitorLayer.pipe(
              Layer.provideMerge(
                Layer.mergeAll(
                  Layer.succeed(Tracer.Tracer, heapAttribution.tracer),
                  Layer.succeed(HeapAttribution.ActiveSpanTracker, heapAttribution.spanTracker),
                ),
              ),
            ),
          ),
        );

        const stallSpan = recorder.recorded.find((span) => span.name === "server.eventLoop.stall");
        assert.isDefined(stallSpan);
        const suspects = stallSpan!.attributes.get("suspectSpans") as ReadonlyArray<string>;
        assert.include(suspects, "EarlyWindow.blocker 4000ms (ended)");
        assert.isFalse(suspects.some((entry) => entry.startsWith("NextWindow.unrelated")));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "does not leak a 5000 ms span or late tick waking at 5020 ms into a stall window starting at 5010 ms",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "oni-event-loop-reset-" });
        const stallLogPath = path.join(dir, "event-loop-stalls.ndjson");

        let now = 0;
        let threadCpuUs = 0;
        let switches = 0;
        const recorder = makeSpanRecorder();
        const heapAttribution = yield* HeapAttribution.make(recorder.tracer, {
          nowMs: () => now,
          heapUsed: () => 64 * 1024 * 1024,
          threadCpuUsage: () => ({ user: threadCpuUs, system: 0 }),
          resourceUsage: () => ({ involuntaryContextSwitches: switches, majorPageFault: 0 }),
        });

        now = 1_000;
        yield* heapAttribution.sample();

        const queue: Array<EventLoopMonitor.EventLoopReadings> = [
          makeReadings({ windowStartMs: 0, windowEndMs: 0, elapsedMs: 30_000 }),
          // On-demand sample resets the window at 5010 ms with no stall reported.
          makeReadings({ windowStartMs: 0, windowEndMs: 5_010, elapsedMs: 5_010 }),
          // Next stall window starts at 5010 ms and experiences a 5 s off-CPU stall.
          makeReadings({
            delayMaxMs: 5_000,
            activeMs: 6_000,
            usage: {
              userCPUTime: 80_000,
              systemCPUTime: 0,
              majorPageFault: 0,
              minorPageFault: 10,
              involuntaryContextSwitches: 15,
            },
            mainThreadCpuUs: 80_000,
            windowStartMs: 5_010,
            windowEndMs: 11_000,
            elapsedMs: 5_990,
            loadAverage: 1.5,
            cpuCount: 8,
          }),
        ];
        let sampleIndex = 0;
        const monitorLayer = EventLoopMonitor.layerWith(
          Effect.succeed(Effect.sync(() => queue[Math.min(sampleIndex++, queue.length - 1)]!)),
          { filePath: stallLogPath, maxBytes: 256 * 1024 },
        );

        yield* Effect.gen(function* () {
          yield* Effect.yieldNow;
          yield* TestClock.adjust("30 seconds");
          yield* Effect.yieldNow;

          now = 1_500;
          const priorSpan = openSpan(heapAttribution.tracer, "PriorWindow.jsBlocker");
          now = 5_000;
          threadCpuUs += 3_500_000;
          priorSpan.end(0n, Exit.void);

          // On-demand sample resets the window at 5010 ms before the 1 s ticker wakes up.
          now = 5_010;
          const monitor = yield* EventLoopMonitor.EventLoopMonitor;
          yield* monitor.latestNoticeableStall;

          // Late ticker wakes up at 5020 ms carrying the 5000 ms span and its 3.5 s JS CPU delta.
          now = 5_020;
          yield* heapAttribution.sample();

          now = 5_500;
          const nextSpan = openSpan(heapAttribution.tracer, "NextWindow.offCpuWait");
          now = 10_500;
          threadCpuUs += 80_000;
          switches += 15;
          nextSpan.end(0n, Exit.void);
          now = 11_000;
          yield* monitor.latestNoticeableStall;
        }).pipe(
          Effect.provide(
            monitorLayer.pipe(
              Layer.provideMerge(
                Layer.mergeAll(
                  Layer.succeed(Tracer.Tracer, heapAttribution.tracer),
                  Layer.succeed(HeapAttribution.ActiveSpanTracker, heapAttribution.spanTracker),
                ),
              ),
            ),
          ),
        );

        const stallSpan = recorder.recorded.find((span) => span.name === "server.eventLoop.stall");
        assert.isDefined(stallSpan);
        assert.strictEqual(stallSpan!.attributes.get("cause"), "blocked_off_cpu");
        const suspects = stallSpan!.attributes.get("suspectSpans") as ReadonlyArray<string>;
        assert.include(suspects, "NextWindow.offCpuWait 5000ms (ended)");
        assert.isFalse(suspects.some((entry) => entry.startsWith("PriorWindow.jsBlocker")));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("makeLagTracker", () => {
  it("reports a stall that starts right after an on-demand sample", () => {
    const lag = EventLoopMonitor.makeLagTracker(1_000, 0);
    for (let now = 1_000; now <= 20_000; now += 1_000) lag.tick(now);
    // A connecting client samples, then the loop blocks until the scheduled sample runs.
    assert.strictEqual(lag.take(20_000), 0);
    assert.strictEqual(lag.take(35_200), 14_200);
    lag.tick(35_210);
    assert.strictEqual(lag.take(36_000), 0);
  });
});
