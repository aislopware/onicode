import { describe, expect, it, vi } from "vite-plus/test";

import {
  collectBrowserStallDiagnostics,
  formatProcessCpuSample,
  summarizeTraceEvents,
  type BrowserCdpSession,
  type ProcessInfo,
} from "./frozenBrowserWatchdog";

function createFakeBrowserCdp(input: {
  readonly samples: ReadonlyArray<ReadonlyArray<ProcessInfo>>;
  readonly traceBatches?: ReadonlyArray<ReadonlyArray<Record<string, unknown>>>;
  readonly failStart?: boolean;
  readonly completeTracing?: boolean;
}) {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  let sampleIndex = 0;
  const detach = vi.fn(async () => {});
  const emit = (event: string, payload: unknown) => {
    for (const listener of listeners.get(event) ?? []) listener(payload);
  };
  const cdp: BrowserCdpSession = {
    async send(method) {
      if (method === "SystemInfo.getProcessInfo") {
        const processInfo = input.samples[Math.min(sampleIndex, input.samples.length - 1)] ?? [];
        sampleIndex += 1;
        return { processInfo };
      }
      if (method === "Tracing.start") {
        if (input.failStart) throw new Error("Tracing unavailable");
        return {};
      }
      if (method === "Tracing.end") {
        for (const batch of input.traceBatches ?? []) {
          emit("Tracing.dataCollected", { value: batch });
        }
        if (input.completeTracing !== false) {
          emit("Tracing.tracingComplete", {});
        }
        return {};
      }
      return {};
    },
    on(event, listener) {
      const set = listeners.get(event) ?? new Set();
      set.add(listener);
      listeners.set(event, set);
    },
    off(event, listener) {
      listeners.get(event)?.delete(listener);
    },
    detach,
  };
  return { cdp, detach };
}

describe("frozenBrowserWatchdog diagnostics", () => {
  it("distinguishes a renderer busy in C++ from an idle/waiting renderer via double CPU sampling", async () => {
    const { cdp, detach } = createFakeBrowserCdp({
      samples: [
        [
          { type: "browser", id: 100, cpuTime: 2.0 },
          { type: "renderer", id: 200, cpuTime: 4.1 },
          { type: "renderer", id: 201, cpuTime: 1.5 },
        ],
        [
          { type: "browser", id: 100, cpuTime: 2.02 },
          { type: "renderer", id: 200, cpuTime: 5.05 },
          { type: "renderer", id: 201, cpuTime: 1.5 },
        ],
      ],
      traceBatches: [
        [
          { name: "UpdateLayoutTree", ph: "X", pid: 200, tid: 1, dur: 450_000 },
          { name: "Layout", ph: "B", pid: 200, tid: 1, ts: 1000 },
        ],
      ],
    });

    const lines = await collectBrowserStallDiagnostics(cdp, {
      sampleMs: 1_000,
      wait: async () => {},
    });
    const text = lines.join("\n");
    expect(text).toContain("renderer pid=200 total=5.05s delta=+0.95s (busy)");
    expect(text).toContain("renderer pid=201 total=1.50s delta=+0.00s (idle)");
    expect(text).toContain("UpdateLayoutTree: count=1 total=450.0ms");
    expect(text).toContain("trace unclosed scopes: 200:1 Layout");
    expect(detach).toHaveBeenCalledOnce();
  });

  it("handles tracing unavailability and empty process lists cleanly without hanging", async () => {
    const { cdp, detach } = createFakeBrowserCdp({
      samples: [[], []],
      failStart: true,
    });
    const lines = await collectBrowserStallDiagnostics(cdp, {
      sampleMs: 1_000,
      wait: async () => {},
    });
    const text = lines.join("\n");
    expect(text).toContain("process CPU: no processes reported");
    expect(text).toContain("trace: Tracing.start unavailable or timed out");
    expect(detach).toHaveBeenCalledOnce();
  });

  it("formats process ordering and matched B/E trace pairs accurately", () => {
    const cpuLines = formatProcessCpuSample(
      [{ type: "renderer", id: 10, cpuTime: 1.0 }],
      [{ type: "renderer", id: 10, cpuTime: 1.1 }],
      1_000,
    );
    expect(cpuLines.join("\n")).toContain("delta=+0.10s (active)");

    const traceLines = summarizeTraceEvents(
      [
        { name: "Paint", ph: "B", pid: 10, tid: 1, ts: 10_000 },
        { name: "Paint", ph: "E", pid: 10, tid: 1, ts: 25_000 },
      ],
      2,
      true,
    );
    expect(traceLines.join("\n")).toContain("Paint: count=1 total=15.0ms");
    expect(traceLines.join("\n")).not.toContain("unclosed scopes");
  });
});
