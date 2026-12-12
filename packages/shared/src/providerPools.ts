import {
  isProviderAvailable,
  ProviderDriverKind,
  ProviderPoolId,
  resolveProjectProviderInstanceEnabled,
  type ModelSelection,
  type ProjectId,
  type ProviderInstanceId,
  type ProviderPoolConfig,
  type ProviderPoolMemberRole,
  type ProviderPoolRoutingMode,
  type ServerProvider,
  type ServerProviderUsageWindow,
  type ServerSettings,
  type ThreadAccountRouting,
} from "@onicode/contracts";

import { exhaustedUsageWindow } from "./usageLimits.ts";

export const IMPLICIT_CLAUDE_MANAGED_POOL_ID = ProviderPoolId.make("claude-managed");
export const IMPLICIT_ANTIGRAVITY_POOL_ID = ProviderPoolId.make("antigravity-accounts");

const STALE_USAGE_MS = 15 * 60_000;
const DEFAULT_SOFT_RESERVE_PERCENT = 85;
const CONCURRENCY_PENALTY_PER_RUN = 18;

export interface ProviderHeadroomSnapshot {
  /** Remaining percentage (0..100) for the binding window, or null when usage is unknown. */
  readonly headroomPercent: number | null;
  /** Highest relevant utilization percentage (0..100), or null when usage is unknown. */
  readonly usedPercent: number | null;
  readonly exhausted: boolean;
  readonly resetsAt: string | null;
  /** Latest future reset among currently exhausted windows (when this account actually unblocks). */
  readonly unblocksAt: string | null;
  readonly stale: boolean;
}

export interface ResolvedProviderPoolMember {
  readonly instanceId: ProviderInstanceId;
  readonly role: ProviderPoolMemberRole;
  readonly maxConcurrentRuns?: number | undefined;
  readonly provider: ServerProvider;
  readonly identityKey: string;
}

export interface ResolvedProviderPool {
  readonly poolId: ProviderPoolId;
  readonly driver: ProviderDriverKind;
  readonly label: string;
  readonly mode: ProviderPoolRoutingMode;
  readonly autoFailover: boolean;
  readonly softReservePercent: number;
  readonly preferSameEgressZone: boolean;
  readonly isImplicit: boolean;
  readonly members: ReadonlyArray<ResolvedProviderPoolMember>;
}

export type PoolSelectionPurpose = "new_thread" | "delegate" | "failover" | "recovery";

export interface RankedPoolCandidate {
  readonly member: ResolvedProviderPoolMember;
  readonly headroom: ProviderHeadroomSnapshot;
  readonly activeRuns: number;
  readonly sameZone: boolean;
  readonly aboveSoftReserve: boolean;
  readonly score: number;
}

/**
 * Excludes pay-per-token API key / custom gateway instances from automatic subscription pools
 * so users are never silently switched into paid API billing.
 */
export function isProviderEligibleForAutoPool(provider: ServerProvider): boolean {
  if (
    !provider.enabled ||
    !provider.installed ||
    !isProviderAvailable(provider) ||
    provider.auth.status === "unauthenticated"
  ) {
    return false;
  }
  if (provider.driver === "claudeAgent") {
    // Managed Claude routes through its local launcher proxy (setting auth.endpoint / customEndpoint),
    // which is subscription-backed and eligible for automatic pooling.
    if (provider.managedPool !== undefined) {
      return true;
    }
    if (
      provider.auth.type === "apiKey" ||
      provider.auth.type === "bedrock" ||
      Boolean(provider.auth.endpoint) ||
      Boolean(provider.auth.endpointUrl)
    ) {
      return false;
    }
    return true;
  }
  if (provider.driver === "antigravity") {
    if (provider.auth.type === "gemini-api-key" || provider.auth.type === "agent-platform") {
      return false;
    }
    return true;
  }
  if (
    provider.auth.type === "apiKey" ||
    provider.auth.type === "amazonBedrock" ||
    provider.auth.type === "gcp" ||
    Boolean(provider.auth.endpoint) ||
    Boolean(provider.auth.endpointUrl)
  ) {
    return false;
  }
  return true;
}

/**
 * Stable capacity identity so two instances logged into the same underlying Google account are
 * deduplicated as a single capacity slot, while distinct Managed Claude pools (`main`, `team`, `au`)
 * stay separate.
 */
export function providerAccountIdentityKey(provider: ServerProvider): string {
  if (provider.managedPool !== undefined) {
    const server = provider.managedPool.serverUrl?.trim().toLowerCase() || "local";
    const pool = provider.managedPool.pool.trim().toLowerCase();
    return `managed:${provider.driver}:${server}:${pool}`;
  }
  const email = provider.auth.email?.trim().toLowerCase();
  if (email) {
    return `account:${provider.driver}:${email}`;
  }
  const fp = provider.usageLimits?.credentialFingerprint?.trim();
  if (fp) {
    return `fp:${provider.driver}:${fp}`;
  }
  return `instance:${provider.instanceId}`;
}

function relevantWindowsForModel(
  provider: ServerProvider,
  model?: string,
): ReadonlyArray<ServerProviderUsageWindow> {
  const windows = provider.usageLimits?.windows ?? [];
  if (windows.length === 0) return [];
  if (model === undefined) return windows;
  const scoped = windows.filter(
    (window) =>
      (window.modelIds === undefined || window.modelIds.includes(model)) &&
      (window.providerIds === undefined || window.providerIds.includes(model.split("/")[0] ?? "")),
  );
  if (provider.driver === "antigravity") {
    const slug = provider.models.find((entry) => entry.aliases?.includes(model))?.slug ?? model;
    const family = slug.match(/^(gemini|claude|gpt)-/u)?.[1];
    if (family !== undefined) {
      const familyWindows = scoped.filter((window) => {
        const pool = window.id.match(/^(gemini|3p)-/u)?.[1];
        return pool === undefined || (pool === "gemini") === (family === "gemini");
      });
      if (familyWindows.length > 0) return familyWindows;
    }
  }
  return scoped.length > 0 ? scoped : windows;
}

/**
 * Computes model-aware remaining headroom for a provider without guessing when usage is unavailable.
 */
export function providerHeadroom(
  provider: ServerProvider,
  nowMs: number,
  model?: string,
): ProviderHeadroomSnapshot {
  const limits = provider.usageLimits;
  const exhaustedWin = exhaustedUsageWindow(provider, nowMs, model);
  if (limits === undefined || limits.unavailable !== undefined || limits.needsUsageAccess) {
    return {
      headroomPercent: null,
      usedPercent: null,
      exhausted: exhaustedWin !== undefined,
      resetsAt: exhaustedWin?.resetsAt ?? null,
      unblocksAt: exhaustedWin?.resetsAt ?? null,
      stale: true,
    };
  }
  const checkedAtMs = Date.parse(limits.checkedAt);
  const stale = !Number.isFinite(checkedAtMs) || nowMs - checkedAtMs > STALE_USAGE_MS;
  const windows = relevantWindowsForModel(provider, model);
  if (windows.length === 0) {
    return {
      headroomPercent: null,
      usedPercent: null,
      exhausted: exhaustedWin !== undefined,
      resetsAt: exhaustedWin?.resetsAt ?? null,
      unblocksAt: exhaustedWin?.resetsAt ?? null,
      stale,
    };
  }

  let bindingUsed = 0;
  let bindingReset: string | null = null;
  let latestExhaustedReset: string | null = null;
  let latestExhaustedResetMs = -Infinity;
  for (const window of windows) {
    const resetMs = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
    // An expired window whose reset time is already in the past does not block headroom.
    const expired = Number.isFinite(resetMs) && resetMs <= nowMs;
    const effectiveUsed = expired ? 0 : Math.max(0, Math.min(100, window.usedPercent));
    if (!expired && effectiveUsed >= bindingUsed) {
      if (effectiveUsed > bindingUsed || (effectiveUsed > 0 && bindingReset === null)) {
        bindingUsed = effectiveUsed;
        bindingReset = window.resetsAt ?? null;
      } else if (effectiveUsed > 0 && window.resetsAt) {
        const currentResetMs = bindingReset ? Date.parse(bindingReset) : NaN;
        if (
          !Number.isFinite(currentResetMs) ||
          (Number.isFinite(resetMs) && resetMs > currentResetMs)
        ) {
          bindingReset = window.resetsAt;
        }
      }
    }
    if (!expired && effectiveUsed >= 100 && window.resetsAt && Number.isFinite(resetMs)) {
      if (resetMs > latestExhaustedResetMs) {
        latestExhaustedResetMs = resetMs;
        latestExhaustedReset = window.resetsAt;
      }
    }
  }

  // Respect driver-specific exhaustion rules (e.g. Codex plan windows vs credit cap).
  const exhausted = exhaustedWin !== undefined;
  return {
    headroomPercent: Math.max(0, Math.min(100, Math.round((100 - bindingUsed) * 10) / 10)),
    usedPercent: Math.round(bindingUsed * 10) / 10,
    exhausted,
    resetsAt: exhaustedWin?.resetsAt ?? bindingReset,
    unblocksAt: exhausted ? (latestExhaustedReset ?? exhaustedWin.resetsAt ?? null) : null,
    stale,
  };
}

export function providerSupportsModel(
  provider: ServerProvider,
  model: string | undefined,
): boolean {
  if (model === undefined || model.trim().length === 0) return true;
  if (provider.models.length === 0) return true;
  return provider.models.some(
    (entry) => entry.slug === model || entry.aliases?.includes(model) === true,
  );
}

function defaultPoolLabel(driver: ProviderDriverKind, managed: boolean): string {
  if (driver === "claudeAgent") return managed ? "Claude Managed" : "Claude";
  if (driver === "antigravity") return "Antigravity";
  return driver;
}

/**
 * Resolves explicit `settings.providerPools` plus zero-config implicit pools when 2+ eligible
 * subscription accounts exist for a driver (e.g. Managed Claude pools or multi-account Antigravity).
 * Deduplicates members within each pool by underlying account identity.
 */
export function resolveEffectiveProviderPools(input: {
  readonly settings: Pick<ServerSettings, "providerPools" | "projectSettingsOverrides"> | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly projectId?: ProjectId | null | undefined;
}): ReadonlyArray<ResolvedProviderPool> {
  const byId = new Map(input.providers.map((provider) => [provider.instanceId, provider]));
  const explicit = input.settings?.providerPools ?? {};
  const pools: Array<ResolvedProviderPool> = [];
  const claimedInstances = new Set<ProviderInstanceId>();

  const projectAllows = (instanceId: ProviderInstanceId) =>
    input.settings === undefined ||
    input.projectId == null ||
    resolveProjectProviderInstanceEnabled(
      input.settings as ServerSettings,
      input.projectId,
      instanceId,
    );

  for (const [rawPoolId, config] of Object.entries(explicit) as Array<
    [ProviderPoolId, ProviderPoolConfig]
  >) {
    // Collect eligible members first when deduplicating by identity so an unavailable duplicate
    // never shadows a healthy instance sharing the same underlying login.
    const eligibleIdentities = new Set<string>();
    for (const memberConfig of config.members) {
      const provider = byId.get(memberConfig.instanceId);
      if (provider === undefined || provider.driver !== config.driver) continue;
      if (!projectAllows(provider.instanceId)) continue;
      if (isProviderEligibleForAutoPool(provider)) {
        eligibleIdentities.add(providerAccountIdentityKey(provider));
      }
    }
    const seenIdentities = new Set<string>();
    const members: Array<ResolvedProviderPoolMember> = [];
    for (const memberConfig of config.members) {
      const provider = byId.get(memberConfig.instanceId);
      if (provider === undefined || provider.driver !== config.driver) continue;
      if (!projectAllows(provider.instanceId)) continue;
      const identityKey = providerAccountIdentityKey(provider);
      if (!isProviderEligibleForAutoPool(provider) && eligibleIdentities.has(identityKey)) {
        continue;
      }
      if (seenIdentities.has(identityKey)) continue;
      seenIdentities.add(identityKey);
      claimedInstances.add(provider.instanceId);
      members.push({
        instanceId: memberConfig.instanceId,
        role: memberConfig.role,
        ...(memberConfig.maxConcurrentRuns === undefined
          ? {}
          : { maxConcurrentRuns: memberConfig.maxConcurrentRuns }),
        provider,
        identityKey,
      });
    }
    if (members.length === 0) continue;
    const isManaged = members.some((member) => member.provider.managedPool !== undefined);
    pools.push({
      poolId: rawPoolId,
      driver: config.driver,
      label: config.label ?? defaultPoolLabel(config.driver, isManaged),
      mode: config.mode,
      autoFailover: config.autoFailover,
      softReservePercent: config.softReservePercent ?? DEFAULT_SOFT_RESERVE_PERCENT,
      preferSameEgressZone: config.preferSameEgressZone ?? true,
      isImplicit: false,
      members,
    });
  }

  // Synthesize implicit managed Claude pool when 2+ eligible managed Claude instances exist unclaimed.
  const unclaimedManagedClaude = input.providers.filter(
    (provider) =>
      provider.driver === "claudeAgent" &&
      provider.managedPool !== undefined &&
      !claimedInstances.has(provider.instanceId) &&
      isProviderEligibleForAutoPool(provider) &&
      projectAllows(provider.instanceId),
  );
  if (
    unclaimedManagedClaude.length >= 2 &&
    !Object.hasOwn(explicit, IMPLICIT_CLAUDE_MANAGED_POOL_ID)
  ) {
    const sorted = [...unclaimedManagedClaude].sort((left, right) => {
      const leftDefault = left.instanceId === "claudeAgent" ? 0 : 1;
      const rightDefault = right.instanceId === "claudeAgent" ? 0 : 1;
      if (leftDefault !== rightDefault) return leftDefault - rightDefault;
      return (left.displayName ?? left.instanceId).localeCompare(
        right.displayName ?? right.instanceId,
      );
    });
    const seen = new Set<string>();
    const members: Array<ResolvedProviderPoolMember> = [];
    for (const provider of sorted) {
      const identityKey = providerAccountIdentityKey(provider);
      if (seen.has(identityKey)) continue;
      seen.add(identityKey);
      members.push({
        instanceId: provider.instanceId,
        role: "primary",
        provider,
        identityKey,
      });
    }
    if (members.length >= 2) {
      pools.push({
        poolId: IMPLICIT_CLAUDE_MANAGED_POOL_ID,
        driver: ProviderDriverKind.make("claudeAgent"),
        label: "Claude Managed",
        mode: "priority_drain",
        autoFailover: false,
        softReservePercent: DEFAULT_SOFT_RESERVE_PERCENT,
        preferSameEgressZone: true,
        isImplicit: true,
        members,
      });
    }
  }

  // Synthesize implicit Antigravity pool when 2+ eligible OAuth Antigravity instances exist unclaimed.
  const unclaimedAntigravity = input.providers.filter(
    (provider) =>
      provider.driver === "antigravity" &&
      !claimedInstances.has(provider.instanceId) &&
      isProviderEligibleForAutoPool(provider) &&
      projectAllows(provider.instanceId),
  );
  if (unclaimedAntigravity.length >= 2 && !Object.hasOwn(explicit, IMPLICIT_ANTIGRAVITY_POOL_ID)) {
    const sorted = [...unclaimedAntigravity].sort((left, right) => {
      const leftDefault = left.instanceId === "antigravity" ? 0 : 1;
      const rightDefault = right.instanceId === "antigravity" ? 0 : 1;
      if (leftDefault !== rightDefault) return leftDefault - rightDefault;
      return (left.displayName ?? left.instanceId).localeCompare(
        right.displayName ?? right.instanceId,
      );
    });
    const seen = new Set<string>();
    const members: Array<ResolvedProviderPoolMember> = [];
    for (const provider of sorted) {
      const identityKey = providerAccountIdentityKey(provider);
      if (seen.has(identityKey)) continue;
      seen.add(identityKey);
      members.push({
        instanceId: provider.instanceId,
        role: "primary",
        provider,
        identityKey,
      });
    }
    if (members.length >= 2) {
      pools.push({
        poolId: IMPLICIT_ANTIGRAVITY_POOL_ID,
        driver: ProviderDriverKind.make("antigravity"),
        label: "Antigravity",
        mode: "balanced_headroom",
        autoFailover: false,
        softReservePercent: 90,
        preferSameEgressZone: true,
        isImplicit: true,
        members,
      });
    }
  }

  return pools;
}

export function findPoolForInstance(
  pools: ReadonlyArray<ResolvedProviderPool>,
  instanceId: ProviderInstanceId,
): ResolvedProviderPool | undefined {
  return pools.find((pool) => pool.members.some((member) => member.instanceId === instanceId));
}

function resetUrgencyBonus(resetsAt: string | null, nowMs: number): number {
  if (!resetsAt) return 0;
  const resetMs = Date.parse(resetsAt);
  if (!Number.isFinite(resetMs) || resetMs <= nowMs) return 0;
  const hoursLeft = (resetMs - nowMs) / (60 * 60_000);
  // Gently favor accounts whose quota window resets within 6 hours so unused quota isn't wasted.
  if (hoursLeft <= 2) return 10;
  if (hoursLeft <= 6) return 5;
  return 0;
}

export function rankPoolMembers(input: {
  readonly pool: ResolvedProviderPool;
  readonly model?: string | undefined;
  readonly nowMs: number;
  readonly activeRunsByInstance?: ReadonlyMap<ProviderInstanceId, number> | undefined;
  readonly currentInstanceId?: ProviderInstanceId | undefined;
  readonly preferredEgressZone?: string | undefined;
  readonly purpose: PoolSelectionPurpose;
  readonly excludedInstanceIds?: ReadonlySet<ProviderInstanceId> | undefined;
  readonly excludedIdentityKeys?: ReadonlySet<string> | undefined;
}): ReadonlyArray<RankedPoolCandidate> {
  const { pool, model, nowMs, purpose } = input;
  const preferSameZone =
    pool.preferSameEgressZone &&
    input.preferredEgressZone !== undefined &&
    input.preferredEgressZone.length > 0 &&
    (purpose === "failover" || purpose === "recovery" || purpose === "delegate");

  const ranked: Array<{ readonly order: number; readonly candidate: RankedPoolCandidate }> = [];

  for (let index = 0; index < pool.members.length; index++) {
    const member = pool.members[index]!;
    if (input.excludedInstanceIds?.has(member.instanceId)) continue;
    if (input.excludedIdentityKeys?.has(member.identityKey)) continue;
    if (
      (purpose === "failover" || purpose === "recovery") &&
      member.instanceId === input.currentInstanceId
    ) {
      continue;
    }
    if (member.role === "manual_only") continue;
    if (!isProviderEligibleForAutoPool(member.provider)) continue;
    if (!providerSupportsModel(member.provider, model)) continue;

    const activeRuns = input.activeRunsByInstance?.get(member.instanceId) ?? 0;
    if (member.maxConcurrentRuns !== undefined && activeRuns >= member.maxConcurrentRuns) {
      continue;
    }

    const headroom = providerHeadroom(member.provider, nowMs, model);
    if (headroom.exhausted) continue;

    const memberZone = member.provider.managedPool?.egressZone;
    const sameZone =
      input.preferredEgressZone !== undefined &&
      memberZone !== undefined &&
      memberZone === input.preferredEgressZone;

    const aboveSoftReserve =
      headroom.usedPercent !== null && headroom.usedPercent >= pool.softReservePercent;

    // Score for balanced_headroom (higher is better). Penalize stale/unknown usage so confirmed
    // healthy accounts win over unprobed ones.
    const baseHeadroom = headroom.headroomPercent ?? 25;
    const stalePenalty = headroom.stale ? 15 : 0;
    const urgency = headroom.stale ? 0 : resetUrgencyBonus(headroom.resetsAt, nowMs);
    const score = baseHeadroom + urgency - stalePenalty - activeRuns * CONCURRENCY_PENALTY_PER_RUN;

    ranked.push({
      order: index,
      candidate: {
        member,
        headroom,
        activeRuns,
        sameZone,
        aboveSoftReserve,
        score,
      },
    });
  }

  const roleRank = (role: ProviderPoolMemberRole) =>
    role === "primary" ? 0 : role === "spillover" ? 1 : 2;

  ranked.sort((left, right) => {
    const a = left.candidate;
    const b = right.candidate;

    // Stay in the same egress zone (e.g. VN main <-> team) before crossing regions.
    if (preferSameZone && a.sameZone !== b.sameZone) {
      return a.sameZone ? -1 : 1;
    }

    // Soft reserve keeps fresh threads/delegates from draining an account past its threshold
    // while another healthy member still has headroom (applies to both priority_drain and balanced_headroom).
    const applySoftReserve = purpose === "new_thread" || purpose === "delegate";
    if (applySoftReserve && a.aboveSoftReserve !== b.aboveSoftReserve) {
      return a.aboveSoftReserve ? 1 : -1;
    }

    // On failover, prefer members with fresh usage measurements over stale/unknown ones.
    if (purpose === "failover" && a.headroom.stale !== b.headroom.stale) {
      return a.headroom.stale ? 1 : -1;
    }

    if (pool.mode === "priority_drain" || pool.mode === "manual") {
      const roleDiff = roleRank(a.member.role) - roleRank(b.member.role);
      if (roleDiff !== 0) return roleDiff;
      if (purpose === "delegate" && a.activeRuns !== b.activeRuns) {
        return a.activeRuns - b.activeRuns;
      }
      return left.order - right.order;
    }

    // balanced_headroom: keep primary ahead of spillover (below soft reserve), then highest score.
    const roleDiff = roleRank(a.member.role) - roleRank(b.member.role);
    if (roleDiff !== 0) return roleDiff;
    if (Math.abs(b.score - a.score) > 0.001) {
      return b.score - a.score;
    }
    return left.order - right.order;
  });

  return ranked.map((entry) => entry.candidate);
}

/**
 * Earliest future quota reset across all eligible (non-manual-only) members of a pool,
 * used when every account in an Auto pool is exhausted so recovery wakes on the first available account.
 */
export function earliestPoolResetAt(input: {
  readonly pool: ResolvedProviderPool;
  readonly model?: string | undefined;
  readonly nowMs: number;
}): { readonly resetsAt: string; readonly instanceId: ProviderInstanceId } | null {
  let earliest: {
    readonly resetsAt: string;
    readonly resetMs: number;
    readonly instanceId: ProviderInstanceId;
  } | null = null;
  for (const member of input.pool.members) {
    if (member.role === "manual_only") continue;
    if (!isProviderEligibleForAutoPool(member.provider)) continue;
    if (!providerSupportsModel(member.provider, input.model)) continue;
    const headroom = providerHeadroom(member.provider, input.nowMs, input.model);
    const resetIso = headroom.unblocksAt ?? headroom.resetsAt;
    if (!resetIso) continue;
    const resetMs = Date.parse(resetIso);
    if (!Number.isFinite(resetMs) || resetMs <= input.nowMs) continue;
    if (earliest === null || resetMs < earliest.resetMs) {
      earliest = { resetsAt: resetIso, resetMs, instanceId: member.instanceId };
    }
  }
  return earliest === null
    ? null
    : { resetsAt: earliest.resetsAt, instanceId: earliest.instanceId };
}

export interface LimitRecoveryPoolSuggestion {
  readonly pool: ResolvedProviderPool;
  readonly targetProvider: ServerProvider;
  readonly modelSelection: ModelSelection;
  readonly headroomPercent: number | null;
  readonly stale: boolean;
  readonly crossesZone: boolean;
  readonly startsFreshSession: boolean;
}

/**
 * Recommends the best healthy sibling account in the same pool for a manual 1-click
 * limit-recovery continuation (works even when the exhausted account has no `resetAt`).
 */
export function resolveLimitRecoveryPoolSuggestion(input: {
  readonly currentSelection: ModelSelection;
  readonly accountRouting?: ThreadAccountRouting | null | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings?:
    | Pick<ServerSettings, "providerPools" | "projectSettingsOverrides">
    | undefined;
  readonly projectId?: ProjectId | null | undefined;
  readonly nowMs: number;
}): LimitRecoveryPoolSuggestion | null {
  const currentProvider = input.providers.find(
    (provider) => provider.instanceId === input.currentSelection.instanceId,
  );
  const pools = resolveEffectiveProviderPools({
    settings: input.settings,
    providers: input.providers,
    projectId: input.projectId ?? null,
  });
  const pool =
    (input.accountRouting
      ? pools.find(
          (entry) =>
            entry.poolId === input.accountRouting?.poolId &&
            (currentProvider === undefined || entry.driver === currentProvider.driver) &&
            entry.members.some((member) => member.instanceId === input.currentSelection.instanceId),
        )
      : undefined) ?? findPoolForInstance(pools, input.currentSelection.instanceId);
  if (pool === undefined || pool.members.length < 2) return null;

  const ranked = rankPoolMembers({
    pool,
    model: input.currentSelection.model,
    nowMs: input.nowMs,
    currentInstanceId: input.currentSelection.instanceId,
    preferredEgressZone: currentProvider?.managedPool?.egressZone,
    excludedInstanceIds: new Set([input.currentSelection.instanceId]),
    ...(currentProvider
      ? { excludedIdentityKeys: new Set([providerAccountIdentityKey(currentProvider)]) }
      : {}),
    purpose: "recovery",
  });
  const best = ranked[0];
  if (best === undefined) return null;

  const targetProvider = best.member.provider;
  const currentZone = currentProvider?.managedPool?.egressZone;
  const targetZone = targetProvider.managedPool?.egressZone;
  const crossesZone =
    currentZone !== undefined && targetZone !== undefined && currentZone !== targetZone;
  const currentGroupKey = currentProvider?.continuation?.groupKey;
  const targetGroupKey = targetProvider.continuation?.groupKey;
  const startsFreshSession =
    crossesZone ||
    currentGroupKey === undefined ||
    targetGroupKey === undefined ||
    currentGroupKey !== targetGroupKey;

  return {
    pool,
    targetProvider,
    modelSelection: {
      ...input.currentSelection,
      instanceId: targetProvider.instanceId,
    },
    headroomPercent: best.headroom.stale ? null : best.headroom.headroomPercent,
    stale: best.headroom.stale,
    crossesZone,
    startsFreshSession,
  };
}
