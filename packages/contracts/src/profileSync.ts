import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
} from "./auth.ts";
import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ExecutionEnvironmentPlatform } from "./environment.ts";
import type { ClientSettings, ProjectScopedServerSettingKey, ServerSettings } from "./settings.ts";

export const PROFILE_SYNC_PROTOCOL_VERSION = 1;
export const PROFILE_SYNC_ENVELOPE_VERSION = 1;

/** Five domain-separated signature preimage tags (every signature binds `profileId`). */
export const PROFILE_SYNC_SIGNATURE_DOMAINS = {
  entry: "onicode-profile-entry-v1",
  withdraw: "onicode-profile-withdraw-v1",
  sigmaHandshake: "onicode-profile-sync-sigma-v1",
  relayWrap: "onicode-profile-wrap-v1",
  relayHead: "onicode-profile-head-v1",
} as const;

export const PROFILE_SYNC_CLOCK_SKEW_TOLERANCE_MS = 5 * 60 * 1000;
export const PROFILE_SYNC_MAX_PLUGIN_BUNDLE_BYTES = 25 * 1024 * 1024;
export const PROFILE_SYNC_MAX_SKILL_BUNDLE_BYTES = 8 * 1024 * 1024;
export const PROFILE_SYNC_MAX_THEME_BACKGROUND_BYTES = 16 * 1024 * 1024;
export const PROFILE_SYNC_DEFAULT_PUBLISHER_BLOB_BUDGET_BYTES = 250 * 1024 * 1024;

export const ProfileId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("ProfileId"),
);
export type ProfileId = typeof ProfileId.Type;

export const ProfileMemberId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("ProfileMemberId"),
);
export type ProfileMemberId = typeof ProfileMemberId.Type;

export const ProfileReplicaId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("ProfileReplicaId"),
);
export type ProfileReplicaId = typeof ProfileReplicaId.Type;

/** Known namespaces in protocol v1; unknown namespaces are stored and relayed opaquely. */
export const KNOWN_PROFILE_NAMESPACES = [
  "profile",
  "member",
  "settings",
  "settings-exec",
  "provider",
  "provider-exec",
  "model-favorite",
  "model-pref",
  "instructions",
  "memory",
  "client",
  "keybinding",
  "theme",
  "theme-css",
  "theme-default",
  "repo-settings",
  "repo-exec",
  "mcp",
  "mcp-switch",
  "plugin",
  "skill",
  "workflow",
  "schedule",
  "text-generator",
  "usage-source",
  "secret-provider",
  "source-control-exec",
  "device-host",
  "issue-tracker-account",
  "relay",
] as const;
export type KnownProfileNamespace = (typeof KNOWN_PROFILE_NAMESPACES)[number];

export const ProfileNamespace = TrimmedNonEmptyString.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[a-z][a-z0-9-]*$/),
);
export type ProfileNamespace = typeof ProfileNamespace.Type;

/** `shared` = Class A auto-apply, `local` = Class C unsynced, `approval` = Class B exec_hash gated, `split` = partitioned across sub-namespaces. */
export type ProfileSyncRuleKind = "shared" | "local" | "approval" | "split";

export const SERVER_SETTINGS_SYNC = {
  // Class A — Shared (49 fields)
  favorites: "shared",
  providerModelPreferences: "shared",
  responseStreamingMode: "shared",
  enableProviderUpdateChecks: "shared",
  continueThreadsAfterServerUpdate: "shared",
  speechModelId: "shared",
  speechProjectCustomWords: "shared",
  speechPostProcessingModelSelection: "shared",
  defaultAutoPull: "shared",
  defaultModelSelection: "shared",
  fallbackModelSelection: "shared",
  githubStarPromptDismissed: "shared",
  sidebarAutoSettleAfterDays: "shared",
  compactIdleThreads: "shared",
  idleCompaction: "shared",
  snoozeLimitedThreads: "shared",
  autoResumeLimitedThreads: "shared",
  snoozePresets: "shared",
  hiddenThreadTags: "shared",
  hideTaggedThreads: "shared",
  threadGroupsEnabled: "shared",
  workflowSkippedRunsKept: "shared",
  promptSuggestionsEnabled: "shared",
  sidebarAutoSettleKeepPullRequests: "shared",
  sidebarAutoSettleOnMerge: "shared",
  defaultTheme: "shared",
  defaultThemeSetAt: "shared",
  defaultAppearance: "shared",
  defaultAppearanceSetAt: "shared",
  defaultThreadEnvMode: "shared",
  newWorktreesStartFromOrigin: "shared",
  worktreeSubmodules: "shared",
  ghqCloneLayout: "shared",
  textGenerationModelSelection: "shared",
  threadTitleInstructions: "shared",
  branchNamingMode: "shared",
  branchNamePrefix: "shared",
  branchNameInstructions: "shared",
  removeAgentCreditsOnMerge: "shared",
  sourceControlWritingStyle: "shared",
  sourceControlWriterModelSelection: "shared",
  reviewGuidesEnabled: "shared",
  reviewGuideModelSelection: "shared",
  reviewGuideInstructions: "shared",
  pullRequestMergeMethod: "shared",
  offeredSourceControlProviders: "shared",
  usageHistoryRetentionDays: "shared",
  usagePriceOverrides: "shared",
  usageModelAliases: "shared",
  usageModelFilter: "shared",
  disabledSkills: "shared",

  // Class B — Approval-gated (8 fields)
  defaultProjectScripts: "approval",
  cloudSpeechCredentials: "approval",
  textGenerators: "approval",
  usageLimitSources: "approval",
  secretProviders: "approval",
  deviceHosts: "approval",
  easDeviceHosts: "approval",
  farmDeviceHosts: "approval",

  // Split composite fields (4 fields)
  providerInstances: "split",
  mcpServers: "split",
  sourceControlHosts: "split",
  observability: "split",

  // Class C — Machine-local (40 fields)
  worktreeCleanup: "local",
  storageCleanup: "local",
  worktreesDirectory: "local",
  fastWorktreeCheckout: "local",
  codeMode: "local",
  previousWorktreesDirectories: "local",
  keepAwakeWhileAgentsWork: "local",
  enableAgentBrowserAccess: "local",
  enablePreviewTunnel: "local",
  speechAcceleration: "local",
  speechModelUnloadTimeout: "local",
  projectAgentBrowserAccessOverrides: "local",
  projectScriptOverrides: "local",
  projectAutoPullOverrides: "local",
  defaultRuntimeMode: "local",
  projectSettingsOverrides: "local",
  projectSettingsFolded: "local",
  providerDisplayNamesMigrated: "local",
  enableAgentDeviceAccess: "local",
  enableAgentBrowserUse: "local",
  agentBrowserUseTarget: "local",
  agentBrowserUsePort: "local",
  enableAgentComputerAccess: "local",
  agentComputerPermissionMode: "local",
  agentComputerAccessProviders: "local",
  tailnetSignIn: "local",
  enableDeviceSupport: "local",
  deviceOnboardingCompleted: "local",
  publicWebhooksEnabled: "local",
  publicAgentsEnabled: "local",
  linkedEnvironmentsEnabled: "local",
  workflowsEnabled: "local",
  mcpGatewayEnabled: "local",
  backgroundActivity: "local",
  automaticGitFetchInterval: "local",
  providerHealthRefreshInterval: "local",
  backgroundActivityProfile: "local",
  environmentIcon: "local",
  environmentName: "local",
  addProjectBaseDirectory: "local",
} as const satisfies { readonly [K in keyof ServerSettings]: ProfileSyncRuleKind };

export const PROJECT_SCOPED_SYNC_RULES = {
  // Excluded from Shared Repo (6 local host-posture keys)
  worktreeCleanup: "local",
  defaultRuntimeMode: "local",
  enableAgentBrowserAccess: "local",
  enableAgentBrowserUse: "local",
  enableAgentDeviceAccess: "local",
  enableAgentComputerAccess: "local",

  // Shared Repo (23 portable keys; disabledSkills clamped against This Machine)
  defaultModelSelection: "shared",
  defaultThreadEnvMode: "shared",
  newWorktreesStartFromOrigin: "shared",
  worktreeSubmodules: "shared",
  defaultAutoPull: "shared",
  textGenerationModelSelection: "shared",
  threadTitleInstructions: "shared",
  sourceControlWriterModelSelection: "shared",
  reviewGuideModelSelection: "shared",
  reviewGuideInstructions: "shared",
  sourceControlWritingStyle: "shared",
  removeAgentCreditsOnMerge: "shared",
  branchNamingMode: "shared",
  branchNamePrefix: "shared",
  branchNameInstructions: "shared",
  pullRequestMergeMethod: "shared",
  sidebarAutoSettleOnMerge: "shared",
  sidebarAutoSettleAfterDays: "shared",
  sidebarAutoSettleKeepPullRequests: "shared",
  continueThreadsAfterServerUpdate: "shared",
  responseStreamingMode: "shared",
  speechProjectCustomWords: "shared",
  disabledSkills: "shared",

  // Approval / Split (scripts in repo-exec; mcpServers splits switches vs transports vs .mcp.json local)
  defaultProjectScripts: "approval",
  mcpServers: "split",
} as const satisfies { readonly [K in ProjectScopedServerSettingKey]: ProfileSyncRuleKind };

export const CLIENT_SETTINGS_SYNC = {
  // Portable desktop client preferences (53 fields)
  diffColorScheme: "shared",
  diffFilesCollapsed: "shared",
  diffIgnoreWhitespace: "shared",
  diffLayout: "shared",
  chatWidth: "shared",
  htmlPreviewWidth: "shared",
  effortDisplay: "shared",
  loadBalancingEnabled: "shared",
  loadBalancingWeights: "shared",
  appearanceContrast: "shared",
  browserDefaultViewport: "shared",
  browserDefaultAppearance: "shared",
  browserRecordingFrameRate: "shared",
  browserRecordingShowKeyPresses: "shared",
  browserRecordingShowMousePresses: "shared",
  browserLinkTarget: "shared",
  browserSearchEngine: "shared",
  browserAutoShowFloatingPreview: "shared",
  confirmQuit: "shared",
  confirmThreadArchive: "shared",
  confirmTerminalClose: "shared",
  confirmThreadDelete: "shared",
  confirmThreadUnpin: "shared",
  environmentIdentificationMode: "shared",
  persistComposerContextStrip: "shared",
  pullRequestLinksOpenInApp: "shared",
  composerRichTextEnabled: "shared",
  followUpBehavior: "shared",
  sideThreadOpenTarget: "shared",
  proactivePanelsEnabled: "shared",
  showSkillsInSlashMenu: "shared",
  boringSidebarEnabled: "shared",
  boringSidebarMultilineRows: "shared",
  threadPopoutWindowsEnabled: "shared",
  toolCallVisibility: "shared",
  screenReaderAnnouncements: "shared",
  screenReaderWindowTitle: "shared",
  threadDetailsUsageEnabled: "shared",
  threadDetailsItems: "shared",
  threadDetailsOrder: "shared",
  sidebarRowLayout: "shared",
  sidebarWorkingShelfEnabled: "shared",
  sidebarProjectGroupingMode: "shared",
  sidebarProjectGroupingOverrides: "shared",
  sidebarProjectSortOrder: "shared",
  sidebarThreadSortOrder: "shared",
  timestampFormat: "shared",
  speechLanguage: "shared",
  speechTranslateToEnglish: "shared",
  speechCustomWords: "shared",
  speechSilenceFiltering: "shared",
  speechStreaming: "shared",
  speechRemoveFillerWords: "shared",
  speechPostProcessingPrompt: "shared",
  speechCorrectionWord: "shared",
  language: "shared",
  wordWrap: "shared",
  mathRenderingEnabled: "shared",

  // Device-local (never synced — 35 fields)
  notificationMode: "local",
  inAppNotificationsEnabled: "local",
  panelAnimationDurationMs: "local",
  browserDefaultZoomFactor: "local",
  browserCustomSearchUrl: "local",
  remoteDesktopHostEnabled: "local",
  browserProfiles: "local",
  browserDefaultProfileId: "local",
  glassOpacity: "local",
  fontSizeInterface: "local",
  fontSizePrompt: "local",
  fontSizeCode: "local",
  fontSizeTerminal: "local",
  fontFamilyCode: "local",
  fontFamilyComposer: "local",
  fontFamilySans: "local",
  fontFamilyTerminal: "local",
  fontSmoothing: "local",
  onboardingCompletedAt: "local",
  githubStarPromptDismissed: "local",
  favorites: "local",
  providerModelPreferences: "local",
  pullRequestMergeMethodOverrides: "local",
  sendShortcut: "local",
  voiceMicrophone: "local",
  voiceMicrophones: "local",
  voiceShortcutMode: "local",
  readAloud: "local",
  snapShotEnabled: "local",
  snapShotIncludeAccessibility: "local",
  snapShotShortcut: "local",
  snapShotPlaySound: "local",
  snapShotSound: "local",
  snapShotFlash: "local",
  snapShotAnimations: "local",
} as const satisfies { readonly [K in keyof ClientSettings]: "shared" | "local" };

/** Dynamic scope authorization for `profileSync.approve` by target namespace and key. */
export function requiredScopesForProfileSyncApproval(
  ns: string,
  key: string,
): ReadonlyArray<AuthEnvironmentScope> {
  if (ns === "workflow") {
    return [AuthTerminalOperateScope, AuthProvidersManageScope];
  }
  if (
    ns === "schedule" ||
    (ns === "settings-exec" && key === "defaultProjectScripts") ||
    (ns === "repo-exec" && key.endsWith("/defaultProjectScripts"))
  ) {
    return [AuthOrchestrationOperateScope, AuthSettingsWriteScope];
  }
  return [AuthProvidersManageScope, AuthSettingsWriteScope];
}

export const ProfileSyncHeldReason = Schema.Literals([
  "unsupported_namespace",
  "unsupported_schema",
  "future_clock",
  "revoked_origin",
  "mutual_removal",
  "duplicate_replica",
  "awaiting_blob",
  "policy_locked",
  "shadowed_native",
  "too_large",
  "approval",
]);
export type ProfileSyncHeldReason = typeof ProfileSyncHeldReason.Type;

export const ProfileSyncClockState = Schema.Literals(["ok", "ahead", "behind_suspected"]);
export type ProfileSyncClockState = typeof ProfileSyncClockState.Type;

export const ProfileSyncMemberAdmit = Schema.Struct({
  memberId: ProfileMemberId,
  environmentId: EnvironmentId,
  signPubKeyB64: TrimmedNonEmptyString,
  encPubKeyB64: TrimmedNonEmptyString,
  admittedBy: ProfileMemberId,
  admittedAt: IsoDateTime,
});
export type ProfileSyncMemberAdmit = typeof ProfileSyncMemberAdmit.Type;

export const ProfileSyncMemberSelf = Schema.Struct({
  label: TrimmedNonEmptyString,
  platform: ExecutionEnvironmentPlatform,
  alwaysOn: Schema.Boolean,
  origins: Schema.Array(TrimmedNonEmptyString),
});
export type ProfileSyncMemberSelf = typeof ProfileSyncMemberSelf.Type;

export const ProfileSyncMemberReplica = Schema.Struct({
  replicaId: ProfileReplicaId,
  succeeds: Schema.NullOr(ProfileReplicaId),
  createdAt: IsoDateTime,
});
export type ProfileSyncMemberReplica = typeof ProfileSyncMemberReplica.Type;

export const ProfileSyncMemberRemoved = Schema.Struct({
  removedBy: ProfileMemberId,
  keepAdmitted: Schema.Array(ProfileMemberId),
  reason: Schema.optionalKey(Schema.String),
  removedAt: IsoDateTime,
});
export type ProfileSyncMemberRemoved = typeof ProfileSyncMemberRemoved.Type;

export const ProfileSyncMemberSummary = Schema.Struct({
  memberId: ProfileMemberId,
  environmentId: EnvironmentId,
  replicaId: Schema.NullOr(ProfileReplicaId),
  label: TrimmedNonEmptyString,
  platform: Schema.optionalKey(ExecutionEnvironmentPlatform),
  alwaysOn: Schema.Boolean,
  origins: Schema.Array(TrimmedNonEmptyString),
  status: Schema.Literals(["active", "removed", "disputed", "unendorsed"]),
  isSelf: Schema.Boolean,
  admittedBy: Schema.Array(ProfileMemberId),
  connected: Schema.Boolean,
  lastSyncedAt: Schema.NullOr(IsoDateTime),
});
export type ProfileSyncMemberSummary = typeof ProfileSyncMemberSummary.Type;

export const ProfileSyncPendingApproval = Schema.Struct({
  ns: ProfileNamespace,
  key: TrimmedNonEmptyString,
  execHash: TrimmedNonEmptyString,
  originMemberId: ProfileMemberId,
  originLabel: TrimmedNonEmptyString,
  summary: Schema.String,
  detail: Schema.optionalKey(Schema.String),
  targetUrls: Schema.Array(Schema.String),
  secretNames: Schema.Array(Schema.String),
  warnings: Schema.Array(Schema.String),
  isUpdate: Schema.Boolean,
  canAutoAcceptUpdates: Schema.Boolean,
  requiredScopes: Schema.Array(Schema.String),
  updatedAt: IsoDateTime,
});
export type ProfileSyncPendingApproval = typeof ProfileSyncPendingApproval.Type;

export const ProfileSyncAttentionKind = Schema.Literals([
  "approval",
  "provider_sign_in",
  "secret_provider_locked",
  "local_secret_missing",
  "future_clock",
  "clock_ahead",
  "clock_behind",
  "duplicate_replica",
  "mutual_removal",
  "shadowed_native",
  "too_large",
  "instructions_updated",
  "relay_gap",
  "repo_bind_prompt",
  "repo_remote_changed",
]);
export type ProfileSyncAttentionKind = typeof ProfileSyncAttentionKind.Type;

export const ProfileSyncAttentionItem = Schema.Struct({
  id: TrimmedNonEmptyString,
  ns: Schema.String,
  key: Schema.String,
  kind: ProfileSyncAttentionKind,
  title: Schema.String,
  detail: Schema.String,
  activatesAt: Schema.optionalKey(IsoDateTime),
  createdAt: IsoDateTime,
});
export type ProfileSyncAttentionItem = typeof ProfileSyncAttentionItem.Type;

export const ProfileRelayConfig = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("folder"),
    enabled: Schema.Boolean,
    /** Folder path is machine-local (Class C); stored locally per machine. */
    localPath: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("s3"),
    enabled: Schema.Boolean,
    endpoint: TrimmedNonEmptyString,
    bucket: TrimmedNonEmptyString,
    region: TrimmedNonEmptyString,
    prefix: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
    forcePathStyle: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  }),
]);
export type ProfileRelayConfig = typeof ProfileRelayConfig.Type;

export const ProfileSyncStatus = Schema.Struct({
  enabled: Schema.Boolean,
  policyDeniedReason: Schema.optionalKey(Schema.String),
  profileId: Schema.NullOr(ProfileId),
  profileName: Schema.NullOr(TrimmedNonEmptyString),
  memberId: Schema.NullOr(ProfileMemberId),
  replicaId: Schema.NullOr(ProfileReplicaId),
  clockState: ProfileSyncClockState,
  memberCount: NonNegativeInt,
  connectedPeerCount: NonNegativeInt,
  pendingApprovalCount: NonNegativeInt,
  attentionCount: NonNegativeInt,
  tombstoneCount: NonNegativeInt,
  blobBytes: NonNegativeInt,
  relay: Schema.NullOr(
    Schema.Struct({
      kind: Schema.Literals(["folder", "s3"]),
      enabled: Schema.Boolean,
      lastSyncedAt: Schema.NullOr(IsoDateTime),
      warning: Schema.optionalKey(Schema.String),
    }),
  ),
  lastReconciledAt: Schema.NullOr(IsoDateTime),
});
export type ProfileSyncStatus = typeof ProfileSyncStatus.Type;

export const RepoBindingVia = Schema.Literals([
  "clone",
  "worktree",
  "grandfathered",
  "confirmed",
  "manual",
  "unlinked",
]);
export type RepoBindingVia = typeof RepoBindingVia.Type;

export const RepoBindingRecord = Schema.Struct({
  projectId: ProjectId,
  repoScopeKey: Schema.NullOr(TrimmedNonEmptyString),
  boundVia: RepoBindingVia,
  boundAt: IsoDateTime,
});
export type RepoBindingRecord = typeof RepoBindingRecord.Type;

export const ProfileJoinPrepareResult = Schema.Struct({
  environmentId: EnvironmentId,
  memberId: ProfileMemberId,
  label: TrimmedNonEmptyString,
  platform: ExecutionEnvironmentPlatform,
  signPubKeyB64: TrimmedNonEmptyString,
  encPubKeyB64: TrimmedNonEmptyString,
});
export type ProfileJoinPrepareResult = typeof ProfileJoinPrepareResult.Type;

export const ProfileJoinAdmitInput = Schema.Struct({
  candidate: ProfileJoinPrepareResult,
  alwaysOn: Schema.optionalKey(Schema.Boolean),
  origins: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
});
export type ProfileJoinAdmitInput = typeof ProfileJoinAdmitInput.Type;

export const ProfileJoinBundle = Schema.Struct({
  profileId: ProfileId,
  profileName: TrimmedNonEmptyString,
  founderMemberId: ProfileMemberId,
  admitEntriesJson: Schema.String,
  peerOrigins: Schema.Array(TrimmedNonEmptyString),
});
export type ProfileJoinBundle = typeof ProfileJoinBundle.Type;

export const ProfileSyncErrorReason = Schema.Literals([
  "not_in_profile",
  "already_in_profile",
  "duplicate_environment",
  "policy_denied",
  "invalid_signature",
  "invalid_input",
  "member_not_found",
  "approval_mismatch",
  "approval_not_found",
  "clock_ahead",
  "relay_error",
  "backup_error",
  "storage_error",
]);
export type ProfileSyncErrorReason = typeof ProfileSyncErrorReason.Type;

export class ProfileSyncError extends Schema.TaggedError<ProfileSyncError>()("ProfileSyncError", {
  reason: ProfileSyncErrorReason,
  detail: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}
