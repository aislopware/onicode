import type { PluginSurfaces, PluginUserConfigField } from "@onicode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  pluginConfigDraft,
  pluginConfigInput,
  pluginConfigMissing,
  pluginDeliveryRows,
  pluginSourceFromInput,
  pluginSurfaceSummary,
} from "./plugins.ts";

const surfaces: PluginSurfaces = {
  skills: ["review"],
  commands: ["ship"],
  agents: [],
  hooks: { format: "claude", events: ["Stop"] },
  mcpServers: ["files"],
  rules: [],
  lspServers: [],
  outputStyles: [],
  monitors: [],
  bin: [],
};

describe("pluginDeliveryRows", () => {
  it("lists only surfaces the plugin has, with each provider's delivery and a counted summary", () => {
    expect(pluginDeliveryRows(surfaces)).toEqual([
      {
        surface: "mcpServers",
        names: ["files"],
        delivery: { claude: "onicode", codex: "onicode", antigravity: "onicode", other: "onicode" },
      },
      {
        surface: "skills",
        names: ["review"],
        delivery: { claude: "native", codex: "native", antigravity: "native", other: "onicode" },
      },
      {
        surface: "commands",
        names: ["ship"],
        delivery: { claude: "native", codex: "converted", antigravity: "converted", other: "none" },
      },
      {
        surface: "hooks",
        names: ["Stop"],
        delivery: { claude: "native", codex: "converted", antigravity: "none", other: "none" },
      },
    ]);

    expect(pluginSurfaceSummary(surfaces)).toBe("1 skill, 1 command, 1 MCP server, hooks");
    expect(pluginSurfaceSummary({ ...surfaces, skills: ["a", "b"], hooks: null })).toBe(
      "2 skills, 1 command, 1 MCP server",
    );
    expect(pluginSurfaceSummary({ ...surfaces, lspServers: ["rust"], hooks: null })).toBe(
      "1 skill, 1 command, 1 MCP server, 1 language server",
    );
  });
});

describe("pluginSourceFromInput", () => {
  it.each([
    [{ location: " /plugins/kit " }, { source: { type: "local", path: "/plugins/kit" } }],
    [{ location: "C:\\plugins\\kit" }, { source: { type: "local", path: "C:\\plugins\\kit" } }],
    [
      { location: "https://github.com/acme/kit.git", ref: " v1 ", subdir: "" },
      { source: { type: "git", url: "https://github.com/acme/kit.git", ref: "v1" } },
    ],
    [
      { location: "git@github.com:acme/kit.git", subdir: "plugins/kit" },
      { source: { type: "git", url: "git@github.com:acme/kit.git", subdir: "plugins/kit" } },
    ],
    [{ location: "  " }, { problem: "empty" }],
    [{ location: "~/plugins/kit" }, { problem: "homePath" }],
    [{ location: "plugins/kit" }, { problem: "relativePath" }],
  ] as const)("%j", (input, expected) => {
    expect(pluginSourceFromInput(input)).toEqual(expected);
  });
});

describe("plugin settings form", () => {
  const fields: ReadonlyArray<PluginUserConfigField> = [
    { key: "token", title: "Token", type: "string", sensitive: true, required: true },
    {
      key: "region",
      title: "Region",
      type: "string",
      sensitive: false,
      required: true,
      default: "eu",
    },
    { key: "verbose", title: "Verbose", type: "boolean", sensitive: false, required: false },
  ];

  it("starts from current values, keeps a stored secret when left empty, and asks for what is missing", () => {
    const draft = pluginConfigDraft(fields, { token: { stored: true }, verbose: true });
    expect(draft).toEqual({ token: "", region: "eu", verbose: true });
    expect(pluginConfigInput(fields, draft)).toEqual({
      token: { stored: true },
      region: "eu",
      verbose: true,
    });
    expect(pluginConfigMissing(fields, draft, { token: { stored: true } })).toEqual([]);
    const fresh = pluginConfigDraft(fields);
    expect(pluginConfigMissing(fields, { ...fresh, region: " " })).toEqual(["token", "region"]);
    expect(pluginConfigInput(fields, { ...fresh, token: "abc" }).token).toBe("abc");
  });
});
