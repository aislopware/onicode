// oxlint-disable effecttsgo/node-builtin-import -- Plain fuzz test reading the binary demo.dmg corpus fixture.
// Deterministic fuzz & regression corpus for the Apple UDIF/HFS+ `.dmg` parser (`listDiskImage`).
// Guarantees every malformed or mutated disk image either returns a bounded listing or rejects cleanly
// with a typed `PreviewError` (zero RangeError/TypeError/SyntaxError crashes or infinite loops).
import * as NodeFS from "node:fs";
import { mutateBytes, readFuzzConfig, runFuzzAsync } from "@onicode/shared/testing/fuzz";
import { describe, expect, it } from "vite-plus/test";

import { bytesSource, listDiskImage } from "./diskImage";
import { isPreviewError } from "./previewFailure";

const DEMO_DMG = new Uint8Array(
  NodeFS.readFileSync(new URL("../../../test/fixtures/disk-images/demo.dmg", import.meta.url)),
);

function buildAdversarialKolySeeds(): ReadonlyArray<Uint8Array> {
  // Valid koly trailer signature with zeroed fields.
  const emptyKoly = new Uint8Array(512);
  emptyKoly.set([0x6b, 0x6f, 0x6c, 0x79], 0); // "koly"
  // Koly trailer claiming giant XML plist offsets/lengths.
  const hugeOffsetsKoly = new Uint8Array(512);
  hugeOffsetsKoly.set([0x6b, 0x6f, 0x6c, 0x79], 0);
  const view = new DataView(hugeOffsetsKoly.buffer);
  view.setUint32(4, 4); // version 4
  view.setUint32(8, 512); // header size
  view.setBigUint64(216, 0xffffffffffffffffn); // xmlOffset
  view.setBigUint64(224, 0x7fffffffffffffffn); // xmlLength
  // Truncated demo.dmg slices (cuts across plist, compressed zlib blocks, and trailer).
  const truncatedMid = DEMO_DMG.slice(0, Math.floor(DEMO_DMG.length / 2));
  const trailerOnly = DEMO_DMG.slice(Math.max(0, DEMO_DMG.length - 512));
  return [
    DEMO_DMG,
    emptyKoly,
    hugeOffsetsKoly,
    truncatedMid,
    trailerOnly,
    new Uint8Array(0),
    new Uint8Array(511),
  ];
}

describe("diskImage UDIF/HFS+ fuzz corpus", () => {
  const config = readFuzzConfig(200);
  const seeds = buildAdversarialKolySeeds();

  it("rejects adversarial malformed koly headers cleanly with PreviewError", async () => {
    for (const seed of seeds.slice(1)) {
      const copy = new Uint8Array(seed.byteLength);
      copy.set(seed);
      await expect(listDiskImage(bytesSource(copy))).rejects.toSatisfy((error) =>
        isPreviewError(error),
      );
    }
  });

  it("never throws non-PreviewError exceptions or returns unbounded listings across mutated .dmg bytes", async () => {
    await runFuzzAsync("diskImage", config, async (rng) => {
      const seed = rng.bool(0.75) ? DEMO_DMG : rng.pick(seeds);
      const mutated = mutateBytes(seed, rng, Math.max(DEMO_DMG.byteLength + 1024, 64 * 1024));
      let listing: Awaited<ReturnType<typeof listDiskImage>> | undefined;
      try {
        listing = await listDiskImage(bytesSource(mutated));
      } catch (error) {
        if (!isPreviewError(error)) {
          throw new Error(
            `Unexpected non-PreviewError from listDiskImage: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
            { cause: error },
          );
        }
        return;
      }
      expect(typeof listing.volume).toBe("string");
      expect(listing.entries.length).toBeLessThanOrEqual(100_000);
      for (const entry of listing.entries) {
        expect(typeof entry.path).toBe("string");
        expect(entry.path.length).toBeLessThanOrEqual(4096);
        expect(Number.isFinite(entry.size)).toBe(true);
        expect(entry.size).toBeGreaterThanOrEqual(0);
      }
    });
  });
});
