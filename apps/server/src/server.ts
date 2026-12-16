import * as ProviderEventLoggers from "@onicode/provider-core/server/ProviderEventLoggers";
import * as DatabaseMigrationProgress from "./persistence/DatabaseMigrationProgress.ts";
import * as AssetSigner from "./assets/AssetSigner.ts";
import * as WorkspacePreviewRevisions from "./assets/WorkspacePreviewRevisions.ts";
import * as DatabaseStorage from "./persistence/DatabaseStorage.ts";
import * as StorageCleanup from "./storageCleanup.ts";
import * as PullRequestSyncReactor from "./orchestration-v2/PullRequestSyncReactor.ts";
import * as PullRequestWatchReactor from "./orchestration-v2/PullRequestWatchReactor.ts";
import * as DelegatedTaskQuestionReactor from "./orchestration-v2/DelegatedTaskQuestionReactor.ts";
import * as MilestoneHub from "./milestones/MilestoneHub.ts";
import * as OrchestrationMilestones from "./milestones/OrchestrationMilestones.ts";
// Effect wraps this raw Node HTTP server after its startup and write-error guards attach.
// oxlint-disable effecttsgo/node-builtin-import
import * as NodeHttp from "node:http";
import type * as NodeStream from "node:stream";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  EnvironmentHttpApi,
  managedSyncMaxPluginBundleBytes,
  PROFILE_SYNC_MAX_PLUGIN_BUNDLE_BYTES,
  type PluginId,
  type PluginList,
  type RepositoryIdentity,
} from "@onicode/contracts";
import * as FeatureFlags from "@onicode/shared/FeatureFlags";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as MacOsKeychain from "@onicode/shared/macosKeychain";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpMiddleware, HttpRouter, HttpServer } from "effect/http";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as BackgroundPolicy from "./background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "./background/HostPowerMonitor.ts";
import * as KeepAwake from "./background/KeepAwake.ts";
import { saveUptime } from "./environment/alwaysOn.ts";
import * as ServerConfig from "./config.ts";
import * as ServerVersionPolicy from "./versionPolicy.ts";
import packageJson from "../package.json" with { type: "json" };
import { withRootRequestSpans, withUntracedRequests } from "./http.ts";
import * as ServerHttp from "./http.ts";
import {
  exemptLongUploadsFromRequestTimeout,
  guardHttpResponseWriteErrors,
  keepIdleConnections,
  rejectRequestsUntilServing,
} from "./httpResponseErrorGuard.ts";
import { pointServicePathAtRuntime, resolveLauncherPath } from "./service/pinnedRuntime.ts";
import { fixPath } from "./os-jank.ts";
import * as Ws from "./ws.ts";
import * as AgentScopeLive from "./process/agentScope.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as AsarSafeFileSystem from "./AsarSafeFileSystem.ts";
import * as ProcessLauncher from "./process/ProcessLauncher.ts";
import * as SpawnWorker from "./process/SpawnWorker.ts";
import * as NodePtyAdapter from "./terminal/NodePtyAdapter.ts";
import * as PullRequestHttp from "./pullRequest/http.ts";
import * as PreviewHttp from "./preview/http.ts";
import * as ThreadBrowser from "./preview/ThreadBrowser.ts";
import * as PushDevices from "./push/PushDevices.ts";
import * as PushGatewayClient from "./push/PushGatewayClient.ts";
import * as PushHttp from "./push/http.ts";
import * as PushNotifications from "./push/PushNotifications.ts";
import * as PushSigningKey from "./push/PushSigningKey.ts";
import * as SpeechCleanupTagger from "./speech/cleanup/CleanupTagger.ts";
import * as SpeechModelStore from "./speech/SpeechModelStore.ts";
import * as LocalSpeechSynthesis from "./speech/LocalSpeechSynthesis.ts";
import * as MathSpeech from "./speech/MathSpeech.ts";
import * as SpeechAligner from "./speech/SpeechAligner.ts";
import * as SpeechService from "./speech/SpeechService.ts";
import * as CloudSpeech from "./speech/CloudSpeech.ts";
import { speechHttpApiLayer } from "./speech/http.ts";
import * as OpenRouterSignIn from "./speech/OpenRouterSignIn.ts";
import { speechStreamRouteLayer } from "./speech/stream.ts";
import * as SpeechSynthesisStreams from "./speech/synthesisStreams.ts";
import * as PullRequestProviderRegistry from "./pullRequest/PullRequestProviderRegistry.ts";
import * as PullRequestService from "./pullRequest/PullRequestService.ts";
import * as IssueService from "./issue/IssueService.ts";
import * as IssueTrackerConnections from "./issue/IssueTrackerConnections.ts";
import * as IssueTrackerBindings from "./persistence/IssueTrackerBindings.ts";
import * as IssueTrackerRegistry from "./issue/IssueTrackerRegistry.ts";
import * as AgentInstructions from "./persistence/AgentInstructions.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as RepoBindings from "./persistence/RepoBindings.ts";
import * as ProfileCrypto from "./profileSync/ProfileCrypto.ts";
import { canonicalizeJson, sha256Hex } from "./profileSync/ProfileCrypto.ts";
import * as ProfileLedger from "./profileSync/ProfileLedger.ts";
import type { SyncedPluginPayload } from "./profileSync/ProfileProjector.ts";
import * as ProfileSyncService from "./profileSync/ProfileSyncService.ts";
import {
  isProfileSyncUpgradePath,
  PROFILE_SYNC_MAX_FRAME_BYTES,
} from "./profileSync/ProfileTransport.ts";
import * as PluginRepository from "./persistence/Plugins.ts";
import * as PluginService from "./plugins/PluginService.ts";
import * as PullRequestFilesViewed from "./persistence/PullRequestFilesViewed.ts";
import * as PullRequestReviewGuides from "./persistence/PullRequestReviewGuides.ts";
import * as PullRequestReviewGuideService from "./pullRequest/PullRequestReviewGuideService.ts";
import * as ServerLifecycleEvents from "./serverLifecycleEvents.ts";
import * as ModelManifest from "./provider/ModelManifest.ts";
import * as ResetCreditCoordinator from "./provider/resetCreditCoordinator.ts";
import * as EventNdjsonLogger from "./provider/EventNdjsonLogger.ts";
import * as ProviderLatestVersions from "@onicode/provider-core/server/ProviderLatestVersions";
import * as CodeModeGrants from "@onicode/provider-core/server/CodeModeGrants";
import * as McpProviderSessions from "@onicode/provider-core/server/McpProviderSessions";
import * as OpenCodeRuntime from "@onicode/provider-opencode/server/OpenCodeRuntime";
import * as OpenCodeServerLedger from "@onicode/provider-opencode/server/OpenCodeServerLedger";
import * as ProviderHostLive from "./provider/ProviderHostLive.ts";
import * as PoolHealthTracker from "./provider/PoolHealthTracker.ts";
import * as ProviderPoolResetSniper from "./provider/ProviderPoolResetSniper.ts";
import * as ProviderPoolRouter from "./provider/ProviderPoolRouter.ts";
import * as ProviderAutoUpdate from "./provider/ProviderAutoUpdate.ts";
import * as ProviderMaintenanceRunner from "./provider/providerMaintenanceRunner.ts";
import * as DocumentText from "./provider/DocumentText.ts";
import * as AcpRegistrySupport from "@onicode/provider-acp-registry/server/AcpRegistrySupport";
import * as CheckpointDiffQuery from "./checkpointing/CheckpointDiffQuery.ts";
import * as NativeChildWorkQuery from "./orchestration-v2/NativeChildWorkQuery.ts";
import * as CheckpointStore from "./checkpointing/CheckpointStore.ts";
import * as SourceControlBuiltInDrivers from "./sourceControl/builtInDrivers.ts";
import * as SourceControlSignIn from "./sourceControl/SourceControlSignIn.ts";
import { sourceControlDefinitions } from "./sourceControl/sourceControlDefinitions.ts";
import * as TextGeneration from "./textGeneration/TextGeneration.ts";
import * as ProviderInstanceRegistryHydration from "./provider/ProviderInstanceRegistryHydration.ts";
import * as ProjectSettingsOverrideSweep from "./provider/ProjectSettingsOverrideSweep.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import * as McpHttpServer from "./mcp/McpHttpServer.ts";
import * as PeerForwarding from "./peer/PeerForwarding.ts";
import * as RemoteDelegation from "./peer/RemoteDelegation.ts";
import * as PeerClientPairing from "./peer/PeerClientPairing.ts";
import * as PeerClientPairingHttp from "./peer/http.ts";
import * as PushActivityRelay from "./peer/PushActivityRelay.ts";
import * as PeerLinkRequests from "./peer/PeerLinkRequests.ts";
import * as HandoffGit from "./peer/handoff/HandoffGit.ts";
import * as HandoffImport from "./peer/handoff/HandoffImport.ts";
import * as ThreadHandoff from "./peer/handoff/ThreadHandoff.ts";
import * as PeerLinks from "./peer/PeerLinks.ts";
import * as TailnetAccess from "./tailnet/TailnetAccess.ts";
import * as PeerMcpClient from "./peer/PeerMcpClient.ts";
import * as PeerThreadRelay from "./peer/PeerThreadRelay.ts";
import * as McpBridgeReadiness from "./mcp/McpBridgeReadiness.ts";
import * as McpSessionRegistry from "./mcp/McpSessionRegistry.ts";
import * as BunBinary from "./codeMode/bunBinary.ts";
import * as CodeModeDirs from "./codeMode/CodeModeDirs.ts";
import * as CodeModeDocs from "./codeMode/CodeModeDocs.ts";
import * as CodeModeLayer from "./codeMode/codeModeLayer.ts";
import * as CodeModeThreadReactor from "./codeMode/CodeModeThreadReactor.ts";
import * as CodeModeStateStore from "./codeMode/CodeModeStateStore.ts";
import * as CodeModeWarmup from "./codeMode/CodeModeWarmup.ts";
import * as UpstreamMcpPolicyWatch from "./codeMode/upstream/UpstreamMcpPolicyWatch.ts";
import * as UpstreamMcpPool from "./codeMode/upstream/UpstreamMcpPool.ts";
import * as UpstreamMcpTypings from "./codeMode/upstream/UpstreamMcpTypings.ts";
import * as CodeModeLiveProgress from "./codeMode/CodeModeLiveProgress.ts";
import * as HubExecControl from "./codeMode/HubExecControl.ts";
import * as PullRequestPushTarget from "./mcp/toolkits/pullRequests/pushTarget.ts";
import * as McpClientOAuth from "./mcp/McpClientOAuth.ts";
import * as AgentMcpServers from "./mcp/AgentMcpServers.ts";
import * as RepositoryMcpServers from "./mcp/RepositoryMcpServers.ts";
import * as McpServerIcons from "./mcp/McpServerIcons.ts";
import * as McpSignInNotices from "./mcp/McpSignInNotices.ts";
import * as McpStartupFailureClearing from "./mcp/McpStartupFailureClearing.ts";
import * as PreviewAutomationBroker from "./mcp/PreviewAutomationBroker.ts";
import * as BrowserUseService from "./browserUse/BrowserUseService.ts";
import * as ObuWorkerSessions from "./browserUse/ObuWorkerSessions.ts";
import * as BrowserUseSessionReactor from "./browserUse/BrowserUseSessionReactor.ts";
import * as AgentDeviceClients from "./codeMode/ui/AgentDeviceClients.ts";
import * as AgentDeviceSdk from "./codeMode/ui/AgentDeviceSdk.ts";
import * as CuaSessions from "./codeMode/ui/CuaSessions.ts";
import * as ComputerDriver from "./computer/ComputerDriver.ts";
import * as ComputerService from "./computer/ComputerService.ts";
import * as DeviceService from "./device/DeviceService.ts";
import * as RemoteDesktop from "./remoteDesktop/RemoteDesktop.ts";
import * as DeviceHubProxy from "./device/DeviceHubProxy.ts";
import * as PreviewManager from "./preview/Manager.ts";
import * as PortScanner from "./preview/PortScanner.ts";
import * as PreviewTunnel from "./preview/PreviewTunnel.ts";
import * as ServerBrowser from "./preview/ServerBrowser.ts";
import * as PreviewAgentActivity from "./preview/PreviewAgentActivity.ts";
import * as DesktopBrowserChannel from "./preview/DesktopBrowserChannel.ts";
import * as ServerBrowserStream from "./preview/ServerBrowserStream.ts";
import * as PreviewBrowser from "./preview/PreviewBrowser.ts";
import * as PanelCdpHost from "./preview/PanelCdpHost.ts";
import * as ProcessRunner from "./processRunner.ts";
import * as GitManager from "./git/GitManager.ts";
import * as EnvironmentTheme from "./environmentTheme.ts";
import * as Keybindings from "./keybindings.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import * as ServerOwnership from "./serverOwnership.ts";
import * as ServerSettings from "./serverSettings.ts";
import * as ManagedLimits from "./policy/managedLimits.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import * as ProjectEnrichmentService from "./project/ProjectEnrichmentService.ts";
import * as MemoryProjects from "./memory/MemoryProjects.ts";
import * as MemoryServiceLive from "./memory/MemoryServiceLive.ts";
import * as MemoryStore from "./memory/MemoryStore.ts";
import * as NativeAppIconResolver from "./assets/NativeAppIconResolver.ts";
import * as AntigravityInstallation from "./provider/AntigravityInstallation.ts";
import * as ProviderInstallation from "./provider/providerInstallation.ts";
import * as VendorCliInstallation from "./provider/VendorCliInstallation.ts";
import * as CodexInstallation from "./provider/CodexInstallation.ts";
import * as ProviderInstallationGate from "./provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "./provider/ProviderInstanceRegistry.ts";
import * as ProviderAdapterRegistry from "./orchestration-v2/ProviderAdapterRegistry.ts";
import * as SkillDelivery from "./skills/SkillDelivery.ts";
import * as SkillFetcher from "./skills/SkillFetcher.ts";
import * as SkillStore from "./skills/SkillStore.ts";
import * as ProviderRegistry from "./provider/ProviderRegistry.ts";
import * as ProviderUsageLimitsIngestion from "./provider/ProviderUsageLimitsIngestion.ts";
import * as UsageLimitSources from "./usage/UsageLimitSources.ts";
import * as ProjectFaviconResolver from "./project/ProjectFaviconResolver.ts";
import * as OniProjectFileLoader from "./project/OniProjectFileLoader.ts";
import * as RepositoryIdentityResolver from "./project/RepositoryIdentityResolver.ts";
import * as DirectorySearch from "./workspace/DirectorySearch.ts";
import * as WorkspaceEntries from "./workspace/WorkspaceEntries.ts";
import * as WorkspaceFolders from "./workspace/WorkspaceFolders.ts";
import * as LayoutCommandApprovals from "./workspace/LayoutCommandApprovals.ts";
import * as LayoutCommandApprovalWrites from "./workspace/LayoutCommandApprovalWrites.ts";
import * as TaskFolders from "./workspace/TaskFolders.ts";
import * as TaskFolderStore from "./workspace/TaskFolderStore.ts";
import * as KnownWorkspaces from "./workspace/KnownWorkspaces.ts";
import * as WorkspaceFileSystem from "./workspace/WorkspaceFileSystem.ts";
import * as WorkspacePaths from "./workspace/WorkspacePaths.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import * as VcsAutomaticFetchInterval from "./vcs/VcsAutomaticFetchInterval.ts";
import * as VcsDriverRegistry from "./vcs/VcsDriverRegistry.ts";
import * as VcsProjectConfig from "./vcs/VcsProjectConfig.ts";
import * as VcsProcess from "./vcs/VcsProcess.ts";
import * as VcsProvisioningService from "./vcs/VcsProvisioningService.ts";
import * as VcsStatusBroadcaster from "./vcs/VcsStatusBroadcaster.ts";
import * as ProjectCloneTracker from "./project/ProjectCloneTracker.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as SharedCheckoutGuard from "./git/sharedCheckoutGuard.ts";
import * as ReviewService from "./review/ReviewService.ts";
import * as SourceControlProviderRegistry from "./sourceControl/SourceControlProviderRegistry.ts";
import * as PullRequestReadCache from "./pullRequest/PullRequestReadCache.ts";
import * as SourceControlRateLimit from "@onicode/source-control-core/server/SourceControlRateLimit";
import * as SourceControlRepositoryService from "./sourceControl/SourceControlRepositoryService.ts";
import * as WorktreeSetupTracker from "./project/WorktreeSetupTracker.ts";
import * as Observability from "./observability/Observability.ts";
import * as HeapSnapshot from "./observability/HeapSnapshot.ts";
import * as EventLoopMonitor from "./observability/EventLoopMonitor.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as DirectEndpoints from "./environment/DirectEndpoints.ts";
import * as RemoteOpenTargets from "./environment/RemoteOpenTargets.ts";
import * as AuthHttp from "./auth/http.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as CodexManagedTokenBroker from "./provider/CodexManagedTokenBroker.ts";
import * as WebhookRoute from "./scheduledTasks/webhookRoute.ts";
import * as McpOAuth from "./auth/McpOAuth.ts";
import * as McpOAuthHttp from "./auth/mcpOAuthHttp.ts";
import {
  SCHEDULED_TASK_RECONCILE_GATE_TIMEOUT_MS,
  ScheduledTaskReconcileGate,
  ScheduledTaskWebhookOrigin,
  ScheduledTaskWebhookOrigins,
} from "./scheduledTasks/ScheduledTaskService.ts";
import * as PublicAccess from "./publicAccess/PublicAccess.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as EnvironmentAuthPolicy from "./auth/EnvironmentAuthPolicy.ts";
import * as ServerSelfUpdate from "./service/selfUpdate.ts";
import * as LinkThreadHttp from "./peer/linkThreadHttp.ts";
import * as DesktopAppUpdate from "./desktopUpdate/DesktopAppUpdate.ts";
import * as ServiceLauncherClient from "./service/serviceLauncherClient.ts";
import * as ProcessDiagnostics from "./diagnostics/ProcessDiagnostics.ts";
import * as HistoryReads from "./diagnostics/HistoryReads.ts";
import * as HostHardware from "./resourceTelemetry/HostHardware.ts";
import * as HostResources from "./resourceTelemetry/HostResources.ts";
import * as ProcessResourceMonitor from "./diagnostics/ProcessResourceMonitor.ts";
import * as TraceDiagnostics from "./diagnostics/TraceDiagnostics.ts";
import * as TriageService from "./triage/TriageService.ts";
import * as DesktopTelemetryReceiver from "./resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as NativeTelemetryClient from "./resourceTelemetry/NativeTelemetryClient.ts";
import * as ResourceAttribution from "./resourceTelemetry/ResourceAttribution.ts";
import * as ResourceMonitorBinary from "./resourceTelemetry/ResourceMonitorBinary.ts";
import * as ProcessGroupMetrics from "./resourceTelemetry/ProcessGroupMetrics.ts";
import * as ResourceTelemetry from "./resourceTelemetry/ResourceTelemetry.ts";
import * as AntigravityUsage from "./provider/Drivers/AntigravityUsage.ts";
import * as MuseUsageHome from "@onicode/provider-muse/server/MuseUsageHome";
import * as CursorAccountReader from "@onicode/provider-cursor/server/CursorAccountReader";
import * as CursorUsageAccounts from "@onicode/provider-cursor/server/CursorUsageAccounts";
import * as UsageService from "./usage/UsageService.ts";
import * as CodexUsageHistory from "./usage/CodexUsageHistory.ts";
import * as RuntimeLayer from "./orchestration-v2/runtimeLayer.ts";
import * as ThreadViewers from "./orchestration-v2/ThreadViewers.ts";
import * as WorkflowForge from "./workflows/WorkflowForge.ts";
import * as WorkflowTriggerControl from "./workflows/workflowTriggerControl.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ThreadSearch from "./orchestration-v2/ThreadSearch.ts";
import * as PendingSettleScripts from "./orchestration-v2/PendingSettleScripts.ts";
import * as ThreadSettlementService from "./orchestration-v2/ThreadSettlementService.ts";
import * as IdleCompactionService from "./orchestration-v2/IdleCompactionService.ts";
import * as ThreadTitleRefreshService from "./orchestration-v2/ThreadTitleRefreshService.ts";
import * as BackgroundCompactionService from "./orchestration-v2/BackgroundCompactionService.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as ThreadPullRequestService from "./orchestration-v2/ThreadPullRequestService.ts";
import * as ThreadIssueService from "./orchestration-v2/ThreadIssueService.ts";
import * as RunFinalizationService from "./orchestration-v2/RunFinalizationService.ts";
import * as ProjectionMaintenance from "./orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStoreV2 from "./orchestration-v2/ProjectionStore.ts";
import * as IdAllocator from "@onicode/provider-core/server/IdAllocator";
import { makePersistedServerRuntimeState } from "./serverRuntimeState.ts";
import { closeNonPrivateNetworkConnections, loopbackUrlHostForAddress } from "./startupAccess.ts";
import * as OrchestrationHttp from "./orchestration-v2/http.ts";
import * as ProjectHttp from "./project/http.ts";
import * as NetService from "@onicode/shared/Net";
import { layerTailscaleFunnel, manageTailscaleServe } from "@onicode/tailscale";
import * as ServerActivation from "./serverActivation.ts";

// Escaped MCP handoff provenance can exceed find-my-way's 100-character segment default.
const HTTP_ROUTER_CONFIG = {
  maxParamLength: 512,
} as const;

// Skip Effect's default 20 s grace; WebSocket scope finalizers already close connections gracefully.
const HTTP_PREEMPTIVE_SHUTDOWN_GRACE_MS = 0;
const layerResourceAttribution = ResourceAttribution.layer;
const layerApplicationObservability = EventLoopMonitor.layer.pipe(
  Layer.provideMerge(Observability.layer),
  Layer.provideMerge(layerResourceAttribution),
);

// Share rotation state so driver loggers cannot race.
const layerProviderEventLoggers = Layer.effect(
  ProviderEventLoggers.ProviderEventLoggers,
  Effect.gen(function* () {
    const { providerEventLogPath } = yield* ServerConfig.ServerConfig;
    const attribution = yield* ResourceAttribution.ResourceAttribution;
    const store = yield* EventNdjsonLogger.makeEventNdjsonLogStore(providerEventLogPath, {
      attribution,
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning(error.message, { error }).pipe(
          Effect.annotateLogs({ scope: "provider-observability" }),
          Effect.as(undefined),
        ),
      ),
    );
    if (!store) return ProviderEventLoggers.NoOpProviderEventLoggers;
    yield* Effect.addFinalizer(() => store.close());
    return { native: store.logger("native"), canonical: store.logger("canonical") };
  }),
);

const layerPtyAdapter = NodePtyAdapter.layer;

const layerServerSettings = ServerSettings.layer.pipe(
  Layer.provide(ServerSecretStore.layer),
  Layer.provideMerge(ManagedPolicy.layer),
  Layer.provideMerge(SqlitePersistence.layerConfig),
);

const layerNativeTelemetry = NativeTelemetryClient.layer.pipe(
  Layer.provide(ResourceMonitorBinary.layer),
);
const layerDesktopTelemetryReceiver = DesktopTelemetryReceiver.layer.pipe(
  Layer.provideMerge(layerServerSettings),
);

// The server starts on the PATH the desktop app had; providers only on the shell's PATH wait for it.
const layerProviderHostPathRefresh = Layer.effectDiscard(
  Effect.gen(function* () {
    const receiver = yield* DesktopTelemetryReceiver.DesktopTelemetryReceiver;
    const providers = yield* ProviderRegistry.ProviderRegistry;
    yield* receiver.hostPathChanges.pipe(
      Stream.filter((count) => count > 0),
      Stream.runForEach(() => providers.refresh()),
      Effect.forkScoped,
    );
  }),
).pipe(Layer.provide(layerDesktopTelemetryReceiver));

// The launcher reads the receiver optionally, so the dependency has to be provided by hand.
const layerExternalLauncher = ExternalLauncher.layer.pipe(
  Layer.provide(layerDesktopTelemetryReceiver),
);

const layerResourceTelemetry = ResourceTelemetry.layer.pipe(
  Layer.provideMerge(layerNativeTelemetry),
  Layer.provideMerge(layerDesktopTelemetryReceiver),
);

const layerHostPowerMonitor = HostPowerMonitor.layer.pipe(
  Layer.provide(layerDesktopTelemetryReceiver),
);

// A fresh receiver layer would open a second reader on the desktop telemetry fd.
const layerDesktopAppUpdate = DesktopAppUpdate.layer.pipe(
  Layer.provide(layerDesktopTelemetryReceiver),
);

const layerBackground = BackgroundPolicy.layer.pipe(
  Layer.provide(layerHostPowerMonitor),
  Layer.provideMerge(layerServerSettings),
);

const layerUsage = UsageService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      AntigravityUsage.layer,
      MuseUsageHome.layer,
      CodexUsageHistory.layer,
      CursorUsageAccounts.layer.pipe(Layer.provide(CursorAccountReader.layer)),
    ).pipe(Layer.provide(ProviderHostLive.layer.pipe(Layer.provide(ServerSecretStore.layer)))),
  ),
  Layer.provide(layerServerSettings),
);

const layerResourceDiagnostics = Layer.mergeAll(
  HostResources.layer.pipe(
    Layer.provide(layerBackground),
    Layer.provide(layerNativeTelemetry),
    Layer.provide(ProjectStore.layer),
    Layer.provide(layerServerSettings),
  ),
  layerResourceTelemetry,
  ProcessDiagnostics.layer.pipe(Layer.provide(layerResourceTelemetry)),
  ProcessResourceMonitor.layer.pipe(Layer.provide(layerResourceTelemetry)),
  ProcessGroupMetrics.layer.pipe(Layer.provide(layerResourceTelemetry)),
);

// NodeServices and NodeHttpServer each output Node's own spawner and file system, so each is
// followed by these.
const layerSpawner = SpawnWorker.layerServer.pipe(Layer.provide(NodeServices.layer));
const layerFileSystem = AsarSafeFileSystem.layer.pipe(Layer.provide(NodeServices.layer));

type HttpServerServe = Parameters<typeof HttpServer.make>[0]["serve"];
type UpgradeListener = (
  req: NodeHttp.IncomingMessage,
  socket: NodeStream.Duplex,
  head: Buffer,
) => void;

const layerHttpServer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const migrationProgress = yield* DatabaseMigrationProgress.DatabaseMigrationProgress;
    // Before binding: a host the policy does not allow must never listen, not even briefly.
    const policy = yield* ManagedPolicy.ManagedPolicy;
    const bindHost = yield* ManagedLimits.checkServerReachability(policy, {
      authPolicy: EnvironmentAuthPolicy.resolveServerAuthPolicy(config),
      host: config.host,
      tailscaleServeEnabled: config.tailscaleServeEnabled,
      privateNetworkOnly: config.privateNetworkOnly || config.tailnetOnly,
    });
    yield* ManagedLimits.closeTailscaleServeTo(policy, { host: bindHost, port: config.port });
    const runSync = Effect.runSyncWith(yield* Effect.context<never>());
    const layerServer = Layer.effect(
      HttpServer.HttpServer,
      Effect.gen(function* () {
        let rawServer: NodeHttp.Server | null = null;
        const baseServer = yield* NodeHttpServer.make(
          () => {
            const server = rejectRequestsUntilServing(
              exemptLongUploadsFromRequestTimeout(
                // Admits AssetCreateUrlResult.relativeUrl up to 65,536 chars plus request headers.
                keepIdleConnections(
                  guardHttpResponseWriteErrors(NodeHttp.createServer({ maxHeaderSize: 81_920 })),
                ),
              ),
              () => Ref.getUnsafe(migrationProgress.current),
            );
            if (config.tailnetOnly) {
              runSync(closeNonPrivateNetworkConnections(server, "tailnet"));
            } else if (config.privateNetworkOnly) {
              runSync(closeNonPrivateNetworkConnections(server));
            }
            rawServer = server;
            return server;
          },
          {
            host: bindHost,
            port: config.port,
            gracefulShutdownTimeout: HTTP_PREEMPTIVE_SHUTDOWN_GRACE_MS,
            // Context takeover stays enabled (ws default) so the compression
            // window is shared across frames — that also makes small frames cheap
            // to compress, so no size threshold is set (ws only honors
            // `threshold` when context takeover is disabled).
            websocket: { perMessageDeflate: true },
          },
        );
        // Dedicated WS server enforces 1 MiB maxPayload and disables compression on /profile-sync* upgrades.
        const profileSyncWsServer = yield* Effect.acquireRelease(
          Effect.sync(
            () =>
              new NodeWS.WebSocketServer({
                noServer: true,
                maxPayload: PROFILE_SYNC_MAX_FRAME_BYTES,
                perMessageDeflate: false,
              }),
          ),
          (wss) =>
            Effect.callback<void>((resume) => {
              for (const client of wss.clients) {
                client.terminate();
              }
              wss.close(() => resume(Effect.void));
            }),
        );

        // Shares baseServer.serve's tracing boundary.
        const serve: HttpServerServe = Effect.fnUntraced(function* (
          httpApp: Parameters<HttpServerServe>[0],
          middleware?: Parameters<HttpServerServe>[1],
        ) {
          const serveScope = yield* Effect.scope;
          const profileUpgradeScope = yield* Scope.fork(serveScope);
          const beforeUpgradeListeners =
            rawServer !== null
              ? (rawServer.listeners("upgrade") as ReadonlyArray<UpgradeListener>)
              : [];

          if (middleware !== undefined) {
            // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- HttpRouter.toHttpEffect widens the HTTP app error channel to unknown
            yield* baseServer.serve(httpApp, middleware);
          } else {
            // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- HttpRouter.toHttpEffect widens the HTTP app error channel to unknown
            yield* baseServer.serve(httpApp);
          }

          if (rawServer === null) return;
          const server = rawServer;
          const afterUpgradeListeners = server.listeners(
            "upgrade",
          ) as ReadonlyArray<UpgradeListener>;
          const addedUpgradeListeners = afterUpgradeListeners.filter(
            (listener) => !beforeUpgradeListeners.includes(listener),
          );
          if (addedUpgradeListeners.length === 0) return;

          // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- HttpRouter.toHttpEffect widens the HTTP app error channel to unknown
          const profileSyncUpgradeHandler = yield* NodeHttpServer.makeUpgradeHandler(
            Effect.succeed(profileSyncWsServer),
            // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- HttpRouter.toHttpEffect widens the HTTP app error channel to unknown
            httpApp,
            { scope: profileUpgradeScope, middleware },
          );

          for (const listener of addedUpgradeListeners) {
            server.off("upgrade", listener);
          }

          let profileUpgradesClosed = false;
          const profileSyncSockets = new Set<NodeStream.Duplex>();
          const routedUpgrade: UpgradeListener = (req, socket, head) => {
            if (isProfileSyncUpgradePath(req.url)) {
              if (profileUpgradesClosed) {
                socket.destroy();
                return;
              }
              profileSyncSockets.add(socket);
              socket.once("close", () => {
                profileSyncSockets.delete(socket);
              });
              profileSyncUpgradeHandler(req, socket, head);
              return;
            }
            for (const listener of addedUpgradeListeners) {
              listener(req, socket, head);
            }
          };

          server.on("upgrade", routedUpgrade);
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              profileUpgradesClosed = true;
              for (const client of profileSyncWsServer.clients) {
                client.close(1001);
              }
              for (const socket of profileSyncSockets) {
                socket.destroy();
              }
              profileSyncSockets.clear();
              server.off("upgrade", routedUpgrade);
            }),
          );
        });

        return HttpServer.make({
          address: baseServer.address,
          serve,
        });
      }),
    );

    return layerServer.pipe(
      Layer.merge(NodeHttpServer.layerHttpServices),
      Layer.merge(layerSpawner),
      Layer.merge(layerFileSystem),
    );
  }),
).pipe(
  Layer.provide(ManagedPolicy.layer),
  // NodeHttpServer.layerHttpServices also outputs NodeServices, whose spawner would shadow the wrapped one.
  (layer) => ProcessLauncher.layerServer.pipe(Layer.provideMerge(layer)),
);

const layerPlatformServices = DocumentText.layer.pipe(
  Layer.provideMerge(MacOsKeychain.layer),
  Layer.provideMerge(ProcessLauncher.layerServer),
  Layer.provideMerge(
    Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, layerSpawner, layerFileSystem),
  ),
);

const layerPersistence = RepoBindings.layer.pipe(Layer.provideMerge(SqlitePersistence.layerConfig));

const layerWorkflowTriggerControl = WorkflowTriggerControl.layer;

class ReconcileGateSlot extends Context.Service<
  ReconcileGateSlot,
  Deferred.Deferred<ScheduledTaskReconcileGate["Service"]>
>()("onicode/server/ReconcileGateSlot") {}

const layerReconcileGateSlot = Layer.effect(
  ReconcileGateSlot,
  Deferred.make<ScheduledTaskReconcileGate["Service"]>(),
);

const layerScheduledTaskReconcileGate = Layer.effect(
  ScheduledTaskReconcileGate,
  Effect.gen(function* () {
    const slot = yield* ReconcileGateSlot;
    return ScheduledTaskReconcileGate.of({
      awaitFirstReconcile: Deferred.await(slot).pipe(
        Effect.timeoutOption(Duration.millis(SCHEDULED_TASK_RECONCILE_GATE_TIMEOUT_MS)),
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.void,
            onSome: (gate) => gate.awaitFirstReconcile,
          }),
        ),
      ),
      isReconciled: Deferred.poll(slot).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.succeed(false),
            onSome: (ready) => Effect.flatMap(ready, (gate) => gate.isReconciled),
          }),
        ),
      ),
    });
  }),
).pipe(Layer.provide(layerReconcileGateSlot));

class McpOAuthSyncCoordinatorSlot extends Context.Service<
  McpOAuthSyncCoordinatorSlot,
  Deferred.Deferred<McpClientOAuth.McpOAuthSyncCoordinatorShape>
>()("onicode/server/McpOAuthSyncCoordinatorSlot") {}

const layerMcpOAuthSyncCoordinatorSlot = Layer.effect(
  McpOAuthSyncCoordinatorSlot,
  Deferred.make<McpClientOAuth.McpOAuthSyncCoordinatorShape>(),
);

const layerMcpOAuthSyncCoordinator = Layer.effect(
  McpClientOAuth.McpOAuthSyncCoordinator,
  Effect.gen(function* () {
    const slot = yield* McpOAuthSyncCoordinatorSlot;
    const withCoordinator = <A>(
      fallback: A,
      run: (coord: McpClientOAuth.McpOAuthSyncCoordinatorShape) => Effect.Effect<A>,
    ): Effect.Effect<A> =>
      Deferred.poll(slot).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.succeed(fallback),
            onSome: (ready) => Effect.flatMap(ready, run),
          }),
        ),
      );
    return McpClientOAuth.McpOAuthSyncCoordinator.of({
      shouldArmBackgroundRefresh: Effect.fn(
        "McpClientOAuth.McpOAuthSyncCoordinator.shouldArmBackgroundRefresh",
      )((secretKey) =>
        withCoordinator(true, (coord) => coord.shouldArmBackgroundRefresh(secretKey)),
      ),
      beforeOnDemandRefresh: Effect.fn(
        "McpClientOAuth.McpOAuthSyncCoordinator.beforeOnDemandRefresh",
      )((input) =>
        withCoordinator("allow" as const, (coord) => coord.beforeOnDemandRefresh(input)),
      ),
      onGrantRefreshed: Effect.fn("McpClientOAuth.McpOAuthSyncCoordinator.onGrantRefreshed")(
        (secretKey, tookOver) =>
          withCoordinator(undefined, (coord) => coord.onGrantRefreshed(secretKey, tookOver)),
      ),
      allowForgetOnRejectedRefresh: Effect.fn(
        "McpClientOAuth.McpOAuthSyncCoordinator.allowForgetOnRejectedRefresh",
      )((secretKey) =>
        withCoordinator(true, (coord) => coord.allowForgetOnRejectedRefresh(secretKey)),
      ),
    });
  }),
).pipe(Layer.provide(layerMcpOAuthSyncCoordinatorSlot));

const layerProfileSync = ProfileSyncService.layer.pipe(
  Layer.provide(ProfileCrypto.layer),
  Layer.provide(ProfileLedger.layer),
);

const themeSyncDigest = (item: EnvironmentTheme.ExportedSyncableTheme): string =>
  sha256Hex(
    new TextEncoder().encode(
      canonicalizeJson({
        theme: item.theme,
        css: item.css ?? null,
        bgExt: item.background?.extension ?? null,
        bgSha256: item.background !== undefined ? sha256Hex(item.background.bytes) : null,
      }),
    ),
  );

const layerProfileSyncWatchers = Layer.effectDiscard(
  Effect.gen(function* () {
    const profileSync = yield* ProfileSyncService.ProfileSyncService;
    const skillStore = yield* SkillStore.SkillStore;
    const environmentTheme = yield* EnvironmentTheme.EnvironmentThemeService;
    const pluginService = yield* PluginService.PluginService;
    const keybindings = yield* Keybindings.Keybindings;
    const managedPolicyOpt = yield* Effect.serviceOption(ManagedPolicy.ManagedPolicy);
    const maxPluginBundleBytes = managedSyncMaxPluginBundleBytes(
      Option.isSome(managedPolicyOpt) ? managedPolicyOpt.value.summary : undefined,
      PROFILE_SYNC_MAX_PLUGIN_BUNDLE_BYTES,
    );

    const knownSkillSlugs = new Set<string>();
    const knownSkillHashes = new Map<string, string>();
    const initialSkills = yield* skillStore
      .exportSyncableSkills()
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Failed to seed skill sync watcher state", { error }).pipe(
            Effect.as([] as ReadonlyArray<SkillStore.ExportedSyncableSkill>),
          ),
        ),
      );
    for (const s of initialSkills) {
      knownSkillSlugs.add(s.slug);
      knownSkillHashes.set(s.slug, s.contentHash);
    }

    const skillChanges = yield* skillStore.subscribeSyncChanges;
    yield* skillChanges.pipe(
      Stream.runForEach(() =>
        Effect.gen(function* () {
          const active = yield* profileSync.isActive;
          const exported = yield* skillStore.exportSyncableSkills().pipe(
            Effect.asSome,
            Effect.catch((error) =>
              Effect.logWarning("Failed to export syncable skills", { error }).pipe(
                Effect.as(Option.none<ReadonlyArray<SkillStore.ExportedSyncableSkill>>()),
              ),
            ),
          );
          if (!active) {
            // Keep baseline synchronized while standalone so pre-join local removals never turn
            // into spurious tombstones once the machine joins a profile. Projection echoes while
            // active are filtered per-item by content hash inside publishLocalSkillChange.
            if (Option.isSome(exported)) {
              knownSkillSlugs.clear();
              knownSkillHashes.clear();
              for (const s of exported.value) {
                knownSkillSlugs.add(s.slug);
                knownSkillHashes.set(s.slug, s.contentHash);
              }
            }
            return;
          }
          if (Option.isNone(exported)) {
            yield* profileSync
              .publishLocalSkillChange({
                source: "watcher_scan",
                storeReadable: false,
                previousCount: knownSkillSlugs.size,
                skills: [],
                deletedSlugs: [],
              })
              .pipe(
                Effect.catch((error) =>
                  Effect.logWarning("Failed to report unreadable skill store to profile sync", {
                    error,
                  }),
                ),
              );
            return;
          }
          const current = exported.value;
          const currentSlugs = new Set(current.map((s) => s.slug));
          const deletedSlugs = Array.from(knownSkillSlugs).filter(
            (slug) => !currentSlugs.has(slug),
          );
          const changedSkills = current
            .filter((s) => knownSkillHashes.get(s.slug) !== s.contentHash)
            .map((s) => {
              const blobs = new Map<string, Uint8Array>();
              const bytesByPath = new Map(s.files.map((f) => [f.path, f.bytes]));
              for (const entry of s.manifest) {
                const bytes = bytesByPath.get(entry.path);
                if (bytes !== undefined) blobs.set(entry.sha256, bytes);
              }
              return {
                slug: s.slug,
                payload: {
                  slug: s.slug,
                  manifest: s.manifest,
                  contentHash: s.contentHash,
                  ...(s.description !== undefined ? { description: s.description } : {}),
                },
                blobs,
              };
            });
          if (changedSkills.length === 0 && deletedSlugs.length === 0) return;
          const previousCount = knownSkillSlugs.size;
          const publishResult = yield* profileSync
            .publishLocalSkillChange({
              source: "watcher_scan",
              storeReadable: true,
              previousCount,
              skills: changedSkills,
              deletedSlugs,
            })
            .pipe(
              Effect.catch((error) =>
                Effect.logWarning("Failed to publish local skill changes to profile sync", {
                  error,
                }).pipe(Effect.as(null)),
              ),
            );
          if (publishResult !== null && publishResult.breaker.action === "allow") {
            knownSkillSlugs.clear();
            knownSkillHashes.clear();
            for (const s of current) {
              knownSkillSlugs.add(s.slug);
              knownSkillHashes.set(s.slug, s.contentHash);
            }
          }
        }),
      ),
      Effect.forkScoped,
    );

    const knownThemeIds = new Set<string>();
    const knownThemeDigests = new Map<string, string>();
    const knownThemeHasCss = new Set<string>();
    const knownThemeHasBg = new Set<string>();
    const initialThemes = yield* environmentTheme.exportSyncableThemes();
    for (const item of initialThemes) {
      knownThemeIds.add(item.themeId);
      knownThemeDigests.set(item.themeId, themeSyncDigest(item));
      if (item.css !== undefined && item.css.length > 0) knownThemeHasCss.add(item.themeId);
      if (item.background !== undefined) knownThemeHasBg.add(item.themeId);
    }

    yield* environmentTheme.streamChanges.pipe(
      Stream.runForEach(() =>
        Effect.gen(function* () {
          const active = yield* profileSync.isActive;
          const exported = yield* environmentTheme.exportSyncableThemes();
          if (!active) {
            // Keep baseline synchronized while standalone so pre-join local theme removals never
            // emit spurious tombstones after joining a profile. Projection echoes while active
            // are filtered per-item by content hash inside publishLocalThemeChange.
            knownThemeIds.clear();
            knownThemeDigests.clear();
            knownThemeHasCss.clear();
            knownThemeHasBg.clear();
            for (const item of exported) {
              knownThemeIds.add(item.themeId);
              knownThemeDigests.set(item.themeId, themeSyncDigest(item));
              if (item.css !== undefined && item.css.length > 0) knownThemeHasCss.add(item.themeId);
              if (item.background !== undefined) knownThemeHasBg.add(item.themeId);
            }
            return;
          }
          const currentIds = new Set(exported.map((t) => t.themeId));
          for (const item of exported) {
            const digest = themeSyncDigest(item);
            if (knownThemeDigests.get(item.themeId) === digest) continue;
            const hasCss = item.css !== undefined && item.css.length > 0;
            const hasBg = item.background !== undefined;
            const cssInput = hasCss
              ? item.css
              : knownThemeHasCss.has(item.themeId)
                ? null
                : undefined;
            const bgInput = hasBg
              ? item.background
              : knownThemeHasBg.has(item.themeId)
                ? null
                : undefined;
            const ok = yield* profileSync
              .publishLocalThemeChange({
                themeId: item.themeId,
                theme: item.theme,
                ...(cssInput !== undefined ? { css: cssInput } : {}),
                ...(bgInput !== undefined ? { background: bgInput } : {}),
              })
              .pipe(
                Effect.as(true),
                Effect.catch((error) =>
                  Effect.logWarning("Failed to publish local theme change to profile sync", {
                    themeId: item.themeId,
                    error,
                  }).pipe(Effect.as(false)),
                ),
              );
            if (ok) {
              knownThemeIds.add(item.themeId);
              knownThemeDigests.set(item.themeId, digest);
              if (hasCss) knownThemeHasCss.add(item.themeId);
              else knownThemeHasCss.delete(item.themeId);
              if (hasBg) knownThemeHasBg.add(item.themeId);
              else knownThemeHasBg.delete(item.themeId);
            }
          }
          for (const previousId of Array.from(knownThemeIds)) {
            if (!currentIds.has(previousId)) {
              const ok = yield* profileSync
                .publishLocalThemeChange({
                  themeId: previousId,
                  theme: null,
                  css: null,
                  background: null,
                })
                .pipe(
                  Effect.as(true),
                  Effect.catch((error) =>
                    Effect.logWarning("Failed to publish local theme tombstone to profile sync", {
                      themeId: previousId,
                      error,
                    }).pipe(Effect.as(false)),
                  ),
                );
              if (ok) {
                knownThemeIds.delete(previousId);
                knownThemeDigests.delete(previousId);
                knownThemeHasCss.delete(previousId);
                knownThemeHasBg.delete(previousId);
              }
            }
          }
        }),
      ),
      Effect.forkScoped,
    );

    // Watch local installed plugins and publish changes/removals (echoes filtered by full payload digest).
    // Track installed IDs cheaply even when sync is off (zero startup bundle hashing); lazily seed
    // payload digests once sync activates without dropping the first change after enablement.
    let pluginDigestsSeeded = false;
    const knownPluginIds = new Set<string>();
    const knownPluginDigests = new Map<string, string>();
    const exportCurrentSyncablePlugins = Effect.fn("ProfileSyncWatchers.exportCurrentPlugins")(
      function* (list: PluginList) {
        const exported: Array<{
          readonly id: PluginId;
          readonly payload: SyncedPluginPayload;
          readonly blobs: ReadonlyMap<string, Uint8Array>;
          readonly digest: string;
        }> = [];
        for (const item of list.plugins) {
          const res = yield* pluginService
            .exportSyncablePlugin(item.id, { maxBundleBytes: maxPluginBundleBytes })
            .pipe(Effect.result);
          if (res._tag !== "Success" || res.success.status !== "ok") continue;
          const exp = res.success;
          // Skip incomplete oversized git exports (`files: []` with non-zero tree bytes).
          if (exp.totalBytes > 0 && exp.files.length === 0) continue;
          const blobs = new Map<string, Uint8Array>();
          for (const file of exp.files) {
            blobs.set(file.sha256, file.bytes);
          }
          const payload: SyncedPluginPayload = {
            id: exp.id,
            kind: exp.kind,
            contentHash: exp.contentHash,
            ...(exp.git !== undefined ? { git: exp.git } : {}),
            manifest: exp.files.map((file) => ({
              path: file.path,
              executable: file.executable,
              sha256: file.sha256,
              size: file.size,
            })),
            shareableConfig: exp.shareableConfig,
          };
          exported.push({
            id: exp.id,
            payload,
            blobs,
            digest: sha256Hex(canonicalizeJson(payload)),
          });
        }
        return exported;
      },
    );

    const initialPluginList = yield* pluginService.list.pipe(
      Effect.orElseSucceed((): PluginList => ({ plugins: [] })),
    );
    for (const item of initialPluginList.plugins) {
      knownPluginIds.add(item.id);
    }
    if (yield* profileSync.isActive) {
      for (const item of yield* exportCurrentSyncablePlugins(initialPluginList)) {
        knownPluginIds.add(item.id);
        knownPluginDigests.set(item.id, item.digest);
      }
      pluginDigestsSeeded = true;
    }

    yield* pluginService.changes.pipe(
      Stream.runForEach((list) =>
        Effect.gen(function* () {
          const active = yield* profileSync.isActive;
          const installedIds = new Set<string>(list.plugins.map((item) => item.id));
          if (!active) {
            pluginDigestsSeeded = false;
            knownPluginIds.clear();
            knownPluginDigests.clear();
            for (const id of installedIds) knownPluginIds.add(id);
            return;
          }
          const current = yield* exportCurrentSyncablePlugins(list);
          // Compute deletions against ALL installed plugin IDs so transient export errors or
          // oversized bundles NEVER tombstone a still-installed plugin across the fleet.
          const deletedIds = Array.from(knownPluginIds).filter((id) => !installedIds.has(id));
          // When digests weren't seeded yet (sync activated after boot), publish all exported
          // plugins to `publishLocalPluginChange`, which diffs against the ledger and skips unchanged items.
          const changed = (
            pluginDigestsSeeded
              ? current.filter((item) => knownPluginDigests.get(item.id) !== item.digest)
              : current
          ).map(({ id, payload, blobs }) => ({ id, payload, blobs }));
          if (changed.length === 0 && deletedIds.length === 0) {
            pluginDigestsSeeded = true;
            return;
          }
          const ok = yield* profileSync
            .publishLocalPluginChange({ plugins: changed, deletedIds })
            .pipe(
              Effect.as(true),
              Effect.catch((error) =>
                Effect.logWarning("Failed to publish local plugin changes to profile sync", {
                  error,
                }).pipe(Effect.as(false)),
              ),
            );
          if (ok) {
            pluginDigestsSeeded = true;
            for (const deletedId of deletedIds) {
              knownPluginIds.delete(deletedId);
              knownPluginDigests.delete(deletedId);
            }
            for (const id of installedIds) {
              knownPluginIds.add(id);
            }
            for (const item of current) {
              knownPluginDigests.set(item.id, item.digest);
            }
          }
        }),
      ),
      Effect.forkScoped,
    );

    // Watch keybindings.json disk edits and publish deltas (projection echoes filtered via echo digest).
    const hostPlatform = yield* HostProcess.Platform;
    const keybindingBucket: Keybindings.KeybindingSyncPlatform =
      hostPlatform === "darwin" ? "mac" : "other";
    const knownKeybindingDeltas = new Map<string, string>();
    const initialKeybindings = yield* keybindings
      .exportUserKeybindingDeltas(hostPlatform)
      .pipe(Effect.orElseSucceed(() => []));
    for (const delta of initialKeybindings) {
      knownKeybindingDeltas.set(delta.ruleKey, canonicalizeJson(delta.rule));
    }

    yield* keybindings.streamChanges.pipe(
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          // Never tombstone fleet keybindings when keybindings.json is malformed/partially written,
          // while still syncing valid edits when only a single unrelated entry has an invalid-entry warning.
          if (event.issues.some((issue) => issue.kind === "keybindings.malformed-config")) return;
          const active = yield* profileSync.isActive;
          const current = yield* keybindings
            .exportUserKeybindingDeltas(hostPlatform)
            .pipe(Effect.orElseSucceed(() => null));
          if (current === null) return;
          if (!active) {
            knownKeybindingDeltas.clear();
            for (const delta of current) {
              knownKeybindingDeltas.set(delta.ruleKey, canonicalizeJson(delta.rule));
            }
            return;
          }
          const currentByKey = new Map<
            string,
            { readonly rule: Keybindings.SyncedKeybindingDeltaPatch["rule"]; readonly json: string }
          >();
          const diffs: Array<Keybindings.SyncedKeybindingDeltaPatch> = [];
          for (const delta of current) {
            const json = canonicalizeJson(delta.rule);
            currentByKey.set(delta.ruleKey, { rule: delta.rule, json });
            if (knownKeybindingDeltas.get(delta.ruleKey) !== json) {
              diffs.push({ ruleKey: delta.ruleKey, rule: delta.rule });
            }
          }
          for (const previousKey of Array.from(knownKeybindingDeltas.keys())) {
            if (!currentByKey.has(previousKey)) {
              diffs.push({ ruleKey: previousKey, rule: null });
            }
          }
          if (diffs.length === 0) return;
          const publishRes = yield* profileSync
            .publishLocalKeybindingDeltas({
              platform: keybindingBucket,
              entries: diffs,
              fromDiskWatcher: true,
            })
            .pipe(
              Effect.catch((error) =>
                Effect.logWarning("Failed to publish disk keybinding edits to profile sync", {
                  error,
                }).pipe(Effect.as(null)),
              ),
            );
          // Only advance the watcher baseline when the publish was not failed or deferred during
          // an active projection write, so concurrent user edits are never silently dropped.
          if (publishRes !== null && publishRes.skippedDuringProjection !== true) {
            knownKeybindingDeltas.clear();
            for (const [ruleKey, entry] of currentByKey) {
              knownKeybindingDeltas.set(ruleKey, entry.json);
            }
          }
        }),
      ),
      Effect.forkScoped,
    );

    // Run boot reconcile immediately to release the scheduled-task gate, then reconcile peers periodically.
    yield* profileSync.reconcileNow({ force: false }).pipe(
      Effect.catch((error) =>
        error.reason === "policy_denied" || error.reason === "not_in_profile"
          ? Effect.void
          : Effect.logWarning("Background profile sync reconcile failed", { error }),
      ),
      Effect.repeat(Schedule.spaced(Duration.minutes(2))),
      Effect.asVoid,
      Effect.forkScoped,
    );

    // Keep member/<self>/self origins and capabilities fresh as Tailscale/LAN interfaces change.
    yield* Effect.sleep(Duration.seconds(5)).pipe(
      Effect.andThen(
        profileSync
          .refreshSelfOrigins({ fullResolve: true })
          .pipe(Effect.ignore, Effect.repeat(Schedule.spaced(Duration.seconds(30))), Effect.asVoid),
      ),
      Effect.forkScoped,
    );
  }),
);

const layerProfileSyncRuntime = Layer.mergeAll(
  layerProfileSync,
  Layer.effectDiscard(
    Effect.gen(function* () {
      const slot = yield* ReconcileGateSlot;
      const gate = yield* ScheduledTaskReconcileGate;
      yield* Deferred.succeed(slot, gate).pipe(Effect.asVoid);
    }),
  ).pipe(
    Layer.provide(ProfileSyncService.makeReconcileGateLayer.pipe(Layer.provide(layerProfileSync))),
  ),
  Layer.effectDiscard(
    Effect.gen(function* () {
      const slot = yield* McpOAuthSyncCoordinatorSlot;
      const sync = yield* ProfileSyncService.ProfileSyncService;
      const coordinator = yield* sync.getMcpOAuthCoordinator();
      yield* Deferred.succeed(slot, coordinator).pipe(Effect.asVoid);
    }),
  ).pipe(Layer.provide(layerProfileSync)),
  layerProfileSyncWatchers.pipe(Layer.provide(layerProfileSync)),
).pipe(
  Layer.provide(PeerLinks.layer),
  Layer.provide(IssueTrackerBindings.layer),
  Layer.provide(IssueTrackerRegistry.layer),
  Layer.provide(AgentInstructions.layer),
  Layer.provide(layerReconcileGateSlot),
  Layer.provide(layerMcpOAuthSyncCoordinatorSlot),
);

const layerPlugins = PluginService.layerInstructionRuleSource.pipe(
  Layer.provideMerge(PluginService.layer),
  Layer.provide(PluginRepository.layer),
  Layer.provide(ServerSecretStore.layer),
);

const layerVcsDriverRegistry = VcsDriverRegistry.layer.pipe(Layer.provide(VcsProjectConfig.layer));

const layerSourceControlProviderRegistry = SourceControlProviderRegistry.layer.pipe(
  Layer.provideMerge(SourceControlBuiltInDrivers.layer),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(layerVcsDriverRegistry),
);

const layerRepositoryIdentityResolver = Layer.effect(
  RepositoryIdentityResolver.RepositoryIdentityResolver,
  Effect.gen(function* () {
    const registry = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
    return yield* RepositoryIdentityResolver.make({
      refine: Effect.fn(function* (identity: RepositoryIdentity) {
        const claimed = identity.provider !== undefined && identity.provider !== "unknown";
        for (const { kind } of sourceControlDefinitions.definitions) {
          // A host refines only identities it claimed or no host did, so others stay unloaded.
          if (claimed && kind !== identity.provider) continue;
          const provider = yield* registry.get(kind);
          if (provider.refineRepositoryIdentity === undefined) continue;
          const refined = yield* provider.refineRepositoryIdentity({
            identity,
            resolveContext: (input) =>
              registry.resolveHandle(input).pipe(Effect.map((handle) => handle.context)),
          });
          if (refined !== identity) return refined;
        }
        return identity;
      }),
    });
  }),
).pipe(Layer.provide(layerSourceControlProviderRegistry), Layer.provide(ProcessRunner.layer));

const layerPullRequestService = PullRequestService.layer.pipe(
  Layer.provide(PullRequestProviderRegistry.layer),
  Layer.provide(PullRequestFilesViewed.layer),
  Layer.provide(PullRequestReadCache.layer),
  Layer.provide(layerSourceControlProviderRegistry),
  Layer.provide(SourceControlRateLimit.layer),
);

// Both read the one registry, so a standalone tracker connected in Settings is the same
// instance the listing reads through.
const layerIssueService = Layer.merge(IssueService.layer, IssueTrackerConnections.layer).pipe(
  Layer.provide(Layer.merge(IssueTrackerRegistry.layer, IssueTrackerBindings.layer)),
);

// One instance serves MCP link calls and refreshes snapshots on thread events. The registry is
// layerIssueService's own instance, by layer memoization.
const layerThreadIssueService = ThreadIssueService.layer.pipe(
  Layer.provide(IssueTrackerRegistry.layer),
);

const layerGitManager = GitManager.layer.pipe(
  Layer.provide(Layer.merge(ProjectionStoreV2.layer, ProjectStore.layer)),
  Layer.provide(layerPullRequestService.pipe(Layer.provide(RuntimeLayer.layerProjectService))),
  Layer.provideMerge(RuntimeLayer.layerProjectSetupScriptRunner),
  Layer.provideMerge(WorktreeSetupTracker.layer),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(layerSourceControlProviderRegistry),
  Layer.provideMerge(TextGeneration.layer.pipe(Layer.provide(layerSourceControlProviderRegistry))),
);

const layerGit = Layer.empty.pipe(
  Layer.provideMerge(layerGitManager),
  Layer.provideMerge(GitVcsDriver.layer),
);

const layerGitWorkflow = GitWorkflowService.layer.pipe(
  Layer.provide(
    SharedCheckoutGuard.layer.pipe(
      Layer.provide(
        Layer.mergeAll(ProjectionStoreV2.layer, ProjectStore.layer, TaskFolderStore.layer),
      ),
    ),
  ),
  Layer.provideMerge(layerVcsDriverRegistry),
  Layer.provideMerge(layerGit),
);

const layerSourceControlRepositoryService = SourceControlRepositoryService.layer.pipe(
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(layerSourceControlProviderRegistry),
);

const layerProjectCloneTracker = ProjectCloneTracker.layer.pipe(
  Layer.provide(layerSourceControlRepositoryService),
);

const layerKnownWorkspaces = KnownWorkspaces.layer.pipe(
  Layer.provide(ProjectStore.layer),
  Layer.provide(GitVcsDriver.layer),
);

const layerReview = ReviewService.layer.pipe(
  Layer.provideMerge(layerKnownWorkspaces),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(layerVcsDriverRegistry),
);

const layerVcs = Layer.empty.pipe(
  Layer.provideMerge(VcsProjectConfig.layer),
  Layer.provideMerge(layerVcsDriverRegistry),
  Layer.provideMerge(VcsProvisioningService.layer.pipe(Layer.provide(layerVcsDriverRegistry))),
  Layer.provideMerge(layerGitWorkflow),
  Layer.provideMerge(layerReview),
  Layer.provideMerge(layerSourceControlRepositoryService),
  Layer.provideMerge(
    SourceControlSignIn.layer.pipe(Layer.provide(layerSourceControlProviderRegistry)),
  ),
  Layer.provideMerge(layerProjectCloneTracker),
  Layer.provideMerge(
    VcsStatusBroadcaster.layer.pipe(
      Layer.provide(layerGitWorkflow),
      // The orchestration runtime also consumes the broadcaster (run
      // finalization), so the policy cannot read the store from the runtime's
      // output.
      Layer.provide(
        VcsStatusBroadcaster.layerAutoPullPolicy.pipe(Layer.provide(ProjectStore.layer)),
      ),
    ),
  ),
);

const layerCheckpointStore = CheckpointStore.layer.pipe(Layer.provide(layerVcsDriverRegistry));

const layerPortScanner = PortScanner.layer.pipe(
  Layer.provide(ProcessRunner.layer),
  Layer.provide(layerBackground),
);

const layerTerminal = TerminalManager.layer(
  ProviderInstanceRegistryHydration.deriveProviderInstanceConfigMap,
).pipe(
  Layer.provide(layerPtyAdapter),
  Layer.provide(layerPortScanner),
  Layer.provide(layerNativeTelemetry),
);

const layerPreview = Layer.empty.pipe(
  Layer.provideMerge(PreviewTunnel.layer),
  Layer.provideMerge(PreviewManager.layer),
  Layer.provideMerge(layerPortScanner),
);

const layerComputer = ComputerService.layer.pipe(
  Layer.provide(ComputerDriver.layer),
  Layer.provide(layerServerSettings),
);

const layerBrowserUse = BrowserUseService.layer.pipe(
  Layer.provide(ObuWorkerSessions.layer),
  Layer.provide(PanelCdpHost.layer),
  Layer.provide(BunBinary.layer),
  Layer.provide(PreviewBrowser.layer),
  Layer.provide(layerServerSettings),
);

const layerDevice = DeviceService.layer.pipe(
  Layer.provide(layerServerSettings),
  Layer.provide(ProcessRunner.layer),
  Layer.provide(NetService.layer),
);

/**
 * Code mode's per-thread agent-device clients and cua sessions. Thread cleanup closes the cua
 * sessions, so they live here, below the orchestration runtime, not beside the registry.
 */
const layerCodeModeUiSessions = Layer.mergeAll(
  AgentDeviceClients.layer.pipe(Layer.provide(layerDevice)),
  CuaSessions.layer.pipe(Layer.provide(layerComputer)),
).pipe(Layer.provideMerge(AgentDeviceSdk.layer));

const layerWorkspaceEntries = WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer));

const layerWorkspaceFileSystem = WorkspaceFileSystem.layer.pipe(
  Layer.provide(WorkspacePaths.layer),
  Layer.provide(layerWorkspaceEntries),
  Layer.provide(layerKnownWorkspaces),
);

const layerWorkspace = Layer.mergeAll(
  WorkspacePaths.layer,
  layerWorkspaceEntries,
  layerWorkspaceFileSystem,
  DirectorySearch.layer.pipe(Layer.provide(ProcessRunner.layer)),
  WorkspaceFolders.layer.pipe(
    Layer.provide(Layer.mergeAll(ProjectStore.layer, TaskFolderStore.layer, GitVcsDriver.layer)),
  ),
);

const layerProjectFaviconResolver = ProjectFaviconResolver.layer.pipe(
  Layer.provide(WorkspacePaths.layer),
  Layer.provide(OniProjectFileLoader.layer),
);

const layerServerVersionPolicy = ServerVersionPolicy.layer.pipe(
  Layer.provide(ManagedPolicy.layer),
  Layer.provide(layerDesktopTelemetryReceiver),
);

const layerServerEnvironment = ServerEnvironment.layer.pipe(
  Layer.provide(layerServerVersionPolicy),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(layerServerSettings),
);

const layerAuth = EnvironmentAuth.layerRevokeClientsThePolicyDisallows.pipe(
  Layer.provideMerge(EnvironmentAuth.layer),
  Layer.provideMerge(layerPersistence),
  Layer.provide(layerServerEnvironment),
  Layer.provide(ServerSecretStore.layer),
);

const layerTaskFolders = TaskFolders.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      TaskFolderStore.layer,
      LayoutCommandApprovals.layer,
      ManagedPolicy.layer,
      ProjectStore.layer,
      ProjectionStoreV2.layer,
      VcsProcess.layer,
    ),
  ),
  Layer.provide(layerGitWorkflow),
);

// One shared value: a second build would hold its own status and never see Funnel come on.
// Memoized: the server's public listener and code mode's fetch see one instance.
const layerPublicAccessState = PublicAccess.layer.pipe(
  Layer.provide(Layer.mergeAll(ManagedPolicy.layer, layerServerSettings)),
);

const layerScheduledTaskWebhookOrigin = Layer.mergeAll(
  Layer.effect(
    ScheduledTaskWebhookOrigin,
    Effect.gen(function* () {
      const access = yield* PublicAccess.PublicAccess;
      return Effect.map(access.webhookOrigin, (publicOrigin) => ({ publicOrigin }));
    }),
  ),
  Layer.effect(
    ScheduledTaskWebhookOrigins,
    Effect.gen(function* () {
      return (yield* PublicAccess.PublicAccess).webhookOrigins;
    }),
  ),
).pipe(Layer.provide(layerPublicAccessState));

const layerOrchestrationV2Runtime = RuntimeLayer.layerProduction.pipe(
  Layer.provide(layerScheduledTaskWebhookOrigin),
  Layer.provide(layerScheduledTaskReconcileGate),
  Layer.provide(layerWorkflowTriggerControl),
  Layer.provide(
    WorkflowForge.layer.pipe(
      Layer.provide(layerIssueService),
      Layer.provide(layerPullRequestService),
      Layer.provide(RuntimeLayer.layerProjectService),
    ),
  ),
  // Workflow agent steps read a thread's issue through ThreadIssueService.
  Layer.provide(IssueTrackerRegistry.layer),
  Layer.provide(UsageLimitSources.layerResetFallback),
  Layer.provide(layerTaskFolders),
  Layer.provide(layerCheckpointStore),
  Layer.provide(layerGitWorkflow),
  Layer.provide(
    RunFinalizationService.layerObserver.pipe(
      Layer.provide(ProjectionStoreV2.layer),
      Layer.provide(layerPullRequestService),
      Layer.provide(RuntimeLayer.layerProjectService),
    ),
  ),
);

const layerOrchestrationApplication = Layer.merge(
  CheckpointDiffQuery.layer,
  NativeChildWorkQuery.layer,
).pipe(Layer.provideMerge(layerCheckpointStore), Layer.provideMerge(layerOrchestrationV2Runtime));

const layerThreadSettlementWorker = Layer.effectDiscard(
  ThreadSettlementService.make.pipe(Effect.flatMap((service) => service.start())),
).pipe(Layer.provide(layerPullRequestService), Layer.provide(ProjectionStoreV2.layer));

const layerIdleCompactionWorker = Layer.effectDiscard(
  IdleCompactionService.make.pipe(Effect.flatMap((service) => service.start())),
).pipe(Layer.provide(ProjectionStoreV2.layer));

const layerBrowserUseSessionWorker = Layer.effectDiscard(
  BrowserUseSessionReactor.make.pipe(Effect.flatMap((reactor) => reactor.start())),
);

const layerCodeModeThreadWorker = Layer.effectDiscard(
  CodeModeThreadReactor.make.pipe(Effect.flatMap((reactor) => reactor.start())),
);

const layerThreadTitleRefreshWorker = Layer.effectDiscard(
  ThreadTitleRefreshService.make.pipe(Effect.flatMap((service) => service.start())),
).pipe(Layer.provide(ProjectionStoreV2.layer));

const layerBackgroundCompactionWorker = Layer.effectDiscard(
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const service = yield* BackgroundCompactionService.make;
    yield* service.start(orchestrator.streamDomainEvents);
  }),
).pipe(Layer.provide(ProjectionStoreV2.layer));

const layerThreadPullRequestWorker = Layer.effectDiscard(
  ThreadPullRequestService.make.pipe(Effect.flatMap((service) => service.start())),
).pipe(Layer.provide(layerPullRequestService));

const layerProviderInstallationRefresh = Layer.effectDiscard(
  Effect.gen(function* () {
    const antigravity = yield* AntigravityInstallation.AntigravityInstallation;
    const codex = yield* CodexInstallation.CodexInstallation;
    const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const providers = yield* ProviderRegistry.ProviderRegistry;
    yield* Stream.merge(
      antigravity.changes.pipe(
        Stream.changesWith((a, b) => a.installedVersion === b.installedVersion),
        Stream.drop(1),
      ),
      codex.changes.pipe(
        Stream.changesWith((a, b) => a.installedVersion === b.installedVersion),
        Stream.drop(1),
      ),
    ).pipe(
      Stream.runForEach((state) =>
        instances.listInstances.pipe(
          Effect.flatMap((entries) =>
            Effect.forEach(
              entries.filter((instance) => instance.driverKind === state.driver),
              (instance) => providers.refreshInstance(instance.instanceId),
              { discard: true },
            ),
          ),
        ),
      ),
      Effect.forkScoped,
    );
  }),
);

// The desktop app and the background service start the server again after it exits.
const layerServerRestart = Layer.effect(
  DatabaseStorage.ServerRestart,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const launcher = yield* ServiceLauncherClient.ServiceLauncherClient;
    // As in runServerCommand, only the desktop app passes a bootstrap token; `serve --mode desktop` by hand has no supervisor.
    const desktopLaunched = config.mode === "desktop" && config.desktopBootstrapToken !== undefined;
    if (!desktopLaunched && !launcher.managed) return null;
    // Stop as a SIGTERM would: runMain's listener interrupts the server, so its shutdown path runs.
    return Effect.sync(() => void process.emit("SIGTERM"));
  }),
);

const layerRuntimeCoreDependenciesBase = Layer.mergeAll(
  HostHardware.layer.pipe(Layer.provide(ProjectStore.layer), Layer.provide(ProcessRunner.layer)),
  layerThreadSettlementWorker,
  layerIdleCompactionWorker,
  layerBrowserUseSessionWorker,
  layerCodeModeThreadWorker,
  layerThreadTitleRefreshWorker,
  StorageCleanup.layer.pipe(
    Layer.provide(Layer.merge(ProjectionStoreV2.layer, RuntimeLayer.layerCheckpointRefCleanup)),
  ),
  DatabaseStorage.layer.pipe(
    Layer.provide(ProjectionMaintenance.layer),
    Layer.provide(layerServerRestart),
  ),
  layerThreadPullRequestWorker,
  KeepAwake.layer,
  Layer.effectDiscard(
    Effect.gen(function* () {
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      yield* saveUptime(secrets).pipe(
        Effect.repeat(Schedule.spaced("5 minutes")),
        Effect.forkScoped,
      );
    }),
  ).pipe(Layer.provide(ServerSecretStore.layer)),
  Layer.effectDiscard(
    Effect.gen(function* () {
      const service = yield* PullRequestSyncReactor.PullRequestSyncReactor;
      yield* service.start();
    }),
  ).pipe(
    Layer.provideMerge(PullRequestSyncReactor.layer),
    Layer.provide(layerPullRequestService),
    Layer.provide(ProjectionStoreV2.layer),
  ),
  Layer.effectDiscard(
    Effect.gen(function* () {
      const service = yield* PullRequestWatchReactor.PullRequestWatchReactor;
      yield* service.start();
    }),
  ).pipe(
    Layer.provideMerge(PullRequestWatchReactor.layer),
    Layer.provide(layerPullRequestService),
    Layer.provide(ProjectionStoreV2.layer),
  ),
  Layer.effectDiscard(
    Effect.gen(function* () {
      const service = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
      yield* service.start();
    }),
  ).pipe(Layer.provide(DelegatedTaskQuestionReactor.layer), Layer.provide(ProjectionStoreV2.layer)),
  Layer.effectDiscard(
    Effect.gen(function* () {
      yield* (yield* OrchestrationMilestones.OrchestrationMilestones).start();
    }),
  ).pipe(Layer.provide(OrchestrationMilestones.layer), Layer.provide(ProjectionStoreV2.layer)),
  Layer.effectDiscard(
    Effect.gen(function* () {
      const service = yield* PushNotifications.PushNotifications;
      yield* service.start();
    }),
  ).pipe(
    Layer.provideMerge(PushNotifications.layer),
    // The same links the routes below use, by layer memoization.
    Layer.provide(PushActivityRelay.layer.pipe(Layer.provide(PeerLinks.layer))),
    Layer.provide(PushGatewayClient.layer),
    Layer.provide(PushSigningKey.layer),
    Layer.provide(PushDevices.layer),
  ),
  ProviderUsageLimitsIngestion.layer,
  ProviderPoolResetSniper.layer,
  layerProviderInstallationRefresh,
  layerProviderHostPathRefresh,
  ProviderInstallation.layer,
  Layer.effectDiscard(ProjectSettingsOverrideSweep.sweep),
  McpStartupFailureClearing.layer,
).pipe(
  Layer.provideMerge(layerOrchestrationApplication),
  // One hub, which the feeders above and the workflow store inside the runtime publish to.
  Layer.provideMerge(
    Layer.merge(
      MilestoneHub.layer,
      ProviderPoolRouter.layer.pipe(Layer.provide(ProviderHostLive.layer)),
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(layerTaskFolders, LayoutCommandApprovalWrites.layer)),
  Layer.provideMerge(RuntimeLayer.layerEventInfrastructure),
  // Settlement registers queued settle scripts in PendingSettleScripts; storage cleanup reads them.
  Layer.provideMerge(
    Layer.mergeAll(ProjectStore.layer, ThreadSearch.layer, PendingSettleScripts.layer),
  ),
  // Above the settings it writes when a theme is applied.
  Layer.provideMerge(EnvironmentTheme.layer),
  // Installed plugins (their servers and copies for sessions, their rules for instructions).
  Layer.provideMerge(layerPlugins.pipe(Layer.provideMerge(layerServerSettings))),
  Layer.provideMerge(layerSourceControlProviderRegistry),
  Layer.provideMerge(layerGit),
  Layer.provideMerge(layerVcs),
  Layer.provideMerge(
    Layer.mergeAll(
      layerTerminal,
      layerPreview,
      layerDevice,
      layerComputer,
      layerBrowserUse,
      layerCodeModeUiSessions,
      RemoteDesktop.layer,
    ),
  ),
  Layer.provideMerge(HistoryReads.layer.pipe(Layer.provideMerge(layerPersistence))),
  Layer.provideMerge(Layer.mergeAll(Keybindings.layer, UsageLimitSources.layer)),
  Layer.provideMerge(ProviderRegistry.layer),
  // Below ProviderRegistry so snapshots carry live poolHealth summaries and stream updates.
  Layer.provideMerge(
    Layer.mergeAll(
      PoolHealthTracker.layer.pipe(Layer.provide(SqlitePersistence.layerConfig)),
      ProviderInstanceRegistryHydration.layer.pipe(
        Layer.provide(SqlitePersistence.layerConfig),
        Layer.provide(layerNativeTelemetry),
      ),
    ),
  ),
  // One gate for the server, below hydration so the Claude adapter sees it: layers memoize by
  // reference, so the runtime layer shares it.
  Layer.provideMerge(ProviderInstallationGate.layer),
  // Provider hydration builds the Claude runner, which reports agents to the same scanner the
  // terminal and preview layers share.
  Layer.provideMerge(layerPortScanner),
  Layer.provideMerge(
    Layer.mergeAll(
      AntigravityInstallation.AntigravityInstallation.layer.pipe(
        Layer.provide(layerServerSettings),
      ),
      CodexInstallation.CodexInstallation.layer,
      VendorCliInstallation.layer,
    ),
  ),
);

const layerRuntimeCoreDependencies = layerRuntimeCoreDependenciesBase.pipe(
  Layer.provideMerge(layerPtyAdapter),
  Layer.provideMerge(AcpRegistrySupport.layerFromHost.pipe(Layer.provide(ProviderHostLive.layer))),
  Layer.provideMerge(
    Layer.mergeAll(
      layerProviderEventLoggers.pipe(Layer.provide(layerServerSettings)),
      ModelManifest.layerModelCatalog.pipe(Layer.provideMerge(ModelManifest.layer)),
      ResetCreditCoordinator.layer,
      ProviderLatestVersions.layer,
      McpProviderSessions.layer,
      // Drivers deliver Onicode's skills, and the provider registry lists them.
      SkillDelivery.layer,
      SkillStore.layer.pipe(Layer.provideMerge(SkillFetcher.layer)),
      // agy's direct pull_request_create asks about push hooks on its own card.
      CodeModeGrants.layer,
      // Drivers wait on it and the /mcp auth middleware above hydration marks it.
      McpBridgeReadiness.layer,
      // The call journal behind `oni.exec.calls`; rollback and cleanup read it below hydration.
      CodeModeStateStore.layer.pipe(Layer.provide(SqlitePersistence.layerConfig)),
      // Drivers read push targets and hooks below hydration; GitManager is built above it.
      PullRequestPushTarget.layer.pipe(
        Layer.provide(Layer.mergeAll(ProjectionStoreV2.layer, ProjectStore.layer)),
        Layer.provide(layerServerSettings),
        Layer.provideMerge(GitVcsDriver.layer),
      ),
    ),
  ),
  Layer.provideMerge(
    OpenCodeRuntime.layer.pipe(
      Layer.provide(
        Layer.unwrap(
          Effect.gen(function* () {
            const config = yield* ServerConfig.ServerConfig;
            return OpenCodeServerLedger.layer({ stateDir: config.stateDir });
          }),
        ),
      ),
    ),
  ),
  // Turn starts, steers, the /mcp tools and Settings share one store and its caches.
  Layer.provideMerge(
    MemoryServiceLive.layer.pipe(
      Layer.provideMerge(MemoryStore.layer),
      Layer.provide(MemoryProjects.layer.pipe(Layer.provide(RuntimeLayer.layerProjectService))),
      // The same instance turn start reads, so a promoted note reaches the next turn.
      Layer.provide(RuntimeLayer.layerInstructionsService),
      Layer.provide(GitVcsDriver.layer),
    ),
  ),
  Layer.provideMerge(layerWorkspace),
  Layer.provideMerge(ProjectEnrichmentService.layer),
  Layer.provideMerge(Layer.mergeAll(NativeAppIconResolver.layer, layerProjectFaviconResolver)),
  Layer.provideMerge(layerRepositoryIdentityResolver),
  Layer.provideMerge(CodexManagedTokenBroker.layer),
  Layer.provideMerge(layerServerEnvironment),
  Layer.provideMerge(layerServerVersionPolicy),
  // Agent sign-ins: begun over HTTP, answered over WebSocket, one instance for both.
  Layer.provideMerge(McpOAuth.layer),
  Layer.provideMerge(layerAuth),
  Layer.provideMerge(Layer.mergeAll(AssetSigner.layer, WorkspacePreviewRevisions.layer)),
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(layerPublicAccessState),
  Layer.provideMerge(layerWorkflowTriggerControl),
  Layer.provideMerge(layerReconcileGateSlot),
);

const layerRuntimeDependencies = layerProfileSyncRuntime.pipe(
  Layer.provideMerge(layerRuntimeCoreDependencies),
  Layer.provideMerge(layerUsage),
  Layer.provideMerge(layerBackground),
  // The same layer the event sink uses; memoized, subscriptions and batch ranking share it.
  Layer.provideMerge(ThreadViewers.layer),
  Layer.provideMerge(layerResourceDiagnostics),
  Layer.provideMerge(TraceDiagnostics.layer),
  Layer.provideMerge(TriageService.layer.pipe(Layer.provide(GitVcsDriver.layer))),
  Layer.provideMerge(layerExternalLauncher),
  Layer.provideMerge(RemoteOpenTargets.layer),
  Layer.provideMerge(DirectEndpoints.layer.pipe(Layer.provide(layerServerEnvironment))),
  Layer.provideMerge(ServerLifecycleEvents.layer),
  // GitVcsDriver.layer is memoized and some of its build sites live outside this file, so the
  // fetch interval goes in context here, before the first build captures it.
  Layer.provideMerge(VcsAutomaticFetchInterval.layer.pipe(Layer.provide(layerServerSettings))),
  Layer.provide(NetService.layer),
);

const layerCommandReadiness = HttpRouter.middleware(
  (httpEffect) =>
    Effect.flatMap(ServerRuntimeStartup.ServerRuntimeStartup, (startup) =>
      startup.awaitCommandReady.pipe(Effect.orDie, Effect.andThen(httpEffect)),
    ),
  { global: true },
);

const layerMcpSignInNotices = McpSignInNotices.layer.pipe(
  Layer.provide(
    Layer.mergeAll(ProjectionStoreV2.layer, RuntimeLayer.layerEventSink, IdAllocator.layer),
  ),
);

const layerMakeRoutes = Layer.mergeAll(
  Layer.mergeAll(
    HttpApiBuilder.layer(EnvironmentHttpApi).pipe(
      Layer.provide(AuthHttp.layer),
      Layer.provide(McpOAuthHttp.layer),
      Layer.provide(PeerClientPairingHttp.layer.pipe(Layer.provide(PeerClientPairing.layerIssuer))),
      Layer.provide(OrchestrationHttp.layer),
      Layer.provide(PullRequestHttp.layer),
      Layer.provide(PreviewHttp.layer.pipe(Layer.provide(ThreadBrowser.layer))),
      Layer.provide(ProjectHttp.layer),
      Layer.provide(speechHttpApiLayer),
      Layer.provide(PushHttp.layer),
      Layer.provide(ServerHttp.layerServerEnvironmentHttpApi),
      Layer.provide(WebhookRoute.layer),
      Layer.provide(AuthHttp.layerAuthenticatedAuth),
      Layer.provide(ServerHttp.layerApiBodyLimit),
    ),
    ServerHttp.layerOtlpTracesProxyRoute,
    ServerHttp.layerDesktopReadinessProofRoute,
    ServerHttp.layerAssetRoute,
    ServerHttp.layerAttachmentUploadRoute,
    ServerHttp.layerProfileSyncRoute,
    ServerHttp.layerProfileSyncPersistentRoute,
    ServerHttp.layerProfilePipeRoute,
    ServerHttp.layerProfileSyncVouchExchangeRoute,
    LinkThreadHttp.layer,
    DeviceHubProxy.layer,
    ServerBrowserStream.routeLayer,
    PanelCdpHost.layerBackend,
    PreviewTunnel.routeLayer,
    // One runner for the server, shared with ProviderAutoUpdate so auto-updates queue behind manual ones.
    Ws.layer,
    speechStreamRouteLayer,
    SpeechSynthesisStreams.speechSynthesisAudioRouteLayer,
  ),
  UpstreamMcpPolicyWatch.layer,
  McpHttpServer.layer.pipe(
    Layer.provide(CodeModeLayer.layerMcpSide),
    // A script's 401 from the user's server shows a Sign in notice in its thread.
    Layer.provide(layerMcpSignInNotices),
    Layer.provide(ProviderAdapterRegistry.layerFromProviderInstanceRegistry),
    Layer.provide(McpOAuth.layerMcpClientAuthenticator),
    Layer.provide(ProjectionStoreV2.layer),
  ),
  // Follows delegated tasks running in linked environments, including after a restart.
  Layer.effectDiscard(
    RemoteDelegation.RemoteDelegation.pipe(Effect.flatMap((remote) => remote.start())),
  ),
  // Runs moves that waited for a turn to end, and settles any a restart cut short.
  Layer.effectDiscard(
    ThreadHandoff.ThreadHandoff.pipe(Effect.flatMap((handoff) => handoff.start_())),
  ),
  // Warm editor discovery on startup so the first client snapshot usually carries editors already.
  Layer.effectDiscard(
    ExternalLauncher.ExternalLauncher.pipe(
      Effect.flatMap((launcher) =>
        ServerActivation.forkParked(
          launcher.resolveAvailableEditors().pipe(
            Effect.flatMap((editors) =>
              editors.includes("file-manager")
                ? launcher.resolveFileManagerRevealKind().pipe(Effect.asVoid)
                : Effect.void,
            ),
            Effect.ignore,
          ),
        ),
      ),
    ),
  ),
  // Shares the WebSocket's ProviderMaintenanceRunner, so its updates queue behind manual ones.
  ProviderAutoUpdate.layer,
)
  .pipe(
    Layer.provide(ProviderMaintenanceRunner.layer),
    Layer.provide(
      PullRequestReviewGuideService.layer.pipe(Layer.provide(PullRequestReviewGuides.layer)),
    ),
    // delegate_task to a linked environment, from /mcp and the follower above.
    Layer.provide(RemoteDelegation.layer.pipe(Layer.provide(ProjectionStoreV2.layer))),
    // Links agents ask for: shown in a thread from /mcp, answered over WebSocket.
    Layer.provide(PeerLinkRequests.layer),
  )
  .pipe(
    // Moving a thread to a linked environment, from Settings, menus and agents,
    // and applying one moved here (oni_thread_import).
    Layer.provide(
      Layer.merge(
        ThreadHandoff.layer.pipe(Layer.provide(ProjectionStoreV2.layer)),
        HandoffImport.layer,
      ).pipe(Layer.provideMerge(HandoffGit.layer)),
    ),
    // Share the service so HTTP/WS clients single-flight reads and invalidate each other's cached patches.
    Layer.provide(layerPullRequestService),
    Layer.provide(layerThreadIssueService),
    Layer.provide(layerIssueService),
    // The same activity instance RunExecutionService reports to, by layer memoization.
    Layer.provide(
      ServerBrowser.layer.pipe(
        Layer.provide(Layer.merge(DesktopBrowserChannel.layer, PreviewAgentActivity.layer)),
      ),
    ),
    Layer.provide(PreviewBrowser.layer),
    // The instance browser use hands its sessions, by layer memoization.
    Layer.provide(PanelCdpHost.layer),
    // Tailnet devices and sign-in, shared by the descriptor, /oauth/token and WebSocket.
    Layer.provide(TailnetAccess.layer),
    // Links to other environments, shared by clients (WebSocket) and agents (/mcp).
    Layer.provide(
      Layer.mergeAll(PeerForwarding.layer, PeerThreadRelay.layer, PeerClientPairing.layer).pipe(
        Layer.provideMerge(PeerMcpClient.layer),
        Layer.provideMerge(PeerLinks.layer),
      ),
    ),
    // Grouped because `.pipe` is only typed up to 20 steps.
    Layer.provide(
      SpeechSynthesisStreams.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            SpeechService.layer.pipe(
              Layer.provide(layerServerSettings),
              Layer.provide(SpeechCleanupTagger.layer),
            ),
            SpeechAligner.layer.pipe(Layer.provideMerge(LocalSpeechSynthesis.layer)),
            MathSpeech.layer,
          ).pipe(Layer.provide(SpeechModelStore.layer)),
        ),
      ),
    ),
    Layer.provide(OpenRouterSignIn.layer.pipe(Layer.provideMerge(CloudSpeech.layer))),
    Layer.provide(layerServerSettings),
    Layer.provide(PreviewAutomationBroker.layer),
    Layer.provide(ServerSelfUpdate.layer.pipe(Layer.provide(layerDesktopAppUpdate))),
    Layer.provide(layerCommandReadiness),
    Layer.provide(ServerHttp.layerApiCors),
    Layer.provide(ServerHttp.layerHttpCompression),
    Layer.provide(ServerHttp.layerUnloggedSignedRequests),
  );

const layerMakeServer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    // Before anything opens the database: one server per Onicode home.
    const ownership = yield* ServerOwnership.acquireServerOwnership(config.serverRuntimeStatePath, {
      clearCrashedRecord: true,
    });
    const activation = yield* Deferred.make<void>();
    const awaitActivation = Deferred.await(activation);
    const layerActivation = Layer.succeed(ServerActivation.ServerActivation, awaitActivation);
    const runtimeStateParked = yield* Deferred.make<void>();
    const tailscaleParked = yield* Deferred.make<void>();
    const tailscaleServePublished = yield* Deferred.make<boolean>();
    const routesReady = yield* Deferred.make<void>();
    const layerLauncher = ServiceLauncherClient.layer;

    // fixPath rewrites PATH, so pin the launcher the shell chose before it does.
    const invokedAs = (yield* resolveLauncherPath) ?? (yield* HostProcess.InvokedAs);
    // Before fixPath: its login shell probe inherits PATH.
    yield* pointServicePathAtRuntime(config.baseDir, packageJson.version);
    yield* fixPath({ shellEnvironmentPrepared: config.shellEnvironmentPrepared });

    const layerHttpListening = Layer.effectDiscard(
      Effect.gen(function* () {
        yield* HttpServer.HttpServer;
        const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
        yield* startup.markHttpListening;
      }),
    );
    const layerDesktopReadySignal = Layer.effectDiscard(
      Effect.gen(function* () {
        const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
        const receiver = yield* DesktopTelemetryReceiver.DesktopTelemetryReceiver;
        yield* startup.awaitCommandReady.pipe(
          Effect.andThen(receiver.announceServerReady),
          Effect.ignore,
          Effect.forkScoped,
        );
      }),
    );
    const layerRuntimeState = Layer.effectDiscard(
      Effect.gen(function* () {
        yield* Deferred.succeed(runtimeStateParked, undefined).pipe(Effect.orDie);
        yield* awaitActivation;
        const server = yield* HttpServer.HttpServer;
        const address = server.address;
        if (typeof address === "string" || !("port" in address)) {
          return;
        }

        const launcher = yield* ServiceLauncherClient.ServiceLauncherClient;
        const state = yield* makePersistedServerRuntimeState({
          config,
          port: address.port,
          serviceManaged: launcher.managed,
          managedPolicy: yield* ManagedPolicy.loadedPolicy(yield* ManagedPolicy.ManagedPolicy),
        });
        // A failed write must stay eligible for the next identical reachability check.
        let published: typeof state | undefined;
        const publish = Effect.fn("Server.publishRuntimeState")(
          function* (next: typeof state) {
            if (Equal.equals(published, next)) return;
            yield* ownership.publish(next);
            published = next;
          },
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to persist server runtime state", { cause }),
          ),
        );
        yield* publish(state);

        // The CLI can read this machine's public address without creating a client session.
        const publicAccess = yield* PublicAccess.PublicAccess;
        const serverSettings = yield* ServerSettings.ServerSettingsService;
        const settingsChanges = yield* serverSettings.subscribeChanges;
        const publishPublicOrigin = Effect.gen(function* () {
          const [origin, settings] = yield* Effect.all([
            publicAccess.origin,
            serverSettings.getSettings.pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Failed to read server settings for runtime state", {
                  cause,
                }).pipe(Effect.as(null)),
              ),
            ),
          ]);
          const publicOrigin =
            settings?.publicAgentsEnabled === true && origin !== null ? origin : undefined;
          yield* publish(publicOrigin !== undefined ? { ...state, publicOrigin } : state);
        });
        yield* publishPublicOrigin;
        yield* Stream.merge(publicAccess.changes, settingsChanges).pipe(
          Stream.runForEach(() => publishPublicOrigin),
          Effect.forkScoped,
        );
      }),
    );
    const layerTailscaleServe = config.tailscaleServeEnabled
      ? Layer.effectDiscard(
          Effect.gen(function* () {
            yield* Deferred.succeed(tailscaleParked, undefined).pipe(Effect.orDie);
            yield* awaitActivation;
            yield* Effect.gen(function* () {
              const server = yield* HttpServer.HttpServer;
              const address = server.address;
              if (typeof address === "string" || !("port" in address)) {
                return false;
              }
              const receiver = yield* DesktopTelemetryReceiver.DesktopTelemetryReceiver;
              return yield* manageTailscaleServe({
                localPort: address.port,
                servePort: config.tailscaleServePort,
                localHost: loopbackUrlHostForAddress(address),
                onProblem: (message) =>
                  receiver.reportTailscaleServeProblem(message).pipe(Effect.ignore),
              });
            }).pipe(
              Effect.onExit((exit) =>
                Deferred.succeed(tailscaleServePublished, Exit.isSuccess(exit) && exit.value),
              ),
            );
          }),
        ).pipe(Layer.provide(NetService.layer))
      : Layer.empty;
    // Funnel forwards only to this listener, never to the main one, whose loopback trust it would
    // otherwise inherit. It hands the main router only the public paths, as public requests, and
    // follows the public access settings from activation until shutdown.
    const mainRouter = yield* Deferred.make<HttpRouter.HttpRouter>();
    const layerCaptureRouter = Layer.effectDiscard(
      HttpRouter.HttpRouter.pipe(Effect.flatMap((router) => Deferred.succeed(mainRouter, router))),
    );
    const layerPublicAccess = Layer.effectDiscard(
      Effect.forkScoped(
        Effect.gen(function* () {
          yield* awaitActivation;
          // Taken after the build, so every global middleware is in it. Route failures are
          // untyped there; as defects the server still answers them with a 500.
          // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context
          const app = (yield* Deferred.await(mainRouter)).asHttpEffect().pipe(Effect.orDie);
          // Traced like the main listener, so no span holds a webhook token.
          yield* PublicAccess.run(app).pipe(
            Effect.provideService(HttpMiddleware.TracerDisabledWhen, ServerHttp.isUntracedRequest),
          );
        }).pipe(
          Effect.catchCause((cause) => Effect.logWarning("Public access stopped", { cause })),
        ),
      ),
    );

    const layerRuntimeServices = ServerRuntimeStartup.layerWithOptions({
      activate: Deferred.succeed(activation, undefined).pipe(Effect.asVoid),
      abort: (error) => Deferred.die(activation, error).pipe(Effect.asVoid),
      awaitTailscaleServePublished: Deferred.await(tailscaleServePublished),
      awaitAuxiliaryParked: Effect.all(
        [
          Deferred.await(runtimeStateParked),
          Deferred.await(routesReady),
          ...(config.tailscaleServeEnabled ? [Deferred.await(tailscaleParked)] : []),
        ],
        { concurrency: "unbounded" },
      ).pipe(Effect.asVoid),
    }).pipe(Layer.provideMerge(layerRuntimeDependencies), Layer.provide(layerLauncher));

    const layerRoutes = HttpRouter.serve(
      Layer.merge(layerMakeRoutes, layerCaptureRouter).pipe(Layer.provide(layerLauncher)),
      {
        disableLogger: !config.logWebSocketEvents,
        routerConfig: HTTP_ROUTER_CONFIG,
      },
    ).pipe(
      withUntracedRequests,
      withRootRequestSpans,
      Layer.tap(() => Deferred.succeed(routesReady, undefined).pipe(Effect.orDie)),
    );
    const layerServerApplication = Layer.mergeAll(
      // Discard unused forks before runtime shutdown closes the provider connections.
      layerBackgroundCompactionWorker,
      layerRoutes,
      layerHttpListening,
      layerDesktopReadySignal,
      layerRuntimeState.pipe(Layer.provide(layerLauncher)),
      layerPublicAccess,
      HeapSnapshot.layer,
    );

    return layerServerApplication.pipe(
      Layer.provide(layerTailscaleFunnel),
      Layer.provideMerge(layerRuntimeServices),
      // Serve and session recovery can shut down together while the HTTP listener still owns its port.
      Layer.merge(layerTailscaleServe.pipe(Layer.provide(layerDesktopTelemetryReceiver))),
      // Code mode's connections to the user's MCP servers: the runtime above primes them, and they
      // sign in with Onicode's OAuth client below.
      Layer.provideMerge(UpstreamMcpPool.layer.pipe(Layer.provideMerge(UpstreamMcpTypings.layer))),
      Layer.provideMerge(
        McpClientOAuth.layer.pipe(
          Layer.provide(ServerSecretStore.layer),
          Layer.provide(layerMcpOAuthSyncCoordinator),
        ),
      ),
      Layer.provideMerge(AgentMcpServers.layer),
      Layer.provideMerge(RepositoryMcpServers.layer.pipe(Layer.provide(layerServerSettings))),
      Layer.provideMerge(McpServerIcons.layer),
      Layer.provideMerge(McpSessionRegistry.layer.pipe(Layer.provide(layerServerEnvironment))),
      // Below every reader: drivers, rollback and the model context all see one instance.
      Layer.provideMerge(
        Layer.mergeAll(
          CodeModeDirs.layer.pipe(Layer.provideMerge(CodeModeDocs.layer)),
          CodeModeLiveProgress.layer,
          HubExecControl.layer,
          // Provider session start warms the script runtime the MCP side registers here.
          CodeModeWarmup.layer,
          // Shared by code mode's runner and browser use's OBU worker so they never race installs.
          BunBinary.layer,
        ),
      ),
      Layer.provide(layerActivation),
      Layer.provideMerge(layerHttpServer),
      Layer.provide(DatabaseMigrationProgress.layer),
      Layer.provide(layerApplicationObservability),
      Layer.provideMerge(FetchHttpClient.layer),
      Layer.provide(VcsProcess.layer),
      Layer.provideMerge(AgentScopeLive.layer),
      Layer.provideMerge(layerPlatformServices),
      Layer.provideMerge(FeatureFlags.layer),
      Layer.provide(Layer.succeed(HostProcess.InvokedAs, invokedAs)),
    );
  }),
).pipe(Layer.provide(ProcessRunner.layer));

export const runServer = Layer.launch(
  // For the layers above whose spawner requirement is not met by one of them.
  layerMakeServer.pipe(
    Layer.provide(ProcessLauncher.layerServer.pipe(Layer.provide(layerSpawner))),
  ),
);
