import {
  type ModelSelection,
  type ProjectId,
  type ProviderConsumeResetCreditOutcome,
  ProviderDriverKind,
  ProviderInstanceEnvironmentVariableName,
  ProviderInstanceId,
  type ProviderInstanceConfig,
  type ProviderPoolConfig,
  type ProviderPoolDecisionReason,
  type ProviderPoolHealthMarkSummary,
  type ProviderPoolId,
  type ProviderPoolMemberConfig,
  type ProviderPoolMutationInput,
  type ProviderPoolMutationResult,
  type ProviderSyncedManagedClaudePool,
  type ProviderSyncManagedClaudePoolsResult,
  type RunId,
  type ServerProvider,
  type ServerProviderUsageWindow,
  type ThreadAccountRouting,
  type ThreadId,
  TrimmedNonEmptyString,
} from "@onicode/contracts";
import * as ProviderHost from "@onicode/provider-core/server/ProviderHost";
import * as HostProcess from "@onicode/shared/HostProcess";
import {
  DEFAULT_ANTIGRAVITY_CACHE_IDLE_MS,
  IMPLICIT_CLAUDE_MANAGED_POOL_ID,
  type ResolvedProviderPool,
  applyProviderPoolMutation,
  computeProviderIdentityHash,
  earliestPoolResetAt,
  evaluateVoluntaryThreadMove,
  findPoolForInstance,
  legacyRoleForTier,
  poolMeterScopeForModel,
  providerAccountIdentityKey,
  providerHeadroom,
  rankPoolMembers,
  resolveEffectiveProviderPools,
} from "@onicode/shared/providerPools";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as PoolHealthTrackerModule from "./PoolHealthTracker.ts";
import {
  PoolHealthTracker,
  type PoolFailureSignalKind,
  type PoolHealthTrackerShape,
  type RecordPoolFailureResult,
} from "./PoolHealthTracker.ts";
import { ProviderRegistry } from "./ProviderRegistry.ts";
import {
  MANAGED_STATUS_CACHE_FILENAME,
  detectManagedClaudeBinary,
  readClaudeManagedStatus,
} from "./Drivers/ClaudeManaged.ts";

// Short pre-commit TTL for in-flight launch/dispatch reservations (released immediately once
// `run.created` commits to SQLite via `bindReservationToRun` so runs are never double-counted).
const RESERVATION_TTL_MS = 30_000;
const FAILOVER_HOP_WINDOW_MS = 15 * 60_000;
const MAX_MULTI_HOP_FAILOVERS = 4;

interface RecordedFailoverHop {
  readonly fromInstanceId: ProviderInstanceId;
  readonly toInstanceId: ProviderInstanceId;
  readonly atMs: number;
}

interface BoundCanaryClaim {
  readonly identityKey: string;
  readonly scope: string;
  readonly token: string;
}

const CURATED_MANAGED_POOL_COLORS = [
  "#6B8AFB",
  "#34A87E",
  "#D97757",
  "#E5A93C",
  "#C678DD",
  "#4BB3FD",
  "#E06C75",
  "#8A94A6",
] as const;

interface ActiveReservation {
  readonly id: string;
  readonly instanceId: ProviderInstanceId;
  readonly expiresAtMs: number;
  readonly canary?: BoundCanaryClaim | undefined;
}

export interface NewThreadPoolSelection {
  readonly modelSelection: ModelSelection;
  readonly accountRouting?: ThreadAccountRouting | undefined;
  readonly switched: boolean;
  readonly reasonCode: ProviderPoolDecisionReason;
  readonly reservationId?: string | undefined;
  readonly canaryToken?: string | undefined;
  readonly canaryScope?: string | undefined;
  readonly canaryIdentityKey?: string | undefined;
}

export interface NextTurnPoolSelection {
  readonly modelSelection: ModelSelection;
  readonly accountRouting?: ThreadAccountRouting | undefined;
  readonly switched: boolean;
  readonly reasonCode: ProviderPoolDecisionReason;
  readonly suggestSnapBackBanner: boolean;
  readonly reservationId?: string | undefined;
  readonly canaryToken?: string | undefined;
  readonly canaryScope?: string | undefined;
  readonly canaryIdentityKey?: string | undefined;
}

export interface DelegationPoolSelection {
  readonly instanceId: ProviderInstanceId;
  readonly poolId: ProviderPoolId;
  readonly accountRouting: ThreadAccountRouting;
  readonly reasonCode: ProviderPoolDecisionReason;
  readonly reservationId: string;
  readonly canaryToken?: string | undefined;
  readonly canaryScope?: string | undefined;
  readonly canaryIdentityKey?: string | undefined;
}

export interface UtilityPoolSelection {
  readonly modelSelection: ModelSelection;
  readonly poolId: ProviderPoolId;
  readonly switched: boolean;
  readonly reasonCode: ProviderPoolDecisionReason;
  readonly canaryToken?: string | undefined;
  readonly canaryScope?: string | undefined;
  readonly canaryIdentityKey?: string | undefined;
}

export interface FailoverTargetSelection {
  readonly targetInstanceId: ProviderInstanceId;
  readonly targetModelSelection: ModelSelection;
  readonly poolId: ProviderPoolId;
  readonly reservationId: string;
  readonly reasonCode: ProviderPoolDecisionReason;
  readonly sameAccountResume: boolean;
  readonly canaryToken?: string | undefined;
  readonly canaryScope?: string | undefined;
  readonly canaryIdentityKey?: string | undefined;
  readonly fromZone?: string | undefined;
  readonly toZone?: string | undefined;
}

export interface PoolResetSummary {
  readonly poolId: ProviderPoolId;
  readonly resetsAt: string;
  readonly instanceId: ProviderInstanceId;
}

export class ProviderPoolSyncError extends Schema.TaggedError<ProviderPoolSyncError>()(
  "ProviderPoolSyncError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Unknown),
  },
) {}

export interface ProviderPoolRouterShape {
  readonly listEffectivePools: (options?: {
    readonly projectId?: ProjectId | null | undefined;
  }) => Effect.Effect<ReadonlyArray<ResolvedProviderPool>>;

  readonly mutatePool: (
    mutation: ProviderPoolMutationInput,
  ) => Effect.Effect<ProviderPoolMutationResult, ProviderPoolSyncError>;

  readonly selectForNewThread: (input: {
    readonly modelSelection: ModelSelection;
    readonly accountRouting?: ThreadAccountRouting | null | undefined;
    readonly projectId?: ProjectId | null | undefined;
    readonly threadId?: ThreadId | undefined;
    readonly activeRunsByInstance?: ReadonlyMap<ProviderInstanceId, number> | undefined;
    /** False when creating an empty draft without an initial turn (never steal a canary or slot). */
    readonly willRunImmediately?: boolean | undefined;
  }) => Effect.Effect<NewThreadPoolSelection>;

  /** Pre-flight routing + Cold-Cache & Epoch-guarded lazy Snap-Back for existing idle Auto threads. */
  readonly selectForNextTurn: (input: {
    readonly threadId: ThreadId;
    readonly modelSelection: ModelSelection;
    readonly accountRouting?: ThreadAccountRouting | null | undefined;
    readonly projectId?: ProjectId | null | undefined;
    readonly activeRunsByInstance?: ReadonlyMap<ProviderInstanceId, number> | undefined;
    /** Exact Claude prompt cache expiration epoch ms when known. */
    readonly promptCacheExpiresAtMs?: number | null | undefined;
    /** Last completed turn epoch ms (fallback idle check for Antigravity). */
    readonly lastTurnCompletedAtMs?: number | null | undefined;
    /** Provider instance IDs that already hold a native provider thread in this conversation. */
    readonly nativeThreadInstanceIds?: ReadonlySet<ProviderInstanceId> | undefined;
    /** Whether full handoff fits within the upgraded handoff budget without omitting conversation items. */
    readonly contextFitsHandoffBudget?: boolean | undefined;
  }) => Effect.Effect<NextTurnPoolSelection>;

  readonly selectForDelegation: (input: {
    readonly driver?: ProviderDriverKind | undefined;
    readonly poolId?: ProviderPoolId | undefined;
    readonly preferredInstanceId?: ProviderInstanceId | undefined;
    readonly model?: string | undefined;
    readonly projectId?: ProjectId | null | undefined;
    readonly threadId?: ThreadId | undefined;
    readonly accountRouting?: ThreadAccountRouting | null | undefined;
    readonly activeRunsByInstance?: ReadonlyMap<ProviderInstanceId, number> | undefined;
    readonly allowedInstanceIds?: ReadonlySet<ProviderInstanceId> | undefined;
  }) => Effect.Effect<DelegationPoolSelection | null>;

  /** Pool-first utility routing (TextGeneration: titles, commits, review guides); doubles as Unproven canary. */
  readonly selectForUtility: (input: {
    readonly modelSelection: ModelSelection;
    readonly projectId?: ProjectId | null | undefined;
    readonly activeRunsByInstance?: ReadonlyMap<ProviderInstanceId, number> | undefined;
    readonly allowCanary?: boolean | undefined;
  }) => Effect.Effect<UtilityPoolSelection | null>;

  readonly bindReservationToRun: (reservationId: string, runId: RunId) => Effect.Effect<void>;
  readonly releaseReservation: (reservationId: string) => Effect.Effect<void>;
  readonly releaseReservationsForRun: (runId: RunId) => Effect.Effect<void>;

  /** Read-only check for whether a hard-quota failover can move to another eligible pool member. */
  readonly hasEligibleFailoverTarget: (input: {
    readonly threadId: ThreadId;
    readonly currentSelection: ModelSelection;
    readonly accountRouting?: ThreadAccountRouting | null | undefined;
    readonly projectId?: ProjectId | null | undefined;
  }) => Effect.Effect<boolean>;

  readonly selectFailoverTarget: (input: {
    readonly threadId: ThreadId;
    readonly currentSelection: ModelSelection;
    readonly accountRouting?: ThreadAccountRouting | null | undefined;
    readonly projectId?: ProjectId | null | undefined;
    readonly limitKind?: "quota" | "throttle" | "unknown" | undefined;
    readonly failureKind?: PoolFailureSignalKind | undefined;
    /** Persisted instances/identities already tried in this failover run chain. */
    readonly visitedInstanceIds?: ReadonlySet<ProviderInstanceId> | undefined;
    readonly visitedIdentityKeys?: ReadonlySet<string> | undefined;
    readonly hopsSoFar?: number | undefined;
    readonly allowSameInstance?: boolean | undefined;
    /** Epoch ms when the failed run completed (gates genuine same-account recovery). */
    readonly failedRunCompletedAtMs?: number | undefined;
    readonly activeRunsByInstance?: ReadonlyMap<ProviderInstanceId, number> | undefined;
  }) => Effect.Effect<FailoverTargetSelection | null>;

  /** Compatibility no-op/metrics hook retained for callers; multi-hop state lives in SQLite run chains + PoolHealthTracker. */
  readonly recordFailoverHop: (input: {
    readonly threadId: ThreadId;
    readonly fromInstanceId: ProviderInstanceId;
    readonly toInstanceId: ProviderInstanceId;
    readonly fromZone?: string | undefined;
    readonly toZone?: string | undefined;
  }) => Effect.Effect<void>;

  readonly recordFailure: (input: {
    readonly instanceId: ProviderInstanceId;
    readonly model?: string | undefined;
    readonly runId?: RunId | undefined;
    readonly kind: PoolFailureSignalKind;
    readonly resetAtMs?: number | null | undefined;
    readonly activeRuns?: number | undefined;
  }) => Effect.Effect<RecordPoolFailureResult | null>;

  readonly recordFirstOutput: (input: {
    readonly instanceId: ProviderInstanceId;
    readonly model?: string | undefined;
    readonly runId?: RunId | undefined;
    readonly runStartedAtMs?: number | undefined;
    readonly canaryToken?: string | undefined;
  }) => Effect.Effect<boolean>;

  readonly recordUsageObservation: (input: {
    readonly provider: ServerProvider;
    readonly probeStartedAtMs: number;
    readonly windows?: ReadonlyArray<ServerProviderUsageWindow> | undefined;
  }) => Effect.Effect<void>;

  readonly releaseCanary: (input: {
    readonly identityKey: string;
    readonly scope: string;
    readonly token: string;
  }) => Effect.Effect<void>;

  readonly failCanary: (input: {
    readonly identityKey: string;
    readonly scope: string;
    readonly token: string;
    readonly resetAtMs?: number | null | undefined;
  }) => Effect.Effect<void>;

  readonly clearAuthBroken: (instanceId: ProviderInstanceId) => Effect.Effect<void>;
  readonly clearQuotaMarks: (instanceId: ProviderInstanceId) => Effect.Effect<void>;

  readonly getPoolHealthSummaries: (
    provider: ServerProvider,
  ) => Effect.Effect<ReadonlyArray<ProviderPoolHealthMarkSummary>>;

  readonly earliestResetForPool: (input: {
    readonly currentInstanceId: ProviderInstanceId;
    readonly model?: string | undefined;
    readonly accountRouting?: ThreadAccountRouting | null | undefined;
    readonly projectId?: ProjectId | null | undefined;
  }) => Effect.Effect<PoolResetSummary | null>;

  readonly syncManagedClaudePools: () => Effect.Effect<
    ProviderSyncManagedClaudePoolsResult,
    ProviderPoolSyncError
  >;
}

export class ProviderPoolRouter extends Context.Service<
  ProviderPoolRouter,
  ProviderPoolRouterShape
>()("onicode/provider/ProviderPoolRouter") {}

function providerMetricKind(driver: string): FeatureMetrics.ProviderKind {
  switch (driver) {
    case "claudeAgent":
    case "codex":
    case "antigravity":
    case "cursor":
    case "opencode":
    case "muse":
      return driver;
    default:
      return "other";
  }
}

/** Filters `modelSelection.options` to options declared supported by the target provider's model. */
function revalidateSelectionForTarget(
  selection: ModelSelection,
  targetProvider: ServerProvider,
): ModelSelection {
  const base: ModelSelection = {
    ...selection,
    instanceId: targetProvider.instanceId,
  };
  if (!selection.options || selection.options.length === 0 || targetProvider.models.length === 0) {
    return base;
  }
  const targetModel = targetProvider.models.find(
    (entry) => entry.slug === selection.model || entry.aliases?.includes(selection.model) === true,
  );
  const descriptors = targetModel?.capabilities?.optionDescriptors;
  if (!descriptors || descriptors.length === 0) {
    return base;
  }
  const byId = new Map(descriptors.map((desc) => [desc.id, desc]));
  const filtered = selection.options.filter((opt) => {
    const desc = byId.get(opt.id);
    if (desc === undefined) return false;
    if (desc.type === "select") {
      return (
        typeof opt.value === "string" && desc.options.some((choice) => choice.id === opt.value)
      );
    }
    return typeof opt.value === "boolean";
  });
  return filtered.length === selection.options.length ? base : { ...base, options: filtered };
}

function configuredSccPoolOf(instance: ProviderInstanceConfig | undefined): string | undefined {
  if (instance?.environment === undefined) return undefined;
  for (const variable of instance.environment) {
    if (variable.name.toUpperCase() === "SCC_POOL" && typeof variable.value === "string") {
      const trimmed = variable.value.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return undefined;
}

function withSccPoolEnvironment(
  existing: ProviderInstanceConfig["environment"],
  poolName: string,
): NonNullable<ProviderInstanceConfig["environment"]> {
  const filtered = (existing ?? []).filter(
    (variable) => variable.name.toUpperCase() !== "SCC_POOL",
  );
  return [
    ...filtered,
    {
      name: ProviderInstanceEnvironmentVariableName.make("SCC_POOL"),
      value: poolName,
      sensitive: false,
    },
  ];
}

const MAX_INSTANCE_ID_CHARS = 64;

function clampInstanceIdBase(prefix: string, suffix: string, reserveForCounter = 0): string {
  const maxLen = Math.max(prefix.length + 1, MAX_INSTANCE_ID_CHARS - reserveForCounter);
  const raw = `${prefix}${suffix}`;
  const clamped = raw.slice(0, maxLen).replace(/-+$/gu, "");
  return clamped.length > 0 ? clamped : prefix.replace(/-+$/gu, "");
}

function slugifyPoolInstanceId(poolName: string, taken: ReadonlySet<string>): ProviderInstanceId {
  const normalized = poolName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  const suffix = normalized.length > 0 ? normalized : "pool";
  const base = clampInstanceIdBase("claude-", suffix);
  if (!taken.has(base)) return ProviderInstanceId.make(base);
  const counterBase = clampInstanceIdBase("claude-", suffix, 4);
  for (let i = 2; i < 100; i += 1) {
    const candidate = `${counterBase}-${i}`;
    if (!taken.has(candidate)) return ProviderInstanceId.make(candidate);
  }
  return ProviderInstanceId.make(clampInstanceIdBase("claude-pool-", suffix));
}

function defaultManagedPoolDisplayName(
  poolName: string,
  countryCode: string | null | undefined,
): typeof TrimmedNonEmptyString.Type {
  const trimmed = poolName.trim();
  if (trimmed.toLowerCase() === "main") {
    return TrimmedNonEmptyString.make("Claude");
  }
  if (trimmed.length <= 3 && /^[a-z0-9]+$/iu.test(trimmed)) {
    return TrimmedNonEmptyString.make(`Claude ${trimmed.toUpperCase()}`);
  }
  const title = trimmed
    .split(/[-_\s]+/u)
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(" ");
  if (countryCode && !title.toUpperCase().includes(countryCode.toUpperCase())) {
    return TrimmedNonEmptyString.make(`Claude ${title}`);
  }
  return TrimmedNonEmptyString.make(`Claude ${title || trimmed}`);
}

function pickUnusedAccentColor(usedColors: ReadonlySet<string>): typeof TrimmedNonEmptyString.Type {
  for (const hex of CURATED_MANAGED_POOL_COLORS) {
    if (!usedColors.has(hex.toLowerCase())) {
      return TrimmedNonEmptyString.make(hex);
    }
  }
  return TrimmedNonEmptyString.make(CURATED_MANAGED_POOL_COLORS[0]);
}

function binaryPathFromConfig(config: unknown): string {
  if (
    typeof config === "object" &&
    config !== null &&
    "binaryPath" in config &&
    typeof (config as { readonly binaryPath?: unknown }).binaryPath === "string"
  ) {
    const trimmed = (config as { readonly binaryPath: string }).binaryPath.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return "claude";
}

/** Only actual credit redemptions clear live quota blocks (`noCredit` / `nothingToReset` stay blocked). */
export function shouldClearQuotaMarksForResetCreditOutcome(
  outcome: ProviderConsumeResetCreditOutcome,
): boolean {
  return outcome === "reset" || outcome === "alreadyRedeemed";
}

function scopesForProvider(provider: ServerProvider): ReadonlyArray<string> {
  if (provider.driver === "antigravity") return ["gemini", "3p"];
  if (provider.driver === "claudeAgent")
    return ["claude", "claude:opus", "claude:fable", "claude:sonnet"];
  return [provider.driver];
}

function filterWindowsForScope(
  provider: ServerProvider,
  scope: string,
  windows: ReadonlyArray<ServerProviderUsageWindow>,
): ReadonlyArray<ServerProviderUsageWindow> {
  if (provider.driver === "antigravity") {
    const prefix = scope === "3p" ? "3p-" : "gemini-";
    return windows.filter((window) => window.id.startsWith(prefix));
  }
  if (provider.driver === "claudeAgent") {
    const planOnly = windows.filter((window) => window.id !== "monthly_spend");
    if (scope === "claude:opus") {
      return planOnly.filter(
        (window) =>
          window.id === "five_hour" ||
          window.id === "seven_day" ||
          window.id.toLowerCase().includes("opus"),
      );
    }
    if (scope === "claude:fable") {
      return planOnly.filter(
        (window) =>
          window.id === "five_hour" ||
          window.id === "seven_day" ||
          window.id.toLowerCase().includes("fable"),
      );
    }
    if (scope === "claude:sonnet") {
      return planOnly.filter(
        (window) =>
          window.id === "five_hour" ||
          window.id === "seven_day" ||
          window.id.toLowerCase().includes("sonnet"),
      );
    }
    return planOnly.filter((window) => window.id === "five_hour" || window.id === "seven_day");
  }
  if (provider.driver === "codex") {
    const hasPlanWindows = windows.some(
      (window) => window.id === "primary" || window.id === "secondary",
    );
    return hasPlanWindows ? windows.filter((window) => window.id !== "individual") : windows;
  }
  return windows;
}

const makeProviderPoolRouter = Effect.gen(function* () {
  const serverSettings = yield* ServerSettingsService;
  const providerRegistry = yield* ProviderRegistry;
  const providerHost = yield* ProviderHost.ProviderHost;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const schedulerOption = yield* Effect.serviceOption(Scheduler.Scheduler);
  const existingHealth = yield* Effect.serviceOption(PoolHealthTracker);
  const healthTracker: PoolHealthTrackerShape = Option.isSome(existingHealth)
    ? existingHealth.value
    : yield* Effect.provide(PoolHealthTracker, PoolHealthTrackerModule.layer);

  const reservationsRef = yield* Ref.make<ReadonlyMap<string, ActiveReservation>>(new Map());
  const canaryByRunIdRef = yield* Ref.make<ReadonlyMap<RunId, BoundCanaryClaim>>(new Map());
  const freshProbeRequestedAtRef = yield* Ref.make<ReadonlyMap<ProviderInstanceId, number>>(
    new Map(),
  );
  const failoverHopsRef = yield* Ref.make<
    ReadonlyMap<ThreadId, ReadonlyArray<RecordedFailoverHop>>
  >(new Map());
  const reservationSeqRef = yield* Ref.make(0);
  const syncMutex = yield* Semaphore.make(1);
  const routerScope = yield* Effect.scope;

  const attachCanaryToReservation = (reservationId: string, canary: BoundCanaryClaim) =>
    Ref.update(reservationsRef, (current) => {
      const existing = current.get(reservationId);
      if (existing === undefined) return current;
      const next = new Map(current);
      next.set(reservationId, { ...existing, canary });
      return next;
    });

  const kickRecovery = () =>
    Option.isSome(schedulerOption)
      ? (schedulerOption.value.kick?.("usage-limit-recovery") ?? Effect.void).pipe(Effect.ignore)
      : Effect.void;

  const loadPools = Effect.fnUntraced(function* (projectId?: ProjectId | null) {
    const [settings, providers] = yield* Effect.all([
      serverSettings.getSettings.pipe(Effect.orElseSucceed(() => undefined)),
      providerRegistry.getProviders,
    ]);
    return {
      settings,
      providers,
      pools: resolveEffectiveProviderPools({
        settings,
        providers,
        projectId: projectId ?? null,
      }),
    };
  });

  const mergedActiveRuns = (
    external: ReadonlyMap<ProviderInstanceId, number> | undefined,
    reservations: ReadonlyMap<string, ActiveReservation>,
    nowMs: number,
  ): ReadonlyMap<ProviderInstanceId, number> => {
    const counts = new Map<ProviderInstanceId, number>();
    if (external !== undefined) {
      for (const [id, count] of external) {
        if (count > 0) counts.set(id, count);
      }
    }
    for (const reservation of reservations.values()) {
      if (reservation.expiresAtMs <= nowMs) continue;
      counts.set(reservation.instanceId, (counts.get(reservation.instanceId) ?? 0) + 1);
    }
    return counts;
  };

  const reserveSlot = Effect.fnUntraced(function* <
    T extends { readonly instanceId: ProviderInstanceId },
  >(
    prefix: string,
    pick: (activeRuns: ReadonlyMap<ProviderInstanceId, number>, nowMs: number) => T | null,
    externalActiveRuns?: ReadonlyMap<ProviderInstanceId, number>,
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    const seq = yield* Ref.updateAndGet(reservationSeqRef, (n) => n + 1);
    const reservationId = `${prefix}:${nowMs}:${seq}`;
    const chosen = yield* Ref.modify(reservationsRef, (current) => {
      const cleaned = new Map<string, ActiveReservation>();
      for (const [id, entry] of current) {
        if (entry.expiresAtMs > nowMs) cleaned.set(id, entry);
      }
      const activeRuns = mergedActiveRuns(externalActiveRuns, cleaned, nowMs);
      const selected = pick(activeRuns, nowMs);
      if (selected === null) {
        return [null, cleaned] as const;
      }
      cleaned.set(reservationId, {
        id: reservationId,
        instanceId: selected.instanceId,
        expiresAtMs: nowMs + RESERVATION_TTL_MS,
      });
      return [selected, cleaned] as const;
    });
    return chosen === null ? null : { chosen, reservationId, nowMs };
  });

  const claimCanaryIfNeeded = Effect.fnUntraced(function* (input: {
    readonly identityKey: string;
    readonly scope: string;
    readonly isCanary: boolean;
    readonly nowMs: number;
  }) {
    if (!input.isCanary) return undefined;
    const seq = yield* Ref.updateAndGet(reservationSeqRef, (n) => n + 1);
    const token = `canary:${input.nowMs}:${seq}`;
    const claimed = yield* healthTracker.tryClaimCanary({
      identityKey: input.identityKey,
      scope: input.scope,
      token,
      nowMs: input.nowMs,
    });
    return claimed ? token : null;
  });

  const listEffectivePools: ProviderPoolRouterShape["listEffectivePools"] = Effect.fn(
    "ProviderPoolRouter.listEffectivePools",
  )(function* (options) {
    const { pools } = yield* loadPools(options?.projectId);
    return pools;
  });

  const mutatePool: ProviderPoolRouterShape["mutatePool"] = Effect.fn(
    "ProviderPoolRouter.mutatePool",
  )(function* (mutation) {
    const providers = yield* providerRegistry.getProviders;
    const result = yield* (
      serverSettings.mutateProviderPool !== undefined
        ? serverSettings.mutateProviderPool(mutation, providers)
        : serverSettings.getSettings.pipe(
            Effect.flatMap((current) => {
              const mutated = applyProviderPoolMutation({
                providerPools: current.providerPools,
                mutation,
                providers,
              });
              return serverSettings
                .updateSettings({
                  providerPools: { [mutated.poolId]: mutated.pool },
                })
                .pipe(
                  Effect.map((after) => ({
                    poolId: mutated.poolId,
                    pool: after.providerPools[mutated.poolId] ?? null,
                    providerPools: after.providerPools,
                  })),
                );
            }),
          )
    ).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderPoolSyncError({
            message: `Failed mutating provider pool: ${String(cause)}`,
            cause,
          }),
      ),
    );

    // Wake recovery worker immediately (<50ms) so blocked/snoozed threads adopt the new priority or member.
    yield* kickRecovery();
    yield* FeatureMetrics.count(FeatureMetrics.providerPoolActions, {
      action: "mutate_pool",
      provider: providerMetricKind(result.pool?.driver ?? "other"),
      outcome: "ok",
    });
    return result;
  });

  const selectForNewThread: ProviderPoolRouterShape["selectForNewThread"] = Effect.fn(
    "ProviderPoolRouter.selectForNewThread",
  )(function* (input) {
    if (input.accountRouting?.mode === "pinned") {
      return {
        modelSelection: input.modelSelection,
        accountRouting: input.accountRouting,
        switched: false,
        reasonCode: "pinned",
      };
    }
    const nowMs = yield* Clock.currentTimeMillis;
    const { pools, providers } = yield* loadPools(input.projectId);
    const currentProvider = providers.find(
      (provider) => provider.instanceId === input.modelSelection.instanceId,
    );
    const pool =
      (input.accountRouting
        ? pools.find(
            (entry) =>
              entry.poolId === input.accountRouting?.poolId &&
              (currentProvider === undefined || entry.driver === currentProvider.driver),
          )
        : undefined) ?? findPoolForInstance(pools, input.modelSelection.instanceId);

    if (pool === undefined) {
      return {
        modelSelection: input.modelSelection,
        ...(input.accountRouting ? { accountRouting: input.accountRouting } : {}),
        switched: false,
        reasonCode: "pinned",
      };
    }

    const explicitlyAuto = input.accountRouting?.mode === "auto";
    // Pool-first Auto default: omitted `accountRouting` auto-routes on any non-manual pool.
    if (!explicitlyAuto && pool.mode === "manual") {
      return {
        modelSelection: input.modelSelection,
        ...(input.accountRouting ? { accountRouting: input.accountRouting } : {}),
        switched: false,
        reasonCode: "pinned",
      };
    }

    const scope = poolMeterScopeForModel(pool.driver, currentProvider, input.modelSelection.model);
    const healthByIdentity = yield* healthTracker.getHealthViewForScope({
      scope,
      driver: pool.driver,
      nowMs,
    });

    const excludedUnclaimedCanaries = new Set<string>();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      let pickedCandidate: ReturnType<typeof rankPoolMembers>[number] | null = null;
      const reserved = yield* reserveSlot(
        "pool-new",
        (activeRuns, ts) => {
          const ranked = rankPoolMembers({
            pool,
            model: input.modelSelection.model,
            nowMs: ts,
            activeRunsByInstance: activeRuns,
            currentInstanceId: input.modelSelection.instanceId,
            preferredEgressZone: currentProvider?.managedPool?.egressZone,
            purpose: "new_thread",
            workload: "interactive",
            ...(input.threadId ? { tieBreakSeed: input.threadId } : {}),
            ...(excludedUnclaimedCanaries.size > 0
              ? { excludedIdentityKeys: excludedUnclaimedCanaries }
              : {}),
            healthByIdentity,
          });
          pickedCandidate = ranked[0] ?? null;
          return pickedCandidate === null
            ? null
            : { instanceId: pickedCandidate.member.instanceId };
        },
        input.activeRunsByInstance,
      );

      if (reserved === null || pickedCandidate === null) {
        yield* FeatureMetrics.count(FeatureMetrics.providerPoolActions, {
          action: "route_thread",
          provider: providerMetricKind(pool.driver),
          outcome: "exhausted",
        });
        return {
          modelSelection: input.modelSelection,
          accountRouting: input.accountRouting ?? { mode: "auto", poolId: pool.poolId },
          switched: false,
          reasonCode: "exhausted",
        };
      }

      const candidate = pickedCandidate as ReturnType<typeof rankPoolMembers>[number];
      const willRunImmediately = input.willRunImmediately !== false;
      const canaryToken = willRunImmediately
        ? yield* claimCanaryIfNeeded({
            identityKey: candidate.member.identityKey,
            scope,
            isCanary: candidate.isCanary,
            nowMs: reserved.nowMs,
          })
        : undefined;
      if (canaryToken === null) {
        // Another concurrent caller just claimed the single canary slot; retry excluding it.
        yield* releaseReservation(reserved.reservationId);
        excludedUnclaimedCanaries.add(candidate.member.identityKey);
        continue;
      }
      if (!willRunImmediately) {
        // Empty draft creation does not execute a turn immediately; release slot cleanly.
        yield* releaseReservation(reserved.reservationId);
      } else if (canaryToken !== undefined) {
        yield* attachCanaryToReservation(reserved.reservationId, {
          identityKey: candidate.member.identityKey,
          scope,
          token: canaryToken,
        });
      }

      const switched = candidate.member.instanceId !== input.modelSelection.instanceId;
      const nextSelection = switched
        ? revalidateSelectionForTarget(input.modelSelection, candidate.member.provider)
        : input.modelSelection;
      yield* FeatureMetrics.count(FeatureMetrics.providerPoolActions, {
        action: "route_thread",
        provider: providerMetricKind(pool.driver),
        outcome: switched ? "ok" : "unchanged",
      });
      return {
        modelSelection: nextSelection,
        accountRouting: input.accountRouting ?? { mode: "auto", poolId: pool.poolId },
        switched,
        reasonCode: candidate.reasonCode,
        ...(willRunImmediately ? { reservationId: reserved.reservationId } : {}),
        ...(canaryToken !== undefined
          ? {
              canaryToken,
              canaryScope: scope,
              canaryIdentityKey: candidate.member.identityKey,
            }
          : {}),
      };
    }

    return {
      modelSelection: input.modelSelection,
      accountRouting: input.accountRouting ?? { mode: "auto", poolId: pool.poolId },
      switched: false,
      reasonCode: "exhausted",
    };
  });

  const selectForNextTurn: ProviderPoolRouterShape["selectForNextTurn"] = Effect.fn(
    "ProviderPoolRouter.selectForNextTurn",
  )(function* (input) {
    if (input.accountRouting?.mode === "pinned") {
      return {
        modelSelection: input.modelSelection,
        accountRouting: input.accountRouting,
        switched: false,
        reasonCode: "pinned",
        suggestSnapBackBanner: false,
      };
    }
    const nowMs = yield* Clock.currentTimeMillis;
    const { pools, providers } = yield* loadPools(input.projectId);
    const currentProvider = providers.find(
      (provider) => provider.instanceId === input.modelSelection.instanceId,
    );
    const pool =
      (input.accountRouting
        ? pools.find(
            (entry) =>
              entry.poolId === input.accountRouting?.poolId &&
              (currentProvider === undefined || entry.driver === currentProvider.driver),
          )
        : undefined) ?? findPoolForInstance(pools, input.modelSelection.instanceId);

    if (pool === undefined || (input.accountRouting?.mode !== "auto" && pool.mode === "manual")) {
      return {
        modelSelection: input.modelSelection,
        ...(input.accountRouting ? { accountRouting: input.accountRouting } : {}),
        switched: false,
        reasonCode: "pinned",
        suggestSnapBackBanner: false,
      };
    }

    const scope = poolMeterScopeForModel(pool.driver, currentProvider, input.modelSelection.model);
    const healthByIdentity = yield* healthTracker.getHealthViewForScope({
      scope,
      driver: pool.driver,
      nowMs,
    });
    const activeRuns = mergedActiveRuns(
      input.activeRunsByInstance,
      yield* Ref.get(reservationsRef),
      nowMs,
    );
    const ranked = rankPoolMembers({
      pool,
      model: input.modelSelection.model,
      nowMs,
      activeRunsByInstance: activeRuns,
      currentInstanceId: input.modelSelection.instanceId,
      preferredEgressZone: currentProvider?.managedPool?.egressZone,
      purpose: "next_turn",
      workload: "interactive",
      tieBreakSeed: input.threadId,
      healthByIdentity,
    });

    if (ranked.length === 0) {
      return {
        modelSelection: input.modelSelection,
        accountRouting: input.accountRouting ?? { mode: "auto", poolId: pool.poolId },
        switched: false,
        reasonCode: "exhausted",
        suggestSnapBackBanner: false,
      };
    }

    const currentCandidate = ranked.find(
      (candidate) => candidate.member.instanceId === input.modelSelection.instanceId,
    );
    const currentUnusable = currentCandidate === undefined;
    // When the current account is healthy, prefer a proven-open target over an unproven canary so
    // an unproven Burn First #1 never blocks a proven-open #2 or forces a voluntary bounce.
    const best =
      (currentUnusable ? ranked[0] : ranked.find((candidate) => !candidate.isCanary)) ?? ranked[0]!;

    // Determine prompt cache warmth: Claude provides exact `promptCacheExpiresAtMs`;
    // Antigravity falls back to a fixed idle window from `lastTurnCompletedAtMs`.
    const promptCacheWarm =
      input.promptCacheExpiresAtMs != null && Number.isFinite(input.promptCacheExpiresAtMs)
        ? nowMs < input.promptCacheExpiresAtMs
        : input.lastTurnCompletedAtMs != null && Number.isFinite(input.lastTurnCompletedAtMs)
          ? nowMs - input.lastTurnCompletedAtMs < DEFAULT_ANTIGRAVITY_CACHE_IDLE_MS
          : false;

    const currentGroupKey = currentProvider?.continuation?.groupKey;
    const targetGroupKey = best.member.provider.continuation?.groupKey;
    const sameContinuationKey =
      currentGroupKey !== undefined &&
      targetGroupKey !== undefined &&
      currentGroupKey === targetGroupKey;
    const targetHasNativeThread =
      input.nativeThreadInstanceIds?.has(best.member.instanceId) === true;

    const targetEpoch = yield* healthTracker.getEpoch(best.member.identityKey, scope);
    const epochKey = `${best.member.identityKey}:${scope}:${targetEpoch}`;
    const alreadyMovedInEpoch = yield* healthTracker.hasThreadMovedInEpoch(
      input.threadId,
      epochKey,
    );

    const decision = evaluateVoluntaryThreadMove({
      currentInstanceId: input.modelSelection.instanceId,
      bestCandidate: best,
      currentCandidate,
      currentUnusable,
      snapBackMode: pool.snapBackMode,
      sameContinuationKey,
      targetHasNativeThread,
      contextFitsHandoffBudget: input.contextFitsHandoffBudget ?? true,
      promptCacheWarm,
      alreadyMovedInEpoch,
    });

    const fitsLiveCap = (
      candidate: (typeof ranked)[number],
      counts: ReadonlyMap<ProviderInstanceId, number>,
    ): boolean => {
      const configCap = candidate.member.maxConcurrentRuns;
      const aimdCap = healthByIdentity.get(
        candidate.member.identityKey,
      )?.effectiveMaxConcurrentRuns;
      const cap =
        configCap !== undefined && aimdCap !== undefined
          ? Math.min(configCap, aimdCap)
          : (configCap ?? aimdCap);
      return cap === undefined || (counts.get(candidate.member.instanceId) ?? 0) < cap;
    };

    const reserveFirstNonCanary = (excludeInstanceId?: ProviderInstanceId) =>
      reserveSlot(
        "pool-next",
        (counts) => {
          const picked = ranked.find(
            (candidate) =>
              !candidate.isCanary &&
              candidate.member.instanceId !== excludeInstanceId &&
              fitsLiveCap(candidate, counts),
          );
          return picked === undefined
            ? null
            : { instanceId: picked.member.instanceId, candidate: picked };
        },
        input.activeRunsByInstance,
      );

    const stayOnCurrentOrSpill = Effect.fnUntraced(function* (
      stayReasonCode: ProviderPoolDecisionReason,
      suggestBanner: boolean,
    ) {
      // Even when staying on the current account, if it is `unproven` we MUST still gate through
      // the single canary slot (even when another open sibling ranked #1) to prevent stampedes!
      if (currentCandidate?.isCanary === true) {
        const stayCanaryToken = yield* claimCanaryIfNeeded({
          identityKey: currentCandidate.member.identityKey,
          scope,
          isCanary: true,
          nowMs,
        });
        if (stayCanaryToken !== null && stayCanaryToken !== undefined) {
          const stayReserved = yield* reserveSlot(
            "pool-next",
            (counts) =>
              fitsLiveCap(currentCandidate, counts)
                ? { instanceId: currentCandidate.member.instanceId }
                : null,
            input.activeRunsByInstance,
          );
          if (stayReserved !== null) {
            yield* attachCanaryToReservation(stayReserved.reservationId, {
              identityKey: currentCandidate.member.identityKey,
              scope,
              token: stayCanaryToken,
            });
            return {
              modelSelection: input.modelSelection,
              accountRouting: input.accountRouting ?? { mode: "auto", poolId: pool.poolId },
              switched: false,
              reasonCode: stayReasonCode,
              suggestSnapBackBanner: suggestBanner,
              reservationId: stayReserved.reservationId,
              canaryToken: stayCanaryToken,
              canaryScope: scope,
              canaryIdentityKey: currentCandidate.member.identityKey,
            };
          }
          yield* healthTracker.releaseCanary({
            identityKey: currentCandidate.member.identityKey,
            scope,
            token: stayCanaryToken,
          });
        }
        // Canary slot is already held or target hit live cap: spill to the best non-canary sibling.
        const reservedSibling = yield* reserveFirstNonCanary(input.modelSelection.instanceId);
        if (reservedSibling !== null) {
          return {
            modelSelection: revalidateSelectionForTarget(
              input.modelSelection,
              reservedSibling.chosen.candidate.member.provider,
            ),
            accountRouting: input.accountRouting ?? { mode: "auto", poolId: pool.poolId },
            switched: true,
            reasonCode: reservedSibling.chosen.candidate.reasonCode,
            suggestSnapBackBanner: false,
            reservationId: reservedSibling.reservationId,
          };
        }
      }
      return {
        modelSelection: input.modelSelection,
        accountRouting: input.accountRouting ?? { mode: "auto", poolId: pool.poolId },
        switched: false,
        reasonCode: stayReasonCode,
        suggestSnapBackBanner: suggestBanner,
      };
    });

    if (!decision.shouldMove) {
      return yield* stayOnCurrentOrSpill(decision.reasonCode, decision.suggestBanner);
    }

    const canaryToken = yield* claimCanaryIfNeeded({
      identityKey: best.member.identityKey,
      scope,
      isCanary: best.isCanary,
      nowMs,
    });
    if (canaryToken === null) {
      // Single canary already busy: keep current if usable (still canary-gated if unproven!),
      // else pick next non-canary candidate.
      if (!currentUnusable) {
        return yield* stayOnCurrentOrSpill("warm_cache_kept", false);
      }
      const reservedFallback = yield* reserveFirstNonCanary();
      if (reservedFallback === null) {
        return {
          modelSelection: input.modelSelection,
          accountRouting: input.accountRouting ?? { mode: "auto", poolId: pool.poolId },
          switched: false,
          reasonCode: "exhausted",
          suggestSnapBackBanner: false,
        };
      }
      return {
        modelSelection: revalidateSelectionForTarget(
          input.modelSelection,
          reservedFallback.chosen.candidate.member.provider,
        ),
        accountRouting: input.accountRouting ?? { mode: "auto", poolId: pool.poolId },
        switched: true,
        reasonCode: reservedFallback.chosen.candidate.reasonCode,
        suggestSnapBackBanner: false,
        reservationId: reservedFallback.reservationId,
      };
    }

    // Revalidate the target's concurrency cap atomically against live reservations inside Ref.modify
    // BEFORE recording a voluntary move or returning switched: true.
    const reserved = yield* reserveSlot(
      "pool-next",
      (counts) => (fitsLiveCap(best, counts) ? { instanceId: best.member.instanceId } : null),
      input.activeRunsByInstance,
    );
    if (reserved === null) {
      if (canaryToken !== undefined) {
        yield* healthTracker.releaseCanary({
          identityKey: best.member.identityKey,
          scope,
          token: canaryToken,
        });
      }
      if (!currentUnusable) {
        return yield* stayOnCurrentOrSpill("warm_cache_kept", false);
      }
      const reservedFallback = yield* reserveFirstNonCanary(best.member.instanceId);
      if (reservedFallback === null) {
        return {
          modelSelection: input.modelSelection,
          accountRouting: input.accountRouting ?? { mode: "auto", poolId: pool.poolId },
          switched: false,
          reasonCode: "exhausted",
          suggestSnapBackBanner: false,
        };
      }
      return {
        modelSelection: revalidateSelectionForTarget(
          input.modelSelection,
          reservedFallback.chosen.candidate.member.provider,
        ),
        accountRouting: input.accountRouting ?? { mode: "auto", poolId: pool.poolId },
        switched: true,
        reasonCode: reservedFallback.chosen.candidate.reasonCode,
        suggestSnapBackBanner: false,
        reservationId: reservedFallback.reservationId,
      };
    }

    if (!currentUnusable) {
      yield* healthTracker.recordThreadVoluntaryMove(input.threadId, epochKey, nowMs);
    }
    if (canaryToken !== undefined) {
      yield* attachCanaryToReservation(reserved.reservationId, {
        identityKey: best.member.identityKey,
        scope,
        token: canaryToken,
      });
    }

    yield* FeatureMetrics.count(FeatureMetrics.providerPoolActions, {
      action:
        decision.reasonCode === "snap_back_burn_first" || decision.reasonCode === "snap_back_delta"
          ? "snap_back"
          : "route_next_turn",
      provider: providerMetricKind(pool.driver),
      outcome: "ok",
    });

    return {
      modelSelection: revalidateSelectionForTarget(input.modelSelection, best.member.provider),
      accountRouting: input.accountRouting ?? { mode: "auto", poolId: pool.poolId },
      switched: true,
      reasonCode: decision.reasonCode,
      suggestSnapBackBanner: false,
      reservationId: reserved.reservationId,
      ...(canaryToken !== undefined
        ? {
            canaryToken,
            canaryScope: scope,
            canaryIdentityKey: best.member.identityKey,
          }
        : {}),
    };
  });

  const selectForDelegation: ProviderPoolRouterShape["selectForDelegation"] = Effect.fn(
    "ProviderPoolRouter.selectForDelegation",
  )(function* (input) {
    const nowMs = yield* Clock.currentTimeMillis;
    const { pools, providers } = yield* loadPools(input.projectId);
    const pool =
      input.poolId !== undefined
        ? pools.find(
            (entry) =>
              entry.poolId === input.poolId &&
              (input.driver === undefined || entry.driver === input.driver),
          )
        : ((input.accountRouting
            ? pools.find(
                (entry) =>
                  entry.poolId === input.accountRouting?.poolId &&
                  (input.driver === undefined || entry.driver === input.driver),
              )
            : undefined) ??
          (input.preferredInstanceId
            ? findPoolForInstance(pools, input.preferredInstanceId)
            : undefined) ??
          (input.driver ? pools.find((entry) => entry.driver === input.driver) : undefined));

    if (
      pool === undefined ||
      pool.members.length === 0 ||
      (input.poolId === undefined && pool.members.length < 2)
    ) {
      return null;
    }
    if (input.accountRouting?.mode === "pinned") {
      return null;
    }
    if (pool.mode === "manual" && input.accountRouting?.mode !== "auto") {
      return null;
    }

    const preferredProvider = input.preferredInstanceId
      ? providers.find((provider) => provider.instanceId === input.preferredInstanceId)
      : undefined;
    const excludedInstances =
      input.allowedInstanceIds === undefined
        ? undefined
        : new Set(
            pool.members
              .map((member) => member.instanceId)
              .filter((id) => !input.allowedInstanceIds!.has(id)),
          );
    const scope = poolMeterScopeForModel(pool.driver, preferredProvider, input.model);
    const healthByIdentity = yield* healthTracker.getHealthViewForScope({
      scope,
      driver: pool.driver,
      nowMs,
    });

    const excludedCanaries = new Set<string>();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      let pickedCandidate: ReturnType<typeof rankPoolMembers>[number] | null = null;
      const reserved = yield* reserveSlot(
        "pool-del",
        (activeRuns, ts) => {
          const ranked = rankPoolMembers({
            pool,
            model: input.model,
            nowMs: ts,
            activeRunsByInstance: activeRuns,
            currentInstanceId: input.preferredInstanceId,
            preferredEgressZone: preferredProvider?.managedPool?.egressZone,
            purpose: "delegate",
            workload: "background",
            ...(input.threadId ? { tieBreakSeed: input.threadId } : {}),
            ...(excludedInstances === undefined ? {} : { excludedInstanceIds: excludedInstances }),
            ...(excludedCanaries.size > 0 ? { excludedIdentityKeys: excludedCanaries } : {}),
            healthByIdentity,
          });
          pickedCandidate = ranked[0] ?? null;
          return pickedCandidate === null
            ? null
            : { instanceId: pickedCandidate.member.instanceId };
        },
        input.activeRunsByInstance,
      );

      if (reserved === null || pickedCandidate === null) {
        yield* FeatureMetrics.count(FeatureMetrics.providerPoolActions, {
          action: "route_delegate",
          provider: providerMetricKind(pool.driver),
          outcome: "exhausted",
        });
        return null;
      }

      const candidate = pickedCandidate as ReturnType<typeof rankPoolMembers>[number];
      const canaryToken = yield* claimCanaryIfNeeded({
        identityKey: candidate.member.identityKey,
        scope,
        isCanary: candidate.isCanary,
        nowMs: reserved.nowMs,
      });
      if (canaryToken === null) {
        yield* releaseReservation(reserved.reservationId);
        excludedCanaries.add(candidate.member.identityKey);
        continue;
      }
      if (canaryToken !== undefined) {
        yield* attachCanaryToReservation(reserved.reservationId, {
          identityKey: candidate.member.identityKey,
          scope,
          token: canaryToken,
        });
      }

      yield* FeatureMetrics.count(FeatureMetrics.providerPoolActions, {
        action: "route_delegate",
        provider: providerMetricKind(pool.driver),
        outcome: "ok",
      });

      return {
        instanceId: candidate.member.instanceId,
        poolId: pool.poolId,
        accountRouting: { mode: "auto", poolId: pool.poolId },
        reasonCode: candidate.reasonCode,
        reservationId: reserved.reservationId,
        ...(canaryToken !== undefined
          ? {
              canaryToken,
              canaryScope: scope,
              canaryIdentityKey: candidate.member.identityKey,
            }
          : {}),
      };
    }

    return null;
  });

  const selectForUtility: ProviderPoolRouterShape["selectForUtility"] = Effect.fn(
    "ProviderPoolRouter.selectForUtility",
  )(function* (input) {
    const nowMs = yield* Clock.currentTimeMillis;
    const { pools, providers } = yield* loadPools(input.projectId);
    const currentProvider = providers.find(
      (provider) => provider.instanceId === input.modelSelection.instanceId,
    );
    const pool = findPoolForInstance(pools, input.modelSelection.instanceId);
    if (pool === undefined || pool.mode === "manual") {
      return null;
    }

    const scope = poolMeterScopeForModel(pool.driver, currentProvider, input.modelSelection.model);
    const healthByIdentity = yield* healthTracker.getHealthViewForScope({
      scope,
      driver: pool.driver,
      nowMs,
    });
    const activeRuns = mergedActiveRuns(
      input.activeRunsByInstance,
      yield* Ref.get(reservationsRef),
      nowMs,
    );
    const ranked = rankPoolMembers({
      pool,
      model: input.modelSelection.model,
      nowMs,
      activeRunsByInstance: activeRuns,
      currentInstanceId: input.modelSelection.instanceId,
      preferredEgressZone: currentProvider?.managedPool?.egressZone,
      purpose: "utility",
      workload: "utility",
      healthByIdentity,
    });

    // Prefer an Unproven account as a zero-latency background canary if allowed and open for probing,
    // otherwise take the highest-ranked Burn First / expiring Balanced / healthy Balanced candidate.
    const allowCanary = input.allowCanary !== false;
    const eligibleRanked = allowCanary ? ranked : ranked.filter((candidate) => !candidate.isCanary);
    const unprovenCandidate = allowCanary
      ? eligibleRanked.find((candidate) => candidate.isCanary)
      : undefined;
    const ordered =
      unprovenCandidate !== undefined
        ? [
            unprovenCandidate,
            ...eligibleRanked.filter((candidate) => candidate !== unprovenCandidate),
          ]
        : eligibleRanked;

    for (const candidate of ordered) {
      const canaryToken = yield* claimCanaryIfNeeded({
        identityKey: candidate.member.identityKey,
        scope,
        isCanary: candidate.isCanary,
        nowMs,
      });
      if (canaryToken === null) continue;
      const switched = candidate.member.instanceId !== input.modelSelection.instanceId;
      return {
        modelSelection: switched
          ? revalidateSelectionForTarget(input.modelSelection, candidate.member.provider)
          : input.modelSelection,
        poolId: pool.poolId,
        switched,
        reasonCode: canaryToken !== undefined ? "utility_canary" : candidate.reasonCode,
        ...(canaryToken !== undefined
          ? {
              canaryToken,
              canaryScope: scope,
              canaryIdentityKey: candidate.member.identityKey,
            }
          : {}),
      };
    }

    return null;
  });

  const bindReservationToRun: ProviderPoolRouterShape["bindReservationToRun"] = Effect.fn(
    "ProviderPoolRouter.bindReservationToRun",
  )(function* (reservationId, runId) {
    // Once `run.created` commits to SQLite, SQLite already counts the active run: delete the
    // pre-commit reservation immediately (eliminates double-counting) and transfer any claimed
    // canary ownership to `runId` until first output or terminal completion.
    const transferredCanary = yield* Ref.modify(reservationsRef, (current) => {
      const existing = current.get(reservationId);
      if (existing === undefined) return [undefined, current] as const;
      const next = new Map(current);
      next.delete(reservationId);
      return [existing.canary, next] as const;
    });
    if (transferredCanary !== undefined) {
      yield* Ref.update(canaryByRunIdRef, (current) => {
        const next = new Map(current);
        next.set(runId, transferredCanary);
        return next;
      });
    }
  });

  const releaseReservation: ProviderPoolRouterShape["releaseReservation"] = Effect.fn(
    "ProviderPoolRouter.releaseReservation",
  )(function* (reservationId) {
    const releasedCanary = yield* Ref.modify(reservationsRef, (current) => {
      const existing = current.get(reservationId);
      if (existing === undefined) return [undefined, current] as const;
      const next = new Map(current);
      next.delete(reservationId);
      return [existing.canary, next] as const;
    });
    if (releasedCanary !== undefined) {
      yield* healthTracker.releaseCanary(releasedCanary).pipe(Effect.ignore);
    }
  });

  const releaseReservationsForRun: ProviderPoolRouterShape["releaseReservationsForRun"] = Effect.fn(
    "ProviderPoolRouter.releaseReservationsForRun",
  )(function* (runId) {
    const unreleasedCanary = yield* Ref.modify(canaryByRunIdRef, (current) => {
      const existing = current.get(runId);
      if (existing === undefined) return [undefined, current] as const;
      const next = new Map(current);
      next.delete(runId);
      return [existing, next] as const;
    });
    if (unreleasedCanary !== undefined) {
      yield* healthTracker.releaseCanary(unreleasedCanary).pipe(Effect.ignore);
    }
  });

  const hasEligibleFailoverTarget: ProviderPoolRouterShape["hasEligibleFailoverTarget"] = Effect.fn(
    "ProviderPoolRouter.hasEligibleFailoverTarget",
  )(function* (input) {
    const nowMs = yield* Clock.currentTimeMillis;
    const { pools, providers } = yield* loadPools(input.projectId);
    const currentProvider = providers.find(
      (provider) => provider.instanceId === input.currentSelection.instanceId,
    );
    const pool =
      pools.find(
        (entry) =>
          entry.poolId === input.accountRouting?.poolId &&
          (currentProvider === undefined || entry.driver === currentProvider.driver),
      ) ?? findPoolForInstance(pools, input.currentSelection.instanceId);
    if (pool === undefined || !pool.autoFailover) {
      return false;
    }

    const allThreadHops = (yield* Ref.get(failoverHopsRef)).get(input.threadId) ?? [];
    const recentHops = allThreadHops.filter((hop) => nowMs - hop.atMs <= FAILOVER_HOP_WINDOW_MS);
    const distinctMembers = new Set(
      pool.members.filter((m) => m.tier !== "paused").map((m) => m.identityKey),
    ).size;
    const maxHops = Math.min(Math.max(1, distinctMembers - 1), MAX_MULTI_HOP_FAILOVERS);
    if (recentHops.length >= maxHops) {
      return false;
    }

    const excludedInstances = new Set<ProviderInstanceId>([input.currentSelection.instanceId]);
    const excludedIdentityKeys = new Set<string>();
    if (currentProvider !== undefined) {
      excludedIdentityKeys.add(providerAccountIdentityKey(currentProvider));
    }
    for (const hop of recentHops) {
      excludedInstances.add(hop.fromInstanceId);
      excludedInstances.add(hop.toInstanceId);
    }

    const scope = poolMeterScopeForModel(
      pool.driver,
      currentProvider,
      input.currentSelection.model,
    );
    const healthByIdentity = yield* healthTracker.getHealthViewForScope({
      scope,
      driver: pool.driver,
      nowMs,
    });
    const ranked = rankPoolMembers({
      pool,
      model: input.currentSelection.model,
      nowMs,
      activeRunsByInstance: undefined,
      currentInstanceId: input.currentSelection.instanceId,
      preferredEgressZone: currentProvider?.managedPool?.egressZone,
      purpose: "failover",
      workload: "interactive",
      tieBreakSeed: input.threadId,
      excludedInstanceIds: excludedInstances,
      excludedIdentityKeys,
      healthByIdentity,
      allowSameInstance: false,
    });
    return ranked.length > 0;
  });

  const selectFailoverTarget: ProviderPoolRouterShape["selectFailoverTarget"] = Effect.fn(
    "ProviderPoolRouter.selectFailoverTarget",
  )(function* (input) {
    if (input.accountRouting?.mode !== "auto") {
      return null;
    }

    const effectiveFailureKind: PoolFailureSignalKind =
      input.failureKind ??
      (input.limitKind === "quota"
        ? "quota_hard"
        : input.limitKind === "throttle"
          ? "throttle"
          : "unknown_limit");

    const nowMs = yield* Clock.currentTimeMillis;
    const { pools, providers } = yield* loadPools(input.projectId);
    const currentProvider = providers.find(
      (provider) => provider.instanceId === input.currentSelection.instanceId,
    );
    const pool =
      pools.find(
        (entry) =>
          entry.poolId === input.accountRouting?.poolId &&
          (currentProvider === undefined || entry.driver === currentProvider.driver),
      ) ?? findPoolForInstance(pools, input.currentSelection.instanceId);
    if (pool === undefined || !pool.autoFailover) {
      return null;
    }

    const scope = poolMeterScopeForModel(
      pool.driver,
      currentProvider,
      input.currentSelection.model,
    );
    const healthByIdentity = yield* healthTracker.getHealthViewForScope({
      scope,
      driver: pool.driver,
      nowMs,
    });

    // Driver-wide 5xx outage: do NOT churn threads across siblings while the upstream driver is down.
    if (
      effectiveFailureKind === "provider_5xx" &&
      (yield* healthTracker.isDriverWideOutage(pool.driver, nowMs))
    ) {
      yield* FeatureMetrics.count(FeatureMetrics.providerPoolActions, {
        action: "failover",
        provider: providerMetricKind(pool.driver),
        outcome: "blocked_guard",
      });
      return null;
    }

    // Inspect current account health & mark BEFORE evaluating throttle guard so a waiting thread
    // whose `quota_soft` expired back to `open` (or reached `unproven`) can recover cleanly!
    const currentIdentity = currentProvider
      ? providerAccountIdentityKey(currentProvider)
      : undefined;
    const currentHealth = currentIdentity ? healthByIdentity.get(currentIdentity) : undefined;
    const currentMark = currentIdentity
      ? yield* healthTracker.getMark(currentIdentity, scope)
      : undefined;
    const recoveredMarkSinceFailure =
      currentHealth?.state === "open" &&
      currentMark !== undefined &&
      currentMark.epoch > 0 &&
      (input.failedRunCompletedAtMs === undefined ||
        currentMark.updatedAtMs > input.failedRunCompletedAtMs);

    // Unconfirmed throttle/unknown 429s only fail over once PoolHealthTracker escalated to
    // `quota_soft`/`closed` (or after that closed mark recovered/progressed to `unproven`).
    if (effectiveFailureKind === "throttle" || effectiveFailureKind === "unknown_limit") {
      const progressedOrClosed =
        currentHealth?.state === "closed" ||
        currentHealth?.state === "unproven" ||
        recoveredMarkSinceFailure;
      if (!progressedOrClosed) {
        return null;
      }
    }

    // Bound multi-hop chains to at most `min(eligibleIdentities - 1, MAX_MULTI_HOP_FAILOVERS)`.
    // Combine durable SQLite run-chain hops with the sliding 15m in-memory hop history so a thread
    // cannot ping-pong back to a recently failed account across turns either.
    const allThreadHops = (yield* Ref.get(failoverHopsRef)).get(input.threadId) ?? [];
    const recentHops = allThreadHops.filter((hop) => nowMs - hop.atMs <= FAILOVER_HOP_WINDOW_MS);
    const effectiveHopsSoFar = Math.max(input.hopsSoFar ?? 0, recentHops.length);
    const distinctMembers = new Set(
      pool.members.filter((m) => m.tier !== "paused").map((m) => m.identityKey),
    ).size;
    const maxHops = Math.min(Math.max(1, distinctMembers - 1), MAX_MULTI_HOP_FAILOVERS);
    const crossAccountHopsExhausted = effectiveHopsSoFar >= maxHops;

    const excludedInstances = new Set<ProviderInstanceId>(input.visitedInstanceIds ?? []);
    const excludedIdentityKeys = new Set<string>(input.visitedIdentityKeys ?? []);
    for (const hop of recentHops) {
      excludedInstances.add(hop.fromInstanceId);
      excludedInstances.add(hop.toInstanceId);
    }

    // Determine whether genuine same-account recovery is allowed:
    // ONLY for quota/limit failures whose account progressed to `unproven` or recovered to `open`
    // AFTER the failed run completed — never for unclosed 5xx/spawn_crash strikes or stale state!
    const isQuotaLikeFailure =
      effectiveFailureKind === "quota_hard" ||
      effectiveFailureKind === "throttle" ||
      effectiveFailureKind === "unknown_limit";
    let sameInstanceEligible = false;
    if (input.allowSameInstance && isQuotaLikeFailure && currentProvider !== undefined) {
      const currentHeadroom = providerHeadroom(
        currentProvider,
        nowMs,
        input.currentSelection.model,
      );
      const isUnprovenReady =
        currentHealth?.state === "unproven" && currentHealth.canaryInFlight !== true;
      const freshOpenSnapshotSinceFailure =
        currentMark === undefined &&
        !currentHeadroom.exhausted &&
        (input.failedRunCompletedAtMs === undefined ||
          (currentHeadroom.checkedAtMs != null &&
            currentHeadroom.checkedAtMs > input.failedRunCompletedAtMs + 5_000));
      sameInstanceEligible =
        !currentHealth?.authBroken &&
        !currentHealth?.circuitOpen &&
        (isUnprovenReady ||
          (!currentHeadroom.exhausted &&
            (recoveredMarkSinceFailure || freshOpenSnapshotSinceFailure)));
    }

    if (crossAccountHopsExhausted && !sameInstanceEligible) {
      yield* FeatureMetrics.count(FeatureMetrics.providerPoolActions, {
        action: "failover",
        provider: providerMetricKind(pool.driver),
        outcome: "blocked_guard",
      });
      return null;
    }

    if (sameInstanceEligible && currentProvider !== undefined) {
      const currentIdentity = providerAccountIdentityKey(currentProvider);
      excludedInstances.delete(input.currentSelection.instanceId);
      excludedIdentityKeys.delete(currentIdentity);
      if (crossAccountHopsExhausted) {
        // Cross-account hop budget is spent; restrict selection strictly to same-account recovery.
        for (const member of pool.members) {
          if (member.instanceId !== input.currentSelection.instanceId) {
            excludedInstances.add(member.instanceId);
          }
        }
      }
    } else {
      excludedInstances.add(input.currentSelection.instanceId);
      if (currentProvider !== undefined) {
        excludedIdentityKeys.add(providerAccountIdentityKey(currentProvider));
      }
    }

    const currentZone = currentProvider?.managedPool?.egressZone;
    const reasonForFailure: ProviderPoolDecisionReason =
      effectiveFailureKind === "auth_broken"
        ? "failover_auth"
        : effectiveFailureKind === "provider_5xx" ||
            effectiveFailureKind === "spawn_crash" ||
            effectiveFailureKind === "model_unavailable"
          ? "failover_error"
          : effectiveFailureKind === "throttle" || effectiveFailureKind === "unknown_limit"
            ? "failover_throttle"
            : "failover_quota";

    for (let attempt = 0; attempt < 3; attempt += 1) {
      let pickedCandidate: ReturnType<typeof rankPoolMembers>[number] | null = null;
      const reserved = yield* reserveSlot(
        "pool-failover",
        (activeRuns, ts) => {
          const ranked = rankPoolMembers({
            pool,
            model: input.currentSelection.model,
            nowMs: ts,
            activeRunsByInstance: activeRuns,
            currentInstanceId: input.currentSelection.instanceId,
            preferredEgressZone: currentZone,
            purpose: "failover",
            workload: "interactive",
            tieBreakSeed: input.threadId,
            excludedInstanceIds: excludedInstances,
            excludedIdentityKeys,
            healthByIdentity,
            allowSameInstance: sameInstanceEligible,
          });
          pickedCandidate = ranked[0] ?? null;
          return pickedCandidate === null
            ? null
            : { instanceId: pickedCandidate.member.instanceId };
        },
        input.activeRunsByInstance,
      );

      if (reserved === null || pickedCandidate === null) {
        yield* FeatureMetrics.count(FeatureMetrics.providerPoolActions, {
          action: "failover",
          provider: providerMetricKind(pool.driver),
          outcome: "exhausted",
        });
        return null;
      }

      const candidate = pickedCandidate as ReturnType<typeof rankPoolMembers>[number];
      const canaryToken = yield* claimCanaryIfNeeded({
        identityKey: candidate.member.identityKey,
        scope,
        isCanary: candidate.isCanary,
        nowMs: reserved.nowMs,
      });
      if (canaryToken === null) {
        yield* releaseReservation(reserved.reservationId);
        excludedIdentityKeys.add(candidate.member.identityKey);
        continue;
      }
      if (canaryToken !== undefined) {
        yield* attachCanaryToReservation(reserved.reservationId, {
          identityKey: candidate.member.identityKey,
          scope,
          token: canaryToken,
        });
      }

      const sameAccountResume = candidate.member.instanceId === input.currentSelection.instanceId;
      if (
        !sameAccountResume &&
        currentIdentity !== undefined &&
        (currentHealth?.state === "closed" || currentHealth?.state === "unproven")
      ) {
        // Record the failed account's composite epoch so `selectForNextTurn` cannot bounce this
        // thread back onto it before recovery bumps its quota/auth/circuit/crash epoch.
        const failedEpoch = yield* healthTracker.getEpoch(currentIdentity, scope);
        yield* healthTracker.recordThreadVoluntaryMove(
          input.threadId,
          `${currentIdentity}:${scope}:${failedEpoch}`,
          reserved.nowMs,
        );
      }
      const targetModelSelection = revalidateSelectionForTarget(
        input.currentSelection,
        candidate.member.provider,
      );

      yield* FeatureMetrics.count(FeatureMetrics.providerPoolActions, {
        action: sameAccountResume ? "same_account_resume" : "failover",
        provider: providerMetricKind(pool.driver),
        outcome: "ok",
      });

      return {
        targetInstanceId: candidate.member.instanceId,
        targetModelSelection,
        poolId: pool.poolId,
        reservationId: reserved.reservationId,
        reasonCode: sameAccountResume ? "same_account_resume" : reasonForFailure,
        sameAccountResume,
        ...(canaryToken !== undefined
          ? {
              canaryToken,
              canaryScope: scope,
              canaryIdentityKey: candidate.member.identityKey,
            }
          : {}),
        ...(currentZone ? { fromZone: currentZone } : {}),
        ...(candidate.member.provider.managedPool?.egressZone
          ? { toZone: candidate.member.provider.managedPool.egressZone }
          : {}),
      };
    }

    return null;
  });

  const recordFailoverHop: ProviderPoolRouterShape["recordFailoverHop"] = Effect.fn(
    "ProviderPoolRouter.recordFailoverHop",
  )(function* (input) {
    const nowMs = yield* Clock.currentTimeMillis;
    yield* Ref.update(failoverHopsRef, (current) => {
      // Prune expired hops across ALL threads so failoverHopsRef stays bounded.
      const next = new Map<ThreadId, ReadonlyArray<RecordedFailoverHop>>();
      for (const [tid, hops] of current) {
        const fresh = hops.filter((hop) => nowMs - hop.atMs <= FAILOVER_HOP_WINDOW_MS);
        if (fresh.length > 0) next.set(tid, fresh);
      }
      const existing = next.get(input.threadId) ?? [];
      next.set(input.threadId, [
        ...existing,
        {
          fromInstanceId: input.fromInstanceId,
          toInstanceId: input.toInstanceId,
          atMs: nowMs,
        },
      ]);
      return next;
    });
  });

  const recordFailure: ProviderPoolRouterShape["recordFailure"] = Effect.fn(
    "ProviderPoolRouter.recordFailure",
  )(function* (input) {
    const boundCanary =
      input.runId !== undefined
        ? yield* Ref.modify(canaryByRunIdRef, (current) => {
            const existing = current.get(input.runId!);
            if (existing === undefined) return [undefined, current] as const;
            const next = new Map(current);
            next.delete(input.runId!);
            return [existing, next] as const;
          })
        : undefined;
    const isQuotaLikeKind =
      input.kind === "quota_hard" || input.kind === "throttle" || input.kind === "unknown_limit";
    if (boundCanary !== undefined) {
      if (isQuotaLikeKind) {
        // Quota/throttle canary failure: preserve failCanary's 1m->2m->4m->8m->15m backoff
        // without calling `healthTracker.recordFailure` (which would overwrite `untilMs` to 30m-60m).
        yield* healthTracker
          .failCanary({
            identityKey: boundCanary.identityKey,
            scope: boundCanary.scope,
            token: boundCanary.token,
            resetAtMs: input.resetAtMs,
          })
          .pipe(Effect.ignore);
        const updatedMark = yield* healthTracker.getMark(
          boundCanary.identityKey,
          boundCanary.scope,
        );
        const nowMs = yield* Clock.currentTimeMillis;
        const probeStartedAtMs = Math.max(nowMs, (updatedMark?.markedAtMs ?? nowMs) + 1);
        yield* Ref.update(freshProbeRequestedAtRef, (current) => {
          const next = new Map(current);
          next.set(input.instanceId, probeStartedAtMs);
          return next;
        });
        yield* providerRegistry
          .refreshUsageLimits(input.instanceId, { fresh: true })
          .pipe(Effect.ignore, Effect.forkIn(routerScope));
        yield* kickRecovery();
        if (updatedMark !== undefined) {
          return {
            mark: updatedMark,
            shouldFailover: true,
            requestImmediateProbe: true,
            driverWideOutage: false,
          };
        }
        return null;
      }
      // Non-quota failure on a canary (`auth_broken`, `provider_5xx`, `spawn_crash`, `model_unavailable`):
      // release the quota canary slot instead of closing the quota scope, then record the real error.
      yield* healthTracker
        .releaseCanary({
          identityKey: boundCanary.identityKey,
          scope: boundCanary.scope,
          token: boundCanary.token,
        })
        .pipe(Effect.ignore);
    }
    const providers = yield* providerRegistry.getProviders;
    const provider = providers.find((candidate) => candidate.instanceId === input.instanceId);
    if (provider === undefined) return null;
    const identityKey = providerAccountIdentityKey(provider);
    const scope = poolMeterScopeForModel(provider.driver, provider, input.model);
    const result = yield* healthTracker.recordFailure({
      identityKey,
      scope,
      driver: provider.driver,
      kind: input.kind,
      resetAtMs: input.resetAtMs,
      activeRuns: input.activeRuns,
      model: input.model,
    });
    if (result.requestImmediateProbe) {
      const nowMs = yield* Clock.currentTimeMillis;
      const probeStartedAtMs = Math.max(nowMs, result.mark.markedAtMs + 1);
      yield* Ref.update(freshProbeRequestedAtRef, (current) => {
        const next = new Map(current);
        next.set(input.instanceId, probeStartedAtMs);
        return next;
      });
      yield* providerRegistry
        .refreshUsageLimits(input.instanceId, { fresh: true })
        .pipe(Effect.ignore, Effect.forkIn(routerScope));
    }
    if (result.shouldFailover) {
      yield* kickRecovery();
    }
    return result;
  });

  const recordFirstOutput: ProviderPoolRouterShape["recordFirstOutput"] = Effect.fn(
    "ProviderPoolRouter.recordFirstOutput",
  )(function* (input) {
    const boundCanary =
      input.runId !== undefined
        ? yield* Ref.modify(canaryByRunIdRef, (current) => {
            const existing = current.get(input.runId!);
            if (existing === undefined) return [undefined, current] as const;
            const next = new Map(current);
            next.delete(input.runId!);
            return [existing, next] as const;
          })
        : undefined;
    const providers = yield* providerRegistry.getProviders;
    const provider = providers.find((candidate) => candidate.instanceId === input.instanceId);
    if (provider === undefined) return false;
    const identityKey = providerAccountIdentityKey(provider);
    const scope = poolMeterScopeForModel(provider.driver, provider, input.model);
    const opened = yield* healthTracker.recordFirstOutput({
      identityKey,
      scope,
      token: input.canaryToken ?? boundCanary?.token,
      runStartedAtMs: input.runStartedAtMs,
    });
    if (opened) {
      yield* kickRecovery();
    }
    return opened;
  });

  const recordUsageObservation: ProviderPoolRouterShape["recordUsageObservation"] = Effect.fn(
    "ProviderPoolRouter.recordUsageObservation",
  )(function* ({ provider, probeStartedAtMs, windows }) {
    const allWindows = windows ?? provider.usageLimits?.windows ?? [];
    if (allWindows.length === 0) return;
    const checkedMs = provider.usageLimits?.checkedAt
      ? Date.parse(provider.usageLimits.checkedAt)
      : NaN;
    // If an immediate post-failure probe was requested for this instance and this reading landed
    // within 90s after that request, honor the real post-mark probe start timestamp.
    const requestedFreshAt = yield* Ref.modify(freshProbeRequestedAtRef, (current) => {
      const recorded = current.get(provider.instanceId);
      if (recorded === undefined) return [undefined, current] as const;
      if (Number.isFinite(checkedMs) && checkedMs >= recorded && checkedMs - recorded <= 90_000) {
        const next = new Map(current);
        next.delete(provider.instanceId);
        return [recorded, next] as const;
      }
      if (Number.isFinite(checkedMs) && checkedMs - recorded > 90_000) {
        const next = new Map(current);
        next.delete(provider.instanceId);
        return [undefined, next] as const;
      }
      return [undefined, current] as const;
    });
    const effectiveProbeStartedAtMs =
      requestedFreshAt !== undefined
        ? Math.max(probeStartedAtMs, requestedFreshAt)
        : probeStartedAtMs;
    const identityKey = providerAccountIdentityKey(provider);
    let anyChanged = false;
    for (const scope of scopesForProvider(provider)) {
      const scoped = filterWindowsForScope(provider, scope, allWindows);
      if (scoped.length === 0) continue;
      const changed = yield* healthTracker.recordUsageObservation({
        identityKey,
        scope,
        probeStartedAtMs: effectiveProbeStartedAtMs,
        windows: scoped,
      });
      if (changed) anyChanged = true;
    }
    if (anyChanged) {
      yield* kickRecovery();
    }
  });

  const releaseCanary: ProviderPoolRouterShape["releaseCanary"] = (input) =>
    healthTracker.releaseCanary(input);

  const failCanary: ProviderPoolRouterShape["failCanary"] = (input) =>
    healthTracker.failCanary(input);

  const clearAuthBroken: ProviderPoolRouterShape["clearAuthBroken"] = Effect.fn(
    "ProviderPoolRouter.clearAuthBroken",
  )(function* (instanceId) {
    const providers = yield* providerRegistry.getProviders;
    const provider = providers.find((candidate) => candidate.instanceId === instanceId);
    if (provider === undefined) return;
    yield* healthTracker.clearAuthBroken(providerAccountIdentityKey(provider));
    yield* kickRecovery();
  });

  const clearQuotaMarks: ProviderPoolRouterShape["clearQuotaMarks"] = Effect.fn(
    "ProviderPoolRouter.clearQuotaMarks",
  )(function* (instanceId) {
    const providers = yield* providerRegistry.getProviders;
    const provider = providers.find((candidate) => candidate.instanceId === instanceId);
    if (provider === undefined) return;
    yield* healthTracker.clearQuotaMarks(providerAccountIdentityKey(provider));
    yield* kickRecovery();
  });

  const getPoolHealthSummaries: ProviderPoolRouterShape["getPoolHealthSummaries"] = (provider) =>
    healthTracker.getSummariesForIdentity(providerAccountIdentityKey(provider));

  const earliestResetForPool: ProviderPoolRouterShape["earliestResetForPool"] = Effect.fn(
    "ProviderPoolRouter.earliestResetForPool",
  )(function* (input) {
    if (input.accountRouting?.mode === "pinned") return null;
    const nowMs = yield* Clock.currentTimeMillis;
    const { pools, providers } = yield* loadPools(input.projectId);
    const currentProvider = providers.find(
      (provider) => provider.instanceId === input.currentInstanceId,
    );
    const pool =
      (input.accountRouting
        ? pools.find(
            (entry) =>
              entry.poolId === input.accountRouting?.poolId &&
              (currentProvider === undefined || entry.driver === currentProvider.driver),
          )
        : undefined) ?? findPoolForInstance(pools, input.currentInstanceId);
    if (pool === undefined || !pool.autoFailover) return null;
    const scope = poolMeterScopeForModel(pool.driver, currentProvider, input.model);
    const healthByIdentity = yield* healthTracker.getHealthViewForScope({
      scope,
      driver: pool.driver,
      nowMs,
    });
    const earliest = earliestPoolResetAt({
      pool,
      nowMs,
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(currentProvider?.managedPool?.egressZone === undefined
        ? {}
        : { preferredEgressZone: currentProvider.managedPool.egressZone }),
      healthByIdentity,
    });
    if (earliest === null) return null;
    return {
      poolId: pool.poolId,
      resetsAt: earliest.resetsAt,
      instanceId: earliest.instanceId,
    };
  });

  const syncManagedClaudePoolsImpl = Effect.fn("ProviderPoolRouter.syncManagedClaudePools")(
    function* () {
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderPoolSyncError({
              message: `Unable to load server settings: ${String(cause)}`,
              cause,
            }),
        ),
      );
      const defaultClaudeId = ProviderInstanceId.make("claudeAgent");
      const defaultClaudeConfig = settings.providerInstances[defaultClaudeId];
      const binaryPath = binaryPathFromConfig(defaultClaudeConfig?.config);
      const cacheFilePath = path.join(
        providerHost.paths.providerStatusCacheDir,
        MANAGED_STATUS_CACHE_FILENAME,
      );

      const hostEnv = yield* HostProcess.Environment;
      const managedDetection = yield* detectManagedClaudeBinary(binaryPath, hostEnv).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );

      if (!managedDetection.isManaged) {
        yield* FeatureMetrics.count(FeatureMetrics.providerPoolActions, {
          action: "sync_managed_pools",
          provider: "claudeAgent",
          outcome: "unchanged",
        });
        return {
          managed: false,
          pools: [],
        } satisfies ProviderSyncManagedClaudePoolsResult;
      }

      const status = yield* readClaudeManagedStatus(binaryPath, hostEnv, {
        bypassCache: true,
        cacheFilePath,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );

      if (status === undefined || !status.pools || status.pools.length === 0) {
        yield* FeatureMetrics.count(FeatureMetrics.providerPoolActions, {
          action: "sync_managed_pools",
          provider: "claudeAgent",
          outcome: "failed",
        });
        return yield* new ProviderPoolSyncError({
          message:
            "Managed Claude did not report any pools. Ensure `claude managed status` succeeds and launcher >= 0.1.123 is installed.",
        });
      }

      const instancesById: Record<string, ProviderInstanceConfig> = {
        ...settings.providerInstances,
      };
      const takenIds = new Set<string>(Object.keys(instancesById));
      const claimedIds = new Set<ProviderInstanceId>();
      const usedColors = new Set<string>();
      for (const instance of Object.values(instancesById)) {
        if (instance.driver === "claudeAgent" && instance.accentColor) {
          usedColors.add(instance.accentColor.toLowerCase());
        }
      }

      const syncedPools: Array<ProviderSyncedManagedClaudePool> = [];
      const syncedMemberIds: Array<ProviderInstanceId> = [];

      for (const pool of status.pools) {
        const trimmedPoolName = pool.name.trim();
        if (trimmedPoolName.length === 0) continue;
        const normalizedPool = trimmedPoolName.toLowerCase();
        let matchedId: ProviderInstanceId | undefined;
        for (const [rawId, config] of Object.entries(instancesById)) {
          const candidateId = ProviderInstanceId.make(rawId);
          if (config.driver !== "claudeAgent" || claimedIds.has(candidateId)) continue;
          const configuredPool = configuredSccPoolOf(config);
          if (configuredPool?.toLowerCase() === normalizedPool) {
            matchedId = candidateId;
            break;
          }
        }

        if (
          matchedId === undefined &&
          pool.isDefault === true &&
          !claimedIds.has(defaultClaudeId)
        ) {
          const defaultConfig = instancesById[defaultClaudeId];
          if (configuredSccPoolOf(defaultConfig) === undefined) {
            matchedId = defaultClaudeId;
          }
        }

        if (matchedId === undefined) {
          const canonicalId = slugifyPoolInstanceId(trimmedPoolName, new Set());
          const existingCanonical = instancesById[canonicalId];
          if (
            existingCanonical !== undefined &&
            existingCanonical.driver === "claudeAgent" &&
            !claimedIds.has(canonicalId) &&
            configuredSccPoolOf(existingCanonical) === undefined
          ) {
            matchedId = canonicalId;
          }
        }

        let created = false;
        let updated = false;
        let finalDisplayName: typeof TrimmedNonEmptyString.Type;

        if (matchedId !== undefined) {
          const current = instancesById[matchedId];
          const currentPool = configuredSccPoolOf(current);
          finalDisplayName =
            current?.displayName ??
            defaultManagedPoolDisplayName(trimmedPoolName, pool.countryCode);
          if (current === undefined || currentPool !== trimmedPoolName) {
            const nextInstance: ProviderInstanceConfig = {
              driver: ProviderDriverKind.make("claudeAgent"),
              ...(current?.displayName
                ? { displayName: current.displayName }
                : matchedId === defaultClaudeId
                  ? {}
                  : { displayName: finalDisplayName }),
              ...(current?.accentColor ? { accentColor: current.accentColor } : {}),
              environment: withSccPoolEnvironment(current?.environment, trimmedPoolName),
              enabled: current?.enabled ?? true,
              ...(current?.usageAccess === undefined ? {} : { usageAccess: current.usageAccess }),
              ...(current?.config === undefined ? {} : { config: current.config }),
            };
            yield* serverSettings
              .updateProviderInstance({
                operation: "upsert",
                instanceId: matchedId,
                instance: nextInstance,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderPoolSyncError({
                      message: `Failed updating managed pool instance ${matchedId}: ${String(cause)}`,
                      cause,
                    }),
                ),
              );
            instancesById[matchedId] = nextInstance;
            updated = true;
          }
        } else {
          matchedId = slugifyPoolInstanceId(trimmedPoolName, takenIds);
          takenIds.add(matchedId);
          finalDisplayName = defaultManagedPoolDisplayName(trimmedPoolName, pool.countryCode);
          const accentColor = pickUnusedAccentColor(usedColors);
          usedColors.add(accentColor.toLowerCase());
          const inheritedConfig = binaryPath !== "claude" ? { binaryPath } : undefined;
          const nextInstance: ProviderInstanceConfig = {
            driver: ProviderDriverKind.make("claudeAgent"),
            displayName: finalDisplayName,
            accentColor,
            environment: withSccPoolEnvironment(undefined, trimmedPoolName),
            enabled: true,
            ...(inheritedConfig === undefined ? {} : { config: inheritedConfig }),
          };
          yield* serverSettings
            .updateProviderInstance({
              operation: "upsert",
              instanceId: matchedId,
              instance: nextInstance,
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderPoolSyncError({
                    message: `Failed creating managed pool instance ${matchedId}: ${String(cause)}`,
                    cause,
                  }),
              ),
            );
          instancesById[matchedId] = nextInstance;
          created = true;
        }

        claimedIds.add(matchedId);
        syncedMemberIds.push(matchedId);
        const trimmedZone = pool.egressZone.trim();
        const trimmedCountry = pool.countryCode?.trim() ?? "";
        const activeAccounts =
          typeof pool.activeAccounts === "number" && Number.isFinite(pool.activeAccounts)
            ? Math.max(0, Math.floor(pool.activeAccounts))
            : undefined;
        syncedPools.push({
          pool: TrimmedNonEmptyString.make(trimmedPoolName),
          instanceId: matchedId,
          displayName: finalDisplayName,
          ...(trimmedZone.length > 0
            ? { egressZone: TrimmedNonEmptyString.make(trimmedZone) }
            : {}),
          ...(trimmedCountry.length > 0
            ? { countryCode: TrimmedNonEmptyString.make(trimmedCountry) }
            : {}),
          ...(pool.kind === undefined ? {} : { kind: pool.kind }),
          ...(activeAccounts === undefined ? {} : { activeAccounts }),
          created,
          updated,
        });
      }

      const existingPool = settings.providerPools[IMPLICIT_CLAUDE_MANAGED_POOL_ID];
      const existingMembersById = new Map<ProviderInstanceId, ProviderPoolMemberConfig>(
        (existingPool?.members ?? []).map((member) => [member.instanceId, member]),
      );
      const nextMembers: Array<ProviderPoolMemberConfig> = [];
      const includedIds = new Set<ProviderInstanceId>();
      const serverUrlNorm = status.serverUrl?.trim().toLowerCase() || "local";
      const poolNameById = new Map(syncedPools.map((p) => [p.instanceId, p.pool]));

      for (const member of existingPool?.members ?? []) {
        const stillValid =
          syncedMemberIds.includes(member.instanceId) ||
          Object.hasOwn(instancesById, member.instanceId);
        if (stillValid && !includedIds.has(member.instanceId)) {
          const poolName = poolNameById.get(member.instanceId);
          const identityHash =
            member.identityHash ??
            (poolName
              ? computeProviderIdentityHash(
                  `managed:claudeAgent:${serverUrlNorm}:${poolName.toLowerCase()}`,
                )
              : undefined);
          nextMembers.push({
            ...member,
            ...(identityHash === undefined ? {} : { identityHash }),
          });
          includedIds.add(member.instanceId);
        }
      }
      for (const instanceId of syncedMemberIds) {
        if (includedIds.has(instanceId)) continue;
        const poolName = poolNameById.get(instanceId);
        const identityHash = poolName
          ? computeProviderIdentityHash(
              `managed:claudeAgent:${serverUrlNorm}:${poolName.toLowerCase()}`,
            )
          : undefined;
        nextMembers.push(
          existingMembersById.get(instanceId) ?? {
            instanceId,
            role: legacyRoleForTier("balanced"),
            tier: "balanced",
            ...(identityHash === undefined ? {} : { identityHash }),
          },
        );
        includedIds.add(instanceId);
      }

      const nextPoolConfig: ProviderPoolConfig = {
        driver: ProviderDriverKind.make("claudeAgent"),
        label: existingPool?.label ?? TrimmedNonEmptyString.make("Claude Managed"),
        mode: existingPool?.mode ?? "balanced_headroom",
        autoFailover: existingPool?.autoFailover ?? true,
        ...(existingPool?.softReservePercent === undefined
          ? {}
          : { softReservePercent: existingPool.softReservePercent }),
        preferSameEgressZone: existingPool?.preferSameEgressZone ?? true,
        allowCrossZoneSpillover: existingPool?.allowCrossZoneSpillover ?? false,
        members: nextMembers,
      };

      yield* serverSettings
        .updateSettings({
          providerPools: {
            [IMPLICIT_CLAUDE_MANAGED_POOL_ID]: nextPoolConfig,
          },
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ProviderPoolSyncError({
                message: `Failed updating managed Claude pool config: ${String(cause)}`,
                cause,
              }),
          ),
        );

      yield* providerRegistry.refresh(ProviderDriverKind.make("claudeAgent")).pipe(Effect.ignore);
      yield* kickRecovery();

      yield* FeatureMetrics.count(FeatureMetrics.providerPoolActions, {
        action: "sync_managed_pools",
        provider: "claudeAgent",
        outcome: "ok",
      });

      const trimmedServerUrl = status.serverUrl?.trim() ?? "";
      const trimmedLauncherVersion = status.launcherVersion?.trim() ?? "";
      return {
        managed: true,
        ...(trimmedServerUrl.length > 0
          ? { serverUrl: TrimmedNonEmptyString.make(trimmedServerUrl) }
          : {}),
        ...(trimmedLauncherVersion.length > 0
          ? { launcherVersion: TrimmedNonEmptyString.make(trimmedLauncherVersion) }
          : {}),
        poolId: IMPLICIT_CLAUDE_MANAGED_POOL_ID,
        pools: syncedPools,
      } satisfies ProviderSyncManagedClaudePoolsResult;
    },
  );

  const syncManagedClaudePools: ProviderPoolRouterShape["syncManagedClaudePools"] = () =>
    syncMutex.withPermit(syncManagedClaudePoolsImpl());

  return {
    listEffectivePools,
    mutatePool,
    selectForNewThread,
    selectForNextTurn,
    selectForDelegation,
    selectForUtility,
    bindReservationToRun,
    releaseReservation,
    releaseReservationsForRun,
    hasEligibleFailoverTarget,
    selectFailoverTarget,
    recordFailoverHop,
    recordFailure,
    recordFirstOutput,
    recordUsageObservation,
    releaseCanary,
    failCanary,
    clearAuthBroken,
    clearQuotaMarks,
    getPoolHealthSummaries,
    earliestResetForPool,
    syncManagedClaudePools,
  } satisfies ProviderPoolRouterShape;
});

export const layer = Layer.effect(ProviderPoolRouter, makeProviderPoolRouter);
