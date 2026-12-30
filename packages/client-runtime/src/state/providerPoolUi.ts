import type { ModelSelection } from "@onicode/contracts/modelSelection";
import type { ProviderInstanceId } from "@onicode/contracts/providerInstance";
import type {
  ProviderPoolConfig,
  ProviderPoolConfigMap,
  ProviderPoolId,
  ProviderPoolMemberTier,
  ProviderPoolMutationInput,
  ThreadAccountRouting,
} from "@onicode/contracts/providerPool";
import type { ServerProviderUsageWindow } from "@onicode/contracts/providerUsageLimits";
import type { ServerProvider } from "@onicode/contracts/server";
import {
  MODEL_MARK_SCOPE_PREFIX,
  applyProviderPoolMutation,
  computeProviderIdentityHash,
  derivePoolHealthViewFromProvider,
  dynamicWeeklyReservePercent,
  findPoolForInstance,
  hasResolvedAccountIdentity,
  isProjectedClosedMarkActive,
  isProviderEligibleForAutoPool,
  poolBlockEvicts,
  poolMemberForThread,
  poolMemberBlock,
  poolMeterScopeForModel,
  providerAccountIdentityKey,
  providerHeadroom,
  providerSupportsModel,
  rankPoolMembers,
  type ResolvedProviderPool,
  type ResolvedProviderPoolMember,
} from "@onicode/shared/providerPools";
import {
  bindingUsageWindows,
  isUsageWindowExhaustedPercent,
  windowLimitsModel,
} from "@onicode/shared/usageLimits";

export interface PendingPoolMutation {
  readonly clientOpId: string;
  readonly input: ProviderPoolMutationInput;
  /** The pool states, as JSON, that the server can still show from before this edit. */
  readonly priorPoolJsons: ReadonlyArray<string>;
  /** The pool the server answered with. Set once the edit is saved. */
  readonly savedPoolJson?: string | undefined;
}

const poolJson = (pools: ProviderPoolConfigMap | undefined, poolId: ProviderPoolId | undefined) =>
  JSON.stringify((poolId === undefined ? undefined : pools?.[poolId]) ?? null);

export function addPendingPoolMutation(
  pending: ReadonlyArray<PendingPoolMutation>,
  op: {
    readonly clientOpId: string;
    readonly input: ProviderPoolMutationInput;
    readonly serverPools: ProviderPoolConfigMap | undefined;
  },
): ReadonlyArray<PendingPoolMutation> {
  const { clientOpId, input, serverPools } = op;
  const active = pruneSavedPoolMutations(pending, serverPools);
  const earlier = active.filter((entry) => entry.input.poolId === input.poolId);
  return [
    ...active,
    {
      clientOpId,
      input,
      priorPoolJsons: [
        poolJson(serverPools, input.poolId),
        ...earlier.flatMap((entry) =>
          entry.savedPoolJson === undefined
            ? entry.priorPoolJsons
            : [...entry.priorPoolJsons, entry.savedPoolJson],
        ),
      ],
    },
  ];
}

/** Records the server's answer. Edits made after this one now expect to see its result first. */
export function savePendingPoolMutation(
  pending: ReadonlyArray<PendingPoolMutation>,
  clientOpId: string,
  savedPool: ProviderPoolConfig | null,
): ReadonlyArray<PendingPoolMutation> {
  const savedPoolJson = JSON.stringify(savedPool);
  const index = pending.findIndex((entry) => entry.clientOpId === clientOpId);
  const saved = pending[index];
  if (saved === undefined) return pending;
  return pending.map((entry, position) =>
    position === index
      ? { ...entry, savedPoolJson }
      : position > index && entry.input.poolId === saved.input.poolId
        ? { ...entry, priorPoolJsons: [...entry.priorPoolJsons, savedPoolJson] }
        : entry,
  );
}

/**
 * Keeps a saved edit on screen only while the server still shows the pool from before it. Any other
 * state already includes the edit, or a later one from another device that must not stay hidden.
 */
export function pruneSavedPoolMutations(
  pending: ReadonlyArray<PendingPoolMutation>,
  serverPools: ProviderPoolConfigMap | undefined,
): ReadonlyArray<PendingPoolMutation> {
  const arrivedThrough = new Map<ProviderPoolId | undefined, number>();
  for (const [index, { input, priorPoolJsons, savedPoolJson }] of pending.entries()) {
    if (savedPoolJson === undefined) continue;
    const shown = poolJson(serverPools, input.poolId);
    if (shown === savedPoolJson || !priorPoolJsons.includes(shown)) {
      arrivedThrough.set(input.poolId, index);
    }
  }
  if (arrivedThrough.size === 0) return pending;
  return pending.filter(
    (entry, index) =>
      entry.savedPoolJson === undefined || index > (arrivedThrough.get(entry.input.poolId) ?? -1),
  );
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

export interface MemberUsageMeter {
  /** Measured share left, 0..100. A refusal by the provider never changes it. */
  readonly remaining: number;
  readonly resetsAt: string | null;
}

export interface MemberUsageMeters {
  readonly session: MemberUsageMeter | null;
  readonly weekly: MemberUsageMeter | null;
  /** When usage was last read, and whether that is too long ago to rely on. */
  readonly checkedAtMs: number | null;
  readonly stale: boolean;
}

/** Highest first, so the tightest window of each length is the one shown. */
function tightestMeter(
  windows: ReadonlyArray<ServerProviderUsageWindow>,
  nowMs: number,
): MemberUsageMeter | null {
  let tightest: MemberUsageMeter | null = null;
  for (const window of windows) {
    const resetMs = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
    const remaining =
      resetMs <= nowMs
        ? 100
        : isUsageWindowExhaustedPercent(window.usedPercent)
          ? 0
          : Math.max(0, Math.min(100, Math.round(100 - window.usedPercent)));
    if (tightest === null || remaining < tightest.remaining) {
      tightest = { remaining, resetsAt: window.resetsAt ?? null };
    }
  }
  return tightest;
}

/** The short and weekly quota left on an account as a whole, as last measured. */
export function resolveMemberUsageMeters(
  provider: ServerProvider,
  nowMs: number,
): MemberUsageMeters {
  const windows = bindingUsageWindows(provider, null, nowMs);
  const { checkedAtMs, stale } = providerHeadroom(provider, nowMs);
  return {
    session: tightestMeter(
      windows.filter((window) => window.kind === "session"),
      nowMs,
    ),
    weekly: tightestMeter(
      windows.filter((window) => window.kind === "weekly"),
      nowMs,
    ),
    checkedAtMs: checkedAtMs ?? null,
    stale,
  };
}

export type MemberHealthStatusKind =
  | "healthy"
  | "disabled"
  | "not_installed"
  | "auth_broken"
  | "checking_account"
  | "pay_per_use"
  | "model_unavailable"
  | "exhausted_short"
  | "exhausted_weekly"
  | "throttled"
  | "overage";

export interface MemberHealthStatus {
  readonly kind: MemberHealthStatusKind;
  /** When the account opens again, if a deadline is known. */
  readonly resetsAtMs: number | null;
  readonly needsSecondTick: boolean;
}

const TWO_MINUTES_MS = 2 * 60_000;
const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60_000;
const HEALTHY: MemberHealthStatus = { kind: "healthy", resetsAtMs: null, needsSecondTick: false };

/** One model for each separate allowance of an account, or `undefined` for its single allowance. */
function allowanceModels(
  provider: ServerProvider,
  nowMs: number,
): ReadonlyArray<string | undefined> {
  if (provider.driver !== "antigravity") return [undefined];
  const closed = derivePoolHealthViewFromProvider(provider, null, nowMs)?.unavailableModels;
  const byScope = new Map(
    provider.models
      .filter((model) => closed?.has(model.slug) !== true)
      .map((model) => [poolMeterScopeForModel(provider.driver, provider, model.slug), model.slug]),
  );
  return byScope.size === 0 ? [undefined] : [...byScope.values()];
}

/**
 * Whether an account can take a run now and, if not, why and until when. Uses the router's own
 * block rules. Without a model it answers for the account as a whole, so a limit on one model
 * family is not reported here; `resolveMemberScopedLimits` lists those.
 */
export function resolveMemberHealthStatus(
  member: ResolvedProviderPoolMember,
  nowMs: number,
  model?: string | undefined,
): MemberHealthStatus {
  let opensFirst: MemberHealthStatus | null = null;
  for (const allowance of model === undefined ? allowanceModels(member.provider, nowMs) : [model]) {
    const status = memberStatusForModel(member, nowMs, allowance);
    if (status.kind === "healthy") return status;
    if (
      opensFirst === null ||
      (status.resetsAtMs ?? Infinity) < (opensFirst.resetsAtMs ?? Infinity)
    ) {
      opensFirst = status;
    }
  }
  return opensFirst ?? HEALTHY;
}

function memberStatusForModel(
  member: ResolvedProviderPoolMember,
  nowMs: number,
  model: string | undefined,
): MemberHealthStatus {
  const { provider } = member;
  const closed = (kind: MemberHealthStatusKind, resetsAtMs: number | null = null) => ({
    kind,
    resetsAtMs,
    needsSecondTick: resetsAtMs !== null && resetsAtMs - nowMs <= TWO_MINUTES_MS,
  });
  const block = poolMemberBlock({
    // Paused is the user's own choice, shown by the tier; the account may have its own trouble too.
    member: member.tier === "paused" ? { ...member, tier: "balanced" } : member,
    driver: provider.driver,
    model,
    nowMs,
  });
  switch (block) {
    case null:
    case "paused":
    case "at_capacity":
      return HEALTHY;
    case "disabled":
      return closed(provider.enabled ? "not_installed" : "disabled");
    case "signed_out":
      return closed("auth_broken");
    case "not_ready":
      return closed(provider.auth.status === "authenticated" ? "pay_per_use" : "checking_account");
    case "model":
      return closed("model_unavailable");
    case "refused":
    case "exhausted":
    case "overage": {
      const health = derivePoolHealthViewFromProvider(
        provider,
        poolMeterScopeForModel(provider.driver, provider, model),
        nowMs,
      );
      if (health?.authBroken) return closed("auth_broken");
      const headroom = providerHeadroom(provider, nowMs, model);
      const deadlines = [
        health?.state === "closed" ? health.untilMs : null,
        headroom.exhausted ? Date.parse(headroom.unblocksAt ?? "") : null,
        block === "overage" ? Date.parse(headroom.resetsAt ?? "") : null,
      ].filter((deadline): deadline is number => deadline != null && deadline > nowMs);
      const resetsAtMs = deadlines.length === 0 ? null : Math.max(...deadlines);
      if (block === "overage") return closed("overage", resetsAtMs);
      if (health?.kind === "throttle" && !headroom.exhausted)
        return closed("throttled", resetsAtMs);
      return closed(
        resetsAtMs !== null && resetsAtMs - nowMs > TWENTY_FOUR_HOURS_MS
          ? "exhausted_weekly"
          : "exhausted_short",
        resetsAtMs,
      );
    }
  }
}

export interface MemberScopedLimit {
  /** The model or model family that is closed, as a product name. */
  readonly name: string;
  readonly untilMs: number | null;
}

const capitalize = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);
const METER_SCOPE_NAMES: Readonly<Record<string, string>> = {
  gemini: "Gemini",
  "3p": "Claude & GPT",
};
const scopeName = (scope: string) =>
  METER_SCOPE_NAMES[scope] ?? scope.split(/[:_ ]/u).map(capitalize).join(" ");

/** Limits that close one model or model family and leave the rest of the account usable. */
export function resolveMemberScopedLimits(
  provider: Pick<ServerProvider, "driver" | "models" | "poolHealth" | "usageLimits">,
  nowMs: number,
): ReadonlyArray<MemberScopedLimit> {
  const untilByName = new Map<string, number | null>();
  const add = (name: string, untilMs: number | null) => {
    const known = untilByName.get(name);
    untilByName.set(
      name,
      known === undefined
        ? untilMs
        : known === null || untilMs === null
          ? null
          : Math.max(known, untilMs),
    );
  };
  for (const mark of provider.poolHealth ?? []) {
    if (!isProjectedClosedMarkActive(mark, nowMs) || mark.kind === "auth_broken") continue;
    const untilMs = mark.until === undefined ? null : Date.parse(mark.until);
    if (mark.scope.startsWith(MODEL_MARK_SCOPE_PREFIX)) {
      const slug = mark.scope.slice(MODEL_MARK_SCOPE_PREFIX.length);
      add(provider.models.find((model) => model.slug === slug)?.name ?? slug, untilMs);
    } else if (mark.scope in METER_SCOPE_NAMES) {
      add(scopeName(mark.scope), untilMs);
    } else if (mark.scope.startsWith("claude:")) {
      add(scopeName(mark.scope.slice("claude:".length)), untilMs);
    }
  }
  for (const window of provider.usageLimits?.windows ?? []) {
    const resetMs = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
    if (!isUsageWindowExhaustedPercent(window.usedPercent) || resetMs <= nowMs) continue;
    const scope =
      provider.driver === "antigravity"
        ? /^(gemini|3p)-/u.exec(window.id)?.[1]
        : provider.driver === "claudeAgent" && !windowLimitsModel(window, null)
          ? window.id.replace(/^seven_day_/u, "")
          : undefined;
    if (scope !== undefined) add(scopeName(scope), Number.isFinite(resetMs) ? resetMs : null);
  }
  return [...untilByName].map(([name, untilMs]) => ({ name, untilMs }));
}

/** Where Auto starts to prefer another account, as the share left on each meter. */
export function poolReserveTicks(
  pool: Pick<ResolvedProviderPool, "softReservePercent">,
  meters: MemberUsageMeters,
  nowMs: number,
): { readonly session: number; readonly weekly: number } {
  const weeklyResetMs = meters.weekly?.resetsAt ? Date.parse(meters.weekly.resetsAt) : null;
  return {
    session: Math.max(1, Math.min(50, 100 - pool.softReservePercent)),
    weekly: dynamicWeeklyReservePercent(weeklyResetMs, nowMs),
  };
}

export interface ThreadAccountRoute {
  readonly mode: "auto" | "pinned";
  /** The pool of the thread's account, whatever pool its stored routing names. */
  readonly pool: ResolvedProviderPool | undefined;
}

/**
 * How the server routes a thread: the same rules as `ProviderPoolRouter`. Stored routing alone does
 * not say, because a thread without any follows its pool.
 */
export function resolveThreadAccountRoute(input: {
  readonly pools: ReadonlyArray<ResolvedProviderPool>;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly instanceId: ProviderInstanceId;
  readonly accountRouting: ThreadAccountRouting | null | undefined;
}): ThreadAccountRoute {
  const { pools, providers, instanceId, accountRouting } = input;
  const driver = providers.find((provider) => provider.instanceId === instanceId)?.driver;
  const pool =
    findPoolForInstance(pools, instanceId) ??
    pools.find(
      (entry) =>
        entry.poolId === accountRouting?.poolId &&
        (driver === undefined || entry.driver === driver),
    );
  const auto =
    pool !== undefined &&
    accountRouting?.mode !== "pinned" &&
    // A manual pool moves only the threads that were set to Auto in that very pool.
    (pool.mode !== "manual" || accountRouting?.poolId === pool.poolId);
  return { mode: auto ? "auto" : "pinned", pool };
}

/** The routing to store with a model picked on `instanceId`, keeping Auto or a pin inside a pool. */
export function accountRoutingForPick(
  current: ThreadAccountRoute,
  pools: ReadonlyArray<ResolvedProviderPool>,
  instanceId: ProviderInstanceId,
): ThreadAccountRouting | null {
  const pool = findPoolForInstance(pools, instanceId);
  if (pool === undefined) return null;
  const mode =
    pool.poolId === current.pool?.poolId
      ? current.mode
      : pool.mode === "manual"
        ? "pinned"
        : "auto";
  return { mode, poolId: pool.poolId };
}

/**
 * The account an Auto thread's next message runs on, when that is not its own: a started thread
 * moves only if its account cannot take the message, a new one starts where there is most room.
 * `null` when the thread stays, is pinned, or no other account can run the model.
 */
export function resolveNextTurnMember(input: {
  readonly route: ThreadAccountRoute;
  readonly selection: Pick<ModelSelection, "instanceId" | "model">;
  readonly providers: ReadonlyArray<ServerProvider>;
  /** The project may use the selected account. */
  readonly isAllowed: boolean;
  readonly nowMs: number;
  readonly isNewThread?: boolean | undefined;
}): ResolvedProviderPoolMember | null {
  const { route, selection, nowMs, isNewThread = false } = input;
  const { pool } = route;
  if (route.mode !== "auto" || pool === undefined) return null;
  const provider = input.providers.find((entry) => entry.instanceId === selection.instanceId);
  const current = provider && poolMemberForThread(pool, provider, input.isAllowed);
  if (
    !isNewThread &&
    current !== undefined &&
    !poolBlockEvicts(
      poolMemberBlock({ member: current, driver: pool.driver, model: selection.model, nowMs }),
    )
  ) {
    return null;
  }
  const best = rankPoolMembers({
    pool,
    model: selection.model,
    nowMs,
    currentInstanceId: selection.instanceId,
    preferredEgressZone: provider?.managedPool?.egressZone,
    purpose: isNewThread ? "new_thread" : "next_turn",
  })[0]?.member;
  return best === undefined || best.instanceId === selection.instanceId ? null : best;
}

/** States an Auto thread cannot start a turn from; a used-up account is moved by the server. */
const LEFT_BY_AUTO: ReadonlySet<MemberHealthStatusKind> = new Set([
  "disabled",
  "not_installed",
  "auth_broken",
  "pay_per_use",
  "model_unavailable",
]);

/**
 * The account an Auto pick names. It keeps the account the thread is on while that can run the
 * model, because the server places the next turn itself. Never a paid API-key, manual-only or
 * refused account.
 */
export function resolveAutoPickMember(input: {
  readonly pool: ResolvedProviderPool;
  readonly currentInstanceId: ProviderInstanceId | undefined;
  readonly model: string | undefined;
  readonly nowMs: number;
  /** Accounts the user may pick here; all of them when omitted. */
  readonly canPick?: ((instanceId: ProviderInstanceId) => boolean) | undefined;
}): ResolvedProviderPoolMember | undefined {
  const { pool, model, nowMs, canPick = () => true } = input;
  const pickable = pool.members.filter((member) => canPick(member.instanceId));
  const current = pickable.find((member) => member.instanceId === input.currentInstanceId);
  if (
    current !== undefined &&
    !LEFT_BY_AUTO.has(resolveMemberHealthStatus(current, nowMs, model).kind)
  ) {
    return current;
  }
  const eligible = pickable.filter(
    (member) => member.role !== "manual_only" && isProviderEligibleForAutoPool(member.provider),
  );
  return (
    rankPoolMembers({ pool, model, nowMs, purpose: "new_thread" }).find(({ member }) =>
      eligible.includes(member),
    )?.member ??
    (model === undefined
      ? undefined
      : eligible.find((member) => providerSupportsModel(member.provider, model))) ??
    eligible[0]
  );
}

/** Accounts that can join a pool: signed in, of its kind, and not in it under any instance. */
export function addablePoolProviders(input: {
  readonly pool: ResolvedProviderPool;
  readonly storedPool: ProviderPoolConfig | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
}): ReadonlyArray<ServerProvider> {
  const { pool } = input;
  const instanceIds = new Set(
    [...pool.members, ...(input.storedPool?.members ?? [])].map((member) => member.instanceId),
  );
  const identities = new Set(pool.members.map((member) => member.identityKey));
  const managed = pool.members.some((member) => member.provider.managedPool !== undefined);
  return input.providers.filter(
    (provider) =>
      provider.driver === pool.driver &&
      provider.enabled &&
      provider.auth.status === "authenticated" &&
      (provider.managedPool !== undefined) === managed &&
      !instanceIds.has(provider.instanceId) &&
      !identities.has(providerAccountIdentityKey(provider)),
  );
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

/**
 * Computes the next full member order after dragging `sourceId` to `targetId` while preserving
 * dormant members from other machines.
 */
export function computeReorderedMemberIds(input: {
  readonly pool: ResolvedProviderPool;
  readonly existingConfig: ProviderPoolConfig | undefined;
  readonly sourceId: ProviderInstanceId;
  readonly targetId: ProviderInstanceId;
  readonly position: "before" | "after";
}): ReadonlyArray<ProviderInstanceId> | null {
  const { sourceId, targetId } = input;
  if (sourceId === targetId) return null;
  const order = (input.existingConfig ?? input.pool).members
    .map((member) => member.instanceId)
    .filter((id) => id !== sourceId);
  if (!order.includes(targetId)) order.push(targetId);
  order.splice(order.indexOf(targetId) + (input.position === "after" ? 1 : 0), 0, sourceId);
  return order;
}

/**
 * Computes the atomic `targetIndex` for `setMemberTier` when moving `sourceId` into a different
 * tier beside `targetId`.
 */
export function computeSetTierTargetIndex(
  input: Parameters<typeof computeReorderedMemberIds>[0],
): number | undefined {
  return computeReorderedMemberIds(input)?.indexOf(input.sourceId);
}
