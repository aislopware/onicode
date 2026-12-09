import { describe, expect, it } from "vite-plus/test";

import { mapPluginMcpServers, pluginMcpServerName } from "./PluginMcpServers.ts";

const variables = {
  root: "/plugins/kit",
  data: "/data/kit",
  config: { token: "s3cret", region: "eu" },
  sensitiveKeys: new Set(["token"]),
};

describe("pluginMcpServerName", () => {
  it("matches Claude's plugin tool prefix and stays within the name limit", () => {
    expect(pluginMcpServerName("Kit", "My Server")).toBe("plugin_kit_my-server");
    const long = pluginMcpServerName("a".repeat(40), "b".repeat(40));
    expect(long.length).toBeLessThanOrEqual(48);
    expect(long).toMatch(/^plugin_a+-[0-9a-f]{6}$/);
  });
});

describe("mapPluginMcpServers", () => {
  it("expands the plugin's variables, marks secrets sensitive, and sets the plugin env", () => {
    const mapping = mapPluginMcpServers(
      "kit",
      [
        {
          name: "files",
          config: {
            command: "${CLAUDE_PLUGIN_ROOT}/bin/server",
            args: ["--region", "${user_config.region}", "${HOME}"],
            env: { TOKEN: "${user_config.token}" },
          },
        },
        {
          name: "remote",
          config: {
            url: "https://example.test/mcp",
            headers: { Authorization: "Bearer ${user_config.token}" },
            oauth: { clientId: "registered", callbackPort: 3118 },
          },
        },
      ],
      variables,
    );
    expect(mapping.missingConfig).toEqual([]);
    expect(mapping.servers.map((server) => [server.name, server.config.transport])).toEqual([
      [
        "plugin_kit_files",
        {
          type: "stdio",
          command: "/plugins/kit/bin/server",
          args: ["--region", "eu", "${HOME}"],
          env: [
            { name: "TOKEN", value: "s3cret", sensitive: true },
            { name: "PLUGIN_ROOT", value: "/plugins/kit", sensitive: false },
            { name: "CLAUDE_PLUGIN_ROOT", value: "/plugins/kit", sensitive: false },
            { name: "PLUGIN_DATA", value: "/data/kit", sensitive: false },
            { name: "CLAUDE_PLUGIN_DATA", value: "/data/kit", sensitive: false },
          ],
        },
      ],
      [
        "plugin_kit_remote",
        {
          type: "http",
          url: "https://example.test/mcp",
          headers: [{ name: "Authorization", value: "Bearer s3cret", sensitive: true }],
          oauth: { clientId: "registered", callbackPort: 3118 },
        },
      ],
    ]);
    expect(mapping.servers[0]!.summary).toBe(
      "${CLAUDE_PLUGIN_ROOT}/bin/server --region ${user_config.region} ${HOME}",
    );
  });

  it("leaves out servers missing a setting, SSE servers, and entries with no transport", () => {
    const mapping = mapPluginMcpServers(
      "kit",
      [
        { name: "needs", config: { command: "run", env: { KEY: "${user_config.apiKey}" } } },
        { name: "sse", config: { type: "sse", url: "https://example.test/sse" } },
        { name: "empty", config: {} },
      ],
      variables,
    );
    expect(mapping.servers).toEqual([]);
    expect(mapping.missingConfig).toEqual(["apiKey"]);
    expect(mapping.warnings).toHaveLength(2);
  });
});
