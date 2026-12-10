import { describe, expect, it } from "@effect/vitest";

import config from "./cloudflare.config.ts";

const STORAGE_BINDING_TYPES = new Set([
  "kv_namespace",
  "d1",
  "r2_bucket",
  "durable_object_namespace",
  "hyperdrive",
  "queue",
]);

describe("push-gateway cloudflare.config", () => {
  it("disables workers.dev and preview URLs and stays stateless in production", () => {
    const resolved =
      typeof config === "function" ? config({ mode: "production", command: "deploy" }) : config;
    const worker = resolved.worker;
    expect(worker.workersDev).toBe(false);
    expect(worker.previewUrls).toBe(false);

    const env = (worker.env ?? {}) as Record<string, { readonly type?: string }>;
    for (const [name, binding] of Object.entries(env)) {
      expect(
        STORAGE_BINDING_TYPES.has(binding?.type ?? ""),
        `push-gateway must remain stateless (found storage binding ${name}: ${binding?.type})`,
      ).toBe(false);
    }
  });
});
