import type { VersionMismatchDetails } from "@onicode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  isStoreUpdateSnoozed,
  parseMinimumSupportedVersion,
  parseStoreBuildFeed,
  resolveMobileClientRequiredVersionMismatch,
  resolveStoreUpdateOffer,
  type StoreFeed,
} from "./store-update.logic";

const feed = (
  latest: StoreFeed["latest"],
  minimumSupportedVersion: string | null = null,
): StoreFeed => ({ latest, minimumSupportedVersion });

describe("resolveStoreUpdateOffer", () => {
  const running = { appVersion: "0.4.2", runtimeVersion: "old" };

  it.each([
    ["no store build", feed(null), { kind: "none" }],
    [
      "a newer store build on another runtime",
      feed({ version: "0.5.0", runtimeVersion: "new" }),
      { kind: "available", version: "0.5.0" },
    ],
    [
      "a newer version this binary gets over the air",
      feed({ version: "0.5.0", runtimeVersion: "old" }),
      { kind: "none" },
    ],
    [
      "a store build that is not newer",
      feed({ version: "0.4.2", runtimeVersion: "new" }),
      { kind: "none" },
    ],
    [
      "an unsupported version with a supported store build",
      feed({ version: "0.5.0", runtimeVersion: "new" }, "0.5.0"),
      { kind: "required", via: "store", version: "0.5.0" },
    ],
    [
      "an unsupported version whose binary is current",
      feed({ version: "0.5.0", runtimeVersion: "old" }, "0.5.0"),
      { kind: "required", via: "ota" },
    ],
    [
      "an unsupported version whose only store build is unsupported too",
      feed({ version: "0.4.5", runtimeVersion: "new" }, "0.5.0"),
      { kind: "available", version: "0.4.5" },
    ],
    [
      "a supported version",
      feed({ version: "0.5.0", runtimeVersion: "new" }, "0.4.0"),
      { kind: "available", version: "0.5.0" },
    ],
  ] as const)("offers the right update for %s", (_name, storeFeed, offer) => {
    expect(resolveStoreUpdateOffer({ ...running, feed: storeFeed })).toEqual(offer);
  });
});

describe("store update feeds", () => {
  it("reads the store build and ignores anything that is not one", () => {
    expect(
      parseStoreBuildFeed('{"version":"0.5.0","buildNumber":"500","runtimeVersion":"abc"}'),
    ).toEqual({ version: "0.5.0", runtimeVersion: "abc" });
    expect(parseStoreBuildFeed('{"version":"0.5.0","runtimeVersion":null}')).toEqual({
      version: "0.5.0",
      runtimeVersion: null,
    });
    for (const body of [null, "<html>", '{"version":"latest"}', "null"]) {
      expect(parseStoreBuildFeed(body)).toBeNull();
    }
  });

  it("reads the oldest supported version from the desktop feed", () => {
    const yml = 'version: 0.5.1\npath: Onicode.zip\nminimumSupportedVersion: "0.5.0"\n';
    expect(parseMinimumSupportedVersion(yml)).toBe("0.5.0");
    expect(parseMinimumSupportedVersion("version: 0.5.1\npath: Onicode.zip\n")).toBeNull();
    expect(parseMinimumSupportedVersion("minimumSupportedVersion: soon\n")).toBeNull();
    expect(parseMinimumSupportedVersion(null)).toBeNull();
  });

  it("snoozes one version until its time is up", () => {
    const snooze = { version: "0.5.0", until: 1_000 };
    expect(isStoreUpdateSnoozed(snooze, "0.5.0", 999)).toBe(true);
    expect(isStoreUpdateSnoozed(snooze, "0.5.0", 1_000)).toBe(false);
    expect(isStoreUpdateSnoozed(snooze, "0.5.1", 999)).toBe(false);
    expect(isStoreUpdateSnoozed(null, "0.5.0", 0)).toBe(false);
  });

  it("triggers server-enforced mobile force updates on minClientVersion or all-blocked environments", () => {
    const minMismatch: VersionMismatchDetails = {
      reason: "client_below_min_version",
      outdatedSide: "client",
      action: "update_client",
      serverVersion: "0.42.0",
      clientVersion: "0.39.0",
      minClientVersion: "0.40.0",
      guidance: "Update Onicode to 0.42.0 or later.",
    };
    const aheadMismatch: VersionMismatchDetails = {
      reason: "client_outdated",
      outdatedSide: "client",
      action: "update_client",
      serverVersion: "0.42.0",
      clientVersion: "0.41.0",
      minClientVersion: "0.42.0",
      guidance: "Update Onicode to 0.42.0.",
    };

    expect(
      resolveMobileClientRequiredVersionMismatch([
        { environmentLabel: "Home", isEnabled: true, connectionState: "connected" },
        {
          environmentLabel: "VPS",
          isEnabled: false,
          connectionState: "unsupported",
          versionMismatch: aheadMismatch,
        },
      ]),
    ).toBeNull();

    // Disabled environments never trigger a Force Update prompt.
    expect(
      resolveMobileClientRequiredVersionMismatch([
        { environmentLabel: "Home", isEnabled: true, connectionState: "connected" },
        {
          environmentLabel: "VPS",
          isEnabled: false,
          connectionState: "unsupported",
          versionMismatch: minMismatch,
        },
      ]),
    ).toBeNull();

    // Enabled minClientVersion mismatch reports `hasUsableEnvironment` so the dialog stays dismissible
    // when another enabled host still works.
    expect(
      resolveMobileClientRequiredVersionMismatch([
        { environmentLabel: "Home", isEnabled: true, connectionState: "connected" },
        {
          environmentLabel: "VPS",
          isEnabled: true,
          connectionState: "unsupported",
          versionMismatch: minMismatch,
        },
      ]),
    ).toEqual({ hostLabel: "VPS", mismatch: minMismatch, hasUsableEnvironment: true });

    // When every enabled host is blocked, `hasUsableEnvironment` is false (non-dismissible for minClientVersion).
    expect(
      resolveMobileClientRequiredVersionMismatch([
        {
          environmentLabel: "VPS",
          isEnabled: true,
          connectionState: "unsupported",
          versionMismatch: aheadMismatch,
        },
      ]),
    ).toEqual({ hostLabel: "VPS", mismatch: aheadMismatch, hasUsableEnvironment: false });
  });
});
