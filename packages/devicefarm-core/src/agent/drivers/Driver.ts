import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  type CatalogTemplate,
  type DeviceInfo,
  DriverKind,
  type LeaseOptions,
} from "@onicode/devicefarm-contracts/domain";

import type { AdbServerAddress } from "../../adb/AdbHostClient.ts";
import * as CommandRunner from "../CommandRunner.ts";

const MAX_DETAIL_CHARS = 2000;

export const capDetail = (detail: string): string =>
  detail.length <= MAX_DETAIL_CHARS ? detail : `${detail.slice(0, MAX_DETAIL_CHARS)}…`;

export class DriverError extends Schema.TaggedError<DriverError>()("DriverError", {
  driver: DriverKind,
  operation: Schema.String,
  deviceId: Schema.optionalKey(Schema.String),
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

export const driverError = (
  driver: DriverKind,
  operation: string,
  device: DeviceInfo | undefined,
  detail: string,
): DriverError =>
  new DriverError({
    driver,
    operation,
    ...(device === undefined ? {} : { deviceId: device.id }),
    detail: capDetail(detail),
  });

/** The trimmed stderr of a failed command, falling back to stdout and then the exit status. */
export const failureText = (output: CommandRunner.CommandOutput): string => {
  const stderr = CommandRunner.stderrText(output).trim();
  if (stderr !== "") return stderr;
  const stdout = CommandRunner.stdoutText(output).trim();
  return stdout !== "" ? stdout : `exit status ${output.status}`;
};

export interface ScanResult {
  readonly devices: ReadonlyArray<DeviceInfo>;
  readonly catalog: ReadonlyArray<CatalogTemplate>;
}

export const EMPTY_SCAN: ScanResult = { devices: [], catalog: [] };

export interface PrepareRequest {
  readonly leaseId: string;
  readonly holder: string;
  readonly options: LeaseOptions;
}

export interface PrepareResult {
  readonly effectiveSerial?: string | undefined;
  readonly effectiveSimctlDeviceSet?: string | undefined;
}

export interface ReleaseRequest {
  readonly leaseId: string;
  readonly stop: boolean;
}

/** Where the adbd bridge for a device connects. */
export interface AdbTarget {
  readonly server: AdbServerAddress;
  readonly serial: string;
}

/** How interactive input reaches an Android device: `adb [-P port] -s serial shell …`. */
export interface InputTarget {
  readonly adbBin: string;
  readonly adbServerPort: number | undefined;
  readonly serial: string;
}

/**
 * One device family on this host. `release` never fails; teardown steps are best effort.
 * `screenshot` returns PNG; `liveFrame` returns PNG or JPEG for streams.
 */
export interface Driver {
  readonly kinds: ReadonlyArray<DriverKind>;
  readonly scan: Effect.Effect<ScanResult>;
  readonly prepare: (
    device: DeviceInfo,
    request: PrepareRequest,
  ) => Effect.Effect<PrepareResult | void, DriverError>;
  readonly release: (device: DeviceInfo, request: ReleaseRequest) => Effect.Effect<void>;
  readonly reboot?: (device: DeviceInfo) => Effect.Effect<void, DriverError>;
  readonly screenshot: (device: DeviceInfo) => Effect.Effect<Uint8Array, DriverError>;
  readonly liveFrame: (device: DeviceInfo) => Effect.Effect<Uint8Array, DriverError>;
  readonly logs: (
    device: DeviceInfo,
    lines: number,
    filter: string | undefined,
  ) => Effect.Effect<string, DriverError>;
  readonly adbTarget?: (device: DeviceInfo) => Effect.Effect<AdbTarget>;
  readonly inputTarget?: (device: DeviceInfo) => Effect.Effect<InputTarget>;
  /** Runs until interrupted, calling `onChange` whenever the device list may have changed. */
  readonly track?: (onChange: Effect.Effect<void>) => Effect.Effect<void>;
}

/** Devices from agents that predate `driver` carry only platform and kind. */
export const effectiveDriver = (device: DeviceInfo): DriverKind => {
  if (device.driver !== undefined) return device.driver;
  if (device.platform === "android")
    return device.kind === "real" ? "android-usb" : "android-emulator";
  return device.kind === "real" ? "ios-physical" : "vphone";
};

export const clampLogLines = (lines: number): number =>
  Math.min(10_000, Math.max(1, Math.trunc(Number.isFinite(lines) ? lines : 1)));

/** Runs `spec`, mapping a runner failure to a `DriverError` with `context`. */
export const runOrFail = (
  runner: CommandRunner.CommandRunner["Service"],
  spec: CommandRunner.CommandSpec,
  failWith: (detail: string) => DriverError,
  context: string,
): Effect.Effect<CommandRunner.CommandOutput, DriverError> =>
  runner.run(spec).pipe(Effect.mapError((error) => failWith(`${context}: ${error.message}`)));
