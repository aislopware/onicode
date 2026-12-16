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
    const lastAuthStateRef = yield* Ref.make<ReadonlyMap<ProviderInstanceId, string>>(new Map());
    const lastCheckedAtRef = yield* Ref.make<ReadonlyMap<ProviderInstanceId, string>>(new Map());
    const sniperProbeStartedAtRef = yield* Ref.make<ReadonlyMap<ProviderInstanceId, number>>(
      new Map(),
    );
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
        const prevAuthState = yield* Ref.get(lastAuthStateRef);
        const prevChecked = yield* Ref.get(lastCheckedAtRef);
        const nextAuth = new Map(prevAuth);
        const nextAuthState = new Map(prevAuthState);
        const nextChecked = new Map(prevChecked);
        const newlyAuthenticatedIds = new Set<ProviderInstanceId>();

        for (const provider of providers) {
          const authSig = `${provider.auth.status}:${provider.auth.email ?? ""}:${provider.auth.type ?? ""}`;
          const oldAuthSig = prevAuth.get(provider.instanceId);
          const oldStatus = prevAuthState.get(provider.instanceId);
          nextAuth.set(provider.instanceId, authSig);
          nextAuthState.set(provider.instanceId, provider.auth.status);
          if (provider.auth.status === "authenticated") {
            // Only auto-enroll genuine unauthenticated -> authenticated sign-ins, never staggered
            // boot probes (unknown -> authenticated) or already-authenticated snapshot refreshes.
            if (oldStatus === "unauthenticated") {
              newlyAuthenticatedIds.add(provider.instanceId);
            }
            if (oldAuthSig !== undefined && oldAuthSig !== authSig) {
              yield* poolRouter.clearAuthBroken(provider.instanceId).pipe(Effect.ignore);
            }
          }

          const checkedAt = provider.usageLimits?.checkedAt;
          if (checkedAt && checkedAt !== prevChecked.get(provider.instanceId)) {
            nextChecked.set(provider.instanceId, checkedAt);
            const parsedChecked = Date.parse(checkedAt);
            if (Number.isFinite(parsedChecked)) {
              const sniperStart = yield* Ref.modify(sniperProbeStartedAtRef, (current) => {
                const recorded = current.get(provider.instanceId);
                if (recorded === undefined) return [undefined, current] as const;
                if (parsedChecked >= recorded && parsedChecked - recorded <= 90_000) {
                  const next = new Map(current);
                  next.delete(provider.instanceId);
                  return [recorded, next] as const;
                }
                if (parsedChecked - recorded > 90_000) {
                  const next = new Map(current);
                  next.delete(provider.instanceId);
                  return [undefined, next] as const;
                }
                return [undefined, current] as const;
              });
              // Use the exact sniper probe start when known; fall back to conservative latency
              // subtraction only for unsolicited background reads (5s Claude, 35s Antigravity).
              const fallbackLatencyMs = provider.driver === "antigravity" ? 35_000 : 5_000;
              const probeStartedAtMs = sniperStart ?? parsedChecked - fallbackLatencyMs;
              yield* poolRouter
                .recordUsageObservation({
                  provider,
                  probeStartedAtMs,
                  windows: provider.usageLimits?.windows,
                })
                .pipe(Effect.ignore);
            }
          }
        }

        yield* Ref.set(lastAuthStatusRef, nextAuth);
        yield* Ref.set(lastAuthStateRef, nextAuthState);
        yield* Ref.set(lastCheckedAtRef, nextChecked);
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
          const probeStartedAtMs = yield* Clock.currentTimeMillis;
          yield* Ref.update(sniperProbeStartedAtRef, (current) => {
            const next = new Map(current);
            next.set(instanceId, probeStartedAtMs);
            return next;
          });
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
        //    if no live refusal mark was recorded yet: inspect raw exhausted windows (>= 99.5%) so
        //    we still fire after `resetMs + jitter` (when `providerHeadroom` has flipped `exhausted`).
        const pools = resolveEffectiveProviderPools({ settings, providers });
        const probedKeys = yield* Ref.get(probedSnapshotDeadlinesRef);
        for (const pool of pools) {
          for (const member of pool.members) {
            if (member.tier === "paused") continue;
            const limits = member.provider.usageLimits;
            if (limits === undefined || limits.windows.length === 0) continue;
            const checkedMs = Date.parse(limits.checkedAt);
            const codexHasPlanWindows =
              member.provider.driver === "codex" &&
              limits.windows.some((w) => w.id === "primary" || w.id === "secondary");
            const exhaustedWindows = limits.windows.filter(
              (w) =>
                isUsageWindowExhaustedPercent(w.usedPercent) &&
                w.id !== "monthly_spend" &&
                (!codexHasPlanWindows || w.id !== "individual") &&
                w.resetsAt !== undefined &&
                Number.isFinite(Date.parse(w.resetsAt)) &&
                (!Number.isFinite(checkedMs) || Date.parse(w.resetsAt) > checkedMs),
            );
            if (exhaustedWindows.length === 0) continue;
            // Compute blocking reset per independent meter scope (e.g. Antigravity gemini vs 3p,
            // Claude opus/sonnet/fable vs shared 5h/7d) so a 5-day 3p exhaustion never masks a 1h
            // gemini reset.
            const scopeScopes: ReadonlyArray<{
              readonly scopeName: string;
              readonly matches: (windowId: string) => boolean;
            }> =
              member.provider.driver === "antigravity"
                ? [
                    {
                      scopeName: "gemini",
                      matches: (id) => id.startsWith("gemini-") || !id.startsWith("3p-"),
                    },
                    {
                      scopeName: "3p",
                      matches: (id) => id.startsWith("3p-") || !id.startsWith("gemini-"),
                    },
                  ]
                : member.provider.driver === "claudeAgent"
                  ? [
                      {
                        scopeName: "claude",
                        matches: (id) => !/^seven_day_(?:opus|sonnet|fable)/u.test(id),
                      },
                      {
                        scopeName: "opus",
                        matches: (id) =>
                          id.includes("opus") || !/^seven_day_(?:sonnet|fable)/u.test(id),
                      },
                      {
                        scopeName: "sonnet",
                        matches: (id) =>
                          id.includes("sonnet") || !/^seven_day_(?:opus|fable)/u.test(id),
                      },
                      {
                        scopeName: "fable",
                        matches: (id) =>
                          id.includes("fable") || !/^seven_day_(?:opus|sonnet)/u.test(id),
                      },
                    ]
                  : [{ scopeName: "default", matches: () => true }];
            let triggeredMemberProbe = false;
            for (const entry of scopeScopes) {
              const scopedExhausted = exhaustedWindows.filter((w) => entry.matches(w.id));
              if (scopedExhausted.length === 0) continue;
              const blockingResetMs = Math.max(
                ...scopedExhausted.map((w) => Date.parse(w.resetsAt!)),
              );
              const fireAtMs =
                blockingResetMs + sniperJitterMs(member.provider.driver, member.identityKey);
              const probeKey = `${member.instanceId}:${entry.scopeName}:${limits.checkedAt}:${blockingResetMs}`;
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
                  if (!triggeredMemberProbe) {
                    triggeredMemberProbe = true;
                    yield* Ref.update(sniperProbeStartedAtRef, (current) => {
                      const next = new Map(current);
                      next.set(member.instanceId, nowMs);
                      return next;
                    });
                    yield* providerRegistry
                      .refreshUsageLimits(member.instanceId, { fresh: true })
                      .pipe(Effect.ignore, Effect.forkIn(scope));
                    wokeAny = true;
                  }
                }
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
        yield* Effect.raceFirst(
          Effect.sleep(Duration.millis(sleepMs)),
          Deferred.await(wakeDeferred),
        );
      }
    }).pipe(Effect.ignoreCause({ log: true }));

    yield* forkParked(sniperLoop);
  }),
);
