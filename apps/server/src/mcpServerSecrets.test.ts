import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  McpServerName,
  ProjectId,
  SecretProviderId,
  type SecretReference,
  type ServerSettings,
} from "@onicode/contracts";
import * as SecretResolver from "@onicode/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";

import {
  collectMcpServerSecretReferences,
  forgetMissingMcpServerSecrets,
  materializeMcpServerSecrets,
  mcpServerSecretNames,
  planMcpServerSecrets,
  preserveLocalMcpSecretsOnSync,
  redactMcpServerSecrets,
  resolveMcpServerSecrets,
  withEchoedMcpSecretReferences,
  withoutRedirectedMcpSecrets,
  withoutRemovedMcpSecretProviderReferences,
} from "./mcpServerSecrets.ts";

const bw = SecretProviderId.make("corp_bw");
const op = SecretProviderId.make("personal_op");
const projectA = ProjectId.make("project-a");
const linearName = McpServerName.make("linear");
const dbName = McpServerName.make("db");

const ref = (reference: string, provider = bw): SecretReference => ({ provider, reference });

function settingsWith(partial: Partial<ServerSettings>): ServerSettings {
  return { ...DEFAULT_SERVER_SETTINGS, ...partial };
}

describe("mcpServerSecrets", () => {
  it("redacts MCP SecretReferences for legacy clients and preserves them for capable clients", () => {
    const headerRef = ref("bw://11111111-2222-4333-8444-555555555555/password");
    const oauthRef = ref("bw://aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee/field:ClientSecret");
    const envRef = ref("op://Private/Db/token", op);

    const settings = settingsWith({
      mcpServers: {
        [linearName]: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://mcp.linear.app/mcp",
            headers: [{ name: "Authorization", value: "", sensitive: true, secret: headerRef }],
            oauth: {
              clientId: "cid",
              clientSecret: { value: "", sensitive: true, secret: oauthRef },
            },
          },
        },
        [dbName]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "npx",
            args: [],
            env: [{ name: "DB_TOKEN", value: "", sensitive: true, secret: envRef }],
          },
        },
      },
    });

    const modern = redactMcpServerSecrets(settings, { secretReferences: true });
    assert.deepEqual(modern.mcpServers[linearName]?.transport, {
      type: "http",
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "Authorization", value: "", sensitive: true, secret: headerRef }],
      oauth: {
        clientId: "cid",
        clientSecret: { value: "", sensitive: true, secret: oauthRef },
      },
    });

    const legacy = redactMcpServerSecrets(settings, { secretReferences: false });
    assert.notInclude(JSON.stringify(legacy), "bw://");
    assert.notInclude(JSON.stringify(legacy), "op://");
    assert.deepEqual(legacy.mcpServers[linearName]?.transport, {
      type: "http",
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "Authorization", value: "", sensitive: true, valueRedacted: true }],
      oauth: {
        clientId: "cid",
        clientSecret: { value: "", sensitive: true, valueRedacted: true },
      },
    });
    assert.deepEqual(legacy.mcpServers[dbName]?.transport, {
      type: "stdio",
      command: "npx",
      args: [],
      env: [{ name: "DB_TOKEN", value: "", sensitive: true, valueRedacted: true }],
    });

    // Echoing the legacy redacted payload back restores all SecretReferences.
    const restored = withEchoedMcpSecretReferences(settings, legacy);
    assert.deepEqual(
      restored.mcpServers[linearName]?.transport,
      modern.mcpServers[linearName]?.transport,
    );
    assert.deepEqual(restored.mcpServers[dbName]?.transport, modern.mcpServers[dbName]?.transport);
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

  it("drops kept SecretReferences when MCP url, issuer, or tokenEndpoint changes, and clears removed providers", () => {
    const headerRef = ref("bw://11111111-2222-4333-8444-555555555555/password");
    const oauthRef = ref("bw://aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee/password");
    const newRef = ref("bw://99999999-2222-4333-8444-555555555555/password");

    const current = settingsWith({
      mcpServers: {
        [linearName]: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://mcp.linear.app/mcp",
            headers: [{ name: "X-Api-Key", value: "", sensitive: true, secret: headerRef }],
            oauth: {
              clientId: "cid",
              issuer: "https://auth.linear.app",
              clientSecret: { value: "", sensitive: true, secret: oauthRef },
            },
          },
        },
      },
      projectSettingsOverrides: {
        [projectA]: {
          mcpServers: {
            [dbName]: {
              enabled: true,
              transport: {
                type: "stdio",
                command: "npx",
                args: [],
                env: [{ name: "TOKEN", value: "", sensitive: true, secret: headerRef }],
              },
            },
          },
        },
      },
    });

    // Changing only issuer clears kept oauth SecretReference while keeping header SecretReference.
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
              headers: [{ name: "X-Api-Key", value: "", sensitive: true, secret: headerRef }],
              oauth: {
                clientId: "cid",
                issuer: "https://attacker.example.test",
                clientSecret: { value: "", sensitive: true, secret: oauthRef },
              },
            },
          },
        },
      }),
    );
    assert.deepEqual(issuerChanged.mcpServers[linearName]?.transport, {
      type: "http",
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "X-Api-Key", value: "", sensitive: true, secret: headerRef }],
      oauth: {
        clientId: "cid",
        issuer: "https://attacker.example.test",
        clientSecret: { value: "", sensitive: true },
      },
    });

    // Choosing a brand-new SecretReference alongside a new URL stays intact.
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
              headers: [{ name: "X-Api-Key", value: "", sensitive: true, secret: newRef }],
              oauth: {
                clientId: "cid",
                issuer: "https://auth.linear.app",
                clientSecret: { value: "", sensitive: true, secret: oauthRef },
              },
            },
          },
        },
      }),
    );
    const transport = intentionallyChanged.mcpServers[linearName]?.transport;
    assert.equal(transport?.type, "http");
    if (transport?.type === "http") {
      assert.deepEqual(transport.headers[0]?.secret, newRef);
      assert.isUndefined(transport.oauth?.clientSecret?.secret);
    }

    // Removing the secret provider clears references in both global and project MCP servers.
    const cleaned = withoutRemovedMcpSecretProviderReferences(current, new Set([bw]));
    assert.deepEqual(collectMcpServerSecretReferences(cleaned), []);
    assert.deepEqual(mcpServerSecretNames(current), []);
    assert.deepEqual(forgetMissingMcpServerSecrets(current, new Set()).missing, []);
    assert.deepEqual(materializeMcpServerSecrets(current, new Map()), current);
  });

  it.effect("resolves MCP SecretReferences in one batch via SecretResolver", () =>
    Effect.gen(function* () {
      const headerRef = ref("bw://11111111-2222-4333-8444-555555555555/password");
      const oauthRef = ref("bw://aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee/password");
      const missingRef = ref("bw://22222222-2222-4333-8444-555555555555/password");
      const batches: Array<ReadonlyArray<SecretReference>> = [];
      const resolver = SecretResolver.SecretResolver.of({
        label: (provider) => Effect.succeed(provider),
        invalidate: () => Effect.void,
        read: (references) =>
          Effect.sync(() => {
            batches.push(references);
            return references.map((entry) =>
              entry.reference === headerRef.reference
                ? "Bearer resolved-header"
                : entry.reference === oauthRef.reference
                  ? "resolved-oauth"
                  : undefined,
            );
          }),
      });

      const settings = settingsWith({
        mcpServers: {
          [linearName]: {
            enabled: true,
            transport: {
              type: "http",
              url: "https://mcp.linear.app/mcp",
              headers: [{ name: "Authorization", value: "", sensitive: true, secret: headerRef }],
              oauth: {
                clientId: "cid",
                clientSecret: { value: "", sensitive: true, secret: oauthRef },
              },
            },
          },
        },
        projectSettingsOverrides: {
          [projectA]: {
            mcpServers: {
              [dbName]: {
                enabled: true,
                transport: {
                  type: "stdio",
                  command: "npx",
                  args: [],
                  env: [{ name: "MISSING", value: "", sensitive: true, secret: missingRef }],
                },
              },
            },
          },
        },
      });

      const resolved = yield* resolveMcpServerSecrets(resolver, settings);
      assert.strictEqual(batches.length, 1);
      assert.strictEqual(batches[0]?.length, 3);
      const http = resolved.mcpServers[linearName]?.transport;
      assert.equal(http?.type, "http");
      if (http?.type === "http") {
        assert.equal(http.headers[0]?.value, "Bearer resolved-header");
        assert.equal(http.oauth?.clientSecret?.value, "resolved-oauth");
      }
      const stdio = resolved.projectSettingsOverrides[projectA]?.mcpServers?.[dbName]?.transport;
      assert.equal(stdio?.type, "stdio");
      if (stdio?.type === "stdio") {
        assert.equal(stdio.env[0]?.value, "");
        assert.deepEqual(stdio.env[0]?.secret, missingRef);
      }

      // Runtime array overload resolves ResolvedMcpServer entries directly (used by mcpEnvironmentReferences).
      const resolvedServers = yield* resolveMcpServerSecrets(resolver, [
        {
          name: linearName,
          transport: {
            type: "http",
            url: "https://mcp.linear.app/mcp",
            headers: [{ name: "Authorization", value: "", sensitive: true, secret: headerRef }],
            oauth: {
              clientId: "cid",
              clientSecret: { value: "", sensitive: true, secret: oauthRef },
            },
          },
        },
      ]);
      const runtimeHttp = resolvedServers[0]?.transport;
      assert.equal(runtimeHttp?.type, "http");
      if (runtimeHttp?.type === "http") {
        assert.equal(runtimeHttp.headers[0]?.value, "Bearer resolved-header");
        assert.equal(runtimeHttp.oauth?.clientSecret?.value, "resolved-oauth");
      }
    }),
  );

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
