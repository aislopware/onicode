import * as NodePerfHooks from "node:perf_hooks";
import * as NodeV8 from "node:v8";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as Tracer from "effect/Tracer";

const MB = 1024 * 1024;
// Smaller growth is noise from concurrent fibers; an attribute on every span would bloat exports.
const SPAN_GROWTH_ATTRIBUTE_BYTES = 8 * MB;
const SPIKE_GROWTH_BYTES = 128 * MB;
const SPIKE_WINDOW_SAMPLES = 10;
const SPIKE_COOLDOWN_SAMPLES = 60;
const RECENT_SPANS = 32;
const REPORTED_SPANS = 8;

const LONG_SPAN_MS = 100;
const RECENT_LONG_SPANS = 64;
const LATE_TICK_INTERVAL_MS = 1000;
const LATE_TICK_LAG_MS = 1000;
const MAX_LATE_CAPTURES = 32;
const MAX_LATE_CAPTURE_AGE_MS = 60_000;
const OPEN_SPAN_LOOKBACK_MS = 60_000;
const DEFAULT_SUSPECT_LOOKBACK_MS = 60_000;
const IGNORED_SUSPECT_SPANS = new Set(["server.eventLoop.stall", "server.heap.spike"]);

const readHeapUsed = () => NodeV8.getHeapStatistics().used_heap_size;
const readNowMs = () => NodePerfHooks.performance.now();

export type ResourceUsageCounters = Pick<
  NodeJS.ResourceUsage,
  "involuntaryContextSwitches" | "majorPageFault"
>;

export const readThreadCpuUsage = (): NodeJS.CpuUsage | undefined => {
  const fn = (process as { readonly threadCpuUsage?: typeof process.threadCpuUsage })
    .threadCpuUsage;
  if (typeof fn !== "function") return undefined;
  try {
    return fn.call(process);
  } catch {
    return undefined;
  }
};

const readResourceUsage = (): ResourceUsageCounters | undefined => {
  try {
    return process.resourceUsage();
  } catch {
    return undefined;
  }
};

interface Growth {
  readonly name: string;
  readonly growthBytes: number;
}

export interface StallSuspectSpan {
  readonly name: string;
  readonly durationMs: number;
  readonly state: "open" | "ended";
}

export interface StallIntervalMetrics {
  readonly startedAtMs: number;
  readonly endedAtMs: number;
  readonly elapsedMs: number;
  readonly lateMs: number;
  readonly mainThreadCpuMs?: number | undefined;
  readonly involuntarySwitches?: number | undefined;
  readonly majorFaults?: number | undefined;
}

export interface ActiveSpanTrackerService {
  /**
   * Drains suspect spans captured when the 1 s sampler woke up late, merged with spans
   * overlapping `[windowStartMs, windowEndMs]`.
   */
  readonly takeStallSuspects: (
    windowStartMs?: number,
    windowEndMs?: number,
  ) => ReadonlyArray<StallSuspectSpan>;
  /**
   * Drains late-tick interval metrics overlapping `[windowStartMs, windowEndMs]` and
   * returns the worst late tick in that window, if any.
   */
  readonly takeStallInterval: (
    windowStartMs: number,
    windowEndMs?: number,
  ) => StallIntervalMetrics | undefined;
}

/** Shared open and recently ended long spans observed by the server's tracer wrapper. */
export class ActiveSpanTracker extends Context.Reference<ActiveSpanTrackerService>(
  "onicode/observability/ActiveSpanTracker",
  {
    defaultValue: () => ({
      takeStallSuspects: () => [],
      takeStallInterval: () => undefined,
    }),
  },
) {}

export interface HeapAttributionOptions {
  readonly heapUsed?: () => number;
  readonly nowMs?: () => number;
  readonly threadCpuUsage?: () => NodeJS.CpuUsage | undefined;
  readonly resourceUsage?: () => ResourceUsageCounters | undefined;
}

interface OpenSpanEntry {
  readonly name: string;
  readonly startHeap: number;
  readonly startTick: number;
  readonly startMs: number;
  readonly ignoredForStall: boolean;
  endMs?: number;
}

interface RecentLongSpan {
  readonly name: string;
  readonly durationMs: number;
  readonly startMs: number;
  readonly endMs: number;
}

type CapturedSuspect =
  | {
      readonly name: string;
      readonly durationMs: number;
      readonly state: "ended";
      readonly startMs: number;
      readonly observedAtMs: number;
    }
  | {
      readonly name: string;
      readonly durationMs: number;
      readonly state: "open";
      readonly startMs: number;
      readonly observedAtMs: number;
      readonly ref: OpenSpanEntry;
    };

const mergeSuspects = (
  entries: ReadonlyArray<StallSuspectSpan>,
): ReadonlyArray<StallSuspectSpan> => {
  const byKey = new Map<string, StallSuspectSpan>();
  for (const entry of entries) {
    const key = `${entry.state}:${entry.name}`;
    const existing = byKey.get(key);
    if (existing === undefined || entry.durationMs > existing.durationMs) {
      byKey.set(key, entry);
    }
  }
  return [...byKey.values()]
    .toSorted((left, right) => right.durationMs - left.durationMs)
    .slice(0, REPORTED_SPANS);
};

/**
 * Heap growth is approximate: it includes other fibers' allocations and GC, so it names
 * suspects, not culprits. A spike lists what was open or just grew. The same open-span map
 * and 1 s ticker also capture stall suspects when a tick wakes up late.
 */
export const make = (
  tracer: Tracer.Tracer,
  optionsOrHeapUsed: HeapAttributionOptions | (() => number) = {},
) =>
  Effect.sync(() => {
    const options: HeapAttributionOptions =
      typeof optionsOrHeapUsed === "function" ? { heapUsed: optionsOrHeapUsed } : optionsOrHeapUsed;
    const heapUsed = options.heapUsed ?? readHeapUsed;
    const nowMs = options.nowMs ?? readNowMs;
    const readThreadCpu = options.threadCpuUsage ?? readThreadCpuUsage;
    const readResUsage = options.resourceUsage ?? readResourceUsage;

    const open = new Map<Tracer.Span, OpenSpanEntry>();
    const recent: Array<Growth & { readonly endTick: number }> = [];
    const recentLong: Array<RecentLongSpan> = [];
    const lateCaptures: Array<{
      readonly capturedAtMs: number;
      readonly suspects: ReadonlyArray<CapturedSuspect>;
    }> = [];
    const lateIntervals: Array<StallIntervalMetrics> = [];
    let lastDrainedSuspectsAtMs = Number.NEGATIVE_INFINITY;
    let lastDrainedIntervalAtMs = Number.NEGATIVE_INFINITY;
    const samples: Array<number> = [];
    let cooldown = 0;
    let tick = 0;
    let lastTickMs = nowMs();
    let lastThreadCpu = readThreadCpu();
    let lastResourceUsage = readResUsage();

    const captureSuspectCandidates = (
      windowStartMs: number,
      atMs: number,
    ): ReadonlyArray<CapturedSuspect> => {
      const candidates: Array<CapturedSuspect> = [];
      for (const entry of open.values()) {
        if (entry.ignoredForStall) continue;
        // Spans open long before the stall, such as subscriptions, would mask the actual blocker.
        if (entry.startMs < windowStartMs - OPEN_SPAN_LOOKBACK_MS) continue;
        const durationMs = Math.round(atMs - entry.startMs);
        if (durationMs >= LONG_SPAN_MS) {
          candidates.push({
            name: entry.name,
            durationMs,
            state: "open",
            startMs: entry.startMs,
            observedAtMs: atMs,
            ref: entry,
          });
        }
      }
      for (const entry of recentLong) {
        if (entry.endMs < windowStartMs) continue;
        candidates.push({
          name: entry.name,
          durationMs: Math.round(entry.durationMs),
          state: "ended",
          startMs: entry.startMs,
          observedAtMs: entry.endMs,
        });
      }
      return candidates
        .toSorted((left, right) => right.durationMs - left.durationMs)
        .slice(0, RECENT_LONG_SPANS);
    };

    const wrapped = Tracer.make({
      ...(tracer.context === undefined ? {} : { context: tracer.context }),
      span(options) {
        const span = tracer.span(options);
        const startHeap = heapUsed();
        const startMs = nowMs();
        const ignoredForStall = IGNORED_SUSPECT_SPANS.has(options.name);
        const entry: OpenSpanEntry = {
          name: options.name,
          startHeap,
          startTick: tick,
          startMs,
          ignoredForStall,
        };
        open.set(span, entry);
        const end = span.end.bind(span);
        span.end = (endTime, exit) => {
          open.delete(span);
          const endMs = nowMs();
          entry.endMs = endMs;
          const durationMs = endMs - startMs;
          if (!ignoredForStall && durationMs >= LONG_SPAN_MS) {
            recentLong.push({ name: options.name, durationMs, startMs, endMs });
            if (recentLong.length > RECENT_LONG_SPANS) recentLong.shift();
          }
          const growthBytes = heapUsed() - startHeap;
          if (growthBytes >= SPAN_GROWTH_ATTRIBUTE_BYTES) {
            span.attribute("memory.heap_growth_bytes", growthBytes);
            recent.push({ name: options.name, growthBytes, endTick: tick });
            if (recent.length > RECENT_SPANS) recent.shift();
          }
          end(endTime, exit);
        };
        return span;
      },
    });

    // Untraced: it runs every second and only emits a span when the heap spikes.
    const sample = Effect.fnUntraced(function* () {
      const now = nowMs();
      const nextThreadCpu = readThreadCpu();
      const nextResourceUsage = readResUsage();
      const elapsedMs = now - lastTickMs;
      if (elapsedMs >= LATE_TICK_INTERVAL_MS + LATE_TICK_LAG_MS) {
        const lateMs = Math.max(0, elapsedMs - LATE_TICK_INTERVAL_MS);
        const mainThreadCpuMs =
          nextThreadCpu !== undefined && lastThreadCpu !== undefined
            ? (Math.max(0, nextThreadCpu.user - lastThreadCpu.user) +
                Math.max(0, nextThreadCpu.system - lastThreadCpu.system)) /
              1000
            : undefined;
        const involuntarySwitches =
          nextResourceUsage !== undefined && lastResourceUsage !== undefined
            ? Math.max(
                0,
                nextResourceUsage.involuntaryContextSwitches -
                  lastResourceUsage.involuntaryContextSwitches,
              )
            : undefined;
        const majorFaults =
          nextResourceUsage !== undefined && lastResourceUsage !== undefined
            ? Math.max(0, nextResourceUsage.majorPageFault - lastResourceUsage.majorPageFault)
            : undefined;
        lateIntervals.push({
          startedAtMs: lastTickMs,
          endedAtMs: now,
          elapsedMs,
          lateMs,
          ...(mainThreadCpuMs === undefined ? {} : { mainThreadCpuMs }),
          ...(involuntarySwitches === undefined ? {} : { involuntarySwitches }),
          ...(majorFaults === undefined ? {} : { majorFaults }),
        });
        while (
          lateIntervals.length > MAX_LATE_CAPTURES ||
          (lateIntervals.length > 0 && now - lateIntervals[0]!.endedAtMs > MAX_LATE_CAPTURE_AGE_MS)
        ) {
          lateIntervals.shift();
        }

        const suspects = captureSuspectCandidates(lastTickMs, now);
        if (suspects.length > 0) {
          lateCaptures.push({ capturedAtMs: now, suspects });
          while (
            lateCaptures.length > MAX_LATE_CAPTURES ||
            (lateCaptures.length > 0 &&
              now - lateCaptures[0]!.capturedAtMs > MAX_LATE_CAPTURE_AGE_MS)
          ) {
            lateCaptures.shift();
          }
        }
      }
      lastTickMs = now;
      lastThreadCpu = nextThreadCpu;
      lastResourceUsage = nextResourceUsage;

      const heap = heapUsed();
      tick++;
      samples.push(heap);
      if (samples.length > SPIKE_WINDOW_SAMPLES) samples.shift();
      if (cooldown > 0) {
        cooldown--;
        return;
      }
      const growthBytes = heap - Math.min(...samples);
      if (growthBytes < SPIKE_GROWTH_BYTES) return;
      cooldown = SPIKE_COOLDOWN_SAMPLES;
      const suspects = [
        // Spans open since before the window, such as subscriptions, would claim all of its growth.
        ...[...open.values()]
          .filter(({ startTick }) => tick - startTick <= samples.length)
          .map(({ name, startHeap }) => ({ name, growthBytes: heap - startHeap })),
        ...recent.filter(({ endTick }) => tick - endTick <= samples.length),
      ]
        .filter((suspect) => suspect.growthBytes >= SPAN_GROWTH_ATTRIBUTE_BYTES)
        .toSorted((left, right) => right.growthBytes - left.growthBytes)
        .slice(0, REPORTED_SPANS)
        .map(({ name, growthBytes }) => `${name} +${Math.round(growthBytes / MB)} MB`);
      recent.length = 0;
      // A span, not a log: this fiber starts before the server logger is provided.
      yield* Effect.void.pipe(
        Effect.withSpan("server.heap.spike", {
          root: true,
          level: "Warn",
          attributes: {
            heapUsedMb: Math.round(heap / MB),
            growthMb: Math.round(growthBytes / MB),
            suspects,
          },
        }),
      );
    });

    const spanTracker: ActiveSpanTrackerService = {
      takeStallSuspects: (windowStartMs?: number, windowEndMs?: number) => {
        const now = nowMs();
        const requestedFromMs = windowStartMs ?? now - DEFAULT_SUSPECT_LOOKBACK_MS;
        const effectiveFromMs = Math.max(requestedFromMs, lastDrainedSuspectsAtMs);
        const upperMs = windowEndMs ?? now;
        const combined: Array<StallSuspectSpan> = [];

        for (const capture of lateCaptures) {
          for (const candidate of capture.suspects) {
            if (candidate.state === "ended") {
              if (candidate.observedAtMs < effectiveFromMs || candidate.startMs > upperMs) continue;
            } else if (
              candidate.observedAtMs < effectiveFromMs ||
              candidate.startMs > upperMs ||
              candidate.startMs < effectiveFromMs - OPEN_SPAN_LOOKBACK_MS ||
              (candidate.ref.endMs !== undefined && candidate.ref.endMs < effectiveFromMs)
            ) {
              continue;
            }
            combined.push({
              name: candidate.name,
              durationMs: candidate.durationMs,
              state: candidate.state,
            });
          }
        }

        // Preserve captures recorded after upperMs so delayed drains cannot drop next-window data.
        let keepFrom = 0;
        while (keepFrom < lateCaptures.length) {
          const capture = lateCaptures[keepFrom];
          if (capture === undefined || capture.capturedAtMs > upperMs) break;
          keepFrom++;
        }
        if (keepFrom > 0) lateCaptures.splice(0, keepFrom);

        const openEndMs = Math.min(now, upperMs);
        for (const entry of open.values()) {
          if (entry.ignoredForStall) continue;
          if (entry.startMs > upperMs || entry.startMs < effectiveFromMs - OPEN_SPAN_LOOKBACK_MS) {
            continue;
          }
          const durationMs = Math.round(openEndMs - entry.startMs);
          if (durationMs >= LONG_SPAN_MS) {
            combined.push({ name: entry.name, durationMs, state: "open" });
          }
        }
        for (const entry of recentLong) {
          if (entry.endMs < effectiveFromMs || entry.startMs > upperMs) continue;
          combined.push({
            name: entry.name,
            durationMs: Math.round(entry.durationMs),
            state: "ended",
          });
        }

        lastDrainedSuspectsAtMs = Math.max(lastDrainedSuspectsAtMs, upperMs);
        return mergeSuspects(combined);
      },

      takeStallInterval: (windowStartMs: number, windowEndMs?: number) => {
        const now = nowMs();
        const effectiveFromMs = Math.max(windowStartMs, lastDrainedIntervalAtMs);
        const upperMs = windowEndMs ?? now;
        let best: StallIntervalMetrics | undefined;

        for (const interval of lateIntervals) {
          if (interval.endedAtMs < effectiveFromMs || interval.startedAtMs > upperMs) continue;
          const overlapMs =
            Math.min(interval.endedAtMs, upperMs) - Math.max(interval.startedAtMs, effectiveFromMs);
          // Reject a prior window's late tick whose callback woke right after the window reset.
          if (overlapMs < interval.elapsedMs * 0.5) continue;
          if (
            best === undefined ||
            interval.lateMs > best.lateMs ||
            (interval.lateMs === best.lateMs && interval.elapsedMs > best.elapsedMs) ||
            (interval.lateMs === best.lateMs &&
              interval.elapsedMs === best.elapsedMs &&
              interval.endedAtMs > best.endedAtMs)
          ) {
            best = interval;
          }
        }

        let keepFrom = 0;
        while (keepFrom < lateIntervals.length) {
          const interval = lateIntervals[keepFrom];
          if (interval === undefined || interval.endedAtMs > upperMs) break;
          keepFrom++;
        }
        if (keepFrom > 0) lateIntervals.splice(0, keepFrom);

        lastDrainedIntervalAtMs = Math.max(lastDrainedIntervalAtMs, upperMs);
        return best;
      },
    };

    const run: Effect.Effect<void, never, Scope.Scope> = sample().pipe(
      Effect.andThen(Effect.sleep("1 second")),
      Effect.forever,
      Effect.withTracer(wrapped),
      Effect.forkScoped,
      Effect.asVoid,
    );

    return { tracer: wrapped, run, spanTracker, sample };
  });
