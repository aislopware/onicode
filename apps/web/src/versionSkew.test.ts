import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const branding = vi.hoisted(() => ({ APP_VERSION: "0.0.34" }));
vi.mock("./branding", () => branding);

import { APP_VERSION } from "./branding";
import { manualServerUpdateCommand, resolveVersionMismatch } from "./versionSkew";

const MISMATCH_HINT =
  "Version mismatch. Try syncing the client and server to the same Onicode version.";

describe("versionSkew", () => {
  it("updates only the proven install and safely quotes its paths", () => {
    expect(manualServerUpdateCommand("0.0.45", { kind: "npm-global", prefix: "/opt/node" })).toBe(
      "npm install --global --prefix '/opt/node' onicode@0.0.45",
    );
    expect(
      manualServerUpdateCommand("0.0.45", { kind: "npm-global", prefix: "/opt/maria's node" }),
    ).toBe("npm install --global --prefix '/opt/maria'\\''s node' onicode@0.0.45");
    expect(
      manualServerUpdateCommand("0.0.45", {
        kind: "oni-launcher",
        launcher: "onicode",
        baseDir: "/home/u/.onicode",
      }),
    ).toBe("'onicode' update --base-dir '/home/u/.onicode' 0.0.45");
    expect(
      manualServerUpdateCommand("0.0.45", {
        kind: "oni-launcher",
        launcher: "/opt/maria's bin/onicode",
        baseDir: "/data/onicode home",
      }),
    ).toBe("'/opt/maria'\\''s bin/onicode' update --base-dir '/data/onicode home' 0.0.45");
  });
  beforeEach(() => {
    branding.APP_VERSION = "0.0.34";
  });

  it("returns a mismatch when the server is behind the client", () => {
    expect(resolveVersionMismatch("0.0.33")).toEqual({
      clientVersion: "0.0.34",
      serverVersion: "0.0.33",
      hint: MISMATCH_HINT,
    });
  });

  it("does not warn when the server is ahead of the client", () => {
    expect(resolveVersionMismatch("0.0.35")).toBeNull();
    expect(resolveVersionMismatch("9.9.9")).toBeNull();
  });

  it("does not warn when builds share a core version", () => {
    expect(resolveVersionMismatch("0.0.34-beta.1")).toBeNull();
  });

  // regression: #7579 versions were compared as strings, not semver
  it("treats a server past the client as ahead, not skew", () => {
    expect(resolveVersionMismatch("0.0.100")).toBeNull();
  });

});
