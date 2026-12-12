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
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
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
  readonly reservationId: string;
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
    readonly allowedInstanceIds?: ReadonlySet<ProviderInstanceId> | undefined;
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
  const syncMutex = yield* Semaphore.make(1);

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
    if (input.accountRouting?.mode === "pinned") {
      return {
        modelSelection: input.modelSelection,
        accountRouting: input.accountRouting,
        switched: false,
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

    const isAuto = input.accountRouting?.mode === "auto";
    if (pool === undefined) {
      return {
        modelSelection: input.modelSelection,
        ...(input.accountRouting ? { accountRouting: input.accountRouting } : {}),
        switched: false,
      };
    }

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
    const excludedInstances =
      input.allowedInstanceIds === undefined
        ? undefined
        : new Set(
            pool.members
              .map((member) => member.instanceId)
              .filter((id) => !input.allowedInstanceIds!.has(id)),
          );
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
        ...(excludedInstances === undefined ? {} : { excludedInstanceIds: excludedInstances }),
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

    // Never ping-pong back to an instance, underlying login identity, or egress zone that
    // already failed in this window.
    const excludedInstances = new Set<ProviderInstanceId>([input.currentSelection.instanceId]);
    const excludedIdentityKeys = new Set<string>();
    const failedZones = new Set<string>();
    if (currentProvider !== undefined) {
      excludedIdentityKeys.add(providerAccountIdentityKey(currentProvider));
    }
    const providerById = new Map(providers.map((provider) => [provider.instanceId, provider]));
    for (const hop of recentHops) {
      excludedInstances.add(hop.fromInstanceId);
      const failedProvider = providerById.get(hop.fromInstanceId);
      if (failedProvider !== undefined) {
        excludedIdentityKeys.add(providerAccountIdentityKey(failedProvider));
      }
      if (hop.fromZone) failedZones.add(hop.fromZone);
    }

    const currentZone = currentProvider?.managedPool?.egressZone;
    const seq = yield* Ref.updateAndGet(reservationSeqRef, (n) => n + 1);
    const reservationId = `pool-failover-res:${nowMs}:${seq}`;

    // Atomically pick + reserve a slot so multiple threads failing simultaneously spread across
    // eligible targets instead of piling onto one account past maxConcurrentRuns.
    const chosen = yield* Ref.modify(reservationsRef, (current) => {
      const cleaned = new Map<string, ActiveReservation>();
      for (const [id, entry] of current) {
        if (entry.expiresAtMs > nowMs) cleaned.set(id, entry);
      }
      const activeRuns = mergedActiveRuns(input.activeRunsByInstance, cleaned, nowMs);
      const ranked = rankPoolMembers({
        pool,
        model: input.currentSelection.model,
        nowMs,
        activeRunsByInstance: activeRuns,
        currentInstanceId: input.currentSelection.instanceId,
        preferredEgressZone: currentZone,
        purpose: "failover",
        excludedInstanceIds: excludedInstances,
        excludedIdentityKeys,
      }).filter((candidate) => {
        const candidateZone = candidate.member.provider.managedPool?.egressZone;
        if (candidateZone && candidateZone !== currentZone && failedZones.has(candidateZone)) {
          return false;
        }
        return true;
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
      return [best, cleaned] as const;
    });

    if (chosen === null) {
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
      targetInstanceId: chosen.member.instanceId,
      targetModelSelection: {
        ...input.currentSelection,
        instanceId: chosen.member.instanceId,
      },
      poolId: pool.poolId,
      reservationId,
      ...(currentZone ? { fromZone: currentZone } : {}),
      ...(chosen.member.provider.managedPool?.egressZone
        ? { toZone: chosen.member.provider.managedPool.egressZone }
        : {}),
    };
  });

  const recordFailoverHop: ProviderPoolRouterShape["recordFailoverHop"] = Effect.fn(
    "ProviderPoolRouter.recordFailoverHop",
  )(function* (input) {
    const nowMs = yield* Clock.currentTimeMillis;
    yield* Ref.update(failoverHopsRef, (current) => {
      const next = new Map<ThreadId, ReadonlyArray<FailoverHopRecord>>();
      for (const [tid, hops] of current) {
        const recent = hops.filter((hop) => nowMs - hop.atMs < FAILOVER_WINDOW_MS);
        if (recent.length > 0) next.set(tid, recent);
      }
      const existing = next.get(input.threadId) ?? [];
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
        // 1. Prefer an unclaimed Claude instance already configured for this exact pool.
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

        // 2. For the server's default pool, only claim default `claudeAgent` if it has no explicit
        //    SCC_POOL yet (never overwrite a user's explicit pool assignment on `claudeAgent`).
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

        // 3. On a ProfileSync peer where `SCC_POOL` is awaiting approval, reuse the unclaimed
        //    canonical `claude-<slug>` instance if it has no `SCC_POOL` configured yet.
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
          Object.hasOwn(instancesById, member.instanceId);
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
