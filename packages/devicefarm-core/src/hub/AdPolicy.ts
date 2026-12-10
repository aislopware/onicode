import {
  AD_BLOCKED_SUBCOMMANDS,
  AD_RPC_METHODS,
  TARGETING_FLAGS,
} from "@onicode/devicefarm-contracts/agentDevice";
import type { Platform } from "@onicode/devicefarm-contracts/domain";

import { isJsonObject, type JsonValue } from "./util.ts";

/** The device a lease's agent-device RPCs are pinned to. */
export interface Pin {
  readonly platform: Platform;
  /** iOS UDID or Android serial, when known. */
  readonly udidOrSerial: string | undefined;
  /** Device name (e.g. vphone machine name), used when there is no UDID. */
  readonly name: string;
  /** CoreSimulator device set path (`simctl_device_set`) for isolated iOS simulators. */
  readonly iosSimulatorDeviceSet: string | undefined;
}

export type PinResult =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly error: string };

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const utf8Encoder = new TextEncoder();
const BLOCKED_SUBCOMMAND_SET = new Set<string>(AD_BLOCKED_SUBCOMMANDS);

const blockedCommand = (value: JsonValue): string | undefined => {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  return BLOCKED_SUBCOMMAND_SET.has(normalized) ? normalized : undefined;
};

const pinFlags = (flags: Record<string, JsonValue>, pin: Pin): void => {
  for (const key of TARGETING_FLAGS) {
    delete flags[key];
  }
  flags.platform = pin.platform;
  flags.target = "mobile";
  if (pin.platform === "ios" && pin.udidOrSerial !== undefined) {
    flags.udid = pin.udidOrSerial;
  } else if (pin.platform === "android" && pin.udidOrSerial !== undefined) {
    flags.serial = pin.udidOrSerial;
    flags.androidDeviceAllowlist = pin.udidOrSerial;
  } else {
    flags.device = pin.name;
  }
  if (pin.platform === "ios" && pin.iosSimulatorDeviceSet !== undefined) {
    const trimmed = pin.iosSimulatorDeviceSet.trim();
    if (trimmed !== "") {
      flags.iosSimulatorDeviceSet = trimmed;
    }
  }
};

/** Rewrites every `flags` object at any nesting depth and refuses blocked subcommands. */
const walk = (value: JsonValue, pin: Pin): string | undefined => {
  if (Array.isArray(value)) {
    for (const item of value) {
      const refused = walk(item, pin);
      if (refused !== undefined) return refused;
    }
    return undefined;
  }
  if (!isJsonObject(value)) return undefined;
  if (value.command !== undefined) {
    const blocked = blockedCommand(value.command);
    if (blocked !== undefined) {
      return `command ${blocked} is not allowed through a farm lease`;
    }
  }
  if (isJsonObject(value.flags)) {
    pinFlags(value.flags, pin);
  }
  for (const child of Object.values(value)) {
    const refused = walk(child, pin);
    if (refused !== undefined) return refused;
  }
  return undefined;
};

/** Rewrites a JSON-RPC body so every command targets only `pin`, or returns a refusal reason. */
export const pinRpc = (body: Uint8Array, pin: Pin): PinResult => {
  let parsed: JsonValue;
  try {
    parsed = JSON.parse(utf8Decoder.decode(body)) as JsonValue;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `bad JSON-RPC body: ${message}` };
  }
  if (!isJsonObject(parsed)) {
    return { ok: false, error: "JSON-RPC body must be an object" };
  }
  const rpc: Record<string, JsonValue> = { ...parsed };
  const method = rpc.method;
  if (typeof method !== "string") {
    return { ok: false, error: "JSON-RPC body has no method" };
  }
  if (!(AD_RPC_METHODS as ReadonlyArray<string>).includes(method)) {
    return { ok: false, error: `method ${method} is not allowed through a farm lease` };
  }
  const rawParams = rpc.params === undefined ? {} : rpc.params;
  if (!isJsonObject(rawParams)) {
    return { ok: false, error: "params must be an object" };
  }
  const params: Record<string, JsonValue> = { ...rawParams };
  if (!isJsonObject(params.flags)) {
    params.flags = {};
  }
  rpc.params = params;
  const refused = walk(params, pin);
  if (refused !== undefined) {
    return { ok: false, error: refused };
  }
  return { ok: true, bytes: utf8Encoder.encode(JSON.stringify(rpc)) };
};
