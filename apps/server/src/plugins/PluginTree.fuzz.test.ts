import { mutateBytes, readFuzzConfig, runFuzzSync } from "@onicode/shared/testing/fuzz";
import { describe, expect, it } from "vite-plus/test";

import {
  canonicalPluginManifestHash,
  classifyBinaryHeader,
  isBinaryCompatibleWithHost,
  validatePluginTreePaths,
} from "./PluginTree.ts";

function makeElfHeader(machine: number, littleEndian = true): Uint8Array {
  const buf = new Uint8Array(64);
  buf[0] = 0x7f;
  buf[1] = 0x45;
  buf[2] = 0x4c;
  buf[3] = 0x46;
  buf[4] = 2; // 64-bit
  buf[5] = littleEndian ? 1 : 2;
  new DataView(buf.buffer).setUint16(18, machine, littleEndian);
  return buf;
}

function makeMachOThin(cpuType: number, littleEndian = true): Uint8Array {
  const buf = new Uint8Array(32);
  const view = new DataView(buf.buffer);
  view.setUint32(0, littleEndian ? 0xcffaedfe : 0xfeedfacf, false);
  view.setUint32(4, cpuType >>> 0, littleEndian);
  return buf;
}

function makeMachOFat(cpuTypes: ReadonlyArray<number>): Uint8Array {
  const buf = new Uint8Array(8 + cpuTypes.length * 20);
  const view = new DataView(buf.buffer);
  view.setUint32(0, 0xcafebabe, false);
  view.setUint32(4, cpuTypes.length, false);
  for (let i = 0; i < cpuTypes.length; i += 1) {
    view.setUint32(8 + i * 20, cpuTypes[i]! >>> 0, false);
  }
  return buf;
}

function makeJavaClass(majorVersion: number, minorVersion = 0): Uint8Array {
  const buf = new Uint8Array(64);
  const view = new DataView(buf.buffer);
  view.setUint32(0, 0xcafebabe, false);
  view.setUint16(4, minorVersion, false);
  view.setUint16(6, majorVersion, false);
  return buf;
}

function makePeHeader(machine: number, peOffset = 0x40): Uint8Array {
  const buf = new Uint8Array(peOffset + 16);
  const view = new DataView(buf.buffer);
  buf[0] = 0x4d; // M
  buf[1] = 0x5a; // Z
  view.setUint32(60, peOffset, true);
  buf[peOffset] = 0x50; // P
  buf[peOffset + 1] = 0x45; // E
  buf[peOffset + 2] = 0x00;
  buf[peOffset + 3] = 0x00;
  view.setUint16(peOffset + 4, machine, true);
  return buf;
}

describe("PluginTree binary classifier & path validator", () => {
  it("classifies ELF, Mach-O thin, Mach-O fat, PE, and disambiguates Java .class", () => {
    expect(classifyBinaryHeader(makeElfHeader(0x3e))).toEqual({
      kind: "native",
      platform: "linux",
      arches: ["x64"],
    });
    expect(classifyBinaryHeader(makeElfHeader(0xb7))).toEqual({
      kind: "native",
      platform: "linux",
      arches: ["arm64"],
    });
    expect(classifyBinaryHeader(makeMachOThin(0x0100000c))).toEqual({
      kind: "native",
      platform: "darwin",
      arches: ["arm64"],
    });
    expect(classifyBinaryHeader(makeMachOThin(0x01000007))).toEqual({
      kind: "native",
      platform: "darwin",
      arches: ["x64"],
    });
    expect(classifyBinaryHeader(makeMachOFat([0x0100000c, 0x01000007]))).toEqual({
      kind: "native",
      platform: "darwin",
      arches: ["arm64", "x64"],
    });
    // Java .class files share 0xCAFEBABE with Mach-O Fat; major versions 52 (Java 8), 61 (17), 65 (21).
    for (const major of [45, 52, 61, 65]) {
      expect(classifyBinaryHeader(makeJavaClass(major))).toEqual({ kind: "script_or_other" });
    }
    expect(classifyBinaryHeader(makePeHeader(0x8664))).toEqual({
      kind: "native",
      platform: "win32",
      arches: ["x64"],
    });
    expect(classifyBinaryHeader(makePeHeader(0xaa64))).toEqual({
      kind: "native",
      platform: "win32",
      arches: ["arm64"],
    });
    expect(
      classifyBinaryHeader(new TextEncoder().encode("#!/usr/bin/env bash\necho hi\n")),
    ).toEqual({
      kind: "script_or_other",
    });

    // Rosetta compatibility on darwin-arm64 for Mach-O x64.
    expect(
      isBinaryCompatibleWithHost(
        classifyBinaryHeader(makeMachOThin(0x01000007)),
        "darwin",
        "arm64",
      ),
    ).toEqual({ compatible: true, rosetta: true });
    expect(
      isBinaryCompatibleWithHost(classifyBinaryHeader(makeMachOThin(0x0100000c)), "linux", "x64"),
    ).toEqual({ compatible: false });
  });

  it("never throws on mutated, truncated, or random binary headers", () => {
    const seeds = [
      new Uint8Array(0),
      new Uint8Array([0x7f, 0x45, 0x4c, 0x46]),
      new Uint8Array([0xca, 0xfe, 0xba, 0xbe]),
      makeElfHeader(0x3e),
      makeElfHeader(0xb7, false),
      makeMachOThin(0x0100000c),
      makeMachOFat([0x0100000c, 0x01000007]),
      makeJavaClass(65),
      makePeHeader(0x8664),
      makePeHeader(0xaa64, 0x80),
    ];

    const config = readFuzzConfig(400);
    runFuzzSync("PluginTree.classifyBinaryHeader", config, (rng) => {
      const seed = rng.pick(seeds);
      const mutated = rng.bool(0.2)
        ? Uint8Array.from({ length: rng.range(0, 128) }, () => rng.int(256))
        : mutateBytes(seed, rng, 4096);
      const result = classifyBinaryHeader(mutated);
      expect(result.kind === "native" || result.kind === "script_or_other").toBe(true);
      if (result.kind === "native") {
        expect(result.arches.length).toBeGreaterThan(0);
      }
    });
  });

  it("rejects traversal, Windows reserved names, and case collisions in plugin manifests", () => {
    expect(
      validatePluginTreePaths(["plugin.json", "bin/tool", "prebuilds/linux-x64/a.node"]),
    ).toBeNull();
    expect(validatePluginTreePaths(["../outside"])).not.toBeNull();
    expect(validatePluginTreePaths(["/abs/path"])).not.toBeNull();
    expect(validatePluginTreePaths(["bin/CON.exe"])).not.toBeNull();
    expect(validatePluginTreePaths(["bin/Tool", "bin/tool"])).not.toBeNull();
    expect(validatePluginTreePaths(["bin/dot."])).not.toBeNull();
    expect(validatePluginTreePaths(["bin/a:b"])).not.toBeNull();

    const h1 = canonicalPluginManifestHash([
      { path: "b.txt", executable: false, sha256: "22".repeat(32) },
      { path: "a.txt", executable: true, sha256: "11".repeat(32) },
    ]);
    const h2 = canonicalPluginManifestHash([
      { path: "a.txt", executable: true, sha256: "11".repeat(32) },
      { path: "b.txt", executable: false, sha256: "22".repeat(32) },
    ]);
    expect(h1).toBe(h2);
  });
});
