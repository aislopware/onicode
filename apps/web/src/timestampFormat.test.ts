import { describe, expect, it, vi } from "vite-plus/test";

import {
  formatDateTimeTimestamp,
  formatDayAwareTimestamp,
  formatUpcomingTimestamp,
} from "./timestampFormat";

// Node re-resolves the default zone when TZ is assigned, like a renderer after the OS zone changes.
function useTimeZone(timeZone: string): Disposable {
  const previous = process.env.TZ;
  process.env.TZ = timeZone;
  return {
    [Symbol.dispose]: () => {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
    },
  };
}

describe("timestamps in an explicit time zone", () => {
  // 23:00 UTC on July 1 is 7 PM on July 1 in New York, whatever the host zone.
  const now = Date.parse("2026-07-01T23:00:00.000Z");
  const zone = "America/New_York";

  it("picks relative days from the calendar in that zone", () => {
    expect(formatUpcomingTimestamp("2026-07-02T00:30:00.000Z", "12-hour", now, zone)).not.toMatch(
      /tomorrow/,
    );
    expect(formatUpcomingTimestamp("2026-07-02T05:30:00.000Z", "12-hour", now, zone)).toMatch(
      /^tomorrow at /,
    );
    expect(formatDayAwareTimestamp("2026-07-01T03:30:00.000Z", "12-hour", now, zone)).toMatch(
      /^yesterday at /,
    );
  });
});

describe("timestamps after the system time zone changes", () => {
  // Built fresh with an explicit zone, so expectations follow the host locale but not a stale zone.

  it("renders a date and time in the new zone", () => {
    const monthEnd = "2026-10-31T20:00:00.000Z";
    const dateTimeIn = (timeZone: string) =>
      new Intl.DateTimeFormat(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
        hour12: true,
        timeZone,
      }).format(new Date(monthEnd));
    using _zone = useTimeZone("America/New_York");
    expect(formatDateTimeTimestamp(monthEnd, "12-hour")).toBe(dateTimeIn("America/New_York"));

    process.env.TZ = "Asia/Bangkok";
    expect(formatDateTimeTimestamp(monthEnd, "12-hour")).toBe(dateTimeIn("Asia/Bangkok"));
  });
});

describe("timestamps with seconds", () => {
  it("keeps the host system clock format when timestampFormat is locale", async () => {
    using _zone = useTimeZone("UTC");
    vi.stubGlobal("window", {
      desktopBridge: {
        getSystemLocale: () => "de-DE",
      },
    });
    try {
      vi.resetModules();
      const { formatTimestampWithSeconds } = await import("./timestampFormat");
      const iso = "2026-07-01T15:05:09.000Z";
      expect(formatTimestampWithSeconds(iso, "locale", "en-US")).toBe(
        new Intl.DateTimeFormat("en-US", {
          hour: "numeric",
          minute: "2-digit",
          second: "2-digit",
          hourCycle: "h23",
          timeZone: "UTC",
        }).format(new Date(iso)),
      );
      expect(formatTimestampWithSeconds(iso, "12-hour", "de-DE")).toBe(
        new Intl.DateTimeFormat("de-DE", {
          hour: "numeric",
          minute: "2-digit",
          second: "2-digit",
          hour12: true,
          timeZone: "UTC",
        }).format(new Date(iso)),
      );
      expect(formatTimestampWithSeconds(iso, "24-hour", "en-US")).toBe(
        new Intl.DateTimeFormat("en-US", {
          hour: "numeric",
          minute: "2-digit",
          second: "2-digit",
          hour12: false,
          timeZone: "UTC",
        }).format(new Date(iso)),
      );
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});
