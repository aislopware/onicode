import type { DeviceInfo } from "@onicode/devicefarm-contracts/domain";
import {
  type InputFrame,
  InputTag,
  type Orientation,
} from "@onicode/devicefarm-contracts/serveSim";

import { parseScreenProp } from "./drivers/parsers.ts";

export const HID_LEFT_SHIFT = 0xe1;
export const HID_RIGHT_SHIFT = 0xe5;
export const TAP_DISTANCE_SQ_THRESHOLD = 100;

const HID_KEYCODES: Readonly<Record<number, string>> = {
  4: "KEYCODE_A",
  5: "KEYCODE_B",
  6: "KEYCODE_C",
  7: "KEYCODE_D",
  8: "KEYCODE_E",
  9: "KEYCODE_F",
  10: "KEYCODE_G",
  11: "KEYCODE_H",
  12: "KEYCODE_I",
  13: "KEYCODE_J",
  14: "KEYCODE_K",
  15: "KEYCODE_L",
  16: "KEYCODE_M",
  17: "KEYCODE_N",
  18: "KEYCODE_O",
  19: "KEYCODE_P",
  20: "KEYCODE_Q",
  21: "KEYCODE_R",
  22: "KEYCODE_S",
  23: "KEYCODE_T",
  24: "KEYCODE_U",
  25: "KEYCODE_V",
  26: "KEYCODE_W",
  27: "KEYCODE_X",
  28: "KEYCODE_Y",
  29: "KEYCODE_Z",
  30: "KEYCODE_1",
  31: "KEYCODE_2",
  32: "KEYCODE_3",
  33: "KEYCODE_4",
  34: "KEYCODE_5",
  35: "KEYCODE_6",
  36: "KEYCODE_7",
  37: "KEYCODE_8",
  38: "KEYCODE_9",
  39: "KEYCODE_0",
  40: "KEYCODE_ENTER",
  41: "KEYCODE_ESCAPE",
  42: "KEYCODE_DEL",
  43: "KEYCODE_TAB",
  44: "KEYCODE_SPACE",
  45: "KEYCODE_MINUS",
  46: "KEYCODE_EQUALS",
  47: "KEYCODE_LEFT_BRACKET",
  48: "KEYCODE_RIGHT_BRACKET",
  49: "KEYCODE_BACKSLASH",
  51: "KEYCODE_SEMICOLON",
  52: "KEYCODE_APOSTROPHE",
  53: "KEYCODE_GRAVE",
  54: "KEYCODE_COMMA",
  55: "KEYCODE_PERIOD",
  56: "KEYCODE_SLASH",
  74: "KEYCODE_MOVE_HOME",
  75: "KEYCODE_PAGE_UP",
  76: "KEYCODE_FORWARD_DEL",
  77: "KEYCODE_MOVE_END",
  78: "KEYCODE_PAGE_DOWN",
  79: "KEYCODE_DPAD_RIGHT",
  80: "KEYCODE_DPAD_LEFT",
  81: "KEYCODE_DPAD_DOWN",
  82: "KEYCODE_DPAD_UP",
};

const HID_SHIFTED_CHARS: Readonly<Record<number, string>> = {
  30: "!",
  31: "@",
  32: "#",
  33: "$",
  34: "%",
  35: "^",
  36: "&",
  37: "*",
  38: "(",
  39: ")",
  45: "_",
  46: "+",
  47: "{",
  48: "}",
  49: "|",
  51: ":",
  52: '"',
  53: "~",
  54: "<",
  55: ">",
  56: "?",
};

const BUTTON_KEYCODES: Readonly<Record<string, string>> = {
  home: "KEYCODE_HOME",
  back: "KEYCODE_BACK",
  app_switcher: "KEYCODE_APP_SWITCH",
  lock: "KEYCODE_POWER",
};

const USER_ROTATION: Readonly<Record<Orientation, number>> = {
  portrait: 0,
  landscape_left: 1,
  portrait_upside_down: 2,
  landscape_right: 3,
};

/** Direct iOS touch/key forwarding is not bridged on any iOS driver; advertise `inputUnavailable`. */
export const isInputUnavailable = (device: DeviceInfo): boolean =>
  device.platform === "ios" ||
  device.driver === "ios-physical" ||
  device.driver === "ios-simulator" ||
  device.driver === "vphone";

export const hidUsageToAndroidKeycode = (usage: number): string | undefined => HID_KEYCODES[usage];

export const hidUsageToShiftedChar = (usage: number): string | undefined => {
  if (usage >= 4 && usage <= 29) {
    return String.fromCharCode(65 + (usage - 4));
  }
  return HID_SHIFTED_CHARS[usage];
};

/** Explicit `props.screen` resolution, or platform + form-factor defaults. */
export const parseScreenDimensions = (device: DeviceInfo): readonly [number, number] => {
  const fromProp = parseScreenProp(device);
  if (fromProp !== undefined) return fromProp;
  const isTablet =
    device.class?.toLowerCase() === "tablet" || device.model.toLowerCase().includes("ipad");
  if (device.platform === "ios") {
    return isTablet ? [1024, 1366] : [1179, 2556];
  }
  return isTablet ? [1600, 2560] : [1080, 2400];
};

export const initialOrientationFor = (width: number, height: number): Orientation =>
  width > height ? "landscape_left" : "portrait";

export const dimensionsForOrientation = (
  baseWidth: number,
  baseHeight: number,
  orientation: Orientation,
): readonly [number, number] =>
  orientation === "landscape_left" || orientation === "landscape_right"
    ? [Math.max(baseWidth, baseHeight), Math.min(baseWidth, baseHeight)]
    : [Math.min(baseWidth, baseHeight), Math.max(baseWidth, baseHeight)];

export interface AndroidInputState {
  touchStart: readonly [number, number] | undefined;
  leftShift: boolean;
  rightShift: boolean;
}

export const makeAndroidInputState = (): AndroidInputState => ({
  touchStart: undefined,
  leftShift: false,
  rightShift: false,
});

export const isShiftHeld = (state: AndroidInputState): boolean =>
  state.leftShift || state.rightShift;

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

const unitToPx = (unit: number, dim: number): number => Math.round(clamp(unit, 0, 1) * dim);

/** Translates one `serve-sim` input frame into an Android shell command, updating drag and Shift state. */
export const translateAndroidInput = (
  frame: InputFrame,
  width: number,
  height: number,
  state: AndroidInputState,
): string | undefined => {
  switch (frame.tag) {
    case InputTag.touch: {
      if (frame.body.type === "begin") {
        state.touchStart = [frame.body.x, frame.body.y];
        return undefined;
      }
      if (frame.body.type === "end") {
        const [startX, startY] = state.touchStart ?? [frame.body.x, frame.body.y];
        state.touchStart = undefined;
        const x1 = unitToPx(startX, width);
        const y1 = unitToPx(startY, height);
        const x2 = unitToPx(frame.body.x, width);
        const y2 = unitToPx(frame.body.y, height);
        const dx = x2 - x1;
        const dy = y2 - y1;
        if (dx * dx + dy * dy <= TAP_DISTANCE_SQ_THRESHOLD) {
          return `input tap ${x2} ${y2}`;
        }
        return `input swipe ${x1} ${y1} ${x2} ${y2} 150`;
      }
      return undefined;
    }
    case InputTag.button: {
      const keycode = BUTTON_KEYCODES[frame.body.button];
      return keycode === undefined ? undefined : `input keyevent ${keycode}`;
    }
    case InputTag.key: {
      const down = frame.body.type === "down";
      const { usage } = frame.body;
      if (usage === HID_LEFT_SHIFT) {
        state.leftShift = down;
        return undefined;
      }
      if (usage === HID_RIGHT_SHIFT) {
        state.rightShift = down;
        return undefined;
      }
      if (!down) return undefined;
      if (isShiftHeld(state)) {
        const shifted = hidUsageToShiftedChar(usage);
        if (shifted !== undefined) return `input text '${shifted}'`;
      }
      const keycode = hidUsageToAndroidKeycode(usage);
      return keycode === undefined ? undefined : `input keyevent ${keycode}`;
    }
    case InputTag.orientation: {
      const rotation = USER_ROTATION[frame.body.orientation];
      return `settings put system accelerometer_rotation 0 && settings put system user_rotation ${rotation}`;
    }
    case InputTag.scroll: {
      const x1 = unitToPx(frame.body.x, width);
      const y1 = unitToPx(frame.body.y, height);
      const stepX = clamp(frame.body.dx * width * 0.15, -width, width);
      const stepY = clamp(frame.body.dy * height * 0.15, -height, height);
      const x2 = Math.round(clamp(x1 + stepX, 0, width));
      const y2 = Math.round(clamp(y1 + stepY, 0, height));
      return `input swipe ${x1} ${y1} ${x2} ${y2} 120`;
    }
  }
};
