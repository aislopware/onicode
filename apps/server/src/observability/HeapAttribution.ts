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
const MAX_LATE_CAPTURES = 16;
const MAX_LATE_CAPTURE_AGE_MS = 60_000;
const OPEN_SPAN_LOOKBACK_MS = 60_000;
const DEFAULT_SUSPECT_LOOKBACK_MS = 60_000;
const IGNORED_SUSPECT_SPANS = new Set(["server.eventLoop.stall", "server.heap.spike"]);

const readHeapUsed = () => NodeV8.getHeapStatistics().used_heap_size;
const readNowMs = () => NodePerfHooks.performance.now();

interface Growth {
  readonly name: string;
  readonly growthBytes: number;
}

export interface StallSuspectSpan {
  readonly name: string;
  readonly durationMs: number;
  readonly state: "open" | "ended";
}

export interface ActiveSpanTrackerService {
  /**
   * Drains suspect spans captured when the 1 s sampler woke up late, merged with spans
   * currently open or recently ended within `lookbackMs`.
   */
  readonly takeStallSuspects: (lookbackMs?: number) => ReadonlyArray<StallSuspectSpan>;
}

/** Shared open and recently ended long spans observed by the server's tracer wrapper. */
export class ActiveSpanTracker extends Context.Reference<ActiveSpanTrackerService>(
  "onicode/observability/ActiveSpanTracker",
  {
    defaultValue: () => ({
      takeStallSuspects: () => [],
    }),
  },
) {}

export interface HeapAttributionOptions {
  readonly heapUsed?: () => number;
  readonly nowMs?: () => number;
}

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
    const heapUsed =
      typeof optionsOrHeapUsed === "function"
        ? optionsOrHeapUsed
        : (optionsOrHeapUsed.heapUsed ?? readHeapUsed);
    const nowMs =
      typeof optionsOrHeapUsed === "function" ? readNowMs : (optionsOrHeapUsed.nowMs ?? readNowMs);

    const open = new Map<
      Tracer.Span,
      {
        readonly name: string;
        readonly startHeap: number;
        readonly startTick: number;
        readonly startMs: number;
        readonly ignoredForStall: boolean;
      }
    >();
    const recent: Array<Growth & { readonly endTick: number }> = [];
    const recentLong: Array<{
      readonly name: string;
      readonly durationMs: number;
      readonly endMs: number;
    }> = [];
    const lateCaptures: Array<{
      readonly capturedAtMs: number;
      readonly suspects: ReadonlyArray<StallSuspectSpan>;
    }> = [];
    const samples: Array<number> = [];
    let cooldown = 0;
    let tick = 0;
    let lastTickMs = nowMs();

    const captureSuspects = (
      windowStartMs: number,
      atMs: number,
    ): ReadonlyArray<StallSuspectSpan> => {
      const candidates: Array<StallSuspectSpan> = [];
      for (const entry of open.values()) {
        if (entry.ignoredForStall) continue;
        // Spans open long before the stall, such as subscriptions, would mask the actual blocker.
        if (entry.startMs < windowStartMs - OPEN_SPAN_LOOKBACK_MS) continue;
        const durationMs = Math.round(atMs - entry.startMs);
        if (durationMs >= LONG_SPAN_MS) {
          candidates.push({ name: entry.name, durationMs, state: "open" });
        }
      }
      for (const entry of recentLong) {
        if (entry.endMs < windowStartMs) continue;
        candidates.push({
          name: entry.name,
          durationMs: Math.round(entry.durationMs),
          state: "ended",
        });
      }
      return mergeSuspects(candidates);
    };

    const wrapped = Tracer.make({
      ...(tracer.context === undefined ? {} : { context: tracer.context }),
      span(options) {
        const span = tracer.span(options);
        const startHeap = heapUsed();
        const startMs = nowMs();
        const ignoredForStall = IGNORED_SUSPECT_SPANS.has(options.name);
        open.set(span, {
          name: options.name,
          startHeap,
          startTick: tick,
          startMs,
          ignoredForStall,
        });
        const end = span.end.bind(span);
        span.end = (endTime, exit) => {
          open.delete(span);
          const endMs = nowMs();
          const durationMs = endMs - startMs;
          if (!ignoredForStall && durationMs >= LONG_SPAN_MS) {
            recentLong.push({ name: options.name, durationMs, endMs });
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
      const elapsedMs = now - lastTickMs;
      if (elapsedMs >= LATE_TICK_INTERVAL_MS + LATE_TICK_LAG_MS) {
        const suspects = captureSuspects(lastTickMs, now);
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
      takeStallSuspects: (lookbackMs = DEFAULT_SUSPECT_LOOKBACK_MS) => {
        const now = nowMs();
        const fromMs = now - Math.max(0, lookbackMs);
        const combined: Array<StallSuspectSpan> = [];
        for (const capture of lateCaptures) {
          if (capture.capturedAtMs >= fromMs) {
            combined.push(...capture.suspects);
          }
        }
        lateCaptures.length = 0;
        combined.push(...captureSuspects(fromMs, now));
        return mergeSuspects(combined);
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
