import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

export const AdbCommand = {
  sync: 0x434e5953,
  cnxn: 0x4e584e43,
  auth: 0x48545541,
  open: 0x4e45504f,
  okay: 0x59414b4f,
  clse: 0x45534c43,
  wrte: 0x45545257,
} as const;

export const ADB_VERSION = 0x01000001;
export const ADB_HEADER_BYTES = 24;
export const MIN_PAYLOAD = 4 * 1024;
export const MAX_PAYLOAD = 256 * 1024;

export class AdbPacketError extends Schema.TaggedError<AdbPacketError>()("AdbPacketError", {
  reason: Schema.Literals(["magic", "length"]),
  length: Schema.optional(Schema.Number),
}) {
  override get message(): string {
    return this.reason === "magic"
      ? "Bad adb packet magic."
      : `Adb packet too large (${this.length ?? 0} bytes).`;
  }
}

export interface AdbHeader {
  readonly command: number;
  readonly arg0: number;
  readonly arg1: number;
  readonly length: number;
}

export interface AdbPacket {
  readonly command: number;
  readonly arg0: number;
  readonly arg1: number;
  readonly data: Uint8Array;
}

/** Version 0x01000001 makes checksums optional, but older hosts still check them. */
export const checksum = (data: Uint8Array): number => {
  let sum = 0;
  for (const byte of data) sum = (sum + byte) >>> 0;
  return sum;
};

export const magicOf = (command: number): number => (command ^ 0xffffffff) >>> 0;

export const clampMaxPayload = (requested: number): number =>
  Math.min(Math.max(requested >>> 0, MIN_PAYLOAD), MAX_PAYLOAD);

/** A client may send up to its own max payload, so allow slack over ours. */
const lengthLimit = (maxPayload: number): number => Math.max(maxPayload, MAX_PAYLOAD) * 4;

export const encodePacket = (
  command: number,
  arg0: number,
  arg1: number,
  data: Uint8Array = new Uint8Array(0),
): Uint8Array => {
  const out = new Uint8Array(ADB_HEADER_BYTES + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, command >>> 0, true);
  view.setUint32(4, arg0 >>> 0, true);
  view.setUint32(8, arg1 >>> 0, true);
  view.setUint32(12, data.length >>> 0, true);
  view.setUint32(16, checksum(data), true);
  view.setUint32(20, magicOf(command), true);
  out.set(data, ADB_HEADER_BYTES);
  return out;
};

export const parseHeader = (
  header: Uint8Array,
  maxPayload: number,
): Result.Result<AdbHeader, AdbPacketError> => {
  const view = new DataView(header.buffer, header.byteOffset, ADB_HEADER_BYTES);
  const command = view.getUint32(0, true);
  const length = view.getUint32(12, true);
  if (view.getUint32(20, true) !== magicOf(command)) {
    return Result.fail(new AdbPacketError({ reason: "magic" }));
  }
  if (length > lengthLimit(maxPayload)) {
    return Result.fail(new AdbPacketError({ reason: "length", length }));
  }
  return Result.succeed({
    command,
    arg0: view.getUint32(4, true),
    arg1: view.getUint32(8, true),
    length,
  });
};

/** Reassembles adb packets from arbitrary chunks; a bad header poisons the stream. */
export class AdbPacketDecoder {
  #maxPayload: number;
  #buffer = new Uint8Array(0);
  #start = 0;
  #end = 0;
  #error: AdbPacketError | undefined;

  constructor(maxPayload: number = MAX_PAYLOAD) {
    this.#maxPayload = maxPayload;
  }

  get error(): AdbPacketError | undefined {
    return this.#error;
  }

  get pending(): number {
    return this.#end - this.#start;
  }

  set maxPayload(value: number) {
    this.#maxPayload = value;
  }

  push(chunk: Uint8Array): ReadonlyArray<AdbPacket> {
    if (this.#error !== undefined) return [];
    this.#append(chunk);
    const packets: Array<AdbPacket> = [];
    while (this.#end - this.#start >= ADB_HEADER_BYTES) {
      const parsed = parseHeader(
        this.#buffer.subarray(this.#start, this.#start + ADB_HEADER_BYTES),
        this.#maxPayload,
      );
      if (Result.isFailure(parsed)) {
        this.#error = parsed.failure;
        this.#buffer = new Uint8Array(0);
        this.#start = 0;
        this.#end = 0;
        return packets;
      }
      const header = parsed.success;
      const packetEnd = this.#start + ADB_HEADER_BYTES + header.length;
      if (packetEnd > this.#end) break;
      packets.push({
        command: header.command,
        arg0: header.arg0,
        arg1: header.arg1,
        data: this.#buffer.slice(this.#start + ADB_HEADER_BYTES, packetEnd),
      });
      this.#start = packetEnd;
    }
    if (this.#start === this.#end) {
      this.#start = 0;
      this.#end = 0;
    }
    return packets;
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

const utf8 = new TextEncoder();
const lossy = new TextDecoder();

/** OPEN payloads are NUL-terminated service names. */
export const encodeService = (service: string): Uint8Array => utf8.encode(`${service}\0`);

export const decodeService = (data: Uint8Array): string => lossy.decode(data).replace(/\0+$/, "");
