// Deterministic fuzz & truncation corpus for `validateImageBytes`.
// Runs fast on PRs (200 iterations); scale via `FUZZ_ITERATIONS=10000` (and optional `FUZZ_SEED`).
import { describe, expect, it } from "vite-plus/test";

import { validateImageBytes } from "./imageValidation.ts";
import { readFuzzConfig, runFuzzSync, type FuzzRng } from "./testing/fuzz.ts";

const VALID_CORPUS = [
  {
    name: "png",
    bytes: Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
      "base64",
    ),
  },
  {
    name: "jpeg",
    bytes: Buffer.from(
      "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==",
      "base64",
    ),
  },
  {
    name: "jpeg-progressive",
    bytes: Buffer.from(
      "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wgARCAAQABADASIAAhEBAxEB/8QAFgABAQEAAAAAAAAAAAAAAAAABAMF/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEAMQAAABzWpsf//EABUQAQEAAAAAAAAAAAAAAAAAAAIA/9oACAEBAAEFAiIiIiL/xAAXEQADAQAAAAAAAAAAAAAAAAAAAwQR/9oACAEDAQE/AZ36f//EABcRAAMBAAAAAAAAAAAAAAAAAAACAxP/2gAIAQIBAT8BauR//8QAFBABAAAAAAAAAAAAAAAAAAAAIP/aAAgBAQAGPwIf/8QAFRABAQAAAAAAAAAAAAAAAAAAABH/2gAIAQEAAT8hiiii/9oADAMBAAIAAwAAABAz/8QAFREBAQAAAAAAAAAAAAAAAAAAIQD/2gAIAQMBAT8QA3//xAAYEQACAwAAAAAAAAAAAAAAAAARoXGx0f/aAAgBAgEBPxCeVpVf/8QAFRABAQAAAAAAAAAAAAAAAAAAIQD/2gAIAQEAAT8QAQCAQC//2Q==",
      "base64",
    ),
  },
  {
    name: "webp-vp8-v2",
    bytes: Buffer.from(
      "UklGRlwAAABXRUJQVlA4IFAAAACUAgCdASoQABAAAABMAAnQ9//T4/4ADA4HuWqC8AD++VJ9smJqxqi38wxF75U3vr6T1a4Sd/60zexXD7hJT5wtmiz/UT/hDEH/FLfmCEAAAA==",
      "base64",
    ),
  },
  {
    name: "webp-vp8l",
    bytes: Buffer.from("UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=", "base64"),
  },
  {
    name: "webp-vp8",
    bytes: Buffer.from("UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAwA0JaQAA3AA/vuUAAA=", "base64"),
  },
  {
    name: "gif",
    bytes: Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64"),
  },
  {
    name: "bmp",
    bytes: Buffer.from(
      "Qk06AAAAAAAAADYAAAAoAAAAAQAAAAEAAAABABgAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAA////AA==",
      "base64",
    ),
    declaredMimeType: "image/bmp",
  },
] as const;

const HEADERS: ReadonlyArray<Uint8Array> = [
  new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  new Uint8Array([0xff, 0xd8, 0xff]),
  Buffer.from("RIFF\x20\x00\x00\x00WEBP"),
  Buffer.from("GIF89a"),
  Buffer.from("BM"),
];

function mutateBytes(rng: FuzzRng, source: Uint8Array): Uint8Array {
  const out = Uint8Array.from(source);
  const ops = rng.range(1, 5);
  for (let i = 0; i < ops; i += 1) {
    const mode = rng.range(0, 4);
    if (mode === 0 && out.length > 0) {
      const idx = rng.range(0, out.length - 1);
      out[idx] = out[idx]! ^ (1 << rng.range(0, 7));
    } else if (mode === 1 && out.length > 1) {
      return out.subarray(0, rng.range(0, out.length - 1));
    } else if (mode === 2 && out.length > 0) {
      const idx = rng.range(0, out.length - 1);
      out[idx] = rng.range(0, 255);
    } else if (mode === 3) {
      const extra = new Uint8Array(rng.range(1, 32));
      for (let j = 0; j < extra.length; j += 1) extra[j] = rng.range(0, 255);
      return Buffer.concat([out, extra]);
    } else {
      const start = rng.range(0, out.length);
      const end = rng.range(start, out.length);
      return Buffer.concat([out.subarray(0, start), out.subarray(end)]);
    }
  }
  return out;
}

describe("imageValidation fuzz", () => {
  it("rejects every proper prefix truncation of every seed image", () => {
    for (const sample of VALID_CORPUS) {
      const options =
        "declaredMimeType" in sample ? { declaredMimeType: sample.declaredMimeType } : undefined;
      expect(validateImageBytes(sample.bytes, options).ok).toBe(true);
      for (let cut = 0; cut < sample.bytes.length; cut += 1) {
        expect(validateImageBytes(sample.bytes.subarray(0, cut), options).ok).toBe(false);
      }
    }
  });

  it("never throws or returns invalid dimensions on random or mutated binary inputs", () => {
    const config = readFuzzConfig(200);
    runFuzzSync("imageValidation", config, (rng) => {
      let bytes: Uint8Array;
      const mode = rng.range(0, 2);
      if (mode === 0) {
        const sample = VALID_CORPUS[rng.range(0, VALID_CORPUS.length - 1)]!;
        bytes = mutateBytes(rng, sample.bytes);
      } else if (mode === 1) {
        const header = HEADERS[rng.range(0, HEADERS.length - 1)]!;
        const tail = new Uint8Array(rng.range(0, 256));
        for (let i = 0; i < tail.length; i += 1) tail[i] = rng.range(0, 255);
        bytes = Buffer.concat([header, tail]);
      } else {
        bytes = new Uint8Array(rng.range(0, 256));
        for (let i = 0; i < bytes.length; i += 1) bytes[i] = rng.range(0, 255);
      }
      const res = validateImageBytes(
        bytes,
        rng.bool(0.2) ? { declaredMimeType: "image/bmp" } : undefined,
      );
      if (res.ok) {
        expect(Number.isSafeInteger(res.width) && res.width > 0).toBe(true);
        expect(Number.isSafeInteger(res.height) && res.height > 0).toBe(true);
      } else {
        expect(res.detail.length).toBeGreaterThan(0);
      }
    });
  });
});
