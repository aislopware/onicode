import { expect, it } from "@effect/vitest";

import serverPackage from "../../package.json" with { type: "json" };
import { AGENT_DEVICE_VERSION } from "./DeviceToolchain.ts";

it("types code mode against the agent-device version the toolchain installs", () => {
  expect(serverPackage.devDependencies["agent-device"]).toBe(AGENT_DEVICE_VERSION);
});
