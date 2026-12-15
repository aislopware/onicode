import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  AD_BLOCKED_SUBCOMMANDS,
  AGENT_DEVICE_V022_CAPABILITIES,
  agentDeviceHealthCapabilities,
  AgentDeviceProxyHealth,
  CHECKED_RPC_CAPABILITY,
  CHECKED_RPC_MIN,
  isBlockedAgentDeviceFlag,
  JsonRpcError,
  JsonRpcErrorCode,
  parseSemverTriple,
  RPC_PROTOCOL_VERSION,
  rpcProtocolHeaderProblem,
  supportsCheckedRpc,
  TARGETING_FLAGS,
} from "../src/agentDevice.ts";

const encodeProxyHealth = Schema.encodeSync(AgentDeviceProxyHealth);
const encodeJsonRpcError = Schema.encodeSync(JsonRpcError);

describe("agent-device versions", () => {
  it("reads a semver triple the way the hub does", () => {
    expect(parseSemverTriple(CHECKED_RPC_MIN)).toStrictEqual([0, 21, 46]);
    expect(parseSemverTriple("v0.21")).toStrictEqual([0, 21, 0]);
    expect(parseSemverTriple("agent-device 1.2.3-beta.4")).toStrictEqual([1, 2, 3]);
    expect(parseSemverTriple("1..2")).toStrictEqual([1, 2, 0]);
    expect(parseSemverTriple("1.99999999999.2")).toStrictEqual([1, 0, 2]);
    expect(parseSemverTriple("99999999999.1")).toBeUndefined();
    expect(parseSemverTriple("unknown")).toBeUndefined();
  });

  it("gates checked RPC at 0.21.46", () => {
    expect(supportsCheckedRpc("0.21.46")).toBe(true);
    expect(supportsCheckedRpc("0.21.45")).toBe(false);
    expect(supportsCheckedRpc("0.22")).toBe(true);
    expect(supportsCheckedRpc("v1.0.0")).toBe(true);
    expect(supportsCheckedRpc("dev")).toBe(false);
    expect(supportsCheckedRpc(undefined)).toBe(false);
  });

  it("advertises v0.22 proxy health capabilities starting at 0.22.0", () => {
    expect(agentDeviceHealthCapabilities(undefined)).toStrictEqual([CHECKED_RPC_CAPABILITY]);
    expect(agentDeviceHealthCapabilities("0.21.47")).toStrictEqual([CHECKED_RPC_CAPABILITY]);
    expect(agentDeviceHealthCapabilities("0.22.0")).toStrictEqual([
      ...AGENT_DEVICE_V022_CAPABILITIES,
    ]);
    expect(agentDeviceHealthCapabilities("agent-device 0.22.4")).toStrictEqual([
      ...AGENT_DEVICE_V022_CAPABILITIES,
    ]);
  });

  it("accepts only RPC protocol 3 when the header is sent", () => {
    expect(rpcProtocolHeaderProblem(undefined)).toBeUndefined();
    expect(rpcProtocolHeaderProblem(` ${RPC_PROTOCOL_VERSION} `)).toBeUndefined();
    expect(rpcProtocolHeaderProblem("2")).toBe(
      "unsupported x-agent-device-rpc-protocol `2`; hub supports protocol version 3",
    );
  });
});

describe("agent-device policy", () => {
  it("lists the flags a lease pin replaces", () => {
    expect(TARGETING_FLAGS).toStrictEqual([
      "platform",
      "target",
      "device",
      "udid",
      "serial",
      "iosSimulatorDeviceSet",
      "androidDeviceAllowlist",
    ]);
    expect(AD_BLOCKED_SUBCOMMANDS).toContain("daemon");
    expect(AD_BLOCKED_SUBCOMMANDS).not.toContain("snapshot");
  });

  it("blocks targeting and auth flags in every spelling the CLI accepts", () => {
    for (const arg of [
      "--udid",
      "--UDID=abc",
      "--platform=ios",
      "--state-dir",
      "--daemon-auth-token=t",
      "-s",
      "-s=SERIAL",
      "-sSERIAL",
      "-u",
    ]) {
      expect(isBlockedAgentDeviceFlag(arg), arg).toBe(true);
    }
    for (const arg of ["--udids", "--session-name", "-S", "snapshot", "--json", "--"]) {
      expect(isBlockedAgentDeviceFlag(arg), arg).toBe(false);
    }
  });
});

describe("agent-device wire bodies", () => {
  it("encodes the proxy health body in the hub's key order", () => {
    const health = {
      ok: true,
      service: "agent-device-proxy",
      rpcProtocolVersion: RPC_PROTOCOL_VERSION,
      capabilities: [CHECKED_RPC_CAPABILITY],
    } as const;
    expect(JSON.stringify(encodeProxyHealth(health))).toBe(
      '{"capabilities":["checked-rpc"],"ok":true,"rpcProtocolVersion":3,"service":"agent-device-proxy"}',
    );
    expect(JSON.stringify(encodeProxyHealth({ ...health, version: "0.3.0" }))).toBe(
      '{"capabilities":["checked-rpc"],"ok":true,"rpcProtocolVersion":3,"service":"agent-device-proxy","version":"0.3.0"}',
    );
  });

  it("encodes JSON-RPC errors in the hub's key order", () => {
    const body = encodeJsonRpcError({
      jsonrpc: "2.0",
      id: 1,
      error: { message: "no matching active lease", code: JsonRpcErrorCode.noMatchingLease },
    });
    expect(JSON.stringify(body)).toBe(
      '{"error":{"code":-32001,"message":"no matching active lease"},"id":1,"jsonrpc":"2.0"}',
    );
  });
});
