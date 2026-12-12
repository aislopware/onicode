// oxlint-disable effecttsgo/global-timers -- tests DOM twoFrames() under Vitest fake timers.
import { describe, expect, it, vi } from "vite-plus/test";

import { assertSingleExpression, buildBundle } from "../scripts/bundle.ts";
import { locatorBundle } from "./bundle.generated.ts";
import { readAll } from "./dom/observe.ts";
import { twoFrames } from "./dom/probe.ts";
import type { PageWindow } from "./dom/view.ts";

const makeWindow = (
  visibilityState: DocumentVisibilityState,
  hooks: {
    readonly setTimeout: (cb: () => void, ms?: number) => number;
    readonly clearTimeout: (id: number) => void;
    readonly requestAnimationFrame: (cb: FrameRequestCallback) => number;
    readonly cancelAnimationFrame: (id: number) => void;
  },
): PageWindow =>
  ({
    document: { visibilityState },
    setTimeout: hooks.setTimeout,
    clearTimeout: hooks.clearTimeout,
    requestAnimationFrame: hooks.requestAnimationFrame,
    cancelAnimationFrame: hooks.cancelAnimationFrame,
  }) as unknown as PageWindow;

describe("locator bundle", () => {
  it("matches a fresh build of the page matcher; run `vp run locator:bundle` when it does not", () => {
    const fresh = buildBundle();
    expect(locatorBundle.sha256).toBe(fresh.sha256);
    expect(locatorBundle.source).toBe(fresh.source);
  });

  it("is one expression, as obu's matcher.load requires", () => {
    expect(() => assertSingleExpression(locatorBundle.source)).not.toThrow();
    expect(() => assertSingleExpression(`${locatorBundle.source};globalThis.x = 1`)).toThrow();
  });
});

describe("twoFrames", () => {
  it("waits two sequential 16ms timers on hidden tabs instead of 0ms ticks", async () => {
    vi.useFakeTimers();
    try {
      const delays: Array<number | undefined> = [];
      let rafCalls = 0;
      const win = makeWindow("hidden", {
        setTimeout: (cb, ms) => {
          delays.push(ms);
          return globalThis.setTimeout(cb, ms) as unknown as number;
        },
        clearTimeout: (id) => {
          globalThis.clearTimeout(id as unknown as ReturnType<typeof globalThis.setTimeout>);
        },
        requestAnimationFrame: () => {
          rafCalls++;
          return rafCalls;
        },
        cancelAnimationFrame: () => {},
      });
      let resolved = false;
      const pending = twoFrames(win).then(() => {
        resolved = true;
      });
      expect(delays).toEqual([16]);
      expect(rafCalls).toBe(0);
      await vi.advanceTimersByTimeAsync(15);
      expect(resolved).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(resolved).toBe(false);
      expect(delays).toEqual([16, 16]);
      await vi.advanceTimersByTimeAsync(15);
      expect(resolved).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(resolved).toBe(true);
      expect(rafCalls).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses two animation frames on visible tabs and falls back if rAF stalls", async () => {
    vi.useFakeTimers();
    try {
      const rafCallbacks: Array<FrameRequestCallback> = [];
      const cleared: Array<number> = [];
      const cancelled: Array<number> = [];
      const makeVisible = () =>
        makeWindow("visible", {
          setTimeout: (cb, ms) => globalThis.setTimeout(cb, ms) as unknown as number,
          clearTimeout: (id) => {
            cleared.push(id);
            globalThis.clearTimeout(id as unknown as ReturnType<typeof globalThis.setTimeout>);
          },
          requestAnimationFrame: (cb) => {
            rafCallbacks.push(cb);
            return rafCallbacks.length;
          },
          cancelAnimationFrame: (id) => {
            cancelled.push(id);
          },
        });

      let normalResolved = false;
      const normal = twoFrames(makeVisible()).then(() => {
        normalResolved = true;
      });
      expect(rafCallbacks).toHaveLength(1);
      rafCallbacks[0]?.(16);
      await Promise.resolve();
      expect(normalResolved).toBe(false);
      expect(rafCallbacks).toHaveLength(2);
      rafCallbacks[1]?.(32);
      await normal;
      expect(normalResolved).toBe(true);
      expect(cleared).toHaveLength(1);

      let stalledResolved = false;
      const stalled = twoFrames(makeVisible()).then(() => {
        stalledResolved = true;
      });
      await vi.advanceTimersByTimeAsync(99);
      expect(stalledResolved).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await stalled;
      expect(stalledResolved).toBe(true);
      expect(cancelled).toEqual([3]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("readAll", () => {
  it("returns all matched textContents beyond MAX_OBSERVED_NODES (50) without truncation", () => {
    const items = Array.from({ length: 65 }, (_, index) => ({
      textContent: `item-${index}`,
      shadowRoot: null,
    }));
    const fakeDocument = {
      nodeType: 9,
      documentElement: undefined,
      querySelectorAll: (selector: string) => (selector === "li" ? items : []),
    } as unknown as Document;

    const result = readAll(fakeDocument, {
      expr: { steps: [{ k: "css", selector: "li" }] },
      what: "textContent",
    });

    expect("values" in result).toBe(true);
    if ("values" in result) {
      expect(result.values).toHaveLength(65);
      expect(result.values[0]).toBe("item-0");
      expect(result.values[49]).toBe("item-49");
      expect(result.values[50]).toBe("item-50");
      expect(result.values[64]).toBe("item-64");
    }
  });

  it("reports BAD_LOCATOR on invalid expressions", () => {
    const fakeDocument = {
      nodeType: 9,
      documentElement: undefined,
      querySelectorAll: () => [],
    } as unknown as Document;

    const result = readAll(fakeDocument, {
      expr: { steps: [] },
      what: "textContent",
    });

    expect("error" in result).toBe(true);
    if ("error" in result) {
      expect(result.error.code).toBe("BAD_LOCATOR");
    }
  });
});
