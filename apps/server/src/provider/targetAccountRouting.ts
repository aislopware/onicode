import type { ProviderDriverKind, ProviderInstanceId } from "@onicode/contracts/providerInstance";
import type { ThreadAccountRouting } from "@onicode/contracts/providerPool";
import { findPoolForInstance, type ResolvedProviderPool } from "@onicode/shared/providerPools";

type Pools = ReadonlyArray<ResolvedProviderPool>;

/** A caller that names an account starts there and stays there. An account in no pool has no routing. */
export function pinnedAccountRouting(
  pools: Pools,
  instanceId: ProviderInstanceId,
): ThreadAccountRouting | null {
  const pool = findPoolForInstance(pools, instanceId);
  return pool === undefined ? null : { mode: "pinned", poolId: pool.poolId };
}

/** Nobody named the account, so its pool may move the thread, unless the user routes that pool by hand. */
export function unnamedAccountRouting(
  pools: Pools,
  instanceId: ProviderInstanceId,
): ThreadAccountRouting | null {
  const pool = findPoolForInstance(pools, instanceId);
  return pool === undefined
    ? null
    : { mode: pool.mode === "manual" ? "pinned" : "auto", poolId: pool.poolId };
}

/**
 * A target without an account follows its parent. A parent's pool of another driver is left over from
 * an earlier provider, so its mode applies to the pool the parent runs in now. A parent without
 * routing follows its account's pool, and so does its child.
 */
export function inheritedAccountRouting(
  pools: Pools,
  parent: {
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderDriverKind | undefined;
    readonly accountRouting: ThreadAccountRouting | null | undefined;
  },
): ThreadAccountRouting | null {
  const own = parent.accountRouting;
  if (own == null) return unnamedAccountRouting(pools, parent.instanceId);
  if (pools.some((pool) => pool.poolId === own.poolId && pool.driver === parent.driver)) return own;
  const pool = findPoolForInstance(pools, parent.instanceId);
  return pool === undefined ? null : { mode: own.mode, poolId: pool.poolId };
}
