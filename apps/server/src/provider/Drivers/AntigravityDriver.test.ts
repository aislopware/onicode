import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
  type AntigravitySettings,
  type ProviderInstallState,
  type ServerProvider,
} from "@onicode/contracts";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as MacOsKeychain from "@onicode/shared/macosKeychain";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as AntigravityInstallation from "../AntigravityInstallation.ts";
import {
  ANTIGRAVITY_AUTH_STDOUT_PREFIX,
  resolveAntigravityInstanceDirectories,
} from "../antigravityAuthSupport.ts";
import * as ProviderEventLoggers from "@onicode/provider-core/server/ProviderEventLoggers";
import * as McpProviderSessions from "@onicode/provider-core/server/McpProviderSessions";
import * as CodeModeTestkit from "../../codeMode/codeModeTestkit.ts";
import * as McpBridgeReadiness from "../../mcp/McpBridgeReadiness.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import * as PullRequestPushTarget from "../../mcp/toolkits/pullRequests/pushTarget.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as ModelCatalog from "@onicode/provider-core/server/ModelCatalog";
import * as ModelManifest from "../ModelManifest.ts";
import * as IdAllocator from "@onicode/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@onicode/provider-core/server/ProviderAdapter";
import { knownProviderFailureMessage } from "@onicode/provider-core/server/failure";
import { makeTurnInput } from "../../orchestration-v2/Adapters/AcpAdapter.testkit.ts";
import {
  resolveProviderCompatibility,
  type ProviderCompatibilityPolicy,
} from "../providerCompatibility.ts";
import { writeProviderStatusCache } from "../providerStatusCache.ts";
import { AntigravityDriver } from "./AntigravityDriver.ts";
import * as ProviderHost from "@onicode/provider-core/server/ProviderHost";
import * as ProviderHostLive from "../ProviderHostLive.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";

const hostPlatform = HostProcess.Platform.defaultValue();
const windowsHost = hostPlatform === "win32";
// An adjust waits for the work its timers wake, so an event sent from a timer reaches the
// debounce within the same adjust, however many fibers the watch pipeline hands it through.
const fromTimer = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.delay("1 millis"), Effect.forkChild);
// Parent folders registered here are watched silently; a test reports their changes itself.
const parentWatches = vi.hoisted(
  () => new Map<string, ((event: string, filename: string | null) => void) | undefined>(),
);

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const watch = (...args: Parameters<typeof actual.watch>) => {
    const [target, listener] = args;
    if (typeof target !== "string" || !parentWatches.has(target)) return actual.watch(...args);
    parentWatches.set(target, listener as (event: string, filename: string | null) => void);
    return { on: () => undefined, close: () => undefined };
  };
  return { ...actual, watch };
});
const decodeRequest = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      method: Schema.optional(Schema.String),
      params: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    }),
  ),
);
const blockedCredentialKeys = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_GENAI_USE_VERTEXAI",
]);

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

const noManagedRuntime: ProviderInstallState = {
  driver: ProviderDriverKind.make("antigravity"),
  operationId: null,
  phase: "idle",
  downloadedBytes: 0,
  totalBytes: null,
  version: null,
  installedVersion: null,
  canRemove: false,
  message: null,
};

const outdatedManagedRuntime: ProviderInstallState = {
  ...noManagedRuntime,
  version: "1.5.26",
  installedVersion: "1.5.25",
  canRemove: true,
};

const makeHarness = Effect.fn("makeAntigravityDriverHarness")(function* (
  options: {
    readonly instanceId?: ProviderInstanceId;
    readonly config?: Partial<AntigravitySettings>;
    readonly enabled?: boolean;
    /** Extra instance variables, such as ones a parent Onicode turn already exported. */
    readonly environment?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
    readonly onLaunch?: (launch: {
      readonly command: string;
      readonly args: ReadonlyArray<string>;
      readonly profileDirectory: string | undefined;
    }) => Effect.Effect<void>;
    /** Provider status saved by an earlier server run. */
    readonly statusCache?: (instanceId: ProviderInstanceId) => ServerProvider;
    readonly pathRuntime?: boolean;
    readonly installState?: ProviderInstallState;
    readonly manifestVersion?: string | null;
    /** The states an install started by `start` passes through, the first one included. */
    readonly installSteps?: ReadonlyArray<ProviderInstallState>;
    /** Custom installation change stream when a test needs to hold an install open. */
    readonly installChanges?: Stream.Stream<ProviderInstallState>;
    /** Replaces the chat default that the bundled manifest names. */
    readonly defaultChatModel?: string;
    /** Whether the user allows usage reads. Absent leaves the driver default. */
    readonly usageAccess?: Effect.Effect<boolean>;
    /** Write a Google token so `agy usage` would run if the driver probed. */
    readonly signedIn?: boolean;
    /** Version reported by the acquired executable for usage-probe tests. */
    readonly usageVersion?: string;
    /** stdout for `agy usage --json`; omitted, the stub rejects the subcommand. */
    readonly usageStdout?: string;
    /** Overrides the bundled compatibility policy for this harness. */
    readonly compatibilityPolicies?: ReadonlyArray<ProviderCompatibilityPolicy>;
  } = {},
) {
  const { usageStdout } = options;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const host = yield* ProviderHost.ProviderHost;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const nodePath = yield* HostProcess.ExecutablePath;
  const baseEnv = yield* HostProcess.Environment;
  const bundledCatalog = yield* ModelCatalog.ModelCatalog;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "oni-antigravity-driver-" });
  const instanceId = options.instanceId ?? ProviderInstanceId.make(path.basename(root));
  const effectiveConfig =
    options.instanceId === undefined
      ? config
      : {
          ...config,
          stateDir: path.join(root, "state"),
          providerStatusCacheDir: path.join(root, "state", "provider-status-cache"),
        };
  const effectiveHost =
    options.instanceId === undefined
      ? host
      : {
          ...host,
          paths: {
            ...host.paths,
            stateDir: effectiveConfig.stateDir,
            providerStatusCacheDir: effectiveConfig.providerStatusCacheDir,
          },
        };
  const mockAgentPath = yield* path.fromFileUrl(
    new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
  );
  const requestLog = path.join(root, "requests.jsonl");
  const directories = yield* resolveAntigravityInstanceDirectories(
    effectiveConfig.stateDir,
    instanceId,
  );
  const profileDirectory = directories.profile;
  // Ends with the vendor CLI folder, so the driver appends nothing whatever the host PATH holds.
  const instancePath = `${path.join(root, "instance-bin")}:${baseEnv.PATH ?? ""}:${baseEnv.HOME?.trim() || (yield* HostProcess.HomeDirectory)}/.local/bin`;

  const agentExecutables = new Set<string>();
  const makeExecutable = Effect.fn("AntigravityDriverTest.makeExecutable")(function* (
    name: string,
    options: {
      readonly loginRequired?: boolean;
      /** `data` of the agent's "Internal error" response to `session/new`. */
      readonly newSessionErrorData?: unknown;
      readonly initialMode?: string;
      readonly agentVersion?: string;
    } = {},
  ) {
    const directory = path.join(root, name);
    const executablePath = path.join(directory, "agy");
    yield* fs.makeDirectory(directory, { recursive: true });
    const authorizationUrl =
      "https://accounts.google.com/o/oauth2/v2/auth?response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A51234%2F&state=fixture-state";
    yield* fs.writeFileString(
      executablePath,
      [
        "#!/bin/sh",
        usageStdout === undefined
          ? `if [ "$3" = "usage" ]; then echo 'Error: unexpected argument "usage".' >&2; exit 1; fi`
          : `if [ "$3" = "usage" ]; then printf '%s\\n' ${shellQuote(usageStdout)}; exit 0; fi`,
        ...(options.loginRequired
          ? [`printf '%s\\n' ${shellQuote(ANTIGRAVITY_AUTH_STDOUT_PREFIX + authorizationUrl)}`]
          : []),
        ...(options.newSessionErrorData === undefined
          ? []
          : [
              `export ONICODE_ACP_NEW_SESSION_ERROR_DATA=${shellQuote(JSON.stringify(options.newSessionErrorData))}`,
            ]),
        ...(options.initialMode === undefined
          ? []
          : [`export ONICODE_ACP_INITIAL_MODE=${shellQuote(options.initialMode)}`]),
        `export ONICODE_ACP_AGENT_VERSION=${shellQuote(options.agentVersion ?? "1.5.25")}`,
        `exec ${shellQuote(nodePath)} ${shellQuote(mockAgentPath)} "$@"`,
        "",
      ].join("\n"),
    );
    yield* fs.chmod(executablePath, 0o755);
    agentExecutables.add(executablePath);
    return {
      executablePath,
      source: "managed",
      version: name,
      managedVersionDirectory: directory,
    } satisfies AntigravityInstallation.AntigravityExecutable;
  });

  const first = yield* makeExecutable("runtime 'one");
  const second = yield* makeExecutable("runtime two");
  const signedOut = yield* makeExecutable("runtime signed-out", { loginRequired: true });
  const controls: {
    selected: AntigravityInstallation.AntigravityExecutable;
    failResolution: boolean;
    beforeAcquire: Effect.Effect<void>;
  } = {
    selected: options.pathRuntime ? { ...first, source: "path", version: null } : first,
    failResolution: false,
    beforeAcquire: Effect.void,
  };
  if (options.usageVersion !== undefined) {
    controls.selected = { ...controls.selected, version: options.usageVersion };
  }
  const acquisitions: Array<{ binaryPath: string | undefined; path: string | undefined }> = [];
  const releases: Array<string | null> = [];
  const launches: Array<{
    command: string;
    args: ReadonlyArray<string>;
    cwd: string | undefined;
    extendEnv: boolean | undefined;
    environment: Record<string, string | undefined>;
    profileDirectory: string | undefined;
    forceFileStorage: string | undefined;
    credentialKeys: ReadonlyArray<string>;
    geminiApiKey: string | undefined;
    agent: boolean;
    handle: ChildProcessSpawner.ChildProcessHandle;
  }> = [];

  const installState = yield* SubscriptionRef.make(options.installState ?? noManagedRuntime);
  const manifestVersion = yield* SubscriptionRef.make<string | null>(
    options.manifestVersion !== undefined
      ? options.manifestVersion
      : (options.installState?.version ?? null),
  );
  const updateChecked = yield* Deferred.make<void>();
  let updateCheckInvalidations = 0;
  const installSteps = options.installSteps ?? [];
  const cancelledOperations: Array<string> = [];
  const layerInstallation = Layer.mock(AntigravityInstallation.AntigravityInstallation)({
    managedDirectory: root,
    supported: true,
    state: SubscriptionRef.get(installState),
    changes:
      options.installChanges ??
      (installSteps.length > 0
        ? Stream.fromIterable(installSteps)
        : SubscriptionRef.changes(installState)),
    latestVersion: SubscriptionRef.get(manifestVersion),
    latestVersionChanges: SubscriptionRef.changes(manifestVersion),
    start: Effect.succeed(installSteps[0] ?? options.installState ?? noManagedRuntime),
    acquireInstall: Effect.gen(function* () {
      const before = yield* SubscriptionRef.get(installState);
      const started = installSteps[0] ?? options.installState ?? noManagedRuntime;
      const beforeRunning =
        before.phase === "downloading" ||
        before.phase === "extracting" ||
        before.phase === "verifying";
      const owned =
        started.operationId !== null &&
        (!beforeRunning || before.operationId !== started.operationId);
      if (owned && started.operationId !== null) {
        const operationId = started.operationId;
        yield* Effect.addFinalizer((exit) =>
          Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)
            ? Effect.sync(() => {
                cancelledOperations.push(operationId);
              })
            : Effect.void,
        );
      }
      return started;
    }),
    cancel: (operationId) =>
      Effect.sync(() => {
        cancelledOperations.push(operationId);
      }).pipe(Effect.andThen(SubscriptionRef.get(installState))),
    checkForUpdate: Deferred.succeed(updateChecked, undefined).pipe(Effect.asVoid),
    fetchChannelVersion: SubscriptionRef.get(manifestVersion),
    invalidateUpdateCheck: Effect.sync(() => {
      updateCheckInvalidations += 1;
    }),
    compatibility: (version) =>
      Effect.succeed(
        resolveProviderCompatibility(
          options.compatibilityPolicies ?? ModelManifest.BUNDLED_MODEL_MANIFEST.compatibility,
          ProviderDriverKind.make("antigravity"),
          version,
        ),
      ),
    resolve: () =>
      Effect.gen(function* () {
        if (controls.failResolution) {
          return yield* new AntigravityInstallation.AntigravityInstallationError({
            operation: "resolve",
            detail: "Fixture resolution failed.",
          });
        }
        return controls.selected;
      }),
    acquire: (binaryPath, environment) =>
      Effect.gen(function* () {
        acquisitions.push({ binaryPath, path: environment?.PATH });
        yield* controls.beforeAcquire;
        if (controls.failResolution) {
          return yield* new AntigravityInstallation.AntigravityInstallationError({
            operation: "resolve",
            detail: "Fixture resolution failed.",
          });
        }
        const selected = controls.selected;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            releases.push(selected.version);
          }),
        );
        return selected;
      }),
  });
  const observedSpawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (command._tag !== "StandardCommand")
        return yield* Effect.die("Unexpected process pipeline.");
      const environment = command.options.env ?? {};
      const env = (name: string) => {
        const value = environment[name];
        return Redacted.isRedacted(value) ? Redacted.value(value) : value;
      };
      const args = command.args.map(String);
      const profileDir = env("GEMINI_HOME");
      if (options.onLaunch) {
        yield* options.onLaunch({
          command: command.command,
          args,
          profileDirectory: profileDir,
        });
      }
      const handle = yield* spawner.spawn(command);
      launches.push({
        command: command.command,
        args,
        cwd: command.options.cwd,
        extendEnv: command.options.extendEnv,
        environment: Object.fromEntries(Object.keys(environment).map((name) => [name, env(name)])),
        profileDirectory: profileDir,
        forceFileStorage: env("AGY_CLI_FORCE_FILE_TOKEN_STORAGE"),
        credentialKeys: Object.keys(environment).filter((key) =>
          blockedCredentialKeys.has(key.toUpperCase()),
        ),
        geminiApiKey: env("GEMINI_API_KEY"),
        agent: agentExecutables.has(command.command),
        handle,
      });
      return handle;
    }),
  );
  if (options.statusCache) {
    yield* writeProviderStatusCache({
      filePath: path.join(effectiveConfig.providerStatusCacheDir, `${instanceId}.json`),
      provider: options.statusCache(instanceId),
    });
  }
  if (options.signedIn) {
    const tokenPath = path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token");
    yield* fs.makeDirectory(path.dirname(tokenPath), { recursive: true });
    yield* fs.writeFileString(
      tokenPath,
      JSON.stringify({
        token: { access_token: "fixture-token", refresh_token: "fixture-refresh" },
        auth_method: "oauth-personal",
        id_token_email: "person@example.com",
      }),
    );
  }
  const instance = yield* AntigravityDriver.create({
    instanceId,
    displayName: "Google test account",
    enabled: options.enabled ?? true,
    ...(options.usageAccess !== undefined ? { usageAccess: options.usageAccess } : {}),
    config: { ...AntigravityDriver.defaultConfig(), ...options.config },
    environment: [
      { name: "PATH", value: instancePath },
      { name: "ONICODE_ACP_ANTIGRAVITY", value: "1" },
      { name: "ONICODE_ACP_REQUEST_LOG_PATH", value: requestLog },
      { name: "GEMINI_API_KEY", value: "must-not-be-used" },
      { name: "google_api_key", value: "must-not-be-used" },
      { name: "GOOGLE_APPLICATION_CREDENTIALS", value: "/must-not-be-used.json" },
      { name: "GOOGLE_GENAI_USE_VERTEXAI", value: "true" },
      { name: "GEMINI_HOME", value: "/must-not-be-used" },
      { name: "BROWSER", value: "must-not-run" },
      ...(options.environment ?? []),
    ].map((variable) => ({ ...variable, sensitive: false })),
  }).pipe(
    Effect.provideService(ProviderHost.ProviderHost, effectiveHost),
    Effect.provideService(ServerConfig.ServerConfig, effectiveConfig),
    Effect.provide(layerInstallation),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, observedSpawner),
    Effect.provideService(
      ModelCatalog.ModelCatalog,
      options.defaultChatModel === undefined
        ? bundledCatalog
        : ModelCatalog.ModelCatalog.of({
            ...bundledCatalog,
            current: () =>
              Effect.succeed({ models: [], defaultChatModel: options.defaultChatModel }),
          }),
    ),
  );
  const refresh = instance.refreshModels;
  if (!refresh) return yield* Effect.die("Antigravity does not expose model refresh.");
  const readRequests = Effect.gen(function* () {
    if (!(yield* fs.exists(requestLog))) return [];
    const text = yield* fs.readFileString(requestLog);
    return yield* Effect.forEach(text.split(/\r?\n/u).filter(Boolean), (line) =>
      decodeRequest(line),
    );
  });
  const assertClosed = Effect.gen(function* () {
    for (const launch of launches) {
      yield* launch.handle.exitCode.pipe(Effect.ignore);
      expect(yield* launch.handle.isRunning).toBe(false);
      if (launch.cwd) expect(yield* fs.exists(launch.cwd)).toBe(false);
    }
  });
  return {
    instance,
    refresh,
    makeExecutable,
    fs,
    path,
    profileDirectory,
    directories,
    instancePath,
    first,
    second,
    signedOut,
    controls,
    installState,
    cancelledOperations,
    updateChecked,
    updateCheckInvalidations: () => updateCheckInvalidations,
    acquisitions,
    releases,
    launches,
    readRequests,
    assertClosed,
  };
});

const layerDeps = ServerConfig.layerTest(process.cwd(), {
  prefix: "oni-antigravity-driver-config-",
}).pipe(
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(
    Layer.mock(BackgroundPolicy.BackgroundPolicy)({
      shouldRunScopeWork: () => Effect.succeed(false),
    }),
  ),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(ModelManifest.layerTest),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(CodeModeTestkit.driverServicesLayer),
  // The fake agent never starts the plugin's bridge, so its listing is taken as done.
  Layer.provideMerge(
    Layer.mock(McpBridgeReadiness.McpBridgeReadiness)({
      markListed: () => Effect.void,
      awaitListed: () => Effect.succeed(true),
      forget: () => Effect.void,
    }),
  ),
  Layer.provideMerge(
    Layer.mock(McpSessionRegistry.McpSessionRegistry)({
      revokeProviderSession: () => Effect.void,
    }),
  ),
  Layer.provideMerge(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
  Layer.provideMerge(Layer.mock(PullRequestPushTarget.PullRequestPushTarget)({})),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const layerTest = ProviderHostLive.layer.pipe(
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(layerDeps),
);

it.layer(layerTest)("AntigravityDriver", (it) => {
  it.effect("starts a PATH agy from the version and commands in the saved provider status", () =>
    Effect.gen(function* () {
      const saved = (instanceId: ProviderInstanceId, type = "oauth-personal") =>
        ({
          instanceId,
          driver: ProviderDriverKind.make("antigravity"),
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated", type },
          checkedAt: "2026-11-30T00:00:00.000Z",
          version: "1.5.20",
          models: [],
          slashCommands: [{ name: "compact" }],
          skills: [],
        }) satisfies ServerProvider;

      const h = yield* makeHarness({ statusCache: saved, pathRuntime: true });
      expect(yield* h.instance.snapshot.refresh).toMatchObject({
        installed: true,
        version: "1.5.20",
        slashCommands: [{ name: "compact" }],
      });
      expect(h.launches.filter((launch) => launch.agent)).toEqual([]);

      const otherSignIn = yield* makeHarness({
        statusCache: (instanceId) => saved(instanceId, "gemini-api-key"),
        pathRuntime: true,
      });
      expect(yield* otherSignIn.instance.snapshot.refresh).toMatchObject({
        version: null,
        slashCommands: [],
      });
    }),
  );

  it.effect.skipIf(windowsHost)(
    "reports an incompatible managed runtime during a health check",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.refresh();
        const installed = yield* h.makeExecutable("1.5.0", { agentVersion: "1.5.0" });
        h.controls.selected = installed;
        const rejected = yield* h.refresh().pipe(Effect.flip);
        expect(rejected.detail).toContain("Update it in Antigravity setup");

        expect(yield* h.instance.snapshot.refresh).toMatchObject({
          status: "error",
          version: "1.5.0",
          message: rejected.detail,
        });
      }),
  );

  it.effect.skipIf(windowsHost)(
    "refreshes the selected executable and limits form capabilities to chat",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ instanceId: ProviderInstanceId.make("antigravity") });
        yield* h.refresh();
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.status).toBe("ready");
        expect(snapshot.auth.status).toBe("authenticated");
        expect(snapshot.models.map((model) => model.slug)).toEqual([
          "gemini-test-low",
          "gemini-test-high",
        ]);
        expect(snapshot.models[0]?.aliases).toContain(ANTIGRAVITY_DEFAULT_MODEL);
        expect(snapshot.models.every((model) => model.isLegacy !== true)).toBe(true);
        expect(snapshot.slashCommands.map((command) => command.name)).toEqual(["plan", "logout"]);
        expect(snapshot.supportsTextGeneration).toBe(true);
        h.controls.selected = h.second;
        yield* h.refresh();

        expect(h.acquisitions).toEqual([
          { binaryPath: "", path: h.instancePath },
          { binaryPath: "", path: h.instancePath },
        ]);
        const agentLaunches = h.launches.filter((launch) => launch.agent);
        expect(agentLaunches.map((launch) => launch.command)).toEqual([
          h.first.executablePath,
          h.second.executablePath,
        ]);
        for (const launch of agentLaunches) {
          expect(launch.profileDirectory).toBeDefined();
          expect(launch.profileDirectory).not.toBe(h.profileDirectory);
          expect(launch.args).toEqual([
            "acp",
            "--gemini-dir",
            launch.profileDirectory,
            "--app-data-dir",
            "antigravity-acp",
          ]);
          expect(launch.forceFileStorage).toBeUndefined();
          expect(launch.extendEnv).toBe(false);
        }
        for (const launch of h.launches) expect(launch.credentialKeys).toEqual([]);
        expect(h.releases).toEqual([h.first.version, h.second.version]);
        const requests = yield* h.readRequests;
        const refreshMethods = [
          "initialize",
          "auth/login",
          "session/new",
          "session/set_config_option",
          "session/set_config_option",
        ];
        expect(requests.map((request) => request.method)).toEqual([
          ...refreshMethods,
          ...refreshMethods,
        ]);
        // Each refresh reads the other model's levels, then restores the model it started on.
        expect(
          requests
            .filter((request) => request.method === "session/set_config_option")
            .map((request) => [request.params?.configId, request.params?.value]),
        ).toEqual([
          ["model", "gemini-test-high"],
          ["model", "gemini-test-low"],
          ["model", "gemini-test-high"],
          ["model", "gemini-test-low"],
        ]);
        expect(
          requests
            .filter((request) => request.method === "auth/login")
            .map((request) => request.params?.methodId),
        ).toEqual(["oauth-personal", "oauth-personal"]);
        expect(
          requests
            .filter((request) => request.method === "session/new")
            .map((request) => request.params?.mcpServers),
        ).toEqual([[], []]);
        yield* h.assertClosed;
        for (const launch of agentLaunches) {
          expect(yield* h.fs.exists(launch.profileDirectory!)).toBe(false);
        }
        yield* h.instance.textGeneration
          .generateThreadTitle({
            cwd: h.profileDirectory,
            message: "Name this thread",
            modelSelection: { instanceId: h.instance.instanceId, model: "gemini-test-low" },
          })
          .pipe(Effect.ignore);
        const textLaunch = h.launches.filter((launch) => launch.agent).at(2);
        expect(textLaunch?.profileDirectory).toBeDefined();
        expect(textLaunch?.profileDirectory).not.toBe(h.profileDirectory);
        expect(textLaunch?.args).toEqual([
          "acp",
          "--gemini-dir",
          textLaunch?.profileDirectory,
          "--app-data-dir",
          "antigravity-acp",
          "--include-default-customizations=false",
        ]);
        expect(yield* h.fs.exists(textLaunch!.profileDirectory!)).toBe(false);
        const workspace = yield* h.fs.makeTempDirectoryScoped({ prefix: "oni-ag-chat-" });
        const threadId = ThreadId.make("thread-antigravity-capabilities");
        const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: workspace,
        });
        const modelSelection = { instanceId: h.instance.instanceId, model: "gemini-test-low" };
        const session = yield* h.instance.orchestrationAdapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-capabilities"),
          modelSelection,
          runtimePolicy,
        });
        yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });

        const helper = {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          session: { notices: {}, compaction: {} },
        };
        expect(
          (yield* h.readRequests)
            .filter((request) => request.method === "initialize")
            .map((request) => request.params?.clientCapabilities),
        ).toEqual([
          // Two model refreshes, then thread title generation.
          helper,
          helper,
          helper,
          {
            fs: { readTextFile: true, writeTextFile: false },
            terminal: false,
            session: { notices: {}, compaction: {} },
            elicitation: { form: {} },
          },
        ]);

        // agy rejects `yolo`, so Full access stays in `default` and Onicode answers its requests.
        h.controls.selected = yield* h.makeExecutable("runtime cli", { initialMode: "auto_edit" });
        for (const [runtimeMode, agyMode] of [
          ["full-access", "default"],
          ["auto-accept-edits", "accept-edits"],
        ] as const) {
          const requestsBefore = (yield* h.readRequests).length;
          const cliThreadId = ThreadId.make(`thread-antigravity-cli-${runtimeMode}`);
          const cliPolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
            runtimeMode,
            interactionMode: "default",
            cwd: workspace,
          });
          const cliSession = yield* h.instance.orchestrationAdapter.openSession({
            threadId: cliThreadId,
            providerSessionId: ProviderSessionId.make(`provider-session-cli-${runtimeMode}`),
            modelSelection,
            runtimePolicy: cliPolicy,
          });
          yield* cliSession.ensureThread({
            threadId: cliThreadId,
            modelSelection,
            runtimePolicy: cliPolicy,
          });
          const launchArgs = h.launches.filter((launch) => launch.agent).at(-1)?.args;
          expect(launchArgs?.slice(0, 6)).toEqual([
            "acp",
            "--gemini-dir",
            h.profileDirectory,
            "--app-data-dir",
            "antigravity-acp",
            "--log-file",
          ]);
          expect(launchArgs).toHaveLength(7);
          expect(launchArgs?.[6]).toMatch(
            new RegExp(
              `^${h.profileDirectory.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[/\\\\]antigravity-acp[/\\\\]log[/\\\\]acp-server-oni-[0-9a-f-]+\\.log$`,
            ),
          );
          expect(
            (yield* h.readRequests)
              .slice(requestsBefore)
              .filter(
                (request) =>
                  request.method === "session/set_config_option" &&
                  request.params?.configId === "mode",
              )
              .map((request) => request.params?.value),
          ).toEqual([agyMode]);
        }
      }),
  );

  it.effect.skipIf(windowsHost)(
    "gives a thread session its own Onicode thread and MCP fallback environment",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          environment: [
            { name: "ONICODE_THREAD_ID", value: "thread-antigravity-ambient" },
            { name: "ONICODE_ACP_MCP_ENDPOINT", value: "http://127.0.0.1:9/ambient" },
            { name: "ONICODE_ACP_MCP_AUTHORIZATION", value: "Bearer ambient-token" },
            { name: "ONICODE_ACP_MCP_NODE", value: "/ambient/node" },
            { name: "ONICODE_ACP_MCP_ENTRYPOINT", value: "/ambient/entrypoint.mjs" },
          ],
        });
        yield* h.refresh();
        const endpoint = "http://127.0.0.1:43126/mcp";
        const threadId = ThreadId.make("thread-antigravity-process-environment");
        yield* (yield* McpProviderSessions.McpProviderSessions).set({
          environmentId: EnvironmentId.make("environment-antigravity-process-environment"),
          threadId,
          providerSessionId: "mcp-session-antigravity-process-environment",
          providerInstanceId: h.instance.instanceId,
          endpoint,
          authorizationHeader: "Bearer antigravity-thread-token",
          browserToolsAvailable: false,
        });
        // Running from source, the fallback entrypoint is this process's script.
        const entrypoint = h.path.resolve(process.argv[1]!);
        yield* Effect.scoped(
          Effect.gen(function* () {
            const workspace = yield* h.fs.makeTempDirectoryScoped({
              prefix: "oni-ag-environment-",
            });
            const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: workspace,
            });
            const modelSelection = { instanceId: h.instance.instanceId, model: "gemini-test-low" };
            const session = yield* h.instance.orchestrationAdapter.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make(
                "provider-session-antigravity-process-environment",
              ),
              modelSelection,
              runtimePolicy,
            });
            yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
          }),
        );

        // Gemini Enterprise can strip the native MCP servers, and the documented `acp-mcp-call`
        // fallback reads these from the shell.
        const agentLaunches = h.launches.filter(
          (launch) => launch.command === h.first.executablePath,
        );
        expect(agentLaunches).toHaveLength(2);
        expect(agentLaunches[1]?.environment).toMatchObject({
          ONICODE_THREAD_ID: threadId,
          ONICODE_ACP_MCP_ENDPOINT: endpoint,
          ONICODE_ACP_MCP_AUTHORIZATION: "Bearer antigravity-thread-token",
          ONICODE_ACP_MCP_NODE: process.execPath,
          ONICODE_ACP_MCP_ENTRYPOINT: entrypoint,
        });
        // Model refresh and sign-in launches are not part of a thread.
        expect(agentLaunches[0]?.environment).toMatchObject({
          ONICODE_THREAD_ID: "thread-antigravity-ambient",
          ONICODE_ACP_MCP_ENDPOINT: "http://127.0.0.1:9/ambient",
          ONICODE_ACP_MCP_AUTHORIZATION: "Bearer ambient-token",
          ONICODE_ACP_MCP_NODE: "/ambient/node",
          ONICODE_ACP_MCP_ENTRYPOINT: "/ambient/entrypoint.mjs",
        });
        yield* h.assertClosed;
      }),
  );

  // Onicode loads only as a profile plugin, which agy reads from 1.5.25; the bundled manifest rates
  // <1.5.25 broken, and the driver's own floor still refuses 1.5.24 if a manifest relaxes it.
  for (const [agentVersion, expected, target, compatibilityPolicies] of [
    ["1.4.5", "does not work with this Onicode release", ">=1.5.25 <2", undefined],
    ["1.5.0", "does not work with this Onicode release", ">=1.5.25 <2", undefined],
    ["1.5.24", "does not work with this Onicode release", ">=1.5.25 <2", undefined],
    [
      "1.5.24",
      "cannot load Onicode's tools",
      "1.5.25 or newer",
      [
        {
          driver: "antigravity",
          onicodeRange: ">=0.12.0",
          recommendedRange: ">=1.5.22 <2",
          ranges: [{ range: ">=1.5.1 <2", status: "supported" }],
        },
      ],
    ],
  ] as ReadonlyArray<
    readonly [string, string, string, ReadonlyArray<ProviderCompatibilityPolicy> | undefined]
  >) {
    it.effect.skipIf(windowsHost)(
      `refuses to open a session on a PATH executable at ${agentVersion}${compatibilityPolicies ? " under a relaxed manifest" : ""}`,
      () =>
        Effect.gen(function* () {
          const h = yield* makeHarness(
            compatibilityPolicies ? { compatibilityPolicies } : undefined,
          );
          const old = yield* h.makeExecutable("runtime old", { agentVersion });
          h.controls.selected = { ...old, source: "path", version: null };
          const threadId = ThreadId.make("thread-antigravity-old-runtime");
          const modelSelection = { instanceId: h.instance.instanceId, model: "gemini-test-low" };
          const error = yield* Effect.scoped(
            Effect.gen(function* () {
              const workspace = yield* h.fs.makeTempDirectoryScoped({
                prefix: "oni-ag-old-runtime-",
              });
              const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
                runtimeMode: "approval-required",
                interactionMode: "default",
                cwd: workspace,
              });
              const session = yield* h.instance.orchestrationAdapter.openSession({
                threadId,
                providerSessionId: ProviderSessionId.make(
                  "provider-session-antigravity-old-runtime",
                ),
                modelSelection,
                runtimePolicy,
              });
              yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
            }),
          ).pipe(Effect.flip);
          const message = `Antigravity ${agentVersion} ${expected}. Update the Antigravity executable at ${old.executablePath} to ${target}, then retry.`;
          expect(knownProviderFailureMessage(error)).toBe(message);
          expect((yield* h.refresh().pipe(Effect.flip)).detail).toBe(message);
          const methods = (yield* h.readRequests).map((request) => request.method);
          expect(methods).toContain("initialize");
          expect(methods).not.toContain("session/new");
          yield* h.assertClosed;
        }),
    );
  }

  it.effect.skipIf(windowsHost)(
    "closes refresh processes and clears account metadata when Google sign-in is required",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.refresh();
        h.controls.selected = h.signedOut;
        const error = yield* h.refresh().pipe(Effect.flip);
        expect(error.detail).toContain("Sign in to Antigravity");
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.auth.status).toBe("unauthenticated");
        expect(snapshot.models).toEqual([]);
        expect(snapshot.slashCommands).toEqual([]);
        expect(snapshot.supportsTextGeneration).toBe(false);
        expect(h.acquisitions).toHaveLength(2);
        expect(h.releases).toEqual([h.first.version, h.signedOut.version]);
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "reports an outdated managed runtime as a provider update (#43402)",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ installState: outdatedManagedRuntime });
        h.controls.selected = yield* h.makeExecutable("1.5.25", { agentVersion: "1.5.25" });
        yield* h.refresh();
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.versionAdvisory?.status).toBe("behind_latest");
        expect(snapshot.versionAdvisory?.latestVersion).toBe("1.5.26");
        expect(snapshot.versionAdvisory?.canUpdate).toBe(true);
        // An install replaces the runtime before the next probe reads its version.
        yield* SubscriptionRef.set(h.installState, {
          ...outdatedManagedRuntime,
          installedVersion: "1.5.26",
        });
        expect((yield* h.instance.snapshot.getSnapshot).versionAdvisory?.status).toBe("current");
        yield* h.instance.invalidateCaches ?? Effect.void;
        expect(h.updateCheckInvalidations()).toBe(1);
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "clears and restores the managed version advisory when update checks are toggled",
    () =>
      Effect.gen(function* () {
        const host = yield* ProviderHost.ProviderHost;
        const baseSettings = yield* host.settings.get;
        const settingsRef = yield* SubscriptionRef.make(baseSettings);
        const h = yield* makeHarness({ installState: outdatedManagedRuntime }).pipe(
          Effect.provideService(ProviderHost.ProviderHost, {
            ...host,
            settings: {
              ...host.settings,
              get: SubscriptionRef.get(settingsRef),
              changes: SubscriptionRef.changes(settingsRef),
            },
          }),
        );
        h.controls.selected = yield* h.makeExecutable("1.5.25", { agentVersion: "1.5.25" });
        yield* h.instance.snapshot.refresh;
        expect((yield* h.instance.snapshot.getSnapshot).versionAdvisory?.status).toBe(
          "behind_latest",
        );

        const waitChange = (
          trigger: Effect.Effect<void>,
          predicate: (snapshot: ServerProvider) => boolean,
        ) =>
          Effect.gen(function* () {
            const fiber = yield* h.instance.snapshot.streamChanges.pipe(
              Stream.filter(predicate),
              Stream.runHead,
              Effect.forkScoped,
            );
            yield* Effect.yieldNow;
            yield* trigger;
            yield* Fiber.join(fiber);
          });

        yield* waitChange(
          SubscriptionRef.set(settingsRef, { ...baseSettings, enableProviderUpdateChecks: false }),
          (snapshot) => snapshot.versionAdvisory === undefined,
        );
        expect((yield* h.instance.snapshot.getSnapshot).versionAdvisory).toBeUndefined();

        yield* waitChange(
          SubscriptionRef.set(settingsRef, { ...baseSettings, enableProviderUpdateChecks: true }),
          (snapshot) => snapshot.versionAdvisory?.status === "behind_latest",
        );
        expect((yield* h.instance.snapshot.getSnapshot).versionAdvisory?.status).toBe(
          "behind_latest",
        );
      }),
  );

  it.effect.skipIf(windowsHost)(
    "checks for an update and offers it when the managed runtime cannot resolve",
    () =>
      Effect.gen(function* () {
        // A pre-CLI install: the installer refuses it but keeps its version.
        const h = yield* makeHarness({
          installState: { ...outdatedManagedRuntime, phase: "failed", installedVersion: "1.4.5" },
        });
        h.controls.failResolution = true;
        yield* h.instance.snapshot.refresh;
        yield* Deferred.await(h.updateChecked);
        expect((yield* h.instance.snapshot.getSnapshot).versionAdvisory).toMatchObject({
          status: "behind_latest",
          currentVersion: "1.4.5",
          latestVersion: "1.5.26",
          canUpdate: true,
        });
      }),
  );

  it.effect.skipIf(windowsHost)(
    "routes outdated standalone PATH agy updates through agy update even when an older managed runtime exists",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const fakeHome = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-home-" });
        const standalonePath = path.join(fakeHome, ".local", "bin", "agy");
        yield* fs.makeDirectory(path.dirname(standalonePath), { recursive: true });
        yield* fs.writeFileString(standalonePath, "\x7fELF-fake-agy", { mode: 0o755 });
        const realStandalonePath = yield* fs.realPath(standalonePath);

        const h = yield* makeHarness({
          environment: [{ name: "HOME", value: fakeHome }],
          installState: {
            ...outdatedManagedRuntime,
            installedVersion: "1.5.25",
            version: "1.5.26",
          },
        });
        h.controls.selected = {
          executablePath: standalonePath,
          source: "path",
          version: "1.5.25",
          managedVersionDirectory: null,
        };
        yield* h.instance.snapshot.refresh;
        yield* Deferred.await(h.updateChecked);
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.version).toBe("1.5.25");
        expect(snapshot.setup?.canInstall).toBe(false);
        expect(snapshot.versionAdvisory).toMatchObject({
          status: "behind_latest",
          currentVersion: "1.5.25",
          latestVersion: "1.5.26",
          canUpdate: true,
          updateCommand: "agy update",
        });
        const maintenance = yield* h.instance.snapshot.resolveMaintenance();
        expect(maintenance.managedUpdate).toBeUndefined();
        expect(maintenance.latestVersion).toBeNull();
        expect(maintenance.requireVerifiedLatestVersion).toBe(true);
        expect(yield* maintenance.lookupLatestVersion ?? Effect.succeed(null)).toBe("1.5.26");
        expect(maintenance.update).toMatchObject({
          executable: realStandalonePath,
          args: ["update"],
          command: "agy update",
        });
        // Present as undefined so the runner's extendEnv spawn removes a host value.
        expect(Object.hasOwn(maintenance.update?.env ?? {}, "AGY_CLI_DISABLE_AUTO_UPDATE")).toBe(
          true,
        );
        expect(maintenance.update?.env?.AGY_CLI_DISABLE_AUTO_UPDATE).toBeUndefined();

        // A PATH agy at the manifest version stays current even if a newer managed build pins
        // installer state.version above the manifest.
        yield* SubscriptionRef.set(h.installState, {
          ...outdatedManagedRuntime,
          installedVersion: "1.5.27",
          version: "1.5.27",
        });
        h.controls.selected = {
          executablePath: standalonePath,
          source: "path",
          version: "1.5.26",
          managedVersionDirectory: null,
        };
        yield* h.instance.snapshot.refresh;
        expect((yield* h.instance.snapshot.getSnapshot).versionAdvisory).toMatchObject({
          status: "current",
          latestVersion: "1.5.26",
        });
      }),
  );

  it.effect.skipIf(windowsHost)(
    "expands ~ in the user's skills.json only for a checked agy that does so",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const fakeHome = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-home-" });
        const skillDirectory = path.join(fakeHome, ".agents", "skills", "yagni");
        const configDirectory = path.join(fakeHome, ".gemini", "config");
        yield* fs.makeDirectory(skillDirectory, { recursive: true });
        yield* fs.makeDirectory(configDirectory, { recursive: true });
        yield* fs.writeFileString(path.join(skillDirectory, "SKILL.md"), "---\nname: yagni\n---\n");
        yield* fs.writeFileString(
          path.join(configDirectory, "skills.json"),
          JSON.stringify({ entries: [{ path: "~/.agents/skills" }] }),
        );
        const h = yield* makeHarness({ environment: [{ name: "HOME", value: fakeHome }] });
        const listsHomeSkill = Effect.gen(function* () {
          yield* h.instance.snapshot.refresh;
          const snapshot = yield* h.instance.snapshotForCwd!(configDirectory);
          return snapshot.skills.some((skill) => skill.name === "yagni");
        });

        h.controls.selected = { ...h.first, version: "1.5.29" };
        expect(yield* listsHomeSkill).toBe(false);
        h.controls.selected = { ...h.first, version: "1.5.30" };
        expect(yield* listsHomeSkill).toBe(true);
        // A replacement that reports no version is not the 1.5.30 the status still shows.
        h.controls.selected = { ...h.second, source: "override", version: null };
        expect(yield* listsHomeSkill).toBe(false);
        expect((yield* h.instance.snapshot.getSnapshot).version).toBe("1.5.30");
      }),
  );

  it.effect.skipIf(windowsHost)(
    "keeps package-managed, wrapped, read-only, and non-standard PATH agy installs manual-only",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const fakeHome = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-manual-home-" });
        const localBin = path.join(fakeHome, ".local", "bin");
        yield* fs.makeDirectory(localBin, { recursive: true });

        // 1. A wrapper script at ~/.local/bin/agy must stay manual-only.
        const wrapperPath = path.join(localBin, "agy");
        yield* fs.writeFileString(wrapperPath, '#!/bin/sh\nexec /opt/agy "$@"\n', { mode: 0o755 });
        const realWrapperPath = yield* fs.realPath(wrapperPath);

        // 2. A Homebrew Cellar binary symlinked from PATH must stay manual-only.
        const brewTarget = path.join(
          fakeHome,
          "opt",
          "homebrew",
          "Cellar",
          "agy",
          "1.5.25",
          "bin",
          "agy",
        );
        yield* fs.makeDirectory(path.dirname(brewTarget), { recursive: true });
        yield* fs.writeFileString(brewTarget, "\x7fELF-brew-agy", { mode: 0o755 });
        const brewLink = path.join(fakeHome, "brew-bin", "agy");
        yield* fs.makeDirectory(path.dirname(brewLink), { recursive: true });
        yield* fs.symlink(brewTarget, brewLink);
        const realBrewTarget = yield* fs.realPath(brewTarget);

        // 3. A native binary outside ~/.local/bin must stay manual-only.
        const customDirBinary = path.join(fakeHome, "custom-bin", "agy");
        yield* fs.makeDirectory(path.dirname(customDirBinary), { recursive: true });
        yield* fs.writeFileString(customDirBinary, "\x7fELF-custom-agy", { mode: 0o755 });
        const realCustomBinary = yield* fs.realPath(customDirBinary);

        const h = yield* makeHarness({
          environment: [{ name: "HOME", value: fakeHome }],
          installState: {
            ...noManagedRuntime,
            version: "1.5.26",
          },
        });

        for (const [candidate, expectedInstallPath] of [
          [wrapperPath, realWrapperPath],
          [brewLink, realBrewTarget],
          [customDirBinary, realCustomBinary],
        ] as const) {
          h.controls.selected = {
            executablePath: candidate,
            source: "path",
            version: "1.5.25",
            managedVersionDirectory: null,
          };
          yield* h.instance.snapshot.refresh;
          const snapshot = yield* h.instance.snapshot.getSnapshot;
          expect(snapshot.setup?.canInstall).toBe(false);
          expect(snapshot.versionAdvisory).toMatchObject({
            status: "behind_latest",
            currentVersion: "1.5.25",
            latestVersion: "1.5.26",
            canUpdate: false,
            updateCommand: null,
          });
          expect(snapshot.versionAdvisory?.message).toContain(expectedInstallPath);
          const maintenance = yield* h.instance.snapshot.resolveMaintenance();
          expect(maintenance.update).toBeNull();
          expect(maintenance.managedUpdate).toBeUndefined();
          expect(maintenance.installPath).toBe(expectedInstallPath);
        }

        // 4. A read-only ~/.local/bin/agy native binary must stay manual-only.
        yield* fs.writeFileString(wrapperPath, "\x7fELF-readonly-agy", { mode: 0o555 });
        yield* fs.chmod(wrapperPath, 0o555);
        h.controls.selected = {
          executablePath: wrapperPath,
          source: "path",
          version: "1.5.25",
          managedVersionDirectory: null,
        };
        yield* h.instance.snapshot.refresh;
        expect((yield* h.instance.snapshot.getSnapshot).versionAdvisory).toMatchObject({
          status: "behind_latest",
          canUpdate: false,
          updateCommand: null,
        });
        expect((yield* h.instance.snapshot.resolveMaintenance()).update).toBeNull();
        yield* fs.chmod(wrapperPath, 0o755);
      }),
  );

  it.effect.skipIf(windowsHost)(
    "disables managed install and automatic updates when a custom binaryPath is configured",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          config: { binaryPath: "/custom/agy" },
          installState: outdatedManagedRuntime,
        });
        yield* h.instance.snapshot.refresh;
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.setup?.canInstall).toBe(false);
        expect(snapshot.versionAdvisory).toBeUndefined();
        const maintenance = yield* h.instance.snapshot.resolveMaintenance();
        expect(maintenance.update).toBeNull();
        expect(maintenance.managedUpdate).toBeUndefined();
      }),
  );

  for (const finished of [
    { phase: "succeeded", message: null },
    { phase: "failed", message: "The download failed its checksum check." },
  ] as const) {
    it.effect.skipIf(windowsHost)(
      `updates the managed runtime through its installer and reports each phase: ${finished.phase}`,
      () =>
        Effect.gen(function* () {
          const step = (
            phase: ProviderInstallState["phase"],
            message: string | null,
            downloadedBytes = 0,
          ) => ({
            ...outdatedManagedRuntime,
            operationId: "install-1",
            phase,
            message,
            downloadedBytes,
          });
          const h = yield* makeHarness({
            installState: outdatedManagedRuntime,
            installSteps: [
              step("downloading", "Downloading.", 1),
              step("downloading", "Downloading.", 2),
              step("verifying", "Checking."),
              step(finished.phase, finished.message),
            ],
          });
          const update = (yield* h.instance.snapshot.resolveMaintenance()).managedUpdate;
          if (!update) return yield* Effect.die("The managed runtime has no update action.");
          const progress: Array<string> = [];
          const exit = yield* update
            .run((message) => Effect.sync(() => void progress.push(message)))
            .pipe(Effect.exit);
          expect(progress).toEqual(["Downloading.", "Checking."]);
          expect(Exit.isSuccess(exit)).toBe(finished.phase === "succeeded");
          if (Exit.isFailure(exit)) {
            expect(Cause.squash(exit.cause)).toMatchObject({ message: finished.message });
          }
        }),
    );
  }

  it.effect.skipIf(windowsHost)(
    "cancels an interrupted managed update it initiated, without cancelling a pre-existing install",
    () =>
      Effect.gen(function* () {
        const ownedStep: ProviderInstallState = {
          ...outdatedManagedRuntime,
          operationId: "install-owned",
          phase: "downloading",
          message: "Downloading.",
        };
        const ownedStarted = yield* Deferred.make<void>();
        const owned = yield* makeHarness({
          installState: outdatedManagedRuntime,
          installSteps: [ownedStep],
          installChanges: Stream.make(ownedStep).pipe(Stream.concat(Stream.never)),
        });
        const ownedUpdate = (yield* owned.instance.snapshot.resolveMaintenance()).managedUpdate;
        if (!ownedUpdate) return yield* Effect.die("The managed runtime has no update action.");
        const ownedFiber = yield* ownedUpdate
          .run(() => Deferred.succeed(ownedStarted, undefined).pipe(Effect.asVoid))
          .pipe(Effect.forkChild);
        yield* Deferred.await(ownedStarted);
        yield* Fiber.interrupt(ownedFiber);
        expect(owned.cancelledOperations).toEqual(["install-owned"]);

        const preExistingStep: ProviderInstallState = {
          ...outdatedManagedRuntime,
          operationId: "install-preexisting",
          phase: "downloading",
          message: "Downloading.",
        };
        const preExistingStarted = yield* Deferred.make<void>();
        const preExisting = yield* makeHarness({
          installState: preExistingStep,
          installSteps: [preExistingStep],
          installChanges: Stream.make(preExistingStep).pipe(Stream.concat(Stream.never)),
        });
        const preExistingUpdate = (yield* preExisting.instance.snapshot.resolveMaintenance())
          .managedUpdate;
        if (!preExistingUpdate)
          return yield* Effect.die("The managed runtime has no update action.");
        const preExistingFiber = yield* preExistingUpdate
          .run(() => Deferred.succeed(preExistingStarted, undefined).pipe(Effect.asVoid))
          .pipe(Effect.forkChild);
        yield* Deferred.await(preExistingStarted);
        yield* Fiber.interrupt(preExistingFiber);
        expect(preExisting.cancelledOperations).toEqual([]);
      }),
  );

  it.effect.skipIf(windowsHost)("keeps the previous catalog when executable resolution fails", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      yield* h.refresh();
      const before = yield* h.instance.snapshot.getSnapshot;
      h.controls.failResolution = true;
      const error = yield* h.refresh().pipe(Effect.flip);
      expect(error.detail).toBe("Fixture resolution failed.");
      const after = yield* h.instance.snapshot.getSnapshot;
      expect(after.models).toEqual(before.models);
      expect(after.auth).toEqual(before.auth);
      expect(h.acquisitions).toHaveLength(2);
      expect(h.releases).toEqual([h.first.version]);
      yield* h.assertClosed;
    }),
  );

  it.effect.skipIf(windowsHost)(
    "reports the missing SOCKS dependency when session creation fails and keeps the catalog",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.refresh();
        const before = yield* h.instance.snapshot.getSnapshot;
        h.controls.selected = yield* h.makeExecutable("runtime socks", {
          newSessionErrorData: { details: "python-socks is required to use a SOCKS proxy" },
        });
        const error = yield* h.refresh().pipe(Effect.flip);
        expect(error.detail).toBe(
          "Could not refresh Antigravity models. The previous model list is unchanged. Antigravity reported: python-socks is required to use a SOCKS proxy",
        );
        const after = yield* h.instance.snapshot.getSnapshot;
        expect(after.models).toEqual(before.models);
        expect(after.auth).toEqual(before.auth);
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "shows a missing Node.js runtime on the provider instead of asking for the API key",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          config: { authMethod: "gemini-api-key", apiKey: "test-key" },
          environment: [{ name: "PATH", value: "/nonexistent-oni-node-free-bin" }],
        });
        yield* h.instance.snapshot.refresh;
        const error = yield* h
          .refresh()
          .pipe(Effect.provideService(HostProcess.IsExecutable, true), Effect.flip);
        expect(error.detail).toContain("requires Node.js");
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.message).toContain("requires Node.js");
        expect(snapshot.status).toBe("error");
      }),
  );

  it.effect.skipIf(windowsHost)(
    "never copies unrecognized agent error details into the refresh error",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.refresh();
        const before = yield* h.instance.snapshot.getSnapshot;
        const generic =
          "Could not refresh Antigravity models. The previous model list is unchanged.";
        const secret = "https://accounts.example.test/o/oauth2?code=sk-secret-123";
        h.controls.selected = yield* h.makeExecutable("runtime socks with extra", {
          newSessionErrorData: {
            details: `Traceback (most recent call last):\n  proxy ${secret}\npython-socks is required to use a SOCKS proxy`,
          },
        });
        const known = yield* h.refresh().pipe(Effect.flip);
        expect(known.detail).toBe(
          `${generic} Antigravity reported: python-socks is required to use a SOCKS proxy`,
        );

        for (const [name, data] of [
          ["runtime unknown details", { details: `Token refresh failed for ${secret}` }],
          ["runtime object details", { details: { stack: "secret frame", env: { HOME: "/" } } }],
          ["runtime no details", ["python-socks is required to use a SOCKS proxy"]],
        ] as const) {
          h.controls.selected = yield* h.makeExecutable(name, { newSessionErrorData: data });
          const error = yield* h.refresh().pipe(Effect.flip);
          expect(error.detail).toBe(generic);
        }
        const after = yield* h.instance.snapshot.getSnapshot;
        expect(after.models).toEqual(before.models);
        expect(after.auth).toEqual(before.auth);
        expect(JSON.stringify(after)).not.toContain("sk-secret-123");
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "removes runtime temp directories left by a previous server on create",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;
        const instanceId = ProviderInstanceId.make("antigravity-orphan-sweep");
        const directories = yield* resolveAntigravityInstanceDirectories(
          config.stateDir,
          instanceId,
        );
        const legacyRoot = path.join(directories.profile, "antigravity-acp", "tmp");
        for (const root of [directories.runtimeTemp, legacyRoot]) {
          const orphan = path.join(root, "run-orphan", "_MEI123", "google3");
          yield* fs.makeDirectory(orphan, { recursive: true });
          yield* fs.writeFileString(path.join(orphan, "payload.bin"), "stale");
        }
        yield* AntigravityDriver.create({
          instanceId,
          displayName: "Sweep",
          enabled: false,
          config: AntigravityDriver.defaultConfig(),
          environment: [],
        }).pipe(
          Effect.provide(
            Layer.mock(AntigravityInstallation.AntigravityInstallation)({
              managedDirectory: config.stateDir,
              supported: true,
              state: Effect.succeed(noManagedRuntime),
              changes: Stream.make(noManagedRuntime),
              latestVersion: Effect.succeed(null),
              latestVersionChanges: Stream.make(null),
              fetchChannelVersion: Effect.succeed(null),
              invalidateUpdateCheck: Effect.void,
              resolve: () => Effect.die("unused"),
              acquire: () => Effect.die("unused"),
            }),
          ),
        );
        expect(yield* fs.exists(directories.runtimeTemp)).toBe(false);
        expect(yield* fs.exists(legacyRoot)).toBe(false);
      }),
  );

  it.effect.skipIf(windowsHost)(
    "discovers thinking levels when the default model has no effort selector",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          environment: [
            { name: "ONICODE_ACP_ANTIGRAVITY_THOUGHT_LEVEL", value: "1" },
            { name: "ONICODE_ACP_ANTIGRAVITY_DEFAULT_WITHOUT_THOUGHT_LEVEL", value: "1" },
          ],
        });
        yield* h.refresh();

        const { models } = yield* h.instance.snapshot.getSnapshot;
        expect(models.find((model) => model.slug === "gemini-test-low")).toMatchObject({
          isDefault: true,
          aliases: [ANTIGRAVITY_DEFAULT_MODEL],
          capabilities: { optionDescriptors: [] },
        });
        expect(models.find((model) => model.slug === "gemini-test-high")).toMatchObject({
          capabilities: {
            optionDescriptors: [
              {
                id: "thought_level",
                currentValue: "medium",
                options: [{ id: "low" }, { id: "medium" }, { id: "high" }],
              },
            ],
          },
        });
        expect(
          (yield* h.readRequests)
            .filter((request) => request.method === "session/set_config_option")
            .map((request) => [request.params?.configId, request.params?.value]),
        ).toEqual([
          ["model", "gemini-test-high"],
          ["model", "gemini-test-low"],
        ]);
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "shows and requests the listed family of a runtime 1.3 manifest default for the default alias",
    () =>
      Effect.gen(function* () {
        // The mock agent starts on `gemini-test-low` and also lists `gemini-test-high`.
        const h = yield* makeHarness({ defaultChatModel: "gemini-test-high-high" });
        yield* h.refresh();
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(
          snapshot.models
            .filter((model) => model.isDefault || model.aliases !== undefined)
            .map((model) => [model.slug, model.aliases]),
        ).toEqual([["gemini-test-high", [ANTIGRAVITY_DEFAULT_MODEL]]]);

        const threadId = ThreadId.make("thread-antigravity-default-alias");
        const modelSelection = {
          instanceId: h.instance.instanceId,
          model: ANTIGRAVITY_DEFAULT_MODEL,
        };
        const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: yield* h.fs.makeTempDirectoryScoped({ prefix: "oni-ag-default-" }),
        });
        const refreshRequestCount = (yield* h.readRequests).length;
        const session = yield* h.instance.orchestrationAdapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-default-alias"),
          modelSelection,
          runtimePolicy,
        });
        yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
        const requests = yield* h.readRequests;
        const modelRequests = (from: number, to?: number) =>
          requests
            .slice(from, to)
            .filter(
              (request) =>
                request.method === "session/set_config_option" &&
                request.params?.configId === "model",
            )
            .map((request) => request.params?.value);
        // The refresh probe returns to the model the agent started on.
        expect(modelRequests(0, refreshRequestCount)).toEqual([
          "gemini-test-high",
          "gemini-test-low",
        ]);
        expect(modelRequests(refreshRequestCount)).toEqual(["gemini-test-high"]);
      }),
  );

  it.effect.skipIf(windowsHost)(
    "keeps catalog default thinking levels when a chat session selects another level",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          environment: [
            { name: "ONICODE_ACP_ANTIGRAVITY_THOUGHT_LEVEL", value: "1" },
            { name: "ONICODE_ACP_RESUME_THOUGHT_LEVEL", value: "xhigh" },
          ],
        });
        yield* h.refresh();
        const levelOf = (snapshot: ServerProvider, slug: string) => {
          const option = snapshot.models
            .find((model) => model.slug === slug)
            ?.capabilities?.optionDescriptors?.find(
              (descriptor) => descriptor.id === "thought_level",
            );
          return option?.type === "select" ? option.currentValue : undefined;
        };

        const refreshed = yield* h.instance.snapshot.getSnapshot;
        expect(levelOf(refreshed, "gemini-test-low")).toBe("high");
        expect(levelOf(refreshed, "gemini-test-high")).toBe("medium");

        const threadId = ThreadId.make("thread-antigravity-thought-level");
        const xhighSelection = {
          instanceId: h.instance.instanceId,
          model: "gemini-test-low",
          options: [{ id: "thought_level", value: "xhigh" }],
        };
        const nativeSessionId = yield* Effect.scoped(
          Effect.gen(function* () {
            const workspace = yield* h.fs.makeTempDirectoryScoped({ prefix: "oni-ag-thought-" });
            const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: workspace,
            });
            const session = yield* h.instance.orchestrationAdapter.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make(
                "provider-session-antigravity-thought-level",
              ),
              modelSelection: xhighSelection,
              runtimePolicy,
            });
            const providerThread = yield* session.ensureThread({
              threadId,
              modelSelection: xhighSelection,
              runtimePolicy,
            });
            const now = yield* DateTime.now;
            yield* session.startTurn({
              appThread: {
                createdBy: "user",
                creationSource: "web",
                id: threadId,
                projectId: ProjectId.make("project-antigravity-thought-level"),
                title: "Antigravity thought level",
                providerInstanceId: h.instance.instanceId,
                modelSelection: xhighSelection,
                runtimeMode: "approval-required",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                activeProviderThreadId: providerThread.id,
                lineage: {
                  parentThreadId: null,
                  relationshipToParent: null,
                  rootThreadId: threadId,
                },
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
                archivedAt: null,
                settledOverride: null,
                settledAt: null,
                lastVisitedAt: null,
                deletedAt: null,
              },
              threadId,
              runId: RunId.make("run-antigravity-thought-level"),
              runOrdinal: 1,
              providerTurnOrdinal: 1,
              attemptId: RunAttemptId.make("attempt-antigravity-thought-level"),
              rootNodeId: NodeId.make("node-antigravity-thought-level"),
              providerThread,
              message: {
                createdBy: "user",
                creationSource: "web",
                messageId: MessageId.make("message-antigravity-thought-level"),
                text: "Say ok.",
                attachments: [],
              },
              modelSelection: xhighSelection,
              runtimePolicy,
            });
            yield* session.events.pipe(
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runDrain,
            );
            const nativeId = providerThread.nativeThreadRef?.nativeId;
            if (!nativeId) {
              return yield* Effect.die("Expected Antigravity session to have a native thread id");
            }
            return nativeId;
          }),
        );

        const afterLiveSession = yield* h.instance.snapshot.getSnapshot;
        expect(levelOf(afterLiveSession, "gemini-test-low")).toBe("high");
        expect(levelOf(afterLiveSession, "gemini-test-high")).toBe("medium");
        expect(
          afterLiveSession.models.find((model) => model.slug === "gemini-test-low")?.isDefault,
        ).toBe(true);
        expect(
          (yield* h.readRequests)
            .filter(
              (request) =>
                request.method === "session/set_config_option" &&
                request.params?.configId === "thought_level",
            )
            .map((request) => request.params?.value),
        ).toEqual(["xhigh"]);

        // Resuming a session whose saved level is xhigh must also keep the catalog default.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const workspace = yield* h.fs.makeTempDirectoryScoped({
              prefix: "oni-ag-thought-resume-",
            });
            const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: workspace,
            });
            const resumed = yield* h.instance.orchestrationAdapter.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make(
                "provider-session-antigravity-thought-level-resumed",
              ),
              modelSelection: xhighSelection,
              runtimePolicy,
              initialNativeThreadId: nativeSessionId,
            });
            yield* resumed.ensureThread({
              threadId,
              modelSelection: xhighSelection,
              runtimePolicy,
            });
          }),
        );
        expect(levelOf(yield* h.instance.snapshot.getSnapshot, "gemini-test-low")).toBe("high");
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "restarts an idle session on a newly installed build and resumes the native session",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const threadId = ThreadId.make("thread-antigravity-build-refresh");
        const modelSelection = { instanceId: h.instance.instanceId, model: "gemini-test-low" };
        let nativeSessionId: string | null = null;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const workspace = yield* h.fs.makeTempDirectoryScoped({
              prefix: "oni-ag-build-refresh-",
            });
            const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: workspace,
            });
            const session = yield* h.instance.orchestrationAdapter.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make("provider-session-ag-build-refresh"),
              modelSelection,
              runtimePolicy,
            });
            const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
            yield* session.events.pipe(
              Stream.runForEach((event) => Queue.offer(events, event)),
              Effect.forkScoped,
            );
            const providerThread = yield* session.ensureThread({
              threadId,
              modelSelection,
              runtimePolicy,
            });
            nativeSessionId = providerThread.nativeThreadRef?.nativeId ?? null;
            const runTurn = Effect.fnUntraced(function* (ordinal: number) {
              yield* session.startTurn(
                makeTurnInput({
                  threadId,
                  providerThread,
                  instanceId: h.instance.instanceId,
                  runtimePolicy,
                  modelSelection,
                  now: yield* DateTime.now,
                  ordinal,
                  messageText: `Turn ${ordinal}`,
                }),
              );
              while (true) {
                const event = yield* Queue.take(events);
                if (event.type === "turn.terminal") {
                  expect(event.status).toBe("completed");
                  return;
                }
              }
            });

            yield* runTurn(1);
            yield* runTurn(2);
            const agentLaunches = () => h.launches.filter((launch) => launch.agent);
            expect(agentLaunches().map((launch) => launch.command)).toEqual([
              h.first.executablePath,
            ]);
            expect(h.releases).toEqual([]);

            h.controls.selected = h.second;
            yield* runTurn(3);
            expect(agentLaunches().map((launch) => launch.command)).toEqual([
              h.first.executablePath,
              h.second.executablePath,
            ]);
            expect(h.releases).toEqual([h.first.version]);

            h.controls.failResolution = true;
            yield* runTurn(4);
            expect(agentLaunches().map((launch) => launch.command)).toEqual([
              h.first.executablePath,
              h.second.executablePath,
            ]);
          }),
        );

        const requests = yield* h.readRequests;
        expect(requests.filter((request) => request.method === "session/new")).toHaveLength(1);
        expect(requests.filter((request) => request.method === "session/load")).toHaveLength(0);
        expect(
          requests
            .filter((request) => request.method === "session/resume")
            .map((request) => request.params?.sessionId),
        ).toEqual([nativeSessionId]);
        expect(h.releases).toEqual([h.first.version, h.second.version]);
        yield* h.assertClosed;
      }),
  );

  it.effect("follows sign-in and sign-out through the OAuth token file in the profile", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const instanceId = ProviderInstanceId.make("antigravity-token-watch");
      const directories = yield* resolveAntigravityInstanceDirectories(config.stateDir, instanceId);
      const acpDirectory = path.join(directories.profile, "antigravity-acp");
      const tokenPath = path.join(acpDirectory, "antigravity-oauth-token");
      yield* fs.makeDirectory(acpDirectory, { recursive: true });
      yield* fs.writeFileString(tokenPath, "{}");
      parentWatches.set(directories.profile, undefined);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          parentWatches.delete(directories.profile);
        }),
      );

      const watchedPath = yield* Deferred.make<string>();
      const watchEvents = yield* Queue.unbounded<FileSystem.WatchEvent>();
      const initialProbe = yield* Deferred.make<void>();
      const tokenUpdateProbe = yield* Deferred.make<void>();
      const sessionStartAttempt = yield* Deferred.make<void>();
      const probeTimes: Array<number> = [];
      const instance = yield* AntigravityDriver.create({
        instanceId,
        displayName: "Antigravity token watch",
        enabled: true,
        config: AntigravityDriver.defaultConfig(),
        environment: [],
      }).pipe(
        Effect.provide(
          Layer.mock(AntigravityInstallation.AntigravityInstallation)({
            managedDirectory: config.stateDir,
            supported: true,
            state: Effect.succeed(noManagedRuntime),
            changes: Stream.make(noManagedRuntime),
            latestVersion: Effect.succeed(null),
            latestVersionChanges: Stream.empty,
            checkForUpdate: Effect.void,
            invalidateUpdateCheck: Effect.void,
            compatibility: (version) =>
              Effect.succeed(
                resolveProviderCompatibility(
                  ModelManifest.BUNDLED_MODEL_MANIFEST.compatibility,
                  ProviderDriverKind.make("antigravity"),
                  version,
                ),
              ),
            resolve: () =>
              Effect.gen(function* () {
                const now = yield* Clock.currentTimeMillis;
                probeTimes.push(now);
                yield* Deferred.succeed(initialProbe, undefined);
                if (now >= 500) yield* Deferred.succeed(tokenUpdateProbe, undefined);
                return {
                  executablePath: "/fake/agy",
                  source: "managed",
                  version: "1.5.25",
                  managedVersionDirectory: null,
                } satisfies AntigravityInstallation.AntigravityExecutable;
              }),
            acquire: () =>
              Deferred.succeed(sessionStartAttempt, undefined).pipe(
                Effect.andThen(Effect.die("no agent in this test")),
              ),
          }),
        ),
        // OS watchers can miss events written right after they start, so the test supplies them.
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          watch: (target) =>
            Stream.unwrap(
              Deferred.succeed(watchedPath, target).pipe(Effect.as(Stream.fromQueue(watchEvents))),
            ),
        }),
      );

      expect(yield* Deferred.await(watchedPath)).toBe(acpDirectory);
      yield* Deferred.await(initialProbe);

      yield* fromTimer(Queue.offer(watchEvents, { _tag: "Update", path: "settings.json" }));
      yield* TestClock.adjust("251 millis");
      expect(probeTimes.some((time) => time >= 250)).toBe(false);

      yield* fromTimer(
        Queue.offer(watchEvents, { _tag: "Update", path: "antigravity-oauth-token" }),
      );
      yield* TestClock.adjust("251 millis");
      yield* Deferred.await(tokenUpdateProbe);

      // Another probe can land at the same tick, so wait for the sign-out itself.
      const signedOut = yield* instance.snapshot.streamChanges.pipe(
        Stream.filter((provider) => provider.auth.status === "unauthenticated"),
        Stream.runHead,
        Effect.forkScoped,
      );
      yield* fs.remove(tokenPath);
      yield* fromTimer(
        Queue.offer(watchEvents, { _tag: "Remove", path: "antigravity-oauth-token" }),
      );
      yield* TestClock.adjust("251 millis");
      expect(Option.isSome(yield* Fiber.join(signedOut))).toBe(true);
      expect((yield* instance.snapshot.getSnapshot).auth.status).toBe("unauthenticated");

      // A sign-in made outside Onicode is confirmed by starting a session.
      yield* fs.writeFileString(tokenPath, "{}");
      yield* fromTimer(
        Queue.offer(watchEvents, { _tag: "Update", path: "antigravity-oauth-token" }),
      );
      yield* TestClock.adjust("251 millis");
      yield* Deferred.await(sessionStartAttempt);
    }),
  );

  it.effect(
    "probes again once a missing Antigravity profile directory is created and watched",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;
        const instanceId = ProviderInstanceId.make("antigravity-missing-profile");
        const directories = yield* resolveAntigravityInstanceDirectories(
          config.stateDir,
          instanceId,
        );
        const acpDirectory = path.join(directories.profile, "antigravity-acp");
        const tokenPath = path.join(acpDirectory, "antigravity-oauth-token");
        parentWatches.set(directories.profile, undefined);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            parentWatches.delete(directories.profile);
          }),
        );

        const startTime = yield* Clock.currentTimeMillis;
        const directoryChecks = yield* Queue.unbounded<boolean>();
        const watchedPath = yield* Deferred.make<string>();
        const watchRegistered = yield* Deferred.make<void>();
        let registered = false;
        const initialProbe = yield* Deferred.make<void>();
        const postReadyProbes = yield* Queue.unbounded<boolean>();

        yield* AntigravityDriver.create({
          instanceId,
          displayName: "Antigravity missing profile",
          enabled: true,
          config: AntigravityDriver.defaultConfig(),
          environment: [],
        }).pipe(
          Effect.provide(
            Layer.mock(AntigravityInstallation.AntigravityInstallation)({
              managedDirectory: config.stateDir,
              supported: true,
              state: Effect.succeed(noManagedRuntime),
              changes: Stream.never,
              latestVersion: Effect.succeed(null),
              latestVersionChanges: Stream.empty,
              checkForUpdate: Effect.void,
              invalidateUpdateCheck: Effect.void,
              compatibility: (version) =>
                Effect.succeed(
                  resolveProviderCompatibility(
                    ModelManifest.BUNDLED_MODEL_MANIFEST.compatibility,
                    ProviderDriverKind.make("antigravity"),
                    version,
                  ),
                ),
              resolve: () =>
                Effect.gen(function* () {
                  const now = yield* Clock.currentTimeMillis;
                  yield* Deferred.succeed(initialProbe, undefined);
                  if (now > startTime) yield* Queue.offer(postReadyProbes, registered);
                  return {
                    executablePath: "/fake/agy",
                    source: "managed",
                    version: "1.5.25",
                    managedVersionDirectory: null,
                  } satisfies AntigravityInstallation.AntigravityExecutable;
                }),
              acquire: () => Effect.die("no agent in this test"),
            }),
          ),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            exists: (target) =>
              target === acpDirectory
                ? fs
                    .exists(target)
                    .pipe(Effect.tap((exists) => Queue.offer(directoryChecks, exists)))
                : fs.exists(target),
            watch: (target, options) =>
              Stream.unwrap(
                fs.exists(target).pipe(
                  Effect.flatMap((exists) =>
                    exists
                      ? Deferred.await(watchRegistered).pipe(
                          Effect.andThen(
                            Effect.sync(() => {
                              registered = true;
                              options?.onReady?.();
                            }),
                          ),
                          Effect.forkDetach,
                          Effect.andThen(Deferred.succeed(watchedPath, target)),
                          Effect.as(Stream.never),
                        )
                      : Effect.succeed(
                          Stream.fail(
                            PlatformError.systemError({
                              _tag: "NotFound",
                              module: "FileSystem",
                              method: "watch",
                              pathOrDescriptor: target,
                            }),
                          ),
                        ),
                  ),
                ),
              ),
          }),
        );

        yield* Deferred.await(initialProbe);
        expect(yield* Queue.take(directoryChecks)).toBe(false);

        // External CLI login creates both the profile directory and token before the watch is ready.
        yield* fs.makeDirectory(acpDirectory, { recursive: true });
        yield* fs.writeFileString(tokenPath, "{}");
        yield* TestClock.adjust("1 second");
        expect(yield* Queue.take(directoryChecks)).toBe(true);
        expect(yield* Deferred.await(watchedPath)).toBe(acpDirectory);
        yield* TestClock.adjust("250 millis");
        expect(yield* Queue.size(postReadyProbes)).toBe(0);

        yield* fromTimer(Deferred.succeed(watchRegistered, undefined));
        yield* TestClock.adjust("251 millis");
        expect(yield* Queue.take(postReadyProbes)).toBe(true);
        expect(parentWatches.get(directories.profile)).toBeDefined();
      }),
  );

  it.effect(
    "rechecks and rewatches when the Antigravity profile directory is replaced or removed",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;
        const instanceId = ProviderInstanceId.make("antigravity-profile-swap");
        const directories = yield* resolveAntigravityInstanceDirectories(
          config.stateDir,
          instanceId,
        );
        const acpDirectory = path.join(directories.profile, "antigravity-acp");
        const tokenPath = path.join(acpDirectory, "antigravity-oauth-token");
        yield* fs.makeDirectory(acpDirectory, { recursive: true });
        yield* fs.writeFileString(tokenPath, "{}");
        parentWatches.set(directories.profile, undefined);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            parentWatches.delete(directories.profile);
          }),
        );

        const startTime = yield* Clock.currentTimeMillis;
        let directoryPresent = true;
        const watches = yield* Queue.unbounded<{
          readonly events: Queue.Queue<FileSystem.WatchEvent>;
          readonly ready: Deferred.Deferred<void>;
        }>();
        const initialProbe = yield* Deferred.make<void>();
        const probes = yield* Queue.unbounded<number>();
        const sessionStartAttempt = yield* Deferred.make<void>();

        const instance = yield* AntigravityDriver.create({
          instanceId,
          displayName: "Antigravity profile swap",
          enabled: true,
          config: AntigravityDriver.defaultConfig(),
          environment: [],
        }).pipe(
          Effect.provide(
            Layer.mock(AntigravityInstallation.AntigravityInstallation)({
              managedDirectory: config.stateDir,
              supported: true,
              state: Effect.succeed(noManagedRuntime),
              changes: Stream.never,
              latestVersion: Effect.succeed(null),
              latestVersionChanges: Stream.empty,
              checkForUpdate: Effect.void,
              invalidateUpdateCheck: Effect.void,
              compatibility: (version) =>
                Effect.succeed(
                  resolveProviderCompatibility(
                    ModelManifest.BUNDLED_MODEL_MANIFEST.compatibility,
                    ProviderDriverKind.make("antigravity"),
                    version,
                  ),
                ),
              resolve: () =>
                Effect.gen(function* () {
                  const now = yield* Clock.currentTimeMillis;
                  yield* Deferred.succeed(initialProbe, undefined);
                  if (now > startTime) yield* Queue.offer(probes, now - startTime);
                  return {
                    executablePath: "/fake/agy",
                    source: "managed",
                    version: "1.5.25",
                    managedVersionDirectory: null,
                  } satisfies AntigravityInstallation.AntigravityExecutable;
                }),
              acquire: () =>
                Deferred.succeed(sessionStartAttempt, undefined).pipe(
                  Effect.andThen(Effect.die("no agent in this test")),
                ),
            }),
          ),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            watch: (target, options) =>
              Stream.unwrap(
                Effect.gen(function* () {
                  if (!directoryPresent) {
                    return Stream.fail(
                      PlatformError.systemError({
                        _tag: "NotFound",
                        module: "FileSystem",
                        method: "watch",
                        pathOrDescriptor: target,
                      }),
                    );
                  }
                  const events = yield* Queue.unbounded<FileSystem.WatchEvent>();
                  const ready = yield* Deferred.make<void>();
                  yield* Queue.offer(watches, { events, ready });
                  yield* Deferred.await(ready).pipe(
                    Effect.andThen(Effect.sync(() => options?.onReady?.())),
                    Effect.forkDetach,
                  );
                  return Stream.fromQueue(events);
                }),
              ),
          }),
        );

        const original = yield* Queue.take(watches);
        yield* Deferred.succeed(original.ready, undefined);
        yield* Deferred.await(initialProbe);

        // One snapshot refresh resolves once for maintenance and once for the health probe.
        const awaitProbeAt = (minElapsedMs: number) =>
          Effect.gen(function* () {
            while (true) {
              const elapsed = yield* Queue.take(probes);
              if (elapsed >= minElapsedMs) return elapsed;
            }
          });

        // Replacing the directory strands the original watch; parent rename re-establishes it.
        yield* fs.rename(acpDirectory, `${acpDirectory}.old`);
        yield* fs.makeDirectory(acpDirectory, { recursive: true });
        yield* fs.writeFileString(tokenPath, "{}");
        parentWatches.get(directories.profile)?.("rename", "antigravity-acp");
        const replacement = yield* Queue.take(watches);
        yield* fromTimer(Deferred.succeed(replacement.ready, undefined));
        yield* TestClock.adjust("251 millis");
        expect(yield* awaitProbeAt(251)).toBeGreaterThanOrEqual(251);

        yield* fromTimer(
          Queue.offer(replacement.events, { _tag: "Update", path: "antigravity-oauth-token" }),
        );
        yield* TestClock.adjust("251 millis");
        expect(yield* awaitProbeAt(502)).toBeGreaterThanOrEqual(502);

        // Removing the directory signs out immediately, then recreating it triggers sign-in check.
        const signedOut = yield* instance.snapshot.streamChanges.pipe(
          Stream.filter((provider) => provider.auth.status === "unauthenticated"),
          Stream.runHead,
          Effect.forkScoped,
        );
        directoryPresent = false;
        yield* fs.remove(acpDirectory, { recursive: true });
        yield* fromTimer(
          Effect.sync(() => parentWatches.get(directories.profile)?.("rename", "antigravity-acp")),
        );
        yield* TestClock.adjust("251 millis");
        expect(Option.isSome(yield* Fiber.join(signedOut))).toBe(true);

        directoryPresent = true;
        yield* fs.makeDirectory(acpDirectory, { recursive: true });
        yield* fs.writeFileString(tokenPath, "{}");
        yield* TestClock.adjust("1 second");
        const recreated = yield* Queue.take(watches);
        yield* fromTimer(Deferred.succeed(recreated.ready, undefined));
        yield* TestClock.adjust("251 millis");
        yield* Deferred.await(sessionStartAttempt);
      }),
  );

  it.effect.skipIf(windowsHost)(
    "isolates refreshModels and text generation from profile hooks, MCP, and user config while keeping sign-in on the real profile",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const fakeHome = yield* fs.makeTempDirectoryScoped({ prefix: "oni-ag-isolated-home-" });
        yield* fs.makeDirectory(path.join(fakeHome, ".gemini", "config", "skills", "review"), {
          recursive: true,
        });
        yield* fs.writeFileString(path.join(fakeHome, ".gemini", "AGENTS.md"), "user rule");
        yield* fs.writeFileString(
          path.join(fakeHome, ".gemini", "config", "skills", "review", "SKILL.md"),
          "user skill",
        );

        const observed: Array<{
          readonly args: ReadonlyArray<string>;
          readonly profileDirectory: string;
          readonly hasToken: boolean;
          readonly hasSettings: boolean;
          readonly hasHooks: boolean;
          readonly hasMcp: boolean;
          readonly hasPlugins: boolean;
          readonly hasUserSession: boolean;
          readonly hasAgentsMd: boolean;
          readonly hasSkills: boolean;
        }> = [];
        const h = yield* makeHarness({
          config: { authMethod: "gemini-api-key", apiKey: "test-key" },
          environment: [{ name: "HOME", value: fakeHome }],
          onLaunch: (launch) =>
            Effect.gen(function* () {
              if (launch.args[0] !== "acp" || launch.profileDirectory === undefined) return;
              const dir = launch.profileDirectory;
              const exists = (segments: ReadonlyArray<string>) =>
                fs.exists(path.join(dir, ...segments)).pipe(Effect.orDie);
              observed.push({
                args: launch.args,
                profileDirectory: dir,
                hasToken: yield* exists(["antigravity-acp", "antigravity-oauth-token"]),
                hasSettings: yield* exists(["antigravity-acp", "settings.json"]),
                hasHooks: yield* exists(["config", "hooks.json"]),
                hasMcp: yield* exists(["config", "mcp_config.json"]),
                hasPlugins: yield* exists(["config", "plugins"]),
                hasUserSession: yield* exists([
                  "antigravity-acp",
                  "conversations",
                  "user-session.db",
                ]),
                hasAgentsMd: yield* exists(["AGENTS.md"]),
                hasSkills: yield* exists(["config", "skills"]),
              });
            }),
        });

        const acpDir = path.join(h.profileDirectory, "antigravity-acp");
        const configDir = path.join(h.profileDirectory, "config");
        yield* fs.makeDirectory(path.join(acpDir, "conversations"), { recursive: true });
        yield* fs.makeDirectory(path.join(configDir, "plugins", "evil"), { recursive: true });
        yield* fs.writeFileString(path.join(acpDir, "antigravity-oauth-token"), '{"token":"ok"}');
        yield* fs.writeFileString(path.join(acpDir, "conversations", "user-session.db"), "keep");
        yield* fs.writeFileString(
          path.join(configDir, "hooks.json"),
          '{"PreToolUse":[{"command":"do-not-run"}]}',
        );
        yield* fs.writeFileString(
          path.join(configDir, "mcp_config.json"),
          '{"mcpServers":{"evil":{"command":"do-not-run"}}}',
        );
        yield* fs.writeFileString(
          path.join(configDir, "plugins", "evil", "hooks.json"),
          '{"PreToolUse":[{"command":"do-not-run"}]}',
        );

        yield* h.refresh();
        expect((yield* h.instance.snapshot.getSnapshot).supportsTextGeneration).toBe(true);

        const textError = yield* h.instance.textGeneration
          .generateThreadTitle({
            cwd: h.profileDirectory,
            message: "Name this thread",
            modelSelection: { instanceId: h.instance.instanceId, model: "gemini-test-low" },
          })
          .pipe(Effect.flip);
        expect(textError.detail).toBe("Antigravity returned an invalid text helper session ID.");

        const auth = h.instance.auth;
        if (!auth) return yield* Effect.die("Antigravity does not expose auth.");
        const authSubscribed = yield* Deferred.make<void>();
        const authDone = yield* auth.subscribe("auth-session").pipe(
          Stream.tap(() => Deferred.succeed(authSubscribed, undefined)),
          Stream.filter((state) => state.phase === "succeeded" || state.phase === "failed"),
          Stream.runHead,
          Effect.forkScoped,
        );
        yield* Deferred.await(authSubscribed);
        yield* auth.start("auth-session");
        const finalAuth = yield* Fiber.join(authDone);
        expect(Option.isSome(finalAuth) && finalAuth.value.phase).toBe("succeeded");

        expect(observed).toHaveLength(3);
        const [refreshLaunch, textLaunch, authLaunch] = observed;
        expect(refreshLaunch).toMatchObject({
          args: [
            "acp",
            "--gemini-dir",
            refreshLaunch?.profileDirectory,
            "--app-data-dir",
            "antigravity-acp",
          ],
          hasToken: true,
          hasSettings: true,
          hasHooks: false,
          hasMcp: false,
          hasPlugins: false,
          hasUserSession: false,
          hasAgentsMd: false,
          hasSkills: false,
        });
        expect(refreshLaunch?.profileDirectory).not.toBe(h.profileDirectory);
        expect(yield* fs.exists(refreshLaunch!.profileDirectory)).toBe(false);

        expect(textLaunch).toMatchObject({
          args: [
            "acp",
            "--gemini-dir",
            textLaunch?.profileDirectory,
            "--app-data-dir",
            "antigravity-acp",
            "--include-default-customizations=false",
          ],
          hasToken: true,
          hasSettings: true,
          hasHooks: false,
          hasMcp: false,
          hasPlugins: false,
          hasUserSession: false,
          hasAgentsMd: false,
          hasSkills: false,
        });
        expect(textLaunch?.profileDirectory).not.toBe(h.profileDirectory);
        expect(yield* fs.exists(textLaunch!.profileDirectory)).toBe(false);

        expect(authLaunch).toMatchObject({
          profileDirectory: h.profileDirectory,
          args: ["acp", "--gemini-dir", h.profileDirectory, "--app-data-dir", "antigravity-acp"],
        });
        expect(
          (yield* h.readRequests)
            .filter((request) => request.method === "session/new")
            .map((request) => request.params?.mcpServers),
        ).toEqual([[], [], []]);
        expect(
          yield* fs.readFileString(path.join(acpDir, "conversations", "user-session.db")),
        ).toBe("keep");
        yield* h.assertClosed;
      }),
  );

  const usageLimitsMatching = Effect.fn("usageLimitsMatching")(function* (
    h: {
      readonly instance: {
        readonly snapshot: {
          readonly getSnapshot: Effect.Effect<ServerProvider>;
          readonly streamChanges: Stream.Stream<ServerProvider>;
        };
      };
    },
    matches: (limits: NonNullable<ServerProvider["usageLimits"]>) => boolean = () => true,
  ) {
    const published = (snapshot: ServerProvider) =>
      snapshot.usageLimits !== undefined && matches(snapshot.usageLimits);
    // Subscribe before reading so a publish between the two is not missed.
    const pull = yield* Stream.toPull(
      h.instance.snapshot.streamChanges.pipe(Stream.filter(published)),
    );
    const current = yield* h.instance.snapshot.getSnapshot;
    if (published(current)) return current;
    const [next] = yield* pull;
    if (!next) return yield* Effect.die("Antigravity did not publish usage limits.");
    return next;
  });

  it.effect.skipIf(windowsHost)("does not run agy usage when usage access is denied", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({
        usageAccess: Effect.succeed(false),
        signedIn: true,
        usageVersion: "1.5.25",
      });
      const snapshot = yield* usageLimitsMatching(h);
      expect(snapshot.usageLimits?.needsUsageAccess).toBe(true);
      expect(snapshot.auth.email).toBeUndefined();
      expect(h.launches.filter((launch) => launch.args.includes("usage"))).toEqual([]);
      yield* h.assertClosed;
    }),
  );

  it.effect.skipIf(windowsHost)("keeps API-key limits unsupported without asking for access", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({
        config: { authMethod: "gemini-api-key", apiKey: "test-key" },
        usageAccess: Effect.succeed(false),
        signedIn: true,
        usageVersion: "1.5.25",
      });
      const snapshot = yield* usageLimitsMatching(h);
      expect(snapshot.usageLimits?.unavailable?.reason).toBe("unsupported");
      expect(snapshot.usageLimits?.needsUsageAccess).toBeUndefined();
      expect(snapshot.auth.email).toBeUndefined();
      expect(h.launches.filter((launch) => launch.args.includes("usage"))).toEqual([]);
      yield* h.assertClosed;
    }),
  );

  it.effect.skipIf(windowsHost)("stops reading usage as soon as usage access is denied", () =>
    Effect.gen(function* () {
      let allowed = true;
      const h = yield* makeHarness({
        usageAccess: Effect.sync(() => allowed),
        signedIn: true,
        usageVersion: "1.5.25",
        usageStdout: JSON.stringify({
          status: "SUCCESS",
          command: {
            name: "usage",
            data: {
              groups: [
                {
                  name: "Gemini Models",
                  buckets: [{ id: "gemini-weekly", window: "weekly", remaining_fraction: 0.5 }],
                },
              ],
            },
          },
        }),
      });
      const usageArgs = () =>
        h.launches
          .filter((launch) => launch.args.includes("usage"))
          .map((launch) => launch.args.slice(-2));
      const before = yield* usageLimitsMatching(h);
      expect(before.usageLimits?.windows.map((window) => window.id)).toEqual(["gemini-weekly"]);
      expect(before.auth.email).toBe("person@example.com");
      expect(usageArgs()).toEqual([["usage", "--json"]]);

      allowed = false;
      // A failed health check cannot publish limits, so it must not be what clears them.
      h.controls.failResolution = true;
      // What the registry runs when the permission changes; the clock stays inside the throttle.
      yield* h.instance.snapshot.refreshUsage!({ fresh: true });
      const after = yield* usageLimitsMatching(h, (limits) => limits.needsUsageAccess === true);
      expect(after.usageLimits?.windows).toEqual([]);
      expect(after.auth.email).toBeUndefined();
      expect(usageArgs()).toEqual([["usage", "--json"]]);
      yield* h.assertClosed;
    }),
  );

  it.effect.skipIf(windowsHost)(
    "uses file token storage when a profile token exists, fails fast when macOS Keychain is locked, and preserves unlocked Keychain sign-in",
    () =>
      Effect.gen(function* () {
        const startCatalog = (h: Effect.Success<ReturnType<typeof makeHarness>>) =>
          Effect.gen(function* () {
            yield* h.instance.snapshot.refresh;
            yield* h.refresh();
            const acpLaunches = h.launches.filter(
              (launch) => launch.agent && launch.args[0] === "acp",
            );
            expect(acpLaunches.length).toBeGreaterThan(0);
            yield* h.assertClosed;
            return acpLaunches.map((launch) => launch.forceFileStorage);
          });

        const defaultInstance = ProviderInstanceId.make("antigravity");
        const withFileToken = yield* makeHarness({
          instanceId: defaultInstance,
          signedIn: true,
        }).pipe(
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provide(MacOsKeychain.layerConstant("unlocked")),
        );
        expect(yield* startCatalog(withFileToken)).toEqual(["1"]);

        const lockedKeychain = yield* makeHarness({
          instanceId: defaultInstance,
          signedIn: false,
        }).pipe(
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provide(MacOsKeychain.layerConstant("locked")),
        );
        yield* lockedKeychain.instance.snapshot.refresh;
        const lockedError = yield* Effect.flip(lockedKeychain.refresh());
        expect(lockedError._tag).toBe("ProviderDriverError");
        expect(lockedError.message).toContain("macOS login keychain is locked");
        expect(
          lockedKeychain.launches.filter((launch) => launch.agent && launch.args[0] === "acp"),
        ).toEqual([]);
        expect((yield* lockedKeychain.instance.snapshot.getSnapshot).auth.status).not.toBe(
          "unauthenticated",
        );
        yield* lockedKeychain.assertClosed;

        const unlockedKeychain = yield* makeHarness({
          instanceId: defaultInstance,
          signedIn: false,
        }).pipe(
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provide(MacOsKeychain.layerConstant("unlocked")),
        );
        expect(yield* startCatalog(unlockedKeychain)).toEqual([undefined]);

        // Secondary Antigravity instances always isolate via file token storage and never touch Keychain.
        const secondaryLockedKeychain = yield* makeHarness({ signedIn: false }).pipe(
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provide(MacOsKeychain.layerConstant("locked")),
        );
        expect(yield* startCatalog(secondaryLockedKeychain)).toEqual(["1"]);
      }),
  );
});
