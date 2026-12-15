/** A colour as OKLCH lightness, chroma and hue. Hues past 360 keep neighbouring keys close. */
export type SkyColor = readonly [lightness: number, chroma: number, hue: number];

export interface SkyPalette {
  /** Five stops from the top of the sky down to the horizon. */
  readonly sky: readonly SkyColor[];
  readonly farRidge: SkyColor;
  /** How dark the sky is, from 0 in daylight to 1 at night. */
  readonly night: number;
}

interface SkyKey extends SkyPalette {
  readonly hour: number;
}

const NIGHT_KEY: SkyPalette = {
  sky: [
    [0.13, 0.05, 272],
    [0.16, 0.07, 270],
    [0.2, 0.08, 266],
    [0.25, 0.09, 260],
    [0.3, 0.09, 255],
  ],
  farRidge: [0.17, 0.06, 270],
  night: 1,
};

const SKY_KEYS: readonly SkyKey[] = [
  { hour: 0, ...NIGHT_KEY },
  { hour: 4.5, ...NIGHT_KEY },
  {
    hour: 5.5,
    sky: [
      [0.17, 0.07, 275],
      [0.26, 0.11, 290],
      [0.42, 0.15, 335],
      [0.62, 0.16, 385],
      [0.76, 0.14, 420],
    ],
    farRidge: [0.22, 0.09, 295],
    night: 0.6,
  },
  {
    hour: 6.5,
    sky: [
      [0.34, 0.12, 268],
      [0.48, 0.13, 295],
      [0.64, 0.14, 365],
      [0.78, 0.14, 410],
      [0.88, 0.11, 440],
    ],
    farRidge: [0.3, 0.1, 290],
    night: 0.1,
  },
  {
    hour: 8.5,
    sky: [
      [0.4, 0.16, 258],
      [0.48, 0.16, 252],
      [0.58, 0.14, 245],
      [0.7, 0.1, 235],
      [0.8, 0.06, 225],
    ],
    farRidge: [0.34, 0.11, 262],
    night: 0,
  },
  {
    hour: 13,
    sky: [
      [0.42, 0.18, 260],
      [0.5, 0.17, 254],
      [0.6, 0.15, 246],
      [0.72, 0.1, 236],
      [0.82, 0.06, 226],
    ],
    farRidge: [0.36, 0.12, 260],
    night: 0,
  },
  {
    hour: 16.5,
    sky: [
      [0.4, 0.16, 262],
      [0.48, 0.15, 264],
      [0.6, 0.12, 280],
      [0.75, 0.1, 410],
      [0.87, 0.1, 445],
    ],
    farRidge: [0.33, 0.11, 270],
    night: 0,
  },
  {
    hour: 18,
    sky: [
      [0.3, 0.12, 272],
      [0.4, 0.14, 295],
      [0.56, 0.16, 350],
      [0.72, 0.16, 395],
      [0.84, 0.13, 430],
    ],
    farRidge: [0.27, 0.1, 295],
    night: 0.15,
  },
  {
    hour: 19,
    sky: [
      [0.2, 0.09, 280],
      [0.3, 0.13, 300],
      [0.45, 0.17, 345],
      [0.66, 0.17, 390],
      [0.8, 0.14, 425],
    ],
    farRidge: [0.24, 0.1, 300],
    night: 0.7,
  },
  {
    hour: 20.5,
    sky: [
      [0.15, 0.06, 276],
      [0.2, 0.09, 282],
      [0.27, 0.11, 298],
      [0.36, 0.13, 325],
      [0.45, 0.13, 345],
    ],
    farRidge: [0.19, 0.07, 285],
    night: 1,
  },
  { hour: 22, ...NIGHT_KEY },
  { hour: 24, ...NIGHT_KEY },
];

const NIGHT_KEY_AT_MIDNIGHT: SkyKey = { hour: 0, ...NIGHT_KEY };

const mixColor = (from: SkyColor, to: SkyColor, amount: number): SkyColor => [
  from[0] + (to[0] - from[0]) * amount,
  from[1] + (to[1] - from[1]) * amount,
  from[2] + (to[2] - from[2]) * amount,
];

const wrapHour = (hour: number) => (hour >= 0 && hour < 24 ? hour : ((hour % 24) + 24) % 24);

const SUNRISE_HOUR = 6;
const SUNSET_HOUR = 18.5;

export type PolarMode = "day" | "night" | null;

export interface SolarHours {
  readonly sunriseHour: number | null;
  readonly sunsetHour: number | null;
  readonly polarMode?: PolarMode | undefined;
}

export interface LocalClock {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly dayNumber: number;
  readonly offsetSeconds: number;
}

/** Resolves calendar and clock components in the target UTC offset (or OS local zone when null). */
export function localClockAt(epochMs: number, utcOffsetSeconds: number | null): LocalClock {
  if (utcOffsetSeconds !== null && Number.isFinite(utcOffsetSeconds)) {
    const shifted = new Date(epochMs + utcOffsetSeconds * 1000);
    return {
      year: shifted.getUTCFullYear(),
      month: shifted.getUTCMonth(),
      day: shifted.getUTCDate(),
      hour:
        shifted.getUTCHours() +
        shifted.getUTCMinutes() / 60 +
        shifted.getUTCSeconds() / 3600 +
        shifted.getUTCMilliseconds() / 3_600_000,
      dayNumber: Math.floor((epochMs + utcOffsetSeconds * 1000) / 86_400_000),
      offsetSeconds: Math.round(utcOffsetSeconds),
    };
  }
  const date = new Date(epochMs);
  const offsetSeconds = -date.getTimezoneOffset() * 60;
  return {
    year: date.getFullYear(),
    month: date.getMonth(),
    day: date.getDate(),
    hour:
      date.getHours() +
      date.getMinutes() / 60 +
      date.getSeconds() / 3600 +
      date.getMilliseconds() / 3_600_000,
    dayNumber: Math.floor((epochMs + offsetSeconds * 1000) / 86_400_000),
    offsetSeconds,
  };
}

function normalizedSolarBounds(solar?: SolarHours): readonly [sunrise: number, sunset: number] {
  const sunrise = solar?.sunriseHour;
  const sunset = solar?.sunsetHour;
  if (
    sunrise === null ||
    sunrise === undefined ||
    sunset === null ||
    sunset === undefined ||
    !Number.isFinite(sunrise) ||
    !Number.isFinite(sunset)
  ) {
    return [SUNRISE_HOUR, SUNSET_HOUR];
  }
  const dayLength = sunset - sunrise;
  if (dayLength <= 0.25 || dayLength >= 23.75) {
    return [SUNRISE_HOUR, SUNSET_HOUR];
  }
  return [sunrise, sunset];
}

function solarProgressAt(
  hour: number,
  solar?: SolarHours,
): { readonly sun: boolean; readonly progress: number } {
  const wrapped = wrapHour(hour);
  if (solar?.polarMode === "night") {
    return { sun: false, progress: wrapHour(wrapped - 18) / 24 };
  }
  if (solar?.polarMode === "day") {
    // Midnight sun dips lowest at 00:00 and peaks at 12:00 without setting.
    const progress = wrapped / 24;
    return { sun: true, progress: 0.1 + 0.8 * progress };
  }
  const [sunrise, sunset] = normalizedSolarBounds(solar);
  const dayLength = sunset - sunrise;
  const nightLength = 24 - dayLength;
  // Support high-latitude summer sunsets past local midnight (sunset > 24).
  const candidate = wrapped < sunrise && wrapped + 24 <= sunset ? wrapped + 24 : wrapped;
  if (candidate >= sunrise && candidate <= sunset) {
    return { sun: true, progress: (candidate - sunrise) / dayLength };
  }
  const sinceSunset = (((wrapped - sunset) % 24) + 24) % 24;
  return { sun: false, progress: sinceSunset / nightLength };
}

/** Maps a local hour onto the canonical 6:00–18:30 solar cycle for real sunrise/sunset times. */
function solarPhaseHour(hour: number, solar?: SolarHours): number {
  if (solar?.polarMode === "night") return 1;
  if (solar?.polarMode === "day") {
    // Stay in daylight/golden-hour range across 24 hours: 7:00 at midnight up to 13:00 at noon.
    const noonWeight = 0.5 - 0.5 * Math.cos((wrapHour(hour) / 24) * 2 * Math.PI);
    return 7 + 6 * noonWeight;
  }
  const [sunrise, sunset] = normalizedSolarBounds(solar);
  if (sunrise === SUNRISE_HOUR && sunset === SUNSET_HOUR) return wrapHour(hour);
  const { sun, progress } = solarProgressAt(hour, solar);
  if (sun) {
    return SUNRISE_HOUR + progress * (SUNSET_HOUR - SUNRISE_HOUR);
  }
  return wrapHour(SUNSET_HOUR + progress * (24 - (SUNSET_HOUR - SUNRISE_HOUR)));
}

/** The sky's colours at a local hour, eased between the keys around it. */
export function skyPaletteAt(hour: number, solar?: SolarHours): SkyPalette {
  const wrapped = solarPhaseHour(hour, solar);
  const next = SKY_KEYS.findIndex((key) => key.hour > wrapped);
  const from = SKY_KEYS[next - 1] ?? NIGHT_KEY_AT_MIDNIGHT;
  const to = SKY_KEYS[next] ?? NIGHT_KEY_AT_MIDNIGHT;
  const linear = to.hour === from.hour ? 0 : (wrapped - from.hour) / (to.hour - from.hour);
  const eased = linear * linear * (3 - 2 * linear);
  return {
    sky: from.sky.map((color, index) => mixColor(color, to.sky[index] ?? color, eased)),
    farRidge: mixColor(from.farRidge, to.farRidge, eased),
    night: from.night + (to.night - from.night) * eased,
  };
}

/** Which body is up, and how far along its crossing it is, from 0 at rising to 1 at setting. */
export function skyBodyAt(
  hour: number,
  solar?: SolarHours,
): { readonly sun: boolean; readonly progress: number } {
  return solarProgressAt(hour, solar);
}

const SYNODIC_MONTH_DAYS = 29.530588;
const KNOWN_NEW_MOON_MS = Date.UTC(2000, 0, 6, 18, 14);

/** The moon's phase: 0 new, 0.5 full, back to new at 1. */
export function moonPhaseAt(epochMs: number): number {
  const months = (epochMs - KNOWN_NEW_MOON_MS) / 86_400_000 / SYNODIC_MONTH_DAYS;
  return months - Math.floor(months);
}

/** A small seeded generator (mulberry32), so a day or an event always draws the same way. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const SKY_EVENT_KINDS = [
  "flock",
  "wind",
  "balloon",
  "meteor",
  "satellite",
  "fireflies",
  "petals",
  "leaves",
  "snow",
  "aurora",
  "lanterns",
  "fireworks",
] as const;
export type SkyEventKind = (typeof SKY_EVENT_KINDS)[number];

export interface SkyEvent {
  readonly kind: SkyEventKind;
  /** Epoch seconds. */
  readonly startedAt: number;
  readonly seed: number;
}

/** What one local day is like: its cloud cover and its wind, in pixels a second, signed. */
export interface SkyWeather {
  readonly seed: number;
  readonly clouds: number;
  readonly wind: number;
}

const localDayNumber = (date: Date) =>
  Math.floor((date.getTime() - date.getTimezoneOffset() * 60_000) / 86_400_000);

let cachedWeatherDay: number | null = null;
let cachedWeather: SkyWeather | null = null;

export function skyWeatherAt(date: Date): SkyWeather {
  const seed = localDayNumber(date);
  if (cachedWeather !== null && cachedWeatherDay === seed) return cachedWeather;
  const random = seededRandom(seed);
  cachedWeatherDay = seed;
  cachedWeather = {
    seed,
    clouds: Math.floor(random() * 6),
    wind: (random() < 0.5 ? -1 : 1) * (0.5 + random() * 2.2),
  };
  return cachedWeather;
}

// A formatter keeps the zone it was built in, so it reads the local date as a UTC one.
const LUNAR_CALENDAR = (() => {
  try {
    return new Intl.DateTimeFormat("en-u-ca-chinese", {
      month: "numeric",
      day: "numeric",
      timeZone: "UTC",
    });
  } catch {
    return null;
  }
})();

let cachedLunarKey = "";
let cachedLunarValue: { readonly month: number; readonly day: number } | null = null;

function lunarDateOf(
  year: number,
  monthIndex: number,
  dayOfMonth: number,
): { readonly month: number; readonly day: number } | null {
  const key = `${year}-${monthIndex}-${dayOfMonth}`;
  if (key === cachedLunarKey) return cachedLunarValue;
  const localDate = new Date(Date.UTC(year, monthIndex, dayOfMonth, 12));
  const parts = LUNAR_CALENDAR?.formatToParts(localDate) ?? [];
  const month = parts.find((part) => part.type === "month")?.value ?? "";
  const day = Number(parts.find((part) => part.type === "day")?.value);
  // A leap month is written with a suffix ("6bis") and is not a festival month.
  const value =
    !/^\d+$/.test(month) || !Number.isInteger(day) ? null : { month: Number(month), day };
  cachedLunarKey = key;
  cachedLunarValue = value;
  return value;
}

export interface SkyEventWeatherContext {
  readonly live: boolean;
  readonly cloudCover: number;
  readonly fog: number;
  readonly rain: number;
  readonly snow: number;
  readonly thunder: boolean;
  readonly chill: number;
  readonly wind: number;
  readonly windSpeedKmh: number;
  readonly utcOffsetSeconds: number | null;
  readonly sunriseHour: number | null;
  readonly sunsetHour: number | null;
  readonly polarMode: PolarMode;
}

interface BaseSkyMoment {
  readonly hour: number;
  readonly month: number;
  readonly night: number;
  readonly wind: number;
  readonly newYear: boolean;
  readonly lanternNight: boolean;
  readonly auroraNight: boolean;
}

interface SkyMoment extends BaseSkyMoment {
  readonly weather?: SkyEventWeatherContext | undefined;
}

const skyMomentCache = new Map<string, BaseSkyMoment>();
const MAX_SKY_MOMENT_CACHE = 32;

function skyMomentAt(epochSeconds: number, weather?: SkyEventWeatherContext): SkyMoment {
  const epochMs = epochSeconds * 1000;
  const clock = localClockAt(epochMs, weather?.live ? weather.utcOffsetSeconds : null);
  const solar: SolarHours | undefined = weather
    ? {
        sunriseHour: weather.sunriseHour,
        sunsetHour: weather.sunsetHour,
        polarMode: weather.polarMode,
      }
    : undefined;
  const [sunrise, sunset] = normalizedSolarBounds(solar);
  const cacheKey = `${epochSeconds}|${clock.offsetSeconds}|${Math.round(sunrise * 10)}|${Math.round(sunset * 10)}|${solar?.polarMode ?? ""}`;
  let base = skyMomentCache.get(cacheKey);
  if (base === undefined) {
    const lunar = lunarDateOf(clock.year, clock.month, clock.day);
    const firstOfYear =
      (clock.month === 0 && clock.day === 1) || (lunar?.month === 1 && lunar.day === 1);
    // One night runs past midnight, so it is named after the day it began on.
    const nightNumber = localClockAt(
      epochMs - 12 * 3_600_000,
      weather?.live ? weather.utcOffsetSeconds : null,
    ).dayNumber;
    base = {
      hour: clock.hour,
      month: clock.month,
      night: skyPaletteAt(clock.hour, solar).night,
      wind: skyWeatherAt(new Date(epochMs)).wind,
      newYear: firstOfYear && clock.hour < 0.25,
      lanternNight:
        lunar?.day === 15 &&
        (lunar.month === 1 || lunar.month === 8) &&
        clock.hour >= 19 &&
        clock.hour < 23,
      auroraNight:
        (clock.hour >= 22 || clock.hour < 3) && seededRandom(nightNumber * 31 + 7)() < 0.25,
    };
    if (skyMomentCache.size >= MAX_SKY_MOMENT_CACHE) skyMomentCache.clear();
    skyMomentCache.set(cacheKey, base);
  }
  return weather ? { ...base, wind: weather.wind, weather } : base;
}

const isWetWeather = (moment: SkyMoment) =>
  Boolean(moment.weather?.live && (moment.weather.rain > 0.08 || moment.weather.thunder));
const isSkyObscured = (moment: SkyMoment) =>
  Boolean(
    moment.weather?.live &&
    (moment.weather.cloudCover > 0.72 ||
      moment.weather.fog > 0.5 ||
      moment.weather.rain > 0.08 ||
      moment.weather.thunder),
  );
const isColdWeather = (moment: SkyMoment) =>
  Boolean(moment.weather?.live && (moment.weather.snow > 0.08 || moment.weather.chill > 0.45));

const inMonths = (moment: SkyMoment, first: number, last: number) =>
  moment.month >= first && moment.month <= last;

interface SkyEventRule {
  /** Seconds in one slot. A slot holds at most one event of this kind. */
  readonly every: number;
  readonly lasts: number;
  /** The chance that a slot starting at this moment holds the event. */
  readonly chance: (moment: SkyMoment) => number;
}

const SKY_EVENT_RULES: Record<SkyEventKind, SkyEventRule> = {
  flock: {
    every: 180,
    lasts: 16,
    chance: (moment) => {
      if (isWetWeather(moment) || (moment.weather?.live && moment.weather.fog > 0.65)) return 0;
      return moment.night < 0.05 ? 0.4 : moment.night < 0.9 ? 0.9 : 0;
    },
  },
  wind: {
    every: 150,
    lasts: 2.8,
    chance: (moment) => {
      const strength = moment.weather?.live
        ? Math.min(3.4, moment.weather.windSpeedKmh / 11)
        : Math.abs(moment.wind);
      return strength * (moment.night < 0.5 ? 0.25 : 0.08);
    },
  },
  balloon: {
    every: 14_400,
    lasts: 90,
    chance: (moment) => {
      if (isSkyObscured(moment) || (moment.weather?.live && moment.weather.windSpeedKmh > 20)) {
        return 0;
      }
      return moment.night < 0.05 ? 0.5 : 0;
    },
  },
  meteor: {
    every: 600,
    lasts: 0.9,
    chance: (moment) => (isSkyObscured(moment) ? 0 : moment.night > 0.9 ? 0.7 : 0),
  },
  satellite: {
    every: 3600,
    lasts: 26,
    chance: (moment) =>
      !isSkyObscured(moment) &&
      moment.night > 0.5 &&
      ((moment.hour >= 19.5 && moment.hour < 21.5) || (moment.hour >= 4 && moment.hour < 5.5))
        ? 0.7
        : 0,
  },
  fireflies: {
    every: 900,
    lasts: 40,
    chance: (moment) =>
      !isWetWeather(moment) &&
      !isColdWeather(moment) &&
      inMonths(moment, 4, 7) &&
      moment.hour >= 18.5 &&
      moment.hour < 22.5
        ? 0.7
        : 0,
  },
  petals: {
    every: 240,
    lasts: 16,
    chance: (moment) =>
      !isWetWeather(moment) &&
      !isColdWeather(moment) &&
      inMonths(moment, 2, 3) &&
      moment.night < 0.5
        ? 0.6
        : 0,
  },
  leaves: {
    every: 240,
    lasts: 16,
    chance: (moment) =>
      !isWetWeather(moment) && inMonths(moment, 8, 10) && moment.night < 0.5 ? 0.6 : 0,
  },
  snow: {
    every: 900,
    lasts: 40,
    // When live weather is active, continuous meteorological & climate-relative snowfall handles snow.
    chance: (moment) => {
      if (moment.weather?.live) return 0;
      return moment.month === 11 || moment.month <= 1 ? 0.5 : 0;
    },
  },
  aurora: {
    every: 1800,
    lasts: 60,
    chance: (moment) => (!isSkyObscured(moment) && moment.auroraNight ? 0.6 : 0),
  },
  lanterns: {
    every: 75,
    lasts: 60,
    chance: (moment) =>
      !(moment.weather?.live && (moment.weather.rain > 0.45 || moment.weather.thunder)) &&
      moment.lanternNight
        ? 1
        : 0,
  },
  fireworks: {
    every: 12,
    lasts: 9,
    chance: (moment) =>
      !(moment.weather?.live && moment.weather.thunder) && moment.newYear ? 1 : 0,
  },
};

export const skyEventSeconds = (kind: SkyEventKind) => SKY_EVENT_RULES[kind].lasts;

/**
 * The events in the air at a time. Each kind's timeline is cut into slots, and a slot's number
 * alone decides whether it holds an event and when it starts, so nothing has to be remembered.
 */
export function skyEventsAt(epochSeconds: number, weather?: SkyEventWeatherContext): SkyEvent[] {
  const events: SkyEvent[] = [];
  SKY_EVENT_KINDS.forEach((kind, kindIndex) => {
    const rule = SKY_EVENT_RULES[kind];
    const slot = Math.floor(epochSeconds / rule.every);
    const random = seededRandom(Math.imul(slot, 2_654_435_761) + kindIndex * 7919);
    const startedAt = slot * rule.every + random() * (rule.every - rule.lasts);
    const roll = random();
    if (epochSeconds < startedAt || epochSeconds > startedAt + rule.lasts) return;
    if (roll >= rule.chance(skyMomentAt(startedAt, weather))) return;
    events.push({ kind, startedAt, seed: Math.floor(random() * 1_000_000) });
  });
  return events;
}
