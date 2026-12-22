import type {
  ProjectId,
  ProviderInstanceId,
  ProviderOptionSelection,
  ProviderPoolId,
  ServerSettings,
  ThreadAccountRouting,
} from "@onicode/contracts";
import {
  derivePoolHealthViewFromProvider,
  isProviderEligibleForAutoPool,
  poolMeterScopeForModel,
  providerHeadroom,
  providerSupportsModel,
  rankPoolMembers,
  resolveEffectiveProviderPools,
  type ResolvedProviderPool,
} from "@onicode/shared/providerPools";
import {
  isProviderInstancePickerVisible,
  type ProviderInstanceEntry,
} from "../../providerInstances";

export type ModelPickerRailTab = "all" | `pool:${string}` | ProviderInstanceId;

export type ModelPickerRailItem =
  | {
      readonly kind: "pool";
      readonly tab: `pool:${string}`;
      readonly poolId: ProviderPoolId;
      readonly label: string;
      readonly pool: ResolvedProviderPool;
      readonly representative: ProviderInstanceEntry;
      readonly members: ReadonlyArray<ProviderInstanceEntry>;
    }
  | {
      readonly kind: "instance";
      readonly tab: ProviderInstanceId;
      readonly label: string;
      readonly entry: ProviderInstanceEntry;
      readonly representative: ProviderInstanceEntry;
      readonly members: ReadonlyArray<ProviderInstanceEntry>;
    };

export type ModelPickerPoolItem = Extract<ModelPickerRailItem, { readonly kind: "pool" }>;

function poolTabForId(poolId: ProviderPoolId): `pool:${string}` {
  return `pool:${poolId}`;
}

export interface ModelPickerPoolIndex {
  readonly railItems: ReadonlyArray<ModelPickerRailItem>;
  readonly railItemByTab: ReadonlyMap<ModelPickerRailTab, ModelPickerRailItem>;
  readonly poolItemByInstanceId: ReadonlyMap<
    ProviderInstanceId,
    Extract<ModelPickerRailItem, { readonly kind: "pool" }>
  >;
  readonly poolItemByPoolId: ReadonlyMap<
    ProviderPoolId,
    Extract<ModelPickerRailItem, { readonly kind: "pool" }>
  >;
}

/**
 * Groups visible provider instances into pool rail tabs when 2+ eligible accounts belong to the
 * same resolved Provider Pool, while keeping standalone/paid instances as individual tabs.
 */
export function buildModelPickerPoolIndex(input: {
  readonly instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly settings?:
    | Pick<ServerSettings, "providerPools" | "projectSettingsOverrides">
    | undefined;
  readonly projectId?: ProjectId | null | undefined;
}): ModelPickerPoolIndex {
  const visibleEntries = input.instanceEntries.filter(isProviderInstancePickerVisible);
  const entryById = new Map(visibleEntries.map((entry) => [entry.instanceId, entry] as const));
  const resolvedPools = resolveEffectiveProviderPools({
    settings: input.settings,
    providers: visibleEntries.map((entry) => entry.snapshot),
    projectId: input.projectId ?? null,
  });

  const poolItemByPoolId = new Map<
    ProviderPoolId,
    Extract<ModelPickerRailItem, { readonly kind: "pool" }>
  >();
  const poolItemByInstanceId = new Map<
    ProviderInstanceId,
    Extract<ModelPickerRailItem, { readonly kind: "pool" }>
  >();

  for (const pool of resolvedPools) {
    const members = pool.members
      .map((member) => entryById.get(member.instanceId))
      .filter((entry): entry is ProviderInstanceEntry => entry !== undefined);
    if (members.length < 2) continue;
    const item: Extract<ModelPickerRailItem, { readonly kind: "pool" }> = {
      kind: "pool",
      tab: poolTabForId(pool.poolId),
      poolId: pool.poolId,
      label: pool.label,
      pool,
      representative: members[0]!,
      members,
    };
    poolItemByPoolId.set(pool.poolId, item);
    for (const member of members) {
      poolItemByInstanceId.set(member.instanceId, item);
    }
  }

  const railItems: Array<ModelPickerRailItem> = [];
  const emittedPools = new Set<ProviderPoolId>();
  for (const entry of visibleEntries) {
    const poolItem = poolItemByInstanceId.get(entry.instanceId);
    if (poolItem !== undefined) {
      if (emittedPools.has(poolItem.poolId)) continue;
      emittedPools.add(poolItem.poolId);
      railItems.push(poolItem);
    } else {
      railItems.push({
        kind: "instance",
        tab: entry.instanceId,
        label: entry.displayName,
        entry,
        representative: entry,
        members: [entry],
      });
    }
  }

  const railItemByTab = new Map<ModelPickerRailTab, ModelPickerRailItem>(
    railItems.map((item) => [item.tab, item] as const),
  );

  return {
    railItems,
    railItemByTab,
    poolItemByInstanceId,
    poolItemByPoolId,
  };
}

export function hasEligibleAutoMember(
  poolItem: Extract<ModelPickerRailItem, { readonly kind: "pool" }>,
  isLockedOut?: ((entry: ProviderInstanceEntry) => boolean) | undefined,
): boolean {
  const roleById = new Map(poolItem.pool.members.map((member) => [member.instanceId, member.role]));
  return poolItem.members.some(
    (entry) =>
      roleById.get(entry.instanceId) !== "manual_only" &&
      isProviderEligibleForAutoPool(entry.snapshot) &&
      isLockedOut?.(entry) !== true,
  );
}

/**
 * True when at least one Auto-eligible, unlocked member in the pool advertises `model`.
 * Prevents Auto mode from showing models offered only by manual-only or API-key members as pickable.
 */
export function hasAutoEligibleModelSupport(
  poolItem: Extract<ModelPickerRailItem, { readonly kind: "pool" }>,
  model: string,
  isLockedOut?: ((entry: ProviderInstanceEntry) => boolean) | undefined,
): boolean {
  const roleById = new Map(poolItem.pool.members.map((member) => [member.instanceId, member.role]));
  return poolItem.members.some(
    (entry) =>
      roleById.get(entry.instanceId) !== "manual_only" &&
      isProviderEligibleForAutoPool(entry.snapshot) &&
      isLockedOut?.(entry) !== true &&
      providerSupportsModel(entry.snapshot, model),
  );
}

/**
 * Resolves the best eligible Auto target inside a pool without ever falling back to paid API-key,
 * manual-only, or locked-out accounts. Preserves the thread's current healthy member when requested
 * so opening the picker on a started Auto thread never moves accounts unnecessarily.
 */
export function resolveAutoPoolTargetInstanceId(input: {
  readonly poolItem: Extract<ModelPickerRailItem, { readonly kind: "pool" }>;
  readonly activeInstanceId: ProviderInstanceId;
  readonly model?: string | undefined;
  readonly nowMs: number;
  readonly isLockedOut?: ((entry: ProviderInstanceEntry) => boolean) | undefined;
  readonly preserveCurrentWhenHealthy?: boolean | undefined;
}): ProviderInstanceId | undefined {
  const {
    poolItem,
    activeInstanceId,
    model,
    nowMs,
    isLockedOut,
    preserveCurrentWhenHealthy = true,
  } = input;
  const roleById = new Map(poolItem.pool.members.map((member) => [member.instanceId, member.role]));
  const eligibleMembers = poolItem.members.filter(
    (entry) =>
      roleById.get(entry.instanceId) !== "manual_only" &&
      isProviderEligibleForAutoPool(entry.snapshot) &&
      isLockedOut?.(entry) !== true,
  );
  if (eligibleMembers.length === 0) {
    return undefined;
  }
  const eligibleIds = new Set(eligibleMembers.map((entry) => entry.instanceId));
  if (preserveCurrentWhenHealthy && eligibleIds.has(activeInstanceId)) {
    const activeEntry = eligibleMembers.find((entry) => entry.instanceId === activeInstanceId);
    if (activeEntry && (!model || providerSupportsModel(activeEntry.snapshot, model))) {
      const activeScope = poolMeterScopeForModel(
        activeEntry.snapshot.driver,
        activeEntry.snapshot,
        model,
      );
      const activeHealth = derivePoolHealthViewFromProvider(
        activeEntry.snapshot,
        activeScope,
        nowMs,
      );
      const activeHealthy =
        activeHealth?.state !== "closed" &&
        activeHealth?.authBroken !== true &&
        activeHealth?.circuitOpen !== true &&
        !providerHeadroom(activeEntry.snapshot, nowMs, model).exhausted;
      if (activeHealthy) {
        return activeInstanceId;
      }
    }
  }
  const ranked = rankPoolMembers({
    pool: poolItem.pool,
    model,
    nowMs,
    currentInstanceId: eligibleIds.has(activeInstanceId) ? activeInstanceId : undefined,
    purpose: "new_thread",
  }).filter((candidate) => eligibleIds.has(candidate.member.instanceId));
  if (ranked[0]) {
    return ranked[0].member.instanceId;
  }
  if (model) {
    const modelSupporting = eligibleMembers.filter((entry) =>
      providerSupportsModel(entry.snapshot, model),
    );
    if (modelSupporting.length > 0) {
      return (
        modelSupporting.find((entry) => entry.instanceId === activeInstanceId)?.instanceId ??
        modelSupporting[0]!.instanceId
      );
    }
  }
  return (
    eligibleMembers.find((entry) => entry.instanceId === activeInstanceId)?.instanceId ??
    eligibleMembers[0]!.instanceId
  );
}

/**
 * Resolves which concrete account inside a pool should be targeted when picking a model:
 * respects explicit strip pin first, then the thread's active instance when pinned, then pool rank.
 */
export function resolvePoolTargetInstanceId(input: {
  readonly poolItem: Extract<ModelPickerRailItem, { readonly kind: "pool" }>;
  readonly stripChoice: "auto" | ProviderInstanceId | undefined;
  readonly activeInstanceId: ProviderInstanceId;
  readonly accountRouting?: ThreadAccountRouting | null | undefined;
  readonly model?: string | undefined;
  readonly nowMs: number;
  readonly isLockedOut?: ((entry: ProviderInstanceEntry) => boolean) | undefined;
  readonly preserveCurrentWhenHealthy?: boolean | undefined;
}): ProviderInstanceId {
  const {
    poolItem,
    stripChoice,
    activeInstanceId,
    accountRouting,
    model,
    nowMs,
    isLockedOut,
    preserveCurrentWhenHealthy = stripChoice !== "auto",
  } = input;
  const memberIds = new Set(poolItem.members.map((member) => member.instanceId));
  if (stripChoice !== undefined && stripChoice !== "auto" && memberIds.has(stripChoice)) {
    return stripChoice;
  }
  const isAuto =
    stripChoice === "auto" ||
    (stripChoice === undefined &&
      ((accountRouting?.mode === "auto" && accountRouting.poolId === poolItem.poolId) ||
        (poolItem.pool.mode !== "manual" &&
          !(accountRouting?.mode === "pinned" && accountRouting.poolId === poolItem.poolId))));
  if (!isAuto && memberIds.has(activeInstanceId)) {
    return activeInstanceId;
  }
  const autoTarget = resolveAutoPoolTargetInstanceId({
    poolItem,
    activeInstanceId,
    model,
    nowMs,
    isLockedOut,
    preserveCurrentWhenHealthy,
  });
  if (autoTarget !== undefined) {
    return autoTarget;
  }
  return memberIds.has(activeInstanceId) ? activeInstanceId : poolItem.representative.instanceId;
}

export interface AccountStripHeadroom {
  readonly percent: number | null;
  readonly exhausted: boolean;
  readonly stale: boolean;
}

export function accountStripHeadroom(input: {
  readonly entry: ProviderInstanceEntry;
  readonly model?: string | undefined;
  readonly nowMs: number;
}): AccountStripHeadroom {
  const expectedScope = poolMeterScopeForModel(
    input.entry.snapshot.driver,
    input.entry.snapshot,
    input.model,
  );
  const health = derivePoolHealthViewFromProvider(input.entry.snapshot, expectedScope, input.nowMs);
  if (
    health?.quotaClosed === true ||
    (health?.state === "closed" &&
      (health.authBroken || health.kind === "quota_hard" || health.kind === "quota_soft"))
  ) {
    return { percent: 0, exhausted: true, stale: false };
  }
  const snapshot = providerHeadroom(input.entry.snapshot, input.nowMs, input.model);
  return {
    percent:
      snapshot.stale || snapshot.headroomPercent === null
        ? null
        : Math.round(snapshot.headroomPercent),
    exhausted: snapshot.exhausted,
    stale: snapshot.stale,
  };
}

/**
 * Resolves remembered sticky model options for `model`, falling back to any sibling account inside
 * the same provider pool so Auto switches never lose effort or model options.
 */
export function resolvePoolStickyModelOptions(input: {
  readonly stickyOptionsByModelByProvider: Partial<
    Record<ProviderInstanceId, Partial<Record<string, ReadonlyArray<ProviderOptionSelection>>>>
  >;
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  readonly poolMemberInstanceIds?: ReadonlyArray<ProviderInstanceId> | undefined;
}): ReadonlyArray<ProviderOptionSelection> | undefined {
  const own = input.stickyOptionsByModelByProvider[input.instanceId]?.[input.model];
  if (own !== undefined) return own;
  if (!input.poolMemberInstanceIds) return own;
  for (const siblingId of input.poolMemberInstanceIds) {
    if (siblingId === input.instanceId) continue;
    const sibling = input.stickyOptionsByModelByProvider[siblingId]?.[input.model];
    if (sibling !== undefined && sibling.length > 0) return sibling;
  }
  return own;
}
