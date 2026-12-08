import { describe, expect, it } from "vite-plus/test";

import { webhookAddress } from "./webhookAddress.ts";

const endpoint = {
  path: "/hooks/abc",
  url: null,
  hasSecret: true,
};

describe("webhookAddress", () => {

  it("is not copyable and points at public webhooks when no base URL exists", () => {
    const result = webhookAddress(endpoint, null);
    expect(result.address).toBe("/hooks/abc");
    expect(result.copyable).toBe(false);
    expect(result.note).toContain("public webhooks");
  });

});
