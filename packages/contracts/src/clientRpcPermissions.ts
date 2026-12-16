import * as Schema from "effect/Schema";
import { GitPreparePullRequestThreadInput, GitRunStackedActionInput } from "./git.ts";
import {
  AuthAccessWriteScope,
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthSourceControlWriteScope,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
  mcpClientScopes,
} from "./auth.ts";
import { PeerLinkLinkPairingInput } from "./peerLink.ts";
import { ORCHESTRATION_V2_WS_METHODS } from "./orchestrationV2.ts";
import { requiredScopesForProfileSyncApproval } from "./profileSync.ts";
import { WS_METHODS } from "./rpc.ts";
import { requiredScopesForServerSettingsUpdate } from "./settings.ts";

/** Incremental client enforcement; the server still authorizes every request. */
export const CLIENT_GUARDED_RPC_SCOPES = {
  [WS_METHODS.providerAuthRemoveMethod]: AuthProvidersManageScope,
  [WS_METHODS.providerSyncManagedClaudePools]: AuthProvidersManageScope,
  [WS_METHODS.providerMutatePool]: AuthProvidersManageScope,
  // Instructions steer every agent here, as the provider setup those who manage agents own.
  [WS_METHODS.instructionsWrite]: AuthProvidersManageScope,
  [WS_METHODS.instructionsReadShared]: AuthProvidersManageScope,
  [WS_METHODS.instructionsWriteShared]: AuthProvidersManageScope,
  // An MCP sign-in stores a credential for the agent, as an account sign-in does.
  [WS_METHODS.providerMcpSignInStart]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignInStart]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignInComplete]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignOut]: AuthProvidersManageScope,
  // Trusting a repository's server saves a command for every agent in the project to run.
  [WS_METHODS.toolsRepositoryMcpServerTrust]: AuthProvidersManageScope,
  // A plugin runs code in every agent session, as an MCP server does.
  [WS_METHODS.pluginsInspect]: AuthProvidersManageScope,
  [WS_METHODS.pluginsInstall]: AuthProvidersManageScope,
  [WS_METHODS.pluginsCheckUpdate]: AuthProvidersManageScope,
  [WS_METHODS.pluginsApplyUpdate]: AuthProvidersManageScope,
  [WS_METHODS.pluginsSetEnabled]: AuthProvidersManageScope,
  [WS_METHODS.pluginsSetConfig]: AuthProvidersManageScope,
  [WS_METHODS.pluginsUninstall]: AuthProvidersManageScope,
  [WS_METHODS.pluginsDiscardStaging]: AuthProvidersManageScope,
  [WS_METHODS.pluginsImportNative]: AuthProvidersManageScope,
  [WS_METHODS.pluginsRescanNative]: AuthProvidersManageScope,
  [WS_METHODS.providerMcpSignInComplete]: AuthProvidersManageScope,
  [WS_METHODS.previewClose]: AuthPreviewOperateScope,
  // Stopping a server signals its processes, as closing a terminal does.
  [WS_METHODS.previewStopLocalServer]: AuthTerminalOperateScope,
  [WS_METHODS.serverUpdateSettings]: AuthSettingsWriteScope,
  [WS_METHODS.serverUpsertEnvironmentTheme]: AuthSettingsWriteScope,
  [WS_METHODS.serverRemoveEnvironmentTheme]: AuthSettingsWriteScope,
  // Skills steer and execute tools in every agent session, as plugins and instructions do.
  [WS_METHODS.skillsSearch]: AuthProvidersManageScope,
  [WS_METHODS.skillsPreview]: AuthProvidersManageScope,
  [WS_METHODS.skillsInstall]: AuthProvidersManageScope,
  [WS_METHODS.skillsCheckUpdate]: AuthProvidersManageScope,
  [WS_METHODS.skillsApplyUpdate]: AuthProvidersManageScope,
  [WS_METHODS.skillsRemove]: AuthProvidersManageScope,
  [WS_METHODS.skillsImport]: AuthProvidersManageScope,
  [WS_METHODS.skillsSetEnabled]: AuthProvidersManageScope,
  [WS_METHODS.serverRunStorageCleanup]: AuthSettingsWriteScope,
  // Restarts the server, as an update does.
  [WS_METHODS.serverReclaimDatabaseSpace]: AuthEnvironmentMaintainScope,
  [WS_METHODS.serverCheckOtlpEndpoint]: AuthSettingsWriteScope,
  // Listing models spends the stored API key, so only those who can choose a model may.
  [WS_METHODS.serverListTextGeneratorModels]: AuthSettingsWriteScope,
  [WS_METHODS.serverRefreshProviders]: AuthOrchestrationReadScope,
  [WS_METHODS.serverCancelProviderUpdate]: AuthProvidersManageScope,
  [WS_METHODS.pullRequestsRunAction]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsUpdate]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsComment]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsUpdateComment]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSubmitReview]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsReplyToThread]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetThreadResolution]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetReaction]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetFilesViewed]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsRequestReviewers]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetLabels]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesCreate]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesComment]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesUpdate]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesSetState]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesReact]: AuthSourceControlWriteScope,
  // A tracker credential and a project's binding are settings, saved under the same grant.
  [WS_METHODS.issueTrackersConnect]: AuthSettingsWriteScope,
  [WS_METHODS.issueTrackersBindProject]: AuthSettingsWriteScope,
  // Writing a guide runs a model on this environment's providers, which reading one does not.
  [WS_METHODS.pullRequestsGenerateReviewGuide]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectsCreateFromThread]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadsMoveWorkspace]: AuthOrchestrationOperateScope,
  [WS_METHODS.sourceControlCloneRepository]: AuthSourceControlWriteScope,
  [WS_METHODS.sourceControlPublishRepository]: AuthSourceControlWriteScope,
  [WS_METHODS.sourceControlStar]: AuthSourceControlWriteScope,
  // Signing in replaces the server's GitHub credential, as saving a token in Settings does.
  [WS_METHODS.sourceControlSignInStart]: AuthSettingsWriteScope,
  [WS_METHODS.sourceControlSignInWait]: AuthSettingsWriteScope,
  [WS_METHODS.sourceControlSignInCancel]: AuthSettingsWriteScope,
  [WS_METHODS.projectCloneStart]: AuthSourceControlWriteScope,
  [WS_METHODS.projectCloneCancel]: AuthSourceControlWriteScope,
  [WS_METHODS.projectCloneRetry]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsPull]: AuthSourceControlWriteScope,
  [WS_METHODS.gitRunStackedAction]: AuthSourceControlWriteScope,
  [WS_METHODS.gitPreparePullRequestThread]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsCreateWorktree]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsRemoveWorktree]: AuthSourceControlWriteScope,
  [WS_METHODS.workspaceAddTaskFolderRepository]: AuthSourceControlWriteScope,
  // The server runs an approved layout command: approving one is running code there, as a terminal does.
  [WS_METHODS.workspaceApproveLayoutCommands]: AuthTerminalOperateScope,
  [WS_METHODS.vcsCreateRef]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsSwitchRef]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsInit]: AuthSourceControlWriteScope,

  // Starts an agent session on this environment that can read its logs and database.
  [WS_METHODS.serverPrepareTriage]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksUpsert]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksSetEnabled]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksRunNow]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksRotateWebhookToken]: AuthOrchestrationOperateScope,
  // Notes steer every later agent, as provider settings do; and consolidation schedules a run.
  [WS_METHODS.memoryWrite]: AuthProvidersManageScope,
  [WS_METHODS.memoryDelete]: AuthProvidersManageScope,
  [WS_METHODS.memoryRestore]: AuthProvidersManageScope,
  [WS_METHODS.memoryUndo]: AuthProvidersManageScope,
  [WS_METHODS.memoryPurge]: AuthProvidersManageScope,
  [WS_METHODS.memoryConfirm]: AuthProvidersManageScope,
  [WS_METHODS.memoryPromote]: AuthProvidersManageScope,
  [WS_METHODS.memorySetConsolidation]: AuthProvidersManageScope,
  [WS_METHODS.memoryTidy]: AuthProvidersManageScope,
  [ORCHESTRATION_V2_WS_METHODS.stopWorkflow]: AuthOrchestrationOperateScope,
  // An answer, a resume and a cancel each decide what a run's agents do next.
  [WS_METHODS.workflowsAnswer]: AuthOrchestrationOperateScope,
  [WS_METHODS.workflowsResume]: AuthOrchestrationOperateScope,
  [WS_METHODS.workflowsCancel]: AuthOrchestrationOperateScope,
  // The server runs this file: saving it is running code there, as a terminal does.
  [WS_METHODS.workflowsSaveDefinition]: AuthTerminalOperateScope,
  [WS_METHODS.workflowsDeleteDefinition]: AuthTerminalOperateScope,
  [WS_METHODS.workflowsSetTriggersEnabled]: AuthTerminalOperateScope,
  [WS_METHODS.workflowsClearTriggerQuarantine]: AuthTerminalOperateScope,
  // Sync profile operations, repo bindings, and secret provider lifecycle controls.
  [WS_METHODS.profileSyncReconcile]: AuthSettingsWriteScope,
  [WS_METHODS.profileSyncOfferRoute]: AuthSettingsWriteScope,
  [WS_METHODS.profileSyncReadClientPrefs]: AuthSettingsWriteScope,
  [WS_METHODS.profileSyncWriteClientPrefs]: AuthSettingsWriteScope,
  [WS_METHODS.profileSyncSubscribeClientPrefs]: AuthSettingsWriteScope,
  [WS_METHODS.profileSyncSetMachineOverride]: AuthSettingsWriteScope,
  [WS_METHODS.profileSyncResetToShared]: AuthSettingsWriteScope,
  [WS_METHODS.profileSyncResetAllToShared]: AuthSettingsWriteScope,
  // Per-machine hub preference (no credential/membership/exec grant; vouched sessions omit access:write).
  [WS_METHODS.profileSyncSetAlwaysOn]: AuthSettingsWriteScope,
  [WS_METHODS.repoBindingsBind]: AuthSettingsWriteScope,
  [WS_METHODS.repoBindingsUnlink]: AuthSettingsWriteScope,
  // Membership, relay, and backup actions require access:write + settings:write + providers:manage.
  [WS_METHODS.profileSyncCreate]: AuthAccessWriteScope,
  [WS_METHODS.profileSyncPrepareJoin]: AuthAccessWriteScope,
  [WS_METHODS.profileSyncAdmit]: AuthAccessWriteScope,
  [WS_METHODS.profileSyncCompleteJoin]: AuthAccessWriteScope,
  [WS_METHODS.profileSyncRemoveMember]: AuthAccessWriteScope,
  [WS_METHODS.profileSyncLeave]: AuthAccessWriteScope,
  [WS_METHODS.profileSyncResolveDispute]: AuthAccessWriteScope,
  [WS_METHODS.profileSyncStartCleanEpoch]: AuthAccessWriteScope,
  [WS_METHODS.profileSyncConfigureRelay]: AuthAccessWriteScope,
  [WS_METHODS.profileSyncSetCredentialSync]: AuthAccessWriteScope,
  [WS_METHODS.profileSyncSetMemberExecTrust]: AuthAccessWriteScope,
  [WS_METHODS.profileSyncListMachineInstructions]: AuthProvidersManageScope,
  [WS_METHODS.profileSyncExportBackup]: AuthAccessWriteScope,
  [WS_METHODS.profileSyncImportBackup]: AuthAccessWriteScope,
  [WS_METHODS.profileSyncVouchClientSession]: AuthAccessWriteScope,
  // Execution approvals (dynamic per namespace/key) and skill trust / rollback controls.
  [WS_METHODS.profileSyncApprove]: AuthProvidersManageScope,
  [WS_METHODS.profileSyncApproveBatch]: AuthProvidersManageScope,
  [WS_METHODS.profileSyncRejectApproval]: AuthProvidersManageScope,
  [WS_METHODS.profileSyncRejectBatch]: AuthProvidersManageScope,
  [WS_METHODS.profileSyncTrustSkillOrigin]: AuthProvidersManageScope,
  [WS_METHODS.profileSyncRollbackSkill]: AuthProvidersManageScope,
  [WS_METHODS.profileSyncRevertEntry]: AuthProvidersManageScope,
  [WS_METHODS.profileSyncDiscardFutureEntry]: AuthProvidersManageScope,
  [WS_METHODS.profileSyncHistory]: AuthSettingsWriteScope,
  [WS_METHODS.secretBrokerStatus]: AuthProvidersManageScope,
  [WS_METHODS.secretBrokerListGrants]: AuthProvidersManageScope,
  [WS_METHODS.secretBrokerListApprovers]: AuthProvidersManageScope,
  [WS_METHODS.secretBrokerPairStart]: AuthProvidersManageScope,
  [WS_METHODS.secretBrokerPairSubmit]: AuthProvidersManageScope,
  [WS_METHODS.secretBrokerPairConfirm]: AuthProvidersManageScope,
  [WS_METHODS.secretBrokerPublishCatalog]: AuthProvidersManageScope,
  [WS_METHODS.secretBrokerRevokeGrant]: AuthProvidersManageScope,
  [WS_METHODS.secretBrokerRevokeAll]: AuthProvidersManageScope,
  [WS_METHODS.secretBrokerCreateOvernightPass]: AuthProvidersManageScope,
  [WS_METHODS.secretBrokerCreateOvernightPassSigned]: AuthProvidersManageScope,
  [WS_METHODS.secretBrokerAdminActionSigned]: AuthProvidersManageScope,
  [WS_METHODS.secretBrokerShredOvernightPass]: AuthProvidersManageScope,
  [WS_METHODS.secretBrokerListDeferred]: AuthProvidersManageScope,
  [WS_METHODS.secretBrokerListCatalog]: AuthProvidersManageScope,
  [WS_METHODS.secretBrokerApproverProbe]: AuthProvidersManageScope,
  [WS_METHODS.secretBrokerApproverPair]: AuthProvidersManageScope,
  [WS_METHODS.secretBrokerApproverSync]: AuthProvidersManageScope,
  [WS_METHODS.secretBrokerApproverListScope]: AuthProvidersManageScope,
  [WS_METHODS.secretBrokerApproverPreview]: AuthProvidersManageScope,
  [WS_METHODS.secretBrokerApproverApprove]: AuthProvidersManageScope,
  [WS_METHODS.secretBrokerApproverOvernightPass]: AuthProvidersManageScope,
  [WS_METHODS.secretBrokerApproverAdminAction]: AuthProvidersManageScope,
  // Force stop kills agent processes, as Stop on a terminal does.
  [ORCHESTRATION_V2_WS_METHODS.forceStopThread]: AuthOrchestrationOperateScope,
  [WS_METHODS.providerSessionMcpServerAction]: AuthOrchestrationOperateScope,
  // Finishing /mcp's sign-in stores the credential, as provider.mcpSignIn.complete does.
  [WS_METHODS.providerSessionMcpOAuthCallback]: AuthProvidersManageScope,
  // Typing can make the provider upload the conversation ahead of the prompt, which spends usage.
  [WS_METHODS.providerSessionDraftActivity]: AuthOrchestrationOperateScope,
  // Seeing and driving the host's screen is at least what a terminal on it allows.
  [WS_METHODS.remoteDesktopConnect]: AuthTerminalOperateScope,
  [WS_METHODS.peerLinksLink]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksUnlink]: AuthAccessWriteScope,
  // A link lets every agent here reach the other environment: Settings' bar.
  [WS_METHODS.peerLinksAnswerRequest]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksPairClient]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksPairLink]: AuthAccessWriteScope,
  // Approving an agent or minting its token hands out access, as pairing a client does.
  [WS_METHODS.agentSignInsAnswer]: AuthAccessWriteScope,
  [WS_METHODS.agentTokensIssue]: AuthAccessWriteScope,
  // Moving a thread ends its work here and starts it on the linked environment.
  [WS_METHODS.threadHandoffStart]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadHandoffCancel]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadHandoffAdopt]: AuthOrchestrationOperateScope,
} as const;
export type ClientGuardedRpcTag = keyof typeof CLIENT_GUARDED_RPC_SCOPES;

const HUB_CARD_REQUEST_PREFIX = "runtime-request:hub-exec:onicode-card:";

/** The runtime request of an Onicode confirmation card, by the card's key. */
export const hubCardRequestId = (key: string) => `${HUB_CARD_REQUEST_PREFIX}${key}:1`;

// Approving these writes what `providers:manage` guards: instructions and plugins.
const PROVIDERS_MANAGE_CARD_PREFIXES = ["instructions:", "plugin:"].map(
  (key) => `${HUB_CARD_REQUEST_PREFIX}${key}`,
);

/**
 * A `runtime-request.respond` that approves an instructions or plugin card. The server requires
 * `providers:manage` for it, as for `instructions.write` and `plugins.install`; declining is free.
 */
export function approvesProvidersManageCard(command: unknown): boolean {
  if (typeof command !== "object" || command === null) return false;
  const { type, requestId, decision } = command as Readonly<Record<string, unknown>>;
  return (
    type === "runtime-request.respond" &&
    typeof requestId === "string" &&
    decision !== "decline" &&
    decision !== "cancel" &&
    PROVIDERS_MANAGE_CARD_PREFIXES.some((prefix) => requestId.startsWith(prefix))
  );
}

const decodePrepareThread = Schema.decodeUnknownSync(GitPreparePullRequestThreadInput);
const decodeStackedAction = Schema.decodeUnknownSync(GitRunStackedActionInput);
const isMcpSignInAction = Schema.is(
  Schema.Struct({ action: Schema.Literals(["authenticate", "clear-auth"]) }),
);
const decodeLinkPairing = Schema.decodeUnknownSync(PeerLinkLinkPairingInput);

const PROFILE_SYNC_ADMIN_SCOPES: ReadonlyArray<AuthEnvironmentScope> = [
  AuthAccessWriteScope,
  AuthSettingsWriteScope,
  AuthProvidersManageScope,
];

const PROFILE_SYNC_ADMIN_METHODS: ReadonlySet<string> = new Set([
  WS_METHODS.profileSyncCreate,
  WS_METHODS.profileSyncPrepareJoin,
  WS_METHODS.profileSyncAdmit,
  WS_METHODS.profileSyncRemoveMember,
  WS_METHODS.profileSyncLeave,
  WS_METHODS.profileSyncResolveDispute,
  WS_METHODS.profileSyncStartCleanEpoch,
  WS_METHODS.profileSyncConfigureRelay,
  WS_METHODS.profileSyncSetCredentialSync,
  WS_METHODS.profileSyncExportBackup,
  WS_METHODS.profileSyncImportBackup,
]);

const isProfileSyncApproveTarget = Schema.is(
  Schema.Struct({ ns: Schema.String, key: Schema.String }),
);
const isProfileSyncBatchTargets = Schema.is(
  Schema.Struct({ items: Schema.Array(Schema.Struct({ ns: Schema.String, key: Schema.String })) }),
);
const isProfileSyncHistoryKind = Schema.is(Schema.Struct({ kind: Schema.String }));
const isThemeWithCss = Schema.is(Schema.Struct({ theme: Schema.Struct({ css: Schema.String }) }));

export function clientRpcRequiredScopes(
  method: string,
  input: unknown,
): readonly AuthEnvironmentScope[] {
  if (PROFILE_SYNC_ADMIN_METHODS.has(method)) {
    return PROFILE_SYNC_ADMIN_SCOPES;
  }
  if (
    method === WS_METHODS.profileSyncApprove ||
    method === WS_METHODS.profileSyncRejectApproval ||
    method === WS_METHODS.profileSyncRevertEntry
  ) {
    return isProfileSyncApproveTarget(input)
      ? requiredScopesForProfileSyncApproval(input.ns, input.key)
      : [AuthProvidersManageScope, AuthSettingsWriteScope];
  }
  if (
    method === WS_METHODS.profileSyncApproveBatch ||
    method === WS_METHODS.profileSyncRejectBatch
  ) {
    if (!isProfileSyncBatchTargets(input) || input.items.length === 0) {
      return [AuthProvidersManageScope, AuthSettingsWriteScope];
    }
    const scopes = new Set<AuthEnvironmentScope>();
    for (const item of input.items) {
      for (const scope of requiredScopesForProfileSyncApproval(item.ns, item.key)) {
        scopes.add(scope);
      }
    }
    return [...scopes];
  }
  if (method === WS_METHODS.profileSyncCompleteJoin) {
    const optsOutOfTrust =
      typeof input === "object" &&
      input !== null &&
      "trustAdmitter" in input &&
      (input as { readonly trustAdmitter?: unknown }).trustAdmitter === false;
    return optsOutOfTrust
      ? PROFILE_SYNC_ADMIN_SCOPES
      : [
          AuthAccessWriteScope,
          AuthSettingsWriteScope,
          AuthProvidersManageScope,
          AuthTerminalOperateScope,
          AuthOrchestrationOperateScope,
        ];
  }
  if (method === WS_METHODS.profileSyncSetMemberExecTrust) {
    const isRevoke =
      typeof input === "object" &&
      input !== null &&
      "enabled" in input &&
      (input as { readonly enabled?: unknown }).enabled === false;
    return isRevoke
      ? PROFILE_SYNC_ADMIN_SCOPES
      : [
          AuthAccessWriteScope,
          AuthSettingsWriteScope,
          AuthProvidersManageScope,
          AuthTerminalOperateScope,
          AuthOrchestrationOperateScope,
        ];
  }
  if (method === WS_METHODS.profileSyncTrustSkillOrigin) {
    return [AuthProvidersManageScope, AuthSettingsWriteScope];
  }
  if (method === WS_METHODS.profileSyncHistory) {
    return isProfileSyncHistoryKind(input) && input.kind === "instructions"
      ? [AuthProvidersManageScope]
      : [AuthSettingsWriteScope];
  }
  if (method === WS_METHODS.gitPreparePullRequestThread && input !== undefined) {
    const payload = decodePrepareThread(input);
    if (payload.mode === "worktree" && payload.threadId !== undefined)
      return [AuthSourceControlWriteScope, AuthOrchestrationOperateScope];
  }
  if (method === WS_METHODS.gitRunStackedAction && input !== undefined) {
    const payload = decodeStackedAction(input);
    if (
      payload.threadId !== undefined &&
      (payload.action === "create_pr" || payload.action === "commit_push_pr")
    )
      return [AuthSourceControlWriteScope, AuthOrchestrationReadScope];
  }
  if (method === WS_METHODS.serverUpsertEnvironmentTheme && isThemeWithCss(input)) {
    return [AuthSettingsWriteScope, AuthProvidersManageScope];
  }
  if (method === WS_METHODS.serverUpdateSettings && input !== undefined) {
    const scopes = requiredScopesForServerSettingsUpdate(
      input as Parameters<typeof requiredScopesForServerSettingsUpdate>[0],
    );
    // Only script writes wait for the grants here. Other settings writes go out before grants
    // load (shared settings sync relies on it), and the server checks them with the same rule.
    return scopes.includes(AuthOrchestrationOperateScope) ? scopes : [];
  }
  // Signing in or out of an MCP server changes a stored credential, as provider.mcpSignIn does.
  if (method === WS_METHODS.providerSessionMcpServerAction && isMcpSignInAction(input))
    return [AuthOrchestrationOperateScope, AuthProvidersManageScope];
  // Handing out access takes holding it: the caller gets back a credential it can spend itself.
  if (method === WS_METHODS.peerLinksPairLink && input !== undefined) {
    const held = mcpClientScopes(decodeLinkPairing(input).access);
    return [AuthAccessWriteScope, ...held];
  }
  // Tidying launches an auto-mode consolidation agent thread on the target repository.
  if (method === WS_METHODS.memoryTidy) {
    return [AuthProvidersManageScope, AuthOrchestrationOperateScope];
  }
  return Object.hasOwn(CLIENT_GUARDED_RPC_SCOPES, method)
    ? [CLIENT_GUARDED_RPC_SCOPES[method as ClientGuardedRpcTag]]
    : [];
}
