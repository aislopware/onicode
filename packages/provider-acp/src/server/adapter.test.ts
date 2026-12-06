import { describe, expect, it } from "vite-plus/test";

import { EnvironmentId, McpServerName, ProviderInstanceId, ThreadId } from "@onicode/contracts";

import { acpMcpContext, acpUnnamedTextEndsInsideCode } from "./adapter.ts";

describe("acpMcpContext", () => {
  it("reaches gateway-routed servers over the stdio bridge when the agent takes no HTTP", () => {
    const endpoint = "http://127.0.0.1:3773/mcp";
    const context = acpMcpContext(
      {
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make("thread"),
        providerSessionId: "session",
        providerInstanceId: ProviderInstanceId.make("fx"),
        endpoint,
        authorizationHeader: "Bearer session",
        browserToolsAvailable: false,
        tools: {
          servers: [
            {
              name: McpServerName.make("notes"),
              transport: {
                type: "http",
                url: `${endpoint}/up/notes`,
                headers: [{ name: "Authorization", value: "Bearer session", sensitive: true }],
              },
            },
          ],
          disabledSkills: [],
          fingerprint: "",
        },
      },
      { command: "/usr/bin/onicode", entrypoint: undefined },
      true,
      undefined,
      undefined,
    );
    const bridged = context.servers.find((server) => server.name === "notes");
    expect(bridged).toMatchObject({
      command: "/usr/bin/onicode",
      env: expect.arrayContaining([
        { name: "ONICODE_ACP_MCP_ENDPOINT", value: `${endpoint}/up/notes` },
        { name: "ONICODE_ACP_MCP_AUTHORIZATION", value: "Bearer session" },
      ]),
    });
    // An agent that takes HTTP gets the gateway address directly.
    expect(context.httpServers.find((server) => server.name === "notes")).toMatchObject({
      type: "http",
      url: `${endpoint}/up/notes`,
    });
  });

  it("keeps a user server named like one code mode leaves out masked", () => {
    const context = acpMcpContext(
      {
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make("thread"),
        providerSessionId: "session",
        providerInstanceId: ProviderInstanceId.make("antigravity"),
        endpoint: "http://127.0.0.1:3773/mcp",
        authorizationHeader: "Bearer session",
        browserToolsAvailable: false,
        suppressedStdioServerNames: ["browser"],
        tools: {
          servers: [
            {
              name: McpServerName.make("browser"),
              transport: { type: "stdio", command: "user-browser", args: [], env: [] },
            },
          ],
          disabledSkills: [],
          fingerprint: "",
        },
      },
      { command: "/usr/bin/onicode", entrypoint: undefined },
      true,
      undefined,
      undefined,
    );
    for (const list of [context.servers, context.acpServers, context.httpServers]) {
      expect(list.map((server) => server.name)).not.toContain("browser");
    }
  });
});

describe("acpMcpContext delivery", () => {
  const endpoint = "http://127.0.0.1:3773/mcp";
  const session = {
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread"),
    providerSessionId: "session",
    providerInstanceId: ProviderInstanceId.make("antigravity"),
    endpoint,
    authorizationHeader: "Bearer session",
    browserToolsAvailable: false,
    tools: {
      servers: [
        {
          name: McpServerName.make("notes"),
          transport: { type: "stdio" as const, command: "notes-mcp", args: [], env: [] },
        },
      ],
      disabledSkills: [],
      fingerprint: "",
    },
  };
  const self = { command: "/usr/bin/onicode", entrypoint: undefined };
  const names = (servers: ReadonlyArray<object>) =>
    servers.map((server) => ("name" in server ? server.name : undefined));

  it("leaves Onicode out of the session on the plugin route and keeps the user's servers", () => {
    const context = acpMcpContext(session, self, true, "proxy", undefined, undefined, "plugin");
    expect(names(context.servers)).toEqual(["notes"]);
    expect(names(context.acpServers)).toEqual(["notes"]);
    expect(names(context.httpServers)).toEqual(["notes"]);
    expect(context.bridgeToolExposure).toBeUndefined();
    expect(context.processEnvironment).toMatchObject({
      ONICODE_ACP_MCP_ENDPOINT: endpoint,
      ONICODE_ACP_MCP_AUTHORIZATION: "Bearer session",
    });
  });

  it("keeps Onicode's deferring proxy server on the session route", () => {
    const context = acpMcpContext(session, self, true, "proxy", undefined);
    expect(context.servers[0]).toMatchObject({
      name: "onicode",
      env: expect.arrayContaining([
        { name: "ONICODE_ACP_MCP_TOOL_EXPOSURE", value: "deferred-proxy" },
      ]),
    });
    expect(context.httpServers[0]).toMatchObject({
      name: "onicode",
      headers: expect.arrayContaining([{ name: "oni-tool-exposure", value: "deferred-proxy" }]),
    });
  });
});

describe("acpUnnamedTextEndsInsideCode", () => {
  it("detects text ending inside an unclosed inline code span or code fence", () => {
    expect(
      acpUnnamedTextEndsInsideCode("Permissions (config `umask 027` app `0750` & keyring `0"),
    ).toBe(true);
    expect(acpUnnamedTextEndsInsideCode("Use ``git status`` and ``npm test")).toBe(true);
    expect(acpUnnamedTextEndsInsideCode("Look at `foo.")).toBe(true);
    expect(acpUnnamedTextEndsInsideCode("Here is the script:\n```bash\necho 'done.'\n")).toBe(true);
    expect(acpUnnamedTextEndsInsideCode("~~~\nls\n")).toBe(true);
    expect(
      acpUnnamedTextEndsInsideCode("- Steps:\n  - Run:\n\n    ```bash\n    echo a\n\n    echo b\n"),
    ).toBe(true);
    expect(acpUnnamedTextEndsInsideCode("1. ```bash\n   echo a\n\n   echo b\n")).toBe(true);
    expect(acpUnnamedTextEndsInsideCode("> ~~~\n> ls\n")).toBe(true);
    // Inside a fence, list and quote markers are code, not the end of the fence.
    expect(acpUnnamedTextEndsInsideCode("- Run:\n\n  ```md\n  - ```\n  still code\n")).toBe(true);
    expect(acpUnnamedTextEndsInsideCode("```md\n> ```\nstill code\n")).toBe(true);
    // Containers nest, and a tab indents to the next multiple of 4 columns.
    expect(acpUnnamedTextEndsInsideCode("- > ```\n  > code\n  >\n  > more\n")).toBe(true);
    expect(
      acpUnnamedTextEndsInsideCode("10. Outer\n    - Inner\n    ```js\n    code\n\n    more\n"),
    ).toBe(true);
    expect(acpUnnamedTextEndsInsideCode("- ```\n\tcode\n")).toBe(true);
  });

  it("treats closed code and plain text as safe to split", () => {
    expect(acpUnnamedTextEndsInsideCode("Let me check `config.json`.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Use \\`escaped\\` ticks.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Here is the script:\n```bash\necho ok\n```\n")).toBe(
      false,
    );
    expect(acpUnnamedTextEndsInsideCode("- Steps:\n\n    ```bash\n    echo a\n\n    ```\n")).toBe(
      false,
    );
    expect(acpUnnamedTextEndsInsideCode("> ~~~\n> ls\n> ~~~\n")).toBe(false);
    // Indented code outside a list is not a fence, and a fence ends with its quote or list item.
    expect(acpUnnamedTextEndsInsideCode("Example:\n\n    ~~~\n    code\n\nDone.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("> ~~~\n> ls\n\nOutside the quote.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("- ~~~\n  ls\nOutside the list.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("- > ```\n  > code\n  > ```\n")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("- ```\n\tcode\n\t```\n")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("I'll search **/*.ts for usages.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Checking")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("")).toBe(false);
  });
});
