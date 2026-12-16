import { describe, expect, it } from "@effect/vitest";

import {
  classifyVaultItemTier,
  deriveAllowedHosts,
  formatRemainingLeaseTtl,
  formatWysiwysGrantView,
  validateSecretEnvName,
} from "./zeroExposure.ts";

describe("bitwarden zero-exposure helpers", () => {
  it("rejects dangerous environment variable names and allows normal secret names", () => {
    expect(validateSecretEnvName("CF_USER_API_KEY")).toBe(true);
    expect(validateSecretEnvName("GITLAB_TOKEN")).toBe(true);
    expect(validateSecretEnvName("NODE_OPTIONS")).toBe(false);
    expect(validateSecretEnvName("DYLD_INSERT_LIBRARIES")).toBe(false);
    expect(validateSecretEnvName("GIT_SSH_COMMAND")).toBe(false);
    expect(validateSecretEnvName("SSL_CERT_FILE")).toBe(false);
    expect(validateSecretEnvName("HTTPS_PROXY")).toBe(false);
    expect(validateSecretEnvName("123_INVALID")).toBe(false);
  });

  it("derives allowed hosts from uris, oni:hosts, sibling URL fields, and prefix fallback", () => {
    expect(
      deriveAllowedHosts({
        name: "env: Cloudflare",
        fields: [
          { name: "CF_USER_API_EMAIL", value: "dev@example.com", secret: false },
          { name: "CF_USER_API_KEY", secret: true },
        ],
      }),
    ).toEqual(["api.cloudflare.com"]);

    expect(
      deriveAllowedHosts({
        name: "env: GitLab",
        fields: [
          { name: "GITLAB_URL", value: "https://gitlab.example.org/api/v4", secret: false },
          { name: "oni:hosts", value: "registry.example.org, gitlab.example.org", secret: false },
          { name: "GITLAB_TOKEN", secret: true },
        ],
      }),
    ).toEqual(["gitlab.example.org", "registry.example.org"]);
  });

  it("classifies prod and Recovery & keys items as Tier A", () => {
    expect(
      classifyVaultItemTier({
        name: "env: New Relic (prod)",
        folderName: "Dev env",
        fields: [],
      }),
    ).toBe("tier_a");

    expect(
      classifyVaultItemTier({
        name: "Apple Signing Key",
        folderName: "Recovery & keys",
        fields: [],
      }),
    ).toBe("tier_a");

    expect(
      classifyVaultItemTier({
        name: "env: Cloudflare",
        folderName: "Dev env",
        fields: [{ name: "CF_USER_API_KEY", secret: true }],
      }),
    ).toBe("tier_b");
  });

  it("formats WYSIWYS grant view and remaining TTL cleanly", () => {
    const view = formatWysiwysGrantView({
      exposure: "sealed",
      lifetime: "thread",
      targetHosts: ["api.cloudflare.com"],
      agentReason: "Purge cache for staging zone",
    });
    expect(view.exposureTone).toBe("safe");
    expect(view.hostsLine).toBe("api.cloudflare.com");
    expect(view.unverifiedAgentNote).toBe("Purge cache for staging zone");

    expect(formatRemainingLeaseTtl(1_000 + 27 * 60, 1_000 * 1000)).toBe("27m");
    expect(formatRemainingLeaseTtl(1_000 + 135 * 60, 1_000 * 1000)).toBe("2h 15m");
    expect(formatRemainingLeaseTtl(1_000 - 1, 1_000 * 1000)).toBe("Expired");
  });
});
