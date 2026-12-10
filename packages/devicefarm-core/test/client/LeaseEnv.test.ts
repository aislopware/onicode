import type { DeviceView, LeaseView } from "@onicode/devicefarm-contracts/views";
import { describe, expect, it } from "@effect/vitest";

import { formatShellExports, leaseEnvMap, shellQuote } from "../../src/client/LeaseEnv.ts";

const makeLease = (overrides?: Partial<LeaseView>): LeaseView => ({
  id: "lease-1",
  device_id: "ios-sim-1",
  platform: "ios",
  device_name: "iPhone 16 Pro",
  principal: "alice",
  purpose: "test",
  created_at: 100,
  expires_at: 1900,
  ended_at: null,
  end_reason: null,
  sticky_hit: false,
  access: {
    adb: null,
    agent_device_url: "https://farm.example.ts.net/v1/leases/lease-1/agent-device",
    agent_device_token: "ad-tok-1",
    device_selector: "11111111-2222-3333-4444-555555555555",
  },
  ...overrides,
});

const makeDevice = (overrides?: Partial<DeviceView>): DeviceView => ({
  id: "ios-sim-1",
  platform: "ios",
  kind: "virtual",
  driver: "ios-simulator",
  serial: "11111111-2222-3333-4444-555555555555",
  model: "iPhone 16 Pro",
  name: "iPhone 16 Pro",
  os_version: "18.5",
  class: "phone",
  state: "ready",
  tags: [],
  capabilities: {
    adb: false,
    agent_device: true,
    stream: false,
    mjpeg: false,
    screenshot: true,
  },
  props: {
    simctl_device_set: "/Users/me/.farm/ios/devices",
  },
  agent: "local",
  online: true,
  disabled: false,
  adb_port: null,
  leased_by: "alice",
  lease_id: "lease-1",
  lease_expires_at: 1900,
  lease_created_at: 100,
  lease_purpose: "test",
  ...overrides,
});

describe("LeaseEnv", () => {
  it("exports iOS simulator env and includes SIMCTL_DEVICE_SET only for loopback hubs", () => {
    const lease = makeLease();
    const device = makeDevice();

    const localEnv = leaseEnvMap(lease, device, "http://127.0.0.1:57380/");
    expect(localEnv).toStrictEqual({
      AGENT_DEVICE_DAEMON_AUTH_TOKEN: "ad-tok-1",
      AGENT_DEVICE_DAEMON_BASE_URL: "https://farm.example.ts.net/v1/leases/lease-1/agent-device",
      E2E_IOS_DEVICE: "11111111-2222-3333-4444-555555555555",
      FARM_DEVICE: "ios-sim-1",
      FARM_HUB: "http://127.0.0.1:57380",
      FARM_LEASE: "lease-1",
      IOS_SIMULATOR_UDID: "11111111-2222-3333-4444-555555555555",
      SIMCTL_DEVICE_SET: "/Users/me/.farm/ios/devices",
    });

    const remoteEnv = leaseEnvMap(lease, device, "https://farm.example.ts.net");
    expect(remoteEnv.SIMCTL_DEVICE_SET).toBeUndefined();
    expect(remoteEnv.FARM_HUB).toBe("https://farm.example.ts.net");
    expect(remoteEnv).not.toHaveProperty("FARM_TOKEN");
  });

  it("exports ANDROID_ADB_SERVER_PORT only for direct loopback Android leases, never bridged targets", () => {
    const dev = makeDevice({
      id: "android-emu-1",
      platform: "android",
      driver: "android-emulator",
      serial: "emulator-5554",
      props: { adb_server_port: "5038" },
    });

    const directLocal = leaseEnvMap(
      makeLease({
        device_id: "android-emu-1",
        platform: "android",
        access: {
          adb: "emulator-5554",
          agent_device_url: null,
          agent_device_token: null,
          device_selector: "emulator-5554",
        },
      }),
      dev,
      "http://127.0.0.1:57380",
    );
    expect(directLocal.ANDROID_SERIAL).toBe("emulator-5554");
    expect(directLocal.ANDROID_ADB_SERVER_PORT).toBe("5038");

    const bridgedLocal = leaseEnvMap(
      makeLease({
        device_id: "android-emu-1",
        platform: "android",
        access: {
          adb: "127.0.0.1:15001",
          agent_device_url: null,
          agent_device_token: null,
          device_selector: "emulator-5554",
        },
      }),
      dev,
      "http://127.0.0.1:57380",
    );
    expect(bridgedLocal.ANDROID_SERIAL).toBe("127.0.0.1:15001");
    expect(bridgedLocal.ANDROID_ADB_SERVER_PORT).toBeUndefined();

    const remoteDirect = leaseEnvMap(
      makeLease({
        device_id: "android-emu-1",
        platform: "android",
        access: {
          adb: "100.64.0.9:15001",
          agent_device_url: null,
          agent_device_token: null,
          device_selector: "emulator-5554",
        },
      }),
      dev,
      "https://farm.example.ts.net",
    );
    expect(remoteDirect.ANDROID_ADB_SERVER_PORT).toBeUndefined();
  });

  it("quotes single quotes safely and emits sorted shell exports", () => {
    expect(shellQuote("it's a $test")).toBe("'it'\\''s a $test'");
    const out = formatShellExports({
      Z_VAR: "last",
      A_VAR: "a'b",
    });
    expect(out).toBe("export A_VAR='a'\\''b'\nexport Z_VAR='last'");
  });
});
