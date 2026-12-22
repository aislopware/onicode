import type {
  ModelSelection,
  ProjectId,
  ProviderInstanceId,
  ProviderOptionSelection,
  ProviderPoolId,
  ServerProvider,
  ServerSettings,
  ThreadAccountRouting,
} from "@onicode/contracts";
import {
  accountRoutingForPick,
  type MemberHealthStatusKind,
  resolveMemberHealthStatus,
  resolveNextTurnMember,
  resolveThreadAccountRoute,
  type ThreadAccountRoute,
} from "@onicode/client-runtime/state/provider-pool-ui";
import {
  isProviderEligibleForAutoPool,
  providerSupportsModel,
  rankPoolMembers,
  resolveEffectiveProviderPools,
  type ResolvedProviderPool,
} from "@onicode/shared/providerPools";
import {
  isProviderInstancePickerVisible,
  type ProviderInstanceEntry,
} from "../../providerInstances";

/** Which account of a provider pool runs the thread: Auto, or one pinned account. */
export type AccountChoice = "auto" | ProviderInstanceId;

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
  /** Every pool, also those with fewer than two accounts to choose from. */
  readonly pools: ReadonlyArray<ResolvedProviderPool>;
  readonly railItems: ReadonlyArray<ModelPickerRailItem>;
  readonly railItemByTab: ReadonlyMap<ModelPickerRailTab, ModelPickerRailItem>;
  readonly poolItemByInstanceId: ReadonlyMap<ProviderInstanceId, ModelPickerPoolItem>;
  readonly poolItemByPoolId: ReadonlyMap<ProviderPoolId, ModelPickerPoolItem>;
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
    providers: input.instanceEntries.map((entry) => entry.snapshot),
    projectId: input.projectId ?? null,
  });

  const poolItemByPoolId = new Map<ProviderPoolId, ModelPickerPoolItem>();
  const poolItemByInstanceId = new Map<ProviderInstanceId, ModelPickerPoolItem>();

  for (const pool of resolvedPools) {
    const members = pool.members
      .map((member) => entryById.get(member.instanceId))
      .filter((entry): entry is ProviderInstanceEntry => entry !== undefined);
    if (members.length < 2) continue;
    const item: ModelPickerPoolItem = {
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
    pools: resolvedPools,
    railItems,
    railItemByTab,
    poolItemByInstanceId,
    poolItemByPoolId,
  };
}

type ModelPickerLockout = ((entry: ProviderInstanceEntry) => boolean) | undefined;

function autoEligibleMembers(
  poolItem: ModelPickerPoolItem,
  isLockedOut: ModelPickerLockout,
): ReadonlyArray<ProviderInstanceEntry> {
  const roleById = new Map(poolItem.pool.members.map((member) => [member.instanceId, member.role]));
  return poolItem.members.filter(
    (entry) =>
      roleById.get(entry.instanceId) !== "manual_only" &&
      isProviderEligibleForAutoPool(entry.snapshot) &&
      isLockedOut?.(entry) !== true,
  );
}

export function hasEligibleAutoMember(
  poolItem: ModelPickerPoolItem,
  isLockedOut?: ModelPickerLockout,
): boolean {
  return autoEligibleMembers(poolItem, isLockedOut).length > 0;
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
 * locked-out account.
 */
export function resolveAutoPoolTargetInstanceId(input: {
  readonly poolItem: ModelPickerPoolItem;
  readonly activeInstanceId: ProviderInstanceId;
  readonly model?: string | undefined;
  readonly nowMs: number;
  readonly isLockedOut?: ModelPickerLockout;
}): ProviderInstanceId | undefined {
  const { poolItem, activeInstanceId, model, nowMs, isLockedOut } = input;
  const active = poolItem.pool.members.find((member) => member.instanceId === activeInstanceId);
  const activeEntry = poolItem.members.find((entry) => entry.instanceId === activeInstanceId);
  if (
    active !== undefined &&
    activeEntry !== undefined &&
    isLockedOut?.(activeEntry) !== true &&
    !LEFT_BY_AUTO.has(resolveMemberHealthStatus(active, nowMs, model).kind)
  ) {
    return activeInstanceId;
  }
  const eligible = autoEligibleMembers(poolItem, isLockedOut);
  const eligibleIds = new Set(eligible.map((entry) => entry.instanceId));
  const ranked = rankPoolMembers({
    pool: poolItem.pool,
    model,
    nowMs,
    purpose: "new_thread",
  }).find((candidate) => eligibleIds.has(candidate.member.instanceId));
  return (
    ranked?.member.instanceId ??
    (
      (model === undefined
        ? undefined
        : eligible.find((entry) => providerSupportsModel(entry.snapshot, model))) ?? eligible[0]
    )?.instanceId
  );
}

/** Whether a message still runs although the thread's own account cannot take it. */
export function autoRoutesPastAccount(input: {
  readonly settings: Pick<ServerSettings, "providerPools" | "projectSettingsOverrides"> | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly projectId: ProjectId | null;
  readonly selection: Pick<ModelSelection, "instanceId" | "model">;
  readonly accountRouting: ThreadAccountRouting | null | undefined;
}): boolean {
  const { settings, providers, projectId, selection, accountRouting } = input;
  const route = resolveThreadAccountRoute({
    pools: resolveEffectiveProviderPools({ settings, providers, projectId }),
    providers,
    instanceId: selection.instanceId,
    accountRouting,
  });
  return resolveNextTurnMember({ route, selection, providers, nowMs: Date.now() }) !== null;
}

/** What the account strip shows as chosen: the user's click, else how the thread is routed. */
export function poolAccountChoice(input: {
  readonly poolItem: ModelPickerPoolItem;
  readonly route: ThreadAccountRoute;
  readonly stripChoice: AccountChoice | undefined;
  readonly activeInstanceId: ProviderInstanceId;
}): AccountChoice {
  const { poolItem, route, stripChoice, activeInstanceId } = input;
  if (stripChoice !== undefined) return stripChoice;
  const mode =
    accountRoutingForPick(route, [poolItem.pool], poolItem.representative.instanceId)?.mode ??
    "auto";
  if (mode === "auto") return "auto";
  return poolItem.members.some((member) => member.instanceId === activeInstanceId)
    ? activeInstanceId
    : poolItem.representative.instanceId;
}

/** The account inside a pool that a pick names: the chosen one, or what Auto keeps or finds. */
export function resolvePoolTargetInstanceId(input: {
  readonly poolItem: ModelPickerPoolItem;
  readonly choice: AccountChoice;
  readonly activeInstanceId: ProviderInstanceId;
  readonly model?: string | undefined;
  readonly nowMs: number;
  readonly isLockedOut?: ModelPickerLockout;
}): ProviderInstanceId {
  const { poolItem, choice, activeInstanceId } = input;
  const isMember = (instanceId: ProviderInstanceId) =>
    poolItem.members.some((member) => member.instanceId === instanceId);
  if (choice !== "auto" && isMember(choice)) return choice;
  return (
    resolveAutoPoolTargetInstanceId(input) ??
    (isMember(activeInstanceId) ? activeInstanceId : poolItem.representative.instanceId)
  );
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
