import * as NodeZlib from "node:zlib";
import { describe, expect, it } from "vite-plus/test";

import { validateImageBytes } from "./imageValidation.ts";

// Helper to build a spec-valid PNG of arbitrary dimensions, color type, interlace, and IDAT split.
function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of bytes) {
    c ^= byte;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, "ascii");
  out.set(data, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function makePng(options: {
  readonly width: number;
  readonly height: number;
  readonly colorType?: number;
  readonly bitDepth?: number;
  readonly interlace?: number;
  readonly splitIdat?: number;
  readonly filterByte?: number;
}): Buffer {
  const {
    width,
    height,
    colorType = 6,
    bitDepth = 8,
    interlace = 0,
    splitIdat = 1,
    filterByte = 0,
  } = options;
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = interlace;

  const samples = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;
  const bpp = samples * bitDepth;
  let raw: Buffer;
  if (interlace === 0) {
    const stride = 1 + Math.ceil((width * bpp) / 8);
    raw = Buffer.alloc(height * stride);
    for (let y = 0; y < height; y += 1) {
      raw[y * stride] = filterByte;
      for (let x = 1; x < stride; x += 1) raw[y * stride + x] = (x * 37 + y * 17) & 0xff;
    }
  } else {
    const parts: Array<Buffer> = [];
    const sr = [0, 0, 4, 0, 2, 0, 1];
    const sc = [0, 4, 0, 2, 0, 1, 0];
    const rs = [8, 8, 8, 4, 4, 2, 2];
    const cs = [8, 8, 4, 4, 2, 2, 1];
    for (let p = 0; p < 7; p += 1) {
      const pw = width > sc[p]! ? Math.floor((width - sc[p]! + cs[p]! - 1) / cs[p]!) : 0;
      const ph = height > sr[p]! ? Math.floor((height - sr[p]! + rs[p]! - 1) / rs[p]!) : 0;
      if (pw === 0 || ph === 0) continue;
      const stride = 1 + Math.ceil((pw * bpp) / 8);
      const passBuf = Buffer.alloc(ph * stride);
      for (let y = 0; y < ph; y += 1) passBuf[y * stride] = filterByte;
      parts.push(passBuf);
    }
    raw = Buffer.concat(parts);
  }
  const compressed = NodeZlib.deflateSync(raw);
  const chunks: Array<Buffer> = [sig, pngChunk("IHDR", ihdr)];
  if (colorType === 3) {
    chunks.push(pngChunk("PLTE", Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255])));
  }
  const pieceSize = Math.max(1, Math.ceil(compressed.length / splitIdat));
  for (let i = 0; i < compressed.length; i += pieceSize) {
    chunks.push(
      pngChunk("IDAT", compressed.subarray(i, Math.min(compressed.length, i + pieceSize))),
    );
  }
  chunks.push(pngChunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

// Valid 1x1 baseline JPEG, 1x1 lossless WebP (VP8L), 1x1 lossy WebP (VP8 ), 1x1 GIF89a, 1x1 BMP.
const VALID_JPEG_1X1 = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==",
  "base64",
);
const VALID_WEBP_VP8L_1X1 = Buffer.from(
  "UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=",
  "base64",
);
const VALID_WEBP_VP8_1X1 = Buffer.from(
  "UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAwA0JaQAA3AA/vuUAAA=",
  "base64",
);
const VALID_GIF_1X1 = Buffer.from(
  "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
  "base64",
);
const VALID_BMP_1X1 = Buffer.from(
  "Qk06AAAAAAAAADYAAAAoAAAAAQAAAAEAAAABABgAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAA////AA==",
  "base64",
);

describe("validateImageBytes", () => {
  it("accepts valid PNG variants including interlaced, indexed, 16-bit, and multi-IDAT", () => {
    for (const opts of [
      { width: 1, height: 1, colorType: 6, bitDepth: 8 },
      { width: 917, height: 730, colorType: 6, bitDepth: 8, splitIdat: 4 },
      { width: 37, height: 29, colorType: 0, bitDepth: 1 },
      { width: 19, height: 13, colorType: 2, bitDepth: 16 },
      { width: 31, height: 23, colorType: 3, bitDepth: 2 },
      { width: 41, height: 33, colorType: 6, bitDepth: 8, interlace: 1 },
    ]) {
      const png = makePng(opts);
      expect(validateImageBytes(png)).toEqual({
        ok: true,
        mimeType: "image/png",
        width: opts.width,
        height: opts.height,
      });
    }
  });

  it("rejects truncated, spliced, CRC-corrupted, bad-filter, and decompression-bomb PNGs", () => {
    // Valid 917x730 PNG header truncated mid-IDAT with no IEND.
    const fullPng = makePng({ width: 917, height: 730, colorType: 6, bitDepth: 8 });
    const truncated = fullPng.subarray(0, Math.min(7389, Math.floor(fullPng.length / 2)));
    const truncRes = validateImageBytes(truncated);
    expect(truncRes.ok).toBe(false);
    if (!truncRes.ok) {
      expect(truncRes.mimeType).toBe("image/png");
      expect(truncRes.detail).toMatch(/truncated PNG/i);
    }

    // Head+tail splice inside IDAT with rebuilt framing & CRC so zlib inflate rejects the corrupt stream.
    const idatLength = fullPng.readUInt32BE(33);
    const idatPayload = fullPng.subarray(41, 41 + idatLength);
    const spliced = Buffer.concat([
      fullPng.subarray(0, 33),
      pngChunk("IDAT", Buffer.concat([idatPayload.subarray(0, 120), idatPayload.subarray(-80)])),
      fullPng.subarray(fullPng.length - 12),
    ]);
    expect(validateImageBytes(spliced)).toEqual({
      ok: false,
      mimeType: "image/png",
      detail: expect.stringMatching(/zlib|scanlines/i),
    });

    // Single bit flip inside IDAT payload fails CRC.
    const flipped = Buffer.from(fullPng);
    flipped[60] = flipped[60]! ^ 0x01;
    const flipRes = validateImageBytes(flipped);
    expect(flipRes).toEqual({
      ok: false,
      mimeType: "image/png",
      detail: expect.stringMatching(/CRC/i),
    });

    // Invalid PNG scanline filter type (filter 9 > 4) fails full decode.
    const badFilter = makePng({ width: 4, height: 4, filterByte: 9 });
    expect(validateImageBytes(badFilter)).toEqual({
      ok: false,
      mimeType: "image/png",
      detail: expect.stringMatching(/filter/i),
    });

    // Decompression bomb header (100000x100000 RGBA) is rejected before inflating.
    const ihdrBomb = Buffer.alloc(13);
    ihdrBomb.writeUInt32BE(100_000, 0);
    ihdrBomb.writeUInt32BE(100_000, 4);
    ihdrBomb[8] = 8;
    ihdrBomb[9] = 6;
    const bomb = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk("IHDR", ihdrBomb),
      pngChunk("IDAT", NodeZlib.deflateSync(Buffer.alloc(16))),
      pngChunk("IEND", Buffer.alloc(0)),
    ]);
    expect(validateImageBytes(bomb)).toEqual({
      ok: false,
      mimeType: "image/png",
      detail: expect.stringMatching(/exceed/i),
    });
  });

  it("validates JPEG, WebP, GIF, and declared BMP and rejects truncations", () => {
    expect(validateImageBytes(VALID_JPEG_1X1)).toEqual({
      ok: true,
      mimeType: "image/jpeg",
      width: 1,
      height: 1,
    });
    expect(validateImageBytes(VALID_JPEG_1X1.subarray(0, VALID_JPEG_1X1.length - 2))).toEqual({
      ok: false,
      mimeType: "image/jpeg",
      detail: expect.stringMatching(/truncated|EOI/i),
    });
    // Header-only JPEG with SOF0 and no scan or EOI must fail.
    expect(
      validateImageBytes(
        new Uint8Array([
          0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x02, 0x00, 0x03, 0x03, 0x01, 0x22, 0x00,
          0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
        ]),
      ).ok,
    ).toBe(false);

    expect(validateImageBytes(VALID_WEBP_VP8L_1X1)).toEqual({
      ok: true,
      mimeType: "image/webp",
      width: 1,
      height: 1,
    });
    expect(validateImageBytes(VALID_WEBP_VP8_1X1)).toEqual({
      ok: true,
      mimeType: "image/webp",
      width: 1,
      height: 1,
    });
    expect(validateImageBytes(VALID_WEBP_VP8_1X1.subarray(0, 20))).toEqual({
      ok: false,
      mimeType: "image/webp",
      detail: expect.stringMatching(/truncated/i),
    });

    expect(validateImageBytes(VALID_GIF_1X1)).toEqual({
      ok: true,
      mimeType: "image/gif",
      width: 1,
      height: 1,
    });
    expect(validateImageBytes(VALID_GIF_1X1.subarray(0, VALID_GIF_1X1.length - 1))).toEqual({
      ok: false,
      mimeType: "image/gif",
      detail: expect.stringMatching(/truncated|trailer/i),
    });

    // BMP requires declared image/bmp so raw text starting with "BM" is never misidentified.
    expect(validateImageBytes(VALID_BMP_1X1).ok).toBe(false);
    expect(validateImageBytes(VALID_BMP_1X1, { declaredMimeType: "image/bmp" })).toEqual({
      ok: true,
      mimeType: "image/bmp",
      width: 1,
      height: 1,
    });
    expect(
      validateImageBytes(VALID_BMP_1X1.subarray(0, 12), { declaredMimeType: "image/bmp" }).ok,
    ).toBe(false);

    expect(validateImageBytes(new Uint8Array(0))).toEqual({
      ok: false,
      mimeType: null,
      detail: expect.stringMatching(/empty/i),
    });
    expect(validateImageBytes(Buffer.from("<html>not an image</html>"))).toEqual({
      ok: false,
      mimeType: null,
      detail: expect.stringMatching(/unrecognized/i),
    });
  });

  it("handles progressive/restart/MJPEG JPEGs, VP8 versions 1-3, GIF padding, and DoS caps", () => {
    const progressiveJpg = Buffer.from(
      "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wgARCAAQABADASIAAhEBAxEB/8QAFgABAQEAAAAAAAAAAAAAAAAABAMF/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEAMQAAABzWpsf//EABUQAQEAAAAAAAAAAAAAAAAAAAIA/9oACAEBAAEFAiIiIiL/xAAXEQADAQAAAAAAAAAAAAAAAAAAAwQR/9oACAEDAQE/AZ36f//EABcRAAMBAAAAAAAAAAAAAAAAAAACAxP/2gAIAQIBAT8BauR//8QAFBABAAAAAAAAAAAAAAAAAAAAIP/aAAgBAQAGPwIf/8QAFRABAQAAAAAAAAAAAAAAAAAAABH/2gAIAQEAAT8hiiii/9oADAMBAAIAAwAAABAz/8QAFREBAQAAAAAAAAAAAAAAAAAAIQD/2gAIAQMBAT8QA3//xAAYEQACAwAAAAAAAAAAAAAAAAARoXGx0f/aAAgBAgEBPxCeVpVf/8QAFRABAQAAAAAAAAAAAAAAAAAAIQD/2gAIAQEAAT8QAQCAQC//2Q==",
      "base64",
    );
    expect(validateImageBytes(progressiveJpg)).toEqual({
      ok: true,
      mimeType: "image/jpeg",
      width: 16,
      height: 16,
    });
    expect(validateImageBytes(progressiveJpg.subarray(0, progressiveJpg.length - 12)).ok).toBe(
      false,
    );

    const restartJpg = Buffer.from(
      "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAAQABADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/90ABAAB/9oADAMBAAIRAxEAPwDm7ex244rat7HbjitO3sduOKuW9jtxxRVxf1Tzv+H+d/w/Iy/Hc1tT/9k=",
      "base64",
    );
    expect(validateImageBytes(restartJpg)).toEqual({
      ok: true,
      mimeType: "image/jpeg",
      width: 16,
      height: 16,
    });
    const withExtraneous = Buffer.concat([
      restartJpg.subarray(0, restartJpg.length - 2),
      Buffer.from([0x7f, 0xfe]),
      restartJpg.subarray(restartJpg.length - 2),
    ]);
    expect(validateImageBytes(withExtraneous).ok).toBe(true);

    // Strip DHT to exercise Annex K standard Huffman fallback (MJPEG frames).
    const mjpegParts: Array<Uint8Array> = [restartJpg.subarray(0, 2)];
    let pos = 2;
    while (pos < restartJpg.length) {
      const marker = restartJpg[pos + 1]!;
      if (marker === 0xda) {
        mjpegParts.push(restartJpg.subarray(pos));
        break;
      }
      const segLen = restartJpg.readUInt16BE(pos + 2);
      if (marker !== 0xc4) mjpegParts.push(restartJpg.subarray(pos, pos + 2 + segLen));
      pos += 2 + segLen;
    }
    expect(validateImageBytes(Buffer.concat(mjpegParts)).ok).toBe(true);

    // Crafted multi-scan progressive JPEG DoS is rejected by scan/work bounds.
    const dqt = Buffer.concat([Buffer.from([0xff, 0xdb, 0x00, 0x43, 0x00]), Buffer.alloc(64, 16)]);
    const sof2 = Buffer.from([
      0xff, 0xc2, 0x00, 0x0b, 0x08, 0x3e, 0x80, 0x3e, 0x80, 0x01, 0x01, 0x11, 0x00,
    ]);
    const dhtAc = Buffer.from([
      0xff, 0xc4, 0x00, 0x14, 0x10, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xe0,
    ]);
    const sosAc = Buffer.concat([
      Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x01, 0x3f, 0x10]),
      Buffer.alloc(8, 0x7f),
    ]);
    const dosJpg = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      dqt,
      sof2,
      dhtAc,
      ...Array.from({ length: 140 }, () => sosAc),
      Buffer.from([0xff, 0xd9]),
    ]);
    expect(validateImageBytes(dosJpg)).toEqual({
      ok: false,
      mimeType: "image/jpeg",
      detail: expect.stringMatching(/limit|scan/i),
    });

    // Real cwebp -preset text VP8 version 2 keyframe (color_space/clamping always read).
    const vp8Version2 = Buffer.from(
      "UklGRlwAAABXRUJQVlA4IFAAAACUAgCdASoQABAAAABMAAnQ9//T4/4ADA4HuWqC8AD++VJ9smJqxqi38wxF75U3vr6T1a4Sd/60zexXD7hJT5wtmiz/UT/hDEH/FLfmCEAAAA==",
      "base64",
    );
    expect(validateImageBytes(vp8Version2)).toEqual({
      ok: true,
      mimeType: "image/webp",
      width: 16,
      height: 16,
    });

    // Animated GIF with inter-block 0x00 padding must pass.
    const animGif = Buffer.from(
      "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",
      "base64",
    );
    expect(validateImageBytes(animGif)).toEqual({
      ok: true,
      mimeType: "image/gif",
      width: 16,
      height: 16,
    });
    expect(
      validateImageBytes(
        Buffer.concat([animGif.subarray(0, animGif.length - 1), Buffer.from([0x00, 0x3b])]),
      ).ok,
    ).toBe(true);

    // Three-component SOF0 with a scan covering only component 1 must be rejected.
    const partialFrameJpg = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      Buffer.concat([Buffer.from([0xff, 0xdb, 0x00, 0x43, 0x00]), Buffer.alloc(64, 16)]),
      Buffer.from([
        0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x01, 0x00, 0x01, 0x03, 0x01, 0x11, 0x00, 0x02, 0x11,
        0x00, 0x03, 0x11, 0x00,
      ]),
      Buffer.from([
        0xff, 0xc4, 0x00, 0x14, 0x00, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x00,
      ]),
      Buffer.from([
        0xff, 0xc4, 0x00, 0x14, 0x10, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x00,
      ]),
      Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x00]),
      Buffer.from([0xff, 0xd9]),
    ]);
    expect(validateImageBytes(partialFrameJpg)).toEqual({
      ok: false,
      mimeType: "image/jpeg",
      detail: expect.stringMatching(/incomplete JPEG frame/i),
    });

    // Malformed 1×1 VP8L with a 1-byte zero payload and truncated VP8 token partition must fail.
    const zeroPayloadVp8l = Buffer.concat([
      Buffer.from("RIFF"),
      Buffer.from([18, 0, 0, 0]),
      Buffer.from("WEBP"),
      Buffer.from("VP8L"),
      Buffer.from([6, 0, 0, 0]),
      Buffer.from([0x2f, 0, 0, 0, 0, 0x00]),
    ]);
    expect(validateImageBytes(zeroPayloadVp8l)).toEqual({
      ok: false,
      mimeType: "image/webp",
      detail: expect.stringMatching(/VP8L/i),
    });
    const truncatedVp8Tokens = Buffer.from(vp8Version2.subarray(0, vp8Version2.length - 20));
    truncatedVp8Tokens.writeUInt32LE(truncatedVp8Tokens.length - 8, 4);
    truncatedVp8Tokens.writeUInt32LE(truncatedVp8Tokens.length - 20, 16);
    expect(validateImageBytes(truncatedVp8Tokens)).toEqual({
      ok: false,
      mimeType: "image/webp",
      detail: expect.stringMatching(/VP8/i),
    });

    // Incomplete 2×1 GIF frame with only 1 decoded pixel before EOI must fail.
    const shortGif = Buffer.from([
      0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 2, 0, 1, 0, 0x80, 0, 0, 0, 0, 0, 255, 255, 255, 0x2c, 0,
      0, 0, 0, 2, 0, 1, 0, 0, 2, 2, 0x44, 0x01, 0x00, 0x3b,
    ]);
    expect(validateImageBytes(shortGif)).toEqual({
      ok: false,
      mimeType: "image/gif",
      detail: expect.stringMatching(/truncated GIF LZW/i),
    });

    // RLE8 BMP: valid stream passes, 1-byte truncated payload fails.
    const makeRle8Bmp = (rleData: Buffer) => {
      const header = Buffer.alloc(54 + 1024);
      header.write("BM", 0, "ascii");
      header.writeUInt32LE(header.length + rleData.length, 2);
      header.writeUInt32LE(header.length, 10);
      header.writeUInt32LE(40, 14);
      header.writeInt32LE(2, 18);
      header.writeInt32LE(2, 22);
      header.writeUInt16LE(1, 26);
      header.writeUInt16LE(8, 28);
      header.writeUInt32LE(1, 30);
      return Buffer.concat([header, rleData]);
    };
    expect(
      validateImageBytes(makeRle8Bmp(Buffer.from([2, 1, 0, 0, 2, 2, 0, 1])), {
        declaredMimeType: "image/bmp",
      }),
    ).toEqual({ ok: true, mimeType: "image/bmp", width: 2, height: 2 });
    expect(
      validateImageBytes(makeRle8Bmp(Buffer.from([0x01])), { declaredMimeType: "image/bmp" }),
    ).toEqual({
      ok: false,
      mimeType: "image/bmp",
      detail: expect.stringMatching(/truncated BMP RLE/i),
    });
    expect(
      validateImageBytes(makeRle8Bmp(Buffer.from([2, 1, 0, 0, 2, 2, 0])), {
        declaredMimeType: "image/bmp",
      }),
    ).toEqual({
      ok: false,
      mimeType: "image/bmp",
      detail: expect.stringMatching(/truncated BMP RLE/i),
    });

    // Canvas-bomb dimensions must be rejected for BMP RLE, GIF logical screens, and WebP VP8X.
    const rleBombHeader = Buffer.alloc(54 + 1024);
    rleBombHeader.write("BM", 0, "ascii");
    rleBombHeader.writeUInt32LE(rleBombHeader.length + 2, 2);
    rleBombHeader.writeUInt32LE(rleBombHeader.length, 10);
    rleBombHeader.writeUInt32LE(40, 14);
    rleBombHeader.writeInt32LE(100_000, 18);
    rleBombHeader.writeInt32LE(100_000, 22);
    rleBombHeader.writeUInt16LE(1, 26);
    rleBombHeader.writeUInt16LE(8, 28);
    rleBombHeader.writeUInt32LE(1, 30);
    expect(
      validateImageBytes(Buffer.concat([rleBombHeader, Buffer.from([0x00, 0x01])]), {
        declaredMimeType: "image/bmp",
      }),
    ).toEqual({
      ok: false,
      mimeType: "image/bmp",
      detail: expect.stringMatching(/oversized|invalid/i),
    });
    const gifCanvasBomb = Buffer.from(VALID_GIF_1X1);
    gifCanvasBomb.writeUInt16LE(65_535, 6);
    gifCanvasBomb.writeUInt16LE(65_535, 8);
    expect(validateImageBytes(gifCanvasBomb)).toEqual({
      ok: false,
      mimeType: "image/gif",
      detail: expect.stringMatching(/oversized/i),
    });

    // WebP VP8X canvas area > 2^32 - 1 must fail.
    const oversizedVp8x = Buffer.concat([
      Buffer.from("RIFF"),
      Buffer.from([22, 0, 0, 0]),
      Buffer.from("WEBP"),
      Buffer.from("VP8X"),
      Buffer.from([10, 0, 0, 0]),
      Buffer.from([0x00, 0, 0, 0, 0xff, 0xff, 0x00, 0xff, 0xff, 0x00]),
    ]);
    expect(validateImageBytes(oversizedVp8x)).toEqual({
      ok: false,
      mimeType: "image/webp",
      detail: expect.stringMatching(/canvas area/i),
    });

    // APNG with corrupted fdAT frame must fail even when default IDAT is valid.
    const pngChunkWithCrc = (type: string, data: Buffer) => {
      const buf = Buffer.alloc(12 + data.length);
      buf.writeUInt32BE(data.length, 0);
      buf.write(type, 4, "ascii");
      data.copy(buf, 8);
      buf.writeUInt32BE(NodeZlib.crc32(buf.subarray(4, 8 + data.length)), 8 + data.length);
      return buf;
    };
    const actl = Buffer.alloc(8);
    actl.writeUInt32BE(2, 0);
    const makeFctl = (seq: number) => {
      const f = Buffer.alloc(26);
      f.writeUInt32BE(seq, 0);
      f.writeUInt32BE(1, 4);
      f.writeUInt32BE(1, 8);
      return f;
    };
    const badFdat = Buffer.concat([Buffer.from([0, 0, 0, 2]), Buffer.from([0x78, 0x9c, 0xff])]);
    const validPngHead = makePng({ width: 1, height: 1 });
    const goodFdat = Buffer.concat([
      Buffer.from([0, 0, 0, 2]),
      NodeZlib.deflateSync(Buffer.from([0, 255, 0, 0, 255])),
    ]);
    const validApng = Buffer.concat([
      validPngHead.subarray(0, 33),
      pngChunkWithCrc("acTL", actl),
      pngChunkWithCrc("fcTL", makeFctl(0)),
      validPngHead.subarray(33, validPngHead.length - 12),
      pngChunkWithCrc("fcTL", makeFctl(1)),
      pngChunkWithCrc("fdAT", goodFdat),
      validPngHead.subarray(validPngHead.length - 12),
    ]);
    expect(validateImageBytes(validApng)).toEqual({
      ok: true,
      mimeType: "image/png",
      width: 1,
      height: 1,
    });
    const badApng = Buffer.concat([
      validPngHead.subarray(0, 33),
      pngChunkWithCrc("acTL", actl),
      pngChunkWithCrc("fcTL", makeFctl(0)),
      validPngHead.subarray(33, validPngHead.length - 12),
      pngChunkWithCrc("fcTL", makeFctl(1)),
      pngChunkWithCrc("fdAT", badFdat),
      validPngHead.subarray(validPngHead.length - 12),
    ]);
    expect(validateImageBytes(badApng)).toEqual({
      ok: false,
      mimeType: "image/png",
      detail: expect.stringMatching(/APNG fdAT/i),
    });

    // Indexed 1-bit PNG with 1 palette entry: pixel index 1 must fail, index 0 (even with 1 padding bits) passes.
    const makeIndexed1BitPng = (scanlineByte: number) => {
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(1, 0);
      ihdr.writeUInt32BE(1, 4);
      ihdr[8] = 1; // 1-bit
      ihdr[9] = 3; // indexed
      const plte = Buffer.from([255, 0, 0]); // 1 entry (valid index = 0 only)
      const idat = NodeZlib.deflateSync(Buffer.from([0x00, scanlineByte]));
      return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        pngChunkWithCrc("IHDR", ihdr),
        pngChunkWithCrc("PLTE", plte),
        pngChunkWithCrc("IDAT", idat),
        pngChunkWithCrc("IEND", Buffer.alloc(0)),
      ]);
    };
    expect(validateImageBytes(makeIndexed1BitPng(0x80))).toEqual({
      ok: false,
      mimeType: "image/png",
      detail: expect.stringMatching(/palette index/i),
    });
    expect(validateImageBytes(makeIndexed1BitPng(0x7f))).toEqual({
      ok: true,
      mimeType: "image/png",
      width: 1,
      height: 1,
    });

    // Indexed 8-bit PNG using Sub filter producing out-of-range index on pixel 1 must fail.
    const makeIndexed8BitSubPng = (secondDelta: number) => {
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(2, 0);
      ihdr.writeUInt32BE(1, 4);
      ihdr[8] = 8;
      ihdr[9] = 3;
      const plte = Buffer.from([0, 0, 0, 255, 255, 255]); // 2 entries: 0, 1
      const idat = NodeZlib.deflateSync(Buffer.from([0x01, 0x01, secondDelta]));
      return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        pngChunkWithCrc("IHDR", ihdr),
        pngChunkWithCrc("PLTE", plte),
        pngChunkWithCrc("IDAT", idat),
        pngChunkWithCrc("IEND", Buffer.alloc(0)),
      ]);
    };
    expect(validateImageBytes(makeIndexed8BitSubPng(0x01))).toEqual({
      ok: false,
      mimeType: "image/png",
      detail: expect.stringMatching(/palette index/i),
    });
    expect(validateImageBytes(makeIndexed8BitSubPng(0x00))).toEqual({
      ok: true,
      mimeType: "image/png",
      width: 2,
      height: 1,
    });

    // BMP declaring bfSize shorter than pixelOffset + pixelBytes must fail even when backing buffer is larger.
    const bmpShortDeclared = Buffer.alloc(64);
    bmpShortDeclared.write("BM", 0, "ascii");
    bmpShortDeclared.writeUInt32LE(56, 2); // 54 + 2 bytes, shorter than 1x1 24-bit 4-byte padded row
    bmpShortDeclared.writeUInt32LE(54, 10);
    bmpShortDeclared.writeUInt32LE(40, 14);
    bmpShortDeclared.writeInt32LE(1, 18);
    bmpShortDeclared.writeInt32LE(1, 22);
    bmpShortDeclared.writeUInt16LE(1, 26);
    bmpShortDeclared.writeUInt16LE(24, 28);
    expect(validateImageBytes(bmpShortDeclared, { declaredMimeType: "image/bmp" })).toEqual({
      ok: false,
      mimeType: "image/bmp",
      detail: expect.stringMatching(/truncated BMP pixel data/i),
    });

    // GIF LZW stream hitting EOF before emitting all frame pixels (and without EOI) must fail.
    const gifTruncatedNoEoi = Buffer.from([
      0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x02, 0x00, 0x02, 0x00, 0x80, 0x00, 0x00, 0x00, 0x00,
      0x00, 0xff, 0xff, 0xff, 0x2c, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x02, 0x00, 0x00, 0x02,
      // 1 byte of LZW data: clear(4) + 1 pixel (need 4), no EOI.
      0x01, 0x44, 0x00, 0x3b,
    ]);
    expect(validateImageBytes(gifTruncatedNoEoi)).toEqual({
      ok: false,
      mimeType: "image/gif",
      detail: expect.stringMatching(/missing EOI/i),
    });

    // Simple lossy VP8 advertising 16,383x16,383 (> 64M pixels) must fail before decoding.
    const oversizedVp8 = Buffer.concat([
      Buffer.from("RIFF"),
      Buffer.from([24, 0, 0, 0]),
      Buffer.from("WEBP"),
      Buffer.from("VP8 "),
      Buffer.from([12, 0, 0, 0]),
      Buffer.from([0x40, 0x00, 0x00, 0x9d, 0x01, 0x2a, 0xff, 0x3f, 0xff, 0x3f, 0x00, 0x00]),
    ]);
    expect(validateImageBytes(oversizedVp8)).toEqual({
      ok: false,
      mimeType: "image/webp",
      detail: expect.stringMatching(/exceeds|exceed/i),
    });

    // Animated WebP ANMF frame whose embedded VP8L dimensions mismatch frameW/frameH must fail.
    const vp8lChunk = VALID_WEBP_VP8L_1X1.subarray(12); // valid 1x1 VP8L chunk (with 8-byte header)
    const anmfPayload = Buffer.concat([
      Buffer.from([
        0,
        0,
        0, // frameX = 0
        0,
        0,
        0, // frameY = 0
        1,
        0,
        0, // frameW = 2 (mismatches 1x1 VP8L)
        1,
        0,
        0, // frameH = 2
        10,
        0,
        0, // duration
        0, // flags
      ]),
      vp8lChunk,
      vp8lChunk.length % 2 === 1 ? Buffer.from([0]) : Buffer.alloc(0),
    ]);
    const anmfHeader = Buffer.alloc(8);
    anmfHeader.write("ANMF", 0, "ascii");
    anmfHeader.writeUInt32LE(anmfPayload.length, 4);
    const vp8xAnimBody = Buffer.concat([
      Buffer.from("WEBP"),
      Buffer.from("VP8X"),
      Buffer.from([10, 0, 0, 0]),
      Buffer.from([0x02, 0, 0, 0, 1, 0, 0, 1, 0, 0]), // animation flag, 2x2 canvas
      Buffer.from("ANIM"),
      Buffer.from([6, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
      anmfHeader,
      anmfPayload,
    ]);
    const riffHdr = Buffer.alloc(8);
    riffHdr.write("RIFF", 0, "ascii");
    riffHdr.writeUInt32LE(vp8xAnimBody.length, 4);
    expect(validateImageBytes(Buffer.concat([riffHdr, vp8xAnimBody]))).toEqual({
      ok: false,
      mimeType: "image/webp",
      detail: expect.stringMatching(/ANMF.*match/i),
    });

    // Progressive JPEG with an AC-only scan (no DC scan) must fail.
    const acOnlyProgressive = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      Buffer.from([0xff, 0xdb, 0x00, 0x43, 0x00]),
      Buffer.alloc(64, 16),
      Buffer.from([0xff, 0xc2, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00]),
      Buffer.from([
        0xff, 0xc4, 0x00, 0x14, 0x10, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x00,
      ]),
      Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x01, 0x3f, 0x00]),
      Buffer.from([0x00]),
      Buffer.from([0xff, 0xd9]),
    ]);
    expect(validateImageBytes(acOnlyProgressive)).toEqual({
      ok: false,
      mimeType: "image/jpeg",
      detail: expect.stringMatching(/AC scan before DC scan/i),
    });

    // Corrupted ancillary tRNS chunk CRC must fail.
    const basePng = makePng({ width: 1, height: 1, colorType: 2, bitDepth: 8 });
    const badTrns = pngChunk("tRNS", Buffer.from([0, 10, 0, 20, 0, 30]));
    badTrns[badTrns.length - 1] = badTrns[badTrns.length - 1]! ^ 0x01;
    expect(
      validateImageBytes(Buffer.concat([basePng.subarray(0, 33), badTrns, basePng.subarray(33)])),
    ).toEqual({
      ok: false,
      mimeType: "image/png",
      detail: expect.stringMatching(/tRNS.*CRC/i),
    });

    // JPEG DQT containing a zero quantizer entry must fail.
    const zeroDqtJpg = Buffer.from(VALID_JPEG_1X1);
    const dqtIdx = zeroDqtJpg.indexOf(Buffer.from([0xff, 0xdb]));
    zeroDqtJpg[dqtIdx + 5] = 0;
    expect(validateImageBytes(zeroDqtJpg)).toEqual({
      ok: false,
      mimeType: "image/jpeg",
      detail: expect.stringMatching(/quantization table/i),
    });

    // JPEG SOS referencing undefined Huffman table selector 2 must not alias Annex K table 0.
    const badSelectorJpg = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      Buffer.from([0xff, 0xdb, 0x00, 0x43, 0x00]),
      Buffer.alloc(64, 16),
      Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00]),
      Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x20, 0x00, 0x3f, 0x00]),
      Buffer.from([0x00, 0xff, 0xd9]),
    ]);
    expect(validateImageBytes(badSelectorJpg)).toEqual({
      ok: false,
      mimeType: "image/jpeg",
      detail: expect.stringMatching(/Huffman table/i),
    });
  });
});
