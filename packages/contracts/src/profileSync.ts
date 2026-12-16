import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  AuthAccessWriteScope,
  AuthClientPresentationMetadata,
  AuthEnvironmentScope,
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthTerminalOperateScope,
} from "./auth.ts";
import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProfileId,
  ProjectId,
  ScheduledTaskId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ExecutionEnvironmentPlatform } from "./environment.ts";
import { SyncedInstructionsEntry, SyncedInstructionsScope } from "./instructions.ts";
import {
  ScheduledTaskRunStatus,
  ScheduledTaskSchedule,
  ScheduledTaskThreadMode,
} from "./scheduledTask.ts";
import type {
  ClientSettings,
  ProjectScopedServerSettingKey,
  ServerSettings,
  ServerSettingsPatch,
} from "./settings.ts";

export const PROFILE_SYNC_PROTOCOL_VERSION = 1;
export const PROFILE_SYNC_ENVELOPE_VERSION = 1;

/** Domain-separated signature preimage tags (every signature binds `profileId`). */
export const PROFILE_SYNC_SIGNATURE_DOMAINS = {
  entry: "onicode-profile-entry-v1",
  withdraw: "onicode-profile-withdraw-v1",
  sigmaHandshake: "onicode-profile-sync-sigma-v1",
  relayWrap: "onicode-profile-wrap-v1",
  relayHead: "onicode-profile-head-v1",
  sessionVoucher: "onicode-profile-vouch-v1",
} as const;

export const PROFILE_SYNC_CAPABILITY_PERSISTENT_V1 = "persistent-v1" as const;

export const PROFILE_SYNC_CLIENT_PREF_KEY_PATTERN = /^[a-zA-Z0-9._:/-]{1,128}$/;
export const PROFILE_SYNC_CLIENT_INSTALL_ID_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/;
export const PROFILE_SYNC_CLIENT_PREF_MAX_VALUE_BYTES = 64 * 1024;
export const PROFILE_SYNC_CLIENT_PREF_MAX_KEYS = 512;
export const PROFILE_SYNC_CLIENT_PREF_MAX_TOTAL_BYTES = 4 * 1024 * 1024;
/** Device-only Tier C security preferences that servers refuse to store in profile sync. */
export const PROFILE_SYNC_CLIENT_PREF_SECURITY_DENYLIST = [
  "remoteDesktopHostEnabled",
  "voiceMicrophone",
  "voiceMicrophones",
  "snapShotEnabled",
] as const;
export const PROFILE_SYNC_SESSION_VOUCHER_TTL_MS = 10 * 60 * 1000;

export const PROFILE_SYNC_CLOCK_SKEW_TOLERANCE_MS = 5 * 60 * 1000;
export const PROFILE_SYNC_MAX_PLUGIN_BUNDLE_BYTES = 25 * 1024 * 1024;
export const PROFILE_SYNC_MAX_SKILL_BUNDLE_BYTES = 8 * 1024 * 1024;
export const PROFILE_SYNC_MAX_THEME_BACKGROUND_BYTES = 16 * 1024 * 1024;

export { ProfileId };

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
  "provider-pool",
  "model-favorite",
  "model-pref",
  "instructions",
  "memory",
  "client",
  "client-pref",
  "client-device",
  "member-digest",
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
  "source-control-exec",
  "device-host",
  "issue-tracker-account",
  "relay",
  "credential",
] as const;
export type KnownProfileNamespace = (typeof KNOWN_PROFILE_NAMESPACES)[number];

export const ProfileNamespace = TrimmedNonEmptyString.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[a-z][a-z0-9-]*$/),
);
export type ProfileNamespace = typeof ProfileNamespace.Type;

/**
 * `shared` = Class A auto-apply, `local` = Class C unsynced, `approval` = Class B exec_hash gated,
 * `split` = partitioned across sub-namespaces, `legacy` = deprecated compatibility shim (never synced).
 */
export type ProfileSyncRuleKind = "shared" | "local" | "approval" | "split" | "legacy";

export const SERVER_SETTINGS_SYNC = {
  // Class A: auto-synced shared fields (56 fields)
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
  idleCompaction: "shared",
  backgroundCompactionEnabled: "shared",
  snoozeLimitedThreads: "shared",
  autoResumeLimitedThreads: "shared",
  snoozePresets: "shared",
  hiddenThreadTags: "shared",
  hideTaggedThreads: "shared",
  threadGroupsEnabled: "shared",
  workflowsEnabled: "shared",
  workflowSkippedRunsKept: "shared",
  promptSuggestionsEnabled: "shared",
  sidebarAutoSettleKeepPullRequests: "shared",
  sidebarAutoSettleOnMerge: "shared",
  defaultTheme: "shared",
  defaultThemeSetAt: "shared",
  defaultAppearance: "shared",
  defaultAppearanceSetAt: "shared",
  defaultSidebarRowLayout: "shared",
  defaultSidebarRowLayoutSetAt: "shared",
  defaultThreadEnvMode: "shared",
  newWorktreesStartFromOrigin: "shared",
  worktreeSubmodules: "shared",
  fastWorktreeCheckout: "shared",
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
  disabledAgentMcpServers: "shared",
  providerPools: "shared",

  // Class B — Approval-gated (7 fields)
  defaultProjectScripts: "approval",
  cloudSpeechCredentials: "approval",
  textGenerators: "approval",
  usageLimitSources: "approval",
  deviceHosts: "approval",
  easDeviceHosts: "approval",
  farmDeviceHosts: "approval",

  // Split composite fields (5 fields)
  providerInstances: "split",
  mcpServers: "split",
  sourceControlHosts: "split",
  observability: "split",
  storageCleanup: "split",

  // Class C — Machine-local (31 fields)
  autoUpdateProviders: "local",
  codexMcpToolApprovals: "local",
  worktreesDirectory: "local",
  previousWorktreesDirectories: "local",
  keepAwakeWhileAgentsWork: "local",
  enableAgentBrowserAccess: "local",
  enablePreviewTunnel: "local",
  speechAcceleration: "local",
  speechModelUnloadTimeout: "local",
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
  dismissedMcpSignIns: "local",
  backgroundActivity: "local",
  environmentIcon: "local",
  environmentName: "local",
  addProjectBaseDirectory: "local",

  // Legacy — Deprecated compatibility shims (4 fields; never synced, kept optional on disk)
  worktreeCleanup: "legacy",
  automaticGitFetchInterval: "legacy",
  providerHealthRefreshInterval: "legacy",
  backgroundActivityProfile: "legacy",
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

/**
 * Exhaustive mapping from every `ServerSettingsPatch` key (including synthetic/incremental ops
 * like `setModelFavorites`, `setModelsHidden`, `setProviderModelOrder`, `migrateModelPreferences`,
 * `removeProjectMcpServer`, `setAgentMcpServerOff`) to the `ServerSettings` keys it mutates.
 * Enforced at compile time so new patch ops can never silently skip profile sync publishing.
 */
export const SERVER_SETTINGS_PATCH_TARGET_KEYS = {
  rememberCodexMcpToolApproval: ["codexMcpToolApprovals"],
  revokeCodexMcpToolApprovals: ["codexMcpToolApprovals"],
  setModelFavorites: ["favorites"],
  setModelsHidden: ["providerModelPreferences"],
  setProviderModelOrder: ["providerModelPreferences"],
  setMcpSignInDismissals: ["dismissedMcpSignIns"],
  setDisabledAgentMcpServers: ["disabledAgentMcpServers"],
  setAgentMcpServerOff: ["disabledAgentMcpServers"],
  migrateModelPreferences: ["favorites", "providerModelPreferences"],
  favorites: ["favorites"],
  providerModelPreferences: ["providerModelPreferences"],
  worktreeCleanup: ["storageCleanup"],
  storageCleanup: ["storageCleanup"],
  worktreesDirectory: ["worktreesDirectory"],
  fastWorktreeCheckout: ["fastWorktreeCheckout"],
  responseStreamingMode: ["responseStreamingMode"],
  enableProviderUpdateChecks: ["enableProviderUpdateChecks"],
  autoUpdateProviders: ["autoUpdateProviders"],
  continueThreadsAfterServerUpdate: ["continueThreadsAfterServerUpdate"],
  keepAwakeWhileAgentsWork: ["keepAwakeWhileAgentsWork"],
  enableAgentBrowserAccess: ["enableAgentBrowserAccess"],
  enablePreviewTunnel: ["enablePreviewTunnel"],
  cloudSpeechCredentials: ["cloudSpeechCredentials"],
  speechModelId: ["speechModelId"],
  speechAcceleration: ["speechAcceleration"],
  speechModelUnloadTimeout: ["speechModelUnloadTimeout"],
  speechProjectCustomWords: ["speechProjectCustomWords"],
  speechPostProcessingModelSelection: ["speechPostProcessingModelSelection"],
  defaultAutoPull: ["defaultAutoPull"],
  defaultProjectScripts: ["defaultProjectScripts"],
  defaultModelSelection: ["defaultModelSelection"],
  defaultRuntimeMode: ["defaultRuntimeMode"],
  fallbackModelSelection: ["fallbackModelSelection"],
  projectSettingsOverrides: ["projectSettingsOverrides"],
  projectSettingsOverrideKeys: ["projectSettingsOverrides"],
  enableAgentDeviceAccess: ["enableAgentDeviceAccess"],
  enableAgentBrowserUse: ["enableAgentBrowserUse"],
  agentBrowserUseTarget: ["agentBrowserUseTarget"],
  agentBrowserUsePort: ["agentBrowserUsePort"],
  enableAgentComputerAccess: ["enableAgentComputerAccess"],
  agentComputerPermissionMode: ["agentComputerPermissionMode"],
  agentComputerAccessProviders: ["agentComputerAccessProviders"],
  tailnetSignIn: ["tailnetSignIn"],
  enableDeviceSupport: ["enableDeviceSupport"],
  deviceOnboardingCompleted: ["deviceOnboardingCompleted"],
  githubStarPromptDismissed: ["githubStarPromptDismissed"],
  deviceHosts: ["deviceHosts"],
  easDeviceHosts: ["easDeviceHosts"],
  farmDeviceHosts: ["farmDeviceHosts"],
  sidebarAutoSettleAfterDays: ["sidebarAutoSettleAfterDays"],
  idleCompaction: ["idleCompaction"],
  sidebarAutoSettleKeepPullRequests: ["sidebarAutoSettleKeepPullRequests"],
  sidebarAutoSettleOnMerge: ["sidebarAutoSettleOnMerge"],
  autoResumeLimitedThreads: ["autoResumeLimitedThreads"],
  snoozeLimitedThreads: ["snoozeLimitedThreads"],
  snoozePresets: ["snoozePresets"],
  hiddenThreadTags: ["hiddenThreadTags"],
  hideTaggedThreads: ["hideTaggedThreads"],
  publicWebhooksEnabled: ["publicWebhooksEnabled"],
  publicAgentsEnabled: ["publicAgentsEnabled"],
  threadGroupsEnabled: ["threadGroupsEnabled"],
  workflowsEnabled: ["workflowsEnabled"],
  workflowSkippedRunsKept: ["workflowSkippedRunsKept"],
  promptSuggestionsEnabled: ["promptSuggestionsEnabled"],
  backgroundCompactionEnabled: ["backgroundCompactionEnabled"],
  dismissedMcpSignIns: ["dismissedMcpSignIns"],
  disabledAgentMcpServers: ["disabledAgentMcpServers"],
  backgroundActivity: ["backgroundActivity"],
  automaticGitFetchInterval: ["backgroundActivity"],
  providerHealthRefreshInterval: ["backgroundActivity"],
  backgroundActivityProfile: ["backgroundActivity"],
  defaultTheme: ["defaultTheme"],
  defaultThemeSetAt: ["defaultThemeSetAt"],
  defaultAppearance: ["defaultAppearance"],
  defaultAppearanceSetAt: ["defaultAppearanceSetAt"],
  defaultSidebarRowLayout: ["defaultSidebarRowLayout"],
  defaultSidebarRowLayoutSetAt: ["defaultSidebarRowLayoutSetAt"],
  environmentIcon: ["environmentIcon"],
  environmentName: ["environmentName"],
  defaultThreadEnvMode: ["defaultThreadEnvMode"],
  newWorktreesStartFromOrigin: ["newWorktreesStartFromOrigin"],
  worktreeSubmodules: ["worktreeSubmodules"],
  addProjectBaseDirectory: ["addProjectBaseDirectory"],
  ghqCloneLayout: ["ghqCloneLayout"],
  textGenerationModelSelection: ["textGenerationModelSelection"],
  threadTitleInstructions: ["threadTitleInstructions"],
  branchNamingMode: ["branchNamingMode"],
  branchNamePrefix: ["branchNamePrefix"],
  branchNameInstructions: ["branchNameInstructions"],
  removeAgentCreditsOnMerge: ["removeAgentCreditsOnMerge"],
  sourceControlWritingStyle: ["sourceControlWritingStyle"],
  sourceControlWriterModelSelection: ["sourceControlWriterModelSelection"],
  reviewGuidesEnabled: ["reviewGuidesEnabled"],
  reviewGuideModelSelection: ["reviewGuideModelSelection"],
  reviewGuideInstructions: ["reviewGuideInstructions"],
  pullRequestMergeMethod: ["pullRequestMergeMethod"],
  observability: ["observability"],
  sourceControlHosts: ["sourceControlHosts"],
  offeredSourceControlProviders: ["offeredSourceControlProviders"],
  providerInstances: ["providerInstances"],
  providerPools: ["providerPools"],
  usageLimitSources: ["usageLimitSources"],
  textGenerators: ["textGenerators"],
  usageHistoryRetentionDays: ["usageHistoryRetentionDays"],
  usagePriceOverrides: ["usagePriceOverrides"],
  usageModelAliases: ["usageModelAliases"],
  mcpServers: ["mcpServers"],
  removeProjectMcpServer: ["projectSettingsOverrides"],
  disabledSkills: ["disabledSkills"],
} as const satisfies {
  readonly [K in keyof ServerSettingsPatch]-?: ReadonlyArray<keyof ServerSettings>;
};

export function serverSettingsKeysForPatch(
  patch: ServerSettingsPatch,
): ReadonlySet<keyof ServerSettings> {
  const keys = new Set<keyof ServerSettings>();
  for (const patchKey of Object.keys(patch) as Array<keyof ServerSettingsPatch>) {
    if (patch[patchKey] === undefined) continue;
    const mapped = SERVER_SETTINGS_PATCH_TARGET_KEYS[patchKey];
    if (mapped !== undefined) {
      for (const targetKey of mapped) {
        keys.add(targetKey);
      }
    }
  }
  return keys;
}

/** Client preference sync scope: shared, seed-once on join, most-private-wins, or local. */
export type ClientPrefScopeKind = "shared" | "seed-once" | "most-private-wins" | "local";

/** Classification for every `ClientSettings` key. */
export const CLIENT_SETTINGS_PREF_REGISTRY = {
  // Portable desktop client preferences (synced)
  diffColorScheme: "shared",
  diffFilesCollapsed: "shared",
  diffIgnoreWhitespace: "shared",
  diffLayout: "shared",
  chatWidth: "shared",
  htmlPreviewWidth: "shared",
  usageLimitsShowUsed: "shared",
  effortDisplay: "shared",
  loadBalancingEnabled: "shared",
  loadBalancingWeights: "shared",
  appearanceContrast: "shared",
  panelAnimationDurationMs: "shared",
  browserDefaultViewport: "shared",
  browserDefaultAppearance: "shared",
  browserRecordingFrameRate: "shared",
  browserRecordingShowKeyPresses: "shared",
  browserRecordingShowMousePresses: "shared",
  browserLinkTarget: "shared",
  browserSearchEngine: "shared",
  browserCustomSearchUrl: "shared",
  browserAutoShowFloatingPreview: "shared",
  browserProfiles: "shared",
  browserDefaultProfileId: "shared",
  confirmQuit: "shared",
  confirmThreadArchive: "shared",
  confirmTerminalClose: "shared",
  confirmThreadDelete: "shared",
  confirmThreadUnpin: "shared",
  environmentIdentificationMode: "shared",
  glassOpacity: "shared",
  fontFamilyCode: "shared",
  fontFamilyComposer: "shared",
  fontFamilySans: "shared",
  fontFamilyTerminal: "shared",
  fontSmoothing: "shared",
  onboardingCompletedAt: "shared",
  labsWarningAccepted: "shared",
  persistComposerContextStrip: "shared",
  pullRequestMergeMethodOverrides: "shared",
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
  sidebarRowLayoutSetAt: "shared",
  sidebarWorkingShelfEnabled: "shared",
  sidebarThreadGroupTint: "shared",
  sidebarProjectGroupingMode: "shared",
  sidebarProjectGroupingOverrides: "shared",
  sidebarProjectSortOrder: "shared",
  sidebarThreadSortOrder: "shared",
  timestampFormat: "shared",
  voiceShortcutMode: "shared",
  readAloud: "shared",
  speechLanguage: "shared",
  speechTranslateToEnglish: "shared",
  speechCustomWords: "shared",
  speechSilenceFiltering: "shared",
  speechStreaming: "shared",
  speechRemoveFillerWords: "shared",
  speechPostProcessingPrompt: "shared",
  speechCorrectionWord: "shared",
  language: "shared",
  snapShotIncludeAccessibility: "shared",
  snapShotShortcut: "shared",
  snapShotPlaySound: "shared",
  snapShotSound: "shared",
  snapShotFlash: "shared",
  snapShotAnimations: "shared",
  wordWrap: "shared",
  mathRenderingEnabled: "shared",
  sendShortcut: "shared",
  openThreadsAtLastUserMessage: "shared",

  // Seeded once on join when still at default, then stays device-local (display DPI / per-device focus)
  notificationMode: "seed-once",
  inAppNotificationsEnabled: "seed-once",
  browserDefaultZoomFactor: "seed-once",
  fontSizeInterface: "seed-once",
  fontSizePrompt: "seed-once",
  fontSizeCode: "seed-once",
  fontSizeTerminal: "seed-once",

  // Strictly device-local (hardware IDs, outbound IP/location, Tier C security switches)
  sidebarSkyWeatherEnabled: "local",
  sidebarSkyWeatherLocation: "local",
  remoteDesktopHostEnabled: "local",
  voiceMicrophone: "local",
  voiceMicrophones: "local",
  snapShotEnabled: "local",
} as const satisfies { readonly [K in keyof ClientSettings]: ClientPrefScopeKind };

/** Promoted client preferences persisted outside `ClientSettings` (desktop stores & mobile prefs). */
const STANDALONE_CLIENT_PREF_REGISTRY = {
  appearance: "shared",
  typographyAdvanced: "shared",
  hiddenNavigationEntries: "shared",
  preferredEditor: "shared",
  projectOrder: "shared",
  pullRequestSavedViews: "shared",
  pullRequestListPreferences: "shared",
  pullRequestCommentFilter: "shared",
  pullRequestFileTreeOpen: "shared",
  issueSavedViews: "shared",
  issueListPreferences: "shared",
  usagePagePreferences: "shared",
  diffHideTestFiles: "shared",
  diffFileTreeOpen: "shared",
  diffDefaultScope: "shared",
  fileExplorerOpen: "shared",
  renderMarkdown: "shared",
  renderBrowserFile: "shared",
  renderTable: "shared",
  renderMermaid: "shared",
  resizeImageAttachments: "shared",
  voiceRawAudio: "local",
  stickyModelSelectionByProvider: "shared",
  stickyOptionsByModelByProvider: "shared",
  stickyActiveProvider: "shared",
  errorReportingEnabled: "most-private-wins",
  // Mobile preferences synced via client-pref / client-device
  "mobile.hapticsEnabled": "shared",
  "mobile.autoFocusComposer": "shared",
  "mobile.compactThreads": "shared",
  "mobile.showToolDetails": "shared",
  "mobile.showThinkingBlocks": "shared",
  "mobile.showTimestamps": "shared",
  "mobile.defaultDiffMode": "shared",
  "mobile.voiceDictationLanguage": "shared",
  "mobile.pullRequestSavedViews": "shared",
  "mobile.issueSavedViews": "shared",
  "mobile.fontScale": "seed-once",
  "mobile.composerFontSize": "seed-once",
  "mobile.notificationsEnabled": "seed-once",
} as const satisfies Record<string, ClientPrefScopeKind>;

/** Single source of truth for all desktop & mobile client preference sync scopes. */
export const CLIENT_PREF_REGISTRY = {
  ...CLIENT_SETTINGS_PREF_REGISTRY,
  ...STANDALONE_CLIENT_PREF_REGISTRY,
} as const satisfies Record<string, ClientPrefScopeKind>;
export type ClientPrefKey = keyof typeof CLIENT_PREF_REGISTRY;

/** Returns the declared sync scope for a client preference key, defaulting unknown keys to `"local"`. */
export function clientPrefScopeForKey(key: string): ClientPrefScopeKind {
  return Object.hasOwn(CLIENT_PREF_REGISTRY, key)
    ? CLIENT_PREF_REGISTRY[key as ClientPrefKey]
    : "local";
}

const CUSTOM_SEARCH_URL_CREDENTIAL_PARAM_RE =
  /^(?:token|auth|api[_-]?key|key|secret|password|passwd|pwd|access[_-]?token|session|bearer)$/i;

/**
 * Returns true when a `browserCustomSearchUrl` template is empty or an HTTP(S) URL with no
 * embedded userinfo (`user:pass@`) and no credential-like query parameter, keeping authenticated
 * search templates strictly local across the profile sync boundary.
 */
export function isSyncableCustomSearchUrl(value: unknown): boolean {
  if (value === null || value === undefined || value === "") return true;
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed.length === 0) return true;
  try {
    const parsed = new URL(trimmed.replaceAll("%s", "query"));
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username !== "" || parsed.password !== "") return false;
    for (const key of parsed.searchParams.keys()) {
      if (CUSTOM_SEARCH_URL_CREDENTIAL_PARAM_RE.test(key)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Dynamic scope authorization for `profileSync.approve` by target namespace and key. */
export function requiredScopesForProfileSyncApproval(
  ns: string,
  key: string,
): ReadonlyArray<AuthEnvironmentScope> {
  if (ns === "relay") {
    return [AuthAccessWriteScope, AuthProvidersManageScope, AuthSettingsWriteScope];
  }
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
  capabilities: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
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
  capabilities: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  status: Schema.Literals(["active", "removed", "disputed", "unendorsed"]),
  isSelf: Schema.Boolean,
  admittedBy: Schema.Array(ProfileMemberId),
  connected: Schema.Boolean,
  transport: Schema.optionalKey(Schema.Literals(["direct", "ssh", "pipe", "relay", "offline"])),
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
  "workflow_triggers_quarantined",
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

export const ProfileSyncCoverageBucket = Schema.Struct({
  local: NonNegativeInt,
  synced: NonNegativeInt,
  held: NonNegativeInt,
});
export type ProfileSyncCoverageBucket = typeof ProfileSyncCoverageBucket.Type;

export const ProfileSyncRepoCoverage = Schema.Struct({
  bound: NonNegativeInt,
  unbound: NonNegativeInt,
  remoteChanged: NonNegativeInt,
});
export type ProfileSyncRepoCoverage = typeof ProfileSyncRepoCoverage.Type;

export const ProfileSyncCoverage = Schema.Struct({
  repos: ProfileSyncRepoCoverage,
  notes: ProfileSyncCoverageBucket,
  instructions: ProfileSyncCoverageBucket,
  settings: ProfileSyncCoverageBucket,
});
export type ProfileSyncCoverage = typeof ProfileSyncCoverage.Type;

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
      localPath: Schema.optionalKey(Schema.String),
      endpoint: Schema.optionalKey(Schema.String),
      bucket: Schema.optionalKey(Schema.String),
      region: Schema.optionalKey(Schema.String),
      prefix: Schema.optionalKey(Schema.String),
      forcePathStyle: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  lastReconciledAt: Schema.NullOr(IsoDateTime),
  syncCredentials: Schema.optionalKey(Schema.Boolean),
  syncedCredentialCount: Schema.optionalKey(NonNegativeInt),
  machineOverrideCount: Schema.optionalKey(NonNegativeInt),
  hasRelayS3Credentials: Schema.optionalKey(Schema.Boolean),
  coverage: Schema.optionalKey(ProfileSyncCoverage),
  relayUsable: Schema.optionalKey(Schema.Boolean),
  relayUnusableReason: Schema.optionalKey(Schema.String),
  /** Monotonic local ledger feed sequence (`nextFeedSeq - 1`), used by clients to trigger event-driven pipe sync. */
  feedSeq: Schema.optionalKey(NonNegativeInt),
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

export class RepoBindingError extends Schema.TaggedError<RepoBindingError>()("RepoBindingError", {
  message: Schema.String,
}) {}

export const ProfileSyncMembersResult = Schema.Struct({
  members: Schema.Array(ProfileSyncMemberSummary),
});
export type ProfileSyncMembersResult = typeof ProfileSyncMembersResult.Type;

export const ProfileSyncPendingApprovalsResult = Schema.Struct({
  approvals: Schema.Array(ProfileSyncPendingApproval),
});
export type ProfileSyncPendingApprovalsResult = typeof ProfileSyncPendingApprovalsResult.Type;

export const ProfileSyncAttentionResult = Schema.Struct({
  items: Schema.Array(ProfileSyncAttentionItem),
});
export type ProfileSyncAttentionResult = typeof ProfileSyncAttentionResult.Type;

export const ProfileSyncHistoryInput = Schema.Struct({
  kind: Schema.Literals(["instructions", "settings"]),
  scopeKey: Schema.optionalKey(Schema.String),
  ns: Schema.optionalKey(Schema.String),
  key: Schema.optionalKey(Schema.String),
});
export type ProfileSyncHistoryInput = typeof ProfileSyncHistoryInput.Type;

export const ProfileSyncInstructionHistoryRecord = Schema.Struct({
  id: TrimmedNonEmptyString,
  scopeKey: Schema.String,
  savedAt: Schema.String,
  originMemberId: ProfileMemberId,
  text: Schema.String,
});
export type ProfileSyncInstructionHistoryRecord = typeof ProfileSyncInstructionHistoryRecord.Type;

export const ProfileSyncSettingsRestoreRecord = Schema.Struct({
  id: TrimmedNonEmptyString,
  ns: Schema.String,
  key: Schema.String,
  prevValueJson: Schema.Unknown,
  replacedAt: Schema.String,
  byMemberId: ProfileMemberId,
  diffSummary: Schema.NullOr(Schema.String),
});
export type ProfileSyncSettingsRestoreRecord = typeof ProfileSyncSettingsRestoreRecord.Type;

export const ProfileSyncHistoryResult = Schema.Struct({
  kind: Schema.Literals(["instructions", "settings"]),
  instructions: Schema.optionalKey(Schema.Array(ProfileSyncInstructionHistoryRecord)),
  settings: Schema.optionalKey(Schema.Array(ProfileSyncSettingsRestoreRecord)),
});
export type ProfileSyncHistoryResult = typeof ProfileSyncHistoryResult.Type;

export const ProfileSyncReconcileInput = Schema.Struct({
  memberId: Schema.optionalKey(ProfileMemberId),
  force: Schema.optionalKey(Schema.Boolean),
});
export type ProfileSyncReconcileInput = typeof ProfileSyncReconcileInput.Type;

export const ProfileSyncReconcileResult = Schema.Struct({
  syncedPeers: NonNegativeInt,
  mergedEntries: NonNegativeInt,
  relayPulledEntries: NonNegativeInt,
  relayPushed: Schema.Boolean,
  appliedCount: NonNegativeInt,
  pendingApprovalCount: NonNegativeInt,
});
export type ProfileSyncReconcileResult = typeof ProfileSyncReconcileResult.Type;

export const ProfileSyncOfferRouteInput = Schema.Struct({
  memberId: ProfileMemberId,
  url: TrimmedNonEmptyString,
  ttlMs: Schema.optionalKey(PositiveInt),
});
export type ProfileSyncOfferRouteInput = typeof ProfileSyncOfferRouteInput.Type;

export const ProfileSyncOfferRouteResult = Schema.Struct({
  memberId: ProfileMemberId,
  url: TrimmedNonEmptyString,
  offeredAtMs: NonNegativeInt,
  expiresAtMs: NonNegativeInt,
});
export type ProfileSyncOfferRouteResult = typeof ProfileSyncOfferRouteResult.Type;

export const ProfileSyncCreateInput = Schema.Struct({
  profileName: TrimmedNonEmptyString,
  alwaysOn: Schema.optionalKey(Schema.Boolean),
  origins: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  syncCredentials: Schema.optionalKey(Schema.Boolean),
});
export type ProfileSyncCreateInput = typeof ProfileSyncCreateInput.Type;

export const ProfileSyncCompleteJoinInput = Schema.Struct({
  bundle: ProfileJoinBundle,
  alwaysOn: Schema.optionalKey(Schema.Boolean),
  origins: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  /**
   * When explicitly `false` (default for updated clients), joining clears standalone local
   * overrides and adopts the shared profile cleanly. When `true` or omitted (for wire
   * compatibility with older mobile clients), preserves legacy adopt-with-overrides behavior.
   */
  keepLocalOverrides: Schema.optionalKey(Schema.Boolean),
  /**
   * When `true` or omitted on an unmanaged personal profile, the joiner grants directional
   * receiver-local execution trust (`member_exec_trust`) to the admitting member(s). Set `false`
   * to keep all Class B entries from the admitter held for manual approval. Ignored under
   * ManagedPolicy unless `limits.sync.allowMemberExecTrust === true`.
   */
  trustAdmitter: Schema.optionalKey(Schema.Boolean),
});
export type ProfileSyncCompleteJoinInput = typeof ProfileSyncCompleteJoinInput.Type;

export const ProfileSyncStaticTokenRevokeItem = Schema.Struct({
  kind: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  target: Schema.optionalKey(TrimmedNonEmptyString),
  revokeUrl: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ProfileSyncStaticTokenRevokeItem = typeof ProfileSyncStaticTokenRevokeItem.Type;

export const ProfileSyncRemoveMemberInput = Schema.Struct({
  memberId: ProfileMemberId,
  keepAdmitted: Schema.Array(ProfileMemberId),
  reason: Schema.optionalKey(Schema.String),
  revokeSessions: Schema.optionalKey(Schema.Boolean),
  /** When true, roll back recent Class B exec entries authored by the removed member. */
  rollbackRecentExecEntries: Schema.optionalKey(Schema.Boolean),
  /** Lookback window (ms) for `rollbackRecentExecEntries`; defaults to 24 hours. */
  rollbackWindowMs: Schema.optionalKey(PositiveInt),
});
export type ProfileSyncRemoveMemberInput = typeof ProfileSyncRemoveMemberInput.Type;

export const ProfileSyncRemoveMemberResult = Schema.Struct({
  removedMemberId: ProfileMemberId,
  reauthoredCount: NonNegativeInt,
  purgedEntries: NonNegativeInt,
  purgedWithdrawals: NonNegativeInt,
  revokedPeerLink: Schema.Boolean,
  revokedSessionCount: NonNegativeInt,
  rotatedRelayKey: Schema.Boolean,
  rolledBackExecCount: Schema.optionalKey(NonNegativeInt),
  staticTokenRevokeChecklist: Schema.optionalKey(Schema.Array(ProfileSyncStaticTokenRevokeItem)),
});
export type ProfileSyncRemoveMemberResult = typeof ProfileSyncRemoveMemberResult.Type;

export const ProfileSyncLeaveInput = Schema.Struct({
  flattenToLocal: Schema.optionalKey(Schema.Boolean),
});
export type ProfileSyncLeaveInput = typeof ProfileSyncLeaveInput.Type;

export const ProfileSyncLeaveResult = Schema.Struct({
  leftProfileId: ProfileId,
});
export type ProfileSyncLeaveResult = typeof ProfileSyncLeaveResult.Type;

export const ProfileSyncResolveDisputeInput = Schema.Struct({
  targetMemberId: ProfileMemberId,
  decision: Schema.Literals(["keep", "remove"]),
});
export type ProfileSyncResolveDisputeInput = typeof ProfileSyncResolveDisputeInput.Type;

export const ProfileSyncResolveDisputeResult = Schema.Struct({
  targetMemberId: ProfileMemberId,
  decision: Schema.Literals(["keep", "remove"]),
});
export type ProfileSyncResolveDisputeResult = typeof ProfileSyncResolveDisputeResult.Type;

export const ProfileSyncStartCleanEpochInput = Schema.Struct({
  profileName: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ProfileSyncStartCleanEpochInput = typeof ProfileSyncStartCleanEpochInput.Type;

export const ProfileSyncStartCleanEpochResult = Schema.Struct({
  profileId: ProfileId,
  replicaId: ProfileReplicaId,
  authoredCount: NonNegativeInt,
});
export type ProfileSyncStartCleanEpochResult = typeof ProfileSyncStartCleanEpochResult.Type;

export const ProfileSyncApproveInput = Schema.Struct({
  ns: ProfileNamespace,
  key: TrimmedNonEmptyString,
  execHash: TrimmedNonEmptyString,
});
export type ProfileSyncApproveInput = typeof ProfileSyncApproveInput.Type;

export const ProfileSyncApproveResult = Schema.Struct({
  approved: Schema.Literal(true),
  ns: Schema.String,
  key: Schema.String,
  execHash: Schema.String,
});
export type ProfileSyncApproveResult = typeof ProfileSyncApproveResult.Type;

export const ProfileSyncRejectApprovalInput = Schema.Struct({
  ns: ProfileNamespace,
  key: TrimmedNonEmptyString,
  /** Optional execHash pin; when provided, only suppresses that exact revision until changed. */
  execHash: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ProfileSyncRejectApprovalInput = typeof ProfileSyncRejectApprovalInput.Type;

export const ProfileSyncRejectApprovalResult = Schema.Struct({
  rejected: Schema.Literal(true),
  ns: Schema.String,
  key: Schema.String,
  execHash: Schema.optionalKey(Schema.String),
});
export type ProfileSyncRejectApprovalResult = typeof ProfileSyncRejectApprovalResult.Type;

export const ProfileSyncApproveBatchItemResult = Schema.Struct({
  ns: Schema.String,
  key: Schema.String,
  execHash: Schema.String,
  ok: Schema.Boolean,
  error: Schema.optionalKey(Schema.String),
});
export type ProfileSyncApproveBatchItemResult = typeof ProfileSyncApproveBatchItemResult.Type;

export const ProfileSyncApproveBatchInput = Schema.Struct({
  items: Schema.Array(ProfileSyncApproveInput).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(200),
  ),
});
export type ProfileSyncApproveBatchInput = typeof ProfileSyncApproveBatchInput.Type;

export const ProfileSyncApproveBatchResult = Schema.Struct({
  results: Schema.Array(ProfileSyncApproveBatchItemResult),
  approvedCount: NonNegativeInt,
  failedCount: NonNegativeInt,
});
export type ProfileSyncApproveBatchResult = typeof ProfileSyncApproveBatchResult.Type;

export const ProfileSyncRejectBatchItemResult = Schema.Struct({
  ns: Schema.String,
  key: Schema.String,
  execHash: Schema.optionalKey(Schema.String),
  ok: Schema.Boolean,
  error: Schema.optionalKey(Schema.String),
});
export type ProfileSyncRejectBatchItemResult = typeof ProfileSyncRejectBatchItemResult.Type;

export const ProfileSyncRejectBatchInput = Schema.Struct({
  items: Schema.Array(ProfileSyncRejectApprovalInput).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(200),
  ),
});
export type ProfileSyncRejectBatchInput = typeof ProfileSyncRejectBatchInput.Type;

export const ProfileSyncRejectBatchResult = Schema.Struct({
  results: Schema.Array(ProfileSyncRejectBatchItemResult),
  rejectedCount: NonNegativeInt,
  failedCount: NonNegativeInt,
});
export type ProfileSyncRejectBatchResult = typeof ProfileSyncRejectBatchResult.Type;

export const ProfileSyncRevertEntryInput = Schema.Struct({
  ns: ProfileNamespace,
  key: TrimmedNonEmptyString,
});
export type ProfileSyncRevertEntryInput = typeof ProfileSyncRevertEntryInput.Type;

export const ProfileSyncRevertEntryResult = Schema.Struct({
  reverted: Schema.Literal(true),
  ns: Schema.String,
  key: Schema.String,
  execHash: Schema.String,
});
export type ProfileSyncRevertEntryResult = typeof ProfileSyncRevertEntryResult.Type;

export const ProfileSyncTrustSkillOriginInput = Schema.Struct({
  skillSlug: TrimmedNonEmptyString,
  originMemberId: ProfileMemberId,
  enabled: Schema.Boolean,
});
export type ProfileSyncTrustSkillOriginInput = typeof ProfileSyncTrustSkillOriginInput.Type;

export const ProfileSyncTrustSkillOriginResult = Schema.Struct({
  skillSlug: Schema.String,
  originSignPubHex: Schema.String,
  enabled: Schema.Boolean,
});
export type ProfileSyncTrustSkillOriginResult = typeof ProfileSyncTrustSkillOriginResult.Type;

export const ProfileSyncMemberExecTrustGrant = Schema.Struct({
  originMemberId: ProfileMemberId,
  originSignPubHex: TrimmedNonEmptyString,
  label: Schema.optionalKey(TrimmedNonEmptyString),
  grantedAt: IsoDateTime,
});
export type ProfileSyncMemberExecTrustGrant = typeof ProfileSyncMemberExecTrustGrant.Type;

export const ProfileSyncListMemberExecTrustResult = Schema.Struct({
  grants: Schema.Array(ProfileSyncMemberExecTrustGrant),
  policyDeniedReason: Schema.optionalKey(Schema.String),
});
export type ProfileSyncListMemberExecTrustResult = typeof ProfileSyncListMemberExecTrustResult.Type;

export const ProfileSyncSetMemberExecTrustInput = Schema.Struct({
  originMemberId: ProfileMemberId,
  enabled: Schema.Boolean,
});
export type ProfileSyncSetMemberExecTrustInput = typeof ProfileSyncSetMemberExecTrustInput.Type;

export const ProfileSyncSetMemberExecTrustResult = Schema.Struct({
  originMemberId: ProfileMemberId,
  originSignPubHex: Schema.String,
  enabled: Schema.Boolean,
});
export type ProfileSyncSetMemberExecTrustResult = typeof ProfileSyncSetMemberExecTrustResult.Type;

export const ProfileSyncMachineInstructionEntry = Schema.Struct({
  memberId: ProfileMemberId,
  label: TrimmedNonEmptyString,
  text: Schema.String,
  updatedAt: IsoDateTime,
  isSelf: Schema.Boolean,
});
export type ProfileSyncMachineInstructionEntry = typeof ProfileSyncMachineInstructionEntry.Type;

export const ProfileSyncListMachineInstructionsResult = Schema.Struct({
  entries: Schema.Array(ProfileSyncMachineInstructionEntry),
});
export type ProfileSyncListMachineInstructionsResult =
  typeof ProfileSyncListMachineInstructionsResult.Type;

export const ProfileSyncRollbackSkillInput = Schema.Struct({
  skillSlug: TrimmedNonEmptyString,
});
export type ProfileSyncRollbackSkillInput = typeof ProfileSyncRollbackSkillInput.Type;

export const ProfileSyncRollbackSkillResult = Schema.Struct({
  rolledBack: Schema.Literal(true),
  skillSlug: Schema.String,
  execHash: Schema.String,
});
export type ProfileSyncRollbackSkillResult = typeof ProfileSyncRollbackSkillResult.Type;

export const ProfileSyncDiscardFutureEntryInput = Schema.Struct({
  ns: ProfileNamespace,
  key: TrimmedNonEmptyString,
});
export type ProfileSyncDiscardFutureEntryInput = typeof ProfileSyncDiscardFutureEntryInput.Type;

export const ProfileSyncDiscardFutureEntryResult = Schema.Struct({
  discarded: Schema.Literal(true),
  ns: Schema.String,
  key: Schema.String,
});
export type ProfileSyncDiscardFutureEntryResult = typeof ProfileSyncDiscardFutureEntryResult.Type;

export const ProfileSyncSetMachineOverrideInput = Schema.Struct({
  ns: ProfileNamespace,
  key: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
});
export type ProfileSyncSetMachineOverrideInput = typeof ProfileSyncSetMachineOverrideInput.Type;

export const ProfileSyncResetToSharedInput = Schema.Struct({
  ns: ProfileNamespace,
  key: TrimmedNonEmptyString,
});
export type ProfileSyncResetToSharedInput = typeof ProfileSyncResetToSharedInput.Type;

export const ProfileSyncResetAllToSharedInput = Schema.Struct({});
export type ProfileSyncResetAllToSharedInput = typeof ProfileSyncResetAllToSharedInput.Type;

export const ProfileSyncResetAllToSharedResult = Schema.Struct({
  clearedCount: NonNegativeInt,
});
export type ProfileSyncResetAllToSharedResult = typeof ProfileSyncResetAllToSharedResult.Type;

export const ProfileSyncSetCredentialSyncInput = Schema.Struct({
  enabled: Schema.Boolean,
});
export type ProfileSyncSetCredentialSyncInput = typeof ProfileSyncSetCredentialSyncInput.Type;

export const ProfileSyncSetCredentialSyncResult = Schema.Struct({
  enabled: Schema.Boolean,
  syncedCredentialCount: NonNegativeInt,
});
export type ProfileSyncSetCredentialSyncResult = typeof ProfileSyncSetCredentialSyncResult.Type;

export const ProfileSyncSetAlwaysOnInput = Schema.Struct({
  alwaysOn: Schema.Boolean,
  expectedProfileId: Schema.optionalKey(ProfileId),
  expectedMemberId: Schema.optionalKey(ProfileMemberId),
});
export type ProfileSyncSetAlwaysOnInput = typeof ProfileSyncSetAlwaysOnInput.Type;

export const ProfileSyncSetAlwaysOnResult = Schema.Struct({
  profileId: ProfileId,
  memberId: ProfileMemberId,
  alwaysOn: Schema.Boolean,
});
export type ProfileSyncSetAlwaysOnResult = typeof ProfileSyncSetAlwaysOnResult.Type;

export const ProfileSyncMachineOverrideResult = Schema.Struct({
  ns: Schema.String,
  key: Schema.String,
  enabled: Schema.Boolean,
});
export type ProfileSyncMachineOverrideResult = typeof ProfileSyncMachineOverrideResult.Type;

export const ProfileSyncMachineOverrideRecord = Schema.Struct({
  ns: Schema.String,
  key: Schema.String,
  setAt: Schema.String,
});
export type ProfileSyncMachineOverrideRecord = typeof ProfileSyncMachineOverrideRecord.Type;

export const ProfileSyncListMachineOverridesResult = Schema.Struct({
  overrides: Schema.Array(ProfileSyncMachineOverrideRecord),
});
export type ProfileSyncListMachineOverridesResult =
  typeof ProfileSyncListMachineOverridesResult.Type;

export const ProfileSyncClientPrefEntry = Schema.Struct({
  value: Schema.Unknown,
  deleted: Schema.optionalKey(Schema.Boolean),
  hlcWall: NonNegativeInt,
  hlcCnt: NonNegativeInt,
  originMemberId: Schema.optionalKey(ProfileMemberId),
});
export type ProfileSyncClientPrefEntry = typeof ProfileSyncClientPrefEntry.Type;

export const ProfileSyncReadClientPrefsInput = Schema.Struct({
  clientInstallId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ProfileSyncReadClientPrefsInput = typeof ProfileSyncReadClientPrefsInput.Type;

export const ProfileSyncReadClientPrefsResult = Schema.Struct({
  entries: Schema.Record(Schema.String, ProfileSyncClientPrefEntry),
  deviceOverrides: Schema.Record(Schema.String, ProfileSyncClientPrefEntry),
  feedSeq: NonNegativeInt,
});
export type ProfileSyncReadClientPrefsResult = typeof ProfileSyncReadClientPrefsResult.Type;

export const ProfileSyncWriteClientPrefItem = Schema.Struct({
  key: TrimmedNonEmptyString,
  value: Schema.optionalKey(Schema.Unknown),
  deleted: Schema.optionalKey(Schema.Boolean),
  scope: Schema.optionalKey(Schema.Literals(["profile", "device"])),
});
export type ProfileSyncWriteClientPrefItem = typeof ProfileSyncWriteClientPrefItem.Type;

export const ProfileSyncWriteClientPrefsInput = Schema.Struct({
  clientInstallId: Schema.optionalKey(TrimmedNonEmptyString),
  entries: Schema.Array(ProfileSyncWriteClientPrefItem),
});
export type ProfileSyncWriteClientPrefsInput = typeof ProfileSyncWriteClientPrefsInput.Type;

export const ProfileSyncWriteClientPrefsResult = Schema.Struct({
  writtenKeys: Schema.Array(Schema.String),
  feedSeq: NonNegativeInt,
});
export type ProfileSyncWriteClientPrefsResult = typeof ProfileSyncWriteClientPrefsResult.Type;

export const ProfileSyncSubscribeClientPrefsInput = Schema.Struct({
  clientInstallId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ProfileSyncSubscribeClientPrefsInput = typeof ProfileSyncSubscribeClientPrefsInput.Type;

export const ProfileSyncClientPrefsEvent = Schema.Struct({
  kind: Schema.Literals(["snapshot", "changed"]),
  namespaces: Schema.Array(Schema.String),
  feedSeq: NonNegativeInt,
  entries: Schema.optionalKey(Schema.Record(Schema.String, ProfileSyncClientPrefEntry)),
  deviceOverrides: Schema.optionalKey(Schema.Record(Schema.String, ProfileSyncClientPrefEntry)),
});
export type ProfileSyncClientPrefsEvent = typeof ProfileSyncClientPrefsEvent.Type;

export const ProfileSyncMemberProviderReadiness = Schema.Struct({
  instanceId: TrimmedNonEmptyString,
  desiredEnabled: Schema.Boolean,
  availability: Schema.Literals([
    "ready",
    "missing_binary",
    "needs_sign_in",
    "policy_denied",
    "disabled",
  ]),
});
export type ProfileSyncMemberProviderReadiness = typeof ProfileSyncMemberProviderReadiness.Type;

export const ProfileSyncMemberDigest = Schema.Struct({
  memberId: ProfileMemberId,
  environmentId: EnvironmentId,
  label: TrimmedNonEmptyString,
  updatedAt: IsoDateTime,
  settingsHashes: Schema.Record(Schema.String, Schema.String),
  machineOverrides: Schema.Array(
    Schema.Struct({
      ns: Schema.String,
      key: Schema.String,
    }),
  ),
  providers: Schema.Array(ProfileSyncMemberProviderReadiness),
});
export type ProfileSyncMemberDigest = typeof ProfileSyncMemberDigest.Type;

export const ProfileSyncListMemberDigestsResult = Schema.Struct({
  digests: Schema.Array(ProfileSyncMemberDigest),
});
export type ProfileSyncListMemberDigestsResult = typeof ProfileSyncListMemberDigestsResult.Type;

export const ProfileSyncSessionVoucher = Schema.Struct({
  v: Schema.Literal(1),
  profileId: ProfileId,
  voucherMemberId: ProfileMemberId,
  targetMemberId: ProfileMemberId,
  targetEnvironmentId: EnvironmentId,
  nonce: TrimmedNonEmptyString,
  clientLabel: TrimmedNonEmptyString,
  sourceSessionId: Schema.optionalKey(TrimmedNonEmptyString),
  scopes: Schema.Array(AuthEnvironmentScope),
  issuedAtMs: NonNegativeInt,
  expiresAtMs: NonNegativeInt,
});
export type ProfileSyncSessionVoucher = typeof ProfileSyncSessionVoucher.Type;

export const ProfileSyncVouchClientSessionInput = Schema.Struct({
  targetMemberId: ProfileMemberId,
  clientLabel: Schema.optionalKey(TrimmedNonEmptyString),
  scopes: Schema.optionalKey(Schema.Array(AuthEnvironmentScope)),
});
export type ProfileSyncVouchClientSessionInput = typeof ProfileSyncVouchClientSessionInput.Type;

export const ProfileSyncVouchClientSessionResult = Schema.Struct({
  voucher: ProfileSyncSessionVoucher,
  signatureB64: TrimmedNonEmptyString,
  targetOrigins: Schema.Array(TrimmedNonEmptyString),
});
export type ProfileSyncVouchClientSessionResult = typeof ProfileSyncVouchClientSessionResult.Type;

export const ProfileSyncVouchExchangeInput = Schema.Struct({
  voucher: ProfileSyncSessionVoucher,
  signatureB64: TrimmedNonEmptyString,
  client: Schema.optionalKey(AuthClientPresentationMetadata),
});
export type ProfileSyncVouchExchangeInput = typeof ProfileSyncVouchExchangeInput.Type;

export const ProfileSyncRelayS3Credentials = Schema.Struct({
  accessKeyId: TrimmedNonEmptyString,
  secretAccessKey: TrimmedNonEmptyString,
  sessionToken: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ProfileSyncRelayS3Credentials = typeof ProfileSyncRelayS3Credentials.Type;

export const ProfileSyncConfigureRelayInput = Schema.Struct({
  config: Schema.NullOr(ProfileRelayConfig),
  credentials: Schema.optionalKey(ProfileSyncRelayS3Credentials),
});
export type ProfileSyncConfigureRelayInput = typeof ProfileSyncConfigureRelayInput.Type;

export const ProfileSyncConfigureRelayResult = Schema.Struct({
  configured: Schema.Boolean,
  relay: ProfileSyncStatus.fields.relay,
});
export type ProfileSyncConfigureRelayResult = typeof ProfileSyncConfigureRelayResult.Type;

export const ProfileSyncExportBackupInput = Schema.Struct({
  passphrase: TrimmedNonEmptyString,
});
export type ProfileSyncExportBackupInput = typeof ProfileSyncExportBackupInput.Type;

export const ProfileSyncExportBackupResult = Schema.Struct({
  bytesBase64: Schema.String,
  entryCount: NonNegativeInt,
  blobCount: NonNegativeInt,
});
export type ProfileSyncExportBackupResult = typeof ProfileSyncExportBackupResult.Type;

export const ProfileSyncImportBackupInput = Schema.Struct({
  bytesBase64: TrimmedNonEmptyString,
  passphrase: TrimmedNonEmptyString,
  alwaysOn: Schema.optionalKey(Schema.Boolean),
  origins: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
});
export type ProfileSyncImportBackupInput = typeof ProfileSyncImportBackupInput.Type;

export const ProfileSyncImportBackupResult = Schema.Struct({
  profileId: ProfileId,
  importedEntryCount: NonNegativeInt,
  importedBlobCount: NonNegativeInt,
});
export type ProfileSyncImportBackupResult = typeof ProfileSyncImportBackupResult.Type;

export const InstructionsReadSharedInput = Schema.Struct({
  scope: SyncedInstructionsScope,
  repoScopeKey: Schema.optionalKey(TrimmedNonEmptyString),
});
export type InstructionsReadSharedInput = typeof InstructionsReadSharedInput.Type;

export const InstructionsReadSharedResult = Schema.Struct({
  scope: SyncedInstructionsScope,
  repoScopeKey: Schema.optionalKey(TrimmedNonEmptyString),
  entry: SyncedInstructionsEntry,
});
export type InstructionsReadSharedResult = typeof InstructionsReadSharedResult.Type;

export const RepoBindingsListResult = Schema.Struct({
  bindings: Schema.Array(RepoBindingRecord),
});
export type RepoBindingsListResult = typeof RepoBindingsListResult.Type;

export const RepoBindingBindInput = Schema.Struct({
  projectId: ProjectId,
  repoScopeKey: TrimmedNonEmptyString,
  boundVia: Schema.optionalKey(
    Schema.Literals(["clone", "worktree", "grandfathered", "confirmed", "manual"]),
  ),
  remoteUrlAtBind: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type RepoBindingBindInput = typeof RepoBindingBindInput.Type;

export const RepoBindingUnlinkInput = Schema.Struct({
  projectId: ProjectId,
});
export type RepoBindingUnlinkInput = typeof RepoBindingUnlinkInput.Type;

export const WorkflowLocalControlStateResult = Schema.Struct({
  workflowName: TrimmedNonEmptyString,
  triggersEnabled: Schema.Boolean,
  draining: Schema.Boolean,
  syncOwned: Schema.optionalKey(Schema.Boolean),
  closureDir: Schema.optionalKey(Schema.String),
  quarantined: Schema.optionalKey(Schema.Boolean),
});
export type WorkflowLocalControlStateResult = typeof WorkflowLocalControlStateResult.Type;

export const WorkflowClearTriggerQuarantineInput = Schema.Struct({});
export type WorkflowClearTriggerQuarantineInput = typeof WorkflowClearTriggerQuarantineInput.Type;

export const WorkflowClearTriggerQuarantineResult = Schema.Struct({
  cleared: Schema.Boolean,
});
export type WorkflowClearTriggerQuarantineResult = typeof WorkflowClearTriggerQuarantineResult.Type;

export const WorkflowSetTriggersEnabledInput = Schema.Struct({
  workflowName: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
});
export type WorkflowSetTriggersEnabledInput = typeof WorkflowSetTriggersEnabledInput.Type;

export const WorkflowGetControlStateInput = Schema.Struct({
  workflowName: TrimmedNonEmptyString,
});
export type WorkflowGetControlStateInput = typeof WorkflowGetControlStateInput.Type;

export const RemoteScheduleMovedFrom = Schema.Struct({
  memberId: TrimmedNonEmptyString,
  taskId: TrimmedNonEmptyString,
});
export type RemoteScheduleMovedFrom = typeof RemoteScheduleMovedFrom.Type;

export const RemoteScheduleReplica = Schema.Struct({
  ownerMemberId: TrimmedNonEmptyString,
  ownerLabel: Schema.optionalKey(Schema.String),
  taskId: ScheduledTaskId,
  title: TrimmedNonEmptyString,
  prompt: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
  schedule: ScheduledTaskSchedule,
  timeZone: TrimmedNonEmptyString,
  threadMode: ScheduledTaskThreadMode,
  hasBoundThread: Schema.Boolean,
  hasGateScript: Schema.optionalKey(Schema.Boolean),
  nextRunAt: Schema.NullOr(Schema.String),
  lastRunAt: Schema.NullOr(Schema.String),
  lastRunStatus: ScheduledTaskRunStatus,
  updatedAt: Schema.String,
  repoScopeKey: Schema.optionalKey(Schema.String),
  movedFrom: Schema.optionalKey(RemoteScheduleMovedFrom),
  isMemoryConsolidation: Schema.optionalKey(Schema.Boolean),
});
export type RemoteScheduleReplica = typeof RemoteScheduleReplica.Type;

export const ScheduledTasksListRemoteResult = Schema.Struct({
  schedules: Schema.Array(RemoteScheduleReplica),
});
export type ScheduledTasksListRemoteResult = typeof ScheduledTasksListRemoteResult.Type;
