import { describe, expect, it } from "vite-plus/test";

import { ProviderDriverKind, ProviderInstanceId } from "@onicode/contracts/providerInstance";
import type { ServerProvider } from "@onicode/contracts/server";

import {
  applyUsageLimitsUpdate,
  resolveUsageLimitsAfterProbe,
  usageObservations,
  usageProbeTime,
} from "./usageLimits.ts";

const checkedAt = "2026-09-03T12:00:00.000Z";
const session = {
  id: "five_hour",
  kind: "session",
  label: "Session",
  usedPercent: 40,
  windowDurationMins: 300,
  resetsAt: "2026-09-03T14:00:00.000Z",
} as const;
const weekly = {
  id: "seven_day",
  kind: "weekly",
  label: "Weekly",
  usedPercent: 20,
  windowDurationMins: 10_080,
} as const;
const published = { checkedAt, windows: [session, weekly] };

describe("applyUsageLimitsUpdate", () => {
  it("returns the published object itself when no window moved", () => {
    const next = applyUsageLimitsUpdate({
      previous: published,
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: {
        windows: [
          { ...weekly },
          { id: "five_hour", kind: "session", label: "Session", usedPercent: 40 },
        ],
      },
    });
    expect(next).toBe(published);
    expect(
      applyUsageLimitsUpdate({
        previous: published,
        checkedAt,
        update: { windows: [{ ...weekly, overageAllowed: true }] },
      })?.windows.find((window) => window.id === weekly.id)?.overageAllowed,
    ).toBe(true);
    const scoped = { checkedAt, windows: [{ ...weekly, modelIds: ["opencode/a"] }] };
    const providerScoped = { checkedAt, windows: [{ ...weekly, providerIds: ["opencode"] }] };
    expect(
      applyUsageLimitsUpdate({
        previous: providerScoped,
        checkedAt,
        update: { windows: [{ ...weekly, providerIds: ["console-custom"] }] },
      })?.windows[0]?.providerIds,
    ).toEqual(["console-custom"]);
    expect(
      applyUsageLimitsUpdate({
        previous: scoped,
        checkedAt,
        update: { windows: [{ ...weekly, modelIds: ["opencode/a"] }] },
      }),
    ).toBe(scoped);
    expect(
      applyUsageLimitsUpdate({
        previous: scoped,
        checkedAt,
        update: { windows: [{ ...weekly, modelIds: ["opencode/b"] }] },
      })?.windows[0]?.modelIds,
    ).toEqual(["opencode/b"]);
  });

  it("upserts by id and keeps the reset a percent-only update omits", () => {
    const next = applyUsageLimitsUpdate({
      previous: published,
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: {
        windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 55 }],
      },
    });
    expect(next).not.toBe(published);
    expect(next).toEqual({
      checkedAt: "2026-09-03T12:00:05.000Z",
      windows: [{ ...session, usedPercent: 55 }, weekly],
    });
  });
});

describe("resolveUsageLimitsAfterProbe", () => {
  it("uses read order for windows while taking metadata from the successful probe", () => {
    const live = {
      checkedAt: "2026-09-03T12:00:05.000Z",
      windows: [
        { ...session, usedPercent: 95 },
        { ...weekly, usedPercent: 70 },
      ],
      resetCredits: { availableCount: 2 },
      externalUsage: { label: "Old dashboard", url: "https://example.com/old" },
    };
    const probed = {
      ...published,
      windows: [{ ...session, usedPercent: 0 }],
      resetCredits: { availableCount: 1 },
      externalUsage: { label: "Usage dashboard", url: "https://example.com/usage" },
    };

    expect(resolveUsageLimitsAfterProbe({ published: live, probed })).toEqual({
      ...probed,
      checkedAt: live.checkedAt,
      windows: live.windows,
    });

    const sameTime = { ...probed, checkedAt: live.checkedAt };
    const newer = { ...probed, checkedAt: "2026-09-03T12:00:06.000Z" };
    expect(resolveUsageLimitsAfterProbe({ published: live, probed: sameTime })).toEqual(sameTime);
    expect(resolveUsageLimitsAfterProbe({ published: live, probed: newer })).toEqual(newer);
  });

  it("keeps the last good windows through a failed probe but not an unsupported one", () => {
    const failed = { checkedAt, windows: [], unavailable: { reason: "probeFailed" as const } };
    const unsupported = { checkedAt, windows: [], unavailable: { reason: "unsupported" as const } };
    expect(resolveUsageLimitsAfterProbe({ published, probed: failed })).toBe(published);
    expect(resolveUsageLimitsAfterProbe({ published, probed: unsupported })).toBe(unsupported);
    expect(resolveUsageLimitsAfterProbe({ published: undefined, probed: failed })).toBe(failed);
  });

  it("keeps windows a partial or empty answer left out, until they reset", () => {
    const fable = { ...weekly, id: "seven_day_fable", resetsAt: "2026-09-08T00:00:00.000Z" };
    const full = { checkedAt, windows: [session, fable] };
    const partial = {
      checkedAt: "2026-09-03T12:05:00.000Z",
      windows: [{ ...session, usedPercent: 45 }],
    };
    const merged = resolveUsageLimitsAfterProbe({
      published: full,
      probed: partial,
      keepMissingWindows: true,
    });
    expect(merged).toEqual({ ...partial, windows: [...partial.windows, fable] });
    // The kept window was not measured again.
    expect(usageObservations(provider(merged))).toEqual([
      { startedAt: partial.checkedAt, windows: partial.windows, complete: true },
    ]);

    const empty = { checkedAt: "2026-09-03T12:05:00.000Z", windows: [] };
    expect(
      resolveUsageLimitsAfterProbe({ published: full, probed: empty, keepMissingWindows: true }),
    ).toBe(full);
    const afterReset = { checkedAt: "2026-09-08T00:00:01.000Z", windows: [] };
    expect(
      resolveUsageLimitsAfterProbe({
        published: full,
        probed: afterReset,
        keepMissingWindows: true,
      }),
    ).toBe(afterReset);
    expect(resolveUsageLimitsAfterProbe({ published: full, probed: partial })).toBe(partial);
  });
});

const provider = (usageLimits: ServerProvider["usageLimits"]): ServerProvider => ({
  instanceId: ProviderInstanceId.make("claudeAgent"),
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt,
  models: [],
  slashCommands: [],
  skills: [],
  ...(usageLimits ? { usageLimits } : {}),
});

describe("usageObservations", () => {
  it("dates a streamed window apart from the reading it joined", () => {
    const at = "2026-09-03T14:00:00.000Z";
    const streamed = { ...session, usedPercent: 51 };
    const limits = applyUsageLimitsUpdate({
      previous: { ...published, credentialFingerprint: "account-1" },
      checkedAt: at,
      update: { windows: [streamed] },
    });
    expect(usageObservations(provider(limits))).toEqual([
      { startedAt: checkedAt, windows: published.windows, complete: true },
      { startedAt: at, windows: [streamed], complete: false },
    ]);
    expect(usageProbeTime(provider(limits))).toBe(checkedAt);
    // The fingerprint identifies the account, so a stream event must not remove it.
    expect(limits?.credentialFingerprint).toBe("account-1");
  });
});
