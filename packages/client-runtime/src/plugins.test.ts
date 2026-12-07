import {
  PluginStagingId,
  type PluginSurfaces,
  type PluginUserConfigField,
} from "@onicode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  pluginConfigClearable,
  pluginConfigDraft,
  pluginConfigInput,
  pluginConfigMissing,
  pluginDeliveryRows,
  pluginSourceFromInput,
  pluginStagingHolder,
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
    {
      key: "flag",
      title: "Flag",
      type: "boolean",
      sensitive: true,
      required: false,
      default: false,
    },
    {
      key: "key",
      title: "Key",
      type: "string",
      sensitive: true,
      required: false,
      default: "public",
    },
  ];

  it("starts from current values, keeps a stored secret when left empty, and asks for what is missing", () => {
    const stored = { token: { stored: true }, flag: { stored: true }, key: { stored: true } };
    const draft = pluginConfigDraft(fields, { ...stored, verbose: true });
    expect(draft).toEqual({ token: "", region: "eu", verbose: true, key: "" });
    expect(pluginConfigInput(fields, draft)).toEqual({
      token: { stored: true },
      region: "eu",
      verbose: true,
      flag: { stored: true },
      key: { stored: true },
    });
    expect(pluginConfigInput(fields, { ...draft, flag: true }).flag).toBe(true);
    expect(pluginConfigInput(fields, draft, ["key"]).key).toBe("");
    expect(fields.filter((field) => pluginConfigClearable(field, stored))).toEqual([
      fields[3],
      fields[4],
    ]);
    expect(pluginConfigMissing(fields, draft, { token: { stored: true } })).toEqual([]);
    const fresh = pluginConfigDraft(fields);
    expect(pluginConfigMissing(fields, { ...fresh, region: " " })).toEqual(["token", "region"]);
    expect(pluginConfigInput(fields, { ...fresh, token: "abc" }).token).toBe("abc");
  });
});

describe("pluginStagingHolder", () => {
  it("drops a held copy on close, and a copy that lands after the review closed", () => {
    const dropped: Array<string> = [];
    const staging = pluginStagingHolder((id) => dropped.push(id));
    const first = PluginStagingId.make("first");
    const late = PluginStagingId.make("late");
    expect(staging.hold(first)).toBe(true);
    staging.close();
    expect(dropped).toEqual(["first"]);
    expect(staging.hold(late)).toBe(false);
    expect(dropped).toEqual(["first", "late"]);
    staging.open();
    expect(staging.hold(first)).toBe(true);
    staging.release();
    staging.close();
    expect(dropped).toEqual(["first", "late"]);
  });
});
