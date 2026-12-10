import { describe, expect, it } from "@effect/vitest";
import * as Result from "effect/Result";
import fc from "fast-check";

import { bridgeFeatures } from "../../src/adb/AdbBridge.ts";
import {
  DEFAULT_ADB_SERVER,
  encodeRequest,
  formatAdbServerAddress,
  parseAdbServerAddress,
  parseDeviceList,
} from "../../src/adb/AdbHostClient.ts";
import {
  ADB_HEADER_BYTES,
  AdbCommand,
  AdbPacketDecoder,
  checksum,
  clampMaxPayload,
  decodeService,
  encodePacket,
  encodeService,
  MAX_PAYLOAD,
  MIN_PAYLOAD,
  magicOf,
  parseHeader,
} from "../../src/adb/AdbPacket.ts";

const utf8 = (text: string) => new TextEncoder().encode(text);

describe("AdbPacket", () => {
  it("encodes and decodes packets across arbitrary chunk boundaries", () => {
    const commandArb = fc.constantFrom(
      AdbCommand.sync,
      AdbCommand.cnxn,
      AdbCommand.auth,
      AdbCommand.open,
      AdbCommand.okay,
      AdbCommand.clse,
      AdbCommand.wrte,
    );
    const packetArb = fc.record({
      command: commandArb,
      arg0: fc.integer({ min: 0, max: 0xffffffff }),
      arg1: fc.integer({ min: 0, max: 0xffffffff }),
      data: fc.uint8Array({ maxLength: 512 }),
    });

    fc.assert(
      fc.property(
        fc.array(packetArb, { maxLength: 16 }),
        fc.array(fc.integer({ min: 1, max: 73 }), { minLength: 1, maxLength: 12 }),
        (packets, cuts) => {
          const encoded = packets.map((pkt) =>
            encodePacket(pkt.command, pkt.arg0, pkt.arg1, pkt.data),
          );
          const wire = Uint8Array.from(encoded.flatMap((chunk) => [...chunk]));
          const decoder = new AdbPacketDecoder(MAX_PAYLOAD);
          const decoded = [];
          let offset = 0;
          let step = 0;
          while (offset < wire.length) {
            const size = cuts[step % cuts.length] ?? 1;
            decoded.push(...decoder.push(wire.subarray(offset, offset + size)));
            offset += size;
            step += 1;
          }
          expect(decoder.error).toBeUndefined();
          expect(decoder.pending).toBe(0);
          expect(decoded.length).toBe(packets.length);
          for (const [index, got] of decoded.entries()) {
            const expected = packets[index]!;
            expect(got.command).toBe(expected.command);
            expect(got.arg0).toBe(expected.arg0);
            expect(got.arg1).toBe(expected.arg1);
            expect(Array.from(got.data)).toStrictEqual(Array.from(expected.data));
          }
        },
      ),
    );
  });

  it("computes byte-sum checksums, magic values, and clamped payload limits", () => {
    expect(checksum(Uint8Array.of(1, 2, 3, 250))).toBe(256);
    expect(magicOf(AdbCommand.cnxn)).toBe((AdbCommand.cnxn ^ 0xffffffff) >>> 0);
    expect(clampMaxPayload(1024)).toBe(MIN_PAYLOAD);
    expect(clampMaxPayload(64 * 1024)).toBe(64 * 1024);
    expect(clampMaxPayload(4 * 1024 * 1024)).toBe(MAX_PAYLOAD);

    const raw = encodePacket(AdbCommand.open, 7, 0, encodeService("shell:id"));
    expect(raw.length).toBe(ADB_HEADER_BYTES + "shell:id\0".length);
    const parsed = parseHeader(raw.subarray(0, ADB_HEADER_BYTES), MAX_PAYLOAD);
    expect(Result.isSuccess(parsed)).toBe(true);
    if (Result.isSuccess(parsed)) {
      expect(parsed.success.command).toBe(AdbCommand.open);
      expect(parsed.success.arg0).toBe(7);
      expect(parsed.success.arg1).toBe(0);
      expect(parsed.success.length).toBe("shell:id\0".length);
    }
    expect(decodeService(encodeService("shell:echo hi"))).toBe("shell:echo hi");
  });

  it("rejects bad magic and oversized headers and poisons the decoder", () => {
    const badMagic = encodePacket(AdbCommand.cnxn, 1, MAX_PAYLOAD, utf8("host::"));
    badMagic[20] = (badMagic[20] ?? 0) ^ 0xff;
    const magicResult = parseHeader(badMagic.subarray(0, ADB_HEADER_BYTES), MAX_PAYLOAD);
    expect(Result.isFailure(magicResult)).toBe(true);
    if (Result.isFailure(magicResult)) {
      expect(magicResult.failure.reason).toBe("magic");
    }

    const oversized = encodePacket(AdbCommand.wrte, 1, 2);
    new DataView(oversized.buffer).setUint32(12, MAX_PAYLOAD * 4 + 1, true);
    const lenResult = parseHeader(oversized.subarray(0, ADB_HEADER_BYTES), MAX_PAYLOAD);
    expect(Result.isFailure(lenResult)).toBe(true);
    if (Result.isFailure(lenResult)) {
      expect(lenResult.failure.reason).toBe("length");
    }

    const decoder = new AdbPacketDecoder(MAX_PAYLOAD);
    expect(decoder.push(badMagic)).toStrictEqual([]);
    expect(decoder.error?.reason).toBe("magic");
    expect(decoder.push(encodePacket(AdbCommand.okay, 1, 2))).toStrictEqual([]);
  });

  it("strips delayed_ack from device features and formats adb host addresses", () => {
    expect(bridgeFeatures("shell_v2,cmd,delayed_ack,stat_v2")).toBe("shell_v2,cmd,stat_v2");
    expect(bridgeFeatures(" delayed_ack , , shell_v2 ")).toBe("shell_v2");

    expect(parseAdbServerAddress(undefined)).toStrictEqual(DEFAULT_ADB_SERVER);
    expect(parseAdbServerAddress("127.0.0.1:5038")).toStrictEqual({
      host: "127.0.0.1",
      port: 5038,
    });
    expect(parseAdbServerAddress("[::1]:5039")).toStrictEqual({ host: "::1", port: 5039 });
    expect(formatAdbServerAddress({ host: "::1", port: 5039 })).toBe("[::1]:5039");
    expect(formatAdbServerAddress({ host: "127.0.0.1", port: 5038 })).toBe("127.0.0.1:5038");

    expect(new TextDecoder().decode(encodeRequest("host:devices"))).toBe("000chost:devices");
    expect(parseDeviceList("SER1\tdevice\nSER2\tunauthorized\n\n")).toStrictEqual([
      ["SER1", "device"],
      ["SER2", "unauthorized"],
    ]);
  });
});
