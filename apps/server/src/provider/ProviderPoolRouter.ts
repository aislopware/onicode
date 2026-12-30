import {
  type ProjectId,
  type ThreadId,
  TrimmedNonEmptyString,
} from "@onicode/contracts/baseSchemas";
import type { ModelSelection } from "@onicode/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@onicode/contracts/providerInstance";
import type {
  ProviderPoolDecisionReason,
  ProviderPoolHealthMarkSummary,
  ProviderPoolId,
  ProviderPoolMutationInput,
  ProviderPoolMutationResult,
  ProviderSyncManagedClaudePoolsResult,
  ThreadAccountRouting,
} from "@onicode/contracts/providerPool";
import type {
  ProviderConsumeResetCreditOutcome,
  ServerProviderUsageWindow,
} from "@onicode/contracts/providerUsageLimits";
import type { ServerProvider } from "@onicode/contracts/server";
import {
  isUnconfiguredDefaultInstanceEnabled,
  resolveProjectProviderInstanceEnabled,
} from "@onicode/contracts/settings";
import * as ProviderHost from "@onicode/provider-core/server/ProviderHost";
import { usageObservations } from "@onicode/provider-core/server/usageLimits";
import * as HostProcess from "@onicode/shared/HostProcess";
import {
  DEFAULT_ANTIGRAVITY_CACHE_IDLE_MS,
  IMPLICIT_CLAUDE_MANAGED_POOL_ID,
  type PoolSelectionPurpose,
  type RankedPoolCandidate,
  type ResolvedProviderPool,
  applyProviderPoolMutation,
  decideThreadAccount,
  earliestPoolResetAt,
  findPoolForInstance,
  poolMemberBlock,
  poolMeterScopeForModel,
  poolMemberForThread,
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

import { increment, poolAccountClosuresTotal } from "../observability/Metrics.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as PoolHealthTrackerModule from "./PoolHealthTracker.ts";
import {
  type AccountFailureKind,
  PoolHealthTracker,
  type PoolHealthTrackerShape,
} from "./PoolHealthTracker.ts";
import { ProviderRegistry } from "./ProviderRegistry.ts";
import {
  MANAGED_STATUS_CACHE_FILENAME,
  detectManagedClaudeBinary,
  readClaudeManagedStatus,
} from "./Drivers/ClaudeManaged.ts";
import { managedClaudeBinaryPath, planManagedClaudeSync } from "./managedClaudePoolSync.ts";

// Covers the gap between picking an account and storing its run, which counts from there.
const RESERVATION_TTL_MS = 30_000;

interface ActiveReservation {
  readonly id: string;
  readonly instanceId: ProviderInstanceId;
  readonly expiresAtMs: number;
}

export interface NewThreadPoolSelection {
  readonly modelSelection: ModelSelection;
  readonly accountRouting?: ThreadAccountRouting | undefined;
  readonly switched: boolean;
  readonly reasonCode: ProviderPoolDecisionReason;
  readonly reservationId?: string | undefined;
}

export interface NextTurnPoolSelection extends NewThreadPoolSelection {
  readonly suggestSnapBackBanner: boolean;
  /** The thread's account can no longer run, so staying was not an option. */
  readonly forced: boolean;
}

export interface DelegationPoolSelection {
  readonly instanceId: ProviderInstanceId;
  readonly poolId: ProviderPoolId;
  readonly accountRouting: ThreadAccountRouting;
  readonly reasonCode: ProviderPoolDecisionReason;
  readonly reservationId: string;
}

export interface UtilityPoolSelection {
  readonly modelSelection: ModelSelection;
  readonly poolId: ProviderPoolId;
  readonly switched: boolean;
  readonly reasonCode: ProviderPoolDecisionReason;
}

export interface FailoverTargetSelection {
  readonly targetInstanceId: ProviderInstanceId;
  readonly targetModelSelection: ModelSelection;
  readonly poolId: ProviderPoolId;
  readonly reservationId: string;
  readonly sameAccountResume: boolean;
  /** The target can open the thread's own provider session, so nothing has to be summarized. */
  readonly continuesNatively: boolean;
  readonly currentName: string;
  readonly targetName: string;
}

export interface PoolResetSummary {
  readonly poolId: ProviderPoolId;
  readonly resetsAt: string;
  readonly instanceId: ProviderInstanceId;
}

export interface AccountReadiness {
  readonly ready: boolean;
  /** When the account is expected back, if a mark or a spent window says so. */
  readonly readyAtMs: number | null;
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
    readonly activeRunsByInstance?: ReadonlyMap<ProviderInstanceId, number> | undefined;
    /** False when creating an empty draft without an initial turn, which takes no slot. */
    readonly willRunImmediately?: boolean | undefined;
  }) => Effect.Effect<NewThreadPoolSelection>;

  /** The account an Auto thread's next turn runs on. */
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
    /** When this thread last changed account. */
    readonly lastSwitchAtMs?: number | null | undefined;
    /** Provider instance IDs that already hold a native provider thread in this conversation. */
    readonly nativeThreadInstanceIds?: ReadonlySet<ProviderInstanceId> | undefined;
    /** Whether a handoff to a new session would carry the whole conversation. */
    readonly handoffKeepsContext?: boolean | undefined;
    /** Its session still runs agents or commands, which only a forced move may end. */
    readonly mustKeepSession?: boolean | undefined;
  }) => Effect.Effect<NextTurnPoolSelection>;

  readonly selectForDelegation: (input: {
    readonly driver?: ProviderDriverKind | undefined;
    readonly poolId?: ProviderPoolId | undefined;
    readonly preferredInstanceId?: ProviderInstanceId | undefined;
    readonly model?: string | undefined;
    readonly projectId?: ProjectId | null | undefined;
    readonly accountRouting?: ThreadAccountRouting | null | undefined;
    readonly activeRunsByInstance?: ReadonlyMap<ProviderInstanceId, number> | undefined;
    readonly allowedInstanceIds?: ReadonlySet<ProviderInstanceId> | undefined;
  }) => Effect.Effect<DelegationPoolSelection | null>;

  /** Routes text generation (titles, commits, review guides). */
  readonly selectForUtility: (input: {
    readonly modelSelection: ModelSelection;
    readonly projectId?: ProjectId | null | undefined;
    readonly activeRunsByInstance?: ReadonlyMap<ProviderInstanceId, number> | undefined;
  }) => Effect.Effect<UtilityPoolSelection | null>;

  /** Drops a reservation: its run is stored and counted from there, or it never started. */
  readonly releaseReservation: (reservationId: string) => Effect.Effect<void>;

  /**
   * The account an Auto thread continues on after `failedInstanceId` failed. Marks and usage decide
   * who can run, so the failed account is offered again once it recovers.
   */
  readonly selectFailoverTarget: (input: {
    readonly currentSelection: ModelSelection;
    readonly accountRouting?: ThreadAccountRouting | null | undefined;
    readonly projectId?: ProjectId | null | undefined;
    /** Offer only other accounts: this one failed in a way that leaves no mark. */
    readonly excludeCurrent?: boolean | undefined;
    readonly activeRunsByInstance?: ReadonlyMap<ProviderInstanceId, number> | undefined;
  }) => Effect.Effect<FailoverTargetSelection | null>;

  /** Whether a thread's account is the pool's choice or the user's. */
  readonly routeFor: (input: {
    readonly instanceId: ProviderInstanceId;
    readonly accountRouting?: ThreadAccountRouting | null | undefined;
    readonly projectId?: ProjectId | null | undefined;
  }) => Effect.Effect<
    { readonly mode: "pinned" } | { readonly mode: "auto"; readonly autoFailover: boolean }
  >;

  /** Whether one account can run a model now, inside a pool or not. */
  readonly accountReadiness: (input: {
    readonly instanceId: ProviderInstanceId;
    readonly model?: string | undefined;
  }) => Effect.Effect<AccountReadiness>;

  /** Marks the account a run failed on. Returns whether that run found or left it closed. */
  readonly recordFailure: (input: {
    readonly instanceId: ProviderInstanceId;
    readonly model?: string | undefined;
    readonly kind: AccountFailureKind;
    readonly failedAtMs: number;
    readonly resetAtMs?: number | null | undefined;
  }) => Effect.Effect<boolean>;

  /** A completed run proves its account works. */
  readonly recordSuccess: (input: {
    readonly instanceId: ProviderInstanceId;
    readonly model?: string | undefined;
    readonly runStartedAtMs: number;
  }) => Effect.Effect<void>;

  readonly recordUsageObservation: (provider: ServerProvider) => Effect.Effect<void>;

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

/** A manual pool moves only the threads that were set to Auto in that very pool. */
function leavesAccountToPeople(
  pool: ResolvedProviderPool,
  accountRouting: ThreadAccountRouting | null | undefined,
): boolean {
  return (
    pool.mode === "manual" &&
    !(accountRouting?.mode === "auto" && accountRouting.poolId === pool.poolId)
  );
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
  const reservationSeqRef = yield* Ref.make(0);
  const syncMutex = yield* Semaphore.make(1);
  const routerScope = yield* Effect.scope;

  const kickRecovery = () =>
    Option.isSome(schedulerOption)
      ? (schedulerOption.value.kick?.("usage-limit-recovery") ?? Effect.void).pipe(Effect.ignore)
      : Effect.void;

  const loadPools = Effect.fnUntraced(function* (
    projectId?: ProjectId | null,
    keptFor?: ThreadAccountRouting | null,
  ) {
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
        keptFor,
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

  /** Picks with the live run counts and reserves the picked account in one step. */
  const reserveSlot = Effect.fnUntraced(function* <
    T extends { readonly instanceId: ProviderInstanceId | null },
  >(
    prefix: string,
    pick: (activeRuns: ReadonlyMap<ProviderInstanceId, number>) => T,
    externalActiveRuns?: ReadonlyMap<ProviderInstanceId, number>,
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    const seq = yield* Ref.updateAndGet(reservationSeqRef, (n) => n + 1);
    const reservationId = `${prefix}:${nowMs}:${seq}`;
    const chosen = yield* Ref.modify(reservationsRef, (current) => {
      const live = new Map<string, ActiveReservation>();
      for (const [id, entry] of current) {
        if (entry.expiresAtMs > nowMs) live.set(id, entry);
      }
      const selected = pick(mergedActiveRuns(externalActiveRuns, live, nowMs));
      if (selected.instanceId !== null) {
        live.set(reservationId, {
          id: reservationId,
          instanceId: selected.instanceId,
          expiresAtMs: nowMs + RESERVATION_TTL_MS,
        });
      }
      return [selected, live] as const;
    });
    return { chosen, reservationId };
  });

  /**
   * The pool that routes a thread: the one its account belongs to, or, once the account left every
   * pool, the one the thread was routed by. A user who moves an account takes its threads along.
   */
  const poolForThread = (
    pools: ReadonlyArray<ResolvedProviderPool>,
    providers: ReadonlyArray<ServerProvider>,
    instanceId: ProviderInstanceId,
    accountRouting: ThreadAccountRouting | null | undefined,
  ): ResolvedProviderPool | undefined => {
    const own = findPoolForInstance(pools, instanceId);
    if (own !== undefined || accountRouting == null) return own;
    const provider = providers.find((entry) => entry.instanceId === instanceId);
    return pools.find(
      (entry) =>
        entry.poolId === accountRouting.poolId &&
        (provider === undefined || entry.driver === provider.driver),
    );
  };

  const autoRouting = (pool: ResolvedProviderPool): ThreadAccountRouting => ({
    mode: "auto",
    poolId: pool.poolId,
  });

  const healthFor = (
    pool: ResolvedProviderPool,
    provider: ServerProvider | undefined,
    model: string | undefined,
    nowMs: number,
  ) =>
    healthTracker.getHealthView({
      scope: poolMeterScopeForModel(pool.driver, provider, model),
      nowMs,
    });

  const releaseReservation: ProviderPoolRouterShape["releaseReservation"] = (reservationId) =>
    Ref.update(reservationsRef, (current) => {
      if (!current.has(reservationId)) return current;
      const next = new Map(current);
      next.delete(reservationId);
      return next;
    });

  /** Reserves the best account of a pool, or returns `null` when none can run. */
  const reserveBest = Effect.fnUntraced(function* (input: {
    readonly prefix: string;
    readonly pool: ResolvedProviderPool;
    readonly model: string | undefined;
    readonly currentProvider: ServerProvider | undefined;
    readonly currentInstanceId: ProviderInstanceId | undefined;
    readonly purpose: PoolSelectionPurpose;
    readonly excludedInstanceIds?: ReadonlySet<ProviderInstanceId> | undefined;
    readonly activeRunsByInstance: ReadonlyMap<ProviderInstanceId, number> | undefined;
  }) {
    const nowMs = yield* Clock.currentTimeMillis;
    const healthByIdentity = yield* healthFor(
      input.pool,
      input.currentProvider,
      input.model,
      nowMs,
    );
    const { chosen, reservationId } = yield* reserveSlot(
      input.prefix,
      (activeRuns): { instanceId: ProviderInstanceId | null; candidate?: RankedPoolCandidate } => {
        const candidate = rankPoolMembers({
          pool: input.pool,
          model: input.model,
          nowMs,
          activeRunsByInstance: activeRuns,
          currentInstanceId: input.currentInstanceId,
          preferredEgressZone: input.currentProvider?.managedPool?.egressZone,
          purpose: input.purpose,
          excludedInstanceIds: input.excludedInstanceIds,
          healthByIdentity,
        })[0];
        return candidate === undefined
          ? { instanceId: null }
          : { instanceId: candidate.member.instanceId, candidate };
      },
      input.activeRunsByInstance,
    );
    return chosen.candidate === undefined ? null : { candidate: chosen.candidate, reservationId };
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
    return result;
  });

  const selectForNewThread: ProviderPoolRouterShape["selectForNewThread"] = Effect.fn(
    "ProviderPoolRouter.selectForNewThread",
  )(function* (input) {
    const { modelSelection, accountRouting } = input;
    const keep = (
      reasonCode: ProviderPoolDecisionReason,
      routing: ThreadAccountRouting | null | undefined,
    ): NewThreadPoolSelection => ({
      modelSelection,
      ...(routing == null ? {} : { accountRouting: routing }),
      switched: false,
      reasonCode,
    });
    if (accountRouting?.mode === "pinned") return keep("pinned", accountRouting);
    const { pools, providers } = yield* loadPools(input.projectId, accountRouting);
    const pool = poolForThread(pools, providers, modelSelection.instanceId, accountRouting);
    if (pool === undefined || leavesAccountToPeople(pool, accountRouting)) {
      return keep("pinned", accountRouting);
    }
    const currentProvider = providers.find(
      (provider) => provider.instanceId === modelSelection.instanceId,
    );
    const picked = yield* reserveBest({
      prefix: "pool-new",
      pool,
      model: modelSelection.model,
      currentProvider,
      currentInstanceId: modelSelection.instanceId,
      purpose: "new_thread",
      activeRunsByInstance: input.activeRunsByInstance,
    });
    if (picked === null) return keep("exhausted", autoRouting(pool));
    const { candidate, reservationId } = picked;
    if (input.willRunImmediately === false) yield* releaseReservation(reservationId);
    const switched = candidate.member.instanceId !== modelSelection.instanceId;
    return {
      modelSelection: switched
        ? revalidateSelectionForTarget(modelSelection, candidate.member.provider)
        : modelSelection,
      accountRouting: autoRouting(pool),
      switched,
      reasonCode: candidate.reasonCode,
      ...(input.willRunImmediately === false ? {} : { reservationId }),
    };
  });

  const selectForNextTurn: ProviderPoolRouterShape["selectForNextTurn"] = Effect.fn(
    "ProviderPoolRouter.selectForNextTurn",
  )(function* (input) {
    const { modelSelection, accountRouting } = input;
    const stay = (
      reasonCode: ProviderPoolDecisionReason,
      routing: ThreadAccountRouting | null | undefined,
      suggestSnapBackBanner = false,
    ): NextTurnPoolSelection => ({
      modelSelection,
      ...(routing == null ? {} : { accountRouting: routing }),
      switched: false,
      reasonCode,
      suggestSnapBackBanner,
      forced: false,
    });
    if (accountRouting?.mode === "pinned") return stay("pinned", accountRouting);
    const nowMs = yield* Clock.currentTimeMillis;
    const { settings, pools, providers } = yield* loadPools(input.projectId, accountRouting);
    const currentProvider = providers.find(
      (provider) => provider.instanceId === modelSelection.instanceId,
    );
    const pool = poolForThread(pools, providers, modelSelection.instanceId, accountRouting);
    if (pool === undefined || leavesAccountToPeople(pool, accountRouting)) {
      return stay("pinned", accountRouting);
    }
    // An account that has not been read yet, as right after a start, proves nothing. One that is no
    // longer set up is gone.
    if (
      currentProvider === undefined &&
      (settings === undefined ||
        Object.hasOwn(settings.providerInstances, modelSelection.instanceId) ||
        isUnconfiguredDefaultInstanceEnabled(modelSelection.instanceId))
    ) {
      return stay("warm_cache_kept", autoRouting(pool));
    }

    const healthByIdentity = yield* healthFor(pool, currentProvider, modelSelection.model, nowMs);
    const currentMember =
      currentProvider &&
      poolMemberForThread(
        pool,
        currentProvider,
        settings === undefined ||
          input.projectId == null ||
          resolveProjectProviderInstanceEnabled(
            settings,
            input.projectId,
            modelSelection.instanceId,
          ),
      );
    const currentBlock =
      currentMember === undefined
        ? "removed"
        : poolMemberBlock({
            member: currentMember,
            driver: pool.driver,
            model: modelSelection.model,
            nowMs,
            healthByIdentity,
          });
    // Claude reports when its prompt cache expires; other providers get a fixed idle window.
    const promptCacheWarm =
      input.promptCacheExpiresAtMs != null && Number.isFinite(input.promptCacheExpiresAtMs)
        ? nowMs < input.promptCacheExpiresAtMs
        : input.lastTurnCompletedAtMs != null && Number.isFinite(input.lastTurnCompletedAtMs)
          ? nowMs - input.lastTurnCompletedAtMs < DEFAULT_ANTIGRAVITY_CACHE_IDLE_MS
          : false;
    const continuesNatively = (instanceId: ProviderInstanceId) => {
      if (input.nativeThreadInstanceIds?.has(instanceId) === true) return true;
      const groupKey = currentProvider?.continuation?.groupKey;
      return (
        groupKey !== undefined &&
        providers.find((provider) => provider.instanceId === instanceId)?.continuation?.groupKey ===
          groupKey
      );
    };

    const settled = yield* reserveSlot(
      "pool-next",
      (activeRuns) => {
        const decision = decideThreadAccount({
          pool,
          ranked: rankPoolMembers({
            pool,
            model: modelSelection.model,
            nowMs,
            activeRunsByInstance: activeRuns,
            currentInstanceId: modelSelection.instanceId,
            preferredEgressZone: currentProvider?.managedPool?.egressZone,
            purpose: "next_turn",
            healthByIdentity,
          }),
          currentInstanceId: modelSelection.instanceId,
          currentBlock,
          nowMs,
          lastSwitchAtMs: input.lastSwitchAtMs,
          promptCacheWarm,
          continuesNatively,
          handoffKeepsContext: input.handoffKeepsContext ?? true,
          mustKeepSession: input.mustKeepSession ?? false,
        });
        return {
          instanceId: decision.move ? decision.candidate.member.instanceId : null,
          decision,
        };
      },
      input.activeRunsByInstance,
    );
    const { decision } = settled.chosen;
    if (!decision.move) {
      return stay(decision.reasonCode, autoRouting(pool), decision.suggestBanner);
    }
    yield* Effect.logInfo("provider-pool.thread-moved", {
      threadId: input.threadId,
      fromInstanceId: modelSelection.instanceId,
      toInstanceId: decision.candidate.member.instanceId,
      forced: decision.forced,
      currentBlock,
      reason: decision.reasonCode,
    });
    return {
      modelSelection: revalidateSelectionForTarget(
        modelSelection,
        decision.candidate.member.provider,
      ),
      accountRouting: autoRouting(pool),
      switched: true,
      reasonCode: decision.reasonCode,
      suggestSnapBackBanner: false,
      forced: decision.forced,
      reservationId: settled.reservationId,
    };
  });

  const selectForDelegation: ProviderPoolRouterShape["selectForDelegation"] = Effect.fn(
    "ProviderPoolRouter.selectForDelegation",
  )(function* (input) {
    if (input.accountRouting?.mode === "pinned") return null;
    const { pools, providers } = yield* loadPools(input.projectId, input.accountRouting);
    const driver =
      input.driver ??
      providers.find((provider) => provider.instanceId === input.preferredInstanceId)?.driver;
    const candidates = pools.filter((entry) => driver === undefined || entry.driver === driver);
    const pool =
      input.poolId !== undefined
        ? candidates.find((entry) => entry.poolId === input.poolId)
        : ((input.preferredInstanceId === undefined
            ? undefined
            : findPoolForInstance(candidates, input.preferredInstanceId)) ??
          candidates.find((entry) => entry.poolId === input.accountRouting?.poolId) ??
          (driver === undefined ? undefined : candidates[0]));
    if (
      pool === undefined ||
      pool.members.length === 0 ||
      (input.poolId === undefined && pool.members.length < 2) ||
      leavesAccountToPeople(pool, input.accountRouting)
    ) {
      return null;
    }
    const { allowedInstanceIds } = input;
    const picked = yield* reserveBest({
      prefix: "pool-del",
      pool,
      model: input.model,
      currentProvider: providers.find(
        (provider) => provider.instanceId === input.preferredInstanceId,
      ),
      currentInstanceId: input.preferredInstanceId,
      purpose: "delegate",
      excludedInstanceIds:
        allowedInstanceIds === undefined
          ? undefined
          : new Set(
              pool.members
                .map((member) => member.instanceId)
                .filter((instanceId) => !allowedInstanceIds.has(instanceId)),
            ),
      activeRunsByInstance: input.activeRunsByInstance,
    });
    if (picked === null) return null;
    return {
      instanceId: picked.candidate.member.instanceId,
      poolId: pool.poolId,
      accountRouting: autoRouting(pool),
      reasonCode: picked.candidate.reasonCode,
      reservationId: picked.reservationId,
    };
  });

  const selectForUtility: ProviderPoolRouterShape["selectForUtility"] = Effect.fn(
    "ProviderPoolRouter.selectForUtility",
  )(function* ({ modelSelection, projectId, activeRunsByInstance }) {
    const nowMs = yield* Clock.currentTimeMillis;
    const { pools, providers } = yield* loadPools(projectId);
    const pool = findPoolForInstance(pools, modelSelection.instanceId);
    if (pool === undefined || pool.mode === "manual") return null;
    const currentProvider = providers.find(
      (provider) => provider.instanceId === modelSelection.instanceId,
    );
    const best = rankPoolMembers({
      pool,
      model: modelSelection.model,
      nowMs,
      activeRunsByInstance: mergedActiveRuns(
        activeRunsByInstance,
        yield* Ref.get(reservationsRef),
        nowMs,
      ),
      currentInstanceId: modelSelection.instanceId,
      preferredEgressZone: currentProvider?.managedPool?.egressZone,
      purpose: "utility",
      healthByIdentity: yield* healthFor(pool, currentProvider, modelSelection.model, nowMs),
    })[0];
    if (best === undefined) return null;
    const switched = best.member.instanceId !== modelSelection.instanceId;
    return {
      modelSelection: switched
        ? revalidateSelectionForTarget(modelSelection, best.member.provider)
        : modelSelection,
      poolId: pool.poolId,
      switched,
      reasonCode: best.reasonCode,
    };
  });

  const routeFor: ProviderPoolRouterShape["routeFor"] = Effect.fn("ProviderPoolRouter.routeFor")(
    function* ({ instanceId, accountRouting, projectId }) {
      if (accountRouting?.mode === "pinned") return { mode: "pinned" };
      const { pools, providers } = yield* loadPools(projectId, accountRouting);
      const pool = poolForThread(pools, providers, instanceId, accountRouting);
      return pool === undefined || leavesAccountToPeople(pool, accountRouting)
        ? { mode: "pinned" }
        : { mode: "auto", autoFailover: pool.autoFailover };
    },
  );

  const selectFailoverTarget: ProviderPoolRouterShape["selectFailoverTarget"] = Effect.fn(
    "ProviderPoolRouter.selectFailoverTarget",
  )(function* (input) {
    const { currentSelection, accountRouting } = input;
    if (accountRouting?.mode === "pinned") return null;
    const { pools, providers } = yield* loadPools(input.projectId, accountRouting);
    const pool = poolForThread(pools, providers, currentSelection.instanceId, accountRouting);
    if (pool === undefined || !pool.autoFailover || leavesAccountToPeople(pool, accountRouting)) {
      return null;
    }
    const currentProvider = providers.find(
      (provider) => provider.instanceId === currentSelection.instanceId,
    );
    const picked = yield* reserveBest({
      prefix: "pool-failover",
      pool,
      model: currentSelection.model,
      currentProvider,
      currentInstanceId: currentSelection.instanceId,
      purpose: "failover",
      excludedInstanceIds: input.excludeCurrent
        ? new Set([currentSelection.instanceId])
        : undefined,
      activeRunsByInstance: input.activeRunsByInstance,
    });
    yield* Effect.annotateCurrentSpan({
      "provider_pool.id": pool.poolId,
      "provider_pool.members": pool.members.length,
      "provider_pool.target_found": picked !== null,
    });
    if (picked === null) return null;
    const { member } = picked.candidate;
    const sameAccountResume = member.instanceId === currentSelection.instanceId;
    return {
      targetInstanceId: member.instanceId,
      targetModelSelection: sameAccountResume
        ? currentSelection
        : revalidateSelectionForTarget(currentSelection, member.provider),
      poolId: pool.poolId,
      reservationId: picked.reservationId,
      sameAccountResume,
      continuesNatively:
        sameAccountResume ||
        (currentProvider?.continuation?.groupKey !== undefined &&
          currentProvider.continuation.groupKey === member.provider.continuation?.groupKey),
      currentName: currentProvider?.displayName ?? currentSelection.instanceId,
      targetName: member.provider.displayName ?? member.instanceId,
    };
  });

  const accountReadiness: ProviderPoolRouterShape["accountReadiness"] = Effect.fn(
    "ProviderPoolRouter.accountReadiness",
  )(function* ({ instanceId, model }) {
    const nowMs = yield* Clock.currentTimeMillis;
    const provider = (yield* providerRegistry.getProviders).find(
      (entry) => entry.instanceId === instanceId,
    );
    if (provider === undefined) return { ready: false, readyAtMs: null };
    const view = yield* healthTracker.getHealthView({
      scope: poolMeterScopeForModel(provider.driver, provider, model),
      nowMs,
    });
    const health = view.get(providerAccountIdentityKey(provider));
    const headroom = providerHeadroom(provider, nowMs, model);
    // Only a sign-in opens this one, and nobody knows when that is.
    if (provider.auth.status === "unauthenticated") return { ready: false, readyAtMs: null };
    const deadlines = [
      health?.state === "closed" ? (health.untilMs ?? Number.NaN) : Number.NaN,
      headroom.exhausted ? Date.parse(headroom.unblocksAt ?? "") : Number.NaN,
    ].filter((deadline) => deadline > nowMs);
    return {
      ready:
        health?.state !== "closed" &&
        !(model !== undefined && health?.unavailableModels?.has(model)) &&
        !headroom.exhausted,
      readyAtMs: deadlines.length === 0 ? null : Math.max(...deadlines),
    };
  });

  const recordFailure: ProviderPoolRouterShape["recordFailure"] = Effect.fn(
    "ProviderPoolRouter.recordFailure",
  )(function* (input) {
    const nowMs = yield* Clock.currentTimeMillis;
    const provider = (yield* providerRegistry.getProviders).find(
      (candidate) => candidate.instanceId === input.instanceId,
    );
    if (provider === undefined) return false;
    const identityKey = providerAccountIdentityKey(provider);
    const scope = poolMeterScopeForModel(provider.driver, provider, input.model);
    // A refusal without a reset often follows a reading that shows the spent window's own.
    const headroom =
      input.kind === "quota" && input.resetAtMs == null
        ? providerHeadroom(provider, nowMs, input.model)
        : undefined;
    const readingResetMs =
      headroom?.exhausted === true ? Date.parse(headroom.unblocksAt ?? "") : Number.NaN;
    const { mark, changed, closes } = yield* healthTracker.recordFailure({
      identityKey,
      scope,
      kind: input.kind,
      failedAtMs: input.failedAtMs,
      resetAtMs: input.resetAtMs ?? (Number.isFinite(readingResetMs) ? readingResetMs : null),
      model: input.model,
      nowMs,
    });
    const closed = mark.untilMs !== null && mark.untilMs > input.failedAtMs;
    if (!changed) return closed;
    if (closes) {
      yield* increment(poolAccountClosuresTotal, { driver: provider.driver, kind: mark.kind });
    }
    yield* Effect.logInfo("provider-pool.account-marked", {
      instanceId: input.instanceId,
      signal: input.kind,
      kind: mark.kind,
      scope: mark.scope,
      strikes: mark.strikes,
      untilMs: mark.untilMs,
    });
    if (input.kind === "quota" || input.kind === "limit") {
      yield* providerRegistry
        .refreshUsageLimits(input.instanceId, { fresh: true })
        .pipe(Effect.ignore, Effect.forkIn(routerScope));
    }
    return closed;
  });

  const recordSuccess: ProviderPoolRouterShape["recordSuccess"] = Effect.fn(
    "ProviderPoolRouter.recordSuccess",
  )(function* ({ instanceId, model, runStartedAtMs }) {
    const provider = (yield* providerRegistry.getProviders).find(
      (candidate) => candidate.instanceId === instanceId,
    );
    if (provider === undefined) return;
    yield* healthTracker.recordSuccess({
      identityKey: providerAccountIdentityKey(provider),
      scope: poolMeterScopeForModel(provider.driver, provider, model),
      model,
      runStartedAtMs,
    });
  });

  const recordUsageObservation: ProviderPoolRouterShape["recordUsageObservation"] = Effect.fn(
    "ProviderPoolRouter.recordUsageObservation",
  )(function* (provider) {
    const identityKey = providerAccountIdentityKey(provider);
    for (const observation of usageObservations(provider)) {
      // Streamed windows say nothing about the ones they leave out.
      const checkedAtMs = Date.parse(observation.startedAt);
      if (!observation.complete || !Number.isFinite(checkedAtMs)) continue;
      // An answer can leave a window out. The published reading keeps it until it resets.
      const leftOut = (provider.usageLimits?.windows ?? []).filter(
        (window) => !observation.windows.some((entry) => entry.id === window.id),
      );
      for (const scope of scopesForProvider(provider)) {
        const measured = filterWindowsForScope(provider, scope, observation.windows);
        if (measured.length === 0) continue;
        yield* healthTracker.recordUsageObservation({
          identityKey,
          scope,
          checkedAtMs,
          windows: [...measured, ...filterWindowsForScope(provider, scope, leftOut)],
        });
      }
    }
  });

  const clearAuthBroken: ProviderPoolRouterShape["clearAuthBroken"] = Effect.fn(
    "ProviderPoolRouter.clearAuthBroken",
  )(function* (instanceId) {
    const providers = yield* providerRegistry.getProviders;
    const provider = providers.find((candidate) => candidate.instanceId === instanceId);
    if (provider === undefined) return;
    yield* healthTracker.clearAuth(providerAccountIdentityKey(provider));
    yield* kickRecovery();
  });

  const clearQuotaMarks: ProviderPoolRouterShape["clearQuotaMarks"] = Effect.fn(
    "ProviderPoolRouter.clearQuotaMarks",
  )(function* (instanceId) {
    const providers = yield* providerRegistry.getProviders;
    const provider = providers.find((candidate) => candidate.instanceId === instanceId);
    if (provider === undefined) return;
    yield* healthTracker.clearQuota(providerAccountIdentityKey(provider));
    yield* kickRecovery();
  });

  const getPoolHealthSummaries: ProviderPoolRouterShape["getPoolHealthSummaries"] = (provider) =>
    healthTracker.getSummariesForIdentity(providerAccountIdentityKey(provider));

  const earliestResetForPool: ProviderPoolRouterShape["earliestResetForPool"] = Effect.fn(
    "ProviderPoolRouter.earliestResetForPool",
  )(function* ({ currentInstanceId, model, accountRouting, projectId }) {
    if (accountRouting?.mode === "pinned") return null;
    const nowMs = yield* Clock.currentTimeMillis;
    const { pools, providers } = yield* loadPools(projectId, accountRouting);
    const pool = poolForThread(pools, providers, currentInstanceId, accountRouting);
    if (pool === undefined || !pool.autoFailover) return null;
    const currentProvider = providers.find((provider) => provider.instanceId === currentInstanceId);
    const earliest = earliestPoolResetAt({
      pool,
      nowMs,
      model,
      preferredEgressZone: currentProvider?.managedPool?.egressZone,
      healthByIdentity: yield* healthFor(pool, currentProvider, model, nowMs),
    });
    return earliest === null ? null : { poolId: pool.poolId, ...earliest };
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
      const binaryPath = managedClaudeBinaryPath(settings);
      const hostEnv = yield* HostProcess.Environment;
      const managedDetection = yield* detectManagedClaudeBinary(binaryPath, hostEnv).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
      if (!managedDetection.isManaged) {
        return { managed: false, pools: [] } satisfies ProviderSyncManagedClaudePoolsResult;
      }

      const status = yield* readClaudeManagedStatus(binaryPath, hostEnv, {
        bypassCache: true,
        cacheFilePath: path.join(
          providerHost.paths.providerStatusCacheDir,
          MANAGED_STATUS_CACHE_FILENAME,
        ),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const reportedPools = status?.pools ?? [];
      if (status === undefined || reportedPools.length === 0) {
        return yield* new ProviderPoolSyncError({
          message:
            "Managed Claude did not report any pools. Ensure `claude managed status` succeeds and launcher >= 0.1.123 is installed.",
        });
      }

      // The status read can take seconds, so the plan starts from the settings as they are now.
      const pools = yield* serverSettings
        .updateProviderSetup((current) => planManagedClaudeSync(current, reportedPools))
        .pipe(
          Effect.mapError(
            (cause) =>
              new ProviderPoolSyncError({
                message: `Failed saving the managed Claude pools: ${String(cause)}`,
                cause,
              }),
          ),
        );

      yield* providerRegistry.refresh(ProviderDriverKind.make("claudeAgent")).pipe(Effect.ignore);
      yield* kickRecovery();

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
        pools,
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
    releaseReservation,
    routeFor,
    selectFailoverTarget,
    accountReadiness,
    recordFailure,
    recordSuccess,
    recordUsageObservation,
    clearAuthBroken,
    clearQuotaMarks,
    getPoolHealthSummaries,
    earliestResetForPool,
    syncManagedClaudePools,
  } satisfies ProviderPoolRouterShape;
});

export const layer = Layer.effect(ProviderPoolRouter, makeProviderPoolRouter);
