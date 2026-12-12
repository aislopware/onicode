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
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import { hostCpuLoad } from "../resourceTelemetry/hostCpuLoad.ts";
import * as HeapAttribution from "./HeapAttribution.ts";
import * as Metrics from "./Metrics.ts";

// Subtract the histogram's timer resolution; this can undercount stalls by up to RESOLUTION_MS.
const RESOLUTION_MS = 1000;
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

export type StallCause = "js_blocked" | "host_starved" | "blocked_off_cpu";

export interface StallClassificationInput {
  readonly stallMs: number;
  readonly mainThreadCpuMs: number;
  readonly loadAverage: number | undefined;
  readonly cpuCount: number;
  readonly involuntarySwitches: number;
  readonly majorFaults: number;
}

const highSwitchesOrFaults = (s: {
  readonly stallMs: number;
  readonly involuntarySwitches: number;
  readonly majorFaults: number;
}): boolean =>
  s.majorFaults >= HIGH_MAJOR_PAGE_FAULTS ||
  s.involuntarySwitches >= HIGH_INVOLUNTARY_SWITCHES ||
  (s.stallMs > 0 &&
    s.involuntarySwitches / (s.stallMs / 1000) >= HIGH_INVOLUNTARY_SWITCHES_PER_SEC);

/**
 * Classifies an event-loop stall from main-thread CPU rather than event-loop utilization
 * (which counts descheduled host-starved time as active) or process-wide CPU (which includes
 * worker threads).
 */
export const classifyStall = (s: StallClassificationInput): StallCause =>
  s.stallMs > 0 && s.mainThreadCpuMs >= s.stallMs * 0.5
    ? "js_blocked"
    : (s.loadAverage !== undefined && s.loadAverage >= s.cpuCount) || highSwitchesOrFaults(s)
      ? "host_starved"
      : "blocked_off_cpu";

const readThreadCpuUsage = (): NodeJS.CpuUsage | undefined => {
  const fn = (process as { readonly threadCpuUsage?: typeof process.threadCpuUsage })
    .threadCpuUsage;
  if (typeof fn !== "function") return undefined;
  try {
    return fn.call(process);
  } catch {
    return undefined;
  }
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

/** Delay in ns, active time in ms, CPU in µs. */
export interface EventLoopReadings {
  readonly delayMaxNs: number;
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
  /** Wall time the readings cover. */
  readonly elapsedMs: number;
  /** The lower of the 1- and 5-minute load averages, undefined on Windows. */
  readonly loadAverage: number | undefined;
  /** Host logical CPUs, which the load average counts whatever a container's quota. */
  readonly cpuCount: number;
}

// Node skips the first gap after a reset, so a stall right at a sample boundary can be missed.
export const makeNodeSampler = Effect.gen(function* () {
  const histogram = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const histogram = NodePerfHooks.monitorEventLoopDelay({ resolution: RESOLUTION_MS });
      histogram.enable();
      return histogram;
    }),
    (histogram) => Effect.sync(() => histogram.disable()),
  );
  let elu = NodePerfHooks.performance.eventLoopUtilization();
  let usage = process.resourceUsage();
  let threadCpu = readThreadCpuUsage();
  let sampledAt = NodePerfHooks.performance.now();

  return Effect.sync(() => {
    const nextElu = NodePerfHooks.performance.eventLoopUtilization();
    const nextUsage = process.resourceUsage();
    const nextThreadCpu = readThreadCpuUsage();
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
      delayMaxNs: histogram.max,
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
      elapsedMs: nextSampledAt - sampledAt,
      // Windows has no load average and reports 0, which a running process never sees elsewhere.
      loadAverage: hostLoad.load || undefined,
      cpuCount: hostLoad.cpuCount,
    };
    histogram.reset();
    elu = nextElu;
    usage = nextUsage;
    threadCpu = nextThreadCpu;
    sampledAt = nextSampledAt;
    return readings;
  });
});

const stallMs = ({ delayMaxNs, activeMs }: EventLoopReadings) => {
  const delayMs = Math.round(delayMaxNs / 1e6) - RESOLUTION_MS;
  // libuv clocks run during macOS/Windows sleep; idle poll time distinguishes it from stalls.
  if (delayMs <= STALL_THRESHOLD_MS || activeMs < delayMs) return undefined;
  return delayMs;
};

// Untraced: it runs inside every 30-second tick, which already has the monitor's own span.
const recordGauges = Effect.fnUntraced(function* (readings: EventLoopReadings) {
  const cpuMs = (readings.usage.userCPUTime + readings.usage.systemCPUTime) / 1000;
  yield* Metric.update(Metrics.serverResidentBytes, readings.rssBytes);
  yield* Metric.update(Metrics.serverHeapUsedBytes, readings.heapUsedBytes);
  yield* Metric.update(Metrics.serverEventLoopUtilization, readings.utilization);
  yield* Metric.update(
    Metrics.serverEventLoopDelayMax,
    Math.max(0, Math.round(readings.delayMaxNs / 1e6) - RESOLUTION_MS),
  );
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
        const { utilization, usage, rssBytes, loadAverage, cpuCount, elapsedMs } = readings;
        const cpuMs = (usage.userCPUTime + usage.systemCPUTime) / 1000;
        const mainThreadCpuMs =
          readings.mainThreadCpuUs === undefined ? undefined : readings.mainThreadCpuUs / 1000;
        const roundedLoadAverage =
          loadAverage === undefined ? undefined : Math.round(loadAverage * 10) / 10;
        const cause = classifyStall({
          stallMs: delayMaxMs,
          mainThreadCpuMs: mainThreadCpuMs ?? cpuMs,
          loadAverage,
          cpuCount,
          involuntarySwitches: usage.involuntaryContextSwitches,
          majorFaults: usage.majorPageFault,
        });
        const suspectSpans = spanTracker
          .takeStallSuspects(elapsedMs)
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
