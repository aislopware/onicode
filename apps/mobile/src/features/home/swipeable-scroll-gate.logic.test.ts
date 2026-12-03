import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import { vi } from "vite-plus/test";

import {
  isListScrolling,
  setListScrolling,
  waitUntilScrollIdle,
} from "../../lib/list-scroll-activity";
import { createSwipeableScrollGateController } from "./swipeable-scroll-gate.logic";

function createTestController() {
  let gateEnabled = true;
  const controller = createSwipeableScrollGateController({
    isGateEnabled: () => gateEnabled,
    setGateEnabled: (next) => {
      gateEnabled = next;
    },
    setListScrolling,
  });
  return {
    controller,
    isGateEnabled: () => gateEnabled,
  };
}

describe("createSwipeableScrollGateController", () => {
  it.effect(
    "settles via fallback when onScrollEndDrag is dropped and re-arms if a stationary drag resumes",
    () =>
      Effect.gen(function* () {
        vi.useFakeTimers();
        const { controller, isGateEnabled } = createTestController();
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            controller.dispose();
            vi.useRealTimers();
          }),
        );

        controller.onScrollBeginDrag(0);
        controller.onScroll(20);
        expect(isListScrolling()).toBe(true);
        expect(isGateEnabled()).toBe(false);

        const idle = yield* Ref.make(false);
        const waiter = yield* waitUntilScrollIdle.pipe(
          Effect.andThen(Ref.set(idle, true)),
          Effect.forkChild({ startImmediately: true }),
        );

        // Active scrolling keeps the drag fallback alive.
        vi.advanceTimersByTime(1_000);
        controller.onScroll(40);
        vi.advanceTimersByTime(1_000);
        expect(isListScrolling()).toBe(true);
        expect(isGateEnabled()).toBe(false);
        expect(yield* Ref.get(idle)).toBe(false);

        // Once drag events stop without onScrollEndDrag, the fallback settles cleanly.
        vi.advanceTimersByTime(500);
        expect(isListScrolling()).toBe(false);
        expect(isGateEnabled()).toBe(true);
        yield* Fiber.join(waiter);
        expect(yield* Ref.get(idle)).toBe(true);

        // If the finger was only held stationary and resumes dragging, the gate re-arms until end-drag.
        controller.onScroll(80);
        expect(isListScrolling()).toBe(true);
        expect(isGateEnabled()).toBe(false);

        controller.onScrollEndDrag();
        vi.advanceTimersByTime(160);
        expect(isListScrolling()).toBe(false);
        expect(isGateEnabled()).toBe(true);
      }).pipe(Effect.scoped),
  );

  it("ignores a late momentum end after a new drag catches a fling and keeps normal settle timers", () => {
    vi.useFakeTimers();
    const { controller, isGateEnabled } = createTestController();
    try {
      controller.onScrollBeginDrag(0);
      controller.onScroll(12);
      controller.onScrollEndDrag();
      vi.advanceTimersByTime(159);
      expect(isListScrolling()).toBe(true);
      vi.advanceTimersByTime(1);
      expect(isListScrolling()).toBe(false);
      expect(isGateEnabled()).toBe(true);

      // Catching a fling mid-momentum must not let the previous fling's end unlock the new drag.
      controller.onScrollBeginDrag(100);
      controller.onScroll(120);
      controller.onScrollEndDrag();
      controller.onMomentumScrollBegin();
      controller.onScrollBeginDrag(140);
      controller.onScroll(160);
      controller.onMomentumScrollEnd();
      expect(isListScrolling()).toBe(true);
      expect(isGateEnabled()).toBe(false);

      // Dropped onMomentumScrollEnd settles after 400ms from the last momentum scroll event.
      controller.onScrollEndDrag();
      controller.onMomentumScrollBegin();
      vi.advanceTimersByTime(300);
      controller.onScroll(190);
      vi.advanceTimersByTime(399);
      expect(isListScrolling()).toBe(true);
      vi.advanceTimersByTime(1);
      expect(isListScrolling()).toBe(false);
      expect(isGateEnabled()).toBe(true);
    } finally {
      controller.dispose();
      vi.useRealTimers();
    }
  });
});
