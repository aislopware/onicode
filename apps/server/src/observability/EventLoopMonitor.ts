import * as NodePerfHooks from "node:perf_hooks";

import type { ServerEventLoopStall } from "@onicode/contracts";
import { RotatingFileSink, RotatingFileSinkError } from "@onicode/shared/logging";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import { hostCpuLoad } from "../resourceTelemetry/hostCpuLoad.ts";
import * as HeapAttribution from "./HeapAttribution.ts";
import * as Metrics from "./Metrics.ts";

// Lag is measured against this timer, so a stall can be undercounted by up to LAG_TIMER_MS.
const LAG_TIMER_MS = 1000;
const STALL_THRESHOLD_MS = 2000;
const SAMPLE_INTERVAL = "30 seconds";
const STALL_LOG_MAX_BYTES = 256 * 1024;
// Long enough that users felt it. Shorter stalls stay in the log only.
const NOTICEABLE_STALL_MS = 5000;
// Clients show what they get, so an old stall must not explain a new drop.
const NOTICEABLE_STALL_MAX_AGE_MS = 5 * 60_000;

const HIGH_INVOLUNTARY_SWITCHES = 5_000;
const HIGH_INVOLUNTARY_SWITCHES_PER_SEC = 200;
const HIGH_MAJOR_PAGE_FAULTS = 50;
const STALL_INTERVAL_MIN_RATIO = 0.8;
const TIGHT_SAMPLE_MAX_RATIO = 1.5;

export type StallCause = "js_blocked" | "host_starved" | "blocked_off_cpu" | "unknown";

export interface StallClassificationInput {
  readonly stallMs: number;
  /** Wall time in ms covered by the sample-wide fallback counters. */
  readonly elapsedMs: number;
  /** Sample-wide main-thread CPU in ms, undefined when `process.threadCpuUsage` is absent. */
  readonly mainThreadCpuMs: number | undefined;
  readonly loadAverage: number | undefined;
  readonly cpuCount: number;
  readonly involuntarySwitches: number;
  readonly majorFaults: number;
  /** Per-stall counters from the late 1 s tick that spanned this stall, when captured. */
  readonly stallInterval?: HeapAttribution.StallIntervalMetrics | undefined;
}

const highSwitchesOrFaults = (s: {
  readonly intervalMs: number;
  readonly involuntarySwitches: number;
  readonly majorFaults: number;
}): boolean =>
  s.majorFaults >= HIGH_MAJOR_PAGE_FAULTS ||
  s.involuntarySwitches >= HIGH_INVOLUNTARY_SWITCHES ||
  (s.intervalMs > 0 &&
    s.involuntarySwitches / (s.intervalMs / 1000) >= HIGH_INVOLUNTARY_SWITCHES_PER_SEC);

const hasHostPressure = (s: {
  readonly loadAverage: number | undefined;
  readonly cpuCount: number;
  readonly intervalMs: number;
  readonly involuntarySwitches: number;
  readonly majorFaults: number;
}): boolean =>
  (s.loadAverage !== undefined && s.loadAverage >= s.cpuCount) ||
  highSwitchesOrFaults({
    intervalMs: s.intervalMs,
    involuntarySwitches: s.involuntarySwitches,
    majorFaults: s.majorFaults,
  });

/**
 * Classifies an event-loop stall from per-stall main-thread CPU and interval-scaled host
 * pressure rather than event-loop utilization, process-wide CPU, or 30 s cumulative totals.
 */
export const classifyStall = (s: StallClassificationInput): StallCause => {
  if (s.stallInterval !== undefined) {
    const intervalMs = s.stallInterval.elapsedMs;
    const cpuMs = s.stallInterval.mainThreadCpuMs;
    if (intervalMs > 0 && cpuMs !== undefined && cpuMs >= intervalMs * 0.5) {
      return "js_blocked";
    }
    const switchesIntervalMs =
      s.stallInterval.involuntarySwitches !== undefined ? intervalMs : s.elapsedMs;
    if (
      hasHostPressure({
        loadAverage: s.loadAverage,
        cpuCount: s.cpuCount,
        intervalMs: switchesIntervalMs,
        involuntarySwitches: s.stallInterval.involuntarySwitches ?? s.involuntarySwitches,
        majorFaults: s.stallInterval.majorFaults ?? s.majorFaults,
      })
    ) {
      return "host_starved";
    }
    return cpuMs !== undefined ? "blocked_off_cpu" : "unknown";
  }

  const sampleCoversStall =
    s.stallMs > 0 && s.elapsedMs > 0 && s.elapsedMs <= s.stallMs * TIGHT_SAMPLE_MAX_RATIO;
  if (
    sampleCoversStall &&
    s.mainThreadCpuMs !== undefined &&
    s.mainThreadCpuMs >= s.elapsedMs * 0.5
  ) {
    return "js_blocked";
  }
  if (
    hasHostPressure({
      loadAverage: s.loadAverage,
      cpuCount: s.cpuCount,
      intervalMs: s.elapsedMs,
      involuntarySwitches: s.involuntarySwitches,
      majorFaults: s.majorFaults,
    })
  ) {
    return "host_starved";
  }
  return sampleCoversStall && s.mainThreadCpuMs !== undefined ? "blocked_off_cpu" : "unknown";
};

export class EventLoopMonitor extends Context.Reference<{
  /**
   * The latest stall of 5 s or more, if seen in the last 5 minutes. It samples
   * first, so a stall that ended just before a client reconnected is included.
   */
  readonly latestNoticeableStall: Effect.Effect<ServerEventLoopStall | undefined>;
}>("onicode/observability/EventLoopMonitor", {
  defaultValue: () => ({ latestNoticeableStall: Effect.undefined }),
}) {}

/** Delay and active time in ms, CPU in µs. */
export interface EventLoopReadings {
  readonly delayMaxMs: number;
  readonly activeMs: number;
  readonly utilization: number;
  readonly usage: Pick<
    NodeJS.ResourceUsage,
    | "userCPUTime"
    | "systemCPUTime"
    | "majorPageFault"
    | "minorPageFault"
    | "involuntaryContextSwitches"
  >;
  /** Main-thread CPU (user + system) in µs when `process.threadCpuUsage` is available. */
  readonly mainThreadCpuUs?: number | undefined;
  readonly rssBytes: number;
  readonly heapUsedBytes: number;
  /** Monotonic timestamp (`performance.now()`) when the sample window started. */
  readonly windowStartMs: number;
  /** Monotonic timestamp (`performance.now()`) when the sample window ended. */
  readonly windowEndMs?: number | undefined;
  /** Wall time the readings cover. */
  readonly elapsedMs: number;
  /** The lower of the 1- and 5-minute load averages, undefined on Windows. */
  readonly loadAverage: number | undefined;
  /** Host logical CPUs, which the load average counts whatever a container's quota. */
  readonly cpuCount: number;
}

/**
 * Largest lateness of a fixed timer, with the pending gap included at each take. Node's
 * `monitorEventLoopDelay` drops the first gap after every reset, so a stall spanning a sample,
 * including one a connecting client triggers, never showed in it.
 */
export const makeLagTracker = (timerMs: number, startedAt: number) => {
  let previousAt = startedAt;
  let maxLagMs = 0;
  const tick = (now: number) => {
    maxLagMs = Math.max(maxLagMs, now - previousAt - timerMs);
    previousAt = now;
  };
  return {
    tick,
    take: (now: number) => {
      tick(now);
      const lagMs = maxLagMs;
      maxLagMs = 0;
      return lagMs;
    },
  };
};

export const makeNodeSampler = Effect.gen(function* () {
  const lag = makeLagTracker(LAG_TIMER_MS, NodePerfHooks.performance.now());
  yield* Effect.sync(() => lag.tick(NodePerfHooks.performance.now())).pipe(
    Effect.repeat(Schedule.spaced(`${LAG_TIMER_MS} millis`)),
    Effect.forkScoped,
  );
  let elu = NodePerfHooks.performance.eventLoopUtilization();
  let usage = process.resourceUsage();
  let threadCpu = HeapAttribution.readThreadCpuUsage();
  let sampledAt = NodePerfHooks.performance.now();

  return Effect.sync(() => {
    const nextElu = NodePerfHooks.performance.eventLoopUtilization();
    const nextUsage = process.resourceUsage();
    const nextThreadCpu = HeapAttribution.readThreadCpuUsage();
    const nextSampledAt = NodePerfHooks.performance.now();
    const memory = process.memoryUsage();
    // Matches the CPU pressure clients show, so a freeze is not blamed on a load that reads calm.
    const hostLoad = hostCpuLoad();
    const loop = NodePerfHooks.performance.eventLoopUtilization(nextElu, elu);
    const mainThreadCpuUs =
      nextThreadCpu !== undefined && threadCpu !== undefined
        ? Math.max(0, nextThreadCpu.user - threadCpu.user) +
          Math.max(0, nextThreadCpu.system - threadCpu.system)
        : undefined;
    const readings: EventLoopReadings = {
      delayMaxMs: Math.round(lag.take(nextSampledAt)),
      activeMs: loop.active,
      utilization: loop.utilization,
      usage: {
        userCPUTime: nextUsage.userCPUTime - usage.userCPUTime,
        systemCPUTime: nextUsage.systemCPUTime - usage.systemCPUTime,
        majorPageFault: nextUsage.majorPageFault - usage.majorPageFault,
        minorPageFault: nextUsage.minorPageFault - usage.minorPageFault,
        involuntaryContextSwitches:
          nextUsage.involuntaryContextSwitches - usage.involuntaryContextSwitches,
      },
      mainThreadCpuUs,
      rssBytes: memory.rss,
      heapUsedBytes: memory.heapUsed,
      windowStartMs: sampledAt,
      windowEndMs: nextSampledAt,
      elapsedMs: nextSampledAt - sampledAt,
      // Windows has no load average and reports 0, which a running process never sees elsewhere.
      loadAverage: hostLoad.load || undefined,
      cpuCount: hostLoad.cpuCount,
    };
    elu = nextElu;
    usage = nextUsage;
    threadCpu = nextThreadCpu;
    sampledAt = nextSampledAt;
    return readings;
  });
});

const stallMs = ({ delayMaxMs, activeMs }: EventLoopReadings) => {
  // libuv clocks run during macOS/Windows sleep; idle poll time distinguishes it from stalls.
  if (delayMaxMs <= STALL_THRESHOLD_MS || activeMs < delayMaxMs) return undefined;
  return delayMaxMs;
};

// Untraced: it runs inside every 30-second tick, which already has the monitor's own span.
const recordGauges = Effect.fnUntraced(function* (readings: EventLoopReadings) {
  const cpuMs = (readings.usage.userCPUTime + readings.usage.systemCPUTime) / 1000;
  yield* Metric.update(Metrics.serverResidentBytes, readings.rssBytes);
  yield* Metric.update(Metrics.serverHeapUsedBytes, readings.heapUsedBytes);
  yield* Metric.update(Metrics.serverEventLoopUtilization, readings.utilization);
  yield* Metric.update(Metrics.serverEventLoopDelayMax, readings.delayMaxMs);
  if (readings.elapsedMs > 0) {
    yield* Metric.update(Metrics.serverCpuUtilization, cpuMs / readings.elapsedMs);
  }
});

const encodeStallLine = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export interface StallLogOptions {
  readonly filePath: string;
  readonly maxBytes: number;
}

export const layerWith = (
  makeSampler: Effect.Effect<Effect.Effect<EventLoopReadings>, never, Scope.Scope>,
  stallLog: StallLogOptions,
) =>
  Layer.effect(
    EventLoopMonitor,
    Effect.gen(function* () {
      const sample = yield* makeSampler;
      const spanTracker = yield* HeapAttribution.ActiveSpanTracker;
      // Clients sample on connect as well as the timer, and the sampler resets shared state.
      const sampling = yield* Semaphore.make(1);
      const warmedUp = yield* Ref.make(false);
      const latestNoticeableStall = yield* Ref.make<
        { readonly stall: ServerEventLoopStall; readonly detectedAtMs: number } | undefined
      >(undefined);
      const stallSink = yield* Effect.try({
        try: () =>
          new RotatingFileSink({
            filePath: stallLog.filePath,
            maxBytes: stallLog.maxBytes,
            maxFiles: 1,
            throwOnError: true,
          }),
        catch: (cause) =>
          new RotatingFileSinkError({
            operation: "initialize",
            filePath: stallLog.filePath,
            cause,
          }),
      }).pipe(
        Effect.catch(() =>
          Effect.logWarning("event loop stall log unavailable", {
            filePath: stallLog.filePath,
          }).pipe(Effect.as(undefined)),
        ),
      );
      const tick = Effect.gen(function* () {
        const readings = yield* sample;
        yield* recordGauges(readings);
        const delayMaxMs = stallMs(readings);
        if (delayMaxMs === undefined) return;
        const {
          utilization,
          usage,
          rssBytes,
          loadAverage,
          cpuCount,
          elapsedMs,
          windowStartMs,
          windowEndMs,
        } = readings;
        const cpuMs = (usage.userCPUTime + usage.systemCPUTime) / 1000;
        const mainThreadCpuMs =
          readings.mainThreadCpuUs === undefined ? undefined : readings.mainThreadCpuUs / 1000;
        const roundedLoadAverage =
          loadAverage === undefined ? undefined : Math.round(loadAverage * 10) / 10;
        const candidateInterval = spanTracker.takeStallInterval(windowStartMs, windowEndMs);
        const stallInterval =
          candidateInterval !== undefined &&
          candidateInterval.elapsedMs >= delayMaxMs * STALL_INTERVAL_MIN_RATIO
            ? candidateInterval
            : undefined;
        const cause = classifyStall({
          stallMs: delayMaxMs,
          elapsedMs,
          mainThreadCpuMs,
          loadAverage,
          cpuCount,
          involuntarySwitches: usage.involuntaryContextSwitches,
          majorFaults: usage.majorPageFault,
          stallInterval,
        });
        const suspectSpans = spanTracker
          .takeStallSuspects(windowStartMs, windowEndMs)
          .map(({ name, durationMs, state }) => `${name} ${durationMs}ms (${state})`);
        const now = yield* DateTime.now;
        const detectedAt = DateTime.formatIso(now);
        if (delayMaxMs >= NOTICEABLE_STALL_MS) {
          yield* Ref.set(latestNoticeableStall, {
            detectedAtMs: DateTime.toEpochMillis(now),
            stall: {
              detectedAt,
              durationMs: delayMaxMs,
              ...(roundedLoadAverage === undefined ? {} : { loadAverage: roundedLoadAverage }),
              cpuCount,
            },
          });
        }
        const attributes = {
          cause,
          delayMaxMs,
          utilization: Math.round(utilization * 100) / 100,
          cpuMs: Math.round(cpuMs),
          ...(mainThreadCpuMs === undefined
            ? {}
            : { mainThreadCpuMs: Math.round(mainThreadCpuMs) }),
          ...(stallInterval === undefined
            ? {}
            : {
                stallIntervalMs: Math.round(stallInterval.elapsedMs),
                ...(stallInterval.mainThreadCpuMs === undefined
                  ? {}
                  : { stallIntervalMainThreadCpuMs: Math.round(stallInterval.mainThreadCpuMs) }),
                ...(stallInterval.involuntarySwitches === undefined
                  ? {}
                  : {
                      stallIntervalInvoluntaryContextSwitches: stallInterval.involuntarySwitches,
                    }),
                ...(stallInterval.majorFaults === undefined
                  ? {}
                  : { stallIntervalMajorPageFaults: stallInterval.majorFaults }),
              }),
          cpuUserMs: Math.round(usage.userCPUTime / 1000),
          cpuSystemMs: Math.round(usage.systemCPUTime / 1000),
          ...(roundedLoadAverage === undefined ? {} : { loadAverage: roundedLoadAverage }),
          cpuCount,
          majorPageFaults: usage.majorPageFault,
          minorPageFaults: usage.minorPageFault,
          involuntaryContextSwitches: usage.involuntaryContextSwitches,
          rssMb: Math.round(rssBytes / 1024 / 1024),
          suspectSpans,
        };
        yield* Effect.logWarning(`event loop stalled for ${delayMaxMs} ms (${cause})`).pipe(
          Effect.withSpan("server.eventLoop.stall", { root: true, level: "Warn", attributes }),
        );
        if (stallSink !== undefined) {
          yield* encodeStallLine({ time: detectedAt, ...attributes }).pipe(
            Effect.flatMap((line) =>
              Effect.try({
                try: () => stallSink.write(`${line}\n`),
                catch: (cause) =>
                  new RotatingFileSinkError({
                    operation: "write",
                    filePath: stallLog.filePath,
                    cause,
                  }),
              }),
            ),
            Effect.catch(() =>
              Effect.logWarning("event loop stall log write failed", {
                filePath: stallLog.filePath,
              }),
            ),
          );
        }
      }).pipe(sampling.withPermits(1));
      const wait = Effect.sleep(SAMPLE_INTERVAL);
      // The first sample includes migrations and bootstrap; skip expected startup stalls.
      yield* wait.pipe(
        Effect.andThen(sampling.withPermits(1)(sample)),
        Effect.andThen(Ref.set(warmedUp, true)),
        Effect.andThen(wait.pipe(Effect.andThen(tick), Effect.forever)),
        Effect.forkScoped,
      );

      return EventLoopMonitor.of({
        latestNoticeableStall: Effect.gen(function* () {
          if (yield* Ref.get(warmedUp)) yield* tick;
          const latest = yield* Ref.get(latestNoticeableStall);
          if (latest === undefined) return undefined;
          const ageMs = DateTime.toEpochMillis(yield* DateTime.now) - latest.detectedAtMs;
          return ageMs <= NOTICEABLE_STALL_MAX_AGE_MS ? latest.stall : undefined;
        }),
      });
    }),
  );

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const { serverTracePath } = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return layerWith(makeNodeSampler, {
      filePath: path.join(path.dirname(serverTracePath), "event-loop-stalls.ndjson"),
      maxBytes: STALL_LOG_MAX_BYTES,
    });
  }),
);
