// Seeded fuzzer for ADB binary/host protocol helpers and device driver parsers.
// Runs 250 iterations by default; scale with `FUZZ_ITERATIONS` and `FUZZ_SEED`.
import type { DeviceInfo } from "@onicode/devicefarm-contracts/domain";
import {
  mutateBytes,
  mutateString,
  readFuzzConfig,
  runFuzzSync,
} from "@onicode/shared/testing/fuzz";
import * as Result from "effect/Result";
import { describe, expect, it } from "vite-plus/test";

import {
  classifyIosModel,
  diffAdded,
  filterAndCapLogs,
  globMatch,
  isBootReady,
  isJpeg,
  isOwnAdbServerCmdline,
  isPngOrJpeg,
  isSupportedImage,
  matchesAny,
  parseAdbDevicesOutput,
  parseAvdConfigIni,
  parseAvdList,
  parseDevicectlAppsJson,
  parseDevicectlDevicesJson,
  parseGetprop,
  parseScreenProp,
  parseSimctlListJson,
  parseThirdPartyPackages,
  parseVphoneScreenDimensions,
  STREAMING_CAPABILITIES,
  textLines,
  utf8Text,
} from "../agent/drivers/parsers.ts";
import { bridgeFeatures } from "./AdbBridge.ts";
import {
  encodeRequest,
  formatAdbServerAddress,
  parseAdbServerAddress,
  parseDeviceList,
} from "./AdbHostClient.ts";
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
} from "./AdbPacket.ts";

const utf8Encoder = new TextEncoder();

const ADB_BINARY_SEEDS: ReadonlyArray<Uint8Array> = [
  new Uint8Array(0),
  new Uint8Array([0x00, 0x01, 0x02, 0xff]),
  encodePacket(AdbCommand.cnxn, 0x01000001, MAX_PAYLOAD, utf8Encoder.encode("host::features=cmd")),
  encodePacket(AdbCommand.open, 7, 0, encodeService("shell:getprop")),
  encodePacket(AdbCommand.wrte, 1, 2, new Uint8Array([0x00, 0x0a, 0xff, 0xfe])),
  encodePacket(AdbCommand.okay, 1, 2),
  encodePacket(AdbCommand.clse, 1, 2),
  Uint8Array.from([
    ...encodePacket(AdbCommand.open, 1, 0, encodeService("shell:id")),
    ...encodePacket(AdbCommand.wrte, 1, 2, utf8Encoder.encode("uid=2000\n")),
    ...encodePacket(AdbCommand.clse, 1, 2),
  ]),
  Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
  Uint8Array.of(0xff, 0xd8, 0xff, 0xe0),
  Uint8Array.of(0x49, 0x49, 0x2a, 0x00),
  Uint8Array.of(0x4d, 0x4d, 0x00, 0x2a),
];

const ADB_TEXT_SEEDS: ReadonlyArray<string> = [
  "",
  "127.0.0.1:5037",
  "[::1]:5039",
  "[]:5037",
  "host:0",
  "host:65536",
  "shell_v2,cmd,delayed_ack,stat_v2",
  " , delayed_ack , , ",
  "List of devices attached\nSER1\tdevice\nSER1\tdevice\nSER2\tunauthorized\n* daemon started\n",
  "   \t\r\n   ".repeat(20),
  "SER\0NUL\tdevice\n\uD83D\t\uDE00\n",
  "/sdk/platform-tools/adb -P 5038 nodaemon server",
];

const ANDROID_TEXT_SEEDS: ReadonlyArray<string> = [
  "",
  "[ro.product.model]: [Pixel 9]\n[ro.build.version.release]: [15]\n[bad line\n[[nested]]: [[val]]\n",
  "package:com.example.a\npackage:com.example.a\npackage:com.example.b\npackage:bad name\n",
  "INFO | Storing crashdata\nWARNING | low ram\nERROR | gpu\nPixel_9_API_35\nPixel_9_API_35\nWith Space\n",
  "hw.device.name=pixel_9\nhw.lcd.width=1080\nhw.lcd.height=2424\nimage.sysdir.1=system-images/android-35/google_apis/arm64-v8a/\n",
  "hw.lcd.width=99999999999999\nhw.lcd.height=0\nimage.sysdir.1=C:\\sdk\\system-images\\android-34\\default\\\n",
  "line1\r\nline2 CRASH \uD83D\uDE80\r\n\uD83D lone \uDE00\0null\n",
  " ".repeat(256),
];

const IOS_JSON_SEEDS: ReadonlyArray<string> = [
  "",
  "null",
  "[]",
  "42",
  "{truncated",
  JSON.stringify({
    runtimes: [
      {
        identifier: "com.apple.CoreSimulator.SimRuntime.iOS-18-5",
        version: "18.5",
        platform: "iOS",
        isAvailable: true,
      },
      {
        identifier: "com.apple.CoreSimulator.SimRuntime.iOS-18-5",
        version: "18.5",
        platform: "iOS",
        isAvailable: true,
      },
      {
        identifier: "com.apple.CoreSimulator.SimRuntime.watchOS-11-0",
        version: "11.0",
        platform: "watchOS",
        isAvailable: true,
      },
      null,
      { identifier: 123, isAvailable: "true" },
    ],
    devicetypes: [
      { identifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-16", name: "iPhone 16" },
      { identifier: "com.apple.CoreSimulator.SimDeviceType.iPad-Air", name: "iPad Air" },
      { identifier: "com.apple.CoreSimulator.SimDeviceType.Apple-Watch", name: "Apple Watch" },
      { identifier: null, name: 99 },
    ],
    devices: {
      "com.apple.CoreSimulator.SimRuntime.iOS-18-5": [
        {
          udid: "11111111-1111-4111-8111-111111111111",
          name: "iPhone 16",
          state: "Booted",
          isAvailable: true,
          deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-16",
        },
        {
          udid: "11111111-1111-4111-8111-111111111111",
          name: "iPhone 16 Duplicate",
          state: "Shutdown",
          isAvailable: true,
        },
        { udid: "22222222-2222-4222-8222-222222222222", state: "Creating", isAvailable: true },
        { udid: "33333333-3333-4333-8333-333333333333", isAvailable: false },
        { udid: 999 },
        null,
      ],
      "bad-runtime": "not-an-array",
    },
  }),
  JSON.stringify({
    result: {
      devices: [
        {
          hardwareProperties: {
            udid: "00008130-0001",
            reality: "physical",
            productType: "iPhone16,1",
            marketingName: "iPhone 15 Pro",
          },
          deviceProperties: {
            name: "Lab Phone",
            osVersionNumber: "18.2",
            bootState: "booted",
            developerModeStatus: "enabled",
          },
          connectionProperties: { pairingState: "paired", transportType: "wired" },
        },
        { hardwareProperties: { udid: "00008130-0001" } },
        { hardwareProperties: { udid: 42 } },
        null,
      ],
      apps: [
        { bundleIdentifier: "com.apple.mobilesafari", internal: false },
        { bundleIdentifier: "com.example.app", internal: false },
        { bundleIdentifier: "com.example.app", internal: false },
        { bundleIdentifier: "com.example.internal", internal: true },
        { bundleIdentifier: "" },
        null,
      ],
    },
  }),
];

const TEXT_MUTATION_TOKENS = [
  "\n",
  "\r\n",
  "\t",
  "\0",
  " ",
  "   ",
  ",",
  ":",
  "[",
  "]",
  "=",
  "*",
  "/",
  "\\",
  "delayed_ack",
  "package:",
  "INFO | ",
  "WARNING | ",
  "ERROR | ",
  "android-35",
  "1080x2400",
  "\uD83D",
  "\uDE00",
  "\uD83D\uDE80",
] as const;

const JSON_MUTATION_TOKENS = [
  "{",
  "}",
  "[",
  "]",
  ":",
  ",",
  '"',
  "null",
  "true",
  "false",
  "0",
  "-1",
  "999999999999",
  '"udid"',
  '"devices"',
  '"runtimes"',
  '"devicetypes"',
  '"apps"',
  '"com.apple.foo"',
  "\0",
  "\n",
  "\uD83D",
  "\uDE00",
  "   ",
] as const;

const VALID_IOS_CLASSES = new Set(["phone", "tablet", "watch", "tv", "vision"]);

const isSortedAscending = (items: ReadonlyArray<string>): boolean => {
  for (let i = 1; i < items.length; i += 1) {
    if (items[i - 1]! > items[i]!) return false;
  }
  return true;
};

const isStrictlySortedUnique = (items: ReadonlyArray<string>): boolean => {
  for (let i = 1; i < items.length; i += 1) {
    if (items[i - 1]! >= items[i]!) return false;
  }
  return true;
};

const dummyDeviceWithScreen = (screen: string | undefined): DeviceInfo => ({
  id: "fuzz-dev",
  platform: "android",
  kind: "virtual",
  serial: "SER-FUZZ",
  model: "Pixel",
  name: "Pixel",
  os_version: "15",
  state: "ready",
  tags: [],
  capabilities: STREAMING_CAPABILITIES,
  props: screen === undefined ? {} : { screen },
});

describe("ADB protocol and driver parsers fuzz suite", () => {
  const config = readFuzzConfig(250);

  it("decodes mutated ADB binary frames and services without throwing and bounds poisoned streams", () => {
    const oversized = encodePacket(AdbCommand.wrte, 1, 2);
    new DataView(oversized.buffer).setUint32(12, MAX_PAYLOAD * 4 + 1, true);
    const badMagic = encodePacket(AdbCommand.cnxn, 1, MAX_PAYLOAD, utf8Encoder.encode("host::"));
    badMagic[20] = (badMagic[20] ?? 0) ^ 0xff;

    for (const seed of [...ADB_BINARY_SEEDS, oversized, badMagic]) {
      const dec = new AdbPacketDecoder(MAX_PAYLOAD);
      dec.push(seed);
      if (dec.error !== undefined) {
        expect(dec.pending).toBe(0);
        expect(dec.push(encodePacket(AdbCommand.okay, 1, 2))).toStrictEqual([]);
      }
      expect(decodeService(seed).endsWith("\0")).toBe(false);
    }

    runFuzzSync("adbPacketBinary", config, (rng) => {
      const seed = rng.pick(ADB_BINARY_SEEDS);
      const bytes = mutateBytes(seed, rng, 4096);
      const maxPayload = clampMaxPayload(rng.nextU32());
      expect(maxPayload).toBeGreaterThanOrEqual(MIN_PAYLOAD);
      expect(maxPayload).toBeLessThanOrEqual(MAX_PAYLOAD);

      const decoder = new AdbPacketDecoder(maxPayload);
      const limit = Math.max(maxPayload, MAX_PAYLOAD) * 4;
      let offset = 0;
      while (offset < bytes.length) {
        const size = rng.bool(0.1) ? 0 : rng.range(1, 96);
        const packets = decoder.push(bytes.subarray(offset, offset + size));
        for (const pkt of packets) {
          expect(pkt.data.byteLength).toBeLessThanOrEqual(limit);
        }
        if (decoder.error !== undefined) {
          expect(decoder.pending).toBe(0);
          expect(decoder.push(encodePacket(AdbCommand.okay, 1, 2))).toStrictEqual([]);
          break;
        }
        offset += size === 0 ? 1 : size;
      }

      if (bytes.byteLength >= ADB_HEADER_BYTES) {
        const headerRes = parseHeader(bytes.subarray(0, ADB_HEADER_BYTES), maxPayload);
        if (Result.isFailure(headerRes)) {
          expect(["magic", "length"]).toContain(headerRes.failure.reason);
        } else {
          expect(headerRes.success.length).toBeLessThanOrEqual(limit);
        }
      }

      const sum = checksum(bytes);
      expect(Number.isInteger(sum) && sum >= 0 && sum <= 0xffffffff).toBe(true);
      const cmd = rng.nextU32();
      expect(magicOf(magicOf(cmd))).toBe(cmd >>> 0);

      const service = decodeService(bytes);
      expect(service.endsWith("\0")).toBe(false);
      const reEncoded = encodeService(service);
      expect(reEncoded[reEncoded.length - 1]).toBe(0);

      expect(typeof isJpeg(bytes)).toBe("boolean");
      expect(typeof isPngOrJpeg(bytes)).toBe("boolean");
      expect(typeof isSupportedImage(bytes)).toBe("boolean");
      expect(typeof utf8Text(bytes)).toBe("string");
    });
  });

  it("parses mutated ADB host addresses, feature lists, requests, and device lists without throwing", () => {
    for (const seed of ADB_TEXT_SEEDS) {
      const addr = parseAdbServerAddress(seed);
      expect(addr.host.length).toBeGreaterThan(0);
      expect(addr.port).toBeGreaterThanOrEqual(1);
      expect(addr.port).toBeLessThanOrEqual(0xffff);
      expect(formatAdbServerAddress(addr)).toContain(`:${addr.port}`);
    }

    runFuzzSync("adbHostText", config, (rng) => {
      const raw = mutateString(rng.pick(ADB_TEXT_SEEDS), rng, TEXT_MUTATION_TOKENS, 4096);
      const addr = parseAdbServerAddress(rng.bool(0.05) ? undefined : raw);
      expect(addr.host.length).toBeGreaterThan(0);
      expect(Number.isInteger(addr.port)).toBe(true);
      expect(addr.port).toBeGreaterThanOrEqual(1);
      expect(addr.port).toBeLessThanOrEqual(0xffff);
      expect(typeof formatAdbServerAddress(addr)).toBe("string");

      const encoded = encodeRequest(raw.slice(0, 512));
      expect(encoded.byteLength).toBeGreaterThanOrEqual(4);

      const features = bridgeFeatures(raw);
      if (features !== "") {
        const parts = features.split(",");
        for (const part of parts) {
          expect(part).not.toBe("");
          expect(part).not.toBe("delayed_ack");
        }
      }

      for (const [serial, state] of parseDeviceList(raw)) {
        expect(serial.length).toBeGreaterThan(0);
        expect(state.length).toBeGreaterThan(0);
      }
      for (const [serial, state] of parseAdbDevicesOutput(raw)) {
        expect(serial.length).toBeGreaterThan(0);
        expect(state.length).toBeGreaterThan(0);
      }
      expect(typeof isOwnAdbServerCmdline(raw, rng.range(1, 65535))).toBe("boolean");
    });
  });

  it("parses mutated Android text outputs, globs, and capped logs without throwing", () => {
    runFuzzSync("androidDriverParsers", config, (rng) => {
      const raw = mutateString(rng.pick(ANDROID_TEXT_SEEDS), rng, TEXT_MUTATION_TOKENS, 4096);

      for (const line of textLines(raw)) {
        expect(line.includes("\n")).toBe(false);
        expect(line.endsWith("\r")).toBe(false);
      }

      const maxBytes = rng.pick([-1, 0, 1, 7, 32, 128, 1024]);
      const lineLimit = rng.pick([-5, 0, 1, 5, 50]);
      const filter = rng.bool(0.5)
        ? undefined
        : mutateString("crash", rng, TEXT_MUTATION_TOKENS, 32);
      const capped = filterAndCapLogs(raw, lineLimit, filter, maxBytes);
      expect(utf8Encoder.encode(capped).byteLength).toBeLessThanOrEqual(Math.max(0, maxBytes));

      for (const [key, value] of parseGetprop(raw)) {
        expect(key.startsWith("[")).toBe(false);
        expect(value.endsWith("]")).toBe(false);
      }

      const pkgs = parseThirdPartyPackages(raw);
      expect(isStrictlySortedUnique(pkgs)).toBe(true);
      for (const pkg of pkgs) {
        expect(pkg.length).toBeGreaterThan(0);
        expect(/\s/.test(pkg)).toBe(false);
      }

      const before = pkgs.slice(0, rng.int(pkgs.length + 1));
      const added = diffAdded(before, pkgs);
      expect(isStrictlySortedUnique(added)).toBe(true);
      const beforeSet = new Set(before);
      for (const item of added) {
        expect(beforeSet.has(item)).toBe(false);
      }

      for (const avd of parseAvdList(raw)) {
        expect(avd.length).toBeGreaterThan(0);
        expect(avd.includes(" ")).toBe(false);
        expect(avd.startsWith("INFO")).toBe(false);
        expect(avd.startsWith("WARNING")).toBe(false);
        expect(avd.startsWith("ERROR")).toBe(false);
      }

      const facts = parseAvdConfigIni(raw);
      if (facts.screen !== undefined) {
        expect(/^\d+x\d+$/.test(facts.screen)).toBe(true);
      }

      const screen = parseScreenProp(dummyDeviceWithScreen(raw));
      if (screen !== undefined) {
        expect(screen[0]).toBeGreaterThan(0);
        expect(screen[1]).toBeGreaterThan(0);
        expect(screen[0]).toBeLessThanOrEqual(0xffffffff);
        expect(screen[1]).toBeLessThanOrEqual(0xffffffff);
      }

      const pat = mutateString("*pixel*", rng, TEXT_MUTATION_TOKENS, 64);
      expect(typeof globMatch(pat, raw)).toBe("boolean");
      expect(typeof matchesAny([pat, "*"], raw, "Pixel 9")).toBe("boolean");
      expect(typeof isBootReady(raw, raw, raw)).toBe("boolean");
    });
  });

  it("parses corrupted simctl, devicectl, and vphone JSON payloads without throwing", () => {
    for (const seed of IOS_JSON_SEEDS) {
      const sim = parseSimctlListJson(seed, {
        agentId: "agent-fuzz",
        deviceSet: "/tmp/set",
        exclude: ["*Excluded*"],
      });
      if (sim !== undefined) {
        expect(isSortedAscending(sim.devices.map((d) => d.id))).toBe(true);
        expect(isSortedAscending(sim.catalog.map((c) => c.id))).toBe(true);
      }
      const devs = parseDevicectlDevicesJson(seed);
      if (devs !== undefined) {
        for (const dev of devs) expect(typeof dev.udid).toBe("string");
      }
      const apps = parseDevicectlAppsJson(seed);
      expect(isStrictlySortedUnique(apps)).toBe(true);
    }

    runFuzzSync("iosJsonParsers", config, (rng) => {
      const raw = mutateString(rng.pick(IOS_JSON_SEEDS), rng, JSON_MUTATION_TOKENS, 6144);
      const input: string | Uint8Array = rng.bool(0.4) ? utf8Encoder.encode(raw) : raw;

      const sim = parseSimctlListJson(input, {
        agentId: "agent-fuzz",
        deviceSet: rng.bool(0.5) ? "/var/lib/farm/ios" : undefined,
        exclude: rng.bool(0.5) ? ["*dup*", "iPhone*"] : [],
      });
      if (sim !== undefined) {
        expect(isSortedAscending(sim.devices.map((d) => d.id))).toBe(true);
        expect(isSortedAscending(sim.catalog.map((c) => c.id))).toBe(true);
        for (const dev of sim.devices) {
          expect(dev.platform).toBe("ios");
          expect(dev.driver).toBe("ios-simulator");
          expect(VALID_IOS_CLASSES.has(dev.class ?? "phone")).toBe(true);
        }
      }

      const coreDevices = parseDevicectlDevicesJson(input);
      if (coreDevices !== undefined) {
        for (const dev of coreDevices) {
          expect(typeof dev.udid).toBe("string");
          expect(typeof dev.paired).toBe("boolean");
        }
      }

      const apps = parseDevicectlAppsJson(input);
      expect(isStrictlySortedUnique(apps)).toBe(true);
      for (const app of apps) {
        expect(app.length).toBeGreaterThan(0);
        expect(app.startsWith("com.apple.")).toBe(false);
      }

      expect(VALID_IOS_CLASSES.has(classifyIosModel(raw))).toBe(true);

      const vphoneInputs: ReadonlyArray<unknown> = [
        null,
        undefined,
        raw,
        42,
        { screen: raw },
        { screenWidth: rng.range(-5, 5000), screenHeight: rng.range(-5, 5000) },
        { screen_width: 0xffffffff + 1, screen_height: 100 },
        { display: { width: rng.range(0, 4000), height: rng.range(0, 4000) } },
        { screen: { width: rng.range(0, 4000), height: rng.range(0, 4000) } },
      ];
      const dims = parseVphoneScreenDimensions(rng.pick(vphoneInputs));
      if (dims !== undefined) {
        expect(Number.isInteger(dims[0]) && dims[0] > 0 && dims[0] <= 0xffffffff).toBe(true);
        expect(Number.isInteger(dims[1]) && dims[1] > 0 && dims[1] <= 0xffffffff).toBe(true);
      }
    });
  });
});
