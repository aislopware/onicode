import * as Schema from "effect/Schema";
import { describe, expect, it } from "@effect/vitest";

import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthTerminalOperateScope,
} from "./auth.ts";
import { repoScopeKeyOf, type RepositoryIdentity } from "./environment.ts";
import {
  managedCapabilityDenial,
  ManagedPolicyDocument,
  managedSyncMaxPluginBundleBytes,
  type ManagedPolicySummary,
} from "./managedPolicy.ts";
import {
  CLIENT_PREF_REGISTRY,
  CLIENT_SETTINGS_PREF_REGISTRY,
  CLIENT_SETTINGS_SYNC,
  clientPrefScopeForKey,
  PROFILE_SYNC_CLIENT_PREF_KEY_PATTERN,
  PROFILE_SYNC_CLIENT_PREF_SECURITY_DENYLIST,
  PROJECT_SCOPED_SYNC_RULES,
  ProfileSyncStatus,
  RepoBindingVia,
  requiredScopesForProfileSyncApproval,
  SERVER_SETTINGS_PATCH_TARGET_KEYS,
  SERVER_SETTINGS_SYNC,
  serverSettingsKeysForPatch,
} from "./profileSync.ts";
import {
  ClientSettingsSchema,
  DEFAULT_SERVER_SETTINGS,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  requiredScopesForServerSettingsPatch,
  ServerSettings,
  type ServerSettingsPatch,
} from "./settings.ts";

describe("profileSync contracts", () => {
  it("classifies every ServerSettings and ClientSettings key without omissions", () => {
    expect(Object.keys(SERVER_SETTINGS_SYNC).sort()).toEqual(
      Object.keys(ServerSettings.fields).sort(),
    );
    expect(Object.keys(CLIENT_SETTINGS_SYNC).sort()).toEqual(
      Object.keys(ClientSettingsSchema.fields).sort(),
    );
    expect(Object.keys(PROJECT_SCOPED_SYNC_RULES).sort()).toEqual(
      [...PROJECT_SCOPED_SERVER_SETTING_KEYS].sort(),
    );
  });

  it("enforces that every shared ServerSettings key requires at most settings:write", () => {
    for (const [key, rule] of Object.entries(SERVER_SETTINGS_SYNC)) {
      if (rule !== "shared") continue;
      const sampleValue = DEFAULT_SERVER_SETTINGS[key as keyof ServerSettings];
      const scopes = requiredScopesForServerSettingsPatch({
        [key]: sampleValue,
      } as unknown as ServerSettingsPatch);
      expect(scopes, `shared key "${key}" must not escalate beyond settings:write`).toEqual([
        AuthSettingsWriteScope,
      ]);
    }
  });

  it("raises host-control and external-endpoint ServerSettings patches to strict scopes", () => {
    expect(requiredScopesForServerSettingsPatch({ enableAgentComputerAccess: true })).toEqual([
      AuthTerminalOperateScope,
    ]);
    expect(
      requiredScopesForServerSettingsPatch({ agentComputerPermissionMode: "unrestricted" }),
    ).toEqual([AuthTerminalOperateScope]);
    expect(requiredScopesForServerSettingsPatch({ enableAgentBrowserUse: true })).toEqual([
      AuthTerminalOperateScope,
    ]);
    expect(requiredScopesForServerSettingsPatch({ agentBrowserUseTarget: "personal" })).toEqual([
      AuthTerminalOperateScope,
    ]);
    expect(requiredScopesForServerSettingsPatch({ enableAgentDeviceAccess: true })).toEqual([
      AuthProvidersManageScope,
    ]);
    expect(requiredScopesForServerSettingsPatch({ deviceHosts: [] })).toEqual([
      AuthProvidersManageScope,
    ]);
    expect(requiredScopesForServerSettingsPatch({ easDeviceHosts: [] })).toEqual([
      AuthProvidersManageScope,
    ]);
    expect(requiredScopesForServerSettingsPatch({ farmDeviceHosts: [] })).toEqual([
      AuthProvidersManageScope,
    ]);
    expect(requiredScopesForServerSettingsPatch({ sourceControlHosts: {} })).toEqual([
      AuthProvidersManageScope,
    ]);
    expect(
      requiredScopesForServerSettingsPatch({
        observability: { otlpTracesUrl: "https://otlp.example/v1/traces" },
      }),
    ).toEqual([AuthProvidersManageScope]);
    expect(
      requiredScopesForServerSettingsPatch({ observability: { errorReporting: false } }),
    ).toEqual([AuthSettingsWriteScope]);
    expect(requiredScopesForServerSettingsPatch({ tailnetSignIn: true })).toEqual([
      AuthSettingsWriteScope,
      AuthAccessWriteScope,
    ]);
  });

  it("computes dynamic approval scopes by namespace", () => {
    expect(requiredScopesForProfileSyncApproval("workflow", "daily.ts")).toEqual([
      AuthTerminalOperateScope,
      AuthProvidersManageScope,
    ]);
    expect(requiredScopesForProfileSyncApproval("settings-exec", "defaultProjectScripts")).toEqual([
      AuthOrchestrationOperateScope,
      AuthSettingsWriteScope,
    ]);
    expect(
      requiredScopesForProfileSyncApproval("repo-exec", "github.com/a/b/defaultProjectScripts"),
    ).toEqual([AuthOrchestrationOperateScope, AuthSettingsWriteScope]);
    expect(requiredScopesForProfileSyncApproval("mcp", "linear")).toEqual([
      AuthProvidersManageScope,
      AuthSettingsWriteScope,
    ]);
    expect(requiredScopesForProfileSyncApproval("relay", "s3")).toEqual([
      AuthAccessWriteScope,
      AuthProvidersManageScope,
      AuthSettingsWriteScope,
    ]);
  });

  it("computes monorepo-safe repoScopeKeyOf", () => {
    const identity = {
      canonicalKey: "github.com/aislopware/onicode",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "git@github.com:aislopware/onicode.git",
      },
    } as unknown as RepositoryIdentity;
    expect(repoScopeKeyOf(identity)).toBe("github.com/aislopware/onicode");
    expect(repoScopeKeyOf(identity, "")).toBe("github.com/aislopware/onicode");
    expect(repoScopeKeyOf(identity, "apps/web/")).toBe("github.com/aislopware/onicode::apps/web");
    expect(repoScopeKeyOf(identity, "\\apps\\mobile\\")).toBe(
      "github.com/aislopware/onicode::apps/mobile",
    );
  });

  it("decodes ManagedPolicyDocument with frozen limits.sync subkeys", () => {
    const decode = Schema.decodeUnknownSync(ManagedPolicyDocument);
    const parsed = decode({
      schemaVersion: 1,
      organization: "Example Corp",
      limits: {
        sync: {
          enabled: true,
          allowRelay: false,
          allowSkillAutoAccept: false,
          maxPluginBundleBytes: 10 * 1024 * 1024,
        },
      },
    });
    expect(parsed.limits?.sync).toEqual({
      enabled: true,
      allowRelay: false,
      allowSkillAutoAccept: false,
      maxPluginBundleBytes: 10 * 1024 * 1024,
    });

    const summary: ManagedPolicySummary = {
      organization: "Example Corp",
      lockedSettings: [],
      ...(parsed.limits?.sync !== undefined ? { limits: { sync: parsed.limits.sync } } : {}),
    };
    expect(managedCapabilityDenial(summary, "profileSync")).toBeUndefined();
    expect(managedCapabilityDenial(summary, "profileSyncRelay")).toContain("Example Corp");
    expect(managedCapabilityDenial(summary, "profileSyncSkillAutoAccept")).toContain(
      "Example Corp",
    );
    expect(managedSyncMaxPluginBundleBytes(summary, 25 * 1024 * 1024)).toBe(10 * 1024 * 1024);

    // Omitting `remote` from `limits.clients` automatically disables sync.
    const localOnlySummary: ManagedPolicySummary = {
      organization: "Example Corp",
      lockedSettings: [],
      limits: { clients: ["desktop", "local"] },
    };
    expect(managedCapabilityDenial(localOnlySummary, "profileSync")).toContain("Example Corp");

    // `profileSyncMemberExecTrust` is strictly default-deny on ANY managed profile (even with no limits),
    // allowed on unmanaged profiles, and allowed on managed profiles only when explicitly granted.
    expect(managedCapabilityDenial(undefined, "profileSyncMemberExecTrust")).toBeUndefined();
    expect(
      managedCapabilityDenial(
        { organization: "Example Corp", lockedSettings: [] },
        "profileSyncMemberExecTrust",
      ),
    ).toContain("Example Corp");
    expect(managedCapabilityDenial(summary, "profileSyncMemberExecTrust")).toContain(
      "Example Corp",
    );
    expect(
      managedCapabilityDenial(
        {
          organization: "Example Corp",
          lockedSettings: [],
          limits: { sync: { allowMemberExecTrust: true } },
        },
        "profileSyncMemberExecTrust",
      ),
    ).toBeUndefined();
    expect(
      managedCapabilityDenial(
        {
          organization: "Example Corp",
          lockedSettings: [],
          limits: { clients: ["desktop", "local"], sync: { allowMemberExecTrust: true } },
        },
        "profileSyncMemberExecTrust",
      ),
    ).toContain("Example Corp");
  });

  // Never change an existing Class A ("shared") key's sync class in place (to "approval", "split", or "local"):
  // older members on the same protocol would keep accepting it as shared. Rename the key instead.
  it("pins every Class A shared key across server, project, and client sync maps", () => {
    const PINNED_SHARED_SERVER_KEYS = [
      "autoResumeLimitedThreads",
      "backgroundCompactionEnabled",
      "branchNameInstructions",
      "branchNamePrefix",
      "branchNamingMode",
      "continueThreadsAfterServerUpdate",
      "defaultAppearance",
      "defaultAppearanceSetAt",
      "defaultAutoPull",
      "defaultModelSelection",
      "defaultSidebarRowLayout",
      "defaultSidebarRowLayoutSetAt",
      "defaultTheme",
      "defaultThemeSetAt",
      "defaultThreadEnvMode",
      "disabledAgentMcpServers",
      "disabledSkills",
      "enableProviderUpdateChecks",
      "fallbackModelSelection",
      "fastWorktreeCheckout",
      "favorites",
      "ghqCloneLayout",
      "githubStarPromptDismissed",
      "hiddenThreadTags",
      "hideTaggedThreads",
      "idleCompaction",
      "newWorktreesStartFromOrigin",
      "offeredSourceControlProviders",
      "promptSuggestionsEnabled",
      "providerModelPreferences",
      "providerPools",
      "pullRequestMergeMethod",
      "removeAgentCreditsOnMerge",
      "responseStreamingMode",
      "reviewGuideInstructions",
      "reviewGuideModelSelection",
      "reviewGuidesEnabled",
      "sidebarAutoSettleAfterDays",
      "sidebarAutoSettleKeepPullRequests",
      "sidebarAutoSettleOnMerge",
      "snoozeLimitedThreads",
      "snoozePresets",
      "sourceControlWriterModelSelection",
      "sourceControlWritingStyle",
      "speechModelId",
      "speechPostProcessingModelSelection",
      "speechProjectCustomWords",
      "textGenerationModelSelection",
      "threadGroupsEnabled",
      "threadTitleInstructions",
      "usageHistoryRetentionDays",
      "usageModelAliases",
      "usageModelFilter",
      "usagePriceOverrides",
      "workflowSkippedRunsKept",
      "workflowsEnabled",
      "worktreeSubmodules",
    ] as const;

    for (const key of PINNED_SHARED_SERVER_KEYS) {
      expect(
        SERVER_SETTINGS_SYNC[key],
        `server key "${key}" must remain "shared"; introduce a new key to reclassify it`,
      ).toBe("shared");
    }
    expect(
      Object.entries(SERVER_SETTINGS_SYNC)
        .filter(([, kind]) => kind === "shared")
        .map(([key]) => key)
        .sort(),
    ).toEqual([...PINNED_SHARED_SERVER_KEYS].sort());

    const PINNED_SHARED_PROJECT_KEYS = [
      "branchNameInstructions",
      "branchNamePrefix",
      "branchNamingMode",
      "continueThreadsAfterServerUpdate",
      "defaultAutoPull",
      "defaultModelSelection",
      "defaultThreadEnvMode",
      "disabledSkills",
      "newWorktreesStartFromOrigin",
      "pullRequestMergeMethod",
      "removeAgentCreditsOnMerge",
      "responseStreamingMode",
      "reviewGuideInstructions",
      "reviewGuideModelSelection",
      "sidebarAutoSettleAfterDays",
      "sidebarAutoSettleKeepPullRequests",
      "sidebarAutoSettleOnMerge",
      "sourceControlWriterModelSelection",
      "sourceControlWritingStyle",
      "speechProjectCustomWords",
      "textGenerationModelSelection",
      "threadTitleInstructions",
      "worktreeSubmodules",
    ] as const;

    for (const key of PINNED_SHARED_PROJECT_KEYS) {
      expect(
        PROJECT_SCOPED_SYNC_RULES[key],
        `project key "${key}" must remain "shared"; introduce a new key to reclassify it`,
      ).toBe("shared");
    }
    expect(
      Object.entries(PROJECT_SCOPED_SYNC_RULES)
        .filter(([, kind]) => kind === "shared")
        .map(([key]) => key)
        .sort(),
    ).toEqual([...PINNED_SHARED_PROJECT_KEYS].sort());

    const PINNED_SHARED_CLIENT_KEYS = [
      "appearanceContrast",
      "boringSidebarEnabled",
      "boringSidebarMultilineRows",
      "browserAutoShowFloatingPreview",
      "browserCustomSearchUrl",
      "browserDefaultAppearance",
      "browserDefaultProfileId",
      "browserDefaultViewport",
      "browserLinkTarget",
      "browserProfiles",
      "browserRecordingFrameRate",
      "browserRecordingShowKeyPresses",
      "browserRecordingShowMousePresses",
      "browserSearchEngine",
      "chatWidth",
      "composerRichTextEnabled",
      "confirmQuit",
      "confirmTerminalClose",
      "confirmThreadArchive",
      "confirmThreadDelete",
      "confirmThreadUnpin",
      "diffColorScheme",
      "diffFilesCollapsed",
      "diffIgnoreWhitespace",
      "diffLayout",
      "effortDisplay",
      "environmentIdentificationMode",
      "followUpBehavior",
      "fontFamilyCode",
      "fontFamilyComposer",
      "fontFamilySans",
      "fontFamilyTerminal",
      "fontSmoothing",
      "glassOpacity",
      "htmlPreviewWidth",
      "labsWarningAccepted",
      "language",
      "loadBalancingEnabled",
      "loadBalancingWeights",
      "mathRenderingEnabled",
      "onboardingCompletedAt",
      "openThreadsAtLastUserMessage",
      "panelAnimationDurationMs",
      "persistComposerContextStrip",
      "proactivePanelsEnabled",
      "pullRequestLinksOpenInApp",
      "pullRequestMergeMethodOverrides",
      "readAloud",
      "screenReaderAnnouncements",
      "screenReaderWindowTitle",
      "sendShortcut",
      "showSkillsInSlashMenu",
      "sideThreadOpenTarget",
      "sidebarProjectGroupingMode",
      "sidebarProjectGroupingOverrides",
      "sidebarProjectSortOrder",
      "sidebarRowLayout",
      "sidebarRowLayoutSetAt",
      "sidebarThreadGroupTint",
      "sidebarThreadSortOrder",
      "sidebarWorkingShelfEnabled",
      "snapShotAnimations",
      "snapShotFlash",
      "snapShotIncludeAccessibility",
      "snapShotPlaySound",
      "snapShotShortcut",
      "snapShotSound",
      "speechCorrectionWord",
      "speechCustomWords",
      "speechLanguage",
      "speechPostProcessingPrompt",
      "speechRemoveFillerWords",
      "speechSilenceFiltering",
      "speechStreaming",
      "speechTranslateToEnglish",
      "threadDetailsItems",
      "threadDetailsOrder",
      "threadDetailsUsageEnabled",
      "threadPopoutWindowsEnabled",
      "timestampFormat",
      "toolCallVisibility",
      "usageLimitsShowUsed",
      "voiceShortcutMode",
      "wordWrap",
    ] as const;

    for (const key of PINNED_SHARED_CLIENT_KEYS) {
      expect(
        CLIENT_SETTINGS_SYNC[key],
        `client key "${key}" must remain "shared"; introduce a new key to reclassify it`,
      ).toBe("shared");
    }
    expect(
      Object.entries(CLIENT_SETTINGS_SYNC)
        .filter(([, kind]) => kind === "shared")
        .map(([key]) => key)
        .sort(),
    ).toEqual([...PINNED_SHARED_CLIENT_KEYS].sort());
  });

  it("keeps CLIENT_PREF_REGISTRY aligned with denylist, key grammar, and scope rules", () => {
    for (const deniedKey of PROFILE_SYNC_CLIENT_PREF_SECURITY_DENYLIST) {
      expect(clientPrefScopeForKey(deniedKey)).toBe("local");
    }
    for (const [key, scope] of Object.entries(CLIENT_PREF_REGISTRY)) {
      expect(PROFILE_SYNC_CLIENT_PREF_KEY_PATTERN.test(key), `invalid pref key "${key}"`).toBe(
        true,
      );
      expect(["shared", "seed-once", "most-private-wins", "local"]).toContain(scope);
    }
    expect(clientPrefScopeForKey("fontSizeInterface")).toBe("seed-once");
    expect(clientPrefScopeForKey("notificationMode")).toBe("seed-once");
    expect(clientPrefScopeForKey("errorReportingEnabled")).toBe("most-private-wins");
    expect(clientPrefScopeForKey("appearance")).toBe("shared");
    expect(clientPrefScopeForKey("mobile.hapticsEnabled")).toBe("shared");
    expect(clientPrefScopeForKey("mobile.fontScale")).toBe("seed-once");
    expect(clientPrefScopeForKey("unknownKey")).toBe("local");
    expect(Object.keys(CLIENT_SETTINGS_PREF_REGISTRY).sort()).toEqual(
      Object.keys(CLIENT_SETTINGS_SYNC).sort(),
    );
  });

  it("keeps server-owned settings out of CLIENT_SETTINGS_SYNC and pins wire-compatible ProfileSyncStatus & RepoBindingVia", () => {
    const clientKeys = new Set(Object.keys(CLIENT_SETTINGS_SYNC));
    expect(clientKeys.has("favorites")).toBe(false);
    expect(clientKeys.has("githubStarPromptDismissed")).toBe(false);
    expect(clientKeys.has("providerModelPreferences")).toBe(false);
    expect(SERVER_SETTINGS_SYNC.favorites).toBe("shared");
    expect(SERVER_SETTINGS_SYNC.githubStarPromptDismissed).toBe("shared");
    expect(SERVER_SETTINGS_SYNC.providerModelPreferences).toBe("shared");
    expect(SERVER_SETTINGS_SYNC.storageCleanup).toBe("split");
    for (const legacyKey of [
      "worktreeCleanup",
      "automaticGitFetchInterval",
      "providerHealthRefreshInterval",
      "backgroundActivityProfile",
    ] as const) {
      expect(SERVER_SETTINGS_SYNC[legacyKey]).toBe("legacy");
    }
    expect(SERVER_SETTINGS_PATCH_TARGET_KEYS.setModelFavorites).toEqual(["favorites"]);
    expect(SERVER_SETTINGS_PATCH_TARGET_KEYS.setModelsHidden).toEqual(["providerModelPreferences"]);
    expect(SERVER_SETTINGS_PATCH_TARGET_KEYS.setProviderModelOrder).toEqual([
      "providerModelPreferences",
    ]);
    expect(
      Array.from(
        serverSettingsKeysForPatch({
          setModelFavorites: [{ provider: "claudeAgent" as never, model: "opus", favorite: true }],
          setModelsHidden: [{ provider: "claudeAgent" as never, model: "haiku", hidden: true }],
        }),
      ).sort(),
    ).toEqual(["favorites", "providerModelPreferences"]);

    // Old mobile builds decode RepoBindingVia strictly; never add new literals.
    expect([...RepoBindingVia.literals]).toEqual([
      "clone",
      "worktree",
      "grandfathered",
      "confirmed",
      "manual",
      "unlinked",
    ]);

    const decodeStatus = Schema.decodeUnknownSync(ProfileSyncStatus);
    const minimal = decodeStatus({
      enabled: true,
      profileId: "prof-1",
      profileName: "Fleet",
      memberId: "mem-1",
      replicaId: "rep-1",
      clockState: "ok",
      memberCount: 2,
      connectedPeerCount: 0,
      pendingApprovalCount: 0,
      attentionCount: 0,
      tombstoneCount: 0,
      blobBytes: 0,
      relay: null,
      lastReconciledAt: null,
    });
    expect(minimal.coverage).toBeUndefined();
    expect(minimal.relayUsable).toBeUndefined();
    expect(minimal.relayUnusableReason).toBeUndefined();

    const withCoverage = decodeStatus({
      enabled: true,
      profileId: "prof-1",
      profileName: "Fleet",
      memberId: "mem-1",
      replicaId: "rep-1",
      clockState: "ok",
      memberCount: 2,
      connectedPeerCount: 0,
      pendingApprovalCount: 0,
      attentionCount: 1,
      tombstoneCount: 0,
      blobBytes: 0,
      relay: {
        kind: "s3",
        enabled: true,
        lastSyncedAt: null,
        endpoint: "https://s3.example.com",
        bucket: "bucket",
        region: "auto",
      },
      lastReconciledAt: null,
      coverage: {
        repos: { bound: 12, unbound: 72, remoteChanged: 1 },
        notes: { local: 475, synced: 10, held: 0 },
        instructions: { local: 2, synced: 1, held: 0 },
        settings: { local: 0, synced: 15, held: 1 },
      },
      relayUsable: false,
      relayUnusableReason: "missing_credentials",
    });
    expect(withCoverage.coverage?.repos.bound).toBe(12);
    expect(withCoverage.coverage?.notes.synced).toBe(10);
    expect(withCoverage.relayUsable).toBe(false);
    expect(withCoverage.relayUnusableReason).toBe("missing_credentials");
  });
});
