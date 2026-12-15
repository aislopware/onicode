import type { SidebarSkyWeatherLocation } from "@onicode/contracts/settings";
import { useSyncExternalStore } from "react";

import {
  climateGridKey,
  deriveSkyAtmosphere,
  estimateClimateBaselineForLatitude,
  fallbackLocationForTimezone,
  fallbackSkyAtmosphere,
  parseOpenMeteoArchive,
  parseOpenMeteoForecast,
  type LiveWeatherSnapshot,
  type RegionalClimateBaseline,
  type SkyAtmosphere,
  type SkyLocation,
} from "./skyWeatherModel";

const WEATHER_CACHE_KEY = "onicode:sidebar-sky-weather:v1";
const LOCATION_CACHE_KEY = "onicode:sidebar-sky-location:v1";
const CLIMATE_CACHE_KEY = "onicode:sidebar-sky-climate:v1";

const WEATHER_REFRESH_MS = 20 * 60_000; // 20 min (Open-Meteo updates current every 15 min)
const WEATHER_STALE_MAX_MS = 2 * 60 * 60_000; // Keep showing cached weather up to 2h offline
const AUTO_LOCATION_TTL_MS = 6 * 60 * 60_000; // Refresh IP location every 6h or on timezone change
const CLIMATE_BASELINE_TTL_MS = 30 * 24 * 60 * 60_000; // 30 days per 0.25° grid cell
const CLIMATE_CACHE_MAX_ENTRIES = 8;
const FETCH_TIMEOUT_MS = 8_000;
const ERROR_BACKOFF_STEPS_MS = [2 * 60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000] as const;

export type SkyWeatherFetchStatus = "disabled" | "idle" | "loading" | "ready" | "error";

export interface SidebarSkyWeatherState {
  readonly enabled: boolean;
  readonly status: SkyWeatherFetchStatus;
  readonly location: SkyLocation | null;
  readonly snapshot: LiveWeatherSnapshot | null;
  readonly baseline: RegionalClimateBaseline | null;
  readonly atmosphere: SkyAtmosphere | null;
  readonly updatedAt: number | null;
}

export interface SidebarSkyLocationSearchResult {
  readonly name: string;
  readonly admin1?: string | undefined;
  readonly country?: string | undefined;
  readonly latitude: number;
  readonly longitude: number;
  readonly timezone?: string | undefined;
}

export interface SidebarSkyWeatherConfig {
  readonly enabled: boolean;
  readonly manualLocation: SidebarSkyWeatherLocation | null;
}

interface CachedAutoLocation {
  readonly location: SkyLocation;
  readonly fetchedAt: number;
  readonly systemTimezone: string;
}

interface WeatherStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

interface WeatherControllerDeps {
  readonly fetchFn?: typeof fetch;
  readonly storage?: WeatherStorage | null;
  readonly now?: () => number;
  readonly systemTimezone?: () => string;
  readonly allowNetwork?: boolean;
}

function defaultStorage(): WeatherStorage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

function defaultSystemTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "";
  } catch {
    return "";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatLocationLabel(name: string, country?: string): string {
  const trimmedName = name.trim();
  const trimmedCountry = country?.trim();
  if (!trimmedCountry || trimmedName.toLowerCase() === trimmedCountry.toLowerCase()) {
    return trimmedName;
  }
  return `${trimmedName}, ${trimmedCountry}`;
}

function toManualSkyLocation(location: SidebarSkyWeatherLocation): SkyLocation {
  return {
    latitude: location.latitude,
    longitude: location.longitude,
    label: formatLocationLabel(location.name, location.country),
    timezone: location.timezone,
    source: "manual",
  };
}

function sameLocationArea(a: SkyLocation, b: SkyLocation): boolean {
  return (
    a.source === b.source &&
    Math.abs(a.latitude - b.latitude) < 0.05 &&
    Math.abs(a.longitude - b.longitude) < 0.05
  );
}

function formatIsoDate(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function archiveDateRange(nowMs: number): { readonly start: string; readonly end: string } {
  // End 7 days ago to stay clear of ERA5 reanalysis publication lag (~5 days).
  const endDate = new Date(nowMs - 7 * 86_400_000);
  const startDate = new Date(
    Date.UTC(endDate.getUTCFullYear() - 3, endDate.getUTCMonth(), endDate.getUTCDate()),
  );
  return { start: formatIsoDate(startDate), end: formatIsoDate(endDate) };
}

function readJson<T>(storage: WeatherStorage | null, key: string): T | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function writeJson(storage: WeatherStorage | null, key: string, value: unknown): void {
  if (!storage) return;
  try {
    storage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore quota/storage errors — live weather still works in memory.
  }
}

function isValidLocation(value: unknown): value is SkyLocation {
  return (
    isRecord(value) &&
    typeof value.latitude === "number" &&
    Number.isFinite(value.latitude) &&
    typeof value.longitude === "number" &&
    Number.isFinite(value.longitude) &&
    typeof value.label === "string" &&
    value.label.length > 0 &&
    (value.source === "auto" || value.source === "manual")
  );
}

function isValidBaseline(value: unknown): value is RegionalClimateBaseline {
  return (
    isRecord(value) &&
    typeof value.gridKey === "string" &&
    typeof value.annualMeanC === "number" &&
    Number.isFinite(value.annualMeanC) &&
    typeof value.annualStdDevC === "number" &&
    Number.isFinite(value.annualStdDevC) &&
    typeof value.coldP05C === "number" &&
    Number.isFinite(value.coldP05C) &&
    typeof value.coldP18C === "number" &&
    Number.isFinite(value.coldP18C) &&
    typeof value.fetchedAt === "number" &&
    typeof value.measured === "boolean"
  );
}

function isValidSnapshot(value: unknown): value is LiveWeatherSnapshot {
  return (
    isRecord(value) &&
    typeof value.fetchedAt === "number" &&
    isValidLocation(value.location) &&
    typeof value.temperatureC === "number" &&
    Number.isFinite(value.temperatureC) &&
    typeof value.apparentTemperatureC === "number" &&
    Number.isFinite(value.apparentTemperatureC) &&
    typeof value.dailyMeanC === "number" &&
    Number.isFinite(value.dailyMeanC) &&
    typeof value.weatherCode === "number" &&
    Number.isFinite(value.weatherCode) &&
    typeof value.cloudCover === "number" &&
    Number.isFinite(value.cloudCover) &&
    typeof value.precipitationMmPerHour === "number" &&
    Number.isFinite(value.precipitationMmPerHour) &&
    typeof value.rainMmPerHour === "number" &&
    Number.isFinite(value.rainMmPerHour) &&
    typeof value.snowfallCmPerHour === "number" &&
    Number.isFinite(value.snowfallCmPerHour) &&
    typeof value.windSpeedKmh === "number" &&
    Number.isFinite(value.windSpeedKmh) &&
    typeof value.windDirectionDeg === "number" &&
    Number.isFinite(value.windDirectionDeg)
  );
}

async function fetchJsonWithTimeout(
  fetchFn: typeof fetch,
  url: string,
  signal?: AbortSignal,
): Promise<unknown> {
  const timeoutSignal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const response = await fetchFn(url, { signal: combinedSignal });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} for ${url}`);
  }
  return await response.json();
}

async function detectAutoLocation(
  fetchFn: typeof fetch,
  systemTimezone: string,
  signal?: AbortSignal,
): Promise<SkyLocation | null> {
  // Primary: GeoJS (free, open, CORS *, no key).
  try {
    const raw = await fetchJsonWithTimeout(fetchFn, "https://get.geojs.io/v1/ip/geo.json", signal);
    if (isRecord(raw)) {
      const lat = Number(raw.latitude);
      const lon = Number(raw.longitude);
      if (Number.isFinite(lat) && Number.isFinite(lon)) {
        const city = typeof raw.city === "string" && raw.city.trim() ? raw.city.trim() : "";
        const region = typeof raw.region === "string" && raw.region.trim() ? raw.region.trim() : "";
        const country =
          typeof raw.country === "string" && raw.country.trim() ? raw.country.trim() : undefined;
        const name = city || region || country || "Local area";
        return {
          latitude: lat,
          longitude: lon,
          label: formatLocationLabel(name, country),
          timezone: typeof raw.timezone === "string" ? raw.timezone : undefined,
          source: "auto",
        };
      }
    }
  } catch {
    if (signal?.aborted) return null;
  }

  // Secondary: ipwho.is (free, CORS *, no key).
  try {
    const raw = await fetchJsonWithTimeout(fetchFn, "https://ipwho.is/", signal);
    if (isRecord(raw) && raw.success !== false) {
      const lat = Number(raw.latitude);
      const lon = Number(raw.longitude);
      if (Number.isFinite(lat) && Number.isFinite(lon)) {
        const city = typeof raw.city === "string" && raw.city.trim() ? raw.city.trim() : "";
        const region = typeof raw.region === "string" && raw.region.trim() ? raw.region.trim() : "";
        const country =
          typeof raw.country === "string" && raw.country.trim() ? raw.country.trim() : undefined;
        const tz =
          isRecord(raw.timezone) && typeof raw.timezone.id === "string"
            ? raw.timezone.id
            : undefined;
        const name = city || region || country || "Local area";
        return {
          latitude: lat,
          longitude: lon,
          label: formatLocationLabel(name, country),
          timezone: tz,
          source: "auto",
        };
      }
    }
  } catch {
    if (signal?.aborted) return null;
  }

  // Last-resort fallback: derive representative city from the OS IANA timezone.
  return fallbackLocationForTimezone(systemTimezone);
}

export async function searchSidebarSkyLocations(
  query: string,
  options?: { readonly signal?: AbortSignal; readonly fetchFn?: typeof fetch },
): Promise<readonly SidebarSkyLocationSearchResult[]> {
  const trimmed = query.trim();
  if (trimmed.length < 2) return [];
  const fetchFn = options?.fetchFn ?? globalThis.fetch;
  const params = new URLSearchParams({
    name: trimmed,
    count: "6",
    language: "en",
    format: "json",
  });
  const payload = await fetchJsonWithTimeout(
    fetchFn,
    `https://geocoding-api.open-meteo.com/v1/search?${params.toString()}`,
    options?.signal,
  );
  if (!isRecord(payload) || !Array.isArray(payload.results)) return [];
  const results: SidebarSkyLocationSearchResult[] = [];
  for (const item of payload.results) {
    if (!isRecord(item)) continue;
    const name = typeof item.name === "string" ? item.name.trim() : "";
    const latitude = typeof item.latitude === "number" ? item.latitude : Number.NaN;
    const longitude = typeof item.longitude === "number" ? item.longitude : Number.NaN;
    if (!name || !Number.isFinite(latitude) || !Number.isFinite(longitude)) continue;
    results.push({
      name,
      admin1:
        typeof item.admin1 === "string" && item.admin1.trim() ? item.admin1.trim() : undefined,
      country:
        typeof item.country === "string" && item.country.trim() ? item.country.trim() : undefined,
      latitude,
      longitude,
      timezone:
        typeof item.timezone === "string" && item.timezone.trim()
          ? item.timezone.trim()
          : undefined,
    });
  }
  return results;
}

export interface SidebarSkyWeatherController {
  readonly getState: () => SidebarSkyWeatherState;
  readonly getAtmosphere: (now?: Date) => SkyAtmosphere;
  readonly subscribe: (listener: () => void) => () => void;
  readonly configure: (config: SidebarSkyWeatherConfig) => void;
  readonly refresh: (options?: { readonly forceLocation?: boolean }) => Promise<void>;
  readonly dispose: () => void;
}

export function createSidebarSkyWeatherController(
  deps: WeatherControllerDeps = {},
): SidebarSkyWeatherController {
  const fetchFn = deps.fetchFn ?? globalThis.fetch;
  const storage = deps.storage !== undefined ? deps.storage : defaultStorage();
  const now = deps.now ?? (() => Date.now());
  const systemTimezone = deps.systemTimezone ?? defaultSystemTimezone;
  const allowNetwork = deps.allowNetwork ?? import.meta.env.MODE !== "test";

  const listeners = new Set<() => void>();
  let config: SidebarSkyWeatherConfig = { enabled: true, manualLocation: null };
  let state: SidebarSkyWeatherState = {
    enabled: true,
    status: "idle",
    location: null,
    snapshot: null,
    baseline: null,
    atmosphere: null,
    updatedAt: null,
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let activeAbort: AbortController | null = null;
  let inFlight = false;
  let consecutiveErrors = 0;
  let lastClimateAttemptMs = 0;
  let windowListenersAttached = false;
  let hydrated = false;

  const notify = () => {
    for (const listener of listeners) listener();
  };

  const setState = (next: SidebarSkyWeatherState) => {
    state = next;
    notify();
  };

  const readClimateCache = (): Record<string, RegionalClimateBaseline> => {
    const raw = readJson<unknown>(storage, CLIMATE_CACHE_KEY);
    if (!isRecord(raw)) return {};
    const out: Record<string, RegionalClimateBaseline> = {};
    for (const [key, entry] of Object.entries(raw)) {
      if (isValidBaseline(entry)) out[key] = entry;
    }
    return out;
  };

  const getCachedClimate = (gridKey: string): RegionalClimateBaseline | null => {
    const entry = readClimateCache()[gridKey];
    if (!entry) return null;
    if (now() - entry.fetchedAt > CLIMATE_BASELINE_TTL_MS) return null;
    return entry;
  };

  const saveCachedClimate = (baseline: RegionalClimateBaseline) => {
    const cache = readClimateCache();
    cache[baseline.gridKey] = baseline;
    const entries = Object.entries(cache)
      .toSorted((a, b) => b[1].fetchedAt - a[1].fetchedAt)
      .slice(0, CLIMATE_CACHE_MAX_ENTRIES);
    writeJson(storage, CLIMATE_CACHE_KEY, Object.fromEntries(entries));
  };

  const readCachedAutoLocation = (): SkyLocation | null => {
    const cached = readJson<unknown>(storage, LOCATION_CACHE_KEY);
    if (!isRecord(cached) || !isValidLocation(cached.location)) return null;
    if (typeof cached.fetchedAt !== "number") return null;
    if (now() - cached.fetchedAt > AUTO_LOCATION_TTL_MS) return null;
    const currentTz = systemTimezone();
    if (
      typeof cached.systemTimezone === "string" &&
      cached.systemTimezone &&
      currentTz &&
      cached.systemTimezone !== currentTz
    ) {
      return null;
    }
    return cached.location;
  };

  const saveCachedAutoLocation = (location: SkyLocation) => {
    const entry: CachedAutoLocation = {
      location,
      fetchedAt: now(),
      systemTimezone: systemTimezone(),
    };
    writeJson(storage, LOCATION_CACHE_KEY, entry);
  };

  const hydrateFromStorage = () => {
    if (hydrated) return;
    hydrated = true;
    const targetManual = config.manualLocation ? toManualSkyLocation(config.manualLocation) : null;
    const cachedSnapshot = readJson<unknown>(storage, WEATHER_CACHE_KEY);
    if (!isValidSnapshot(cachedSnapshot)) return;
    const age = now() - cachedSnapshot.fetchedAt;
    if (age < 0 || age > WEATHER_STALE_MAX_MS) return;
    if (targetManual && !sameLocationArea(cachedSnapshot.location, targetManual)) return;
    if (!targetManual && cachedSnapshot.location.source !== "auto") return;
    const gridKey = climateGridKey(
      cachedSnapshot.location.latitude,
      cachedSnapshot.location.longitude,
    );
    const baseline =
      getCachedClimate(gridKey) ??
      estimateClimateBaselineForLatitude(
        cachedSnapshot.location.latitude,
        cachedSnapshot.location.longitude,
        now(),
      );
    const atmosphere = deriveSkyAtmosphere(cachedSnapshot, baseline, new Date(now()));
    state = {
      enabled: config.enabled,
      status: config.enabled ? "ready" : "disabled",
      location: cachedSnapshot.location,
      snapshot: cachedSnapshot,
      baseline,
      atmosphere: config.enabled ? atmosphere : null,
      updatedAt: cachedSnapshot.fetchedAt,
    };
  };

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const scheduleNext = (delayMs: number) => {
    clearTimer();
    if (!config.enabled || listeners.size === 0 || !allowNetwork) return;
    timer = setTimeout(() => {
      void refresh();
    }, delayMs);
  };

  const fetchClimateBaseline = async (
    location: SkyLocation,
    signal: AbortSignal,
  ): Promise<RegionalClimateBaseline> => {
    const gridKey = climateGridKey(location.latitude, location.longitude);
    const cached = getCachedClimate(gridKey);
    if (cached?.measured) return cached;

    const fallback = estimateClimateBaselineForLatitude(
      location.latitude,
      location.longitude,
      now(),
    );
    // Avoid retrying ERA5 archive too aggressively if it recently failed.
    if (now() - lastClimateAttemptMs < 10 * 60_000 && cached === null && lastClimateAttemptMs > 0) {
      return fallback;
    }

    try {
      const range = archiveDateRange(now());
      const params = new URLSearchParams({
        latitude: location.latitude.toFixed(4),
        longitude: location.longitude.toFixed(4),
        start_date: range.start,
        end_date: range.end,
        daily: "temperature_2m_mean",
        timezone: "auto",
      });
      const payload = await fetchJsonWithTimeout(
        fetchFn,
        `https://archive-api.open-meteo.com/v1/archive?${params.toString()}`,
        signal,
      );
      const measured = parseOpenMeteoArchive(payload, gridKey, now());
      if (measured) {
        saveCachedClimate(measured);
        return measured;
      }
      if (!signal.aborted) lastClimateAttemptMs = now();
    } catch {
      if (!signal.aborted) lastClimateAttemptMs = now();
      // Fall back to latitude estimate gracefully; archive will retry later.
    }
    return fallback;
  };

  const fetchForecast = async (
    location: SkyLocation,
    signal: AbortSignal,
  ): Promise<LiveWeatherSnapshot | null> => {
    const params = new URLSearchParams({
      latitude: location.latitude.toFixed(4),
      longitude: location.longitude.toFixed(4),
      current:
        "temperature_2m,apparent_temperature,precipitation,rain,showers,snowfall,weather_code,cloud_cover,wind_speed_10m,wind_direction_10m",
      hourly: "visibility",
      daily: "sunrise,sunset,temperature_2m_mean,temperature_2m_min,temperature_2m_max",
      timezone: "auto",
      forecast_days: "1",
    });
    const payload = await fetchJsonWithTimeout(
      fetchFn,
      `https://api.open-meteo.com/v1/forecast?${params.toString()}`,
      signal,
    );
    return parseOpenMeteoForecast(payload, location, now());
  };

  const refresh = async (options?: { readonly forceLocation?: boolean }): Promise<void> => {
    hydrateFromStorage();
    if (!config.enabled) {
      clearTimer();
      setState({
        ...state,
        enabled: false,
        status: "disabled",
        atmosphere: null,
      });
      return;
    }
    if (!allowNetwork) return;

    activeAbort?.abort();
    const controller = new AbortController();
    activeAbort = controller;
    inFlight = true;

    if (state.status !== "ready") {
      setState({ ...state, enabled: true, status: "loading" });
    }

    try {
      let location: SkyLocation | null = config.manualLocation
        ? toManualSkyLocation(config.manualLocation)
        : null;
      if (!location) {
        location = options?.forceLocation ? null : readCachedAutoLocation();
        if (!location) {
          location = await detectAutoLocation(fetchFn, systemTimezone(), controller.signal);
          if (location) saveCachedAutoLocation(location);
        }
      }
      if (controller.signal.aborted) return;
      if (!location) {
        throw new Error("Unable to resolve location for weather sync.");
      }

      const [snapshot, baseline] = await Promise.all([
        fetchForecast(location, controller.signal),
        fetchClimateBaseline(location, controller.signal),
      ]);
      if (controller.signal.aborted) return;
      if (!snapshot) {
        throw new Error("Invalid weather payload from Open-Meteo.");
      }

      consecutiveErrors = 0;
      writeJson(storage, WEATHER_CACHE_KEY, snapshot);
      const atmosphere = deriveSkyAtmosphere(snapshot, baseline, new Date(now()));
      setState({
        enabled: true,
        status: "ready",
        location,
        snapshot,
        baseline,
        atmosphere,
        updatedAt: snapshot.fetchedAt,
      });
      scheduleNext(WEATHER_REFRESH_MS);
    } catch {
      if (controller.signal.aborted) return;
      const backoff =
        ERROR_BACKOFF_STEPS_MS[Math.min(consecutiveErrors, ERROR_BACKOFF_STEPS_MS.length - 1)] ??
        30 * 60_000;
      consecutiveErrors += 1;
      const keepSnapshot =
        state.snapshot && now() - state.snapshot.fetchedAt <= WEATHER_STALE_MAX_MS
          ? state.snapshot
          : null;
      setState({
        ...state,
        enabled: true,
        status: keepSnapshot ? "ready" : "error",
        snapshot: keepSnapshot,
        atmosphere: keepSnapshot ? state.atmosphere : null,
      });
      scheduleNext(backoff);
    } finally {
      if (activeAbort === controller) {
        inFlight = false;
      }
    }
  };

  const onOnline = () => {
    if (config.enabled && listeners.size > 0) {
      void refresh();
    }
  };

  const onVisibilityChange = () => {
    if (
      typeof document !== "undefined" &&
      !document.hidden &&
      config.enabled &&
      listeners.size > 0 &&
      (state.updatedAt === null || now() - state.updatedAt >= WEATHER_REFRESH_MS)
    ) {
      void refresh();
    }
  };

  const syncWindowListeners = () => {
    if (typeof window === "undefined") return;
    const shouldAttach = listeners.size > 0 && config.enabled && allowNetwork;
    if (shouldAttach && !windowListenersAttached) {
      windowListenersAttached = true;
      window.addEventListener("online", onOnline);
      document.addEventListener("visibilitychange", onVisibilityChange);
    } else if (!shouldAttach && windowListenersAttached) {
      windowListenersAttached = false;
      window.removeEventListener("online", onOnline);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
  };

  const ensureRunning = (forceImmediate = false) => {
    hydrateFromStorage();
    syncWindowListeners();
    if (!config.enabled || listeners.size === 0 || !allowNetwork) {
      clearTimer();
      return;
    }
    const age = state.updatedAt === null ? Number.POSITIVE_INFINITY : now() - state.updatedAt;
    if (forceImmediate) {
      void refresh();
    } else if (age >= WEATHER_REFRESH_MS && !inFlight) {
      void refresh();
    } else if (!inFlight) {
      scheduleNext(Math.max(5_000, WEATHER_REFRESH_MS - age));
    }
  };

  const configure = (nextConfig: SidebarSkyWeatherConfig) => {
    const enabledChanged = nextConfig.enabled !== config.enabled;
    const prevLoc = config.manualLocation;
    const nextLoc = nextConfig.manualLocation;
    const locationChanged =
      (prevLoc === null) !== (nextLoc === null) ||
      (prevLoc !== null &&
        nextLoc !== null &&
        (Math.abs(prevLoc.latitude - nextLoc.latitude) > 0.001 ||
          Math.abs(prevLoc.longitude - nextLoc.longitude) > 0.001 ||
          prevLoc.name !== nextLoc.name));

    config = nextConfig;
    if (!enabledChanged && !locationChanged) return;

    if (!config.enabled) {
      activeAbort?.abort();
      clearTimer();
      syncWindowListeners();
      setState({
        ...state,
        enabled: false,
        status: "disabled",
        atmosphere: null,
      });
      return;
    }

    if (locationChanged) {
      // Clear stale weather from the previous city immediately so we don't show wrong weather.
      lastClimateAttemptMs = 0;
      const nextLocation = config.manualLocation
        ? toManualSkyLocation(config.manualLocation)
        : null;
      setState({
        enabled: true,
        status: allowNetwork ? "loading" : "idle",
        location: nextLocation,
        snapshot: null,
        baseline: null,
        atmosphere: null,
        updatedAt: null,
      });
      ensureRunning(true);
      return;
    }

    // Re-enabled with same location: restore cached snapshot if still fresh.
    if (
      state.snapshot &&
      now() - state.snapshot.fetchedAt <= WEATHER_STALE_MAX_MS &&
      state.baseline
    ) {
      setState({
        ...state,
        enabled: true,
        status: "ready",
        atmosphere: deriveSkyAtmosphere(state.snapshot, state.baseline, new Date(now())),
      });
    }
    ensureRunning(false);
  };

  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    ensureRunning(false);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        clearTimer();
        syncWindowListeners();
      }
    };
  };

  const getAtmosphere = (date: Date = new Date(now())): SkyAtmosphere => {
    hydrateFromStorage();
    if (
      config.enabled &&
      state.atmosphere &&
      state.snapshot &&
      now() - state.snapshot.fetchedAt <= WEATHER_STALE_MAX_MS
    ) {
      return state.atmosphere;
    }
    return fallbackSkyAtmosphere(date);
  };

  const dispose = () => {
    activeAbort?.abort();
    clearTimer();
    listeners.clear();
    syncWindowListeners();
  };

  return {
    getState: () => {
      hydrateFromStorage();
      return state;
    },
    getAtmosphere,
    subscribe,
    configure,
    refresh,
    dispose,
  };
}

export const sidebarSkyWeatherController = createSidebarSkyWeatherController();

export function useSidebarSkyWeather(): SidebarSkyWeatherState {
  return useSyncExternalStore(
    sidebarSkyWeatherController.subscribe,
    sidebarSkyWeatherController.getState,
    sidebarSkyWeatherController.getState,
  );
}
