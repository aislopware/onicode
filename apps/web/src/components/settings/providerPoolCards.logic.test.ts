import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderPoolId,
  TrimmedNonEmptyString,
  type ServerProvider,
} from "@onicode/contracts";
import { resolveEffectiveProviderPools } from "@onicode/shared/providerPools";
import { describe, expect, it } from "vite-plus/test";
import {
  applyPendingPoolMutations,
  computeReorderedMemberIds,
  findDuplicateProviderAccountGroups,
  formatCompactCountdown,
  resolveMemberHealthStatus,
  resolveMemberUsageMeters,
} from "./providerPoolCards.logic";

const NOW = Date.parse("2026-12-16T10:00:00.000Z");

function makeProvider(
  overrides: Omit<Partial<ServerProvider>, "instanceId"> & { readonly instanceId: string },
): ServerProvider {
  return {
    driver: ProviderDriverKind.make("antigravity"),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: {
      status: "authenticated",
      type: "oauth-personal",
      email: `${overrides.instanceId}@gmail.com`,
    },
    checkedAt: "2026-12-16T09:59:00.000Z",
    models: [{ slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    ...overrides,
    instanceId: ProviderInstanceId.make(overrides.instanceId),
  };
}

describe("providerPoolCards.logic", () => {
  it("applies optimistic mutations over implicit pools at 0ms", () => {
    const ag1 = makeProvider({ instanceId: "antigravity", displayName: "Personal" });
    const ag3 = makeProvider({ instanceId: "antigravity-3", displayName: "Family Ultra" });
    const poolId = ProviderPoolId.make("antigravity-accounts");

    const nextPools = applyPendingPoolMutations({
      pools: {},
      providers: [ag1, ag3],
      pending: [
        {
          clientOpId: "op-1",
          createdWithPools: {},
          input: {
            op: "setMemberTier",
            poolId,
            instanceId: ag3.instanceId,
            tier: "burn_first",
          },
        },
        {
          clientOpId: "op-2",
          createdWithPools: {},
          input: {
            op: "updatePoolPolicy",
            poolId,
            snapBackMode: "new_threads_only",
          },
        },
      ],
    });

    const resolved = resolveEffectiveProviderPools({
      settings: { providerPools: nextPools, projectSettingsOverrides: {} },
      providers: [ag1, ag3],
    });
    expect(resolved[0]?.members.find((m) => m.instanceId === ag3.instanceId)?.tier).toBe(
      "burn_first",
    );
    expect(resolved[0]?.snapBackMode).toBe("new_threads_only");
  });

  it("detects duplicate Google accounts sharing the same resolved identityHash", () => {
    const ag1 = makeProvider({
      instanceId: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal", email: "shared@gmail.com" },
    });
    const ag2 = makeProvider({
      instanceId: "antigravity-2",
      auth: { status: "authenticated", type: "oauth-personal", email: "shared@gmail.com" },
    });
    const ag3 = makeProvider({
      instanceId: "antigravity-3",
      auth: { status: "authenticated", type: "oauth-personal", email: "other@gmail.com" },
    });

    const duplicates = findDuplicateProviderAccountGroups([ag1, ag2, ag3]);
    expect(duplicates).toHaveLength(1);
    expect(duplicates[0]?.providers.map((p) => p.instanceId)).toEqual([
      ag1.instanceId,
      ag2.instanceId,
    ]);
  });

  it("overlays live closed poolHealth refusal onto stale green usage meters and computes countdown", () => {
    const ag3 = makeProvider({
      instanceId: "antigravity-3",
      usageLimits: {
        checkedAt: "2026-12-16T09:50:00.000Z",
        windows: [
          {
            id: "gemini-5h",
            kind: "session",
            label: "5h",
            usedPercent: 40,
            windowDurationMins: 300,
            resetsAt: "2026-12-16T10:01:30.000Z",
          },
          {
            id: "gemini-7d",
            kind: "weekly",
            label: "7d",
            usedPercent: 30,
            windowDurationMins: 10_080,
            resetsAt: "2026-12-20T09:00:00.000Z",
          },
        ],
      },
      poolHealth: [
        {
          scope: TrimmedNonEmptyString.make("gemini"),
          state: "closed",
          kind: "quota_hard",
          until: "2026-12-16T10:01:30.000Z",
          strikes: 1,
          epoch: 2,
        },
      ],
    });
    const ag1 = makeProvider({ instanceId: "antigravity" });
    const pool = resolveEffectiveProviderPools({
      settings: {
        providerPools: {
          [ProviderPoolId.make("antigravity-accounts")]: {
            driver: ProviderDriverKind.make("antigravity"),
            label: TrimmedNonEmptyString.make("Antigravity"),
            mode: "priority_drain",
            autoFailover: true,
            members: [
              { instanceId: ag3.instanceId, role: "primary", tier: "burn_first" },
              { instanceId: ag1.instanceId, role: "primary", tier: "balanced" },
            ],
          },
        },
        projectSettingsOverrides: {},
      },
      providers: [ag1, ag3],
    })[0]!;

    const meters = resolveMemberUsageMeters(ag3, NOW);
    expect(meters.quotaBlocked).toBe(true);
    expect(meters.sessionRemaining).toBe(0);
    expect(meters.weeklyRemaining).toBe(70);

    const bfMember = pool.members.find((m) => m.instanceId === ag3.instanceId)!;
    const health = resolveMemberHealthStatus(bfMember, NOW);
    expect(health.kind).toBe("exhausted_short");
    expect(health.isBurnFirst).toBe(true);
    expect(health.needsSecondTick).toBe(true);
    expect(formatCompactCountdown(90_000)).toBe("90s");
    expect(formatCompactCountdown(14 * 60_000)).toBe("14m");
  });

  it("preserves dormant members from other machines when dragging visible members", () => {
    const ag1 = makeProvider({ instanceId: "antigravity" });
    const ag2 = makeProvider({ instanceId: "antigravity-2" });
    const dormantId = ProviderInstanceId.make("antigravity-macbook");
    const poolId = ProviderPoolId.make("antigravity-accounts");
    const existingConfig = {
      driver: ProviderDriverKind.make("antigravity"),
      label: TrimmedNonEmptyString.make("Antigravity"),
      mode: "balanced_headroom" as const,
      autoFailover: true,
      members: [
        { instanceId: ag1.instanceId, role: "primary" as const, tier: "balanced" as const },
        { instanceId: dormantId, role: "primary" as const, tier: "balanced" as const },
        { instanceId: ag2.instanceId, role: "primary" as const, tier: "balanced" as const },
      ],
    };
    const pool = resolveEffectiveProviderPools({
      settings: { providerPools: { [poolId]: existingConfig }, projectSettingsOverrides: {} },
      providers: [ag1, ag2],
    })[0]!;

    const reordered = computeReorderedMemberIds({
      pool,
      existingConfig,
      sourceId: ag2.instanceId,
      targetId: ag1.instanceId,
      position: "before",
    });
    expect(reordered).toEqual([ag2.instanceId, ag1.instanceId, dormantId]);
  });
});
