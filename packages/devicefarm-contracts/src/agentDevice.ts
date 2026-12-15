import * as Schema from "effect/Schema";

import { skipNone } from "./serde.ts";

export const RPC_PROTOCOL_VERSION = 3;

export const AgentDeviceHeader = {
  rpcProtocol: "x-agent-device-rpc-protocol",
  token: "x-agent-device-token",
  leaseId: "x-agent-device-lease-id",
  farmLeaseId: "x-farm-lease-id",
  session: "x-agent-device-session",
} as const;

/** Upload preflight response headers the hub strips before handing an upload URL to the caller. */
export const AD_CREDENTIAL_HEADERS = [
  "authorization",
  "x-agent-device-token",
  "x-auth-token",
  "proxy-authorization",
] as const;

export const MAX_RPC_BYTES = 64 << 20;

export const AD_RPC_METHODS = ["agent_device.command", "agent-device.command"] as const;

/** Oldest agent-device release that serves `POST /rpc/checked`. */
export const CHECKED_RPC_MIN = "0.21.46";

const U32_MAX = 0xffff_ffff;

const parseU32 = (digits: string): number | undefined => {
  if (!/^\d+$/.test(digits)) return undefined;
  const value = Number(digits);
  return value <= U32_MAX ? value : undefined;
};

/** Reads `major.minor.patch` from the first digit on, as the hub does with `v0.21` or `0.21.46-beta`. */
export const parseSemverTriple = (raw: string): readonly [number, number, number] | undefined => {
  const start = raw.search(/\d/);
  if (start < 0) return undefined;
  const tail = raw.slice(start);
  const end = tail.search(/[^\d.]/);
  const parts = (end < 0 ? tail : tail.slice(0, end)).split(".").filter((part) => part.length > 0);
  const major = parts[0] === undefined ? undefined : parseU32(parts[0]);
  if (major === undefined) return undefined;
  const minor = parts[1] === undefined ? 0 : (parseU32(parts[1]) ?? 0);
  const patch = parts[2] === undefined ? 0 : (parseU32(parts[2]) ?? 0);
  return [major, minor, patch];
};

const compareTriples = (
  left: readonly [number, number, number],
  right: readonly [number, number, number],
): number => left[0] - right[0] || left[1] - right[1] || left[2] - right[2];

const CHECKED_RPC_MIN_TRIPLE: readonly [number, number, number] = [0, 21, 46];
const V022_MIN_TRIPLE: readonly [number, number, number] = [0, 22, 0];

export const supportsCheckedRpc = (version: string | undefined): boolean => {
  const triple = version === undefined ? undefined : parseSemverTriple(version);
  return triple !== undefined && compareTriples(triple, CHECKED_RPC_MIN_TRIPLE) >= 0;
};

export const CHECKED_RPC_CAPABILITY = "checked-rpc";

/** Capabilities advertised on `/health` when proxying `agent-device >= 0.22.0`. */
export const AGENT_DEVICE_V022_CAPABILITIES = [
  CHECKED_RPC_CAPABILITY,
  "script-artifacts",
  "android-dp-coordinates",
  "session-lease-id",
] as const;

export const agentDeviceHealthCapabilities = (
  version: string | undefined,
): ReadonlyArray<string> => {
  const triple = version === undefined ? undefined : parseSemverTriple(version);
  return triple !== undefined && compareTriples(triple, V022_MIN_TRIPLE) >= 0
    ? [...AGENT_DEVICE_V022_CAPABILITIES]
    : [CHECKED_RPC_CAPABILITY];
};

/** Why an `x-agent-device-rpc-protocol` header is refused, or `undefined` when absent or `3`. */
export const rpcProtocolHeaderProblem = (value: string | undefined): string | undefined => {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === String(RPC_PROTOCOL_VERSION)
    ? undefined
    : `unsupported x-agent-device-rpc-protocol \`${trimmed}\`; hub supports protocol version ${RPC_PROTOCOL_VERSION}`;
};

/** `GET …/agent-device/health`; keys in the hub's (alphabetical) wire order. */
export const AgentDeviceProxyHealth = Schema.Struct({
  capabilities: Schema.Array(Schema.String),
  ok: Schema.Literal(true),
  rpcProtocolVersion: Schema.Literal(RPC_PROTOCOL_VERSION),
  service: Schema.Literal("agent-device-proxy"),
  version: skipNone(Schema.String),
});
export type AgentDeviceProxyHealth = typeof AgentDeviceProxyHealth.Type;

/** `flags` keys that select or widen the target device; the hub replaces them with the lease's pin. */
export const TARGETING_FLAGS = [
  "platform",
  "target",
  "device",
  "udid",
  "serial",
  "iosSimulatorDeviceSet",
  "androidDeviceAllowlist",
] as const;

/** Subcommands that would escape a lease's proxy session or change the shared host. */
export const AD_BLOCKED_SUBCOMMANDS = [
  "connect",
  "disconnect",
  "daemon",
  "proxy",
  "serve",
  "doctor",
  "setup",
  "upgrade",
] as const;

/** Long flags that override session, state dir, device targeting or auth; matched case-insensitively. */
export const AD_BLOCKED_FLAGS = [
  "--daemon-base-url",
  "--daemon-auth-token",
  "--session",
  "--state-dir",
  "--udid",
  "--serial",
  "--device",
  "--ios-simulator-device-set",
  "--platform",
] as const;

/** Short flags with the same effect; matched case-sensitively, with or without an attached value. */
export const AD_BLOCKED_SHORT_FLAGS = ["-s", "-u"] as const;

export const isBlockedAgentDeviceFlag = (arg: string): boolean => {
  const lower = arg.replace(/[A-Z]/g, (char) => char.toLowerCase());
  if (AD_BLOCKED_FLAGS.some((flag) => lower === flag || lower.startsWith(`${flag}=`))) return true;
  return AD_BLOCKED_SHORT_FLAGS.some(
    (flag) =>
      arg === flag ||
      arg.startsWith(`${flag}=`) ||
      (!arg.startsWith("--") && arg.startsWith(flag) && arg.length > flag.length),
  );
};

export const JsonRpcErrorCode = {
  /** Lease lookup or proxy failure; the message carries the reason. */
  server: -32000,
  noMatchingLease: -32001,
  leaseOfAnotherPrincipal: -32003,
  methodNotFound: -32601,
} as const;

/** Unified `/v1/agent-device` JSON-RPC envelopes; keys in the hub's (alphabetical) wire order. */
export const JsonRpcError = Schema.Struct({
  error: Schema.Struct({
    code: Schema.Int,
    message: Schema.String,
  }),
  id: Schema.Json,
  jsonrpc: Schema.Literal("2.0"),
});
export type JsonRpcError = typeof JsonRpcError.Type;

export const JsonRpcSuccess = Schema.Struct({
  id: Schema.Json,
  jsonrpc: Schema.Literal("2.0"),
  result: Schema.Json,
});
export type JsonRpcSuccess = typeof JsonRpcSuccess.Type;
