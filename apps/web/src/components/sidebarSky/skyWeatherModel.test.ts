import { describe, expect, it } from "vite-plus/test";

import { skyControlColors, weatherPaletteAt } from "./skyPaint";
import {
  buildClimateBaselineFromDailyMeans,
  climateGridKey,
  deriveSkyAtmosphere,
  estimateClimateBaselineForLatitude,
  evaluateRegionalColdSnow,
  fallbackLocationForTimezone,
  formatSkyLocationLabel,
  parseIsoLocalHour,
  parseOpenMeteoArchive,
  parseOpenMeteoForecast,
  windVectorToSkySpeed,
  type LiveWeatherSnapshot,
  type RegionalClimateBaseline,
} from "./skyWeatherModel";

const HANOI_BASELINE: RegionalClimateBaseline = {
  gridKey: "21.00,105.75",
  annualMeanC: 24.1,
  annualStdDevC: 5.0,
  coldP05C: 14.9,
  coldP18C: 18.9,
  fetchedAt: 1_700_000_000_000,
  measured: true,
};

const HCMC_BASELINE: RegionalClimateBaseline = {
  gridKey: "10.75,106.75",
  annualMeanC: 27.5,
  annualStdDevC: 1.3,
  coldP05C: 25.7,
  coldP18C: 26.4,
  fetchedAt: 1_700_000_000_000,
  measured: true,
};

const DALAT_BASELINE: RegionalClimateBaseline = {
  gridKey: "12.00,108.50",
  annualMeanC: 18.8,
  annualStdDevC: 1.2,
  coldP05C: 16.5,
  coldP18C: 17.9,
  fetchedAt: 1_700_000_000_000,
  measured: true,
};

const REYKJAVIK_BASELINE: RegionalClimateBaseline = {
  gridKey: "64.25,-22.00",
  annualMeanC: 4.8,
  annualStdDevC: 5.1,
  coldP05C: -4.3,
  coldP18C: -0.2,
  fetchedAt: 1_700_000_000_000,
  measured: true,
};

const BOGOTA_BASELINE: RegionalClimateBaseline = {
  gridKey: "4.75,-74.00",
  annualMeanC: 14.3,
  annualStdDevC: 0.9,
  coldP05C: 12.7,
  coldP18C: 13.5,
  fetchedAt: 1_700_000_000_000,
  measured: true,
};

const DENVER_BASELINE: RegionalClimateBaseline = {
  gridKey: "39.75,-105.00",
  annualMeanC: 10.6,
  annualStdDevC: 9.8,
  coldP05C: -5.5,
  coldP18C: 1.5,
  fetchedAt: 1_700_000_000_000,
  measured: true,
};

function makeSnapshot(overrides: Partial<LiveWeatherSnapshot> = {}): LiveWeatherSnapshot {
  return {
    fetchedAt: Date.UTC(2026, 11, 15, 9, 0),
    location: {
      latitude: 21.0285,
      longitude: 105.8542,
      label: "Hanoi, Vietnam",
      timezone: "Asia/Bangkok",
      source: "auto",
    },
    temperatureC: 25,
    apparentTemperatureC: 25,
    dailyMeanC: 25,
    dailyMinC: 22,
    dailyMaxC: 28,
    weatherCode: 0,
    cloudCover: 10,
    precipitationMmPerHour: 0,
    rainMmPerHour: 0,
    snowfallCmPerHour: 0,
    windSpeedKmh: 10,
    windDirectionDeg: 270,
    visibilityM: 10_000,
    utcOffsetSeconds: 25_200,
    sunriseHour: 6.4,
    sunsetHour: 17.3,
    polarMode: null,
    ...overrides,
  };
}

describe("skyWeatherModel", () => {
  it("computes grid keys and climate baseline percentiles from daily means", () => {
    expect(climateGridKey(21.0285, 105.8542)).toBe("21.00,105.75");
    expect(buildClimateBaselineFromDailyMeans("21.00,105.75", [20, 21], 0)).toBeNull();

    // 365 synthetic daily means linearly spanning 10..30°C.
    const means = Array.from({ length: 365 }, (_, i) => 10 + (20 * i) / 364);
    const baseline = buildClimateBaselineFromDailyMeans("21.00,105.75", means, 123);
    expect(baseline).not.toBeNull();
    expect(baseline?.annualMeanC).toBeCloseTo(20, 1);
    expect(baseline?.coldP05C).toBeCloseTo(11, 1);
    expect(baseline?.coldP18C).toBeCloseTo(13.6, 1);
    expect(baseline?.measured).toBe(true);
  });

  it("evaluates regional cold-snow thresholds accurately across diverse climates", () => {
    // Hanoi chilly winter day (today: 18.4°C, daily mean 17.8°C vs p18 18.9°C) -> gentle snow.
    const hanoiCold = evaluateRegionalColdSnow(
      { temperatureC: 18.4, apparentTemperatureC: 19.4, dailyMeanC: 17.8 },
      HANOI_BASELINE,
    );
    expect(hanoiCold.coldSnowActive).toBe(true);
    expect(hanoiCold.coldDayThresholdC).toBeCloseTo(18.9, 1);
    expect(hanoiCold.coldness).toBeGreaterThan(0.2);
    expect(hanoiCold.coldness).toBeLessThan(0.5);

    // Hanoi deep cold wave (14°C) -> high coldness intensity.
    const hanoiDeepCold = evaluateRegionalColdSnow(
      { temperatureC: 14.0, apparentTemperatureC: 12.5, dailyMeanC: 14.2 },
      HANOI_BASELINE,
    );
    expect(hanoiDeepCold.coldSnowActive).toBe(true);
    expect(hanoiDeepCold.coldness).toBeGreaterThan(0.9);

    // Hanoi mild autumn day (23°C) -> no snow.
    const hanoiMild = evaluateRegionalColdSnow(
      { temperatureC: 22.5, apparentTemperatureC: 22.5, dailyMeanC: 23.0 },
      HANOI_BASELINE,
    );
    expect(hanoiMild.coldSnowActive).toBe(false);

    // HCMC normal warm day (26°C, even though below HCMC's p18 of 26.4°C) -> capped at 19.5°C, NO snow!
    const hcmcNormal = evaluateRegionalColdSnow(
      { temperatureC: 25.8, apparentTemperatureC: 27.0, dailyMeanC: 26.0 },
      HCMC_BASELINE,
    );
    expect(hcmcNormal.coldDayThresholdC).toBe(19.5);
    expect(hcmcNormal.coldSnowActive).toBe(false);

    // Da Lat normal June night (4 AM 15°C, but daily mean is 19.4°C > 17.9°C) -> NO false nightly snow!
    const dalatSummerNight = evaluateRegionalColdSnow(
      { temperatureC: 15.0, apparentTemperatureC: 15.0, dailyMeanC: 19.4 },
      DALAT_BASELINE,
    );
    expect(dalatSummerNight.coldSnowActive).toBe(false);

    // Da Lat genuine cold-snap day (daily mean 16.8°C, current 15.5°C) -> snow!
    const dalatColdSnap = evaluateRegionalColdSnow(
      { temperatureC: 15.5, apparentTemperatureC: 15.0, dailyMeanC: 16.8 },
      DALAT_BASELINE,
    );
    expect(dalatColdSnap.coldSnowActive).toBe(true);

    // Arctic/subpolar city (p18 -0.2°C) still triggers snow near freezing (1°C) via floor & freeze override.
    const reykjavikFreeze = evaluateRegionalColdSnow(
      { temperatureC: 1.0, apparentTemperatureC: -1.0, dailyMeanC: 1.2 },
      REYKJAVIK_BASELINE,
    );
    expect(reykjavikFreeze.coldDayThresholdC).toBe(2.0);
    expect(reykjavikFreeze.coldSnowActive).toBe(true);
    expect(reykjavikFreeze.freezing).toBe(true);

    // Wind chill alone must not trigger freezing snow when actual air temperature is mild.
    const windChillOnly = evaluateRegionalColdSnow(
      { temperatureC: 3.5, apparentTemperatureC: 0.4, dailyMeanC: 6.5 },
      DENVER_BASELINE,
    );
    expect(windChillOnly.freezing).toBe(false);
    expect(windChillOnly.coldSnowActive).toBe(false);

    // Cold night dipping to <= 1.5°C before a mild daytime mean does not snow under dry skies.
    const denverDiurnal = evaluateRegionalColdSnow(
      { temperatureC: 0.8, apparentTemperatureC: -1.5, dailyMeanC: 8.0 },
      DENVER_BASELINE,
    );
    expect(denverDiurnal.freezing).toBe(true);
    expect(denverDiurnal.coldSnowActive).toBe(false);

    // Low-variance tropical highlands (Bogotá) require at least a 2°C drop below annual mean.
    const bogotaOrdinary = evaluateRegionalColdSnow(
      { temperatureC: 13.0, apparentTemperatureC: 12.8, dailyMeanC: 13.5 },
      BOGOTA_BASELINE,
    );
    expect(bogotaOrdinary.coldDayThresholdC).toBeCloseTo(12.3, 1);
    expect(bogotaOrdinary.coldSnowActive).toBe(false);

    const bogotaRareCold = evaluateRegionalColdSnow(
      { temperatureC: 11.5, apparentTemperatureC: 11.0, dailyMeanC: 12.0 },
      BOGOTA_BASELINE,
    );
    expect(bogotaRareCold.coldSnowActive).toBe(true);

    // Unmeasured latitude fallback ignores elevation, so only real freezing triggers synthetic snow.
    const unmeasuredBogota = estimateClimateBaselineForLatitude(4.71, -74.07, 0);
    expect(unmeasuredBogota.measured).toBe(false);
    const bogotaFallbackNormal = evaluateRegionalColdSnow(
      { temperatureC: 13.0, apparentTemperatureC: 13.0, dailyMeanC: 13.5 },
      unmeasuredBogota,
    );
    expect(bogotaFallbackNormal.coldSnowActive).toBe(false);
  });

  it("maps WMO codes, precipitation rates, and regional cold to orthogonal SkyAtmosphere", () => {
    // Light rain vs heavy rain.
    const lightRain = deriveSkyAtmosphere(
      makeSnapshot({
        weatherCode: 61,
        cloudCover: 85,
        precipitationMmPerHour: 1.0,
        rainMmPerHour: 1.0,
      }),
      HANOI_BASELINE,
    );
    expect(lightRain.condition).toBe("rain-light");
    expect(lightRain.rain).toBeGreaterThan(0.3);
    expect(lightRain.rain).toBeLessThan(0.55);

    const heavyRain = deriveSkyAtmosphere(
      makeSnapshot({
        weatherCode: 65,
        cloudCover: 100,
        precipitationMmPerHour: 9.0,
        rainMmPerHour: 9.0,
      }),
      HANOI_BASELINE,
    );
    expect(heavyRain.condition).toBe("rain-heavy");
    expect(heavyRain.rain).toBeGreaterThan(0.8);
    expect(heavyRain.rain).toBeGreaterThan(lightRain.rain);

    // Thunderstorm.
    const storm = deriveSkyAtmosphere(
      makeSnapshot({ weatherCode: 95, cloudCover: 100, precipitationMmPerHour: 12 }),
      HANOI_BASELINE,
    );
    expect(storm.condition).toBe("thunderstorm");
    expect(storm.thunder).toBe(true);
    expect(storm.rain).toBeGreaterThan(0.8);

    // Cold damp trace drizzle in Hanoi today (18.4°C, WMO 51, 0.12 mm/h) -> gentle cold snow!
    const hanoiToday = deriveSkyAtmosphere(
      makeSnapshot({
        temperatureC: 18.4,
        apparentTemperatureC: 19.4,
        dailyMeanC: 17.8,
        weatherCode: 51,
        cloudCover: 100,
        precipitationMmPerHour: 0.12,
        rainMmPerHour: 0.12,
      }),
      HANOI_BASELINE,
    );
    expect(hanoiToday.condition).toBe("snow-light");
    expect(hanoiToday.snowSource).toBe("cold-climate");
    expect(hanoiToday.snow).toBeGreaterThan(0.25);

    // Heavy rain on a cold day still shows rain (never hides a downpour behind cold snow).
    const coldDownpour = deriveSkyAtmosphere(
      makeSnapshot({
        temperatureC: 15.0,
        apparentTemperatureC: 14.0,
        dailyMeanC: 15.0,
        weatherCode: 65,
        cloudCover: 100,
        precipitationMmPerHour: 8.5,
        rainMmPerHour: 8.5,
      }),
      HANOI_BASELINE,
    );
    expect(coldDownpour.condition).toBe("rain-heavy");
    expect(coldDownpour.rain).toBeGreaterThan(0.8);
    expect(coldDownpour.snow).toBe(0);

    // Real meteorological snow differentiates light, moderate (WMO 73), and heavy snow.
    const moderateSnow = deriveSkyAtmosphere(
      makeSnapshot({
        temperatureC: -1,
        apparentTemperatureC: -3,
        dailyMeanC: -1,
        weatherCode: 73,
        snowfallCmPerHour: 0.4,
      }),
      REYKJAVIK_BASELINE,
    );
    expect(moderateSnow.condition).toBe("snow-moderate");
    expect(moderateSnow.summary?.observedCondition).toBe("snow-moderate");
    expect(moderateSnow.snowSource).toBe("meteorological");

    const realSnow = deriveSkyAtmosphere(
      makeSnapshot({
        temperatureC: -1,
        apparentTemperatureC: -4,
        dailyMeanC: -1,
        weatherCode: 75,
        snowfallCmPerHour: 1.5,
      }),
      REYKJAVIK_BASELINE,
    );
    expect(realSnow.condition).toBe("snow-heavy");
    expect(realSnow.summary?.observedCondition).toBe("snow-heavy");
    expect(realSnow.snowSource).toBe("meteorological");
    expect(realSnow.snow).toBeGreaterThan(0.85);

    // Clear cold day preserves truthful observedCondition while animating regional cold snow.
    const clearColdHanoi = deriveSkyAtmosphere(
      makeSnapshot({
        temperatureC: 13.5,
        apparentTemperatureC: 12.0,
        dailyMeanC: 14.0,
        weatherCode: 0,
        cloudCover: 10,
      }),
      HANOI_BASELINE,
    );
    expect(clearColdHanoi.snowSource).toBe("cold-climate");
    expect(clearColdHanoi.summary?.observedCondition).toBe("clear");

    expect(formatSkyLocationLabel("Singapore", "Singapore")).toBe("Singapore");
    expect(formatSkyLocationLabel("Tokyo", "Japan")).toBe("Tokyo, Japan");

    const fog = deriveSkyAtmosphere(
      makeSnapshot({ weatherCode: 45, cloudCover: 70, visibilityM: 500 }),
      HANOI_BASELINE,
    );
    expect(fog.condition).toBe("fog");
    expect(fog.fog).toBeGreaterThan(0.7);
  });

  it("parses Open-Meteo forecast and archive payloads safely and scales 15-min precipitation to mm/h", () => {
    const location = makeSnapshot().location;
    const forecast = parseOpenMeteoForecast(
      {
        utc_offset_seconds: 25_200,
        current: {
          time: "2026-12-15T16:00",
          interval: 900,
          temperature_2m: 18.4,
          apparent_temperature: 19.4,
          precipitation: 0.5,
          rain: 0.5,
          showers: 0,
          snowfall: 0,
          weather_code: 61,
          cloud_cover: 95,
          wind_speed_10m: 12,
          wind_direction_10m: 90,
        },
        hourly: {
          visibility: Array.from({ length: 24 }, (_, hour) => (hour === 16 ? 4200 : 10000)),
        },
        daily: {
          time: ["2026-12-15"],
          sunrise: ["2026-12-15T06:25"],
          sunset: ["2026-12-15T17:17"],
          daylight_duration: [39_120],
          temperature_2m_mean: [17.8],
          temperature_2m_min: [16.9],
          temperature_2m_max: [18.5],
        },
      },
      location,
      1_700_000_000_000,
    );
    expect(forecast).not.toBeNull();
    // 0.5 mm over 900 s (15 min) = 2.0 mm/hour.
    expect(forecast?.precipitationMmPerHour).toBeCloseTo(2.0, 5);
    expect(forecast?.visibilityM).toBe(4200);
    expect(forecast?.utcOffsetSeconds).toBe(25_200);
    expect(forecast?.sunriseHour).toBeCloseTo(6 + 25 / 60, 4);
    expect(forecast?.sunsetHour).toBeCloseTo(17 + 17 / 60, 4);
    expect(forecast?.polarMode).toBeNull();
    expect(parseOpenMeteoForecast({ invalid: true }, location, 0)).toBeNull();

    // High-latitude post-midnight sunset and polar day/night detection.
    const reykjavikSummer = parseOpenMeteoForecast(
      {
        utc_offset_seconds: 0,
        current: { time: "2026-06-20T12:00", temperature_2m: 11, weather_code: 1 },
        daily: {
          time: ["2026-06-20"],
          sunrise: ["2026-06-20T02:57"],
          sunset: ["2026-06-21T00:01"],
          daylight_duration: [75_840],
        },
      },
      location,
      1_700_000_000_000,
    );
    expect(reykjavikSummer?.sunsetHour).toBeCloseTo(24 + 1 / 60, 4);
    expect(reykjavikSummer?.polarMode).toBeNull();

    const tromsoPolarDay = parseOpenMeteoForecast(
      {
        current: { time: "2026-06-20T12:00", temperature_2m: 10, weather_code: 0 },
        daily: {
          time: ["2026-06-20"],
          sunrise: ["2026-06-20T00:00"],
          sunset: ["2026-06-21T00:00"],
          daylight_duration: [86_400],
        },
      },
      location,
      1_700_000_000_000,
    );
    expect(tromsoPolarDay?.polarMode).toBe("day");

    const tromsoPolarNight = parseOpenMeteoForecast(
      {
        current: { time: "2026-12-20T12:00", temperature_2m: -4, weather_code: 0 },
        daily: {
          time: ["2026-12-20"],
          sunrise: ["2026-12-20T00:00"],
          sunset: ["2026-12-20T00:00"],
          daylight_duration: [0],
        },
      },
      location,
      1_700_000_000_000,
    );
    expect(tromsoPolarNight?.polarMode).toBe("night");

    // Near-polar transition days (<=15 min or >=23h45m daylight) align cleanly with solar bounds.
    expect(
      parseOpenMeteoForecast(
        {
          current: { time: "2026-12-01T12:00", temperature_2m: -2, weather_code: 0 },
          daily: { time: ["2026-12-01"], daylight_duration: [600] },
        },
        location,
        1_700_000_000_000,
      )?.polarMode,
    ).toBe("night");
    expect(
      parseOpenMeteoForecast(
        {
          current: { time: "2026-06-01T12:00", temperature_2m: 9, weather_code: 0 },
          daily: { time: ["2026-06-01"], daylight_duration: [85_800] },
        },
        location,
        1_700_000_000_000,
      )?.polarMode,
    ).toBe("day");

    // Missing daily temperatures leave dailyMeanC null and skip regional synthetic snow.
    const noDailyForecast = parseOpenMeteoForecast(
      {
        current: { time: "2026-06-15T04:00", temperature_2m: 15, weather_code: 0 },
      },
      location,
      1_700_000_000_000,
    );
    expect(noDailyForecast?.dailyMeanC).toBeNull();
    expect(
      evaluateRegionalColdSnow(
        { temperatureC: 15, apparentTemperatureC: 15, dailyMeanC: null },
        DALAT_BASELINE,
      ).coldSnowActive,
    ).toBe(false);

    const archive = parseOpenMeteoArchive(
      { daily: { temperature_2m_mean: Array.from({ length: 400 }, () => 22) } },
      "21.00,105.75",
      1_700_000_000_000,
    );
    expect(archive?.annualMeanC).toBeCloseTo(22, 5);
    expect(parseIsoLocalHour("2026-12-15T06:30")).toBeCloseTo(6.5, 5);
    expect(parseIsoLocalHour("2026-06-21T00:01", "2026-06-20")).toBeCloseTo(24 + 1 / 60, 5);
    expect(parseIsoLocalHour("not-a-date")).toBeNull();
  });

  it("keeps wind direction, latitude fallback, and luminous focal palette bounds sane", () => {
    // Wind FROM East (90°) blows West (-), wind FROM West (270°) blows East (+).
    expect(windVectorToSkySpeed(20, 90)).toBeLessThan(0);
    expect(windVectorToSkySpeed(20, 270)).toBeGreaterThan(0);
    expect(Math.abs(windVectorToSkySpeed(15, 0))).toBeGreaterThan(0.3);

    const estTropical = estimateClimateBaselineForLatitude(10, 106, 0);
    const estPolar = estimateClimateBaselineForLatitude(64, -22, 0);
    expect(estTropical.annualMeanC).toBeGreaterThan(estPolar.annualMeanC + 15);
    expect(fallbackLocationForTimezone("Asia/Tokyo")?.label).toBe("Tokyo, Japan");

    // Thunderstorm at night must still maintain chromatic, luminous stops (never black hole).
    const storm = deriveSkyAtmosphere(
      makeSnapshot({ weatherCode: 95, cloudCover: 100, precipitationMmPerHour: 12 }),
      HANOI_BASELINE,
    );
    const stormPalette = weatherPaletteAt(22, storm);
    expect(stormPalette.sky[0]?.[0]).toBeGreaterThanOrEqual(0.2);
    expect(stormPalette.sky[4]?.[0]).toBeGreaterThanOrEqual(0.5);
    expect(stormPalette.sky[0]?.[1]).toBeGreaterThanOrEqual(0.08);

    // Controls always stay populated and well-formed in dark and light mode.
    const darkControls = skyControlColors({
      width: 260,
      dark: true,
      hour: 22,
      epochMs: Date.UTC(2026, 11, 15, 22, 0),
      atmosphere: storm,
    });
    expect(darkControls["--sky-ridge"]).toMatch(/^oklch\(/);
  });
});
