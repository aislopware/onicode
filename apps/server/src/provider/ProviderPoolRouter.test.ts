import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  type ModelSelection,
  ProviderDriverKind,
  ProviderInstanceEnvironmentVariableName,
  ProviderInstanceId,
  ProviderPoolId,
  type ServerProvider,
  type ServerSettings,
  type ServerSettingsPatch,
  ThreadId,
  TrimmedNonEmptyString,
} from "@onicode/contracts";
import * as ProviderHost from "@onicode/provider-core/server/ProviderHost";
import { IMPLICIT_CLAUDE_MANAGED_POOL_ID } from "@onicode/shared/providerPools";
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

import { ServerSettingsService, applyProviderInstanceMutation } from "../serverSettings.ts";
import * as ProviderPoolRouter from "./ProviderPoolRouter.ts";
import { ProviderRegistry } from "./ProviderRegistry.ts";

const TEST_NOW_ISO = "2026-07-01T09:00:00.000Z";
const TEST_NOW_MS = Date.parse(TEST_NOW_ISO);

function makeProvider(input: {
  readonly instanceId: string;
  readonly driver: "claudeAgent" | "antigravity";
  readonly displayName?: string;
  readonly usedPercent?: number;
  readonly resetsAt?: string;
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
    ...(input.usedPercent !== undefined
      ? {
          usageLimits: {
            checkedAt,
            windows: [
              {
                id: input.driver === "antigravity" ? "gemini-5h" : "five_hour",
                label: "5-hour",
                usedPercent: input.usedPercent,
                ...(input.resetsAt ? { resetsAt: input.resetsAt } : {}),
              },
            ],
          },
        }
      : {}),
  } as unknown as ServerProvider;
}

function makeTestLayer(input: {
  readonly initialSettings?: ServerSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly mockManagedStatusJson?: string;
  readonly cacheDir?: string;
}) {
  return Layer.unwrap(
    Effect.gen(function* () {
      const settingsRef = yield* Ref.make(input.initialSettings ?? DEFAULT_SERVER_SETTINGS);
      const settingsLayer = Layer.succeed(ServerSettingsService, {
        getSettings: Ref.get(settingsRef),
        updateSettings: (patch: ServerSettingsPatch) =>
          Ref.updateAndGet(settingsRef, (current) => applyServerSettingsPatch(current, patch)),
        updateProviderInstance: (mutation: Parameters<typeof applyProviderInstanceMutation>[1]) =>
          Ref.updateAndGet(settingsRef, (current) =>
            applyProviderInstanceMutation(current, mutation),
          ),
      } as unknown as typeof ServerSettingsService.Service);
      const registryLayer = Layer.succeed(ProviderRegistry, {
        getProviders: Effect.succeed(input.providers),
        refresh: () => Effect.succeed(input.providers),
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

  it.effect("returns earliestResetForPool across all exhausted members", () => {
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
        instanceId: "claude-au",
        driver: "claudeAgent",
        usedPercent: 100,
        resetsAt: t1,
        managedPool: { pool: "au", egressZone: "au" },
      }),
    ];

    return Effect.gen(function* () {
      yield* TestClock.setTime(TEST_NOW_MS);
      const router = yield* ProviderPoolRouter.ProviderPoolRouter;
      const earliest = yield* router.earliestResetForPool({
        currentInstanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-5-5",
      });
      expect(earliest).toEqual({
        poolId: IMPLICIT_CLAUDE_MANAGED_POOL_ID,
        resetsAt: t1,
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
          expect(poolConfig?.autoFailover).toBe(false);
          expect(poolConfig?.members.map((m) => m.instanceId)).toEqual([
            "claudeAgent",
            "claude-team",
            "claudeAu",
          ]);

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

  it.effect("keeps autoFailover disabled by default on implicit pools", () => {
    const providers = [
      makeProvider({
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        usedPercent: 100,
        managedPool: { pool: "main", egressZone: "default" },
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
      const target = yield* router.selectFailoverTarget({
        threadId: ThreadId.make("thread-default-off"),
        currentSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-5-5",
        },
        accountRouting: { mode: "auto", poolId: ProviderPoolId.make("claude-managed") },
        limitKind: "quota",
      });
      expect(target).toBeNull();
    }).pipe(Effect.provide(makeTestLayer({ providers })));
  });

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
