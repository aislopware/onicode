import * as Result from "effect/Result";
import { describe, expect, it } from "vite-plus/test";

import {
  isInsecureBitwardenTransportUrl,
  secretProviderFromDraft,
} from "./SecretProviderDialog.logic";

describe("secretProviderFromDraft", () => {
  it("adds a provider keyed by its name and reports every field that blocks it", () => {
    expect(
      secretProviderFromDraft({ name: "  1Password!  ", account: "my.1password.com" }, new Set(), {
        mode: "add",
      }),
    ).toEqual(
      Result.succeed({
        id: "1password",
        config: {
          kind: "one_password",
          label: "1Password!",
          config: { account: "my.1password.com" },
        },
      }),
    );

    const blocked = secretProviderFromDraft(
      { name: "1Password", account: "--help" },
      new Set(["1password"]),
      { mode: "add" },
    );
    expect(Result.isFailure(blocked) && Object.keys(blocked.failure).toSorted()).toEqual([
      "account",
      "name",
    ]);
  });
});

describe("isInsecureBitwardenTransportUrl", () => {
  it("allows HTTPS/WSS, strict loopback, verified Tailscale, and SSH tunnels", () => {
    expect(isInsecureBitwardenTransportUrl("https://oni.example.com")).toBe(false);
    expect(isInsecureBitwardenTransportUrl("wss://oni.example.com/ws")).toBe(false);
    expect(isInsecureBitwardenTransportUrl("http://localhost:3773")).toBe(false);
    expect(isInsecureBitwardenTransportUrl("http://127.0.0.1:3773")).toBe(false);
    expect(isInsecureBitwardenTransportUrl("http://127.1.2.3:3773")).toBe(false);
    expect(isInsecureBitwardenTransportUrl("http://[::1]:3773")).toBe(false);
    expect(isInsecureBitwardenTransportUrl("http://mac-mini.tail1234.ts.net:3773")).toBe(false);
    expect(isInsecureBitwardenTransportUrl("http://[fd7a:115c:a1e0::1]:3773")).toBe(false);
    expect(
      isInsecureBitwardenTransportUrl("http://100.64.0.5:3773", { isTailscaleRoute: true }),
    ).toBe(false);
    expect(isInsecureBitwardenTransportUrl(null, { isSshTunnel: true })).toBe(false);
  });

  it("blocks plaintext LAN, arbitrary *.localhost, unverified CGNAT, and unknown URLs", () => {
    expect(isInsecureBitwardenTransportUrl("http://192.168.1.50:3773")).toBe(true);
    expect(isInsecureBitwardenTransportUrl("http://10.0.0.5:3773")).toBe(true);
    expect(isInsecureBitwardenTransportUrl("http://172.16.0.10:3773")).toBe(true);
    expect(isInsecureBitwardenTransportUrl("http://100.64.0.5:3773")).toBe(true);
    expect(isInsecureBitwardenTransportUrl("http://evil.localhost:3773")).toBe(true);
    expect(isInsecureBitwardenTransportUrl("ws://198.51.100.10:3773/ws")).toBe(true);
    expect(isInsecureBitwardenTransportUrl(null)).toBe(true);
    expect(isInsecureBitwardenTransportUrl(undefined)).toBe(true);
    expect(isInsecureBitwardenTransportUrl("not-a-url")).toBe(true);
  });
});
