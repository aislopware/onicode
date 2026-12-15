import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as AcpRegistryRuntimeCoordinator from "@onicode/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as AcpRegistrySupport from "@onicode/provider-acp-registry/server/AcpRegistrySupport";
import * as McpProviderSessions from "@onicode/provider-core/server/McpProviderSessions";
import * as ProviderLatestVersions from "@onicode/provider-core/server/ProviderLatestVersions";
import * as SecretResolver from "@onicode/secret-provider-core/server/SecretResolver";
import * as FeatureFlags from "@onicode/shared/FeatureFlags";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as AssetSigner from "../src/assets/AssetSigner.ts";
import * as WorkspacePreviewRevisions from "../src/assets/WorkspacePreviewRevisions.ts";
import * as EnvironmentAuth from "../src/auth/EnvironmentAuth.ts";
import * as McpOAuth from "../src/auth/McpOAuth.ts";
import * as PairingGrantStore from "../src/auth/PairingGrantStore.ts";
import * as ServerSecretStore from "../src/auth/ServerSecretStore.ts";
import * as SessionStore from "../src/auth/SessionStore.ts";
import * as BackgroundPolicy from "../src/background/BackgroundPolicy.ts";
import * as BrowserUseService from "../src/browserUse/BrowserUseService.ts";
import * as CheckpointDiffQuery from "../src/checkpointing/CheckpointDiffQuery.ts";
import * as ComputerService from "../src/computer/ComputerService.ts";
import * as ServerConfigModule from "../src/config.ts";
import * as DeviceService from "../src/device/DeviceService.ts";
import * as ProcessDiagnostics from "../src/diagnostics/ProcessDiagnostics.ts";
import * as ProcessResourceMonitor from "../src/diagnostics/ProcessResourceMonitor.ts";
import * as TraceDiagnostics from "../src/diagnostics/TraceDiagnostics.ts";
import * as DirectEndpoints from "../src/environment/DirectEndpoints.ts";
import * as RemoteOpenTargets from "../src/environment/RemoteOpenTargets.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as EnvironmentTheme from "../src/environmentTheme.ts";
import * as GitWorkflowService from "../src/git/GitWorkflowService.ts";
import { InstructionsService } from "../src/instructions/InstructionsService.ts";
import * as IssueService from "../src/issue/IssueService.ts";
import * as IssueTrackerConnections from "../src/issue/IssueTrackerConnections.ts";
import * as Keybindings from "../src/keybindings.ts";
import * as AgentMcpServers from "../src/mcp/AgentMcpServers.ts";
import * as McpAppRequests from "../src/mcpApps/McpAppRequests.ts";
import * as McpSignIn from "../src/mcpApps/McpSignIn.ts";
import * as MemoryService from "../src/memory/MemoryService.ts";
import * as OtlpEndpointCheck from "../src/observability/OtlpEndpointCheck.ts";
import * as CommandOutputHub from "../src/orchestration-v2/CommandOutputHub.ts";
import * as NativeChildWorkQuery from "../src/orchestration-v2/NativeChildWorkQuery.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProviderSessionManager from "../src/orchestration-v2/ProviderSessionManager.ts";
import * as ProviderSessionRequests from "../src/orchestration-v2/ProviderSessionRequests.ts";
import * as PullRequestSyncReactor from "../src/orchestration-v2/PullRequestSyncReactor.ts";
import * as ThreadIssueService from "../src/orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunchService from "../src/orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../src/orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../src/orchestration-v2/ThreadSearch.ts";
import * as ThreadViewers from "../src/orchestration-v2/ThreadViewers.ts";
import * as PeerClientPairing from "../src/peer/PeerClientPairing.ts";
import * as PeerLinkRequests from "../src/peer/PeerLinkRequests.ts";
import * as PeerLinks from "../src/peer/PeerLinks.ts";
import * as PeerThreadRelay from "../src/peer/PeerThreadRelay.ts";
import * as ThreadHandoff from "../src/peer/handoff/ThreadHandoff.ts";
import * as DatabaseStorage from "../src/persistence/DatabaseStorage.ts";
import * as OrchestrationEventStore from "../src/persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as PluginService from "../src/plugins/PluginService.ts";
import * as ManagedPolicy from "../src/policy/ManagedPolicy.ts";
import * as PreviewManager from "../src/preview/Manager.ts";
import * as PortScanner from "../src/preview/PortScanner.ts";
import * as ServerBrowser from "../src/preview/ServerBrowser.ts";
import * as PublicAccess from "../src/publicAccess/PublicAccess.ts";
import * as PushNotifications from "../src/push/PushNotifications.ts";
import * as RemoteDesktop from "../src/remoteDesktop/RemoteDesktop.ts";
import * as HostHardware from "../src/resourceTelemetry/HostHardware.ts";
import * as ServerSelfUpdate from "../src/service/selfUpdate.ts";
import * as SkillFetcher from "../src/skills/SkillFetcher.ts";
import * as SkillStore from "../src/skills/SkillStore.ts";
import * as TailnetAccess from "../src/tailnet/TailnetAccess.ts";
import * as DirectorySearch from "../src/workspace/DirectorySearch.ts";
// oxlint-disable-next-line onicode/no-layout-command-approval-writes -- Test harness provides defaults for Ws.layer.
import * as LayoutCommandApprovalWrites from "../src/workspace/LayoutCommandApprovalWrites.ts";
import * as ExternalLauncher from "../src/process/externalLauncher.ts";
import * as AgentSessionImporter from "../src/project/AgentSessionImporter.ts";
import * as AgentSessionScanner from "../src/project/AgentSessionScanner.ts";
import * as ManagedProjectFolders from "../src/project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../src/project/ProjectCloneTracker.ts";
import * as ProjectEnrichment from "../src/project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../src/project/ProjectFaviconResolver.ts";
import * as ProjectService from "../src/project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../src/project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "../src/project/RepositoryIdentityResolver.ts";
import * as ThreadWorkspaceService from "../src/project/ThreadWorkspaceService.ts";
import * as WorktreeSetupTracker from "../src/project/WorktreeSetupTracker.ts";
import * as AcpRegistrySessions from "../src/provider/AcpRegistrySessions.ts";
import * as AntigravityInstallation from "../src/provider/AntigravityInstallation.ts";
import * as CodexInstallation from "../src/provider/CodexInstallation.ts";
import * as DocumentText from "../src/provider/DocumentText.ts";
import * as ModelManifest from "../src/provider/ModelManifest.ts";
import * as ProviderAuthService from "../src/provider/ProviderAuthService.ts";
import * as ProviderInstanceRegistry from "../src/provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../src/provider/ProviderRegistry.ts";
import * as ProviderInstallation from "../src/provider/providerInstallation.ts";
import * as ProviderMaintenanceRunner from "../src/provider/providerMaintenanceRunner.ts";
import * as PullRequestReviewGuideService from "../src/pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../src/pullRequest/PullRequestService.ts";
import * as HostResources from "../src/resourceTelemetry/HostResources.ts";
import * as ResourceTelemetry from "../src/resourceTelemetry/ResourceTelemetry.ts";
import * as ReviewService from "../src/review/ReviewService.ts";
import * as ScheduledTasks from "../src/scheduledTasks/ScheduledTaskService.ts";
import * as SecretCheck from "../src/secrets/SecretCheck.ts";
import * as SecretRequests from "../src/secrets/SecretRequests.ts";
import * as ServerLifecycleEvents from "../src/serverLifecycleEvents.ts";
import * as ServerRuntimeStartup from "../src/serverRuntimeStartup.ts";
import * as ServerSettings from "../src/serverSettings.ts";
import * as SourceControlDiscovery from "../src/sourceControl/SourceControlDiscovery.ts";
import * as SourceControlRepositoryService from "../src/sourceControl/SourceControlRepositoryService.ts";
import * as SourceControlSignIn from "../src/sourceControl/SourceControlSignIn.ts";
import * as BuiltInDrivers from "../src/sourceControl/builtInDrivers.ts";
import * as StorageCleanup from "../src/storageCleanup.ts";
import * as TerminalManager from "../src/terminal/Manager.ts";
import * as TextGenerators from "../src/textGeneration/TextGenerators.ts";
import * as TriageService from "../src/triage/TriageService.ts";
import * as UsageLimitSources from "../src/usage/UsageLimitSources.ts";
import * as UsageService from "../src/usage/UsageService.ts";
import * as VcsProcess from "../src/vcs/VcsProcess.ts";
import * as VcsProvisioningService from "../src/vcs/VcsProvisioningService.ts";
import * as VcsStatusBroadcaster from "../src/vcs/VcsStatusBroadcaster.ts";
import * as WorkflowRuntime from "../src/workflows/WorkflowRuntime.ts";
import * as Workflows from "../src/workflows/Workflows.ts";
import * as TaskFolders from "../src/workspace/TaskFolders.ts";
import * as WorkspaceEntries from "../src/workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../src/workspace/WorkspaceFileSystem.ts";
import * as WorkspaceFolders from "../src/workspace/WorkspaceFolders.ts";
import * as WorkspacePaths from "../src/workspace/WorkspacePaths.ts";
import { ThreadWorktreeRestore } from "../src/workspace/restoreMissingWorktree.ts";

export const unusedEffect = Effect.die("unused");
export const unusedMethod = () => unusedEffect;
export const unusedStream = Stream.die("unused");
const unusedStreamMethod = () => unusedStream;

export const makeAcpRegistryRuntimeCoordinator = (
  overrides: Partial<AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator["Service"]> = {},
): AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator["Service"] =>
  AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator.of({
    withForegroundStartup: unusedMethod,
    runBackgroundProbe: unusedMethod,
    withSessionMutation: unusedMethod,
    clearAvailableCommands: unusedMethod,
    publishAvailableCommands: unusedMethod,
    getAvailableCommands: unusedMethod,
    watchAvailableCommands: unusedMethod,
    clearLiveConfiguration: unusedMethod,
    clearLiveConfigurationIfRevision: unusedMethod,
    publishLiveConfiguration: unusedMethod,
    getLiveConfiguration: unusedMethod,
    getLiveConfigurationWithRevision: unusedMethod,
    watchLiveConfiguration: unusedMethod,
    requestUrlAuthentication: unusedMethod,
    acceptUrlAuthentication: unusedMethod,
    getUrlAuthAction: unusedMethod,
    watchUrlAuthAction: unusedMethod,
    ...overrides,
  });

export const makeAcpRegistryCatalog = (
  overrides: Partial<AcpRegistrySupport.AcpRegistryCatalog["Service"]> = {},
): AcpRegistrySupport.AcpRegistryCatalog["Service"] =>
  AcpRegistrySupport.AcpRegistryCatalog.of({
    search: unusedMethod,
    prepare: unusedMethod,
    refreshIndex: unusedMethod,
    invalidateIndex: unusedMethod,
    inspect: unusedMethod,
    resolve: unusedMethod,
    uninstallManagedBinary: unusedMethod,
    ...overrides,
  });

export const makeAgentSessionImporter = (
  overrides: Partial<AgentSessionImporter.AgentSessionImporter["Service"]> = {},
): AgentSessionImporter.AgentSessionImporter["Service"] =>
  AgentSessionImporter.AgentSessionImporter.of({
    importRecentAgentThreads: unusedMethod,
    importNativeHistory: unusedMethod,
    ...overrides,
  });

export const makeDirectEndpoints = (
  overrides: Partial<DirectEndpoints.DirectEndpoints["Service"]> = {},
): DirectEndpoints.DirectEndpoints["Service"] =>
  DirectEndpoints.DirectEndpoints.of({
    resolveAvailable: unusedMethod,
    resolve: unusedMethod,
    ...overrides,
  });

export const makeEnvironmentAuth = (
  overrides: Partial<EnvironmentAuth.EnvironmentAuth["Service"]> = {},
): EnvironmentAuth.EnvironmentAuth["Service"] =>
  EnvironmentAuth.EnvironmentAuth.of({
    getDescriptor: unusedMethod,
    getSessionState: unusedMethod,
    exchangeBootstrapCredentialForAccessToken: unusedMethod,
    issueAccessToken: unusedMethod,
    createPairingLink: unusedMethod,
    issuePairingCredential: unusedMethod,
    issueStartupPairingCredential: unusedMethod,
    listPairingLinks: unusedMethod,
    revokePairingLink: unusedMethod,
    issueSession: unusedMethod,
    listSessions: unusedMethod,
    revokeSession: unusedMethod,
    listClientSessions: unusedMethod,
    outsideAgentsForbiddenBy: unusedEffect,
    revokeClientSession: unusedMethod,
    revokeOtherClientSessions: unusedMethod,
    authenticateHttpRequest: unusedMethod,
    authenticateWebSocketUpgrade: unusedMethod,
    issueWebSocketTicket: unusedMethod,
    authenticateMcpClient: unusedMethod,
    revokeMcpClientToken: unusedMethod,
    otherSessionRevocationCount: unusedEffect,
    issueMcpClientSession: unusedMethod,
    consumeMcpApprovalCode: unusedMethod,
    ...overrides,
  });

export const makeExternalLauncher = (
  overrides: Partial<ExternalLauncher.ExternalLauncher["Service"]> = {},
): ExternalLauncher.ExternalLauncher["Service"] =>
  ExternalLauncher.ExternalLauncher.of({
    resolveAvailableEditors: unusedMethod,
    resolveFileManagerRevealKind: unusedMethod,
    resolveSettledAvailableEditors: unusedMethod,
    resolveSettledFileManagerRevealKind: unusedMethod,
    launchEditor: unusedMethod,
    ...overrides,
  });

export const makeGitWorkflowService = (
  overrides: Partial<GitWorkflowService.GitWorkflowService["Service"]> = {},
): GitWorkflowService.GitWorkflowService["Service"] =>
  GitWorkflowService.GitWorkflowService.of({
    repositoryRoot: unusedMethod,
    hasCommit: unusedMethod,
    hasRefNamed: unusedMethod,
    status: unusedMethod,
    localStatus: unusedMethod,
    currentBranch: unusedMethod,
    upstreamDivergence: unusedMethod,
    remoteStatus: unusedMethod,
    invalidateLocalStatus: unusedMethod,
    invalidateRemoteStatus: unusedMethod,
    readStatusRefreshRefs: unusedMethod,
    readStatusPoll: unusedMethod,
    readRefSnapshot: unusedMethod,
    invalidateStatus: unusedMethod,
    headPath: unusedMethod,
    pullCurrentBranch: unusedMethod,
    pullCurrentBranchWhenIdle: unusedMethod,
    checkWorktreeSource: unusedMethod,
    settleIndexRefresh: unusedMethod,
    runStackedAction: unusedMethod,
    resolvePullRequest: unusedMethod,
    preparePullRequestThread: unusedMethod,
    listRefs: unusedMethod,
    createWorktree: unusedMethod,
    updateWorktreeSubmodules: unusedMethod,
    listLocalBranchNames: unusedMethod,
    fetchRemote: unusedMethod,
    remoteExists: unusedMethod,
    remoteBranchExists: unusedMethod,
    resolvePrimaryRemoteName: unusedMethod,
    resolvePublishedBranchRef: unusedMethod,
    resolveRemoteTrackingCommit: unusedMethod,
    resolveWorktreeBaseRemote: unusedMethod,
    fetchWorktreeBaseCommit: unusedMethod,
    resolveDefaultBranchName: unusedMethod,
    removeWorktree: unusedMethod,
    pruneWorktrees: unusedMethod,
    deleteLocalBranch: unusedMethod,
    createRef: unusedMethod,
    switchRef: unusedMethod,
    renameBranch: unusedMethod,
    ...overrides,
  });

export const makeManagedProjectFolders = (
  overrides: Partial<ManagedProjectFolders.ManagedProjectFolders["Service"]> = {},
): ManagedProjectFolders.ManagedProjectFolders["Service"] =>
  ManagedProjectFolders.ManagedProjectFolders.of({
    scratchRoot: unusedEffect,
    settledScratchRoot: unusedEffect,
    ensureScratchProject: unusedEffect,
    isScratchProject: unusedMethod,
    folderForThread: unusedMethod,
    namedProjectsRoot: "/unused",
    createNamedProject: unusedMethod,
    ...overrides,
  });

export const makePairingGrantStore = (
  overrides: Partial<PairingGrantStore.PairingGrantStore["Service"]> = {},
): PairingGrantStore.PairingGrantStore["Service"] =>
  PairingGrantStore.PairingGrantStore.of({
    issueOneTimeToken: unusedMethod,
    listActive: unusedMethod,
    streamChanges: unusedStream,
    revoke: unusedMethod,
    revokeUnspent: unusedMethod,
    consume: unusedMethod,
    ...overrides,
  });

export const makeProjectEnrichmentService = (
  overrides: Partial<ProjectEnrichment.ProjectEnrichmentService["Service"]> = {},
): ProjectEnrichment.ProjectEnrichmentService["Service"] =>
  ProjectEnrichment.ProjectEnrichmentService.of({
    peek: unusedMethod,
    request: unusedMethod,
    getAvailable: unusedMethod,
    readRepositoryIdentity: unusedMethod,
    invalidate: unusedMethod,
    refreshRepositoryIdentity: unusedMethod,
    subscribeChanges: unusedEffect,
    ...overrides,
  });

export const makeProjectService = (
  overrides: Partial<ProjectService.ProjectService["Service"]> = {},
): ProjectService.ProjectService["Service"] =>
  ProjectService.ProjectService.of({
    create: unusedMethod,
    bootstrap: unusedMethod,
    update: unusedMethod,
    finishClone: unusedMethod,
    delete: unusedMethod,
    getById: unusedMethod,
    getByWorkspaceRoot: unusedMethod,
    workspaceScanDirectory: unusedMethod,
    snapshot: unusedEffect,
    listPage: unusedMethod,
    getShell: unusedMethod,
    listShells: unusedMethod,
    topologyRevision: unusedEffect,
    ...overrides,
  });

export const makeProjectStoreV2 = (
  overrides: Partial<ProjectStore.ProjectStoreV2["Service"]> = {},
): ProjectStore.ProjectStoreV2["Service"] =>
  ProjectStore.ProjectStoreV2.of({
    apply: unusedMethod,
    get: unusedMethod,
    list: unusedMethod,
    findActiveByWorkspaceRoot: unusedMethod,
    getShell: unusedMethod,
    listShells: unusedMethod,
    ...overrides,
  });

export const makeProviderInstanceRegistry = (
  overrides: Partial<ProviderInstanceRegistry.ProviderInstanceRegistry["Service"]> = {},
): ProviderInstanceRegistry.ProviderInstanceRegistry["Service"] =>
  ProviderInstanceRegistry.ProviderInstanceRegistry.of({
    getInstance: unusedMethod,
    listInstances: unusedEffect,
    listUnavailable: unusedEffect,
    streamChanges: unusedStream,
    subscribeChanges: unusedEffect,
    ...overrides,
  });

export const makeProviderRegistry = (
  overrides: Partial<ProviderRegistry.ProviderRegistry["Service"]> = {},
): ProviderRegistry.ProviderRegistry["Service"] =>
  ProviderRegistry.ProviderRegistry.of({
    getProviders: unusedEffect,
    refresh: unusedMethod,
    refreshInstance: unusedMethod,
    reloadSecretsAndRefresh: unusedMethod,
    applySecretAndRefresh: unusedMethod,
    prepareUpdate: unusedMethod,
    refreshAfterUpdate: unusedMethod,
    refreshWorkspaceSnapshot: unusedMethod,
    pruneMissingSkills: unusedMethod,
    runtimeModeLimits: unusedMethod,
    invalidateModelCaches: unusedMethod,
    refreshModelCatalog: unusedEffect,
    refreshUsageLimits: unusedMethod,
    getProviderMaintenanceCapabilitiesForInstance: unusedMethod,
    setProviderMaintenanceActionState: unusedMethod,
    streamChanges: unusedStream,
    ...overrides,
  });

export const makeRemoteOpenTargets = (
  overrides: Partial<RemoteOpenTargets.RemoteOpenTargets["Service"]> = {},
): RemoteOpenTargets.RemoteOpenTargets["Service"] =>
  RemoteOpenTargets.RemoteOpenTargets.of({
    resolveTargets: unusedMethod,
    resolveSettledTargets: unusedMethod,
    ...overrides,
  });

export const makeServerBrowser = (
  overrides: Partial<ServerBrowser.ServerBrowser["Service"]> = {},
): ServerBrowser.ServerBrowser["Service"] =>
  ServerBrowser.ServerBrowser.of({
    attachViewer: unusedMethod,
    answerFileChooser: unusedMethod,
    openDownload: unusedMethod,
    clearProfile: unusedMethod,
    profileReporter: unusedEffect,
    ...overrides,
  });

export const layerDefaultServerBrowser = Layer.succeed(
  ServerBrowser.ServerBrowser,
  makeServerBrowser(),
);

export const makeServerEnvironment = (
  overrides: Partial<ServerEnvironment.ServerEnvironment["Service"]> = {},
): ServerEnvironment.ServerEnvironment["Service"] =>
  ServerEnvironment.ServerEnvironment.of({
    getEnvironmentId: unusedEffect,
    getDescriptor: unusedEffect,
    ...overrides,
  });

export const makeSessionStore = (
  overrides: Partial<SessionStore.SessionStore["Service"]> = {},
): SessionStore.SessionStore["Service"] =>
  SessionStore.SessionStore.of({
    issue: unusedMethod,
    verify: unusedMethod,
    extend: unusedMethod,
    issueWebSocketToken: unusedMethod,
    verifyWebSocketToken: unusedMethod,
    listActive: unusedMethod,
    streamChanges: unusedStream,
    awaitInvalidation: unusedMethod,
    revoke: unusedMethod,
    revokeAllExcept: unusedMethod,
    markConnected: unusedMethod,
    markDisconnected: unusedMethod,
    ...overrides,
  });

export const makeOrchestratorV2 = (
  overrides: Partial<Orchestrator.OrchestratorV2["Service"]> = {},
): Orchestrator.OrchestratorV2["Service"] =>
  Orchestrator.OrchestratorV2.of({
    resumeQueuedRuns: unusedEffect,
    recoverDelegatedTasks: unusedEffect,
    recoverDelegatedTask: unusedMethod,
    cancelDelegatedTask: unusedMethod,
    delegatedTaskResultPending: unusedMethod,
    interruptRunFollowingRestart: unusedMethod,
    restartContinuationPending: unusedMethod,
    awaitRestartContinuation: unusedMethod,
    dispatch: unusedMethod,
    autoArmLimitRecovery: unusedMethod,
    searchThreadStream: unusedStreamMethod,
    searchThread: unusedMethod,
    getThreadHistoryPage: unusedMethod,
    getTimelinePage: unusedMethod,
    getMessageCount: unusedMethod,
    getRunCount: unusedMethod,
    getMessagesById: unusedMethod,
    getTranscriptByteFloor: unusedMethod,
    getTurnItem: unusedMethod,
    getThreadRecords: unusedMethod,
    getLatestEventSequence: unusedEffect,
    getWorkspaceMoveBlocker: unusedMethod,
    hasUnsettledCheckpointCapture: unusedMethod,
    hasUnreadSteer: unusedMethod,
    steerDeliveryPending: unusedMethod,
    transitionProviderThreadStatus: unusedMethod,
    awaitSteerDelivery: unusedMethod,
    awaitActiveSteerDelivery: unusedMethod,
    listAppOwnedChildThreadIds: unusedMethod,
    findAppOwnedTaskThreadId: unusedMethod,
    getThreadProjection: unusedMethod,
    getCheckpointContext: unusedMethod,
    delegatedTaskAwaitsCapture: unusedMethod,
    getThreadSnapshot: unusedMethod,
    getThreadSnapshotWindow: unusedMethod,
    getPullRequestSnapshot: unusedMethod,
    getAgentAwarenessSnapshot: unusedMethod,
    getShellSnapshot: unusedMethod,
    listActiveSubagentThreadIds: unusedMethod,
    countThreads: unusedMethod,
    listActiveShellIndex: unusedMethod,
    listActiveThreads: unusedMethod,
    listOlderSettledThreads: unusedMethod,
    readShellSnapshot: unusedMethod,
    getThreadShell: unusedMethod,
    getThreadLinkMetadata: unusedMethod,
    getThreadTitles: unusedMethod,
    getThreadEventSequence: unusedMethod,
    streamStoredEvents: unusedStream,
    streamStoredEventsFrom: unusedStreamMethod,
    streamDomainEvents: unusedStream,
    streamDomainEventsFrom: unusedStreamMethod,
    awaitLatestRunCapture: unusedMethod,
    ...overrides,
  });

export const makePullRequestService = (
  overrides: Partial<PullRequestService.PullRequestService["Service"]> = {},
): PullRequestService.PullRequestService["Service"] =>
  PullRequestService.PullRequestService.of({
    list: unusedMethod,
    listStats: unusedMethod,
    filterOptions: unusedMethod,
    routing: unusedMethod,
    routingIdentity: unusedMethod,
    withRoutingCredential: unusedMethod,
    summary: unusedMethod,
    batchesReads: unusedMethod,
    stack: unusedMethod,
    subscribeMerges: unusedEffect,
    subscribeStateChanges: unusedEffect,
    reportState: unusedMethod,
    subscribeRefreshes: unusedStream,
    subscribeRefreshEvents: unusedStream,
    subscribeLinkedThreadRefreshes: unusedStream,
    notifyLinkedThreadsChanged: unusedEffect,
    refreshAfterTurn: unusedMethod,
    withSharedProjectReads: unusedMethod,
    detail: unusedMethod,
    preview: unusedMethod,
    checks: unusedMethod,
    watchFingerprint: unusedMethod,
    activity: unusedMethod,
    changes: unusedStreamMethod,
    servesProject: unusedMethod,
    addressedProject: unusedMethod,
    addressedProjects: unusedEffect,
    threadComments: unusedMethod,
    diff: unusedMethod,
    diffFileContents: unusedMethod,
    filesViewed: unusedMethod,
    setFilesViewed: unusedMethod,
    changeBreakdown: unusedMethod,
    runAction: unusedMethod,
    checkLogs: unusedMethod,
    rerunChecks: unusedMethod,
    update: unusedMethod,
    comment: unusedMethod,
    updateComment: unusedMethod,
    submitReview: unusedMethod,
    replyToThread: unusedMethod,
    setThreadResolution: unusedMethod,
    setReaction: unusedMethod,
    reviewerCandidates: unusedMethod,
    requestReviewers: unusedMethod,
    labelCandidates: unusedMethod,
    setLabels: unusedMethod,
    invalidate: unusedMethod,
    ...overrides,
  });

export const makeServerRuntimeStartup = (
  overrides: Partial<ServerRuntimeStartup.ServerRuntimeStartup["Service"]> = {},
): ServerRuntimeStartup.ServerRuntimeStartup["Service"] =>
  ServerRuntimeStartup.ServerRuntimeStartup.of({
    awaitCommandReady: unusedEffect,
    markHttpListening: unusedEffect,
    enqueueCommand: unusedMethod,
    ...overrides,
  });

export const makeTaskFolders = (
  overrides: Partial<TaskFolders.TaskFolders["Service"]> = {},
): TaskFolders.TaskFolders["Service"] =>
  TaskFolders.TaskFolders.of({
    plan: unusedMethod,
    create: unusedMethod,
    createForProjectFolder: unusedMethod,
    addRepository: unusedMethod,
    find: unusedMethod,
    remove: unusedMethod,
    removeWorktree: unusedMethod,
    worktreeThreadIds: unusedMethod,
    renameBranch: unusedMethod,
    restore: unusedMethod,
    layoutCommands: unusedMethod,
    ...overrides,
  });

export const makeThreadManagementService = (
  overrides: Partial<ThreadManagement.ThreadManagementService["Service"]> = {},
): ThreadManagement.ThreadManagementService["Service"] =>
  ThreadManagement.ThreadManagementService.of({
    searchThreadStream: unusedStreamMethod,
    searchThread: unusedMethod,
    ensureLegacyTranscript: unusedMethod,
    dispatch: unusedMethod,
    getThreadHistoryPage: unusedMethod,
    getTimelinePage: unusedMethod,
    getMessageCount: unusedMethod,
    getRunCount: unusedMethod,
    getMessagesById: unusedMethod,
    getTurnItem: unusedMethod,
    getThreadRecords: unusedMethod,
    getLiveThreadRecords: unusedMethod,
    getLatestEventSequence: unusedEffect,
    getWorkspaceMoveBlocker: unusedMethod,
    hasUnsettledCheckpointCapture: unusedMethod,
    hasUnreadSteer: unusedMethod,
    awaitActiveSteerDelivery: unusedMethod,
    getThreadProjection: unusedMethod,
    getCheckpointContext: unusedMethod,
    delegatedTaskAwaitsCapture: unusedMethod,
    getThreadSnapshot: unusedMethod,
    getThreadTranscript: unusedMethod,
    getThreadSnapshotWindow: unusedMethod,
    getProjectThreadRecords: unusedMethod,
    getAgentAwarenessSnapshot: unusedMethod,
    getShellSnapshot: unusedMethod,
    listActiveSubagentThreadIds: unusedMethod,
    countThreads: unusedMethod,
    listActiveShellIndex: unusedMethod,
    listOlderSettledThreads: unusedMethod,
    readShellSnapshot: unusedMethod,
    getThreadShell: unusedMethod,
    listAppOwnedChildThreadIds: unusedMethod,
    findAppOwnedTaskThreadId: unusedMethod,
    getThreadLinkMetadata: unusedMethod,
    getThreadTitles: unusedMethod,
    listProjectThreads: unusedMethod,
    sendToThread: unusedMethod,
    steerQueuedRun: unusedMethod,
    submitRunOutput: unusedMethod,
    assertProviderInstanceEnabled: unusedMethod,
    isProviderInstanceEnabledForProject: unusedMethod,
    hasReceipt: unusedMethod,
    waitForThread: unusedMethod,
    settleAfterRun: unusedMethod,
    settleThread: unusedMethod,
    interruptThread: unusedMethod,
    stopWorkflow: unusedMethod,
    forceStopThread: unusedMethod,
    awaitBackgroundTasks: unusedMethod,
    stopDelegatedTasks: unusedMethod,
    getThreadEventSequence: unusedMethod,
    recoverDelegatedTask: unusedMethod,
    cancelDelegatedTask: unusedMethod,
    delegatedTaskResultPending: unusedMethod,
    streamStoredEvents: unusedStream,
    streamStoredEventsFrom: unusedStreamMethod,
    streamDomainEvents: unusedStream,
    streamDomainEventsFrom: unusedStreamMethod,
    ...overrides,
  });

export const makeUsageLimitSources = (
  overrides: Partial<UsageLimitSources.UsageLimitSources["Service"]> = {},
): UsageLimitSources.UsageLimitSources["Service"] =>
  UsageLimitSources.UsageLimitSources.of({
    current: unusedEffect,
    streamChanges: unusedStream,
    refresh: unusedEffect,
    consumeResetCredit: unusedMethod,
    ...overrides,
  });

export const makeVcsProcess = (
  overrides: Partial<VcsProcess.VcsProcess["Service"]> = {},
): VcsProcess.VcsProcess["Service"] =>
  VcsProcess.VcsProcess.of({
    run: unusedMethod,
    ...overrides,
  });

export const makeVcsStatusBroadcaster = (
  overrides: Partial<VcsStatusBroadcaster.VcsStatusBroadcaster["Service"]> = {},
): VcsStatusBroadcaster.VcsStatusBroadcaster["Service"] =>
  VcsStatusBroadcaster.VcsStatusBroadcaster.of({
    streamBranchStatus: unusedStreamMethod,
    refreshBranchStatus: unusedMethod,
    streamBranchChanges: unusedStream,
    getStatus: unusedMethod,
    refreshLocalStatus: unusedMethod,
    refreshAfterCheckout: unusedMethod,
    refreshStatus: unusedMethod,
    refreshPullRequestStatus: unusedMethod,
    streamStatus: unusedStreamMethod,
    ...overrides,
  });

export const makeWorkflows = (
  overrides: Partial<Workflows.Workflows["Service"]> = {},
): Workflows.Workflows["Service"] =>
  Workflows.Workflows.of({
    start: unusedMethod,
    signal: unusedMethod,
    answer: unusedMethod,
    resume: unusedMethod,
    cancel: unusedMethod,
    withdraw: unusedMethod,
    get: unusedMethod,
    list: unusedMethod,
    about: unusedMethod,
    waitFor: unusedMethod,
    questions: unusedEffect,
    unfinished: unusedEffect,
    hooks: unusedEffect,
    deliver: unusedMethod,
    stored: unusedMethod,
    storeSet: unusedMethod,
    storeDelete: unusedMethod,
    watch: unusedStream,
    counts: unusedStream,
    sweep: unusedEffect,
    ...overrides,
  });

// Build the production RPC layer; unrelated capabilities die if a test calls them unexpectedly.
export const layerWsRpcTestDefaults = Layer.mergeAll(
  ModelManifest.layerTest,
  PortScanner.layerTest,
  ProviderInstanceRegistry.layerEmpty,
  ProviderRegistry.layerEmpty,
  ServerLifecycleEvents.layer,
  WorktreeSetupTracker.layer,
  ThreadViewers.layer,
  McpProviderSessions.layer,
  Workflows.layerDisabled,
  FeatureFlags.layerTest(),
  Layer.succeed(
    AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator,
    makeAcpRegistryRuntimeCoordinator(),
  ),
  Layer.succeed(
    AcpRegistrySessions.AcpRegistrySessions,
    AcpRegistrySessions.AcpRegistrySessions.of({
      project: unusedMethod,
      sessionManager: unusedMethod,
      findOwners: unusedMethod,
      importSession: unusedMethod,
    }),
  ),
  Layer.succeed(AcpRegistrySupport.AcpRegistryCatalog, makeAcpRegistryCatalog()),
  Layer.succeed(AgentSessionImporter.AgentSessionImporter, makeAgentSessionImporter()),
  Layer.succeed(
    AgentSessionScanner.AgentSessionScanner,
    AgentSessionScanner.AgentSessionScanner.of({
      scan: unusedEffect,
      recentThreads: unusedStreamMethod,
    }),
  ),
  Layer.succeed(
    AntigravityInstallation.AntigravityInstallation,
    AntigravityInstallation.AntigravityInstallation.of({
      managedDirectory: "/unused",
      supported: true,
      resolve: unusedMethod,
      acquire: unusedMethod,
      acquireInstall: unusedEffect,
      compatibility: unusedMethod,
      resolveCompatiblePath: unusedMethod,
      start: unusedEffect,
      cancel: unusedMethod,
      state: unusedEffect,
      changes: unusedStream,
      latestVersion: unusedEffect,
      latestVersionChanges: unusedStream,
      checkForUpdate: unusedEffect,
      fetchChannelVersion: unusedEffect,
      invalidateUpdateCheck: unusedEffect,
      remove: unusedMethod,
    }),
  ),
  Layer.succeed(
    BackgroundPolicy.BackgroundPolicy,
    BackgroundPolicy.BackgroundPolicy.of({
      reportClientActivity: unusedMethod,
      removeRpcClient: unusedMethod,
      snapshot: unusedEffect,
      shouldRunScopeWork: unusedMethod,
      shouldRunOpportunisticWork: unusedEffect,
      shouldRunHostWork: unusedEffect,
    }),
  ),
  Layer.succeed(
    BuiltInDrivers.SourceControlDrivers,
    BuiltInDrivers.SourceControlDrivers.of({
      kinds: [],
      get: unusedMethod,
      loaded: () => [],
    }),
  ),
  Layer.succeed(
    CheckpointDiffQuery.CheckpointDiffQuery,
    CheckpointDiffQuery.CheckpointDiffQuery.of({
      getTurnDiff: unusedMethod,
      getFullThreadDiff: unusedMethod,
    }),
  ),
  Layer.succeed(
    CodexInstallation.CodexInstallation,
    CodexInstallation.CodexInstallation.of({
      managedDirectory: "/unused",
      resolve: unusedMethod,
      acquire: unusedMethod,
      compatibility: unusedMethod,
      start: unusedEffect,
      cancel: unusedMethod,
      state: unusedEffect,
      changes: unusedStream,
      checkForUpdate: unusedEffect,
      remove: unusedMethod,
    }),
  ),
  Layer.succeed(
    CommandOutputHub.CommandOutputHub,
    CommandOutputHub.CommandOutputHub.of({
      append: unusedMethod,
      finish: unusedMethod,
      withLiveOutput: unusedMethod,
      subscribe: unusedStreamMethod,
    }),
  ),
  Layer.succeed(
    DatabaseStorage.DatabaseStorage,
    DatabaseStorage.DatabaseStorage.of({
      reclaim: unusedEffect,
      status: unusedStream,
      requestReclaim: unusedEffect,
    }),
  ),
  Layer.succeed(
    DeviceService.DeviceService,
    DeviceService.DeviceService.of({
      testHost: unusedMethod,
      easAccount: unusedMethod,
      farmIdentity: unusedMethod,
      farmDiscover: unusedEffect,
      agentTarget: unusedMethod,
      agentBinding: unusedMethod,
      agentLauncher: unusedMethod,
      state: unusedEffect,
      subscribe: unusedEffect,
      configure: unusedMethod,
      list: unusedEffect,
      listHost: unusedMethod,
      updateTool: unusedMethod,
      inspect: unusedEffect,
      retryHost: unusedMethod,
      reconcileEndedDevices: unusedMethod,
      open: unusedMethod,
      close: unusedMethod,
      stopLocalHelpers: Effect.void,
      shutdown: unusedMethod,
      detail: unusedMethod,
      action: unusedMethod,
      screenshot: unusedMethod,
      logs: unusedMethod,
      installApp: unusedMethod,
      iosDiag: unusedMethod,
      touchLease: unusedMethod,
      locateDevice: unusedMethod,
      locateSession: unusedMethod,
      readiness: unusedMethod,
      readinessIfSupported: unusedMethod,
      agentReadinessIfSupported: unusedMethod,
      currentReadiness: unusedMethod,
      sessionsForThread: unusedMethod,
      agentClaims: unusedMethod,
      releaseIdleClaim: unusedMethod,
    }),
  ),
  Layer.succeed(DirectEndpoints.DirectEndpoints, makeDirectEndpoints()),
  Layer.succeed(EnvironmentAuth.EnvironmentAuth, makeEnvironmentAuth()),
  Layer.succeed(
    EnvironmentTheme.EnvironmentThemeService,
    EnvironmentTheme.EnvironmentThemeService.of({
      current: unusedEffect,
      read: unusedMethod,
      apply: unusedMethod,
      streamChanges: unusedStream,
      exportSyncableThemes: unusedMethod,
      applySyncedTheme: unusedMethod,
      applyApprovedSyncedThemeCss: unusedMethod,
      removeSyncedTheme: unusedMethod,
      exportAtomicThemeDefaults: unusedMethod,
      applyAtomicThemeDefault: unusedMethod,
    }),
  ),
  Layer.succeed(ExternalLauncher.ExternalLauncher, makeExternalLauncher()),
  Layer.succeed(GitWorkflowService.GitWorkflowService, makeGitWorkflowService()),
  Layer.succeed(
    BrowserUseService.BrowserUseService,
    BrowserUseService.BrowserUseService.of({
      ready: unusedEffect,
      session: unusedMethod,
      endSession: unusedMethod,
      status: unusedEffect,
    }),
  ),
  Layer.succeed(
    ComputerService.ComputerService,
    ComputerService.ComputerService.of({
      mcpServer: unusedEffect,
      status: unusedEffect,
      daemonEndpoint: unusedEffect,
      changes: unusedStream,
    }),
  ),
  RemoteDesktop.layer,
  Layer.succeed(
    HostHardware.HostHardware,
    HostHardware.HostHardware.of({
      read: unusedEffect,
    }),
  ),
  Layer.succeed(
    InstructionsService,
    InstructionsService.of({
      read: unusedMethod,
      write: unusedMethod,
      readShared: unusedMethod,
      writeShared: unusedMethod,
      applySyncedInstruction: unusedMethod,
      subscribeChanges: unusedEffect,
      append: unusedMethod,
      appendShared: unusedMethod,
      resolve: unusedMethod,
      planDelivery: unusedMethod,
      heldDelivery: unusedMethod,
      recordDelivery: unusedMethod,
      prepareTurn: unusedMethod,
      deleteProject: unusedMethod,
    }),
  ),
  Layer.succeed(
    McpOAuth.McpOAuth,
    McpOAuth.McpOAuth.of({
      register: unusedMethod,
      validateAuthorization: unusedMethod,
      approve: unusedMethod,
      beginSignIn: unusedMethod,
      signInPage: unusedMethod,
      peekSignIn: unusedMethod,
      approveSignInWithCode: unusedMethod,
      answerSignIn: unusedMethod,
      signIns: unusedStream,
      issueAgentToken: unusedMethod,
      exchangeCode: unusedMethod,
    }),
  ),
  Layer.succeed(
    MemoryService.MemoryService,
    MemoryService.MemoryService.of({
      indexFor: unusedMethod,
      agentSave: unusedMethod,
      agentUpdate: unusedMethod,
      agentDelete: unusedMethod,
      agentRead: unusedMethod,
      agentSearch: unusedMethod,
      agentRecallProjectIds: unusedMethod,
      takeExecWrites: unusedMethod,
      list: unusedEffect,
      read: unusedMethod,
      write: unusedMethod,
      remove: unusedMethod,
      restore: unusedMethod,
      undo: unusedMethod,
      purge: unusedMethod,
      confirm: unusedMethod,
      promote: unusedMethod,
      setConsolidation: unusedMethod,
      tidy: unusedMethod,
    }),
  ),
  Layer.succeed(
    PluginService.PluginService,
    PluginService.PluginService.of({
      list: unusedEffect,
      get: unusedMethod,
      changes: unusedStream,
      revision: unusedEffect,
      inspect: unusedMethod,
      install: unusedMethod,
      checkUpdate: unusedMethod,
      applyUpdate: unusedMethod,
      setEnabled: unusedMethod,
      setConfig: unusedMethod,
      uninstall: unusedMethod,
      discardStaging: unusedMethod,
      rescanNative: unusedEffect,
      importNative: unusedMethod,
      setShareWithMachines: unusedMethod,
      clearRemovedSecretProviderReferences: unusedMethod,
      exportSyncablePlugin: unusedMethod,
      applyApprovedSyncedPlugin: unusedMethod,
      removeSyncedPlugin: unusedMethod,
      sessionTools: unusedEffect,
      rules: unusedEffect,
    }),
  ),
  Layer.succeed(
    ProviderSessionRequests.ProviderSessionRequests,
    ProviderSessionRequests.ProviderSessionRequests.of({
      contextUsage: unusedMethod,
      mcpServers: unusedMethod,
      mcpServerAction: unusedMethod,
      mcpOAuthCallback: unusedMethod,
      info: unusedMethod,
      memoryFile: unusedMethod,
      draftActivity: unusedMethod,
    }),
  ),
  Layer.succeed(
    PublicAccess.PublicAccess,
    PublicAccess.PublicAccess.of({
      origin: unusedEffect,
      webhookOrigin: unusedEffect,
      webhookOrigins: unusedStream,
      changes: unusedStream,
      set: unusedMethod,
      listenerPort: () => null,
      setListenerPort: unusedMethod,
    }),
  ),
  Layer.succeed(
    PushNotifications.PushNotifications,
    PushNotifications.PushNotifications.of({
      registrationInfo: { environmentKey: "", gatewayUrls: [] },
      alertsOnInput: Effect.succeed(false),
      listDevices: unusedMethod,
      registerDevice: unusedMethod,
      registerLiveActivity: unusedMethod,
      unregisterDevice: unusedMethod,
      sendTest: unusedMethod,
      acceptRelay: unusedMethod,
      start: unusedMethod,
      drain: unusedEffect,
    }),
  ),
  Layer.succeed(
    SkillFetcher.SkillFetcher,
    SkillFetcher.SkillFetcher.of({
      fetch: unusedMethod,
      search: unusedMethod,
    }),
  ),
  Layer.succeed(
    SkillStore.SkillStore,
    SkillStore.SkillStore.of({
      list: unusedEffect,
      get: unusedMethod,
      read: unusedMethod,
      preview: unusedMethod,
      install: unusedMethod,
      checkUpdate: unusedMethod,
      applyUpdate: unusedMethod,
      remove: unusedMethod,
      importNative: unusedMethod,
      registerPluginSkills: unusedMethod,
      unregisterPluginSkills: unusedMethod,
      linkNative: unusedMethod,
      reloadFromDisk: unusedMethod,
      applySyncedSkill: unusedMethod,
      removeSyncedSkill: unusedMethod,
      exportSyncableSkills: unusedMethod,
      subscribeSyncChanges: unusedEffect,
      revision: unusedEffect,
      changes: unusedStream,
    }),
  ),
  Layer.succeed(
    TailnetAccess.TailnetAccess,
    TailnetAccess.TailnetAccess.of({
      listDevices: unusedMethod,
      signInEnabled: unusedMethod,
      signIn: unusedMethod,
    }),
  ),
  Layer.succeed(
    DirectorySearch.DirectorySearch,
    DirectorySearch.DirectorySearch.of({
      isAvailable: Effect.succeed(false),
      find: unusedMethod,
    }),
  ),
  Layer.succeed(
    LayoutCommandApprovalWrites.LayoutCommandApprovalWrites,
    LayoutCommandApprovalWrites.LayoutCommandApprovalWrites.of({
      set: unusedMethod,
    }),
  ),
  Layer.succeed(
    HostResources.HostResources,
    HostResources.HostResources.of({
      read: unusedEffect,
      pressure: unusedStream,
      readPressure: unusedEffect,
    }),
  ),
  Layer.succeed(
    IssueService.IssueService,
    IssueService.IssueService.of({
      list: unusedMethod,
      summaries: unusedMethod,
      detail: unusedMethod,
      summary: unusedMethod,
      comments: unusedMethod,
      templates: unusedMethod,
      candidates: unusedMethod,
      create: unusedMethod,
      comment: unusedMethod,
      update: unusedMethod,
      setState: unusedMethod,
      react: unusedMethod,
      projectScope: unusedMethod,
      resolveUrl: unusedMethod,
    }),
  ),
  Layer.succeed(
    IssueTrackerConnections.IssueTrackerConnections,
    IssueTrackerConnections.IssueTrackerConnections.of({
      list: unusedEffect,
      connect: unusedMethod,
      bindProject: unusedMethod,
    }),
  ),
  Layer.succeed(ManagedProjectFolders.ManagedProjectFolders, makeManagedProjectFolders()),
  Layer.succeed(
    McpAppRequests.McpAppRequests,
    McpAppRequests.McpAppRequests.of({
      callTool: unusedMethod,
      toolInfo: unusedMethod,
      readResource: unusedMethod,
      updateModelContext: unusedMethod,
    }),
  ),
  Layer.succeed(
    McpSignIn.McpSignIn,
    McpSignIn.McpSignIn.of({
      start: unusedMethod,
      complete: unusedMethod,
      gatewayServers: unusedEffect,
      serverIcons: unusedEffect,
      gatewaySignInStart: unusedMethod,
      gatewaySignInComplete: unusedMethod,
      gatewaySignOut: unusedMethod,
      saveServer: unusedMethod,
    }),
  ),
  Layer.succeed(
    NativeChildWorkQuery.NativeChildWorkQuery,
    NativeChildWorkQuery.NativeChildWorkQuery.of({
      getNativeChildWork: unusedMethod,
    }),
  ),
  Layer.succeed(Orchestrator.OrchestratorV2, makeOrchestratorV2()),
  Layer.succeed(
    OtlpEndpointCheck.OtlpEndpointCheck,
    OtlpEndpointCheck.OtlpEndpointCheck.of({
      check: unusedMethod,
    }),
  ),
  Layer.succeed(PairingGrantStore.PairingGrantStore, makePairingGrantStore()),
  Layer.succeed(
    PeerClientPairing.PeerClientPairing,
    PeerClientPairing.PeerClientPairing.of({
      request: unusedMethod,
      requestForLink: unusedMethod,
    }),
  ),
  Layer.succeed(
    PeerLinkRequests.PeerLinkRequests,
    PeerLinkRequests.PeerLinkRequests.of({
      request: unusedMethod,
      answer: unusedMethod,
    }),
  ),
  Layer.succeed(
    PeerLinks.PeerLinks,
    PeerLinks.PeerLinks.of({
      link: unusedMethod,
      linkUnlessLinked: unusedMethod,
      list: unusedEffect,
      names: unusedEffect,
      get: unusedMethod,
      unlink: unusedMethod,
      resolve: unusedMethod,
      recordOutcome: unusedMethod,
      recordExpiry: unusedMethod,
    }),
  ),
  Layer.succeed(
    PeerThreadRelay.PeerThreadRelay,
    PeerThreadRelay.PeerThreadRelay.of({
      subscribe: unusedStreamMethod,
      historyPage: unusedMethod,
      item: unusedMethod,
    }),
  ),
  Layer.succeed(
    ProcessDiagnostics.ProcessDiagnostics,
    ProcessDiagnostics.ProcessDiagnostics.of({
      read: unusedEffect,
      signal: unusedMethod,
    }),
  ),
  Layer.succeed(
    ProcessResourceMonitor.ProcessResourceMonitor,
    ProcessResourceMonitor.ProcessResourceMonitor.of({
      readHistory: unusedMethod,
    }),
  ),
  Layer.succeed(
    ProjectCloneTracker.ProjectCloneTracker,
    ProjectCloneTracker.ProjectCloneTracker.of({
      start: unusedMethod,
      cancel: unusedMethod,
      retry: unusedMethod,
      discard: unusedMethod,
      get: unusedMethod,
      stream: unusedStream,
    }),
  ),
  Layer.succeed(ProjectEnrichment.ProjectEnrichmentService, makeProjectEnrichmentService()),
  Layer.succeed(
    ProjectFaviconResolver.ProjectFaviconResolver,
    ProjectFaviconResolver.ProjectFaviconResolver.of({
      resolvePath: unusedMethod,
      invalidate: unusedMethod,
    }),
  ),
  Layer.succeed(ProjectService.ProjectService, makeProjectService()),
  Layer.succeed(
    ProjectSetupScriptRunner.ProjectSetupScriptRunner,
    ProjectSetupScriptRunner.ProjectSetupScriptRunner.of({
      runForThread: unusedMethod,
    }),
  ),
  Layer.succeed(
    ProviderAuthService.ProviderAuthService,
    ProviderAuthService.ProviderAuthService.of({
      reconnectProfile: unusedMethod,
      importProfile: unusedMethod,
      start: unusedMethod,
      complete: unusedMethod,
      respond: unusedMethod,
      cancel: unusedMethod,
      removeMethod: unusedMethod,
      logout: unusedMethod,
      subscribe: unusedStreamMethod,
      tryHandlePromptCommand: unusedMethod,
    }),
  ),
  Layer.succeed(
    ProviderInstallation.ProviderInstallation,
    ProviderInstallation.ProviderInstallation.of({
      start: unusedMethod,
      cancel: unusedMethod,
      subscribe: unusedStreamMethod,
      remove: unusedMethod,
    }),
  ),
  Layer.succeed(
    ProviderLatestVersions.ProviderLatestVersions,
    ProviderLatestVersions.ProviderLatestVersions.of({
      cached: unusedMethod,
      lastKnown: unusedMethod,
      invalidate: unusedMethod,
      invalidateAll: unusedEffect,
    }),
  ),
  Layer.succeed(
    ProviderMaintenanceRunner.ProviderMaintenanceRunner,
    ProviderMaintenanceRunner.ProviderMaintenanceRunner.of({
      updateProvider: unusedMethod,
      cancelProviderUpdate: unusedMethod,
    }),
  ),
  Layer.succeed(
    ProviderSessionManager.ProviderSessionManagerV2,
    ProviderSessionManager.ProviderSessionManagerV2.of({
      shutdown: unusedEffect,
      open: unusedMethod,
      checkCompatible: unusedMethod,
      get: unusedMethod,
      isLive: unusedMethod,
      close: unusedMethod,
      closeInstance: unusedMethod,
      release: unusedMethod,
      detach: unusedMethod,
      acquireTurnStartHold: unusedMethod,
      holdForTurnStart: unusedMethod,
      retireThread: unusedMethod,
      otherWorkingThreads: unusedMethod,
      forgetLoadedProviderThread: unusedMethod,
      refreshThreadMcpServers: unusedMethod,
      subscribePromptSuggestion: unusedStreamMethod,
    }),
  ),
  Layer.succeed(
    PullRequestReviewGuideService.PullRequestReviewGuideService,
    PullRequestReviewGuideService.PullRequestReviewGuideService.of({
      get: unusedMethod,
      generate: unusedMethod,
    }),
  ),
  Layer.succeed(PullRequestService.PullRequestService, makePullRequestService()),
  Layer.succeed(
    PullRequestSyncReactor.PullRequestSyncReactor,
    PullRequestSyncReactor.PullRequestSyncReactor.of({
      start: unusedMethod,
      drain: unusedEffect,
      requestSync: unusedMethod,
    }),
  ),
  Layer.succeed(RemoteOpenTargets.RemoteOpenTargets, makeRemoteOpenTargets()),
  Layer.succeed(
    RepositoryIdentityResolver.RepositoryIdentityResolver,
    RepositoryIdentityResolver.RepositoryIdentityResolver.of({
      resolve: unusedMethod,
    }),
  ),
  Layer.succeed(
    ResourceTelemetry.ResourceTelemetry,
    ResourceTelemetry.ResourceTelemetry.of({
      latest: unusedEffect,
      changes: unusedStream,
      subscribe: unusedEffect,
      readHistory: unusedMethod,
      refresh: unusedEffect,
      retry: unusedEffect,
    }),
  ),
  Layer.succeed(
    ReviewService.ReviewService,
    ReviewService.ReviewService.of({
      getBranchCommits: unusedMethod,
      getDiffPreview: unusedMethod,
      getDiffFileContents: unusedMethod,
    }),
  ),
  Layer.succeed(
    ScheduledTasks.ScheduledTaskService,
    ScheduledTasks.ScheduledTaskService.of({
      list: unusedMethod,
      find: unusedMethod,
      findSettled: unusedMethod,
      subscribeList: unusedStreamMethod,
      upsert: unusedMethod,
      setEnabled: unusedMethod,
      delete: unusedMethod,
      deleteForThread: unusedMethod,
      moveThreadTasks: unusedMethod,
      runNow: unusedMethod,
      rotateWebhookToken: unusedMethod,
      listWebhookDeliveries: unusedMethod,
      getWebhookDelivery: unusedMethod,
      triggerWebhook: unusedMethod,
    }),
  ),
  Layer.succeed(
    SecretCheck.SecretCheck,
    SecretCheck.SecretCheck.of({
      check: unusedMethod,
    }),
  ),
  Layer.succeed(
    SecretRequests.SecretRequests,
    SecretRequests.SecretRequests.of({
      answer: unusedMethod,
      savedRef: unusedMethod,
      savedLease: unusedMethod,
      callerTokenForGrant: unusedMethod,
      isCardPending: unusedMethod,
      forgetGrant: unusedMethod,
      forgetAllGrants: unusedEffect,
      consume: unusedMethod,
      saveToFile: unusedMethod,
      savePasted: unusedMethod,
    }),
  ),
  Layer.succeed(
    SecretResolver.SecretResolver,
    SecretResolver.SecretResolver.of({
      read: unusedMethod,
      invalidate: unusedMethod,
      label: unusedMethod,
    }),
  ),
  layerDefaultServerBrowser,
  Layer.succeed(ServerEnvironment.ServerEnvironment, makeServerEnvironment()),
  Layer.succeed(ServerRuntimeStartup.ServerRuntimeStartup, makeServerRuntimeStartup()),
  Layer.succeed(
    ServerSelfUpdate.ServerSelfUpdate,
    ServerSelfUpdate.ServerSelfUpdate.of({
      update: unusedMethod,
      commitDesktopUpdate: unusedMethod,
    }),
  ),
  Layer.succeed(SessionStore.SessionStore, makeSessionStore()),
  Layer.succeed(
    SourceControlDiscovery.SourceControlDiscovery,
    SourceControlDiscovery.SourceControlDiscovery.of({
      discover: unusedEffect,
    }),
  ),
  Layer.succeed(
    SourceControlRepositoryService.SourceControlRepositoryService,
    SourceControlRepositoryService.SourceControlRepositoryService.of({
      lookupRepository: unusedMethod,
      prepareClone: unusedMethod,
      cloneRepository: unusedMethod,
      discardClone: unusedMethod,
      publishRepository: unusedMethod,
    }),
  ),
  Layer.succeed(
    SourceControlSignIn.SourceControlSignIn,
    SourceControlSignIn.SourceControlSignIn.of({
      start: unusedMethod,
      wait: unusedMethod,
      cancel: unusedMethod,
      access: unusedMethod,
      starred: unusedMethod,
      star: unusedMethod,
    }),
  ),
  Layer.succeed(
    StorageCleanup.StorageCleanup,
    StorageCleanup.StorageCleanup.of({
      runNow: unusedEffect,
      latestReport: unusedEffect,
      reports: unusedStream,
      drain: unusedEffect,
    }),
  ),
  Layer.succeed(TaskFolders.TaskFolders, makeTaskFolders()),
  Layer.succeed(
    TerminalManager.TerminalManager,
    TerminalManager.TerminalManager.of({
      open: unusedMethod,
      getShell: unusedMethod,
      attachStream: unusedMethod,
      attachOutputStream: unusedStreamMethod,
      observeStream: unusedMethod,
      resyncStream: unusedMethod,
      write: unusedMethod,
      writeAuthorized: unusedMethod,
      resize: unusedMethod,
      clear: unusedMethod,
      close: unusedMethod,
      closeOnSettle: unusedMethod,
      closeIdle: unusedMethod,
      hasActiveSubprocess: unusedMethod,
      list: unusedEffect,
      subscribe: unusedMethod,
      subscribeMetadata: unusedMethod,
    }),
  ),
  Layer.succeed(
    TextGenerators.TextGenerators,
    TextGenerators.TextGenerators.of({
      runner: unusedMethod,
      listModels: unusedMethod,
    }),
  ),
  Layer.succeed(
    ThreadHandoff.ThreadHandoff,
    ThreadHandoff.ThreadHandoff.of({
      options: unusedMethod,
      propose: unusedMethod,
      start: unusedMethod,
      cancel: unusedMethod,
      adopt: unusedMethod,
      start_: unusedMethod,
      settle: unusedMethod,
    }),
  ),
  Layer.succeed(
    ThreadIssueService.ThreadIssueService,
    ThreadIssueService.ThreadIssueService.of({
      link: unusedMethod,
      unlink: unusedMethod,
      linkedThreads: unusedMethod,
    }),
  ),
  Layer.succeed(
    ThreadLaunchService.ThreadLaunchService,
    ThreadLaunchService.ThreadLaunchService.of({
      launch: unusedMethod,
      checkWorktreeBase: unusedMethod,
      isNonGitProject: unusedMethod,
      resolveClientWorkspaceStrategy: unusedMethod,
      retryPreparation: unusedMethod,
      prepareRun: unusedMethod,
    }),
  ),
  Layer.succeed(ThreadManagement.ThreadManagementService, makeThreadManagementService()),
  Layer.succeed(
    ThreadWorkspaceService.ThreadWorkspaceService,
    ThreadWorkspaceService.ThreadWorkspaceService.of({
      moveWorkspace: unusedMethod,
      promote: unusedMethod,
    }),
  ),
  Layer.succeed(
    ThreadWorktreeRestore,
    ThreadWorktreeRestore.of({
      restore: unusedMethod,
      restoreLeased: unusedMethod,
      markSetupPending: unusedMethod,
      pendingSetup: unusedMethod,
      setupDone: unusedMethod,
      runSetupOnce: unusedMethod,
    }),
  ),
  Layer.succeed(
    TriageService.TriageService,
    TriageService.TriageService.of({
      prepare: unusedMethod,
    }),
  ),
  Layer.succeed(UsageLimitSources.UsageLimitSources, makeUsageLimitSources()),
  Layer.succeed(
    UsageService.UsageService,
    UsageService.UsageService.of({
      readSummary: unusedMethod,
      refreshRates: unusedEffect,
    }),
  ),
  Layer.succeed(VcsProcess.VcsProcess, makeVcsProcess()),
  Layer.succeed(
    VcsProvisioningService.VcsProvisioningService,
    VcsProvisioningService.VcsProvisioningService.of({
      initRepository: unusedMethod,
    }),
  ),
  Layer.succeed(VcsStatusBroadcaster.VcsStatusBroadcaster, makeVcsStatusBroadcaster()),
  Layer.succeed(
    WorkflowRuntime.WorkflowDefinitions,
    WorkflowRuntime.WorkflowDefinitions.of({
      read: unusedEffect,
      save: unusedMethod,
      remove: unusedMethod,
      setWorkflowTriggersEnabled: unusedMethod,
      getWorkflowControlState: unusedMethod,
      clearTriggerQuarantine: unusedMethod,
      applyApprovedSyncedWorkflow: unusedMethod,
      drainAndDeleteSyncedWorkflow: unusedMethod,
      reconcileDrainingWorkflows: unusedMethod,
    }),
  ),
  Layer.succeed(
    WorkspaceEntries.WorkspaceEntries,
    WorkspaceEntries.WorkspaceEntries.of({
      browse: unusedMethod,
      list: unusedMethod,
      search: unusedMethod,
      listIgnoredFiles: unusedMethod,
      searchContents: unusedMethod,
      refresh: unusedMethod,
    }),
  ),
  Layer.succeed(
    WorkspaceFileSystem.WorkspaceFileSystem,
    WorkspaceFileSystem.WorkspaceFileSystem.of({
      getMetadata: unusedMethod,
      readFile: unusedMethod,
      writeFile: unusedMethod,
    }),
  ),
  Layer.succeed(
    WorkspaceFolders.WorkspaceFolders,
    WorkspaceFolders.WorkspaceFolders.of({
      forThread: unusedMethod,
      submodules: unusedMethod,
      list: unusedMethod,
      scan: unusedMethod,
    }),
  ),
);

export const layerWsRpcConfigSources = Layer.mergeAll(
  Keybindings.layer,
  AssetSigner.layer,
  WorkspacePreviewRevisions.layer,
  ServerSettings.layer.pipe(Layer.provide(ManagedPolicy.layerTest())),
  OrchestrationEventStore.layer,
  ProjectStore.layer,
  ThreadSearch.layer,
  PreviewManager.layer,
  TraceDiagnostics.layer,
  WorkspacePaths.layer,
  DocumentText.layer,
  AgentMcpServers.layer,
  layerDefaultServerBrowser,
).pipe(
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
  Layer.provideMerge(
    Layer.fresh(
      ServerConfigModule.layerTest(process.cwd(), { prefix: "oni-config-subscription-test-" }),
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
);
