import { describe, expect, it } from "vite-plus/test";

import { isSecureBrokerSyncTransport } from "./brokerTransport.ts";

describe("isSecureBrokerSyncTransport", () => {
  it("allows loopback, TLS, and verified Tailscale transports", () => {
    expect(
      isSecureBrokerSyncTransport({ isLoopback: true, isTls: false, isTailscale: false }),
    ).toBe(true);
    expect(
      isSecureBrokerSyncTransport({ isLoopback: false, isTls: true, isTailscale: false }),
    ).toBe(true);
    expect(
      isSecureBrokerSyncTransport({ isLoopback: false, isTls: false, isTailscale: true }),
    ).toBe(true);
  });

  it("refuses plaintext non-loopback LAN connections", () => {
    expect(
      isSecureBrokerSyncTransport({ isLoopback: false, isTls: false, isTailscale: false }),
    ).toBe(false);
  });
});
