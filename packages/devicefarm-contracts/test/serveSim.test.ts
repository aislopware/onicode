import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import fc from "fast-check";

import {
  decodeVideoFrame,
  encodeInputFrame,
  encodeLenPrefixed,
  encodeTaggedJson,
  encodeVideoEndFrame,
  encodeVideoFrame,
  type InputFrame,
  InputTag,
  isPng,
  LenPrefixDecoder,
  MAX_FRAME_BYTES,
  MAX_INPUT_FRAME_BYTES,
  mjpegPart,
  parseImageDimensions,
  parseInputFrame,
  ScreenConfig,
  sniffImage,
  splitVideoFrame,
  VideoTag,
} from "../src/serveSim.ts";

const utf8 = (text: string) => new TextEncoder().encode(text);
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

const u32 = (value: number) => {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value);
  return Array.from(out);
};
const u16 = (value: number) => [(value >> 8) & 0xff, value & 0xff];

const pngWithDims = (width: number, height: number) =>
  Uint8Array.from([
    0x89,
    ...utf8("PNG\r\n\x1a\n"),
    ...u32(13),
    ...utf8("IHDR"),
    ...u32(width),
    ...u32(height),
  ]);

const jpegWithSof = (marker: number, width: number, height: number) =>
  Uint8Array.from([
    0xff,
    0xd8,
    0xff,
    0xe0,
    0x00,
    0x10,
    ...Array.from({ length: 14 }, () => 0),
    0xff,
    0xc4,
    0x00,
    0x04,
    0x00,
    0x00,
    0xff,
    0xff,
    marker,
    ...u16(11),
    8,
    ...u16(height),
    ...u16(width),
    1,
    1,
    0x11,
    0,
    0xff,
    0xd9,
  ]);

describe("video frames", () => {
  it("frames as [u32 BE (1 + len)][tag][payload] and decodes at an offset", () => {
    const frame = encodeVideoFrame(VideoTag.seedImage, Uint8Array.of(9, 8, 7));
    expect(Array.from(frame)).toStrictEqual([0, 0, 0, 4, 4, 9, 8, 7]);
    const stream = Uint8Array.from([0xaa, ...frame]);
    const decoded = decodeVideoFrame(stream, 1);
    expect(decoded?.tag).toBe(VideoTag.seedImage);
    expect(Array.from(decoded?.payload ?? [])).toStrictEqual([9, 8, 7]);
    expect(decoded?.consumed).toBe(8);
    expect(decodeVideoFrame(frame.subarray(0, 7))).toBeUndefined();
    expect(decodeVideoFrame(Uint8Array.of(0, 0, 0, 0, 1))).toBeUndefined();
    expect(decodeVideoFrame(Uint8Array.from([...u32(MAX_FRAME_BYTES + 1), 1]))).toBeUndefined();
  });

  it("writes the tag-7 end frame like the hub", () => {
    const frame = encodeVideoEndFrame('lease "x" ended');
    const body = '{"reason":"lease \\"x\\" ended"}';
    expect(Array.from(frame.subarray(0, 5))).toStrictEqual([...u32(1 + body.length), 7]);
    expect(text(frame.subarray(5))).toBe(body);
    expect(splitVideoFrame(frame.subarray(4))?.tag).toBe(VideoTag.end);
    expect(splitVideoFrame(new Uint8Array(0))).toBeUndefined();
  });
});

describe("LenPrefixDecoder", () => {
  it("reassembles frames from any chunking", () => {
    fc.assert(
      fc.property(
        fc.array(fc.uint8Array({ maxLength: 300 }), { maxLength: 20 }),
        fc.array(fc.integer({ min: 1, max: 97 }), { minLength: 1, maxLength: 10 }),
        (payloads, cuts) => {
          const wire = Uint8Array.from(
            payloads.flatMap((payload) => [...encodeLenPrefixed(payload)]),
          );
          const decoder = new LenPrefixDecoder();
          const out: Array<Uint8Array> = [];
          let offset = 0;
          let cut = 0;
          while (offset < wire.length) {
            const size = cuts[cut % cuts.length] ?? 1;
            out.push(...decoder.push(wire.subarray(offset, offset + size)));
            offset += size;
            cut += 1;
          }
          expect(out.map((frame) => Array.from(frame))).toStrictEqual(
            payloads.map((payload) => Array.from(payload)),
          );
          expect(decoder.pending).toBe(0);
          expect(decoder.overflowed).toBe(false);
        },
      ),
    );
  });

  it("keeps a partial frame pending and fails closed on an oversized header", () => {
    const decoder = new LenPrefixDecoder(8);
    expect(decoder.push(Uint8Array.of(0, 0, 0, 3, 1))).toStrictEqual([]);
    expect(decoder.pending).toBe(5);
    expect(decoder.push(Uint8Array.of(2, 3)).map((frame) => Array.from(frame))).toStrictEqual([
      [1, 2, 3],
    ]);
    expect(decoder.push(Uint8Array.from([...u32(9), 0]))).toStrictEqual([]);
    expect(decoder.overflowed).toBe(true);
    expect(decoder.push(encodeLenPrefixed(Uint8Array.of(1)))).toStrictEqual([]);
  });

  it("returns copies that later pushes do not overwrite", () => {
    const decoder = new LenPrefixDecoder();
    const [first] = decoder.push(encodeLenPrefixed(Uint8Array.of(1, 2, 3)));
    decoder.push(encodeLenPrefixed(new Uint8Array(10_000).fill(7)));
    expect(Array.from(first ?? [])).toStrictEqual([1, 2, 3]);
  });
});

describe("input frames", () => {
  const frames: ReadonlyArray<InputFrame> = [
    { tag: InputTag.touch, body: { type: "begin", x: 0.25, y: 1 } },
    { tag: InputTag.button, body: { button: "app_switcher" } },
    { tag: InputTag.key, body: { type: "down", usage: 0xe1 } },
    { tag: InputTag.orientation, body: { orientation: "landscape_left" } },
    { tag: InputTag.scroll, body: { x: 0.5, y: 0.5, dx: -3.5, dy: 12 } },
  ];

  it("round-trips every client message", () => {
    for (const frame of frames) {
      expect(parseInputFrame(encodeInputFrame(frame))).toStrictEqual(frame);
    }
  });

  it("applies the agent's leniency and defaults", () => {
    expect(parseInputFrame(encodeTaggedJson(InputTag.button, { type: "home" }))).toStrictEqual({
      tag: InputTag.button,
      body: { button: "home" },
    });
    expect(parseInputFrame(encodeTaggedJson(InputTag.scroll, { dy: 4, x: "left" }))).toStrictEqual({
      tag: InputTag.scroll,
      body: { x: 0.5, y: 0.5, dx: 0, dy: 4 },
    });
  });

  it("drops what the agent drops", () => {
    const rejected = [
      encodeTaggedJson(InputTag.touch, { type: "begin", x: 1.5, y: 0 }),
      encodeTaggedJson(InputTag.touch, { type: "tap", x: 0, y: 0 }),
      encodeTaggedJson(InputTag.button, { button: 1, type: "home" }),
      encodeTaggedJson(InputTag.key, { type: "down", usage: 256 }),
      encodeTaggedJson(InputTag.key, { type: "press", usage: 4 }),
      encodeTaggedJson(InputTag.orientation, { orientation: "sideways" }),
      encodeTaggedJson(InputTag.scroll, { x: -0.1 }),
      encodeTaggedJson(0x05, {}),
      encodeTaggedJson(InputTag.touch, [0, 0]),
      Uint8Array.from([InputTag.touch, 0xff, 0xfe]),
      Uint8Array.from([InputTag.touch, ...utf8("{")]),
      new Uint8Array(0),
      Uint8Array.from([InputTag.scroll, ...utf8(`{"pad":"${"x".repeat(MAX_INPUT_FRAME_BYTES)}"}`)]),
    ];
    for (const frame of rejected) {
      expect(parseInputFrame(frame)).toBeUndefined();
    }
  });

  it("encodes the screen config in the agent's key order", () => {
    const encode = Schema.encodeSync(ScreenConfig);
    expect(JSON.stringify(encode({ height: 2556, orientation: "portrait", width: 1179 }))).toBe(
      '{"height":2556,"orientation":"portrait","width":1179}',
    );
    expect(
      JSON.stringify(
        encode({ width: 1080, height: 2400, orientation: "portrait", inputUnavailable: true }),
      ),
    ).toBe('{"height":2400,"inputUnavailable":true,"orientation":"portrait","width":1080}');
  });
});

describe("images", () => {
  it("sniffs JPEG by SOI and treats anything else as PNG", () => {
    expect(sniffImage(Uint8Array.of(0xff, 0xd8, 0xff, 0xe0))).toBe("image/jpeg");
    expect(sniffImage(pngWithDims(1, 1))).toBe("image/png");
    expect(sniffImage(new Uint8Array(0))).toBe("image/png");
    expect(isPng(pngWithDims(1, 1))).toBe(true);
    expect(isPng(Uint8Array.of(0x89, 0x50))).toBe(false);
  });

  it("wraps a frame as one multipart part", () => {
    const jpeg = Uint8Array.of(0xff, 0xd8, 1, 2);
    expect(Array.from(mjpegPart(jpeg))).toStrictEqual([
      ...utf8("--frame\r\nContent-Type: image/jpeg\r\nContent-Length: 4\r\n\r\n"),
      ...jpeg,
      ...utf8("\r\n"),
    ]);
  });

  it("reads PNG IHDR and JPEG SOFn dimensions", () => {
    expect(parseImageDimensions(pngWithDims(1179, 2556))).toStrictEqual({
      width: 1179,
      height: 2556,
    });
    expect(parseImageDimensions(pngWithDims(2048, 2732))).toStrictEqual({
      width: 2048,
      height: 2732,
    });
    expect(parseImageDimensions(pngWithDims(0, 100))).toBeUndefined();
    expect(
      parseImageDimensions(Uint8Array.from([0x89, ...utf8("PNG\r\n\x1a\nshort")])),
    ).toBeUndefined();
    expect(parseImageDimensions(jpegWithSof(0xc0, 1290, 2796))).toStrictEqual({
      width: 1290,
      height: 2796,
    });
    expect(parseImageDimensions(jpegWithSof(0xc2, 1668, 2388))).toStrictEqual({
      width: 1668,
      height: 2388,
    });
    expect(parseImageDimensions(jpegWithSof(0xc0, 0, 100))).toBeUndefined();
    expect(parseImageDimensions(Uint8Array.of(0xff, 0xd8, 0xff, 0xc0, 0x00, 0x01))).toBeUndefined();
    expect(parseImageDimensions(Uint8Array.of(0xff, 0xd8, 0xff, 0xd9))).toBeUndefined();
    expect(parseImageDimensions(utf8("not an image"))).toBeUndefined();
  });
});
