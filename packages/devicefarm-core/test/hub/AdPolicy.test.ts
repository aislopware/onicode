import { TARGETING_FLAGS } from "@onicode/devicefarm-contracts/agentDevice";
import { describe, expect, it } from "@effect/vitest";
import * as fc from "fast-check";

import { type Pin, pinRpc } from "../../src/hub/AdPolicy.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

const runPin = (body: unknown, pin: Pin) => {
  const result = pinRpc(enc.encode(JSON.stringify(body)), pin);
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.error);
  return JSON.parse(dec.decode(result.bytes)) as Record<string, unknown>;
};

describe("AdPolicy.pinRpc", () => {
  it("reinjects isolated iOS simulator device set and strips hostile values across batch steps", () => {
    const pin: Pin = {
      platform: "ios",
      udidOrSerial: "11111111-1111-4111-8111-111111111111",
      name: "iPhone 16",
      iosSimulatorDeviceSet: "/var/lib/farm/ios/devices",
    };
    const body = {
      jsonrpc: "2.0",
      id: 1,
      method: "agent_device.command",
      params: {
        command: "batch",
        flags: {
          platform: "macos",
          target: "desktop",
          iosSimulatorDeviceSet: "/evil/path",
          udid: "OTHER",
          androidDeviceAllowlist: "ALL",
          extra: "keep-me",
        },
        steps: [
          {
            command: "tap",
            flags: {
              platform: "android",
              serial: "EVIL-SER",
              iosSimulatorDeviceSet: "/other/evil",
            },
          },
        ],
      },
    };

    const out = runPin(body, pin) as {
      params: { flags: Record<string, unknown>; steps: Array<{ flags: Record<string, unknown> }> };
    };
    expect(out.params.flags).toEqual({
      extra: "keep-me",
      platform: "ios",
      target: "mobile",
      udid: "11111111-1111-4111-8111-111111111111",
      iosSimulatorDeviceSet: "/var/lib/farm/ios/devices",
    });
    expect(out.params.steps[0]?.flags).toEqual({
      platform: "ios",
      target: "mobile",
      udid: "11111111-1111-4111-8111-111111111111",
      iosSimulatorDeviceSet: "/var/lib/farm/ios/devices",
    });

    const defaultSetOut = runPin(body, { ...pin, iosSimulatorDeviceSet: undefined }) as {
      params: { flags: Record<string, unknown>; steps: Array<{ flags: Record<string, unknown> }> };
    };
    expect(defaultSetOut.params.flags.iosSimulatorDeviceSet).toBeUndefined();
    expect(defaultSetOut.params.steps[0]?.flags.iosSimulatorDeviceSet).toBeUndefined();
  });

  it("pins vphone without UDID by device name", () => {
    const pin: Pin = {
      platform: "ios",
      udidOrSerial: undefined,
      name: "vm-ios-01",
      iosSimulatorDeviceSet: undefined,
    };
    const out = runPin(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "agent-device.command",
        params: { command: "snapshot", flags: { udid: "HOSTILE", device: "other" } },
      },
      pin,
    ) as { params: { flags: Record<string, unknown> } };
    expect(out.params.flags).toEqual({
      platform: "ios",
      target: "mobile",
      device: "vm-ios-01",
    });
  });

  it("pins Android devices by serial and androidDeviceAllowlist", () => {
    const pin: Pin = {
      platform: "android",
      udidOrSerial: "emulator-5554",
      name: "pixel-9",
      iosSimulatorDeviceSet: "/ignored-for-android",
    };
    const out = runPin(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "agent_device.command",
        params: { command: "open" },
      },
      pin,
    ) as { params: { flags: Record<string, unknown> } };
    expect(out.params.flags).toEqual({
      platform: "android",
      target: "mobile",
      serial: "emulator-5554",
      androidDeviceAllowlist: "emulator-5554",
    });
  });

  it("refuses disallowed methods and malformed payloads", () => {
    const pin: Pin = {
      platform: "android",
      udidOrSerial: "SER-1",
      name: "pixel",
      iosSimulatorDeviceSet: undefined,
    };
    expect(pinRpc(enc.encode("not-json"), pin).ok).toBe(false);
    expect(pinRpc(enc.encode("[]"), pin)).toEqual({
      ok: false,
      error: "JSON-RPC body must be an object",
    });
    expect(pinRpc(enc.encode(JSON.stringify({ jsonrpc: "2.0" })), pin)).toEqual({
      ok: false,
      error: "JSON-RPC body has no method",
    });
    expect(
      pinRpc(
        enc.encode(JSON.stringify({ method: "agent_device.lease.allocate", params: {} })),
        pin,
      ),
    ).toEqual({
      ok: false,
      error: "method agent_device.lease.allocate is not allowed through a farm lease",
    });
    expect(
      pinRpc(enc.encode(JSON.stringify({ method: "agent_device.command", params: "bad" })), pin),
    ).toEqual({
      ok: false,
      error: "params must be an object",
    });
  });

  it("always strips hostile targeting keys and pins every flags object", () => {
    const pin: Pin = {
      platform: "android",
      udidOrSerial: "SER-PINNED",
      name: "pixel-pinned",
      iosSimulatorDeviceSet: undefined,
    };
    fc.assert(
      fc.property(
        fc.dictionary(fc.constantFrom(...TARGETING_FLAGS, "session", "timeout"), fc.string()),
        fc.array(fc.dictionary(fc.constantFrom(...TARGETING_FLAGS, "x"), fc.string()), {
          maxLength: 5,
        }),
        (topFlags, stepFlags) => {
          const out = runPin(
            {
              jsonrpc: "2.0",
              id: 1,
              method: "agent_device.command",
              params: {
                command: "batch",
                flags: topFlags,
                steps: stepFlags.map((flags) => ({ command: "tap", flags })),
              },
            },
            pin,
          ) as {
            params: {
              flags: Record<string, unknown>;
              steps: Array<{ flags: Record<string, unknown> }>;
            };
          };
          for (const flags of [out.params.flags, ...out.params.steps.map((s) => s.flags)]) {
            expect(flags.platform).toBe("android");
            expect(flags.target).toBe("mobile");
            expect(flags.serial).toBe("SER-PINNED");
            expect(flags.androidDeviceAllowlist).toBe("SER-PINNED");
            expect(flags.udid).toBeUndefined();
            expect(flags.device).toBeUndefined();
            expect(flags.iosSimulatorDeviceSet).toBeUndefined();
          }
        },
      ),
    );
  });
});
