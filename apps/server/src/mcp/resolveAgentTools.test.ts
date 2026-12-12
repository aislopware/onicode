import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@onicode/contracts";
import { isAgentMcpServerOff } from "@onicode/shared/agentTools";
import { describe, expect, it } from "vite-plus/test";

import { EMPTY_PLUGIN_TOOLS, type PluginToolsSnapshot } from "../plugins/PluginMcpServers.ts";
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

const skill = (name: string, enabled = true, extra: { readonly displayName?: string } = {}) => ({
  name,
  path: `/skills/${name}`,
  enabled,
  ...extra,
});
const provider = (
  instanceId: ProviderInstanceId,
  skills: ReturnType<typeof skill>[],
  enabled = true,
): ServerProvider => ({ instanceId, enabled, skills }) as unknown as ServerProvider;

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

  it("says which servers sessions leave out and which only Full access starts", () => {
    const stdio = (command: string) => ({
      enabled: true,
      transport: { type: "stdio" as const, command, args: [], env: [] },
    });
    const listed = listAgentTools({
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        mcpServers: { browser: stdio("my-browser-mcp"), tracker: stdio("tracker-mcp") },
      },
      projectId: null,
      overrides: undefined,
      providers: [],
      leftOut: [{ name: "tracker", missingVariables: ["TRACKER_TOKEN"] }],
      fullAccessOnly: new Set(["tracker"]),
    });
    expect(
      listed.mcpServers.map(({ name, missingVariables, fullAccessOnly }) => ({
        name,
        missingVariables,
        fullAccessOnly,
      })),
    ).toEqual([
      { name: "browser", missingVariables: undefined },
      { name: "tracker", missingVariables: ["TRACKER_TOKEN"], fullAccessOnly: true },
    ]);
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

  it("skips disabled providers, honors plugin:skill switches, and preserves existing thread overrides", () => {
    const offPluginSkill: StoredSkill = {
      slug: "acme-off",
      name: "off",
      directory: "/state/off",
      source: { _tag: "plugin", pluginId: "acme", pluginName: "Acme" },
      installedAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      contentHash: "off",
      nativeTo: PLUGIN_SKILL_NATIVE_DRIVERS,
    };
    const disabledSettings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      disabledSkills: ["Acme:off"],
    };
    const overrides = { skills: { "codex-only": false } };
    const listed = listAgentTools({
      settings: disabledSettings,
      projectId: null,
      overrides,
      providers: [
        provider(claude, [skill("review")]),
        provider(codex, [skill("codex-only"), skill("hidden-disabled")], false),
      ],
      stored: [offPluginSkill],
    });

    expect(listed.skills).toEqual([
      { name: "codex-only", providers: [], settingsEnabled: true, enabled: false },
      { name: "off", providers: [], settingsEnabled: false, enabled: false },
      { name: "review", providers: [claude], settingsEnabled: true, enabled: true },
    ]);
    expect(withThreadToolSwitches(listed, overrides, { skills: { "codex-only": true } })).toEqual({
      overrides: {},
    });
  });
});

describe("resolveAgentTools", () => {
  it("turns off only the agents' own servers, never one Onicode or a plugin gives them", () => {
    const off = {
      ...settings,
      disabledAgentMcpServers: ["figma", "docs", "tracker", "plugin_slack_slack", "figma"],
    };
    const plugins: PluginToolsSnapshot = {
      ...EMPTY_PLUGIN_TOOLS,
      servers: {
        plugin_slack_slack: {
          enabled: true,
          transport: { type: "http", url: "https://slack.example/mcp", headers: [] },
        },
      },
    };
    const tools = resolveAgentTools(off, projectId, undefined, plugins);
    expect(tools.disabledAgentMcpServers).toEqual(["figma"]);
    expect(tools.servers.map((server) => server.name)).toEqual([
      "docs",
      "plugin_slack_slack",
      "tracker",
    ]);
    // The notice and every project agree: a name Onicode defines in a project is never "turned off".
    expect(resolveAgentTools(off, null, undefined, plugins).disabledAgentMcpServers).toEqual([
      "figma",
    ]);
    expect(["figma", "docs", "tracker"].filter((name) => isAgentMcpServerOff(off, name))).toEqual([
      "figma",
    ]);
  });

  it("threads stored plugin skills and native plugin displayNames into pluginNamesBySkill", () => {
    const offPluginSkill: StoredSkill = {
      slug: "acme-off",
      name: "off",
      directory: "/state/off",
      source: { _tag: "plugin", pluginId: "acme", pluginName: "Acme" },
      installedAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      contentHash: "off",
      nativeTo: PLUGIN_SKILL_NATIVE_DRIVERS,
    };
    const nativePluginProvider = provider(claude, [
      skill("audit", true, { displayName: "Beta:audit" }),
    ]);
    const disabledSettings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      disabledSkills: ["Acme:off", "Beta:audit"],
    };

    const resolved = resolveAgentTools(
      disabledSettings,
      null,
      { skills: { off: true, audit: true } },
      EMPTY_PLUGIN_TOOLS,
      [offPluginSkill],
      [nativePluginProvider],
    );
    expect(resolved.disabledSkills).toEqual([]);
  });

  it("matches withThreadToolSwitches case-insensitively against both entry.name and qualifiedNames", () => {
    const offPluginSkill: StoredSkill = {
      slug: "acme-off",
      name: "off",
      directory: "/state/off",
      source: { _tag: "plugin", pluginId: "acme", pluginName: "Acme" },
      installedAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      contentHash: "off",
      nativeTo: PLUGIN_SKILL_NATIVE_DRIVERS,
    };
    const disabledSettings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      disabledSkills: ["Acme:off"],
    };
    const listed = listAgentTools({
      settings: disabledSettings,
      projectId: null,
      overrides: undefined,
      providers: [provider(claude, [skill("audit", true, { displayName: "Beta:audit" })])],
      stored: [offPluginSkill],
    });

    // Qualified plugin names match case-insensitively and forward the canonical qualified form.
    expect(
      withThreadToolSwitches(listed, undefined, {
        skills: { "acme:off": true, "beta:audit": false },
      }),
    ).toEqual({
      overrides: { skills: { "Acme:off": true, "Beta:audit": false } },
    });

    // Switching back to the settings state clears the qualified override cleanly.
    expect(
      withThreadToolSwitches(
        listed,
        { skills: { "Acme:off": true, "Beta:audit": false } },
        { skills: { "ACME:OFF": false, "BETA:AUDIT": true } },
      ),
    ).toEqual({ overrides: {} });

    // Explicit `qualifiedNames` on a skill entry also match case-insensitively.
    expect(
      withThreadToolSwitches(
        {
          mcpServers: [],
          skills: [
            {
              name: "lint",
              providers: [claude],
              settingsEnabled: false,
              enabled: false,
              qualifiedNames: ["Gamma:lint"],
            },
          ],
        },
        undefined,
        { skills: { "gamma:lint": true } },
      ),
    ).toEqual({ overrides: { skills: { "Gamma:lint": true } } });

    // Unknown qualified prefixes are still rejected.
    expect(withThreadToolSwitches(listed, undefined, { skills: { "Other:off": true } })).toEqual({
      unknown: "Other:off",
    });
  });
});
