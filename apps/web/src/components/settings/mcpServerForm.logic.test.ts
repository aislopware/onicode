import type { McpServerConfig } from "@onicode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  configOf,
  draftOf,
  draftProblem,
  keepsSavedClientSecret,
  keepsSavedValue,
} from "./mcpServerForm.logic";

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
});
