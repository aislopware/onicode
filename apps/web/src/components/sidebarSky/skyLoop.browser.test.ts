import { describe, expect, it, vi } from "vite-plus/test";

import { fakeTimers } from "../../../test/render";
import { runSky, type SkyAtmosphereSource } from "./skyLoop";
import type { SkyAtmosphere } from "./skyWeatherModel";

function makeAtmosphere(overrides: Partial<SkyAtmosphere> = {}): SkyAtmosphere {
  return {
    condition: "clear",
    live: true,
    seed: 20_400,
    cloudCover: 0.1,
    cloudDarkness: 0,
    fog: 0,
    rain: 0,
    snow: 0,
    snowSource: "none",
    thunder: false,
    chill: 0,
    gloom: 0,
    wind: 1.2,
    windSpeedKmh: 10,
    utcOffsetSeconds: 0,
    sunriseHour: 6,
    sunsetHour: 18.5,
    polarMode: null,
    ...overrides,
  };
}

function createHarness(initial: SkyAtmosphere) {
  let current = initial;
  const listeners = new Set<() => void>();
  const source: SkyAtmosphereSource = {
    getAtmosphere: () => current,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  const host = document.createElement("div");
  host.style.width = "260px";
  host.style.height = "104px";
  const canvas = document.createElement("canvas");
  canvas.style.width = "260px";
  canvas.style.height = "104px";
  canvas.style.display = "block";
  host.append(canvas);
  document.body.append(host);

  let stop: (() => void) | null = null;
  return {
    host,
    canvas,
    start() {
      stop = runSky(canvas, host, source);
    },
    emit(next: SkyAtmosphere) {
      current = next;
      for (const listener of listeners) listener();
    },
    [Symbol.dispose]() {
      stop?.();
      host.remove();
    },
  };
}

describe("skyLoop", () => {
  it("uses the city's utcOffsetSeconds clock for sun/moon control colors regardless of OS timezone", () => {
    using _timers = fakeTimers();
    // 18:00 UTC -> 03:00 AM in Tokyo (+9h, moon) vs 14:00 PM in New York (-4h, sun).
    vi.setSystemTime(Date.UTC(2026, 5, 10, 18, 0, 0));

    const tokyo = makeAtmosphere({ utcOffsetSeconds: 9 * 3600, sunriseHour: 4.5, sunsetHour: 19 });
    using harness = createHarness(tokyo);
    harness.start();
    // Trigger initial synchronous paint (ResizeObserver delivers asynchronously in real browsers).
    harness.emit(tokyo);
    expect(harness.host.style.getPropertyValue("--sky-body")).toBe("oklch(0.95 0.03 95 / 1)");

    harness.emit(
      makeAtmosphere({ utcOffsetSeconds: -4 * 3600, sunriseHour: 5.5, sunsetHour: 20.5 }),
    );
    expect(harness.host.style.getPropertyValue("--sky-body")).toBe("oklch(0.93 0.11 80 / 1)");
  });

  it("caps sustained focused precipitation frame rates, skips behindBody under heavy cover, and pauses on blur", () => {
    using _timers = fakeTimers();
    vi.setSystemTime(Date.UTC(2026, 11, 15, 12, 0, 0));
    using _hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(true);

    const delays: number[] = [];
    const origSetTimeout = window.setTimeout.bind(window);
    using _setTimeout = vi.spyOn(window, "setTimeout").mockImplementation(((
      handler: TimerHandler,
      timeout?: number,
      ...args: unknown[]
    ) => {
      delays.push(timeout ?? 0);
      return origSetTimeout(handler, timeout, ...args);
    }) as typeof window.setTimeout);

    using getImageDataSpy = vi.spyOn(CanvasRenderingContext2D.prototype, "getImageData");
    using createPatternSpy = vi.spyOn(CanvasRenderingContext2D.prototype, "createPattern");

    const heavyRain = makeAtmosphere({
      condition: "rain-heavy",
      cloudCover: 1,
      cloudDarkness: 0.88,
      rain: 0.9,
      gloom: 0.88,
    });
    using harness = createHarness(heavyRain);
    harness.start();
    harness.emit(heavyRain);

    // Heavy overcast/rain hides the sun/moon, so behindBody pattern is skipped completely.
    expect(createPatternSpy).not.toHaveBeenCalled();
    const imageReadsAfterFirstPaint = getImageDataSpy.mock.calls.length;
    expect(imageReadsAfterFirstPaint).toBe(1);

    // Sustained heavy rain is capped at <= 12 fps (>= 83ms between frames).
    const rainDelay = delays.at(-1) ?? 0;
    expect(rainDelay).toBeGreaterThanOrEqual(1000 / 12 - 1);

    // Unchanged weather status notification must NOT rebuild backdrop or call getImageData again.
    harness.emit({ ...heavyRain });
    expect(getImageDataSpy.mock.calls.length).toBe(imageReadsAfterFirstPaint);

    // Sustained snow is capped at <= 8 fps (>= 125ms between frames).
    delays.length = 0;
    harness.emit(
      makeAtmosphere({
        condition: "snow-light",
        cloudCover: 0.85,
        cloudDarkness: 0.35,
        snow: 0.45,
        snowSource: "cold-climate",
        chill: 0.5,
        gloom: 0.45,
      }),
    );
    const snowDelay = delays.at(-1) ?? 0;
    expect(snowDelay).toBeGreaterThanOrEqual(1000 / 8 - 1);

    // Unfocusing the window drops immediately to once-a-minute static cadence.
    delays.length = 0;
    window.dispatchEvent(new Event("blur"));
    const blurDelay = delays.at(-1) ?? 0;
    expect(blurDelay).toBeGreaterThanOrEqual(59_000);
  });
});
