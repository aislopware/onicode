import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";

import {
  type DeviceInfo,
  type DriverKind,
  NO_CAPABILITIES,
  type Platform,
} from "@onicode/devicefarm-contracts/domain";
import {
  encodeLenPrefixed,
  encodeTaggedJson,
  InputTag,
  LenPrefixDecoder,
  ServerTag,
} from "@onicode/devicefarm-contracts/serveSim";

import * as CommandRunner from "../../src/agent/CommandRunner.ts";
import {
  HID_LEFT_SHIFT,
  HID_RIGHT_SHIFT,
  hidUsageToAndroidKeycode,
  hidUsageToShiftedChar,
  isInputUnavailable,
  isShiftHeld,
  makeAndroidInputState,
  parseScreenDimensions,
  translateAndroidInput,
} from "../../src/agent/InputTranslate.ts";
import * as StreamServer from "../../src/agent/StreamServer.ts";

const sampleDevice = (
  platform: Platform,
  driver: DriverKind | undefined,
  overrides: Partial<DeviceInfo> = {},
  includeClass = true,
): DeviceInfo => ({
  id: "dev-1",
  platform,
  kind: "virtual",
  ...(driver === undefined ? {} : { driver }),
  serial: "s-1",
  model: "Test",
  name: "Test",
  os_version: "18.5",
  ...(includeClass ? { class: "phone" } : {}),
  state: "ready",
  tags: [],
  capabilities: NO_CAPABILITIES,
  props: {},
  ...overrides,
});

const readFrames = (
  endpoint: StreamServer.StreamSocket,
  decoder: LenPrefixDecoder,
  count: number,
) =>
  Effect.gen(function* () {
    const out: Array<Uint8Array> = [];
    while (out.length < count) {
      const msg = yield* Queue.take(endpoint.incoming).pipe(
        Effect.catchIf(Cause.isDone, () => Effect.as(Effect.void, undefined)),
      );
      if (msg === undefined) break;
      if (msg._tag === "Binary") out.push(...decoder.push(msg.data));
    }
    return out;
  });

const textDecoder = new TextDecoder();

describe("InputTranslate", () => {
  it("marks all iOS drivers and platforms as inputUnavailable and Android as available", () => {
    expect(isInputUnavailable(sampleDevice("ios", "ios-physical"))).toBe(true);
    expect(isInputUnavailable(sampleDevice("ios", "ios-simulator"))).toBe(true);
    expect(isInputUnavailable(sampleDevice("ios", "vphone"))).toBe(true);
    expect(isInputUnavailable(sampleDevice("ios", undefined))).toBe(true);
    expect(isInputUnavailable(sampleDevice("android", "android-usb"))).toBe(false);
    expect(isInputUnavailable(sampleDevice("android", "android-emulator"))).toBe(false);
  });

  it("maps HID usages to Android keycodes and US-QWERTY shifted characters", () => {
    expect(hidUsageToAndroidKeycode(4)).toBe("KEYCODE_A");
    expect(hidUsageToAndroidKeycode(29)).toBe("KEYCODE_Z");
    expect(hidUsageToAndroidKeycode(39)).toBe("KEYCODE_0");
    expect(hidUsageToAndroidKeycode(40)).toBe("KEYCODE_ENTER");
    expect(hidUsageToAndroidKeycode(82)).toBe("KEYCODE_DPAD_UP");
    expect(hidUsageToAndroidKeycode(255)).toBeUndefined();

    expect(hidUsageToShiftedChar(4)).toBe("A");
    expect(hidUsageToShiftedChar(29)).toBe("Z");
    expect(hidUsageToShiftedChar(30)).toBe("!");
    expect(hidUsageToShiftedChar(31)).toBe("@");
    expect(hidUsageToShiftedChar(56)).toBe("?");
    expect(hidUsageToShiftedChar(40)).toBeUndefined();
  });

  it("derives screen dimensions from props.screen or platform/tablet defaults", () => {
    expect(parseScreenDimensions(sampleDevice("ios", "ios-physical"))).toStrictEqual([1179, 2556]);
    expect(
      parseScreenDimensions(
        sampleDevice("ios", "ios-physical", { props: { screen: "1290X2796" } }),
      ),
    ).toStrictEqual([1290, 2796]);
    expect(
      parseScreenDimensions(sampleDevice("ios", "ios-simulator", { class: "tablet" })),
    ).toStrictEqual([1024, 1366]);
    expect(
      parseScreenDimensions(
        sampleDevice("ios", "ios-physical", { model: "iPad Pro 13-inch" }, false),
      ),
    ).toStrictEqual([1024, 1366]);
    expect(
      parseScreenDimensions(sampleDevice("android", "android-usb", { class: "tablet" })),
    ).toStrictEqual([1600, 2560]);
    expect(parseScreenDimensions(sampleDevice("android", "android-emulator"))).toStrictEqual([
      1080, 2400,
    ]);
  });

  it("translates tap vs swipe at the 100 px^2 threshold, buttons, shift, rotation, and scroll", () => {
    const state = makeAndroidInputState();

    // Tap at distSq === 100 (dx=10, dy=0) stays a tap; distSq === 101 becomes swipe.
    expect(
      translateAndroidInput(
        { tag: InputTag.touch, body: { type: "begin", x: 0.5, y: 0.5 } },
        1000,
        2000,
        state,
      ),
    ).toBeUndefined();
    expect(
      translateAndroidInput(
        { tag: InputTag.touch, body: { type: "end", x: 0.51, y: 0.5 } },
        1000,
        2000,
        state,
      ),
    ).toBe("input tap 510 1000");

    expect(
      translateAndroidInput(
        { tag: InputTag.touch, body: { type: "begin", x: 0.5, y: 0.5 } },
        1000,
        2000,
        state,
      ),
    ).toBeUndefined();
    expect(
      translateAndroidInput(
        { tag: InputTag.touch, body: { type: "end", x: 0.511, y: 0.5 } },
        1000,
        2000,
        state,
      ),
    ).toBe("input swipe 500 1000 511 1000 150");

    expect(
      translateAndroidInput({ tag: InputTag.button, body: { button: "back" } }, 1000, 2000, state),
    ).toBe("input keyevent KEYCODE_BACK");
    expect(
      translateAndroidInput({ tag: InputTag.button, body: { button: "home" } }, 1000, 2000, state),
    ).toBe("input keyevent KEYCODE_HOME");
    expect(
      translateAndroidInput(
        { tag: InputTag.button, body: { button: "app_switcher" } },
        1000,
        2000,
        state,
      ),
    ).toBe("input keyevent KEYCODE_APP_SWITCH");
    expect(
      translateAndroidInput({ tag: InputTag.button, body: { button: "lock" } }, 1000, 2000, state),
    ).toBe("input keyevent KEYCODE_POWER");

    for (const [orientation, rot] of [
      ["portrait", 0],
      ["landscape_left", 1],
      ["portrait_upside_down", 2],
      ["landscape_right", 3],
    ] as const) {
      expect(
        translateAndroidInput(
          { tag: InputTag.orientation, body: { orientation } },
          1000,
          2000,
          state,
        ),
      ).toBe(
        `settings put system accelerometer_rotation 0 && settings put system user_rotation ${rot}`,
      );
    }

    // Shift tracking: left + right held, release left keeps shift active, release right clears it.
    expect(
      translateAndroidInput(
        { tag: InputTag.key, body: { type: "down", usage: HID_LEFT_SHIFT } },
        1000,
        2000,
        state,
      ),
    ).toBeUndefined();
    expect(isShiftHeld(state)).toBe(true);
    expect(
      translateAndroidInput(
        { tag: InputTag.key, body: { type: "down", usage: 4 } },
        1000,
        2000,
        state,
      ),
    ).toBe("input text 'A'");
    expect(
      translateAndroidInput(
        { tag: InputTag.key, body: { type: "down", usage: 30 } },
        1000,
        2000,
        state,
      ),
    ).toBe("input text '!'");
    translateAndroidInput(
      { tag: InputTag.key, body: { type: "down", usage: HID_RIGHT_SHIFT } },
      1000,
      2000,
      state,
    );
    translateAndroidInput(
      { tag: InputTag.key, body: { type: "up", usage: HID_LEFT_SHIFT } },
      1000,
      2000,
      state,
    );
    expect(isShiftHeld(state)).toBe(true);
    expect(
      translateAndroidInput(
        { tag: InputTag.key, body: { type: "down", usage: 40 } },
        1000,
        2000,
        state,
      ),
    ).toBe("input keyevent KEYCODE_ENTER");
    translateAndroidInput(
      { tag: InputTag.key, body: { type: "up", usage: HID_RIGHT_SHIFT } },
      1000,
      2000,
      state,
    );
    expect(isShiftHeld(state)).toBe(false);
    expect(
      translateAndroidInput(
        { tag: InputTag.key, body: { type: "down", usage: 4 } },
        1000,
        2000,
        state,
      ),
    ).toBe("input keyevent KEYCODE_A");

    expect(
      translateAndroidInput(
        { tag: InputTag.scroll, body: { x: 0.5, y: 0.5, dx: 0, dy: -1 } },
        1000,
        2000,
        state,
      ),
    ).toBe("input swipe 500 1000 500 700 120");
  });

  it.effect("serveInput advertises inputUnavailable for iOS and drops incoming frames", () =>
    Effect.gen(function* () {
      const [server, client] = yield* StreamServer.makeMemorySocketPair();
      const ipad = sampleDevice("ios", "ios-physical", { class: "tablet" });
      const fake = CommandRunner.makeFake();

      const srv = yield* StreamServer.serveInput(server, ipad, undefined, fake.service).pipe(
        Effect.forkScoped,
      );
      const decoder = new LenPrefixDecoder();
      const frames = yield* readFrames(client, decoder, 2);
      expect(frames[0]?.[0]).toBe(ServerTag.admitted);
      expect(frames[1]?.[0]).toBe(ServerTag.screenConfig);
      const cfg = JSON.parse(textDecoder.decode(frames[1]!.subarray(1))) as Record<string, unknown>;
      expect(cfg).toStrictEqual({
        height: 1366,
        inputUnavailable: true,
        orientation: "portrait",
        width: 1024,
      });

      yield* client.sendBinary(
        encodeLenPrefixed(encodeTaggedJson(InputTag.button, { button: "home" })),
      );
      yield* client.close();
      yield* Fiber.join(srv);
      expect(fake.recorded()).toStrictEqual([]);
    }),
  );

  it.effect(
    "serveInput executes sequential Android adb shell commands with shift and rotation",
    () =>
      Effect.gen(function* () {
        const [server, client] = yield* StreamServer.makeMemorySocketPair();
        const dev = sampleDevice("android", "android-usb", {
          serial: "SER1",
          props: { screen: "1080x2400" },
        });
        const fake = CommandRunner.makeFake();
        fake.onPrefix("adb", [], CommandRunner.ok(""));

        const srv = yield* StreamServer.serveInput(
          server,
          dev,
          { adbBin: "adb", adbServerPort: 5038, serial: "SER1" },
          fake.service,
        ).pipe(Effect.forkScoped);

        const decoder = new LenPrefixDecoder();
        const init = yield* readFrames(client, decoder, 2);
        expect(init[0]?.[0]).toBe(ServerTag.admitted);
        const initCfg = JSON.parse(textDecoder.decode(init[1]!.subarray(1))) as Record<
          string,
          unknown
        >;
        expect(initCfg).toStrictEqual({ height: 2400, orientation: "portrait", width: 1080 });

        const events = [
          encodeTaggedJson(InputTag.key, { type: "down", usage: HID_LEFT_SHIFT }),
          encodeTaggedJson(InputTag.key, { type: "down", usage: 4 }),
          encodeTaggedJson(InputTag.key, { type: "down", usage: 31 }),
          encodeTaggedJson(InputTag.key, { type: "up", usage: HID_LEFT_SHIFT }),
          encodeTaggedJson(InputTag.key, { type: "down", usage: 4 }),
          encodeTaggedJson(InputTag.key, { type: "down", usage: HID_RIGHT_SHIFT }),
          encodeTaggedJson(InputTag.key, { type: "down", usage: 56 }),
          encodeTaggedJson(InputTag.key, { type: "up", usage: HID_RIGHT_SHIFT }),
          encodeTaggedJson(InputTag.orientation, { orientation: "landscape_left" }),
          encodeTaggedJson(InputTag.touch, { type: "begin", x: 0.5, y: 0.5 }),
          encodeTaggedJson(InputTag.touch, { type: "end", x: 0.5, y: 0.5 }),
        ];
        for (const ev of events) {
          yield* client.sendBinary(encodeLenPrefixed(ev));
        }

        const [updated] = yield* readFrames(client, decoder, 1);
        expect(updated?.[0]).toBe(ServerTag.screenConfig);
        const updatedCfg = JSON.parse(textDecoder.decode(updated!.subarray(1))) as Record<
          string,
          unknown
        >;
        expect(updatedCfg).toStrictEqual({
          height: 1080,
          orientation: "landscape_left",
          width: 2400,
        });

        yield* client.close();
        yield* Fiber.join(srv);

        const shellCmds = fake.recorded().map((cmd) => cmd.args.at(-1));
        expect(shellCmds).toStrictEqual([
          "input text 'A'",
          "input text '@'",
          "input keyevent KEYCODE_A",
          "input text '?'",
          "settings put system accelerometer_rotation 0 && settings put system user_rotation 1",
          "input tap 1200 540",
        ]);
        expect(fake.recorded()[0]?.args.slice(0, 4)).toStrictEqual(["-P", "5038", "-s", "SER1"]);
      }),
  );
});
