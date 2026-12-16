import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderPoolId,
  type ProviderPoolConfig,
  type ProviderPoolConfigMap,
  type ServerProvider,
} from "@onicode/contracts";
import {
  computeProviderIdentityHash,
  providerAccountIdentityKey,
  resolveEffectiveProviderPools,
} from "@onicode/shared/providerPools";
import { describe, expect, it } from "vite-plus/test";
import {
  applyPendingPoolMutations,
  computeReorderedMemberIds,
  computeSetTierTargetIndex,
  findDuplicateProviderAccountGroups,
  formatCompactCountdown,
  poolHasMultipleEgressZones,
  poolSupportsBurnFirst,
  pruneReconciledPendingPoolMutations,
  resolveMemberHealthStatus,
  resolveMemberUsageMeters,
  type PendingPoolMutation,
} from "./providerPoolUi.ts";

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

describe("providerPoolUi", () => {
  it("computes atomic setMemberTier targetIndex while preserving dormant cross-machine members", () => {
    const ag1 = makeProvider({ instanceId: "antigravity" });
    const ag2 = makeProvider({ instanceId: "antigravity-2" });
    const dormantId = ProviderInstanceId.make("antigravity-macbook");
    const poolId = ProviderPoolId.make("antigravity-accounts");
    const existingConfig: ProviderPoolConfig = {
      driver: ProviderDriverKind.make("antigravity"),
      label: "Antigravity",
      mode: "balanced_headroom",
      autoFailover: true,
      members: [
        { instanceId: ag1.instanceId, role: "primary", tier: "balanced" },
        { instanceId: dormantId, role: "primary", tier: "balanced" },
        { instanceId: ag2.instanceId, role: "primary", tier: "balanced" },
      ],
    };
    const initialPools: ProviderPoolConfigMap = { [poolId]: existingConfig };
    const pool = resolveEffectiveProviderPools({
      settings: { ...DEFAULT_SERVER_SETTINGS, providerPools: initialPools },
      providers: [ag1, ag2],
    })[0]!;

    const order = computeReorderedMemberIds({
      pool,
      existingConfig,
      sourceId: ag2.instanceId,
      targetId: ag1.instanceId,
      position: "before",
    });
    expect(order).toEqual([ag2.instanceId, ag1.instanceId, dormantId]);

    const targetIndex = computeSetTierTargetIndex({
      pool,
      existingConfig,
      sourceId: ag2.instanceId,
      targetId: ag1.instanceId,
      position: "before",
    });
    expect(targetIndex).toBe(0);

    const optimistic = applyPendingPoolMutations({
      pools: initialPools,
      providers: [ag1, ag2],
      pending: [
        {
          clientOpId: "op-1",
          createdWithPools: undefined,
          input: {
            op: "setMemberTier",
            poolId,
            instanceId: ag2.instanceId,
            tier: "burn_first",
            ...(targetIndex !== undefined ? { targetIndex } : {}),
          },
        },
      ],
    });
    expect(optimistic[poolId]?.members[0]?.instanceId).toBe(ag2.instanceId);
    expect(optimistic[poolId]?.members[0]?.tier).toBe("burn_first");
    expect(optimistic[poolId]?.members.some((m) => m.instanceId === dormantId)).toBe(true);
  });

  it("detects Managed Claude zone count, Burn First eligibility, duplicates, health, and countdowns", () => {
    const claudeVn = makeProvider({
      instanceId: "claudeAgent",
      driver: ProviderDriverKind.make("claudeAgent"),
      managedPool: { pool: "main", egressZone: "vn", activeAccounts: 5 },
    });
    const claudeAu = makeProvider({
      instanceId: "claudeAu",
      driver: ProviderDriverKind.make("claudeAgent"),
      managedPool: { pool: "au", egressZone: "au", activeAccounts: 1 },
    });
    const managedPool = resolveEffectiveProviderPools({
      settings: { ...DEFAULT_SERVER_SETTINGS, providerPools: {} },
      providers: [claudeVn, claudeAu],
    })[0]!;
    expect(poolSupportsBurnFirst(managedPool)).toBe(false);
    expect(poolHasMultipleEgressZones(managedPool)).toBe(true);

    const dup1 = makeProvider({
      instanceId: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal", email: "same@gmail.com" },
    });
    const dup2 = makeProvider({
      instanceId: "antigravity-2",
      auth: { status: "authenticated", type: "oauth-personal", email: "SAME@gmail.com" },
      poolHealth: [
        {
          scope: "gemini",
          kind: "quota_hard",
          state: "closed",
          until: "2026-12-16T10:01:30.000Z",
          strikes: 1,
          epoch: 1,
        },
      ],
      usageLimits: {
        checkedAt: "2026-12-16T09:50:00.000Z",
        windows: [{ id: "gemini-5h", kind: "session", label: "5h", usedPercent: 10 }],
      },
    });
    expect(findDuplicateProviderAccountGroups([dup1, dup2])).toHaveLength(1);
    expect(resolveMemberUsageMeters(dup2, NOW).sessionRemaining).toBe(0);
    const agA = makeProvider({
      instanceId: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal", email: "a@gmail.com" },
    });
    const agB = {
      ...dup2,
      auth: { status: "authenticated" as const, type: "oauth-personal", email: "b@gmail.com" },
    };
    const agPool = resolveEffectiveProviderPools({
      settings: { ...DEFAULT_SERVER_SETTINGS, providerPools: {} },
      providers: [agA, agB],
    })[0]!;
    const status = resolveMemberHealthStatus(agPool.members[1]!, NOW);
    expect(status.kind).toBe("exhausted_short");
    expect(status.needsSecondTick).toBe(true);
    expect(formatCompactCountdown(90_000)).toBe("90s");
    expect(formatCompactCountdown(3 * 60 * 60_000 + 5 * 60_000)).toBe("3h 5m");
  });

  it("reorders and computes cross-tier targetIndex across machines whose instanceIds differ by matching identityHash", () => {
    const localA = makeProvider({
      instanceId: "antigravity-local-a",
      auth: { status: "authenticated", type: "oauth-personal", email: "alpha@gmail.com" },
    });
    const localB = makeProvider({
      instanceId: "antigravity-local-b",
      auth: { status: "authenticated", type: "oauth-personal", email: "beta@gmail.com" },
    });
    const localC = makeProvider({
      instanceId: "antigravity-local-c",
      auth: { status: "authenticated", type: "oauth-personal", email: "gamma@gmail.com" },
    });
    const remoteAId = ProviderInstanceId.make("antigravity-remote-a");
    const remoteDormantId = ProviderInstanceId.make("antigravity-remote-only");
    const poolId = ProviderPoolId.make("antigravity-accounts");
    const existingConfig: ProviderPoolConfig = {
      driver: ProviderDriverKind.make("antigravity"),
      label: "Antigravity",
      mode: "balanced_headroom",
      autoFailover: true,
      members: [
        {
          instanceId: remoteAId,
          role: "primary",
          tier: "balanced",
          identityHash: computeProviderIdentityHash(providerAccountIdentityKey(localA)),
        },
        {
          instanceId: remoteDormantId,
          role: "primary",
          tier: "balanced",
          identityHash: "deadbeefcafebabe",
        },
        {
          instanceId: localB.instanceId,
          role: "primary",
          tier: "balanced",
          identityHash: computeProviderIdentityHash(providerAccountIdentityKey(localB)),
        },
        {
          instanceId: localC.instanceId,
          role: "spillover",
          tier: "reserve",
          identityHash: computeProviderIdentityHash(providerAccountIdentityKey(localC)),
        },
      ],
    };
    const resolved = resolveEffectiveProviderPools({
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerPools: { [poolId]: existingConfig } as ProviderPoolConfigMap,
      },
      providers: [localA, localB, localC],
    })[0]!;

    // Dragging localA (stored as remoteAId) after localB must move remoteAId without duplicating it.
    expect(
      computeReorderedMemberIds({
        pool: resolved,
        existingConfig,
        sourceId: localA.instanceId,
        targetId: localB.instanceId,
        position: "after",
      }),
    ).toEqual([remoteDormantId, localB.instanceId, remoteAId, localC.instanceId]);

    // Cross-tier drop of localA after localC must land at index 3 (end), not duplicate remoteAId.
    expect(
      computeSetTierTargetIndex({
        pool: resolved,
        existingConfig,
        sourceId: localA.instanceId,
        targetId: localC.instanceId,
        position: "after",
      }),
    ).toBe(3);

    // Swapped multi-machine slots: Machine A saved [antigravity=Alice, antigravity-2=Bob],
    // while Machine B has antigravity=Bob and antigravity-2=Alice.
    const aliceLocal = makeProvider({
      instanceId: "antigravity-2",
      auth: { status: "authenticated", type: "oauth-personal", email: "alice@gmail.com" },
    });
    const bobLocal = makeProvider({
      instanceId: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal", email: "bob@gmail.com" },
    });
    const swappedConfig: ProviderPoolConfig = {
      driver: ProviderDriverKind.make("antigravity"),
      label: "Antigravity",
      mode: "balanced_headroom",
      autoFailover: true,
      members: [
        {
          instanceId: ProviderInstanceId.make("antigravity"),
          role: "primary",
          tier: "balanced",
          identityHash: computeProviderIdentityHash(providerAccountIdentityKey(aliceLocal)),
        },
        {
          instanceId: ProviderInstanceId.make("antigravity-2"),
          role: "primary",
          tier: "balanced",
          identityHash: computeProviderIdentityHash(providerAccountIdentityKey(bobLocal)),
        },
      ],
    };
    const swappedResolved = resolveEffectiveProviderPools({
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerPools: { [poolId]: swappedConfig } as ProviderPoolConfigMap,
      },
      providers: [bobLocal, aliceLocal],
    })[0]!;
    const reorderedSwapped = computeReorderedMemberIds({
      pool: swappedResolved,
      existingConfig: swappedConfig,
      sourceId: aliceLocal.instanceId,
      targetId: bobLocal.instanceId,
      position: "after",
    });
    expect(reorderedSwapped).toEqual([
      ProviderInstanceId.make("antigravity-2"),
      ProviderInstanceId.make("antigravity"),
    ]);
    // Applying `reorderMembers` must keep Bob first and Alice second without double-translating.
    const appliedSwapped = applyPendingPoolMutations({
      pools: { [poolId]: swappedConfig } as ProviderPoolConfigMap,
      providers: [bobLocal, aliceLocal],
      pending: [
        {
          clientOpId: "swap-1",
          input: {
            op: "reorderMembers",
            poolId,
            orderedInstanceIds: [...reorderedSwapped!],
          },
          createdWithPools: undefined,
        },
      ],
    });
    expect(appliedSwapped[poolId]?.members.map((m) => m.identityHash)).toEqual([
      computeProviderIdentityHash(providerAccountIdentityKey(bobLocal)),
      computeProviderIdentityHash(providerAccountIdentityKey(aliceLocal)),
    ]);
  });

  it("ignores expired quota_soft marks, keeps quota_hard closed past until, and picks the latest exhausted reset", () => {
    const expiredSoftMark = {
      scope: "*",
      kind: "quota_soft" as const,
      state: "closed" as const,
      until: "2026-12-16T09:55:00.000Z",
      strikes: 2,
      epoch: 1,
    };
    const agSoft = makeProvider({
      instanceId: "antigravity",
      auth: { status: "authenticated", type: "oauth-personal", email: "a@gmail.com" },
      usageLimits: {
        checkedAt: "2026-12-16T09:59:00.000Z",
        windows: [{ id: "gemini-5h", kind: "session", label: "Gemini", usedPercent: 25 }],
      },
      poolHealth: [expiredSoftMark],
    });
    const agHardPastUntil = makeProvider({
      instanceId: "antigravity-2",
      auth: { status: "authenticated", type: "oauth-personal", email: "b@gmail.com" },
      usageLimits: {
        checkedAt: "2026-12-16T09:59:00.000Z",
        windows: [{ id: "gemini-5h", kind: "session", label: "Gemini", usedPercent: 25 }],
      },
      poolHealth: [
        {
          scope: "gemini",
          kind: "quota_hard" as const,
          state: "closed" as const,
          until: "2026-12-16T09:55:00.000Z",
          strikes: 1,
          epoch: 1,
        },
      ],
    });
    const agWeeklyLater = makeProvider({
      instanceId: "antigravity-3",
      auth: { status: "authenticated", type: "oauth-personal", email: "c@gmail.com" },
      usageLimits: {
        checkedAt: "2026-12-16T09:59:00.000Z",
        windows: [
          {
            id: "gemini-5h",
            kind: "session",
            label: "5h",
            usedPercent: 100,
            resetsAt: "2026-12-16T10:30:00.000Z",
          },
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 99.6,
            resetsAt: "2026-12-19T10:00:00.000Z",
          },
        ],
      },
      poolHealth: [
        {
          scope: "gemini",
          kind: "quota_hard" as const,
          state: "closed" as const,
          until: "2026-12-16T10:30:00.000Z",
          strikes: 1,
          epoch: 1,
        },
      ],
    });
    const softMeters = resolveMemberUsageMeters(agSoft, NOW);
    expect(softMeters.quotaBlocked).toBe(false);
    expect(softMeters.sessionRemaining).toBe(75);
    const hardMeters = resolveMemberUsageMeters(agHardPastUntil, NOW);
    expect(hardMeters.quotaBlocked).toBe(true);
    expect(hardMeters.sessionRemaining).toBe(0);

    const pool = resolveEffectiveProviderPools({
      settings: { ...DEFAULT_SERVER_SETTINGS, providerPools: {} },
      providers: [agSoft, agHardPastUntil, agWeeklyLater],
    })[0]!;
    expect(resolveMemberHealthStatus(pool.members[0]!, NOW).kind).toBe("healthy");
    expect(resolveMemberHealthStatus(pool.members[1]!, NOW).kind).toBe("exhausted_short");
    // Exhausted reset uses max(primaryMark.until, headroom.unblocksAt) so weekly cap isn't hidden.
    const weeklyStatus = resolveMemberHealthStatus(pool.members[2]!, NOW);
    expect(weeklyStatus.kind).toBe("exhausted_weekly");
    expect(weeklyStatus.resetsAtIso).toBe("2026-12-19T10:00:00.000Z");

    // Non-exhausted 7d resetsAt (5d out) must NOT inflate a short live quota mark to exhausted_weekly.
    const agShortMarkNonExhaustedWeekly = makeProvider({
      instanceId: "antigravity-4",
      auth: { status: "authenticated", type: "oauth-personal", email: "d@gmail.com" },
      usageLimits: {
        checkedAt: "2026-12-16T09:59:00.000Z",
        windows: [
          {
            id: "gemini-5h",
            kind: "session",
            label: "5h",
            usedPercent: 40,
            resetsAt: "2026-12-16T11:00:00.000Z",
          },
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 75,
            resetsAt: "2026-12-21T10:00:00.000Z",
          },
        ],
      },
      poolHealth: [
        {
          scope: "gemini",
          kind: "quota_soft" as const,
          state: "closed" as const,
          until: "2026-12-16T10:15:00.000Z",
          strikes: 2,
          epoch: 1,
        },
      ],
    });
    const shortPool = resolveEffectiveProviderPools({
      settings: { ...DEFAULT_SERVER_SETTINGS, providerPools: {} },
      providers: [agSoft, agShortMarkNonExhaustedWeekly],
    })[0]!;
    const shortStatus = resolveMemberHealthStatus(shortPool.members[1]!, NOW);
    expect(shortStatus.kind).toBe("exhausted_short");
    expect(shortStatus.resetsAtIso).toBe("2026-12-16T10:15:00.000Z");
  });

  it("retains newer settled optimistic ops when an earlier op's server broadcast arrives first", () => {
    const poolId = ProviderPoolId.make("antigravity-accounts");
    const ag1 = ProviderInstanceId.make("antigravity");
    const poolsInitial: ProviderPoolConfigMap = {};
    const poolsAfterOp1: ProviderPoolConfigMap = {
      [poolId]: {
        driver: ProviderDriverKind.make("antigravity"),
        mode: "balanced_headroom",
        autoFailover: false,
        members: [{ instanceId: ag1, role: "primary", tier: "balanced" }],
      },
    };
    const poolsAfterOp2: ProviderPoolConfigMap = {
      [poolId]: {
        driver: ProviderDriverKind.make("antigravity"),
        mode: "priority_drain",
        autoFailover: false,
        members: [{ instanceId: ag1, role: "primary", tier: "burn_first" }],
      },
    };
    const op1: PendingPoolMutation = {
      clientOpId: "op-1",
      input: { op: "updatePoolPolicy", poolId, autoFailover: false },
      createdWithPools: poolsInitial,
      settled: true,
      settledWithPools: poolsInitial,
      expectedPoolJson: JSON.stringify(poolsAfterOp1[poolId]),
    };
    const op2: PendingPoolMutation = {
      clientOpId: "op-2",
      input: { op: "setMemberTier", poolId, instanceId: ag1, tier: "burn_first" },
      createdWithPools: poolsInitial,
      settled: true,
      settledWithPools: poolsAfterOp1,
      expectedPoolJson: JSON.stringify(poolsAfterOp2[poolId]),
    };
    // When Op 1's broadcast arrives, Op 1 reconciles and drops, while Op 2 stays queued until Op 2's snapshot arrives.
    const afterOp1 = pruneReconciledPendingPoolMutations([op1, op2], poolsAfterOp1);
    expect(afterOp1.map((op) => op.clientOpId)).toEqual(["op-2"]);
    expect(pruneReconciledPendingPoolMutations(afterOp1, poolsAfterOp2)).toEqual([]);
  });
});
