import type {
  ProjectId,
  ProviderInstanceId,
  ProviderPoolId,
  ServerSettings,
  ThreadAccountRouting,
} from "@onicode/contracts";
import {
  providerHeadroom,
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
}): ProviderInstanceId {
  const { poolItem, stripChoice, activeInstanceId, accountRouting, model, nowMs } = input;
  const memberIds = new Set(poolItem.members.map((member) => member.instanceId));
  if (stripChoice !== undefined && stripChoice !== "auto" && memberIds.has(stripChoice)) {
    return stripChoice;
  }
  const isAuto =
    stripChoice === "auto" ||
    (stripChoice === undefined &&
      accountRouting?.mode === "auto" &&
      accountRouting.poolId === poolItem.poolId);
  if (!isAuto && memberIds.has(activeInstanceId)) {
    return activeInstanceId;
  }
  const ranked = rankPoolMembers({
    pool: poolItem.pool,
    model,
    nowMs,
    currentInstanceId: memberIds.has(activeInstanceId) ? activeInstanceId : undefined,
    purpose: "new_thread",
  });
  return (
    ranked[0]?.member.instanceId ??
    (memberIds.has(activeInstanceId) ? activeInstanceId : poolItem.representative.instanceId)
  );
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
