// oxlint-disable-next-line effecttsgo/node-builtin-import -- Reads committed plist fixture in standalone unit test.
import * as NodeFS from "node:fs";

import { describe, expect, it } from "vite-plus/test";

import {
  BROKER_MINIMAL_ENTITLEMENTS_PATH,
  createIsolatedOptionsForFile,
  isIsolatedSecretHelperPath,
} from "./sign-macos.ts";

describe("sign-macos isolated helper entitlements", () => {
  it("commits an empty Hardened Runtime entitlements plist with zero JIT or library-validation relaxations", () => {
    const content = NodeFS.readFileSync(BROKER_MINIMAL_ENTITLEMENTS_PATH, "utf8");
    expect(content).toContain("<dict/>");
    expect(content).not.toContain("com.apple.security.cs.allow-jit");
    expect(content).not.toContain("com.apple.security.cs.allow-unsigned-executable-memory");
    expect(content).not.toContain("com.apple.security.cs.disable-library-validation");
  });

  it("classifies broker, shim, and Onicode Approver.app paths as isolated helpers", () => {
    expect(
      isIsolatedSecretHelperPath(
        "/Applications/Onicode.app/Contents/Resources/secret-broker/onicode-broker",
      ),
    ).toBe(true);
    expect(
      isIsolatedSecretHelperPath(
        "/Applications/Onicode.app/Contents/Resources/secret-broker/oni-secret",
      ),
    ).toBe(true);
    expect(
      isIsolatedSecretHelperPath(
        "/Applications/Onicode.app/Contents/Resources/approver/Onicode Approver.app",
      ),
    ).toBe(true);
    expect(
      isIsolatedSecretHelperPath(
        "/Applications/Onicode.app/Contents/Resources/approver/Onicode Approver.app/Contents/MacOS/Onicode Approver",
      ),
    ).toBe(true);

    expect(isIsolatedSecretHelperPath("/Applications/Onicode.app")).toBe(false);
    expect(isIsolatedSecretHelperPath("/Applications/Onicode.app/Contents/MacOS/onicode")).toBe(
      false,
    );
    expect(
      isIsolatedSecretHelperPath(
        "/Applications/Onicode.app/Contents/Resources/resource-monitor/oni-resource-monitor",
      ),
    ).toBe(false);
  });

  it("overrides electron-builder entitlements for secret helpers while preserving base signing options and main app entitlements", () => {
    const baseEntitlements = "/tmp/entitlements.mac.plist";
    const optionsForFile = createIsolatedOptionsForFile(
      () => ({
        hardenedRuntime: true,
        entitlements: baseEntitlements,
        requirements: "=designated => identifier dev.aislopware.onicode",
        timestamp: "http://timestamp.apple.com/ts01",
      }),
      BROKER_MINIMAL_ENTITLEMENTS_PATH,
    );

    const brokerOpts = optionsForFile(
      "/tmp/Onicode.app/Contents/Resources/secret-broker/onicode-broker",
      { platform: "darwin" },
    );
    expect(brokerOpts).toEqual({
      hardenedRuntime: true,
      entitlements: BROKER_MINIMAL_ENTITLEMENTS_PATH,
      requirements: "=designated => identifier dev.aislopware.onicode",
      timestamp: "http://timestamp.apple.com/ts01",
    });

    const approverOpts = optionsForFile(
      "/tmp/Onicode.app/Contents/Resources/approver/Onicode Approver.app/Contents/MacOS/Onicode Approver",
      { platform: "darwin" },
    );
    expect(approverOpts).toEqual({
      hardenedRuntime: true,
      entitlements: BROKER_MINIMAL_ENTITLEMENTS_PATH,
      requirements: "=designated => identifier dev.aislopware.onicode",
      timestamp: "http://timestamp.apple.com/ts01",
    });

    const mainOpts = optionsForFile("/tmp/Onicode.app", { platform: "darwin" });
    expect(mainOpts).toEqual({
      hardenedRuntime: true,
      entitlements: baseEntitlements,
      requirements: "=designated => identifier dev.aislopware.onicode",
      timestamp: "http://timestamp.apple.com/ts01",
    });
  });
});
