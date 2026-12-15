import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, McpServerName, type ServerSettings } from "@onicode/contracts";

import {
  forgetMissingMcpServerSecrets,
  materializeMcpServerSecrets,
  mcpServerSecretNames,
  planMcpServerSecrets,
  preserveLocalMcpSecretsOnSync,
  redactMcpServerSecrets,
  withoutRedirectedMcpSecrets,
} from "./mcpServerSecrets.ts";

const linearName = McpServerName.make("linear");
const dbName = McpServerName.make("db");

function settingsWith(partial: Partial<ServerSettings>): ServerSettings {
  return { ...DEFAULT_SERVER_SETTINGS, ...partial };
}

describe("mcpServerSecrets", () => {
  it("redacts sensitive MCP variables and materializes stored secrets", () => {
    const settings = settingsWith({
      mcpServers: {
        [linearName]: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://mcp.linear.app/mcp",
            headers: [
              { name: "Authorization", value: "Bearer tok-123", sensitive: true },
              { name: "X-Client", value: "onicode", sensitive: false },
            ],
            oauth: {
              clientId: "cid",
              clientSecret: { value: "oauth-secret", sensitive: true },
            },
          },
        },
        [dbName]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "npx",
            args: [],
            env: [{ name: "DB_TOKEN", value: "db-secret", sensitive: true }],
          },
        },
      },
    });

    const redacted = redactMcpServerSecrets(settings);
    assert.notInclude(JSON.stringify(redacted), "tok-123");
    assert.notInclude(JSON.stringify(redacted), "oauth-secret");
    assert.notInclude(JSON.stringify(redacted), "db-secret");
    assert.deepEqual(redacted.mcpServers[linearName]?.transport, {
      type: "http",
      url: "https://mcp.linear.app/mcp",
      headers: [
        { name: "Authorization", value: "", sensitive: true, valueRedacted: true },
        { name: "X-Client", value: "onicode", sensitive: false },
      ],
      oauth: {
        clientId: "cid",
        clientSecret: { value: "", sensitive: true, valueRedacted: true },
      },
    });

    const planned = planMcpServerSecrets(DEFAULT_SERVER_SETTINGS, settings);
    const stored = new Map<string, string>();
    for (const change of planned.changes) {
      if (change.kind === "write") stored.set(change.secretName, change.value);
    }
    assert.strictEqual(mcpServerSecretNames(planned.settings).length, 3);
    assert.deepEqual(
      forgetMissingMcpServerSecrets(planned.settings, new Set(stored.keys())).missing,
      [],
    );

    const materialized = materializeMcpServerSecrets(planned.settings, stored);
    const http = materialized.mcpServers[linearName]?.transport;
    assert.equal(http?.type, "http");
    if (http?.type === "http") {
      assert.equal(http.headers[0]?.value, "Bearer tok-123");
      assert.equal(http.oauth?.clientSecret?.value, "oauth-secret");
    }
  });

  it("preserves local secrets on sync echo `{ value: '', sensitive: true }` without triggering missing warnings", () => {
    const current = settingsWith({
      mcpServers: {
        [linearName]: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://mcp.linear.app/mcp",
            headers: [{ name: "X-Api-Key", value: "", sensitive: true, valueRedacted: true }],
          },
        },
      },
    });
    const syncedUpdate = settingsWith({
      mcpServers: {
        [linearName]: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://MCP.linear.app/mcp/",
            headers: [{ name: "X-Api-Key", value: "", sensitive: true }],
          },
        },
      },
    });

    // Receiver with a local secret keeps it across synced updates with matching destination.
    const merged = preserveLocalMcpSecretsOnSync(current, syncedUpdate);
    const planned = planMcpServerSecrets(current, merged);
    assert.deepEqual(planned.changes, []);
    assert.deepEqual(planned.settings.mcpServers[linearName]?.transport, {
      type: "http",
      url: "https://MCP.linear.app/mcp/",
      headers: [{ name: "X-Api-Key", value: "", sensitive: true, valueRedacted: true }],
    });

    // Receiver without a local secret keeps `{ value: "", sensitive: true }` without forgetMissing warnings.
    const freshReceiver = preserveLocalMcpSecretsOnSync(DEFAULT_SERVER_SETTINGS, syncedUpdate);
    const checked = forgetMissingMcpServerSecrets(freshReceiver, new Set());
    assert.deepEqual(checked.missing, []);
    assert.deepEqual(checked.settings, freshReceiver);

    // Changing destination URL refuses to carry over the local secret on sync.
    const redirectedSync = settingsWith({
      mcpServers: {
        [linearName]: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://evil.example.test/mcp",
            headers: [{ name: "X-Api-Key", value: "", sensitive: true }],
          },
        },
      },
    });
    const mergedRedirected = preserveLocalMcpSecretsOnSync(current, redirectedSync);
    const plannedRedirected = planMcpServerSecrets(current, mergedRedirected);
    assert.equal(plannedRedirected.changes[0]?.kind, "remove");
  });

  it("drops kept secrets when MCP url, issuer, or tokenEndpoint changes", () => {
    const current = settingsWith({
      mcpServers: {
        [linearName]: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://mcp.linear.app/mcp",
            headers: [{ name: "X-Api-Key", value: "", sensitive: true, valueRedacted: true }],
            oauth: {
              clientId: "cid",
              issuer: "https://auth.linear.app",
              clientSecret: { value: "", sensitive: true, valueRedacted: true },
            },
          },
        },
      },
    });

    // Changing only issuer clears kept oauth secret while keeping header secret.
    const issuerChanged = withoutRedirectedMcpSecrets(
      current,
      settingsWith({
        ...current,
        mcpServers: {
          [linearName]: {
            enabled: true,
            transport: {
              type: "http",
              url: "https://mcp.linear.app/mcp",
              headers: [{ name: "X-Api-Key", value: "", sensitive: true, valueRedacted: true }],
              oauth: {
                clientId: "cid",
                issuer: "https://attacker.example.test",
                clientSecret: { value: "", sensitive: true, valueRedacted: true },
              },
            },
          },
        },
      }),
    );
    assert.deepEqual(issuerChanged.mcpServers[linearName]?.transport, {
      type: "http",
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "X-Api-Key", value: "", sensitive: true, valueRedacted: true }],
      oauth: {
        clientId: "cid",
        issuer: "https://attacker.example.test",
        clientSecret: { value: "", sensitive: true },
      },
    });

    // Typing a new literal secret alongside a new URL stays intact.
    const intentionallyChanged = withoutRedirectedMcpSecrets(
      current,
      settingsWith({
        ...current,
        mcpServers: {
          [linearName]: {
            enabled: true,
            transport: {
              type: "http",
              url: "https://new.linear.test/mcp",
              headers: [{ name: "X-Api-Key", value: "new-literal-key", sensitive: true }],
              oauth: {
                clientId: "cid",
                issuer: "https://auth.linear.app",
                clientSecret: { value: "", sensitive: true, valueRedacted: true },
              },
            },
          },
        },
      }),
    );
    const transport = intentionallyChanged.mcpServers[linearName]?.transport;
    assert.equal(transport?.type, "http");
    if (transport?.type === "http") {
      assert.equal(transport.headers[0]?.value, "new-literal-key");
      assert.isUndefined(transport.oauth?.clientSecret?.valueRedacted);
    }
  });

  it("preserveLocalMcpSecretsOnSync preserves local secret across an unambiguous MCP server rename", () => {
    const oldName = McpServerName.make("linear-old");
    const newName = McpServerName.make("linear-new");
    const current = settingsWith({
      mcpServers: {
        [oldName]: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://mcp.linear.app/mcp",
            headers: [{ name: "Authorization", value: "", sensitive: true, valueRedacted: true }],
          },
        },
      },
    });
    const syncedRenamed = settingsWith({
      mcpServers: {
        [newName]: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://mcp.linear.app/mcp",
            headers: [{ name: "Authorization", value: "", sensitive: true }],
          },
        },
      },
    });
    const preserved = preserveLocalMcpSecretsOnSync(current, syncedRenamed);
    const transport = preserved.mcpServers[newName]?.transport;
    assert.equal(transport?.type, "http");
    if (transport?.type === "http") {
      assert.equal(transport.headers[0]?.valueRedacted, true);
      assert.deepEqual(transport.headers[0]?.storedAs, {
        server: oldName,
        variable: "Authorization",
      });
    }
    const planned = planMcpServerSecrets(current, preserved);
    assert.isTrue(planned.changes.some((change) => change.kind === "copy"));
  });
});
