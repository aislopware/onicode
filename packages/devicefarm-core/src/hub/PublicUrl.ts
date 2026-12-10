import type { DeviceCapabilities, LeaseOptions } from "@onicode/devicefarm-contracts/domain";
import type { Access } from "@onicode/devicefarm-contracts/views";

import { effectiveCapabilities } from "./Choose.ts";
import type { HubConfig } from "./HubConfig.ts";
import { isLoopbackIp } from "./ip.ts";
import type { DevEntry, LeaseRow } from "./model.ts";
import { eqIgnoreAsciiCase, splitHost } from "./util.ts";

const DEFAULT_HUB_URL = "http://127.0.0.1:8780";

export const isLoopbackHost = (host: string): boolean => {
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  return eqIgnoreAsciiCase(bare, "localhost") || isLoopbackIp(bare);
};

export const extractHostFromBase = (base: string): string => {
  const rest = base.startsWith("https://")
    ? base.slice("https://".length)
    : base.startsWith("http://")
      ? base.slice("http://".length)
      : base;
  const slash = rest.indexOf("/");
  const authority = slash < 0 ? rest : rest.slice(0, slash);
  return splitHost(authority)[0];
};

/**
 * Resolves the external HTTP/HTTPS base URL for access and upload URLs:
 * 1. `config.publicUrl` when set.
 * 2. When `viaProxy`, `X-Forwarded-Proto` + (`X-Forwarded-Host` or `Host`); else `Host`.
 * 3. `https` when `viaProxy`, `:443`, or a non-loopback bare host; `http` otherwise.
 */
export const publicBaseUrl = (
  config: Pick<HubConfig["Service"], "publicUrl">,
  headers: Readonly<Record<string, string | undefined>>,
  viaProxy: boolean,
): string | undefined => {
  if (config.publicUrl !== undefined) {
    const trimmed = config.publicUrl.trim().replace(/\/+$/, "");
    if (trimmed !== "") return trimmed;
  }
  const rawHeader = viaProxy ? (headers["x-forwarded-host"] ?? headers.host) : headers.host;
  if (rawHeader === undefined) return undefined;
  const rawHost = rawHeader.split(",")[0]?.trim() ?? "";
  if (rawHost === "") return undefined;
  const [host, port] = splitHost(rawHost);
  const fwdProto = viaProxy
    ? headers["x-forwarded-proto"]?.split(",")[0]?.trim().toLowerCase()
    : undefined;
  const scheme =
    fwdProto === "https"
      ? "https"
      : fwdProto === "http"
        ? "http"
        : viaProxy || port === "443" || (port === undefined && !isLoopbackHost(host))
          ? "https"
          : "http";
  const authority =
    port === undefined ||
    (scheme === "https" && port === "443") ||
    (scheme === "http" && port === "80")
      ? host
      : `${host}:${port}`;
  return `${scheme}://${authority}`;
};

export const buildAccess = (options: {
  readonly baseUrl: string;
  readonly lease: LeaseRow;
  readonly leaseOptions: LeaseOptions;
  readonly device: DevEntry | undefined;
  readonly agentCapabilities: DeviceCapabilities | undefined;
}): Access => {
  const base = options.baseUrl.replace(/\/+$/, "");
  const host = extractHostFromBase(base);
  const wsBase = base.startsWith("https://")
    ? `wss://${base.slice("https://".length)}`
    : base.startsWith("http://")
      ? `ws://${base.slice("http://".length)}`
      : `ws://${host}`;
  const platform = options.device?.info.platform ?? "android";
  const adbPort = options.device?.adbPort ?? null;
  const serial = options.device?.info.serial;
  const caps =
    options.device === undefined
      ? { adb: false, agent_device: false, stream: false, mjpeg: false, screenshot: false }
      : effectiveCapabilities(options.device, options.agentCapabilities);

  const access: {
    adb: string | null;
    agent_device_url: string | null;
    agent_device_token: string | null;
    device_selector: string | null;
    stream_url?: string;
    mjpeg_url?: string;
    input_ws_url?: string;
    screenshot_url?: string;
  } = {
    adb: adbPort !== null && platform === "android" ? `${host}:${adbPort}` : null,
    agent_device_url: options.leaseOptions.agent_device
      ? `${base}/v1/leases/${options.lease.id}/agent-device`
      : null,
    agent_device_token: options.leaseOptions.agent_device ? options.lease.agent_device_token : null,
    device_selector:
      serial === undefined
        ? null
        : platform === "android"
          ? adbPort !== null
            ? `${host}:${adbPort}`
            : serial
          : serial,
    screenshot_url: `${base}/v1/leases/${options.lease.id}/screenshot`,
  };
  if (caps.stream) access.stream_url = `${base}/v1/leases/${options.lease.id}/stream`;
  if (caps.mjpeg) access.mjpeg_url = `${base}/v1/leases/${options.lease.id}/stream.mjpeg`;
  if (caps.stream || caps.mjpeg) {
    access.input_ws_url = `${wsBase}/v1/leases/${options.lease.id}/input`;
  }
  return access;
};

/** Validates a URL before interpolating it into `/install.sh`. */
export const safeInstallUrl = (url: string): string | undefined => {
  if (
    url !== "" &&
    (url.startsWith("http://") || url.startsWith("https://")) &&
    /^[A-Za-z0-9.\-:[\]/]+$/.test(url)
  ) {
    return url.replace(/\/+$/, "");
  }
  return undefined;
};

/** Derives the hub URL for `/install.sh` from a safe `Host` header, falling back to loopback. */
export const installHubUrl = (host: string | undefined): string => {
  if (host === undefined || host === "" || !/^[A-Za-z0-9.\-:[\]]+$/.test(host)) {
    return DEFAULT_HUB_URL;
  }
  const colon = host.lastIndexOf(":");
  const hasPort =
    colon >= 0 &&
    /^\d+$/.test(host.slice(colon + 1)) &&
    (!host.slice(0, colon).includes(":") || host.slice(0, colon).endsWith("]"));
  return hasPort ? `http://${host}` : `https://${host}`;
};
