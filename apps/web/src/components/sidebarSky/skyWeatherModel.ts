import { localClockAt, skyWeatherAt, type PolarMode } from "./sky";

export type SkyWeatherCondition =
  | "clear"
  | "partly-cloudy"
  | "overcast"
  | "fog"
  | "drizzle"
  | "rain-light"
  | "rain-moderate"
  | "rain-heavy"
  | "thunderstorm"
  | "snow-light"
  | "snow-moderate"
  | "snow-heavy"
  | "sleet";

export interface SkyLocation {
  readonly latitude: number;
  readonly longitude: number;
  readonly label: string;
  readonly timezone?: string | undefined;
  readonly source: "auto" | "manual";
}

export interface RegionalClimateBaseline {
  /** Coordinates snapped to a 0.25° (~25 km) grid for caching. */
  readonly gridKey: string;
  readonly annualMeanC: number;
  readonly annualStdDevC: number;
  /** 5th percentile of daily mean temperatures (°C): deep cold for this region. */
  readonly coldP05C: number;
  /** 18th percentile of daily mean temperatures (°C): regional cold-season threshold. */
  readonly coldP18C: number;
  readonly fetchedAt: number;
  /** True when computed from historical ERA5 daily data; false for latitude estimate. */
  readonly measured: boolean;
}

export interface LiveWeatherSnapshot {
  readonly fetchedAt: number;
  readonly location: SkyLocation;
  readonly temperatureC: number;
  readonly apparentTemperatureC: number;
  readonly dailyMeanC: number | null;
  readonly dailyMinC: number | null;
  readonly dailyMaxC: number | null;
  readonly weatherCode: number;
  /** Cloud cover percentage (0..100). */
  readonly cloudCover: number;
  /** Precipitation intensity normalized to mm/hour. */
  readonly precipitationMmPerHour: number;
  /** Rain + showers normalized to mm/hour. */
  readonly rainMmPerHour: number;
  /** Snowfall normalized to cm/hour. */
  readonly snowfallCmPerHour: number;
  readonly windSpeedKmh: number;
  /** Meteorological bearing in degrees (direction wind blows FROM, 0 = N, 90 = E). */
  readonly windDirectionDeg: number;
  readonly visibilityM: number | null;
  /** Weather location's UTC offset in seconds (from Open-Meteo `utc_offset_seconds`). */
  readonly utcOffsetSeconds: number | null;
  /** Sunrise/sunset relative to `daily.time[0]` in local hours (sunset may exceed 24 past midnight). */
  readonly sunriseHour: number | null;
  readonly sunsetHour: number | null;
  readonly polarMode: PolarMode;
}

export interface ColdSnowEvaluation {
  /** Whether today/now qualifies as cold enough for synthetic snow. */
  readonly coldSnowActive: boolean;
  /** Cold-day daily-mean threshold (°C) used for this location. */
  readonly coldDayThresholdC: number;
  /** 0 when mild/warm, scaling smoothly to 1 in deep regional cold or hard freeze. */
  readonly coldness: number;
  /** True when actual air temperature is near/below freezing (<= 1.5°C). */
  readonly freezing: boolean;
}

export interface SkyWeatherSummary {
  readonly locationLabel: string;
  readonly condition: SkyWeatherCondition;
  /** Actual observed meteorological condition before any synthetic cold-snow overlay. */
  readonly observedCondition: SkyWeatherCondition;
  readonly temperatureC: number;
  readonly coldThresholdC: number;
  readonly regionalAnnualMeanC: number;
  readonly baselineMeasured: boolean;
  readonly snowSource: "none" | "meteorological" | "cold-climate";
  readonly updatedAt: number;
}

/**
 * Orthogonal atmospheric parameters that drive the sidebar sky renderer.
 * Every visual layer reads continuous 0..1 intensities so weather states blend cleanly.
 */
export interface SkyAtmosphere {
  readonly condition: SkyWeatherCondition;
  readonly live: boolean;
  /** Stable daily seed for cloud placement and deterministic particle seeds. */
  readonly seed: number;
  /** 0 (clear) to 1 (solid overcast deck). */
  readonly cloudCover: number;
  /** 0 (bright fair clouds) to 1 (dark storm-bellied clouds). */
  readonly cloudDarkness: number;
  /** 0 (clear air) to 1 (dense valley fog/mist). */
  readonly fog: number;
  /** 0 (dry) to 1 (heavy downpour). */
  readonly rain: number;
  /** 0 (none) to 1 (heavy snowfall). */
  readonly snow: number;
  readonly snowSource: "none" | "meteorological" | "cold-climate";
  /** Enables restrained distant sheet lightning during thunderstorms. */
  readonly thunder: boolean;
  /** 0 (normal) to 1 (crisp icy tint for cold weather). */
  readonly chill: number;
  /** 0 (vivid clear sky) to 1 (desaturated gloomy storm sky). */
  readonly gloom: number;
  /** Signed horizontal sky drift speed in points/second. */
  readonly wind: number;
  readonly windSpeedKmh: number;
  readonly utcOffsetSeconds: number | null;
  readonly sunriseHour: number | null;
  readonly sunsetHour: number | null;
  readonly polarMode: PolarMode;
  readonly summary?: SkyWeatherSummary | undefined;
}

const COLD_SNOW_FLOOR_C = 2.0;
const COLD_SNOW_CEILING_C = 19.5;
const COLD_INSTANT_SLACK_C = 1.0;
const COLD_INSTANT_MAX_C = 20.0;
const FREEZING_OVERRIDE_C = 1.5;
const FREEZING_DRY_DAILY_MEAN_MAX_C = 4.0;
const MIN_REGIONAL_COLD_GAP_C = 2.0;

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

export function formatSkyLocationLabel(name: string, country?: string): string {
  const trimmedName = name.trim();
  const trimmedCountry = country?.trim();
  if (!trimmedCountry || trimmedName.toLowerCase() === trimmedCountry.toLowerCase()) {
    return trimmedName;
  }
  return `${trimmedName}, ${trimmedCountry}`;
}

export function climateGridKey(latitude: number, longitude: number): string {
  const lat = (Math.round(latitude * 4) / 4).toFixed(2);
  const lon = (Math.round(longitude * 4) / 4).toFixed(2);
  return `${lat},${lon}`;
}

function sortedPercentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 15;
  const idx = clamp(p, 0, 1) * (sorted.length - 1);
  const low = Math.floor(idx);
  const high = Math.min(sorted.length - 1, low + 1);
  const frac = idx - low;
  return (sorted[low] ?? 15) * (1 - frac) + (sorted[high] ?? 15) * frac;
}

export function buildClimateBaselineFromDailyMeans(
  gridKey: string,
  dailyMeans: readonly number[],
  fetchedAt: number,
): RegionalClimateBaseline | null {
  const finite = dailyMeans.filter((value) => Number.isFinite(value));
  if (finite.length < 180) return null;
  const sorted = finite.toSorted((a, b) => a - b);
  const sum = sorted.reduce((acc, value) => acc + value, 0);
  const annualMeanC = sum / sorted.length;
  const variance =
    sorted.reduce((acc, value) => acc + (value - annualMeanC) ** 2, 0) / sorted.length;
  return {
    gridKey,
    annualMeanC,
    annualStdDevC: Math.sqrt(variance),
    coldP05C: sortedPercentile(sorted, 0.05),
    coldP18C: sortedPercentile(sorted, 0.18),
    fetchedAt,
    measured: true,
  };
}

/**
 * Rough empirical climatology by latitude used transiently before ERA5 archive loads
 * or if the archive endpoint is unreachable.
 */
export function estimateClimateBaselineForLatitude(
  latitude: number,
  longitude: number,
  fetchedAt: number,
): RegionalClimateBaseline {
  const absLat = clamp(Math.abs(latitude), 0, 75);
  const annualMeanC = clamp(27.5 - 0.0062 * absLat * absLat - 0.08 * absLat, -5, 28);
  const annualStdDevC = clamp(1.2 + Math.max(0, absLat - 10) * 0.22, 1.2, 10);
  return {
    gridKey: climateGridKey(latitude, longitude),
    annualMeanC,
    annualStdDevC,
    coldP05C: annualMeanC - 1.65 * annualStdDevC,
    coldP18C: annualMeanC - 0.92 * annualStdDevC,
    fetchedAt,
    measured: false,
  };
}

/**
 * Evaluates regional cold snow from the 18th-percentile daily mean (at least 2°C below the
 * annual mean, clamped to [2°C, 19.5°C]). Unmeasured latitude fallbacks allow only real freezing
 * so tropical highlands (Bogotá, Quito) never snow continuously when ERA5 is unavailable.
 */
export function evaluateRegionalColdSnow(
  snapshot: Pick<LiveWeatherSnapshot, "temperatureC" | "apparentTemperatureC" | "dailyMeanC">,
  baseline: RegionalClimateBaseline,
): ColdSnowEvaluation {
  const seasonalTargetC = Math.min(
    baseline.coldP18C,
    baseline.annualMeanC - MIN_REGIONAL_COLD_GAP_C,
  );
  const coldDayThresholdC = clamp(seasonalTargetC, COLD_SNOW_FLOOR_C, COLD_SNOW_CEILING_C);
  const coldInstantThresholdC = Math.min(
    COLD_INSTANT_MAX_C,
    coldDayThresholdC + COLD_INSTANT_SLACK_C,
  );
  // Real air temperature determines freezing; wind chill only assists regional cold checks.
  const freezing = snapshot.temperatureC <= FREEZING_OVERRIDE_C;

  if (freezing) {
    const freezeDepth = clamp((FREEZING_OVERRIDE_C - snapshot.temperatureC) / 6.0, 0, 1);
    const coldDayForDryFreeze =
      snapshot.dailyMeanC !== null &&
      snapshot.dailyMeanC <= Math.max(coldDayThresholdC, FREEZING_DRY_DAILY_MEAN_MAX_C);
    return {
      coldSnowActive: coldDayForDryFreeze,
      coldDayThresholdC,
      coldness: coldDayForDryFreeze ? 0.38 + 0.62 * freezeDepth : 0,
      freezing: true,
    };
  }

  if (!baseline.measured || snapshot.dailyMeanC === null) {
    return {
      coldSnowActive: false,
      coldDayThresholdC,
      coldness: 0,
      freezing: false,
    };
  }

  const effectiveTempC = Math.min(snapshot.temperatureC, snapshot.apparentTemperatureC);
  if (snapshot.dailyMeanC <= coldDayThresholdC && effectiveTempC <= coldInstantThresholdC) {
    const deepColdC = Math.min(baseline.coldP05C, coldDayThresholdC - 3.5);
    const span = Math.max(3.0, coldDayThresholdC - deepColdC);
    const coldRefC = Math.min(snapshot.dailyMeanC, effectiveTempC);
    const coldness = clamp((coldDayThresholdC - coldRefC) / span, 0.2, 1.0);
    return {
      coldSnowActive: true,
      coldDayThresholdC,
      coldness,
      freezing: false,
    };
  }

  return {
    coldSnowActive: false,
    coldDayThresholdC,
    coldness: 0,
    freezing: false,
  };
}

/** Converts meteorological wind speed (km/h) & direction (FROM bearing) to calm sky points/sec. */
export function windVectorToSkySpeed(speedKmh: number, directionDeg: number): number {
  const safeSpeed = Number.isFinite(speedKmh) ? Math.max(0, speedKmh) : 6;
  const safeDeg = Number.isFinite(directionDeg) ? directionDeg : 270;
  // Wind FROM East (90°) blows West (-x); wind FROM West (270°) blows East (+x).
  const horizontal = -Math.sin((safeDeg * Math.PI) / 180);
  // Keep a gentle horizontal bias even for near-due North/South winds so drift stays natural.
  const sign =
    horizontal === 0 ? (Math.cos((safeDeg * Math.PI) / 180) >= 0 ? -1 : 1) : Math.sign(horizontal);
  const directionalScale = 0.35 + 0.65 * Math.abs(horizontal);
  const magnitude = clamp(0.4 + safeSpeed * 0.095, 0.4, 3.6) * directionalScale;
  return sign * magnitude;
}

function parseIsoCalendarDayNumber(iso: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  return Math.floor(Date.UTC(year, month - 1, day) / 86_400_000);
}

/** Parses an Open-Meteo local ISO timestamp like "2026-12-15T06:25" to local fractional hours. */
export function parseIsoLocalHour(iso: unknown, referenceDateIso?: string | null): number | null {
  if (typeof iso !== "string") return null;
  const match = /T(\d{2}):(\d{2})(?::(\d{2}))?/.exec(iso);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3] ?? 0);
  if (!Number.isFinite(hours) || !Number.isFinite(minutes) || !Number.isFinite(seconds)) {
    return null;
  }
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59 || seconds < 0 || seconds > 59) {
    return null;
  }
  let dayDelta = 0;
  if (referenceDateIso) {
    const refDay = parseIsoCalendarDayNumber(referenceDateIso);
    const isoDay = parseIsoCalendarDayNumber(iso);
    if (refDay !== null && isoDay !== null) {
      dayDelta = isoDay - refDay;
    }
  }
  return dayDelta * 24 + hours + minutes / 60 + seconds / 3600;
}

const WMO_THUNDERSTORM = new Set([95, 96, 99]);
const WMO_SNOW_HEAVY = new Set([75, 86]);
const WMO_SNOW_MODERATE = new Set([73]);
const WMO_SNOW_LIGHT = new Set([71, 77, 85]);
const WMO_FREEZING_PRECIP = new Set([56, 57, 66, 67]);
const WMO_RAIN_HEAVY = new Set([65, 82]);
const WMO_RAIN_MODERATE = new Set([63, 81]);
const WMO_RAIN_LIGHT = new Set([55, 61, 80]);
const WMO_DRIZZLE = new Set([51, 53]);
const WMO_FOG = new Set([45, 48]);

export function fallbackSkyAtmosphere(date: Date): SkyAtmosphere {
  const weather = skyWeatherAt(date);
  const cloudCover = clamp(weather.clouds / 6, 0, 1);
  return {
    condition: weather.clouds === 0 ? "clear" : "partly-cloudy",
    live: false,
    seed: weather.seed,
    cloudCover,
    cloudDarkness: 0,
    fog: 0,
    rain: 0,
    snow: 0,
    snowSource: "none",
    thunder: false,
    chill: 0,
    gloom: 0,
    wind: weather.wind,
    windSpeedKmh: Math.abs(weather.wind) * 10,
    utcOffsetSeconds: null,
    sunriseHour: null,
    sunsetHour: null,
    polarMode: null,
  };
}

export function deriveSkyAtmosphere(
  snapshot: LiveWeatherSnapshot,
  baseline: RegionalClimateBaseline,
  now: Date = new Date(snapshot.fetchedAt),
): SkyAtmosphere {
  const code = snapshot.weatherCode;
  const rawCloud = clamp(snapshot.cloudCover / 100, 0, 1);
  const precipRate = Math.max(snapshot.precipitationMmPerHour, snapshot.rainMmPerHour);
  const cold = evaluateRegionalColdSnow(snapshot, baseline);
  const wind = windVectorToSkySpeed(snapshot.windSpeedKmh, snapshot.windDirectionDeg);
  const seed = localClockAt(now.getTime(), snapshot.utcOffsetSeconds).dayNumber;

  const visibilityFog =
    snapshot.visibilityM !== null && snapshot.visibilityM < 2_500
      ? clamp((2_500 - snapshot.visibilityM) / 2_000, 0, 0.85)
      : 0;

  let condition: SkyWeatherCondition = "clear";
  let observedCondition: SkyWeatherCondition = "clear";
  let cloudCover = rawCloud;
  let cloudDarkness = 0;
  let fog = visibilityFog * 0.45;
  let rain = 0;
  let snow = 0;
  let snowSource: SkyAtmosphere["snowSource"] = "none";
  let thunder = false;
  let gloom = 0;
  let chill = cold.coldSnowActive ? clamp(0.28 + 0.65 * cold.coldness, 0.25, 0.95) : 0;

  if (WMO_THUNDERSTORM.has(code)) {
    condition = "thunderstorm";
    observedCondition = "thunderstorm";
    thunder = true;
    const severe = code === 96 || code === 99;
    rain = clamp(severe ? 1.0 : 0.78 + Math.min(0.22, precipRate / 18), 0.78, 1.0);
    cloudCover = Math.max(rawCloud, 0.94);
    cloudDarkness = 1.0;
    fog = Math.max(fog, 0.22);
    gloom = 1.0;
  } else if (WMO_SNOW_HEAVY.has(code) || snapshot.snowfallCmPerHour >= 0.8) {
    condition = "snow-heavy";
    observedCondition = "snow-heavy";
    snow = clamp(0.82 + Math.min(0.18, snapshot.snowfallCmPerHour / 2.5), 0.82, 1.0);
    snowSource = "meteorological";
    cloudCover = Math.max(rawCloud, 0.85);
    cloudDarkness = 0.42;
    fog = Math.max(fog, 0.26);
    gloom = 0.56;
    chill = 1.0;
  } else if (WMO_SNOW_MODERATE.has(code) || snapshot.snowfallCmPerHour >= 0.35) {
    condition = "snow-moderate";
    observedCondition = "snow-moderate";
    snow = 0.72;
    snowSource = "meteorological";
    cloudCover = Math.max(rawCloud, 0.78);
    cloudDarkness = 0.36;
    fog = Math.max(fog, 0.2);
    gloom = 0.48;
    chill = Math.max(chill, 0.9);
  } else if (WMO_SNOW_LIGHT.has(code) || snapshot.snowfallCmPerHour > 0) {
    condition = "snow-light";
    observedCondition = "snow-light";
    snow = clamp(0.42 + snapshot.snowfallCmPerHour * 0.6, 0.42, 0.64);
    snowSource = "meteorological";
    cloudCover = Math.max(rawCloud, 0.72);
    cloudDarkness = 0.32;
    fog = Math.max(fog, 0.16);
    gloom = 0.44;
    chill = Math.max(chill, 0.85);
  } else if (WMO_FREEZING_PRECIP.has(code)) {
    condition = "sleet";
    observedCondition = "sleet";
    rain = code === 67 || code === 57 ? 0.52 : 0.32;
    snow = 0.42;
    snowSource = "meteorological";
    cloudCover = Math.max(rawCloud, 0.88);
    cloudDarkness = 0.62;
    fog = Math.max(fog, 0.22);
    gloom = 0.7;
    chill = Math.max(chill, 0.85);
  } else if (WMO_RAIN_HEAVY.has(code) || precipRate >= 6.0) {
    condition = "rain-heavy";
    observedCondition = "rain-heavy";
    rain = clamp(0.84 + Math.min(0.16, (precipRate - 6.0) / 14), 0.84, 1.0);
    cloudCover = Math.max(rawCloud, 0.94);
    cloudDarkness = 0.88;
    fog = Math.max(fog, 0.26);
    gloom = 0.88;
  } else if (WMO_RAIN_MODERATE.has(code) || precipRate >= 2.0) {
    condition = "rain-moderate";
    observedCondition = "rain-moderate";
    rain = clamp(0.56 + ((precipRate - 2.0) / 4.0) * 0.24, 0.56, 0.8);
    cloudCover = Math.max(rawCloud, 0.86);
    cloudDarkness = 0.72;
    fog = Math.max(fog, 0.18);
    gloom = 0.74;
  } else if (WMO_RAIN_LIGHT.has(code) || precipRate >= 0.45) {
    observedCondition = "rain-light";
    if (cold.freezing) {
      condition = "sleet";
      rain = 0.34;
      snow = 0.4;
      snowSource = "cold-climate";
      cloudCover = Math.max(rawCloud, 0.82);
      cloudDarkness = 0.55;
      fog = Math.max(fog, 0.18);
      gloom = 0.62;
    } else {
      condition = "rain-light";
      rain = clamp(0.32 + Math.min(0.2, precipRate / 2.2), 0.32, 0.52);
      cloudCover = Math.max(rawCloud, 0.55);
      // Keep lower cloudDarkness when cloudCover is partial so daytime sunshowers keep their glow.
      cloudDarkness = rawCloud < 0.7 ? 0.34 : 0.58;
      fog = Math.max(fog, rawCloud >= 0.75 ? 0.12 : 0);
      gloom = rawCloud < 0.7 ? 0.3 : 0.6;
    }
  } else if (WMO_DRIZZLE.has(code) || precipRate >= 0.08) {
    observedCondition = "drizzle";
    if (cold.coldSnowActive && precipRate < 0.25) {
      // Damp winter mist / trace cold drizzle on a regionally cold day renders as gentle snow.
      condition = cold.coldness >= 0.72 ? "snow-heavy" : "snow-light";
      snow = clamp(0.26 + 0.64 * cold.coldness, 0.26, 0.9);
      snowSource = "cold-climate";
      cloudCover = Math.max(rawCloud, 0.78);
      cloudDarkness = 0.34;
      fog = Math.max(fog, 0.15);
      gloom = 0.44;
    } else if (cold.coldSnowActive) {
      condition = "sleet";
      rain = 0.24;
      snow = clamp(0.24 + 0.4 * cold.coldness, 0.24, 0.64);
      snowSource = "cold-climate";
      cloudCover = Math.max(rawCloud, 0.82);
      cloudDarkness = 0.5;
      fog = Math.max(fog, 0.16);
      gloom = 0.56;
    } else {
      condition = "drizzle";
      rain = clamp(0.18 + precipRate * 0.35, 0.18, 0.3);
      cloudCover = Math.max(rawCloud, 0.72);
      cloudDarkness = 0.46;
      fog = Math.max(fog, 0.12);
      gloom = 0.5;
    }
  } else if (WMO_FOG.has(code) || visibilityFog >= 0.55) {
    condition = "fog";
    observedCondition = "fog";
    fog = Math.max(0.75, visibilityFog);
    cloudCover = Math.max(rawCloud, 0.65);
    cloudDarkness = 0.22;
    gloom = 0.42;
    if (cold.coldSnowActive) {
      snow = clamp(0.22 + 0.52 * cold.coldness, 0.22, 0.74);
      snowSource = "cold-climate";
    }
  } else {
    // Dry skies: clear (0), mainly clear (1), partly cloudy (2), overcast (3).
    if (code === 3 || rawCloud >= 0.8) {
      condition = "overcast";
      observedCondition = "overcast";
      cloudCover = Math.max(rawCloud, 0.85);
      cloudDarkness = 0.44;
      fog = Math.max(fog, 0.1);
      gloom = 0.52;
    } else if (code === 2 || rawCloud >= 0.28) {
      condition = "partly-cloudy";
      observedCondition = "partly-cloudy";
      cloudCover = clamp(rawCloud, 0.32, 0.75);
      cloudDarkness = 0.14;
      gloom = 0.14 * cloudCover;
    } else {
      condition = "clear";
      observedCondition = "clear";
      cloudCover = clamp(rawCloud, 0, 0.2);
      cloudDarkness = 0;
      gloom = 0;
    }

    if (cold.coldSnowActive) {
      snow = clamp(0.24 + 0.68 * cold.coldness, 0.24, 0.92);
      snowSource = "cold-climate";
      condition = snow >= 0.72 ? "snow-heavy" : "snow-light";
    }
  }

  return {
    condition,
    live: true,
    seed,
    cloudCover,
    cloudDarkness,
    fog,
    rain,
    snow,
    snowSource,
    thunder,
    chill,
    gloom,
    wind,
    windSpeedKmh: snapshot.windSpeedKmh,
    utcOffsetSeconds: snapshot.utcOffsetSeconds,
    sunriseHour: snapshot.sunriseHour,
    sunsetHour: snapshot.sunsetHour,
    polarMode: snapshot.polarMode,
    summary: {
      locationLabel: snapshot.location.label,
      condition,
      observedCondition,
      temperatureC: snapshot.temperatureC,
      coldThresholdC: cold.coldDayThresholdC,
      regionalAnnualMeanC: baseline.annualMeanC,
      baselineMeasured: baseline.measured,
      snowSource,
      updatedAt: snapshot.fetchedAt,
    },
  };
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseOpenMeteoForecast(
  payload: unknown,
  location: SkyLocation,
  fetchedAt: number,
): LiveWeatherSnapshot | null {
  if (!isRecord(payload) || !isRecord(payload.current)) return null;
  const current = payload.current;
  const temperatureC = finiteNumber(current.temperature_2m);
  const weatherCode = finiteNumber(current.weather_code);
  if (temperatureC === null || weatherCode === null) return null;

  const apparentTemperatureC = finiteNumber(current.apparent_temperature) ?? temperatureC;
  const cloudCover = clamp(finiteNumber(current.cloud_cover) ?? 0, 0, 100);
  const intervalSeconds = Math.max(60, finiteNumber(current.interval) ?? 900);
  const hourlyFactor = 3600 / intervalSeconds;
  const precipitationMm = Math.max(0, finiteNumber(current.precipitation) ?? 0);
  const rainMm = Math.max(0, finiteNumber(current.rain) ?? 0);
  const showersMm = Math.max(0, finiteNumber(current.showers) ?? 0);
  const snowfallCm = Math.max(0, finiteNumber(current.snowfall) ?? 0);
  const windSpeedKmh = Math.max(0, finiteNumber(current.wind_speed_10m) ?? 6);
  const windDirectionDeg = finiteNumber(current.wind_direction_10m) ?? 270;
  const rawUtcOffset = finiteNumber(payload.utc_offset_seconds);
  const utcOffsetSeconds =
    rawUtcOffset !== null && rawUtcOffset >= -50_400 && rawUtcOffset <= 50_400
      ? Math.round(rawUtcOffset)
      : null;

  const daily = isRecord(payload.daily) ? payload.daily : null;
  const firstNumber = (field: unknown) => (Array.isArray(field) ? finiteNumber(field[0]) : null);
  const firstString = (field: unknown) =>
    Array.isArray(field) && typeof field[0] === "string" ? field[0] : null;

  const dailyMinC = firstNumber(daily?.temperature_2m_min);
  const dailyMaxC = firstNumber(daily?.temperature_2m_max);
  const dailyMeanC =
    firstNumber(daily?.temperature_2m_mean) ??
    (dailyMinC !== null && dailyMaxC !== null ? (dailyMinC + dailyMaxC) / 2 : null);
  const dayDateIso = firstString(daily?.time);
  const daylightDuration = firstNumber(daily?.daylight_duration);
  const polarMode: PolarMode =
    daylightDuration === null
      ? null
      : daylightDuration <= 900
        ? "night"
        : daylightDuration >= 85_500
          ? "day"
          : null;

  // Match hourly visibility to the current local hour if provided.
  let visibilityM: number | null = null;
  const currentHour = parseIsoLocalHour(current.time);
  const hourly = isRecord(payload.hourly) ? payload.hourly : null;
  if (currentHour !== null && hourly && Array.isArray(hourly.visibility)) {
    const hourIndex = clamp(Math.floor(currentHour), 0, hourly.visibility.length - 1);
    visibilityM = finiteNumber(hourly.visibility[hourIndex]);
  }

  return {
    fetchedAt,
    location,
    temperatureC,
    apparentTemperatureC,
    dailyMeanC,
    dailyMinC,
    dailyMaxC,
    weatherCode: Math.round(weatherCode),
    cloudCover,
    precipitationMmPerHour: precipitationMm * hourlyFactor,
    rainMmPerHour: (rainMm + showersMm) * hourlyFactor,
    snowfallCmPerHour: snowfallCm * hourlyFactor,
    windSpeedKmh,
    windDirectionDeg,
    visibilityM,
    utcOffsetSeconds,
    sunriseHour: parseIsoLocalHour(firstString(daily?.sunrise), dayDateIso),
    sunsetHour: parseIsoLocalHour(firstString(daily?.sunset), dayDateIso),
    polarMode,
  };
}

export function parseOpenMeteoArchive(
  payload: unknown,
  gridKey: string,
  fetchedAt: number,
): RegionalClimateBaseline | null {
  if (!isRecord(payload) || !isRecord(payload.daily)) return null;
  const rawMeans = payload.daily.temperature_2m_mean;
  if (!Array.isArray(rawMeans)) return null;
  const numeric = rawMeans.filter((value): value is number => finiteNumber(value) !== null);
  return buildClimateBaselineFromDailyMeans(gridKey, numeric, fetchedAt);
}

const TIMEZONE_FALLBACK_COORDS: Readonly<
  Record<string, readonly [label: string, latitude: number, longitude: number]>
> = {
  "Asia/Ho_Chi_Minh": ["Ho Chi Minh City, Vietnam", 10.8231, 106.6297],
  "Asia/Saigon": ["Ho Chi Minh City, Vietnam", 10.8231, 106.6297],
  "Asia/Bangkok": ["Bangkok, Thailand", 13.7563, 100.5018],
  "Asia/Singapore": ["Singapore", 1.3521, 103.8198],
  "Asia/Tokyo": ["Tokyo, Japan", 35.6762, 139.6503],
  "Asia/Seoul": ["Seoul, South Korea", 37.5665, 126.978],
  "Asia/Shanghai": ["Shanghai, China", 31.2304, 121.4737],
  "Asia/Hong_Kong": ["Hong Kong", 22.3193, 114.1694],
  "Asia/Taipei": ["Taipei, Taiwan", 25.033, 121.5654],
  "Asia/Jakarta": ["Jakarta, Indonesia", -6.2088, 106.8456],
  "Asia/Manila": ["Manila, Philippines", 14.5995, 120.9842],
  "Asia/Kuala_Lumpur": ["Kuala Lumpur, Malaysia", 3.139, 101.6869],
  "Asia/Kolkata": ["Bengaluru, India", 12.9716, 77.5946],
  "Asia/Dubai": ["Dubai, UAE", 25.2048, 55.2708],
  "Europe/London": ["London, United Kingdom", 51.5074, -0.1278],
  "Europe/Paris": ["Paris, France", 48.8566, 2.3522],
  "Europe/Berlin": ["Berlin, Germany", 52.52, 13.405],
  "Europe/Amsterdam": ["Amsterdam, Netherlands", 52.3676, 4.9041],
  "Europe/Madrid": ["Madrid, Spain", 40.4168, -3.7038],
  "Europe/Rome": ["Rome, Italy", 41.9028, 12.4964],
  "Europe/Stockholm": ["Stockholm, Sweden", 59.3293, 18.0686],
  "Europe/Warsaw": ["Warsaw, Poland", 52.2297, 21.0122],
  "Europe/Zurich": ["Zurich, Switzerland", 47.3769, 8.5417],
  "Europe/Oslo": ["Oslo, Norway", 59.9139, 10.7522],
  "Europe/Helsinki": ["Helsinki, Finland", 60.1699, 24.9384],
  "Europe/Dublin": ["Dublin, Ireland", 53.3498, -6.2603],
  "Europe/Moscow": ["Moscow, Russia", 55.7558, 37.6173],
  "Atlantic/Reykjavik": ["Reykjavik, Iceland", 64.1466, -21.9426],
  "America/New_York": ["New York, United States", 40.7128, -74.006],
  "America/Chicago": ["Chicago, United States", 41.8781, -87.6298],
  "America/Denver": ["Denver, United States", 39.7392, -104.9903],
  "America/Los_Angeles": ["San Francisco, United States", 37.7749, -122.4194],
  "America/Toronto": ["Toronto, Canada", 43.6532, -79.3832],
  "America/Vancouver": ["Vancouver, Canada", 49.2827, -123.1207],
  "America/Sao_Paulo": ["São Paulo, Brazil", -23.5505, -46.6333],
  "America/Mexico_City": ["Mexico City, Mexico", 19.4326, -99.1332],
  "Australia/Sydney": ["Sydney, Australia", -33.8688, 151.2093],
  "Australia/Melbourne": ["Melbourne, Australia", -37.8136, 144.9631],
  "Pacific/Auckland": ["Auckland, New Zealand", -36.8509, 174.7645],
};

export function fallbackLocationForTimezone(timezone: string | undefined): SkyLocation | null {
  if (!timezone) return null;
  const entry = TIMEZONE_FALLBACK_COORDS[timezone];
  if (!entry) return null;
  const [label, latitude, longitude] = entry;
  return { label, latitude, longitude, timezone, source: "auto" };
}
