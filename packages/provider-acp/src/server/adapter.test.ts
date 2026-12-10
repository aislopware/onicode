import { describe, expect, it } from "vite-plus/test";

import { EnvironmentId, McpServerName, ProviderInstanceId, ThreadId } from "@onicode/contracts";

import { acpMcpContext, acpToolCallDiffPatch, acpUnnamedTextEndsInsideCode } from "./adapter.ts";

describe("acpMcpContext", () => {
  const endpoint = "http://127.0.0.1:3773/mcp";
  const session = {
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread"),
    providerSessionId: "session",
    providerInstanceId: ProviderInstanceId.make("antigravity"),
    endpoint,
    authorizationHeader: "Bearer session",
    browserToolsAvailable: false,
    computerMcpServer: { command: "/usr/bin/computer", args: ["mcp"], env: {} },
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

  it("never hands the agent the user's servers: code mode's hub serves them", () => {
    const context = acpMcpContext(session, self, true, "proxy");
    expect(names(context.servers)).toEqual(["onicode", "computer"]);
    expect(names(context.acpServers)).toEqual(["onicode", "computer"]);
    expect(names(context.httpServers)).toEqual(["onicode", "computer"]);
  });

  it("leaves Onicode out of the session on the plugin route", () => {
    const context = acpMcpContext(session, self, true, "proxy", "plugin");
    expect(names(context.servers)).toEqual(["computer"]);
    expect(names(context.acpServers)).toEqual(["computer"]);
    expect(names(context.httpServers)).toEqual(["computer"]);
    expect(context.processEnvironment).toMatchObject({
      ONICODE_ACP_MCP_ENDPOINT: endpoint,
      ONICODE_ACP_MCP_AUTHORIZATION: "Bearer session",
    });
  });
});

describe("acpUnnamedTextEndsInsideCode", () => {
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

describe("acpToolCallDiffPatch", () => {
  it("separates multi-file raw patches with an empty line even without trailing newlines", () => {
    const patch = acpToolCallDiffPatch([
      {
        type: "diff",
        patch: { text: "--- /repo/a.ts\n+++ /repo/a.ts\n@@ -1 +1 @@\n-a\n+A" },
      },
      {
        type: "diff",
        patch: { text: "--- /repo/b.ts\n+++ /repo/b.ts\n@@ -1 +1 @@\n-b\n+B" },
      },
    ]);
    expect(patch).toBe(
      [
        "--- /repo/a.ts",
        "+++ /repo/a.ts",
        "@@ -1 +1 @@",
        "-a",
        "+A",
        "",
        "--- /repo/b.ts",
        "+++ /repo/b.ts",
        "@@ -1 +1 @@",
        "-b",
        "+B",
      ].join("\n"),
    );
  });

  it("leaves a single raw patch without a trailing newline unchanged", () => {
    expect(acpToolCallDiffPatch([{ type: "diff", patch: { text: "PATCH" } }])).toBe("PATCH");
  });
});
