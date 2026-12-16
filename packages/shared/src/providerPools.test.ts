import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderPoolConfig,
  ProviderPoolId,
  type ServerProvider,
  TrimmedNonEmptyString,
} from "@onicode/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  applyProviderPoolMutation,
  computeProviderIdentityHash,
  derivePoolHealthViewFromProvider,
  dynamicWeeklyReservePercent,
  earliestPoolResetAt,
  evaluateVoluntaryThreadMove,
  IMPLICIT_ANTIGRAVITY_POOL_ID,
  IMPLICIT_CLAUDE_MANAGED_POOL_ID,
  IMPLICIT_CLAUDE_PERSONAL_POOL_ID,
  isProviderEligibleForAutoPool,
  mergeProviderPoolsPreservingV2,
  providerAccountIdentityKey,
  providerAllowsFullBurn,
  providerHeadroom,
  rankPoolMembers,
  resolveBurnFirstSnapBackSuggestion,
  resolveEffectiveProviderPools,
  resolveLimitRecoveryPoolSuggestion,
} from "./providerPools.ts";
import { exhaustedUsageWindow } from "./usageLimits.ts";

const NOW = Date.parse("2026-12-12T10:00:00.000Z");

// Frozen v0.40 mobile schema: strict closed literals for mode & member role, ignoring additive fields.
const FrozenV040PoolMember = Schema.Struct({
  instanceId: ProviderInstanceId,
  role: Schema.Literals(["primary", "spillover", "manual_only"]),
});
const FrozenV040PoolConfig = Schema.Struct({
  driver: ProviderDriverKind,
  label: Schema.optional(TrimmedNonEmptyString),
  mode: Schema.Literals(["balanced_headroom", "priority_drain", "manual"]),
  autoFailover: Schema.Boolean,
  preferSameEgressZone: Schema.Boolean,
  softReservePercent: Schema.optional(Schema.Number),
  maxConcurrentRuns: Schema.optional(Schema.Number),
  members: Schema.Array(FrozenV040PoolMember),
});
const encodeProviderPoolConfig = Schema.encodeSync(ProviderPoolConfig);
const decodeFrozenV040PoolConfig = Schema.decodeUnknownSync(FrozenV040PoolConfig);

function makeProvider(
  overrides: Omit<Partial<ServerProvider>, "instanceId" | "driver"> & {
    readonly instanceId: string;
    readonly driver: string;
  },
): ServerProvider {
  const { instanceId, driver, ...rest } = overrides;
  return {
    displayName: instanceId,
    status: "ready",
    enabled: true,
    installed: true,
    availability: "available",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-12T09:58:00.000Z",
    version: "1.0.0",
    models: [],
    slashCommands: [],
    skills: [],
    ...rest,
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
  } as ServerProvider;
}

describe("providerPools", () => {
  it("excludes API-key / custom-endpoint Claude and API-key Antigravity from auto pools", () => {
    const claudeManaged = makeProvider({
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      auth: {
        status: "authenticated",
        type: "customEndpoint",
        endpoint: "http://127.0.0.1:41234",
      },
      managedPool: { pool: "main", egressZone: "default", countryCode: "VN" },
    });
    const claudeBedrock = makeProvider({
      instanceId: "claudeBedrock",
      driver: "claudeAgent",
      auth: { status: "authenticated", type: "bedrock" },
    });
    const codexApiKey = makeProvider({
      instanceId: "codexApi",
      driver: "codex",
      auth: { status: "authenticated", type: "apiKey" },
    });
    const claudeApiKey = makeProvider({
      instanceId: "claudeApi",
      driver: "claudeAgent",
      auth: { status: "authenticated", type: "apiKey" },
    });
    const claudeGateway = makeProvider({
      instanceId: "claudeOpenRouter",
      driver: "claudeAgent",
      auth: { status: "authenticated", endpoint: "https://openrouter.ai" },
    });
    const agyOauth = makeProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal", email: "a@gmail.com" },
    });
    const agyApiKey = makeProvider({
      instanceId: "antigravityKey",
      driver: "antigravity",
      auth: { status: "authenticated", type: "gemini-api-key" },
    });

    expect(isProviderEligibleForAutoPool(claudeManaged)).toBe(true);
    expect(isProviderEligibleForAutoPool(claudeBedrock)).toBe(false);
    expect(isProviderEligibleForAutoPool(codexApiKey)).toBe(false);
    expect(isProviderEligibleForAutoPool(claudeApiKey)).toBe(false);
    expect(isProviderEligibleForAutoPool(claudeGateway)).toBe(false);
    expect(isProviderEligibleForAutoPool(agyOauth)).toBe(true);
    expect(isProviderEligibleForAutoPool(agyApiKey)).toBe(false);
  });

  it("synthesizes implicit Managed Claude and Antigravity pools and deduplicates duplicate Google emails", () => {
    const main = makeProvider({
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      managedPool: { serverUrl: "https://cc.example.dev", pool: "main", egressZone: "default" },
    });
    const team = makeProvider({
      instanceId: "claudeTeam",
      driver: "claudeAgent",
      managedPool: { serverUrl: "https://cc.example.dev", pool: "team", egressZone: "default" },
    });
    const au = makeProvider({
      instanceId: "claudeAu",
      driver: "claudeAgent",
      managedPool: { serverUrl: "https://cc.example.dev", pool: "au", egressZone: "au" },
    });
    const agy1 = makeProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal", email: "user@gmail.com" },
    });
    const agy1Dup = makeProvider({
      instanceId: "antigravityDup",
      driver: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal", email: "USER@gmail.com" },
    });
    const agy2 = makeProvider({
      instanceId: "antigravity2",
      driver: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal", email: "second@gmail.com" },
    });

    const pools = resolveEffectiveProviderPools({
      settings: undefined,
      providers: [main, team, au, agy1, agy1Dup, agy2],
    });

    const claudePool = pools.find((p) => p.poolId === IMPLICIT_CLAUDE_MANAGED_POOL_ID);
    expect(claudePool?.mode).toBe("balanced_headroom");
    expect(claudePool?.autoFailover).toBe(true);
    expect(claudePool?.allowCrossZoneSpillover).toBe(false);
    expect(claudePool?.members.map((m) => m.instanceId)).toEqual([
      "claudeAgent",
      "claudeAu",
      "claudeTeam",
    ]);

    const agyPool = pools.find((p) => p.poolId === IMPLICIT_ANTIGRAVITY_POOL_ID);
    expect(agyPool?.mode).toBe("balanced_headroom");
    // Duplicate Google email is deduplicated out of the pool.
    expect(agyPool?.members.map((m) => m.instanceId)).toEqual(["antigravity", "antigravity2"]);
  });

  it("prefers same-zone failover (VN main -> team) before crossing regions (AU)", () => {
    const main = makeProvider({
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      managedPool: { serverUrl: "https://cc.example.dev", pool: "main", egressZone: "default" },
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 100 }],
      },
    });
    const au = makeProvider({
      instanceId: "claudeAu",
      driver: "claudeAgent",
      managedPool: { serverUrl: "https://cc.example.dev", pool: "au", egressZone: "au" },
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        windows: [{ id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 0 }],
      },
    });
    const team = makeProvider({
      instanceId: "claudeTeam",
      driver: "claudeAgent",
      managedPool: { serverUrl: "https://cc.example.dev", pool: "team", egressZone: "default" },
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        windows: [{ id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 40 }],
      },
    });

    const pools = resolveEffectiveProviderPools({
      settings: {
        providerPools: {
          [ProviderPoolId.make("claude-managed")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            mode: "priority_drain",
            autoFailover: true,
            preferSameEgressZone: true,
            members: [
              { instanceId: ProviderInstanceId.make("claudeAgent"), role: "primary" },
              { instanceId: ProviderInstanceId.make("claudeAu"), role: "primary" },
              { instanceId: ProviderInstanceId.make("claudeTeam"), role: "spillover" },
            ],
          },
        },
        projectSettingsOverrides: {},
      },
      providers: [main, au, team],
    });

    const ranked = rankPoolMembers({
      pool: pools[0]!,
      nowMs: NOW,
      currentInstanceId: ProviderInstanceId.make("claudeAgent"),
      preferredEgressZone: "default",
      purpose: "failover",
    });

    // Hard egress-zone filter blocks cross-region automatic failover by default (anti-linkage).
    expect(ranked.map((r) => r.member.instanceId)).toEqual(["claudeTeam"]);

    // When allowCrossZoneSpillover is explicitly opted in, AU becomes eligible as a lower-priority candidate.
    const crossZoneAllowed = rankPoolMembers({
      pool: { ...pools[0]!, allowCrossZoneSpillover: true },
      nowMs: NOW,
      currentInstanceId: ProviderInstanceId.make("claudeAgent"),
      preferredEgressZone: "default",
      purpose: "failover",
    });
    expect(crossZoneAllowed.map((r) => r.member.instanceId)).toEqual(["claudeAu", "claudeTeam"]);
  });

  it("computes model-family-aware Antigravity headroom and balances parallel delegates", () => {
    const agy1 = makeProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal", email: "a@gmail.com" },
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        windows: [
          { id: "gemini-5h", kind: "session", label: "Gemini", usedPercent: 95 },
          { id: "3p-5h", kind: "session", label: "3P", usedPercent: 10 },
        ],
      },
    });
    const agy2 = makeProvider({
      instanceId: "antigravity2",
      driver: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal", email: "b@gmail.com" },
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        windows: [
          { id: "gemini-5h", kind: "session", label: "Gemini", usedPercent: 20 },
          { id: "3p-5h", kind: "session", label: "3P", usedPercent: 80 },
        ],
      },
    });

    expect(providerHeadroom(agy1, NOW, "gemini-4-neon").headroomPercent).toBe(5);
    expect(providerHeadroom(agy1, NOW, "claude-opus-5-5").headroomPercent).toBe(90);

    const [pool] = resolveEffectiveProviderPools({
      settings: undefined,
      providers: [agy1, agy2],
    });

    const forGemini = rankPoolMembers({
      pool: pool!,
      model: "gemini-4-neon",
      nowMs: NOW,
      purpose: "delegate",
    });
    expect(forGemini[0]?.member.instanceId).toBe("antigravity2");

    const forClaude = rankPoolMembers({
      pool: pool!,
      model: "claude-opus-5-5",
      nowMs: NOW,
      purpose: "delegate",
    });
    expect(forClaude[0]?.member.instanceId).toBe("antigravity");

    // Soft reserve (90%) protects agy1 (95% used) from fresh Gemini delegates while agy2 has headroom.
    const protectedBySoftReserve = rankPoolMembers({
      pool: pool!,
      model: "gemini-4-neon",
      nowMs: NOW,
      activeRunsByInstance: new Map([[ProviderInstanceId.make("antigravity2"), 5]]),
      purpose: "delegate",
    });
    expect(protectedBySoftReserve[0]?.member.instanceId).toBe("antigravity2");

    // When both accounts are below soft reserve, active run penalty spreads concurrent delegates.
    const underLoad = rankPoolMembers({
      pool: pool!,
      model: "claude-opus-5-5",
      nowMs: NOW,
      activeRunsByInstance: new Map([[ProviderInstanceId.make("antigravity"), 5]]),
      purpose: "delegate",
    });
    expect(underLoad[0]?.member.instanceId).toBe("antigravity2");
  });

  it("finds earliest future reset across all non-manual pool members", () => {
    const p1 = makeProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal", email: "a@gmail.com" },
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        windows: [
          {
            id: "gemini-5h",
            kind: "session",
            label: "Gemini",
            usedPercent: 100,
            resetsAt: "2026-12-12T13:00:00.000Z",
          },
        ],
      },
    });
    const p2 = makeProvider({
      instanceId: "antigravity2",
      driver: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal", email: "b@gmail.com" },
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        windows: [
          {
            id: "gemini-5h",
            kind: "session",
            label: "Gemini",
            usedPercent: 100,
            resetsAt: "2026-12-12T10:45:00.000Z",
          },
        ],
      },
    });

    const [pool] = resolveEffectiveProviderPools({ settings: undefined, providers: [p1, p2] });
    expect(earliestPoolResetAt({ pool: pool!, model: "gemini-4-neon", nowMs: NOW })).toEqual({
      resetsAt: "2026-12-12T10:45:00.000Z",
      instanceId: "antigravity2",
    });
  });

  it("recommends the best healthy sibling account for 1-click limit recovery", () => {
    const main = makeProvider({
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      displayName: "Main",
      auth: { status: "authenticated", type: "customEndpoint", endpoint: "http://127.0.0.1:4100" },
      continuation: { groupKey: "claude:managed:https://scc.test:default" },
      managedPool: {
        serverUrl: "https://scc.test",
        pool: "main",
        egressZone: "default",
        countryCode: "VN",
        activeAccounts: 5,
      },
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        windows: [{ id: "five_hour", kind: "session", label: "5h", usedPercent: 100 }],
      },
    });
    const team = makeProvider({
      instanceId: "claudeTeam",
      driver: "claudeAgent",
      displayName: "Team",
      auth: { status: "authenticated", type: "customEndpoint", endpoint: "http://127.0.0.1:4100" },
      continuation: { groupKey: "claude:managed:https://scc.test:default" },
      managedPool: {
        serverUrl: "https://scc.test",
        pool: "team",
        egressZone: "default",
        countryCode: "VN",
        activeAccounts: 1,
      },
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        windows: [{ id: "five_hour", kind: "session", label: "5h", usedPercent: 40 }],
      },
    });
    const au = makeProvider({
      instanceId: "claudeAu",
      driver: "claudeAgent",
      displayName: "AU",
      auth: { status: "authenticated", type: "customEndpoint", endpoint: "http://127.0.0.1:4100" },
      continuation: { groupKey: "claude:managed:https://scc.test:au" },
      managedPool: {
        serverUrl: "https://scc.test",
        pool: "au",
        egressZone: "au",
        countryCode: "AU",
        activeAccounts: 1,
      },
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        windows: [{ id: "five_hour", kind: "session", label: "5h", usedPercent: 10 }],
      },
    });

    // Prefers same-zone Team over cross-zone AU and keeps in-zone continuation.
    const sameZoneSuggestion = resolveLimitRecoveryPoolSuggestion({
      currentSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-5-5",
      },
      providers: [main, team, au],
      nowMs: NOW,
    });
    expect(sameZoneSuggestion?.targetProvider.instanceId).toBe("claudeTeam");
    expect(sameZoneSuggestion?.headroomPercent).toBe(60);
    expect(sameZoneSuggestion?.crossesZone).toBe(false);
    expect(sameZoneSuggestion?.startsFreshSession).toBe(false);

    // When Team is also exhausted, recommends AU and flags cross-zone fresh session.
    const exhaustedTeam = {
      ...team,
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        windows: [{ id: "five_hour", kind: "session" as const, label: "5h", usedPercent: 100 }],
      },
    };
    const crossZoneSuggestion = resolveLimitRecoveryPoolSuggestion({
      currentSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-5-5",
      },
      providers: [main, exhaustedTeam, au],
      nowMs: NOW,
    });
    expect(crossZoneSuggestion?.targetProvider.instanceId).toBe("claudeAu");
    expect(crossZoneSuggestion?.headroomPercent).toBe(90);
    expect(crossZoneSuggestion?.crossesZone).toBe(true);
    expect(crossZoneSuggestion?.startsFreshSession).toBe(true);

    // Omits headroom percentage when target usage data is stale.
    const staleAu = {
      ...au,
      usageLimits: {
        checkedAt: "2026-12-12T08:00:00.000Z",
        windows: [{ id: "five_hour", kind: "session" as const, label: "5h", usedPercent: 10 }],
      },
    };
    const staleSuggestion = resolveLimitRecoveryPoolSuggestion({
      currentSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-5-5",
      },
      providers: [main, exhaustedTeam, staleAu],
      nowMs: NOW,
    });
    expect(staleSuggestion?.targetProvider.instanceId).toBe("claudeAu");
    expect(staleSuggestion?.stale).toBe(true);
    expect(staleSuggestion?.headroomPercent).toBeNull();
  });

  it("enforces strict 4-tier Burn First > Balanced > Reserve > Paused order with 0% Burn First barrier and no concurrency dilution", () => {
    const family = makeProvider({
      instanceId: "antigravity-3",
      driver: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal", email: "family@gmail.com" },
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        windows: [
          { id: "gemini-5h", kind: "session", label: "5h", usedPercent: 96 },
          { id: "gemini-weekly", kind: "weekly", label: "7d", usedPercent: 95 },
        ],
      },
    });
    const personal1 = makeProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal", email: "p1@gmail.com" },
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        windows: [{ id: "gemini-5h", kind: "session", label: "5h", usedPercent: 10 }],
      },
    });
    const backup = makeProvider({
      instanceId: "antigravity-2",
      driver: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal", email: "backup@gmail.com" },
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        windows: [{ id: "gemini-5h", kind: "session", label: "5h", usedPercent: 0 }],
      },
    });
    const paused = makeProvider({
      instanceId: "antigravity-4",
      driver: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal", email: "paused@gmail.com" },
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        windows: [{ id: "gemini-5h", kind: "session", label: "5h", usedPercent: 0 }],
      },
    });

    const [pool] = resolveEffectiveProviderPools({
      settings: {
        providerPools: {
          [ProviderPoolId.make("antigravity-accounts")]: {
            driver: ProviderDriverKind.make("antigravity"),
            mode: "priority_drain",
            autoFailover: true,
            members: [
              {
                instanceId: ProviderInstanceId.make("antigravity-3"),
                role: "primary",
                tier: "burn_first",
              },
              {
                instanceId: ProviderInstanceId.make("antigravity"),
                role: "primary",
                tier: "balanced",
              },
              {
                instanceId: ProviderInstanceId.make("antigravity-2"),
                role: "spillover",
                tier: "reserve",
              },
              {
                instanceId: ProviderInstanceId.make("antigravity-4"),
                role: "manual_only",
                tier: "paused",
              },
            ],
          },
        },
        projectSettingsOverrides: {},
      },
      providers: [family, personal1, backup, paused],
    });

    // Even at 96% used with 4 active runs, Burn First drains to 100% before touching Balanced/Reserve.
    const ranked = rankPoolMembers({
      pool: pool!,
      model: "gemini-4-neon",
      nowMs: NOW,
      activeRunsByInstance: new Map([[ProviderInstanceId.make("antigravity-3"), 4]]),
      purpose: "delegate",
    });
    expect(ranked.map((r) => r.member.instanceId)).toEqual([
      "antigravity-3",
      "antigravity",
      "antigravity-2",
    ]);
    expect(ranked[0]?.reasonCode).toBe("burn_first");
    expect(ranked[0]?.tierClass).toBe(0);

    // Utility traffic (titles/compaction) never enters Reserve.
    const utilityRanked = rankPoolMembers({
      pool: pool!,
      model: "gemini-4-neon",
      nowMs: NOW,
      purpose: "utility",
      workload: "utility",
    });
    expect(utilityRanked.map((r) => r.member.instanceId)).toEqual(["antigravity-3", "antigravity"]);
  });

  it("loosens 7d reserve monotonically and harvests expiring weekly quota before fresher siblings", () => {
    const sevenDaysMs = 7 * 24 * 60 * 60_000;
    expect(dynamicWeeklyReservePercent(NOW + sevenDaysMs, NOW, sevenDaysMs)).toBe(15);
    expect(dynamicWeeklyReservePercent(NOW + sevenDaysMs / 2, NOW, sevenDaysMs)).toBe(7.5);
    expect(dynamicWeeklyReservePercent(NOW + 12 * 60 * 60_000, NOW, sevenDaysMs)).toBe(3);

    const expiringSoon = makeProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal", email: "expiring@gmail.com" },
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        windows: [
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "7d",
            usedPercent: 60,
            resetsAt: DateTime.formatIso(DateTime.makeUnsafe(NOW + 10 * 60 * 60_000)),
          },
        ],
      },
    });
    const freshWeek = makeProvider({
      instanceId: "antigravity-2",
      driver: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal", email: "fresh@gmail.com" },
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        windows: [
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "7d",
            usedPercent: 10,
            resetsAt: DateTime.formatIso(DateTime.makeUnsafe(NOW + 6 * 24 * 60 * 60_000)),
          },
        ],
      },
    });
    const [pool] = resolveEffectiveProviderPools({
      settings: undefined,
      providers: [expiringSoon, freshWeek],
    });
    const ranked = rankPoolMembers({
      pool: pool!,
      model: "gemini-4-neon",
      nowMs: NOW,
      purpose: "new_thread",
    });
    expect(ranked[0]?.member.instanceId).toBe("antigravity");
    expect(ranked[0]?.reasonCode).toBe("balanced_expiring_quota");
  });

  it("ignores Claude monthly_spend at 100% when plan windows still have headroom (D17) and guards overage Burn First", () => {
    const claudeWithSpend = makeProvider({
      instanceId: "claude-personal-1",
      driver: "claudeAgent",
      auth: { status: "authenticated", type: "max", email: "a@example.com" },
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        overageState: "on",
        windows: [
          { id: "five_hour", kind: "session", label: "5h", usedPercent: 25 },
          { id: "seven_day", kind: "weekly", label: "7d", usedPercent: 40 },
          { id: "monthly_spend", kind: "monthly", label: "Monthly spend", usedPercent: 100 },
        ],
      },
    });
    const claudeZeroCap = makeProvider({
      instanceId: "claude-personal-2",
      driver: "claudeAgent",
      auth: { status: "authenticated", type: "max", email: "b@example.com" },
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        zeroSpendCap: true,
        overageState: "zero_cap",
        windows: [{ id: "five_hour", kind: "session", label: "5h", usedPercent: 98 }],
      },
    });

    expect(exhaustedUsageWindow(claudeWithSpend, NOW, "claude-opus-5-5")).toBeUndefined();
    expect(providerHeadroom(claudeWithSpend, NOW, "claude-opus-5-5").exhausted).toBe(false);
    expect(providerAllowsFullBurn(claudeWithSpend)).toBe(false);
    expect(providerAllowsFullBurn(claudeZeroCap)).toBe(true);

    // Synthesizes implicit personal Claude pool when 2+ personal subscription accounts exist.
    const pools = resolveEffectiveProviderPools({
      settings: undefined,
      providers: [claudeWithSpend, claudeZeroCap],
    });
    expect(pools.some((p) => p.poolId === IMPLICIT_CLAUDE_PERSONAL_POOL_ID)).toBe(true);
  });

  it("binds synced Burn First members by non-PII identityHash and downgrades mismatches safely", () => {
    const familyOnMacMini = makeProvider({
      instanceId: "antigravity-3",
      driver: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal", email: "family@gmail.com" },
    });
    const familyHash = computeProviderIdentityHash(providerAccountIdentityKey(familyOnMacMini));

    // On MacBook Pro, family account lives on `antigravity-1` while `antigravity-3` is personal.
    const familyOnMacBook = makeProvider({
      instanceId: "antigravity-1",
      driver: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal", email: "family@gmail.com" },
    });
    const personalOnMacBook = makeProvider({
      instanceId: "antigravity-3",
      driver: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal", email: "private@gmail.com" },
    });

    const [reboundPool] = resolveEffectiveProviderPools({
      settings: {
        providerPools: {
          [ProviderPoolId.make("antigravity-accounts")]: {
            driver: ProviderDriverKind.make("antigravity"),
            mode: "priority_drain",
            autoFailover: true,
            members: [
              {
                instanceId: ProviderInstanceId.make("antigravity-3"),
                role: "primary",
                tier: "burn_first",
                identityHash: familyHash,
              },
            ],
          },
        },
        projectSettingsOverrides: {},
      },
      providers: [familyOnMacBook, personalOnMacBook],
    });
    expect(reboundPool?.members[0]?.instanceId).toBe("antigravity-1");
    expect(reboundPool?.members[0]?.tier).toBe("burn_first");

    // If family account is absent on MacBook and `antigravity-3` holds a DIFFERENT verified account,
    // NEVER admit that unrelated local account into `familyHash`'s membership slot!
    const mismatchResolved = resolveEffectiveProviderPools({
      settings: {
        providerPools: {
          [ProviderPoolId.make("antigravity-accounts")]: {
            driver: ProviderDriverKind.make("antigravity"),
            mode: "priority_drain",
            autoFailover: true,
            members: [
              {
                instanceId: ProviderInstanceId.make("antigravity-3"),
                role: "primary",
                tier: "burn_first",
                identityHash: familyHash,
              },
            ],
          },
        },
        projectSettingsOverrides: {},
      },
      providers: [personalOnMacBook],
    });
    expect(mismatchResolved).toHaveLength(0);

    // If local `antigravity-3` has not resolved its account identity yet (cold boot before email
    // probe), allow temporary fallback but downgrade `burn_first` safely to `balanced`.
    const unresolvedOnBoot = makeProvider({
      instanceId: "antigravity-3",
      driver: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal" },
    });
    const [downgradedPool] = resolveEffectiveProviderPools({
      settings: {
        providerPools: {
          [ProviderPoolId.make("antigravity-accounts")]: {
            driver: ProviderDriverKind.make("antigravity"),
            mode: "priority_drain",
            autoFailover: true,
            members: [
              {
                instanceId: ProviderInstanceId.make("antigravity-3"),
                role: "primary",
                tier: "burn_first",
                identityHash: familyHash,
              },
            ],
          },
        },
        projectSettingsOverrides: {},
      },
      providers: [unresolvedOnBoot],
    });
    expect(downgradedPool?.members[0]?.tier).toBe("balanced");
    expect(downgradedPool?.members[0]?.identityMismatch).toBe(true);
  });

  it("enforces Cold-Cache, Fidelity, and Epoch invariants on voluntary Snap-Back", () => {
    const family = makeProvider({
      instanceId: "antigravity-3",
      driver: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal", email: "family@gmail.com" },
    });
    const personal = makeProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal", email: "personal@gmail.com" },
    });
    const [pool] = resolveEffectiveProviderPools({
      settings: {
        providerPools: {
          [ProviderPoolId.make("antigravity-accounts")]: {
            driver: ProviderDriverKind.make("antigravity"),
            mode: "priority_drain",
            autoFailover: true,
            snapBackMode: "next_turn",
            members: [
              {
                instanceId: ProviderInstanceId.make("antigravity-3"),
                role: "primary",
                tier: "burn_first",
              },
              {
                instanceId: ProviderInstanceId.make("antigravity"),
                role: "primary",
                tier: "balanced",
              },
            ],
          },
        },
        projectSettingsOverrides: {},
      },
      providers: [family, personal],
    });
    const ranked = rankPoolMembers({ pool: pool!, nowMs: NOW, purpose: "next_turn" });
    const burnCandidate = ranked[0]!;
    const balancedCandidate = ranked[1]!;

    // Warm prompt cache on B-born thread: never move voluntarily.
    expect(
      evaluateVoluntaryThreadMove({
        currentInstanceId: ProviderInstanceId.make("antigravity"),
        bestCandidate: burnCandidate,
        currentCandidate: balancedCandidate,
        currentUnusable: false,
        snapBackMode: "next_turn",
        sameContinuationKey: false,
        targetHasNativeThread: false,
        contextFitsHandoffBudget: true,
        promptCacheWarm: true,
        alreadyMovedInEpoch: false,
      }).shouldMove,
    ).toBe(false);

    // Cold cache + fits handoff budget: snap back to Burn First!
    expect(
      evaluateVoluntaryThreadMove({
        currentInstanceId: ProviderInstanceId.make("antigravity"),
        bestCandidate: burnCandidate,
        currentCandidate: balancedCandidate,
        currentUnusable: false,
        snapBackMode: "next_turn",
        sameContinuationKey: false,
        targetHasNativeThread: false,
        contextFitsHandoffBudget: true,
        promptCacheWarm: false,
        alreadyMovedInEpoch: false,
      }),
    ).toEqual({ shouldMove: true, reasonCode: "snap_back_burn_first", suggestBanner: false });

    // Existing native thread on A (A->B->A delta): snap back immediately even if B is warm!
    expect(
      evaluateVoluntaryThreadMove({
        currentInstanceId: ProviderInstanceId.make("antigravity"),
        bestCandidate: burnCandidate,
        currentCandidate: balancedCandidate,
        currentUnusable: false,
        snapBackMode: "next_turn",
        sameContinuationKey: false,
        targetHasNativeThread: true,
        contextFitsHandoffBudget: false,
        promptCacheWarm: true,
        alreadyMovedInEpoch: false,
      }),
    ).toEqual({ shouldMove: true, reasonCode: "snap_back_delta", suggestBanner: false });

    // Deep B-born thread exceeding handoff budget: stay safe on B and suggest banner instead of silent loss.
    expect(
      evaluateVoluntaryThreadMove({
        currentInstanceId: ProviderInstanceId.make("antigravity"),
        bestCandidate: burnCandidate,
        currentCandidate: balancedCandidate,
        currentUnusable: false,
        snapBackMode: "next_turn",
        sameContinuationKey: false,
        targetHasNativeThread: false,
        contextFitsHandoffBudget: false,
        promptCacheWarm: false,
        alreadyMovedInEpoch: false,
      }),
    ).toEqual({ shouldMove: false, reasonCode: "warm_cache_kept", suggestBanner: true });

    // Already moved in this epoch: never oscillate!
    expect(
      evaluateVoluntaryThreadMove({
        currentInstanceId: ProviderInstanceId.make("antigravity"),
        bestCandidate: burnCandidate,
        currentCandidate: balancedCandidate,
        currentUnusable: false,
        snapBackMode: "next_turn",
        sameContinuationKey: true,
        targetHasNativeThread: true,
        contextFitsHandoffBudget: true,
        promptCacheWarm: false,
        alreadyMovedInEpoch: true,
      }).shouldMove,
    ).toBe(false);

    // Unproven canary or 0%-headroom Burn First: NEVER voluntarily migrate a healthy thread (or suggest banner)!
    expect(
      evaluateVoluntaryThreadMove({
        currentInstanceId: ProviderInstanceId.make("antigravity"),
        bestCandidate: { ...burnCandidate, isCanary: true, reasonCode: "burn_first_canary" },
        currentCandidate: balancedCandidate,
        currentUnusable: false,
        snapBackMode: "next_turn",
        sameContinuationKey: true,
        targetHasNativeThread: true,
        contextFitsHandoffBudget: true,
        promptCacheWarm: false,
        alreadyMovedInEpoch: false,
      }),
    ).toEqual({ shouldMove: false, reasonCode: "warm_cache_kept", suggestBanner: false });

    expect(
      evaluateVoluntaryThreadMove({
        currentInstanceId: ProviderInstanceId.make("antigravity"),
        bestCandidate: {
          ...burnCandidate,
          headroom: { ...burnCandidate.headroom, headroomPercent: 0 },
        },
        currentCandidate: balancedCandidate,
        currentUnusable: false,
        snapBackMode: "new_threads_only",
        sameContinuationKey: true,
        targetHasNativeThread: true,
        contextFitsHandoffBudget: true,
        promptCacheWarm: false,
        alreadyMovedInEpoch: false,
      }),
    ).toEqual({ shouldMove: false, reasonCode: "warm_cache_kept", suggestBanner: false });
  });

  it("preserves frozen v0.40 wire compatibility and protects v2.2 fields from legacy mobile whole-pool writes (D14)", () => {
    const p1 = makeProvider({
      instanceId: "antigravity-3",
      driver: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal", email: "thangleez102@gmail.com" },
    });
    const p2 = makeProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal", email: "private@gmail.com" },
    });
    const p3 = makeProvider({
      instanceId: "antigravity-2",
      driver: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal", email: "backup@gmail.com" },
    });

    const created = applyProviderPoolMutation({
      providerPools: {},
      providers: [p1, p2, p3],
      mutation: {
        op: "createPool",
        poolId: IMPLICIT_ANTIGRAVITY_POOL_ID,
        driver: ProviderDriverKind.make("antigravity"),
        label: TrimmedNonEmptyString.make("Antigravity Accounts"),
        members: [
          { instanceId: p1.instanceId },
          { instanceId: p2.instanceId },
          { instanceId: p3.instanceId },
        ],
      },
    });
    const withBurn = applyProviderPoolMutation({
      providerPools: created.providerPools,
      providers: [p1, p2, p3],
      mutation: {
        op: "setMemberTier",
        poolId: created.poolId,
        instanceId: p1.instanceId,
        tier: "burn_first",
      },
    });
    const withPaused = applyProviderPoolMutation({
      providerPools: withBurn.providerPools,
      providers: [p1, p2, p3],
      mutation: {
        op: "setMemberTier",
        poolId: created.poolId,
        instanceId: p3.instanceId,
        tier: "paused",
      },
    });
    const withOptions = applyProviderPoolMutation({
      providerPools: withPaused.providerPools,
      providers: [p1, p2, p3],
      mutation: {
        op: "updatePoolPolicy",
        poolId: created.poolId,
        allowCrossZoneSpillover: true,
        snapBackMode: "next_turn",
      },
    });

    const v2Pool = withOptions.pool!;
    // 1. Current schema round-trips cleanly.
    const encoded = encodeProviderPoolConfig(v2Pool);
    // 2. Frozen v0.40 client decodes cleanly (every legacy literal is strictly valid!).
    const decodedByV040 = decodeFrozenV040PoolConfig(encoded);
    expect(decodedByV040.mode).toBe("priority_drain");
    expect(decodedByV040.members.map((m) => [m.instanceId, m.role])).toEqual([
      ["antigravity-3", "primary"],
      ["antigravity", "primary"],
      ["antigravity-2", "manual_only"],
    ]);

    // 3. When legacy v0.40 writes back the stripped pool (without tier/identityHash/snapBackMode/allowCrossZoneSpillover),
    // mergeProviderPoolsPreservingV2 preserves all v2.2 metadata intact!
    const merged = mergeProviderPoolsPreservingV2(withOptions.providerPools, {
      [created.poolId]: decodedByV040 as unknown as ProviderPoolConfig,
    });
    const preserved = merged[created.poolId]!;
    expect(preserved.allowCrossZoneSpillover).toBe(true);
    expect(preserved.snapBackMode).toBe("next_turn");
    expect(preserved.members[0]?.tier).toBe("burn_first");
    expect(preserved.members[0]?.identityHash).toBe(
      computeProviderIdentityHash(providerAccountIdentityKey(p1)),
    );
    expect(preserved.members[2]?.tier).toBe("paused");
  });

  it("handles all 8 atomic applyProviderPoolMutation ops deterministically and guards Managed Claude from burn_first", () => {
    const agy1 = makeProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal", email: "a@gmail.com" },
    });
    const agy2 = makeProvider({
      instanceId: "antigravity-2",
      driver: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal", email: "b@gmail.com" },
    });
    const claudeMain = makeProvider({
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      managedPool: { pool: "main", egressZone: "default" },
    });

    const s1 = applyProviderPoolMutation({
      providerPools: {},
      providers: [agy1, agy2],
      mutation: {
        op: "createPool",
        poolId: IMPLICIT_ANTIGRAVITY_POOL_ID,
        driver: ProviderDriverKind.make("antigravity"),
        label: TrimmedNonEmptyString.make("Antigravity"),
        members: [{ instanceId: agy1.instanceId }],
      },
    });
    expect(s1.pool?.members.map((m) => m.instanceId)).toEqual(["antigravity"]);

    const s2 = applyProviderPoolMutation({
      providerPools: s1.providerPools,
      providers: [agy1, agy2],
      mutation: {
        op: "enrollMember",
        poolId: s1.poolId,
        instanceId: agy2.instanceId,
        tier: "reserve",
      },
    });
    expect(s2.pool?.members.map((m) => [m.instanceId, m.tier, m.role])).toEqual([
      ["antigravity", "balanced", "primary"],
      ["antigravity-2", "reserve", "spillover"],
    ]);

    const s2b = applyProviderPoolMutation({
      providerPools: s2.providerPools,
      providers: [agy1, agy2],
      mutation: {
        op: "updateMember",
        poolId: s1.poolId,
        instanceId: agy2.instanceId,
        maxConcurrentRuns: 2,
      },
    });
    expect(s2b.pool?.members[1]?.maxConcurrentRuns).toBe(2);

    const s3 = applyProviderPoolMutation({
      providerPools: s2b.providerPools,
      providers: [agy1, agy2],
      mutation: {
        op: "reorderMembers",
        poolId: s1.poolId,
        orderedInstanceIds: [agy2.instanceId, agy1.instanceId],
      },
    });
    expect(s3.pool?.members.map((m) => m.instanceId)).toEqual(["antigravity-2", "antigravity"]);

    const s4 = applyProviderPoolMutation({
      providerPools: s3.providerPools,
      providers: [agy1, agy2],
      mutation: {
        op: "removeMember",
        poolId: s1.poolId,
        instanceId: agy2.instanceId,
      },
    });
    expect(s4.pool?.members.map((m) => m.instanceId)).toEqual(["antigravity"]);

    const s5 = applyProviderPoolMutation({
      providerPools: s4.providerPools,
      providers: [agy1, agy2],
      mutation: {
        op: "deletePool",
        poolId: s1.poolId,
      },
    });
    expect(s5.pool).toBeNull();
    expect(s5.providerPools[s1.poolId]).toBeUndefined();

    // Managed Claude pool clamps burn_first to balanced (SCC owns intra-pool placement).
    const cm1 = applyProviderPoolMutation({
      providerPools: {},
      providers: [claudeMain],
      mutation: {
        op: "createPool",
        poolId: IMPLICIT_CLAUDE_MANAGED_POOL_ID,
        driver: ProviderDriverKind.make("claudeAgent"),
        label: TrimmedNonEmptyString.make("Claude Managed"),
        members: [{ instanceId: claudeMain.instanceId }],
      },
    });
    const cm2 = applyProviderPoolMutation({
      providerPools: cm1.providerPools,
      providers: [claudeMain],
      mutation: {
        op: "setMemberTier",
        poolId: IMPLICIT_CLAUDE_MANAGED_POOL_ID,
        instanceId: claudeMain.instanceId,
        tier: "burn_first",
      },
    });
    expect(cm2.pool?.members[0]?.tier).toBe("balanced");
  });

  it("property gate: dynamicWeeklyReservePercent is monotonically non-increasing as reset approaches", () => {
    const windowMs = 7 * 24 * 60 * 60_000;
    let previous = Infinity;
    for (let hoursLeft = 168; hoursLeft >= 0; hoursLeft -= 1) {
      const reserve = dynamicWeeklyReservePercent(NOW + hoursLeft * 60 * 60_000, NOW, windowMs);
      expect(reserve).toBeLessThanOrEqual(previous);
      expect(reserve).toBeGreaterThanOrEqual(3);
      expect(reserve).toBeLessThanOrEqual(15);
      previous = reserve;
    }
    expect(dynamicWeeklyReservePercent(NOW + windowMs, NOW, windowMs)).toBe(15);
    expect(dynamicWeeklyReservePercent(NOW, NOW, windowMs)).toBe(3);
  });

  it("enforces hard egress-zone isolation across automatic purposes and exact identityHash precedence across machines", () => {
    const nowIso = "2026-12-12T10:00:00.000Z";
    const claudeMain = makeProvider({
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      managedPool: { pool: "main", egressZone: "default", serverUrl: "https://scc.example" },
      usageLimits: {
        checkedAt: nowIso,
        windows: [{ id: "five_hour", kind: "session", label: "5h", usedPercent: 100 }],
      },
    });
    const claudeAu = makeProvider({
      instanceId: "claude-au",
      driver: "claudeAgent",
      managedPool: { pool: "au", egressZone: "au", serverUrl: "https://scc.example" },
      usageLimits: {
        checkedAt: nowIso,
        windows: [{ id: "five_hour", kind: "session", label: "5h", usedPercent: 5 }],
      },
    });
    const [managedPool] = resolveEffectiveProviderPools({
      settings: { providerPools: {}, projectSettingsOverrides: {} },
      providers: [claudeMain, claudeAu],
    });
    expect(managedPool?.allowCrossZoneSpillover).toBe(false);
    const ranked = rankPoolMembers({
      pool: managedPool!,
      nowMs: NOW,
      purpose: "next_turn",
      preferredEgressZone: "default",
    });
    const auCandidate = ranked.find((c) => c.member.provider.instanceId === "claude-au");
    expect(auCandidate).toBeUndefined();

    // Cross-machine identityHash collision: exact identityHash match MUST beat stale instanceId fallback
    // so a paused account is never accidentally reactivated by another member's slot id.
    const localAgy2 = makeProvider({
      instanceId: "antigravity-2",
      driver: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal", email: "paused@gmail.com" },
    });
    const pausedHash = computeProviderIdentityHash(providerAccountIdentityKey(localAgy2));
    const otherHash = computeProviderIdentityHash(
      providerAccountIdentityKey(
        makeProvider({
          instanceId: "antigravity-9",
          driver: "antigravity",
          auth: {
            status: "authenticated",
            type: "oauth-personal",
            email: "other-machine@gmail.com",
          },
        }),
      ),
    );
    const [resolvedCrossMachine] = resolveEffectiveProviderPools({
      settings: {
        providerPools: {
          [IMPLICIT_ANTIGRAVITY_POOL_ID]: {
            driver: ProviderDriverKind.make("antigravity"),
            mode: "priority_drain",
            autoFailover: true,
            members: [
              // Stale slot id "antigravity-2" belonging to OTHER account on another machine!
              {
                instanceId: ProviderInstanceId.make("antigravity-2"),
                identityHash: otherHash,
                role: "primary",
                tier: "burn_first",
              },
              // Exact identityHash match for local "antigravity-2" which IS paused!
              {
                instanceId: ProviderInstanceId.make("antigravity-7"),
                identityHash: pausedHash,
                role: "manual_only",
                tier: "paused",
              },
            ],
          },
        },
        projectSettingsOverrides: {},
      },
      providers: [localAgy2],
    });
    expect(resolvedCrossMachine?.members).toHaveLength(1);
    expect(resolvedCrossMachine?.members[0]?.provider.instanceId).toBe("antigravity-2");
    expect(resolvedCrossMachine?.members[0]?.tier).toBe("paused");
    expect(resolvedCrossMachine?.members[0]?.role).toBe("manual_only");

    // createPool with an explicit poolId that already exists never silently overwrites it.
    const existingPools = applyProviderPoolMutation({
      providerPools: {},
      providers: [localAgy2],
      mutation: {
        op: "createPool",
        poolId: IMPLICIT_ANTIGRAVITY_POOL_ID,
        driver: ProviderDriverKind.make("antigravity"),
        label: TrimmedNonEmptyString.make("Original Pool"),
        members: [{ instanceId: localAgy2.instanceId }],
      },
    }).providerPools;
    const collisionResult = applyProviderPoolMutation({
      providerPools: existingPools,
      providers: [localAgy2],
      mutation: {
        op: "createPool",
        poolId: IMPLICIT_ANTIGRAVITY_POOL_ID,
        driver: ProviderDriverKind.make("antigravity"),
        label: TrimmedNonEmptyString.make("Duplicate Pool"),
        members: [{ instanceId: localAgy2.instanceId }],
      },
    });
    expect(collisionResult.poolId).toBe(IMPLICIT_ANTIGRAVITY_POOL_ID);
    expect(collisionResult.providerPools[IMPLICIT_ANTIGRAVITY_POOL_ID]?.label).toBe(
      "Original Pool",
    );
  });

  it("matches cross-machine pool members by identityHash across tier, reorder, and removal mutations", () => {
    const localAgy2 = makeProvider({
      instanceId: "antigravity-2",
      driver: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal", email: "family@gmail.com" },
    });
    const localAgy1 = makeProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal", email: "personal@gmail.com" },
    });
    const otherAgy = makeProvider({
      instanceId: "antigravity-9",
      driver: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal", email: "other@gmail.com" },
    });
    const familyHash = computeProviderIdentityHash(providerAccountIdentityKey(localAgy2));
    const personalHash = computeProviderIdentityHash(providerAccountIdentityKey(localAgy1));
    const otherHash = computeProviderIdentityHash(providerAccountIdentityKey(otherAgy));

    // Synced pool where Machine A used "antigravity-2" for OTHER and "antigravity-7" for family.
    const syncedPools = {
      [IMPLICIT_ANTIGRAVITY_POOL_ID]: {
        driver: ProviderDriverKind.make("antigravity"),
        mode: "balanced_headroom" as const,
        autoFailover: true,
        members: [
          {
            instanceId: ProviderInstanceId.make("antigravity-2"),
            identityHash: otherHash,
            role: "primary" as const,
            tier: "balanced" as const,
          },
          {
            instanceId: ProviderInstanceId.make("antigravity"),
            identityHash: personalHash,
            role: "primary" as const,
            tier: "balanced" as const,
          },
          {
            instanceId: ProviderInstanceId.make("antigravity-7"),
            identityHash: familyHash,
            role: "primary" as const,
            tier: "balanced" as const,
          },
        ],
      },
    };

    // Mutating local "antigravity-2" (family@gmail.com) must hit the identityHash-matched slot
    // ("antigravity-7") without touching the foreign "antigravity-2" slot or duplicating entries.
    const tiered = applyProviderPoolMutation({
      providerPools: syncedPools,
      providers: [localAgy1, localAgy2],
      mutation: {
        op: "setMemberTier",
        poolId: IMPLICIT_ANTIGRAVITY_POOL_ID,
        instanceId: ProviderInstanceId.make("antigravity-2"),
        tier: "burn_first",
        targetIndex: 0,
      },
    });
    const membersAfterTier = tiered.pool?.members ?? [];
    expect(membersAfterTier).toHaveLength(3);
    expect(membersAfterTier[0]).toMatchObject({
      instanceId: "antigravity-7",
      identityHash: familyHash,
      tier: "burn_first",
    });
    expect(membersAfterTier[1]).toMatchObject({
      instanceId: "antigravity-2",
      identityHash: otherHash,
      tier: "balanced",
    });

    // Removing local "antigravity-2" removes the family@gmail.com entry, not the foreign slot.
    const removed = applyProviderPoolMutation({
      providerPools: tiered.providerPools,
      providers: [localAgy1, localAgy2],
      mutation: {
        op: "removeMember",
        poolId: IMPLICIT_ANTIGRAVITY_POOL_ID,
        instanceId: ProviderInstanceId.make("antigravity-2"),
      },
    });
    expect(removed.pool?.members.map((m) => m.identityHash)).toEqual([otherHash, personalHash]);
  });

  it("treats near-100% floating-point residuals (>=99.5%) as exhausted and never suggests Burn First snap-back at 0%", () => {
    const weeklyReset = "2026-12-18T16:24:31.000Z";
    const threePReset = "2026-12-19T11:37:46.000Z";
    const burnFirst = makeProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      displayName: "Antigravity nguyennamagy@",
      auth: { status: "authenticated", type: "oauth-personal", email: "nguyennamagy@gmail.com" },
      models: [
        { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
      ],
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        windows: [
          {
            id: "gemini-5h",
            kind: "session",
            label: "Session",
            usedPercent: 1,
            resetsAt: "2026-12-12T11:06:48.000Z",
          },
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 99.96,
            resetsAt: weeklyReset,
          },
          {
            id: "3p-weekly",
            kind: "weekly",
            label: "Claude and GPT weekly",
            usedPercent: 100,
            resetsAt: threePReset,
          },
        ],
      },
    });
    const balanced = makeProvider({
      instanceId: "antigravity-2",
      driver: "antigravity",
      displayName: "Antigravity nopain1210@",
      auth: { status: "authenticated", type: "oauth-personal", email: "nopain1210@gmail.com" },
      models: [
        { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
      ],
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        windows: [{ id: "gemini-weekly", kind: "weekly", label: "Weekly", usedPercent: 46.3 }],
      },
    });

    const geminiHeadroom = providerHeadroom(burnFirst, NOW, "gemini-4-neon");
    expect(geminiHeadroom.exhausted).toBe(true);
    expect(geminiHeadroom.headroomPercent).toBe(0);
    expect(geminiHeadroom.resetsAt).toBe(weeklyReset);
    expect(geminiHeadroom.unblocksAt).toBe(weeklyReset);

    // 99.6% (0.4% left -> rounds to 0%) is also exhausted; 99.4% (0.6% -> rounds to 1%) still has headroom.
    const almostZero = {
      ...burnFirst,
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        windows: [
          {
            id: "gemini-weekly",
            kind: "weekly" as const,
            label: "Weekly",
            usedPercent: 99.6,
            resetsAt: weeklyReset,
          },
        ],
      },
    };
    expect(providerHeadroom(almostZero, NOW, "gemini-4-neon")).toMatchObject({
      exhausted: true,
      headroomPercent: 0,
      unblocksAt: weeklyReset,
    });
    const onePercentLeft = {
      ...burnFirst,
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        windows: [
          {
            id: "gemini-weekly",
            kind: "weekly" as const,
            label: "Weekly",
            usedPercent: 99.4,
            resetsAt: weeklyReset,
          },
        ],
      },
    };
    expect(providerHeadroom(onePercentLeft, NOW, "gemini-4-neon")).toMatchObject({
      exhausted: false,
      headroomPercent: 0.6,
    });

    const poolSettings = {
      providerPools: {
        [IMPLICIT_ANTIGRAVITY_POOL_ID]: {
          driver: ProviderDriverKind.make("antigravity"),
          mode: "priority_drain" as const,
          autoFailover: true,
          snapBackMode: "next_turn" as const,
          members: [
            {
              instanceId: burnFirst.instanceId,
              role: "primary" as const,
              tier: "burn_first" as const,
            },
            {
              instanceId: balanced.instanceId,
              role: "primary" as const,
              tier: "balanced" as const,
            },
          ],
        },
      },
      projectSettingsOverrides: {},
    };
    const [pool] = resolveEffectiveProviderPools({
      settings: poolSettings,
      providers: [burnFirst, balanced],
    });
    expect(
      rankPoolMembers({
        pool: pool!,
        model: "gemini-4-neon",
        nowMs: NOW,
        purpose: "next_turn",
      }).map((candidate) => candidate.member.instanceId),
    ).toEqual([balanced.instanceId]);
    expect(
      resolveBurnFirstSnapBackSuggestion({
        pool: pool!,
        currentInstanceId: balanced.instanceId,
        model: "gemini-4-neon",
        nowMs: NOW,
      }),
    ).toBeNull();
  });

  it("blocks Burn First snap-back on unproven/circuit-open/overage-capped accounts and hides stale percentages", () => {
    const balanced = makeProvider({
      instanceId: "antigravity-2",
      driver: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal", email: "b@gmail.com" },
      models: [
        { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
      ],
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        windows: [{ id: "gemini-5h", kind: "session", label: "5h", usedPercent: 30 }],
      },
    });
    const makePoolWithBurnFirst = (burnFirst: ServerProvider) =>
      resolveEffectiveProviderPools({
        settings: {
          providerPools: {
            [IMPLICIT_ANTIGRAVITY_POOL_ID]: {
              driver: ProviderDriverKind.make("antigravity"),
              mode: "priority_drain",
              autoFailover: true,
              snapBackMode: "next_turn",
              members: [
                { instanceId: burnFirst.instanceId, role: "primary", tier: "burn_first" },
                { instanceId: balanced.instanceId, role: "primary", tier: "balanced" },
              ],
            },
          },
          projectSettingsOverrides: {},
        },
        providers: [burnFirst, balanced],
      })[0]!;

    const baseBurnFirst = makeProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal", email: "a@gmail.com" },
      models: [
        { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
      ],
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        windows: [{ id: "gemini-5h", kind: "session", label: "5h", usedPercent: 10 }],
      },
    });

    // Unproven canary state must NOT claim the Burn First account has recovered.
    const unprovenPool = makePoolWithBurnFirst({
      ...baseBurnFirst,
      poolHealth: [
        {
          scope: TrimmedNonEmptyString.make("gemini"),
          state: "unproven",
          kind: "quota_hard",
          strikes: 1,
          epoch: 1,
        },
      ],
    });
    expect(
      resolveBurnFirstSnapBackSuggestion({
        pool: unprovenPool,
        currentInstanceId: balanced.instanceId,
        model: "gemini-4-neon",
        nowMs: NOW,
      }),
    ).toBeNull();

    // Global circuit_open (*:circuit) and spawn_crash (*:crash) marks must block snap-back and ranking.
    const circuitPool = makePoolWithBurnFirst({
      ...baseBurnFirst,
      poolHealth: [
        {
          scope: TrimmedNonEmptyString.make("*:circuit"),
          state: "closed",
          kind: "circuit_open",
          until: "2026-12-12T10:05:00.000Z",
          strikes: 3,
          epoch: 1,
        },
      ],
    });
    expect(
      derivePoolHealthViewFromProvider(circuitPool.members[0]!.provider, "gemini", NOW),
    ).toMatchObject({ state: "closed", circuitOpen: true, kind: "circuit_open" });
    expect(
      resolveBurnFirstSnapBackSuggestion({
        pool: circuitPool,
        currentInstanceId: balanced.instanceId,
        model: "gemini-4-neon",
        nowMs: NOW,
      }),
    ).toBeNull();

    const crashPool = makePoolWithBurnFirst({
      ...baseBurnFirst,
      poolHealth: [
        {
          scope: TrimmedNonEmptyString.make("*:crash"),
          state: "closed",
          kind: "spawn_crash",
          until: "2026-12-12T10:05:00.000Z",
          strikes: 2,
          epoch: 1,
        },
      ],
    });
    expect(
      derivePoolHealthViewFromProvider(crashPool.members[0]!.provider, "gemini", NOW),
    ).toMatchObject({ state: "closed", circuitOpen: true, kind: "spawn_crash" });
    expect(
      resolveBurnFirstSnapBackSuggestion({
        pool: crashPool,
        currentInstanceId: balanced.instanceId,
        model: "gemini-4-neon",
        nowMs: NOW,
      }),
    ).toBeNull();

    // Claude Burn First with unverified/paid overage cap (>=97% used) must NOT snap back.
    const claudeBurnFirst = makeProvider({
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      auth: { status: "authenticated", type: "oauth", email: "burn@example.com" },
      models: [
        { slug: "claude-opus-5-5", name: "Claude Opus 5.5", isCustom: false, capabilities: null },
      ],
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        windows: [{ id: "five_hour", kind: "session", label: "5h", usedPercent: 98 }],
      },
    });
    const claudeBalanced = makeProvider({
      instanceId: "claude-2",
      driver: "claudeAgent",
      auth: { status: "authenticated", type: "oauth", email: "balanced@example.com" },
      models: [
        { slug: "claude-opus-5-5", name: "Claude Opus 5.5", isCustom: false, capabilities: null },
      ],
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        windows: [{ id: "five_hour", kind: "session", label: "5h", usedPercent: 20 }],
      },
    });
    const claudePool = resolveEffectiveProviderPools({
      settings: {
        providerPools: {
          [ProviderPoolId.make("claude-overage-cap")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            mode: "priority_drain",
            autoFailover: true,
            snapBackMode: "next_turn",
            members: [
              { instanceId: claudeBurnFirst.instanceId, role: "primary", tier: "burn_first" },
              { instanceId: claudeBalanced.instanceId, role: "primary", tier: "balanced" },
            ],
          },
        },
        projectSettingsOverrides: {},
      },
      providers: [claudeBurnFirst, claudeBalanced],
    })[0]!;
    expect(
      resolveBurnFirstSnapBackSuggestion({
        pool: claudePool,
        currentInstanceId: claudeBalanced.instanceId,
        model: "claude-opus-5-5",
        nowMs: NOW,
      }),
    ).toBeNull();

    // Stale reading on an otherwise recovered Burn First account hides the stale percentage.
    const stalePool = makePoolWithBurnFirst({
      ...baseBurnFirst,
      usageLimits: {
        checkedAt: "2026-12-12T08:00:00.000Z",
        windows: [{ id: "gemini-5h", kind: "session", label: "5h", usedPercent: 10 }],
      },
    });
    const staleSuggestion = resolveBurnFirstSnapBackSuggestion({
      pool: stalePool,
      currentInstanceId: balanced.instanceId,
      model: "gemini-4-neon",
      nowMs: NOW,
    });
    expect(staleSuggestion?.targetMember.instanceId).toBe(baseBurnFirst.instanceId);
    expect(staleSuggestion?.headroomPercent).toBeNull();
    expect(staleSuggestion?.stale).toBe(true);

    // Fresh open recovered Burn First account returns its exact non-zero headroom.
    const healthySuggestion = resolveBurnFirstSnapBackSuggestion({
      pool: makePoolWithBurnFirst(baseBurnFirst),
      currentInstanceId: balanced.instanceId,
      model: "gemini-4-neon",
      nowMs: NOW,
    });
    expect(healthySuggestion?.targetMember.instanceId).toBe(baseBurnFirst.instanceId);
    expect(healthySuggestion?.headroomPercent).toBe(90);
    expect(healthySuggestion?.stale).toBe(false);
  });

  it("aligns model-scoped headroom windows with exhaustion checks and excludes disabled explicit pool members", () => {
    // Antigravity with only 3p-weekly at 100% must not report 0% headroom for gemini-4-neon.
    const onlyThreeP = makeProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal", email: "a@gmail.com" },
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        windows: [{ id: "3p-weekly", kind: "weekly", label: "3P", usedPercent: 100 }],
      },
    });
    expect(providerHeadroom(onlyThreeP, NOW, "gemini-4-neon")).toMatchObject({
      exhausted: false,
      headroomPercent: null,
    });

    // Codex ignores `individual` at 100% when plan windows still have headroom.
    const codexWithIndividual = makeProvider({
      instanceId: "codex",
      driver: "codex",
      auth: { status: "authenticated", type: "chatgpt", email: "a@example.com" },
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        windows: [
          { id: "primary", kind: "session", label: "5h", usedPercent: 20 },
          { id: "individual", kind: "other", label: "Credits", usedPercent: 100 },
        ],
      },
    });
    expect(providerHeadroom(codexWithIndividual, NOW, "gpt-6-luna")).toMatchObject({
      exhausted: false,
      headroomPercent: 80,
    });

    // Client-side resolveLimitRecoveryPoolSuggestion respects projected poolHealth closed marks.
    const ag1 = makeProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal", email: "a@gmail.com" },
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        windows: [{ id: "gemini-5h", kind: "session", label: "5h", usedPercent: 100 }],
      },
    });
    const ag2Closed = makeProvider({
      instanceId: "antigravity-2",
      driver: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal", email: "b@gmail.com" },
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        windows: [{ id: "gemini-5h", kind: "session", label: "5h", usedPercent: 10 }],
      },
      poolHealth: [
        {
          scope: TrimmedNonEmptyString.make("gemini"),
          state: "closed",
          kind: "quota_hard",
          until: "2026-12-12T12:00:00.000Z",
          strikes: 1,
          epoch: 1,
        },
      ],
    });
    const ag3Open = makeProvider({
      instanceId: "antigravity-3",
      driver: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal", email: "c@gmail.com" },
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        windows: [{ id: "gemini-5h", kind: "session", label: "5h", usedPercent: 40 }],
      },
    });
    const suggestion = resolveLimitRecoveryPoolSuggestion({
      currentSelection: { instanceId: ag1.instanceId, model: "gemini-4-neon" },
      providers: [ag1, ag2Closed, ag3Open],
      nowMs: NOW,
    });
    expect(suggestion?.targetProvider.instanceId).toBe(ag3Open.instanceId);

    // Deleted unconfigured opt-in default slots are excluded, while explicitly configured
    // disabled members stay in explicit pools so threads can fail over and Settings can edit them.
    const disabledDefault = { ...ag1, enabled: false };
    const [resolvedWithoutDeletedPlaceholder] = resolveEffectiveProviderPools({
      settings: {
        providerInstances: {
          [ag3Open.instanceId]: { driver: ProviderDriverKind.make("antigravity"), enabled: true },
        },
        providerPools: {
          [IMPLICIT_ANTIGRAVITY_POOL_ID]: {
            driver: ProviderDriverKind.make("antigravity"),
            mode: "priority_drain",
            autoFailover: true,
            members: [
              { instanceId: disabledDefault.instanceId, role: "primary", tier: "burn_first" },
              { instanceId: ag3Open.instanceId, role: "primary", tier: "balanced" },
            ],
          },
        },
        projectSettingsOverrides: {},
      },
      providers: [disabledDefault, ag3Open],
    });
    expect(resolvedWithoutDeletedPlaceholder?.members.map((m) => m.instanceId)).toEqual([
      ag3Open.instanceId,
    ]);

    const [resolvedWithConfiguredDisabled] = resolveEffectiveProviderPools({
      settings: {
        providerInstances: {
          [disabledDefault.instanceId]: {
            driver: ProviderDriverKind.make("antigravity"),
            enabled: false,
          },
          [ag3Open.instanceId]: { driver: ProviderDriverKind.make("antigravity"), enabled: true },
        },
        providerPools: {
          [IMPLICIT_ANTIGRAVITY_POOL_ID]: {
            driver: ProviderDriverKind.make("antigravity"),
            mode: "priority_drain",
            autoFailover: true,
            members: [
              { instanceId: disabledDefault.instanceId, role: "primary", tier: "burn_first" },
              { instanceId: ag3Open.instanceId, role: "primary", tier: "balanced" },
            ],
          },
        },
        projectSettingsOverrides: {},
      },
      providers: [disabledDefault, ag3Open],
    });
    expect(resolvedWithConfiguredDisabled?.members.map((m) => m.instanceId)).toEqual([
      disabledDefault.instanceId,
      ag3Open.instanceId,
    ]);
  });

  it("keeps quota_hard closed past until, preserves quotaClosed under circuit_open, and scopes Cursor/OpenCode windows", () => {
    // 1. Expired `quota_hard` stays closed until sniper flips it to `unproven`, matching server.
    const expiredHard = makeProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal", email: "a@gmail.com" },
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        windows: [{ id: "gemini-5h", kind: "session", label: "5h", usedPercent: 10 }],
      },
      poolHealth: [
        {
          scope: TrimmedNonEmptyString.make("gemini"),
          state: "closed",
          kind: "quota_hard",
          until: "2026-12-12T09:59:50.000Z",
          strikes: 1,
          epoch: 2,
        },
      ],
    });
    expect(derivePoolHealthViewFromProvider(expiredHard, "gemini", NOW)).toMatchObject({
      state: "closed",
      kind: "quota_hard",
      quotaClosed: true,
    });

    // 2. Concurrent `circuit_open` + `quota_hard` keeps `quotaClosed: true` and deterministic scope precedence.
    const dualMarked = makeProvider({
      instanceId: "antigravity-2",
      driver: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal", email: "b@gmail.com" },
      poolHealth: [
        {
          scope: TrimmedNonEmptyString.make("*"),
          state: "closed",
          kind: "quota_soft",
          until: "2026-12-12T10:05:00.000Z",
          strikes: 2,
          epoch: 1,
        },
        {
          scope: TrimmedNonEmptyString.make("gemini"),
          state: "closed",
          kind: "quota_hard",
          until: "2026-12-12T11:00:00.000Z",
          strikes: 1,
          epoch: 3,
        },
        {
          scope: TrimmedNonEmptyString.make("*:circuit"),
          state: "closed",
          kind: "circuit_open",
          until: "2026-12-12T10:02:00.000Z",
          strikes: 3,
          epoch: 2,
        },
      ],
    });
    expect(derivePoolHealthViewFromProvider(dualMarked, "gemini", NOW)).toMatchObject({
      state: "closed",
      kind: "circuit_open",
      circuitOpen: true,
      quotaClosed: true,
      untilMs: Date.parse("2026-12-12T11:00:00.000Z"),
      epoch: 5,
    });

    // 3. Cursor: expiry-aware comparison between `autoPercentUsed` and `apiPercentUsed`;
    //    lone exhausted `apiPercentUsed` blocks `auto`; lone `autoPercentUsed` cannot block alone.
    const cursorExpiredAuto = makeProvider({
      instanceId: "cursor",
      driver: "cursor",
      auth: { status: "authenticated", type: "oauth", email: "c@example.com" },
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        windows: [
          {
            id: "autoPercentUsed",
            kind: "monthly",
            label: "Auto",
            usedPercent: 100,
            resetsAt: "2026-12-12T09:00:00.000Z",
          },
          {
            id: "apiPercentUsed",
            kind: "monthly",
            label: "API",
            usedPercent: 40,
            resetsAt: "2026-12-20T00:00:00.000Z",
          },
        ],
      },
    });
    expect(providerHeadroom(cursorExpiredAuto, NOW, "auto")).toMatchObject({
      exhausted: false,
      headroomPercent: 100,
    });

    const cursorAutoOnly = makeProvider({
      instanceId: "cursor-2",
      driver: "cursor",
      auth: { status: "authenticated", type: "oauth", email: "c2@example.com" },
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        windows: [{ id: "autoPercentUsed", kind: "monthly", label: "Auto", usedPercent: 100 }],
      },
    });
    expect(providerHeadroom(cursorAutoOnly, NOW, "auto")).toMatchObject({
      exhausted: false,
      headroomPercent: null,
    });
    expect(providerHeadroom(cursorAutoOnly, NOW, "claude-opus-5-5")).toMatchObject({
      exhausted: false,
      headroomPercent: null,
    });

    const cursorApiOnlyExhausted = makeProvider({
      instanceId: "cursor-3",
      driver: "cursor",
      auth: { status: "authenticated", type: "oauth", email: "c3@example.com" },
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        windows: [
          {
            id: "apiPercentUsed",
            kind: "monthly",
            label: "API",
            usedPercent: 99.6,
            resetsAt: "2026-12-20T00:00:00.000Z",
          },
        ],
      },
    });
    expect(providerHeadroom(cursorApiOnlyExhausted, NOW, "auto")).toMatchObject({
      exhausted: true,
      headroomPercent: 0,
    });

    // 4. OpenCode: `opencode-go/` uses `go_*` windows; other models use non-`go_*` windows.
    const openCode = makeProvider({
      instanceId: "opencode",
      driver: "opencode",
      auth: { status: "authenticated", type: "oauth", email: "oc@example.com" },
      usageLimits: {
        checkedAt: "2026-12-12T09:59:00.000Z",
        windows: [
          { id: "go_5h", kind: "session", label: "Go 5h", usedPercent: 100 },
          { id: "primary", kind: "session", label: "Primary", usedPercent: 25 },
        ],
      },
    });
    expect(providerHeadroom(openCode, NOW, "opencode-go/model")).toMatchObject({
      exhausted: true,
      headroomPercent: 0,
    });
    expect(providerHeadroom(openCode, NOW, "default-model")).toMatchObject({
      exhausted: false,
      headroomPercent: 75,
    });
  });
});
