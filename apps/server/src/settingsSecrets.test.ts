import { assert, describe, it } from "@effect/vitest";
import {
  AntigravitySettings,
  CloudSpeechCredentials,
  DEFAULT_SERVER_SETTINGS,
  EasDeviceHostConfig,
  FarmDeviceHostConfig,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerSettings,
  TextGeneratorConfig,
  UsageLimitSourceConfig,
  secretSettingsFields,
} from "@onicode/contracts";
import { openCodeClient } from "@onicode/provider-opencode/client";

import {
  EAS_DEVICE_HOST_SECRET_FIELDS,
  FARM_DEVICE_HOST_SECRET_FIELDS,
  PROVIDER_SECRET_FIELDS,
  SECRET_REDACTED,
  TEXT_GENERATOR_SECRET_FIELDS,
  USAGE_LIMIT_SECRET_FIELDS,
  isProviderEnvDestinationVariable,
  mapSettingsSecrets,
  withoutRedirectedSecrets,
} from "./settingsSecrets.ts";
import { SOURCE_CONTROL_HOST_SECRET_FIELDS } from "./sourceControl/sourceControlHostSecrets.ts";

const claudeId = ProviderInstanceId.make("claudeAgent");
const cursorId = ProviderInstanceId.make("cursor");
const antigravityId = ProviderInstanceId.make("antigravity");

function settingsWith(partial: Partial<ServerSettings>): ServerSettings {
  return { ...DEFAULT_SERVER_SETTINGS, ...partial };
}

describe("settingsSecrets", () => {
  it("preserves settingsSecret annotations across every credential schema and redacts round-trips", () => {
    assert.sameMembers([...secretSettingsFields(AntigravitySettings)], ["apiKey"]);
    assert.sameMembers([...(PROVIDER_SECRET_FIELDS.get("antigravity") ?? [])], ["apiKey"]);
    assert.sameMembers(
      [...secretSettingsFields(openCodeClient.settingsSchema)],
      ["serverPassword"],
    );
    assert.sameMembers([...(PROVIDER_SECRET_FIELDS.get("opencode") ?? [])], ["serverPassword"]);
    assert.sameMembers([...USAGE_LIMIT_SECRET_FIELDS], ["managementKey"]);
    assert.sameMembers([...secretSettingsFields(UsageLimitSourceConfig)], ["managementKey"]);
    assert.sameMembers([...TEXT_GENERATOR_SECRET_FIELDS], ["apiKey"]);
    assert.sameMembers([...secretSettingsFields(TextGeneratorConfig)], ["apiKey"]);
    assert.sameMembers(
      [...secretSettingsFields(CloudSpeechCredentials)],
      ["openai", "xai", "openrouter", "elevenlabs"],
    );
    assert.sameMembers([...EAS_DEVICE_HOST_SECRET_FIELDS], ["accessToken"]);
    assert.sameMembers([...secretSettingsFields(EasDeviceHostConfig)], ["accessToken"]);
    assert.sameMembers([...FARM_DEVICE_HOST_SECRET_FIELDS], ["token"]);
    assert.sameMembers([...secretSettingsFields(FarmDeviceHostConfig)], ["token"]);
    assert.isAbove((SOURCE_CONTROL_HOST_SECRET_FIELDS.get("github") ?? []).length, 0);

    const saved = settingsWith({
      cloudSpeechCredentials: {
        ...DEFAULT_SERVER_SETTINGS.cloudSpeechCredentials,
        openai: "sk-voice-secret",
      },
      providerInstances: {
        [antigravityId]: {
          driver: ProviderDriverKind.make("antigravity"),
          config: { authMethod: "gemini-api-key", apiKey: "sk-gemini-secret" },
          environment: [
            { name: "CUSTOM_TOKEN", value: "tok-secret", sensitive: true },
            { name: "PUBLIC_FLAG", value: "1", sensitive: false },
          ],
        },
      },
      sourceControlHosts: {
        github: {
          tokens: { "github.com": "ghp_secret" },
        },
      },
    });

    const stored = new Map<string, string>();
    const redacted = mapSettingsSecrets(saved, (secret) => {
      if (!secret.sensitive) return { value: secret.value, redacted: false };
      if (secret.value.length > 0 && !secret.redacted) {
        stored.set(secret.secretName, secret.value);
        return { value: "", redacted: true };
      }
      return { value: "", redacted: false };
    });

    assert.strictEqual(redacted.cloudSpeechCredentials.openai, SECRET_REDACTED);
    assert.strictEqual(
      (redacted.providerInstances[antigravityId]?.config as { apiKey?: string })?.apiKey,
      SECRET_REDACTED,
    );
    assert.deepEqual(redacted.providerInstances[antigravityId]?.environment, [
      { name: "CUSTOM_TOKEN", value: "", sensitive: true, valueRedacted: true },
      { name: "PUBLIC_FLAG", value: "1", sensitive: false },
    ]);
    assert.strictEqual(
      (redacted.sourceControlHosts.github as { tokens?: Record<string, string> } | undefined)
        ?.tokens?.["github.com"],
      SECRET_REDACTED,
    );
    assert.notInclude(JSON.stringify(redacted), "sk-voice-secret");
    assert.notInclude(JSON.stringify(redacted), "sk-gemini-secret");
    assert.notInclude(JSON.stringify(redacted), "tok-secret");
    assert.notInclude(JSON.stringify(redacted), "ghp_secret");

    const materialized = mapSettingsSecrets(redacted, (secret) =>
      secret.redacted
        ? { value: stored.get(secret.secretName) ?? "", redacted: false }
        : { value: secret.value, redacted: false },
    );
    assert.strictEqual(materialized.cloudSpeechCredentials.openai, "sk-voice-secret");
    assert.strictEqual(
      (materialized.providerInstances[antigravityId]?.config as { apiKey?: string })?.apiKey,
      "sk-gemini-secret",
    );
    assert.deepEqual(materialized.providerInstances[antigravityId]?.environment, [
      { name: "CUSTOM_TOKEN", value: "tok-secret", sensitive: true },
      { name: "PUBLIC_FLAG", value: "1", sensitive: false },
    ]);
    assert.strictEqual(
      (materialized.sourceControlHosts.github as { tokens?: Record<string, string> } | undefined)
        ?.tokens?.["github.com"],
      "ghp_secret",
    );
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

    const current = settingsWith({
      providerInstances: {
        [claudeId]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          environment: [
            { name: "ANTHROPIC_BASE_URL", value: "https://api.anthropic.com", sensitive: false },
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
    assert.strictEqual(sameUrl.providerInstances[claudeId]?.environment?.[1]?.valueRedacted, true);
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

    // Newly entered literal secrets stay alongside a new URL.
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
              { name: "LOCAL_SECRET", value: "sk-brand-new", sensitive: true },
            ],
          },
        },
      }),
    );
    assert.strictEqual(
      intentional.providerInstances[claudeId]?.environment?.[1]?.value,
      "sk-brand-new",
    );
  });
});
