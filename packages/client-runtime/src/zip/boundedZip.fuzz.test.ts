// Deterministic fuzz & regression corpus for `boundedZip`, `checkZipDirectory`, `readZipDirectory`,
// and `decodeLegacyName`. Enforces zip-bomb byte/ratio/markup/entry caps, abort safety, and no
// unhandled parser crashes across mutated untrusted archives.
import {
  mutateBytes,
  readFuzzConfig,
  runFuzzAsync,
  runFuzzSync,
} from "@onicode/shared/testing/fuzz";
import * as Schema from "effect/Schema";
import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vite-plus/test";

import { ARCHIVE_MAX_RATIO, boundedZip } from "./boundedZip.ts";
import {
  checkZipDirectory,
  decodeLegacyName,
  readZipDirectory,
  UnreadableZipEntryError,
} from "./zipDirectory.ts";
import { isZipError } from "./zipError.ts";

const isUnreadableZipEntry = Schema.is(UnreadableZipEntryError);

function isExpectedZipFailure(error: unknown): boolean {
  if (isZipError(error) || isUnreadableZipEntry(error)) return true;
  if (error instanceof DOMException && error.name === "AbortError") return true;
  // fflate throws FlateError (Error with numeric `.code` 0..14) on corrupted deflate streams.
  if (error instanceof Error && typeof (error as { code?: unknown }).code === "number") {
    return true;
  }
  return false;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function buildRegressionCorpus(): ReadonlyArray<Uint8Array> {
  const minimalStored = zipSync({ "hello.txt": [strToU8("hello world"), { level: 0 }] });
  const minimalDeflated = zipSync(
    {
      "dir/file.txt": strToU8("alpha beta gamma\n".repeat(20)),
      "doc.xml": strToU8("<root><item>value</item></root>"),
    },
    { level: 6 },
  );
  // High-ratio compressible payload (zip-bomb shape: 128 KiB zeros -> ~250 bytes compressed).
  const zipBomb = zipSync({ "bomb.bin": [new Uint8Array(128 * 1024), { level: 9 }] });
  // Path traversal attempt: readZipDirectory must normalize `..` out of resolved names.
  const traversal = zipSync({ "../../etc/passwd": [strToU8("nope"), { level: 0 }] });
  // Overlong entry name (>1024 chars) rejected by boundedZip.
  const overlongPath = zipSync({ [`${"a/".repeat(520)}leaf.txt`]: [strToU8("x"), { level: 0 }] });
  // Corrupted truncated EOCD & bogus signatures.
  const truncated = minimalDeflated.slice(0, Math.max(1, minimalDeflated.length - 10));
  const empty = new Uint8Array(0);
  const onlySignature = new Uint8Array([0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0, 0, 0, 0, 0]);
  return [
    minimalStored,
    minimalDeflated,
    zipBomb,
    traversal,
    overlongPath,
    truncated,
    empty,
    onlySignature,
  ];
}

describe("boundedZip fuzz & regression corpus", () => {
  const config = readFuzzConfig(200);
  const corpus = buildRegressionCorpus();

  it("enforces zip-bomb ratio, entry, markup, path-length, and path-traversal invariants on regression corpus", async () => {
    const [, , zipBomb, traversal, overlongPath] = corpus;

    // Zip-bomb exceeds ARCHIVE_MAX_RATIO (128 KiB from ~250 B > 200x).
    await expect(
      boundedZip(toArrayBuffer(zipBomb!), 512 * 1024, { totalLimit: 512 * 1024 }),
    ).rejects.toMatchObject({ code: "archive-expanded-too-large" });

    // Markup limit catches dense `<` payloads even under byte limit.
    const markupHeavy = zipSync({ "part.xml": strToU8("<a>".repeat(50)) });
    await expect(
      boundedZip(toArrayBuffer(markupHeavy), 64 * 1024, { markupLimit: 20, ratioFloor: 64 * 1024 }),
    ).rejects.toMatchObject({ code: "archive-expanded-too-large" });

    // Overlong path rejected cleanly.
    await expect(boundedZip(toArrayBuffer(overlongPath!))).rejects.toMatchObject({
      code: "archive-path-too-long",
    });

    // Traversal segments are normalized and never escape archive root.
    const normalized = await boundedZip(toArrayBuffer(traversal!));
    for (const name of normalized.keys()) {
      expect(name.split("/")).not.toContain("..");
    }

    // Pre-aborted signal always wins immediately.
    const controller = new AbortController();
    const abortReason = new DOMException("Aborted", "AbortError");
    controller.abort(abortReason);
    await expect(
      boundedZip(toArrayBuffer(corpus[0]!), 64 * 1024, { signal: controller.signal }),
    ).rejects.toBe(abortReason);
  });

  it("never throws unhandled errors or violates size/path bounds across mutated untrusted ZIP bytes", async () => {
    const entryLimit = 64 * 1024;
    const totalLimit = 128 * 1024;
    const maxEntries = 32;

    await runFuzzAsync("boundedZip", config, async (rng) => {
      const seed = rng.pick(corpus);
      const mutated = mutateBytes(seed, rng, 64 * 1024);
      const buffer = toArrayBuffer(mutated);

      try {
        checkZipDirectory(buffer, maxEntries);
        readZipDirectory(buffer, maxEntries);
      } catch (error) {
        if (!isExpectedZipFailure(error)) {
          throw new Error(
            `Unexpected error from zip directory parser: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
            { cause: error },
          );
        }
      }

      let files: Awaited<ReturnType<typeof boundedZip>> | undefined;
      try {
        files = await boundedZip(buffer, entryLimit, {
          totalLimit,
          maxEntries,
          xmlLimit: 32 * 1024,
        });
      } catch (error) {
        if (!isExpectedZipFailure(error)) {
          throw new Error(
            `Unexpected error from boundedZip: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
            { cause: error },
          );
        }
        return;
      }
      expect(files.size).toBeLessThanOrEqual(maxEntries);
      let total = 0;
      const ratioCap = Math.max(1, mutated.byteLength) * ARCHIVE_MAX_RATIO;
      for (const [name, file] of files) {
        expect(name.length).toBeLessThanOrEqual(1024);
        expect(name.split("/")).not.toContain("..");
        expect(file.bytes.byteLength).toBeLessThanOrEqual(entryLimit);
        total += file.bytes.byteLength;
      }
      expect(total).toBeLessThanOrEqual(totalLimit);
      expect(total).toBeLessThanOrEqual(ratioCap);
    });
  });

  it("decodes arbitrary legacy filename bytes without throwing", () => {
    const rawSeeds = [
      new Uint8Array(0),
      new Uint8Array([0xef, 0xbb, 0xbf, 0x61, 0x2e, 0x74, 0x78, 0x74]),
      new Uint8Array([0x80, 0x82, 0x8a, 0xfe, 0xff]),
    ];
    runFuzzSync("decodeLegacyName", config, (rng) => {
      const mutated = mutateBytes(rng.pick(rawSeeds), rng, 256);
      const decoded = decodeLegacyName(mutated);
      expect(typeof decoded).toBe("string");
    });
  });
});
