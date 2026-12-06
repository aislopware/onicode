// @effect-diagnostics nodeBuiltinImport:off -- hand-built archives for the parser.
import * as NodeZlib from "node:zlib";

import { describe, expect, it } from "@effect/vitest";

import { npmTarball } from "./npmRegistry.testFixtures.ts";
import { readNpmTarball } from "./tar.ts";

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

describe("readNpmTarball", () => {
  it("reads regular files below the package root, pax names included", () => {
    const longPath = `${"deep/".repeat(40)}file.js`;
    const result = readNpmTarball(
      npmTarball([
        { path: "package.json", text: "{}" },
        { path: longPath, type: "pax-file", text: "long" },
      ]),
    );
    expect(result._tag).toBe("Ok");
    if (result._tag !== "Ok") return;
    expect(result.files.map((file) => [file.path, text(file.bytes)])).toEqual([
      ["package.json", "{}"],
      [longPath, "long"],
    ]);
  });

  it.each([
    ["symlink", { path: "l", type: "symlink", target: "/etc/passwd" }, "Link"],
    ["hardlink", { path: "l", type: "hardlink", target: "package/a" }, "Link"],
    ["traversal", { path: "../../escape.js", text: "x" }, "UnsafePath"],
    ["negative pax size", { path: "d", type: "pax-dir", paxSize: "-1536" }, "Corrupt"],
    ["signed pax size", { path: "d", type: "pax-dir", paxSize: "+0" }, "Corrupt"],
  ] as const)("refuses a %s", (_, entry, tag) => {
    expect(readNpmTarball(npmTarball([entry]))._tag).toBe(tag);
  });

  it("enforces the byte and file caps", () => {
    const archive = npmTarball([
      { path: "a.js", text: "x".repeat(600) },
      { path: "b.js", text: "y".repeat(600) },
    ]);
    expect(readNpmTarball(archive, { maxBytes: 1000, maxFiles: 10 })._tag).toBe("TooLarge");
    expect(readNpmTarball(archive, { maxBytes: 10_000, maxFiles: 1 })._tag).toBe("TooManyFiles");
  });

  it("stops a gzip bomb at the byte cap", () => {
    const bomb = new Uint8Array(NodeZlib.gzipSync(Buffer.alloc(8 * 1024 * 1024)));
    expect(readNpmTarball(bomb, { maxBytes: 1024 * 1024, maxFiles: 10 })._tag).toBe("TooLarge");
  });

  it("refuses a corrupt header or a truncated entry", () => {
    const tar = NodeZlib.gunzipSync(npmTarball([{ path: "a.js", text: "x".repeat(700) }]));
    const badChecksum = Buffer.from(tar);
    badChecksum[0] = badChecksum[0]! ^ 0xff;
    expect(readNpmTarball(new Uint8Array(NodeZlib.gzipSync(badChecksum)))._tag).toBe("Corrupt");
    const truncated = tar.subarray(0, 512 + 100);
    expect(readNpmTarball(new Uint8Array(NodeZlib.gzipSync(truncated)))._tag).toBe("Corrupt");
    expect(readNpmTarball(new Uint8Array([1, 2, 3]))._tag).toBe("Corrupt");
  });
});
