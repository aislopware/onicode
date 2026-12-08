import { expect, it } from "vite-plus/test";

import { secretsSettingsState } from "./SecretsSettings.logic";

it.each([
  ["has secret providers on", "connected", { secretProviders: true }, true, "ready"],
  ["has secret providers off", "connected", {}, true, "disabled"],
  ["is offline", "disconnected", { secretProviders: true }, true, "offline"],
  ["predates the setting", "connected", { secretProviders: true }, undefined, "outdated"],
  ["predates feature flags", "connected", undefined, undefined, "outdated"],
] as const)(
  "decides the Secrets page from the selected environment, which %s",
  (_, phase, featureFlags, secretProviderSettings, expected) => {
    expect(
      secretsSettingsState({
        connection: { phase },
        serverConfig: {
          ...(featureFlags === undefined ? {} : { featureFlags }),
          ...(secretProviderSettings === undefined ? {} : { secretProviderSettings }),
        },
      }),
    ).toBe(expected);
  },
);
