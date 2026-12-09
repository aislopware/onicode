/**
 * Full bitstream validators for WebP lossy (VP8, RFC 6386) and lossless (VP8L, RFC 9649).
 * Internal helper imported by `imageValidation.ts`.
 */

const MAX_WEBP_WORK_UNITS = 64_000_000;
const MAX_VP8L_PREFIX_GROUPS = 4096;
const VP8L_GROUP_WORK_COST = 8192;

export type WebpChunkResult =
  | { readonly ok: true; readonly width: number; readonly height: number }
  | { readonly ok: false; readonly detail: string };

const decodeBase64Bytes = (b64: string): Uint8Array => Buffer.from(b64, "base64");

// RFC 6386 §11.3: keyframe 4×4 intra subblock mode probabilities [10][10][9].
const VP8_KF_BMODE_PROBS = decodeBase64Bytes(
  "53gwWXNxeJhwmLNAfqp2LkZfr0WPUFVSSJtnODoKq9q9EQ2YkEcKJqvVkCIachoRoyzDFQqteRhQwxo+LEBVqi43E4igIc5HPxQIcnLQDAniUSgLYLZUHRAkhrdZiWJlaqWUSLtkgp1vIEtQQmanY0o+KOqAKTUJsvGNGghraE8MG9n/VxEHSisakkmmMRedQSZpoDM0H3OAV0RHLHIzD7oXLykObra3FRHCQi0ZZsW9FxIWWFiTliouLcTNK2G3dVUmI7M9JzXIVxoVK+irOCIzaHJmHV1NazYgGjMBUSsfJxxVqzqlWmJAIhZ0zhciK6ZJRBlqFkCrJOFyIhMVZoS8EEx8PhJOX1U5MjAzwWUjn9dvWS5vPJQfrNvkFRJvcHFNVbP/JnhyKCoBxPXRChltZFAIK5oBMxpHWCsdjKbVJSuaPT8em0MtRAHRjk5OEP+AIsWrKSgFZtO3BAHdMzIRqNHAFxlSfWIqWGhVda9SX1Q1WYBkcWUtS097LzOAUasBOREFR2Y5NSkxcxUCCmb/phcGJiENeTlJGgFVKQpDik1uWi9yZR0QClWAZcQaORIKZmbVIhQrdRQPJKOARAEaih8kqxumJizlQ1c6qVJzGjuzPztatDumXUmaKCgVdI/RIievOS4WGIABNhElLw8QtyLfMS23LhEhtwZiDyC3QSBJcxyAF4DNKAMJczPAEgbfVyUJcztNQBUvaDcs2gk2NYLiQFpGzSgpFxo5NjlwuAUpJqbVHiIahZh0CiCGSyAMM8D/oCszJxM13RpyIEn/HwlB6gIPAXZJWB8jQ2ZVN7pVOBUXbzvNLSXANyZGfElmASJiZj1HJSI1H/PARTxHJkl3HN4lRC2AIgEvC/WrPhETRpJVNz5GSw8JCUD/uHcQJSslmmSjVaABPwlciBxAIMlVVgYcBUD/GfgBOAgRhIn/N3SAOg8UUoc5GnkopDIfiZqFGSPaM2csg4N7HwaeVihAh5TgLbeAFhoRg/CaDgHRUwwNNsD/RC8cLRAVW0DeBwHFOBUnmzyKF2bVVRpVVYCAIJKrEgsHP5CrBAT2IxsKkq6rDBqAvlAjY7RQfjYtVX4vV7AzKRQgZUuAi3aSdIBVOCkPsOxVJQk+kiQTHqv/YRsURx4Rd3b/ERKKZSY8ijdGKxqOii09PtsBUbxAICkUdZeOFBWjcBMMPcOAMAQY",
);

// RFC 6386 §13.4: default DCT token probabilities [4][8][3][11].
const VP8_DEFAULT_COEF_PROBS = decodeBase64Bytes(
  "gICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICA/Yj+/+TbgICAgIC9gfL/49X/24CAgGp+4/zW0f//gICAAWL4/+zi//+AgIC1he7+3er/moCAgE6GyvfGtP/bgICAAbn5//P/gICAgIC4lvf/7OCAgICAgE1u2P/s5oCAgICAAWX7//H/gICAgICqi/H87NH//4CAgCV0xPPk////gICAAcz+//X/gICAgIDPoPr/7oCAgICAgGZn5//Tq4CAgICAAZj8//D/gICAgICxh/P/6uGAgICAgFCB0//C4ICAgICAAQH/gICAgICAgID2Af+AgICAgICAgP+AgICAgICAgICAxiPt38G7oqCRmz6DLcbdrLDcnfzdAUQvktCVp92i/9+AAZXx/93g//+AgIC4jer93tz/x4CAgFFjtfKwvvnK//+AAYHo/dbF8sT//4BjedL6ycb/yoCAgBdbo/Kqu/fS//+AAcj2/+r/gICAgIBtsvH/5/X//4CAgCyCyf3NwP//gICAAYTv+9vR/6WAgIBeiOH72r7//4CAgBZkrvW6of/HgICAAbb5/+jrgICAgIB8j/H/4+qAgICAgCNNtfvB0//NgICAAZ33/+zn//+AgIB5jev/4eP//4CAgC1jvPvD2f/ggICAAQH7/9X/gICAgIDLAfj//4CAgICAgIkBsf/g/4CAgICA/Qn4+8/Q/8CAgICvDeDzwbn5xv//gEkRq92hs+yn/+qAAV/3/dS3//+AgIDvWvT609H//4CAgJtNw/i8w///gICAARjv+9rb/82AgIDJM9v/xLqAgICAgEUuvu/J2v/kgICAAb/7//+AgICAgIDfpfn/1f+AgICAgI18+P//gICAgICAARD4//+AgICAgIC+JOb/7P+AgICAgJUB/4CAgICAgICAAeL/gICAgICAgID3wP+AgICAgICAgPCA/4CAgICAgICAAYb8//+AgICAgIDVPvr//4CAgICAgDdd/4CAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAyhjV67q/3KDwr/9+Jrboqbjkrv+7gD0uituXsvCq/9iAAXDm+se/95///4CmbeT809f/roCAgCdNouistPWy//+AATTc9sbH+dz//4B8Sr/zt8H63f//gBhHgtuaqvO2//+AAbbh+dvw/+CAgICVluL82M3/q4CAgBxsqvK3wv7f//+AAVHm/MzL/8CAgIB7ZtH3vMT/6YCAgBRfmfOkrf/LgICAAd74/9jVgICAgICor/b8683//4CAgC901//T1P//gICAAXns/dTW//+AgICNVNX8ycr/24CAgCpQoPCiuf/NgICAAQH/gICAgICAgID0Af+AgICAgICAgO4B/4CAgICAgICA",
);

// RFC 6386 §13.4: DCT token probability update probabilities [4][8][3][11].
const VP8_COEF_UPDATE_PROBS = decodeBase64Bytes(
  "////////////////////////////////////////////sPb////////////f8fz///////////n9/f////////////T8///////////q/v7///////////3///////////////b+///////////v/f7///////////7//v////////////j+///////////7//7///////////////////////////3+///////////7/v7///////////7//v////////////79//7////////6//7//v////////7/////////////////////////////////////////////////////////2f/////////////h/PH9///+/////+r68fr9//3+//////7////////////f/v7//////////+79/v7///////////j+///////////5/v////////////////////////////3////////////3/v////////////////////////////3+///////////8//////////////////////////////7+///////////9//////////////////////////////79///////////6//////////////7/////////////////////////////////////////////////////////uvv6///////////q+/T+//////////v78/3+//7///////3+///////////s/f7///////////v9/f7+//////////7+///////////+/v7///////////////////////////7////////////+/v////////////7////////////////////////////+////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////+P/////////////6/vz+//////////j++f3///////////39///////////2/f3///////////z++/7+//////////78///////////4/v3///////////3//v7///////////v+///////////1+/7///////////39/v////////////v9///////////8/f7////////////+//////////////z////////////5//7//////////////v/////////////9///////////6///////////////////////////////////////////+////////////////////////////",
);

const VP8_KF_YMODE_PROBS = [145, 156, 163, 128] as const;
const VP8_KF_YMODE_TREE = [-4, 2, 4, 6, 0, -1, -2, -3] as const;
const VP8_KF_UV_MODE_PROBS = [142, 114, 183] as const;
const VP8_UV_MODE_TREE = [0, 2, -1, 4, -2, -3] as const;
const VP8_BMODE_TREE = [0, 2, -1, 4, -2, 6, 8, 12, -3, 10, -5, -6, -4, 14, -7, 16, -8, -9] as const;
// Maps 16×16 intra Y mode (DC=0, V=1, H=2, TM=3) to 4×4 B mode (DC=0, TM=1, VE=2, HE=3).
const VP8_YMODE_TO_BMODE = [0, 2, 3, 1] as const;
const VP8_COEFF_BANDS = [0, 1, 2, 3, 6, 4, 5, 6, 6, 6, 6, 6, 6, 6, 6, 7] as const;
const VP8_CAT_PROBS: ReadonlyArray<ReadonlyArray<number>> = [
  [159],
  [165, 145],
  [173, 148, 140],
  [176, 155, 140, 135],
  [180, 157, 141, 134, 130],
  [254, 254, 243, 230, 196, 177, 153, 140, 133, 130, 129],
];

class Vp8BoolDecoder {
  private pos: number;
  private readonly end: number;
  private readonly bytes: Uint8Array;
  private range = 255;
  private value = 0;
  private bitCount = 0;
  private eofBytes = 0;
  overflowed = false;

  constructor(bytes: Uint8Array, start: number, end: number) {
    this.bytes = bytes;
    this.pos = start;
    this.end = end;
    if (start >= end) {
      this.overflowed = true;
      return;
    }
    const b0 = bytes[this.pos]!;
    this.pos += 1;
    if (this.pos < end) {
      this.value = (b0 << 8) | bytes[this.pos]!;
      this.pos += 1;
    } else {
      // Valid tiny VP8 partitions may be 1 byte; zero-pad the lookahead byte like libwebp.
      this.value = b0 << 8;
      this.eofBytes = 1;
    }
  }

  readBool(prob: number): number {
    if (this.overflowed) return 0;
    const split = 1 + (((this.range - 1) * prob) >>> 8);
    const splitShifted = split << 8;
    let bit: number;
    if (this.value >= splitShifted) {
      bit = 1;
      this.range -= split;
      this.value -= splitShifted;
    } else {
      bit = 0;
      this.range = split;
    }
    while (this.range < 128) {
      this.range <<= 1;
      this.value <<= 1;
      this.bitCount += 1;
      if (this.bitCount === 8) {
        this.bitCount = 0;
        if (this.pos < this.end) {
          this.value |= this.bytes[this.pos]!;
          this.pos += 1;
        } else {
          this.eofBytes += 1;
          // libwebp allows up to 2 zero-padded bytes for lookahead flush at partition end.
          if (this.eofBytes > 2) {
            this.overflowed = true;
            return bit;
          }
        }
      }
    }
    return bit;
  }

  readLiteral(bits: number): number {
    let out = 0;
    for (let i = 0; i < bits; i += 1) {
      out = (out << 1) | this.readBool(128);
    }
    return out;
  }

  readTree(tree: ReadonlyArray<number>, probs: ArrayLike<number>, probOffset = 0): number {
    let node = 0;
    for (;;) {
      const bit = this.readBool(probs[probOffset + (node >>> 1)]!);
      const next = tree[node + bit]!;
      if (next <= 0) return -next;
      node = next;
    }
  }
}

function decodeVp8Block(
  dec: Vp8BoolDecoder,
  probs: Uint8Array,
  planeType: number,
  firstCoeff: number,
  initialCtx: number,
): number {
  let ctx = initialCtx;
  let hasNonZero = 0;
  let prevZero = false;
  for (let c = firstCoeff; c < 16; c += 1) {
    const base = ((planeType * 8 + VP8_COEFF_BANDS[c]!) * 3 + ctx) * 11;
    if (!prevZero && dec.readBool(probs[base]!) === 0) {
      break;
    }
    if (dec.readBool(probs[base + 1]!) === 0) {
      ctx = 0;
      prevZero = true;
      continue;
    }
    hasNonZero = 1;
    prevZero = false;
    if (dec.readBool(probs[base + 2]!) === 0) {
      ctx = 1;
    } else {
      ctx = 2;
      if (dec.readBool(probs[base + 3]!) === 0) {
        if (dec.readBool(probs[base + 4]!) !== 0) {
          dec.readBool(probs[base + 5]!);
        }
      } else {
        let cat: number;
        if (dec.readBool(probs[base + 6]!) === 0) {
          cat = dec.readBool(probs[base + 7]!);
        } else if (dec.readBool(probs[base + 8]!) === 0) {
          cat = 2 + dec.readBool(probs[base + 9]!);
        } else {
          cat = 4 + dec.readBool(probs[base + 10]!);
        }
        const catProbs = VP8_CAT_PROBS[cat]!;
        for (let i = 0; i < catProbs.length; i += 1) {
          dec.readBool(catProbs[i]!);
        }
      }
    }
    dec.readBool(128);
    if (dec.overflowed) return 0;
  }
  return hasNonZero;
}

export function validateVp8Chunk(bytes: Uint8Array, start: number, size: number): WebpChunkResult {
  if (size < 10) return { ok: false, detail: "truncated WebP VP8 frame header" };
  const tag = bytes[start]! | (bytes[start + 1]! << 8) | (bytes[start + 2]! << 16);
  const isKeyframe = (tag & 1) === 0;
  const version = (tag >>> 1) & 7;
  const firstPartSize = tag >>> 5;
  if (!isKeyframe || version > 3) {
    return { ok: false, detail: "invalid WebP VP8 keyframe header" };
  }
  if (bytes[start + 3] !== 0x9d || bytes[start + 4] !== 0x01 || bytes[start + 5] !== 0x2a) {
    return { ok: false, detail: "invalid WebP VP8 start code" };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint16(start + 6, true) & 0x3fff;
  const height = view.getUint16(start + 8, true) & 0x3fff;
  if (width === 0 || height === 0) return { ok: false, detail: "invalid WebP VP8 dimensions" };
  if (width * height > MAX_WEBP_WORK_UNITS) {
    return { ok: false, detail: "WebP VP8 dimensions exceed safety limit" };
  }
  if (firstPartSize === 0 || 10 + firstPartSize > size) {
    return { ok: false, detail: "truncated WebP VP8 first partition" };
  }

  const mbCols = (width + 15) >>> 4;
  const mbRows = (height + 15) >>> 4;
  const mbCount = mbCols * mbRows;
  if (mbCount * 25 > MAX_WEBP_WORK_UNITS) {
    return { ok: false, detail: "WebP VP8 frame exceeds decode safety limit" };
  }

  // RFC 6386 §9.2: color_space and clamping_type are present on every keyframe regardless of version.
  const dec = new Vp8BoolDecoder(bytes, start + 10, start + 10 + firstPartSize);
  dec.readBool(128);
  dec.readBool(128);
  // Segmentation header (§9.3)
  let segMapEnabled = false;
  const segTreeProbs = [255, 255, 255];
  if (dec.readBool(128) === 1) {
    const updateMap = dec.readBool(128);
    segMapEnabled = updateMap === 1;
    const updateData = dec.readBool(128);
    if (updateData === 1) {
      dec.readBool(128);
      for (let i = 0; i < 4; i += 1) {
        if (dec.readBool(128) === 1) {
          dec.readLiteral(7);
          dec.readBool(128);
        }
      }
      for (let i = 0; i < 4; i += 1) {
        if (dec.readBool(128) === 1) {
          dec.readLiteral(6);
          dec.readBool(128);
        }
      }
    }
    if (updateMap === 1) {
      for (let i = 0; i < 3; i += 1) {
        segTreeProbs[i] = dec.readBool(128) === 1 ? dec.readLiteral(8) : 255;
      }
    }
  }
  // Loop filter header (§9.4)
  dec.readBool(128);
  dec.readLiteral(6);
  dec.readLiteral(3);
  if (dec.readBool(128) === 1) {
    if (dec.readBool(128) === 1) {
      for (let i = 0; i < 4; i += 1) {
        if (dec.readBool(128) === 1) {
          dec.readLiteral(6);
          dec.readBool(128);
        }
      }
      for (let i = 0; i < 4; i += 1) {
        if (dec.readBool(128) === 1) {
          dec.readLiteral(6);
          dec.readBool(128);
        }
      }
    }
  }
  // Partitions (§9.5)
  const log2Partitions = dec.readLiteral(2);
  // Quantization indices (§9.6)
  dec.readLiteral(7);
  for (let i = 0; i < 5; i += 1) {
    if (dec.readBool(128) === 1) {
      dec.readLiteral(4);
      dec.readBool(128);
    }
  }
  // refresh_entropy_probs (§9.7)
  dec.readBool(128);
  // Token probability updates (§9.9)
  const probs = new Uint8Array(VP8_DEFAULT_COEF_PROBS);
  for (let i = 0; i < probs.length; i += 1) {
    if (dec.readBool(VP8_COEF_UPDATE_PROBS[i]!) === 1) {
      probs[i] = dec.readLiteral(8);
    }
  }
  // mb_no_skip_coeff (§9.10)
  const mbNoSkipCoeff = dec.readBool(128);
  const probSkipFalse = mbNoSkipCoeff === 1 ? dec.readLiteral(8) : 0;
  if (dec.overflowed) {
    return { ok: false, detail: "corrupted or truncated WebP VP8 frame header" };
  }

  // Validate token partition table lengths before decoding macroblocks.
  const numPartitions = 1 << log2Partitions;
  const partTableStart = start + 10 + firstPartSize;
  const partTableBytes = (numPartitions - 1) * 3;
  const remaining = start + size - partTableStart;
  if (remaining < partTableBytes + 1) {
    return { ok: false, detail: "truncated WebP VP8 token partition table" };
  }
  const partDecoders: Array<Vp8BoolDecoder> = [];
  let partOffset = partTableStart + partTableBytes;
  for (let i = 0; i < numPartitions - 1; i += 1) {
    const p = partTableStart + i * 3;
    const partSize = bytes[p]! | (bytes[p + 1]! << 8) | (bytes[p + 2]! << 16);
    if (partSize === 0 || partOffset + partSize >= start + size) {
      return { ok: false, detail: "truncated WebP VP8 token partitions" };
    }
    partDecoders.push(new Vp8BoolDecoder(bytes, partOffset, partOffset + partSize));
    partOffset += partSize;
  }
  partDecoders.push(new Vp8BoolDecoder(bytes, partOffset, start + size));

  // Decode Partition 0 macroblock prediction modes (§11.1–§11.4).
  const skipFlags = new Uint8Array(mbCount);
  const bPredFlags = new Uint8Array(mbCount);
  const aboveBModes = new Uint8Array(mbCols * 4);
  const leftBModes = new Uint8Array(4);
  for (let r = 0; r < mbRows; r += 1) {
    leftBModes.fill(0);
    for (let c = 0; c < mbCols; c += 1) {
      if (segMapEnabled) {
        const bit = dec.readBool(segTreeProbs[0]!);
        dec.readBool(segTreeProbs[bit === 0 ? 1 : 2]!);
      }
      const mbIdx = r * mbCols + c;
      if (mbNoSkipCoeff === 1) {
        skipFlags[mbIdx] = dec.readBool(probSkipFalse);
      }
      const yMode = dec.readTree(VP8_KF_YMODE_TREE, VP8_KF_YMODE_PROBS);
      if (yMode === 4) {
        bPredFlags[mbIdx] = 1;
        for (let sr = 0; sr < 4; sr += 1) {
          for (let sc = 0; sc < 4; sc += 1) {
            const above = aboveBModes[c * 4 + sc]!;
            const left = leftBModes[sr]!;
            const bMode = dec.readTree(VP8_BMODE_TREE, VP8_KF_BMODE_PROBS, (above * 10 + left) * 9);
            aboveBModes[c * 4 + sc] = bMode;
            leftBModes[sr] = bMode;
          }
        }
      } else {
        const mapped = VP8_YMODE_TO_BMODE[yMode]!;
        aboveBModes.fill(mapped, c * 4, c * 4 + 4);
        leftBModes.fill(mapped);
      }
      dec.readTree(VP8_UV_MODE_TREE, VP8_KF_UV_MODE_PROBS);
      if (dec.overflowed) {
        return { ok: false, detail: "truncated or corrupted WebP VP8 macroblock headers" };
      }
    }
  }

  // Decode DCT residual tokens across all token partitions (§13.2–§13.3).
  const aboveNz = new Uint8Array(mbCols * 9);
  const leftNz = new Uint8Array(9);
  for (let r = 0; r < mbRows; r += 1) {
    const pDec = partDecoders[r % numPartitions]!;
    leftNz.fill(0);
    for (let c = 0; c < mbCols; c += 1) {
      const mbIdx = r * mbCols + c;
      const base = c * 9;
      if (skipFlags[mbIdx] === 1) {
        if (bPredFlags[mbIdx] === 0) {
          aboveNz[base] = 0;
          leftNz[0] = 0;
        }
        aboveNz.fill(0, base + 1, base + 9);
        leftNz.fill(0, 1, 9);
        continue;
      }
      const hasY2 = bPredFlags[mbIdx] === 0;
      if (hasY2) {
        const nz = decodeVp8Block(pDec, probs, 1, 0, aboveNz[base]! + leftNz[0]!);
        aboveNz[base] = nz;
        leftNz[0] = nz;
      }
      const yType = hasY2 ? 0 : 3;
      const yFirst = hasY2 ? 1 : 0;
      for (let sr = 0; sr < 4; sr += 1) {
        for (let sc = 0; sc < 4; sc += 1) {
          const nz = decodeVp8Block(
            pDec,
            probs,
            yType,
            yFirst,
            aboveNz[base + 1 + sc]! + leftNz[1 + sr]!,
          );
          aboveNz[base + 1 + sc] = nz;
          leftNz[1 + sr] = nz;
        }
      }
      for (let sr = 0; sr < 2; sr += 1) {
        for (let sc = 0; sc < 2; sc += 1) {
          const nz = decodeVp8Block(pDec, probs, 2, 0, aboveNz[base + 5 + sc]! + leftNz[5 + sr]!);
          aboveNz[base + 5 + sc] = nz;
          leftNz[5 + sr] = nz;
        }
      }
      for (let sr = 0; sr < 2; sr += 1) {
        for (let sc = 0; sc < 2; sc += 1) {
          const nz = decodeVp8Block(pDec, probs, 2, 0, aboveNz[base + 7 + sc]! + leftNz[7 + sr]!);
          aboveNz[base + 7 + sc] = nz;
          leftNz[7 + sr] = nz;
        }
      }
      if (pDec.overflowed) {
        return { ok: false, detail: "truncated or corrupted WebP VP8 token partition" };
      }
    }
  }
  return { ok: true, width, height };
}

// RFC 9649 §3: VP8L code-length order and 2D spatial distance map (120 xi, yi pairs).
const VP8L_CODE_LENGTH_ORDER = [
  17, 18, 0, 1, 2, 3, 4, 5, 16, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
] as const;

const VP8L_DISTANCE_MAP = new Int8Array([
  0, 1, 1, 0, 1, 1, -1, 1, 0, 2, 2, 0, 1, 2, -1, 2, 2, 1, -2, 1, 2, 2, -2, 2, 0, 3, 3, 0, 1, 3, -1,
  3, 3, 1, -3, 1, 2, 3, -2, 3, 3, 2, -3, 2, 0, 4, 4, 0, 1, 4, -1, 4, 4, 1, -4, 1, 3, 3, -3, 3, 2, 4,
  -2, 4, 4, 2, -4, 2, 0, 5, 3, 4, -3, 4, 4, 3, -4, 3, 5, 0, 1, 5, -1, 5, 5, 1, -5, 1, 2, 5, -2, 5,
  5, 2, -5, 2, 4, 4, -4, 4, 3, 5, -3, 5, 5, 3, -5, 3, 0, 6, 6, 0, 1, 6, -1, 6, 6, 1, -6, 1, 2, 6,
  -2, 6, 6, 2, -6, 2, 4, 5, -4, 5, 5, 4, -5, 4, 3, 6, -3, 6, 6, 3, -6, 3, 0, 7, 7, 0, 1, 7, -1, 7,
  5, 5, -5, 5, 7, 1, -7, 1, 4, 6, -4, 6, 6, 4, -6, 4, 2, 7, -2, 7, 7, 2, -7, 2, 3, 7, -3, 7, 7, 3,
  -7, 3, 5, 6, -5, 6, 6, 5, -6, 5, 8, 0, 4, 7, -4, 7, 7, 4, -7, 4, 8, 1, 8, 2, 6, 6, -6, 6, 8, 3, 5,
  7, -5, 7, 7, 5, -7, 5, 8, 4, 6, 7, -6, 7, 7, 6, -7, 6, 8, 5, 7, 7, -7, 7, 8, 6, 8, 7,
]);

class Vp8lBitReader {
  private readonly bytes: Uint8Array;
  private readonly start: number;
  private readonly end: number;
  private bitPos = 0;
  private readonly totalBits: number;
  eof = false;

  constructor(bytes: Uint8Array, start: number, end: number) {
    this.bytes = bytes;
    this.start = start;
    this.end = end;
    this.totalBits = Math.max(0, (end - start) * 8);
  }

  readBits(count: number): number {
    if (count === 0) return 0;
    if (this.bitPos + count > this.totalBits) {
      this.eof = true;
      return -1;
    }
    const byteIdx = this.start + (this.bitPos >>> 3);
    const shift = this.bitPos & 7;
    let raw = this.bytes[byteIdx]! >>> shift;
    let have = 8 - shift;
    let next = byteIdx + 1;
    while (have < count) {
      raw |= this.bytes[next]! << have;
      have += 8;
      next += 1;
    }
    this.bitPos += count;
    return raw & ((1 << count) - 1);
  }

  peek15(): number {
    const byteIdx = this.start + (this.bitPos >>> 3);
    const shift = this.bitPos & 7;
    const b0 = byteIdx < this.end ? this.bytes[byteIdx]! : 0;
    const b1 = byteIdx + 1 < this.end ? this.bytes[byteIdx + 1]! : 0;
    const b2 = byteIdx + 2 < this.end ? this.bytes[byteIdx + 2]! : 0;
    return ((b0 | (b1 << 8) | (b2 << 16)) >>> shift) & 0x7fff;
  }

  consume(count: number): boolean {
    if (this.bitPos + count > this.totalBits) {
      this.eof = true;
      return false;
    }
    this.bitPos += count;
    return true;
  }
}

interface Vp8lHuffmanTable {
  readonly singleSymbol: number;
  readonly secondSymbol: number;
  // 8-bit fast LUT: entry = (symbol << 4) | len, or -1 if len > 8 or invalid.
  readonly lut: Int32Array;
  // Canonical slow path for lengths 9..15: parallel tables of reversed-code lookup.
  readonly maxLen: number;
  readonly minCode: Int32Array;
  readonly maxCode: Int32Array;
  readonly valOffset: Int32Array;
  readonly symbols: Uint16Array;
}

const reverseBits = (value: number, bits: number): number => {
  let v = value;
  let out = 0;
  for (let i = 0; i < bits; i += 1) {
    out = (out << 1) | (v & 1);
    v >>>= 1;
  }
  return out;
};

const EMPTY_I32 = new Int32Array(0);
const EMPTY_U16 = new Uint16Array(0);

function buildSingleSymbolTable(symbol: number): Vp8lHuffmanTable {
  return {
    singleSymbol: symbol,
    secondSymbol: -1,
    lut: EMPTY_I32,
    maxLen: 0,
    minCode: EMPTY_I32,
    maxCode: EMPTY_I32,
    valOffset: EMPTY_I32,
    symbols: EMPTY_U16,
  };
}

function buildVp8lHuffmanTable(
  codeLengths: Uint8Array,
  allowSingleAnyLen: boolean,
): Vp8lHuffmanTable | null {
  const counts = new Int32Array(16);
  let nonZeroCount = 0;
  let lastSymbol = -1;
  let maxLen = 0;
  for (let sym = 0; sym < codeLengths.length; sym += 1) {
    const len = codeLengths[sym]!;
    if (len > 15) return null;
    if (len > 0) {
      counts[len] = counts[len]! + 1;
      nonZeroCount += 1;
      lastSymbol = sym;
      if (len > maxLen) maxLen = len;
    }
  }
  if (nonZeroCount === 0) return null;
  if (nonZeroCount === 1) {
    if (!allowSingleAnyLen && codeLengths[lastSymbol]! !== 1) return null;
    return buildSingleSymbolTable(lastSymbol);
  }

  // Exact Kraft inequality check: VP8L prefix codes must be complete trees.
  let kraft = 0;
  for (let len = 1; len <= maxLen; len += 1) {
    kraft += counts[len]! << (maxLen - len);
  }
  if (kraft !== 1 << maxLen) return null;

  const firstCode = new Int32Array(16);
  const valOffset = new Int32Array(16);
  const minCode = new Int32Array(16);
  const maxCode = new Int32Array(16);
  let code = 0;
  let offset = 0;
  for (let len = 1; len <= 15; len += 1) {
    firstCode[len] = code;
    valOffset[len] = offset;
    if (counts[len]! > 0) {
      minCode[len] = code;
      maxCode[len] = code + counts[len]! - 1;
    } else {
      minCode[len] = 0;
      maxCode[len] = -1;
    }
    code = (code + counts[len]!) << 1;
    offset += counts[len]!;
  }

  const symbols = new Uint16Array(nonZeroCount);
  const nextPos = new Int32Array(valOffset);
  const lut = new Int32Array(256).fill(-1);
  const nextCode = new Int32Array(firstCode);
  for (let sym = 0; sym < codeLengths.length; sym += 1) {
    const len = codeLengths[sym]!;
    if (len === 0) continue;
    symbols[nextPos[len]!] = sym;
    nextPos[len] = nextPos[len]! + 1;
    const assigned = nextCode[len]!;
    nextCode[len] = assigned + 1;
    if (len <= 8) {
      const rev = reverseBits(assigned, len);
      const step = 1 << len;
      const entry = (sym << 4) | len;
      for (let i = rev; i < 256; i += step) {
        lut[i] = entry;
      }
    }
  }
  return { singleSymbol: -1, secondSymbol: -1, lut, maxLen, minCode, maxCode, valOffset, symbols };
}

function decodeVp8lSymbol(reader: Vp8lBitReader, table: Vp8lHuffmanTable): number {
  if (table.singleSymbol >= 0) {
    if (table.secondSymbol < 0) return table.singleSymbol;
    const bit = reader.readBits(1);
    return bit < 0 ? -1 : bit === 0 ? table.singleSymbol : table.secondSymbol;
  }
  const peek = reader.peek15();
  const fast = table.lut[peek & 0xff]!;
  if (fast >= 0) {
    const len = fast & 0x0f;
    return reader.consume(len) ? fast >>> 4 : -1;
  }
  let code = 0;
  for (let len = 1; len <= table.maxLen; len += 1) {
    code = (code << 1) | ((peek >>> (len - 1)) & 1);
    if (code <= table.maxCode[len]!) {
      if (!reader.consume(len)) return -1;
      return table.symbols[table.valOffset[len]! + (code - table.minCode[len]!)]!;
    }
  }
  return -1;
}

function readVp8lPrefixCode(reader: Vp8lBitReader, alphabetSize: number): Vp8lHuffmanTable | null {
  const isSimple = reader.readBits(1);
  if (isSimple < 0) return null;
  if (isSimple === 1) {
    const numSymbols = reader.readBits(1) + 1;
    const isFirst8Bits = reader.readBits(1);
    if (numSymbols < 1 || isFirst8Bits < 0) return null;
    const sym0 = reader.readBits(isFirst8Bits === 1 ? 8 : 1);
    if (sym0 < 0 || sym0 >= alphabetSize) return null;
    if (numSymbols === 1) return buildSingleSymbolTable(sym0);
    const sym1 = reader.readBits(8);
    if (sym1 < 0 || sym1 >= alphabetSize || sym0 === sym1) return null;
    return {
      singleSymbol: sym0,
      secondSymbol: sym1,
      lut: EMPTY_I32,
      maxLen: 1,
      minCode: EMPTY_I32,
      maxCode: EMPTY_I32,
      valOffset: EMPTY_I32,
      symbols: EMPTY_U16,
    };
  }

  const numCodeLengths = reader.readBits(4) + 4;
  if (numCodeLengths < 4 || numCodeLengths > 19) return null;
  const clLengths = new Uint8Array(19);
  for (let i = 0; i < numCodeLengths; i += 1) {
    const len = reader.readBits(3);
    if (len < 0) return null;
    clLengths[VP8L_CODE_LENGTH_ORDER[i]!] = len;
  }
  const clTable = buildVp8lHuffmanTable(clLengths, true);
  if (clTable === null) return null;

  const useMaxSymbol = reader.readBits(1);
  if (useMaxSymbol < 0) return null;
  let maxSymbol = alphabetSize;
  if (useMaxSymbol === 1) {
    const lengthNbits = reader.readBits(3);
    if (lengthNbits < 0) return null;
    const raw = reader.readBits(2 + 2 * lengthNbits);
    if (raw < 0) return null;
    maxSymbol = 2 + raw;
    if (maxSymbol > alphabetSize) return null;
  }

  const lengths = new Uint8Array(alphabetSize);
  let prevLen = 8;
  let sym = 0;
  while (sym < alphabetSize && maxSymbol > 0) {
    maxSymbol -= 1;
    const code = decodeVp8lSymbol(reader, clTable);
    if (code < 0) return null;
    if (code < 16) {
      lengths[sym] = code;
      sym += 1;
      if (code !== 0) prevLen = code;
    } else if (code === 16) {
      const extra = reader.readBits(2);
      if (extra < 0) return null;
      const repeat = 3 + extra;
      if (sym + repeat > alphabetSize) return null;
      lengths.fill(prevLen, sym, sym + repeat);
      sym += repeat;
    } else {
      const extra = reader.readBits(code === 17 ? 3 : 7);
      if (extra < 0) return null;
      const repeat = (code === 17 ? 3 : 11) + extra;
      if (sym + repeat > alphabetSize) return null;
      sym += repeat;
    }
  }
  return buildVp8lHuffmanTable(lengths, false);
}

function decodeVp8lPrefixValue(reader: Vp8lBitReader, prefixCode: number): number {
  if (prefixCode < 4) return prefixCode + 1;
  const extraBits = (prefixCode - 2) >>> 1;
  const offset = (2 + (prefixCode & 1)) << extraBits;
  const extra = reader.readBits(extraBits);
  return extra < 0 ? -1 : offset + extra + 1;
}

function vp8lPlaneCodeToDistance(width: number, planeCode: number): number {
  if (planeCode > 120) return planeCode - 120;
  const idx = (planeCode - 1) * 2;
  const xi = VP8L_DISTANCE_MAP[idx]!;
  const yi = VP8L_DISTANCE_MAP[idx + 1]!;
  const dist = xi + yi * width;
  return dist < 1 ? 1 : dist;
}

function decodeVp8lImageStream(
  reader: Vp8lBitReader,
  width: number,
  height: number,
  isMainImage: boolean,
  capturePixels: boolean,
  budget: { work: number },
):
  | { readonly ok: true; readonly pixels: Uint32Array | null }
  | { readonly ok: false; readonly detail: string } {
  const totalPixels = width * height;
  if (totalPixels <= 0 || budget.work + totalPixels > MAX_WEBP_WORK_UNITS) {
    return { ok: false, detail: "WebP VP8L image exceeds decode safety limit" };
  }
  budget.work += totalPixels;

  const useColorCache = reader.readBits(1);
  if (useColorCache < 0) return { ok: false, detail: "truncated WebP VP8L image header" };
  let colorCacheBits = 0;
  let colorCacheSize = 0;
  if (useColorCache === 1) {
    colorCacheBits = reader.readBits(4);
    if (colorCacheBits < 1 || colorCacheBits > 11) {
      return { ok: false, detail: "invalid WebP VP8L color cache size" };
    }
    colorCacheSize = 1 << colorCacheBits;
  }

  let numGroups = 1;
  let huffmanBits = 0;
  let huffmanSubWidth = 0;
  let entropyImage: Uint32Array | null = null;
  if (isMainImage) {
    const useMeta = reader.readBits(1);
    if (useMeta < 0) return { ok: false, detail: "truncated WebP VP8L meta prefix header" };
    if (useMeta === 1) {
      const rawBits = reader.readBits(3);
      if (rawBits < 0) return { ok: false, detail: "truncated WebP VP8L meta prefix bits" };
      huffmanBits = rawBits + 2;
      huffmanSubWidth = (width + (1 << huffmanBits) - 1) >>> huffmanBits;
      const huffmanSubHeight = (height + (1 << huffmanBits) - 1) >>> huffmanBits;
      const sub = decodeVp8lImageStream(
        reader,
        huffmanSubWidth,
        huffmanSubHeight,
        false,
        true,
        budget,
      );
      if (!sub.ok) return sub;
      entropyImage = sub.pixels!;
      let maxGroup = 0;
      for (let i = 0; i < entropyImage.length; i += 1) {
        const g = (entropyImage[i]! >>> 8) & 0xffff;
        if (g > maxGroup) maxGroup = g;
      }
      numGroups = maxGroup + 1;
    }
  }

  const alphabetSizes = [256 + 24 + colorCacheSize, 256, 256, 256, 40] as const;
  if (
    numGroups > MAX_VP8L_PREFIX_GROUPS ||
    budget.work + numGroups * VP8L_GROUP_WORK_COST > MAX_WEBP_WORK_UNITS
  ) {
    return { ok: false, detail: "WebP VP8L prefix group count exceeds decode safety limit" };
  }
  budget.work += numGroups * VP8L_GROUP_WORK_COST;
  const groups: Array<ReadonlyArray<Vp8lHuffmanTable>> = [];
  for (let g = 0; g < numGroups; g += 1) {
    const group: Array<Vp8lHuffmanTable> = [];
    for (let t = 0; t < 5; t += 1) {
      const table = readVp8lPrefixCode(reader, alphabetSizes[t]!);
      if (table === null) {
        return { ok: false, detail: "corrupted or truncated WebP VP8L prefix code" };
      }
      group.push(table);
    }
    groups.push(group);
  }

  const out = capturePixels ? new Uint32Array(totalPixels) : null;
  const cache = capturePixels && colorCacheSize > 0 ? new Uint32Array(colorCacheSize) : null;
  const cacheShift = 32 - colorCacheBits;
  let pos = 0;
  let x = 0;
  let y = 0;
  let group = groups[0]!;
  while (pos < totalPixels) {
    if (entropyImage !== null) {
      const gIdx =
        (entropyImage[(y >>> huffmanBits) * huffmanSubWidth + (x >>> huffmanBits)]! >>> 8) & 0xffff;
      group = groups[gIdx]!;
    }
    const green = decodeVp8lSymbol(reader, group[0]!);
    if (green < 0) return { ok: false, detail: "truncated or corrupted WebP VP8L pixel stream" };
    if (green < 256) {
      const red = decodeVp8lSymbol(reader, group[1]!);
      const blue = decodeVp8lSymbol(reader, group[2]!);
      const alpha = decodeVp8lSymbol(reader, group[3]!);
      if (red < 0 || blue < 0 || alpha < 0) {
        return { ok: false, detail: "truncated or corrupted WebP VP8L pixel stream" };
      }
      if (out !== null) {
        const argb = ((alpha << 24) | (red << 16) | (green << 8) | blue) >>> 0;
        out[pos] = argb;
        if (cache !== null) cache[Math.imul(argb, 0x1e35a7bd) >>> cacheShift] = argb;
      }
      pos += 1;
      if (entropyImage !== null) {
        x += 1;
        if (x === width) {
          x = 0;
          y += 1;
        }
      }
    } else if (green < 280) {
      const length = decodeVp8lPrefixValue(reader, green - 256);
      if (length < 1) return { ok: false, detail: "truncated WebP VP8L LZ77 length" };
      const distSymbol = decodeVp8lSymbol(reader, group[4]!);
      if (distSymbol < 0) return { ok: false, detail: "truncated WebP VP8L LZ77 distance" };
      const planeCode = decodeVp8lPrefixValue(reader, distSymbol);
      if (planeCode < 1) return { ok: false, detail: "truncated WebP VP8L LZ77 distance" };
      const dist = vp8lPlaneCodeToDistance(width, planeCode);
      if (dist > pos || pos + length > totalPixels) {
        return { ok: false, detail: "corrupted WebP VP8L LZ77 backreference" };
      }
      if (out !== null) {
        for (let i = 0; i < length; i += 1) {
          const argb = out[pos + i - dist]!;
          out[pos + i] = argb;
          if (cache !== null) cache[Math.imul(argb, 0x1e35a7bd) >>> cacheShift] = argb;
        }
      }
      pos += length;
      if (entropyImage !== null) {
        const nextX = x + length;
        if (nextX < width) {
          x = nextX;
        } else {
          y += Math.floor(nextX / width);
          x = nextX % width;
        }
      }
    } else {
      const cacheIdx = green - 280;
      if (cacheIdx >= colorCacheSize) {
        return { ok: false, detail: "invalid WebP VP8L color cache index" };
      }
      if (out !== null && cache !== null) {
        out[pos] = cache[cacheIdx]!;
      }
      pos += 1;
      if (entropyImage !== null) {
        x += 1;
        if (x === width) {
          x = 0;
          y += 1;
        }
      }
    }
  }
  return { ok: true, pixels: out };
}

export function validateVp8lStream(
  bytes: Uint8Array,
  start: number,
  end: number,
  width: number,
  height: number,
): WebpChunkResult {
  if (width <= 0 || height <= 0 || width * height > MAX_WEBP_WORK_UNITS) {
    return { ok: false, detail: "WebP VP8L dimensions exceed safety limit" };
  }
  const reader = new Vp8lBitReader(bytes, start, end);
  const budget = { work: 0 };
  let curWidth = width;
  const curHeight = height;
  let seenTransforms = 0;
  for (;;) {
    const hasTransform = reader.readBits(1);
    if (hasTransform < 0) return { ok: false, detail: "truncated WebP VP8L transform header" };
    if (hasTransform === 0) break;
    const transformType = reader.readBits(2);
    if (transformType < 0) return { ok: false, detail: "truncated WebP VP8L transform type" };
    if ((seenTransforms & (1 << transformType)) !== 0) {
      return { ok: false, detail: "duplicate WebP VP8L transform" };
    }
    seenTransforms |= 1 << transformType;
    if (transformType === 0 || transformType === 1) {
      const rawBits = reader.readBits(3);
      if (rawBits < 0) return { ok: false, detail: "truncated WebP VP8L transform size" };
      const sizeBits = rawBits + 2;
      const subW = (curWidth + (1 << sizeBits) - 1) >>> sizeBits;
      const subH = (curHeight + (1 << sizeBits) - 1) >>> sizeBits;
      const sub = decodeVp8lImageStream(reader, subW, subH, false, false, budget);
      if (!sub.ok) return sub;
    } else if (transformType === 3) {
      const rawSize = reader.readBits(8);
      if (rawSize < 0) return { ok: false, detail: "truncated WebP VP8L palette header" };
      const colorTableSize = rawSize + 1;
      const sub = decodeVp8lImageStream(reader, colorTableSize, 1, false, false, budget);
      if (!sub.ok) return sub;
      const widthBits =
        colorTableSize <= 2 ? 3 : colorTableSize <= 4 ? 2 : colorTableSize <= 16 ? 1 : 0;
      curWidth = (curWidth + (1 << widthBits) - 1) >>> widthBits;
    }
  }
  const main = decodeVp8lImageStream(reader, curWidth, curHeight, true, false, budget);
  if (!main.ok) return main;
  if (reader.eof) return { ok: false, detail: "truncated WebP VP8L image stream" };
  return { ok: true, width, height };
}

export function validateVp8lChunk(bytes: Uint8Array, start: number, size: number): WebpChunkResult {
  if (size < 6) return { ok: false, detail: "truncated WebP VP8L lossless chunk" };
  if (bytes[start] !== 0x2f) return { ok: false, detail: "invalid WebP VP8L signature" };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const bits = view.getUint32(start + 1, true);
  const width = (bits & 0x3fff) + 1;
  const height = ((bits >>> 14) & 0x3fff) + 1;
  const version = (bits >>> 29) & 7;
  if (version !== 0) return { ok: false, detail: `unsupported WebP VP8L version ${version}` };
  return validateVp8lStream(bytes, start + 5, start + size, width, height);
}
