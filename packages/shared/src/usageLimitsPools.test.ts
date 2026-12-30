import { ProviderDriverKind } from "@onicode/contracts/providerInstance";
import type { ProviderPoolHealthMarkSummary } from "@onicode/contracts/providerPool";
import type { ServerProviderUsageWindow } from "@onicode/contracts/providerUsageLimits";
import { describe, expect, it } from "vite-plus/test";

import { bindingUsageWindows, overlayPoolHealthOnUsageLimits } from "./usageLimits.ts";

const checkedAt = "2026-12-22T07:30:00.000Z";
const now = Date.parse("2026-12-22T07:45:00.000Z");
const nextWeek = "2026-12-27T22:00:00.000Z";
const claudeAgent = ProviderDriverKind.make("claudeAgent");
const antigravity = ProviderDriverKind.make("antigravity");

const usageWindow = (
  id: string,
  usedPercent: number,
  resetsAt = nextWeek,
): ServerProviderUsageWindow => ({
  id,
  kind: /five_hour|5h/.test(id) ? "session" : "weekly",
  label: id,
  usedPercent,
  resetsAt,
});
const mark = (
  overrides: Partial<ProviderPoolHealthMarkSummary>,
): ProviderPoolHealthMarkSummary => ({
  scope: "claude",
  kind: "quota_soft",
  state: "closed",
  until: "2026-12-22T08:00:00.000Z",
  strikes: 1,
  epoch: 1,
  ...overrides,
});

describe("bindingUsageWindows", () => {
  const ids = (
    driver: ProviderDriverKind,
    windows: ReadonlyArray<ServerProviderUsageWindow>,
    model: string | null,
  ) =>
    bindingUsageWindows(
      { driver, models: [], usageLimits: { checkedAt, windows } },
      model,
      now,
    ).map(({ id }) => id);

  it("counts a model-scoped Claude week only for its own model", () => {
    const windows = [
      usageWindow("five_hour", 10),
      usageWindow("seven_day", 20),
      usageWindow("seven_day_fable", 100),
      { ...usageWindow("monthly_spend", 100), kind: "monthly" as const },
    ];
    expect(ids(claudeAgent, windows, "claude-opus-5-6")).toEqual(["five_hour", "seven_day"]);
    expect(ids(claudeAgent, windows, "claude-fable-5-2")).toEqual([
      "five_hour",
      "seven_day",
      "seven_day_fable",
    ]);
    expect(ids(claudeAgent, windows, null)).toEqual(["five_hour", "seven_day"]);
  });

  it("reads the Antigravity meter of the model, or the freer one for the whole account", () => {
    const windows = [
      usageWindow("gemini-5h", 2),
      usageWindow("gemini-weekly", 40),
      usageWindow("3p-5h", 97),
      usageWindow("3p-weekly", 98),
    ];
    expect(ids(antigravity, windows, "claude-opus-5-6")).toEqual(["3p-5h", "3p-weekly"]);
    expect(ids(antigravity, windows, "gemini-4-neon")).toEqual(["gemini-5h", "gemini-weekly"]);
    expect(ids(antigravity, windows, null)).toEqual(["gemini-5h", "gemini-weekly"]);
  });
});

describe("overlayPoolHealthOnUsageLimits", () => {
  it("does not turn a short refusal into a spent week", () => {
    const limits = { checkedAt, windows: [usageWindow("seven_day", 29)] };
    expect(overlayPoolHealthOnUsageLimits(claudeAgent, limits, [mark({})], now)).toBe(limits);
  });

  it("keeps the shared session free when one model family is refused for longer", () => {
    const windows = [
      usageWindow("five_hour", 7, "2026-12-22T10:40:00.000Z"),
      usageWindow("seven_day", 51),
    ];
    const fable = mark({
      scope: "claude:fable",
      kind: "quota_hard",
      until: "2026-12-25T07:45:00Z",
    });
    const limits = { checkedAt, windows };
    expect(overlayPoolHealthOnUsageLimits(claudeAgent, limits, [fable], now)).toBe(limits);
    // A refusal that ends with the session is the session limit.
    const session = { ...fable, until: "2026-12-22T10:40:00.000Z" };
    expect(
      overlayPoolHealthOnUsageLimits(claudeAgent, limits, [session], now).windows.map(
        ({ usedPercent }) => usedPercent,
      ),
    ).toEqual([100, 51]);
  });
});
