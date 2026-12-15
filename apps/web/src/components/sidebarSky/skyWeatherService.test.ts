import { describe, expect, it, vi } from "vite-plus/test";

import { createSidebarSkyWeatherController, searchSidebarSkyLocations } from "./skyWeatherService";

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeArchivePayload(meanC = 24.1) {
  // 365 days spanning meanC - 8 to meanC + 8 so p18 is well-defined.
  const means = Array.from({ length: 365 }, (_, i) => meanC - 8 + (16 * i) / 364);
  return { daily: { temperature_2m_mean: means } };
}

function makeForecastPayload(
  overrides: Partial<Record<string, unknown>> = {},
  options?: { readonly utcOffsetSeconds?: number },
) {
  return {
    utc_offset_seconds: options?.utcOffsetSeconds ?? 25_200,
    current: {
      time: "2026-12-15T16:00",
      interval: 900,
      temperature_2m: 18.0,
      apparent_temperature: 17.5,
      precipitation: 0.02,
      rain: 0.02,
      showers: 0,
      snowfall: 0,
      weather_code: 51,
      cloud_cover: 95,
      wind_speed_10m: 11,
      wind_direction_10m: 45,
      ...overrides,
    },
    hourly: {
      visibility: Array.from({ length: 24 }, () => 8_000),
    },
    daily: {
      time: ["2026-12-15"],
      sunrise: ["2026-12-15T06:25"],
      sunset: ["2026-12-15T17:17"],
      daylight_duration: [39_120],
      temperature_2m_mean: [17.8],
      temperature_2m_min: [16.5],
      temperature_2m_max: [18.6],
    },
  };
}

describe("skyWeatherService", () => {
  it("resolves auto location, fetches forecast + climate archive, and caches baseline", async () => {
    const storage = createMemoryStorage();
    let clock = Date.UTC(2026, 11, 15, 9, 0);
    const urls: string[] = [];

    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const { hostname } = new URL(url);
      urls.push(url);
      if (hostname === "get.geojs.io") {
        return jsonResponse({
          city: "Hanoi",
          country: "Vietnam",
          latitude: "21.0285",
          longitude: "105.8542",
          timezone: "Asia/Bangkok",
        });
      }
      if (hostname === "api.open-meteo.com") {
        return jsonResponse(makeForecastPayload());
      }
      if (hostname === "archive-api.open-meteo.com") {
        return jsonResponse(makeArchivePayload(24.1));
      }
      throw new Error(`Unexpected url ${url}`);
    }) as unknown as typeof fetch;

    const controller = createSidebarSkyWeatherController({
      fetchFn,
      storage,
      now: () => clock,
      systemTimezone: () => "Asia/Ho_Chi_Minh",
      allowNetwork: true,
    });

    await controller.refresh();
    const state = controller.getState();
    expect(state.status).toBe("ready");
    expect(state.location?.label).toBe("Hanoi, Vietnam");
    expect(state.baseline?.measured).toBe(true);
    expect(state.atmosphere?.live).toBe(true);
    expect(state.atmosphere?.condition).toBe("snow-light");
    expect(state.atmosphere?.snowSource).toBe("cold-climate");

    // Outbound Open-Meteo requests round coordinates to 2 decimals, request daylight_duration and ERA5.
    const forecastUrl = new URL(urls.find((u) => u.includes("api.open-meteo.com"))!);
    expect(forecastUrl.searchParams.get("latitude")).toBe("21.03");
    expect(forecastUrl.searchParams.get("longitude")).toBe("105.85");
    expect(forecastUrl.searchParams.get("daily")).toContain("daylight_duration");
    const archiveUrl = new URL(urls.find((u) => u.includes("archive-api.open-meteo.com"))!);
    expect(archiveUrl.searchParams.get("models")).toBe("era5");

    // Second refresh reuses cached location + cached 30-day climate baseline (only forecast is fetched).
    urls.length = 0;
    clock += 25 * 60_000;
    await controller.refresh();
    expect(urls.some((u) => u.includes("api.open-meteo.com"))).toBe(true);
    expect(urls.some((u) => u.includes("archive-api.open-meteo.com"))).toBe(false);
    expect(urls.some((u) => u.includes("get.geojs.io"))).toBe(false);

    controller.dispose();
  });

  it("falls back from GeoJS to ipwho.is and then to timezone table", async () => {
    const storage = createMemoryStorage();
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const { hostname } = new URL(url);
      if (hostname === "get.geojs.io" || hostname === "ipwho.is") {
        return new Response("down", { status: 503 });
      }
      if (hostname === "api.open-meteo.com") {
        return jsonResponse(makeForecastPayload({ temperature_2m: 28, weather_code: 0 }));
      }
      if (hostname === "archive-api.open-meteo.com") {
        return new Response("rate limited", { status: 429 });
      }
      throw new Error(`Unexpected url ${url}`);
    }) as unknown as typeof fetch;

    const controller = createSidebarSkyWeatherController({
      fetchFn,
      storage,
      now: () => Date.UTC(2026, 11, 15, 9, 0),
      systemTimezone: () => "Asia/Tokyo",
      allowNetwork: true,
    });

    await controller.refresh();
    const state = controller.getState();
    expect(state.status).toBe("ready");
    expect(state.location?.label).toBe("Tokyo, Japan");
    // Even when ERA5 archive is 429, latitude fallback baseline keeps weather working cleanly.
    expect(state.baseline?.measured).toBe(false);
    expect(state.atmosphere?.live).toBe(true);

    controller.dispose();
  });

  it("switches cities cleanly and falls back to deterministic sky when disabled", async () => {
    const storage = createMemoryStorage();
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const { hostname } = new URL(url);
      if (hostname === "api.open-meteo.com") {
        return jsonResponse(
          makeForecastPayload({
            weather_code: 65,
            precipitation: 2.5,
            rain: 2.5,
            temperature_2m: 24,
          }),
        );
      }
      if (hostname === "archive-api.open-meteo.com") {
        return jsonResponse(makeArchivePayload(16));
      }
      throw new Error(`Unexpected url ${url}`);
    }) as unknown as typeof fetch;

    const controller = createSidebarSkyWeatherController({
      fetchFn,
      storage,
      now: () => Date.UTC(2026, 11, 15, 9, 0),
      allowNetwork: true,
    });

    controller.configure({
      enabled: true,
      manualLocation: { name: "Tokyo", country: "Japan", latitude: 35.6762, longitude: 139.6503 },
    });
    await controller.refresh();
    expect(controller.getAtmosphere().condition).toBe("rain-heavy");
    expect(controller.getAtmosphere().live).toBe(true);

    controller.configure({ enabled: false, manualLocation: null });
    expect(controller.getState().status).toBe("disabled");
    expect(controller.getAtmosphere().live).toBe(false);

    controller.dispose();
  });

  it("searches cities via Open-Meteo geocoding", async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse({
        results: [
          {
            name: "Hanoi",
            admin1: "Hanoi",
            country: "Vietnam",
            latitude: 21.0245,
            longitude: 105.8412,
            timezone: "Asia/Bangkok",
          },
        ],
      }),
    ) as unknown as typeof fetch;

    const matches = await searchSidebarSkyLocations("Hanoi", { fetchFn });
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({
      name: "Hanoi",
      country: "Vietnam",
      latitude: 21.0245,
      longitude: 105.8412,
    });
    expect(await searchSidebarSkyLocations("H", { fetchFn })).toEqual([]);
  });

  it("does not abort an in-flight refresh or poison climate cooldown when a second subscriber mounts", async () => {
    const storage = createMemoryStorage();
    let archiveCalls = 0;
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const { hostname } = new URL(String(input));
      if (hostname === "get.geojs.io") {
        return jsonResponse({
          city: "Hanoi",
          country: "Vietnam",
          latitude: "21.02",
          longitude: "105.85",
        });
      }
      if (hostname === "api.open-meteo.com") {
        await Promise.resolve();
        return jsonResponse(makeForecastPayload());
      }
      if (hostname === "archive-api.open-meteo.com") {
        archiveCalls += 1;
        await Promise.resolve();
        return jsonResponse(makeArchivePayload(24.1));
      }
      throw new Error(`Unexpected host ${hostname}`);
    }) as unknown as typeof fetch;

    const controller = createSidebarSkyWeatherController({
      fetchFn,
      storage,
      now: () => Date.UTC(2026, 11, 15, 9, 0),
      allowNetwork: true,
    });

    const unsub1 = controller.subscribe(() => {});
    const unsub2 = controller.subscribe(() => {});
    await vi.waitFor(() => {
      expect(controller.getState().status).toBe("ready");
    });
    expect(controller.getState().baseline?.measured).toBe(true);
    expect(archiveCalls).toBe(1);

    unsub1();
    unsub2();
    controller.dispose();
  });

  it("makes zero network requests on opted-out startup and purges cached keys when disabled", async () => {
    const storage = createMemoryStorage();
    storage.setItem("onicode:sidebar-sky-weather:v1", JSON.stringify({ stale: true }));
    storage.setItem("onicode:sidebar-sky-location:v1", JSON.stringify({ stale: true }));
    storage.setItem("onicode:sidebar-sky-climate:v2", JSON.stringify({ stale: true }));
    const fetchFn = vi.fn(async () => {
      throw new Error("Should never fetch when opted out");
    }) as unknown as typeof fetch;

    const controller = createSidebarSkyWeatherController({
      fetchFn,
      storage,
      now: () => Date.UTC(2026, 11, 15, 9, 0),
      allowNetwork: true,
      requireConfigure: true,
    });

    const unsub = controller.subscribe(() => {});
    expect(fetchFn).not.toHaveBeenCalled();

    controller.configure({ enabled: false, manualLocation: null });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(controller.getState().status).toBe("disabled");
    expect(storage.getItem("onicode:sidebar-sky-weather:v1")).toBeNull();
    expect(storage.getItem("onicode:sidebar-sky-location:v1")).toBeNull();
    expect(storage.getItem("onicode:sidebar-sky-climate:v2")).toBeNull();

    unsub();
    controller.dispose();
  });

  it("rejects blank or out-of-range coordinates instead of resolving Null Island (0, 0)", async () => {
    const storage = createMemoryStorage();
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const { hostname } = new URL(String(input));
      if (hostname === "get.geojs.io") {
        return jsonResponse({ city: "", latitude: "", longitude: null });
      }
      if (hostname === "ipwho.is") {
        return jsonResponse({ success: true, city: "Bad", latitude: 95, longitude: "" });
      }
      if (hostname === "api.open-meteo.com") {
        return jsonResponse(makeForecastPayload({}, { utcOffsetSeconds: 32_400 }));
      }
      if (hostname === "archive-api.open-meteo.com") {
        return jsonResponse(makeArchivePayload(16));
      }
      throw new Error(`Unexpected host ${hostname}`);
    }) as unknown as typeof fetch;

    const controller = createSidebarSkyWeatherController({
      fetchFn,
      storage,
      now: () => Date.UTC(2026, 11, 15, 9, 0),
      systemTimezone: () => "Asia/Tokyo",
      allowNetwork: true,
    });

    await controller.refresh();
    expect(controller.getState().location?.label).toBe("Tokyo, Japan");
    expect(controller.getState().location?.latitude).toBeCloseTo(35.6762, 3);
    controller.dispose();
  });

  it("snaps VPN auto-location back to OS timezone fallback or clears mismatched auto solar bounds", async () => {
    // Case 1: OS timezone is in the fallback table (Asia/Ho_Chi_Minh), VPN exits in Europe/Berlin.
    const storage1 = createMemoryStorage();
    const fetchFn1 = vi.fn(async (input: RequestInfo | URL) => {
      const { hostname } = new URL(String(input));
      if (hostname === "get.geojs.io") {
        return jsonResponse({
          city: "Frankfurt",
          country: "Germany",
          latitude: "50.1109",
          longitude: "8.6821",
          timezone: "Europe/Berlin",
        });
      }
      if (hostname === "api.open-meteo.com") {
        return jsonResponse(makeForecastPayload({ temperature_2m: 28, weather_code: 0 }));
      }
      if (hostname === "archive-api.open-meteo.com") {
        return jsonResponse(makeArchivePayload(27.5));
      }
      throw new Error(`Unexpected host ${hostname}`);
    }) as unknown as typeof fetch;

    const controller1 = createSidebarSkyWeatherController({
      fetchFn: fetchFn1,
      storage: storage1,
      now: () => Date.UTC(2026, 11, 15, 9, 0),
      systemTimezone: () => "Asia/Ho_Chi_Minh",
      allowNetwork: true,
    });
    await controller1.refresh();
    expect(controller1.getState().location?.label).toBe("Ho Chi Minh City, Vietnam");
    controller1.dispose();

    // Case 2: OS timezone is not in the fallback table (America/Bogota), VPN exits in Tokyo (+9).
    const storage2 = createMemoryStorage();
    const fetchFn2 = vi.fn(async (input: RequestInfo | URL) => {
      const { hostname } = new URL(String(input));
      if (hostname === "get.geojs.io") {
        return jsonResponse({
          city: "Tokyo",
          country: "Japan",
          latitude: "35.6762",
          longitude: "139.6503",
          timezone: "Asia/Tokyo",
        });
      }
      if (hostname === "api.open-meteo.com") {
        return jsonResponse(makeForecastPayload({}, { utcOffsetSeconds: 32_400 }));
      }
      if (hostname === "archive-api.open-meteo.com") {
        return jsonResponse(makeArchivePayload(16));
      }
      throw new Error(`Unexpected host ${hostname}`);
    }) as unknown as typeof fetch;

    const controller2 = createSidebarSkyWeatherController({
      fetchFn: fetchFn2,
      storage: storage2,
      now: () => Date.UTC(2026, 11, 15, 9, 0),
      systemTimezone: () => "America/Bogota",
      allowNetwork: true,
    });
    await controller2.refresh();
    // Auto snapshot clears mismatched VPN solar bounds so OS wall clock stays coherent.
    expect(controller2.getState().snapshot?.utcOffsetSeconds).toBeNull();
    expect(controller2.getState().snapshot?.sunriseHour).toBeNull();
    controller2.dispose();
  });

  it("publishes forecast immediately before slow ERA5 archive resolves and clears city when changed while disabled", async () => {
    const storage = createMemoryStorage();
    let resolveArchive!: (response: Response) => void;
    const archiveDeferred = new Promise<Response>((resolve) => {
      resolveArchive = resolve;
    });
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const { hostname } = new URL(String(input));
      if (hostname === "api.open-meteo.com") {
        return jsonResponse(makeForecastPayload({ temperature_2m: 17.5, weather_code: 3 }));
      }
      if (hostname === "archive-api.open-meteo.com") {
        return archiveDeferred;
      }
      throw new Error(`Unexpected host ${hostname}`);
    }) as unknown as typeof fetch;

    const controller = createSidebarSkyWeatherController({
      fetchFn,
      storage,
      now: () => Date.UTC(2026, 11, 15, 9, 0),
      allowNetwork: true,
    });

    controller.configure({
      enabled: true,
      manualLocation: { name: "Hanoi", country: "Vietnam", latitude: 21.03, longitude: 105.85 },
    });
    const refreshPromise = controller.refresh();

    // Forecast publishes before ERA5 archive resolves.
    await vi.waitFor(() => {
      expect(controller.getState().status).toBe("ready");
    });
    expect(controller.getState().baseline?.measured).toBe(false);

    // Once ERA5 resolves, measured regional baseline upgrades seamlessly.
    resolveArchive(jsonResponse(makeArchivePayload(24.1)));
    await refreshPromise;
    expect(controller.getState().baseline?.measured).toBe(true);
    expect(controller.getState().atmosphere?.snowSource).toBe("cold-climate");

    // Disable, change city while disabled, then re-enable: previous city must never return.
    controller.configure({
      enabled: false,
      manualLocation: { name: "Hanoi", country: "Vietnam", latitude: 21.03, longitude: 105.85 },
    });
    controller.configure({
      enabled: false,
      manualLocation: { name: "Tokyo", country: "Japan", latitude: 35.68, longitude: 139.65 },
    });
    expect(controller.getState().snapshot).toBeNull();
    controller.configure({
      enabled: true,
      manualLocation: { name: "Tokyo", country: "Japan", latitude: 35.68, longitude: 139.65 },
    });
    expect(controller.getState().location?.label).toBe("Tokyo, Japan");
    expect(controller.getState().snapshot).toBeNull();

    controller.dispose();
  });

  it("respects error backoff across visibilitychange and does not stampede when offline", async () => {
    const storage = createMemoryStorage();
    let clock = Date.UTC(2026, 11, 15, 9, 0);
    let forecastCalls = 0;
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const { hostname } = new URL(String(input));
      if (hostname === "api.open-meteo.com") {
        forecastCalls += 1;
        return new Response("down", { status: 503 });
      }
      if (hostname === "archive-api.open-meteo.com") {
        return new Response("down", { status: 503 });
      }
      throw new Error(`Unexpected host ${hostname}`);
    }) as unknown as typeof fetch;

    const listeners = new Map<string, Set<EventListener>>();
    const origDoc = globalThis.document;
    const origWin = globalThis.window;
    const fakeDoc = {
      hidden: false,
      addEventListener: (type: string, fn: EventListener) => {
        const set = listeners.get(type) ?? new Set();
        set.add(fn);
        listeners.set(type, set);
      },
      removeEventListener: (type: string, fn: EventListener) => {
        listeners.get(type)?.delete(fn);
      },
    };
    const fakeWin = {
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    Object.defineProperty(globalThis, "document", { value: fakeDoc, configurable: true });
    Object.defineProperty(globalThis, "window", { value: fakeWin, configurable: true });
    using _restore = {
      [Symbol.dispose]: () => {
        Object.defineProperty(globalThis, "document", { value: origDoc, configurable: true });
        Object.defineProperty(globalThis, "window", { value: origWin, configurable: true });
      },
    };

    const controller = createSidebarSkyWeatherController({
      fetchFn,
      storage,
      now: () => clock,
      allowNetwork: true,
    });
    controller.configure({
      enabled: true,
      manualLocation: { name: "Hanoi", country: "Vietnam", latitude: 21.03, longitude: 105.85 },
    });
    const unsub = controller.subscribe(() => {});
    await vi.waitFor(() => {
      expect(controller.getState().status).toBe("error");
    });
    expect(forecastCalls).toBe(1);

    // Returning to window 30 seconds later (within 2-min backoff) must NOT retry.
    clock += 30_000;
    for (const fn of listeners.get("visibilitychange") ?? []) fn(new Event("visibilitychange"));
    await Promise.resolve();
    expect(forecastCalls).toBe(1);

    // Once backoff elapses (>2 min), visibilitychange retries.
    clock += 120_000;
    for (const fn of listeners.get("visibilitychange") ?? []) fn(new Event("visibilitychange"));
    await vi.waitFor(() => {
      expect(forecastCalls).toBe(2);
    });

    unsub();
    controller.dispose();
  });

  it("clears scheduled periodic refresh during manual forceLocation refresh and expires stale state via expiryTimer between retries", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.UTC(2026, 11, 15, 9, 0));
      const storage = createMemoryStorage();
      let geoCalls = 0;
      let forecastCalls = 0;
      let failForecast = false;
      let resolveSecondGeo!: (response: Response) => void;

      const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
        const { hostname } = new URL(String(input));
        if (hostname === "get.geojs.io") {
          geoCalls += 1;
          if (geoCalls === 1) {
            return jsonResponse({
              city: "Hanoi",
              country: "Vietnam",
              latitude: "21.03",
              longitude: "105.85",
              timezone: "Asia/Bangkok",
            });
          }
          return await new Promise<Response>((resolve) => {
            resolveSecondGeo = resolve;
          });
        }
        if (hostname === "api.open-meteo.com") {
          forecastCalls += 1;
          if (failForecast) return new Response("offline", { status: 503 });
          return jsonResponse(makeForecastPayload());
        }
        if (hostname === "archive-api.open-meteo.com") {
          return jsonResponse(makeArchivePayload(24.1));
        }
        throw new Error(`Unexpected host ${hostname}`);
      }) as unknown as typeof fetch;

      const controller = createSidebarSkyWeatherController({
        fetchFn,
        storage,
        systemTimezone: () => "Asia/Ho_Chi_Minh",
        allowNetwork: true,
      });

      const listener = vi.fn();
      const unsub = controller.subscribe(listener);
      await vi.waitFor(() => {
        expect(controller.getState().status).toBe("ready");
      });
      expect(geoCalls).toBe(1);

      // Start manual forceLocation refresh 1s before the 20-min periodic timer would fire.
      await vi.advanceTimersByTimeAsync(19 * 60_000 + 59_000);
      const manualRefresh = controller.refresh({ forceLocation: true });
      // Advance past the old 20-min deadline: timer must have been cleared, not aborting manual refresh.
      await vi.advanceTimersByTimeAsync(2_000);
      resolveSecondGeo(
        jsonResponse({
          city: "Da Nang",
          country: "Vietnam",
          latitude: "16.05",
          longitude: "108.20",
          timezone: "Asia/Bangkok",
        }),
      );
      await manualRefresh;
      expect(controller.getState().location?.label).toBe("Da Nang, Vietnam");

      // Go offline and advance through backoff retries up to 1h 45m (last retry at 1h42m, next at 2h12m).
      failForecast = true;
      await vi.advanceTimersByTimeAsync(105 * 60_000);
      expect(controller.getState().status).toBe("ready");
      expect(controller.getState().snapshot).not.toBeNull();

      // Advance across the exact 2h stale cutoff (15m remaining) BEFORE the 2h12m retry fires.
      const callsBeforeExpiry = forecastCalls;
      listener.mockClear();
      await vi.advanceTimersByTimeAsync(15 * 60_000 + 10);
      expect(forecastCalls).toBe(callsBeforeExpiry);
      expect(controller.getState().snapshot).toBeNull();
      expect(controller.getState().status).toBe("error");
      expect(listener).toHaveBeenCalled();

      unsub();
      controller.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
