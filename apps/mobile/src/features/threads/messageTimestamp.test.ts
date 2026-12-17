import { describe, expect, it, vi } from "vite-plus/test";

import { createMessageTimeFormatter } from "./messageTimestamp";

describe("createMessageTimeFormatter", () => {
  it("shows only the time for today, and the day and month for any earlier day", () => {
    const now = new Date(2026, 10, 8, 20, 0).getTime();
    const format = createMessageTimeFormatter(true, "en-US");
    expect(format(new Date(2026, 10, 8, 0, 5).toISOString(), now)).toBe("00:05");
    expect(format(new Date(2026, 10, 7, 23, 55).toISOString(), now)).toBe("11/7 23:55");
    expect(format(new Date(2025, 10, 5, 19, 17).toISOString(), now)).toBe("11/5/2025 19:17");
  });

  it("writes the date the formatting locale's way", () => {
    const now = new Date(2026, 10, 8, 20, 0).getTime();
    const format = createMessageTimeFormatter(true, "fr");
    expect(format(new Date(2026, 10, 7, 23, 55).toISOString(), now)).toBe("07/11 23:55");
  });

  it("follows a system time zone change", () => {
    const previous = process.env.TZ;
    const originalZone = previous ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    vi.useFakeTimers({ now: 0 });
    const sameDay = "2026-11-07T04:45:43.877Z";
    const earlierInWeek = "2026-11-04T20:00:00.000Z";
    const nowMs = Date.parse(sameDay);
    try {
      // Node re-resolves the default zone when TZ is assigned, like the OS zone changing.
      process.env.TZ = "America/New_York";
      const format24 = createMessageTimeFormatter(true, "en-US");
      expect(format24(sameDay, nowMs)).toBe("23:45");
      process.env.TZ = "Asia/Bangkok";
      vi.setSystemTime(Date.now() + 1_000);
      expect(format24(sameDay, nowMs)).toBe("11:45");
      expect(format24(earlierInWeek, nowMs)).toBe("11/5 03:00");
    } finally {
      vi.useRealTimers();
      // On Windows, deleting TZ alone leaves Node using the last assigned zone.
      process.env.TZ = originalZone;
      if (previous === undefined) delete process.env.TZ;
    }
  });

  it("follows the system clock preference over the locale's hour cycle", () => {
    const now = new Date(2026, 0, 1, 20, 0).getTime();
    const format24 = createMessageTimeFormatter(true, "en-US");
    expect(format24(new Date(2026, 0, 1, 15, 7).toISOString(), now)).toBe("15:07");
    expect(format24(new Date(2026, 0, 1, 0, 7).toISOString(), now)).toBe("00:07");
    const format12 = createMessageTimeFormatter(false, "en-GB");
    expect(format12(new Date(2026, 0, 1, 15, 7).toISOString(), now)).toMatch(/^3:07\spm$/i);
  });
});
