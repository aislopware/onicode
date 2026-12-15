import { describe, expect, it } from "vite-plus/test";

import {
  localClockAt,
  moonPhaseAt,
  skyBodyAt,
  skyEventsAt,
  skyPaletteAt,
  type SkyEventKind,
} from "./sky";

/** Every kind of event that is in the air at some point in a stretch of local time. */
function kindsBetween(from: Date, hours: number): Set<SkyEventKind> {
  const kinds = new Set<SkyEventKind>();
  const start = from.getTime() / 1000;
  for (let seconds = 0; seconds < hours * 3600; seconds += 4) {
    for (const event of skyEventsAt(start + seconds)) kinds.add(event.kind);
  }
  return kinds;
}

describe("sky", () => {
  it("joins midnight to midnight and keeps night and day apart", () => {
    expect(skyPaletteAt(24)).toEqual(skyPaletteAt(0));
    expect(skyPaletteAt(-1)).toEqual(skyPaletteAt(23));
    expect(skyPaletteAt(1).night).toBe(1);
    expect(skyPaletteAt(13).night).toBe(0);
    expect(skyBodyAt(12.25)).toEqual({ sun: true, progress: 0.5 });
    expect(skyBodyAt(0.25)).toEqual({ sun: false, progress: 0.5 });
  });

  it("knows the moon's phase", () => {
    expect(moonPhaseAt(Date.UTC(2000, 0, 6, 18, 14))).toBe(0);
    // The full moon of 17 October 2024, 11:26 UTC.
    expect(moonPhaseAt(Date.UTC(2024, 9, 17, 11, 26))).toBeCloseTo(0.5, 1);
  });

  it("gives a moment the same events every time it is asked", () => {
    const dusk = new Date(2026, 5, 10, 19, 0).getTime() / 1000;
    for (let seconds = 0; seconds < 1800; seconds += 7) {
      expect(skyEventsAt(dusk + seconds)).toEqual(skyEventsAt(dusk + seconds));
    }
  });

  it("keeps each event to its hours and season", () => {
    const summerNight = kindsBetween(new Date(2026, 5, 10, 23, 0), 4);
    expect(summerNight).toContain("meteor");
    for (const kind of ["flock", "balloon", "petals", "leaves", "snow", "fireworks"] as const) {
      expect(summerNight).not.toContain(kind);
    }

    const summerDay = kindsBetween(new Date(2026, 5, 10, 9, 0), 8);
    expect(summerDay).toContain("flock");
    expect(summerDay).toContain("wind");
    for (const kind of ["meteor", "satellite", "aurora", "snow", "petals", "leaves"] as const) {
      expect(summerDay).not.toContain(kind);
    }

    expect(kindsBetween(new Date(2026, 5, 10, 19, 0), 3)).toContain("fireflies");
    expect(kindsBetween(new Date(2026, 2, 20, 9, 0), 3)).toContain("petals");
    expect(kindsBetween(new Date(2026, 9, 20, 9, 0), 3)).toContain("leaves");
    expect(kindsBetween(new Date(2026, 0, 20, 9, 0), 6)).toContain("snow");
  });

  it("celebrates the new year and the lantern nights", () => {
    expect(kindsBetween(new Date(2027, 0, 1, 0, 0), 0.2)).toContain("fireworks");
    expect(kindsBetween(new Date(2027, 0, 1, 0, 30), 2)).not.toContain("fireworks");
    // Lunar new year 2026 falls on 17 February; mid-autumn 2026 on 25 September.
    expect(kindsBetween(new Date(2026, 1, 17, 0, 0), 0.2)).toContain("fireworks");
    expect(kindsBetween(new Date(2026, 8, 25, 19, 30), 1)).toContain("lanterns");
    expect(kindsBetween(new Date(2026, 8, 24, 19, 30), 1)).not.toContain("lanterns");

    // Node re-resolves the default zone when TZ is assigned, like a renderer after the OS zone
    // changes. 19:30 at UTC-12 is already the next day almost everywhere else.
    const previous = process.env.TZ;
    process.env.TZ = "Etc/GMT+12";
    using _restore = {
      [Symbol.dispose]: () => {
        if (previous === undefined) delete process.env.TZ;
        else process.env.TZ = previous;
      },
    };
    expect(kindsBetween(new Date(2026, 8, 25, 19, 30), 1)).toContain("lanterns");
  });

  it("remaps sunrise and sunset to real local solar hours including high latitudes and polar cycles", () => {
    const winterHanoi = { sunriseHour: 6.4, sunsetHour: 17.3 };
    expect(skyBodyAt(6.4, winterHanoi)).toEqual({ sun: true, progress: 0 });
    expect(skyBodyAt(17.3, winterHanoi)).toEqual({ sun: true, progress: 1 });
    expect(skyBodyAt(11.85, winterHanoi).sun).toBe(true);
    expect(skyBodyAt(11.85, winterHanoi).progress).toBeCloseTo(0.5, 5);
    expect(skyBodyAt(18, winterHanoi).sun).toBe(false);
    // At real sunset (17.3), palette matches canonical 18:30 sunset transition.
    expect(skyPaletteAt(17.3, winterHanoi)).toEqual(skyPaletteAt(18.5));

    // Reykjavik midsummer: sunrise 02:57, sunset 00:01 the next morning (24 + 1/60).
    const reykjavikSummer = { sunriseHour: 2 + 57 / 60, sunsetHour: 24 + 1 / 60, polarMode: null };
    expect(skyBodyAt(12, reykjavikSummer).sun).toBe(true);
    expect(skyPaletteAt(12, reykjavikSummer).night).toBe(0);
    expect(skyBodyAt(0, reykjavikSummer).sun).toBe(true);
    expect(skyBodyAt(1.5, reykjavikSummer).sun).toBe(false);

    // Fairbanks December: short subarctic day (10:58-14:39) is preserved without distorting sunrise.
    const fairbanksWinter = {
      sunriseHour: 10 + 58 / 60,
      sunsetHour: 14 + 39 / 60,
      polarMode: null,
    };
    expect(skyBodyAt(10.5, fairbanksWinter).sun).toBe(false);
    expect(skyBodyAt(12.5, fairbanksWinter).sun).toBe(true);
    expect(skyBodyAt(15, fairbanksWinter).sun).toBe(false);

    // Tromsø polar day (midnight sun) and polar night.
    const polarDay = { sunriseHour: 0, sunsetHour: 24, polarMode: "day" as const };
    expect(skyBodyAt(0, polarDay).sun).toBe(true);
    expect(skyBodyAt(12, polarDay).sun).toBe(true);
    expect(skyPaletteAt(0, polarDay).night).toBeLessThan(0.1);
    expect(skyPaletteAt(12, polarDay).night).toBe(0);

    const polarNight = { sunriseHour: 0, sunsetHour: 0, polarMode: "night" as const };
    expect(skyBodyAt(12, polarNight).sun).toBe(false);
    expect(skyPaletteAt(12, polarNight).night).toBe(1);
  });

  it("uses the weather location clock for events when city and OS timezones differ", () => {
    // 18:00 UTC is 03:00 AM in Tokyo (UTC+9), even if OS is daytime UTC-4.
    const utcEvening = Date.UTC(2026, 5, 10, 18, 0);
    const tokyoClock = localClockAt(utcEvening, 9 * 3600);
    expect(tokyoClock.hour).toBeCloseTo(3, 5);
    expect(tokyoClock.day).toBe(11);

    const clearTokyo = {
      live: true,
      cloudCover: 0.05,
      fog: 0,
      rain: 0,
      snow: 0,
      thunder: false,
      chill: 0,
      wind: 1,
      windSpeedKmh: 8,
      utcOffsetSeconds: 9 * 3600,
      sunriseHour: 4.4,
      sunsetHour: 19.0,
      polarMode: null,
    };
    const kinds = new Set<SkyEventKind>();
    const startSec = Date.UTC(2026, 5, 10, 14, 0) / 1000; // 23:00..03:00 Tokyo time
    for (let seconds = 0; seconds < 4 * 3600; seconds += 0.5) {
      for (const event of skyEventsAt(startSec + seconds, clearTokyo)) kinds.add(event.kind);
    }
    expect(kinds).toContain("meteor");
    expect(kinds).not.toContain("flock");
  });

  it("adapts ambient sky events to live weather conditions", () => {
    const liveRain = {
      live: true,
      cloudCover: 0.95,
      fog: 0.2,
      rain: 0.7,
      snow: 0,
      thunder: false,
      chill: 0,
      wind: 2,
      windSpeedKmh: 24,
      utcOffsetSeconds: null,
      sunriseHour: 6,
      sunsetHour: 18.5,
      polarMode: null,
    };
    const start = new Date(2026, 0, 20, 9, 0).getTime() / 1000;
    const rainyKinds = new Set<SkyEventKind>();
    for (let seconds = 0; seconds < 6 * 3600; seconds += 4) {
      for (const event of skyEventsAt(start + seconds, liveRain)) rainyKinds.add(event.kind);
    }
    expect(rainyKinds).not.toContain("flock");
    expect(rainyKinds).not.toContain("balloon");
    expect(rainyKinds).not.toContain("snow");

    // Live warm clear winter day disables legacy calendar-only random snow.
    const liveClearWarm = {
      ...liveRain,
      cloudCover: 0.1,
      fog: 0,
      rain: 0,
      windSpeedKmh: 8,
    };
    const warmWinterKinds = new Set<SkyEventKind>();
    for (let seconds = 0; seconds < 6 * 3600; seconds += 4) {
      for (const event of skyEventsAt(start + seconds, liveClearWarm)) {
        warmWinterKinds.add(event.kind);
      }
    }
    expect(warmWinterKinds).not.toContain("snow");
    expect(warmWinterKinds).toContain("flock");
  });
});
