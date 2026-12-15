import {
  type ModelSelection,
  type ProjectId,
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

// Safety TTL for reservations bound to active runs (released deterministically on terminal run).
const RESERVATION_TTL_MS = 5 * 60_000;
const FAILOVER_HOP_WINDOW_MS = 15 * 60_000;
const MAX_MULTI_HOP_FAILOVERS = 4;

interface RecordedFailoverHop {
  readonly fromInstanceId: ProviderInstanceId;
  readonly toInstanceId: ProviderInstanceId;
  readonly atMs: number;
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
  readonly runId?: RunId | undefined;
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
  }) => Effect.Effect<UtilityPoolSelection | null>;

  readonly bindReservationToRun: (reservationId: string, runId: RunId) => Effect.Effect<void>;
  readonly releaseReservation: (reservationId: string) => Effect.Effect<void>;
  readonly releaseReservationsForRun: (runId: RunId) => Effect.Effect<void>;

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
    readonly kind: PoolFailureSignalKind;
    readonly resetAtMs?: number | null | undefined;
    readonly activeRuns?: number | undefined;
  }) => Effect.Effect<RecordPoolFailureResult | null>;

  readonly recordFirstOutput: (input: {
    readonly instanceId: ProviderInstanceId;
    readonly model?: string | undefined;
    readonly canaryToken?: string | undefined;
  }) => Effect.Effect<boolean>;

  readonly recordUsageObservation: (input: {
    readonly provider: ServerProvider;
    readonly probeStartedAtMs: number;
    readonly windows?: ReadonlyArray<ServerProviderUsageWindow> | undefined;
  }) => Effect.Effect<void>;

  readonly failCanary: (input: {
    readonly identityKey: string;
    readonly scope: string;
    readonly token: string;
    readonly resetAtMs?: number | null | undefined;
  }) => Effect.Effect<void>;

  readonly clearAuthBroken: (instanceId: ProviderInstanceId) => Effect.Effect<void>;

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
  const failoverHopsRef = yield* Ref.make<
    ReadonlyMap<ThreadId, ReadonlyArray<RecordedFailoverHop>>
  >(new Map());
  const reservationSeqRef = yield* Ref.make(0);
  const syncMutex = yield* Semaphore.make(1);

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

  const reserveSlot = Effect.fnUntraced(function* (
    prefix: string,
    pick: (
      activeRuns: ReadonlyMap<ProviderInstanceId, number>,
      nowMs: number,
    ) => { readonly instanceId: ProviderInstanceId } | null,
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
      const canaryToken = yield* claimCanaryIfNeeded({
        identityKey: candidate.member.identityKey,
        scope,
        isCanary: candidate.isCanary,
        nowMs: reserved.nowMs,
      });
      if (canaryToken === null) {
        // Another concurrent caller just claimed the single canary slot; retry excluding it.
        yield* releaseReservation(reserved.reservationId);
        excludedUnclaimedCanaries.add(candidate.member.identityKey);
        continue;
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

    const best = ranked[0];
    if (best === undefined) {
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

    if (!decision.shouldMove) {
      return {
        modelSelection: input.modelSelection,
        accountRouting: input.accountRouting ?? { mode: "auto", poolId: pool.poolId },
        switched: false,
        reasonCode: decision.reasonCode,
        suggestSnapBackBanner: decision.suggestBanner,
      };
    }

    const canaryToken = yield* claimCanaryIfNeeded({
      identityKey: best.member.identityKey,
      scope,
      isCanary: best.isCanary,
      nowMs,
    });
    if (canaryToken === null) {
      // Single canary already busy: keep current if usable, else pick next non-canary candidate.
      if (!currentUnusable) {
        return {
          modelSelection: input.modelSelection,
          accountRouting: input.accountRouting ?? { mode: "auto", poolId: pool.poolId },
          switched: false,
          reasonCode: "warm_cache_kept",
          suggestSnapBackBanner: false,
        };
      }
      const fallback = ranked.find((candidate) => !candidate.isCanary);
      if (fallback === undefined) {
        return {
          modelSelection: input.modelSelection,
          accountRouting: input.accountRouting ?? { mode: "auto", poolId: pool.poolId },
          switched: false,
          reasonCode: "exhausted",
          suggestSnapBackBanner: false,
        };
      }
      const reservedFallback = yield* reserveSlot(
        "pool-next",
        () => ({ instanceId: fallback.member.instanceId }),
        input.activeRunsByInstance,
      );
      return {
        modelSelection: revalidateSelectionForTarget(
          input.modelSelection,
          fallback.member.provider,
        ),
        accountRouting: input.accountRouting ?? { mode: "auto", poolId: pool.poolId },
        switched: true,
        reasonCode: fallback.reasonCode,
        suggestSnapBackBanner: false,
        ...(reservedFallback ? { reservationId: reservedFallback.reservationId } : {}),
      };
    }

    if (!currentUnusable) {
      yield* healthTracker.recordThreadVoluntaryMove(input.threadId, epochKey, nowMs);
    }

    const reserved = yield* reserveSlot(
      "pool-next",
      () => ({ instanceId: best.member.instanceId }),
      input.activeRunsByInstance,
    );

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
      ...(reserved ? { reservationId: reserved.reservationId } : {}),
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
      (input.poolId ? pools.find((entry) => entry.poolId === input.poolId) : undefined) ??
      (input.accountRouting
        ? pools.find(
            (entry) =>
              entry.poolId === input.accountRouting?.poolId &&
              (input.driver === undefined || entry.driver === input.driver),
          )
        : undefined) ??
      (input.preferredInstanceId
        ? findPoolForInstance(pools, input.preferredInstanceId)
        : undefined) ??
      (input.driver ? pools.find((entry) => entry.driver === input.driver) : undefined);

    if (pool === undefined || pool.members.length < 2) {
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

    // Prefer an Unproven account as a zero-latency background canary if one is open for probing,
    // otherwise take the highest-ranked Burn First / expiring Balanced / healthy Balanced candidate.
    const unprovenCandidate = ranked.find((candidate) => candidate.isCanary);
    const ordered =
      unprovenCandidate !== undefined
        ? [unprovenCandidate, ...ranked.filter((candidate) => candidate !== unprovenCandidate)]
        : ranked;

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
    yield* Ref.update(reservationsRef, (current) => {
      const existing = current.get(reservationId);
      if (existing === undefined) return current;
      const next = new Map(current);
      next.set(reservationId, { ...existing, runId });
      return next;
    });
  });

  const releaseReservation: ProviderPoolRouterShape["releaseReservation"] = Effect.fn(
    "ProviderPoolRouter.releaseReservation",
  )(function* (reservationId) {
    yield* Ref.update(reservationsRef, (current) => {
      if (!current.has(reservationId)) return current;
      const next = new Map(current);
      next.delete(reservationId);
      return next;
    });
  });

  const releaseReservationsForRun: ProviderPoolRouterShape["releaseReservationsForRun"] = Effect.fn(
    "ProviderPoolRouter.releaseReservationsForRun",
  )(function* (runId) {
    yield* Ref.update(reservationsRef, (current) => {
      let changed = false;
      const next = new Map(current);
      for (const [id, entry] of current) {
        if (entry.runId === runId) {
          next.delete(id);
          changed = true;
        }
      }
      return changed ? next : current;
    });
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

    // Unconfirmed throttle/unknown 429s only fail over once PoolHealthTracker escalated to `quota_soft` / `closed`.
    if (effectiveFailureKind === "throttle" || effectiveFailureKind === "unknown_limit") {
      const currentIdentity = currentProvider
        ? providerAccountIdentityKey(currentProvider)
        : undefined;
      const currentHealth = currentIdentity ? healthByIdentity.get(currentIdentity) : undefined;
      if (currentHealth?.state !== "closed") {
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
    if (effectiveHopsSoFar >= maxHops && !input.allowSameInstance) {
      yield* FeatureMetrics.count(FeatureMetrics.providerPoolActions, {
        action: "failover",
        provider: providerMetricKind(pool.driver),
        outcome: "blocked_guard",
      });
      return null;
    }

    const excludedInstances = new Set<ProviderInstanceId>(input.visitedInstanceIds ?? []);
    const excludedIdentityKeys = new Set<string>(input.visitedIdentityKeys ?? []);
    for (const hop of recentHops) {
      excludedInstances.add(hop.fromInstanceId);
      excludedInstances.add(hop.toInstanceId);
    }
    if (!input.allowSameInstance) {
      excludedInstances.add(input.currentSelection.instanceId);
      if (currentProvider !== undefined) {
        excludedIdentityKeys.add(providerAccountIdentityKey(currentProvider));
      }
    } else if (currentProvider !== undefined) {
      // Allow same-account resume ONLY when the failed account itself is now Open or Unproven!
      const currentIdentity = providerAccountIdentityKey(currentProvider);
      const currentHealth = healthByIdentity.get(currentIdentity);
      const currentHeadroom = providerHeadroom(
        currentProvider,
        nowMs,
        input.currentSelection.model,
      );
      if (
        currentHealth?.state === "closed" ||
        (currentHeadroom.exhausted && currentHealth?.state !== "unproven")
      ) {
        excludedInstances.add(input.currentSelection.instanceId);
        excludedIdentityKeys.add(currentIdentity);
      } else {
        excludedInstances.delete(input.currentSelection.instanceId);
        excludedIdentityKeys.delete(currentIdentity);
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
            allowSameInstance: input.allowSameInstance,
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

      const sameAccountResume = candidate.member.instanceId === input.currentSelection.instanceId;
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
      const next = new Map(current);
      const existing = (current.get(input.threadId) ?? []).filter(
        (hop) => nowMs - hop.atMs <= FAILOVER_HOP_WINDOW_MS,
      );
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
      yield* providerRegistry
        .refreshUsageLimits(input.instanceId, { fresh: true })
        .pipe(Effect.ignore, Effect.forkDetach);
    }
    if (result.shouldFailover) {
      yield* kickRecovery();
    }
    return result;
  });

  const recordFirstOutput: ProviderPoolRouterShape["recordFirstOutput"] = Effect.fn(
    "ProviderPoolRouter.recordFirstOutput",
  )(function* (input) {
    const providers = yield* providerRegistry.getProviders;
    const provider = providers.find((candidate) => candidate.instanceId === input.instanceId);
    if (provider === undefined) return false;
    const identityKey = providerAccountIdentityKey(provider);
    const scope = poolMeterScopeForModel(provider.driver, provider, input.model);
    const opened = yield* healthTracker.recordFirstOutput({
      identityKey,
      scope,
      token: input.canaryToken,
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
    const identityKey = providerAccountIdentityKey(provider);
    let anyChanged = false;
    for (const scope of scopesForProvider(provider)) {
      const scoped = filterWindowsForScope(provider, scope, allWindows);
      if (scoped.length === 0) continue;
      const changed = yield* healthTracker.recordUsageObservation({
        identityKey,
        scope,
        probeStartedAtMs,
        windows: scoped,
      });
      if (changed) anyChanged = true;
    }
    if (anyChanged) {
      yield* kickRecovery();
    }
  });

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
    if (pool === undefined) return null;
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
    selectFailoverTarget,
    recordFailoverHop,
    recordFailure,
    recordFirstOutput,
    recordUsageObservation,
    failCanary,
    clearAuthBroken,
    getPoolHealthSummaries,
    earliestResetForPool,
    syncManagedClaudePools,
  } satisfies ProviderPoolRouterShape;
});

export const layer = Layer.effect(ProviderPoolRouter, makeProviderPoolRouter);
