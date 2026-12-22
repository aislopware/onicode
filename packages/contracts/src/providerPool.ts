import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  ForwardCompatibleOptional,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  RunId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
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

/**
 * Per-member routing tier (v2.2). Stored alongside legacy `role` using `ForwardCompatibleOptional`
 * so older shipped mobile builds decode `ProviderPoolConfig` verbatim without `SchemaError`.
 */
export const ProviderPoolMemberTier = Schema.Literals([
  "burn_first",
  "balanced",
  "reserve",
  "paused",
]);
export type ProviderPoolMemberTier = typeof ProviderPoolMemberTier.Type;

export const ProviderPoolSnapBackMode = Schema.Literals(["next_turn", "new_threads_only", "off"]);
export type ProviderPoolSnapBackMode = typeof ProviderPoolSnapBackMode.Type;

export const ProviderPoolRoutingWorkload = Schema.Literals([
  "interactive",
  "background",
  "utility",
]);
export type ProviderPoolRoutingWorkload = typeof ProviderPoolRoutingWorkload.Type;

export const ProviderPoolMemberHealthState = Schema.Literals(["open", "unproven", "closed"]);
export type ProviderPoolMemberHealthState = typeof ProviderPoolMemberHealthState.Type;

export const ProviderPoolHealthMarkKind = Schema.Literals([
  "quota_hard",
  "quota_soft",
  "throttle",
  "auth_broken",
  "circuit_open",
  "spawn_crash",
  "model_unavailable",
]);
export type ProviderPoolHealthMarkKind = typeof ProviderPoolHealthMarkKind.Type;

/** Read-only live health summary projected onto `ServerProvider.poolHealth` for UI/diagnostics. */
export const ProviderPoolHealthMarkSummary = Schema.Struct({
  scope: TrimmedNonEmptyString,
  state: ProviderPoolMemberHealthState,
  kind: ProviderPoolHealthMarkKind,
  until: Schema.optionalKey(IsoDateTime),
  strikes: NonNegativeInt,
  epoch: NonNegativeInt,
  canaryInFlight: Schema.optionalKey(Schema.Boolean),
});
export type ProviderPoolHealthMarkSummary = typeof ProviderPoolHealthMarkSummary.Type;

export const ProviderPoolDecisionReason = Schema.Literals([
  "burn_first",
  "burn_first_canary",
  "balanced_headroom",
  "balanced_expiring_quota",
  "balanced_salvage",
  "reserve_spillover",
  "warm_cache_kept",
  "same_account_resume",
  "failover_quota",
  "failover_throttle",
  "failover_auth",
  "failover_error",
  "snap_back_burn_first",
  "snap_back_delta",
  "utility_canary",
  "pinned",
  "exhausted",
]);
export type ProviderPoolDecisionReason = typeof ProviderPoolDecisionReason.Type;

export const ProviderPoolMemberConfig = Schema.Struct({
  instanceId: ProviderInstanceId,
  role: ProviderPoolMemberRole.pipe(Schema.withDecodingDefault(Effect.succeed("primary"))),
  maxConcurrentRuns: Schema.optionalKey(PositiveInt),
  tier: ForwardCompatibleOptional(ProviderPoolMemberTier),
  /** Retired and ignored. Kept so files and clients that still carry it decode. */
  identityHash: ForwardCompatibleOptional(TrimmedNonEmptyString),
});
export type ProviderPoolMemberConfig = typeof ProviderPoolMemberConfig.Type;

export const ProviderPoolConfig = Schema.Struct({
  driver: ProviderDriverKind,
  label: Schema.optionalKey(TrimmedNonEmptyString),
  mode: ProviderPoolRoutingMode.pipe(Schema.withDecodingDefault(Effect.succeed("priority_drain"))),
  /** Enabled by default for subscription pools; guarded server-side by positive subscription allowlist + overage checks. */
  autoFailover: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /** Legacy soft reserve percentage retained for backward wire compatibility with v1 clients. */
  softReservePercent: Schema.optionalKey(
    Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  ),
  /** Prefer failover within the same egress zone (e.g. VN main <-> team) before crossing regions. */
  preferSameEgressZone: Schema.optionalKey(Schema.Boolean),
  /** When false/absent on multi-zone Managed Claude pools, automatic routing never crosses egress zones. */
  allowCrossZoneSpillover: ForwardCompatibleOptional(Schema.Boolean),
  /** Controls how spilled Auto threads return to a recovered `burn_first` member. */
  snapBackMode: ForwardCompatibleOptional(ProviderPoolSnapBackMode),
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

/** Why the server continued a failed run by itself. Kept on the run that took over. */
export const AutomaticContinuation = Schema.Struct({
  cause: Schema.Literals([
    "quota",
    "limit",
    "auth",
    "model_unavailable",
    "crash",
    "network",
    "hang",
    "provider_error",
  ]),
  /** The account that failed; the run's own instance when it was retried in place. */
  fromInstanceId: ProviderInstanceId,
});
export type AutomaticContinuation = typeof AutomaticContinuation.Type;

/**
 * Whether the server continues a failed run by itself. `pending`: within moments, so the thread is
 * still at work; ignore it once `until` has passed. `waiting`: an account is out, until about then.
 */
export const RunRecovery = Schema.Struct({
  state: Schema.Literals(["pending", "waiting"]),
  until: IsoDateTime,
});
export type RunRecovery = typeof RunRecovery.Type;

/** What the server settled on for one failed run; `null` when nobody continues it. */
export const SettledRunRecovery = Schema.Struct({
  runId: RunId,
  waitingUntil: Schema.NullOr(IsoDateTime),
});
export type SettledRunRecovery = typeof SettledRunRecovery.Type;

export const ProviderPoolMutationInput = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("setMemberTier"),
    poolId: ProviderPoolId,
    instanceId: ProviderInstanceId,
    tier: ProviderPoolMemberTier,
    targetIndex: Schema.optionalKey(NonNegativeInt),
  }),
  Schema.Struct({
    op: Schema.Literal("reorderMembers"),
    poolId: ProviderPoolId,
    orderedInstanceIds: Schema.Array(ProviderInstanceId),
  }),
  Schema.Struct({
    op: Schema.Literal("enrollMember"),
    poolId: ProviderPoolId,
    instanceId: ProviderInstanceId,
    tier: Schema.optionalKey(ProviderPoolMemberTier),
    maxConcurrentRuns: Schema.optionalKey(PositiveInt),
  }),
  Schema.Struct({
    op: Schema.Literal("removeMember"),
    poolId: ProviderPoolId,
    instanceId: ProviderInstanceId,
  }),
  Schema.Struct({
    op: Schema.Literal("updateMember"),
    poolId: ProviderPoolId,
    instanceId: ProviderInstanceId,
    tier: Schema.optionalKey(ProviderPoolMemberTier),
    maxConcurrentRuns: Schema.optionalKey(Schema.NullOr(PositiveInt)),
  }),
  Schema.Struct({
    op: Schema.Literal("updatePoolPolicy"),
    poolId: ProviderPoolId,
    label: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
    mode: Schema.optionalKey(ProviderPoolRoutingMode),
    autoFailover: Schema.optionalKey(Schema.Boolean),
    softReservePercent: Schema.optionalKey(
      Schema.NullOr(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 }))),
    ),
    preferSameEgressZone: Schema.optionalKey(Schema.Boolean),
    allowCrossZoneSpillover: Schema.optionalKey(Schema.Boolean),
    snapBackMode: Schema.optionalKey(ProviderPoolSnapBackMode),
  }),
  Schema.Struct({
    op: Schema.Literal("createPool"),
    poolId: Schema.optionalKey(ProviderPoolId),
    driver: ProviderDriverKind,
    label: TrimmedNonEmptyString,
    autoFailover: Schema.optionalKey(Schema.Boolean),
    allowCrossZoneSpillover: Schema.optionalKey(Schema.Boolean),
    snapBackMode: Schema.optionalKey(ProviderPoolSnapBackMode),
    members: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          instanceId: ProviderInstanceId,
          tier: Schema.optionalKey(ProviderPoolMemberTier),
          maxConcurrentRuns: Schema.optionalKey(PositiveInt),
        }),
      ),
    ),
  }),
  Schema.Struct({
    op: Schema.Literal("deletePool"),
    poolId: ProviderPoolId,
  }),
]);
export type ProviderPoolMutationInput = typeof ProviderPoolMutationInput.Type;

export const ProviderPoolMutationResult = Schema.Struct({
  poolId: ProviderPoolId,
  pool: Schema.NullOr(ProviderPoolConfig),
  providerPools: ProviderPoolConfigMap,
});
export type ProviderPoolMutationResult = typeof ProviderPoolMutationResult.Type;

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
