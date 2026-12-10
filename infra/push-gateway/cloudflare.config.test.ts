import { describe, expect, it } from "@effect/vitest";

import config from "./cloudflare.config.ts";

const ALLOWED_STATELESS_BINDING_TYPES = new Set(["secret", "text", "rate-limit"]);

describe("push-gateway cloudflare.config", () => {
  it("disables workers.dev and preview URLs and stays stateless in production", () => {
    const resolved =
      typeof config === "function" ? config({ mode: "production", command: "deploy" }) : config;
    const worker = resolved.worker;
    expect(worker.workersDev).toBe(false);
    expect(worker.previewUrls).toBe(false);

    const env = (worker.env ?? {}) as Record<string, { readonly type?: string }>;
    for (const [name, binding] of Object.entries(env)) {
      const bindingType = binding?.type ?? "";
      expect(
        ALLOWED_STATELESS_BINDING_TYPES.has(bindingType),
        `push-gateway must remain stateless (unexpected binding ${name}: ${bindingType})`,
      ).toBe(true);
    }
  });
});
