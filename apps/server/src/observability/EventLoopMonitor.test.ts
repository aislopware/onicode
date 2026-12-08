import type * as NodeOS from "node:os";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import * as EventLoopMonitor from "./EventLoopMonitor.ts";

// A 2-CPU container on an 8-CPU host whose load is falling.
vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof NodeOS>()),
  loadavg: () => [12, 9, 6],
  availableParallelism: () => 2,
  cpus: () => Array.from({ length: 8 }, () => ({ model: "test", speed: 1, times: {} })),
}));

// Node reports a stall of S as a gap of up to S + 1 s, the histogram resolution.

describe("EventLoopMonitor", () => {
  it.effect("reads the load the CPU pressure reads: lower average over every host CPU", () =>
    Effect.gen(function* () {
      const readings = yield* Effect.flatten(EventLoopMonitor.makeNodeSampler);
      assert.deepStrictEqual(
        { loadAverage: readings.loadAverage, cpuCount: readings.cpuCount },
        { loadAverage: 9, cpuCount: 8 },
      );
    }).pipe(Effect.scoped),
  );
});
