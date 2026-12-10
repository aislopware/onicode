import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { skipNone, U32, U8 } from "./serde.ts";

/** Tags of `serve-sim` video frames: `[u32 BE (1 + len)][u8 tag][payload]`. */
export const VideoTag = {
  avcc: 1,
  keyframe: 2,
  delta: 3,
  seedImage: 4,
  end: 7,
} as const;
export type VideoTag = (typeof VideoTag)[keyof typeof VideoTag];

/** Client -> device tags of `serve-sim` input messages: `[u8 tag][UTF-8 JSON]`. */
export const InputTag = {
  touch: 0x03,
  button: 0x04,
  key: 0x06,
  orientation: 0x07,
  scroll: 0x0b,
} as const;
export type InputTag = (typeof InputTag)[keyof typeof InputTag];

/** Device -> client tags of `serve-sim` input messages. */
export const ServerTag = {
  screenConfig: 0x82,
  admitted: 0x83,
  response: 0x90,
} as const;
export type ServerTag = (typeof ServerTag)[keyof typeof ServerTag];

export const MAX_FRAME_BYTES = 16 << 20;
export const MAX_INPUT_FRAME_BYTES = 64 * 1024;

export const CLOSE_LEASE_ENDED = 4001;
export const CLOSE_MESSAGE_TOO_BIG = 1009;
export const CLOSE_STREAM_OPEN_FAILED = 1011;

export const MJPEG_CONTENT_TYPE = "multipart/x-mixed-replace; boundary=frame";

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const concat = (parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

const u32be = (value: number): Uint8Array => {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value);
  return out;
};

const readU32be = (bytes: Uint8Array, offset: number): number =>
  new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0);

export const encodeLenPrefixed = (payload: Uint8Array): Uint8Array =>
  concat([u32be(payload.length), payload]);

export const encodeVideoFrame = (tag: VideoTag, payload: Uint8Array): Uint8Array =>
  concat([u32be(1 + payload.length), Uint8Array.of(tag), payload]);

/** The tag-7 frame the hub appends when a lease ends mid-stream. */
export const encodeVideoEndFrame = (reason: string): Uint8Array =>
  encodeVideoFrame(VideoTag.end, utf8Encoder.encode(JSON.stringify({ reason })));

export interface VideoFrame {
  readonly tag: number;
  readonly payload: Uint8Array;
}

/** Splits a length-prefix payload into its video tag and body. */
export const splitVideoFrame = (frame: Uint8Array): VideoFrame | undefined =>
  frame.length === 0 ? undefined : { tag: frame[0] ?? 0, payload: frame.subarray(1) };

export interface DecodedVideoFrame extends VideoFrame {
  readonly consumed: number;
}

/** Decodes one video frame at `offset`, or `undefined` while incomplete, empty or over the cap. */
export const decodeVideoFrame = (bytes: Uint8Array, offset = 0): DecodedVideoFrame | undefined => {
  if (bytes.length - offset < 5) return undefined;
  const total = readU32be(bytes, offset);
  if (total === 0 || total > MAX_FRAME_BYTES || bytes.length - offset < 4 + total) {
    return undefined;
  }
  return {
    tag: bytes[offset + 4] ?? 0,
    payload: bytes.subarray(offset + 5, offset + 4 + total),
    consumed: 4 + total,
  };
};

/**
 * Reassembles `[u32 BE len][payload]` frames from arbitrary chunks. Consumed bytes are skipped by
 * offset and compacted only when the buffer must grow. A declared length over the cap sets
 * `overflowed`; the stream is unrecoverable after that.
 */
export class LenPrefixDecoder {
  readonly #maxFrameBytes: number;
  #buffer = new Uint8Array(0);
  #start = 0;
  #end = 0;
  #overflowed = false;

  constructor(maxFrameBytes: number = MAX_FRAME_BYTES) {
    this.#maxFrameBytes = maxFrameBytes;
  }

  get overflowed(): boolean {
    return this.#overflowed;
  }

  get pending(): number {
    return this.#end - this.#start;
  }

  push(chunk: Uint8Array): ReadonlyArray<Uint8Array> {
    if (this.#overflowed) return [];
    this.#append(chunk);
    const frames: Array<Uint8Array> = [];
    while (this.#end - this.#start >= 4) {
      const length = readU32be(this.#buffer, this.#start);
      if (length > this.#maxFrameBytes) {
        this.#overflowed = true;
        this.#buffer = new Uint8Array(0);
        this.#start = 0;
        this.#end = 0;
        return frames;
      }
      const frameEnd = this.#start + 4 + length;
      if (frameEnd > this.#end) break;
      frames.push(this.#buffer.slice(this.#start + 4, frameEnd));
      this.#start = frameEnd;
    }
    if (this.#start === this.#end) {
      this.#start = 0;
      this.#end = 0;
    }
    return frames;
  }

  #append(chunk: Uint8Array): void {
    if (this.#end + chunk.length > this.#buffer.length) {
      const pending = this.#end - this.#start;
      const needed = pending + chunk.length;
      if (needed > this.#buffer.length) {
        const grown = new Uint8Array(Math.max(needed, this.#buffer.length * 2, 4096));
        grown.set(this.#buffer.subarray(this.#start, this.#end));
        this.#buffer = grown;
      } else {
        this.#buffer.copyWithin(0, this.#start, this.#end);
      }
      this.#start = 0;
      this.#end = pending;
    }
    this.#buffer.set(chunk, this.#end);
    this.#end += chunk.length;
  }
}

/** A `serve-sim` input message body: `[u8 tag][UTF-8 JSON]`. */
export const encodeTaggedJson = (tag: number, value: unknown): Uint8Array =>
  concat([Uint8Array.of(tag), utf8Encoder.encode(JSON.stringify(value))]);

export const Orientation = Schema.Literals([
  "portrait",
  "portrait_upside_down",
  "landscape_left",
  "landscape_right",
]);
export type Orientation = typeof Orientation.Type;

/** Body of `ServerTag.screenConfig`; keys in the agent's (alphabetical) wire order. */
export const ScreenConfig = Schema.Struct({
  height: U32,
  inputUnavailable: skipNone(Schema.Literal(true)),
  orientation: Orientation,
  width: U32,
});
export type ScreenConfig = typeof ScreenConfig.Type;

const UnitCoordinate = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));

export const TouchPhase = Schema.Literals(["begin", "move", "end"]);
export const DeviceButton = Schema.Literals(["home", "app_switcher", "lock", "back"]);
export const KeyDirection = Schema.Literals(["down", "up"]);

export const TouchInput = Schema.Struct({ type: TouchPhase, x: UnitCoordinate, y: UnitCoordinate });
export const ButtonInput = Schema.Struct({ button: DeviceButton });
export const KeyInput = Schema.Struct({ type: KeyDirection, usage: U8 });
export const OrientationInput = Schema.Struct({ orientation: Orientation });
export const ScrollInput = Schema.Struct({
  x: UnitCoordinate,
  y: UnitCoordinate,
  dx: Schema.Finite,
  dy: Schema.Finite,
});

export const InputFrame = Schema.Union([
  Schema.Struct({ tag: Schema.Literal(InputTag.touch), body: TouchInput }),
  Schema.Struct({ tag: Schema.Literal(InputTag.button), body: ButtonInput }),
  Schema.Struct({ tag: Schema.Literal(InputTag.key), body: KeyInput }),
  Schema.Struct({ tag: Schema.Literal(InputTag.orientation), body: OrientationInput }),
  Schema.Struct({ tag: Schema.Literal(InputTag.scroll), body: ScrollInput }),
]);
export type InputFrame = typeof InputFrame.Type;

export const encodeInputFrame = (frame: InputFrame): Uint8Array =>
  encodeTaggedJson(frame.tag, frame.body);

const decodeTouch = Schema.decodeUnknownOption(TouchInput);
const decodeButton = Schema.decodeUnknownOption(DeviceButton);
const decodeKey = Schema.decodeUnknownOption(KeyInput);
const decodeOrientation = Schema.decodeUnknownOption(OrientationInput);
const decodeScroll = Schema.decodeUnknownOption(ScrollInput);

const isRecord = (value: unknown): value is { readonly [key: string]: unknown } =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const numberOr = (value: unknown, fallback: number): unknown =>
  typeof value === "number" ? value : fallback;

/**
 * Parses one client input message like the agent does: oversized frames, invalid UTF-8 or JSON,
 * unknown tags and out-of-range values yield `undefined`. A button may be named by `type`, and
 * missing or non-numeric scroll fields take their defaults.
 */
export const parseInputFrame = (frame: Uint8Array): InputFrame | undefined => {
  if (frame.length === 0 || frame.length > MAX_INPUT_FRAME_BYTES) return undefined;
  let body: unknown;
  try {
    body = JSON.parse(utf8Decoder.decode(frame.subarray(1)));
  } catch {
    return undefined;
  }
  if (!isRecord(body)) return undefined;
  switch (frame[0]) {
    case InputTag.touch:
      return Option.getOrUndefined(
        Option.map(decodeTouch(body), (touch) => ({ tag: InputTag.touch, body: touch })),
      );
    case InputTag.button:
      return Option.getOrUndefined(
        Option.map(decodeButton("button" in body ? body.button : body.type), (button) => ({
          tag: InputTag.button,
          body: { button },
        })),
      );
    case InputTag.key:
      return Option.getOrUndefined(
        Option.map(decodeKey(body), (key) => ({ tag: InputTag.key, body: key })),
      );
    case InputTag.orientation:
      return Option.getOrUndefined(
        Option.map(decodeOrientation(body), (orientation) => ({
          tag: InputTag.orientation,
          body: orientation,
        })),
      );
    case InputTag.scroll:
      return Option.getOrUndefined(
        Option.map(
          decodeScroll({
            x: numberOr(body.x, 0.5),
            y: numberOr(body.y, 0.5),
            dx: numberOr(body.dx, 0),
            dy: numberOr(body.dy, 0),
          }),
          (scroll) => ({ tag: InputTag.scroll, body: scroll }),
        ),
      );
    default:
      return undefined;
  }
};

export const isPng = (bytes: Uint8Array): boolean =>
  bytes.length >= 8 &&
  bytes[0] === 0x89 &&
  bytes[1] === 0x50 &&
  bytes[2] === 0x4e &&
  bytes[3] === 0x47 &&
  bytes[4] === 0x0d &&
  bytes[5] === 0x0a &&
  bytes[6] === 0x1a &&
  bytes[7] === 0x0a;

export type ImageContentType = "image/jpeg" | "image/png";

/** JPEG when the bytes start with SOI, PNG otherwise. */
export const sniffImage = (bytes: Uint8Array): ImageContentType =>
  bytes[0] === 0xff && bytes[1] === 0xd8 ? "image/jpeg" : "image/png";

/** One `multipart/x-mixed-replace; boundary=frame` part for an image frame. */
export const mjpegPart = (frame: Uint8Array): Uint8Array =>
  concat([
    utf8Encoder.encode(
      `--frame\r\nContent-Type: ${sniffImage(frame)}\r\nContent-Length: ${frame.length}\r\n\r\n`,
    ),
    frame,
    utf8Encoder.encode("\r\n"),
  ]);

export interface ImageDimensions {
  readonly width: number;
  readonly height: number;
}

const readU16be = (bytes: Uint8Array, offset: number): number =>
  ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);

const isStartOfFrame = (marker: number): boolean =>
  (marker >= 0xc0 && marker <= 0xc3) ||
  (marker >= 0xc5 && marker <= 0xc7) ||
  (marker >= 0xc9 && marker <= 0xcb) ||
  (marker >= 0xcd && marker <= 0xcf);

/** Pixel size from a PNG IHDR chunk or a JPEG SOFn segment. */
export const parseImageDimensions = (bytes: Uint8Array): ImageDimensions | undefined => {
  const ihdr = bytes[12] === 0x49 && bytes[13] === 0x48 && bytes[14] === 0x44 && bytes[15] === 0x52;
  if (bytes.length >= 24 && isPng(bytes) && ihdr) {
    if (readU32be(bytes, 8) < 13) return undefined;
    const width = readU32be(bytes, 16);
    const height = readU32be(bytes, 20);
    return width > 0 && height > 0 ? { width, height } : undefined;
  }
  return parseJpegDimensions(bytes);
};

const parseJpegDimensions = (bytes: Uint8Array): ImageDimensions | undefined => {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  let index = 2;
  while (index < bytes.length) {
    if (bytes[index] !== 0xff) return undefined;
    while (index < bytes.length && bytes[index] === 0xff) index += 1;
    if (index >= bytes.length) return undefined;
    const marker = bytes[index] ?? 0;
    index += 1;
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (marker === 0xd9 || marker === 0xda) return undefined;
    if (index + 2 > bytes.length) return undefined;
    const segmentLength = readU16be(bytes, index);
    if (segmentLength < 2 || index + segmentLength > bytes.length) return undefined;
    if (isStartOfFrame(marker)) {
      if (segmentLength < 7) return undefined;
      const height = readU16be(bytes, index + 3);
      const width = readU16be(bytes, index + 5);
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
    index += segmentLength;
  }
  return undefined;
};
