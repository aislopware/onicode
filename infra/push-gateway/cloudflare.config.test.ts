import { describe, expect, it } from "@effect/vitest";

import config from "./cloudflare.config.ts";

const ALLOWED_STATELESS_BINDING_TYPES = new Set(["secret", "text", "rate-limit"]);
const REQUIRED_RATE_LIMITS = [
  "RL_CHALLENGE",
  "RL_ATTEST",
  "RL_GRANTS",
  "RL_DELIVER_DEVICE",
  "RL_DELIVER_ENVIRONMENT",
] as const;

describe("push-gateway cloudflare.config", () => {
  it("disables workers.dev and preview URLs, requires stateless + rate-limit bindings, and omits UNATTESTED_APP_IDS in production", () => {
    const resolved =
      typeof config === "function" ? config({ isPreview: false, mode: "production" }) : config;
    const worker = resolved.worker as Record<string, unknown>;
    expect(worker.workersDev).toBe(false);
    expect(worker.previewUrls).toBe(false);
    expect(worker.exports).toBeUndefined();
    expect(worker.containers).toBeUndefined();

    const env = (worker.env ?? {}) as Record<
      string,
      { readonly type?: string; readonly value?: unknown }
    >;
    expect(env.PUSH_SEALING_KEYS?.type).toBe("secret");
    expect("UNATTESTED_APP_IDS" in env).toBe(false);
    if ("ANDROID_BOOT_POLICY" in env) {
      expect(env.ANDROID_BOOT_POLICY?.value).toBe("verified");
    }
    for (const rateLimit of REQUIRED_RATE_LIMITS) {
      expect(env[rateLimit]?.type, `missing rate limit binding ${rateLimit}`).toBe("rate-limit");
    }
    for (const [name, binding] of Object.entries(env)) {
      const bindingType = binding?.type ?? "";
      expect(
        ALLOWED_STATELESS_BINDING_TYPES.has(bindingType),
        `push-gateway must remain stateless (unexpected binding ${name}: ${bindingType})`,
      ).toBe(true);
    }
  });
});
