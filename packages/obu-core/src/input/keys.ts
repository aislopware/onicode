import * as HostProcess from "@onicode/shared/HostProcess";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type { JsonObject } from "../cdp/json.ts";
import type { Modifier } from "../rpc/schemas.ts";

export const MODIFIER_ALT = 1;
export const MODIFIER_CONTROL = 2;
export const MODIFIER_META = 4;
export const MODIFIER_SHIFT = 8;

export class InvalidKeyError extends Schema.TaggedError<InvalidKeyError>()("InvalidKeyError", {
  key: Schema.String,
  reason: Schema.String,
}) {
  override get message(): string {
    return `invalid key '${this.key}': ${this.reason}`;
  }
}

export interface KeySpec {
  readonly key: string;
  readonly code: string;
  readonly vk: number;
  readonly text: string;
  readonly location?: number;
  readonly modifierBit?: number;
  readonly shiftImplied?: boolean;
}

export interface ParsedKeyCombo {
  readonly modifiers: number;
  readonly modifierKeys: ReadonlyArray<KeySpec>;
  readonly key: KeySpec;
}

export const isMacOsPlatform = (): boolean => HostProcess.Platform.defaultValue() === "darwin";

const MODIFIER_SPECS: Readonly<Record<string, KeySpec>> = {
  alt: { key: "Alt", code: "AltLeft", vk: 18, text: "", location: 1, modifierBit: MODIFIER_ALT },
  altleft: {
    key: "Alt",
    code: "AltLeft",
    vk: 18,
    text: "",
    location: 1,
    modifierBit: MODIFIER_ALT,
  },
  altright: {
    key: "Alt",
    code: "AltRight",
    vk: 18,
    text: "",
    location: 2,
    modifierBit: MODIFIER_ALT,
  },
  option: { key: "Alt", code: "AltLeft", vk: 18, text: "", location: 1, modifierBit: MODIFIER_ALT },
  control: {
    key: "Control",
    code: "ControlLeft",
    vk: 17,
    text: "",
    location: 1,
    modifierBit: MODIFIER_CONTROL,
  },
  controlleft: {
    key: "Control",
    code: "ControlLeft",
    vk: 17,
    text: "",
    location: 1,
    modifierBit: MODIFIER_CONTROL,
  },
  controlright: {
    key: "Control",
    code: "ControlRight",
    vk: 17,
    text: "",
    location: 2,
    modifierBit: MODIFIER_CONTROL,
  },
  ctrl: {
    key: "Control",
    code: "ControlLeft",
    vk: 17,
    text: "",
    location: 1,
    modifierBit: MODIFIER_CONTROL,
  },
  meta: {
    key: "Meta",
    code: "MetaLeft",
    vk: 91,
    text: "",
    location: 1,
    modifierBit: MODIFIER_META,
  },
  metaleft: {
    key: "Meta",
    code: "MetaLeft",
    vk: 91,
    text: "",
    location: 1,
    modifierBit: MODIFIER_META,
  },
  metaright: {
    key: "Meta",
    code: "MetaRight",
    vk: 92,
    text: "",
    location: 2,
    modifierBit: MODIFIER_META,
  },
  cmd: { key: "Meta", code: "MetaLeft", vk: 91, text: "", location: 1, modifierBit: MODIFIER_META },
  command: {
    key: "Meta",
    code: "MetaLeft",
    vk: 91,
    text: "",
    location: 1,
    modifierBit: MODIFIER_META,
  },
  super: {
    key: "Meta",
    code: "MetaLeft",
    vk: 91,
    text: "",
    location: 1,
    modifierBit: MODIFIER_META,
  },
  shift: {
    key: "Shift",
    code: "ShiftLeft",
    vk: 16,
    text: "",
    location: 1,
    modifierBit: MODIFIER_SHIFT,
  },
  shiftleft: {
    key: "Shift",
    code: "ShiftLeft",
    vk: 16,
    text: "",
    location: 1,
    modifierBit: MODIFIER_SHIFT,
  },
  shiftright: {
    key: "Shift",
    code: "ShiftRight",
    vk: 16,
    text: "",
    location: 2,
    modifierBit: MODIFIER_SHIFT,
  },
};

const NAMED_KEYS: Readonly<Record<string, KeySpec>> = {
  enter: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  return: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", vk: 9, text: "" },
  escape: { key: "Escape", code: "Escape", vk: 27, text: "" },
  esc: { key: "Escape", code: "Escape", vk: 27, text: "" },
  backspace: { key: "Backspace", code: "Backspace", vk: 8, text: "" },
  delete: { key: "Delete", code: "Delete", vk: 46, text: "" },
  del: { key: "Delete", code: "Delete", vk: 46, text: "" },
  space: { key: " ", code: "Space", vk: 32, text: " " },
  spacebar: { key: " ", code: "Space", vk: 32, text: " " },
  arrowup: { key: "ArrowUp", code: "ArrowUp", vk: 38, text: "" },
  up: { key: "ArrowUp", code: "ArrowUp", vk: 38, text: "" },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", vk: 40, text: "" },
  down: { key: "ArrowDown", code: "ArrowDown", vk: 40, text: "" },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37, text: "" },
  left: { key: "ArrowLeft", code: "ArrowLeft", vk: 37, text: "" },
  arrowright: { key: "ArrowRight", code: "ArrowRight", vk: 39, text: "" },
  right: { key: "ArrowRight", code: "ArrowRight", vk: 39, text: "" },
  home: { key: "Home", code: "Home", vk: 36, text: "" },
  end: { key: "End", code: "End", vk: 35, text: "" },
  pageup: { key: "PageUp", code: "PageUp", vk: 33, text: "" },
  pagedown: { key: "PageDown", code: "PageDown", vk: 34, text: "" },
  insert: { key: "Insert", code: "Insert", vk: 45, text: "" },
  clear: { key: "Clear", code: "Numpad5", vk: 12, text: "" },
  contextmenu: { key: "ContextMenu", code: "ContextMenu", vk: 93, text: "" },
  capslock: { key: "CapsLock", code: "CapsLock", vk: 20, text: "" },
  numlock: { key: "NumLock", code: "NumLock", vk: 144, text: "" },
  scrolllock: { key: "ScrollLock", code: "ScrollLock", vk: 145, text: "" },
  printscreen: { key: "PrintScreen", code: "PrintScreen", vk: 44, text: "" },
  pause: { key: "Pause", code: "Pause", vk: 19, text: "" },
  numpad0: { key: "0", code: "Numpad0", vk: 96, text: "0", location: 3 },
  numpad1: { key: "1", code: "Numpad1", vk: 97, text: "1", location: 3 },
  numpad2: { key: "2", code: "Numpad2", vk: 98, text: "2", location: 3 },
  numpad3: { key: "3", code: "Numpad3", vk: 99, text: "3", location: 3 },
  numpad4: { key: "4", code: "Numpad4", vk: 100, text: "4", location: 3 },
  numpad5: { key: "5", code: "Numpad5", vk: 101, text: "5", location: 3 },
  numpad6: { key: "6", code: "Numpad6", vk: 102, text: "6", location: 3 },
  numpad7: { key: "7", code: "Numpad7", vk: 103, text: "7", location: 3 },
  numpad8: { key: "8", code: "Numpad8", vk: 104, text: "8", location: 3 },
  numpad9: { key: "9", code: "Numpad9", vk: 105, text: "9", location: 3 },
  numpadmultiply: { key: "*", code: "NumpadMultiply", vk: 106, text: "*", location: 3 },
  numpadadd: { key: "+", code: "NumpadAdd", vk: 107, text: "+", location: 3 },
  numpadsubtract: { key: "-", code: "NumpadSubtract", vk: 109, text: "-", location: 3 },
  numpaddecimal: { key: ".", code: "NumpadDecimal", vk: 110, text: ".", location: 3 },
  numpaddivide: { key: "/", code: "NumpadDivide", vk: 111, text: "/", location: 3 },
  numpadenter: { key: "Enter", code: "NumpadEnter", vk: 13, text: "\r", location: 3 },
  ...MODIFIER_SPECS,
};

const US_CHAR_CODES: Readonly<
  Record<string, { readonly code: string; readonly vk: number; readonly shifted: boolean }>
> = {
  " ": { code: "Space", vk: 32, shifted: false },
  "-": { code: "Minus", vk: 189, shifted: false },
  _: { code: "Minus", vk: 189, shifted: true },
  "=": { code: "Equal", vk: 187, shifted: false },
  "+": { code: "Equal", vk: 187, shifted: true },
  "[": { code: "BracketLeft", vk: 219, shifted: false },
  "{": { code: "BracketLeft", vk: 219, shifted: true },
  "]": { code: "BracketRight", vk: 221, shifted: false },
  "}": { code: "BracketRight", vk: 221, shifted: true },
  "\\": { code: "Backslash", vk: 220, shifted: false },
  "|": { code: "Backslash", vk: 220, shifted: true },
  ";": { code: "Semicolon", vk: 186, shifted: false },
  ":": { code: "Semicolon", vk: 186, shifted: true },
  "'": { code: "Quote", vk: 222, shifted: false },
  '"': { code: "Quote", vk: 222, shifted: true },
  "`": { code: "Backquote", vk: 192, shifted: false },
  "~": { code: "Backquote", vk: 192, shifted: true },
  ",": { code: "Comma", vk: 188, shifted: false },
  "<": { code: "Comma", vk: 188, shifted: true },
  ".": { code: "Period", vk: 190, shifted: false },
  ">": { code: "Period", vk: 190, shifted: true },
  "/": { code: "Slash", vk: 191, shifted: false },
  "?": { code: "Slash", vk: 191, shifted: true },
  "!": { code: "Digit1", vk: 49, shifted: true },
  "@": { code: "Digit2", vk: 50, shifted: true },
  "#": { code: "Digit3", vk: 51, shifted: true },
  $: { code: "Digit4", vk: 52, shifted: true },
  "%": { code: "Digit5", vk: 53, shifted: true },
  "^": { code: "Digit6", vk: 54, shifted: true },
  "&": { code: "Digit7", vk: 55, shifted: true },
  "*": { code: "Digit8", vk: 56, shifted: true },
  "(": { code: "Digit9", vk: 57, shifted: true },
  ")": { code: "Digit0", vk: 48, shifted: true },
};

const DIGIT_CODE_TO_CHAR: Readonly<Record<string, { readonly key: string; readonly vk: number }>> =
  {
    digit0: { key: "0", vk: 48 },
    digit1: { key: "1", vk: 49 },
    digit2: { key: "2", vk: 50 },
    digit3: { key: "3", vk: 51 },
    digit4: { key: "4", vk: 52 },
    digit5: { key: "5", vk: 53 },
    digit6: { key: "6", vk: 54 },
    digit7: { key: "7", vk: 55 },
    digit8: { key: "8", vk: 56 },
    digit9: { key: "9", vk: 57 },
  };

export const shiftedUs = (ch: string): boolean => {
  if (ch.length !== 1) return false;
  const code = ch.charCodeAt(0);
  if (code >= 65 && code <= 90) return true;
  return US_CHAR_CODES[ch]?.shifted === true;
};

export const charToKeyCode = (
  ch: string,
): { readonly code: string; readonly vk: number; readonly shifted: boolean } | undefined => {
  if (ch.length !== 1) return undefined;
  const cc = ch.charCodeAt(0);
  if (cc >= 97 && cc <= 122) {
    const upper = ch.toUpperCase();
    return { code: `Key${upper}`, vk: upper.charCodeAt(0), shifted: false };
  }
  if (cc >= 65 && cc <= 90) {
    return { code: `Key${ch}`, vk: cc, shifted: true };
  }
  if (cc >= 48 && cc <= 57) {
    return { code: `Digit${ch}`, vk: cc, shifted: false };
  }
  return US_CHAR_CODES[ch];
};

export const namedKey = (name: string, macOs: boolean = isMacOsPlatform()): KeySpec | undefined => {
  if (name === " ") return NAMED_KEYS.space;
  const lower = name.toLowerCase();
  if (lower === "controlormeta") {
    return macOs ? MODIFIER_SPECS.meta : MODIFIER_SPECS.control;
  }
  const direct = NAMED_KEYS[lower];
  if (direct !== undefined) return direct;

  const fMatch = /^f(\d{1,2})$/.exec(lower);
  if (fMatch !== null) {
    const n = Number(fMatch[1]);
    if (n >= 1 && n <= 24) {
      const label = `F${n}`;
      return { key: label, code: label, vk: 111 + n, text: "" };
    }
  }

  if (lower.startsWith("key") && name.length === 4) {
    const letter = name[3]!;
    if (/^[a-zA-Z]$/.test(letter)) {
      const upper = letter.toUpperCase();
      return {
        key: letter.toLowerCase(),
        code: `Key${upper}`,
        vk: upper.charCodeAt(0),
        text: letter.toLowerCase(),
      };
    }
  }

  const digitCode = DIGIT_CODE_TO_CHAR[lower];
  if (digitCode !== undefined) {
    return {
      key: digitCode.key,
      code: `Digit${digitCode.key}`,
      vk: digitCode.vk,
      text: digitCode.key,
    };
  }

  if (name.length === 1) {
    const mapped = charToKeyCode(name);
    if (mapped !== undefined) {
      return {
        key: name,
        code: mapped.code,
        vk: mapped.vk,
        text: name,
        ...(mapped.shifted ? { shiftImplied: true } : {}),
      };
    }
    const cc = name.charCodeAt(0);
    if (cc >= 32) {
      return { key: name, code: "", vk: 0, text: name };
    }
  }
  return undefined;
};

export const modifiersMask = (modifiers: ReadonlyArray<Modifier> | undefined): number => {
  if (modifiers === undefined) return 0;
  let mask = 0;
  for (const mod of modifiers) {
    switch (mod) {
      case "Alt":
        mask |= MODIFIER_ALT;
        break;
      case "Control":
        mask |= MODIFIER_CONTROL;
        break;
      case "Meta":
        mask |= MODIFIER_META;
        break;
      case "Shift":
        mask |= MODIFIER_SHIFT;
        break;
    }
  }
  return mask;
};

const resolveModifierToken = (token: string, macOs: boolean): KeySpec | undefined => {
  const lower = token.toLowerCase();
  if (lower === "controlormeta") {
    return macOs ? MODIFIER_SPECS.meta : MODIFIER_SPECS.control;
  }
  return MODIFIER_SPECS[lower];
};

const splitComboTokens = (input: string): ReadonlyArray<string> => {
  if (input === "+") return ["+"];
  const parts: Array<string> = [];
  let start = 0;
  for (let i = 0; i < input.length; i += 1) {
    if (input[i] === "+") {
      if (i > start) {
        parts.push(input.slice(start, i));
        start = i + 1;
      } else if (i === input.length - 1) {
        parts.push("+");
        start = i + 1;
      }
    }
  }
  if (start < input.length) {
    parts.push(input.slice(start));
  }
  return parts;
};

export const parseKeyCombo = (
  input: string,
  macOs: boolean = isMacOsPlatform(),
): Result.Result<ParsedKeyCombo, InvalidKeyError> => {
  if (input.length === 0) {
    return Result.fail(new InvalidKeyError({ key: input, reason: "empty key specification" }));
  }
  if (input === " ") {
    return Result.succeed({ modifiers: 0, modifierKeys: [], key: NAMED_KEYS.space! });
  }
  const tokens = splitComboTokens(input);
  if (tokens.length === 0) {
    return Result.fail(new InvalidKeyError({ key: input, reason: "empty key specification" }));
  }
  if (tokens.length === 1) {
    const single = namedKey(tokens[0]!, macOs);
    if (single === undefined) {
      return Result.fail(new InvalidKeyError({ key: input, reason: `unknown key '${tokens[0]}'` }));
    }
    const modifiers = single.shiftImplied ? MODIFIER_SHIFT : 0;
    return Result.succeed({ modifiers, modifierKeys: [], key: single });
  }

  let modifiers = 0;
  const modifierKeys: Array<KeySpec> = [];
  const seenBits = new Set<number>();
  for (let i = 0; i < tokens.length - 1; i += 1) {
    const token = tokens[i]!.trim();
    const mod = resolveModifierToken(token, macOs);
    if (mod === undefined || mod.modifierBit === undefined) {
      return Result.fail(
        new InvalidKeyError({ key: input, reason: `unknown modifier '${token}' in key combo` }),
      );
    }
    if (!seenBits.has(mod.modifierBit)) {
      seenBits.add(mod.modifierBit);
      modifiers |= mod.modifierBit;
      modifierKeys.push(mod);
    }
  }

  const lastToken = tokens[tokens.length - 1]!;
  const mainKey = namedKey(lastToken, macOs);
  if (mainKey === undefined) {
    return Result.fail(
      new InvalidKeyError({ key: input, reason: `unknown key '${lastToken}' in key combo` }),
    );
  }
  if (mainKey.shiftImplied) {
    modifiers |= MODIFIER_SHIFT;
  }
  return Result.succeed({ modifiers, modifierKeys, key: mainKey });
};

export const isValidKey = (input: string, macOs: boolean = isMacOsPlatform()): boolean =>
  Result.isSuccess(parseKeyCombo(input, macOs));

export const parseSingleKey = (
  input: string,
  macOs: boolean = isMacOsPlatform(),
): Result.Result<KeySpec, InvalidKeyError> => {
  const spec = namedKey(input, macOs);
  if (spec === undefined) {
    return Result.fail(new InvalidKeyError({ key: input, reason: `unknown key '${input}'` }));
  }
  return Result.succeed(spec);
};

export const shortcutCommands = (
  modifiers: number,
  key: string,
  macOs: boolean = isMacOsPlatform(),
): ReadonlyArray<string> | undefined => {
  if (!macOs) return undefined;
  const hasMeta = (modifiers & MODIFIER_META) !== 0;
  const hasAltOrCtrl = (modifiers & (MODIFIER_ALT | MODIFIER_CONTROL)) !== 0;
  if (!hasMeta || hasAltOrCtrl) return undefined;
  const hasShift = (modifiers & MODIFIER_SHIFT) !== 0;
  const lower = key.toLowerCase();
  if (!hasShift) {
    switch (lower) {
      case "a":
        return ["selectAll"];
      case "c":
        return ["copy"];
      case "v":
        return ["paste"];
      case "x":
        return ["cut"];
      case "z":
        return ["undo"];
      default:
        return undefined;
    }
  }
  if (lower === "z") return ["redo"];
  return undefined;
};

export const keyEvent = (
  type: "rawKeyDown" | "keyDown" | "keyUp" | "char",
  spec: KeySpec,
  modifiers: number,
  commands?: ReadonlyArray<string>,
): JsonObject => {
  const suppressesText = (modifiers & (MODIFIER_CONTROL | MODIFIER_META | MODIFIER_ALT)) !== 0;
  const hasText = type === "keyDown" && spec.text.length > 0 && !suppressesText;
  const eventType = type === "keyDown" && !hasText ? "rawKeyDown" : type;
  const payload: Record<string, JsonObject[string]> = {
    type: eventType,
    key: spec.key,
    code: spec.code,
    windowsVirtualKeyCode: spec.vk,
    nativeVirtualKeyCode: spec.vk,
    modifiers,
  };
  if (spec.location !== undefined) {
    payload.location = spec.location;
  }
  if (hasText) {
    payload.text = spec.text;
    payload.unmodifiedText = spec.text;
  }
  if (
    commands !== undefined &&
    commands.length > 0 &&
    (eventType === "keyDown" || eventType === "rawKeyDown")
  ) {
    payload.commands = [...commands];
  }
  return payload;
};

export const comboEvents = (
  parsed: ParsedKeyCombo,
  macOs: boolean = isMacOsPlatform(),
): ReadonlyArray<JsonObject> => {
  const events: Array<JsonObject> = [];
  let held = 0;
  for (const mod of parsed.modifierKeys) {
    const bit = mod.modifierBit ?? 0;
    held |= bit;
    events.push(keyEvent("rawKeyDown", mod, held));
  }
  const effectiveModifiers = held | parsed.modifiers;
  const commands = shortcutCommands(effectiveModifiers, parsed.key.key, macOs);
  const isPrintableNoShortcut =
    parsed.key.text.length > 0 &&
    (effectiveModifiers & (MODIFIER_CONTROL | MODIFIER_META | MODIFIER_ALT)) === 0;
  events.push(
    keyEvent(
      isPrintableNoShortcut ? "keyDown" : "rawKeyDown",
      parsed.key,
      effectiveModifiers,
      commands,
    ),
  );
  events.push(keyEvent("keyUp", parsed.key, effectiveModifiers));
  for (let i = parsed.modifierKeys.length - 1; i >= 0; i -= 1) {
    const mod = parsed.modifierKeys[i]!;
    held &= ~(mod.modifierBit ?? 0);
    events.push(keyEvent("keyUp", mod, held));
  }
  return events;
};

export const selectAllEvents = (macOs: boolean = isMacOsPlatform()): ReadonlyArray<JsonObject> => {
  const combo = parseKeyCombo(macOs ? "Meta+a" : "Control+a", macOs);
  if (Result.isFailure(combo)) return [];
  return comboEvents(combo.success, macOs);
};
