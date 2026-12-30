import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
} from "@onicode/contracts/providerInstance";
import type { ServerProvider } from "@onicode/contracts/server";
import { ClaudeSettings } from "@onicode/contracts/settings";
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
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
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
  type ClaudeAdapterDriverEnv,
} from "../../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import { ProviderDriverError } from "../Errors.ts";
import { claudeUsageReader } from "./claudeUsage.ts";
import { makeClaudeScopedLimitNames, recordClaudeUsageResponse } from "../claudeUsageLimits.ts";
import * as ClaudeResetCredits from "../claudeResetCredits.ts";
import * as ResetCreditCoordinator from "../resetCreditCoordinator.ts";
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
  resolveClaudeModelCatalog,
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
  | ResetCreditCoordinator.ResetCreditCoordinator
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
    usageAccess = Effect.succeed(false),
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
    const resetCreditCoordinator = yield* ResetCreditCoordinator.ResetCreditCoordinator;
    const catalogService = yield* ModelCatalog.ModelCatalog;
    const modelCatalog = catalogService
      .current(DRIVER_KIND)
      .pipe(Effect.map(resolveClaudeModelCatalog));
    const processEnv = yield* mergeClaudeProcessEnvironment(
      { ...config, enabled },
      environment,
      process.env,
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
      binaryPath: effectiveConfig.binaryPath,
      env: processEnv,
      npmCacheDir: path.join(host.paths.providerStatusCacheDir, "npm"),
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
    // Without a known server (an offline first start) the instance's own key stands in.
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
        : fallbackContinuationIdentity.continuationKey
      : yield* makeClaudeContinuationGroupKey(spawnConfig, spawnProcessEnv);
    const configDir = transcriptHome;
    const accountConfigPath = yield* ClaudeResetCredits.claudeAccountConfigPath(
      regionalTranscriptHome !== undefined ||
        spawnConfig.homePath.trim() ||
        spawnProcessEnv.CLAUDE_CONFIG_DIR?.trim()
        ? configDir
        : undefined,
    );
    // The organization ID comes from Claude's sign-in file, which Onicode reads only with usage access.
    // A managed launcher signs in by itself.
    const readOrganizationId = usageAccess.pipe(
      Effect.flatMap((allowed) =>
        allowed && !isManaged
          ? ClaudeResetCredits.readClaudeOrganizationId(accountConfigPath)
          : Effect.undefined,
      ),
    );
    let managedPoolMeta =
      isManaged && effectivePool
        ? buildServerProviderManagedPool({
            status: managedStatus,
            poolName: effectivePool,
            poolInfo: managedPoolInfo,
            egressZone: managedZone,
          })
        : undefined;
    // `managed status` is the only usage source of a managed account: the SDK's answer and the
    // stream carry the gateway's older figures for fewer windows, dated as new.
    const readManagedUsage = Effect.fn("ClaudeDriver.readManagedUsage")(function* (options?: {
      readonly bypassCache: boolean;
    }) {
      const checkedAt = DateTime.formatIso(yield* DateTime.now);
      const status = yield* readClaudeManagedStatus(spawnConfig.binaryPath, spawnProcessEnv, {
        ...options,
        cacheFilePath: managedStatusCachePath,
      });
      const poolName = effectivePool ?? status?.pools?.find((pool) => pool.isDefault)?.name;
      const poolInfo = status?.pools?.find(
        (pool) => pool.name.toLowerCase() === poolName?.toLowerCase(),
      );
      if (poolName && poolInfo) {
        // The first status can fail and accounts join and leave, so identity and size follow it.
        const latest = buildServerProviderManagedPool({
          status,
          poolName,
          poolInfo,
          egressZone: poolInfo.egressZone.trim() || managedZone,
        });
        if (latest) managedPoolMeta = { ...managedPoolMeta, ...latest };
      }
      const usageLimits = poolInfo?.fleetUsage
        ? managedFleetUsageToServerLimits(poolInfo.fleetUsage, checkedAt)
        : undefined;
      if (status !== undefined && usageLimits === undefined) {
        yield* Effect.logWarning("Managed Claude status has no usage for this pool.", {
          instanceId,
        });
      }
      return usageLimits ?? makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" });
    });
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
    // The SDK's user source is the host's home, not a custom one; same rule as the adapter.
    const customHome =
      !isManaged &&
      (effectiveConfig.homePath.trim().length > 0 ||
        processEnv.CLAUDE_CONFIG_DIR !== (yield* HostProcess.Environment).CLAUDE_CONFIG_DIR);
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
    const orchestrationAdapter = yield* makeLazyProviderAdapter({
      instanceId,
      driver: DRIVER_KIND,
      hasNeedsOwnTurn: true,
      hasReadSteers: true,
      // A restart drops the state of stdio MCP servers, and can miss the prompt cache behind a
      // gateway. A running Claude follows external logins itself, so nothing invalidates it.
      viewedIdlePolicy: () => ({ timeoutMs: 8 * 60 * 1000, invalidated: Effect.never }),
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
            ...(isManaged
              ? { managed: { pool: effectivePool, transcriptHome: regionalTranscriptHome } }
              : {}),
            scopedLimitNames,
            onUsageLimits: (update) =>
              isManaged ? Effect.void : snapshot.applyUsageLimits(update),
            onSessionInit: (cwd) => Queue.offer(workspaceRescans, cwd).pipe(Effect.asVoid),
            modelCatalog,
            routeModelCatalog: modelRoutes.route,
          },
        ),
    });
    const textGeneration = yield* makeClaudeTextGeneration(
      spawnConfig,
      spawnProcessEnv,
      modelCatalog,
      modelRoutes.route,
    );

    // Per-instance capabilities cache: keyed on binary + resolved HOME + pool so
    // account-specific probes never share auth metadata across instances.
    // A transient miss may reuse the last account once, but its usage windows keep their age.
    const lastGoodCapabilities = yield* Ref.make<ClaudeCapabilitiesProbe | undefined>(undefined);
    const capabilitiesProbeCache = yield* Cache.makeWith(
      () =>
        probeClaudeCapabilities(
          spawnConfig,
          spawnProcessEnv,
          stateDir,
          isManaged ? "withoutUsage" : true,
        ).pipe(
          Effect.zipWith(readOrganizationId, (capabilities, workspaceId) => ({
            _tag: "fresh" as const,
            capabilities:
              workspaceId === undefined ? capabilities : { ...capabilities, workspaceId },
          })),
          Effect.tap(({ capabilities }) =>
            Ref.set(lastGoodCapabilities, capabilities).pipe(
              Effect.andThen(modelRoutes.record(capabilities.models ?? [])),
            ),
          ),
          Effect.ensuring(modelRoutes.settle),
          Effect.catch((error) =>
            Ref.getAndSet(lastGoodCapabilities, undefined).pipe(
              Effect.flatMap((capabilities) =>
                capabilities === undefined
                  ? Effect.fail(error)
                  : readOrganizationId.pipe(
                      Effect.flatMap((workspaceId) =>
                        workspaceId === capabilities.workspaceId
                          ? Effect.succeed({
                              _tag: "fallback" as const,
                              capabilities: withoutUsage(capabilities),
                            })
                          : Effect.fail(error),
                      ),
                    ),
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
          (isManaged || exit.value.capabilities.usage !== undefined)
            ? CAPABILITIES_PROBE_TTL
            : Duration.zero,
      },
    );
    const capabilitiesCacheKey = yield* makeClaudeCapabilitiesCacheKey(
      spawnConfig,
      stateDir,
      spawnProcessEnv,
    );
    // A probe holds the organization ID only if access was allowed, so a changed answer probes again.
    const resolveCapabilities = usageAccess.pipe(
      Effect.flatMap((allowed) =>
        Cache.get(capabilitiesProbeCache, `${capabilitiesCacheKey}\0${allowed}`),
      ),
      Effect.map((result) => result.capabilities),
    );

    const checkProvider = catalogService.refreshInBackground.pipe(
      Effect.andThen(
        modelCatalog.pipe(
          Effect.flatMap((catalog) =>
            checkClaudeProviderStatus(
              spawnConfig,
              () => resolveCapabilities,
              spawnProcessEnv,
              stateDir,
              catalog,
              scopedLimitNames,
              // Reset credits need Claude's sign-in token, which Onicode reads only with usage access.
              (version) =>
                usageAccess.pipe(
                  Effect.flatMap((allowed) =>
                    allowed && !isManaged
                      ? ClaudeResetCredits.readClaudeResetCredits(configDir, version)
                      : Effect.undefined,
                  ),
                  Effect.provideService(HttpClient.HttpClient, httpClient),
                  Effect.provideService(FileSystem.FileSystem, fileSystem),
                  Effect.provideService(Path.Path, path),
                ),
            ),
          ),
          Effect.tap((provider) =>
            provider.auth.status === "unauthenticated"
              ? Cache.invalidateAll(capabilitiesProbeCache)
              : Effect.void,
          ),
          Effect.filterOrElse(
            (provider) =>
              !isManaged ||
              !provider.enabled ||
              !provider.installed ||
              provider.auth.status === "unauthenticated",
            (provider) =>
              Effect.map(readManagedUsage(), (usageLimits) => ({ ...provider, usageLimits })),
          ),
          Effect.map(stampIdentity),
        ),
      ),
      // Disabled checks never reach the probe; failed version checks and interruption stop it early.
      Effect.ensuring(modelRoutes.settle),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

    let readCurrentSnapshot: Effect.Effect<ServerProvider | undefined> = Effect.undefined;
    const checkUsageLimits = Effect.gen(function* () {
      if (!effectiveConfig.enabled) return undefined;
      const current = yield* readCurrentSnapshot;
      const version = current?.version ?? undefined;
      const checkedAt = DateTime.formatIso(yield* DateTime.now);
      if (isManaged) return yield* readManagedUsage({ bypassCache: true });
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
      const usesSavedOAuth =
        Boolean(capabilities.subscriptionType) &&
        !capabilities.apiKeySource &&
        !processEnv.CLAUDE_CODE_OAUTH_TOKEN?.trim();
      const workspaceId = usesSavedOAuth ? yield* readOrganizationId : undefined;
      const auth =
        capabilities.email || workspaceId
          ? {
              ...(capabilities.email ? { email: capabilities.email } : {}),
              ...(workspaceId ? { workspaceId } : {}),
            }
          : undefined;
      const switchedAccount =
        (capabilities.email !== undefined &&
          current?.auth.email !== undefined &&
          capabilities.email.toLowerCase() !== current.auth.email.toLowerCase()) ||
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
      // Reset credits need Claude's sign-in token, which Onicode reads only with usage access.
      const resetCredits =
        usesSavedOAuth && !usageLimits.unavailable && version && (yield* usageAccess)
          ? yield* ClaudeResetCredits.readClaudeResetCredits(configDir, version)
          : undefined;
      return {
        usageLimits: resetCredits ? { ...usageLimits, resetCredits } : usageLimits,
        ...(auth ? { auth } : {}),
      };
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, httpClient),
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
      // Counted from creation, the first check would land before the startup usage reading expires.
      delayFirstInterval: true,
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

    // A managed launcher signs in by itself.
    const auth = isManaged
      ? undefined
      : yield* makeClaudeAuth({
          instanceId,
          credentialKey: yield* makeClaudeCredentialKey(effectiveConfig, processEnv),
          binaryPath: effectiveConfig.binaryPath,
          environment: yield* makeClaudeEnvironment(effectiveConfig, processEnv),
          onChanged: Cache.invalidateAll(capabilitiesProbeCache).pipe(
            Effect.andThen(snapshot.refresh),
            Effect.ignore,
          ),
        });

    // Same rules as Codex: serialised on the config directory that holds the
    // login, one request id kept until Claude answers (a cooldown or rate
    // limit is an answer), then a re-probe.
    const consumeResetCredit: NonNullable<ProviderInstance["consumeResetCredit"]> = Effect.fn(
      "ClaudeDriver.consumeResetCredit",
    )(
      function* (creditId) {
        const current = yield* snapshot.getSnapshot;
        const credits = current.usageLimits?.resetCredits;
        const grantId =
          creditId === undefined
            ? credits?.nextCreditId
            : credits?.options?.some((option) => option.creditId === creditId)
              ? creditId
              : undefined;
        if (!grantId || !current.version) return "noCredit" as const;
        const version = current.version;
        return yield* resetCreditCoordinator.redeem(
          configDir,
          (requestId) =>
            ClaudeResetCredits.consumeClaudeResetCredit({
              configDir,
              accountConfigPath,
              version,
              grantId,
              requestId,
            }),
          ClaudeResetCredits.isSettledClaudeResetCreditFailure,
        );
      },
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail:
              cause._tag === "ClaudeResetCreditError"
                ? cause.message
                : "Claude could not redeem the reset.",
            cause,
          }),
      ),
      Effect.tap((outcome) =>
        ResetCreditCoordinator.refreshAfterRedemption({
          outcome,
          getSnapshot: snapshot.getSnapshot,
          refresh: Cache.invalidateAll(capabilitiesProbeCache).pipe(
            Effect.andThen(snapshot.refresh),
          ),
        }).pipe(
          Effect.filterOrFail(
            (confirmed) => confirmed,
            () =>
              new ProviderDriverError({
                driver: DRIVER_KIND,
                instanceId,
                detail:
                  "The reset was applied, but Claude could not confirm the new limits. Refresh to check.",
              }),
          ),
        ),
      ),
    );

    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity: {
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
      consumeResetCredit,
      ...(auth === undefined ? {} : { auth }),
    } satisfies ProviderInstance;
  }),
};
