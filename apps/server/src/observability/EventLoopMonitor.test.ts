import type * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Context from "effect/Context";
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

// Node reports a stall of S as a gap of up to S + 1 s, the histogram resolution.
const makeReadings = (
  overrides: Partial<EventLoopMonitor.EventLoopReadings> = {},
): EventLoopMonitor.EventLoopReadings => ({
  delayMaxNs: 1_100 * 1e6,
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
  elapsedMs: 30_000,
  loadAverage: 1.5,
  cpuCount: 8,
  ...overrides,
});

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
      if (readings.mainThreadCpuUs !== undefined) {
        assert.isAtLeast(readings.mainThreadCpuUs, 0);
      }
    }).pipe(Effect.scoped),
  );

  it("classifies js_blocked, host_starved, and blocked_off_cpu stalls", () => {
    const cases: ReadonlyArray<{
      readonly name: string;
      readonly input: EventLoopMonitor.StallClassificationInput;
      readonly expected: EventLoopMonitor.StallCause;
    }> = [
      {
        name: "real 3.2 s JS stall with 3.6 s main-thread CPU",
        input: {
          stallMs: 3_200,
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
          mainThreadCpuMs: 200,
          loadAverage: 2,
          cpuCount: 8,
          involuntarySwitches: 50,
          majorFaults: 64,
        },
        expected: "host_starved",
      },
      {
        name: "blocked_off_cpu for sync I/O or spawnSync on a calm host",
        input: {
          stallMs: 5_000,
          mainThreadCpuMs: 120,
          loadAverage: 2,
          cpuCount: 8,
          involuntarySwitches: 40,
          majorFaults: 0,
        },
        expected: "blocked_off_cpu",
      },
      {
        name: "blocked_off_cpu when loadAverage is unavailable and switches/faults are low",
        input: {
          stallMs: 3_500,
          mainThreadCpuMs: 100,
          loadAverage: undefined,
          cpuCount: 8,
          involuntarySwitches: 0,
          majorFaults: 0,
        },
        expected: "blocked_off_cpu",
      },
      {
        name: "low main-thread CPU is not misclassified as js_blocked even on a brief stall",
        input: {
          stallMs: 4_000,
          mainThreadCpuMs: 300,
          loadAverage: 1.5,
          cpuCount: 8,
          involuntarySwitches: 15,
          majorFaults: 0,
        },
        expected: "blocked_off_cpu",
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
        const recorder = makeSpanRecorder();
        const heapAttribution = yield* HeapAttribution.make(recorder.tracer, {
          nowMs: () => now,
          heapUsed: () => 64 * 1024 * 1024,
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
        blockingSpan.end(0n, Exit.void);

        // The 1 s sampler wakes up 3.4 s late and snapshots suspects immediately.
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
          // Warmup sample (skipped).
          makeReadings(),
          // Stall sample 30 s later: 3.2 s stall with 3.6 s main-thread CPU -> js_blocked.
          makeReadings({
            delayMaxNs: 4_200 * 1e6,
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
          // Let the forked monitor register its warmup timer, then advance through warmup and stall.
          yield* Effect.yieldNow;
          yield* TestClock.adjust("30 seconds");
          yield* Effect.yieldNow;
          yield* TestClock.adjust("30 seconds");
          yield* Effect.yieldNow;
        }).pipe(
          Effect.provide(
            monitorLayer.pipe(
              Layer.provide(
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
        });

        const queue: Array<EventLoopMonitor.EventLoopReadings> = [
          makeReadings(),
          // 90.9 s stall with 2.2 s main-thread CPU and 41.9K involuntary switches -> host_starved.
          makeReadings({
            delayMaxNs: 91_900 * 1e6,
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
          // Warm up first.
          yield* Effect.yieldNow;
          yield* TestClock.adjust("30 seconds");
          yield* Effect.yieldNow;
          // Blocking span ends right before an on-demand sample (without 1 s ticker firing first).
          const blocking = openSpan(heapAttribution.tracer, "SqlClient.syncCheckpoint");
          now += 6_000;
          blocking.end(0n, Exit.void);
          now += 10;
          const monitor = yield* EventLoopMonitor.EventLoopMonitor;
          return yield* monitor.latestNoticeableStall;
        }).pipe(
          Effect.provide(
            monitorLayer.pipe(
              Layer.provide(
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
});
