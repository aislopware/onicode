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

  it("strips secretProviders, clears voice refs, drops retired device hosts, and fails closed across all credential groups", () => {
    const raw = {
      secretProviders: {
        personal: { kind: "one_password", label: "Personal" },
        work: { kind: "bitwarden", label: "Work" },
      },
      cloudSpeechCredentials: {
        openai: { provider: "personal", reference: "op://Private/OpenAI/key" },
        groq: "gsk-literal",
      },
      providers: {
        antigravity: {
          enabled: true,
          apiKey: { provider: "work", reference: "bw://legacy-ag/password" },
        },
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
          config: {
            // Non-secret object that happens to have provider/reference keys must NOT be falsely blanked.
            customMetadata: { provider: "acme", reference: "doc-1" },
          },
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
          providerInstances: {
            claudeAgent: { enabled: true },
            codex: { enabled: true },
          },
          mcpServers: {
            linear: { enabled: true },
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
      usageLimitSources: {
        corpProxy: {
          kind: "http",
          enabled: true,
          url: "https://usage.example.test",
          managementKey: { provider: "work", reference: "bw://usage/password" },
        },
      },
      sourceControlHosts: {
        github: {
          tokens: {
            "github.com": { provider: "personal", reference: "op://Private/GitHub/token" },
            "ghe.local": "ghp_literal",
          },
        },
        bitbucket: {
          accessToken: { provider: "personal", reference: "op://Private/Bitbucket/token" },
        },
        gitcafe: {
          token: { provider: "work", reference: "bw://gitcafe/password" },
        },
      },
      github: {
        tokens: {
          "github.com": { provider: "personal", reference: "op://Legacy/GitHub/token" },
        },
      },
      bitbucket: {
        apiToken: { provider: "personal", reference: "op://Legacy/Bitbucket/apiToken" },
      },
      easDeviceHosts: [
        {
          kind: "eas",
          id: "retired-eas",
          label: "Retired EAS",
          accessToken: { provider: "personal", reference: "op://Expo/token" },
        },
        {
          kind: "eas",
          id: "literal-eas",
          label: "Literal EAS",
          accessToken: "expo-literal",
        },
      ],
      farmDeviceHosts: [
        {
          kind: "farm",
          id: "retired-farm",
          label: "Retired Farm",
          hubUrl: "https://farm.example.test",
          token: { provider: "work", reference: "bw://farm/password" },
        },
      ],
    };

    const result = sanitizeLegacySettingsJson(raw);
    assert.isTrue(result.modified);
    assert.include(result.clearedPaths, "secretProviders");
    assert.include(result.clearedPaths, "cloudSpeechCredentials.openai");
    assert.sameMembers(
      [...result.disabledProviders],
      ["claudeAgent", "antigravity", "antigravity"],
    );
    assert.sameMembers(
      [...result.disabledMcpServers],
      [
        "mcpServers.linear",
        "projectSettingsOverrides.proj-1.mcpServers.linear",
        "projectSettingsOverrides.proj-1.mcpServers.db",
      ],
    );
    assert.sameMembers([...result.disabledTextGenerators], ["fast"]);
    assert.sameMembers([...result.disabledUsageLimitSources], ["corpProxy"]);
    assert.sameMembers(
      [...result.droppedDeviceHosts],
      ["easDeviceHosts.retired-eas", "farmDeviceHosts.retired-farm"],
    );
    assert.includeMembers(
      [...result.retiredSourceControlHosts],
      ["github:github.com", "bitbucket", "gitcafe"],
    );

    const sanitized = result.sanitized as Record<string, unknown>;
    assert.notProperty(sanitized, "secretProviders");
    assert.deepEqual(sanitized.cloudSpeechCredentials, { openai: "", groq: "gsk-literal" });

    const legacyProviders = sanitized.providers as Record<string, Record<string, unknown>>;
    assert.strictEqual(legacyProviders.antigravity?.enabled, false);
    assert.strictEqual(legacyProviders.antigravity?.apiKey, "");

    const instances = sanitized.providerInstances as Record<string, Record<string, unknown>>;
    assert.strictEqual(instances.claudeAgent?.enabled, false);
    assert.deepEqual(instances.claudeAgent?.environment, [
      { name: "ANTHROPIC_BASE_URL", value: "https://api.anthropic.com", sensitive: false },
    ]);
    assert.deepEqual(instances.claudeAgent?.config, {
      customMetadata: { provider: "acme", reference: "doc-1" },
    });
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

    const projOverride = (
      sanitized.projectSettingsOverrides as Record<string, Record<string, unknown>>
    )["proj-1"];
    const projProviders = projOverride?.providerInstances as Record<
      string,
      Record<string, unknown>
    >;
    assert.strictEqual(projProviders?.claudeAgent?.enabled, false);
    assert.strictEqual(projProviders?.codex?.enabled, true);
    const projMcpMap = projOverride?.mcpServers as Record<string, Record<string, unknown>>;
    assert.strictEqual(projMcpMap?.linear?.enabled, false);
    assert.strictEqual(projMcpMap?.db?.enabled, false);

    const textGen = (sanitized.textGenerators as Record<string, Record<string, unknown>>).fast;
    assert.strictEqual(textGen?.enabled, false);
    assert.strictEqual(textGen?.apiKey, "");

    const usageSource = (sanitized.usageLimitSources as Record<string, Record<string, unknown>>)
      .corpProxy;
    assert.strictEqual(usageSource?.enabled, false);
    assert.strictEqual(usageSource?.managementKey, "");

    const scHosts = sanitized.sourceControlHosts as Record<string, Record<string, unknown>>;
    assert.deepEqual(scHosts.github?.tokens, { "ghe.local": "ghp_literal" });
    assert.deepEqual(scHosts.github?.hosts, { "github.com": { enabled: false } });
    assert.strictEqual(scHosts.bitbucket?.accessToken, "");
    assert.strictEqual(scHosts.bitbucket?.credentialRetired, true);
    assert.strictEqual(scHosts.gitcafe?.token, "");
    assert.strictEqual(scHosts.gitcafe?.credentialRetired, true);

    const legacyBitbucket = sanitized.bitbucket as Record<string, unknown>;
    assert.strictEqual(legacyBitbucket.apiToken, "");
    assert.strictEqual(legacyBitbucket.credentialRetired, true);

    assert.deepEqual(sanitized.easDeviceHosts, [
      { kind: "eas", id: "literal-eas", label: "Literal EAS", accessToken: "expo-literal" },
    ]);
    assert.deepEqual(sanitized.farmDeviceHosts, []);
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

  it("sanitizes historical Profile Sync payloads across namespaces and reports hadLegacyRef", () => {
    const providerRes = sanitizeLegacyProfileSyncPayload("provider-exec", {
      driver: "claudeAgent",
      enabled: true,
      environment: [
        {
          name: "ANTHROPIC_API_KEY",
          value: { provider: "op", reference: "op://Vault/Item/key" },
          sensitive: true,
        },
      ],
    });
    assert.isTrue(providerRes.hadLegacyRef);
    const providerPayload = providerRes.value as Record<string, unknown>;
    assert.strictEqual(providerPayload.enabled, false);
    assert.deepEqual(providerPayload.environment, []);

    const pluginRes = sanitizeLegacyProfileSyncPayload("plugin", {
      id: "acme",
      secretReferences: { token: { provider: "op", reference: "op://x/y/z" } },
      userConfig: { url: "https://example.com" },
    });
    assert.isTrue(pluginRes.hadLegacyRef);
    const pluginPayload = pluginRes.value as Record<string, unknown>;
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
