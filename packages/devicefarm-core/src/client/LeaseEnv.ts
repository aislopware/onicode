import type { DeviceView, LeaseView } from "@onicode/devicefarm-contracts/views";

import { isBridgeAdbTarget, isLoopbackUrl, nonEmptyTrimmed } from "./url.ts";

/**
 * Build the sorted lease env map; never leaks hub tokens or remote host-local properties.
 */
export const leaseEnvMap = (
  lease: LeaseView,
  device?: DeviceView | undefined,
  hubUrl?: string | undefined,
): Readonly<Record<string, string>> => {
  const entries = new Map<string, string>();
  const trimmedHub = nonEmptyTrimmed(hubUrl);
  if (trimmedHub !== undefined) {
    entries.set("FARM_HUB", trimmedHub.replace(/\/+$/, ""));
  }
  entries.set("FARM_LEASE", lease.id);
  entries.set("FARM_DEVICE", lease.device_id);

  const access = lease.access;
  if (access !== null) {
    if (access.adb !== null) {
      entries.set("ANDROID_SERIAL", access.adb);
    }
    if (access.agent_device_url !== null) {
      entries.set("AGENT_DEVICE_DAEMON_BASE_URL", access.agent_device_url);
    }
    if (access.agent_device_token !== null) {
      entries.set("AGENT_DEVICE_DAEMON_AUTH_TOKEN", access.agent_device_token);
    }
    if (access.device_selector !== null) {
      if (lease.platform === "ios") {
        entries.set("E2E_IOS_DEVICE", access.device_selector);
        if (device?.driver === "ios-simulator") {
          entries.set("IOS_SIMULATOR_UDID", access.device_selector);
        }
      } else {
        entries.set("E2E_ANDROID_DEVICE", access.device_selector);
        if (!entries.has("ANDROID_SERIAL")) {
          entries.set("ANDROID_SERIAL", access.device_selector);
        }
      }
    }
  }

  const isLocalHub = trimmedHub !== undefined && isLoopbackUrl(trimmedHub);
  if (isLocalHub && device !== undefined) {
    if (device.platform === "ios") {
      const deviceSet = device.props.simctl_device_set;
      if (deviceSet !== undefined) {
        entries.set("SIMCTL_DEVICE_SET", deviceSet);
      }
    }
    const androidSerial = entries.get("ANDROID_SERIAL");
    const isBridged = androidSerial !== undefined && isBridgeAdbTarget(androidSerial);
    if (device.platform === "android" && !isBridged) {
      const adbServerPort = device.props.adb_server_port;
      if (adbServerPort !== undefined) {
        entries.set("ANDROID_ADB_SERVER_PORT", adbServerPort);
      }
    }
  }

  const sorted: Record<string, string> = {};
  for (const key of Array.from(entries.keys()).sort()) {
    const value = entries.get(key);
    if (value !== undefined) sorted[key] = value;
  }
  return sorted;
};

export const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

export const formatShellExports = (env: Readonly<Record<string, string>>): string =>
  Object.keys(env)
    .sort()
    .map((key) => `export ${key}=${shellQuote(env[key]!)}`)
    .join("\n");
