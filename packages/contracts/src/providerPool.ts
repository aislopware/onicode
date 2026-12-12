import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";

const POOL_SLUG_MAX_CHARS = 64;
const POOL_SLUG_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]*$/;

export const ProviderPoolId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(POOL_SLUG_MAX_CHARS),
  Schema.isPattern(POOL_SLUG_PATTERN),
).pipe(Schema.brand("ProviderPoolId"));
export type ProviderPoolId = typeof ProviderPoolId.Type;

export const ProviderPoolRoutingMode = Schema.Literals([
  "manual",
  "priority_drain",
  "balanced_headroom",
]);
export type ProviderPoolRoutingMode = typeof ProviderPoolRoutingMode.Type;

export const ProviderPoolMemberRole = Schema.Literals(["primary", "spillover", "manual_only"]);
export type ProviderPoolMemberRole = typeof ProviderPoolMemberRole.Type;

export const ProviderPoolMemberConfig = Schema.Struct({
  instanceId: ProviderInstanceId,
  role: ProviderPoolMemberRole.pipe(Schema.withDecodingDefault(Effect.succeed("primary"))),
  maxConcurrentRuns: Schema.optionalKey(PositiveInt),
});
export type ProviderPoolMemberConfig = typeof ProviderPoolMemberConfig.Type;

export const ProviderPoolConfig = Schema.Struct({
  driver: ProviderDriverKind,
  label: Schema.optionalKey(TrimmedNonEmptyString),
  mode: ProviderPoolRoutingMode.pipe(Schema.withDecodingDefault(Effect.succeed("priority_drain"))),
  /** Off by default so subscription accounts never silently hop unless the user opts in. */
  autoFailover: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** New threads avoid accounts at or above this utilization when another member has headroom. */
  softReservePercent: Schema.optionalKey(
    Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  ),
  /** Prefer failover within the same egress zone (e.g. VN main <-> team) before crossing regions. */
  preferSameEgressZone: Schema.optionalKey(Schema.Boolean),
  members: Schema.Array(ProviderPoolMemberConfig).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
});
export type ProviderPoolConfig = typeof ProviderPoolConfig.Type;

export const ProviderPoolConfigMap = Schema.Record(ProviderPoolId, ProviderPoolConfig);
export type ProviderPoolConfigMap = typeof ProviderPoolConfigMap.Type;

/**
 * Stored beside (never inside) `ModelSelection` so older clients decode `ModelSelection` verbatim
 * while pool-aware servers and clients track Auto vs Pinned routing per thread.
 */
export const ThreadAccountRouting = Schema.Struct({
  mode: Schema.Literals(["auto", "pinned"]),
  poolId: ProviderPoolId,
});
export type ThreadAccountRouting = typeof ThreadAccountRouting.Type;

export const ProviderSyncManagedClaudePoolsInput = Schema.Struct({});
export type ProviderSyncManagedClaudePoolsInput = typeof ProviderSyncManagedClaudePoolsInput.Type;

export const ProviderSyncedManagedClaudePool = Schema.Struct({
  pool: TrimmedNonEmptyString,
  instanceId: ProviderInstanceId,
  displayName: TrimmedNonEmptyString,
  egressZone: Schema.optionalKey(TrimmedNonEmptyString),
  countryCode: Schema.optionalKey(TrimmedNonEmptyString),
  kind: Schema.optionalKey(Schema.Literals(["personal", "team"])),
  activeAccounts: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  created: Schema.Boolean,
  updated: Schema.Boolean,
});
export type ProviderSyncedManagedClaudePool = typeof ProviderSyncedManagedClaudePool.Type;

export const ProviderSyncManagedClaudePoolsResult = Schema.Struct({
  managed: Schema.Boolean,
  serverUrl: Schema.optionalKey(TrimmedNonEmptyString),
  launcherVersion: Schema.optionalKey(TrimmedNonEmptyString),
  poolId: Schema.optionalKey(ProviderPoolId),
  pools: Schema.Array(ProviderSyncedManagedClaudePool),
});
export type ProviderSyncManagedClaudePoolsResult = typeof ProviderSyncManagedClaudePoolsResult.Type;
