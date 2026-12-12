import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderPoolId,
  type ServerProvider,
} from "@onicode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  earliestPoolResetAt,
  IMPLICIT_ANTIGRAVITY_POOL_ID,
  IMPLICIT_CLAUDE_MANAGED_POOL_ID,
  isProviderEligibleForAutoPool,
  providerHeadroom,
  rankPoolMembers,
  resolveEffectiveProviderPools,
  resolveLimitRecoveryPoolSuggestion,
} from "./providerPools.ts";

const NOW = Date.parse("2026-12-12T10:00:00.000Z");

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
    expect(claudePool?.mode).toBe("priority_drain");
    expect(claudePool?.autoFailover).toBe(false);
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

    // Even though claudeAu is primary with 0% used and claudeTeam is spillover with 40% used,
    // same-zone (default VN) failover wins first to minimize cross-region hops.
    expect(ranked.map((r) => r.member.instanceId)).toEqual(["claudeTeam", "claudeAu"]);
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
});
