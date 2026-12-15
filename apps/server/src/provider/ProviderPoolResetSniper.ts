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
    // Track instances already observed authenticated so explicit `removeMember` is never undone.
    const seenAuthenticatedRef = yield* Ref.make<ReadonlySet<ProviderInstanceId>>(new Set());
    // Track raw snapshot reset deadlines already probed so Section 2 fires once per reset.
    const probedSnapshotDeadlinesRef = yield* Ref.make<ReadonlySet<string>>(new Set());
    const scope = yield* Effect.scope;

    const wakeSniper = Effect.gen(function* () {
      const next = yield* Deferred.make<void>();
      const prev = yield* Ref.getAndSet(wakeSignalRef, next);
      yield* Deferred.succeed(prev, undefined).pipe(Effect.ignore);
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
        if (pool === undefined) continue;
        const existingIds = new Set(pool.members.map((m) => m.instanceId));
        const existingHashes = new Set(
          pool.members.map((m) => m.identityHash).filter((h): h is string => Boolean(h)),
        );
        for (const provider of providers) {
          if (!newlyAuthenticatedIds.has(provider.instanceId)) continue;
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
        const prevSeenAuth = yield* Ref.get(seenAuthenticatedRef);
        const isInitialBootSnapshot = prevAuth.size === 0 && prevSeenAuth.size === 0;
        const nextAuth = new Map(prevAuth);
        const nextChecked = new Map(prevChecked);
        const nextSeenAuth = new Set(prevSeenAuth);
        const newlyAuthenticatedIds = new Set<ProviderInstanceId>();

        for (const provider of providers) {
          const authSig = `${provider.auth.status}:${provider.auth.email ?? ""}:${provider.auth.type ?? ""}`;
          const oldAuthSig = prevAuth.get(provider.instanceId);
          nextAuth.set(provider.instanceId, authSig);
          if (provider.auth.status === "authenticated") {
            if (!isInitialBootSnapshot && !prevSeenAuth.has(provider.instanceId)) {
              newlyAuthenticatedIds.add(provider.instanceId);
            }
            nextSeenAuth.add(provider.instanceId);
            if (oldAuthSig !== undefined && oldAuthSig !== authSig) {
              yield* poolRouter.clearAuthBroken(provider.instanceId).pipe(Effect.ignore);
            }
          } else {
            nextSeenAuth.delete(provider.instanceId);
          }

          const checkedAt = provider.usageLimits?.checkedAt;
          if (checkedAt && checkedAt !== prevChecked.get(provider.instanceId)) {
            nextChecked.set(provider.instanceId, checkedAt);
            const parsedChecked = Date.parse(checkedAt);
            if (Number.isFinite(parsedChecked)) {
              // Conservative probe start estimate (checkedAt is completion time; subtract max 35s
              // probe latency so an in-flight pre-refusal probe can never look newer than a refusal).
              const conservativeProbeStartedAtMs = parsedChecked - 35_000;
              yield* poolRouter
                .recordUsageObservation({
                  provider,
                  probeStartedAtMs: conservativeProbeStartedAtMs,
                  windows: provider.usageLimits?.windows,
                })
                .pipe(Effect.ignore);
            }
          }
        }

        yield* Ref.set(lastAuthStatusRef, nextAuth);
        yield* Ref.set(lastCheckedAtRef, nextChecked);
        yield* Ref.set(seenAuthenticatedRef, nextSeenAuth);
        yield* maybeAutoJoin(providers, newlyAuthenticatedIds).pipe(Effect.ignore);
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
      function* (instanceId: ProviderInstanceId, identityKey: string, scopeKey: string) {
        for (const delayMs of PROBE_RETRY_LADDER_MS) {
          yield* providerRegistry
            .refreshUsageLimits(instanceId, { fresh: true })
            .pipe(Effect.ignore);
          const marks = yield* healthTracker.listActiveMarks();
          const stillActive = marks.some(
            (m) => m.identityKey === identityKey && m.scope === scopeKey && m.state !== "open",
          );
          if (!stillActive) return;
          yield* Effect.sleep(Duration.millis(delayMs));
        }
      },
      (effect) => effect.pipe(Effect.ignore, Effect.forkIn(scope)),
    );

    // Main deadline-heap sniper loop.
    const sniperLoop = Effect.gen(function* () {
      while (true) {
        // Capture wakeSignal BEFORE reading state so a wake arriving mid-iteration is never lost!
        const wakeDeferred = yield* Ref.get(wakeSignalRef);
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
          if (mark.kind !== "quota_hard") {
            // Non-quota time-bounded marks (`circuit_open`, `spawn_crash`, `quota_soft`) expire
            // cleanly back to `open` without creating ghost `unproven` rows or probe ladders.
            const untilMs = mark.untilMs;
            if (untilMs === null || untilMs <= 0) continue;
            if (nowMs >= untilMs) {
              const reopened = yield* healthTracker.expireMarkToOpen({
                identityKey: mark.identityKey,
                scope: mark.scope,
                nowMs,
              });
              if (reopened) wokeAny = true;
            } else if (untilMs < nextDeadlineMs) {
              nextDeadlineMs = untilMs;
            }
            continue;
          }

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

        // 2. Also watch raw exhausted snapshot windows on Burn First / Balanced pool members even
        //    if no live refusal mark was recorded yet: inspect raw `usedPercent >= 100` windows so
        //    we still fire after `resetMs + jitter` (when `providerHeadroom` has flipped `exhausted`).
        const pools = resolveEffectiveProviderPools({ settings, providers });
        const probedKeys = yield* Ref.get(probedSnapshotDeadlinesRef);
        for (const pool of pools) {
          for (const member of pool.members) {
            if (member.tier === "paused") continue;
            const limits = member.provider.usageLimits;
            if (limits === undefined || limits.windows.length === 0) continue;
            const checkedMs = Date.parse(limits.checkedAt);
            const exhaustedWindows = limits.windows.filter(
              (w) =>
                w.usedPercent >= 100 &&
                w.id !== "monthly_spend" &&
                w.resetsAt !== undefined &&
                Number.isFinite(Date.parse(w.resetsAt)) &&
                (!Number.isFinite(checkedMs) || Date.parse(w.resetsAt) > checkedMs),
            );
            if (exhaustedWindows.length === 0) continue;
            const blockingResetMs = Math.max(
              ...exhaustedWindows.map((w) => Date.parse(w.resetsAt!)),
            );
            const fireAtMs =
              blockingResetMs + sniperJitterMs(member.provider.driver, member.identityKey);
            const probeKey = `${member.instanceId}:${limits.checkedAt}:${blockingResetMs}`;
            if (nowMs >= fireAtMs) {
              if (!probedKeys.has(probeKey)) {
                yield* Ref.update(probedSnapshotDeadlinesRef, (current) => {
                  const next = new Set(current);
                  if (next.size > 256) {
                    const oldest = next.values().next().value;
                    if (oldest !== undefined) next.delete(oldest);
                  }
                  next.add(probeKey);
                  return next;
                });
                yield* providerRegistry
                  .refreshUsageLimits(member.instanceId, { fresh: true })
                  .pipe(Effect.ignore, Effect.forkIn(scope));
                wokeAny = true;
              }
            } else if (fireAtMs < nextDeadlineMs) {
              nextDeadlineMs = fireAtMs;
            }
          }
        }

        if (wokeAny) {
          yield* kickRecovery();
        }

        const sleepMs = Number.isFinite(nextDeadlineMs)
          ? Math.max(1_000, Math.min(MAX_SNIPER_SLEEP_MS, nextDeadlineMs - nowMs))
          : MAX_SNIPER_SLEEP_MS;
        yield* Effect.raceFirst(
          Effect.sleep(Duration.millis(sleepMs)),
          Deferred.await(wakeDeferred),
        );
      }
    }).pipe(Effect.ignoreCause({ log: true }));

    yield* forkParked(sniperLoop);
  }),
);
