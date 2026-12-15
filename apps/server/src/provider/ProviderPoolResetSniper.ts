import {
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProvider,
} from "@onicode/contracts";
import {
  IMPLICIT_ANTIGRAVITY_POOL_ID,
  IMPLICIT_CLAUDE_PERSONAL_POOL_ID,
  computeProviderIdentityHash,
  hasResolvedAccountIdentity,
  isProviderEligibleForAutoPool,
  providerAccountIdentityKey,
  providerHeadroom,
  resolveEffectiveProviderPools,
  stableTieBreakHash,
} from "@onicode/shared/providerPools";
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
import { PoolHealthTracker } from "./PoolHealthTracker.ts";
import { ProviderPoolRouter } from "./ProviderPoolRouter.ts";
import { ProviderRegistry } from "./ProviderRegistry.ts";

const SECOND_MS = 1_000;
const MINUTE_MS = 60_000;
const MAX_SNIPER_SLEEP_MS = 30 * MINUTE_MS;
const PROBE_RETRY_LADDER_MS = [
  10 * SECOND_MS,
  60 * SECOND_MS,
  2 * MINUTE_MS,
  5 * MINUTE_MS,
] as const;

function sniperJitterMs(driver: ProviderDriverKind, identityKey: string): number {
  const hash = stableTieBreakHash(identityKey);
  if (driver === "antigravity") {
    // Antigravity reset text is minute-precision: +10..15s jitter avoids probing the old window.
    return 10_000 + (hash % 5_001);
  }
  if (driver === "claudeAgent") {
    return 3_000 + (hash % 5_001);
  }
  return 5_000 + (hash % 5_001);
}

function modelHintForScope(driver: ProviderDriverKind, scope: string): string | undefined {
  if (driver === "antigravity") {
    return scope === "3p" ? "claude-opus-5-5" : "gemini-4-neon";
  }
  if (driver === "claudeAgent") {
    if (scope === "claude:opus") return "claude-opus-5-5";
    if (scope === "claude:fable") return "claude-fable-5-2";
    if (scope === "claude:sonnet") return "claude-sonnet-4-6";
  }
  return undefined;
}

/**
 * Single deadline-heap Reset-Boundary Sniper, passive usage observer, and server-side autoJoin
 * worker for Provider Pools v2.2.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const providerRegistry = yield* ProviderRegistry;
    const poolRouter = yield* ProviderPoolRouter;
    const healthTracker = yield* PoolHealthTracker;
    const serverSettings = yield* ServerSettingsService;
    const schedulerOption = yield* Effect.serviceOption(Scheduler.Scheduler);

    const wakeSignalRef = yield* Ref.make(yield* Deferred.make<void>());
    const lastAuthStatusRef = yield* Ref.make<ReadonlyMap<ProviderInstanceId, string>>(new Map());
    const lastCheckedAtRef = yield* Ref.make<ReadonlyMap<ProviderInstanceId, string>>(new Map());

    const wakeSniper = Effect.gen(function* () {
      const next = yield* Deferred.make<void>();
      const prev = yield* Ref.getAndSet(wakeSignalRef, next);
      yield* Deferred.succeed(prev, undefined).pipe(Effect.ignore);
    });

    // Server-side autoJoin: when a newly authenticated subscription account appears and an explicit
    // pool for its driver already exists, enroll it once as `balanced` (non-blocking, deduplicated).
    const maybeAutoJoin = Effect.fn("ProviderPoolResetSniper.maybeAutoJoin")(function* (
      providers: ReadonlyArray<ServerProvider>,
    ) {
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
        if (pool === undefined) continue;
        const existingIds = new Set(pool.members.map((m) => m.instanceId));
        const existingHashes = new Set(
          pool.members.map((m) => m.identityHash).filter((h): h is string => Boolean(h)),
        );
        for (const provider of providers) {
          if (provider.driver !== spec.driver) continue;
          if ((provider.managedPool !== undefined) !== spec.managed) continue;
          if (!isProviderEligibleForAutoPool(provider)) continue;
          if (existingIds.has(provider.instanceId)) continue;
          const identityKey = providerAccountIdentityKey(provider);
          const identityHash = computeProviderIdentityHash(identityKey);
          if (hasResolvedAccountIdentity(provider) && existingHashes.has(identityHash)) continue;
          yield* poolRouter
            .mutatePool({
              op: "enrollMember",
              poolId: spec.poolId,
              instanceId: provider.instanceId,
              tier: "balanced",
            })
            .pipe(Effect.ignore);
          existingIds.add(provider.instanceId);
          existingHashes.add(identityHash);
        }
      }
    });

    const handleProviderSnapshot = Effect.fn("ProviderPoolResetSniper.handleProviderSnapshot")(
      function* (providers: ReadonlyArray<ServerProvider>) {
        const prevAuth = yield* Ref.get(lastAuthStatusRef);
        const prevChecked = yield* Ref.get(lastCheckedAtRef);
        const nextAuth = new Map(prevAuth);
        const nextChecked = new Map(prevChecked);

        for (const provider of providers) {
          const authSig = `${provider.auth.status}:${provider.auth.email ?? ""}:${provider.auth.type ?? ""}`;
          const oldAuthSig = prevAuth.get(provider.instanceId);
          nextAuth.set(provider.instanceId, authSig);
          if (
            oldAuthSig !== undefined &&
            oldAuthSig !== authSig &&
            provider.auth.status === "authenticated"
          ) {
            yield* poolRouter.clearAuthBroken(provider.instanceId).pipe(Effect.ignore);
          }

          const checkedAt = provider.usageLimits?.checkedAt;
          if (checkedAt && checkedAt !== prevChecked.get(provider.instanceId)) {
            nextChecked.set(provider.instanceId, checkedAt);
            const parsedChecked = Date.parse(checkedAt);
            if (Number.isFinite(parsedChecked)) {
              yield* poolRouter
                .recordUsageObservation({
                  provider,
                  probeStartedAtMs: parsedChecked,
                  windows: provider.usageLimits?.windows,
                })
                .pipe(Effect.ignore);
            }
          }
        }

        yield* Ref.set(lastAuthStatusRef, nextAuth);
        yield* Ref.set(lastCheckedAtRef, nextChecked);
        yield* maybeAutoJoin(providers).pipe(Effect.ignore);
        yield* wakeSniper;
      },
    );

    // Watch provider registry snapshots, health mark changes, and settings changes.
    yield* forkParked(
      Stream.runForEach(providerRegistry.streamChanges, (providers) =>
        handleProviderSnapshot(providers).pipe(Effect.ignore),
      ),
    );
    yield* forkParked(Stream.runForEach(healthTracker.streamChanges, () => wakeSniper));
    yield* forkParked(Stream.runForEach(serverSettings.streamChanges, () => wakeSniper));

    const kickRecovery = () =>
      Option.isSome(schedulerOption)
        ? (schedulerOption.value.kick?.("usage-limit-recovery") ?? Effect.void).pipe(Effect.ignore)
        : Effect.void;

    const runSniperProbeLadder = Effect.fn("ProviderPoolResetSniper.runSniperProbeLadder")(
      function* (instanceId: ProviderInstanceId, identityKey: string, scope: string) {
        for (const delayMs of PROBE_RETRY_LADDER_MS) {
          yield* providerRegistry
            .refreshUsageLimits(instanceId, { fresh: true })
            .pipe(Effect.ignore);
          const marks = yield* healthTracker.listActiveMarks();
          const stillActive = marks.some(
            (m) => m.identityKey === identityKey && m.scope === scope && m.state !== "open",
          );
          if (!stillActive) return;
          yield* Effect.sleep(Duration.millis(delayMs));
        }
      },
      (effect) => effect.pipe(Effect.ignore, Effect.forkDetach),
    );

    // Main deadline-heap sniper loop.
    const sniperLoop = Effect.gen(function* () {
      while (true) {
        const nowMs = yield* Clock.currentTimeMillis;
        const [marks, providers, settings] = yield* Effect.all([
          healthTracker.listActiveMarks(),
          providerRegistry.getProviders,
          serverSettings.getSettings.pipe(Effect.orElseSucceed(() => undefined)),
        ]);

        const providerByIdentity = new Map<string, ServerProvider>();
        for (const provider of providers) {
          providerByIdentity.set(providerAccountIdentityKey(provider), provider);
        }

        let nextDeadlineMs = Infinity;
        let wokeAny = false;

        // 1. Check all closed marks in PoolHealthTracker.
        for (const mark of marks) {
          if (mark.state !== "closed" || mark.kind === "auth_broken") continue;
          const provider = providerByIdentity.get(mark.identityKey);
          const modelHint = provider ? modelHintForScope(provider.driver, mark.scope) : undefined;
          const headroom = provider ? providerHeadroom(provider, nowMs, modelHint) : undefined;

          // Multi-window guard: use max(mark.untilMs, headroom.unblocksAt) so a 5h reset NEVER
          // unlocks an account whose 7d window is still at 100%!
          const unblocksMs = headroom?.unblocksAt ? Date.parse(headroom.unblocksAt) : NaN;
          const baseDeadlineMs = Math.max(
            mark.untilMs ?? -Infinity,
            Number.isFinite(unblocksMs) ? unblocksMs : -Infinity,
          );
          if (!Number.isFinite(baseDeadlineMs) || baseDeadlineMs <= 0) continue;
          const jitter = sniperJitterMs(
            provider?.driver ?? ("antigravity" as ProviderDriverKind),
            mark.identityKey,
          );
          const fireAtMs = baseDeadlineMs + jitter;

          if (nowMs >= fireAtMs) {
            const transitioned = yield* healthTracker.transitionToUnproven({
              identityKey: mark.identityKey,
              scope: mark.scope,
              nowMs,
            });
            if (transitioned) {
              wokeAny = true;
              if (provider !== undefined) {
                yield* runSniperProbeLadder(provider.instanceId, mark.identityKey, mark.scope);
              }
            }
          } else if (fireAtMs < nextDeadlineMs) {
            nextDeadlineMs = fireAtMs;
          }
        }

        // 2. Also watch exhausted Burn First / Balanced pool members whose snapshot shows 100%
        //    with a future `unblocksAt` even if no live refusal mark was recorded yet.
        const pools = resolveEffectiveProviderPools({ settings, providers });
        for (const pool of pools) {
          for (const member of pool.members) {
            if (member.tier === "paused") continue;
            const scopes = member.provider.driver === "antigravity" ? ["gemini", "3p"] : ["claude"];
            for (const scope of scopes) {
              const headroom = providerHeadroom(
                member.provider,
                nowMs,
                modelHintForScope(member.provider.driver, scope),
              );
              if (!headroom.exhausted || !headroom.unblocksAt) continue;
              const resetMs = Date.parse(headroom.unblocksAt);
              if (!Number.isFinite(resetMs)) continue;
              const fireAtMs = resetMs + sniperJitterMs(member.provider.driver, member.identityKey);
              if (nowMs >= fireAtMs) {
                yield* providerRegistry
                  .refreshUsageLimits(member.instanceId, { fresh: true })
                  .pipe(Effect.ignore, Effect.forkDetach);
                wokeAny = true;
              } else if (fireAtMs < nextDeadlineMs) {
                nextDeadlineMs = fireAtMs;
              }
            }
          }
        }

        if (wokeAny) {
          yield* kickRecovery();
        }

        const sleepMs = Number.isFinite(nextDeadlineMs)
          ? Math.max(1_000, Math.min(MAX_SNIPER_SLEEP_MS, nextDeadlineMs - nowMs))
          : MAX_SNIPER_SLEEP_MS;
        const wakeDeferred = yield* Ref.get(wakeSignalRef);
        yield* Effect.raceFirst(
          Effect.sleep(Duration.millis(sleepMs)),
          Deferred.await(wakeDeferred),
        );
      }
    }).pipe(Effect.ignoreCause({ log: true }));

    yield* forkParked(sniperLoop);
  }),
);
