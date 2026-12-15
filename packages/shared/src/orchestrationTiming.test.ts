import { describe, expect, it } from "vite-plus/test";

import { deriveSubagentElapsedMs, formatDuration } from "./orchestrationTiming.ts";

describe("formatDuration", () => {
  it.each([
    [736_000, "12m 16s"],
    [3_660_000, "1h 1m 0s"],
  ])("formats %i milliseconds as %s", (durationMs, expected) => {
    expect(formatDuration(durationMs)).toBe(expected);
  });
});

describe("deriveSubagentElapsedMs", () => {
  const startedAt = "2026-09-21T12:00:00.000Z";
  const completedAt = "2026-09-21T12:00:10.000Z";
  const now = Date.parse("2026-09-21T13:00:00.000Z");
  it.each(["completed"] as const)(
    "does not count the age of %s work with unknown completion timing",
    (status) => {
      expect(deriveSubagentElapsedMs({ status, startedAt, completedAt: null }, now)).toBeNull();
      expect(deriveSubagentElapsedMs({ status, startedAt, completedAt }, now)).toBe(10_000);
    },
  );
  it("counts a resumed activation despite a stale previous completion timestamp", () => {
    expect(deriveSubagentElapsedMs({ status: "running", startedAt, completedAt }, now)).toBe(
      3_600_000,
    );
    expect(
      deriveSubagentElapsedMs({ status: "running", startedAt: null, completedAt: null }, now),
    ).toBeNull();
  });
  it("falls back to updatedAt for legacy idle subagent rows saved without completedAt", () => {
    const updatedAt = "2026-09-21T12:00:15.000Z";
    expect(
      deriveSubagentElapsedMs({ status: "idle", startedAt, completedAt: null, updatedAt }, now),
    ).toBe(15_000);
    expect(
      deriveSubagentElapsedMs({ status: "idle", startedAt, completedAt, updatedAt }, now),
    ).toBe(10_000);
    expect(
      deriveSubagentElapsedMs(
        { status: "completed", startedAt, completedAt: null, updatedAt },
        now,
      ),
    ).toBeNull();
  });
});
