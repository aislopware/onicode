import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { ThreadId } from "@onicode/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@onicode/contracts/providerInstance";
import { ProviderPoolId, type ProviderPoolMemberTier } from "@onicode/contracts/providerPool";
import type { ServerProvider } from "@onicode/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@onicode/contracts/settings";
import * as ProviderHost from "@onicode/provider-core/server/ProviderHost";
import { resolveUsageLimitsAfterProbe } from "@onicode/provider-core/server/usageLimits";
import { applyServerSettingsPatch } from "@onicode/shared/serverSettings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect } from "vite-plus/test";

import { ServerSettingsService } from "../serverSettings.ts";
import * as PoolHealthTracker from "./PoolHealthTracker.ts";
import * as ProviderPoolRouter from "./ProviderPoolRouter.ts";
import { ProviderRegistry } from "./ProviderRegistry.ts";

const NOW = Date.parse("2026-12-22T07:37:53.000Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const MODEL = "claude-opus-5-5";
const POOL = ProviderPoolId.make("claude-managed");
const OTHER_POOL = ProviderPoolId.make("claude-spare");
const id = ProviderInstanceId.make;
const auto = { mode: "auto", poolId: POOL } as const;
const pinned = { mode: "pinned", poolId: POOL } as const;
const threadId = ThreadId.make("thread-1");
const on = (instanceId: string) => ({ instanceId: id(instanceId), model: MODEL });

interface Account {
  readonly id: string;
  readonly tier?: ProviderPoolMemberTier;
  readonly used?: number;
  readonly pool?: ProviderPoolId | null;
  readonly driver?: string;
  readonly maxConcurrentRuns?: number;
}

const makeProvider = (account: Account): ServerProvider =>
  ({
    instanceId: id(account.id),
    driver: ProviderDriverKind.make(account.driver ?? "claudeAgent"),
    displayName: account.id,
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated", type: "oauth-personal", email: `${account.id}@example.com` },
    ...(account.driver === undefined
      ? { managedPool: { pool: account.id, egressZone: "default" } }
      : {}),
    models: [{ slug: MODEL, name: MODEL, isCustom: false }],
    usageLimits: {
      checkedAt: iso(NOW),
      windows: [
        {
          id: account.driver === "antigravity" ? "3p-5h" : "five_hour",
          kind: "session",
          label: "5-hour",
          usedPercent: account.used ?? 10,
          windowDurationMins: 300,
          resetsAt: iso(NOW + 2 * HOUR),
        },
      ],
    },
  }) as unknown as ServerProvider;

/** The user's own setup: AU first, Main and Team in reserve. */
const CLAUDE: ReadonlyArray<Account> = [
  { id: "claudeAu", tier: "balanced" },
  { id: "claudeAgent", tier: "reserve" },
  { id: "claudeTeam", tier: "reserve" },
];

const withRouter = <A, E>(
  accounts: ReadonlyArray<Account>,
  test: (
    router: ProviderPoolRouter.ProviderPoolRouter["Service"],
    providers: Ref.Ref<ReadonlyArray<ServerProvider>>,
  ) => Effect.Effect<A, E>,
  options: {
    readonly autoFailover?: boolean;
    readonly mode?: "manual";
    /** Accounts a pool still lists after they were deleted from the settings. */
    readonly deleted?: ReadonlyArray<string>;
  } = {},
) =>
  Effect.gen(function* () {
    const providers = yield* Ref.make<ReadonlyArray<ServerProvider>>(accounts.map(makeProvider));
    const pools = new Map<ProviderPoolId, Array<Account>>();
    for (const account of accounts) {
      if (account.pool === null) continue;
      const poolId = account.pool ?? POOL;
      pools.set(poolId, [...(pools.get(poolId) ?? []), account]);
    }
    const settings = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      providerInstances: Object.fromEntries(
        accounts
          .filter((account) => !options.deleted?.includes(account.id))
          .map((account) => [
            account.id,
            { driver: ProviderDriverKind.make(account.driver ?? "claudeAgent"), enabled: true },
          ]),
      ),
      providerPools: Object.fromEntries(
        [...pools].map(([poolId, members]) => [
          poolId,
          {
            driver: ProviderDriverKind.make(members[0]!.driver ?? "claudeAgent"),
            mode: options.mode ?? ("balanced_headroom" as const),
            autoFailover: options.autoFailover ?? true,
            allowCrossZoneSpillover: true,
            members: members.map((account) => ({
              instanceId: id(account.id),
              role: "primary" as const,
              tier: account.tier ?? ("balanced" as const),
              ...(account.maxConcurrentRuns === undefined
                ? {}
                : { maxConcurrentRuns: account.maxConcurrentRuns }),
            })),
          },
        ]),
      ),
    });
    const deps = Layer.mergeAll(
      Layer.succeed(ServerSettingsService, {
        getSettings: Effect.succeed(settings),
      } as unknown as typeof ServerSettingsService.Service),
      Layer.succeed(ProviderRegistry, {
        getProviders: Ref.get(providers),
        refreshUsageLimits: () => Effect.void,
      } as unknown as typeof ProviderRegistry.Service),
      Layer.succeed(ProviderHost.ProviderHost, {
        paths: { providerStatusCacheDir: "/tmp" },
      } as unknown as typeof ProviderHost.ProviderHost.Service),
      NodeServices.layer,
      PoolHealthTracker.layer,
    );
    yield* TestClock.setTime(NOW);
    return yield* Effect.gen(function* () {
      return yield* test(yield* ProviderPoolRouter.ProviderPoolRouter, providers);
    }).pipe(Effect.provide(ProviderPoolRouter.layer.pipe(Layer.provideMerge(deps))));
  });

const quota = (instanceId: string, resetInMs: number, failedAtMs = NOW) =>
  ({
    instanceId: id(instanceId),
    model: MODEL,
    kind: "quota",
    failedAtMs,
    resetAtMs: NOW + resetInMs,
  }) as const;

describe("ProviderPoolRouter failover", () => {
  it.effect("counts an account closure once, by driver and kind and never by account", () =>
    withRouter(CLAUDE, (router) =>
      Effect.gen(function* () {
        const closures = Metric.snapshot.pipe(
          Effect.map((metrics) =>
            metrics.flatMap((entry) =>
              entry.id === "oni_pool_account_closures_total" && entry.type === "Counter"
                ? [{ labels: entry.attributes, count: Number(entry.state.count) }]
                : [],
            ),
          ),
        );
        const count = Effect.map(closures, (entries) =>
          entries.reduce((sum, entry) => sum + entry.count, 0),
        );
        const before = yield* count;
        yield* router.recordFailure(quota("claudeAu", HOUR));
        yield* router.recordFailure(quota("claudeAu", HOUR));
        yield* router.recordFailure(quota("claudeAu", 2 * HOUR, NOW + 1));
        expect((yield* count) - before).toBe(1);
        expect((yield* closures).map((entry) => entry.labels)).toEqual([
          { driver: "claudeAgent", kind: "quota_hard" },
        ]);
      }),
    ),
  );

  it.effect("moves an Auto thread to the next account and back to the first that recovers", () =>
    withRouter(CLAUDE, (router) =>
      Effect.gen(function* () {
        yield* router.recordFailure(quota("claudeAu", HOUR));
        const first = yield* router.selectFailoverTarget({
          currentSelection: on("claudeAu"),
          accountRouting: auto,
        });
        expect(first).toMatchObject({ targetInstanceId: "claudeAgent", sameAccountResume: false });

        yield* router.recordFailure(quota("claudeAgent", 3 * HOUR));
        yield* router.recordFailure(quota("claudeTeam", 4 * HOUR));
        const stranded = { currentSelection: on("claudeTeam"), accountRouting: auto };
        expect(yield* router.selectFailoverTarget(stranded)).toBeNull();
        expect(
          yield* router.earliestResetForPool({
            currentInstanceId: id("claudeTeam"),
            model: MODEL,
            accountRouting: auto,
          }),
        ).toMatchObject({ instanceId: "claudeAu" });

        // The thread already ran on AU, which once kept it from ever going back.
        yield* TestClock.setTime(NOW + HOUR);
        expect(yield* router.selectFailoverTarget(stranded)).toMatchObject({
          targetInstanceId: "claudeAu",
        });
      }),
    ),
  );

  it.effect("never moves a pinned thread or one whose pool has failover off", () =>
    Effect.gen(function* () {
      yield* withRouter(CLAUDE, (router) =>
        Effect.gen(function* () {
          yield* router.recordFailure(quota("claudeAu", HOUR));
          expect(
            yield* router.selectFailoverTarget({
              currentSelection: on("claudeAu"),
              accountRouting: pinned,
            }),
          ).toBeNull();
        }),
      );
      yield* withRouter(
        CLAUDE,
        (router) =>
          Effect.gen(function* () {
            yield* router.recordFailure(quota("claudeAu", HOUR));
            const input = { currentSelection: on("claudeAu"), accountRouting: auto };
            expect(yield* router.selectFailoverTarget(input)).toBeNull();
          }),
        { autoFailover: false },
      );
    }),
  );

  it.effect("resumes on the same account when it is the best one again", () =>
    withRouter(CLAUDE, (router) =>
      Effect.gen(function* () {
        yield* router.recordFailure(quota("claudeAu", 30 * MINUTE));
        yield* TestClock.setTime(NOW + 30 * MINUTE);
        expect(
          yield* router.selectFailoverTarget({
            currentSelection: on("claudeAu"),
            accountRouting: auto,
          }),
        ).toMatchObject({ targetInstanceId: "claudeAu", sameAccountResume: true });
        expect(
          yield* router.selectFailoverTarget({
            currentSelection: on("claudeAu"),
            accountRouting: auto,
            excludeCurrent: true,
          }),
        ).toMatchObject({ targetInstanceId: "claudeAgent" });
      }),
    ),
  );

  it.effect("tells a pinned or unpooled thread when its own account is back", () =>
    withRouter([...CLAUDE, { id: "claudeSolo", pool: null }], (router) =>
      Effect.gen(function* () {
        const ready = () => router.accountReadiness({ instanceId: id("claudeSolo"), model: MODEL });
        expect(yield* ready()).toEqual({ ready: true, readyAtMs: null });
        yield* router.recordFailure(quota("claudeSolo", HOUR));
        expect(yield* ready()).toEqual({ ready: false, readyAtMs: NOW + HOUR });
        yield* TestClock.setTime(NOW + HOUR);
        expect(yield* ready()).toEqual({ ready: true, readyAtMs: null });
      }),
    ),
  );
});

describe("ProviderPoolRouter thread routing", () => {
  it.effect("routes a thread by the pool its account is in, not by an old pool id", () =>
    withRouter(
      [...CLAUDE, { id: "spare1", pool: OTHER_POOL }, { id: "spare2", pool: OTHER_POOL }],
      (router) =>
        Effect.gen(function* () {
          yield* router.recordFailure(quota("spare1", HOUR));
          const next = yield* router.selectForNextTurn({
            threadId,
            modelSelection: on("spare1"),
            accountRouting: auto,
          });
          expect(next).toMatchObject({
            modelSelection: { instanceId: "spare2" },
            accountRouting: { mode: "auto", poolId: OTHER_POOL },
          });
        }),
    ),
  );

  it.effect("keeps a warm thread on a busy account and one whose status has not loaded", () =>
    withRouter([{ ...CLAUDE[0]!, maxConcurrentRuns: 1 }, CLAUDE[1]!], (router, providers) =>
      Effect.gen(function* () {
        const next = router.selectForNextTurn({
          threadId,
          modelSelection: on("claudeAu"),
          accountRouting: auto,
          activeRunsByInstance: new Map([[id("claudeAu"), 4]]),
        });
        expect(yield* next).toMatchObject({ switched: false });
        yield* Ref.update(providers, (current) =>
          current.map((entry) =>
            entry.instanceId === "claudeAu"
              ? { ...entry, auth: { ...entry.auth, status: "unknown" as const } }
              : entry,
          ),
        );
        expect(yield* next).toMatchObject({ switched: false });
        yield* Ref.update(providers, (current) =>
          current.filter((entry) => entry.instanceId !== "claudeAu"),
        );
        expect(yield* next).toMatchObject({ switched: false });
      }),
    ),
  );

  it.effect("a built-in pool of two still routes its thread when one signs out or is removed", () =>
    Effect.gen(function* () {
      for (const change of ["signed out", "removed"]) {
        yield* withRouter(
          CLAUDE.slice(0, 2).map((account) => ({ ...account, pool: null })),
          (router, providers) =>
            Effect.gen(function* () {
              yield* Ref.update(providers, (current) =>
                change === "removed"
                  ? current.filter((entry) => entry.instanceId !== "claudeAu")
                  : current.map((entry) =>
                      entry.instanceId === "claudeAu"
                        ? { ...entry, auth: { status: "unauthenticated" as const } }
                        : entry,
                    ),
              );
              expect(
                yield* router.routeFor({ instanceId: id("claudeAu"), accountRouting: auto }),
              ).toMatchObject({ mode: "auto" });
              expect(
                yield* router.selectForNextTurn({
                  threadId,
                  modelSelection: on("claudeAu"),
                  accountRouting: auto,
                }),
              ).toMatchObject({ switched: true, modelSelection: on("claudeAgent") });
              expect(yield* router.listEffectivePools()).toEqual([]);
              yield* router.recordFailure(quota("claudeAgent", HOUR));
              expect(
                yield* router.earliestResetForPool({
                  currentInstanceId: id("claudeAgent"),
                  model: MODEL,
                  accountRouting: auto,
                }),
              ).toMatchObject({ resetsAt: iso(NOW + HOUR) });
            }),
          { deleted: change === "removed" ? ["claudeAu"] : [] },
        );
      }
    }),
  );

  it.effect("a signed-out account is not ready and names no time", () =>
    withRouter(CLAUDE, (router, providers) =>
      Effect.gen(function* () {
        yield* Ref.update(providers, (current) =>
          current.map((entry) => ({ ...entry, auth: { status: "unauthenticated" as const } })),
        );
        expect(
          yield* router.accountReadiness({ instanceId: id("claudeAu"), model: MODEL }),
        ).toEqual({ ready: false, readyAtMs: null });
      }),
    ),
  );

  it.effect("moves a thread whose account was deleted", () =>
    withRouter(
      CLAUDE,
      (router, providers) =>
        Effect.gen(function* () {
          yield* Ref.update(providers, (current) =>
            current.filter((entry) => entry.instanceId !== "claudeAu"),
          );
          expect(
            yield* router.selectForNextTurn({
              threadId,
              modelSelection: on("claudeAu"),
              accountRouting: auto,
              promptCacheExpiresAtMs: NOW + HOUR,
            }),
          ).toMatchObject({ switched: true, forced: true, modelSelection: on("claudeAgent") });
        }),
      { deleted: ["claudeAu"] },
    ),
  );

  it.effect("a built-in pool keeps a warm thread while its account's status loads", () =>
    withRouter(
      CLAUDE.map((account) => ({ ...account, pool: null })),
      (router, providers) =>
        Effect.gen(function* () {
          const setAuth = (status: "unknown" | "unauthenticated") =>
            Ref.update(providers, (current) =>
              current.map((entry) =>
                entry.instanceId === "claudeAu"
                  ? { ...entry, auth: { ...entry.auth, status } }
                  : entry,
              ),
            );
          const next = router.selectForNextTurn({
            threadId,
            modelSelection: on("claudeAu"),
            accountRouting: auto,
            promptCacheExpiresAtMs: NOW + HOUR,
          });
          yield* setAuth("unknown");
          expect(yield* next).toMatchObject({ switched: false });
          yield* setAuth("unauthenticated");
          expect(yield* next).toMatchObject({ switched: true, forced: true });
        }),
    ),
  );

  it.effect("keeps a thread on a second instance of an account the pool lists", () =>
    withRouter(CLAUDE, (router, providers) =>
      Effect.gen(function* () {
        yield* Ref.update(providers, (current) => [
          ...current,
          { ...current[0]!, instanceId: id("claudeAuTwin") },
        ]);
        const next = yield* router.selectForNextTurn({
          threadId,
          modelSelection: on("claudeAuTwin"),
          accountRouting: auto,
        });
        expect(next).toMatchObject({ switched: false });
      }),
    ),
  );

  it.effect("a manual pool never moves a thread that was Auto in another pool", () =>
    withRouter(
      CLAUDE,
      (router) =>
        Effect.gen(function* () {
          yield* router.recordFailure(quota("claudeAu", HOUR));
          const next = (poolId: ProviderPoolId) =>
            router.selectForNextTurn({
              threadId,
              modelSelection: on("claudeAu"),
              accountRouting: { mode: "auto", poolId },
            });
          expect(yield* next(OTHER_POOL)).toMatchObject({ switched: false });
          expect(yield* next(POOL)).toMatchObject({ switched: true });
        }),
      { mode: "manual" },
    ),
  );

  it.effect("a usage answer that leaves out the spent window does not open the account", () =>
    withRouter(CLAUDE, (router, providers) =>
      Effect.gen(function* () {
        yield* router.recordFailure(quota("claudeAu", 5 * HOUR));
        const window = (windowId: string, usedPercent: number) => ({
          id: windowId,
          label: windowId,
          kind: "weekly" as const,
          usedPercent,
          resetsAt: iso(NOW + 5 * HOUR),
        });
        yield* TestClock.adjust("20 minutes");
        const provider = (yield* Ref.get(providers))[0]!;
        const published = {
          checkedAt: iso(NOW - MINUTE),
          windows: [window("five_hour", 15), window("seven_day", 99)],
        };
        const report = (windows: typeof published.windows) =>
          router.recordUsageObservation({
            ...provider,
            usageLimits: resolveUsageLimitsAfterProbe({
              published,
              probed: { checkedAt: iso(NOW + 20 * MINUTE), windows },
              keepMissingWindows: true,
            })!,
          });
        const ready = router
          .accountReadiness({ instanceId: id("claudeAu"), model: MODEL })
          .pipe(Effect.map((readiness) => readiness.ready));
        yield* report([window("five_hour", 15)]);
        expect(yield* ready).toBe(false);
        yield* report([window("five_hour", 15), window("seven_day", 20)]);
        expect(yield* ready).toBe(true);
      }),
    ),
  );

  it.effect("leaves pinned threads and explicit accounts exactly as they are", () =>
    withRouter(CLAUDE, (router) =>
      Effect.gen(function* () {
        yield* router.recordFailure(quota("claudeTeam", HOUR));
        const input = { modelSelection: on("claudeTeam"), accountRouting: pinned };
        const kept = { modelSelection: on("claudeTeam"), accountRouting: pinned, switched: false };
        expect(yield* router.selectForNextTurn({ threadId, ...input })).toMatchObject(kept);
        expect(yield* router.selectForNewThread(input)).toMatchObject(kept);
        expect(
          yield* router.selectForDelegation({
            preferredInstanceId: id("claudeTeam"),
            accountRouting: pinned,
          }),
        ).toBeNull();
      }),
    ),
  );

  it.effect("delegates only within the requested provider", () =>
    withRouter(
      [
        ...CLAUDE,
        { id: "agy1", driver: "antigravity", pool: OTHER_POOL },
        { id: "agy2", driver: "antigravity", pool: OTHER_POOL },
      ],
      (router) =>
        Effect.gen(function* () {
          // The parent runs on Claude; its routing must not pick the child's provider.
          const picked = yield* router.selectForDelegation({
            driver: ProviderDriverKind.make("antigravity"),
            accountRouting: auto,
            model: MODEL,
          });
          expect(picked?.poolId).toBe(OTHER_POOL);
        }),
    ),
  );

  it.effect("spreads simultaneous picks inside a tier and counts each run once", () =>
    withRouter(
      ["a", "b", "c"].map((name) => ({ id: name })),
      (router) =>
        Effect.gen(function* () {
          const picks = yield* Effect.forEach(
            Array.from({ length: 9 }),
            () => router.selectForNewThread({ modelSelection: on("a") }),
            { concurrency: "unbounded" },
          );
          const counts = Map.groupBy(picks, (pick) => pick.modelSelection.instanceId);
          expect([...counts.values()].map((list) => list.length)).toEqual([3, 3, 3]);
          for (const pick of picks) yield* router.releaseReservation(pick.reservationId!);
          const next = yield* router.selectForNewThread({ modelSelection: on("c") });
          expect(next.modelSelection.instanceId).toBe("a");
        }),
    ),
  );
});
