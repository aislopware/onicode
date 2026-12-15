import {
  ProviderDriverKind,
  suggestMcpServerName,
  type AgentMcpServer,
  type McpServerConfig,
} from "@onicode/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  agentMcpServerOffPatch,
  configOf,
  draftOf,
  draftProblem,
  isAgentMcpServerInOnicode,
  keepsSavedClientSecret,
  keepsSavedValue,
  mcpServerNeedsSignOut,
  mcpServerNote,
  mcpSignInDismissalPatch,
} from "./mcpServers.ts";

const saved: McpServerConfig = {
  enabled: false,
  transport: {
    type: "http",
    url: "https://tracker.example/mcp",
    headers: [{ name: "Authorization", value: "", sensitive: true, valueRedacted: true }],
    oauth: { clientId: "onicode" },
  },
};

describe("MCP server form", () => {
  it("keeps a saved secret, moves it on a rename, and keeps what the form doesn't edit", () => {
    const draft = draftOf("tracker", saved.transport);
    expect(configOf(draft, saved)).toEqual(saved);

    const renamed = {
      ...draft,
      variables: draft.variables.map((variable) => ({ ...variable, name: "X-Api-Key" })),
    };
    expect(configOf(renamed, saved).transport).toMatchObject({
      headers: [
        {
          name: "X-Api-Key",
          valueRedacted: true,
          storedAs: { server: "tracker", variable: "Authorization" },
        },
      ],
    });
  });

  it("keeps arguments exactly unless they're edited", () => {
    const args = ["--label", "", "two\nlines"];
    const draft = draftOf("notes", { type: "stdio", command: "notes-mcp", args, env: [] });
    expect(configOf(draft).transport).toMatchObject({ args });
    expect(configOf({ ...draft, args: "--label\nnew" }).transport).toMatchObject({
      args: ["--label", "new"],
    });
  });

  it("saves a registered OAuth client, keeping its saved secret", () => {
    const withClient: McpServerConfig = {
      enabled: true,
      transport: {
        type: "http",
        url: "https://gmailmcp.googleapis.com/mcp/v1",
        headers: [],
        oauth: {
          clientId: "1234.apps.googleusercontent.com",
          callbackPort: 3118,
          clientSecret: { value: "", sensitive: true, valueRedacted: true },
        },
      },
    };
    expect(configOf(draftOf("gmail", withClient.transport), withClient)).toEqual(withClient);
    const cleared = draftOf("gmail", withClient.transport);
    expect(
      draftProblem({ ...cleared, oauth: { ...cleared.oauth, callbackPort: "70000" } }, new Set()),
    ).toMatchObject({ field: "callbackPort", reason: "invalid" });
    expect(
      configOf({ ...cleared, oauth: { ...cleared.oauth, manual: false } }).transport,
    ).not.toHaveProperty("oauth");
  });

  it("lets saved secrets go once the address they were saved for changes", () => {
    const withSecrets: McpServerConfig = {
      enabled: true,
      transport: {
        type: "http",
        url: "https://tracker.example/mcp",
        headers: [{ name: "Authorization", value: "", sensitive: true, valueRedacted: true }],
        oauth: {
          clientId: "onicode",
          issuer: "https://accounts.example",
          clientSecret: { value: "", sensitive: true, valueRedacted: true },
        },
      },
    };
    const draft = draftOf("tracker", withSecrets.transport);
    // Another spelling of the same addresses keeps both.
    const respelled = {
      ...draft,
      url: "https://TRACKER.example/mcp/",
      oauth: { ...draft.oauth, issuer: "https://accounts.example/" },
    };
    expect(keepsSavedValue(respelled, respelled.variables[0]!)).toBe(true);
    expect(keepsSavedClientSecret(respelled)).toBe(true);
    expect(draftProblem(respelled, new Set())).toBeUndefined();

    // Moved, the server would drop them: nothing shows as saved, and the header needs a value.
    const moved = { ...draft, url: "https://elsewhere.example/mcp" };
    expect(keepsSavedValue(moved, moved.variables[0]!)).toBe(false);
    expect(keepsSavedClientSecret(moved)).toBe(false);
    expect(draftProblem(moved, new Set())).toMatchObject({ field: "variable", reason: "value" });
    expect(configOf(moved).transport).not.toHaveProperty("oauth.clientSecret");

    // A new issuer or token endpoint takes the client secret only.
    for (const oauth of [
      { ...draft.oauth, issuer: "https://login.example" },
      { ...draft.oauth, tokenEndpoint: "https://accounts.example/token" },
    ]) {
      const repinned = { ...draft, oauth };
      expect(keepsSavedValue(repinned, repinned.variables[0]!)).toBe(true);
      expect(keepsSavedClientSecret(repinned)).toBe(false);
    }
  });

  it("asks for a value an import left behind", () => {
    const draft = draftOf("tracker", {
      type: "http",
      url: "https://tracker.example/mcp",
      headers: [{ name: "Authorization", value: "", sensitive: true }],
    });
    expect(draftProblem(draft, new Set())).toMatchObject({ field: "variable", reason: "value" });
  });

  it("accepts a URL that comes from an environment variable", () => {
    const draft = draftOf("tracker", {
      type: "http",
      url: "${MCP_URL:-https://tracker.example/mcp}",
      headers: [],
    });
    expect(draftProblem(draft, new Set())).toBeUndefined();
    expect(
      draftProblem({ ...draft, url: "https://mcp.${MCP_DOMAIN}:${MCP_PORT}/mcp" }, new Set()),
    ).toBeUndefined();
    expect(
      draftProblem({ ...draft, url: "https://mcp.1${MCP_DOMAIN}:8${MCP_PORT}/mcp" }, new Set()),
    ).toBeUndefined();
    expect(
      draftProblem({ ...draft, url: "tracker.example/mcp?token=${MCP_TOKEN}" }, new Set()),
    ).toMatchObject({ field: "url", reason: "invalid" });
  });

  it("validates URLs in browsers without URL.canParse", () => {
    const canParse = vi.spyOn(URL, "canParse").mockImplementation(() => {
      throw new TypeError("URL.canParse is not a function");
    });
    try {
      const draft = draftOf("tracker", saved.transport);
      expect(draftProblem(draft, new Set())).toBeUndefined();
      expect(
        draftProblem(
          { ...draft, oauth: { ...draft.oauth, manual: true, issuer: "ftp://issuer.example" } },
          new Set(),
        ),
      ).toMatchObject({ field: "issuer", reason: "invalid" });
    } finally {
      canParse.mockRestore();
    }
  });

  it("requires sign-out when an HTTP server moves URL, switches to stdio, or changes OAuth client", () => {
    const base = {
      type: "http" as const,
      url: "https://mcp.slack.com/mcp",
      headers: [],
      oauth: { clientId: "slack-a", callbackPort: 3118 },
    };
    // Changing only callbackPort or headers keeps the active token valid.
    expect(
      mcpServerNeedsSignOut(base, {
        ...base,
        oauth: { clientId: "slack-a", callbackPort: 4000 },
      }),
    ).toBe(false);
    expect(
      mcpServerNeedsSignOut(base, {
        ...base,
        oauth: { clientId: "slack-b", callbackPort: 3118 },
      }),
    ).toBe(true);
    expect(mcpServerNeedsSignOut(base, { type: "http", url: base.url, headers: [] })).toBe(true);
    expect(mcpServerNeedsSignOut(base, { ...base, url: "https://other.example/mcp" })).toBe(true);
    expect(
      mcpServerNeedsSignOut(base, { type: "stdio", command: "slack-mcp", args: [], env: [] }),
    ).toBe(true);
  });

  it("distinguishes agent MCP servers whose OAuth client or callbackPort differs", () => {
    const agentSlack: AgentMcpServer = {
      name: "slack",
      transport: {
        type: "http",
        url: "https://mcp.slack.com/mcp",
        headers: [],
        oauth: { clientId: "slack-cid", callbackPort: 3118 },
      },
      valuesToEnter: [],
      sources: [
        {
          agent: "Claude Code",
          driver: ProviderDriverKind.make("claudeAgent"),
          file: "~/.claude.json",
        },
      ],
      dropped: [],
    };
    const withoutOAuth: McpServerConfig = {
      enabled: true,
      transport: { type: "http", url: "https://mcp.slack.com/mcp", headers: [] },
    };
    const wrongPort: McpServerConfig = {
      enabled: true,
      transport: {
        type: "http",
        url: "https://mcp.slack.com/mcp",
        headers: [],
        oauth: { clientId: "slack-cid", callbackPort: 9999 },
      },
    };
    const matchingWithExtra: McpServerConfig = {
      enabled: true,
      transport: {
        type: "http",
        url: "https://mcp.slack.com/mcp",
        headers: [],
        oauth: {
          clientId: "slack-cid",
          callbackPort: 3118,
          issuer: "https://slack.com",
        },
      },
    };
    expect(isAgentMcpServerInOnicode(agentSlack, { slack: withoutOAuth })).toBe(false);
    expect(isAgentMcpServerInOnicode(agentSlack, { slack: wrongPort })).toBe(false);
    expect(isAgentMcpServerInOnicode(agentSlack, { slack: matchingWithExtra })).toBe(true);
  });

  it("recognizes the numbered name an import picks for a long or reserved name", () => {
    const transport = { type: "http", url: "https://tracker.example/mcp", headers: [] } as const;
    const saved: McpServerConfig = { enabled: true, transport };
    for (const [name, taken] of [
      ["a".repeat(60), new Set(["a".repeat(48)])],
      ["onicode", new Set(["onicode-2"])],
    ] as const) {
      const server: AgentMcpServer = {
        name,
        transport,
        valuesToEnter: [],
        dropped: [],
        sources: [],
      };
      const imported = suggestMcpServerName(name, taken);
      expect(isAgentMcpServerInOnicode(server, { [imported]: saved })).toBe(true);
      expect(
        isAgentMcpServerInOnicode(server, {
          [imported]: { ...saved, transport: { ...transport, url: "https://other.example/mcp" } },
        }),
      ).toBe(false);
    }
  });

  it("reports a muted note when a signed-out server's sign-in prompts are dismissed", () => {
    const signedOut = {
      name: "linear",
      summary: "https://mcp.linear.app/mcp",
      signIn: "signed-out" as const,
      usedThroughCodeMode: true as const,
    };
    expect(mcpServerNote(signedOut, undefined)).toEqual({ kind: "code-mode", tone: "ready" });
    expect(mcpServerNote(signedOut, undefined, { signInPromptDismissed: true })).toEqual({
      kind: "sign-in-dismissed",
      tone: "muted",
    });
    expect(
      mcpServerNote({ ...signedOut, signIn: "signed-in" }, undefined, {
        signInPromptDismissed: true,
      }),
    ).toEqual({ kind: "code-mode", tone: "ready" });
  });

  it("uses atomic dismissal patches when supported and falls back to whole arrays for older servers", () => {
    expect(
      mcpSignInDismissalPatch({
        server: "linear",
        dismissed: true,
        currentDismissed: ["github"],
        supportsAtomicChanges: true,
      }),
    ).toEqual({ setMcpSignInDismissals: [{ server: "linear", dismissed: true }] });

    expect(
      mcpSignInDismissalPatch({
        server: "linear",
        dismissed: true,
        currentDismissed: ["github", "github"],
        supportsAtomicChanges: false,
      }),
    ).toEqual({ dismissedMcpSignIns: ["github", "linear"] });

    expect(
      mcpSignInDismissalPatch({
        server: "github",
        dismissed: false,
        currentDismissed: ["github", "linear", "github"],
        supportsAtomicChanges: false,
      }),
    ).toEqual({ dismissedMcpSignIns: ["linear"] });
  });

  it("uses atomic disabledAgentMcpServers patches when supported and falls back to whole arrays for older servers", () => {
    expect(
      agentMcpServerOffPatch({
        server: "linear",
        off: true,
        currentOff: ["github"],
        supportsAtomicChanges: true,
      }),
    ).toEqual({ setDisabledAgentMcpServers: [{ server: "linear", disabled: true }] });

    expect(
      agentMcpServerOffPatch({
        server: "linear",
        off: true,
        currentOff: ["github", "github"],
        supportsAtomicChanges: false,
      }),
    ).toEqual({ disabledAgentMcpServers: ["github", "linear"] });

    expect(
      agentMcpServerOffPatch({
        server: "github",
        off: false,
        currentOff: ["github", "linear", "github"],
        supportsAtomicChanges: false,
      }),
    ).toEqual({ disabledAgentMcpServers: ["linear"] });
  });
});
