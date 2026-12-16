import type {
  ProviderInstanceId,
  ProviderPoolConfig,
  ProviderPoolConfigMap,
  ProviderPoolHealthMarkSummary,
  ProviderPoolMemberTier,
  ProviderPoolMutationInput,
  ServerProvider,
  ServerProviderUsageWindow,
} from "@onicode/contracts";
import {
  applyProviderPoolMutation,
  computeProviderIdentityHash,
  hasResolvedAccountIdentity,
  isProjectedClosedMarkActive,
  providerAccountIdentityKey,
  providerHeadroom,
  type ResolvedProviderPool,
  type ResolvedProviderPoolMember,
} from "@onicode/shared/providerPools";
import { isUsageWindowExhaustedPercent } from "@onicode/shared/usageLimits";

export interface PendingPoolMutation {
  readonly clientOpId: string;
  readonly input: ProviderPoolMutationInput;
  readonly createdWithPools: ProviderPoolConfigMap | undefined;
  readonly settled?: boolean | undefined;
  /** Server's pool map snapshot at the moment this op's RPC resolved, to avoid dropping newer ops on earlier broadcasts. */
  readonly settledWithPools?: ProviderPoolConfigMap | undefined;
  /** Canonical JSON of the pool returned by `mutateProviderPool`, when available. */
  readonly expectedPoolJson?: string | undefined;
}

/**
 * Drops settled optimistic mutations only once the live `serverPools` either reflects the op's
 * returned pool snapshot or advances *after* the op settled (preventing an earlier broadcast from
 * prematurely dropping a later rapid edit).
 */
export function pruneReconciledPendingPoolMutations(
  pending: ReadonlyArray<PendingPoolMutation>,
  serverPools: ProviderPoolConfigMap | undefined,
): ReadonlyArray<PendingPoolMutation> {
  return pending.filter((op) => {
    if (!op.settled) return true;
    if (op.expectedPoolJson !== undefined && op.input.poolId !== undefined) {
      const currentPool = serverPools?.[op.input.poolId] ?? null;
      if (JSON.stringify(currentPool) === op.expectedPoolJson) {
        return false;
      }
    }
    const baseline = op.settledWithPools ?? op.createdWithPools;
    return serverPools === baseline;
  });
}

export const POOL_TIER_ORDER: ReadonlyArray<ProviderPoolMemberTier> = [
  "burn_first",
  "balanced",
  "reserve",
  "paused",
];

/**
 * Applies pending optimistic pool mutations sequentially over the server's pool map so UI state
 * reflects tier edits, drags, and policy switches on frame 0 (`0ms`).
 */
export function applyPendingPoolMutations(input: {
  readonly pools: ProviderPoolConfigMap | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly pending: ReadonlyArray<PendingPoolMutation>;
}): ProviderPoolConfigMap {
  let current: ProviderPoolConfigMap = input.pools ?? {};
  for (const op of input.pending) {
    const next = applyProviderPoolMutation({
      providerPools: current,
      providers: input.providers,
      mutation: op.input,
    });
    current = next.providerPools;
  }
  return current;
}

export interface DuplicateProviderAccountGroup {
  readonly identityHash: string;
  readonly providers: ReadonlyArray<ServerProvider>;
}

/** Detects multiple authenticated instances of the same driver pointing at the same account. */
export function findDuplicateProviderAccountGroups(
  providers: ReadonlyArray<ServerProvider>,
): ReadonlyArray<DuplicateProviderAccountGroup> {
  const groups = new Map<string, Array<ServerProvider>>();
  for (const provider of providers) {
    if (!provider.enabled || provider.auth.status !== "authenticated") continue;
    if (provider.driver !== "antigravity" && provider.driver !== "claudeAgent") continue;
    if (provider.managedPool !== undefined) continue;
    if (!hasResolvedAccountIdentity(provider)) continue;
    const hash = computeProviderIdentityHash(providerAccountIdentityKey(provider));
    const key = `${provider.driver}:${hash}`;
    const existing = groups.get(key);
    if (existing) {
      existing.push(provider);
    } else {
      groups.set(key, [provider]);
    }
  }
  const duplicates: Array<DuplicateProviderAccountGroup> = [];
  for (const [key, list] of groups) {
    if (list.length >= 2) {
      duplicates.push({
        identityHash: key.slice(key.indexOf(":") + 1),
        providers: list,
      });
    }
  }
  return duplicates;
}

export interface MemberUsageMeters {
  readonly sessionRemaining: number | null;
  readonly weeklyRemaining: number | null;
  readonly sessionResetsAt: string | null;
  readonly weeklyResetsAt: string | null;
  readonly quotaBlocked: boolean;
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

function windowRemaining(window: ServerProviderUsageWindow, nowMs: number): number {
  if (window.resetsAt) {
    const resetMs = Date.parse(window.resetsAt);
    if (Number.isFinite(resetMs) && resetMs <= nowMs) {
      return 100;
    }
  }
  if (isUsageWindowExhaustedPercent(window.usedPercent)) return 0;
  return clampPercent(100 - window.usedPercent);
}

function isClosedMarkActiveAt(mark: ProviderPoolHealthMarkSummary, nowMs: number): boolean {
  return isProjectedClosedMarkActive(mark, nowMs);
}

/**
 * Extracts compact 5h (session) and 7d (weekly) remaining percentages, overlaying live
 * `PoolHealthTracker` closed quota marks so a freshly 429'd account never renders green.
 */
export function resolveMemberUsageMeters(
  provider: ServerProvider,
  nowMs: number,
): MemberUsageMeters {
  const marks = provider.poolHealth ?? [];
  const quotaBlocked = marks.some(
    (mark) =>
      isClosedMarkActiveAt(mark, nowMs) &&
      (mark.kind === "quota_hard" || mark.kind === "quota_soft"),
  );
  const windows = (provider.usageLimits?.windows ?? []).filter(
    (win) => win.id !== "monthly_spend" && win.id !== "individual",
  );

  let sessionWin: ServerProviderUsageWindow | undefined;
  let weeklyWin: ServerProviderUsageWindow | undefined;
  for (const win of windows) {
    const mins = win.windowDurationMins;
    const isWeekly =
      win.kind === "weekly" ||
      (mins !== undefined && mins >= 1440) ||
      /weekly|7d|seven_day/i.test(win.id);
    const isSession =
      !isWeekly &&
      (win.kind === "session" ||
        (mins !== undefined && mins <= 360) ||
        /5h|five_hour|session/i.test(win.id));
    if (isSession) {
      if (sessionWin === undefined || win.usedPercent > sessionWin.usedPercent) {
        sessionWin = win;
      }
    } else if (isWeekly) {
      if (weeklyWin === undefined || win.usedPercent > weeklyWin.usedPercent) {
        weeklyWin = win;
      }
    }
  }

  let sessionRemaining = sessionWin ? windowRemaining(sessionWin, nowMs) : null;
  let weeklyRemaining = weeklyWin ? windowRemaining(weeklyWin, nowMs) : null;
  if (quotaBlocked) {
    // A live closed quota refusal overrides stale snapshot % until rollover or canary confirms open.
    if (weeklyRemaining !== null && weeklyRemaining <= 5) {
      weeklyRemaining = 0;
    } else if (sessionRemaining !== null) {
      sessionRemaining = 0;
    } else if (weeklyRemaining !== null) {
      weeklyRemaining = 0;
    }
  }

  return {
    sessionRemaining,
    weeklyRemaining,
    sessionResetsAt: sessionWin?.resetsAt ?? null,
    weeklyResetsAt: weeklyWin?.resetsAt ?? null,
    quotaBlocked,
  };
}

export type MemberHealthStatusKind =
  | "healthy"
  | "auth_broken"
  | "unproven_canary"
  | "unproven_ready"
  | "exhausted_short"
  | "exhausted_weekly"
  | "paused_circuit";

export interface MemberHealthStatus {
  readonly kind: MemberHealthStatusKind;
  readonly resetsAtMs: number | null;
  readonly resetsAtIso: string | null;
  readonly isBurnFirst: boolean;
  readonly needsSecondTick: boolean;
}

const TWO_MINUTES_MS = 2 * 60_000;
const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60_000;

function pickPrimaryMark(
  marks: ReadonlyArray<ProviderPoolHealthMarkSummary>,
  nowMs: number,
): ProviderPoolHealthMarkSummary | null {
  const auth = marks.find((mark) => mark.kind === "auth_broken" && mark.state === "closed");
  if (auth) return auth;
  const closedQuota = marks.find(
    (mark) =>
      isClosedMarkActiveAt(mark, nowMs) &&
      (mark.kind === "quota_hard" || mark.kind === "quota_soft"),
  );
  if (closedQuota) return closedQuota;
  const unproven = marks.find((mark) => mark.state === "unproven");
  if (unproven) return unproven;
  const breaker = marks.find(
    (mark) =>
      isClosedMarkActiveAt(mark, nowMs) &&
      (mark.kind === "circuit_open" || mark.kind === "spawn_crash"),
  );
  if (breaker) return breaker;
  return null;
}

export function resolveMemberHealthStatus(
  member: ResolvedProviderPoolMember,
  nowMs: number,
): MemberHealthStatus {
  const isBurnFirst = member.tier === "burn_first";
  const marks = member.provider.poolHealth ?? [];
  const primaryMark = pickPrimaryMark(marks, nowMs);
  const headroom = providerHeadroom(member.provider, nowMs);

  if (primaryMark?.kind === "auth_broken" || member.provider.auth.status === "unauthenticated") {
    return {
      kind: "auth_broken",
      resetsAtMs: null,
      resetsAtIso: null,
      isBurnFirst,
      needsSecondTick: false,
    };
  }

  if (primaryMark?.state === "unproven") {
    return {
      kind: primaryMark.canaryInFlight ? "unproven_canary" : "unproven_ready",
      resetsAtMs: null,
      resetsAtIso: null,
      isBurnFirst,
      needsSecondTick: false,
    };
  }

  if (primaryMark && (primaryMark.kind === "circuit_open" || primaryMark.kind === "spawn_crash")) {
    const untilMs = primaryMark.until ? Date.parse(primaryMark.until) : NaN;
    const validUntil = Number.isFinite(untilMs) && untilMs > nowMs ? untilMs : null;
    return {
      kind: "paused_circuit",
      resetsAtMs: validUntil,
      resetsAtIso: validUntil !== null ? (primaryMark.until ?? null) : null,
      isBurnFirst,
      needsSecondTick: validUntil !== null && validUntil - nowMs <= TWO_MINUTES_MS,
    };
  }

  const isExhausted =
    (primaryMark !== null &&
      primaryMark.state === "closed" &&
      (primaryMark.kind === "quota_hard" || primaryMark.kind === "quota_soft")) ||
    headroom.exhausted;

  if (isExhausted) {
    const markMs = primaryMark?.until ? Date.parse(primaryMark.until) : NaN;
    const headroomResetIso = headroom.exhausted ? (headroom.unblocksAt ?? headroom.resetsAt) : null;
    const headroomMs = headroomResetIso ? Date.parse(headroomResetIso) : NaN;
    const validMarkMs = Number.isFinite(markMs) && markMs > nowMs ? markMs : null;
    const validHeadroomMs = Number.isFinite(headroomMs) && headroomMs > nowMs ? headroomMs : null;
    let resetsAtMs: number | null = null;
    let resetsAtIso: string | null = null;
    if (validMarkMs !== null && (validHeadroomMs === null || validMarkMs >= validHeadroomMs)) {
      resetsAtMs = validMarkMs;
      resetsAtIso = primaryMark?.until ?? null;
    } else if (validHeadroomMs !== null) {
      resetsAtMs = validHeadroomMs;
      resetsAtIso = headroomResetIso;
    }
    const deltaMs = resetsAtMs !== null ? resetsAtMs - nowMs : null;
    const isWeekly = deltaMs !== null && deltaMs > TWENTY_FOUR_HOURS_MS;
    return {
      kind: isWeekly ? "exhausted_weekly" : "exhausted_short",
      resetsAtMs,
      resetsAtIso,
      isBurnFirst,
      needsSecondTick: deltaMs !== null && deltaMs > 0 && deltaMs <= TWO_MINUTES_MS,
    };
  }

  return {
    kind: "healthy",
    resetsAtMs: null,
    resetsAtIso: null,
    isBurnFirst,
    needsSecondTick: false,
  };
}

export function formatCompactCountdown(remainingMs: number): string {
  const safeMs = Math.max(0, remainingMs);
  if (safeMs < TWO_MINUTES_MS) {
    const seconds = Math.max(1, Math.ceil(safeMs / 1000));
    return `${seconds}s`;
  }
  const totalMinutes = Math.ceil(safeMs / 60_000);
  if (totalMinutes < 60) {
    return `${totalMinutes}m`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
}

/** True when every member in the pool is `balanced`, allowing a calm flat list without tier headers. */
export function isFlatBalancedPool(pool: ResolvedProviderPool): boolean {
  return pool.members.every((member) => member.tier === "balanced");
}

/** True when the pool spans 2+ distinct egress zones (e.g. Managed Claude VN + AU). */
export function poolHasMultipleEgressZones(pool: ResolvedProviderPool): boolean {
  const zones = new Set<string>();
  for (const member of pool.members) {
    const zone = member.provider.managedPool?.egressZone?.trim();
    if (zone) zones.add(zone);
  }
  return zones.size >= 2;
}

/** Managed Claude delegates internal priority to SCC, so per-member Burn First is disabled there. */
export function poolSupportsBurnFirst(pool: ResolvedProviderPool): boolean {
  return !(
    pool.driver === "claudeAgent" &&
    pool.members.some((member) => member.provider.managedPool !== undefined)
  );
}

function resolveStoredMemberId(
  pool: ResolvedProviderPool,
  existingConfig: ProviderPoolConfig | undefined,
  localInstanceId: ProviderInstanceId,
): ProviderInstanceId {
  if (!existingConfig) return localInstanceId;
  const resolvedMember = pool.members.find((member) => member.instanceId === localInstanceId);
  const targetHash =
    resolvedMember !== undefined && hasResolvedAccountIdentity(resolvedMember.provider)
      ? computeProviderIdentityHash(providerAccountIdentityKey(resolvedMember.provider))
      : undefined;
  if (targetHash !== undefined) {
    const byHash = existingConfig.members.find((member) => member.identityHash === targetHash);
    if (byHash !== undefined) return byHash.instanceId;
  }
  const exact = existingConfig.members.find(
    (member) =>
      member.instanceId === localInstanceId &&
      (targetHash === undefined ||
        member.identityHash === undefined ||
        member.identityHash === targetHash),
  );
  if (exact !== undefined) return exact.instanceId;
  return localInstanceId;
}

/**
 * Computes the next full member order after dragging `sourceId` to `targetId` while preserving
 * dormant members from other machines and matching synced members by verified `identityHash`.
 */
export function computeReorderedMemberIds(input: {
  readonly pool: ResolvedProviderPool;
  readonly existingConfig: ProviderPoolConfig | undefined;
  readonly sourceId: ProviderInstanceId;
  readonly targetId: ProviderInstanceId;
  readonly position: "before" | "after";
}): ReadonlyArray<ProviderInstanceId> | null {
  if (input.sourceId === input.targetId) return null;
  const storedSourceId = resolveStoredMemberId(input.pool, input.existingConfig, input.sourceId);
  const storedTargetId = resolveStoredMemberId(input.pool, input.existingConfig, input.targetId);
  if (storedSourceId === storedTargetId) return null;
  const visibleOrder = input.pool.members.map((m) => m.instanceId);
  const fullOrder = input.existingConfig
    ? input.existingConfig.members.map((m) => m.instanceId)
    : [...visibleOrder];
  if (!fullOrder.includes(storedSourceId)) fullOrder.push(storedSourceId);
  if (!fullOrder.includes(storedTargetId)) fullOrder.push(storedTargetId);

  const withoutSource = fullOrder.filter((id) => id !== storedSourceId);
  const targetIdx = withoutSource.indexOf(storedTargetId);
  if (targetIdx < 0) return null;
  const insertAt = input.position === "after" ? targetIdx + 1 : targetIdx;
  withoutSource.splice(insertAt, 0, storedSourceId);
  return withoutSource;
}

/**
 * Computes the atomic `targetIndex` for `setMemberTier` when moving `sourceId` into a different
 * tier beside `targetId`.
 */
export function computeSetTierTargetIndex(input: {
  readonly pool: ResolvedProviderPool;
  readonly existingConfig: ProviderPoolConfig | undefined;
  readonly sourceId: ProviderInstanceId;
  readonly targetId: ProviderInstanceId;
  readonly position: "before" | "after";
}): number | undefined {
  const reordered = computeReorderedMemberIds(input);
  if (!reordered) return undefined;
  const storedSourceId = resolveStoredMemberId(input.pool, input.existingConfig, input.sourceId);
  const idx = reordered.indexOf(storedSourceId);
  return idx >= 0 ? idx : undefined;
}
