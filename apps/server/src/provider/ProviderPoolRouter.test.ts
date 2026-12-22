import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  type ModelSelection,
  ProviderDriverKind,
  ProviderInstanceEnvironmentVariableName,
  ProviderInstanceId,
  ProviderPoolId,
  type ProviderPoolMutationInput,
  type ServerProvider,
  type ServerSettings,
  type ServerSettingsPatch,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@onicode/contracts";
import * as ProviderHost from "@onicode/provider-core/server/ProviderHost";
import {
  applyProviderPoolMutation,
  IMPLICIT_ANTIGRAVITY_POOL_ID,
  IMPLICIT_CLAUDE_MANAGED_POOL_ID,
  providerAccountIdentityKey,
} from "@onicode/shared/providerPools";
import { applyServerSettingsPatch } from "@onicode/shared/serverSettings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect } from "vite-plus/test";

import {
  type ProviderSetupPlan,
  ServerSettingsService,
  applyProviderInstanceMutation,
} from "../serverSettings.ts";
import * as PoolHealthTrackerModule from "./PoolHealthTracker.ts";
import * as ProviderPoolRouter from "./ProviderPoolRouter.ts";
import { ProviderRegistry } from "./ProviderRegistry.ts";

const TEST_NOW_ISO = "2026-07-01T09:00:00.000Z";
const TEST_NOW_MS = Date.parse(TEST_NOW_ISO);

function makeProvider(input: {
  readonly instanceId: string;
  readonly driver: "claudeAgent" | "antigravity" | "codex";
  readonly displayName?: string;
  readonly usedPercent?: number;
  readonly resetsAt?: string;
  readonly weeklyUsedPercent?: number;
  readonly weeklyResetsAt?: string;
  readonly checkedAt?: string;
  readonly email?: string;
  readonly managedPool?: {
    readonly pool: string;
    readonly egressZone: string;
    readonly serverUrl?: string;
  };
  readonly authType?: string;
}): ServerProvider {
  const checkedAt = input.checkedAt ?? TEST_NOW_ISO;
  const windows: Array<Record<string, unknown>> = [];
  if (input.usedPercent !== undefined) {
    windows.push({
      id: input.driver === "antigravity" ? "gemini-5h" : "five_hour",
      kind: "session",
      label: "5-hour",
      usedPercent: input.usedPercent,
      windowDurationMins: 300,
      ...(input.resetsAt ? { resetsAt: input.resetsAt } : {}),
    });
  }
  if (input.weeklyUsedPercent !== undefined) {
    windows.push({
      id: input.driver === "antigravity" ? "gemini-weekly" : "seven_day",
      kind: "weekly",
      label: "Weekly",
      usedPercent: input.weeklyUsedPercent,
      windowDurationMins: 10_080,
      ...(input.weeklyResetsAt ? { resetsAt: input.weeklyResetsAt } : {}),
    });
  }
  return {
    instanceId: ProviderInstanceId.make(input.instanceId),
    driver: ProviderDriverKind.make(input.driver),
    displayName: input.displayName ?? input.instanceId,
    enabled: true,
    installed: true,
    status: "ready",
    auth: {
      status: "authenticated",
      ...(input.email ? { email: input.email } : {}),
      ...(input.authType ? { type: input.authType } : {}),
    },
    ...(input.managedPool
      ? {
          managedPool: {
            pool: input.managedPool.pool,
            egressZone: input.managedPool.egressZone,
            ...(input.managedPool.serverUrl ? { serverUrl: input.managedPool.serverUrl } : {}),
          },
        }
      : {}),
    models:
      input.driver === "claudeAgent"
        ? [{ slug: "claude-opus-5-5", name: "Claude Opus 5.5", isCustom: false }]
        : [{ slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false }],
    ...(windows.length > 0
      ? {
          usageLimits: {
            checkedAt,
            windows,
          },
        }
      : {}),
  } as unknown as ServerProvider;
}

function makeTestLayer(input: {
  readonly initialSettings?: ServerSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly providersRef?: Ref.Ref<ReadonlyArray<ServerProvider>>;
  readonly mockManagedStatusJson?: string;
  readonly cacheDir?: string;
}) {
  return Layer.unwrap(
    Effect.gen(function* () {
      const settingsRef = yield* Ref.make(input.initialSettings ?? DEFAULT_SERVER_SETTINGS);
      const liveProvidersRef =
        input.providersRef ?? (yield* Ref.make<ReadonlyArray<ServerProvider>>(input.providers));
      const settingsLayer = Layer.succeed(ServerSettingsService, {
        getSettings: Ref.get(settingsRef),
        updateSettings: (patch: ServerSettingsPatch) =>
          Ref.updateAndGet(settingsRef, (current) => applyServerSettingsPatch(current, patch)),
        updateProviderInstance: (mutation: Parameters<typeof applyProviderInstanceMutation>[1]) =>
          Ref.updateAndGet(settingsRef, (current) =>
            applyProviderInstanceMutation(current, mutation),
          ),
        updateProviderSetup: <A>(plan: (current: ServerSettings) => ProviderSetupPlan<A>) =>
          Ref.modify(settingsRef, (current) => {
            const { instances, providerPools, result } = plan(current);
            const next = instances.reduce(
              (settings, { instanceId, instance }) =>
                applyProviderInstanceMutation(settings, {
                  operation: "upsert",
                  instanceId,
                  instance,
                }),
              current,
            );
            return [result, { ...next, providerPools }];
          }),
        mutateProviderPool: (
          mutation: ProviderPoolMutationInput,
          providers?: ReadonlyArray<ServerProvider>,
        ) =>
          Effect.gen(function* () {
            let computedPoolId: ProviderPoolId | null = null;
            const after = yield* Ref.updateAndGet(settingsRef, (current) => {
              const mutated = applyProviderPoolMutation({
                providerPools: current.providerPools,
                mutation,
                providers,
              });
              computedPoolId = mutated.poolId;
              return { ...current, providerPools: mutated.providerPools };
            });
            const poolId = computedPoolId!;
            return {
              poolId,
              pool: after.providerPools[poolId] ?? null,
              providerPools: after.providerPools,
            };
          }),
      } as unknown as typeof ServerSettingsService.Service);
      const registryLayer = Layer.succeed(ProviderRegistry, {
        getProviders: Ref.get(liveProvidersRef),
        refresh: () => Ref.get(liveProvidersRef),
        refreshUsageLimits: () => Effect.void,
      } as unknown as typeof ProviderRegistry.Service);
      const hostLayer = Layer.succeed(ProviderHost.ProviderHost, {
        paths: {
          stateDir: input.cacheDir ?? "/tmp/onicode-test-state",
          providerStatusCacheDir: input.cacheDir ?? "/tmp/onicode-test-cache",
        },
      } as unknown as typeof ProviderHost.ProviderHost.Service);
      const encoder = new TextEncoder();
      const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, {
        spawn: () =>
          Effect.succeed({
            stdout: Stream.fromIterable([encoder.encode(input.mockManagedStatusJson ?? "{}")]),
            stderr: Stream.empty,
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            kill: () => Effect.void,
          } as unknown as ChildProcessSpawner.ChildProcessHandle),
      } as unknown as typeof ChildProcessSpawner.ChildProcessSpawner.Service);
      const deps = Layer.mergeAll(
        settingsLayer,
        registryLayer,
        hostLayer,
        NodeServices.layer,
        spawnerLayer,
        PoolHealthTrackerModule.layer,
      );
      return Layer.merge(deps, ProviderPoolRouter.layer.pipe(Layer.provide(deps)));
    }),
  );
}

describe("ProviderPoolRouter", () => {
  it.effect(
    "spreads 20 simultaneous delegates evenly across pool accounts via atomic reservations",
    () => {
      const providers = [
        makeProvider({
          instanceId: "antigravity",
          driver: "antigravity",
          email: "a@example.com",
          usedPercent: 10,
        }),
        makeProvider({
          instanceId: "antigravity-2",
          driver: "antigravity",
          email: "b@example.com",
          usedPercent: 10,
        }),
        makeProvider({
          instanceId: "antigravity-3",
          driver: "antigravity",
          email: "c@example.com",
          usedPercent: 10,
        }),
        makeProvider({
          instanceId: "antigravity-4",
          driver: "antigravity",
          email: "d@example.com",
          usedPercent: 10,
        }),
      ];

      return Effect.gen(function* () {
        yield* TestClock.setTime(TEST_NOW_MS);
        const router = yield* ProviderPoolRouter.ProviderPoolRouter;
        const selections = yield* Effect.all(
          Array.from({ length: 20 }, () =>
            router.selectForDelegation({
              driver: ProviderDriverKind.make("antigravity"),
              model: "gemini-4-neon",
            }),
          ),
          { concurrency: "unbounded" },
        );

        const counts = new Map<string, number>();
        for (const selection of selections) {
          expect(selection).not.toBeNull();
          const id = selection!.instanceId;
          counts.set(id, (counts.get(id) ?? 0) + 1);
        }

        expect(counts.get("antigravity")).toBe(5);
        expect(counts.get("antigravity-2")).toBe(5);
        expect(counts.get("antigravity-3")).toBe(5);
        expect(counts.get("antigravity-4")).toBe(5);

        yield* Effect.forEach(selections, (sel) => router.releaseReservation(sel!.reservationId), {
          discard: true,
        });
      }).pipe(Effect.provide(makeTestLayer({ providers })));
    },
  );

  it.effect(
    "enforces opt-in autoFailover, quota-only guard, same-egress-zone preference, and anti-ping-pong circuit breaker",
    () => {
      const providers = [
        makeProvider({
          instanceId: "claudeAgent",
          driver: "claudeAgent",
          usedPercent: 100,
          managedPool: { pool: "main", egressZone: "default", serverUrl: "https://scc.example" },
        }),
        makeProvider({
          instanceId: "claude-team",
          driver: "claudeAgent",
          usedPercent: 40,
          managedPool: { pool: "team", egressZone: "default", serverUrl: "https://scc.example" },
        }),
        makeProvider({
          instanceId: "claude-au",
          driver: "claudeAgent",
          usedPercent: 5,
          managedPool: { pool: "au", egressZone: "au", serverUrl: "https://scc.example" },
        }),
      ];
      const poolId = IMPLICIT_CLAUDE_MANAGED_POOL_ID;
      const settingsWithAutoFailover: ServerSettings = applyServerSettingsPatch(
        DEFAULT_SERVER_SETTINGS,
        {
          providerPools: {
            [poolId]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              mode: "priority_drain",
              autoFailover: true,
              preferSameEgressZone: true,
              allowCrossZoneSpillover: true,
              members: [
                { instanceId: ProviderInstanceId.make("claudeAgent"), role: "primary" },
                { instanceId: ProviderInstanceId.make("claude-team"), role: "primary" },
                { instanceId: ProviderInstanceId.make("claude-au"), role: "spillover" },
              ],
            },
          },
        },
      );
      const threadId = ThreadId.make("thread-failover-1");
      const currentSelection: ModelSelection = {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-5-5",
      };

      return Effect.gen(function* () {
        yield* TestClock.setTime(TEST_NOW_MS);
        const router = yield* ProviderPoolRouter.ProviderPoolRouter;

        const onThrottle = yield* router.selectFailoverTarget({
          threadId,
          currentSelection,
          accountRouting: { mode: "auto", poolId },
          limitKind: "throttle",
        });
        expect(onThrottle).toBeNull();

        const onPinned = yield* router.selectFailoverTarget({
          threadId,
          currentSelection,
          accountRouting: { mode: "pinned", poolId },
          limitKind: "quota",
        });
        expect(onPinned).toBeNull();

        const firstHop = yield* router.selectFailoverTarget({
          threadId,
          currentSelection,
          accountRouting: { mode: "auto", poolId },
          limitKind: "quota",
        });
        expect(firstHop?.targetInstanceId).toBe("claude-team");
        yield* router.recordFailoverHop({
          threadId,
          fromInstanceId: ProviderInstanceId.make("claudeAgent"),
          toInstanceId: ProviderInstanceId.make("claude-team"),
          fromZone: "default",
          toZone: "default",
        });

        const secondHop = yield* router.selectFailoverTarget({
          threadId,
          currentSelection: {
            instanceId: ProviderInstanceId.make("claude-team"),
            model: "claude-opus-5-5",
          },
          accountRouting: { mode: "auto", poolId },
          limitKind: "quota",
        });
        expect(secondHop?.targetInstanceId).toBe("claude-au");
        yield* router.recordFailoverHop({
          threadId,
          fromInstanceId: ProviderInstanceId.make("claude-team"),
          toInstanceId: ProviderInstanceId.make("claude-au"),
          fromZone: "default",
          toZone: "au",
        });

        const thirdHop = yield* router.selectFailoverTarget({
          threadId,
          currentSelection: {
            instanceId: ProviderInstanceId.make("claude-au"),
            model: "claude-opus-5-5",
          },
          accountRouting: { mode: "auto", poolId },
          limitKind: "quota",
        });
        expect(thirdHop).toBeNull();
      }).pipe(
        Effect.provide(
          makeTestLayer({
            initialSettings: settingsWithAutoFailover,
            providers,
          }),
        ),
      );
    },
  );

  it.effect("returns earliestResetForPool respecting egress-zone isolation", () => {
    const t0 = "2026-07-01T09:15:00.000Z";
    const t1 = "2026-07-01T09:30:00.000Z";
    const t2 = "2026-07-01T10:30:00.000Z";
    const providers = [
      makeProvider({
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        usedPercent: 100,
        resetsAt: t2,
        managedPool: { pool: "main", egressZone: "default" },
      }),
      makeProvider({
        instanceId: "claude-team",
        driver: "claudeAgent",
        usedPercent: 100,
        resetsAt: t1,
        managedPool: { pool: "team", egressZone: "default" },
      }),
      makeProvider({
        instanceId: "claude-au",
        driver: "claudeAgent",
        usedPercent: 100,
        resetsAt: t0,
        managedPool: { pool: "au", egressZone: "au" },
      }),
    ];

    return Effect.gen(function* () {
      yield* TestClock.setTime(TEST_NOW_MS);
      const router = yield* ProviderPoolRouter.ProviderPoolRouter;
      // Default hard zone isolation excludes claude-au ("au") and picks same-zone claude-team ("default").
      const sameZoneEarliest = yield* router.earliestResetForPool({
        currentInstanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-5-5",
      });
      expect(sameZoneEarliest).toEqual({
        poolId: IMPLICIT_CLAUDE_MANAGED_POOL_ID,
        resetsAt: t1,
        instanceId: ProviderInstanceId.make("claude-team"),
      });

      // Explicit allowCrossZoneSpillover includes claude-au ("au") at t0.
      const settingsService = yield* ServerSettingsService;
      yield* settingsService.updateSettings({
        providerPools: {
          [IMPLICIT_CLAUDE_MANAGED_POOL_ID]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            mode: "priority_drain",
            autoFailover: true,
            preferSameEgressZone: true,
            allowCrossZoneSpillover: true,
            members: [
              { instanceId: ProviderInstanceId.make("claudeAgent"), role: "primary" },
              { instanceId: ProviderInstanceId.make("claude-team"), role: "primary" },
              { instanceId: ProviderInstanceId.make("claude-au"), role: "spillover" },
            ],
          },
        },
      });
      const crossZoneEarliest = yield* router.earliestResetForPool({
        currentInstanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-5-5",
      });
      expect(crossZoneEarliest).toEqual({
        poolId: IMPLICIT_CLAUDE_MANAGED_POOL_ID,
        resetsAt: t0,
        instanceId: ProviderInstanceId.make("claude-au"),
      });
    }).pipe(Effect.provide(makeTestLayer({ providers })));
  });

  it.effect(
    "syncManagedClaudePools creates missing pool instances and preserves existing custom names",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "onicode-pool-sync-" });
        const fakeManagedBin = path.join(tmpDir, "claude");
        yield* fs.writeFileString(fakeManagedBin, "#!/bin/sh\n");
        yield* fs.chmod(fakeManagedBin, 0o755);
        yield* fs.writeFileString(path.join(tmpDir, ".claude-managed"), "");
        const initialSettings: ServerSettings = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
          providerInstances: {
            [ProviderInstanceId.make("claudeAgent")]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              config: { binaryPath: fakeManagedBin },
              enabled: true,
            },
            [ProviderInstanceId.make("claudeAu")]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              displayName: TrimmedNonEmptyString.make("My Custom AU"),
              accentColor: TrimmedNonEmptyString.make("#D97757"),
              environment: [
                {
                  name: ProviderInstanceEnvironmentVariableName.make("SCC_POOL"),
                  value: "au",
                  sensitive: false,
                },
              ],
              enabled: true,
            },
          },
        });
        const statusJson = JSON.stringify({
          serverUrl: "https://scc.example.com",
          launcherVersion: "0.1.123",
          pools: [
            {
              name: "main",
              kind: "personal",
              isDefault: true,
              egressZone: "default",
              countryCode: "VN",
              activeAccounts: 5,
            },
            {
              name: "team",
              kind: "team",
              isDefault: false,
              egressZone: "default",
              countryCode: "VN",
              activeAccounts: 1,
            },
            {
              name: "au",
              kind: "personal",
              isDefault: false,
              egressZone: "au",
              countryCode: "AU",
              activeAccounts: 1,
            },
          ],
        });

        yield* Effect.gen(function* () {
          yield* TestClock.setTime(TEST_NOW_MS);
          const router = yield* ProviderPoolRouter.ProviderPoolRouter;
          const settingsService = yield* ServerSettingsService;
          const result = yield* router.syncManagedClaudePools();

          expect(result.managed).toBe(true);
          expect(result.poolId).toBe(IMPLICIT_CLAUDE_MANAGED_POOL_ID);
          expect(result.pools).toHaveLength(3);

          const mainPool = result.pools.find((p) => p.pool === "main");
          const teamPool = result.pools.find((p) => p.pool === "team");
          const auPool = result.pools.find((p) => p.pool === "au");
          expect(mainPool?.instanceId).toBe("claudeAgent");
          expect(mainPool?.updated).toBe(true);
          expect(teamPool?.instanceId).toBe("claude-team");
          expect(teamPool?.created).toBe(true);
          expect(auPool?.instanceId).toBe("claudeAu");
          expect(auPool?.displayName).toBe("My Custom AU");
          expect(auPool?.created).toBe(false);
          expect(auPool?.updated).toBe(false);

          const updatedSettings = yield* settingsService.getSettings;
          const poolConfig = updatedSettings.providerPools[IMPLICIT_CLAUDE_MANAGED_POOL_ID];
          expect(poolConfig).toBeDefined();
          expect(poolConfig?.autoFailover).toBe(true);
          expect(poolConfig?.members.map((m) => m.instanceId)).toEqual([
            "claudeAgent",
            "claude-team",
            "claudeAu",
          ]);

          // Removing an account takes it out of its pool, so a new account with its ID starts fresh.
          const afterDelete = applyProviderInstanceMutation(updatedSettings, {
            operation: "remove",
            instanceId: ProviderInstanceId.make("claude-team"),
          });
          expect(
            afterDelete.providerPools[IMPLICIT_CLAUDE_MANAGED_POOL_ID]?.members.map(
              (m) => m.instanceId,
            ),
          ).toEqual(["claudeAgent", "claudeAu"]);
        }).pipe(
          Effect.provide(
            makeTestLayer({
              initialSettings,
              providers: [],
              mockManagedStatusJson: statusJson,
              cacheDir: tmpDir,
            }),
          ),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "enables autoFailover by default within the same egress zone while enforcing hard cross-zone isolation",
    () => {
      const providers = [
        makeProvider({
          instanceId: "claudeAgent",
          driver: "claudeAgent",
          usedPercent: 100,
          managedPool: { pool: "main", egressZone: "default" },
        }),
        makeProvider({
          instanceId: "claude-team",
          driver: "claudeAgent",
          usedPercent: 20,
          managedPool: { pool: "team", egressZone: "default" },
        }),
        makeProvider({
          instanceId: "claude-au",
          driver: "claudeAgent",
          usedPercent: 10,
          managedPool: { pool: "au", egressZone: "au" },
        }),
      ];
      return Effect.gen(function* () {
        yield* TestClock.setTime(TEST_NOW_MS);
        const router = yield* ProviderPoolRouter.ProviderPoolRouter;
        const poolId = ProviderPoolId.make("claude-managed");

        // Same egress zone fails over automatically out of the box (zero-config Auto!).
        const sameZone = yield* router.selectFailoverTarget({
          threadId: ThreadId.make("thread-default-on"),
          currentSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-opus-5-5",
          },
          accountRouting: { mode: "auto", poolId },
          limitKind: "quota",
        });
        expect(sameZone?.targetInstanceId).toBe("claude-team");

        // Cross-zone spillover (default -> au) is HARD-BLOCKED unless allowCrossZoneSpillover is opted in.
        const blockedCrossZone = yield* router.selectFailoverTarget({
          threadId: ThreadId.make("thread-zone-guard"),
          currentSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-opus-5-5",
          },
          accountRouting: { mode: "auto", poolId },
          limitKind: "quota",
          visitedInstanceIds: new Set([ProviderInstanceId.make("claude-team")]),
        });
        expect(blockedCrossZone).toBeNull();
      }).pipe(Effect.provide(makeTestLayer({ providers })));
    },
  );

  it.effect(
    "syncManagedClaudePools never overwrites claudeAgent when it is explicitly pinned to another pool",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "onicode-pool-pinned-" });
        const fakeManagedBin = path.join(tmpDir, "claude");
        yield* fs.writeFileString(fakeManagedBin, "#!/bin/sh\n");
        yield* fs.chmod(fakeManagedBin, 0o755);
        yield* fs.writeFileString(path.join(tmpDir, ".claude-managed"), "");
        const initialSettings: ServerSettings = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
          providerInstances: {
            [ProviderInstanceId.make("claudeAgent")]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              config: { binaryPath: fakeManagedBin },
              environment: [
                {
                  name: ProviderInstanceEnvironmentVariableName.make("SCC_POOL"),
                  value: "au",
                  sensitive: false,
                },
              ],
              enabled: true,
            },
          },
        });
        const statusJson = JSON.stringify({
          serverUrl: "https://scc.example.com",
          launcherVersion: "0.1.123",
          pools: [
            { name: "main", kind: "personal", isDefault: true, egressZone: "default" },
            { name: "au", kind: "personal", isDefault: false, egressZone: "au" },
          ],
        });

        yield* Effect.gen(function* () {
          yield* TestClock.setTime(TEST_NOW_MS);
          const router = yield* ProviderPoolRouter.ProviderPoolRouter;
          const settingsService = yield* ServerSettingsService;
          const result = yield* router.syncManagedClaudePools();

          const mainPool = result.pools.find((p) => p.pool === "main");
          const auPool = result.pools.find((p) => p.pool === "au");
          expect(mainPool?.instanceId).toBe("claude-main");
          expect(mainPool?.created).toBe(true);
          expect(auPool?.instanceId).toBe("claudeAgent");
          expect(auPool?.created).toBe(false);
          expect(auPool?.updated).toBe(false);

          const updatedSettings = yield* settingsService.getSettings;
          const defaultEnv =
            updatedSettings.providerInstances[ProviderInstanceId.make("claudeAgent")]?.environment;
          expect(defaultEnv?.find((v) => v.name === "SCC_POOL")?.value).toBe("au");
        }).pipe(
          Effect.provide(
            makeTestLayer({
              initialSettings,
              providers: [],
              mockManagedStatusJson: statusJson,
              cacheDir: tmpDir,
            }),
          ),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "supports atomic mutatePool, Cold-Cache/Epoch Snap-Back, utility canary, same-account resume, and brutal weekly-exhausted Burn-First acceptance",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(TEST_NOW_MS);
        const reset5hIso = DateTime.formatIso(DateTime.makeUnsafe(TEST_NOW_MS + 60 * 60_000));
        const resetWeeklyIso = DateTime.formatIso(
          DateTime.makeUnsafe(TEST_NOW_MS + 5 * 24 * 60 * 60_000),
        );
        const familyInitial = makeProvider({
          instanceId: "antigravity-3",
          driver: "antigravity",
          email: "thangleez102@gmail.com",
          authType: "oauth-personal",
          usedPercent: 95,
          resetsAt: reset5hIso,
          weeklyUsedPercent: 100,
          weeklyResetsAt: resetWeeklyIso,
        });
        const privateA = makeProvider({
          instanceId: "antigravity",
          driver: "antigravity",
          email: "private-a@gmail.com",
          authType: "oauth-personal",
          usedPercent: 20,
          resetsAt: reset5hIso,
          weeklyUsedPercent: 25,
          weeklyResetsAt: resetWeeklyIso,
        });
        const privateB = makeProvider({
          instanceId: "antigravity-2",
          driver: "antigravity",
          email: "private-b@gmail.com",
          authType: "oauth-personal",
          usedPercent: 20,
          resetsAt: reset5hIso,
          weeklyUsedPercent: 25,
          weeklyResetsAt: resetWeeklyIso,
        });
        const backup = makeProvider({
          instanceId: "antigravity-4",
          driver: "antigravity",
          email: "backup@gmail.com",
          authType: "oauth-personal",
          usedPercent: 5,
          resetsAt: reset5hIso,
          weeklyUsedPercent: 5,
          weeklyResetsAt: resetWeeklyIso,
        });

        const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([
          familyInitial,
          privateA,
          privateB,
          backup,
        ]);

        yield* Effect.gen(function* () {
          const router = yield* ProviderPoolRouter.ProviderPoolRouter;
          const healthTracker = yield* PoolHealthTrackerModule.PoolHealthTracker;
          const agyPoolId = IMPLICIT_ANTIGRAVITY_POOL_ID;

          // 1. Atomic pool setup via mutatePool: thangleez102 = burn_first, privateA/B = balanced, backup = reserve.
          yield* router.mutatePool({
            op: "createPool",
            poolId: agyPoolId,
            driver: ProviderDriverKind.make("antigravity"),
            label: TrimmedNonEmptyString.make("Antigravity"),
            members: [
              { instanceId: familyInitial.instanceId },
              { instanceId: privateA.instanceId },
              { instanceId: privateB.instanceId },
              { instanceId: backup.instanceId },
            ],
          });
          yield* router.mutatePool({
            op: "setMemberTier",
            poolId: agyPoolId,
            instanceId: familyInitial.instanceId,
            tier: "burn_first",
          });
          yield* router.mutatePool({
            op: "setMemberTier",
            poolId: agyPoolId,
            instanceId: backup.instanceId,
            tier: "reserve",
          });

          // 2. Brutal acceptance: Family refuses with NO resetAt while weekly=100%, 4 threads fail over ->
          // atomic reservations spread them evenly across privateA & privateB (never piling onto one sibling or Reserve!).
          yield* router.recordFailure({
            instanceId: familyInitial.instanceId,
            model: "gemini-4-neon",
            kind: "quota_hard",
          });
          const spillTargets: Array<string> = [];
          for (let i = 0; i < 4; i += 1) {
            const target = yield* router.selectFailoverTarget({
              threadId: ThreadId.make(`thread-burst-${i}`),
              currentSelection: {
                instanceId: familyInitial.instanceId,
                model: "gemini-4-neon",
              },
              accountRouting: { mode: "auto", poolId: agyPoolId },
              limitKind: "quota",
            });
            expect(target).not.toBeNull();
            spillTargets.push(target!.targetInstanceId);
          }
          expect(spillTargets.filter((id) => id === "antigravity")).toHaveLength(2);
          expect(spillTargets.filter((id) => id === "antigravity-2")).toHaveLength(2);

          // 3. 5h reset passes while weekly is STILL 100%: family stays Closed!
          yield* TestClock.adjust("65 minutes");
          const after5hNow = DateTime.formatIso(DateTime.makeUnsafe(TEST_NOW_MS + 65 * 60_000));
          yield* Ref.set(providersRef, [
            makeProvider({
              instanceId: "antigravity-3",
              driver: "antigravity",
              email: "thangleez102@gmail.com",
              authType: "oauth-personal",
              checkedAt: after5hNow,
              usedPercent: 0,
              resetsAt: DateTime.formatIso(DateTime.makeUnsafe(TEST_NOW_MS + 6 * 60 * 60_000)),
              weeklyUsedPercent: 100,
              weeklyResetsAt: resetWeeklyIso,
            }),
            privateA,
            privateB,
            backup,
          ]);
          const post5hLaunch = yield* router.selectForNewThread({
            modelSelection: {
              instanceId: familyInitial.instanceId,
              model: "gemini-4-neon",
            },
            accountRouting: { mode: "auto", poolId: agyPoolId },
          });
          expect(post5hLaunch.modelSelection.instanceId).not.toBe("antigravity-3");

          // 4. Weekly reset passes -> Unproven (1-canary gate). Utility call doubles as the single canary!
          yield* TestClock.adjust("5 days");
          const postWeeklyMs = TEST_NOW_MS + 65 * 60_000 + 5 * 24 * 60 * 60_000;
          const postWeeklyIso = DateTime.formatIso(DateTime.makeUnsafe(postWeeklyMs));
          const freshFamily = makeProvider({
            instanceId: "antigravity-3",
            driver: "antigravity",
            email: "thangleez102@gmail.com",
            authType: "oauth-personal",
            checkedAt: postWeeklyIso,
            usedPercent: 0,
            resetsAt: DateTime.formatIso(DateTime.makeUnsafe(postWeeklyMs + 5 * 60 * 60_000)),
            weeklyUsedPercent: 0,
            weeklyResetsAt: DateTime.formatIso(
              DateTime.makeUnsafe(postWeeklyMs + 7 * 24 * 60 * 60_000),
            ),
          });
          yield* Ref.set(providersRef, [freshFamily, privateA, privateB, backup]);
          yield* healthTracker.transitionToUnproven({
            identityKey: providerAccountIdentityKey(freshFamily),
            scope: "gemini",
            nowMs: postWeeklyMs,
          });

          const utilityPick = yield* router.selectForUtility({
            modelSelection: {
              instanceId: privateA.instanceId,
              model: "gemini-4-neon",
            },
          });
          expect(utilityPick?.modelSelection.instanceId).toBe("antigravity-3");
          expect(utilityPick?.reasonCode).toBe("utility_canary");
          expect(utilityPick?.canaryToken).toBeDefined();

          // Confirm canary on first output -> Family opens (epoch incremented!).
          const opened = yield* router.recordFirstOutput({
            instanceId: familyInitial.instanceId,
            model: "gemini-4-neon",
            canaryToken: utilityPick?.canaryToken,
          });
          expect(opened).toBe(true);

          // 5. Cold-Cache & Epoch Snap-Back on existing Auto thread on privateA:
          const snapThread = ThreadId.make("thread-snap-1");
          // Warm thread (lastTurnCompletedAt 30s ago < 5m Antigravity cache TTL) stays on privateA.
          const warmDecision = yield* router.selectForNextTurn({
            threadId: snapThread,
            modelSelection: {
              instanceId: privateA.instanceId,
              model: "gemini-4-neon",
            },
            accountRouting: { mode: "auto", poolId: agyPoolId },
            lastTurnCompletedAtMs: postWeeklyMs - 30_000,
            contextFitsHandoffBudget: true,
          });
          expect(warmDecision.switched).toBe(false);
          expect(warmDecision.modelSelection.instanceId).toBe("antigravity");

          // Cold thread (10m idle >= 5m TTL) snaps back to Burn First thangleez102!
          const coldDecision = yield* router.selectForNextTurn({
            threadId: snapThread,
            modelSelection: {
              instanceId: privateA.instanceId,
              model: "gemini-4-neon",
            },
            accountRouting: { mode: "auto", poolId: agyPoolId },
            lastTurnCompletedAtMs: postWeeklyMs - 10 * 60_000,
            contextFitsHandoffBudget: true,
          });
          expect(coldDecision.switched).toBe(true);
          expect(coldDecision.modelSelection.instanceId).toBe("antigravity-3");
          expect(coldDecision.reasonCode).toBe("snap_back_burn_first");

          // Second Snap-Back attempt in the SAME epoch is blocked (zero ping-pong)!
          const secondSnapAttempt = yield* router.selectForNextTurn({
            threadId: snapThread,
            modelSelection: {
              instanceId: privateA.instanceId,
              model: "gemini-4-neon",
            },
            accountRouting: { mode: "auto", poolId: agyPoolId },
            lastTurnCompletedAtMs: postWeeklyMs - 10 * 60_000,
            contextFitsHandoffBudget: true,
          });
          expect(secondSnapAttempt.switched).toBe(false);

          // 6. Same-account resume when every sibling is exhausted and failed account itself is back Open!
          yield* Ref.set(providersRef, [
            freshFamily,
            makeProvider({
              instanceId: "antigravity",
              driver: "antigravity",
              email: "private-a@gmail.com",
              authType: "oauth-personal",
              checkedAt: postWeeklyIso,
              usedPercent: 100,
            }),
            makeProvider({
              instanceId: "antigravity-2",
              driver: "antigravity",
              email: "private-b@gmail.com",
              authType: "oauth-personal",
              checkedAt: postWeeklyIso,
              usedPercent: 100,
            }),
            makeProvider({
              instanceId: "antigravity-4",
              driver: "antigravity",
              email: "backup@gmail.com",
              authType: "oauth-personal",
              checkedAt: postWeeklyIso,
              usedPercent: 100,
            }),
          ]);
          const sameResume = yield* router.selectFailoverTarget({
            threadId: ThreadId.make("thread-same-resume"),
            currentSelection: {
              instanceId: familyInitial.instanceId,
              model: "gemini-4-neon",
            },
            accountRouting: { mode: "auto", poolId: agyPoolId },
            limitKind: "quota",
            allowSameInstance: true,
          });
          expect(sameResume?.targetInstanceId).toBe("antigravity-3");
          expect(sameResume?.sameAccountResume).toBe(true);
          expect(sameResume?.reasonCode).toBe("same_account_resume");
        }).pipe(Effect.provide(makeTestLayer({ providers: [], providersRef })));
      }),
  );

  it.effect(
    "protects canary slots on empty drafts, releases bound canaries on abort, and blocks 5xx failover during driver-wide outages",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(TEST_NOW_MS);
        const agyA = makeProvider({
          instanceId: "antigravity",
          driver: "antigravity",
          email: "a@gmail.com",
          authType: "oauth-personal",
          usedPercent: 10,
        });
        const agyB = makeProvider({
          instanceId: "antigravity-2",
          driver: "antigravity",
          email: "b@gmail.com",
          authType: "oauth-personal",
          usedPercent: 15,
        });
        const providers = [agyA, agyB];

        yield* Effect.gen(function* () {
          const router = yield* ProviderPoolRouter.ProviderPoolRouter;
          const healthTracker = yield* PoolHealthTrackerModule.PoolHealthTracker;
          const agyPoolId = IMPLICIT_ANTIGRAVITY_POOL_ID;

          // Make agyA unproven after a quota refusal.
          yield* healthTracker.recordFailure({
            identityKey: providerAccountIdentityKey(agyA),
            scope: "gemini",
            driver: ProviderDriverKind.make("antigravity"),
            kind: "quota_hard",
            resetAtMs: TEST_NOW_MS + 10_000,
            nowMs: TEST_NOW_MS,
          });
          yield* healthTracker.transitionToUnproven({
            identityKey: providerAccountIdentityKey(agyA),
            scope: "gemini",
            nowMs: TEST_NOW_MS + 20_000,
          });

          // 1. Empty draft (willRunImmediately: false) MUST NOT claim the sole canary slot!
          const draft = yield* router.selectForNewThread({
            modelSelection: { instanceId: agyA.instanceId, model: "gemini-4-neon" },
            willRunImmediately: false,
          });
          expect(draft?.reservationId).toBeUndefined();
          const healthAfterDraft = yield* healthTracker.getHealthViewForScope({
            scope: "gemini",
            driver: ProviderDriverKind.make("antigravity"),
            nowMs: TEST_NOW_MS + 21_000,
          });
          expect(
            Boolean(healthAfterDraft.get(providerAccountIdentityKey(agyA))?.canaryInFlight),
          ).toBe(false);

          // 2. Real launch claims canary, binds to runId, and cancelling releases canary cleanly.
          const realLaunch = yield* router.selectForNewThread({
            modelSelection: { instanceId: agyA.instanceId, model: "gemini-4-neon" },
            willRunImmediately: true,
          });
          expect(realLaunch?.reservationId).toBeDefined();
          if (realLaunch?.reservationId) {
            const cancelledRunId = RunId.make("run:canary-cancelled");
            yield* router.bindReservationToRun(realLaunch.reservationId, cancelledRunId);
            yield* router.releaseReservationsForRun(cancelledRunId);
          }
          const healthAfterCancel = yield* healthTracker.getHealthViewForScope({
            scope: "gemini",
            driver: ProviderDriverKind.make("antigravity"),
            nowMs: TEST_NOW_MS + 22_000,
          });
          expect(
            Boolean(healthAfterCancel.get(providerAccountIdentityKey(agyA))?.canaryInFlight),
          ).toBe(false);

          // 3. Driver-wide 5xx outage blocks failover so healthy siblings aren't stampeded!
          yield* router.recordFailure({
            instanceId: agyA.instanceId,
            model: "gemini-4-neon",
            kind: "provider_5xx",
          });
          yield* router.recordFailure({
            instanceId: agyB.instanceId,
            model: "gemini-4-neon",
            kind: "provider_5xx",
          });
          const blocked5xx = yield* router.selectFailoverTarget({
            threadId: ThreadId.make("thread-5xx-outage"),
            currentSelection: { instanceId: agyA.instanceId, model: "gemini-4-neon" },
            accountRouting: { mode: "auto", poolId: agyPoolId },
            failureKind: "provider_5xx",
            allowSameInstance: true,
          });
          expect(blocked5xx).toBeNull();
        }).pipe(Effect.provide(makeTestLayer({ providers })));
      }),
  );

  it.effect(
    "gates staying on an unproven current account through the single canary slot even when an open sibling ranks #1",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(TEST_NOW_MS);
        // agyA has a stale 100% snapshot and is unproven; open sibling agyB has 10% usage so B ranks #1.
        const agyA = makeProvider({
          instanceId: "antigravity",
          driver: "antigravity",
          email: "unproven-a@gmail.com",
          authType: "oauth-personal",
          usedPercent: 100,
        });
        const agyB = makeProvider({
          instanceId: "antigravity-2",
          driver: "antigravity",
          email: "open-b@gmail.com",
          authType: "oauth-personal",
          usedPercent: 10,
        });
        yield* Effect.gen(function* () {
          const router = yield* ProviderPoolRouter.ProviderPoolRouter;
          const healthTracker = yield* PoolHealthTrackerModule.PoolHealthTracker;
          yield* healthTracker.recordFailure({
            identityKey: providerAccountIdentityKey(agyA),
            scope: "gemini",
            driver: ProviderDriverKind.make("antigravity"),
            kind: "quota_hard",
            resetAtMs: TEST_NOW_MS + 10_000,
            nowMs: TEST_NOW_MS,
          });
          yield* healthTracker.transitionToUnproven({
            identityKey: providerAccountIdentityKey(agyA),
            scope: "gemini",
            nowMs: TEST_NOW_MS + 20_000,
          });
          const t1 = yield* router.selectForNextTurn({
            threadId: ThreadId.make("thread-unproven-stay-1"),
            modelSelection: { instanceId: agyA.instanceId, model: "gemini-4-neon" },
            accountRouting: { mode: "auto", poolId: IMPLICIT_ANTIGRAVITY_POOL_ID },
            lastTurnCompletedAtMs: TEST_NOW_MS,
          });
          expect(t1.switched).toBe(false);
          expect(t1.canaryToken).toBeDefined();
          expect(t1.reservationId).toBeDefined();

          // Second idle thread on unproven agyA MUST spill to open sibling agyB instead of stampeding!
          const t2 = yield* router.selectForNextTurn({
            threadId: ThreadId.make("thread-unproven-stay-2"),
            modelSelection: { instanceId: agyA.instanceId, model: "gemini-4-neon" },
            accountRouting: { mode: "auto", poolId: IMPLICIT_ANTIGRAVITY_POOL_ID },
            lastTurnCompletedAtMs: TEST_NOW_MS,
          });
          expect(t2.switched).toBe(true);
          expect(t2.modelSelection.instanceId).toBe(agyB.instanceId);
        }).pipe(Effect.provide(makeTestLayer({ providers: [agyA, agyB] })));
      }),
  );

  it.effect(
    "preserves 1m canary backoff on quota failures, releases canary on non-quota failures, and recovers expired quota_soft throttle threads",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(TEST_NOW_MS);
        const agyA = makeProvider({
          instanceId: "antigravity",
          driver: "antigravity",
          email: "canary-a@gmail.com",
          authType: "oauth-personal",
          usedPercent: 10,
        });
        const agyB = makeProvider({
          instanceId: "antigravity-2",
          driver: "antigravity",
          email: "canary-b@gmail.com",
          authType: "oauth-personal",
          usedPercent: 40,
        });
        yield* Effect.gen(function* () {
          const router = yield* ProviderPoolRouter.ProviderPoolRouter;
          const healthTracker = yield* PoolHealthTrackerModule.PoolHealthTracker;
          const keyA = providerAccountIdentityKey(agyA);

          // 1. Make agyA unproven and bind a canary to run1.
          yield* healthTracker.recordFailure({
            identityKey: keyA,
            scope: "gemini",
            driver: ProviderDriverKind.make("antigravity"),
            kind: "quota_hard",
            resetAtMs: TEST_NOW_MS + 10_000,
            nowMs: TEST_NOW_MS,
          });
          yield* healthTracker.transitionToUnproven({
            identityKey: keyA,
            scope: "gemini",
            nowMs: TEST_NOW_MS + 15_000,
          });
          yield* TestClock.adjust("20 seconds");
          const launch1 = yield* router.selectForNewThread({
            modelSelection: { instanceId: agyA.instanceId, model: "gemini-4-neon" },
            willRunImmediately: true,
          });
          expect(launch1?.reservationId).toBeDefined();
          const run1 = RunId.make("run:canary-5xx");
          yield* router.bindReservationToRun(launch1!.reservationId!, run1);

          // Non-quota 5xx failure on canary MUST release canary (stay unproven) and NOT close quota_hard!
          yield* router.recordFailure({
            instanceId: agyA.instanceId,
            model: "gemini-4-neon",
            kind: "provider_5xx",
            runId: run1,
          });
          const markAfter5xx = yield* healthTracker.getMark(keyA, "gemini");
          expect(markAfter5xx?.state).toBe("unproven");

          // Quota failure on next canary MUST preserve 1m backoff (not overwrite with 30m)!
          const launch2 = yield* router.selectForNewThread({
            modelSelection: { instanceId: agyA.instanceId, model: "gemini-4-neon" },
            willRunImmediately: true,
          });
          const run2 = RunId.make("run:canary-quota");
          yield* router.bindReservationToRun(launch2!.reservationId!, run2);
          yield* router.recordFailure({
            instanceId: agyA.instanceId,
            model: "gemini-4-neon",
            kind: "quota_hard",
            runId: run2,
          });
          const markAfterQuota = yield* healthTracker.getMark(keyA, "gemini");
          expect(markAfterQuota?.state).toBe("closed");
          expect((markAfterQuota?.untilMs ?? 0) - (markAfterQuota?.markedAtMs ?? 0)).toBe(60_000);

          // 2. Throttle escalated to quota_soft that later expires to open MUST allow recovery!
          const keyB = providerAccountIdentityKey(agyB);
          const throttleBaseMs = TEST_NOW_MS + 20_000;
          yield* healthTracker.recordFailure({
            identityKey: keyB,
            scope: "gemini",
            driver: ProviderDriverKind.make("antigravity"),
            kind: "throttle",
            activeRuns: 1,
            nowMs: throttleBaseMs,
          });
          yield* healthTracker.recordFailure({
            identityKey: keyB,
            scope: "gemini",
            driver: ProviderDriverKind.make("antigravity"),
            kind: "throttle",
            activeRuns: 1,
            nowMs: throttleBaseMs + 5_000,
          });
          // Reopen quota_soft via expireMarkToOpen (epoch increments) — selectFailoverTarget MUST
          // allow same-account recovery on agyB instead of stranding on the throttle guard!
          yield* healthTracker.expireMarkToOpen({
            identityKey: keyB,
            scope: "gemini",
            nowMs: throttleBaseMs + 20 * 60_000,
          });
          const recovered = yield* router.selectFailoverTarget({
            threadId: ThreadId.make("thread-throttle-expired"),
            currentSelection: { instanceId: agyB.instanceId, model: "gemini-4-neon" },
            accountRouting: { mode: "auto", poolId: IMPLICIT_ANTIGRAVITY_POOL_ID },
            failureKind: "throttle",
            allowSameInstance: true,
            failedRunCompletedAtMs: throttleBaseMs + 5_000,
          });
          expect(recovered?.targetInstanceId).toBe(agyB.instanceId);
          expect(recovered?.sameAccountResume).toBe(true);

          // 3. Immediate post-failure probe (landing 2s after Strike 1 throttle) refutes Strike 1
          // even if a passive caller passes a conservative `checkedAt - 35_000` estimate!
          yield* router.recordFailure({
            instanceId: agyB.instanceId,
            model: "gemini-4-neon",
            kind: "throttle",
            activeRuns: 3,
          });
          const postProbeMs = DateTime.toEpochMillis(yield* DateTime.now) + 2_000;
          yield* router.recordUsageObservation({
            provider: {
              ...agyB,
              usageLimits: {
                checkedAt: DateTime.formatIso(DateTime.makeUnsafe(postProbeMs)),
                windows: [
                  {
                    id: "gemini-5h",
                    kind: "session",
                    label: "5-hour",
                    usedPercent: 35,
                  },
                ],
              },
            },
            probeStartedAtMs: postProbeMs - 35_000,
          });
          const afterRefute = yield* healthTracker.getMark(keyB, "gemini");
          expect(afterRefute?.strikes).toBe(0);
          expect(afterRefute?.state).toBe("open");
        }).pipe(
          Effect.provide(
            makeTestLayer({
              providers: [agyA, agyB],
            }),
          ),
        );
      }),
  );

  it.effect(
    "recovers Burn First snap-back after 5xx, auth_broken, and circuit_open while blocking duplicate same-epoch bounces and unproven snap-back",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(TEST_NOW_MS);
        const agyA = makeProvider({
          instanceId: "antigravity",
          driver: "antigravity",
          email: "bounce-a@gmail.com",
          authType: "oauth-personal",
          usedPercent: 10,
        });
        const agyB = makeProvider({
          instanceId: "antigravity-2",
          driver: "antigravity",
          email: "bounce-b@gmail.com",
          authType: "oauth-personal",
          usedPercent: 40,
        });
        const keyA = providerAccountIdentityKey(agyA);
        yield* Effect.gen(function* () {
          const router = yield* ProviderPoolRouter.ProviderPoolRouter;
          const healthTracker = yield* PoolHealthTrackerModule.PoolHealthTracker;
          // 4. Epoch anti-bounce and recovery semantics across sub-threshold 5xx, auth_broken,
          //    circuit_open, quota_hard, and unproven Burn First #1 vs proven-open Burn First #2.
          const burnFirstPoolId = ProviderPoolId.make("agy-burn-first-bounce");
          const settingsSvc = yield* ServerSettingsService;
          yield* settingsSvc.updateSettings({
            providerPools: {
              [burnFirstPoolId]: {
                driver: ProviderDriverKind.make("antigravity"),
                label: "Antigravity Bounce Guard",
                mode: "balanced_headroom",
                autoFailover: true,
                snapBackMode: "next_turn",
                members: [
                  { instanceId: agyA.instanceId, role: "primary", tier: "burn_first" },
                  { instanceId: agyB.instanceId, role: "primary", tier: "balanced" },
                ],
              },
            },
          });

          // 4a. Sub-threshold Strike-1 5xx leaves A open; failover does NOT permanently block snap-back.
          const fiveXxThread = ThreadId.make("thread-5xx-recovers");
          const fiveXxFailover = yield* router.selectFailoverTarget({
            threadId: fiveXxThread,
            currentSelection: { instanceId: agyA.instanceId, model: "gemini-4-neon" },
            accountRouting: { mode: "auto", poolId: burnFirstPoolId },
            failureKind: "provider_5xx",
          });
          expect(fiveXxFailover?.targetInstanceId).toBe(agyB.instanceId);
          const afterFiveXx = yield* router.selectForNextTurn({
            threadId: fiveXxThread,
            modelSelection: { instanceId: agyB.instanceId, model: "gemini-4-neon" },
            accountRouting: { mode: "auto", poolId: burnFirstPoolId },
            lastTurnCompletedAtMs: TEST_NOW_MS - 10 * 60_000,
            nativeThreadInstanceIds: new Set([agyA.instanceId]),
            contextFitsHandoffBudget: true,
          });
          expect(afterFiveXx.switched).toBe(true);
          expect(afterFiveXx.modelSelection.instanceId).toBe(agyA.instanceId);

          // 4b. auth_broken failover records composite epoch; clearAuthBroken bumps epoch -> snaps back once,
          //     and a second snap-back in that same epoch is blocked even while A is open & outranks B!
          const authThread = ThreadId.make("thread-auth-recovers");
          yield* healthTracker.recordFailure({
            identityKey: keyA,
            scope: "gemini",
            driver: ProviderDriverKind.make("antigravity"),
            kind: "auth_broken",
            nowMs: TEST_NOW_MS,
          });
          const authEpochBefore = yield* healthTracker.getEpoch(keyA, "gemini");
          const authFailover = yield* router.selectFailoverTarget({
            threadId: authThread,
            currentSelection: { instanceId: agyA.instanceId, model: "gemini-4-neon" },
            accountRouting: { mode: "auto", poolId: burnFirstPoolId },
            failureKind: "auth_broken",
          });
          expect(authFailover?.targetInstanceId).toBe(agyB.instanceId);
          expect(
            yield* healthTracker.hasThreadMovedInEpoch(
              authThread,
              `${keyA}:gemini:${authEpochBefore}`,
            ),
          ).toBe(true);
          yield* router.clearAuthBroken(agyA.instanceId);
          const snappedBack = yield* router.selectForNextTurn({
            threadId: authThread,
            modelSelection: { instanceId: agyB.instanceId, model: "gemini-4-neon" },
            accountRouting: { mode: "auto", poolId: burnFirstPoolId },
            lastTurnCompletedAtMs: TEST_NOW_MS - 10 * 60_000,
            nativeThreadInstanceIds: new Set([agyA.instanceId]),
            contextFitsHandoffBudget: true,
          });
          expect(snappedBack.switched).toBe(true);
          expect(snappedBack.modelSelection.instanceId).toBe(agyA.instanceId);
          // Now A is open & healthy in the new epoch, yet trying to bounce this thread again in
          // the same epoch must be blocked by `alreadyMovedInEpoch`!
          const blockedSecondBounce = yield* router.selectForNextTurn({
            threadId: authThread,
            modelSelection: { instanceId: agyB.instanceId, model: "gemini-4-neon" },
            accountRouting: { mode: "auto", poolId: burnFirstPoolId },
            lastTurnCompletedAtMs: TEST_NOW_MS - 10 * 60_000,
            nativeThreadInstanceIds: new Set([agyA.instanceId]),
            contextFitsHandoffBudget: true,
          });
          expect(blockedSecondBounce.switched).toBe(false);
          expect(blockedSecondBounce.modelSelection.instanceId).toBe(agyB.instanceId);

          // 4b-ii. circuit_open failover records composite epoch; once circuit window expires,
          //        effective epoch advances so the thread can snap back to Burn First A.
          const circuitThread = ThreadId.make("thread-circuit-recovers");
          for (let strike = 0; strike < 3; strike += 1) {
            yield* healthTracker.recordFailure({
              identityKey: keyA,
              scope: "gemini",
              driver: ProviderDriverKind.make("antigravity"),
              kind: "provider_5xx",
              nowMs: TEST_NOW_MS + strike * 3_000,
            });
          }
          const circuitFailover = yield* router.selectFailoverTarget({
            threadId: circuitThread,
            currentSelection: { instanceId: agyA.instanceId, model: "gemini-4-neon" },
            accountRouting: { mode: "auto", poolId: burnFirstPoolId },
            failureKind: "provider_5xx",
          });
          expect(circuitFailover?.targetInstanceId).toBe(agyB.instanceId);
          yield* TestClock.adjust("3 minutes");
          const circuitRecovered = yield* router.selectForNextTurn({
            threadId: circuitThread,
            modelSelection: { instanceId: agyB.instanceId, model: "gemini-4-neon" },
            accountRouting: { mode: "auto", poolId: burnFirstPoolId },
            lastTurnCompletedAtMs: TEST_NOW_MS - 10 * 60_000,
            nativeThreadInstanceIds: new Set([agyA.instanceId]),
            contextFitsHandoffBudget: true,
          });
          expect(circuitRecovered.switched).toBe(true);
          expect(circuitRecovered.modelSelection.instanceId).toBe(agyA.instanceId);

          // 4c. Healthy thread on B must NOT snap back to an unproven (canary) Burn First A.
          const afterCircuitMs = TEST_NOW_MS + 3 * 60_000;
          yield* healthTracker.recordFailure({
            identityKey: keyA,
            scope: "gemini",
            driver: ProviderDriverKind.make("antigravity"),
            kind: "quota_hard",
            resetAtMs: afterCircuitMs + 60_000,
            nowMs: afterCircuitMs,
          });
          yield* healthTracker.transitionToUnproven({
            identityKey: keyA,
            scope: "gemini",
            nowMs: afterCircuitMs + 75_000,
          });
          const unprovenTurn = yield* router.selectForNextTurn({
            threadId: ThreadId.make("thread-healthy-on-b"),
            modelSelection: { instanceId: agyB.instanceId, model: "gemini-4-neon" },
            accountRouting: { mode: "auto", poolId: burnFirstPoolId },
            lastTurnCompletedAtMs: afterCircuitMs - 10 * 60_000,
            nativeThreadInstanceIds: new Set([agyA.instanceId]),
            contextFitsHandoffBudget: true,
          });
          expect(unprovenTurn.switched).toBe(false);
          expect(unprovenTurn.modelSelection.instanceId).toBe(agyB.instanceId);
        }).pipe(
          Effect.provide(
            makeTestLayer({
              providers: [agyA, agyB],
            }),
          ),
        );
      }),
  );

  it.effect(
    "skips unproven Burn First #1 for proven-open Burn First #2 and excludes Codex credit windows from quota_hard deadline extensions",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(TEST_NOW_MS);
        const agy1 = makeProvider({
          instanceId: "antigravity",
          driver: "antigravity",
          email: "bf1@gmail.com",
          authType: "oauth-personal",
          usedPercent: 10,
        });
        const agy2 = makeProvider({
          instanceId: "antigravity-2",
          driver: "antigravity",
          email: "bf2@gmail.com",
          authType: "oauth-personal",
          usedPercent: 20,
        });
        const agy3 = makeProvider({
          instanceId: "antigravity-3",
          driver: "antigravity",
          email: "bal@gmail.com",
          authType: "oauth-personal",
          usedPercent: 30,
        });
        const codexA = makeProvider({
          instanceId: "codex",
          driver: "codex",
          email: "codex@example.com",
          authType: "chatgpt",
          usedPercent: 20,
        });
        const key1 = providerAccountIdentityKey(agy1);
        const keyCodex = providerAccountIdentityKey(codexA);

        yield* Effect.gen(function* () {
          const router = yield* ProviderPoolRouter.ProviderPoolRouter;
          const healthTracker = yield* PoolHealthTrackerModule.PoolHealthTracker;
          const settingsSvc = yield* ServerSettingsService;
          const poolId = ProviderPoolId.make("agy-two-burn-first");

          yield* settingsSvc.updateSettings({
            providerPools: {
              [poolId]: {
                driver: ProviderDriverKind.make("antigravity"),
                label: "Two Burn First",
                mode: "priority_drain",
                autoFailover: true,
                snapBackMode: "next_turn",
                members: [
                  { instanceId: agy1.instanceId, role: "primary", tier: "burn_first" },
                  { instanceId: agy2.instanceId, role: "primary", tier: "burn_first" },
                  { instanceId: agy3.instanceId, role: "primary", tier: "balanced" },
                ],
              },
            },
          });

          // Mark Burn First #1 unproven while Burn First #2 is proven-open.
          yield* healthTracker.recordFailure({
            identityKey: key1,
            scope: "gemini",
            driver: ProviderDriverKind.make("antigravity"),
            kind: "quota_hard",
            resetAtMs: TEST_NOW_MS + 60_000,
            nowMs: TEST_NOW_MS,
          });
          yield* healthTracker.transitionToUnproven({
            identityKey: key1,
            scope: "gemini",
            nowMs: TEST_NOW_MS + 75_000,
          });

          const turn = yield* router.selectForNextTurn({
            threadId: ThreadId.make("thread-bf2-fallback"),
            modelSelection: { instanceId: agy3.instanceId, model: "gemini-4-neon" },
            accountRouting: { mode: "auto", poolId },
            lastTurnCompletedAtMs: TEST_NOW_MS - 10 * 60_000,
            nativeThreadInstanceIds: new Set([agy2.instanceId]),
            contextFitsHandoffBudget: true,
          });
          expect(turn.switched).toBe(true);
          expect(turn.modelSelection.instanceId).toBe(agy2.instanceId);

          // Codex `individual` credit meter at 99.6% must NOT extend a plan `quota_hard` mark
          // when `primary` plan window exists at 20%.
          const initialCodexDeadline = TEST_NOW_MS + 15 * 60_000;
          yield* healthTracker.recordFailure({
            identityKey: keyCodex,
            scope: "codex",
            driver: ProviderDriverKind.make("codex"),
            kind: "quota_hard",
            resetAtMs: initialCodexDeadline,
            nowMs: TEST_NOW_MS,
          });
          yield* router.recordUsageObservation({
            provider: {
              ...codexA,
              usageLimits: {
                checkedAt: DateTime.formatIso(DateTime.makeUnsafe(TEST_NOW_MS + 2_000)),
                windows: [
                  {
                    id: "primary",
                    kind: "session",
                    label: "5h",
                    usedPercent: 20,
                    resetsAt: DateTime.formatIso(
                      DateTime.makeUnsafe(TEST_NOW_MS + 4 * 60 * 60_000),
                    ),
                  },
                  {
                    id: "individual",
                    kind: "other",
                    label: "Credits",
                    usedPercent: 99.6,
                    resetsAt: DateTime.formatIso(
                      DateTime.makeUnsafe(TEST_NOW_MS + 20 * 24 * 60 * 60_000),
                    ),
                  },
                ],
              },
            },
            probeStartedAtMs: TEST_NOW_MS + 1_000,
          });
          expect((yield* healthTracker.getMark(keyCodex, "codex"))?.untilMs).toBe(
            initialCodexDeadline,
          );

          // Reset credit redemption only clears quota marks on actual redemption (`reset` / `alreadyRedeemed`).
          expect(ProviderPoolRouter.shouldClearQuotaMarksForResetCreditOutcome("reset")).toBe(true);
          expect(
            ProviderPoolRouter.shouldClearQuotaMarksForResetCreditOutcome("alreadyRedeemed"),
          ).toBe(true);
          expect(ProviderPoolRouter.shouldClearQuotaMarksForResetCreditOutcome("noCredit")).toBe(
            false,
          );
          expect(
            ProviderPoolRouter.shouldClearQuotaMarksForResetCreditOutcome("nothingToReset"),
          ).toBe(false);
          yield* router.clearQuotaMarks(codexA.instanceId);
          expect((yield* healthTracker.getMark(keyCodex, "codex"))?.state).toBe("open");
        }).pipe(
          Effect.provide(
            makeTestLayer({
              providers: [agy1, agy2, agy3, codexA],
            }),
          ),
        );
      }),
  );
});
