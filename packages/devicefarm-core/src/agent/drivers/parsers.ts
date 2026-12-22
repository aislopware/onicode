import type {
  CatalogTemplate,
  DeviceCapabilities,
  DeviceInfo,
} from "@onicode/devicefarm-contracts/domain";
import { isPng } from "@onicode/devicefarm-contracts/serveSim";

import { supportsSlim } from "./slim.ts";

export const MAX_LOGS_BYTES = 1 << 20;

export const STREAMING_CAPABILITIES: DeviceCapabilities = {
  adb: false,
  agent_device: false,
  stream: true,
  mjpeg: true,
  screenshot: true,
};

export const ANDROID_CAPABILITIES: DeviceCapabilities = { ...STREAMING_CAPABILITIES, adb: true };

const asciiLower = (text: string) => text.replace(/[A-Z]/g, (char) => char.toLowerCase());

/** Shell-style glob with `*` only, ASCII case-insensitive. */
export const globMatch = (pattern: string, value: string): boolean => {
  const p = asciiLower(pattern);
  const s = asciiLower(value);
  const parts = p.split("*");
  if (parts.length === 1) return p === s;
  let rest = s;
  for (const [index, part] of parts.entries()) {
    if (index === 0) {
      if (!rest.startsWith(part)) return false;
      rest = rest.slice(part.length);
    } else if (index === parts.length - 1) {
      return rest.endsWith(part);
    } else {
      const at = rest.indexOf(part);
      if (at < 0) return false;
      rest = rest.slice(at + part.length);
    }
  }
  return true;
};

export const matchesAny = (patterns: ReadonlyArray<string>, ...values: ReadonlyArray<string>) =>
  patterns.some((pattern) => values.some((value) => globMatch(pattern, value)));

/** Lines as Rust's `str::lines` yields them: `\n` separated, trailing `\r` dropped, no final empty line. */
export const textLines = (text: string): ReadonlyArray<string> => {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines.map((line) => line.replace(/\r+$/, ""));
};

const utf8 = new TextEncoder();
const lossy = new TextDecoder();

/**
 * Keeps the last `lines` lines that contain `filter` (case-insensitive), capped to `maxBytes` of
 * UTF-8 with the newest lines kept; a single oversized line keeps its valid UTF-8 suffix.
 */
export const filterAndCapLogs = (
  raw: string,
  lines: number,
  filter: string | undefined,
  maxBytes: number = MAX_LOGS_BYTES,
): string => {
  if (lines <= 0 || maxBytes <= 0 || raw === "") return "";
  const needle = filter?.trim().toLowerCase();
  const matched = textLines(raw).filter(
    (line) => needle === undefined || needle === "" || line.toLowerCase().includes(needle),
  );
  const tail = matched.slice(Math.max(0, matched.length - lines));
  const kept: Array<string> = [];
  let total = 0;
  for (let index = tail.length - 1; index >= 0; index -= 1) {
    const line = tail[index] ?? "";
    const bytes = utf8.encode(line);
    const needed = bytes.length + 1;
    if (total + needed <= maxBytes) {
      kept.push(line);
      total += needed;
    } else if (kept.length === 0) {
      let start = Math.max(0, bytes.length - maxBytes);
      while (start < bytes.length && ((bytes[start] ?? 0) & 0xc0) === 0x80) start += 1;
      return lossy.decode(bytes.subarray(start));
    } else {
      break;
    }
  }
  return kept
    .reverse()
    .map((line) => `${line}\n`)
    .join("");
};

/** `getprop` output (`[key]: [value]` lines). */
export const parseGetprop = (out: string): ReadonlyMap<string, string> => {
  const props = new Map<string, string>();
  for (const line of textLines(out)) {
    const at = line.indexOf("]: [");
    if (at < 0) continue;
    props.set(line.slice(0, at).replace(/^\[+/, ""), line.slice(at + 4).replace(/\]+$/, ""));
  }
  return props;
};

const sortedUnique = (values: Iterable<string>): ReadonlyArray<string> =>
  [...new Set(values)].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));

/** `pm list packages -3` output. */
export const parseThirdPartyPackages = (out: string): ReadonlyArray<string> =>
  sortedUnique(
    textLines(out)
      .map((line) => line.trim())
      .map((line) => (line.startsWith("package:") ? line.slice("package:".length) : line).trim())
      .filter((name) => name !== "" && !/\s/.test(name)),
  );

/** Entries of `after` missing from `before`, sorted. */
export const diffAdded = (
  before: ReadonlyArray<string>,
  after: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const known = new Set(before);
  return sortedUnique(after.filter((entry) => !known.has(entry)));
};

/** `adb devices` output as `[serial, state]` pairs. */
export const parseAdbDevicesOutput = (out: string): ReadonlyArray<readonly [string, string]> =>
  textLines(out)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("List of devices") && !line.startsWith("*"))
    .flatMap((line) => {
      const [serial, state] = line.split(/\s+/);
      return serial === undefined || state === undefined ? [] : [[serial, state] as const];
    });

/** `emulator -list-avds` output without its `INFO |`/`WARNING |` diagnostics. */
export const parseAvdList = (out: string): ReadonlyArray<string> =>
  textLines(out)
    .map((line) => line.trim())
    .filter(
      (line) =>
        line !== "" &&
        !line.startsWith("INFO") &&
        !line.startsWith("WARNING") &&
        !line.startsWith("ERROR") &&
        !line.includes(" "),
    );

export interface AvdFacts {
  readonly model: string;
  readonly api: string;
  readonly imageTag: string | undefined;
  readonly screen: string | undefined;
}

const iniEntries = (ini: string) =>
  textLines(ini).flatMap((line) => {
    const at = line.indexOf("=");
    return at < 0 ? [] : [[line.slice(0, at).trim(), line.slice(at + 1).trim()] as const];
  });

/** Model, API level, image tag and `WxH` screen from an AVD `config.ini`. */
export const parseAvdConfigIni = (ini: string): AvdFacts => {
  let model = "";
  let api = "";
  let imageTag: string | undefined;
  let width: number | undefined;
  let height: number | undefined;
  const positive = (value: string) => {
    const parsed = /^\d+$/.test(value) ? Number(value) : 0;
    return parsed > 0 && parsed <= 0xffffffff ? parsed : undefined;
  };
  for (const [key, value] of iniEntries(ini)) {
    if (key === "hw.device.name") model = value;
    else if (key === "hw.lcd.width") width = positive(value);
    else if (key === "hw.lcd.height") height = positive(value);
    else if (key === "image.sysdir.1") {
      const parts = value.split(/[/\\]/).filter((part) => part !== "");
      const at = parts.findIndex((part) => part.startsWith("android-"));
      if (at >= 0) {
        api = (parts[at] ?? "").slice("android-".length);
        imageTag = parts[at + 1];
      }
    }
  }
  return {
    model,
    api,
    imageTag,
    screen: width !== undefined && height !== undefined ? `${width}x${height}` : undefined,
  };
};

/** `sys.boot_completed=1`, boot animation stopped (or absent), and the package manager answers. */
export const isBootReady = (
  bootCompleted: string,
  bootAnimation: string,
  pmPath: string,
): boolean => {
  const animation = bootAnimation.trim();
  return (
    bootCompleted.trim() === "1" &&
    (animation === "" || animation === "stopped") &&
    pmPath.includes("package:")
  );
};

/** Whether `ps` args belong to our `adb -P <port> nodaemon server`, so a recycled pid is never killed. */
export const isOwnAdbServerCmdline = (cmdline: string, port: number): boolean => {
  const tokens = cmdline.split(/\s+/).filter((token) => token !== "");
  const hasAdb = tokens.some((token) => {
    const base = asciiLower(token.split(/[/\\]/).pop() ?? token);
    return base === "adb" || base === "adb.exe";
  });
  const hasPort = tokens.some(
    (token, index) => token === "-P" && tokens[index + 1] === String(port),
  );
  return hasAdb && hasPort && tokens.includes("nodaemon");
};

export interface CoreDevice {
  readonly udid: string;
  readonly name: string;
  readonly reality: string;
  readonly product: string;
  readonly marketing: string;
  readonly os: string;
  readonly paired: boolean;
  readonly transport: string | undefined;
  readonly boot: string | undefined;
  readonly developerMode: string;
}

type Json =
  | null
  | boolean
  | number
  | string
  | ReadonlyArray<Json>
  | { readonly [key: string]: Json };

const parseJson = (raw: Uint8Array | string): Json | undefined => {
  try {
    return JSON.parse(typeof raw === "string" ? raw : lossy.decode(raw)) as Json;
  } catch {
    return undefined;
  }
};

const isObject = (value: Json | undefined): value is { readonly [key: string]: Json } =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const pointer = (value: Json | undefined, path: ReadonlyArray<string>): Json | undefined => {
  let current = value;
  for (const key of path) {
    if (!isObject(current)) return undefined;
    current = current[key];
  }
  return current;
};

const stringAt = (value: Json | undefined, ...path: ReadonlyArray<string>) => {
  const found = pointer(value, path);
  return typeof found === "string" ? found : undefined;
};

const arrayAt = (value: Json | undefined, ...path: ReadonlyArray<string>) => {
  const found = pointer(value, path);
  return Array.isArray(found) ? (found as ReadonlyArray<Json>) : [];
};

/** `xcrun devicectl list devices --json-output`; `undefined` when the JSON is malformed. */
export const parseDevicectlDevicesJson = (
  raw: Uint8Array | string,
): ReadonlyArray<CoreDevice> | undefined => {
  const json = parseJson(raw);
  if (json === undefined) return undefined;
  return arrayAt(json, "result", "devices").flatMap((device) => {
    const udid = stringAt(device, "hardwareProperties", "udid");
    if (udid === undefined) return [];
    return [
      {
        udid,
        name: stringAt(device, "deviceProperties", "name") ?? "",
        reality: stringAt(device, "hardwareProperties", "reality") ?? "",
        product: stringAt(device, "hardwareProperties", "productType") ?? "",
        marketing: stringAt(device, "hardwareProperties", "marketingName") ?? "",
        os: stringAt(device, "deviceProperties", "osVersionNumber") ?? "",
        paired: stringAt(device, "connectionProperties", "pairingState") === "paired",
        transport: stringAt(device, "connectionProperties", "transportType"),
        boot: stringAt(device, "deviceProperties", "bootState"),
        developerMode: stringAt(device, "deviceProperties", "developerModeStatus") ?? "",
      },
    ];
  });
};

/** `xcrun devicectl device info apps --json-output` as sorted non-Apple bundle ids. */
export const parseDevicectlAppsJson = (raw: Uint8Array | string): ReadonlyArray<string> =>
  sortedUnique(
    arrayAt(parseJson(raw), "result", "apps").flatMap((app) => {
      if (!isObject(app) || app.internal === true) return [];
      const id = app.bundleIdentifier;
      return typeof id === "string" && id !== "" && !id.startsWith("com.apple.") ? [id] : [];
    }),
  );

const positiveU32 = (value: Json | undefined): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 0xffffffff
    ? value
    : undefined;

const parseWxH = (text: string): readonly [number, number] | undefined => {
  const match = /^\s*(\d+)\s*[xX]\s*(\d+)\s*$/.exec(text);
  const width = Number(match?.[1]);
  const height = Number(match?.[2]);
  return width > 0 && height > 0 && width <= 0xffffffff && height <= 0xffffffff
    ? [width, height]
    : undefined;
};

/** Screen size from a vphone `device.info` payload, in any of its known shapes. */
export const parseVphoneScreenDimensions = (
  info: unknown,
): readonly [number, number] | undefined => {
  const object = info as Json | undefined;
  if (!isObject(object)) return undefined;
  if (typeof object.screen === "string") {
    const parsed = parseWxH(object.screen);
    if (parsed !== undefined) return parsed;
  }
  const pair = (source: { readonly [key: string]: Json }, widthKey: string, heightKey: string) => {
    const width = positiveU32(source[widthKey]);
    const height = positiveU32(source[heightKey]);
    return width !== undefined && height !== undefined ? ([width, height] as const) : undefined;
  };
  for (const [widthKey, heightKey] of [
    ["screenWidth", "screenHeight"],
    ["screen_width", "screen_height"],
    ["width", "height"],
  ] as const) {
    const found = pair(object, widthKey, heightKey);
    if (found !== undefined) return found;
  }
  for (const nestedKey of ["display", "screen"]) {
    const nested = object[nestedKey];
    if (isObject(nested)) {
      const found = pair(nested, "width", "height");
      if (found !== undefined) return found;
    }
  }
  return undefined;
};

export interface VphoneIdentity {
  readonly product: string;
  readonly os: string;
}

/**
 * Product type and iOS version from a vphone `device.info` payload. Its UDID is left out: the guest could name another
 * phone, and the hub and host tools address devices by `props.udid`.
 */
export const parseVphoneIdentity = (info: unknown): VphoneIdentity | undefined => {
  const object = info as Json | undefined;
  if (!isObject(object)) return undefined;
  const { model, ios_version: os } = object;
  if (typeof model !== "string" || typeof os !== "string") return undefined;
  return model === "" || os === "" ? undefined : { product: model, os };
};

/** `WxH` from `props.screen`, as `wm size` and AVD configs report it. */
export const parseScreenProp = (device: DeviceInfo): readonly [number, number] | undefined => {
  const raw = device.props.screen;
  return raw === undefined ? undefined : parseWxH(raw);
};

export type DeviceClass = "phone" | "tablet" | "watch" | "tv" | "vision";

export const classifyIosModel = (name: string): DeviceClass => {
  const lower = asciiLower(name);
  if (lower.includes("ipad")) return "tablet";
  if (lower.includes("watch")) return "watch";
  if (lower.includes("tv")) return "tv";
  if (lower.includes("vision")) return "vision";
  return "phone";
};

export interface SimctlList {
  readonly devices: ReadonlyArray<DeviceInfo>;
  readonly catalog: ReadonlyArray<CatalogTemplate>;
}

const byId = <T extends { readonly id: string }>(left: T, right: T) =>
  left.id < right.id ? -1 : left.id > right.id ? 1 : 0;

/** `xcrun simctl list -j devicetypes runtimes devices`; `undefined` when the JSON is malformed. */
export const parseSimctlListJson = (
  raw: Uint8Array | string,
  options: {
    readonly agentId: string;
    readonly deviceSet: string | undefined;
    readonly exclude: ReadonlyArray<string>;
  },
): SimctlList | undefined => {
  const root = parseJson(raw);
  if (!isObject(root)) return undefined;

  const runtimes = new Map<string, string>();
  for (const runtime of arrayAt(root, "runtimes")) {
    if (!isObject(runtime)) continue;
    const id = runtime.identifier;
    if (typeof id !== "string" || runtime.isAvailable !== true) continue;
    const platform = typeof runtime.platform === "string" ? runtime.platform : "";
    if (!id.includes("SimRuntime.iOS") && asciiLower(platform) !== "ios") continue;
    runtimes.set(id, typeof runtime.version === "string" ? runtime.version : "");
  }

  const deviceTypes = new Map<string, string>();
  const catalog: Array<CatalogTemplate> = [];
  for (const deviceType of arrayAt(root, "devicetypes")) {
    if (!isObject(deviceType)) continue;
    const { identifier, name } = deviceType;
    if (typeof identifier !== "string" || typeof name !== "string") continue;
    deviceTypes.set(identifier, name);
    const deviceClass = classifyIosModel(name);
    if (deviceClass !== "phone" && deviceClass !== "tablet") continue;
    for (const [runtimeId, osVersion] of runtimes) {
      catalog.push({
        id: `ios-sim:${identifier}:${runtimeId}`,
        platform: "ios",
        driver: "ios-simulator",
        model: name,
        class: deviceClass,
        os_version: osVersion,
        agents: [options.agentId],
      });
    }
  }

  const devices: Array<DeviceInfo> = [];
  const byRuntime = root.devices;
  if (isObject(byRuntime)) {
    for (const [runtimeId, entries] of Object.entries(byRuntime)) {
      const osVersion = runtimes.get(runtimeId);
      if (osVersion === undefined || !Array.isArray(entries)) continue;
      for (const entry of entries as ReadonlyArray<Json>) {
        if (!isObject(entry) || entry.isAvailable === false) continue;
        const udid = entry.udid;
        if (typeof udid !== "string") continue;
        const name = typeof entry.name === "string" ? entry.name : udid;
        if (matchesAny(options.exclude, udid, name)) continue;
        const deviceTypeId =
          typeof entry.deviceTypeIdentifier === "string" ? entry.deviceTypeIdentifier : "";
        const model = deviceTypes.get(deviceTypeId) ?? name;
        const rawState = typeof entry.state === "string" ? entry.state : "Unknown";
        const props: Record<string, string> = { udid, runtime: runtimeId };
        if (deviceTypeId !== "") props.device_type = deviceTypeId;
        if (options.deviceSet !== undefined) props.simctl_device_set = options.deviceSet;
        devices.push({
          id: `ios-sim-${udid}`,
          platform: "ios",
          kind: "virtual",
          driver: "ios-simulator",
          serial: udid,
          model,
          name,
          os_version: osVersion,
          class: classifyIosModel(model),
          state:
            rawState === "Booted" ? "ready" : rawState === "Shutdown" ? "stopped" : "unavailable",
          ...(rawState === "Booted" || rawState === "Shutdown" ? {} : { detail: rawState }),
          tags: supportsSlim(osVersion) ? ["simulator", "slim"] : ["simulator"],
          capabilities: STREAMING_CAPABILITIES,
          props,
        });
      }
    }
  }
  return { devices: devices.sort(byId), catalog: catalog.sort(byId) };
};

export const sortById = <T extends { readonly id: string }>(items: Iterable<T>): Array<T> =>
  [...items].sort(byId);

const startsWith = (bytes: Uint8Array, prefix: ReadonlyArray<number>) =>
  bytes.length >= prefix.length && prefix.every((byte, index) => bytes[index] === byte);

export const isJpeg = (bytes: Uint8Array): boolean => startsWith(bytes, [0xff, 0xd8, 0xff]);

export const isPngOrJpeg = (bytes: Uint8Array): boolean => isPng(bytes) || isJpeg(bytes);

/** PNG, JPEG or TIFF (little- or big-endian), the formats iOS screenshot tools write. */
export const isSupportedImage = (bytes: Uint8Array): boolean =>
  isPngOrJpeg(bytes) ||
  startsWith(bytes, [0x49, 0x49, 0x2a, 0x00]) ||
  startsWith(bytes, [0x4d, 0x4d, 0x00, 0x2a]);

export const utf8Text = (bytes: Uint8Array): string => lossy.decode(bytes);
