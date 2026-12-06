import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@onicode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { EMPTY_PLUGIN_TOOLS } from "../plugins/PluginMcpServers.ts";
import { PLUGIN_SKILL_NATIVE_DRIVERS, type StoredSkill } from "../skills/SkillStore.ts";
import {
  listAgentTools,
  resolveAgentTools,
  withOnicodeSkills,
  withThreadToolSwitches,
} from "./resolveAgentTools.ts";

const projectId = ProjectId.make("project-a");
const claude = ProviderInstanceId.make("claudeAgent");
const codex = ProviderInstanceId.make("codex");

const skill = (name: string, enabled = true) => ({ name, path: `/skills/${name}`, enabled });
const provider = (
  instanceId: ProviderInstanceId,
  skills: ReturnType<typeof skill>[],
): ServerProvider => ({ instanceId, skills }) as unknown as ServerProvider;

const settings = {
  ...DEFAULT_SERVER_SETTINGS,
  mcpServers: {
    github: {
      enabled: false,
      transport: { type: "http", url: "https://api.example.com/mcp", headers: [] },
    },
    docs: {
      enabled: true,
      transport: { type: "stdio", command: "node", args: ["docs.mjs"], env: [] },
    },
  },
  disabledSkills: ["grill-me"],
  projectSettingsOverrides: {
    [projectId]: {
      mcpServers: {
        tracker: {
          enabled: true,
          transport: { type: "stdio", command: "tracker-mcp", args: [], env: [] },
        },
      },
    },
  },
} satisfies ServerSettings;

describe("listAgentTools", () => {
  it("shows the thread's switches next to what settings give", () => {
    const overrides = { mcpServers: { github: true, docs: false }, skills: { "grill-me": true } };
    const listed = listAgentTools({
      settings,
      projectId,
      overrides,
      providers: [
        provider(claude, [skill("grill-me"), skill("Review"), skill("off-in-provider", false)]),
        provider(codex, [skill("review")]),
      ],
    });

    expect(listed.mcpServers).toEqual([
      {
        name: "docs",
        summary: "node docs.mjs",
        definedBy: "settings",
        settingsEnabled: true,
        enabled: false,
      },
      {
        name: "github",
        summary: "https://api.example.com/mcp",
        definedBy: "settings",
        settingsEnabled: false,
        enabled: true,
      },
      {
        name: "tracker",
        summary: "tracker-mcp",
        definedBy: "project",
        settingsEnabled: true,
        enabled: true,
      },
    ]);
    // Skills are one row per name across providers; one a provider turned off is not offered.
    expect(listed.skills).toEqual([
      { name: "grill-me", providers: [claude], settingsEnabled: false, enabled: true },
      { name: "Review", providers: [claude, codex], settingsEnabled: true, enabled: true },
    ]);
    // Sessions get the same answer the list shows.
    expect(
      resolveAgentTools(settings, projectId, overrides).servers.map((server) => server.name),
    ).toEqual(["github", "tracker"]);
  });

  it("says which servers sessions leave out and which Onicode's own servers replace", () => {
    const stdio = (command: string) => ({
      enabled: true,
      transport: { type: "stdio" as const, command, args: [], env: [] },
    });
    const listed = listAgentTools({
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        enableAgentBrowserAccess: true,
        enableAgentBrowserUse: true,
        enableAgentComputerAccess: false,
        mcpServers: {
          browser: stdio("my-browser-mcp"),
          computer: stdio("my-computer-mcp"),
          tracker: stdio("tracker-mcp"),
        },
      },
      projectId: null,
      overrides: undefined,
      providers: [],
      leftOut: [{ name: "tracker", missingVariables: ["TRACKER_TOKEN"] }],
      fullAccessOnly: new Set(["tracker"]),
    });
    expect(
      listed.mcpServers.map(({ name, missingVariables, replacedByOnicode, fullAccessOnly }) => ({
        name,
        missingVariables,
        replacedByOnicode,
        fullAccessOnly,
      })),
    ).toEqual([
      { name: "browser", missingVariables: undefined, replacedByOnicode: true },
      // Computer use is off, so the user's own `computer` server runs.
      { name: "computer", missingVariables: undefined, replacedByOnicode: undefined },
      {
        name: "tracker",
        missingVariables: ["TRACKER_TOKEN"],
        replacedByOnicode: undefined,
        fullAccessOnly: true,
      },
    ]);
    const computerFor = (providerInstanceId: typeof claude | undefined) =>
      listAgentTools({
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          enableAgentComputerAccess: true,
          agentComputerAccessProviders: { [codex]: false },
          mcpServers: { computer: stdio("my-computer-mcp") },
        },
        projectId: null,
        overrides: undefined,
        providers: [],
        providerInstanceId,
      }).mcpServers[0]?.replacedByOnicode;
    expect(computerFor(claude)).toBe(true);
    // Computer use is off for Codex, so its sessions keep the user's server.
    expect(computerFor(codex)).toBeUndefined();
  });

  it("lists plugins' servers by plugin; the user's server wins a name, and switches apply", () => {
    const pluginServer = {
      enabled: true,
      transport: { type: "stdio" as const, command: "kit-mcp", args: [], env: [] },
    };
    const plugins = {
      ...EMPTY_PLUGIN_TOOLS,
      servers: { plugin_kit_files: pluginServer, docs: pluginServer },
      plugins: [
        {
          id: "kit",
          name: "kit",
          format: "claude" as const,
          root: "/plugins/kit",
          viewsRoot: "/plugins/views",
          dataDir: "/plugins/data/kit",
          contentHash: "0".repeat(64),
          files: [],
          mcpFiles: [],
          ruleFiles: [],
          mcpServerNames: ["plugin_kit_files", "docs"],
          manifestHasMcp: false,
          skills: [],
          commands: [],
          hookFormat: null,
          claudeHooks: {},
        },
      ],
    };
    const overrides = { mcpServers: { plugin_kit_files: false } };
    const listed = listAgentTools({
      settings,
      projectId: null,
      overrides: undefined,
      providers: [],
      plugins,
    });
    expect(
      listed.mcpServers.map(({ name, summary, plugin }) => ({ name, summary, plugin })),
    ).toEqual([
      { name: "docs", summary: "node docs.mjs", plugin: undefined },
      { name: "github", summary: "https://api.example.com/mcp", plugin: undefined },
      { name: "plugin_kit_files", summary: "kit-mcp", plugin: "kit" },
    ]);
    const names = (threadOverrides?: typeof overrides) =>
      resolveAgentTools(settings, null, threadOverrides, plugins).servers.map(
        (server) => server.name,
      );
    expect(names()).toEqual(["docs", "plugin_kit_files"]);
    expect(names(overrides)).toEqual(["docs"]);
  });

  it("sets an agent's switches by name over the thread's own", () => {
    const listed = listAgentTools({
      settings,
      projectId,
      overrides: undefined,
      providers: [provider(claude, [skill("grill-me"), skill("Review")])],
    });
    const current = { mcpServers: { docs: false } };
    // A switch that matches settings is dropped; skills match ignoring case.
    expect(
      withThreadToolSwitches(listed, current, {
        mcpServers: { github: true, tracker: true },
        skills: { review: false, "grill-me": false },
      }),
    ).toEqual({
      overrides: { mcpServers: { docs: false, github: true }, skills: { Review: false } },
    });
    expect(withThreadToolSwitches(listed, current, { mcpServers: { unknown: true } })).toEqual({
      unknown: "unknown",
    });
  });

  it("lists a provider's skills for the thread's folder when it scanned one, as the composer does", () => {
    const claudeInFolder = {
      ...provider(claude, [skill("machine-only")]),
      workspaceSnapshots: [{ cwd: "/work", skills: [skill("lint")] }],
    } as unknown as ServerProvider;
    const listed = (cwd: string | undefined) =>
      listAgentTools({
        settings,
        projectId: null,
        overrides: undefined,
        providers: [claudeInFolder],
        cwd,
      }).skills.map((row) => row.name);
    expect(listed("/work")).toEqual(["lint"]);
    expect(listed("/elsewhere")).toEqual(["machine-only"]);
  });

  it("delivers plugin skills only where no plugin copy loads them, honouring plugin:skill switches", () => {
    const stored = (name: string, pluginName?: string): StoredSkill => ({
      slug: name,
      name,
      directory: `/state/${name}`,
      source:
        pluginName === undefined
          ? { _tag: "local", path: `/src/${name}` }
          : { _tag: "plugin", pluginId: pluginName.toLowerCase(), pluginName },
      installedAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      contentHash: name,
      ...(pluginName === undefined ? {} : { nativeTo: PLUGIN_SKILL_NATIVE_DRIVERS }),
    });
    const tools = withOnicodeSkills(
      { servers: [], disabledSkills: ["Acme:off"], fingerprint: "" },
      [stored("deploy"), stored("lint", "Acme"), stored("off", "Acme")],
    );
    expect(tools.onicodeSkills?.map((entry) => [entry.name, entry.nativeTo])).toEqual([
      ["deploy", undefined],
      ["lint", PLUGIN_SKILL_NATIVE_DRIVERS],
    ]);
  });
});
