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

function makeForecastPayload(overrides: Partial<Record<string, unknown>> = {}) {
  return {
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
      sunrise: ["2026-12-15T06:25"],
      sunset: ["2026-12-15T17:17"],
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
});
