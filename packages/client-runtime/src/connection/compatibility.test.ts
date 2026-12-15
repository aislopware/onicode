import {
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
  type ExecutionEnvironmentDescriptor,
} from "@onicode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  appendOrchestrationProtocol,
  environmentCompatibilityError,
  orchestrationProtocolCompatibilityError,
} from "./compatibility.ts";

const descriptor = (orchestrationProtocolVersion?: number): ExecutionEnvironmentDescriptor => ({
  environmentId: EnvironmentId.make("environment-remote"),
  label: "Build Mac",
  platform: { os: "darwin", arch: "arm64" },
  serverVersion: "9.0.0",
  ...(orchestrationProtocolVersion === undefined ? {} : { orchestrationProtocolVersion }),
  capabilities: {},
});

describe("orchestration protocol compatibility", () => {
  it("accepts the current protocol and announces it without disturbing socket credentials", () => {
    expect(
      orchestrationProtocolCompatibilityError(descriptor(ORCHESTRATION_PROTOCOL_VERSION)),
    ).toBeNull();

    const socketUrl = new URL(appendOrchestrationProtocol("wss://host.test/ws?wsTicket=secret"));
    expect(socketUrl.searchParams.get("orchestrationProtocol")).toBe(
      String(ORCHESTRATION_PROTOCOL_VERSION),
    );
    expect(socketUrl.searchParams.get("clientCapabilities")).toBeNull();
    expect(socketUrl.searchParams.get("wsTicket")).toBe("secret");
  });

  it("blocks a different protocol before connecting", () => {
    const error = orchestrationProtocolCompatibilityError(
      descriptor(ORCHESTRATION_PROTOCOL_VERSION + 1),
    );
    expect(error).toMatchObject({ reason: "unsupported" });
    expect(error?.message).toContain("This client is not supported");
    expect(error).not.toHaveProperty("serverUpdateRequired");
  });

  it("offers a remote update only for an older host that can update itself", () => {
    const older = descriptor(ORCHESTRATION_PROTOCOL_VERSION - 1);
    const withCapabilities = (capabilities: ExecutionEnvironmentDescriptor["capabilities"]) =>
      orchestrationProtocolCompatibilityError({ ...older, capabilities });

    expect(withCapabilities({ serverSelfUpdate: "boot-service" })).toMatchObject({
      serverUpdateRequired: true,
    });
    expect(withCapabilities({})).not.toHaveProperty("serverUpdateRequired");
    expect(withCapabilities({ serverSelfUpdate: "desktop-managed" })).not.toHaveProperty(
      "serverUpdateRequired",
    );
    expect(
      withCapabilities({
        serverSelfUpdate: "desktop-managed",
        desktopAppUpdate: true,
      }),
    ).toMatchObject({ serverUpdateRequired: true });
  });

  it("enforces strict bidirectional version parity and minClientVersion", () => {
    const server = {
      ...descriptor(ORCHESTRATION_PROTOCOL_VERSION),
      serverVersion: "0.40.0",
      minClientVersion: "0.40.0",
      capabilities: { serverSelfUpdate: "boot-service" as const },
    };

    expect(environmentCompatibilityError(server, "0.40.0")).toBeNull();

    const clientOlder = environmentCompatibilityError(server, "0.39.0");
    expect(clientOlder).toMatchObject({
      reason: "unsupported",
      hop: "device",
      versionMismatch: {
        reason: "client_outdated",
        outdatedSide: "client",
        action: "update_client",
        serverVersion: "0.40.0",
        clientVersion: "0.39.0",
      },
    });
    expect(clientOlder).not.toHaveProperty("serverUpdateRequired");

    const serverOlder = environmentCompatibilityError(server, "0.41.0");
    expect(serverOlder).toMatchObject({
      reason: "unsupported",
      hop: "server",
      serverUpdateRequired: true,
      versionMismatch: {
        reason: "server_outdated",
        outdatedSide: "server",
        action: "update_server",
        serverVersion: "0.40.0",
        clientVersion: "0.41.0",
      },
    });

    const forcedFloor = environmentCompatibilityError(
      { ...server, minClientVersion: "0.42.0" },
      "0.40.0",
    );
    expect(forcedFloor).toMatchObject({
      reason: "unsupported",
      versionMismatch: {
        reason: "client_below_min_version",
        outdatedSide: "both",
        minClientVersion: "0.42.0",
      },
    });

    const updateOnlyUrl = new URL(
      appendOrchestrationProtocol("wss://host.test/ws?wsTicket=secret", {
        clientVersion: "0.41.0",
        updateOnly: true,
      }),
    );
    expect(updateOnlyUrl.searchParams.get("clientVersion")).toBe("0.41.0");
    expect(updateOnlyUrl.searchParams.get("updateOnly")).toBe("1");
  });
});
