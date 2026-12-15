import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as CodeModeTestkit from "../codeMode/codeModeTestkit.ts";
import * as CodexInstallation from "./CodexInstallation.ts";
import * as CodexManagedTokenBroker from "./CodexManagedTokenBroker.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { describe, expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  type ClaudeSettings,
  type CodexSettings,
  ProviderDriverKind,
  type ProviderInstanceConfigMap,
  type ResolvedProviderInstanceEnvironment,
  ProviderInstanceId,
  SecretProviderId,
  SettingsSecretValue,
  type SecretReference,
} from "@onicode/contracts";
import * as ProviderLatestVersions from "@onicode/provider-core/server/ProviderLatestVersions";
import * as McpProviderSessions from "@onicode/provider-core/server/McpProviderSessions";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ClaudeDriver, type ClaudeDriverEnv } from "./Drivers/ClaudeDriver.ts";
import { CodexDriver, type CodexDriverEnv } from "./Drivers/CodexDriver.ts";
import * as ModelManifest from "./ModelManifest.ts";
import * as ResetCreditCoordinator from "./resetCreditCoordinator.ts";
import * as ProviderEventLoggers from "@onicode/provider-core/server/ProviderEventLoggers";
import { makeProviderInstanceRegistry } from "./ProviderInstanceRegistry.ts";
import { ProviderDriverError } from "./Errors.ts";
import * as ProviderInstallationGate from "./ProviderInstallationGate.ts";
import * as ProviderOrchestrationAdapterInfrastructure from "./ProviderOrchestrationAdapterInfrastructure.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ProviderHostLive from "./ProviderHostLive.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as SecretResolver from "@onicode/secret-provider-core/server/SecretResolver";
import type { AnyProviderDriver, ProviderInstance } from "@onicode/provider-core/server/driver";

const layerTestHttpClient = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ version: "0.0.0" }))),
  ),
);

// The mock CLIs from makeTildeProviderFixtures are scripts Windows cannot execute.
const windowsHost = HostProcess.Platform.defaultValue() === "win32";

const TEST_EPOCH = DateTime.makeUnsafe("1970-01-01T00:00:00.000Z");

const layerBackgroundPolicyAlwaysRun = Layer.succeed(
  BackgroundPolicy.BackgroundPolicy,
  BackgroundPolicy.BackgroundPolicy.of({
    reportClientActivity: () => Effect.void,
    removeRpcClient: () => Effect.void,
    snapshot: Effect.succeed({
      hostPower: {
        source: "unknown",
        idle: "unknown",
        idleSeconds: null,
        locked: "unknown",
        suspended: false,
        onBattery: "unknown",
        lowPowerMode: "unknown",
        thermalState: "unknown",
        stale: true,
        updatedAt: TEST_EPOCH,
      },
      leases: [],
      activeForegroundLeaseCount: 0,
      activeScopeKeys: [],
      shouldRunOpportunisticWork: true,
      updatedAt: TEST_EPOCH,
    }),
    shouldRunScopeWork: () => Effect.succeed(true),
    shouldRunOpportunisticWork: Effect.succeed(true),
    shouldRunHostWork: Effect.succeed(true),
  }),
);

const makeCodexConfig = (overrides: Partial<CodexSettings>): CodexSettings => ({
  enabled: false,
  binaryPath: "codex",
  homePath: "",
  shadowHomePath: "",
  launchArgs: "",
  customModels: [],
  ...overrides,
});

const makeClaudeConfig = (overrides: Partial<ClaudeSettings>): ClaudeSettings => ({
  enabled: false,
  binaryPath: "claude",
  homePath: "",
  customModels: [],
  launchArgs: "",
  autoCompactWindow: "",
  idleCompaction: "default",
  ...overrides,
});

const makeTildeProviderFixtures = Effect.fn(
  "ProviderInstanceRegistry.test.makeTildeProviderFixtures",
)(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homePath = yield* HostProcess.HomeDirectory;
  const fixtureDir = yield* fileSystem.makeTempDirectoryScoped({
    directory: homePath,
    prefix: ".oni-provider-path-test-",
  });
  yield* fileSystem.writeFileString(
    path.join(fixtureDir, "package.json"),
    JSON.stringify({ type: "commonjs" }),
  );
  const codexPath = path.join(fixtureDir, "codex");
  const claudePath = path.join(fixtureDir, "claude.mjs");
  const claudeHomePath = path.join(fixtureDir, "claude-home");
  const codexScriptPath = path.join(fixtureDir, "codex-script.json");
  const codexFixtureDir = path.join(import.meta.dirname, "testFixtures");

  yield* fileSystem.copyFile(path.join(codexFixtureDir, "codexCollabMockPeer.sh"), codexPath);
  yield* fileSystem.copyFile(
    path.join(codexFixtureDir, "codexCollabMockPeer.mjs"),
    path.join(fixtureDir, "codexCollabMockPeer.mjs"),
  );
  yield* fileSystem.copyFile(
    path.join(codexFixtureDir, "codexMultiAgentWire.json"),
    path.join(fixtureDir, "codexMultiAgentWire.json"),
  );
  yield* fileSystem.writeFileString(
    codexScriptPath,
    JSON.stringify({ rootThreadId: "probe-thread", notifications: [] }),
  );
  yield* fileSystem.chmod(codexPath, 0o755);

  yield* fileSystem.copyFile(
    yield* path.fromFileUrl(
      new URL("./testing/ProviderInstanceRegistryLive.fixture.mjs", import.meta.url),
    ),
    claudePath,
  );
  yield* fileSystem.chmod(claudePath, 0o755);
  yield* fileSystem.makeDirectory(claudeHomePath);

  const asTildePath = (filePath: string) => `~/${path.relative(homePath, filePath)}`;
  return {
    codexBinaryPath: asTildePath(codexPath),
    claudeBinaryPath: asTildePath(claudePath),
    claudeHomePath,
    codexScriptPath,
  };
});

describe("ProviderInstanceRegistry — multi-instance codex slice", () => {
  const layerBaseInfra = Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    layerTestHttpClient,
    ModelManifest.layerTest,
    ServerSettings.layerTest(),
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("00000000-0000-4000-8000-000000000001")),
    }),
    layerBackgroundPolicyAlwaysRun,
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
    // A real lookup runs `npm view` with its cache in the temp base dir and can outlive that
    // dir's removal at teardown; no test here checks version advisories.
    Layer.succeed(ProviderLatestVersions.ProviderLatestVersions, {
      cached: () => Effect.succeed(null),
      lastKnown: () => Effect.succeed(null),
      invalidate: () => Effect.void,
      invalidateAll: Effect.void,
    }),
    McpProviderSessions.layer,
    ProviderInstallationGate.layer,
    ResetCreditCoordinator.layerTest,
    Layer.succeed(
      CodexManagedTokenBroker.CodexManagedTokenBroker,
      CodexManagedTokenBroker.CodexManagedTokenBroker.of({
        endpoint: Effect.succeed("unused-private-pipe"),
        awaitIdle: Effect.void,
      }),
    ),
  );
  const layerBaseDeps = Layer.mergeAll(
    ServerSecretStore.layer,
    SecretResolver.layer({ drivers: [], secretProviders: Effect.succeed({}) }),
    CodexInstallation.CodexInstallation.layer.pipe(
      Layer.provide(Layer.succeed(HostProcess.Environment, {})),
    ),
  ).pipe(
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), {
        prefix: "provider-instance-registry-test",
      }),
    ),
    Layer.provideMerge(CodeModeTestkit.driverServicesLayer),
    Layer.provideMerge(layerBaseInfra),
  );
  const layerBase = ProviderHostLive.layer.pipe(Layer.provideMerge(layerBaseDeps));
  const layerTest = ProviderOrchestrationAdapterInfrastructure.layer.pipe(
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provideMerge(PortScanner.layerTest),
    Layer.provideMerge(layerBase),
  );
  // The registry and its fixtures close before the layer removes the state dir their probes and
  // version lookups write into; otherwise that removal races them and fails with ENOTEMPTY.
  const withRegistryLayer = <A, E, R>(test: Effect.Effect<A, E, R>) =>
    test.pipe(Effect.scoped, Effect.provide(layerTest));

  it.effect.each(["replacement", "removal", "creation failure"] as const)(
    "detaches retired provider scopes after repeated %s",
    (scenario) =>
      Effect.gen(function* () {
        const parent = yield* Scope.make();
        const fileSystem = yield* FileSystem.FileSystem;
        const homePath = yield* fileSystem.makeTempDirectoryScoped();
        let creates = 0;
        let closes = 0;
        const driver: typeof CodexDriver = {
          ...CodexDriver,
          create: Effect.fn("ProviderInstanceRegistry.test.create")(function* (
            input: Parameters<typeof CodexDriver.create>[0],
          ) {
            creates++;
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                closes++;
              }),
            );
            if (input.config.binaryPath === "creation-failure") {
              return yield* new ProviderDriverError({
                driver: CodexDriver.driverKind,
                instanceId: input.instanceId,
                detail: "fixture creation failed",
              });
            }
            return yield* CodexDriver.create(input);
          }),
        };
        const siblingId = ProviderInstanceId.make("sibling");
        const retiredId = ProviderInstanceId.make("retired");
        const entry = {
          driver: CodexDriver.driverKind,
          enabled: false,
          config: makeCodexConfig({ homePath }),
        };
        yield* Effect.gen(function* () {
          const { registry, mutator } = yield* makeProviderInstanceRegistry({
            drivers: [driver],
            configMap: { [siblingId]: entry },
          });
          const sibling = yield* registry.getInstance(siblingId);
          const finalizerCount = () => {
            const state = parent.state;
            return state._tag === "Open" ? (state.finalizers?.size ?? 1) : 0;
          };
          const baseline = finalizerCount();
          for (let index = 0; index < 20; index++) {
            yield* mutator.reconcile({
              [siblingId]: entry,
              [retiredId]: {
                ...entry,
                config: makeCodexConfig({
                  homePath,
                  binaryPath: scenario === "creation failure" ? "creation-failure" : "unused-codex",
                  customModels: [`revision-${index}`],
                }),
              },
            });
            if (scenario === "removal") yield* mutator.reconcile({ [siblingId]: entry });
          }
          yield* mutator.reconcile({ [siblingId]: entry });
          expect(yield* registry.getInstance(siblingId)).toBe(sibling);
          expect(closes).toBe(creates - 1);
          expect(parent.state._tag).toBe("Open");
          expect(finalizerCount()).toBe(baseline);
        }).pipe(
          Effect.provideService(Scope.Scope, parent),
          Effect.ensuring(Scope.close(parent, Exit.void)),
        );
        expect(closes).toBe(creates);
      }).pipe(withRegistryLayer),
  );

  it.effect.each([
    { displayName: "Renamed" },
    { accentColor: "#ff0000" },
    { usageAccess: "allowed" as const },
  ])("keeps the live instance when only %o changes", (presentation) =>
    Effect.gen(function* () {
      let closed = 0;
      const renames: Array<string | undefined> = [];
      let usageAccess: Effect.Effect<boolean> | undefined;
      const driver: typeof CodexDriver = {
        ...CodexDriver,
        create: (input) =>
          Effect.gen(function* () {
            usageAccess = input.usageAccess;
            const instance = yield* CodexDriver.create(input);
            yield* Effect.addFinalizer(() => Effect.sync(() => closed++));
            return {
              ...instance,
              rename: (displayName: string | undefined) => {
                renames.push(displayName);
              },
            };
          }),
      };
      const instanceId = ProviderInstanceId.make("account-a");
      const entry = {
        driver: CodexDriver.driverKind,
        enabled: false,
        displayName: "Account A",
        config: makeCodexConfig({}),
      };
      const { registry, mutator } = yield* makeProviderInstanceRegistry({
        drivers: [driver],
        configMap: { [instanceId]: entry },
      });
      const instance = yield* registry.getInstance(instanceId);
      const changes = yield* registry.subscribeChanges;
      yield* mutator.reconcile({ [instanceId]: { ...entry, ...presentation } });
      expect(closed).toBe(0);
      expect(yield* registry.getInstance(instanceId)).toBe(instance);
      yield* PubSub.take(changes);
      if ("usageAccess" in presentation) {
        // Drivers read the grant live, so the running instance sees it.
        expect(yield* usageAccess!).toBe(true);
      } else {
        expect(yield* instance!.snapshot.getSnapshot).toMatchObject(presentation);
      }
      // The instance hears of a new name only.
      expect(renames).toEqual("displayName" in presentation ? ["Renamed"] : []);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("rereads usage limits on a new usage grant only where the limits need it", () =>
    Effect.gen(function* () {
      // Refreshes fork in config order, so an unwanted one is taken before the expected one.
      const refreshed = yield* Queue.unbounded<string>();
      const withUsageRefresh = (
        driverKind: ProviderDriverKind,
        limitsNeedUsageAccess: boolean,
      ): typeof CodexDriver => ({
        ...CodexDriver,
        driverKind,
        metadata: { ...CodexDriver.metadata, limitsNeedUsageAccess },
        create: (input) =>
          Effect.map(CodexDriver.create(input), (instance) => ({
            ...instance,
            snapshot: {
              ...instance.snapshot,
              refreshUsage: () => Queue.offer(refreshed, input.instanceId).pipe(Effect.asVoid),
            },
          })),
      });
      const ungated = withUsageRefresh(ProviderDriverKind.make("ungatedUsage"), false);
      const gated = withUsageRefresh(ProviderDriverKind.make("gatedUsage"), true);
      const entry = (driver: typeof CodexDriver, usageAccess?: "allowed" | "denied") => ({
        driver: driver.driverKind,
        enabled: false,
        config: makeCodexConfig({}),
        ...(usageAccess === undefined ? {} : { usageAccess }),
      });
      const entries = (
        access: Partial<Record<"ungated" | "gated" | "witness", "allowed" | "denied">>,
      ) => ({
        [ProviderInstanceId.make("ungated")]: entry(ungated, access.ungated),
        [ProviderInstanceId.make("gated")]: entry(gated, access.gated),
        [ProviderInstanceId.make("witness")]: entry(gated, access.witness),
      });
      const { mutator } = yield* makeProviderInstanceRegistry({
        drivers: [ungated, gated],
        configMap: entries({}),
      });
      yield* mutator.reconcile(
        entries({ ungated: "allowed", gated: "denied", witness: "allowed" }),
      );
      expect(yield* Queue.take(refreshed)).toBe("witness");
      yield* mutator.reconcile(
        entries({ ungated: "allowed", gated: "allowed", witness: "allowed" }),
      );
      expect(yield* Queue.take(refreshed)).toBe("gated");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("tells clients which instances can investigate a checkout", () =>
    Effect.gen(function* () {
      const reader = ProviderInstanceId.make("reader");
      const writer = ProviderInstanceId.make("writer");
      const writerDriver: typeof CodexDriver = {
        ...CodexDriver,
        driverKind: ProviderDriverKind.make("writerOnly"),
        create: (input) =>
          CodexDriver.create(input).pipe(
            Effect.map(({ investigatesCheckout: _, ...instance }) => instance),
          ),
      };
      const { registry } = yield* makeProviderInstanceRegistry({
        drivers: [CodexDriver, writerDriver],
        configMap: {
          [reader]: { driver: CodexDriver.driverKind, enabled: false, config: makeCodexConfig({}) },
          [writer]: {
            driver: writerDriver.driverKind,
            enabled: false,
            config: makeCodexConfig({}),
          },
        },
      });
      const readerSnapshot = yield* (yield* registry.getInstance(reader))!.snapshot.getSnapshot;
      const writerSnapshot = yield* (yield* registry.getInstance(writer))!.snapshot.getSnapshot;
      expect(readerSnapshot.investigatesCheckout).toBe(true);
      expect(writerSnapshot.investigatesCheckout).toBe(false);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("retires the adapter only when a runtime setting changes", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("account-a");
      const entry = {
        driver: CodexDriver.driverKind,
        enabled: false,
        displayName: "Account A",
        config: makeCodexConfig({}),
      };
      const { registry, mutator } = yield* makeProviderInstanceRegistry({
        drivers: [CodexDriver],
        configMap: { [instanceId]: entry },
      });
      const retired = (yield* registry.getInstance(instanceId))!.orchestrationAdapter.retired!;
      const retiredFiber = yield* retired.pipe(Effect.forkChild({ startImmediately: true }));

      yield* mutator.reconcile({ [instanceId]: { ...entry, displayName: "Renamed" } });
      expect(retiredFiber.pollUnsafe()).toBeUndefined();

      yield* mutator.reconcile({
        [instanceId]: { ...entry, config: makeCodexConfig({ customModels: ["next"] }) },
      });
      yield* Fiber.join(retiredFiber);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("lists a blocked driver's instances as unavailable without running them", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("codex");
      const reason = "Example Corp's policy does not allow the Codex provider.";
      const { registry } = yield* makeProviderInstanceRegistry({
        drivers: [CodexDriver],
        configMap: { [instanceId]: { driver: ProviderDriverKind.make("codex") } },
        blockedReason: (driver) => (driver === "codex" ? reason : undefined),
      });

      expect(yield* registry.getInstance(instanceId)).toBeUndefined();
      const [unavailable] = yield* registry.listUnavailable;
      expect(unavailable?.instanceId).toBe(instanceId);
      expect(unavailable?.availability).toBe("unavailable");
      expect(unavailable?.unavailableReason).toBe(reason);
    }).pipe(withRegistryLayer),
  );

  it.live("runs Codex and Claude readiness probes from configured tilde paths", () =>
    Effect.gen(function* () {
      if (yield* HostProcess.isWindows) return;

      const fixtures = yield* makeTildeProviderFixtures();

      const codexId = ProviderInstanceId.make("codex_tilde");
      const claudeId = ProviderInstanceId.make("claude_tilde");
      const configMap: ProviderInstanceConfigMap = {
        [codexId]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          environment: [
            {
              name: "ONICODE_CODEX_COLLAB_SCRIPT",
              value: fixtures.codexScriptPath,
              sensitive: false,
            },
          ],
          config: makeCodexConfig({ enabled: true, binaryPath: fixtures.codexBinaryPath }),
        },
        [claudeId]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          config: makeClaudeConfig({
            enabled: true,
            binaryPath: fixtures.claudeBinaryPath,
            homePath: fixtures.claudeHomePath,
          }),
        },
      };

      const { registry } = yield* makeProviderInstanceRegistry<CodexDriverEnv | ClaudeDriverEnv>({
        drivers: [CodexDriver, ClaudeDriver],
        configMap,
      });
      const codex = yield* registry.getInstance(codexId);
      const claude = yield* registry.getInstance(claudeId);
      expect(codex).toBeDefined();
      expect(claude).toBeDefined();

      const [codexSnapshot, claudeSnapshot] = yield* Effect.all(
        [codex!.snapshot.refresh, claude!.snapshot.refresh],
        { concurrency: "unbounded" },
      );
      expect(codexSnapshot).toMatchObject({ status: "ready", installed: true, version: "0.0.0" });
      expect(claudeSnapshot).toMatchObject({
        status: "ready",
        installed: true,
        version: "2.1.317",
      });
    }).pipe(withRegistryLayer),
  );

  it.live("follows the models and fast mode Claude reports, and shows why its probe failed", () =>
    Effect.gen(function* () {
      if (yield* HostProcess.isWindows) return;

      const fixtures = yield* makeTildeProviderFixtures();
      const instance = (variable: string, value: string) => ({
        driver: ProviderDriverKind.make("claudeAgent"),
        enabled: true,
        environment: [{ name: variable, value, sensitive: false }],
        config: makeClaudeConfig({
          enabled: true,
          binaryPath: fixtures.claudeBinaryPath,
          homePath: fixtures.claudeHomePath,
        }),
      });
      const limitedId = ProviderInstanceId.make("claude_limited");
      const refusedId = ProviderInstanceId.make("claude_refused");
      const { registry } = yield* makeProviderInstanceRegistry<ClaudeDriverEnv>({
        drivers: [ClaudeDriver],
        configMap: {
          [limitedId]: instance(
            "ONICODE_CLAUDE_INIT_EXTRA",
            JSON.stringify({
              models: ["default", "opus", "sonnet", "haiku"].map((value) => ({
                value,
                displayName: value,
                description: "",
              })),
              fast_mode_state: "off",
              fast_mode_disabled_reason: "disabled_by_env",
            }),
          ),
          [refusedId]: instance(
            "ONICODE_CLAUDE_FAIL_STDERR",
            "claude: this machine is not enrolled\n",
          ),
        },
      });
      const limited = yield* (yield* registry.getInstance(limitedId))!.snapshot.refresh;
      const refused = yield* (yield* registry.getInstance(refusedId))!.snapshot.refresh;

      const slugs = limited.models.map((model) => model.slug);
      expect(slugs).toContain("claude-opus-5");
      expect(slugs).not.toContain("claude-fable-5");
      expect(
        limited.models.find((model) => model.slug === "claude-opus-5")?.capabilities
          ?.optionDescriptors,
      ).not.toContainEqual(expect.objectContaining({ id: "fastMode" }));
      expect(refused).toMatchObject({ status: "warning", auth: { status: "unknown" } });
      expect(refused.message).toContain("claude: this machine is not enrolled");
    }).pipe(withRegistryLayer),
  );

  it.live("probes Claude with the provider host environment, not the server's own", () =>
    Effect.gen(function* () {
      if (yield* HostProcess.isWindows) return;

      const fixtures = yield* makeTildeProviderFixtures();
      const claudeId = ProviderInstanceId.make("claude_host_environment");
      const hostEnvironment = {
        ...(yield* HostProcess.Environment),
        ONICODE_CLAUDE_FAIL_STDERR: "claude: seen through the provider host environment\n",
      };
      const snapshot = yield* Effect.gen(function* () {
        const { registry } = yield* makeProviderInstanceRegistry<ClaudeDriverEnv>({
          drivers: [ClaudeDriver],
          configMap: {
            [claudeId]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
              config: makeClaudeConfig({
                enabled: true,
                binaryPath: fixtures.claudeBinaryPath,
                homePath: fixtures.claudeHomePath,
              }),
            },
          },
        });
        return yield* (yield* registry.getInstance(claudeId))!.snapshot.refresh;
      }).pipe(Effect.provideService(HostProcess.Environment, hostEnvironment));

      expect(snapshot.message).toContain("seen through the provider host environment");
    }).pipe(withRegistryLayer),
  );

  it.live("keeps usage and uncapped efforts when the CLI rejects get_settings", () =>
    Effect.gen(function* () {
      if (yield* HostProcess.isWindows) return;

      const fixtures = yield* makeTildeProviderFixtures();
      const claudeId = ProviderInstanceId.make("claude_settings_unsupported");
      const { registry } = yield* makeProviderInstanceRegistry<ClaudeDriverEnv>({
        drivers: [ClaudeDriver],
        configMap: {
          [claudeId]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            environment: [
              { name: "ONICODE_CLAUDE_SETTINGS_UNSUPPORTED", value: "1", sensitive: false },
            ],
            config: makeClaudeConfig({
              enabled: true,
              binaryPath: fixtures.claudeBinaryPath,
              homePath: fixtures.claudeHomePath,
            }),
          },
        },
      });
      const claude = yield* registry.getInstance(claudeId);

      const snapshot = yield* claude!.snapshot.refresh;
      const effortLabels = snapshot.models.flatMap((model) =>
        (model.capabilities?.optionDescriptors ?? []).flatMap((descriptor) =>
          descriptor.id === "effort" && descriptor.type === "select"
            ? descriptor.options.map((option) => option.label)
            : [],
        ),
      );
      expect(effortLabels).toContain("Max");
      expect(effortLabels.some((label) => label.includes("capped"))).toBe(false);
      expect(snapshot.auth).toMatchObject({ status: "authenticated", email: "test@example.com" });
      expect(snapshot.usageLimits?.windows[0]?.usedPercent).toBe(100);
    }).pipe(withRegistryLayer),
  );

  it.effect("Claude's one-probe fallback keeps the last account once, then warns", () =>
    Effect.gen(function* () {
      if (yield* HostProcess.isWindows) return;

      const fixtures = yield* makeTildeProviderFixtures();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const probeStatePath = path.join(fixtures.claudeHomePath, "probe-state.json");
      const probeLogPath = path.join(fixtures.claudeHomePath, "probes.log");
      const fakeClaudePath = path.join(fixtures.claudeHomePath, "claude-probe-recovery.mjs");
      yield* fs.writeFileString(
        fakeClaudePath,
        [
          "#!/usr/bin/env node",
          'import * as fs from "node:fs";',
          'import * as readline from "node:readline";',
          'if (process.argv.includes("--version")) { process.stdout.write("claude 2.1.219\\n"); process.exit(0); }',
          `const statePath = ${JSON.stringify(probeStatePath)};`,
          `const logPath = ${JSON.stringify(probeLogPath)};`,
          "const lines = readline.createInterface({ input: process.stdin });",
          'lines.on("line", (line) => {',
          "  const message = JSON.parse(line);",
          '  if (message.type !== "control_request") return;',
          "  const subtype = message.request?.subtype;",
          '  if (subtype === "initialize") {',
          '    fs.appendFileSync(logPath, "probe\\n");',
          '    const state = JSON.parse(fs.readFileSync(statePath, "utf8"));',
          "    if (state.fail) {",
          '      process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "error", request_id: message.request_id, error: "initialization failed" } }) + "\\n");',
          "      return;",
          "    }",
          '    process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: { commands: [{ name: state.command, description: "", argumentHint: "" }], agents: [], models: [], output_style: "default", available_output_styles: ["default"], account: { email: state.email, organization: state.organization, subscriptionType: "pro", tokenSource: "oauth" } } } }) + "\\n");',
          "    return;",
          "  }",
          '  if (subtype === "get_usage") {',
          '    process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: { session: {}, subscription_type: "pro", rate_limits_available: true, rate_limits: { five_hour: { utilization: 12, resets_at: "2026-07-18T14:39:00Z" } } } } }) + "\\n");',
          "    return;",
          "  }",
          '  if (subtype === "get_settings") {',
          '    process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: { effective: {}, sources: [] } } }) + "\\n");',
          "    return;",
          "  }",
          "});",
          "const keepAlive = setInterval(() => {}, 1_000);",
          'lines.on("close", () => { clearInterval(keepAlive); process.exit(0); });',
        ].join("\n"),
      );
      yield* fs.chmod(fakeClaudePath, 0o755);
      const setProbeState = (state: {
        readonly fail: boolean;
        readonly command: string;
        readonly email: string;
        readonly organization: string;
      }) => fs.writeFileString(probeStatePath, JSON.stringify(state));
      const readProbeCount = fs.readFileString(probeLogPath).pipe(
        Effect.map((content) => content.trim().split("\n").filter(Boolean).length),
        Effect.orElseSucceed(() => 0),
      );
      yield* setProbeState({
        fail: false,
        command: "last-good",
        email: "account-a@example.com",
        organization: "org-a",
      });
      const claudeId = ProviderInstanceId.make("claude_probe_recovery");

      const { registry } = yield* makeProviderInstanceRegistry<ClaudeDriverEnv>({
        drivers: [ClaudeDriver],
        configMap: {
          [claudeId]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            config: makeClaudeConfig({
              enabled: true,
              binaryPath: fakeClaudePath,
              homePath: fixtures.claudeHomePath,
            }),
          },
        },
      });
      const claude = yield* registry.getInstance(claudeId);
      expect(claude).toBeDefined();

      const first = yield* claude!.snapshot.refresh;
      expect(first).toMatchObject({
        status: "ready",
        auth: { status: "authenticated", email: "account-a@example.com", workspaceId: "org-a" },
        slashCommands: expect.arrayContaining([expect.objectContaining({ name: "last-good" })]),
      });
      expect(first.usageLimits?.unavailable).toBeUndefined();
      expect(yield* readProbeCount).toBe(1);

      yield* TestClock.adjust("1 second");
      yield* claude!.invalidateCaches ?? Effect.void;
      yield* setProbeState({
        fail: true,
        command: "recovered",
        email: "account-b@example.com",
        organization: "org-b",
      });
      const fallback = yield* claude!.snapshot.refresh;
      expect(fallback).toMatchObject({
        status: "ready",
        auth: { status: "authenticated", email: "account-a@example.com", workspaceId: "org-a" },
        slashCommands: expect.arrayContaining([expect.objectContaining({ name: "last-good" })]),
      });
      const fallbackProbeCount = yield* readProbeCount;
      expect(fallbackProbeCount).toBeGreaterThan(1);

      const repeatedFailure = yield* claude!.snapshot.refresh;
      expect(repeatedFailure).toMatchObject({
        status: "warning",
        auth: { status: "unknown" },
        message: "Claude Agent CLI failed while checking account status.",
      });
      expect(repeatedFailure.slashCommands).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ name: "last-good" })]),
      );
      const repeatedProbeCount = yield* readProbeCount;
      expect(repeatedProbeCount).toBeGreaterThan(fallbackProbeCount);

      yield* setProbeState({
        fail: false,
        command: "recovered",
        email: "account-b@example.com",
        organization: "org-b",
      });
      const recovered = yield* claude!.snapshot.refresh;
      expect(recovered).toMatchObject({
        status: "ready",
        auth: { status: "authenticated", email: "account-b@example.com", workspaceId: "org-b" },
        slashCommands: expect.arrayContaining([expect.objectContaining({ name: "recovered" })]),
      });
      expect(recovered.usageLimits?.unavailable).toBeUndefined();
      expect(yield* readProbeCount).toBeGreaterThan(repeatedProbeCount);
    }).pipe(withRegistryLayer),
  );

  const makeClaudeCacheFixture = Effect.fnUntraced(function* (
    state: "signed-out" | "usage-failed",
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const fixtures = yield* makeTildeProviderFixtures();
    const recovered = path.join(fixtures.claudeHomePath, "recovered");
    const instanceId = ProviderInstanceId.make("claude_cache");
    const { registry } = yield* makeProviderInstanceRegistry({
      drivers: [ClaudeDriver],
      configMap: {
        [instanceId]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          environment: [
            {
              name:
                state === "signed-out"
                  ? "ONICODE_CLAUDE_LOGIN_MARKER"
                  : "ONICODE_CLAUDE_USAGE_FAILS_UNTIL",
              value: recovered,
              sensitive: false,
            },
          ],
          config: makeClaudeConfig({
            enabled: true,
            binaryPath: fixtures.claudeBinaryPath,
            homePath: fixtures.claudeHomePath,
          }),
        },
      },
    });
    const instance = yield* registry.getInstance(instanceId);
    expect(instance).toBeDefined();
    return {
      refresh: instance!.snapshot.refresh,
      recover: fs.writeFileString(recovered, ""),
    };
  });

  for (const state of ["signed-out", "usage-failed"] as const) {
    it.effect.skipIf(windowsHost)(
      state === "signed-out"
        ? "shows Claude usage on the first refresh after signing back in"
        : "retries Claude usage on the first refresh after a failed usage read",
      () =>
        Effect.gen(function* () {
          const fixture = yield* makeClaudeCacheFixture(state);
          const before = yield* fixture.refresh;
          if (state === "signed-out") {
            expect(before.auth.status).toBe("unauthenticated");
            expect(before.usageLimits).toBeUndefined();
          } else {
            expect(before.auth.status).toBe("authenticated");
            expect(before.usageLimits?.unavailable?.reason).toBe("probeFailed");
          }

          yield* fixture.recover;
          const after = yield* fixture.refresh;
          expect(after.auth.status).toBe("authenticated");
          expect(after.usageLimits?.unavailable).toBeUndefined();
          expect(after.usageLimits?.windows.map((window) => window.id)).toEqual(["five_hour"]);
        }).pipe(withRegistryLayer),
    );
  }

  it.effect(
    "shadows instances whose driver is not registered in this build without failing boot",
    () =>
      Effect.gen(function* () {
        const codexId = ProviderInstanceId.make("codex_main");
        const ghostId = ProviderInstanceId.make("ghost_main");

        const configMap: ProviderInstanceConfigMap = {
          [codexId]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: false,
            config: makeCodexConfig({}),
          },
          [ghostId]: {
            driver: ProviderDriverKind.make("ghostDriver"),
            displayName: "A fork-only driver we don't ship",
            enabled: false,
            config: { arbitrary: "payload", preserved: true },
          },
        };

        const { registry } = yield* makeProviderInstanceRegistry<CodexDriverEnv>({
          drivers: [CodexDriver],
          configMap,
        });

        const instances = yield* registry.listInstances;
        expect(instances).toHaveLength(1);
        expect(instances[0]!.instanceId).toBe(codexId);

        const unavailable = yield* registry.listUnavailable;
        expect(unavailable).toHaveLength(1);
        const ghost = unavailable[0]!;
        expect(ghost.instanceId).toBe(ghostId);
        expect(ghost.driver).toBe("ghostDriver");
        expect(ghost.availability).toBe("unavailable");
        expect(ghost.unavailableReason).toMatch(/ghostDriver/);
      }).pipe(withRegistryLayer),
  );
});

describe("ProviderInstanceRegistry secret environment", () => {
  const driverKind = ProviderDriverKind.make("fake");
  const instanceId = ProviderInstanceId.make("fake_main");
  const secret: SecretReference = {
    provider: SecretProviderId.make("personal"),
    reference: "op://Private/OpenAI/credential",
  };

  function setup(
    initial: Record<string, string>,
    configSchema: AnyProviderDriver["configSchema"] = Schema.Unknown,
    config: unknown = {},
  ) {
    const vault = new Map(Object.entries(initial));
    const reads: Array<ReadonlyArray<string>> = [];
    const invalidated: Array<ReadonlyArray<string>> = [];
    const created: Array<ResolvedProviderInstanceEnvironment> = [];
    const configs: Array<unknown> = [];
    const driver: AnyProviderDriver = {
      driverKind,
      metadata: { displayName: "Fake" },
      configSchema,
      defaultConfig: () => ({}),
      create: (input) =>
        Effect.sync(() => {
          created.push(input.environment);
          configs.push(input.config);
          return { instanceId: input.instanceId, enabled: input.enabled } as ProviderInstance;
        }),
    };
    const gate = Deferred.makeUnsafe<void>();
    const resolver = Layer.succeed(SecretResolver.SecretResolver, {
      label: (provider) => Effect.succeed(provider),
      read: (references) =>
        Deferred.await(gate).pipe(
          Effect.andThen(
            Effect.sync(() => {
              reads.push(references.map((reference) => reference.reference));
              return references.map((reference) => vault.get(reference.reference));
            }),
          ),
        ),
      invalidate: (references = []) =>
        Effect.sync(() => {
          if (Array.isArray(references)) {
            invalidated.push(references.map((reference) => reference.reference));
          }
        }),
    });
    const configMap: ProviderInstanceConfigMap = {
      [instanceId]: {
        driver: driverKind,
        config,
        environment: [
          { name: "OPENAI_API_KEY", value: secret, sensitive: true },
          { name: "BASE_URL", value: "https://example.test", sensitive: false },
        ],
      },
    };
    const makeGated = makeProviderInstanceRegistry({ drivers: [driver], configMap }).pipe(
      Effect.provide(resolver),
    );
    // Secrets are read after startup, so wait for the change that applies them.
    const make = Effect.gen(function* () {
      const built = yield* makeGated;
      const changes = yield* built.registry.subscribeChanges;
      yield* Deferred.succeed(gate, undefined);
      yield* PubSub.take(changes);
      return built;
    });
    return { vault, reads, invalidated, created, configs, configMap, make, makeGated, gate };
  }

  it.effect("starts an instance with the secret its environment points at", () => {
    const fixture = setup({ [secret.reference]: "sk-live" });
    return Effect.gen(function* () {
      const { registry } = yield* fixture.make;

      expect(yield* registry.getInstance(instanceId)).toBeDefined();
      expect(fixture.created).toEqual([
        [
          { name: "OPENAI_API_KEY", value: "sk-live", sensitive: true },
          { name: "BASE_URL", value: "https://example.test", sensitive: false },
        ],
      ]);
    });
  });

  // An empty secret must not let a driver fall back to a credential the server inherited.
  it.effect.each([
    ["missing", {}],
    ["empty", { [secret.reference]: " " }],
  ] as const)("marks an instance unavailable when its secret is %s", ([, initial]) => {
    const fixture = setup(initial);
    return Effect.gen(function* () {
      const { registry, mutator } = yield* fixture.make;
      const readsAtStartup = fixture.reads.length;

      expect(yield* registry.getInstance(instanceId)).toBeUndefined();
      expect(fixture.created).toEqual([]);
      const [unavailable] = yield* registry.listUnavailable;
      expect(unavailable?.instanceId).toBe(instanceId);
      expect(unavailable?.unavailableReason).toContain("OPENAI_API_KEY");

      // A settings save that leaves it alone does not read the vault again.
      yield* mutator.reconcile({ ...fixture.configMap });
      expect(fixture.reads).toHaveLength(readsAtStartup);
      expect(yield* registry.listUnavailable).toHaveLength(1);
    });
  });

  it.effect("re-reads secrets on reload and rebuilds only when they changed", () => {
    const fixture = setup({});
    return Effect.gen(function* () {
      const { registry, mutator } = yield* fixture.make;

      fixture.vault.set(secret.reference, "sk-live");
      yield* mutator.reloadSecrets();
      expect(fixture.invalidated).toEqual([[secret.reference]]);
      expect(yield* registry.getInstance(instanceId)).toBeDefined();
      expect(yield* registry.listUnavailable).toEqual([]);

      yield* mutator.reloadSecrets(instanceId);
      expect(fixture.created).toHaveLength(1);

      fixture.vault.set(secret.reference, "sk-rotated");
      yield* mutator.reloadSecrets(instanceId);
      expect(fixture.created.map((environment) => environment[0]?.value)).toEqual([
        "sk-live",
        "sk-rotated",
      ]);
    });
  });

  it.effect("rebuilds the selected instances once for each change of the host PATH", () => {
    const fixture = setup({ [secret.reference]: "sk-live" });
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
    return Effect.gen(function* () {
      const { mutator } = yield* fixture.make;
      const selection = { instanceIds: [instanceId], complete: true };
      const rebuild = mutator.rebuildOnHostPathChange(Effect.succeed(selection));

      yield* rebuild;
      expect(fixture.created).toHaveLength(1);

      // The desktop app sends the login shell's PATH after the server has built its instances.
      env.PATH = "/usr/bin:/home/me/.local/bin";
      // An incomplete selection leaves the PATH for the next refresh, which keeps what it built.
      yield* mutator.rebuildOnHostPathChange(
        Effect.succeed({ instanceIds: [instanceId], complete: false }),
      );
      expect(fixture.created).toHaveLength(2);
      yield* rebuild;
      yield* rebuild;
      expect(fixture.created).toHaveLength(2);

      // A refresh that arrives mid-rebuild must not probe the instance about to be replaced.
      env.PATH = "/usr/bin:/opt/homebrew/bin";
      const selecting = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const held = yield* mutator
        .rebuildOnHostPathChange(
          Deferred.succeed(selecting, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as(selection),
          ),
        )
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(selecting);
      const unchanged = yield* rebuild.pipe(
        Effect.andThen(Effect.sync(() => fixture.created.length)),
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(held);
      expect(yield* Fiber.join(unchanged)).toBe(3);

      // A refresh dropped mid-rebuild (its client left) still finishes the rebuild for the others.
      env.PATH = "/usr/bin:/opt/local/bin";
      const dropped = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const interrupted = yield* mutator
        .rebuildOnHostPathChange(
          Deferred.succeed(dropped, undefined).pipe(
            Effect.andThen(Deferred.await(resume)),
            Effect.as(selection),
          ),
        )
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(dropped);
      yield* Fiber.interrupt(interrupted);
      const afterDrop = yield* rebuild.pipe(
        Effect.andThen(Effect.sync(() => fixture.created.length)),
        Effect.forkChild({ startImmediately: true }),
      );
      // A PATH that changes again while a waiter waits is built on before that waiter returns,
      // here by the dropped rebuild itself, which reads the PATH as it builds.
      env.PATH = "/usr/bin:/nix/bin";
      const newer = yield* rebuild.pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(newer);
      expect(yield* Fiber.join(afterDrop)).toBe(4);

      // A failed rebuild fails its waiters, and the PATH reverts to the last one that built.
      env.PATH = "/usr/bin:/snap/bin";
      const failing = yield* Deferred.make<void>();
      const fail = yield* Deferred.make<void>();
      const broken = yield* mutator
        .rebuildOnHostPathChange(
          Deferred.succeed(failing, undefined).pipe(
            Effect.andThen(Deferred.await(fail)),
            Effect.andThen(Effect.die("select failed")),
          ),
        )
        .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(failing);
      const waiter = yield* rebuild.pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
      env.PATH = "/usr/bin:/sbin";
      const brokenNewer = yield* mutator
        .rebuildOnHostPathChange(Effect.die("select failed"))
        .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(fail, undefined);
      expect(Exit.isFailure(yield* Fiber.join(broken))).toBe(true);
      expect(Exit.isFailure(yield* Fiber.join(waiter))).toBe(true);
      expect(Exit.isFailure(yield* Fiber.join(brokenNewer))).toBe(true);
      env.PATH = "/usr/bin:/snap/bin";
      yield* rebuild;
      expect(fixture.created).toHaveLength(5);
    }).pipe(Effect.provideService(HostProcess.Environment, env));
  });

  it.effect("reads a config field typed SettingsSecretValue and rebuilds when it rotates", () => {
    const apiKey: SecretReference = { ...secret, reference: "op://Private/Gateway/key" };
    const fixture = setup(
      { [secret.reference]: "sk-live", [apiKey.reference]: "gw-live" },
      Schema.Struct({ apiKey: SettingsSecretValue, model: Schema.String }),
      { apiKey, model: "m" },
    );
    return Effect.gen(function* () {
      const { mutator } = yield* fixture.make;
      expect(fixture.reads.at(-1)).toEqual([secret.reference, apiKey.reference]);

      fixture.vault.set(apiKey.reference, "gw-rotated");
      yield* mutator.reloadSecrets();
      expect(fixture.configs).toEqual([
        { apiKey: "gw-live", model: "m" },
        { apiKey: "gw-rotated", model: "m" },
      ]);
    });
  });

  it.effect("keeps a working instance live when a reload cannot read its secret", () => {
    const fixture = setup({ [secret.reference]: "sk-live" });
    return Effect.gen(function* () {
      const { registry, mutator } = yield* fixture.make;

      fixture.vault.delete(secret.reference);
      yield* mutator.reloadSecrets();

      expect(yield* registry.getInstance(instanceId)).toBeDefined();
      expect(yield* registry.listUnavailable).toEqual([]);
      expect(fixture.created).toHaveLength(1);
    });
  });

  it.effect("starts without waiting for secrets to be read", () => {
    const fixture = setup({ [secret.reference]: "sk-live" });
    return Effect.gen(function* () {
      const { registry } = yield* fixture.makeGated;
      const changes = yield* registry.subscribeChanges;

      expect(yield* registry.getInstance(instanceId)).toBeUndefined();
      const [pending] = yield* registry.listUnavailable;
      expect(pending?.unavailableReason).toBe("Reading secrets…");

      yield* Deferred.succeed(fixture.gate, undefined);
      yield* PubSub.take(changes);
      expect(yield* registry.getInstance(instanceId)).toBeDefined();
      expect(yield* registry.listUnavailable).toEqual([]);
    });
  });
});
