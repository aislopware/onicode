import * as Schema from "effect/Schema";

import {
  defaulted,
  skipNone,
  stringListMapDefault,
  stringListMapSkipEmpty,
  stringMapSkipEmpty,
  U64,
  U8,
  vecSkipEmpty,
} from "./serde.ts";

const asciiLowercase = (raw: string) => raw.replace(/[A-Z]/g, (char) => char.toLowerCase());

export const Platform = Schema.Literals(["android", "ios"]);
export type Platform = typeof Platform.Type;

export const parsePlatform = (raw: string): Platform | undefined => {
  const value = asciiLowercase(raw);
  return value === "android" || value === "ios" ? value : undefined;
};

export const DeviceKind = Schema.Literals(["real", "virtual"]);
export type DeviceKind = typeof DeviceKind.Type;

export const parseDeviceKind = (raw: string): DeviceKind | undefined => {
  switch (asciiLowercase(raw)) {
    case "real":
    case "physical":
      return "real";
    case "virtual":
    case "simulator":
    case "emulator":
      return "virtual";
    default:
      return undefined;
  }
};

export const DriverKind = Schema.Literals([
  "android-usb",
  "android-emulator",
  "ios-physical",
  "ios-simulator",
  "vphone",
]);
export type DriverKind = typeof DriverKind.Type;

export const parseDriverKind = (raw: string): DriverKind | undefined => {
  const value = asciiLowercase(raw).replaceAll("_", "-");
  return DriverKind.literals.find((kind) => kind === value);
};

export const LeaseMode = Schema.Literals(["slim", "full"]);
export type LeaseMode = typeof LeaseMode.Type;

export const parseLeaseMode = (raw: string): LeaseMode | undefined => {
  const value = asciiLowercase(raw);
  return value === "slim" || value === "full" ? value : undefined;
};

export const DeviceState = Schema.Literals(["ready", "stopped", "unavailable"]);
export type DeviceState = typeof DeviceState.Type;

export const DeviceCapabilities = Schema.Struct({
  adb: defaulted(Schema.Boolean, false),
  agent_device: defaulted(Schema.Boolean, false),
  stream: defaulted(Schema.Boolean, false),
  mjpeg: defaulted(Schema.Boolean, false),
  screenshot: defaulted(Schema.Boolean, false),
});
export type DeviceCapabilities = typeof DeviceCapabilities.Type;

export const NO_CAPABILITIES: DeviceCapabilities = {
  adb: false,
  agent_device: false,
  stream: false,
  mjpeg: false,
  screenshot: false,
};

export const hasNoCapabilities = (capabilities: DeviceCapabilities): boolean =>
  !capabilities.adb &&
  !capabilities.agent_device &&
  !capabilities.stream &&
  !capabilities.mjpeg &&
  !capabilities.screenshot;

export const hasCapability = (capabilities: DeviceCapabilities, name: string): boolean => {
  switch (asciiLowercase(name)) {
    case "adb":
      return capabilities.adb;
    case "agent-device":
    case "agent_device":
      return capabilities.agent_device;
    case "stream":
    case "avcc":
    case "video":
      return capabilities.stream;
    case "mjpeg":
      return capabilities.mjpeg;
    case "screenshot":
      return capabilities.screenshot;
    default:
      return false;
  }
};

export const capabilitiesField = defaulted(DeviceCapabilities, NO_CAPABILITIES);

export const DeviceInfo = Schema.Struct({
  id: Schema.String,
  platform: Platform,
  kind: DeviceKind,
  driver: skipNone(DriverKind),
  serial: Schema.String,
  model: Schema.String,
  name: Schema.String,
  os_version: Schema.String,
  class: skipNone(Schema.String),
  state: DeviceState,
  detail: skipNone(Schema.String),
  tags: vecSkipEmpty(Schema.String),
  capabilities: capabilitiesField,
  props: stringMapSkipEmpty,
});
export type DeviceInfo = typeof DeviceInfo.Type;

export const CatalogTemplate = Schema.Struct({
  id: Schema.String,
  platform: Platform,
  driver: DriverKind,
  model: Schema.String,
  class: skipNone(Schema.String),
  os_version: Schema.String,
  image_tag: skipNone(Schema.String),
  agents: vecSkipEmpty(Schema.String),
});
export type CatalogTemplate = typeof CatalogTemplate.Type;

export const CatalogPlatform = Schema.Struct({
  platform: Platform,
  modelRuntimes: stringListMapDefault,
  modelClasses: stringMapSkipEmpty,
  modelWorkers: stringListMapSkipEmpty,
  virtualDevices: skipNone(Schema.Boolean),
});
export type CatalogPlatform = typeof CatalogPlatform.Type;

export const LeaseOptions = Schema.Struct({
  agent_device: defaulted(Schema.Boolean, false),
  mode: skipNone(LeaseMode),
  except: vecSkipEmpty(Schema.String),
  baseline: skipNone(Schema.String),
  image_tag: skipNone(Schema.String),
  ephemeral: defaulted(Schema.Boolean, false),
  run_id: skipNone(Schema.String),
  label: skipNone(Schema.String),
  requester: skipNone(Schema.String),
});
export type LeaseOptions = typeof LeaseOptions.Type;

export const HostDisk = Schema.Struct({
  path: Schema.String,
  total_bytes: U64,
  available_bytes: U64,
});
export type HostDisk = typeof HostDisk.Type;

export const MemoryPressure = {
  normal: 0,
  warmingPaused: 1,
  newDevicesPaused: 2,
} as const;

export const HostHealth = Schema.Struct({
  memory_total_bytes: skipNone(U64),
  memory_available_bytes: skipNone(U64),
  memory_pressure: defaulted(U8, MemoryPressure.normal),
  disks: vecSkipEmpty(HostDisk),
});
export type HostHealth = typeof HostHealth.Type;
