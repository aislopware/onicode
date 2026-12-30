import type { ProviderDriverKind, ProviderInstanceId } from "@onicode/contracts/providerInstance";
import type { ServerProvider } from "@onicode/contracts/server";
import {
  IMPLICIT_ANTIGRAVITY_POOL_ID,
  IMPLICIT_CLAUDE_PERSONAL_POOL_ID,
  isProviderEligibleForAutoPool,
  providerAccountIdentityKey,
  resolveEffectiveProviderPools,
} from "@onicode/shared/providerPools";
import { isUsageWindowExhaustedPercent } from "@onicode/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { isMarkClosed, PoolHealthTracker, type PoolHealthMarkRecord } from "./PoolHealthTracker.ts";
import { ProviderInstanceRegistry } from "./ProviderInstanceRegistry.ts";
import { ProviderPoolRouter } from "./ProviderPoolRouter.ts";
import { ProviderRegistry } from "./ProviderRegistry.ts";

/** Reset times are rounded, so usage is read this long after one to see the new window. */
const RESET_READ_DELAY_MS = 10_000;
const MAX_SLEEP_MS = 30 * 60_000;

/** When each account's marks and spent windows run out, as `instance -> deadlines`. */
function accountResetDeadlines(input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly marks: ReadonlyArray<PoolHealthMarkRecord>;
  readonly nowMs: number;
}): ReadonlyMap<ProviderInstanceId, ReadonlyArray<number>> {
  const result = new Map<ProviderInstanceId, ReadonlyArray<number>>();
  for (const provider of input.providers) {
    const identityKey = providerAccountIdentityKey(provider);
    const deadlines = new Set<number>();
    for (const mark of input.marks) {
      if (mark.identityKey === identityKey && isMarkClosed(mark, input.nowMs)) {
        deadlines.add(mark.untilMs!);
      }
    }
    for (const window of provider.usageLimits?.windows ?? []) {
      const resetMs = Date.parse(window.resetsAt ?? "");
      if (isUsageWindowExhaustedPercent(window.usedPercent) && resetMs > input.nowMs) {
        deadlines.add(resetMs);
      }
    }
    if (deadlines.size > 0) result.set(provider.instanceId, [...deadlines]);
  }
  return result;
}

/**
 * Keeps pool accounts current: reads an account's usage and wakes limit recovery once its window
 * resets, clears a login mark after a new sign-in, and enrolls newly signed-in accounts.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const providerRegistry = yield* ProviderRegistry;
    const poolRouter = yield* ProviderPoolRouter;
    const healthTracker = yield* PoolHealthTracker;
    const instanceRegistry = yield* ProviderInstanceRegistry;
    const serverSettings = yield* ServerSettingsService;
    const schedulerOption = yield* Effect.serviceOption(Scheduler.Scheduler);

    const wakeSignalRef = yield* Ref.make(yield* Deferred.make<void>());
    const authRef = yield* Ref.make<ReadonlyMap<ProviderInstanceId, ServerProvider["auth"]>>(
      new Map(),
    );
    const checkedAtRef = yield* Ref.make<ReadonlyMap<ProviderInstanceId, string>>(new Map());

    const wake = Effect.gen(function* () {
      const next = yield* Deferred.make<void>();
      yield* Deferred.succeed(yield* Ref.getAndSet(wakeSignalRef, next), undefined);
    });

    // Server-side autoJoin: ONLY enroll newly authenticated subscription accounts into canonical
    // explicit pools (never re-enrolling a member explicitly removed via `removeMember`).
    const maybeAutoJoin = Effect.fn("ProviderPoolResetSniper.maybeAutoJoin")(function* (
      providers: ReadonlyArray<ServerProvider>,
      newlyAuthenticatedIds: ReadonlySet<ProviderInstanceId>,
    ) {
      if (newlyAuthenticatedIds.size === 0) return;
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.orElseSucceed(() => undefined),
      );
      if (settings === undefined) return;
      const explicitPools = settings.providerPools;
      const targetPoolIds: ReadonlyArray<{
        readonly poolId: typeof IMPLICIT_ANTIGRAVITY_POOL_ID;
        readonly driver: ProviderDriverKind;
        readonly managed: boolean;
      }> = [
        {
          poolId: IMPLICIT_ANTIGRAVITY_POOL_ID,
          driver: "antigravity" as ProviderDriverKind,
          managed: false,
        },
        {
          poolId: IMPLICIT_CLAUDE_PERSONAL_POOL_ID,
          driver: "claudeAgent" as ProviderDriverKind,
          managed: false,
        },
      ];

      for (const spec of targetPoolIds) {
        const pool = explicitPools[spec.poolId];
        // An emptied built-in pool is one the user deleted.
        if (pool === undefined || pool.members.length === 0) continue;
        // An account the user keeps in another pool stays there.
        const pooledIds = new Set(
          Object.values(explicitPools).flatMap((entry) =>
            entry.members.map((member) => member.instanceId),
          ),
        );
        const existingIds = new Set(pool.members.map((m) => m.instanceId));
        // Two instances signed in to one account share its quota, so the second adds nothing.
        const existingAccounts = new Set(
          providers
            .filter((provider) => existingIds.has(provider.instanceId))
            .map(providerAccountIdentityKey),
        );
        for (const provider of providers) {
          if (!newlyAuthenticatedIds.has(provider.instanceId)) continue;
          if (provider.driver !== spec.driver) continue;
          if ((provider.managedPool !== undefined) !== spec.managed) continue;
          if (!isProviderEligibleForAutoPool(provider)) continue;
          if (pooledIds.has(provider.instanceId)) continue;
          const identityKey = providerAccountIdentityKey(provider);
          if (existingAccounts.has(identityKey)) continue;
          yield* poolRouter
            .mutatePool({
              op: "enrollMember",
              poolId: spec.poolId,
              instanceId: provider.instanceId,
              tier: "balanced",
            })
            .pipe(Effect.ignore);
          existingIds.add(provider.instanceId);
          existingAccounts.add(identityKey);
        }
      }
    });

    const handleProviderSnapshot = Effect.fn("ProviderPoolResetSniper.handleProviderSnapshot")(
      function* (providers: ReadonlyArray<ServerProvider>) {
        const previousAuth = yield* Ref.getAndSet(
          authRef,
          new Map(providers.map((provider) => [provider.instanceId, provider.auth])),
        );
        const previousCheckedAt = yield* Ref.getAndSet(
          checkedAtRef,
          new Map(
            providers.flatMap((provider) =>
              provider.usageLimits === undefined
                ? []
                : [[provider.instanceId, provider.usageLimits.checkedAt] as const],
            ),
          ),
        );
        const signedIn = new Set<ProviderInstanceId>();
        for (const provider of providers) {
          const before = previousAuth.get(provider.instanceId);
          if (provider.auth.status === "authenticated" && before !== undefined) {
            // A status that only finished loading is not a sign-in.
            if (before.status === "unauthenticated") signedIn.add(provider.instanceId);
            const switchedAccount =
              before.email !== undefined &&
              provider.auth.email !== undefined &&
              before.email !== provider.auth.email;
            if (before.status === "unauthenticated" || switchedAccount) {
              yield* poolRouter.clearAuthBroken(provider.instanceId);
            }
          }
          const checkedAt = provider.usageLimits?.checkedAt;
          if (checkedAt !== undefined && checkedAt !== previousCheckedAt.get(provider.instanceId)) {
            yield* poolRouter.recordUsageObservation(provider);
          }
        }
        yield* maybeAutoJoin(providers, signedIn);
        yield* wake;
      },
    );

    yield* forkParked(
      Stream.runForEach(providerRegistry.streamChanges, (providers) =>
        handleProviderSnapshot(providers).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("provider-pool.snapshot-failed", { cause }),
          ),
        ),
      ),
    );
    yield* forkParked(Stream.runForEach(healthTracker.streamChanges, () => wake));

    // An account can refuse its runs and still read as signed in, so signing in again to the same
    // one changes nothing in its status. The sign-in itself says so.
    const refusedAccounts = Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      const refused = new Set(
        (yield* healthTracker.listMarks())
          .filter((mark) => mark.kind === "auth_broken" && isMarkClosed(mark, nowMs))
          .map((mark) => mark.identityKey),
      );
      const providers = (yield* providerRegistry.getProviders).filter((provider) =>
        refused.has(providerAccountIdentityKey(provider)),
      );
      return yield* Effect.forEach(providers, ({ instanceId }) =>
        instanceRegistry
          .getInstance(instanceId)
          .pipe(Effect.map((instance) => ({ instanceId, auth: instance?.auth }))),
      );
    });
    yield* forkParked(
      Stream.mergeAll(
        [
          healthTracker.streamChanges,
          instanceRegistry.streamChanges,
          // After a restart an account is known by its mark only once its status has loaded.
          Stream.map(providerRegistry.streamChanges, () => undefined),
          Stream.make(undefined),
        ],
        { concurrency: "unbounded" },
      ).pipe(
        Stream.mapEffect(() => refusedAccounts),
        // Subscribing again would miss a sign-in that ends just then.
        Stream.changesWith(
          (left, right) =>
            left.length === right.length &&
            left.every(
              (account, index) =>
                account.instanceId === right[index]!.instanceId &&
                account.auth === right[index]!.auth,
            ),
        ),
        Stream.switchMap((accounts) =>
          Stream.mergeAll(
            accounts.map(({ instanceId, auth }) =>
              (auth?.subscribe("provider-pool") ?? Stream.empty).pipe(
                // The first state is an earlier sign-in's.
                Stream.drop(1),
                Stream.filter((state) => state.phase === "succeeded"),
                Stream.map(() => instanceId),
              ),
            ),
            { concurrency: "unbounded" },
          ),
        ),
        Stream.runForEach((instanceId) => poolRouter.clearAuthBroken(instanceId)),
      ),
    );

    const kickRecovery = Option.isSome(schedulerOption)
      ? schedulerOption.value.kick("usage-limit-recovery").pipe(Effect.ignore)
      : Effect.void;

    let pending: ReadonlyMap<ProviderInstanceId, ReadonlyArray<number>> = new Map();
    const tick = Effect.fn("ProviderPoolResetSniper.tick")(function* () {
      // Taken before the state it guards, so a change made meanwhile still ends the sleep.
      const wakeSignal = yield* Ref.get(wakeSignalRef);
      const nowMs = yield* Clock.currentTimeMillis;
      const [marks, providers, settings] = yield* Effect.all([
        healthTracker.listMarks(),
        providerRegistry.getProviders,
        serverSettings.getSettings.pipe(Effect.orElseSucceed(() => undefined)),
      ]);
      const pooled = new Set(
        resolveEffectiveProviderPools({ settings, providers }).flatMap((pool) =>
          pool.members
            .filter((member) => member.tier !== "paused")
            .map((member) => member.instanceId),
        ),
      );
      const upcoming = accountResetDeadlines({
        providers: providers.filter((provider) => pooled.has(provider.instanceId)),
        marks,
        nowMs,
      });
      // A deadline leaves `upcoming` the moment it passes, so passed ones come from the last tick.
      const next = new Map<ProviderInstanceId, ReadonlyArray<number>>();
      const due: Array<ProviderInstanceId> = [];
      for (const instanceId of pooled) {
        const waiting = (pending.get(instanceId) ?? []).filter((deadline) => deadline <= nowMs);
        const passed = waiting.filter((deadline) => deadline + RESET_READ_DELAY_MS <= nowMs);
        if (passed.length > 0) due.push(instanceId);
        next.set(instanceId, [
          ...(upcoming.get(instanceId) ?? []),
          ...waiting.filter((deadline) => !passed.includes(deadline)),
        ]);
      }
      pending = next;
      if (due.length > 0) {
        yield* Effect.logInfo("provider-pool.window-reset", { instanceIds: due });
        yield* Effect.forEach(
          due,
          (instanceId) =>
            providerRegistry
              .refreshUsageLimits(instanceId, { fresh: true })
              .pipe(Effect.timeoutOption("60 seconds"), Effect.ignore),
          { concurrency: "unbounded", discard: true },
        );
        yield* kickRecovery;
        return;
      }
      const wakeAtMs = Math.min(
        ...[...next.values()].flat().map((deadline) => deadline + RESET_READ_DELAY_MS),
        nowMs + MAX_SLEEP_MS,
      );
      yield* Effect.race(
        Deferred.await(wakeSignal),
        Effect.sleep(Duration.millis(Math.max(250, wakeAtMs - nowMs))),
      );
    });
    yield* forkParked(
      tick().pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("provider-pool.reset-tick-failed", { cause }).pipe(
            Effect.andThen(Effect.sleep("1 minute")),
          ),
        ),
        Effect.forever,
      ),
    );
  }),
);
