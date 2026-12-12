import {
  type ModelSelection,
  type ProjectId,
  ProviderDriverKind,
  ProviderInstanceEnvironmentVariableName,
  ProviderInstanceId,
  type ProviderInstanceConfig,
  type ProviderPoolConfig,
  type ProviderPoolId,
  type ProviderPoolMemberConfig,
  type ProviderSyncedManagedClaudePool,
  type ProviderSyncManagedClaudePoolsResult,
  type ThreadAccountRouting,
  type ThreadId,
  TrimmedNonEmptyString,
} from "@onicode/contracts";
import * as ProviderHost from "@onicode/provider-core/server/ProviderHost";
import * as HostProcess from "@onicode/shared/HostProcess";
import {
  IMPLICIT_CLAUDE_MANAGED_POOL_ID,
  type ResolvedProviderPool,
  earliestPoolResetAt,
  findPoolForInstance,
  providerHeadroom,
  rankPoolMembers,
  resolveEffectiveProviderPools,
} from "@onicode/shared/providerPools";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { ProviderRegistry } from "./ProviderRegistry.ts";
import {
  MANAGED_STATUS_CACHE_FILENAME,
  detectManagedClaudeBinary,
  readClaudeManagedStatus,
} from "./Drivers/ClaudeManaged.ts";

const RESERVATION_TTL_MS = 60_000;
const FAILOVER_WINDOW_MS = 15 * 60_000;
const MAX_FAILOVER_HOPS_PER_WINDOW = 2;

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
}

interface FailoverHopRecord {
  readonly atMs: number;
  readonly fromInstanceId: ProviderInstanceId;
  readonly toInstanceId: ProviderInstanceId;
  readonly fromZone?: string | undefined;
  readonly toZone?: string | undefined;
}

export interface DelegationPoolSelection {
  readonly instanceId: ProviderInstanceId;
  readonly poolId: ProviderPoolId;
  readonly accountRouting: ThreadAccountRouting;
  readonly reservationId: string;
}

export interface FailoverTargetSelection {
  readonly targetInstanceId: ProviderInstanceId;
  readonly targetModelSelection: ModelSelection;
  readonly poolId: ProviderPoolId;
  readonly fromZone?: string | undefined;
  readonly toZone?: string | undefined;
}

export interface PoolResetSummary {
  readonly poolId: ProviderPoolId;
  readonly resetsAt: string;
  readonly instanceId: ProviderInstanceId;
}

class ProviderPoolSyncError extends Schema.TaggedError<ProviderPoolSyncError>()(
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

  readonly selectForNewThread: (input: {
    readonly modelSelection: ModelSelection;
    readonly accountRouting?: ThreadAccountRouting | null | undefined;
    readonly projectId?: ProjectId | null | undefined;
    readonly activeRunsByInstance?: ReadonlyMap<ProviderInstanceId, number> | undefined;
  }) => Effect.Effect<{
    readonly modelSelection: ModelSelection;
    readonly accountRouting?: ThreadAccountRouting | undefined;
    readonly switched: boolean;
  }>;

  readonly selectForDelegation: (input: {
    readonly driver?: ProviderDriverKind | undefined;
    readonly preferredInstanceId?: ProviderInstanceId | undefined;
    readonly model?: string | undefined;
    readonly projectId?: ProjectId | null | undefined;
    readonly accountRouting?: ThreadAccountRouting | null | undefined;
    readonly activeRunsByInstance?: ReadonlyMap<ProviderInstanceId, number> | undefined;
  }) => Effect.Effect<DelegationPoolSelection | null>;

  readonly releaseReservation: (reservationId: string) => Effect.Effect<void>;

  readonly selectFailoverTarget: (input: {
    readonly threadId: ThreadId;
    readonly currentSelection: ModelSelection;
    readonly accountRouting?: ThreadAccountRouting | null | undefined;
    readonly projectId?: ProjectId | null | undefined;
    readonly limitKind?: "quota" | "throttle" | "unknown" | undefined;
    readonly activeRunsByInstance?: ReadonlyMap<ProviderInstanceId, number> | undefined;
  }) => Effect.Effect<FailoverTargetSelection | null>;

  readonly recordFailoverHop: (input: {
    readonly threadId: ThreadId;
    readonly fromInstanceId: ProviderInstanceId;
    readonly toInstanceId: ProviderInstanceId;
    readonly fromZone?: string | undefined;
    readonly toZone?: string | undefined;
  }) => Effect.Effect<void>;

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

function slugifyPoolInstanceId(poolName: string, taken: ReadonlySet<string>): ProviderInstanceId {
  const normalized = poolName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  const suffix = normalized.length > 0 ? normalized : "pool";
  const base = `claude-${suffix}`;
  if (!taken.has(base)) return ProviderInstanceId.make(base);
  for (let i = 2; i < 100; i += 1) {
    const candidate = `${base}-${i}`;
    if (!taken.has(candidate)) return ProviderInstanceId.make(candidate);
  }
  return ProviderInstanceId.make(`claude-pool-${suffix}`);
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

const makeProviderPoolRouter = Effect.gen(function* () {
  const serverSettings = yield* ServerSettingsService;
  const providerRegistry = yield* ProviderRegistry;
  const providerHost = yield* ProviderHost.ProviderHost;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const reservationsRef = yield* Ref.make<ReadonlyMap<string, ActiveReservation>>(new Map());
  const reservationSeqRef = yield* Ref.make(0);
  const failoverHopsRef = yield* Ref.make<ReadonlyMap<ThreadId, ReadonlyArray<FailoverHopRecord>>>(
    new Map(),
  );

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

  const listEffectivePools: ProviderPoolRouterShape["listEffectivePools"] = Effect.fn(
    "ProviderPoolRouter.listEffectivePools",
  )(function* (options) {
    const { pools } = yield* loadPools(options?.projectId);
    return pools;
  });

  const selectForNewThread: ProviderPoolRouterShape["selectForNewThread"] = Effect.fn(
    "ProviderPoolRouter.selectForNewThread",
  )(function* (input) {
    const nowMs = yield* Clock.currentTimeMillis;
    const { pools, providers } = yield* loadPools(input.projectId);
    const pool =
      (input.accountRouting
        ? pools.find((entry) => entry.poolId === input.accountRouting?.poolId)
        : undefined) ?? findPoolForInstance(pools, input.modelSelection.instanceId);

    const isAuto = input.accountRouting?.mode === "auto";
    if (pool === undefined) {
      return {
        modelSelection: input.modelSelection,
        ...(input.accountRouting ? { accountRouting: input.accountRouting } : {}),
        switched: false,
      };
    }

    const currentProvider = providers.find(
      (provider) => provider.instanceId === input.modelSelection.instanceId,
    );
    const currentHeadroom = currentProvider
      ? providerHeadroom(currentProvider, nowMs, input.modelSelection.model)
      : undefined;

    if (!isAuto && (pool.mode === "manual" || currentHeadroom?.exhausted !== true)) {
      return {
        modelSelection: input.modelSelection,
        ...(input.accountRouting ? { accountRouting: input.accountRouting } : {}),
        switched: false,
      };
    }

    const reservations = yield* Ref.get(reservationsRef);
    const activeRuns = mergedActiveRuns(input.activeRunsByInstance, reservations, nowMs);
    const ranked = rankPoolMembers({
      pool,
      model: input.modelSelection.model,
      nowMs,
      activeRunsByInstance: activeRuns,
      currentInstanceId: input.modelSelection.instanceId,
      preferredEgressZone: currentProvider?.managedPool?.egressZone,
      purpose: "new_thread",
    });
    const best = ranked[0];
    if (best === undefined) {
      yield* FeatureMetrics.count(FeatureMetrics.providerPoolActions, {
        action: "route_thread",
        provider: providerMetricKind(pool.driver),
        outcome: "exhausted",
      });
      return {
        modelSelection: input.modelSelection,
        ...(input.accountRouting ? { accountRouting: input.accountRouting } : {}),
        switched: false,
      };
    }

    const switched = best.member.instanceId !== input.modelSelection.instanceId;
    yield* FeatureMetrics.count(FeatureMetrics.providerPoolActions, {
      action: "route_thread",
      provider: providerMetricKind(pool.driver),
      outcome: switched ? "ok" : "unchanged",
    });
    return {
      modelSelection: switched
        ? {
            ...input.modelSelection,
            instanceId: best.member.instanceId,
          }
        : input.modelSelection,
      accountRouting: input.accountRouting ?? { mode: "auto", poolId: pool.poolId },
      switched,
    };
  });

  const selectForDelegation: ProviderPoolRouterShape["selectForDelegation"] = Effect.fn(
    "ProviderPoolRouter.selectForDelegation",
  )(function* (input) {
    const nowMs = yield* Clock.currentTimeMillis;
    const { pools, providers } = yield* loadPools(input.projectId);
    const pool =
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
    const seq = yield* Ref.updateAndGet(reservationSeqRef, (n) => n + 1);
    const reservationId = `pool-res:${nowMs}:${seq}`;

    // Atomically pick + reserve a concurrency slot so concurrent delegates spread evenly.
    const chosen = yield* Ref.modify(reservationsRef, (current) => {
      const cleaned = new Map<string, ActiveReservation>();
      for (const [id, entry] of current) {
        if (entry.expiresAtMs > nowMs) cleaned.set(id, entry);
      }
      const activeRuns = mergedActiveRuns(input.activeRunsByInstance, cleaned, nowMs);
      const ranked = rankPoolMembers({
        pool,
        model: input.model,
        nowMs,
        activeRunsByInstance: activeRuns,
        currentInstanceId: input.preferredInstanceId,
        preferredEgressZone: preferredProvider?.managedPool?.egressZone,
        purpose: "delegate",
      });
      const best = ranked[0];
      if (best === undefined) {
        return [null, cleaned] as const;
      }
      cleaned.set(reservationId, {
        id: reservationId,
        instanceId: best.member.instanceId,
        expiresAtMs: nowMs + RESERVATION_TTL_MS,
      });
      return [best.member.instanceId, cleaned] as const;
    });

    if (chosen === null) {
      yield* FeatureMetrics.count(FeatureMetrics.providerPoolActions, {
        action: "route_delegate",
        provider: providerMetricKind(pool.driver),
        outcome: "exhausted",
      });
      return null;
    }

    yield* FeatureMetrics.count(FeatureMetrics.providerPoolActions, {
      action: "route_delegate",
      provider: providerMetricKind(pool.driver),
      outcome: "ok",
    });

    return {
      instanceId: chosen,
      poolId: pool.poolId,
      accountRouting: { mode: "auto", poolId: pool.poolId },
      reservationId,
    };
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

  const selectFailoverTarget: ProviderPoolRouterShape["selectFailoverTarget"] = Effect.fn(
    "ProviderPoolRouter.selectFailoverTarget",
  )(function* (input) {
    // Only act on confirmed quota exhaustion; transient throttles and unknown 429s never hop.
    if (input.limitKind !== "quota") {
      return null;
    }
    if (input.accountRouting?.mode !== "auto") {
      return null;
    }
    const nowMs = yield* Clock.currentTimeMillis;
    const { pools, providers } = yield* loadPools(input.projectId);
    const pool =
      pools.find((entry) => entry.poolId === input.accountRouting?.poolId) ??
      findPoolForInstance(pools, input.currentSelection.instanceId);
    if (pool === undefined || !pool.autoFailover) {
      return null;
    }

    const hopsByThread = yield* Ref.get(failoverHopsRef);
    const recentHops = (hopsByThread.get(input.threadId) ?? []).filter(
      (hop) => nowMs - hop.atMs < FAILOVER_WINDOW_MS,
    );
    if (recentHops.length >= MAX_FAILOVER_HOPS_PER_WINDOW) {
      yield* FeatureMetrics.count(FeatureMetrics.providerPoolActions, {
        action: "failover",
        provider: providerMetricKind(pool.driver),
        outcome: "blocked_guard",
      });
      return null;
    }

    // Never ping-pong back to an instance (or egress zone) that already failed in this window.
    const excludedInstances = new Set<ProviderInstanceId>([input.currentSelection.instanceId]);
    const failedZones = new Set<string>();
    for (const hop of recentHops) {
      excludedInstances.add(hop.fromInstanceId);
      if (hop.fromZone) failedZones.add(hop.fromZone);
    }

    const currentProvider = providers.find(
      (provider) => provider.instanceId === input.currentSelection.instanceId,
    );
    const currentZone = currentProvider?.managedPool?.egressZone;
    const reservations = yield* Ref.get(reservationsRef);
    const activeRuns = mergedActiveRuns(input.activeRunsByInstance, reservations, nowMs);

    const ranked = rankPoolMembers({
      pool,
      model: input.currentSelection.model,
      nowMs,
      activeRunsByInstance: activeRuns,
      currentInstanceId: input.currentSelection.instanceId,
      preferredEgressZone: currentZone,
      purpose: "failover",
      excludedInstanceIds: excludedInstances,
    }).filter((candidate) => {
      const candidateZone = candidate.member.provider.managedPool?.egressZone;
      if (candidateZone && candidateZone !== currentZone && failedZones.has(candidateZone)) {
        return false;
      }
      return true;
    });

    const best = ranked[0];
    if (best === undefined) {
      yield* FeatureMetrics.count(FeatureMetrics.providerPoolActions, {
        action: "failover",
        provider: providerMetricKind(pool.driver),
        outcome: "exhausted",
      });
      return null;
    }

    yield* FeatureMetrics.count(FeatureMetrics.providerPoolActions, {
      action: "failover",
      provider: providerMetricKind(pool.driver),
      outcome: "ok",
    });

    return {
      targetInstanceId: best.member.instanceId,
      targetModelSelection: {
        ...input.currentSelection,
        instanceId: best.member.instanceId,
      },
      poolId: pool.poolId,
      ...(currentZone ? { fromZone: currentZone } : {}),
      ...(best.member.provider.managedPool?.egressZone
        ? { toZone: best.member.provider.managedPool.egressZone }
        : {}),
    };
  });

  const recordFailoverHop: ProviderPoolRouterShape["recordFailoverHop"] = Effect.fn(
    "ProviderPoolRouter.recordFailoverHop",
  )(function* (input) {
    const nowMs = yield* Clock.currentTimeMillis;
    yield* Ref.update(failoverHopsRef, (current) => {
      const next = new Map(current);
      const existing = (next.get(input.threadId) ?? []).filter(
        (hop) => nowMs - hop.atMs < FAILOVER_WINDOW_MS,
      );
      next.set(input.threadId, [
        ...existing,
        {
          atMs: nowMs,
          fromInstanceId: input.fromInstanceId,
          toInstanceId: input.toInstanceId,
          ...(input.fromZone ? { fromZone: input.fromZone } : {}),
          ...(input.toZone ? { toZone: input.toZone } : {}),
        },
      ]);
      return next;
    });
  });

  const earliestResetForPool: ProviderPoolRouterShape["earliestResetForPool"] = Effect.fn(
    "ProviderPoolRouter.earliestResetForPool",
  )(function* (input) {
    const nowMs = yield* Clock.currentTimeMillis;
    const { pools } = yield* loadPools(input.projectId);
    const pool =
      (input.accountRouting
        ? pools.find((entry) => entry.poolId === input.accountRouting?.poolId)
        : undefined) ?? findPoolForInstance(pools, input.currentInstanceId);
    if (pool === undefined) return null;
    const earliest = earliestPoolResetAt({
      pool,
      nowMs,
      ...(input.model === undefined ? {} : { model: input.model }),
    });
    if (earliest === null) return null;
    return {
      poolId: pool.poolId,
      resetsAt: earliest.resetsAt,
      instanceId: earliest.instanceId,
    };
  });

  const syncManagedClaudePools: ProviderPoolRouterShape["syncManagedClaudePools"] = Effect.fn(
    "ProviderPoolRouter.syncManagedClaudePools",
  )(function* () {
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

    const existingInstances = settings.providerInstances;
    const takenIds = new Set<string>(Object.keys(existingInstances));
    const usedColors = new Set<string>();
    for (const instance of Object.values(existingInstances)) {
      if (instance.driver === "claudeAgent" && instance.accentColor) {
        usedColors.add(instance.accentColor.toLowerCase());
      }
    }

    const syncedPools: Array<ProviderSyncedManagedClaudePool> = [];
    const syncedMemberIds: Array<ProviderInstanceId> = [];

    for (const pool of status.pools) {
      const normalizedPool = pool.name.trim().toLowerCase();
      // Find any existing Claude instance already configured for this pool.
      let matchedId: ProviderInstanceId | undefined;
      for (const [rawId, config] of Object.entries(existingInstances)) {
        if (config.driver !== "claudeAgent") continue;
        const configuredPool = configuredSccPoolOf(config);
        if (configuredPool?.toLowerCase() === normalizedPool) {
          matchedId = ProviderInstanceId.make(rawId);
          break;
        }
      }

      if (matchedId === undefined && pool.isDefault === true) {
        matchedId = defaultClaudeId;
      }

      let created = false;
      let updated = false;
      let finalDisplayName: typeof TrimmedNonEmptyString.Type;

      if (matchedId !== undefined) {
        const current = existingInstances[matchedId];
        const currentPool = configuredSccPoolOf(current);
        finalDisplayName =
          current?.displayName ?? defaultManagedPoolDisplayName(pool.name, pool.countryCode);
        if (current === undefined || currentPool !== pool.name) {
          const nextInstance: ProviderInstanceConfig = {
            driver: ProviderDriverKind.make("claudeAgent"),
            ...(current?.displayName
              ? { displayName: current.displayName }
              : matchedId === defaultClaudeId
                ? {}
                : { displayName: finalDisplayName }),
            ...(current?.accentColor ? { accentColor: current.accentColor } : {}),
            environment: withSccPoolEnvironment(current?.environment, pool.name),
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
          updated = true;
        }
      } else {
        matchedId = slugifyPoolInstanceId(pool.name, takenIds);
        takenIds.add(matchedId);
        finalDisplayName = defaultManagedPoolDisplayName(pool.name, pool.countryCode);
        const accentColor = pickUnusedAccentColor(usedColors);
        usedColors.add(accentColor.toLowerCase());
        const inheritedConfig = binaryPath !== "claude" ? { binaryPath } : undefined;
        const nextInstance: ProviderInstanceConfig = {
          driver: ProviderDriverKind.make("claudeAgent"),
          displayName: finalDisplayName,
          accentColor,
          environment: withSccPoolEnvironment(undefined, pool.name),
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
        created = true;
      }

      syncedMemberIds.push(matchedId);
      syncedPools.push({
        pool: TrimmedNonEmptyString.make(pool.name),
        instanceId: matchedId,
        displayName: finalDisplayName,
        ...(pool.egressZone.trim().length > 0
          ? { egressZone: TrimmedNonEmptyString.make(pool.egressZone) }
          : {}),
        ...(pool.countryCode && pool.countryCode.trim().length > 0
          ? { countryCode: TrimmedNonEmptyString.make(pool.countryCode) }
          : {}),
        ...(pool.kind === undefined ? {} : { kind: pool.kind }),
        ...(pool.activeAccounts === undefined ? {} : { activeAccounts: pool.activeAccounts }),
        created,
        updated,
      });
    }

    // Upsert `claude-managed` pool config preserving user's existing mode/autoFailover/order.
    const existingPool = settings.providerPools[IMPLICIT_CLAUDE_MANAGED_POOL_ID];
    const existingMembersById = new Map<ProviderInstanceId, ProviderPoolMemberConfig>(
      (existingPool?.members ?? []).map((member) => [member.instanceId, member]),
    );
    const nextMembers: Array<ProviderPoolMemberConfig> = [];
    const includedIds = new Set<ProviderInstanceId>();
    // Preserve existing member order first (for any still-valid member).
    for (const member of existingPool?.members ?? []) {
      const stillValid =
        syncedMemberIds.includes(member.instanceId) ||
        Object.hasOwn(existingInstances, member.instanceId);
      if (stillValid && !includedIds.has(member.instanceId)) {
        nextMembers.push(member);
        includedIds.add(member.instanceId);
      }
    }
    // Append newly discovered pool instances in server order.
    for (const instanceId of syncedMemberIds) {
      if (includedIds.has(instanceId)) continue;
      nextMembers.push(
        existingMembersById.get(instanceId) ?? {
          instanceId,
          role: "primary",
        },
      );
      includedIds.add(instanceId);
    }

    const nextPoolConfig: ProviderPoolConfig = {
      driver: ProviderDriverKind.make("claudeAgent"),
      label: existingPool?.label ?? TrimmedNonEmptyString.make("Claude Managed"),
      mode: existingPool?.mode ?? "priority_drain",
      autoFailover: existingPool?.autoFailover ?? false,
      ...(existingPool?.softReservePercent === undefined
        ? {}
        : { softReservePercent: existingPool.softReservePercent }),
      preferSameEgressZone: existingPool?.preferSameEgressZone ?? true,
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

    yield* FeatureMetrics.count(FeatureMetrics.providerPoolActions, {
      action: "sync_managed_pools",
      provider: "claudeAgent",
      outcome: "ok",
    });

    return {
      managed: true,
      ...(status.serverUrl && status.serverUrl.trim().length > 0
        ? { serverUrl: TrimmedNonEmptyString.make(status.serverUrl) }
        : {}),
      ...(status.launcherVersion && status.launcherVersion.trim().length > 0
        ? { launcherVersion: TrimmedNonEmptyString.make(status.launcherVersion) }
        : {}),
      poolId: IMPLICIT_CLAUDE_MANAGED_POOL_ID,
      pools: syncedPools,
    } satisfies ProviderSyncManagedClaudePoolsResult;
  });

  return {
    listEffectivePools,
    selectForNewThread,
    selectForDelegation,
    releaseReservation,
    selectFailoverTarget,
    recordFailoverHop,
    earliestResetForPool,
    syncManagedClaudePools,
  } satisfies ProviderPoolRouterShape;
});

export const layer = Layer.effect(ProviderPoolRouter, makeProviderPoolRouter);
