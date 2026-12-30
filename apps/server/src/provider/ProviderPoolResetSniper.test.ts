import { expect, it } from "@effect/vitest";
import type { ProviderPoolMutationInput } from "@onicode/contracts/providerPool";
import type { ServerProvider } from "@onicode/contracts/server";
import {
  IMPLICIT_CLAUDE_PERSONAL_POOL_ID,
  providerAccountIdentityKey,
} from "@onicode/shared/providerPools";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import * as Pools from "../../testkit/AccountPools.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PoolHealthTracker from "./PoolHealthTracker.ts";
import * as ProviderPoolResetSniper from "./ProviderPoolResetSniper.ts";
import { ProviderInstanceRegistry } from "./ProviderInstanceRegistry.ts";
import { ProviderPoolRouter } from "./ProviderPoolRouter.ts";
import { ProviderRegistry } from "./ProviderRegistry.ts";

const { claudeAu, claudeTeam } = Pools.accounts;
const startMs = Date.parse("2026-12-22T07:00:00.000Z");
/** Lets the sniper's streams catch up. */
const settle = Effect.repeat(TestClock.adjust(0), { times: 10 });
const signedOut = (provider: ServerProvider): ServerProvider => ({
  ...provider,
  auth: { status: "unauthenticated" },
});

/** The sniper over scripted provider snapshots and a recording router. */
const setup = Effect.fn("test.sniper.setup")(function* (
  initial: ReadonlyArray<ServerProvider>,
  members: ReadonlyArray<ServerProvider>,
  otherPool: ReadonlyArray<ServerProvider> = [],
) {
  yield* TestClock.setTime(startMs);
  const providers = yield* Ref.make(initial);
  const snapshots = yield* PubSub.unbounded<ReadonlyArray<ServerProvider>>();
  const log: Array<string> = [];
  const signIn = yield* SubscriptionRef.make({ phase: "succeeded" });
  const instance = { auth: { subscribe: () => SubscriptionRef.changes(signIn) } };
  const services = yield* Layer.build(
    ProviderPoolResetSniper.layer.pipe(
      Layer.provideMerge(PoolHealthTracker.layer),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(ProviderRegistry, {
            getProviders: Ref.get(providers),
            streamChanges: Stream.fromPubSub(snapshots),
            refreshUsageLimits: (instanceId: string) =>
              Effect.sync(() => log.push(`read ${instanceId}`)),
          } as unknown as typeof ProviderRegistry.Service),
          Layer.succeed(ProviderInstanceRegistry, {
            getInstance: () => Effect.succeed(instance),
            streamChanges: Stream.never,
          } as unknown as typeof ProviderInstanceRegistry.Service),
          Layer.succeed(ProviderPoolRouter, {
            clearAuthBroken: (instanceId: string) =>
              Effect.sync(() => log.push(`signed in ${instanceId}`)),
            recordUsageObservation: () => Effect.void,
            mutatePool: (mutation: ProviderPoolMutationInput) =>
              Effect.sync(() =>
                log.push(`${mutation.op} ${"instanceId" in mutation ? mutation.instanceId : ""}`),
              ),
          } as unknown as typeof ProviderPoolRouter.Service),
          Layer.succeed(Scheduler.Scheduler, {
            kick: (name: string) => Effect.sync(() => log.push(`kick ${name}`)),
            register: () => Effect.void,
          } as unknown as typeof Scheduler.Scheduler.Service),
          ServerSettings.layerTest({
            providerInstances: Pools.settings.providerInstances,
            providerPools: {
              [IMPLICIT_CLAUDE_PERSONAL_POOL_ID]: {
                driver: claudeAu.driver,
                members: members.map(({ instanceId }) => ({ instanceId, tier: "balanced" })),
              },
              [Pools.claudePoolId]: {
                driver: claudeAu.driver,
                members: otherPool.map(({ instanceId }) => ({ instanceId, tier: "balanced" })),
              },
            },
          }).pipe(Layer.orDie),
        ),
      ),
    ),
  );
  yield* settle;
  return {
    log,
    signIn: (phase: string) => SubscriptionRef.set(signIn, { phase }).pipe(Effect.andThen(settle)),
    tracker: yield* PoolHealthTracker.PoolHealthTracker.pipe(Effect.provide(services)),
    publish: (next: ReadonlyArray<ServerProvider>) =>
      Ref.set(providers, next).pipe(
        Effect.andThen(PubSub.publish(snapshots, next)),
        Effect.andThen(TestClock.adjust(0)),
      ),
  };
});

it.effect("reads usage and wakes recovery once, just after a closed account's reset", () =>
  Effect.gen(function* () {
    const { log, tracker } = yield* setup([claudeAu, claudeTeam], [claudeAu, claudeTeam]);
    yield* tracker.recordFailure({
      identityKey: providerAccountIdentityKey(claudeAu),
      scope: "claude:opus",
      kind: "quota",
      failedAtMs: startMs,
      resetAtMs: startMs + 3_600_000,
    });
    yield* TestClock.adjust("1 hour");
    expect(log).toEqual([]);
    yield* TestClock.adjust("10 seconds");
    expect(log).toEqual(["read claudeAu", "kick usage-limit-recovery"]);
    yield* TestClock.adjust("6 hours");
    expect(log).toHaveLength(2);
  }),
);

it.effect("follows a window that is spent without any refusal", () =>
  Effect.gen(function* () {
    const spent: ServerProvider = {
      ...claudeTeam,
      usageLimits: {
        checkedAt: "2026-12-22T07:00:00.000Z",
        windows: [
          {
            id: "five_hour",
            kind: "session",
            label: "5h",
            usedPercent: 100,
            resetsAt: DateTime.formatIso(DateTime.makeUnsafe(startMs + 1_800_000)),
          },
        ],
      },
    };
    const { log } = yield* setup([claudeAu, spent], [claudeAu, claudeTeam]);
    yield* TestClock.adjust("31 minutes");
    expect(log).toEqual(["read claudeTeam", "kick usage-limit-recovery"]);
  }),
);

it.effect("enrolls an account on sign-in only, and never the same account twice", () =>
  Effect.gen(function* () {
    const sameAccount: ServerProvider = {
      ...Pools.accounts.claudeReserve,
      auth: claudeAu.auth,
    };
    const { log, publish } = yield* setup([], [claudeAu]);
    // The first snapshot after a start is loading, not signing in.
    yield* publish([claudeAu, claudeTeam, sameAccount]);
    expect(log).toEqual([]);
    yield* publish([claudeAu, signedOut(claudeTeam), signedOut(sameAccount)]);
    yield* publish([claudeAu, claudeTeam, sameAccount]);
    expect(log).toEqual([
      "signed in claudeTeam",
      "signed in claudeAgent",
      "enrollMember claudeTeam",
    ]);
  }),
);

it.effect("opens a refused account when its user signs in to it again", () =>
  Effect.gen(function* () {
    const { log, tracker, signIn } = yield* setup([claudeAu, claudeTeam], [claudeAu, claudeTeam]);
    // It keeps reading as signed in, so only the sign-in says anything new.
    yield* tracker.recordFailure({
      identityKey: providerAccountIdentityKey(claudeAu),
      scope: "claude",
      kind: "auth",
      failedAtMs: startMs,
    });
    yield* TestClock.adjust(0);
    yield* signIn("waiting");
    expect(log).toEqual([]);
    yield* signIn("succeeded");
    expect(log).toEqual(["signed in claudeAu"]);
  }),
);

it.effect("knows a refused account whose status loads later, and hears its sign-in just once", () =>
  Effect.gen(function* () {
    const loading: ServerProvider = { ...claudeAu, auth: { status: "unknown" } };
    const { log, tracker, signIn, publish } = yield* setup(
      [loading, claudeTeam],
      [claudeAu, claudeTeam],
    );
    const refuse = (provider: ServerProvider, kind: "auth" | "limit") =>
      tracker.recordFailure({
        identityKey: providerAccountIdentityKey(provider),
        scope: "claude",
        kind,
        failedAtMs: startMs,
      });
    yield* refuse(claudeAu, "auth");
    yield* settle;
    yield* publish([claudeAu, claudeTeam]);
    yield* settle;
    yield* signIn("waiting");
    // News of another account must not restart the watch.
    yield* refuse(claudeTeam, "limit");
    yield* signIn("succeeded");
    yield* refuse(claudeTeam, "auth");
    yield* settle;
    expect(log.filter((entry) => entry.startsWith("signed in"))).toEqual(["signed in claudeAu"]);
  }),
);

it.effect("enrolls no account the user keeps elsewhere, and none into a pool they emptied", () =>
  Effect.gen(function* () {
    for (const [members, otherPool] of [
      [[claudeAu], [claudeTeam]],
      [[], []],
    ] as const) {
      const { log, publish } = yield* setup([claudeAu, signedOut(claudeTeam)], members, otherPool);
      yield* publish([claudeAu, signedOut(claudeTeam)]);
      yield* publish([claudeAu, claudeTeam]);
      expect(log).toEqual(["signed in claudeTeam"]);
    }
  }),
);
