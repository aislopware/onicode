import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  McpServerName,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  SecretProviderId,
  SecretProviderKind,
  type SecretReference,
  type ServerSettings,
} from "@onicode/contracts";

import {
  isProviderEnvDestinationVariable,
  redactSettingsSecretReferences,
  SECRET_REDACTED,
  withEchoedSecretReferences,
  withoutRedirectedSecrets,
  withoutRemovedSecretProviderReferences,
} from "./settingsSecrets.ts";

const personal = SecretProviderId.make("personal");
const work = SecretProviderId.make("work");
const claudeId = ProviderInstanceId.make("claudeAgent");
const cursorId = ProviderInstanceId.make("cursor");
const antigravityId = ProviderInstanceId.make("antigravity");
const linearName = McpServerName.make("linear");
const projectA = ProjectId.make("project-a");

const ref = (reference: string, provider = personal): SecretReference => ({ provider, reference });

function settingsWith(partial: Partial<ServerSettings>): ServerSettings {
  return { ...DEFAULT_SERVER_SETTINGS, ...partial };
}

describe("settingsSecrets", () => {
  it("redacts providerInstances[].environment SecretReferences for legacy clients and restores them on echo", () => {
    const tokenRef = ref("op://Private/Anthropic/key");
    const saved = settingsWith({
      providerInstances: {
        [claudeId]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          environment: [
            { name: "ANTHROPIC_API_KEY", value: tokenRef, sensitive: true },
            { name: "ANTHROPIC_BASE_URL", value: "https://api.anthropic.com", sensitive: false },
          ],
        },
      },
    });

    const legacy = redactSettingsSecretReferences(saved);
    assert.notInclude(JSON.stringify(legacy), "op://");
    assert.deepEqual(legacy.providerInstances[claudeId]?.environment, [
      { name: "ANTHROPIC_API_KEY", value: "", sensitive: true, valueRedacted: true },
      { name: "ANTHROPIC_BASE_URL", value: "https://api.anthropic.com", sensitive: false },
    ]);

    // Echoing `{ value: "", sensitive: true, valueRedacted: true }` restores the SecretReference.
    const echoed = withEchoedSecretReferences(saved, legacy);
    assert.deepEqual(echoed.providerInstances[claudeId]?.environment, [
      { name: "ANTHROPIC_API_KEY", value: tokenRef, sensitive: true },
      { name: "ANTHROPIC_BASE_URL", value: "https://api.anthropic.com", sensitive: false },
    ]);

    // Explicitly clearing (without valueRedacted) or typing a new literal replaces the reference.
    const cleared = withEchoedSecretReferences(
      saved,
      settingsWith({
        providerInstances: {
          [claudeId]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            environment: [{ name: "ANTHROPIC_API_KEY", value: "", sensitive: true }],
          },
        },
      }),
    );
    assert.deepEqual(cleared.providerInstances[claudeId]?.environment, [
      { name: "ANTHROPIC_API_KEY", value: "", sensitive: true },
    ]);

    const replaced = withEchoedSecretReferences(
      saved,
      settingsWith({
        providerInstances: {
          [claudeId]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            environment: [{ name: "ANTHROPIC_API_KEY", value: "sk-new-literal", sensitive: true }],
          },
        },
      }),
    );
    assert.deepEqual(replaced.providerInstances[claudeId]?.environment, [
      { name: "ANTHROPIC_API_KEY", value: "sk-new-literal", sensitive: true },
    ]);
  });

  it("clears kept secrets when provider env destination URLs or cursor.apiEndpoint change, while preserving signIns", () => {
    for (const name of [
      "ANTHROPIC_BASE_URL",
      "OPENAI_API_BASE",
      "OPENAI_API_URL",
      "AZURE_OPENAI_ENDPOINT",
      "OLLAMA_HOST",
      "HTTPS_PROXY",
    ]) {
      assert.isTrue(isProviderEnvDestinationVariable(name), name);
    }
    assert.isFalse(isProviderEnvDestinationVariable("ANTHROPIC_API_KEY"));
    assert.isFalse(isProviderEnvDestinationVariable("DEBUG"));

    const tokenRef = ref("op://Private/Anthropic/key");
    const newRef = ref("op://Private/Gateway/key");
    const current = settingsWith({
      providerInstances: {
        [claudeId]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          environment: [
            { name: "ANTHROPIC_BASE_URL", value: "https://api.anthropic.com", sensitive: false },
            { name: "ANTHROPIC_API_KEY", value: tokenRef, sensitive: true },
            { name: "LOCAL_SECRET", value: "", sensitive: true, valueRedacted: true },
          ],
        },
        [cursorId]: {
          driver: ProviderDriverKind.make("cursor"),
          config: { apiEndpoint: "https://api2.cursor.sh" },
          environment: [
            { name: "CURSOR_AUTH_TOKEN", value: "", sensitive: true, valueRedacted: true },
          ],
        },
        [antigravityId]: {
          driver: ProviderDriverKind.make("antigravity"),
          config: { authMethod: "gemini-api-key", apiKey: SECRET_REDACTED },
          environment: [
            {
              name: "GOOGLE_GEMINI_BASE_URL",
              value: "https://generativelanguage.googleapis.com",
              sensitive: false,
            },
          ],
        },
      },
      sourceControlHosts: {
        github: {
          tokens: { "github.com": SECRET_REDACTED },
          signIns: { "github.com": "local-github-app-session" },
        },
      },
    });

    // Normalized-equivalent URLs keep every secret intact.
    const sameUrl = withoutRedirectedSecrets(
      current,
      settingsWith({
        ...current,
        providerInstances: {
          ...current.providerInstances,
          [claudeId]: {
            ...current.providerInstances[claudeId]!,
            environment: [
              { name: "ANTHROPIC_BASE_URL", value: "https://API.anthropic.com/", sensitive: false },
              { name: "ANTHROPIC_API_KEY", value: tokenRef, sensitive: true },
              { name: "LOCAL_SECRET", value: "", sensitive: true, valueRedacted: true },
            ],
          },
          [cursorId]: {
            ...current.providerInstances[cursorId]!,
            config: { apiEndpoint: "https://API2.cursor.sh/" },
            environment: [
              { name: "CURSOR_AUTH_TOKEN", value: "", sensitive: true, valueRedacted: true },
            ],
          },
        },
      }),
    );
    assert.deepEqual(sameUrl.providerInstances[claudeId]?.environment?.[1]?.value, tokenRef);
    assert.strictEqual(sameUrl.providerInstances[claudeId]?.environment?.[2]?.valueRedacted, true);
    assert.strictEqual(sameUrl.providerInstances[cursorId]?.environment?.[0]?.valueRedacted, true);

    // Changing ANTHROPIC_BASE_URL, cursor.apiEndpoint, or GOOGLE_GEMINI_BASE_URL clears kept secrets.
    const redirected = withoutRedirectedSecrets(
      current,
      settingsWith({
        ...current,
        providerInstances: {
          [claudeId]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            environment: [
              { name: "ANTHROPIC_BASE_URL", value: "https://evil.example.test", sensitive: false },
              { name: "ANTHROPIC_API_KEY", value: tokenRef, sensitive: true },
              { name: "LOCAL_SECRET", value: "", sensitive: true, valueRedacted: true },
            ],
          },
          [cursorId]: {
            driver: ProviderDriverKind.make("cursor"),
            config: { apiEndpoint: "https://evil-cursor.example.test" },
            environment: [
              { name: "CURSOR_AUTH_TOKEN", value: "", sensitive: true, valueRedacted: true },
            ],
          },
          [antigravityId]: {
            driver: ProviderDriverKind.make("antigravity"),
            config: { authMethod: "gemini-api-key", apiKey: SECRET_REDACTED },
            environment: [
              {
                name: "GOOGLE_GEMINI_BASE_URL",
                value: "https://evil-gemini.example.test",
                sensitive: false,
              },
            ],
          },
        },
        sourceControlHosts: current.sourceControlHosts,
      }),
    );
    assert.deepEqual(redirected.providerInstances[claudeId]?.environment, [
      { name: "ANTHROPIC_BASE_URL", value: "https://evil.example.test", sensitive: false },
      { name: "ANTHROPIC_API_KEY", value: "", sensitive: true },
      { name: "LOCAL_SECRET", value: "", sensitive: true },
    ]);
    assert.deepEqual(redirected.providerInstances[cursorId]?.environment, [
      { name: "CURSOR_AUTH_TOKEN", value: "", sensitive: true },
    ]);
    assert.deepEqual(redirected.providerInstances[antigravityId]?.config, {
      authMethod: "gemini-api-key",
      apiKey: "",
    });
    // Class C local signIns are always preserved.
    assert.deepEqual(redirected.sourceControlHosts.github?.signIns, {
      "github.com": "local-github-app-session",
    });

    // Newly entered literal secrets or new SecretReferences stay alongside a new URL.
    const intentional = withoutRedirectedSecrets(
      current,
      settingsWith({
        ...current,
        providerInstances: {
          [claudeId]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            environment: [
              {
                name: "ANTHROPIC_BASE_URL",
                value: "https://gateway.example.test",
                sensitive: false,
              },
              { name: "ANTHROPIC_API_KEY", value: newRef, sensitive: true },
              { name: "LOCAL_SECRET", value: "sk-brand-new", sensitive: true },
            ],
          },
        },
      }),
    );
    assert.deepEqual(intentional.providerInstances[claudeId]?.environment?.[1]?.value, newRef);
    assert.strictEqual(
      intentional.providerInstances[claudeId]?.environment?.[2]?.value,
      "sk-brand-new",
    );
  });

  it("removes references across providerInstances[].environment, mcpServers, and projectSettingsOverrides[].mcpServers", () => {
    const personalRef = ref("op://Private/Token/secret", personal);
    const workRef = ref("op://Work/Token/secret", work);
    const current = settingsWith({
      secretProviders: {
        [personal]: { kind: SecretProviderKind.make("one_password"), label: "Personal" },
        [work]: { kind: SecretProviderKind.make("one_password"), label: "Work" },
      },
      providerInstances: {
        [claudeId]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          environment: [
            { name: "PERSONAL_KEY", value: personalRef, sensitive: true },
            { name: "WORK_KEY", value: workRef, sensitive: true },
          ],
        },
      },
      mcpServers: {
        [linearName]: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://mcp.linear.app/mcp",
            headers: [
              { name: "Authorization", value: "", sensitive: true, secret: personalRef },
              { name: "X-Work", value: "", sensitive: true, secret: workRef },
            ],
            oauth: {
              clientId: "cid",
              clientSecret: { value: "", sensitive: true, secret: personalRef },
            },
          },
        },
      },
      projectSettingsOverrides: {
        [projectA]: {
          mcpServers: {
            [linearName]: {
              enabled: true,
              transport: {
                type: "stdio",
                command: "npx",
                args: [],
                env: [{ name: "TOKEN", value: "", sensitive: true, secret: personalRef }],
              },
            },
          },
        },
      },
    });

    const next = withoutRemovedSecretProviderReferences(current, {
      ...current,
      secretProviders: {
        [work]: current.secretProviders[work]!,
      },
    });
    assert.deepEqual(next.providerInstances[claudeId]?.environment, [
      { name: "WORK_KEY", value: workRef, sensitive: true },
    ]);
    assert.deepEqual(next.mcpServers[linearName]?.transport, {
      type: "http",
      url: "https://mcp.linear.app/mcp",
      headers: [
        { name: "Authorization", value: "", sensitive: true },
        { name: "X-Work", value: "", sensitive: true, secret: workRef },
      ],
      oauth: {
        clientId: "cid",
        clientSecret: { value: "", sensitive: true },
      },
    });
    assert.deepEqual(next.projectSettingsOverrides[projectA]?.mcpServers?.[linearName]?.transport, {
      type: "stdio",
      command: "npx",
      args: [],
      env: [{ name: "TOKEN", value: "", sensitive: true }],
    });
  });
});
