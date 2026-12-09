import {
  DEFAULT_SERVER_SETTINGS,
  McpServerName,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@onicode/contracts";
import { describe, expect, it } from "vite-plus/test";
import { createModelSelection } from "./model.ts";
import {
  clearProjectSettingsOverrides,
  extractPromotableRepoOverrides,
  hasProjectSettingsOverrides,
  mergeProjectDisabledSkills,
  mergeProjectMcpServers,
  MODEL_SELECTION_SETTING_KEYS,
  resolveAvailableModelSelection,
  resolveClampedProjectProviderInstanceEnabled,
  resolveNewThreadEnvMode,
  resolveProjectSettings,
  resolveSendEnvMode,
  resolveWorktreeCleanup,
} from "./projectSettings.ts";
import { applyServerSettingsPatch } from "./serverSettings.ts";

const projectId = ProjectId.make("project-a");
const otherProjectId = ProjectId.make("project-b");

describe("resolveSendEnvMode", () => {
  // regression: #21404 non-git projects send from the current checkout, git repos keep their mode
  it.each(["local", "worktree"] as const)(
    "uses local for non-git projects requesting %s",
    (mode) => {
      expect(resolveSendEnvMode({ requestedEnvMode: mode, isGitRepo: false })).toBe("local");
    },
  );

  it.each(["local", "worktree"] as const)("preserves %s for git repositories", (mode) => {
    expect(resolveSendEnvMode({ requestedEnvMode: mode, isGitRepo: true })).toBe(mode);
    expect(
      resolveSendEnvMode({ requestedEnvMode: mode, isGitRepo: false, tracksGitRepositories: true }),
    ).toBe(mode);
  });

  it("uses local for No project while its git status still assumes a repository", () => {
    expect(
      resolveSendEnvMode({ requestedEnvMode: "worktree", isGitRepo: true, isScratchProject: true }),
    ).toBe("local");
  });
});

describe("resolveProjectSettings", () => {
  it("applies overrides per key and reports their source", () => {
    const settings = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      defaultAutoPull: true,
      sidebarAutoSettleAfterDays: 3,
      projectSettingsOverrides: {
        [projectId]: { defaultAutoPull: false, sidebarAutoSettleAfterDays: null },
      },
    });
    const resolved = resolveProjectSettings(settings, projectId);
    expect(resolved.settings.defaultAutoPull).toBe(false);
    expect(resolved.settings.sidebarAutoSettleAfterDays).toBeNull();
    expect(resolved.settings.defaultThreadEnvMode).toBe(settings.defaultThreadEnvMode);
    expect(resolved.sources.defaultAutoPull).toBe("project");
    expect(resolved.sources.sidebarAutoSettleAfterDays).toBe("project");
    expect(resolved.sources.defaultThreadEnvMode).toBe("environment");
    expect(resolveProjectSettings(settings, otherProjectId).settings.defaultAutoPull).toBe(true);
  });

  it("honours the aggregate's own fields only until the server has folded them", () => {
    const aggregateModel = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.5");
    const project = {
      defaultModelSelection: aggregateModel,
      defaultThreadEnvMode: "local" as const,
    };
    const unfolded = resolveProjectSettings(
      { ...DEFAULT_SERVER_SETTINGS, projectSettingsFolded: false },
      projectId,
      project,
    );
    expect(unfolded.settings.defaultModelSelection).toEqual(aggregateModel);
    expect(unfolded.settings.defaultThreadEnvMode).toBe("local");
    expect(unfolded.sources.defaultModelSelection).toBe("project");
    const overridden = resolveProjectSettings(
      {
        ...DEFAULT_SERVER_SETTINGS,
        projectSettingsFolded: false,
        projectSettingsOverrides: { [projectId]: { defaultThreadEnvMode: "worktree" } },
      },
      projectId,
      project,
    );
    expect(overridden.settings.defaultThreadEnvMode).toBe("worktree");
    const folded = resolveProjectSettings(
      { ...DEFAULT_SERVER_SETTINGS, projectSettingsFolded: true },
      projectId,
      project,
    );
    expect(folded.settings.defaultModelSelection).toBeNull();
    expect(folded.sources.defaultModelSelection).toBe("environment");
  });

  it("keeps the environment default model when the override's provider is disabled", () => {
    const disabledSelection = createModelSelection(ProviderInstanceId.make("claudeAgent"), "opus");
    const settings = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      providerInstances: {
        [ProviderInstanceId.make("claudeAgent")]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: false,
        },
      },
      projectSettingsOverrides: { [projectId]: { defaultModelSelection: disabledSelection } },
    });
    const resolved = resolveProjectSettings(settings, projectId);
    expect(resolved.settings.defaultModelSelection).toBeNull();
    expect(resolved.sources.defaultModelSelection).toBe("environment");
  });

  // regression: #17556 a hidden project default silently became the catalog's first model
  it.each([
    ["hidden", ["gpt-5.6-terra", "gpt-5.6-sol"], [], "gpt-6.1-sol", "environment"],
    ["visible", ["gpt-5.6-terra"], [], "gpt-5.6-sol", "project"],
    ["custom", ["gpt-5.6-sol"], ["gpt-5.6-sol"], "gpt-5.6-sol", "project"],
  ] as const)(
    "resolves a %s project default model against the environment default",
    (_visibility, hiddenModels, customModels, expectedModel, expectedSource) => {
      const codex = ProviderInstanceId.make("codex");
      const settings = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
        defaultModelSelection: createModelSelection(codex, "gpt-6.1-sol"),
        providerInstances: {
          [codex]: { driver: ProviderDriverKind.make("codex"), config: { customModels } },
        },
        providerModelPreferences: { [codex]: { hiddenModels, modelOrder: [] } },
        projectSettingsOverrides: {
          [projectId]: { defaultModelSelection: createModelSelection(codex, "gpt-5.6-sol") },
        },
      });
      const resolved = resolveProjectSettings(settings, projectId);
      expect(resolved.settings.defaultModelSelection?.model).toBe(expectedModel);
      expect(resolved.sources.defaultModelSelection).toBe(expectedSource);
      expect(resolved.overrides.defaultModelSelection?.model).toBe("gpt-5.6-sol");
    },
  );

  it("moves text generation off an instance the project turned off", () => {
    const codex = ProviderInstanceId.make("codex");
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      textGenerationModelSelection: createModelSelection(codex, "gpt-5"),
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [codex]: { enabled: false } } },
      },
    };
    expect(
      resolveProjectSettings(settings, projectId).settings.textGenerationModelSelection.instanceId,
    ).toBe(ProviderInstanceId.make("claudeAgent"));
    expect(
      resolveProjectSettings(settings, otherProjectId).settings.textGenerationModelSelection,
    ).toEqual(settings.textGenerationModelSelection);
  });
});

describe("resolveProjectSettings with a onicode.json", () => {
  it("walks project override, environment value, file, then built-in for file-backed keys", () => {
    const file = { defaultThreadEnvMode: "worktree" as const };
    const fromOverride = resolveProjectSettings(
      {
        ...DEFAULT_SERVER_SETTINGS,
        projectSettingsOverrides: { [projectId]: { defaultThreadEnvMode: "local" } },
      },
      projectId,
      null,
      file,
    );
    expect(fromOverride.settings.defaultThreadEnvMode).toBe("local");
    expect(fromOverride.sources.defaultThreadEnvMode).toBe("project");

    const fromEnvironment = resolveProjectSettings(
      { ...DEFAULT_SERVER_SETTINGS, defaultThreadEnvMode: "local" },
      projectId,
      null,
      file,
    );
    expect(fromEnvironment.settings.defaultThreadEnvMode).toBe("local");
    expect(fromEnvironment.sources.defaultThreadEnvMode).toBe("environment");

    const fromFile = resolveProjectSettings(DEFAULT_SERVER_SETTINGS, projectId, null, file);
    expect(fromFile.settings.defaultThreadEnvMode).toBe("worktree");
    expect(fromFile.sources.defaultThreadEnvMode).toBe("onicode.json");

    const builtIn = resolveProjectSettings(DEFAULT_SERVER_SETTINGS, projectId, null, null);
    expect(builtIn.settings.defaultThreadEnvMode).toBe("local");
    expect(builtIn.sources.defaultThreadEnvMode).toBe("environment");
    const nullOverride = resolveProjectSettings(
      {
        ...DEFAULT_SERVER_SETTINGS,
        projectSettingsOverrides: { [projectId]: { defaultThreadEnvMode: null } as never },
      },
      projectId,
      null,
      file,
    );
    expect(nullOverride.settings.defaultThreadEnvMode).toBe("worktree");
    expect(nullOverride.sources.defaultThreadEnvMode).toBe("onicode.json");
    expect(
      resolveProjectSettings(DEFAULT_SERVER_SETTINGS, projectId, null, {}).sources
        .defaultThreadEnvMode,
    ).toBe("environment");
  });
});

describe("resolveNewThreadEnvMode", () => {
  const worktreeEnvironment = resolveProjectSettings(
    { ...DEFAULT_SERVER_SETTINGS, defaultThreadEnvMode: "worktree" },
    projectId,
    null,
    null,
  );
  const newProject = {
    projectSettings: worktreeEnvironment,
    workspaceRoot: "/data/projects/pinball-stats",
    newProjectsRoot: "/data/projects/",
    projectHasThreads: false,
  };

  it("starts a new project's first thread in its checkout", () => {
    expect(resolveNewThreadEnvMode(newProject)).toBe("local");
    expect(
      resolveNewThreadEnvMode({
        ...newProject,
        workspaceRoot: "C:\\Data\\Projects\\Pinball-Stats",
        newProjectsRoot: "c:/data/projects",
      }),
    ).toBe("local");
  });

  it("keeps the configured default once the project has a thread or is not a new project", () => {
    expect(resolveNewThreadEnvMode({ ...newProject, projectHasThreads: true })).toBe("worktree");
    expect(resolveNewThreadEnvMode({ ...newProject, workspaceRoot: "/data/projects" })).toBe(
      "worktree",
    );
    expect(
      resolveNewThreadEnvMode({ ...newProject, workspaceRoot: "/data/projects/a/nested" }),
    ).toBe("worktree");
    expect(resolveNewThreadEnvMode({ ...newProject, workspaceRoot: "/data/projects-old/a" })).toBe(
      "worktree",
    );
    expect(resolveNewThreadEnvMode({ ...newProject, newProjectsRoot: undefined })).toBe("worktree");
  });

  it("lets a project override, or a onicode.json the environment defers to, keep worktree mode", () => {
    for (const projectSettings of [
      resolveProjectSettings(
        {
          ...DEFAULT_SERVER_SETTINGS,
          projectSettingsOverrides: { [projectId]: { defaultThreadEnvMode: "worktree" } },
        },
        projectId,
        null,
        null,
      ),
      resolveProjectSettings(DEFAULT_SERVER_SETTINGS, projectId, null, {
        defaultThreadEnvMode: "worktree",
      }),
    ]) {
      expect(resolveNewThreadEnvMode({ ...newProject, projectSettings })).toBe("worktree");
    }
  });
});

describe("projectSettingsOverrides patches", () => {
  it("replaces a project's entry, removes it with null, and drops empty entries", () => {
    const first = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      projectSettingsOverrides: {
        [projectId]: { defaultAutoPull: true, enableAgentBrowserAccess: false },
        [otherProjectId]: { defaultAutoPull: false },
      },
    });
    expect(hasProjectSettingsOverrides(first)).toBe(true);
    const replaced = applyServerSettingsPatch(first, {
      projectSettingsOverrides: { [projectId]: { enableAgentBrowserAccess: false } },
    });
    expect(replaced.projectSettingsOverrides[projectId]).toEqual({
      enableAgentBrowserAccess: false,
    });
    expect(replaced.projectSettingsOverrides[otherProjectId]).toEqual({ defaultAutoPull: false });
    const emptied = applyServerSettingsPatch(replaced, {
      projectSettingsOverrides: { [projectId]: {} },
    });
    expect(emptied.projectSettingsOverrides[projectId]).toBeUndefined();
    const removed = applyServerSettingsPatch(replaced, {
      projectSettingsOverrides: { [projectId]: null },
    });
    expect(removed.projectSettingsOverrides).toEqual({
      [otherProjectId]: { defaultAutoPull: false },
    });
    expect(hasProjectSettingsOverrides(DEFAULT_SERVER_SETTINGS)).toBe(false);
  });

  it("derives the legacy per-key maps from the generic record", () => {
    const settings = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      projectSettingsOverrides: {
        [projectId]: { defaultAutoPull: true, enableAgentBrowserAccess: false },
        [otherProjectId]: { defaultProjectScripts: [] },
      },
    });
    expect(settings.projectAutoPullOverrides).toEqual({ [projectId]: true });
    expect(settings.projectAgentBrowserAccessOverrides).toEqual({ [projectId]: false });
    expect(settings.projectScriptOverrides).toEqual({ [otherProjectId]: [] });
  });

  it("translates legacy per-key patches into the generic record", () => {
    const written = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      projectAutoPullOverrides: { [projectId]: true },
      projectAgentBrowserAccessOverrides: { [projectId]: false, [otherProjectId]: true },
    });
    expect(written.projectSettingsOverrides).toEqual({
      [projectId]: { defaultAutoPull: true, enableAgentBrowserAccess: false },
      [otherProjectId]: { enableAgentBrowserAccess: true },
    });
    const cleared = applyServerSettingsPatch(written, {
      projectAgentBrowserAccessOverrides: { [projectId]: null, [otherProjectId]: null },
    });
    expect(cleared.projectSettingsOverrides).toEqual({ [projectId]: { defaultAutoPull: true } });
  });
});

describe("resolveWorktreeCleanup", () => {
  it("inherits machine rules, disables one project and keeps custom rules isolated", () => {
    const machine = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      storageCleanup: {
        worktreeAfterDays: 8,
        worktreeSettledAfterDays: 2,
        worktreeKeepWhen: "any-local-files",
        worktreeOnDelete: true,
        logsAfterDays: 3,
      },
    });
    const inherited = resolveWorktreeCleanup(machine, projectId);
    expect(inherited).toMatchObject({
      worktreeSettledAfterDays: 2,
      worktreeKeepWhen: "any-local-files",
    });
    const off = applyServerSettingsPatch(machine, {
      projectSettingsOverrides: {
        [projectId]: { worktreeCleanup: { mode: "off" } },
      },
    });
    expect(resolveWorktreeCleanup(off, projectId)).toEqual({
      worktreeAfterDays: null,
      worktreeSettledAfterDays: null,
      worktreeOnDelete: false,
      worktreeOnMerge: false,
      worktreeUnchanged: false,
      worktreeKeepWhen: "any-local-files",
    });
    expect(resolveWorktreeCleanup(off, otherProjectId)).toEqual(inherited);
    const custom = applyServerSettingsPatch(off, {
      projectSettingsOverrides: {
        [projectId]: {
          worktreeCleanup: {
            mode: "custom",
            rules: { ...inherited, worktreeAfterDays: 15, worktreeSettledAfterDays: 0 },
          },
        },
      },
    });
    expect(resolveWorktreeCleanup(custom, projectId).worktreeAfterDays).toBe(15);
    expect(resolveWorktreeCleanup(custom, projectId).worktreeSettledAfterDays).toBe(0);
    expect(resolveWorktreeCleanup(custom, otherProjectId)).toEqual(inherited);
    expect(custom.storageCleanup.logsAfterDays).toBe(3);
    const reset = applyServerSettingsPatch(custom, {
      projectSettingsOverrides: {
        [projectId]: clearProjectSettingsOverrides(custom, projectId, ["worktreeCleanup"]),
      },
    });
    expect(resolveWorktreeCleanup(reset, projectId)).toEqual(inherited);
  });
  it("completes partial machine custom rules and preserves them across edits", () => {
    const initial = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      storageCleanup: { worktreeAfterDays: 8, worktreeSettledAfterDays: 0, worktreeOnDelete: true },
    });
    const custom = applyServerSettingsPatch(initial, {
      worktreeCleanup: { mode: "custom", rules: { worktreeOnMerge: true } },
    });
    const edited = applyServerSettingsPatch(custom, {
      worktreeCleanup: { mode: "custom", rules: { worktreeAfterDays: 15 } },
    });
    expect(resolveWorktreeCleanup(edited, null)).toEqual({
      worktreeAfterDays: 15,
      worktreeSettledAfterDays: 0,
      worktreeOnDelete: true,
      worktreeOnMerge: true,
      worktreeUnchanged: false,
      worktreeKeepWhen: "uncommitted-changes",
    });
    expect(
      resolveWorktreeCleanup(applyServerSettingsPatch(edited, { worktreeCleanup: null }), null)
        .worktreeAfterDays,
    ).toBe(8);
  });
});

describe("sharedRepoOverrides clamping, model fallbacks, and promotion", () => {
  it("clamps Shared Repo providerInstances enabled=true against This Machine disabled=false", () => {
    const claude = ProviderInstanceId.make("claudeAgent");
    const codex = ProviderInstanceId.make("codex");
    const settings = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      providerInstances: {
        [claude]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: false },
        [codex]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
    });
    const sharedRepo = {
      providerInstances: {
        [claude]: { enabled: true },
        [codex]: { enabled: false },
      },
    };
    expect(
      resolveClampedProjectProviderInstanceEnabled(settings, projectId, claude, sharedRepo),
    ).toBe(false);
    expect(
      resolveClampedProjectProviderInstanceEnabled(settings, projectId, codex, sharedRepo),
    ).toBe(false);
    const withLocalCheckout = applyServerSettingsPatch(settings, {
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [claude]: { enabled: true } } },
      },
    });
    expect(
      resolveClampedProjectProviderInstanceEnabled(
        withLocalCheckout,
        projectId,
        claude,
        sharedRepo,
      ),
    ).toBe(true);
  });

  it("clamps Shared Repo disabledSkills and MCP switches against This Machine while letting This Checkout win", () => {
    const linear = McpServerName.make("linear");
    const docs = McpServerName.make("docs");
    const settings = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      disabledSkills: ["dangerous-skill", "shared-off-skill"],
      mcpServers: {
        [linear]: {
          enabled: false,
          transport: { type: "http", url: "https://mcp.linear.app", headers: [] },
        },
        [docs]: {
          enabled: true,
          transport: { type: "http", url: "https://mcp.docs.dev", headers: [] },
        },
      },
    });
    const sharedRepo = {
      disabledSkills: { "dangerous-skill": false, "shared-off-skill": false, "repo-off": true },
      mcpServers: { [linear]: { enabled: true }, [docs]: { enabled: false } },
      defaultRuntimeMode: "full-access" as const,
      enableAgentComputerAccess: true,
      defaultAutoPull: true,
    };

    const resolved = resolveProjectSettings(settings, projectId, null, undefined, {
      sharedRepoOverrides: sharedRepo,
      machineDisabledSkills: new Set(["dangerous-skill"]),
      machineDisabledMcpServers: new Set([linear]),
    });

    expect(resolved.settings.disabledSkills).toEqual(["dangerous-skill", "repo-off"]);
    expect(resolved.settings.mcpServers[linear]?.enabled).toBe(false);
    expect(resolved.settings.mcpServers[docs]?.enabled).toBe(false);
    expect(resolved.settings.defaultAutoPull).toBe(true);
    expect(resolved.syncSources?.defaultAutoPull).toBe("shared-repo");
    // Local-only host-posture keys in sharedRepo are ignored.
    expect(resolved.settings.defaultRuntimeMode).toBe(settings.defaultRuntimeMode);
    expect(resolved.settings.enableAgentComputerAccess).toBe(false);

    // Local checkout override CAN re-enable machine-disabled skill and MCP server.
    const withCheckout = applyServerSettingsPatch(settings, {
      projectSettingsOverrides: {
        [projectId]: {
          disabledSkills: { "dangerous-skill": false },
          mcpServers: { [linear]: { enabled: true } },
        },
      },
    });
    const checkoutResolved = resolveProjectSettings(withCheckout, projectId, null, undefined, {
      sharedRepoOverrides: sharedRepo,
      machineDisabledSkills: new Set(["dangerous-skill"]),
      machineDisabledMcpServers: new Set([linear]),
    });
    expect(checkoutResolved.settings.disabledSkills).toEqual(["repo-off"]);
    expect(checkoutResolved.settings.mcpServers[linear]?.enabled).toBe(true);
  });

  it("supports direct clamping helpers for skills and MCP servers", () => {
    expect(
      mergeProjectDisabledSkills(
        ["alpha", "beta"],
        { alpha: false, beta: false },
        { clampedDisabled: new Set(["alpha"]) },
      ),
    ).toEqual(["alpha"]);
    const s = McpServerName.make("srv");
    const env = {
      [s]: {
        enabled: false,
        transport: { type: "http" as const, url: "https://example.com", headers: [] },
      },
    };
    expect(
      mergeProjectMcpServers(env, { [s]: { enabled: true } }, { clampedDisabled: true })[s]
        ?.enabled,
    ).toBe(false);
  });

  it("falls back gracefully with unavailableReason for all 6 model selection fields", () => {
    const missing = createModelSelection(ProviderInstanceId.make("claudeTeam"), "claude-opus-4-6");
    for (const key of MODEL_SELECTION_SETTING_KEYS) {
      const result = resolveAvailableModelSelection({
        key,
        selection: missing,
        settings: DEFAULT_SERVER_SETTINGS,
        projectId,
      });
      expect(result.unavailableReason).toContain("claudeTeam");
      if (key === "textGenerationModelSelection") {
        expect(result.effective).not.toBeNull();
        expect(result.effective?.instanceId).not.toBe(missing.instanceId);
      } else {
        expect(result.effective).toBeNull();
      }
    }
  });

  it("extractPromotableRepoOverrides strictly excludes 6 local keys and .mcp.json repository entries", () => {
    const trusted = McpServerName.make("repo-mcp");
    const sharedSwitch = McpServerName.make("linear");
    const customHttp = McpServerName.make("custom-http");
    const overrides = {
      [projectId]: {
        worktreeCleanup: { mode: "off" as const },
        defaultRuntimeMode: "full-access" as const,
        enableAgentBrowserAccess: false,
        enableAgentBrowserUse: false,
        enableAgentDeviceAccess: true,
        enableAgentComputerAccess: true,
        defaultAutoPull: true,
        branchNamePrefix: "feat/",
        disabledSkills: { "skill-a": true, "skill-only-1": true },
        mcpServers: {
          [trusted]: {
            enabled: true,
            transport: { type: "stdio" as const, command: "node", args: ["./mcp.js"], env: [] },
            repository: { name: "repo-mcp", sha256: "abc123" },
          },
          [sharedSwitch]: { enabled: false },
          [customHttp]: {
            enabled: true,
            transport: { type: "http" as const, url: "https://mcp.example.com", headers: [] },
          },
        },
      },
      [otherProjectId]: {
        defaultAutoPull: true,
        branchNamePrefix: "fix/",
        disabledSkills: { "skill-a": true },
        mcpServers: {
          [sharedSwitch]: { enabled: false },
          [customHttp]: {
            enabled: true,
            transport: { type: "http" as const, url: "https://mcp.example.com", headers: [] },
          },
        },
      },
    };
    const extracted = extractPromotableRepoOverrides(overrides);
    expect(extracted.promoted.worktreeCleanup).toBeUndefined();
    expect(extracted.promoted.defaultRuntimeMode).toBeUndefined();
    expect(extracted.promoted.enableAgentBrowserAccess).toBeUndefined();
    expect(extracted.promoted.enableAgentBrowserUse).toBeUndefined();
    expect(extracted.promoted.enableAgentDeviceAccess).toBeUndefined();
    expect(extracted.promoted.enableAgentComputerAccess).toBeUndefined();
    expect(extracted.promoted.mcpServers?.[trusted]).toBeUndefined();
    expect(extracted.promotedShared.defaultAutoPull).toBe(true);
    expect(extracted.promotedShared.disabledSkills).toEqual({ "skill-a": true });
    expect(extracted.promotedShared.mcpServers).toEqual({ [sharedSwitch]: { enabled: false } });
    expect(extracted.promotedExec.mcpServers?.[customHttp]).toBeDefined();
    expect(extracted.promoted.branchNamePrefix).toBeUndefined();
    expect(extracted.remainingByProjectId[projectId]?.mcpServers?.[trusted]).toBeDefined();
    expect(extracted.remainingByProjectId[projectId]?.defaultRuntimeMode).toBe("full-access");
    expect(extracted.remainingByProjectId[projectId]?.branchNamePrefix).toBe("feat/");
    expect(extracted.remainingByProjectId[otherProjectId]?.branchNamePrefix).toBe("fix/");
  });
});
