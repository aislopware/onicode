import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { TrimmedNonEmptyString } from "@onicode/contracts/baseSchemas";
import {
  ProviderDriverKind,
  ProviderInstanceEnvironmentVariableName,
  ProviderInstanceId,
} from "@onicode/contracts/providerInstance";
import { ProviderPoolId, type ProviderPoolMutationInput } from "@onicode/contracts/providerPool";
import type { ServerProvider } from "@onicode/contracts/server";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@onicode/contracts/settings";
import * as ProviderHost from "@onicode/provider-core/server/ProviderHost";
import {
  applyProviderPoolMutation,
  IMPLICIT_CLAUDE_MANAGED_POOL_ID,
} from "@onicode/shared/providerPools";
import { applyServerSettingsPatch } from "@onicode/shared/serverSettings";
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
});
