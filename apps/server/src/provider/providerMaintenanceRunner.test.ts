import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { describe, it, assert } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUpdateState,
} from "@onicode/contracts";
import { ServerProviderUpdateError } from "@onicode/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as HostProcess from "@onicode/shared/HostProcess";
import { SpawnExecutableResolution } from "@onicode/shared/shell";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Settings from "../serverSettings.ts";
import * as ProviderAutoUpdate from "./ProviderAutoUpdate.ts";
import * as ProviderInstallationGate from "./ProviderInstallationGate.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import * as ModelManifest from "./ModelManifest.ts";
import { machineHasWork, workLease } from "./providerMaintenanceCommandCoordinator.ts";
import * as ProviderMaintenanceRunner from "./providerMaintenanceRunner.ts";
import * as ProviderLatestVersions from "@onicode/provider-core/server/ProviderLatestVersions";
import {
  createProviderVersionAdvisory,
  enrichProviderSnapshotWithVersionAdvisory,
  makeManualOnlyProviderMaintenanceCapabilities,
  makeProviderMaintenanceCapabilities,
  type ProviderMaintenanceCapabilities,
} from "@onicode/provider-core/server/maintenanceResolver";
const isServerProviderUpdateError = Schema.is(ServerProviderUpdateError);
class ManagedInstallError extends Schema.TaggedError<ManagedInstallError>()("ManagedInstallError", {
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

const CODEX_DRIVER = ProviderDriverKind.make("codex");
const NATIVE_CLI_DRIVER = ProviderDriverKind.make("nativeCli");
const OPENCODE_DRIVER = ProviderDriverKind.make("opencode");
const CODEX_INSTANCE_ID = ProviderInstanceId.make("codex");
const NATIVE_CLI_INSTANCE_ID = ProviderInstanceId.make("nativeCli");
const OPENCODE_INSTANCE_ID = ProviderInstanceId.make("opencode");
const encoder = new TextEncoder();

// Pin Linux so raw command/args assertions bypass Windows shim resolution.
const layerNonWindowsPlatform = Layer.succeed(HostProcess.Platform, "linux");

function lifecycleFor(provider: ProviderDriverKind): ProviderMaintenanceCapabilities {
  if (provider === NATIVE_CLI_DRIVER) {
    return makeProviderMaintenanceCapabilities({
      provider,
      packageName: null,
      updateExecutable: "native-agent",
      updateArgs: ["update"],
      updateLockKey: "native-agent",
    });
  }
  return makeProviderMaintenanceCapabilities({
    provider,
    packageName: provider === OPENCODE_DRIVER ? "opencode-ai" : "@openai/codex",
    updateExecutable: "npm",
    updateArgs:
      provider === OPENCODE_DRIVER
        ? ["install", "-g", "opencode-ai@latest"]
        : ["install", "-g", "@openai/codex@latest"],
    updateLockKey: "npm-global",
  });
}

const baseProvider: ServerProvider = {
  instanceId: CODEX_INSTANCE_ID,
  driver: CODEX_DRIVER,
  enabled: true,
  installed: true,
  version: "0.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-04-10T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

const baseNativeCliProvider: ServerProvider = {
  ...baseProvider,
  instanceId: NATIVE_CLI_INSTANCE_ID,
  driver: NATIVE_CLI_DRIVER,
};

const baseOpenCodeProvider: ServerProvider = {
  ...baseProvider,
  instanceId: OPENCODE_INSTANCE_ID,
  driver: OPENCODE_DRIVER,
};

const layerLatestVersionHttpClient = (version: string) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json({ version }, { headers: { "content-type": "application/json" } }),
        ),
      ),
    ),
  );

function mockHandle(result: {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly code?: number;
  readonly exitCode?: Effect.Effect<ChildProcessSpawner.ExitCode>;
}) {
  const exitCode =
    result.exitCode ?? Effect.succeed(ChildProcessSpawner.ExitCode(result.code ?? 0));
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode,
    exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.make(encoder.encode(result.stdout ?? "")),
    stderr: Stream.make(encoder.encode(result.stderr ?? "")),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

function layerMockSpawner(
  handler: (
    command: string,
    args: ReadonlyArray<string>,
    options: { readonly env?: NodeJS.ProcessEnv | undefined },
  ) => {
    readonly stdout?: string;
    readonly stderr?: string;
    readonly code?: number;
    readonly exitCode?: Effect.Effect<ChildProcessSpawner.ExitCode>;
  },
) {
  return Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      const childProcess = command as unknown as {
        readonly command: string;
        readonly args: ReadonlyArray<string>;
        readonly options: { readonly env?: NodeJS.ProcessEnv | undefined };
      };
      return Effect.succeed(
        mockHandle(handler(childProcess.command, childProcess.args, childProcess.options)),
      );
    }),
  );
}

function makeRegistry(
  initialProviders: ServerProvider | ReadonlyArray<ServerProvider> = baseProvider,
  options?: {
    readonly installedVersionAfterUpdate?: string;
  },
) {
  return Effect.gen(function* () {
    const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>(
      Array.isArray(initialProviders) ? initialProviders : [initialProviders],
    );
    const updateStatesRef = yield* Ref.make<ReadonlyArray<ServerProviderUpdateState>>([]);

    const setProviderMaintenanceActionState = Effect.fn(
      "providerMaintenanceRunner.test.setProviderMaintenanceActionState",
    )(function* (input: {
      readonly instanceIds: ReadonlyArray<ProviderInstanceId>;
      readonly action: "update";
      readonly state: ServerProviderUpdateState | null;
    }) {
      const targetIds = new Set(input.instanceIds);
      const updateState = input.state;
      if (updateState) {
        yield* Ref.update(updateStatesRef, (states) => [...states, updateState]);
      }
      return yield* Ref.updateAndGet(providersRef, (providers) =>
        providers.map((candidate) => {
          if (!targetIds.has(candidate.instanceId)) {
            return candidate;
          }
          if (!updateState) {
            const { updateState: _updateState, ...providerWithoutUpdateState } = candidate;
            return providerWithoutUpdateState;
          }
          return {
            ...candidate,
            updateState,
          };
        }),
      );
    });

    const registry: ProviderRegistry.ProviderRegistry["Service"] = {
      getProviders: Ref.get(providersRef),
      refresh: () => Ref.get(providersRef),
      refreshInstance: () => Ref.get(providersRef),
      reloadSecretsAndRefresh: () => Ref.get(providersRef),
      applySecretAndRefresh: () => Ref.get(providersRef),
      prepareUpdate: () => Effect.void,
      refreshAfterUpdate: () => {
        const version = options?.installedVersionAfterUpdate;
        if (version === undefined) {
          return Ref.get(providersRef);
        }
        return Ref.updateAndGet(providersRef, (providers) =>
          providers.map((provider) => ({
            ...provider,
            version,
          })),
        );
      },
      refreshWorkspaceSnapshot: () => Ref.get(providersRef),
      pruneMissingSkills: () => Ref.get(providersRef),
      runtimeModeLimits: () => Effect.succeed([]),
      invalidateModelCaches: () => Effect.void,
      refreshModelCatalog: Effect.void,
      refreshUsageLimits: () => Effect.void,
      getProviderMaintenanceCapabilitiesForInstance: (_instanceId, provider) =>
        Effect.succeed(lifecycleFor(provider)),
      setProviderMaintenanceActionState,
      streamChanges: Stream.empty,
    };

    return {
      registry,
      providersRef,
      updateStatesRef,
    };
  });
}

const makeTestRunner = (
  registry: ProviderRegistry.ProviderRegistry["Service"],
  manifest: ModelManifest.ModelManifestData | (() => ModelManifest.ModelManifestData) = {
    version: 1,
    currentModels: {},
    compatibility: [CODEX_DRIVER, OPENCODE_DRIVER].map((driver) => ({
      driver,
      onicodeRange: ">=0.0.42",
      ranges: [],
    })),
  },
  latestVersions: Layer.Layer<ProviderLatestVersions.ProviderLatestVersions> = ProviderLatestVersions.layer,
) => {
  const readManifest = Effect.sync(() => (typeof manifest === "function" ? manifest() : manifest));
  return Layer.build(
    ProviderMaintenanceRunner.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(ProviderRegistry.ProviderRegistry, registry),
          Layer.succeed(ModelManifest.ModelManifest, {
            current: readManifest,
            refresh: readManifest,
            forceRefresh: readManifest,
            refreshOnDemand: readManifest,
            refreshInBackground: Effect.void,
          }),
          latestVersions,
          NodeFileSystem.layer,
          // Layers memoize by reference, so a test that provides the gate shares it.
          ProviderInstallationGate.layer,
        ),
      ),
    ),
  ).pipe(Effect.map(Context.get(ProviderMaintenanceRunner.ProviderMaintenanceRunner)));
};

// Effect's spawner extends the real process.env, so a case sets it and returns what was there.
function replaceServerEnv(values: Record<string, string | undefined>) {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return previous;
}

describe("providerMaintenanceRunner", () => {
  it.effect("runs the allowlisted provider update command and records success", () => {
    const calls: Array<{ command: string; args: ReadonlyArray<string> }> = [];
    return Effect.gen(function* () {
      const { registry, updateStatesRef } = yield* makeRegistry(baseNativeCliProvider);
      const updater = yield* makeTestRunner(registry);

      const result = yield* updater.updateProvider(NATIVE_CLI_DRIVER);
      assert.deepStrictEqual(calls, [
        {
          command: "native-agent",
          args: ["update"],
        },
      ]);
      assert.strictEqual(result.providers[0]?.updateState?.status, "succeeded");
      assert.deepStrictEqual(
        (yield* Ref.get(updateStatesRef)).map((state) => [state.status, state.message]),
        [
          ["queued", "Waiting for another provider update to finish."],
          ["running", "Checking for the latest version"],
          ["running", "Waiting for running provider work to finish."],
          ["running", "Running native-agent update"],
          ["running", "Verifying the installed version"],
          ["succeeded", "Provider updated."],
        ],
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("1.0.0"),
          layerMockSpawner((command, args) => {
            calls.push({ command, args });
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  });

  it.effect("auto-updates a day-old release when idle and retries a failure once", () => {
    const installed: string[] = [];
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const settings = yield* Settings.ServerSettingsService;
      const versionAdvisory = createProviderVersionAdvisory({
        driver: NATIVE_CLI_DRIVER,
        currentVersion: baseNativeCliProvider.version,
        latestVersion: "1.0.0",
        maintenanceCapabilities: lifecycleFor(NATIVE_CLI_DRIVER),
      });
      const candidate = { ...baseNativeCliProvider, versionAdvisory };
      const { registry, providersRef } = yield* makeRegistry([
        candidate,
        { ...candidate, instanceId: ProviderInstanceId.make("native_work") },
        { ...baseProvider, versionAdvisory: { ...versionAdvisory, canUpdate: false } },
        { ...baseOpenCodeProvider, enabled: false, versionAdvisory },
        {
          ...baseProvider,
          instanceId: ProviderInstanceId.make("broken"),
          versionAdvisory,
          compatibilityAdvisory: {
            status: "supported",
            latestVersionStatus: "broken",
            message: null,
            recommendedVersion: "1.0.0",
            recommendedRange: null,
          },
        },
      ]);
      const runner = yield* makeTestRunner(registry);
      const otherServerBusy = yield* Ref.make(false);
      // Counts eligibility reads, so work can start at an exact point inside a sweep.
      const eligibilityReads = yield* Ref.make(0);
      const busyFromRead = yield* Ref.make(Number.POSITIVE_INFINITY);
      const machineBusy = Effect.all([
        Ref.get(otherServerBusy),
        Ref.getAndUpdate(eligibilityReads, (reads) => reads + 1),
        Ref.get(busyFromRead),
      ]).pipe(Effect.map(([busy, read, busyFrom]) => busy || read >= busyFrom));
      const sweep = ProviderAutoUpdate.sweep(machineBusy, new Map()).pipe(
        Effect.provideService(ProviderRegistry.ProviderRegistry, registry),
        Effect.provideService(ProviderMaintenanceRunner.ProviderMaintenanceRunner, runner),
      );
      yield* sweep;
      yield* settings.updateSettings({ autoUpdateProviders: true });
      // Seeing the release starts its one-day wait.
      yield* sweep;
      yield* TestClock.adjust("1 day");
      yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES ('run-1', 'thread-1', 1, 'codex', 'waiting', '2026-12-01', '{}')`;
      yield* sweep;
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed'`;
      yield* settings.updateSettings({ enableProviderUpdateChecks: false });
      yield* sweep;
      yield* settings.updateSettings({ enableProviderUpdateChecks: true });
      yield* Ref.set(otherServerBusy, true);
      yield* sweep;
      assert.deepStrictEqual(installed, []);

      yield* Ref.set(otherServerBusy, false);
      yield* sweep;
      yield* sweep;
      assert.deepStrictEqual(installed, ["native-agent"]);
      assert.strictEqual((yield* registry.getProviders)[1]?.updateState?.status, "failed");

      yield* TestClock.adjust("1 day");
      // Work starts elsewhere once the retry has taken its lock, after this server's work drains
      // (the fourth read): the retry is not spent.
      yield* Ref.set(eligibilityReads, 0);
      yield* Ref.set(busyFromRead, 3);
      yield* sweep;
      assert.deepStrictEqual(installed, ["native-agent"]);
      assert.strictEqual((yield* registry.getProviders)[0]?.updateState?.status, "failed");
      yield* Ref.set(busyFromRead, Number.POSITIVE_INFINITY);
      yield* sweep;
      assert.deepStrictEqual(installed, ["native-agent", "native-agent"]);
      yield* TestClock.adjust("1 day");
      yield* sweep;
      assert.deepStrictEqual(installed, ["native-agent", "native-agent"]);

      // A newer release waits its own day, and the older release's failure is not its retry.
      const advise = (latestVersion: string) =>
        Ref.update(providersRef, (providers) =>
          providers.map((provider) =>
            provider.driver === NATIVE_CLI_DRIVER
              ? {
                  ...provider,
                  versionAdvisory: createProviderVersionAdvisory({
                    driver: NATIVE_CLI_DRIVER,
                    currentVersion: provider.version,
                    latestVersion,
                    maintenanceCapabilities: lifecycleFor(NATIVE_CLI_DRIVER),
                  }),
                }
              : provider,
          ),
        );
      yield* advise("1.1.0");
      yield* sweep;
      yield* TestClock.adjust("1 day");
      yield* sweep;
      assert.strictEqual(installed.length, 3);
      yield* TestClock.adjust("1 day");
      yield* sweep;
      assert.strictEqual(installed.length, 4);
      // The older release coming back as the latest starts its day again.
      yield* advise("1.0.0");
      yield* TestClock.adjust("1 day");
      yield* sweep;
      assert.strictEqual(installed.length, 4);

      const target = { provider: NATIVE_CLI_DRIVER, instanceId: candidate.instanceId };
      // The installer's version reaches `canStart`, which can refuse a newer release.
      const offered: Array<string | null> = [];
      yield* runner.updateProvider({
        provider: baseProvider.driver,
        instanceId: baseProvider.instanceId,
        canStart: (version) => Effect.sync(() => offered.push(version)).pipe(Effect.as(false)),
      });
      assert.deepStrictEqual(offered, ["1.0.0"]);
      // Eligibility lost while this server's work drains still drops the install.
      const answers = [true, false];
      yield* runner.updateProvider({
        provider: baseProvider.driver,
        instanceId: baseProvider.instanceId,
        canStart: () => Effect.sync(() => answers.shift() ?? false),
      });
      assert.deepStrictEqual(answers, []);
      yield* runner.updateProvider({ ...target, canStart: () => Effect.succeed(false) });
      assert.strictEqual(installed.length, 4);
      assert.strictEqual((yield* registry.getProviders)[0]?.updateState?.status, "failed");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          SqlitePersistence.layerMemory,
          Settings.ServerSettingsService.layerTest(),
          ProviderInstallationGate.layer,
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("1.0.0"),
          layerMockSpawner((command) => {
            installed.push(command);
            return { exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)) };
          }),
        ),
      ),
    );
  });

  it.effect("a work lease shows as machine work until it is released", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-work-lease-" });
      assert.isFalse(yield* machineHasWork(directory));
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* workLease(directory);
          assert.isTrue(yield* machineHasWork(directory));
        }),
      );
      assert.isFalse(yield* machineHasWork(directory));
      assert.isFalse(yield* machineHasWork(`${directory}/missing`));
      yield* fileSystem.writeFileString(`${directory}/file`, "");
      assert.isTrue(yield* machineHasWork(`${directory}/file`));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("runs the update command without the server's AppImage runtime", () =>
    Effect.gen(function* () {
      const appDir = "/tmp/.mount_Onicod-XXXX";
      const runtime = {
        APPIMAGE: "/home/ada/Onicode.AppImage",
        APPDIR: appDir,
        ARGV0: "/home/ada/Onicode.AppImage",
        OWD: "/home/ada",
        LD_LIBRARY_PATH: `${appDir}/usr/lib`,
      };
      const keys = Object.keys(runtime);
      yield* Effect.acquireRelease(
        Effect.sync(() => replaceServerEnv(runtime)),
        (previous) => Effect.sync(() => replaceServerEnv(previous)),
      );
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const seenPath = path.join(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-update-env-" }),
        "seen",
      );
      const nodeSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      // The real spawner builds the child's environment; only the executable is swapped for one that reports it.
      const reportingSpawner = ChildProcessSpawner.make((command) =>
        nodeSpawner.spawn(
          ChildProcess.make(
            process.execPath,
            [
              "-e",
              `require("node:fs").appendFileSync(process.argv[1], JSON.stringify(${JSON.stringify(keys)}.filter((key) => key in process.env)) + "\\n")`,
              seenPath,
            ],
            command._tag === "StandardCommand" ? command.options : {},
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const { registry } = yield* makeRegistry(baseNativeCliProvider);
        const updater = yield* makeTestRunner(registry);
        yield* updater.updateProvider(NATIVE_CLI_DRIVER);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerNonWindowsPlatform,
            layerLatestVersionHttpClient("1.0.0"),
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, reportingSpawner),
          ),
        ),
      );

      const seen = (yield* fileSystem.readFileString(seenPath)).trim().split("\n");
      assert.deepStrictEqual(seen, ["[]"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("allows Homebrew to fail a stalled download and retries after releasing its lock", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { registry } = yield* makeRegistry(baseProvider);
      const maintenance = makeProviderMaintenanceCapabilities({
        provider: CODEX_DRIVER,
        packageName: null,
        updateExecutable: "brew",
        updateArgs: ["upgrade", "--cask", "codex"],
        updateLockKey: "homebrew",
      });
      let curlConfigPath: string | undefined;
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          assert(command._tag === "StandardCommand");
          const configPath = command.options.env?.HOMEBREW_CURLRC;
          assert(typeof configPath === "string");
          curlConfigPath = configPath;
          const config = yield* fileSystem.readFileString(curlConfigPath).pipe(Effect.orDie);
          assert.include(config, "speed-limit = 1");
          assert.include(config, "speed-time = 120");
          return mockHandle({ code: 1, stderr: "curl: (28) Operation too slow" });
        }),
      );
      const updater = yield* makeTestRunner({
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: () => Effect.succeed(maintenance),
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      for (let attempt = 0; attempt < 2; attempt++) {
        const result = yield* updater.updateProvider(CODEX_DRIVER);
        assert.equal(result.providers[0]?.updateState?.status, "failed");
        assert.include(result.providers[0]?.updateState?.output ?? "", "Operation too slow");
        assert(curlConfigPath);
        assert.isFalse(yield* fileSystem.exists(curlConfigPath));
      }
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeFileSystem.layer,
          layerLatestVersionHttpClient("1.0.0"),
          Layer.succeed(HostProcess.Environment, {}),
          layerNonWindowsPlatform,
        ),
      ),
    ),
  );

  it.effect.each([
    { name: "succeeds", failure: undefined, status: "succeeded", message: "Provider updated." },
    { name: "fails", failure: "Download failed.", status: "failed", message: "Download failed." },
  ] as const)("runs a managed runtime update without a command: $name", (testCase) => {
    const spawned: Array<string> = [];
    let managedRuns = 0;
    return Effect.gen(function* () {
      const { registry, updateStatesRef } = yield* makeRegistry(
        { ...baseProvider, version: "1.0.0" },
        { installedVersionAfterUpdate: "1.1.0" },
      );
      const updater = yield* makeTestRunner({
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: (_instanceId, provider) =>
          Effect.succeed({
            ...makeManualOnlyProviderMaintenanceCapabilities({ provider, packageName: null }),
            latestVersion: "1.1.0",
            managedUpdate: {
              lockKey: "codex-managed",
              run: (onProgress) =>
                onProgress("Downloading the runtime.").pipe(
                  Effect.andThen(() => {
                    managedRuns += 1;
                    return testCase.failure === undefined
                      ? Effect.void
                      : Effect.fail(new ManagedInstallError({ detail: testCase.failure }));
                  }),
                ),
            },
          }),
      });
      // Open sessions keep the runtime they started on, so a managed update must not wait for them.
      const gate = yield* ProviderInstallationGate.ProviderInstallationGate;
      yield* gate.execute(CODEX_INSTANCE_ID, Effect.never).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      const result = yield* updater.updateProvider(CODEX_DRIVER);
      assert.strictEqual(managedRuns, 1);
      assert.deepStrictEqual(spawned, []);
      assert.strictEqual(result.providers[0]?.updateState?.status, testCase.status);
      assert.strictEqual(result.providers[0]?.updateState?.message, testCase.message);
      assert.include(
        (yield* Ref.get(updateStatesRef)).map((state) => state.message),
        "Downloading the runtime.",
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ProviderInstallationGate.layer,
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("9.9.9"),
          layerMockSpawner((command) => {
            spawned.push(command);
            return {};
          }),
        ),
      ),
    );
  });

  it.effect.each([
    { name: "current", probe: {}, skip: true },
    { name: "failed", probe: { status: "error" }, skip: false },
    { name: "behind", probe: { version: "2.1.309" }, skip: false },
    { name: "unknown", probe: { version: null }, skip: false },
    {
      name: "installed current",
      probe: { version: "2.1.309", installedVersion: "2.1.310" },
      skip: true,
    },
    { name: "installed behind", probe: { installedVersion: "2.1.309" }, skip: false },
    { name: "installed unknown", probe: { installedVersion: null }, skip: false },
  ] as const)("only skips a successful fresh current probe: $name", ({ probe, skip }) => {
    const calls: Array<{ command: string; args: ReadonlyArray<string> }> = [];
    const refreshedInstanceIds: Array<ProviderInstanceId> = [];
    return Effect.gen(function* () {
      const { registry, updateStatesRef, providersRef } = yield* makeRegistry({
        ...baseProvider,
        version: "2.1.309",
        versionAdvisory: {
          status: "behind_latest",
          currentVersion: "2.1.309",
          latestVersion: "2.1.310",
          updateCommand: "claude update",
          canUpdate: true,
          checkedAt: "2026-04-10T00:00:00.000Z",
          message: "Update available.",
        },
      });
      const updater = yield* makeTestRunner({
        ...registry,
        refreshInstance: (instanceId) => {
          refreshedInstanceIds.push(instanceId);
          return Ref.updateAndGet(providersRef, (providers) =>
            providers.map((provider) =>
              provider.instanceId === instanceId
                ? {
                    ...provider,
                    version: "2.1.310",
                    ...probe,
                    checkedAt: "2026-04-10T00:00:01.000Z",
                  }
                : provider,
            ),
          );
        },
        getProviderMaintenanceCapabilitiesForInstance: () =>
          Effect.succeed(
            makeProviderMaintenanceCapabilities({
              provider: CODEX_DRIVER,
              packageName: "@anthropic-ai/claude-code",
              updateExecutable: "claude",
              updateArgs: ["update"],
              updateLockKey: "claudeAgent-native",
            }),
          ),
      });

      const result = yield* updater.updateProvider(CODEX_DRIVER);
      assert.deepStrictEqual(refreshedInstanceIds, [CODEX_INSTANCE_ID]);
      assert.deepStrictEqual(calls, skip ? [] : [{ command: "claude", args: ["update"] }]);
      if (!skip) return;
      assert.strictEqual(result.providers[0]?.updateState?.status, "succeeded");
      assert.strictEqual(result.providers[0]?.updateState?.message, "Already up to date.");
      assert.deepStrictEqual(
        (yield* Ref.get(updateStatesRef)).map((state) => [state.status, state.message]),
        [
          ["queued", "Waiting for another provider update to finish."],
          ["running", "Checking for the latest version"],
          ["succeeded", "Already up to date."],
        ],
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("2.1.310"),
          layerMockSpawner((command, args) => {
            calls.push({ command, args });
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  });

  it.effect.each([
    {
      name: "last error line",
      stdout: "checking install\n",
      stderr: "Error: Could not detect the Codex installation method.\n\n",
      code: 1,
      message:
        "Update command exited with code 1: Error: Could not detect the Codex installation method.",
      output: "checking install",
    },
    {
      name: "npm system error over its trailing hints",
      stdout: "",
      stderr: [
        "npm error code EACCES",
        "npm error Error: EACCES: permission denied, rename '/usr/lib/node_modules/@openai/codex'",
        "npm error If you believe this might be a permissions issue, please double-check the permissions.",
        "npm error A complete log of this run can be found in: /tmp/npm-debug-0.log",
      ].join("\n"),
      code: 243,
      message:
        "Update command exited with code 243: npm error Error: EACCES: permission denied, rename '/usr/lib/node_modules/@openai/codex'",
      output: "npm error code EACCES",
    },
    {
      name: "npm network error over its proxy hint",
      stdout: "",
      stderr: [
        "npm error code ECONNREFUSED",
        "npm error syscall connect",
        "npm error errno ECONNREFUSED",
        "npm error FetchError: request to http://127.0.0.1:9/@openai%2fcodex failed, reason: connect ECONNREFUSED 127.0.0.1:9",
        "npm error     at ClientRequest.<anonymous> (/usr/lib/node_modules/npm/node_modules/minipass-fetch/lib/index.js:130:14)",
        "npm error",
        "npm error If you are behind a proxy, please make sure that the 'proxy' config is set properly.  See: 'npm help config'",
        "npm error A complete log of this run can be found in: /tmp/npm-debug-0.log",
      ].join("\n"),
      code: 1,
      message:
        "Update command exited with code 1: npm error FetchError: request to http://127.0.0.1:9/@openai%2fcodex failed, reason: connect ECONNREFUSED 127.0.0.1:9",
      output: "npm error code ECONNREFUSED",
    },
    {
      name: "npm registry error over its trailing hints",
      stdout: "",
      stderr: [
        "npm error code E404",
        "npm error 404 Not Found - GET https://npm.jsr.io/@openai%2fcodex",
        "npm error 404",
        "npm error 404  The requested resource '@openai/codex@latest' could not be found or you do not have permission to access it.",
        "npm error 404",
        "npm error 404 Note that you can also install from a",
        "npm error 404 tarball, folder, http url, or git url.",
        "npm error A complete log of this run can be found in: /tmp/npm-debug-0.log",
      ].join("\n"),
      code: 1,
      message:
        "Update command exited with code 1: npm error 404 Not Found - GET https://npm.jsr.io/@openai%2fcodex",
      output: "npm error code E404",
    },
  ] as const)(
    "records command failure output in provider update state: $name",
    ({ stdout, stderr, code, message, output }) =>
      Effect.gen(function* () {
        const { registry } = yield* makeRegistry();
        const updater = yield* makeTestRunner(registry);

        const result = yield* updater.updateProvider(CODEX_DRIVER);
        const updateState = result.providers[0]?.updateState;

        assert.strictEqual(updateState?.status, "failed");
        assert.strictEqual(updateState?.message, message);
        assert.include(updateState?.output ?? "", output);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerNonWindowsPlatform,
            layerLatestVersionHttpClient("1.0.0"),
            layerMockSpawner(() => ({ stdout, stderr, code })),
          ),
        ),
      ),
  );

  it.effect(
    "marks successful commands as unchanged when the refreshed provider is still outdated",
    () =>
      Effect.gen(function* () {
        const { registry } = yield* makeRegistry({
          ...baseProvider,
          installed: true,
          version: "0.1.0",
        });
        const updater = yield* makeTestRunner(registry);

        const result = yield* updater.updateProvider(CODEX_DRIVER);

        assert.strictEqual(result.providers[0]?.updateState?.status, "unchanged");
        assert.include(result.providers[0]?.updateState?.message ?? "", "still detects");
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerNonWindowsPlatform,
            layerLatestVersionHttpClient("9.9.9"),
            layerMockSpawner(() => ({ stdout: "updated" })),
          ),
        ),
      ),
  );

  // A native updater such as `claude update` downloads a ~300 MB binary and
  // prints nothing while it does. Killed mid-download, it leaves a truncated
  // binary behind that later updates mistake for an install.
  it.effect.each([
    { runFor: "6 minutes", status: "succeeded", message: "Provider updated." },
    { runFor: "2 hours", status: "succeeded", message: "Provider updated." },
  ] as const)("lets a slow installer run for $runFor", ({ runFor, status, message }) => {
    const started = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry(baseNativeCliProvider);
      const updater = yield* makeTestRunner(registry);

      const update = yield* updater.updateProvider(NATIVE_CLI_DRIVER).pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      yield* TestClock.adjust(runFor);
      const result = yield* Fiber.join(update);

      assert.strictEqual(result.providers[0]?.updateState?.status, status);
      assert.strictEqual(result.providers[0]?.updateState?.message, message);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("1.0.0"),
          layerMockSpawner(() => ({
            exitCode: Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Effect.sleep(runFor)),
              Effect.as(ChildProcessSpawner.ExitCode(0)),
            ),
          })),
        ),
      ),
    );
  });

  it.effect("prevents concurrent updates for the same provider", () => {
    const startedLatch: { resolve: () => void } = { resolve: () => {} };
    const releaseLatch: { resolve: () => void } = { resolve: () => {} };
    const started = new Promise<void>((resolve) => {
      startedLatch.resolve = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseLatch.resolve = resolve;
    });
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry();
      const updater = yield* makeTestRunner(registry);

      const first = yield* updater.updateProvider(CODEX_DRIVER).pipe(Effect.forkScoped);
      yield* Effect.promise(() => started);

      const second = yield* updater.updateProvider(CODEX_DRIVER).pipe(Effect.exit);
      assert.strictEqual(Exit.isFailure(second), true);
      if (Exit.isFailure(second)) {
        const error = Cause.squash(second.cause);
        assert.strictEqual(isServerProviderUpdateError(error), true);
        if (isServerProviderUpdateError(error)) {
          assert.include(error.reason, "already running");
        }
      }

      releaseLatch.resolve();
      yield* Fiber.join(first);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("1.0.0"),
          layerMockSpawner(() => {
            startedLatch.resolve();
            return {
              stdout: "updated",
              exitCode: Effect.promise(() => release).pipe(
                Effect.as(ChildProcessSpawner.ExitCode(0)),
              ),
            };
          }),
        ),
      ),
    );
  });

  it.effect("holds every instance that shares the updated installation", () => {
    const CODEX_WORK_INSTANCE_ID = ProviderInstanceId.make("codex_work");
    const localAccount = ProviderInstanceId.make("codex_local_account");
    const updateStarted = Deferred.makeUnsafe<void>();
    const log: Array<string> = [];
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry(
        [
          baseProvider,
          { ...baseProvider, instanceId: CODEX_WORK_INSTANCE_ID },
          { ...baseProvider, instanceId: localAccount },
          baseOpenCodeProvider,
        ],
        { installedVersionAfterUpdate: "1.0.0" },
      );
      // OpenCode installs into the same npm prefix, so it shares the lock key but not the package.
      const updater = yield* makeTestRunner({
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: (instanceId, provider) =>
          Effect.succeed({
            ...lifecycleFor(provider),
            ...(instanceId === localAccount ? { update: null } : {}),
            ...(instanceId === CODEX_WORK_INSTANCE_ID ? {} : { installPath: "/bin/codex" }),
          }),
        prepareUpdate: (instanceIds) =>
          Effect.sync(() => log.push(`prepared ${instanceIds.join(",")}`)),
      });
      const gate = yield* ProviderInstallationGate.ProviderInstallationGate;

      const update = yield* updater.updateProvider(CODEX_DRIVER).pipe(Effect.forkScoped);
      yield* Deferred.await(updateStarted);
      const shared = yield* gate
        .execute(
          CODEX_WORK_INSTANCE_ID,
          Effect.sync(() => log.push("shared installation ran")),
        )
        .pipe(Effect.forkScoped);
      const other = yield* gate
        .execute(
          OPENCODE_INSTANCE_ID,
          Effect.sync(() => log.push("other driver ran")),
        )
        .pipe(Effect.forkScoped);
      yield* TestClock.adjust("1 minute");
      yield* Fiber.join(update);
      yield* Fiber.join(shared);
      yield* Fiber.join(other);

      assert.deepStrictEqual(log, [
        `prepared ${CODEX_INSTANCE_ID},${CODEX_WORK_INSTANCE_ID},${localAccount}`,
        "other driver ran",
        "update command exited",
        "shared installation ran",
      ]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ProviderInstallationGate.layer,
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("1.0.0"),
          layerMockSpawner(() => ({
            exitCode: Deferred.succeed(updateStarted, undefined).pipe(
              Effect.andThen(Effect.sleep("1 minute")),
              Effect.andThen(Effect.sync(() => log.push("update command exited"))),
              Effect.as(ChildProcessSpawner.ExitCode(0)),
            ),
          })),
        ),
      ),
    );
  });

  it.effect(
    "keeps the update command running and records its result when the caller is interrupted",
    () =>
      Effect.gen(function* () {
        const kills: Array<string> = [];
        const spawned = yield* Deferred.make<void>();
        const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
        const finished = yield* Deferred.make<ServerProviderUpdateState>();
        const spawner = ChildProcessSpawner.make(() =>
          Effect.acquireRelease(
            Deferred.succeed(spawned, undefined).pipe(
              Effect.as(
                ChildProcessSpawner.makeHandle({
                  pid: ChildProcessSpawner.ProcessId(1),
                  exitCode: Deferred.await(exit),
                  exitStatus: Effect.map(Deferred.await(exit), (code) => ({
                    _tag: "Exited",
                    code,
                  })),
                  isRunning: Effect.succeed(true),
                  kill: () => Effect.sync(() => kills.push("kill")),
                  unref: Effect.succeed(Effect.void),
                  stdin: Sink.drain,
                  stdout: Stream.make(encoder.encode("added 1 package")),
                  stderr: Stream.empty,
                  all: Stream.empty,
                  getInputFd: () => Sink.drain,
                  getOutputFd: () => Stream.empty,
                }),
              ),
            ),
            (handle) =>
              Deferred.isDone(exit).pipe(
                Effect.flatMap((exited) => (exited ? Effect.void : handle.kill())),
                Effect.ignore,
              ),
          ),
        );

        yield* Effect.gen(function* () {
          const { registry } = yield* makeRegistry(baseOpenCodeProvider);
          const updater = yield* makeTestRunner({
            ...registry,
            setProviderMaintenanceActionState: Effect.fn(
              "providerMaintenanceRunner.test.recordFinishedState",
            )(function* (input) {
              const providers = yield* registry.setProviderMaintenanceActionState(input);
              const status = input.state?.status;
              if (input.state && status !== "queued" && status !== "running") {
                yield* Deferred.succeed(finished, input.state);
              }
              return providers;
            }),
          });

          const caller = yield* updater.updateProvider(OPENCODE_DRIVER).pipe(Effect.forkChild);
          yield* Deferred.await(spawned);
          yield* Fiber.interrupt(caller);

          assert.deepStrictEqual(
            kills,
            [],
            "interrupting the updateProvider caller killed the running npm install",
          );

          yield* Deferred.succeed(exit, ChildProcessSpawner.ExitCode(0));
          const finalState = yield* Deferred.await(finished);
          assert.strictEqual(finalState.status, "succeeded");
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              layerNonWindowsPlatform,
              layerLatestVersionHttpClient("0.0.0"),
              Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
            ),
          ),
        );
      }),
  );

  // npm moves the working package and its bin shims aside before it downloads
  // the new version; a forced kill then (taskkill /F on Windows) leaves no CLI.

  // A hung installer would hold its installation until restart; Cancel signals it as shutdown does.
  it.effect("a cancelled update stops its installer gently and frees the installation", () =>
    Effect.gen(function* () {
      const kills: Array<unknown> = [];
      let spawns = 0;
      const spawned = yield* Deferred.make<void>();
      // Like the Node spawner, closing the command's scope signals the process and awaits its exit.
      const spawner = ChildProcessSpawner.make(() => {
        spawns += 1;
        if (spawns > 1) {
          return Effect.succeed(mockHandle({ stdout: "updated" }));
        }
        const exit = Deferred.makeUnsafe<ChildProcessSpawner.ExitCode>();
        return Effect.acquireRelease(
          Deferred.succeed(spawned, undefined).pipe(
            Effect.as(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(1),
                exitCode: Deferred.await(exit),
                exitStatus: Effect.map(Deferred.await(exit), (code) => ({
                  _tag: "Exited",
                  code,
                })),
                isRunning: Effect.succeed(true),
                kill: (options) =>
                  Effect.sync(() =>
                    kills.push([options?.killSignal ?? "SIGTERM", options?.forceKillAfter]),
                  ).pipe(
                    Effect.andThen(Deferred.succeed(exit, ChildProcessSpawner.ExitCode(143))),
                    Effect.asVoid,
                  ),
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.empty,
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              }),
            ),
          ),
          (handle) =>
            Deferred.isDone(exit).pipe(
              Effect.flatMap((exited) =>
                exited ? Effect.void : handle.kill().pipe(Effect.andThen(handle.exitCode)),
              ),
              Effect.ignore,
            ),
        );
      });

      yield* Effect.gen(function* () {
        const { registry } = yield* makeRegistry(baseOpenCodeProvider);
        const updater = yield* makeTestRunner(registry);
        const gate = yield* ProviderInstallationGate.ProviderInstallationGate;
        const update = yield* updater.updateProvider(OPENCODE_DRIVER).pipe(Effect.forkScoped);
        yield* Deferred.await(spawned);
        const work = yield* gate
          .execute(OPENCODE_INSTANCE_ID, Effect.succeed("provider work ran"))
          .pipe(Effect.forkScoped);

        const cancelled = yield* updater.cancelProviderUpdate({ provider: OPENCODE_DRIVER });
        const answered = yield* Fiber.join(update);

        assert.deepStrictEqual(kills, [["SIGTERM", undefined]]);
        assert.strictEqual(yield* Fiber.join(work), "provider work ran");
        for (const { providers } of [cancelled, answered]) {
          const state = providers[0]?.updateState;
          assert.deepStrictEqual([state?.status, state?.message], ["failed", "Update cancelled."]);
        }
        // Nothing is running now, so a second cancel changes nothing.
        yield* updater.cancelProviderUpdate({ provider: OPENCODE_DRIVER });
        assert.strictEqual(kills.length, 1);
        // The command lock and the cross-server lease are free, so a retry runs.
        const retry = yield* updater.updateProvider(OPENCODE_DRIVER).pipe(Effect.exit);
        assert.isTrue(Exit.isSuccess(retry));
        assert.strictEqual(kills.length, 1);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            ProviderInstallationGate.layer,
            layerNonWindowsPlatform,
            layerLatestVersionHttpClient("9.9.9"),
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
          ),
        ),
      );
    }),
  );

  it.effect("cancelling a queued update spawns no installer and frees the target", () =>
    Effect.gen(function* () {
      const spawnedCommands: Array<string> = [];
      const firstSpawned = yield* Deferred.make<void>();
      const firstExit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const secondQueued = yield* Deferred.make<void>();
      const spawner = ChildProcessSpawner.make((command) => {
        const childProcess = command as unknown as {
          readonly command: string;
          readonly args: ReadonlyArray<string>;
        };
        const invoked = [childProcess.command, ...childProcess.args].join(" ");
        spawnedCommands.push(invoked);
        if (invoked.includes("opencode-ai")) {
          return Effect.acquireRelease(
            Deferred.succeed(firstSpawned, undefined).pipe(
              Effect.as(
                ChildProcessSpawner.makeHandle({
                  pid: ChildProcessSpawner.ProcessId(1),
                  exitCode: Deferred.await(firstExit),
                  exitStatus: Effect.map(Deferred.await(firstExit), (code) => ({
                    _tag: "Exited",
                    code,
                  })),
                  isRunning: Effect.succeed(true),
                  kill: () =>
                    Deferred.succeed(firstExit, ChildProcessSpawner.ExitCode(143)).pipe(
                      Effect.asVoid,
                    ),
                  unref: Effect.succeed(Effect.void),
                  stdin: Sink.drain,
                  stdout: Stream.empty,
                  stderr: Stream.empty,
                  all: Stream.empty,
                  getInputFd: () => Sink.drain,
                  getOutputFd: () => Stream.empty,
                }),
              ),
            ),
            (handle) =>
              Deferred.isDone(firstExit).pipe(
                Effect.flatMap((exited) =>
                  exited ? Effect.void : handle.kill().pipe(Effect.andThen(handle.exitCode)),
                ),
                Effect.ignore,
              ),
          );
        }
        return Effect.succeed(mockHandle({ stdout: "updated" }));
      });

      yield* Effect.gen(function* () {
        const { registry } = yield* makeRegistry([baseOpenCodeProvider, baseProvider]);
        const updater = yield* makeTestRunner({
          ...registry,
          setProviderMaintenanceActionState: Effect.fn(
            "providerMaintenanceRunner.test.trackQueued",
          )(function* (input) {
            const providers = yield* registry.setProviderMaintenanceActionState(input);
            if (input.instanceIds.includes(CODEX_INSTANCE_ID) && input.state?.status === "queued") {
              yield* Deferred.succeed(secondQueued, undefined);
            }
            return providers;
          }),
        });

        const first = yield* updater.updateProvider(OPENCODE_DRIVER).pipe(Effect.forkScoped);
        yield* Deferred.await(firstSpawned);
        const second = yield* updater.updateProvider(CODEX_DRIVER).pipe(Effect.forkScoped);
        yield* Deferred.await(secondQueued);

        const cancelled = yield* updater.cancelProviderUpdate({ provider: CODEX_DRIVER });
        const secondResult = yield* Fiber.join(second);

        assert.deepStrictEqual(spawnedCommands, ["npm install -g opencode-ai@latest"]);
        for (const { providers } of [cancelled, secondResult]) {
          const codex = providers.find((entry) => entry.instanceId === CODEX_INSTANCE_ID);
          assert.deepStrictEqual(
            [codex?.updateState?.status, codex?.updateState?.message],
            ["failed", "Update cancelled."],
          );
        }
        assert.strictEqual(
          cancelled.providers.find((entry) => entry.instanceId === OPENCODE_INSTANCE_ID)
            ?.updateState?.status,
          "running",
        );

        yield* Deferred.succeed(firstExit, ChildProcessSpawner.ExitCode(0));
        const firstResult = yield* Fiber.join(first);
        assert.strictEqual(
          firstResult.providers.find((entry) => entry.instanceId === OPENCODE_INSTANCE_ID)
            ?.updateState?.status,
          "succeeded",
        );

        const retry = yield* updater.updateProvider(CODEX_DRIVER);
        assert.strictEqual(
          retry.providers.find((entry) => entry.instanceId === CODEX_INSTANCE_ID)?.updateState
            ?.status,
          "succeeded",
        );
        assert.deepStrictEqual(spawnedCommands, [
          "npm install -g opencode-ai@latest",
          "npm install -g @openai/codex@latest",
        ]);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerNonWindowsPlatform,
            layerLatestVersionHttpClient("0.0.0"),
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
          ),
        ),
      );
    }),
  );

  it.effect("cancelling a shared update from a sibling instance cancels the update for both", () =>
    Effect.gen(function* () {
      const CODEX_WORK = ProviderInstanceId.make("codex_work");
      let spawns = 0;
      const spawned = yield* Deferred.make<void>();
      const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const kills: Array<string> = [];
      const spawner = ChildProcessSpawner.make(() => {
        spawns += 1;
        if (spawns > 1) {
          return Effect.succeed(mockHandle({ stdout: "updated" }));
        }
        return Effect.acquireRelease(
          Deferred.succeed(spawned, undefined).pipe(
            Effect.as(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(1),
                exitCode: Deferred.await(exit),
                exitStatus: Effect.map(Deferred.await(exit), (code) => ({
                  _tag: "Exited",
                  code,
                })),
                isRunning: Effect.succeed(true),
                kill: () =>
                  Effect.sync(() => kills.push("kill")).pipe(
                    Effect.andThen(Deferred.succeed(exit, ChildProcessSpawner.ExitCode(143))),
                    Effect.asVoid,
                  ),
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.empty,
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              }),
            ),
          ),
          (handle) =>
            Deferred.isDone(exit).pipe(
              Effect.flatMap((exited) =>
                exited ? Effect.void : handle.kill().pipe(Effect.andThen(handle.exitCode)),
              ),
              Effect.ignore,
            ),
        );
      });

      yield* Effect.gen(function* () {
        const { registry } = yield* makeRegistry(
          [baseProvider, { ...baseProvider, instanceId: CODEX_WORK }],
          { installedVersionAfterUpdate: "1.0.0" },
        );
        const updater = yield* makeTestRunner(registry);

        const update = yield* updater.updateProvider(CODEX_DRIVER).pipe(Effect.forkScoped);
        yield* Deferred.await(spawned);

        const cancelled = yield* updater.cancelProviderUpdate({
          provider: CODEX_DRIVER,
          instanceId: CODEX_WORK,
        });
        const answered = yield* Fiber.join(update);

        assert.deepStrictEqual(kills, ["kill"]);
        for (const { providers } of [cancelled, answered]) {
          for (const id of [CODEX_INSTANCE_ID, CODEX_WORK]) {
            const state = providers.find((entry) => entry.instanceId === id)?.updateState;
            assert.deepStrictEqual(
              [state?.status, state?.message],
              ["failed", "Update cancelled."],
            );
          }
        }

        const retry = yield* updater.updateProvider({
          provider: CODEX_DRIVER,
          instanceId: CODEX_WORK,
        });
        for (const id of [CODEX_INSTANCE_ID, CODEX_WORK]) {
          assert.strictEqual(
            retry.providers.find((entry) => entry.instanceId === id)?.updateState?.status,
            "succeeded",
          );
        }
        assert.strictEqual(spawns, 2);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerNonWindowsPlatform,
            layerLatestVersionHttpClient("1.0.0"),
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
          ),
        ),
      );
    }),
  );

  it.effect(
    "keeps a queued sibling's state and cancellation intact when another instance retargets onto its installation",
    () =>
      Effect.gen(function* () {
        const CODEX_WORK = ProviderInstanceId.make("codex_work");
        let spawns = 0;
        const freshStarted = yield* Deferred.make<void>();
        const allowFresh = yield* Deferred.make<void>();
        const workQueued = yield* Deferred.make<void>();
        const firstSpawned = yield* Deferred.make<void>();
        const allowFirstExit = yield* Deferred.make<void>();
        const secondSpawned = yield* Deferred.make<void>();
        const secondExit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
        const kills: Array<string> = [];
        const spawner = ChildProcessSpawner.make(() => {
          spawns += 1;
          if (spawns === 1) {
            return Effect.acquireRelease(
              Deferred.succeed(firstSpawned, undefined).pipe(
                Effect.as(
                  ChildProcessSpawner.makeHandle({
                    pid: ChildProcessSpawner.ProcessId(1),
                    exitCode: Deferred.await(allowFirstExit).pipe(
                      Effect.as(ChildProcessSpawner.ExitCode(0)),
                    ),
                    exitStatus: Deferred.await(allowFirstExit).pipe(
                      Effect.as({
                        _tag: "Exited" as const,
                        code: ChildProcessSpawner.ExitCode(0),
                      }),
                    ),
                    isRunning: Effect.succeed(true),
                    kill: () =>
                      Effect.sync(() => kills.push("kill-1")).pipe(
                        Effect.andThen(Deferred.succeed(allowFirstExit, undefined)),
                        Effect.asVoid,
                      ),
                    unref: Effect.succeed(Effect.void),
                    stdin: Sink.drain,
                    stdout: Stream.empty,
                    stderr: Stream.empty,
                    all: Stream.empty,
                    getInputFd: () => Sink.drain,
                    getOutputFd: () => Stream.empty,
                  }),
                ),
              ),
              () => Effect.void,
            );
          }
          return Effect.acquireRelease(
            Deferred.succeed(secondSpawned, undefined).pipe(
              Effect.as(
                ChildProcessSpawner.makeHandle({
                  pid: ChildProcessSpawner.ProcessId(2),
                  exitCode: Deferred.await(secondExit),
                  exitStatus: Effect.map(Deferred.await(secondExit), (code) => ({
                    _tag: "Exited" as const,
                    code,
                  })),
                  isRunning: Effect.succeed(true),
                  kill: () =>
                    Effect.sync(() => kills.push("kill-2")).pipe(
                      Effect.andThen(
                        Deferred.succeed(secondExit, ChildProcessSpawner.ExitCode(143)),
                      ),
                      Effect.asVoid,
                    ),
                  unref: Effect.succeed(Effect.void),
                  stdin: Sink.drain,
                  stdout: Stream.empty,
                  stderr: Stream.empty,
                  all: Stream.empty,
                  getInputFd: () => Sink.drain,
                  getOutputFd: () => Stream.empty,
                }),
              ),
            ),
            (handle) =>
              Deferred.isDone(secondExit).pipe(
                Effect.flatMap((exited) =>
                  exited ? Effect.void : handle.kill().pipe(Effect.andThen(handle.exitCode)),
                ),
                Effect.ignore,
              ),
          );
        });

        yield* Effect.gen(function* () {
          const { registry, providersRef } = yield* makeRegistry(
            [
              { ...baseProvider, version: "0.9.0" },
              { ...baseProvider, instanceId: CODEX_WORK, version: "0.9.0" },
            ],
            { installedVersionAfterUpdate: "1.0.0" },
          );
          let firstFreshGated = false;
          const updater = yield* makeTestRunner({
            ...registry,
            setProviderMaintenanceActionState: (input) =>
              registry
                .setProviderMaintenanceActionState(input)
                .pipe(
                  Effect.tap(() =>
                    input.instanceIds.includes(CODEX_WORK) && input.state?.status === "queued"
                      ? Deferred.succeed(workQueued, undefined)
                      : Effect.void,
                  ),
                ),
            getProviderMaintenanceCapabilitiesForInstance: (instanceId, provider, options) => {
              const resolved = makeProviderMaintenanceCapabilities({
                provider,
                packageName: "@openai/codex",
                updateExecutable:
                  options?.fresh || instanceId === CODEX_WORK ? "/opt/homebrew/bin/brew" : "brew",
                updateArgs: ["upgrade", "--cask", "codex"],
                updateLockKey: "homebrew-retarget-queued",
              });
              if (options?.fresh && instanceId === CODEX_INSTANCE_ID && !firstFreshGated) {
                firstFreshGated = true;
                return Deferred.succeed(freshStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(allowFresh)),
                  Effect.as(resolved),
                );
              }
              return Effect.succeed(resolved);
            },
          });

          const firstUpdate = yield* updater.updateProvider(CODEX_DRIVER).pipe(Effect.forkScoped);
          yield* Deferred.await(freshStarted);

          const workUpdate = yield* updater
            .updateProvider({ provider: CODEX_DRIVER, instanceId: CODEX_WORK })
            .pipe(Effect.forkScoped);
          yield* Deferred.await(workQueued);

          yield* Deferred.succeed(allowFresh, undefined);
          yield* Deferred.await(firstSpawned);

          // CODEX_WORK has its own queued update on this lock, so the retarget must not clobber it.
          const workWhileFirstRuns = (yield* Ref.get(providersRef)).find(
            (entry) => entry.instanceId === CODEX_WORK,
          )?.updateState;
          assert.strictEqual(workWhileFirstRuns?.status, "queued");

          yield* Deferred.succeed(allowFirstExit, undefined);
          yield* Fiber.join(firstUpdate);
          yield* Deferred.await(secondSpawned);

          const cancelled = yield* updater.cancelProviderUpdate({
            provider: CODEX_DRIVER,
            instanceId: CODEX_WORK,
          });
          const workResult = yield* Fiber.join(workUpdate);

          assert.deepStrictEqual(kills, ["kill-2"]);
          for (const { providers } of [cancelled, workResult]) {
            const workState = providers.find(
              (entry) => entry.instanceId === CODEX_WORK,
            )?.updateState;
            assert.deepStrictEqual(
              [workState?.status, workState?.message],
              ["failed", "Update cancelled."],
            );
          }
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              layerNonWindowsPlatform,
              layerLatestVersionHttpClient("1.0.0"),
              Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
            ),
          ),
        );
      }),
  );

  it.effect(
    "cancelling a sibling bound by both an adopted update and a queued update stops both",
    () =>
      Effect.gen(function* () {
        const CODEX_WORK = ProviderInstanceId.make("codex_work");
        let spawns = 0;
        const firstSpawned = yield* Deferred.make<void>();
        const firstExit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
        const workQueued = yield* Deferred.make<void>();
        const kills: Array<string> = [];
        const spawner = ChildProcessSpawner.make(() => {
          spawns += 1;
          return Effect.acquireRelease(
            Deferred.succeed(firstSpawned, undefined).pipe(
              Effect.as(
                ChildProcessSpawner.makeHandle({
                  pid: ChildProcessSpawner.ProcessId(spawns),
                  exitCode: Deferred.await(firstExit),
                  exitStatus: Effect.map(Deferred.await(firstExit), (code) => ({
                    _tag: "Exited" as const,
                    code,
                  })),
                  isRunning: Effect.succeed(true),
                  kill: () =>
                    Effect.sync(() => kills.push(`kill-${spawns}`)).pipe(
                      Effect.andThen(
                        Deferred.succeed(firstExit, ChildProcessSpawner.ExitCode(143)),
                      ),
                      Effect.asVoid,
                    ),
                  unref: Effect.succeed(Effect.void),
                  stdin: Sink.drain,
                  stdout: Stream.empty,
                  stderr: Stream.empty,
                  all: Stream.empty,
                  getInputFd: () => Sink.drain,
                  getOutputFd: () => Stream.empty,
                }),
              ),
            ),
            (handle) =>
              Deferred.isDone(firstExit).pipe(
                Effect.flatMap((exited) =>
                  exited ? Effect.void : handle.kill().pipe(Effect.andThen(handle.exitCode)),
                ),
                Effect.ignore,
              ),
          );
        });

        yield* Effect.gen(function* () {
          const { registry } = yield* makeRegistry(
            [
              { ...baseProvider, version: "0.9.0" },
              { ...baseProvider, instanceId: CODEX_WORK, version: "0.9.0" },
            ],
            { installedVersionAfterUpdate: "1.0.0" },
          );
          const updater = yield* makeTestRunner({
            ...registry,
            setProviderMaintenanceActionState: (input) =>
              registry
                .setProviderMaintenanceActionState(input)
                .pipe(
                  Effect.tap(() =>
                    input.instanceIds.includes(CODEX_WORK) && input.state?.status === "queued"
                      ? Deferred.succeed(workQueued, undefined)
                      : Effect.void,
                  ),
                ),
            getProviderMaintenanceCapabilitiesForInstance: (instanceId, provider, options) =>
              Effect.succeed(
                makeProviderMaintenanceCapabilities({
                  provider,
                  packageName: "@openai/codex",
                  updateExecutable:
                    options?.fresh || instanceId === CODEX_WORK ? "/opt/homebrew/bin/brew" : "brew",
                  updateArgs: ["upgrade", "--cask", "codex"],
                  updateLockKey: "homebrew-adopted-overlap",
                }),
              ),
          });

          // First update retargets and adopts idle CODEX_WORK, then a second update queues on CODEX_WORK.
          const firstUpdate = yield* updater.updateProvider(CODEX_DRIVER).pipe(Effect.forkScoped);
          yield* Deferred.await(firstSpawned);
          const workUpdate = yield* updater
            .updateProvider({ provider: CODEX_DRIVER, instanceId: CODEX_WORK })
            .pipe(Effect.forkScoped);
          yield* Deferred.await(workQueued);

          const cancelled = yield* updater.cancelProviderUpdate({
            provider: CODEX_DRIVER,
            instanceId: CODEX_WORK,
          });
          const [firstResult, workResult] = yield* Effect.all([
            Fiber.join(firstUpdate),
            Fiber.join(workUpdate),
          ]);

          assert.strictEqual(spawns, 1);
          assert.deepStrictEqual(kills, ["kill-1"]);
          for (const result of [cancelled, firstResult]) {
            for (const id of [CODEX_INSTANCE_ID, CODEX_WORK]) {
              const state = result.providers.find((entry) => entry.instanceId === id)?.updateState;
              assert.deepStrictEqual(
                [state?.status, state?.message],
                ["failed", "Update cancelled."],
              );
            }
          }
          const workState = workResult.providers.find(
            (entry) => entry.instanceId === CODEX_WORK,
          )?.updateState;
          assert.deepStrictEqual(
            [workState?.status, workState?.message],
            ["failed", "Update cancelled."],
          );
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              layerNonWindowsPlatform,
              layerLatestVersionHttpClient("1.0.0"),
              Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
            ),
          ),
        );
      }),
  );

  it.effect(
    "clears removed sibling state before cancelling when interrupted during a retarget",
    () =>
      Effect.gen(function* () {
        const CODEX_WORK = ProviderInstanceId.make("codex_work");
        const clearingRemoved = yield* Deferred.make<void>();
        const allowClearRemoved = yield* Deferred.make<void>();
        const spawner = ChildProcessSpawner.make(() => Effect.die("spawner should not run"));

        yield* Effect.gen(function* () {
          const { registry } = yield* makeRegistry(
            [
              { ...baseProvider, version: "0.9.0" },
              { ...baseProvider, instanceId: CODEX_WORK, version: "0.9.0" },
            ],
            { installedVersionAfterUpdate: "1.0.0" },
          );
          const updater = yield* makeTestRunner({
            ...registry,
            setProviderMaintenanceActionState: (input) =>
              input.state === null && input.instanceIds.includes(CODEX_WORK)
                ? Deferred.succeed(clearingRemoved, undefined).pipe(
                    Effect.andThen(Deferred.await(allowClearRemoved)),
                    Effect.andThen(registry.setProviderMaintenanceActionState(input)),
                  )
                : registry.setProviderMaintenanceActionState(input),
            getProviderMaintenanceCapabilitiesForInstance: (instanceId, provider, options) =>
              Effect.succeed(
                makeProviderMaintenanceCapabilities({
                  provider,
                  packageName: "@openai/codex",
                  // Both instances initially share "brew"; fresh resolution moves CODEX_INSTANCE_ID
                  // to "/opt/homebrew/bin/brew", dropping CODEX_WORK as an idle removed sibling.
                  updateExecutable:
                    options?.fresh && instanceId === CODEX_INSTANCE_ID
                      ? "/opt/homebrew/bin/brew"
                      : "brew",
                  updateArgs: ["upgrade", "--cask", "codex"],
                  updateLockKey: "homebrew-retarget-cancel",
                }),
              ),
          });

          const update = yield* updater.updateProvider(CODEX_DRIVER).pipe(Effect.forkScoped);
          yield* Deferred.await(clearingRemoved);

          const cancel = yield* updater
            .cancelProviderUpdate({ provider: CODEX_DRIVER })
            .pipe(Effect.forkScoped({ startImmediately: true }));
          yield* Deferred.succeed(allowClearRemoved, undefined);

          const [cancelled, answered] = yield* Effect.all([Fiber.join(cancel), Fiber.join(update)]);
          for (const { providers } of [cancelled, answered]) {
            const primaryState = providers.find(
              (entry) => entry.instanceId === CODEX_INSTANCE_ID,
            )?.updateState;
            const removedState = providers.find(
              (entry) => entry.instanceId === CODEX_WORK,
            )?.updateState;
            assert.deepStrictEqual(
              [primaryState?.status, primaryState?.message],
              ["failed", "Update cancelled."],
            );
            assert.strictEqual(removedState, undefined);
          }
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              layerNonWindowsPlatform,
              layerLatestVersionHttpClient("1.0.0"),
              Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
            ),
          ),
        );
      }),
  );

  it.effect("cancelling an update while its final state is written keeps the finished state", () =>
    Effect.gen(function* () {
      const kills: Array<string> = [];
      const spawned = yield* Deferred.make<void>();
      const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const writingFinal = yield* Deferred.make<void>();
      const allowFinal = yield* Deferred.make<void>();
      const spawner = ChildProcessSpawner.make(() =>
        Effect.acquireRelease(
          Deferred.succeed(spawned, undefined).pipe(
            Effect.as(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(1),
                exitCode: Deferred.await(exit),
                exitStatus: Effect.map(Deferred.await(exit), (code) => ({
                  _tag: "Exited",
                  code,
                })),
                isRunning: Effect.succeed(true),
                kill: () =>
                  Effect.sync(() => kills.push("kill")).pipe(
                    Effect.andThen(Deferred.succeed(exit, ChildProcessSpawner.ExitCode(143))),
                    Effect.asVoid,
                  ),
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.empty,
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              }),
            ),
          ),
          (handle) =>
            Deferred.isDone(exit).pipe(
              Effect.flatMap((exited) =>
                exited ? Effect.void : handle.kill().pipe(Effect.andThen(handle.exitCode)),
              ),
              Effect.ignore,
            ),
        ),
      );

      yield* Effect.gen(function* () {
        const { registry, updateStatesRef } = yield* makeRegistry(baseNativeCliProvider);
        const updater = yield* makeTestRunner({
          ...registry,
          setProviderMaintenanceActionState: (input) =>
            input.state?.status === "succeeded"
              ? Deferred.succeed(writingFinal, undefined).pipe(
                  Effect.andThen(Deferred.await(allowFinal)),
                  Effect.andThen(registry.setProviderMaintenanceActionState(input)),
                )
              : registry.setProviderMaintenanceActionState(input),
        });

        const update = yield* updater.updateProvider(NATIVE_CLI_DRIVER).pipe(Effect.forkScoped);
        yield* Deferred.await(spawned);
        yield* Deferred.succeed(exit, ChildProcessSpawner.ExitCode(0));
        yield* Deferred.await(writingFinal);

        const cancel = yield* updater
          .cancelProviderUpdate({ provider: NATIVE_CLI_DRIVER })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.succeed(allowFinal, undefined);
        const [cancelled, answered] = yield* Effect.all([Fiber.join(cancel), Fiber.join(update)]);

        assert.deepStrictEqual(kills, []);
        for (const { providers } of [cancelled, answered]) {
          assert.strictEqual(providers[0]?.updateState?.status, "succeeded");
        }
        const states = yield* Ref.get(updateStatesRef);
        assert.strictEqual(states.at(-1)?.status, "succeeded");
        assert.isFalse(states.some((state) => state.message === "Update cancelled."));
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerNonWindowsPlatform,
            layerLatestVersionHttpClient("1.0.0"),
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
          ),
        ),
      );
    }),
  );

  it.effect(
    "an interrupted cancel caller still records cancellation for the update and concurrent cancels",
    () =>
      Effect.gen(function* () {
        const kills: Array<string> = [];
        const spawned = yield* Deferred.make<void>();
        const killStarted = yield* Deferred.make<void>();
        const allowExit = yield* Deferred.make<void>();
        const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
        const spawner = ChildProcessSpawner.make(() =>
          Effect.acquireRelease(
            Deferred.succeed(spawned, undefined).pipe(
              Effect.as(
                ChildProcessSpawner.makeHandle({
                  pid: ChildProcessSpawner.ProcessId(1),
                  exitCode: Deferred.await(exit),
                  exitStatus: Effect.map(Deferred.await(exit), (code) => ({
                    _tag: "Exited",
                    code,
                  })),
                  isRunning: Effect.succeed(true),
                  kill: () =>
                    Effect.sync(() => kills.push("kill")).pipe(
                      Effect.andThen(Deferred.succeed(killStarted, undefined)),
                      Effect.andThen(Deferred.await(allowExit)),
                      Effect.andThen(Deferred.succeed(exit, ChildProcessSpawner.ExitCode(143))),
                      Effect.asVoid,
                    ),
                  unref: Effect.succeed(Effect.void),
                  stdin: Sink.drain,
                  stdout: Stream.empty,
                  stderr: Stream.empty,
                  all: Stream.empty,
                  getInputFd: () => Sink.drain,
                  getOutputFd: () => Stream.empty,
                }),
              ),
            ),
            (handle) =>
              Deferred.isDone(exit).pipe(
                Effect.flatMap((exited) =>
                  exited ? Effect.void : handle.kill().pipe(Effect.andThen(handle.exitCode)),
                ),
                Effect.ignore,
              ),
          ),
        );

        yield* Effect.gen(function* () {
          const { registry } = yield* makeRegistry(baseOpenCodeProvider);
          const updater = yield* makeTestRunner(registry);

          const update = yield* updater.updateProvider(OPENCODE_DRIVER).pipe(Effect.forkScoped);
          yield* Deferred.await(spawned);
          const firstCancel = yield* updater
            .cancelProviderUpdate({ provider: OPENCODE_DRIVER })
            .pipe(Effect.forkScoped);
          yield* Deferred.await(killStarted);
          const secondCancel = yield* updater
            .cancelProviderUpdate({ provider: OPENCODE_DRIVER })
            .pipe(Effect.forkScoped({ startImmediately: true }));

          yield* Fiber.interrupt(firstCancel);
          yield* Deferred.succeed(allowExit, undefined);

          const [secondCancelled, answered] = yield* Effect.all([
            Fiber.join(secondCancel),
            Fiber.join(update),
          ]);
          assert.deepStrictEqual(kills, ["kill"]);
          for (const { providers } of [secondCancelled, answered]) {
            const state = providers[0]?.updateState;
            assert.deepStrictEqual(
              [state?.status, state?.message],
              ["failed", "Update cancelled."],
            );
          }
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              layerNonWindowsPlatform,
              layerLatestVersionHttpClient("0.0.0"),
              Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
            ),
          ),
        );
      }),
  );

  it.effect("a new update cannot race the cancelled state write or be overwritten by it", () =>
    Effect.gen(function* () {
      let spawns = 0;
      const firstSpawned = yield* Deferred.make<void>();
      const firstExit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const writingCancel = yield* Deferred.make<void>();
      const allowCancelWrite = yield* Deferred.make<void>();
      const spawner = ChildProcessSpawner.make(() => {
        spawns += 1;
        if (spawns > 1) {
          return Effect.succeed(mockHandle({ stdout: "updated" }));
        }
        return Effect.acquireRelease(
          Deferred.succeed(firstSpawned, undefined).pipe(
            Effect.as(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(1),
                exitCode: Deferred.await(firstExit),
                exitStatus: Effect.map(Deferred.await(firstExit), (code) => ({
                  _tag: "Exited",
                  code,
                })),
                isRunning: Effect.succeed(true),
                kill: () =>
                  Deferred.succeed(firstExit, ChildProcessSpawner.ExitCode(143)).pipe(
                    Effect.asVoid,
                  ),
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.empty,
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              }),
            ),
          ),
          (handle) =>
            Deferred.isDone(firstExit).pipe(
              Effect.flatMap((exited) =>
                exited ? Effect.void : handle.kill().pipe(Effect.andThen(handle.exitCode)),
              ),
              Effect.ignore,
            ),
        );
      });

      yield* Effect.gen(function* () {
        const { registry, providersRef, updateStatesRef } =
          yield* makeRegistry(baseOpenCodeProvider);
        const updater = yield* makeTestRunner({
          ...registry,
          setProviderMaintenanceActionState: (input) =>
            input.state?.message === "Update cancelled."
              ? Deferred.succeed(writingCancel, undefined).pipe(
                  Effect.andThen(Deferred.await(allowCancelWrite)),
                  Effect.andThen(registry.setProviderMaintenanceActionState(input)),
                )
              : registry.setProviderMaintenanceActionState(input),
        });

        const first = yield* updater.updateProvider(OPENCODE_DRIVER).pipe(Effect.forkScoped);
        yield* Deferred.await(firstSpawned);
        const cancel = yield* updater
          .cancelProviderUpdate({ provider: OPENCODE_DRIVER })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(writingCancel);

        const duringCancelWrite = yield* updater.updateProvider(OPENCODE_DRIVER).pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(duringCancelWrite));
        if (Exit.isFailure(duringCancelWrite)) {
          const error = Cause.squash(duringCancelWrite.cause);
          assert.isTrue(isServerProviderUpdateError(error));
          if (isServerProviderUpdateError(error)) {
            assert.include(error.reason, "already running");
          }
        }

        yield* Deferred.succeed(allowCancelWrite, undefined);
        yield* Fiber.join(cancel);
        yield* Fiber.join(first);

        const next = yield* updater.updateProvider(OPENCODE_DRIVER);
        assert.strictEqual(next.providers[0]?.updateState?.status, "succeeded");
        assert.strictEqual((yield* Ref.get(providersRef))[0]?.updateState?.status, "succeeded");
        assert.strictEqual((yield* Ref.get(updateStatesRef)).at(-1)?.status, "succeeded");
        assert.strictEqual(spawns, 2);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerNonWindowsPlatform,
            layerLatestVersionHttpClient("0.0.0"),
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
          ),
        ),
      );
    }),
  );

  it.effect("resolves npm to a .cmd shim from the provider's PATH on win32", () => {
    const captured: Array<{
      readonly command: string;
      readonly args: ReadonlyArray<string>;
      readonly shell: boolean | string | undefined;
      readonly env: NodeJS.ProcessEnv | undefined;
    }> = [];
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry(baseProvider, {
        installedVersionAfterUpdate: "1.0.0",
      });
      const runner = yield* makeTestRunner({
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: () =>
          Effect.succeed(
            makeProviderMaintenanceCapabilities({
              provider: CODEX_DRIVER,
              packageName: "@openai/codex",
              updateExecutable: "npm",
              updateArgs: ["install", "-g", "@openai/codex@latest"],
              updateLockKey: "npm-global",
              env: { PATH: "C:\\fake\\npm" },
            }),
          ),
      });

      const result = yield* runner.updateProvider(CODEX_DRIVER);

      assert.strictEqual(captured.length, 1);
      const call = captured[0];
      assert.ok(call, "expected the spawner to be invoked once");
      assert.strictEqual(
        call.command,
        '^"C:\\fake\\npm\\npm.cmd^" ^"install^" ^"-g^" ^"@openai/codex@latest^"',
      );
      assert.deepEqual(call.args, []);
      assert.strictEqual(call.shell, true);
      assert.strictEqual(call.env?.PATH, "C:\\fake\\npm");
      assert.strictEqual(result.providers[0]?.updateState?.status, "succeeded");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(HostProcess.Platform, "win32"),
          // Only the provider's PATH has npm.
          Layer.succeed(HostProcess.Environment, {
            PATH: "C:\\Windows\\System32",
            PATHEXT: ".COM;.EXE;.BAT;.CMD",
          }),
          Layer.succeed(SpawnExecutableResolution, (command, _platform, env) =>
            command === "npm" && env.PATH === "C:\\fake\\npm"
              ? "C:\\fake\\npm\\npm.cmd"
              : undefined,
          ),
          layerLatestVersionHttpClient("1.0.0"),
          Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) => {
              const childProcess = command as unknown as {
                readonly command: string;
                readonly args: ReadonlyArray<string>;
                readonly options: {
                  readonly shell?: boolean | string | undefined;
                  readonly env?: NodeJS.ProcessEnv | undefined;
                };
              };
              captured.push({
                command: childProcess.command,
                args: childProcess.args,
                shell: childProcess.options.shell,
                env: childProcess.options.env,
              });
              return Effect.succeed(mockHandle({ stdout: "updated" }));
            }),
          ),
        ),
      ),
    );
  });
});

it.effect.each([
  {
    mode: "default-precurrent",
    version: "1.14.19",
    installation: { installedVersion: "1.14.20" },
    status: "succeeded",
  },
  {
    mode: "default",
    version: "1.14.19",
    installation: { installedVersion: "1.14.20" },
    status: "succeeded",
  },
  {
    mode: "targeted",
    version: "1.14.19",
    installation: { installedVersion: "1.14.20" },
    status: "succeeded",
  },
  {
    mode: "targeted-current",
    version: "1.14.20",
    installation: { installedVersion: "1.14.20" },
    status: "succeeded",
  },
  {
    mode: "unknown",
    version: "1.14.19",
    installation: { installedVersion: null },
    status: "unchanged",
  },
  { mode: "legacy", version: "1.14.20", installation: {}, status: "succeeded" },
] as const)(
  "verifies the $mode OpenCode update using the refreshed installation",
  ({ mode, version, installation, status }) => {
    const calls: string[] = [];
    const capabilities = lifecycleFor(OPENCODE_DRIVER);
    const pinnedCapabilities = {
      ...capabilities,
      update: { ...capabilities.update!, lockKey: "npm-global:/fixture" },
    };
    const manifest: ModelManifest.ModelManifestData = {
      version: 1,
      currentModels: {},
      compatibility: [
        {
          driver: OPENCODE_DRIVER,
          onicodeRange: ">=0.0.42",
          recommendedVersion: "1.14.20",
          ranges: [{ range: "=1.14.20", status: "supported" }],
        },
      ],
    };
    return Effect.gen(function* () {
      const { registry, providersRef } = yield* makeRegistry({ ...baseOpenCodeProvider, version });
      const httpClient = yield* HttpClient.HttpClient;
      const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
      const updater = yield* makeTestRunner(
        {
          ...registry,
          refreshInstance: () =>
            Ref.updateAndGet(providersRef, (providers) =>
              providers.map((provider) => ({
                ...provider,
                ...(mode === "default-precurrent" ? installation : {}),
                checkedAt: "2026-04-10T00:00:01.000Z",
              })),
            ),
          getProviderMaintenanceCapabilitiesForInstance: () => Effect.succeed(pinnedCapabilities),
          refreshAfterUpdate: () =>
            Effect.gen(function* () {
              assert.strictEqual(calls.length, 1);
              const refreshed = yield* enrichProviderSnapshotWithVersionAdvisory(
                { ...baseOpenCodeProvider, version, ...installation },
                pinnedCapabilities,
              ).pipe(
                Effect.provideService(HttpClient.HttpClient, httpClient),
                Effect.provideService(
                  ProviderLatestVersions.ProviderLatestVersions,
                  latestVersions,
                ),
              );
              return yield* Ref.updateAndGet(providersRef, (providers) =>
                providers.map((provider) => ({ ...provider, ...refreshed })),
              );
            }),
        },
        manifest,
      );

      const result = yield* updater.updateProvider({
        provider: OPENCODE_DRIVER,
        ...(mode.startsWith("default") ? {} : { targetVersion: "1.14.20" }),
      });

      assert.deepStrictEqual(
        calls,
        mode === "default-precurrent"
          ? []
          : [`npm install -g opencode-ai@${mode.startsWith("default") ? "latest" : "1.14.20"}`],
      );
      const provider = result.providers[0];
      assert.ok(provider);
      assert.strictEqual(provider.updateState?.status, status);
      if (mode === "default" || mode === "default-precurrent" || mode === "targeted") {
        assert.strictEqual(
          provider.updateState?.message,
          "OpenCode CLI updated. Restart the configured local OpenCode server to use the new version.",
        );
      }
      assert.strictEqual(provider.version, version);
      assert.strictEqual("installedVersion" in provider, mode !== "legacy");
      if (mode === "default-precurrent") return;
      assert.strictEqual(
        provider.versionAdvisory?.status,
        mode === "unknown" ? "unknown" : "current",
      );
      assert.strictEqual(
        provider.versionAdvisory?.currentVersion,
        mode === "unknown" ? null : "1.14.20",
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerNonWindowsPlatform,
          ProviderLatestVersions.layer,
          layerLatestVersionHttpClient("1.14.20"),
          layerMockSpawner((command, args) => {
            calls.push([command, ...args].join(" "));
            return { stdout: "installed" };
          }),
        ),
      ),
    );
  },
);

it.effect("refuses incompatible latest versions and unapproved or unpinnable targets", () => {
  const calls: string[] = [];
  const manifest: ModelManifest.ModelManifestData = {
    version: 1,
    currentModels: {},
    compatibility: [
      {
        driver: "codex",
        onicodeRange: ">=0.0.42",
        recommendedVersion: "2.0.0",
        ranges: [
          { range: "=2.0.0", status: "supported" },
          { range: ">2.0.0", status: "broken" },
        ],
      },
    ],
  };
  return Effect.gen(function* () {
    const { registry, providersRef } = yield* makeRegistry();
    const pinnedCapabilities = makeProviderMaintenanceCapabilities({
      provider: CODEX_DRIVER,
      packageName: "@openai/codex",
      updateExecutable: "npm",
      updateArgs: ["install", "-g", "@openai/codex@latest"],
      updateLockKey: "npm-global:/fixture",
    });
    const updater = yield* makeTestRunner(
      {
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: () => Effect.succeed(pinnedCapabilities),
      },
      manifest,
    );
    for (const targetVersion of [undefined, "", "1.0.0", "2.0.0; echo unsafe"]) {
      const result = yield* updater.updateProvider({
        provider: CODEX_DRIVER,
        ...(targetVersion !== undefined ? { targetVersion } : {}),
      });
      assert.strictEqual(result.providers[0]?.updateState?.status, "failed");
    }
    assert.deepStrictEqual(calls, []);
    yield* Ref.update(providersRef, (providers) =>
      providers.map((entry) => ({ ...entry, version: "2.0.0" })),
    );
    const installed = yield* updater.updateProvider({
      provider: CODEX_DRIVER,
      targetVersion: "2.0.0",
    });
    assert.deepStrictEqual(calls, ["install -g @openai/codex@2.0.0"]);
    assert.strictEqual(installed.providers[0]?.updateState?.status, "succeeded");
    yield* Ref.update(providersRef, (providers) =>
      providers.map((entry) => ({ ...entry, version: "1.0.0" })),
    );
    const unchanged = yield* updater.updateProvider({
      provider: CODEX_DRIVER,
      targetVersion: "2.0.0",
    });
    assert.strictEqual(unchanged.providers[0]?.updateState?.status, "unchanged");
    const nativeUpdater = yield* makeTestRunner(
      {
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: () =>
          Effect.succeed({
            ...pinnedCapabilities,
            update: { ...pinnedCapabilities.update!, lockKey: "codex-native" },
          }),
      },
      manifest,
    );
    const refused = yield* nativeUpdater.updateProvider({
      provider: CODEX_DRIVER,
      targetVersion: "2.0.0",
    });
    assert.strictEqual(refused.providers[0]?.updateState?.status, "failed");
    assert.strictEqual(calls.length, 2);
    yield* Ref.update(providersRef, (providers) =>
      providers.map((entry) => ({
        ...entry,
        status: "error" as const,
        auth: { status: "unauthenticated" as const },
        message: "Codex CLI is not authenticated. Run `codex login` and try again.",
      })),
    );
    const signedOut = yield* updater.updateProvider({
      provider: CODEX_DRIVER,
      targetVersion: "2.0.0",
    });
    assert.deepStrictEqual(
      [signedOut.providers[0]?.updateState?.status, signedOut.providers[0]?.updateState?.message],
      ["unchanged", "Update command completed, but Onicode could not verify the provider version."],
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        layerNonWindowsPlatform,
        layerLatestVersionHttpClient("3.0.0"),
        layerMockSpawner((_command, args) => {
          calls.push(args.join(" "));
          return { stdout: "installed" };
        }),
      ),
    ),
  );
});

it.effect(
  "refuses unpinned updates when requireVerifiedLatestVersion lookup fails or is broken",
  () => {
    const calls: string[] = [];
    let channelVersion: string | null = null;
    const manifest: ModelManifest.ModelManifestData = {
      version: 1,
      currentModels: {},
      compatibility: [
        {
          driver: CODEX_DRIVER,
          onicodeRange: ">=0.0.42",
          recommendedVersion: "1.5.22",
          ranges: [{ range: "=1.5.25", status: "broken" }],
        },
      ],
    };
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry();
      const capabilities = {
        ...makeProviderMaintenanceCapabilities({
          provider: CODEX_DRIVER,
          packageName: null,
          updateExecutable: "/home/dev/.local/bin/agy",
          updateArgs: ["update"],
          updateLockKey: "antigravity-path:/home/dev/.local/bin/agy",
          updateCommand: "agy update",
          latestVersion: null,
          lookupLatestVersion: Effect.sync(() => channelVersion),
        }),
        latestVersionCacheKey: "antigravity-cli-manifest",
        requireVerifiedLatestVersion: true,
      };
      const updater = yield* makeTestRunner(
        {
          ...registry,
          getProviderMaintenanceCapabilitiesForInstance: () => Effect.succeed(capabilities),
        },
        manifest,
      );

      const unverified = yield* updater.updateProvider({ provider: CODEX_DRIVER });
      assert.strictEqual(unverified.providers[0]?.updateState?.status, "failed");
      assert.match(unverified.providers[0]?.updateState?.message ?? "", /Could not verify/);
      assert.deepStrictEqual(calls, []);

      channelVersion = "1.5.25";
      const withdrawn = yield* updater.updateProvider({ provider: CODEX_DRIVER });
      assert.strictEqual(withdrawn.providers[0]?.updateState?.status, "failed");
      assert.match(withdrawn.providers[0]?.updateState?.message ?? "", /incompatible/);
      assert.deepStrictEqual(calls, []);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("1.5.22"),
          layerMockSpawner((_command, args) => {
            calls.push(args.join(" "));
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  },
);

it.effect(
  "rechecks requireVerifiedLatestVersion after waiting for active provider work to finish",
  () => {
    const calls: string[] = [];
    let channelVersion: string | null = "1.5.22";
    let markLatestBrokenOnLookup = false;
    const baseManifest: ModelManifest.ModelManifestData = {
      version: 1,
      currentModels: {},
      compatibility: [
        {
          driver: CODEX_DRIVER,
          onicodeRange: ">=0.0.42",
          recommendedVersion: "1.5.22",
          ranges: [{ range: "=1.5.25", status: "broken" }],
        },
      ],
    };
    let currentManifest = baseManifest;
    return Effect.gen(function* () {
      let waitingForDrain = Deferred.makeUnsafe<void>();
      const { registry } = yield* makeRegistry();
      const capabilities = {
        ...makeProviderMaintenanceCapabilities({
          provider: CODEX_DRIVER,
          packageName: null,
          updateExecutable: "/home/dev/.local/bin/agy",
          updateArgs: ["update"],
          updateLockKey: "antigravity-path:/home/dev/.local/bin/agy",
          updateCommand: "agy update",
          latestVersion: null,
          lookupLatestVersion: Effect.sync(() => {
            if (markLatestBrokenOnLookup) {
              currentManifest = {
                ...baseManifest,
                compatibility: [
                  {
                    driver: CODEX_DRIVER,
                    onicodeRange: ">=0.0.42",
                    recommendedVersion: "1.5.21",
                    ranges: [
                      { range: "=1.5.25", status: "broken" },
                      { range: "=1.5.22", status: "broken" },
                    ],
                  },
                ],
              };
            }
            return channelVersion;
          }),
        }),
        latestVersionCacheKey: "antigravity-cli-manifest",
        requireVerifiedLatestVersion: true,
      };
      const updater = yield* makeTestRunner(
        {
          ...registry,
          getProviderMaintenanceCapabilitiesForInstance: () => Effect.succeed(capabilities),
          setProviderMaintenanceActionState: (input) =>
            registry
              .setProviderMaintenanceActionState(input)
              .pipe(
                Effect.tap(() =>
                  input.state?.message === "Waiting for running provider work to finish."
                    ? Deferred.succeed(waitingForDrain, undefined).pipe(Effect.asVoid)
                    : Effect.void,
                ),
              ),
        },
        () => currentManifest,
      );
      const gate = yield* ProviderInstallationGate.ProviderInstallationGate;

      const runWithPostDrainVersion = (
        nextVersion: string | null,
        options?: { readonly breakDuringRecheck?: boolean },
      ) =>
        Effect.gen(function* () {
          currentManifest = baseManifest;
          markLatestBrokenOnLookup = false;
          channelVersion = "1.5.22";
          waitingForDrain = Deferred.makeUnsafe<void>();
          const workStarted = Deferred.makeUnsafe<void>();
          const releaseWork = Deferred.makeUnsafe<void>();
          const activeWork = yield* gate
            .execute(
              CODEX_INSTANCE_ID,
              Deferred.succeed(workStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseWork)),
              ),
            )
            .pipe(Effect.forkScoped);
          yield* Deferred.await(workStarted);

          const updateFiber = yield* updater
            .updateProvider({ provider: CODEX_DRIVER })
            .pipe(Effect.forkScoped);
          yield* Deferred.await(waitingForDrain);
          channelVersion = nextVersion;
          markLatestBrokenOnLookup = options?.breakDuringRecheck ?? false;
          yield* Deferred.succeed(releaseWork, undefined);
          yield* Fiber.join(activeWork);
          return yield* Fiber.join(updateFiber);
        });

      const unverified = yield* runWithPostDrainVersion(null);
      assert.strictEqual(unverified.providers[0]?.updateState?.status, "failed");
      assert.match(unverified.providers[0]?.updateState?.message ?? "", /Could not verify/);
      assert.deepStrictEqual(calls, []);

      const withdrawn = yield* runWithPostDrainVersion("1.5.25");
      assert.strictEqual(withdrawn.providers[0]?.updateState?.status, "failed");
      assert.match(withdrawn.providers[0]?.updateState?.message ?? "", /incompatible/);
      assert.deepStrictEqual(calls, []);

      const manifestUpdatedDuringLookup = yield* runWithPostDrainVersion("1.5.22", {
        breakDuringRecheck: true,
      });
      assert.strictEqual(manifestUpdatedDuringLookup.providers[0]?.updateState?.status, "failed");
      assert.match(
        manifestUpdatedDuringLookup.providers[0]?.updateState?.message ?? "",
        /incompatible/,
      );
      assert.deepStrictEqual(calls, []);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ProviderInstallationGate.layer,
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("1.5.22"),
          layerMockSpawner((_command, args) => {
            calls.push(args.join(" "));
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  },
);
