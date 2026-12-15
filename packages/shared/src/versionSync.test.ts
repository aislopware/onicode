import { describe, expect, it } from "vite-plus/test";

import {
  evaluatePeerVersionCompatibility,
  evaluateVersionCompatibility,
  isDevVersion,
  normalizeStrictSemver,
  parseMinimumSupportedVersion,
  resolveEffectiveMinClientVersion,
} from "./versionSync.ts";

describe("versionSync", () => {
  it("normalizes strict semver versions and rejects shorthand or invalid values", () => {
    expect(normalizeStrictSemver("0.40.0")).toBe("0.40.0");
    expect(normalizeStrictSemver("v0.40.0")).toBe("0.40.0");
    expect(normalizeStrictSemver(" 1.2.3-beta.1+build.4 ")).toBe("1.2.3-beta.1+build.4");
    expect(normalizeStrictSemver("0.40")).toBeNull();
    expect(normalizeStrictSemver("1")).toBeNull();
    expect(normalizeStrictSemver("soon")).toBeNull();
    expect(normalizeStrictSemver("")).toBeNull();
    expect(normalizeStrictSemver(null)).toBeNull();
  });

  it("identifies dev versions", () => {
    expect(isDevVersion("0.0.0")).toBe(true);
    expect(isDevVersion("0.0.0-local")).toBe(true);
    expect(isDevVersion("0.40.0-dev")).toBe(true);
    expect(isDevVersion("0.40.0-dev.1")).toBe(true);
    expect(isDevVersion("0.40.0-dev-abc")).toBe(true);
    expect(isDevVersion("0.40.0")).toBe(false);
    expect(isDevVersion("0.40.0-beta.1")).toBe(false);
    expect(isDevVersion("not-a-version")).toBe(false);
  });

  it("parses minimumSupportedVersion from YAML release feeds", () => {
    expect(
      parseMinimumSupportedVersion(
        'version: 0.41.0\npath: Onicode.zip\nminimumSupportedVersion: "0.40.0"\n',
      ),
    ).toBe("0.40.0");
    expect(parseMinimumSupportedVersion("minimumSupportedVersion: 0.40.1 # critical fix\n")).toBe(
      "0.40.1",
    );
    expect(parseMinimumSupportedVersion("minimumSupportedVersion: soon\n")).toBeNull();
    expect(parseMinimumSupportedVersion(null)).toBeNull();
  });

  it("computes effective minClientVersion as max(serverVersion, configured minimums)", () => {
    expect(resolveEffectiveMinClientVersion("0.40.0", [])).toBe("0.40.0");
    expect(resolveEffectiveMinClientVersion("0.40.0", ["0.39.0"])).toBe("0.40.0");
    expect(resolveEffectiveMinClientVersion("0.40.0", ["0.41.0", "0.40.5"])).toBe("0.41.0");
  });

  describe("evaluateVersionCompatibility", () => {
    it("allows exact matching release versions", () => {
      const result = evaluateVersionCompatibility({
        serverVersion: "0.40.0",
        clientVersion: "0.40.0",
      });
      expect(result).toEqual({
        compatible: true,
        serverVersion: "0.40.0",
        clientVersion: "0.40.0",
        minClientVersion: "0.40.0",
        bypassedByDevMode: false,
        updateOnlyAllowed: false,
      });
    });

    it("rejects missing or invalid client versions", () => {
      const result = evaluateVersionCompatibility({
        serverVersion: "0.40.0",
        clientVersion: undefined,
      });
      expect(result.compatible).toBe(false);
      if (!result.compatible) {
        expect(result.reason).toBe("client_version_required");
        expect(result.outdatedSide).toBe("client");
        expect(result.action).toBe("update_client");
        expect(result.minClientVersion).toBe("0.40.0");
      }
    });

    it("rejects clients older than the server in both normal and update-only modes", () => {
      for (const mode of ["normal", "update-only"] as const) {
        const result = evaluateVersionCompatibility({
          serverVersion: "0.40.0",
          clientVersion: "0.39.9",
          mode,
        });
        expect(result.compatible).toBe(false);
        if (!result.compatible) {
          expect(result.reason).toBe("client_outdated");
          expect(result.outdatedSide).toBe("client");
          expect(result.action).toBe("update_client");
        }
      }
    });

    it("rejects dev 0.0.0 clients against production servers", () => {
      const result = evaluateVersionCompatibility({
        serverVersion: "0.40.0",
        clientVersion: "0.0.0",
        devMode: false,
        allowVersionMismatch: true,
      });
      expect(result.compatible).toBe(false);
      if (!result.compatible) {
        expect(result.reason).toBe("client_outdated");
      }
    });

    it("rejects newer clients in normal mode and allows them in update-only mode", () => {
      const normalSelfUpdatable = evaluateVersionCompatibility({
        serverVersion: "0.40.0",
        clientVersion: "0.41.0",
        mode: "normal",
        serverCanSelfUpdate: true,
      });
      expect(normalSelfUpdatable.compatible).toBe(false);
      if (!normalSelfUpdatable.compatible) {
        expect(normalSelfUpdatable.reason).toBe("server_outdated");
        expect(normalSelfUpdatable.outdatedSide).toBe("server");
        expect(normalSelfUpdatable.action).toBe("update_server");
      }

      const normalManual = evaluateVersionCompatibility({
        serverVersion: "0.40.0",
        clientVersion: "0.41.0",
        mode: "normal",
        serverCanSelfUpdate: false,
      });
      expect(normalManual.compatible).toBe(false);
      if (!normalManual.compatible) {
        expect(normalManual.reason).toBe("server_outdated");
        expect(normalManual.action).toBe("update_server_manually");
      }

      const updateOnly = evaluateVersionCompatibility({
        serverVersion: "0.40.0",
        clientVersion: "0.41.0",
        mode: "update-only",
        serverCanSelfUpdate: true,
      });
      expect(updateOnly).toEqual({
        compatible: true,
        serverVersion: "0.40.0",
        clientVersion: "0.41.0",
        minClientVersion: "0.40.0",
        bypassedByDevMode: false,
        updateOnlyAllowed: true,
      });
    });

    it("enforces configuredMinClientVersion even when client matches an outdated server", () => {
      const bothOutdated = evaluateVersionCompatibility({
        serverVersion: "0.40.0",
        clientVersion: "0.40.0",
        configuredMinClientVersion: "0.41.0",
      });
      expect(bothOutdated.compatible).toBe(false);
      if (!bothOutdated.compatible) {
        expect(bothOutdated.reason).toBe("client_below_min_version");
        expect(bothOutdated.outdatedSide).toBe("both");
        expect(bothOutdated.action).toBe("update_client");
        expect(bothOutdated.minClientVersion).toBe("0.41.0");
      }

      // Once the client updates to 0.41.0, update-only mode permits upgrading the 0.40.0 server.
      const recovery = evaluateVersionCompatibility({
        serverVersion: "0.40.0",
        clientVersion: "0.41.0",
        configuredMinClientVersion: "0.41.0",
        mode: "update-only",
        serverCanSelfUpdate: true,
      });
      expect(recovery.compatible).toBe(true);
      if (recovery.compatible) {
        expect(recovery.updateOnlyAllowed).toBe(true);
        expect(recovery.minClientVersion).toBe("0.41.0");
      }
    });

    it("supports explicit dev-mode bypass without weakening explicit configuredMin checks", () => {
      const devClientOnDevServer = evaluateVersionCompatibility({
        serverVersion: "0.40.0",
        clientVersion: "0.0.0",
        devMode: true,
      });
      expect(devClientOnDevServer.compatible).toBe(true);
      if (devClientOnDevServer.compatible) {
        expect(devClientOnDevServer.bypassedByDevMode).toBe(true);
      }

      // Explicit minClientVersion still enforces on dev servers unless allowVersionMismatch is set.
      const devWithMin = evaluateVersionCompatibility({
        serverVersion: "0.40.0",
        clientVersion: "0.0.0",
        configuredMinClientVersion: "0.41.0",
        devMode: true,
      });
      expect(devWithMin.compatible).toBe(false);

      const devAllowMismatch = evaluateVersionCompatibility({
        serverVersion: "0.40.0",
        clientVersion: "0.39.0",
        configuredMinClientVersion: "0.41.0",
        devMode: true,
        allowVersionMismatch: true,
      });
      expect(devAllowMismatch.compatible).toBe(true);
      if (devAllowMismatch.compatible) {
        expect(devAllowMismatch.bypassedByDevMode).toBe(true);
      }
    });
  });

  describe("evaluatePeerVersionCompatibility", () => {
    it("enforces exact bidirectional sync and configured minimums between peers", () => {
      expect(
        evaluatePeerVersionCompatibility({
          localVersion: "0.40.0",
          peerVersion: "0.40.0",
        }).compatible,
      ).toBe(true);

      const peerOlder = evaluatePeerVersionCompatibility({
        localVersion: "0.40.0",
        peerVersion: "0.39.0",
      });
      expect(peerOlder.compatible).toBe(false);
      if (!peerOlder.compatible) {
        expect(peerOlder.reason).toBe("peer_outdated");
        expect(peerOlder.outdatedSide).toBe("peer");
      }

      const localOlder = evaluatePeerVersionCompatibility({
        localVersion: "0.39.0",
        peerVersion: "0.40.0",
      });
      expect(localOlder.compatible).toBe(false);
      if (!localOlder.compatible) {
        expect(localOlder.reason).toBe("local_outdated");
        expect(localOlder.outdatedSide).toBe("local");
      }

      const localBelowPeerMin = evaluatePeerVersionCompatibility({
        localVersion: "0.40.0",
        peerVersion: "0.40.0",
        peerMinClientVersion: "0.41.0",
      });
      expect(localBelowPeerMin.compatible).toBe(false);
      if (!localBelowPeerMin.compatible) {
        expect(localBelowPeerMin.reason).toBe("local_below_min_version");
        expect(localBelowPeerMin.outdatedSide).toBe("both");
      }
    });
  });
});
