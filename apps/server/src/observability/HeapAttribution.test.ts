import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";

import * as HeapAttribution from "./HeapAttribution.ts";

const makeNoopTracer = () =>
  Tracer.make({
    span(options) {
      return new Tracer.NativeSpan(options);
    },
  });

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

describe("HeapAttribution", () => {
  it.effect("captures per-stall interval metrics on late 1 s ticks even without active spans", () =>
    Effect.gen(function* () {
      let now = 0;
      let userUs = 100_000;
      let systemUs = 50_000;
      let switches = 10;
      let majorFaults = 1;

      const attribution = yield* HeapAttribution.make(makeNoopTracer(), {
        nowMs: () => now,
        heapUsed: () => 64 * 1024 * 1024,
        threadCpuUsage: () => ({ user: userUs, system: systemUs }),
        resourceUsage: () => ({
          involuntaryContextSwitches: switches,
          majorPageFault: majorFaults,
        }),
      });

      now = 1_000;
      userUs += 20_000;
      switches += 2;
      yield* attribution.sample();

      now = 6_200;
      userUs += 3_400_000;
      systemUs += 100_000;
      switches += 120;
      majorFaults += 4;
      yield* attribution.sample();

      const interval = attribution.spanTracker.takeStallInterval(0, 10_000);
      assert.deepStrictEqual(interval, {
        startedAtMs: 1_000,
        endedAtMs: 6_200,
        elapsedMs: 5_200,
        lateMs: 4_200,
        mainThreadCpuMs: 3_500,
        involuntarySwitches: 120,
        majorFaults: 4,
      });

      // Missing threadCpuUsage must leave mainThreadCpuMs undefined without falling back to process CPU.
      let nowNoThreadCpu = 0;
      let switchesNoThreadCpu = 0;
      const withoutThreadCpu = yield* HeapAttribution.make(makeNoopTracer(), {
        nowMs: () => nowNoThreadCpu,
        heapUsed: () => 64 * 1024 * 1024,
        threadCpuUsage: () => undefined,
        resourceUsage: () => ({
          involuntaryContextSwitches: switchesNoThreadCpu,
          majorPageFault: 3,
        }),
      });
      nowNoThreadCpu = 1_000;
      yield* withoutThreadCpu.sample();
      nowNoThreadCpu = 6_000;
      switchesNoThreadCpu = 1_250;
      yield* withoutThreadCpu.sample();

      const missingCpuInterval = withoutThreadCpu.spanTracker.takeStallInterval(0, 10_000);
      assert.deepStrictEqual(missingCpuInterval, {
        startedAtMs: 1_000,
        endedAtMs: 6_000,
        elapsedMs: 5_000,
        lateMs: 4_000,
        involuntarySwitches: 1_250,
        majorFaults: 0,
      });
    }),
  );

  it.effect(
    "selects the worst late-tick interval in a window and rejects a prior window's delayed wake",
    () =>
      Effect.gen(function* () {
        let now = 0;
        let userUs = 0;
        let switches = 0;

        const attribution = yield* HeapAttribution.make(makeNoopTracer(), {
          nowMs: () => now,
          heapUsed: () => 64 * 1024 * 1024,
          threadCpuUsage: () => ({ user: userUs, system: 0 }),
          resourceUsage: () => ({ involuntaryContextSwitches: switches, majorPageFault: 0 }),
        });

        now = 1_000;
        yield* attribution.sample();

        // Late tick from [1000, 5020] wakes 10 ms after a window reset at 5010 ms.
        now = 5_020;
        userUs += 3_500_000;
        yield* attribution.sample();

        assert.isUndefined(attribution.spanTracker.takeStallInterval(5_010, 6_000));

        // Within [6000, 36000], two late ticks occur; takeStallInterval must pick the worst one.
        now = 7_000;
        yield* attribution.sample();
        now = 9_500;
        userUs += 100_000;
        switches += 10;
        yield* attribution.sample();

        now = 15_000;
        yield* attribution.sample();
        now = 21_000;
        userUs += 200_000;
        switches += 1_500;
        yield* attribution.sample();

        const worst = attribution.spanTracker.takeStallInterval(6_000, 36_000);
        assert.deepStrictEqual(worst, {
          startedAtMs: 15_000,
          endedAtMs: 21_000,
          elapsedMs: 6_000,
          lateMs: 5_000,
          mainThreadCpuMs: 200,
          involuntarySwitches: 1_500,
          majorFaults: 0,
        });
      }),
  );

  it.effect(
    "retains in-window suspect spans across fiber delay without stealing next-window spans",
    () =>
      Effect.gen(function* () {
        let now = 10_000;
        const attribution = yield* HeapAttribution.make(makeNoopTracer(), {
          nowMs: () => now,
          heapUsed: () => 64 * 1024 * 1024,
          threadCpuUsage: () => ({ user: 0, system: 0 }),
          resourceUsage: () => ({ involuntaryContextSwitches: 0, majorPageFault: 0 }),
        });

        now = 11_000;
        const inWindow = openSpan(attribution.tracer, "Window1.blocker");
        now = 14_500;
        inWindow.end(0n, Exit.void);

        // Simulate fiber delay past windowEndMs (40000) while Window 2 already records a span.
        now = 45_000;
        const nextWindow = openSpan(attribution.tracer, "Window2.blocker");
        now = 49_000;
        nextWindow.end(0n, Exit.void);
        now = 65_000;

        const firstSuspects = attribution.spanTracker.takeStallSuspects(10_000, 40_000);
        assert.deepStrictEqual(firstSuspects, [
          { name: "Window1.blocker", durationMs: 3_500, state: "ended" },
        ]);

        const secondSuspects = attribution.spanTracker.takeStallSuspects(40_000, 70_000);
        assert.deepStrictEqual(secondSuspects, [
          { name: "Window2.blocker", durationMs: 4_000, state: "ended" },
        ]);
      }),
  );

  it.effect(
    "excludes a 5000 ms span captured by a late ticker waking at 5020 ms from a window starting at 5010 ms",
    () =>
      Effect.gen(function* () {
        // Case 1: Window 1 drains at 5010 ms before the late ticker wakes at 5020 ms.
        let nowDrained = 0;
        const drained = yield* HeapAttribution.make(makeNoopTracer(), {
          nowMs: () => nowDrained,
          heapUsed: () => 64 * 1024 * 1024,
          threadCpuUsage: () => ({ user: 0, system: 0 }),
          resourceUsage: () => ({ involuntaryContextSwitches: 0, majorPageFault: 0 }),
        });

        nowDrained = 1_000;
        yield* drained.sample();
        nowDrained = 1_500;
        const drainedSpan = openSpan(drained.tracer, "Prior.drainedEndedAt5000");
        nowDrained = 5_000;
        drainedSpan.end(0n, Exit.void);

        nowDrained = 5_010;
        assert.deepStrictEqual(drained.spanTracker.takeStallSuspects(0, 5_010), [
          { name: "Prior.drainedEndedAt5000", durationMs: 3_500, state: "ended" },
        ]);

        nowDrained = 5_020;
        yield* drained.sample();
        nowDrained = 10_000;
        assert.deepStrictEqual(drained.spanTracker.takeStallSuspects(5_010, 10_000), []);

        // Case 2: Window resets at 5010 ms without draining, then late ticker wakes at 5020 ms.
        let nowUndrained = 0;
        const undrained = yield* HeapAttribution.make(makeNoopTracer(), {
          nowMs: () => nowUndrained,
          heapUsed: () => 64 * 1024 * 1024,
          threadCpuUsage: () => ({ user: 0, system: 0 }),
          resourceUsage: () => ({ involuntaryContextSwitches: 0, majorPageFault: 0 }),
        });

        nowUndrained = 1_000;
        yield* undrained.sample();
        nowUndrained = 1_500;
        const undrainedSpan = openSpan(undrained.tracer, "Prior.undrainedEndedAt5000");
        nowUndrained = 5_000;
        undrainedSpan.end(0n, Exit.void);
        nowUndrained = 5_020;
        yield* undrained.sample();

        nowUndrained = 10_000;
        assert.deepStrictEqual(undrained.spanTracker.takeStallSuspects(5_010, 10_000), []);

        // Case 3: Active-at-capture span observed at 4900 ms that ended at 5005 ms before the 5010 ms window.
        let nowOpen = 0;
        const openBeforeReset = yield* HeapAttribution.make(makeNoopTracer(), {
          nowMs: () => nowOpen,
          heapUsed: () => 64 * 1024 * 1024,
          threadCpuUsage: () => ({ user: 0, system: 0 }),
          resourceUsage: () => ({ involuntaryContextSwitches: 0, majorPageFault: 0 }),
        });

        nowOpen = 1_000;
        yield* openBeforeReset.sample();
        nowOpen = 1_500;
        const openSpanBeforeReset = openSpan(openBeforeReset.tracer, "Prior.openEndedAt5005");
        nowOpen = 4_900;
        yield* openBeforeReset.sample();
        nowOpen = 5_005;
        openSpanBeforeReset.end(0n, Exit.void);

        nowOpen = 10_000;
        assert.deepStrictEqual(openBeforeReset.spanTracker.takeStallSuspects(5_010, 10_000), []);
      }),
  );
});
