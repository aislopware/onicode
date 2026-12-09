/**
 * Pure-TypeScript binary image validator (server/Node only via `node:zlib`).
 */
import * as NodeZlib from "node:zlib";
import { validateVp8Chunk, validateVp8lChunk, validateVp8lStream } from "./imageValidationWebp.ts";

export type ValidatedImageMimeType =
  | "image/png"
  | "image/jpeg"
  | "image/webp"
  | "image/gif"
  | "image/bmp";

export type ImageValidationResult =
  | {
      readonly ok: true;
      readonly mimeType: ValidatedImageMimeType;
      readonly width: number;
      readonly height: number;
    }
  | {
      readonly ok: false;
      /** Format inferred from leading signature bytes when recognized, else null. */
      readonly mimeType: ValidatedImageMimeType | null;
      readonly detail: string;
    };

export interface ImageValidationOptions {
  readonly declaredMimeType?: string | undefined;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const PNG_MAX_DIMENSION = 0x7fffffff;
/** Covers up to ~33 MP RGBA (~128 MiB) while bounding synchronous inflate work and RAM. */
const MAX_PNG_DECODED_BYTES = 128 * 1024 * 1024;
/** Caps JPEG scan work and progressive coefficient bitmasks (~256M pixels at 4:4:4). */
const MAX_JPEG_BLOCKS = 4_000_000;
/** Bounds multi-scan progressive JPEG event-loop work (libjpeg-turbo default is 500; real images use <32). */
const MAX_JPEG_SCANS = 128;
const MAX_JPEG_WORK_UNITS = 64_000_000;
const MAX_IMAGE_CANVAS_PIXELS = 64_000_000;
const MAX_GIF_PIXELS = MAX_IMAGE_CANVAS_PIXELS;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i += 1) {
    c = CRC32_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

const dataView = (bytes: Uint8Array) =>
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

const ascii = (bytes: Uint8Array, start: number, end: number): string => {
  let out = "";
  for (let i = start; i < end; i += 1) {
    out += String.fromCharCode(bytes[i]!);
  }
  return out;
};

const fail = (
  mimeType: ValidatedImageMimeType | null,
  detail: string,
): Extract<ImageValidationResult, { readonly ok: false }> => ({
  ok: false,
  mimeType,
  detail,
});

function pngSamplesPerPixel(colorType: number, bitDepth: number): number | null {
  switch (colorType) {
    case 0:
      return bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8 || bitDepth === 16
        ? 1
        : null;
    case 2:
      return bitDepth === 8 || bitDepth === 16 ? 3 : null;
    case 3:
      return bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8 ? 1 : null;
    case 4:
      return bitDepth === 8 || bitDepth === 16 ? 2 : null;
    case 6:
      return bitDepth === 8 || bitDepth === 16 ? 4 : null;
    default:
      return null;
  }
}

const ADAM7_START_ROW = [0, 0, 4, 0, 2, 0, 1] as const;
const ADAM7_START_COL = [0, 4, 0, 2, 0, 1, 0] as const;
const ADAM7_ROW_STEP = [8, 8, 8, 4, 4, 2, 2] as const;
const ADAM7_COL_STEP = [8, 8, 4, 4, 2, 2, 1] as const;

interface PngPassLayout {
  readonly width: number;
  readonly rows: number;
  readonly stride: number;
}

function pngExpectedLayout(
  width: number,
  height: number,
  bitsPerPixel: number,
  interlace: number,
): { readonly totalBytes: bigint; readonly passes: ReadonlyArray<PngPassLayout> } {
  const bpp = BigInt(bitsPerPixel);
  if (interlace === 0) {
    const rowBytes = (BigInt(width) * bpp + 7n) / 8n;
    const stride = 1n + rowBytes;
    const totalBytes = BigInt(height) * stride;
    return {
      totalBytes,
      passes:
        totalBytes <= BigInt(MAX_PNG_DECODED_BYTES)
          ? [{ width, rows: height, stride: Number(stride) }]
          : [],
    };
  }
  let totalBytes = 0n;
  const passes: Array<PngPassLayout> = [];
  for (let pass = 0; pass < 7; pass += 1) {
    const startCol = ADAM7_START_COL[pass]!;
    const startRow = ADAM7_START_ROW[pass]!;
    const colStep = ADAM7_COL_STEP[pass]!;
    const rowStep = ADAM7_ROW_STEP[pass]!;
    const passWidth = width > startCol ? Math.floor((width - startCol + colStep - 1) / colStep) : 0;
    const passHeight =
      height > startRow ? Math.floor((height - startRow + rowStep - 1) / rowStep) : 0;
    if (passWidth === 0 || passHeight === 0) continue;
    const stride = 1n + (BigInt(passWidth) * bpp + 7n) / 8n;
    totalBytes += BigInt(passHeight) * stride;
    if (totalBytes <= BigInt(MAX_PNG_DECODED_BYTES)) {
      passes.push({ width: passWidth, rows: passHeight, stride: Number(stride) });
    }
  }
  return { totalBytes, passes };
}

function pngPaethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function unfilterPngRowBpp1(
  filterType: number,
  inflated: Buffer,
  rowDataOffset: number,
  rowDataBytes: number,
  prev: Uint8Array,
  curr: Uint8Array,
  hasPrev: boolean,
): void {
  switch (filterType) {
    case 0:
      for (let i = 0; i < rowDataBytes; i += 1) {
        curr[i] = inflated[rowDataOffset + i]!;
      }
      return;
    case 1:
      for (let i = 0; i < rowDataBytes; i += 1) {
        const a = i > 0 ? curr[i - 1]! : 0;
        curr[i] = (inflated[rowDataOffset + i]! + a) & 0xff;
      }
      return;
    case 2:
      for (let i = 0; i < rowDataBytes; i += 1) {
        const b = hasPrev ? prev[i]! : 0;
        curr[i] = (inflated[rowDataOffset + i]! + b) & 0xff;
      }
      return;
    case 3:
      for (let i = 0; i < rowDataBytes; i += 1) {
        const a = i > 0 ? curr[i - 1]! : 0;
        const b = hasPrev ? prev[i]! : 0;
        curr[i] = (inflated[rowDataOffset + i]! + ((a + b) >>> 1)) & 0xff;
      }
      return;
    case 4:
      for (let i = 0; i < rowDataBytes; i += 1) {
        const a = i > 0 ? curr[i - 1]! : 0;
        const b = hasPrev ? prev[i]! : 0;
        const c = hasPrev && i > 0 ? prev[i - 1]! : 0;
        curr[i] = (inflated[rowDataOffset + i]! + pngPaethPredictor(a, b, c)) & 0xff;
      }
      return;
  }
}

function validateIndexedRowPaletteBounds(
  row: Uint8Array,
  width: number,
  bitDepth: number,
  plteEntries: number,
): boolean {
  if (bitDepth === 8) {
    for (let x = 0; x < width; x += 1) {
      if (row[x]! >= plteEntries) return false;
    }
    return true;
  }
  if (bitDepth === 4) {
    for (let x = 0; x < width; x += 1) {
      const byte = row[x >>> 1]!;
      const index = (x & 1) === 0 ? byte >>> 4 : byte & 0x0f;
      if (index >= plteEntries) return false;
    }
    return true;
  }
  if (bitDepth === 2) {
    for (let x = 0; x < width; x += 1) {
      const shift = 6 - ((x & 3) << 1);
      if (((row[x >>> 2]! >>> shift) & 0x03) >= plteEntries) return false;
    }
    return true;
  }
  // Only reached for bitDepth === 1 when plteEntries === 1 (all real pixel bits must be 0).
  const fullBytes = width >>> 3;
  for (let i = 0; i < fullBytes; i += 1) {
    if (row[i]! !== 0) return false;
  }
  const remBits = width & 7;
  if (remBits > 0) {
    const mask = (0xff << (8 - remBits)) & 0xff;
    if ((row[fullBytes]! & mask) !== 0) return false;
  }
  return true;
}

function validatePngImageStream(
  chunks: ReadonlyArray<Uint8Array>,
  totalBytes: number,
  width: number,
  height: number,
  bitsPerPixel: number,
  interlace: number,
  remainingBudget: { bytes: number; pixels: number },
  label: string,
  plteEntries?: number,
): string | null {
  const framePixels = BigInt(width) * BigInt(height);
  if (framePixels > BigInt(remainingBudget.pixels)) {
    return `${label} decoded dimensions exceed safety limit`;
  }
  const layout = pngExpectedLayout(width, height, bitsPerPixel, interlace);
  if (layout.totalBytes > BigInt(remainingBudget.bytes)) {
    return `${label} decoded dimensions exceed safety limit`;
  }
  const expectedBytes = Number(layout.totalBytes);
  remainingBudget.pixels -= Number(framePixels);
  remainingBudget.bytes -= expectedBytes;
  const compressed = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalBytes);
  let inflated: Buffer;
  try {
    // Allow benign trailing inflated padding bytes (tolerated by libpng) while capping memory.
    inflated = NodeZlib.inflateSync(compressed, {
      maxOutputLength: Math.min(expectedBytes + 4096, MAX_PNG_DECODED_BYTES),
    });
  } catch {
    return `corrupted or truncated ${label} image stream (zlib inflate failed)`;
  }
  if (inflated.byteLength < expectedBytes) {
    return `truncated ${label} scanlines (decoded ${inflated.byteLength} of ${expectedBytes} bytes)`;
  }
  const checkPalette = plteEntries !== undefined && plteEntries < 1 << bitsPerPixel;
  let scanOffset = 0;
  for (const pass of layout.passes) {
    const rowDataBytes = pass.stride - 1;
    let prev = checkPalette ? new Uint8Array(rowDataBytes) : null;
    let curr = checkPalette ? new Uint8Array(rowDataBytes) : null;
    for (let row = 0; row < pass.rows; row += 1) {
      const filterType = inflated[scanOffset]!;
      if (filterType > 4) {
        return `corrupted ${label} scanline filter type`;
      }
      if (checkPalette && prev !== null && curr !== null) {
        unfilterPngRowBpp1(filterType, inflated, scanOffset + 1, rowDataBytes, prev, curr, row > 0);
        if (!validateIndexedRowPaletteBounds(curr, pass.width, bitsPerPixel, plteEntries)) {
          return `corrupted ${label} palette index out of range`;
        }
        const swap = prev;
        prev = curr;
        curr = swap;
      }
      scanOffset += pass.stride;
    }
  }
  return null;
}

function validatePng(bytes: Uint8Array): ImageValidationResult {
  if (bytes.length < 33) {
    return fail("image/png", "truncated PNG (smaller than minimum PNG structure)");
  }
  const view = dataView(bytes);
  let offset: number = PNG_SIGNATURE.length;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let samples = 0;
  let sawIhdr = false;
  let sawPlte = false;
  let plteEntries = 0;
  let sawIdat = false;
  let endedIdat = false;
  let sawIend = false;
  const idatChunks: Array<Uint8Array> = [];
  let totalIdatBytes = 0;
  // APNG frame validation state (only active when acTL/fcTL/fdAT chunks are present).
  let actlFrames: number | null = null;
  let expectedApngSeq = 0;
  let apngFrameCount = 0;
  const apngFrames: Array<{
    readonly width: number;
    readonly height: number;
    readonly chunks: Array<Uint8Array>;
    totalBytes: number;
  }> = [];
  let activeApngFrame: {
    readonly width: number;
    readonly height: number;
    readonly chunks: Array<Uint8Array>;
    totalBytes: number;
  } | null = null;
  let sawFctlBeforeIdat = false;

  while (offset < bytes.length) {
    if (offset + 12 > bytes.length) {
      return fail("image/png", "truncated PNG chunk header");
    }
    const chunkLength = view.getUint32(offset);
    if (chunkLength > PNG_MAX_DIMENSION) {
      return fail("image/png", "invalid PNG chunk length");
    }
    for (let i = offset + 4; i < offset + 8; i += 1) {
      const ch = bytes[i]!;
      if (!((ch >= 0x41 && ch <= 0x5a) || (ch >= 0x61 && ch <= 0x7a))) {
        return fail("image/png", "invalid PNG chunk type");
      }
    }
    const type = ascii(bytes, offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkLength;
    const chunkEnd = dataEnd + 4;
    if (chunkEnd > bytes.length) {
      return fail("image/png", `truncated PNG ${type} chunk (expected ${chunkLength} bytes)`);
    }
    const isCritical = (bytes[offset + 4]! & 0x20) === 0;
    const expectedCrc = view.getUint32(dataEnd);
    const actualCrc = crc32(bytes, offset + 4, dataEnd);
    if (expectedCrc !== actualCrc) {
      return fail("image/png", `corrupted PNG ${type} chunk (CRC mismatch)`);
    }
    if (!sawIhdr) {
      if (type !== "IHDR") return fail("image/png", "missing PNG IHDR chunk");
      if (chunkLength !== 13) return fail("image/png", "invalid PNG IHDR chunk length");
      width = view.getUint32(dataStart);
      height = view.getUint32(dataStart + 4);
      bitDepth = bytes[dataStart + 8]!;
      colorType = bytes[dataStart + 9]!;
      const compression = bytes[dataStart + 10]!;
      const filter = bytes[dataStart + 11]!;
      interlace = bytes[dataStart + 12]!;
      if (width === 0 || width > PNG_MAX_DIMENSION || height === 0 || height > PNG_MAX_DIMENSION) {
        return fail("image/png", "invalid PNG dimensions");
      }
      const resolvedSamples = pngSamplesPerPixel(colorType, bitDepth);
      if (resolvedSamples === null) {
        return fail("image/png", `invalid PNG color type ${colorType} / bit depth ${bitDepth}`);
      }
      if (compression !== 0 || filter !== 0 || (interlace !== 0 && interlace !== 1)) {
        return fail("image/png", "unsupported PNG header method");
      }
      samples = resolvedSamples;
      sawIhdr = true;
    } else if (type === "IHDR") {
      return fail("image/png", "duplicate PNG IHDR chunk");
    } else if (type === "PLTE") {
      if (sawPlte || sawIdat || colorType === 0 || colorType === 4) {
        return fail("image/png", "misplaced or duplicate PNG PLTE chunk");
      }
      const maxEntries = colorType === 3 ? 1 << bitDepth : 256;
      if (chunkLength === 0 || chunkLength % 3 !== 0 || chunkLength > maxEntries * 3) {
        return fail("image/png", "invalid PNG PLTE chunk length");
      }
      sawPlte = true;
      plteEntries = chunkLength / 3;
    } else if (type === "IDAT") {
      if (endedIdat) return fail("image/png", "non-contiguous PNG IDAT chunks");
      sawIdat = true;
      if (chunkLength > 0) {
        idatChunks.push(bytes.subarray(dataStart, dataEnd));
        totalIdatBytes += chunkLength;
      }
    } else if (type === "IEND") {
      if (chunkLength !== 0) return fail("image/png", "invalid PNG IEND chunk length");
      sawIend = true;
      break;
    } else if (isCritical) {
      return fail("image/png", `unsupported critical PNG ${type} chunk`);
    } else {
      if (sawIdat) endedIdat = true;
      if (type === "acTL") {
        if (actlFrames !== null || sawIdat || chunkLength !== 8) {
          return fail("image/png", "invalid APNG acTL chunk");
        }
        const numFrames = view.getUint32(dataStart);
        if (numFrames === 0 || numFrames > 10_000) {
          return fail("image/png", "invalid APNG frame count");
        }
        actlFrames = numFrames;
      } else if (type === "fcTL") {
        if (actlFrames === null || chunkLength !== 26) {
          return fail("image/png", "invalid APNG fcTL chunk");
        }
        const seq = view.getUint32(dataStart);
        if (seq !== expectedApngSeq) {
          return fail("image/png", "out-of-order APNG sequence number");
        }
        expectedApngSeq += 1;
        const fw = view.getUint32(dataStart + 4);
        const fh = view.getUint32(dataStart + 8);
        const fx = view.getUint32(dataStart + 12);
        const fy = view.getUint32(dataStart + 16);
        const disposeOp = bytes[dataStart + 24]!;
        const blendOp = bytes[dataStart + 25]!;
        if (
          fw === 0 ||
          fh === 0 ||
          fx + fw > width ||
          fy + fh > height ||
          disposeOp > 2 ||
          blendOp > 1
        ) {
          return fail("image/png", "invalid APNG fcTL frame bounds");
        }
        apngFrameCount += 1;
        if (!sawIdat) {
          if (sawFctlBeforeIdat || fw !== width || fh !== height || fx !== 0 || fy !== 0) {
            return fail("image/png", "invalid APNG default frame fcTL");
          }
          sawFctlBeforeIdat = true;
        } else {
          if (activeApngFrame !== null && activeApngFrame.totalBytes === 0) {
            return fail("image/png", "APNG frame missing fdAT image data");
          }
          activeApngFrame = { width: fw, height: fh, chunks: [], totalBytes: 0 };
          apngFrames.push(activeApngFrame);
        }
      } else if (type === "fdAT") {
        if (actlFrames === null || !sawIdat || activeApngFrame === null || chunkLength < 5) {
          return fail("image/png", "invalid APNG fdAT chunk");
        }
        const seq = view.getUint32(dataStart);
        if (seq !== expectedApngSeq) {
          return fail("image/png", "out-of-order APNG fdAT sequence number");
        }
        expectedApngSeq += 1;
        const payloadLen = chunkLength - 4;
        activeApngFrame.chunks.push(bytes.subarray(dataStart + 4, dataEnd));
        activeApngFrame.totalBytes += payloadLen;
      }
    }
    offset = chunkEnd;
  }

  if (!sawIhdr) return fail("image/png", "missing PNG IHDR chunk");
  if (!sawIend) return fail("image/png", "truncated PNG (missing IEND chunk)");
  if (colorType === 3 && !sawPlte) return fail("image/png", "missing PNG PLTE palette chunk");
  if (totalIdatBytes === 0) return fail("image/png", "missing PNG IDAT image data");
  if (actlFrames !== null) {
    if (apngFrameCount !== actlFrames) {
      return fail("image/png", "truncated APNG (missing animation frames)");
    }
    if (activeApngFrame !== null && activeApngFrame.totalBytes === 0) {
      return fail("image/png", "APNG frame missing fdAT image data");
    }
  }

  const budget = { bytes: MAX_PNG_DECODED_BYTES, pixels: MAX_IMAGE_CANVAS_PIXELS };
  const indexedPaletteEntries = colorType === 3 ? plteEntries : undefined;
  const idatError = validatePngImageStream(
    idatChunks,
    totalIdatBytes,
    width,
    height,
    samples * bitDepth,
    interlace,
    budget,
    "PNG",
    indexedPaletteEntries,
  );
  if (idatError !== null) return fail("image/png", idatError);
  for (const frame of apngFrames) {
    const frameError = validatePngImageStream(
      frame.chunks,
      frame.totalBytes,
      frame.width,
      frame.height,
      samples * bitDepth,
      interlace,
      budget,
      "APNG fdAT",
      indexedPaletteEntries,
    );
    if (frameError !== null) return fail("image/png", frameError);
  }
  return { ok: true, mimeType: "image/png", width, height };
}

interface JpegHuffmanTable {
  readonly minCode: Int32Array;
  readonly maxCode: Int32Array;
  readonly valPtr: Int32Array;
  readonly values: Uint8Array;
}

interface JpegComponent {
  readonly id: number;
  readonly h: number;
  readonly v: number;
  readonly qTable: number;
  readonly blocksPerLine: number;
  readonly blocksPerColumn: number;
  readonly totalBlocks: number;
  readonly coefBits: Int8Array;
  nonZeroMask?: Uint8Array;
}

interface JpegFrame {
  readonly sofMarker: number;
  readonly precision: number;
  readonly width: number;
  readonly height: number;
  readonly maxH: number;
  readonly maxV: number;
  readonly mcusX: number;
  readonly mcusY: number;
  readonly components: ReadonlyArray<JpegComponent>;
}

function buildJpegHuffmanTable(
  counts: Uint8Array,
  values: Uint8Array,
): JpegHuffmanTable | undefined {
  const minCode = new Int32Array(17);
  const maxCode = new Int32Array(17).fill(-1);
  const valPtr = new Int32Array(17);
  let code = 0;
  let index = 0;
  for (let len = 1; len <= 16; len += 1) {
    const count = counts[len - 1]!;
    if (count > 0) {
      valPtr[len] = index;
      minCode[len] = code;
      code += count;
      maxCode[len] = code - 1;
      index += count;
    }
    if (code > 1 << len) return undefined;
    code <<= 1;
  }
  return { minCode, maxCode, valPtr, values };
}

// ITU-T T.81 Annex K.3 standard tables used as fallback for MJPEG frames that omit DHT.
const STD_JPEG_DC_TABLES: ReadonlyArray<JpegHuffmanTable> = [
  buildJpegHuffmanTable(
    Uint8Array.from([0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0]),
    Uint8Array.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]),
  )!,
  buildJpegHuffmanTable(
    Uint8Array.from([0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0]),
    Uint8Array.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]),
  )!,
];
const STD_JPEG_AC_TABLES: ReadonlyArray<JpegHuffmanTable> = [
  buildJpegHuffmanTable(
    Uint8Array.from([0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 125]),
    Uint8Array.from([
      0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61,
      0x07, 0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xa1, 0x08, 0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52,
      0xd1, 0xf0, 0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0a, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x25,
      0x26, 0x27, 0x28, 0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45,
      0x46, 0x47, 0x48, 0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64,
      0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x83,
      0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99,
      0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6,
      0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3,
      0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8,
      0xe9, 0xea, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa,
    ]),
  )!,
  buildJpegHuffmanTable(
    Uint8Array.from([0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 119]),
    Uint8Array.from([
      0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21, 0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61,
      0x71, 0x13, 0x22, 0x32, 0x81, 0x08, 0x14, 0x42, 0x91, 0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33,
      0x52, 0xf0, 0x15, 0x62, 0x72, 0xd1, 0x0a, 0x16, 0x24, 0x34, 0xe1, 0x25, 0xf1, 0x17, 0x18,
      0x19, 0x1a, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44,
      0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63,
      0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a,
      0x82, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97,
      0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4,
      0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca,
      0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7,
      0xe8, 0xe9, 0xea, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa,
    ]),
  )!,
];

class JpegBitReader {
  offset: number;
  private bitBuffer = 0;
  private bitsLeft = 0;
  private pendingMarker: number | null = null;
  private readonly bytes: Uint8Array;

  constructor(bytes: Uint8Array, startOffset: number) {
    this.bytes = bytes;
    this.offset = startOffset;
  }

  private fillByte(): boolean {
    if (this.pendingMarker !== null || this.offset >= this.bytes.length) return false;
    const byte = this.bytes[this.offset]!;
    if (byte !== 0xff) {
      this.offset += 1;
      this.bitBuffer = (this.bitBuffer << 8) | byte;
      this.bitsLeft += 8;
      return true;
    }
    if (this.offset + 1 >= this.bytes.length) {
      this.offset = this.bytes.length;
      return false;
    }
    // Only a single 0xFF followed by 0x00 is byte-stuffed data (ITU-T T.81 §B.1.1.2).
    if (this.bytes[this.offset + 1] === 0x00) {
      this.offset += 2;
      this.bitBuffer = (this.bitBuffer << 8) | 0xff;
      this.bitsLeft += 8;
      return true;
    }
    let next = this.offset + 1;
    while (next < this.bytes.length && this.bytes[next] === 0xff) next += 1;
    if (next >= this.bytes.length) {
      this.offset = this.bytes.length;
      return false;
    }
    const code = this.bytes[next]!;
    if (code === 0x00) {
      // 0xFF 0xFF 0x00 is malformed entropy data; stop reading so decoding fails.
      this.offset = next;
      return false;
    }
    // Non-zero marker ends the current entropy segment; keep offset pointing at 0xFF <code>.
    this.offset = next - 1;
    this.pendingMarker = code;
    return false;
  }

  readBits(count: number): number {
    if (count === 0) return 0;
    while (this.bitsLeft < count) {
      if (!this.fillByte()) return -1;
    }
    this.bitsLeft -= count;
    return (this.bitBuffer >>> this.bitsLeft) & ((1 << count) - 1);
  }

  decodeHuffman(table: JpegHuffmanTable): number {
    let code = 0;
    for (let len = 1; len <= 16; len += 1) {
      if (this.bitsLeft === 0 && !this.fillByte()) return -1;
      this.bitsLeft -= 1;
      code = (code << 1) | ((this.bitBuffer >>> this.bitsLeft) & 1);
      if (code <= table.maxCode[len]!) {
        const index = table.valPtr[len]! + (code - table.minCode[len]!);
        return index >= 0 && index < table.values.length ? table.values[index]! : -1;
      }
    }
    return -1;
  }

  consumeRestart(expectedRst: number): boolean {
    this.bitBuffer = 0;
    this.bitsLeft = 0;
    if (this.pendingMarker === null) {
      // Tolerate bounded pad bytes before RSTm (matching libjpeg resync behavior).
      let skipped = 0;
      while (this.offset < this.bytes.length && skipped < 16) {
        if (this.bytes[this.offset] !== 0xff) {
          this.offset += 1;
          skipped += 1;
          continue;
        }
        if (this.offset + 1 >= this.bytes.length) return false;
        const next = this.bytes[this.offset + 1]!;
        if (next === 0x00) {
          this.offset += 2;
          skipped += 2;
          continue;
        }
        if (next === 0xff) {
          this.offset += 1;
          continue;
        }
        this.pendingMarker = next;
        break;
      }
    }
    if (this.pendingMarker === null || this.pendingMarker < 0xd0 || this.pendingMarker > 0xd7) {
      return false;
    }
    // Accept exact expected RSTm (and libjpeg-style resync if encoder drifted mod 8).
    void expectedRst;
    this.offset += 2;
    this.pendingMarker = null;
    return true;
  }

  /** Advance past trailing scan pad/extraneous bytes (libjpeg JWRN_EXTRANEOUS_DATA) to the next non-RST marker. */
  finishScan(): number | null {
    this.bitBuffer = 0;
    this.bitsLeft = 0;
    if (this.pendingMarker !== null) {
      if (this.pendingMarker >= 0xd0 && this.pendingMarker <= 0xd7) {
        this.offset += 2;
        this.pendingMarker = null;
      } else {
        return this.offset;
      }
    }
    while (this.offset < this.bytes.length) {
      if (this.bytes[this.offset] !== 0xff) {
        this.offset += 1;
        continue;
      }
      if (this.offset + 1 >= this.bytes.length) return null;
      if (this.bytes[this.offset + 1] === 0x00) {
        this.offset += 2;
        continue;
      }
      let next = this.offset + 1;
      while (next < this.bytes.length && this.bytes[next] === 0xff) next += 1;
      if (next >= this.bytes.length) return null;
      const code = this.bytes[next]!;
      if (code === 0x00 || (code >= 0xd0 && code <= 0xd7)) {
        this.offset = next + 1;
        continue;
      }
      return next - 1;
    }
    return null;
  }
}

function setCoeffNonZero(mask: Uint8Array, blockIndex: number, coeff: number): void {
  const bit = blockIndex * 64 + coeff;
  mask[bit >>> 3] = mask[bit >>> 3]! | (1 << (bit & 7));
}

function isCoeffNonZero(mask: Uint8Array, blockIndex: number, coeff: number): boolean {
  const bit = blockIndex * 64 + coeff;
  return (mask[bit >>> 3]! & (1 << (bit & 7))) !== 0;
}

function decodeSequentialScan(input: {
  readonly reader: JpegBitReader;
  readonly frame: JpegFrame;
  readonly scanComponents: ReadonlyArray<{
    readonly component: JpegComponent;
    readonly dcTable: JpegHuffmanTable;
    readonly acTable: JpegHuffmanTable;
  }>;
  readonly restartInterval: number;
}): string | null {
  const { reader, frame, scanComponents, restartInterval } = input;
  const interleaved = scanComponents.length > 1;
  const totalMcus = interleaved
    ? frame.mcusX * frame.mcusY
    : scanComponents[0]!.component.totalBlocks;
  const maxDcCategory = frame.precision + 3;
  const maxAcCategory = frame.precision + 2;
  let mcusUntilRestart = restartInterval;
  let nextRst = 0;

  for (let mcu = 0; mcu < totalMcus; mcu += 1) {
    if (restartInterval > 0 && mcusUntilRestart === 0) {
      if (!reader.consumeRestart(nextRst)) {
        return "corrupted JPEG scan (missing or unexpected restart marker)";
      }
      nextRst = (nextRst + 1) & 7;
      mcusUntilRestart = restartInterval;
    }
    for (const sc of scanComponents) {
      const blocks = interleaved ? sc.component.h * sc.component.v : 1;
      for (let b = 0; b < blocks; b += 1) {
        const dcCategory = reader.decodeHuffman(sc.dcTable);
        if (dcCategory < 0 || dcCategory > maxDcCategory) {
          return "corrupted or truncated JPEG DC Huffman stream";
        }
        if (dcCategory > 0 && reader.readBits(dcCategory) < 0) {
          return "truncated JPEG DC coefficient data";
        }
        let k = 1;
        while (k < 64) {
          const rs = reader.decodeHuffman(sc.acTable);
          if (rs < 0) return "corrupted or truncated JPEG AC Huffman stream";
          if (rs === 0x00) break;
          const run = rs >>> 4;
          const size = rs & 0x0f;
          if (size === 0) {
            if (run !== 15) return "invalid JPEG AC symbol";
            k += 16;
            if (k > 64) return "JPEG AC coefficient index overflow";
            continue;
          }
          if (size > maxAcCategory) return "invalid JPEG AC coefficient size";
          k += run;
          if (k >= 64) return "JPEG AC coefficient index overflow";
          if (reader.readBits(size) < 0) return "truncated JPEG AC coefficient data";
          k += 1;
        }
      }
    }
    if (restartInterval > 0) mcusUntilRestart -= 1;
  }
  return null;
}

function decodeProgressiveScan(input: {
  readonly reader: JpegBitReader;
  readonly frame: JpegFrame;
  readonly scanComponents: ReadonlyArray<{
    readonly component: JpegComponent;
    readonly dcTable: JpegHuffmanTable | undefined;
    readonly acTable: JpegHuffmanTable | undefined;
  }>;
  readonly ss: number;
  readonly se: number;
  readonly ah: number;
  readonly restartInterval: number;
}): string | null {
  const { reader, frame, scanComponents, ss, se, ah, restartInterval } = input;
  const interleaved = scanComponents.length > 1;
  const maxDcCategory = frame.precision + 3;
  const maxAcCategory = frame.precision + 2;
  let mcusUntilRestart = restartInterval;
  let nextRst = 0;
  let eobRun = 0;

  if (ss === 0) {
    const totalMcus = interleaved
      ? frame.mcusX * frame.mcusY
      : scanComponents[0]!.component.totalBlocks;
    for (let mcu = 0; mcu < totalMcus; mcu += 1) {
      if (restartInterval > 0 && mcusUntilRestart === 0) {
        if (!reader.consumeRestart(nextRst)) {
          return "corrupted progressive JPEG DC scan (missing restart marker)";
        }
        nextRst = (nextRst + 1) & 7;
        mcusUntilRestart = restartInterval;
      }
      for (const sc of scanComponents) {
        const blocks = interleaved ? sc.component.h * sc.component.v : 1;
        for (let b = 0; b < blocks; b += 1) {
          if (ah === 0) {
            if (sc.dcTable === undefined) return "missing JPEG DC Huffman table";
            const dcCategory = reader.decodeHuffman(sc.dcTable);
            if (dcCategory < 0 || dcCategory > maxDcCategory) {
              return "corrupted or truncated progressive JPEG DC stream";
            }
            if (dcCategory > 0 && reader.readBits(dcCategory) < 0) {
              return "truncated progressive JPEG DC data";
            }
          } else if (reader.readBits(1) < 0) {
            return "truncated progressive JPEG DC refinement data";
          }
        }
      }
      if (restartInterval > 0) mcusUntilRestart -= 1;
    }
    return null;
  }

  // Progressive AC scans always carry a single component (ITU-T T.81 G.1.1.1.2).
  const sc = scanComponents[0]!;
  if (sc.acTable === undefined) return "missing JPEG AC Huffman table";
  const comp = sc.component;
  comp.nonZeroMask ??= new Uint8Array(comp.totalBlocks * 8);
  const mask = comp.nonZeroMask;

  for (let block = 0; block < comp.totalBlocks; block += 1) {
    if (restartInterval > 0 && mcusUntilRestart === 0) {
      // Reset EOB run at restart interval boundary (matching libjpeg).
      eobRun = 0;
      if (!reader.consumeRestart(nextRst)) {
        return "corrupted progressive JPEG AC scan (missing restart marker)";
      }
      nextRst = (nextRst + 1) & 7;
      mcusUntilRestart = restartInterval;
    }
    if (ah === 0) {
      if (eobRun > 0) {
        eobRun -= 1;
      } else {
        let k = ss;
        while (k <= se) {
          const rs = reader.decodeHuffman(sc.acTable);
          if (rs < 0) return "corrupted or truncated progressive JPEG AC stream";
          const run = rs >>> 4;
          const size = rs & 0x0f;
          if (size === 0) {
            if (run === 15) {
              k += 16;
              if (k > se + 1) return "progressive JPEG AC index overflow";
            } else {
              const extra = run > 0 ? reader.readBits(run) : 0;
              if (extra < 0) return "truncated progressive JPEG EOB run";
              eobRun = (1 << run) + extra - 1;
              break;
            }
          } else {
            if (size > maxAcCategory) return "invalid progressive JPEG AC coefficient size";
            k += run;
            if (k > se) return "progressive JPEG AC index overflow";
            if (reader.readBits(size) < 0) return "truncated progressive JPEG AC data";
            setCoeffNonZero(mask, block, k);
            k += 1;
          }
        }
      }
    } else {
      let k = ss;
      if (eobRun > 0) {
        for (; k <= se; k += 1) {
          if (isCoeffNonZero(mask, block, k) && reader.readBits(1) < 0) {
            return "truncated progressive JPEG AC refinement bit";
          }
        }
        eobRun -= 1;
      } else {
        while (k <= se) {
          const rs = reader.decodeHuffman(sc.acTable);
          if (rs < 0) return "corrupted or truncated progressive JPEG AC refinement stream";
          const run = rs >>> 4;
          const size = rs & 0x0f;
          let zerosToSkip = run;
          let newNonZero = false;
          if (size === 0) {
            if (run < 15) {
              const extra = run > 0 ? reader.readBits(run) : 0;
              if (extra < 0) return "truncated progressive JPEG AC refinement EOB run";
              eobRun = (1 << run) + extra - 1;
              for (; k <= se; k += 1) {
                if (isCoeffNonZero(mask, block, k) && reader.readBits(1) < 0) {
                  return "truncated progressive JPEG AC refinement bit";
                }
              }
              break;
            }
            // ZRL in AC refinement skips 16 zero-valued coefficients while refining non-zero ones.
            zerosToSkip = 15;
          } else if (size === 1) {
            if (reader.readBits(1) < 0) return "truncated progressive JPEG AC sign bit";
            newNonZero = true;
          } else {
            return "invalid progressive JPEG AC refinement symbol";
          }
          let placed = false;
          while (k <= se) {
            if (isCoeffNonZero(mask, block, k)) {
              if (reader.readBits(1) < 0) return "truncated progressive JPEG AC refinement bit";
            } else {
              if (zerosToSkip === 0) {
                if (newNonZero) setCoeffNonZero(mask, block, k);
                k += 1;
                placed = true;
                break;
              }
              zerosToSkip -= 1;
            }
            k += 1;
          }
          if (!placed) return "progressive JPEG AC refinement zero-run overflow";
        }
      }
    }
    if (restartInterval > 0) mcusUntilRestart -= 1;
  }
  return null;
}

const isSofMarker = (marker: number): boolean =>
  marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;

function validateJpeg(bytes: Uint8Array): ImageValidationResult {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return fail("image/jpeg", "missing JPEG SOI header");
  }
  const view = dataView(bytes);
  const dcTables = new Map<number, JpegHuffmanTable>();
  const acTables = new Map<number, JpegHuffmanTable>();
  const qTables = new Set<number>();
  let restartInterval = 0;
  let frame: JpegFrame | null = null;
  let sawSos = false;
  let sawEoi = false;
  const scannedComponentIds = new Set<number>();
  let scanCount = 0;
  let workUnits = 0;
  let offset = 2;

  while (offset < bytes.length) {
    // Tolerate extraneous fill bytes between markers (matching libjpeg next_marker).
    while (offset < bytes.length && bytes[offset] !== 0xff) offset += 1;
    if (offset >= bytes.length) {
      return fail("image/jpeg", "truncated JPEG (missing EOI marker)");
    }
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.length) {
      return fail("image/jpeg", "truncated JPEG marker");
    }
    const marker = bytes[offset]!;
    offset += 1;
    if (marker === 0xd9) {
      sawEoi = true;
      break;
    }
    if (marker === 0x00 || marker === 0xd8) {
      return fail("image/jpeg", `unexpected JPEG marker 0xFF${marker.toString(16).toUpperCase()}`);
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (offset + 2 > bytes.length) {
      return fail("image/jpeg", "truncated JPEG segment length");
    }
    const segLen = view.getUint16(offset);
    if (segLen < 2 || offset + segLen > bytes.length) {
      return fail("image/jpeg", "truncated JPEG segment payload");
    }
    const payloadStart = offset + 2;
    const payloadEnd = offset + segLen;
    offset = payloadEnd;

    if (marker === 0xdb) {
      let pos = payloadStart;
      while (pos < payloadEnd) {
        const info = bytes[pos]!;
        const precision = info >>> 4;
        const id = info & 0x0f;
        if (precision > 1 || id > 3) return fail("image/jpeg", "invalid JPEG quantization table");
        const tableSize = precision === 0 ? 64 : 128;
        if (pos + 1 + tableSize > payloadEnd) {
          return fail("image/jpeg", "truncated JPEG quantization table");
        }
        for (let i = pos + 1; i < pos + 1 + tableSize; i += precision === 0 ? 1 : 2) {
          const value = precision === 0 ? bytes[i]! : view.getUint16(i);
          if (value === 0) return fail("image/jpeg", "invalid JPEG quantization table value");
        }
        qTables.add(id);
        pos += 1 + tableSize;
      }
    } else if (marker === 0xc4) {
      let pos = payloadStart;
      while (pos < payloadEnd) {
        if (pos + 17 > payloadEnd) return fail("image/jpeg", "truncated JPEG Huffman table");
        const info = bytes[pos]!;
        const tableClass = info >>> 4;
        const id = info & 0x0f;
        if (tableClass > 1 || id > 3) return fail("image/jpeg", "invalid JPEG Huffman table id");
        const counts = bytes.subarray(pos + 1, pos + 17);
        let symbolCount = 0;
        for (let i = 0; i < 16; i += 1) symbolCount += counts[i]!;
        if (symbolCount > 256 || pos + 17 + symbolCount > payloadEnd) {
          return fail("image/jpeg", "truncated or invalid JPEG Huffman symbol table");
        }
        const table = buildJpegHuffmanTable(
          counts,
          bytes.subarray(pos + 17, pos + 17 + symbolCount),
        );
        if (table === undefined) {
          return fail("image/jpeg", "corrupted JPEG Huffman code table");
        }
        if (tableClass === 0) dcTables.set(id, table);
        else acTables.set(id, table);
        pos += 17 + symbolCount;
      }
    } else if (marker === 0xdd) {
      if (segLen !== 4) return fail("image/jpeg", "invalid JPEG DRI segment length");
      restartInterval = view.getUint16(payloadStart);
    } else if (isSofMarker(marker)) {
      if (frame !== null) return fail("image/jpeg", "duplicate JPEG frame header");
      if (marker !== 0xc0 && marker !== 0xc1 && marker !== 0xc2) {
        return fail(
          "image/jpeg",
          `unsupported JPEG frame type 0xFF${marker.toString(16).toUpperCase()}`,
        );
      }
      if (segLen < 8) return fail("image/jpeg", "truncated JPEG frame header");
      const precision = bytes[payloadStart]!;
      const height = view.getUint16(payloadStart + 1);
      const width = view.getUint16(payloadStart + 3);
      const numComponents = bytes[payloadStart + 5]!;
      if (width === 0 || height === 0) return fail("image/jpeg", "invalid JPEG dimensions");
      if (numComponents < 1 || numComponents > 4 || segLen !== 8 + 3 * numComponents) {
        return fail("image/jpeg", "invalid JPEG frame component count");
      }
      if (precision !== 8) {
        return fail("image/jpeg", `unsupported JPEG sample precision ${precision}`);
      }
      const rawComponents: Array<{
        readonly id: number;
        readonly h: number;
        readonly v: number;
        readonly qTable: number;
      }> = [];
      const seenIds = new Set<number>();
      let maxH = 1;
      let maxV = 1;
      for (let i = 0; i < numComponents; i += 1) {
        const base = payloadStart + 6 + i * 3;
        const id = bytes[base]!;
        const sampling = bytes[base + 1]!;
        const h = sampling >>> 4;
        const v = sampling & 0x0f;
        const qTable = bytes[base + 2]!;
        if (seenIds.has(id) || h < 1 || h > 4 || v < 1 || v > 4 || qTable > 3) {
          return fail("image/jpeg", "invalid JPEG component descriptor");
        }
        seenIds.add(id);
        maxH = Math.max(maxH, h);
        maxV = Math.max(maxV, v);
        rawComponents.push({ id, h, v, qTable });
      }
      const mcusX = Math.ceil(width / (maxH * 8));
      const mcusY = Math.ceil(height / (maxV * 8));
      let totalBlocks = 0;
      const components: Array<JpegComponent> = rawComponents.map((comp) => {
        const blocksPerLine = Math.ceil(Math.ceil((width * comp.h) / maxH) / 8);
        const blocksPerColumn = Math.ceil(Math.ceil((height * comp.v) / maxV) / 8);
        const compBlocks = blocksPerLine * blocksPerColumn;
        totalBlocks += compBlocks;
        return {
          ...comp,
          blocksPerLine,
          blocksPerColumn,
          totalBlocks: compBlocks,
          coefBits: new Int8Array(64).fill(-1),
        };
      });
      if (totalBlocks > MAX_JPEG_BLOCKS) {
        return fail("image/jpeg", "JPEG dimensions exceed decode safety limit");
      }
      frame = { sofMarker: marker, precision, width, height, maxH, maxV, mcusX, mcusY, components };
    } else if (marker === 0xda) {
      if (frame === null) return fail("image/jpeg", "JPEG SOS before frame header");
      scanCount += 1;
      if (scanCount > MAX_JPEG_SCANS) {
        return fail("image/jpeg", "JPEG exceeds maximum scan count");
      }
      if (segLen < 6) return fail("image/jpeg", "truncated JPEG SOS header");
      const ns = bytes[payloadStart]!;
      if (ns < 1 || ns > 4 || ns > frame.components.length || segLen !== 6 + 2 * ns) {
        return fail("image/jpeg", "invalid JPEG SOS component count");
      }
      const scanComponents: Array<{
        readonly component: JpegComponent;
        readonly td: number;
        readonly ta: number;
      }> = [];
      const seenScanIds = new Set<number>();
      for (let i = 0; i < ns; i += 1) {
        const base = payloadStart + 1 + i * 2;
        const compId = bytes[base]!;
        const tables = bytes[base + 1]!;
        const td = tables >>> 4;
        const ta = tables & 0x0f;
        const component = frame.components.find((c) => c.id === compId);
        if (component === undefined || seenScanIds.has(compId) || td > 3 || ta > 3) {
          return fail("image/jpeg", "invalid JPEG SOS component selector");
        }
        seenScanIds.add(compId);
        scanComponents.push({ component, td, ta });
      }
      const spectralBase = payloadStart + 1 + ns * 2;
      const ss = bytes[spectralBase]!;
      const se = bytes[spectralBase + 1]!;
      const ahAl = bytes[spectralBase + 2]!;
      const ah = ahAl >>> 4;
      const al = ahAl & 0x0f;
      sawSos = true;

      if (frame.sofMarker === 0xc0 || frame.sofMarker === 0xc1) {
        // Tolerate legacy baseline JPEGs with all-zero spectral parameters (libjpeg JWRN_NOT_SEQUENTIAL).
        const validSequential =
          (ss === 0 && se === 63 && ah === 0 && al === 0) ||
          (ss === 0 && se === 0 && ah === 0 && al === 0);
        if (!validSequential) {
          return fail("image/jpeg", "invalid sequential JPEG spectral selection");
        }
        if (scanComponents.some((sc) => !qTables.has(sc.component.qTable))) {
          return fail("image/jpeg", "missing JPEG quantization table");
        }
        const scanBlocks =
          scanComponents.length > 1
            ? frame.mcusX *
              frame.mcusY *
              scanComponents.reduce((sum, sc) => sum + sc.component.h * sc.component.v, 0)
            : scanComponents[0]!.component.totalBlocks;
        workUnits += scanBlocks;
        if (workUnits > MAX_JPEG_WORK_UNITS) {
          return fail("image/jpeg", "JPEG scan complexity exceeds decode safety limit");
        }
        const resolved = scanComponents.map((sc) => ({
          component: sc.component,
          dcTable: dcTables.get(sc.td) ?? STD_JPEG_DC_TABLES[sc.td],
          acTable: acTables.get(sc.ta) ?? STD_JPEG_AC_TABLES[sc.ta],
        }));
        if (resolved.some((sc) => sc.dcTable === undefined || sc.acTable === undefined)) {
          return fail("image/jpeg", "missing JPEG Huffman table");
        }
        const reader = new JpegBitReader(bytes, offset);
        const error = decodeSequentialScan({
          reader,
          frame,
          scanComponents: resolved as ReadonlyArray<{
            readonly component: JpegComponent;
            readonly dcTable: JpegHuffmanTable;
            readonly acTable: JpegHuffmanTable;
          }>,
          restartInterval,
        });
        if (error !== null) return fail("image/jpeg", error);
        const nextOffset = reader.finishScan();
        if (nextOffset === null) {
          return fail("image/jpeg", "truncated JPEG (missing EOI marker after scan)");
        }
        for (const sc of scanComponents) scannedComponentIds.add(sc.component.id);
        offset = nextOffset;
      } else {
        if (
          ss > se ||
          se > 63 ||
          ah > 13 ||
          al > 13 ||
          (ah !== 0 && ah !== al + 1) ||
          (ss === 0 && se !== 0) ||
          (ss > 0 && ns !== 1)
        ) {
          return fail("image/jpeg", "invalid progressive JPEG scan parameters");
        }
        if (scanComponents.some((sc) => !qTables.has(sc.component.qTable))) {
          return fail("image/jpeg", "missing JPEG quantization table");
        }
        if (ss === 0) {
          for (const sc of scanComponents) {
            const prev = sc.component.coefBits[0]!;
            if (ah === 0 ? prev !== -1 : prev !== ah) {
              return fail("image/jpeg", "invalid progressive JPEG DC scan progression");
            }
          }
        } else {
          const comp = scanComponents[0]!.component;
          if (comp.coefBits[0]! < 0) {
            return fail("image/jpeg", "progressive JPEG AC scan before DC scan");
          }
          for (let k = ss; k <= se; k += 1) {
            const prev = comp.coefBits[k]!;
            if (ah === 0 ? prev !== -1 : prev !== ah) {
              return fail("image/jpeg", "invalid progressive JPEG AC scan progression");
            }
          }
        }
        const scanCost =
          ss === 0
            ? scanComponents.length > 1
              ? frame.mcusX *
                frame.mcusY *
                scanComponents.reduce((sum, sc) => sum + sc.component.h * sc.component.v, 0)
              : scanComponents[0]!.component.totalBlocks
            : scanComponents[0]!.component.totalBlocks * (ah > 0 ? se - ss + 1 : 1);
        workUnits += scanCost;
        if (workUnits > MAX_JPEG_WORK_UNITS) {
          return fail("image/jpeg", "progressive JPEG scan complexity exceeds decode safety limit");
        }
        const reader = new JpegBitReader(bytes, offset);
        const error = decodeProgressiveScan({
          reader,
          frame,
          scanComponents: scanComponents.map((sc) => ({
            component: sc.component,
            dcTable: dcTables.get(sc.td),
            acTable: acTables.get(sc.ta),
          })),
          ss,
          se,
          ah,
          restartInterval,
        });
        if (error !== null) return fail("image/jpeg", error);
        const nextOffset = reader.finishScan();
        if (nextOffset === null) {
          return fail("image/jpeg", "truncated progressive JPEG (missing EOI marker after scan)");
        }
        for (const sc of scanComponents) {
          scannedComponentIds.add(sc.component.id);
          for (let k = ss; k <= se; k += 1) sc.component.coefBits[k] = al;
        }
        offset = nextOffset;
      }
    }
  }

  if (frame === null) return fail("image/jpeg", "missing JPEG frame header");
  if (!sawSos) return fail("image/jpeg", "missing JPEG scan data");
  if (
    frame.components.some((c) =>
      frame.sofMarker === 0xc2 ? c.coefBits[0]! < 0 : !scannedComponentIds.has(c.id),
    )
  ) {
    return fail("image/jpeg", "incomplete JPEG frame (missing component scan)");
  }
  if (!sawEoi) return fail("image/jpeg", "truncated JPEG (missing EOI marker)");
  return { ok: true, mimeType: "image/jpeg", width: frame.width, height: frame.height };
}

const isPrintableFourCC = (bytes: Uint8Array, start: number): boolean => {
  for (let i = start; i < start + 4; i += 1) {
    const ch = bytes[i]!;
    if (ch < 0x20 || ch > 0x7e) return false;
  }
  return true;
};

const safeFourCC = (bytes: Uint8Array, start: number): string =>
  isPrintableFourCC(bytes, start) ? ascii(bytes, start, start + 4).trim() : "chunk";

function validateWebp(bytes: Uint8Array): ImageValidationResult {
  if (bytes.length < 16) return fail("image/webp", "truncated WebP header");
  const view = dataView(bytes);
  const riffSize = view.getUint32(4, true);
  if (riffSize < 4) return fail("image/webp", "invalid WebP RIFF size");
  const riffEnd = 8 + riffSize;
  if (riffEnd > bytes.length) {
    return fail(
      "image/webp",
      `truncated WebP (RIFF header declares ${riffEnd} bytes, got ${bytes.length})`,
    );
  }

  let offset = 12;
  if (offset + 8 > riffEnd) return fail("image/webp", "truncated WebP chunk header");
  if (!isPrintableFourCC(bytes, offset)) return fail("image/webp", "invalid WebP chunk tag");
  const firstTag = ascii(bytes, offset, offset + 4);
  const firstSize = view.getUint32(offset + 4, true);
  const firstStart = offset + 8;
  const firstEnd = firstStart + firstSize;
  if (firstEnd > riffEnd) {
    return fail("image/webp", `truncated WebP ${safeFourCC(bytes, offset)} chunk`);
  }

  if (firstTag === "VP8 ") {
    const res = validateVp8Chunk(bytes, firstStart, firstSize);
    return res.ok
      ? { ok: true, mimeType: "image/webp", width: res.width, height: res.height }
      : fail("image/webp", res.detail);
  }
  if (firstTag === "VP8L") {
    const res = validateVp8lChunk(bytes, firstStart, firstSize);
    return res.ok
      ? { ok: true, mimeType: "image/webp", width: res.width, height: res.height }
      : fail("image/webp", res.detail);
  }
  if (firstTag !== "VP8X") {
    return fail("image/webp", `unsupported WebP chunk ${safeFourCC(bytes, offset)}`);
  }
  if (firstSize !== 10) return fail("image/webp", "invalid WebP VP8X header size");
  const flags = bytes[firstStart]!;
  // Per WebP container spec, readers MUST ignore reserved VP8X flag bits.
  const hasAnimation = (flags & 0x02) !== 0;
  const hasAlpha = (flags & 0x10) !== 0;
  const canvasWidth =
    (bytes[firstStart + 4]! | (bytes[firstStart + 5]! << 8) | (bytes[firstStart + 6]! << 16)) + 1;
  const canvasHeight =
    (bytes[firstStart + 7]! | (bytes[firstStart + 8]! << 8) | (bytes[firstStart + 9]! << 16)) + 1;
  if (BigInt(canvasWidth) * BigInt(canvasHeight) > BigInt(MAX_IMAGE_CANVAS_PIXELS)) {
    return fail("image/webp", "WebP VP8X canvas area exceeds safety limit");
  }

  offset = firstEnd + (firstSize & 1);
  let sawAnim = false;
  let sawAnmf = false;
  let sawVp8 = false;
  let sawVp8l = false;
  let sawAlph = false;

  while (offset < riffEnd) {
    if (offset + 8 > riffEnd) return fail("image/webp", "truncated WebP subchunk header");
    if (!isPrintableFourCC(bytes, offset)) return fail("image/webp", "invalid WebP subchunk tag");
    const tag = ascii(bytes, offset, offset + 4);
    const size = view.getUint32(offset + 4, true);
    const start = offset + 8;
    const end = start + size;
    if (end > riffEnd)
      return fail("image/webp", `truncated WebP ${safeFourCC(bytes, offset)} subchunk`);
    if (tag === "VP8 ") {
      const res = validateVp8Chunk(bytes, start, size);
      if (!res.ok) return fail("image/webp", res.detail);
      if (res.width !== canvasWidth || res.height !== canvasHeight) {
        return fail("image/webp", "WebP VP8 dimensions do not match VP8X canvas");
      }
      sawVp8 = true;
    } else if (tag === "VP8L") {
      const res = validateVp8lChunk(bytes, start, size);
      if (!res.ok) return fail("image/webp", res.detail);
      if (res.width !== canvasWidth || res.height !== canvasHeight) {
        return fail("image/webp", "WebP VP8L dimensions do not match VP8X canvas");
      }
      sawVp8l = true;
    } else if (tag === "ALPH") {
      if (size < 1) return fail("image/webp", "truncated WebP ALPH chunk");
      const method = bytes[start]! & 0x03;
      if (method > 1) return fail("image/webp", "invalid WebP ALPH compression method");
      if (method === 0 && size - 1 < canvasWidth * canvasHeight) {
        return fail("image/webp", "truncated WebP raw ALPH channel");
      }
      if (method === 1) {
        if (size < 2) return fail("image/webp", "truncated WebP lossless ALPH");
        const res = validateVp8lStream(bytes, start + 1, end, canvasWidth, canvasHeight);
        if (!res.ok) return fail("image/webp", res.detail);
      }
      sawAlph = true;
    } else if (tag === "ANIM") {
      if (size !== 6) return fail("image/webp", "invalid WebP ANIM chunk size");
      sawAnim = true;
    } else if (tag === "ANMF") {
      if (size < 16) return fail("image/webp", "truncated WebP ANMF frame header");
      const frameX = (bytes[start]! | (bytes[start + 1]! << 8) | (bytes[start + 2]! << 16)) * 2;
      const frameY = (bytes[start + 3]! | (bytes[start + 4]! << 8) | (bytes[start + 5]! << 16)) * 2;
      const frameW = (bytes[start + 6]! | (bytes[start + 7]! << 8) | (bytes[start + 8]! << 16)) + 1;
      const frameH =
        (bytes[start + 9]! | (bytes[start + 10]! << 8) | (bytes[start + 11]! << 16)) + 1;
      if (frameX + frameW > canvasWidth || frameY + frameH > canvasHeight) {
        return fail("image/webp", "WebP ANMF frame exceeds canvas bounds");
      }
      let sub = start + 16;
      let frameHasImage = false;
      while (sub < end) {
        if (sub + 8 > end) return fail("image/webp", "truncated WebP ANMF subchunk header");
        if (!isPrintableFourCC(bytes, sub)) {
          return fail("image/webp", "invalid WebP ANMF subchunk tag");
        }
        const subTag = ascii(bytes, sub, sub + 4);
        const subSize = view.getUint32(sub + 4, true);
        const subStart = sub + 8;
        const subEnd = subStart + subSize;
        if (subEnd > end) {
          return fail("image/webp", `truncated WebP ANMF ${safeFourCC(bytes, sub)} chunk`);
        }
        if (subTag === "VP8 ") {
          const res = validateVp8Chunk(bytes, subStart, subSize);
          if (!res.ok) return fail("image/webp", res.detail);
          if (res.width !== frameW || res.height !== frameH) {
            return fail("image/webp", "WebP ANMF VP8 dimensions do not match frame header");
          }
          frameHasImage = true;
        } else if (subTag === "VP8L") {
          const res = validateVp8lChunk(bytes, subStart, subSize);
          if (!res.ok) return fail("image/webp", res.detail);
          if (res.width !== frameW || res.height !== frameH) {
            return fail("image/webp", "WebP ANMF VP8L dimensions do not match frame header");
          }
          frameHasImage = true;
        } else if (subTag === "ALPH") {
          if (subSize < 1 || (bytes[subStart]! & 0x03) > 1) {
            return fail("image/webp", "invalid WebP ANMF ALPH subchunk");
          }
          const subMethod = bytes[subStart]! & 0x03;
          if (subMethod === 0 && subSize - 1 < frameW * frameH) {
            return fail("image/webp", "truncated WebP ANMF raw ALPH channel");
          }
          if (subMethod === 1) {
            if (subSize < 2) return fail("image/webp", "truncated WebP ANMF lossless ALPH");
            const res = validateVp8lStream(bytes, subStart + 1, subEnd, frameW, frameH);
            if (!res.ok) return fail("image/webp", res.detail);
          }
        }
        sub = subEnd + (subSize & 1);
      }
      if (!frameHasImage) return fail("image/webp", "WebP ANMF frame missing image data");
      sawAnmf = true;
    }
    offset = end + (size & 1);
  }

  if (hasAnimation) {
    if (!sawAnim || !sawAnmf) {
      return fail("image/webp", "animated WebP missing ANIM or ANMF frames");
    }
  } else {
    if (!sawVp8 && !sawVp8l) return fail("image/webp", "WebP VP8X missing image data chunk");
    if (hasAlpha && sawVp8 && !sawAlph) {
      return fail("image/webp", "WebP VP8X missing alpha data");
    }
  }
  return { ok: true, mimeType: "image/webp", width: canvasWidth, height: canvasHeight };
}

function validateGifLzw(data: Uint8Array, minCodeSize: number, maxPixels: number): string | null {
  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;
  let codeSize = minCodeSize + 1;
  let nextCode = eoiCode + 1;
  let bitPos = 0;
  const totalBits = data.length * 8;
  let prevCode = -1;
  let pixels = 0;
  // Track output string length per dictionary entry so pixel count stays O(1) per code.
  const codeLengths = new Uint32Array(4096);
  for (let i = 0; i < clearCode; i += 1) codeLengths[i] = 1;

  const readCode = (): number => {
    if (bitPos + codeSize > totalBits) return -1;
    const byteIdx = bitPos >>> 3;
    const shift = bitPos & 7;
    let raw = data[byteIdx]! >>> shift;
    let bitsHave = 8 - shift;
    let nextByte = byteIdx + 1;
    while (bitsHave < codeSize) {
      raw |= data[nextByte]! << bitsHave;
      bitsHave += 8;
      nextByte += 1;
    }
    bitPos += codeSize;
    return raw & ((1 << codeSize) - 1);
  };

  for (;;) {
    const code = readCode();
    if (code < 0) {
      // Real decoders (Pillow, giflib, Skia, ImageIO) accept EOF once all frame pixels are decoded (e.g. 42-byte 1x1 GIF89a).
      return pixels >= maxPixels ? null : "truncated GIF LZW stream (missing EOI code)";
    }
    if (code === eoiCode) {
      return pixels >= maxPixels ? null : "truncated GIF LZW image stream";
    }
    if (code === clearCode) {
      codeSize = minCodeSize + 1;
      nextCode = eoiCode + 1;
      prevCode = -1;
      continue;
    }
    if (code > nextCode || (code === nextCode && prevCode < 0)) {
      return "corrupted GIF LZW code table reference";
    }
    const len = code === nextCode ? codeLengths[prevCode]! + 1 : codeLengths[code]!;
    pixels += len;
    if (pixels > maxPixels + 4096) return "GIF LZW stream exceeds frame pixel count";
    if (prevCode >= 0 && nextCode < 4096) {
      codeLengths[nextCode] = codeLengths[prevCode]! + 1;
      nextCode += 1;
      if (nextCode === 1 << codeSize && codeSize < 12) {
        codeSize += 1;
      }
    }
    prevCode = code;
  }
}

function validateGif(bytes: Uint8Array): ImageValidationResult {
  if (bytes.length < 14) return fail("image/gif", "truncated GIF header");
  const header = ascii(bytes, 0, 6);
  if (header !== "GIF87a" && header !== "GIF89a") {
    return fail("image/gif", "invalid GIF signature");
  }
  const view = dataView(bytes);
  const width = view.getUint16(6, true);
  const height = view.getUint16(8, true);
  if (width === 0 || height === 0 || width * height > MAX_GIF_PIXELS) {
    return fail("image/gif", "invalid or oversized GIF dimensions");
  }
  const packed = bytes[10]!;
  let offset = 13;
  if ((packed & 0x80) !== 0) {
    const gctSize = 3 * (1 << ((packed & 0x07) + 1));
    if (offset + gctSize > bytes.length)
      return fail("image/gif", "truncated GIF global color table");
    offset += gctSize;
  }

  let sawImage = false;
  let sawTrailer = false;

  while (offset < bytes.length) {
    const introducer = bytes[offset]!;
    offset += 1;
    if (introducer === 0x00) {
      // Inter-block zero padding tolerated by giflib, Skia, and Pillow.
      continue;
    }
    if (introducer === 0x3b) {
      sawTrailer = true;
      break;
    }
    if (introducer === 0x21) {
      if (offset >= bytes.length) return fail("image/gif", "truncated GIF extension");
      offset += 1; // extension label
      for (;;) {
        if (offset >= bytes.length) return fail("image/gif", "truncated GIF extension sub-block");
        const blockLen = bytes[offset]!;
        offset += 1;
        if (blockLen === 0) break;
        if (offset + blockLen > bytes.length) {
          return fail("image/gif", "truncated GIF extension payload");
        }
        offset += blockLen;
      }
    } else if (introducer === 0x2c) {
      if (offset + 9 > bytes.length) return fail("image/gif", "truncated GIF image descriptor");
      const frameW = view.getUint16(offset + 4, true);
      const frameH = view.getUint16(offset + 6, true);
      const localPacked = bytes[offset + 8]!;
      offset += 9;
      if (frameW === 0 || frameH === 0) return fail("image/gif", "invalid GIF frame dimensions");
      if (frameW * frameH > MAX_GIF_PIXELS) {
        return fail("image/gif", "GIF frame dimensions exceed safety limit");
      }
      if ((localPacked & 0x80) !== 0) {
        const lctSize = 3 * (1 << ((localPacked & 0x07) + 1));
        if (offset + lctSize > bytes.length) {
          return fail("image/gif", "truncated GIF local color table");
        }
        offset += lctSize;
      }
      if (offset >= bytes.length) return fail("image/gif", "truncated GIF LZW minimum code size");
      const minCodeSize = bytes[offset]!;
      offset += 1;
      if (minCodeSize < 2 || minCodeSize > 8) {
        return fail("image/gif", `invalid GIF LZW minimum code size ${minCodeSize}`);
      }
      const chunks: Array<Uint8Array> = [];
      let total = 0;
      for (;;) {
        if (offset >= bytes.length) return fail("image/gif", "truncated GIF image data sub-block");
        const blockLen = bytes[offset]!;
        offset += 1;
        if (blockLen === 0) break;
        if (offset + blockLen > bytes.length) {
          return fail("image/gif", "truncated GIF image data payload");
        }
        chunks.push(bytes.subarray(offset, offset + blockLen));
        total += blockLen;
        offset += blockLen;
      }
      const lzwData = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
      const lzwError = validateGifLzw(lzwData, minCodeSize, frameW * frameH);
      if (lzwError !== null) return fail("image/gif", lzwError);
      sawImage = true;
    } else {
      return fail("image/gif", `unexpected GIF block introducer 0x${introducer.toString(16)}`);
    }
  }

  if (!sawImage) return fail("image/gif", "GIF contains no image frames");
  if (!sawTrailer) return fail("image/gif", "truncated GIF (missing trailer byte)");
  return { ok: true, mimeType: "image/gif", width, height };
}

function validateBmp(bytes: Uint8Array): ImageValidationResult {
  if (bytes.length < 26 || bytes[0] !== 0x42 || bytes[1] !== 0x4d) {
    return fail("image/bmp", "truncated or invalid BMP header");
  }
  const view = dataView(bytes);
  const fileSize = view.getUint32(2, true);
  const pixelOffset = view.getUint32(10, true);
  const dibSize = view.getUint32(14, true);
  const declaredSize = fileSize === 0 ? bytes.length : fileSize;
  if (declaredSize < 26 || declaredSize > bytes.length) {
    return fail(
      "image/bmp",
      `truncated BMP (header declares ${declaredSize} bytes, got ${bytes.length})`,
    );
  }
  if (pixelOffset < 14 + dibSize || pixelOffset >= declaredSize || 14 + dibSize > bytes.length) {
    return fail("image/bmp", "invalid BMP pixel data offset");
  }
  let width: number;
  let height: number;
  let planes: number;
  let bpp: number;
  let compression = 0;
  if (dibSize === 12) {
    width = view.getUint16(18, true);
    height = view.getUint16(20, true);
    planes = view.getUint16(22, true);
    bpp = view.getUint16(24, true);
  } else if (dibSize >= 40) {
    width = view.getInt32(18, true);
    height = Math.abs(view.getInt32(22, true));
    planes = view.getUint16(26, true);
    bpp = view.getUint16(28, true);
    compression = view.getUint32(30, true);
  } else {
    return fail("image/bmp", `unsupported BMP DIB header size ${dibSize}`);
  }
  if (
    width <= 0 ||
    height <= 0 ||
    BigInt(width) * BigInt(height) > BigInt(MAX_IMAGE_CANVAS_PIXELS) ||
    planes !== 1 ||
    ![1, 4, 8, 16, 24, 32].includes(bpp)
  ) {
    return fail("image/bmp", "invalid or oversized BMP header fields");
  }
  if (![0, 1, 2, 3, 6].includes(compression)) {
    return fail("image/bmp", `unsupported BMP compression ${compression}`);
  }
  if (compression === 0 || compression === 3 || compression === 6) {
    const rowStride = Math.floor((width * bpp + 31) / 32) * 4;
    const pixelBytes = BigInt(rowStride) * BigInt(height);
    if (BigInt(pixelOffset) + pixelBytes > BigInt(declaredSize)) {
      return fail("image/bmp", "truncated BMP pixel data");
    }
  } else if (compression === 1 || compression === 2) {
    const expectedBpp = compression === 1 ? 8 : 4;
    if (bpp !== expectedBpp) {
      return fail("image/bmp", `invalid BMP RLE${expectedBpp} bit depth ${bpp}`);
    }
    const rleError = validateBmpRle(
      bytes,
      pixelOffset,
      declaredSize,
      width,
      height,
      compression === 2,
    );
    if (rleError !== null) return fail("image/bmp", rleError);
  }
  return { ok: true, mimeType: "image/bmp", width, height };
}

function validateBmpRle(
  bytes: Uint8Array,
  pixelOffset: number,
  endOffset: number,
  width: number,
  height: number,
  isRle4: boolean,
): string | null {
  let pos = pixelOffset;
  let x = 0;
  let y = 0;
  if (pos >= endOffset) return "truncated BMP RLE pixel data";
  while (pos + 2 <= endOffset) {
    const count = bytes[pos]!;
    const value = bytes[pos + 1]!;
    pos += 2;
    if (count > 0) {
      if (y >= height || x + count > width) {
        return "corrupted BMP RLE run exceeds image bounds";
      }
      x += count;
      continue;
    }
    if (value === 0) {
      x = 0;
      y += 1;
      continue;
    }
    if (value === 1) {
      return null;
    }
    if (value === 2) {
      if (pos + 2 > endOffset) return "truncated BMP RLE delta";
      x += bytes[pos]!;
      y += bytes[pos + 1]!;
      pos += 2;
      if (x > width || y >= height) return "corrupted BMP RLE delta exceeds image bounds";
      continue;
    }
    const dataBytes = isRle4 ? Math.ceil(value / 2) : value;
    const paddedBytes = (dataBytes + 1) & ~1;
    if (pos + paddedBytes > endOffset) return "truncated BMP RLE absolute run";
    if (y >= height || x + value > width) {
      return "corrupted BMP RLE absolute run exceeds image bounds";
    }
    x += value;
    pos += paddedBytes;
  }
  return "truncated BMP RLE pixel data (missing end-of-bitmap marker)";
}

const BMP_MIME_TYPES = new Set(["image/bmp", "image/x-ms-bmp", "image/x-bmp"]);

function sniffKnownImageFormat(
  bytes: Uint8Array,
  declaredMimeType?: string,
): ValidatedImageMimeType | null {
  const normalizedDeclared = declaredMimeType?.split(";", 1)[0]?.trim().toLowerCase();
  if (
    bytes.length >= PNG_SIGNATURE.length &&
    PNG_SIGNATURE.every((value, index) => bytes[index] === value)
  ) {
    return "image/png";
  }
  if (
    bytes.length >= 4 &&
    bytes.length < PNG_SIGNATURE.length &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "image/png";
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    return "image/jpeg";
  }
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP") {
    return "image/webp";
  }
  if (
    normalizedDeclared === "image/webp" &&
    bytes.length >= 4 &&
    bytes.length < 12 &&
    ascii(bytes, 0, 4) === "RIFF"
  ) {
    return "image/webp";
  }
  if (bytes.length >= 6) {
    const gif = ascii(bytes, 0, 6);
    if (gif === "GIF87a" || gif === "GIF89a") return "image/gif";
  } else if (bytes.length >= 4 && ascii(bytes, 0, 4) === "GIF8") {
    return "image/gif";
  }
  if (
    normalizedDeclared !== undefined &&
    BMP_MIME_TYPES.has(normalizedDeclared) &&
    bytes.length >= 2 &&
    bytes[0] === 0x42 &&
    bytes[1] === 0x4d
  ) {
    return "image/bmp";
  }
  return null;
}

/** Formats a prompt warning telling an agent not to reopen a rejected image path. */
export function formatCorruptedImageNote(
  name: string,
  byteLength: number,
  detail: string,
  readTool?: string,
): string {
  const safeName = name.replace(/[\r\n]+/g, " ").trim() || "image";
  const openAdvice =
    readTool !== undefined
      ? `do not open it with ${readTool} as an image`
      : "do not open it as an image";
  return `[Note: attached image "${safeName}" is corrupted or truncated (${byteLength} bytes: ${detail}) and was omitted inline; ${openAdvice}.]`;
}

/**
 * Fully decodes and validates PNG, JPEG, WebP, GIF, and (when declared) BMP bytes so truncated or
 * corrupted images fail before reaching a provider session's durable history.
 */
export function validateImageBytes(
  bytes: Uint8Array,
  options?: ImageValidationOptions,
): ImageValidationResult {
  if (bytes.byteLength === 0) {
    return fail(null, "image data is empty (0 bytes)");
  }
  const format = sniffKnownImageFormat(bytes, options?.declaredMimeType);
  switch (format) {
    case "image/png":
      return validatePng(bytes);
    case "image/jpeg":
      return validateJpeg(bytes);
    case "image/webp":
      return validateWebp(bytes);
    case "image/gif":
      return validateGif(bytes);
    case "image/bmp":
      return validateBmp(bytes);
    case null:
      return fail(null, "unrecognized image signature");
  }
}
