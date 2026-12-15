import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  cleanupLegacyBitwardenCliDir,
  isLegacySecretReference,
  sanitizeLegacyProfileSyncPayload,
  sanitizeLegacySettingsJson,
} from "./legacySecretMigration.ts";

describe("legacySecretMigration", () => {
  it("recognizes retired SecretReference objects accurately", () => {
    assert.isTrue(
      isLegacySecretReference({ provider: "personal", reference: "op://Vault/Item/k" }),
    );
    assert.isTrue(isLegacySecretReference({ provider: "bw", reference: "bw://uuid/password" }));
    assert.isFalse(isLegacySecretReference("sk-literal"));
    assert.isFalse(isLegacySecretReference(null));
    assert.isFalse(isLegacySecretReference({ provider: "personal" }));
    assert.isFalse(isLegacySecretReference({ provider: "personal", reference: "x", extra: true }));
  });

  it("strips secretProviders, deletes optional voice refs, and fails closed by disabling affected providers, MCP servers, and text generators", () => {
    const raw = {
      secretProviders: {
        personal: { kind: "one_password", label: "Personal" },
        work: { kind: "bitwarden", label: "Work" },
      },
      cloudSpeechCredentials: {
        openai: { provider: "personal", reference: "op://Private/OpenAI/key" },
        groq: "gsk-literal",
      },
      providerInstances: {
        claudeAgent: {
          driver: "claudeAgent",
          enabled: true,
          environment: [
            {
              name: "ANTHROPIC_API_KEY",
              value: { provider: "personal", reference: "op://Private/Anthropic/key" },
              sensitive: true,
            },
            { name: "ANTHROPIC_BASE_URL", value: "https://api.anthropic.com", sensitive: false },
          ],
        },
        antigravity: {
          driver: "antigravity",
          enabled: true,
          config: {
            authMethod: "gemini-api-key",
            apiKey: { provider: "work", reference: "bw://1111/password" },
          },
        },
        codex: {
          driver: "codex",
          enabled: true,
          environment: [{ name: "OPENAI_API_KEY", value: "sk-keep", sensitive: true }],
        },
      },
      mcpServers: {
        linear: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://mcp.linear.app/mcp",
            headers: [
              {
                name: "Authorization",
                value: "",
                sensitive: true,
                secret: { provider: "work", reference: "bw://1111/password" },
              },
            ],
            oauth: {
              clientId: "cid",
              clientSecret: {
                value: "",
                sensitive: true,
                secret: { provider: "work", reference: "bw://2222/password" },
              },
            },
          },
        },
        clean: {
          enabled: true,
          transport: { type: "stdio", command: "npx", args: [], env: [] },
        },
      },
      projectSettingsOverrides: {
        "proj-1": {
          mcpServers: {
            db: {
              enabled: true,
              transport: {
                type: "stdio",
                command: "npx",
                args: [],
                env: [
                  {
                    name: "DB_TOKEN",
                    value: "",
                    sensitive: true,
                    secret: { provider: "personal", reference: "op://Private/Db/token" },
                  },
                ],
              },
            },
          },
        },
      },
      textGenerators: {
        fast: {
          enabled: true,
          baseUrl: "https://api.openai.com/v1",
          apiKey: { provider: "personal", reference: "op://Private/OpenAI/key" },
        },
      },
      sourceControlHosts: {
        github: {
          tokens: {
            "github.com": { provider: "personal", reference: "op://Private/GitHub/token" },
            "ghe.local": "ghp_literal",
          },
        },
      },
    };

    const result = sanitizeLegacySettingsJson(raw);
    assert.isTrue(result.modified);
    assert.include(result.clearedPaths, "secretProviders");
    assert.include(result.clearedPaths, "cloudSpeechCredentials.openai");
    assert.sameMembers([...result.disabledProviders], ["claudeAgent", "antigravity"]);
    assert.sameMembers(
      [...result.disabledMcpServers],
      ["mcpServers.linear", "projectSettingsOverrides.proj-1.mcpServers.db"],
    );

    const sanitized = result.sanitized as Record<string, unknown>;
    assert.notProperty(sanitized, "secretProviders");
    assert.deepEqual(sanitized.cloudSpeechCredentials, { groq: "gsk-literal" });

    const instances = sanitized.providerInstances as Record<string, Record<string, unknown>>;
    assert.strictEqual(instances.claudeAgent?.enabled, false);
    assert.deepEqual(instances.claudeAgent?.environment, [
      { name: "ANTHROPIC_BASE_URL", value: "https://api.anthropic.com", sensitive: false },
    ]);
    assert.strictEqual(instances.antigravity?.enabled, false);
    assert.deepEqual(instances.antigravity?.config, {
      authMethod: "gemini-api-key",
      apiKey: "",
    });
    assert.strictEqual(instances.codex?.enabled, true);

    const mcpServers = sanitized.mcpServers as Record<string, Record<string, unknown>>;
    assert.strictEqual(mcpServers.linear?.enabled, false);
    assert.deepEqual(mcpServers.linear?.transport, {
      type: "http",
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "Authorization", value: "", sensitive: true }],
      oauth: {
        clientId: "cid",
        clientSecret: { value: "", sensitive: true },
      },
    });
    assert.strictEqual(mcpServers.clean?.enabled, true);

    const projMcp = (
      (sanitized.projectSettingsOverrides as Record<string, Record<string, unknown>>)["proj-1"]
        ?.mcpServers as Record<string, Record<string, unknown>>
    )?.db;
    assert.strictEqual(projMcp?.enabled, false);

    const textGen = (sanitized.textGenerators as Record<string, Record<string, unknown>>).fast;
    assert.strictEqual(textGen?.enabled, false);
    assert.strictEqual(textGen?.apiKey, "");

    const githubTokens = (sanitized.sourceControlHosts as Record<string, Record<string, unknown>>)
      .github?.tokens as Record<string, unknown>;
    assert.strictEqual(githubTokens?.["github.com"], "");
    assert.strictEqual(githubTokens?.["ghe.local"], "ghp_literal");
  });

  it("leaves clean settings untouched without cloning", () => {
    const clean = {
      cloudSpeechCredentials: { openai: "sk-123" },
      providerInstances: {
        codex: {
          driver: "codex",
          enabled: true,
          environment: [{ name: "FOO", value: "bar", sensitive: false }],
        },
      },
    };
    const result = sanitizeLegacySettingsJson(clean);
    assert.isFalse(result.modified);
    assert.strictEqual(result.sanitized, clean);
  });

  it("sanitizes historical Profile Sync payloads across namespaces", () => {
    const providerPayload = sanitizeLegacyProfileSyncPayload("provider-exec", {
      driver: "claudeAgent",
      enabled: true,
      environment: [
        {
          name: "ANTHROPIC_API_KEY",
          value: { provider: "op", reference: "op://Vault/Item/key" },
          sensitive: true,
        },
      ],
    }) as Record<string, unknown>;
    assert.strictEqual(providerPayload.enabled, false);
    assert.deepEqual(providerPayload.environment, []);

    const pluginPayload = sanitizeLegacyProfileSyncPayload("plugin", {
      id: "acme",
      secretReferences: { token: { provider: "op", reference: "op://x/y/z" } },
      userConfig: { url: "https://example.com" },
    }) as Record<string, unknown>;
    assert.notProperty(pluginPayload, "secretReferences");
    assert.deepEqual(pluginPayload.userConfig, { url: "https://example.com" });
  });

  it.effect(
    "cleanupLegacyBitwardenCliDir removes only <secretsDir>/bitwarden and keeps sibling secrets",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped();
        const secretsDir = path.join(tmp, "secrets");
        const bwDir = path.join(secretsDir, "bitwarden", "work");
        const siblingSecret = path.join(secretsDir, "voice-cloud-openai.enc");
        yield* fs.makeDirectory(bwDir, { recursive: true });
        yield* fs.writeFileString(path.join(bwDir, "data.json"), "{}");
        yield* fs.writeFileString(siblingSecret, "encrypted-secret");

        const removedFirst = yield* cleanupLegacyBitwardenCliDir(secretsDir);
        assert.isTrue(removedFirst);
        assert.isFalse(yield* fs.exists(path.join(secretsDir, "bitwarden")));
        assert.isTrue(yield* fs.exists(siblingSecret));
        assert.strictEqual(yield* fs.readFileString(siblingSecret), "encrypted-secret");

        const removedSecond = yield* cleanupLegacyBitwardenCliDir(secretsDir);
        assert.isFalse(removedSecond);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
