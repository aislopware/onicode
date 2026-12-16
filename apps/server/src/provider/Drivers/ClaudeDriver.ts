import {
  ClaudeSettings,
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  type ServerProvider,
} from "@onicode/contracts";
import * as Cache from "effect/Cache";
import type * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import { makeUnavailableUsageLimits } from "@onicode/provider-core/server/usageLimits";

import { makeClaudeTextGeneration } from "../../textGeneration/ClaudeTextGeneration.ts";
import * as ProviderLatestVersions from "@onicode/provider-core/server/ProviderLatestVersions";
import * as ProviderHost from "@onicode/provider-core/server/ProviderHost";
import * as ServerConfig from "../../config.ts";
import { expandHomePath } from "@onicode/provider-core/server/pathExpansion";
import * as ProviderEventLoggers from "@onicode/provider-core/server/ProviderEventLoggers";
import { makeLazyProviderAdapter } from "@onicode/provider-core/server/lazyAdapter";
import { turnScopedSelectionTransition } from "@onicode/provider-core/server/selectionTransition";
import {
  ClaudeAgentSdkQueryRunnerError,
  ClaudeProviderCapabilities,
  claudeViewedIdlePolicy,
  type ClaudeAdapterDriverEnv,
} from "../../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import { ProviderDriverError } from "../Errors.ts";
import { claudeUsageReader } from "./claudeUsage.ts";
import { makeClaudeScopedLimitNames, recordClaudeUsageResponse } from "../claudeUsageLimits.ts";
import {
  checkClaudeProviderStatus,
  makePendingClaudeProvider,
  probeClaudeCapabilities,
  probeClaudeWorkspaceSnapshot,
  type ClaudeCapabilitiesProbe,
} from "../ClaudeProvider.ts";
import { makeManagedServerProvider } from "@onicode/provider-core/server/managedProvider";
import * as ModelCatalog from "@onicode/provider-core/server/ModelCatalog";
import {
  isClaudeFastModeBlocked,
  resolveClaudeModelCatalog,
  withoutClaudeCatalogFastMode,
  scopeClaudeUpgradeMessageToChannel,
} from "../ClaudeModelCatalog.ts";
import {
  makeClaudeCodeModelRoutes,
  resolveClaudeModelSettingsKey,
} from "../ClaudeCodeModelRoutes.ts";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@onicode/provider-core/server/driver";
import { withInstanceIdentity } from "@onicode/provider-core/server/instanceIdentity";
import { enrichProviderSnapshotWithVersionAdvisory } from "@onicode/provider-core/server/maintenanceResolver";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@onicode/provider-core/server/snapshotSettings";
import {
  makeClaudeCapabilitiesCacheKey,
  makeClaudeContinuationGroupKey,
  makeClaudeCredentialKey,
  makeClaudeEnvironment,
  mergeClaudeProcessEnvironment,
  resolveClaudeHomePath,
} from "./ClaudeHome.ts";
import {
  buildServerProviderManagedPool,
  detectManagedClaudeBinary,
  hasManagedPoolLaunchArg,
  MANAGED_STATUS_CACHE_FILENAME,
  managedFleetUsageToServerLimits,
  managedPoolSlug,
  managedZoneConfigDir,
  readClaudeManagedStatus,
} from "./ClaudeManaged.ts";
import { makeClaudeAuth } from "../ClaudeAuth.ts";
import * as HostProcess from "@onicode/shared/HostProcess";
import { makeClaudeMaintenanceResolution } from "./ClaudeMaintenance.ts";
const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);

const DRIVER_KIND = ProviderDriverKind.make("claudeAgent");
const CAPABILITIES_PROBE_TTL = Duration.minutes(5);

const withoutUsage = (capabilities: ClaudeCapabilitiesProbe): ClaudeCapabilitiesProbe => {
  const result = { ...capabilities };
  delete result.usage;
  return result;
};

export type ClaudeDriverEnv =
  | ClaudeAdapterDriverEnv
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions
  | ModelCatalog.ModelCatalog
  | Path.Path
  | ProviderEventLoggers.ProviderEventLoggers
  | ServerConfig.ServerConfig;

export const ClaudeDriver: ProviderDriver<
  ClaudeSettings,
  ClaudeDriverEnv,
  Path.Path | FileSystem.FileSystem
> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Claude",
    supportsMultipleInstances: true,
  },
  configSchema: ClaudeSettings,
  defaultConfig: (): ClaudeSettings => decodeClaudeSettings({}),
  usage: claudeUsageReader,
  create: Effect.fn("ClaudeDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const host = yield* ProviderHost.ProviderHost;
    // The server cwd is $HOME in packaged desktop builds, and `claude`
    // wrappers that scope themselves to their cwd refuse to run there.
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const catalogService = yield* ModelCatalog.ModelCatalog;
    const modelCatalog = catalogService
      .current(DRIVER_KIND)
      .pipe(Effect.map(resolveClaudeModelCatalog));
    const hostEnvironment = yield* HostProcess.Environment;
    const processEnv = yield* mergeClaudeProcessEnvironment(
      { ...config, enabled },
      environment,
      hostEnvironment,
    );
    const fallbackContinuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER_KIND,
      instanceId,
    });
    const homeDirectory = yield* HostProcess.HomeDirectory;
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, homeDirectory),
    } satisfies ClaudeSettings;
    const { isManaged } = yield* detectManagedClaudeBinary(effectiveConfig.binaryPath, processEnv);
    const managedStatusCachePath = path.join(
      host.paths.providerStatusCacheDir,
      MANAGED_STATUS_CACHE_FILENAME,
    );
    const managedStatus =
      isManaged && enabled
        ? yield* readClaudeManagedStatus(effectiveConfig.binaryPath, processEnv, {
            cacheFilePath: managedStatusCachePath,
          }).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
          )
        : undefined;
    const configuredPool = environment
      ?.findLast((variable) => variable.name.toUpperCase() === "SCC_POOL")
      ?.value.trim();
    const isDefaultClaudeInstance = instanceId === defaultInstanceIdForDriver(DRIVER_KIND);
    const defaultPoolFromStatus = managedStatus?.pools?.find((pool) => pool.isDefault)?.name;
    const managedPoolConfigError = !isManaged
      ? undefined
      : hasManagedPoolLaunchArg(effectiveConfig.launchArgs)
        ? "Remove --pool from Launch arguments; configure SCC_POOL in Environment variables so pool isolation stays enforced."
        : !isDefaultClaudeInstance && !configuredPool
          ? "Managed Claude pool (SCC_POOL) is missing or awaiting sync approval."
          : undefined;
    // Hard-block misconfigured enabled managed instances at creation so turns, queued runs,
    // schedules, and text generation can never bypass pool isolation.
    if (enabled && managedPoolConfigError !== undefined) {
      return yield* new ProviderDriverError({
        driver: DRIVER_KIND,
        instanceId,
        detail: managedPoolConfigError,
      });
    }
    const effectivePool = isManaged
      ? configuredPool || (isDefaultClaudeInstance ? defaultPoolFromStatus : undefined)
      : undefined;
    const managedPoolInfo =
      isManaged && effectivePool
        ? managedStatus?.pools?.find(
            (pool) => pool.name.toLowerCase() === effectivePool.toLowerCase(),
          )
        : undefined;
    let managedZone: string | undefined = managedPoolInfo?.egressZone?.trim() || undefined;
    if (isManaged && managedZone === undefined && effectivePool !== undefined) {
      const slug = managedPoolSlug(effectivePool);
      const diskZoneDir = slug ? managedZoneConfigDir(homeDirectory, slug, path) : undefined;
      if (
        diskZoneDir &&
        (yield* fileSystem.exists(diskZoneDir).pipe(Effect.orElseSucceed(() => false)))
      ) {
        managedZone = slug;
      }
    }
    const regionalTranscriptHome =
      isManaged && managedZone !== undefined && managedZone !== "default"
        ? managedZoneConfigDir(homeDirectory, managedZone, path)
        : undefined;
    const transcriptHome = isManaged
      ? (regionalTranscriptHome ?? path.resolve(homeDirectory, ".claude"))
      : yield* resolveClaudeHomePath(effectiveConfig, processEnv);
    const spawnProcessEnv: NodeJS.ProcessEnv = isManaged
      ? {
          ...processEnv,
          CLAUDE_CONFIG_DIR: undefined,
          ...(effectivePool ? { SCC_POOL: effectivePool } : {}),
        }
      : processEnv;
    // Managed launchers own CLAUDE_CONFIG_DIR via SCC_PINNED_ENV; clear homePath for spawns.
    const spawnConfig: ClaudeSettings = isManaged
      ? { ...effectiveConfig, homePath: "" }
      : effectiveConfig;
    const resolveMaintenance = yield* makeClaudeMaintenanceResolution({
      binaryPath: spawnConfig.binaryPath,
      env: spawnProcessEnv,
      npmCacheDir: path.join(host.paths.providerStatusCacheDir, "npm"),
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
    // When managed status (live and persisted cache) is completely unavailable on an offline
    // first boot, treat the continuation key as unknown so threads neither compare nor flip
    // between `local` and the real server URL once online.
    const managedServerUrl = managedStatus?.serverUrl?.trim();
    const continuationGroupKey = isManaged
      ? managedServerUrl
        ? yield* makeClaudeContinuationGroupKey(spawnConfig, spawnProcessEnv, {
            managed: {
              serverUrl: managedServerUrl,
              pool: effectivePool,
              egressZone: managedZone,
              transcriptHome,
            },
          })
        : undefined
      : yield* makeClaudeContinuationGroupKey(spawnConfig, spawnProcessEnv);
    const credentialKey = isManaged
      ? undefined
      : yield* makeClaudeCredentialKey(effectiveConfig, processEnv);
    const configDir = transcriptHome;
    const managedPoolMeta =
      isManaged && effectivePool
        ? buildServerProviderManagedPool({
            status: managedStatus,
            poolName: effectivePool,
            poolInfo: managedPoolInfo,
            egressZone: managedZone,
          })
        : undefined;
    const stampInstanceIdentity = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey,
    });
    // The vendor install script puts `claude` where the default binary path finds it.
    const canInstall = ["", "claude"].includes(config.binaryPath.trim());
    const stampIdentity = (provider: Parameters<typeof stampInstanceIdentity>[0]) => ({
      ...stampInstanceIdentity(provider),
      setup: { canAuthenticate: !isManaged, canInstall: !isManaged && canInstall },
      ...(managedPoolMeta === undefined ? {} : { managedPool: managedPoolMeta }),
    });

    const scopedLimitNames = yield* makeClaudeScopedLimitNames;
    // Turns and text generation leave out the fast mode setting the last probe saw blocked.
    const fastModeBlocked = yield* Ref.make(false);
    const turnModelCatalog = Effect.all([modelCatalog, Ref.get(fastModeBlocked)]).pipe(
      Effect.map(([catalog, blocked]) =>
        blocked ? withoutClaudeCatalogFastMode(catalog) : catalog,
      ),
    );
    // The SDK's user source is the host's home, not a custom one; same rule as the adapter.
    const customHome =
      !isManaged &&
      (effectiveConfig.homePath.trim().length > 0 ||
        spawnProcessEnv.CLAUDE_CONFIG_DIR !== hostEnvironment.CLAUDE_CONFIG_DIR);
    // Only a successful probe records routes, so a failed one never sends turns back to slugs
    // the backend rejects.
    const modelRoutes = yield* makeClaudeCodeModelRoutes(
      (cwd) =>
        resolveClaudeModelSettingsKey(
          customHome ? ["project", "local"] : ["user", "project", "local"],
          cwd,
        ).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        ),
      stateDir,
    );
    // Retain reports until the registry subscribes; end its listener on teardown.
    const workspaceRescans = yield* Queue.unbounded<string, Cause.Done>();
    yield* Effect.addFinalizer(() => Queue.end(workspaceRescans));
    const usesApiCredentials = Effect.suspend(() => readCurrentSnapshot).pipe(
      Effect.map((current) => current?.auth.type === "apiKey"),
    );
    const orchestrationAdapter = yield* makeLazyProviderAdapter({
      instanceId,
      driver: DRIVER_KIND,
      hasNeedsOwnTurn: true,
      viewedIdlePolicy: claudeViewedIdlePolicy,
      getCapabilities: () => Effect.succeed(ClaudeProviderCapabilities),
      planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
      loadModule: () => import("../../orchestration-v2/Adapters/ClaudeAdapter.ts"),
      create: ({ createClaudeAdapter }) =>
        createClaudeAdapter(
          {
            instanceId,
            displayName,
            accentColor,
            environment,
            enabled,
            config: isManaged ? { ...config, homePath: "" } : config,
          },
          {
            scopedLimitNames,
            onUsageLimits: (update) => snapshot.applyUsageLimits(update),
            onSessionInit: (cwd) => Queue.offer(workspaceRescans, cwd).pipe(Effect.asVoid),
            modelCatalog: turnModelCatalog,
            routeModelCatalog: modelRoutes.route,
            cliVersion: Effect.suspend(() => readCurrentSnapshot).pipe(
              Effect.map((current) => current?.version),
            ),
            usesApiCredentials,
            isManaged,
            managedPool: effectivePool,
            ...(regionalTranscriptHome === undefined
              ? {}
              : { transcriptHome: regionalTranscriptHome }),
          },
        ),
    });
    const textGeneration = yield* makeClaudeTextGeneration(
      spawnConfig,
      spawnProcessEnv,
      turnModelCatalog,
      modelRoutes.route,
      usesApiCredentials,
    );

    // Per-instance capabilities cache: keyed on binary + resolved HOME + pool so
    // account-specific probes never share auth metadata across instances.
    // A transient miss may reuse the last account once, but its usage windows keep their age.
    const lastGoodCapabilities = yield* Ref.make<ClaudeCapabilitiesProbe | undefined>(undefined);
    const capabilitiesProbeCache = yield* Cache.makeWith(
      () =>
        probeClaudeCapabilities(spawnConfig, spawnProcessEnv, stateDir).pipe(
          Effect.map((capabilities) => ({ _tag: "fresh" as const, capabilities })),
          Effect.tap(({ capabilities }) =>
            Effect.all([
              Ref.set(lastGoodCapabilities, capabilities),
              Ref.set(
                fastModeBlocked,
                isClaudeFastModeBlocked(capabilities.fastModeDisabledReason),
              ),
              modelRoutes.record(capabilities.models ?? []),
            ]),
          ),
          Effect.ensuring(modelRoutes.settle),
          // A transient miss shows the last account once, without its usage windows.
          Effect.catch((error) =>
            Ref.getAndSet(lastGoodCapabilities, undefined).pipe(
              Effect.flatMap((capabilities) =>
                capabilities === undefined
                  ? Effect.fail(error)
                  : Effect.succeed({
                      _tag: "fallback" as const,
                      capabilities: withoutUsage(capabilities),
                    }),
              ),
            ),
          ),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        ),
      {
        capacity: 1,
        timeToLive: (exit) =>
          // Only fresh usage earns the TTL; failures, fallbacks and usage-less probes retry.
          Exit.isSuccess(exit) &&
          exit.value._tag === "fresh" &&
          exit.value.capabilities.usage !== undefined
            ? CAPABILITIES_PROBE_TTL
            : Duration.zero,
      },
    );
    const capabilitiesCacheKey = yield* makeClaudeCapabilitiesCacheKey(
      spawnConfig,
      stateDir,
      spawnProcessEnv,
    );
    const resolveCapabilities = Cache.get(capabilitiesProbeCache, capabilitiesCacheKey).pipe(
      Effect.map((result) => result.capabilities),
    );

    const checkProvider = catalogService.refreshInBackground.pipe(
      Effect.andThen(
        modelCatalog.pipe(
          Effect.flatMap((catalog) =>
            managedPoolConfigError !== undefined
              ? makePendingClaudeProvider(spawnConfig, catalog).pipe(
                  Effect.map((pending) => ({
                    ...pending,
                    status: "error" as const,
                    availability: "unavailable" as const,
                    unavailableReason: managedPoolConfigError,
                    message: managedPoolConfigError,
                  })),
                )
              : checkClaudeProviderStatus(
                  spawnConfig,
                  () => resolveCapabilities,
                  spawnProcessEnv,
                  stateDir,
                  catalog,
                  scopedLimitNames,
                ),
          ),
          Effect.tap((provider) =>
            provider.auth.status === "unauthenticated"
              ? Cache.invalidateAll(capabilitiesProbeCache)
              : Effect.void,
          ),
          Effect.map(stampIdentity),
        ),
      ),
      // Disabled, failed version checks and interruption never reach the probe.
      Effect.ensuring(modelRoutes.settle),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

    let readCurrentSnapshot: Effect.Effect<ServerProvider | undefined> = Effect.undefined;
    const checkUsageLimits = Effect.gen(function* () {
      if (!effectiveConfig.enabled || managedPoolConfigError !== undefined) return undefined;
      const current = yield* readCurrentSnapshot;
      const checkedAt = DateTime.formatIso(yield* DateTime.now);
      if (isManaged && effectivePool) {
        const latestManagedStatus = yield* readClaudeManagedStatus(
          spawnConfig.binaryPath,
          spawnProcessEnv,
          { bypassCache: true, cacheFilePath: managedStatusCachePath },
        );
        const latestPool = latestManagedStatus?.pools?.find(
          (pool) => pool.name.toLowerCase() === effectivePool.toLowerCase(),
        );
        const fleetLimits = latestPool?.fleetUsage
          ? managedFleetUsageToServerLimits(latestPool.fleetUsage, checkedAt)
          : undefined;
        if (fleetLimits !== undefined) {
          return { usageLimits: fleetLimits };
        }
      }
      const probed = yield* probeClaudeCapabilities(
        spawnConfig,
        spawnProcessEnv,
        stateDir,
        "usageOnly",
      ).pipe(Effect.result);
      if (probed._tag === "Failure") {
        return makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" });
      }
      const capabilities = probed.success;
      const { email, workspaceId } = capabilities;
      const auth =
        email || workspaceId
          ? { ...(email ? { email } : {}), ...(workspaceId ? { workspaceId } : {}) }
          : undefined;
      const switchedAccount =
        (email !== undefined &&
          current?.auth.email !== undefined &&
          email.toLowerCase() !== current.auth.email.toLowerCase()) ||
        (workspaceId !== undefined &&
          current?.auth.workspaceId !== undefined &&
          workspaceId !== current.auth.workspaceId);
      if (switchedAccount) {
        yield* Ref.set(lastGoodCapabilities, undefined);
        yield* Cache.invalidateAll(capabilitiesProbeCache);
      }
      if (!capabilities.usage) {
        return {
          usageLimits: makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" }),
          ...(auth ? { auth } : {}),
        };
      }
      const usageLimits = yield* recordClaudeUsageResponse(scopedLimitNames, {
        response: capabilities.usage,
        checkedAt: capabilities.usageCheckedAt ?? checkedAt,
      });
      return { usageLimits, ...(auth ? { auth } : {}) };
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<ClaudeSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        modelCatalog.pipe(
          Effect.flatMap((catalog) => makePendingClaudeProvider(settings.provider, catalog)),
          Effect.map(stampIdentity),
        ),
      checkProvider,
      checkUsageLimits,
      invalidateUsageCache: Cache.invalidateAll(capabilitiesProbeCache),
      awaitEnrichmentOnRefresh: true,
      enrichSnapshot: ({ settings, snapshot, publishSnapshot }) =>
        resolveMaintenance().pipe(
          Effect.flatMap((maintenanceCapabilities) =>
            enrichProviderSnapshotWithVersionAdvisory(snapshot, maintenanceCapabilities, {
              enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
            }),
          ),
          Effect.zipWith(modelCatalog, (enrichedSnapshot, catalog) =>
            scopeClaudeUpgradeMessageToChannel(catalog, enrichedSnapshot),
          ),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
          Effect.flatMap((enrichedSnapshot) => publishSnapshot(enrichedSnapshot)),
        ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: `Failed to build Claude snapshot: ${cause.message ?? String(cause)}`,
            cause,
          }),
      ),
    );
    readCurrentSnapshot = snapshot.getSnapshot;

    const auth =
      isManaged || credentialKey === undefined
        ? undefined
        : yield* makeClaudeAuth({
            instanceId,
            credentialKey,
            binaryPath: effectiveConfig.binaryPath,
            environment: yield* makeClaudeEnvironment(effectiveConfig, processEnv),
            onChanged: Cache.invalidateAll(capabilitiesProbeCache).pipe(
              Effect.andThen(snapshot.refresh),
              Effect.ignore,
            ),
          });
    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity:
        continuationGroupKey === undefined
          ? {
              ...fallbackContinuationIdentity,
              continuationKeyUnknown: true,
            }
          : {
              ...fallbackContinuationIdentity,
              continuationKey: continuationGroupKey,
            },
      // macOS keys logins by the literal config directory, even across symlinks.
      ...((yield* HostProcess.Platform) === "darwin" && { usageLimitKey: configDir }),
      displayName,
      accentColor,
      enabled,
      snapshot,
      invalidateCaches: Cache.invalidateAll(capabilitiesProbeCache),
      workspaceRescans: Stream.fromQueue(workspaceRescans),
      // Unreadable settings report no limit; the thread's own notice covers a refused mode.
      runtimeModeLimitsForCwd: (cwd: string) =>
        Effect.tryPromise({
          try: () => import("../../orchestration-v2/Adapters/ClaudeModeAvailability.ts"),
          catch: (cause) =>
            new ClaudeAgentSdkQueryRunnerError({ cause, method: "resolveSettings" }),
        }).pipe(
          Effect.flatMap(({ resolveClaudeModeAvailability }) =>
            resolveClaudeModeAvailability({
              settings: spawnConfig,
              homePath: configDir,
              customHome,
              cwd,
              fileSystem,
              path,
            }),
          ),
          Effect.map((availability) =>
            availability.autoDisabledBy === undefined
              ? []
              : [{ mode: "auto" as const, reason: availability.autoDisabledBy }],
          ),
          Effect.orElseSucceed(() => []),
          Effect.provideService(HostProcess.HomeDirectory, homeDirectory),
        ),
      snapshotForCwd: (cwd: string) =>
        snapshot.getSnapshot.pipe(
          Effect.flatMap((machineSnapshot) =>
            probeClaudeWorkspaceSnapshot(spawnConfig, machineSnapshot, cwd, spawnProcessEnv),
          ),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        ),
      orchestrationAdapter,
      textGeneration,
      investigatesCheckout: true,
      ...(auth === undefined ? {} : { auth }),
    } satisfies ProviderInstance;
  }),
};
