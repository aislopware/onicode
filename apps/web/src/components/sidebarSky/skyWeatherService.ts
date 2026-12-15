import type { SidebarSkyWeatherLocation } from "@onicode/contracts/settings";
import { useSyncExternalStore } from "react";

import {
  climateGridKey,
  deriveSkyAtmosphere,
  estimateClimateBaselineForLatitude,
  fallbackLocationForTimezone,
  fallbackSkyAtmosphere,
  formatSkyLocationLabel,
  parseOpenMeteoArchive,
  parseOpenMeteoForecast,
  type LiveWeatherSnapshot,
  type RegionalClimateBaseline,
  type SkyAtmosphere,
  type SkyLocation,
} from "./skyWeatherModel";

const WEATHER_CACHE_KEY = "onicode:sidebar-sky-weather:v1";
const LOCATION_CACHE_KEY = "onicode:sidebar-sky-location:v1";
const CLIMATE_CACHE_KEY = "onicode:sidebar-sky-climate:v2";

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

interface CachedWeatherSnapshot {
  readonly snapshot: LiveWeatherSnapshot;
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
  /** When true, delays storage hydration and network activity until the first `configure()` call. */
  readonly requireConfigure?: boolean;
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

function parseCoordinate(value: unknown, min: number, max: number): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= min && value <= max ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed >= min && parsed <= max ? parsed : null;
  }
  return null;
}

function isFiniteOrNull(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isFinite(value));
}

function ianaUtcOffsetSeconds(timeZone: string | undefined, epochMs: number): number | null {
  if (!timeZone) return null;
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(epochMs));
    const part = (type: string) => Number(parts.find((entry) => entry.type === type)?.value);
    const year = part("year");
    const month = part("month");
    const day = part("day");
    const hour = part("hour");
    const minute = part("minute");
    const second = part("second");
    if (
      !Number.isInteger(year) ||
      !Number.isInteger(month) ||
      !Number.isInteger(day) ||
      !Number.isInteger(hour) ||
      !Number.isInteger(minute) ||
      !Number.isInteger(second)
    ) {
      return null;
    }
    const asUtcMs = Date.UTC(year, month - 1, day, hour, minute, second);
    const roundedEpochMs = Math.floor(epochMs / 1000) * 1000;
    return Math.round((asUtcMs - roundedEpochMs) / 1000);
  } catch {
    return null;
  }
}

function osUtcOffsetSeconds(epochMs: number): number {
  return -new Date(epochMs).getTimezoneOffset() * 60;
}

function toManualSkyLocation(location: SidebarSkyWeatherLocation): SkyLocation {
  return {
    latitude: location.latitude,
    longitude: location.longitude,
    label: formatSkyLocationLabel(location.name, location.country),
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

function removeKey(storage: WeatherStorage | null, key: string): void {
  if (!storage) return;
  try {
    storage.removeItem(key);
  } catch {
    // Ignore storage removal errors.
  }
}

function isValidLocation(value: unknown): value is SkyLocation {
  return (
    isRecord(value) &&
    parseCoordinate(value.latitude, -90, 90) !== null &&
    typeof value.latitude === "number" &&
    parseCoordinate(value.longitude, -180, 180) !== null &&
    typeof value.longitude === "number" &&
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
    Number.isFinite(value.fetchedAt) &&
    isValidLocation(value.location) &&
    typeof value.temperatureC === "number" &&
    Number.isFinite(value.temperatureC) &&
    typeof value.apparentTemperatureC === "number" &&
    Number.isFinite(value.apparentTemperatureC) &&
    isFiniteOrNull(value.dailyMeanC) &&
    isFiniteOrNull(value.dailyMinC) &&
    isFiniteOrNull(value.dailyMaxC) &&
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
    Number.isFinite(value.windDirectionDeg) &&
    isFiniteOrNull(value.visibilityM) &&
    isFiniteOrNull(value.utcOffsetSeconds) &&
    isFiniteOrNull(value.sunriseHour) &&
    isFiniteOrNull(value.sunsetHour) &&
    (value.polarMode === null || value.polarMode === "day" || value.polarMode === "night")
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
  epochMs: number,
  signal?: AbortSignal,
): Promise<SkyLocation | null> {
  const resolveVpnAware = (candidate: SkyLocation): SkyLocation => {
    const detectedOffset = ianaUtcOffsetSeconds(candidate.timezone, epochMs);
    const localOffset =
      ianaUtcOffsetSeconds(systemTimezone, epochMs) ?? osUtcOffsetSeconds(epochMs);
    if (detectedOffset !== null && Math.abs(detectedOffset - localOffset) >= 3600) {
      return fallbackLocationForTimezone(systemTimezone) ?? candidate;
    }
    return candidate;
  };

  // Primary: GeoJS (free, open, CORS *, no key).
  try {
    const raw = await fetchJsonWithTimeout(fetchFn, "https://get.geojs.io/v1/ip/geo.json", signal);
    if (isRecord(raw)) {
      const lat = parseCoordinate(raw.latitude, -90, 90);
      const lon = parseCoordinate(raw.longitude, -180, 180);
      if (lat !== null && lon !== null) {
        const city = typeof raw.city === "string" && raw.city.trim() ? raw.city.trim() : "";
        const region = typeof raw.region === "string" && raw.region.trim() ? raw.region.trim() : "";
        const country =
          typeof raw.country === "string" && raw.country.trim() ? raw.country.trim() : undefined;
        const name = city || region || country || "Local area";
        return resolveVpnAware({
          latitude: lat,
          longitude: lon,
          label: formatSkyLocationLabel(name, country),
          timezone: typeof raw.timezone === "string" ? raw.timezone : undefined,
          source: "auto",
        });
      }
    }
  } catch {
    if (signal?.aborted) return null;
  }

  // Secondary: ipwho.is (free, CORS *, no key).
  try {
    const raw = await fetchJsonWithTimeout(fetchFn, "https://ipwho.is/", signal);
    if (isRecord(raw) && raw.success !== false) {
      const lat = parseCoordinate(raw.latitude, -90, 90);
      const lon = parseCoordinate(raw.longitude, -180, 180);
      if (lat !== null && lon !== null) {
        const city = typeof raw.city === "string" && raw.city.trim() ? raw.city.trim() : "";
        const region = typeof raw.region === "string" && raw.region.trim() ? raw.region.trim() : "";
        const country =
          typeof raw.country === "string" && raw.country.trim() ? raw.country.trim() : undefined;
        const tz =
          isRecord(raw.timezone) && typeof raw.timezone.id === "string"
            ? raw.timezone.id
            : undefined;
        const name = city || region || country || "Local area";
        return resolveVpnAware({
          latitude: lat,
          longitude: lon,
          label: formatSkyLocationLabel(name, country),
          timezone: tz,
          source: "auto",
        });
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
    const latitude = parseCoordinate(item.latitude, -90, 90);
    const longitude = parseCoordinate(item.longitude, -180, 180);
    if (!name || latitude === null || longitude === null) continue;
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
  const requireConfigure = deps.requireConfigure ?? false;

  const listeners = new Set<() => void>();
  let configured = !requireConfigure;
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
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  let activeAbort: AbortController | null = null;
  let inFlight = false;
  let consecutiveErrors = 0;
  let nextAttemptAt = 0;
  const lastClimateAttemptByGrid = new Map<string, number>();
  let windowListenersAttached = false;
  let hydrated = false;

  const isWithinTtl = (timestampMs: number, ttlMs: number): boolean => {
    const age = now() - timestampMs;
    return age >= 0 && age < ttlMs;
  };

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
    if (!isWithinTtl(entry.fetchedAt, CLIMATE_BASELINE_TTL_MS)) return null;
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
    if (typeof cached.fetchedAt !== "number" || !Number.isFinite(cached.fetchedAt)) return null;
    if (!isWithinTtl(cached.fetchedAt, AUTO_LOCATION_TTL_MS)) return null;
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

  const saveCachedWeather = (snapshot: LiveWeatherSnapshot) => {
    const entry: CachedWeatherSnapshot = {
      snapshot,
      systemTimezone: systemTimezone(),
    };
    writeJson(storage, WEATHER_CACHE_KEY, entry);
  };

  const hydrateFromStorage = (): boolean => {
    if (!configured || hydrated) return false;
    hydrated = true;
    if (!config.enabled) return false;
    const targetManual = config.manualLocation ? toManualSkyLocation(config.manualLocation) : null;
    const rawCached = readJson<unknown>(storage, WEATHER_CACHE_KEY);
    if (!isRecord(rawCached) || !isValidSnapshot(rawCached.snapshot)) return false;
    const cachedSnapshot = rawCached.snapshot;
    if (!isWithinTtl(cachedSnapshot.fetchedAt, WEATHER_STALE_MAX_MS)) return false;
    if (targetManual && !sameLocationArea(cachedSnapshot.location, targetManual)) return false;
    if (!targetManual) {
      if (cachedSnapshot.location.source !== "auto") return false;
      const currentTz = systemTimezone();
      if (
        typeof rawCached.systemTimezone === "string" &&
        rawCached.systemTimezone &&
        currentTz &&
        rawCached.systemTimezone !== currentTz
      ) {
        return false;
      }
    }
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
      enabled: true,
      status: "ready",
      location: cachedSnapshot.location,
      snapshot: cachedSnapshot,
      baseline,
      atmosphere,
      updatedAt: cachedSnapshot.fetchedAt,
    };
    return true;
  };

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const clearExpiryTimer = () => {
    if (expiryTimer !== undefined) {
      clearTimeout(expiryTimer);
      expiryTimer = undefined;
    }
  };

  const expireStaleSnapshot = (shouldNotify: boolean): boolean => {
    if (!state.snapshot || isWithinTtl(state.snapshot.fetchedAt, WEATHER_STALE_MAX_MS)) {
      return false;
    }
    clearExpiryTimer();
    const next: SidebarSkyWeatherState = {
      ...state,
      status: config.enabled ? (consecutiveErrors > 0 ? "error" : "idle") : "disabled",
      snapshot: null,
      atmosphere: null,
      updatedAt: null,
    };
    if (shouldNotify) {
      setState(next);
    } else {
      state = next;
    }
    return true;
  };

  const scheduleExpiry = () => {
    clearExpiryTimer();
    if (!configured || !config.enabled || listeners.size === 0 || !state.snapshot) return;
    const remaining = state.snapshot.fetchedAt + WEATHER_STALE_MAX_MS - now();
    if (remaining <= 0) {
      expireStaleSnapshot(true);
      return;
    }
    expiryTimer = setTimeout(() => {
      expiryTimer = undefined;
      if (!expireStaleSnapshot(true)) {
        // Guard against early timer wake / clock jitter by re-arming until truly expired.
        scheduleExpiry();
      }
    }, remaining + 1);
  };

  const scheduleNext = (delayMs: number) => {
    clearTimer();
    if (!configured || !config.enabled || listeners.size === 0 || !allowNetwork) return;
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
    const lastAttempt = lastClimateAttemptByGrid.get(gridKey);
    if (lastAttempt !== undefined && isWithinTtl(lastAttempt, 10 * 60_000) && cached === null) {
      return fallback;
    }

    try {
      const range = archiveDateRange(now());
      const params = new URLSearchParams({
        latitude: location.latitude.toFixed(2),
        longitude: location.longitude.toFixed(2),
        start_date: range.start,
        end_date: range.end,
        daily: "temperature_2m_mean",
        models: "era5",
        timezone: "auto",
      });
      const payload = await fetchJsonWithTimeout(
        fetchFn,
        `https://archive-api.open-meteo.com/v1/archive?${params.toString()}`,
        signal,
      );
      const measured = parseOpenMeteoArchive(payload, gridKey, now());
      if (measured) {
        lastClimateAttemptByGrid.delete(gridKey);
        saveCachedClimate(measured);
        return measured;
      }
      if (!signal.aborted) {
        if (lastClimateAttemptByGrid.size >= 16) lastClimateAttemptByGrid.clear();
        lastClimateAttemptByGrid.set(gridKey, now());
      }
    } catch {
      if (!signal.aborted) {
        if (lastClimateAttemptByGrid.size >= 16) lastClimateAttemptByGrid.clear();
        lastClimateAttemptByGrid.set(gridKey, now());
      }
    }
    return fallback;
  };

  const fetchForecast = async (
    location: SkyLocation,
    signal: AbortSignal,
  ): Promise<LiveWeatherSnapshot | null> => {
    const params = new URLSearchParams({
      latitude: location.latitude.toFixed(2),
      longitude: location.longitude.toFixed(2),
      current:
        "temperature_2m,apparent_temperature,precipitation,rain,showers,snowfall,weather_code,cloud_cover,wind_speed_10m,wind_direction_10m",
      hourly: "visibility",
      daily:
        "sunrise,sunset,daylight_duration,temperature_2m_mean,temperature_2m_min,temperature_2m_max",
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

  const normalizeAutoSnapshotClock = (snapshot: LiveWeatherSnapshot): LiveWeatherSnapshot => {
    if (snapshot.location.source !== "auto" || snapshot.utcOffsetSeconds === null) {
      return snapshot;
    }
    const localOffset = ianaUtcOffsetSeconds(systemTimezone(), now()) ?? osUtcOffsetSeconds(now());
    if (Math.abs(snapshot.utcOffsetSeconds - localOffset) < 3600) {
      return snapshot;
    }
    // VPN exit outside our timezone table: keep the OS clock coherent rather than mixing zones.
    return {
      ...snapshot,
      utcOffsetSeconds: null,
      sunriseHour: null,
      sunsetHour: null,
      polarMode: null,
    };
  };

  const refresh = async (options?: { readonly forceLocation?: boolean }): Promise<void> => {
    if (!configured) return;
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

    clearTimer();
    activeAbort?.abort();
    const controller = new AbortController();
    activeAbort = controller;
    inFlight = true;
    nextAttemptAt = 0;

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
          location = await detectAutoLocation(fetchFn, systemTimezone(), now(), controller.signal);
          if (location) saveCachedAutoLocation(location);
        }
      }
      if (controller.signal.aborted) return;
      if (!location) {
        throw new Error("Unable to resolve location for weather sync.");
      }

      const gridKey = climateGridKey(location.latitude, location.longitude);
      const forecastPromise = fetchForecast(location, controller.signal);
      const climatePromise = fetchClimateBaseline(location, controller.signal);

      const rawSnapshot = await forecastPromise;
      if (controller.signal.aborted) return;
      if (!rawSnapshot) {
        throw new Error("Invalid weather payload from Open-Meteo.");
      }
      const snapshot = normalizeAutoSnapshotClock(rawSnapshot);

      const initialBaseline =
        getCachedClimate(gridKey) ??
        estimateClimateBaselineForLatitude(location.latitude, location.longitude, now());

      consecutiveErrors = 0;
      nextAttemptAt = 0;
      saveCachedWeather(snapshot);
      setState({
        enabled: true,
        status: "ready",
        location,
        snapshot,
        baseline: initialBaseline,
        atmosphere: deriveSkyAtmosphere(snapshot, initialBaseline, new Date(now())),
        updatedAt: snapshot.fetchedAt,
      });
      scheduleExpiry();
      scheduleNext(WEATHER_REFRESH_MS);

      const resolvedBaseline = await climatePromise;
      if (controller.signal.aborted) return;
      if (
        resolvedBaseline.measured &&
        (!initialBaseline.measured || resolvedBaseline.fetchedAt !== initialBaseline.fetchedAt)
      ) {
        setState({
          enabled: true,
          status: "ready",
          location,
          snapshot,
          baseline: resolvedBaseline,
          atmosphere: deriveSkyAtmosphere(snapshot, resolvedBaseline, new Date(now())),
          updatedAt: snapshot.fetchedAt,
        });
      }
    } catch {
      if (controller.signal.aborted) return;
      controller.abort();
      const backoff =
        ERROR_BACKOFF_STEPS_MS[Math.min(consecutiveErrors, ERROR_BACKOFF_STEPS_MS.length - 1)] ??
        30 * 60_000;
      consecutiveErrors += 1;
      nextAttemptAt = now() + backoff;
      const keepSnapshot =
        state.snapshot && isWithinTtl(state.snapshot.fetchedAt, WEATHER_STALE_MAX_MS)
          ? state.snapshot
          : null;
      setState({
        ...state,
        enabled: true,
        status: keepSnapshot ? "ready" : "error",
        snapshot: keepSnapshot,
        atmosphere: keepSnapshot ? state.atmosphere : null,
        updatedAt: keepSnapshot ? state.updatedAt : null,
      });
      if (keepSnapshot) scheduleExpiry();
      else clearExpiryTimer();
      scheduleNext(backoff);
    } finally {
      if (activeAbort === controller) {
        activeAbort = null;
        inFlight = false;
      }
    }
  };

  const onOnline = () => {
    if (configured && config.enabled && listeners.size > 0 && !inFlight) {
      nextAttemptAt = 0;
      void refresh();
    }
  };

  const onVisibilityChange = () => {
    if (
      typeof document === "undefined" ||
      document.hidden ||
      !configured ||
      !config.enabled ||
      listeners.size === 0 ||
      inFlight ||
      now() < nextAttemptAt
    ) {
      return;
    }
    const age = state.updatedAt === null ? Number.POSITIVE_INFINITY : now() - state.updatedAt;
    if (age < 0 || age >= WEATHER_REFRESH_MS) {
      void refresh();
    }
  };

  const syncWindowListeners = () => {
    if (typeof window === "undefined") return;
    const shouldAttach = configured && listeners.size > 0 && config.enabled && allowNetwork;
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
    if (!configured) return;
    hydrateFromStorage();
    syncWindowListeners();
    if (!config.enabled || listeners.size === 0 || !allowNetwork) {
      clearTimer();
      clearExpiryTimer();
      return;
    }
    expireStaleSnapshot(false);
    if (state.snapshot) scheduleExpiry();
    if (forceImmediate) {
      void refresh();
      return;
    }
    if (inFlight) return;
    const backoffRemaining = nextAttemptAt - now();
    if (backoffRemaining > 0) {
      scheduleNext(Math.max(1_000, backoffRemaining));
      return;
    }
    const age = state.updatedAt === null ? Number.POSITIVE_INFINITY : now() - state.updatedAt;
    if (age < 0 || age >= WEATHER_REFRESH_MS) {
      void refresh();
    } else {
      scheduleNext(Math.max(5_000, WEATHER_REFRESH_MS - age));
    }
  };

  const configure = (nextConfig: SidebarSkyWeatherConfig) => {
    const firstConfigure = !configured;
    const enabledChanged = nextConfig.enabled !== config.enabled;
    const prevLoc = config.manualLocation;
    const nextLoc = nextConfig.manualLocation;
    const locationChanged =
      (prevLoc === null) !== (nextLoc === null) ||
      (prevLoc !== null &&
        nextLoc !== null &&
        (Math.abs(prevLoc.latitude - nextLoc.latitude) > 0.001 ||
          Math.abs(prevLoc.longitude - nextLoc.longitude) > 0.001 ||
          prevLoc.name !== nextLoc.name ||
          prevLoc.country !== nextLoc.country ||
          prevLoc.timezone !== nextLoc.timezone));

    configured = true;
    config = nextConfig;
    if (!firstConfigure && !enabledChanged && !locationChanged) return;

    if (!config.enabled) {
      activeAbort?.abort();
      activeAbort = null;
      inFlight = false;
      consecutiveErrors = 0;
      nextAttemptAt = 0;
      clearTimer();
      clearExpiryTimer();
      syncWindowListeners();
      removeKey(storage, WEATHER_CACHE_KEY);
      removeKey(storage, LOCATION_CACHE_KEY);
      removeKey(storage, CLIMATE_CACHE_KEY);
      lastClimateAttemptByGrid.clear();
      setState({
        enabled: false,
        status: "disabled",
        location: null,
        snapshot: null,
        baseline: null,
        atmosphere: null,
        updatedAt: null,
      });
      return;
    }

    if (firstConfigure) {
      const restored = hydrateFromStorage();
      if (restored) {
        notify();
      } else if (config.manualLocation) {
        setState({
          enabled: true,
          status: allowNetwork ? "loading" : "idle",
          location: toManualSkyLocation(config.manualLocation),
          snapshot: null,
          baseline: null,
          atmosphere: null,
          updatedAt: null,
        });
      }
      ensureRunning(false);
      return;
    }

    if (locationChanged || enabledChanged) {
      activeAbort?.abort();
      activeAbort = null;
      inFlight = false;
      consecutiveErrors = 0;
      nextAttemptAt = 0;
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
    }
  };

  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    ensureRunning(false);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        clearTimer();
        clearExpiryTimer();
        syncWindowListeners();
      }
    };
  };

  const getAtmosphere = (date: Date = new Date(now())): SkyAtmosphere => {
    hydrateFromStorage();
    if (
      configured &&
      config.enabled &&
      state.atmosphere &&
      state.snapshot &&
      isWithinTtl(state.snapshot.fetchedAt, WEATHER_STALE_MAX_MS)
    ) {
      return state.atmosphere;
    }
    return fallbackSkyAtmosphere(date);
  };

  const dispose = () => {
    activeAbort?.abort();
    activeAbort = null;
    inFlight = false;
    clearTimer();
    clearExpiryTimer();
    listeners.clear();
    syncWindowListeners();
  };

  return {
    getState: () => {
      hydrateFromStorage();
      expireStaleSnapshot(false);
      return state;
    },
    getAtmosphere,
    subscribe,
    configure,
    refresh,
    dispose,
  };
}

export const sidebarSkyWeatherController = createSidebarSkyWeatherController({
  requireConfigure: true,
});

export function useSidebarSkyWeather(): SidebarSkyWeatherState {
  return useSyncExternalStore(
    sidebarSkyWeatherController.subscribe,
    sidebarSkyWeatherController.getState,
    sidebarSkyWeatherController.getState,
  );
}
