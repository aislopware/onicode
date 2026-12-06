import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../../config.ts";
import { AGENT_DEVICE_VERSION } from "../../device/DeviceToolchain.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as AgentDeviceSdk from "./AgentDeviceSdk.ts";

it.effect("imports the SDK from the installed tool once per version", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agent-device-sdk-" });
    const installDir = path.join(baseDir, "tools", "agent-device", AGENT_DEVICE_VERSION);
    const packageDir = path.join(installDir, "node_modules", "agent-device");
    yield* fs.makeDirectory(path.join(packageDir, "bin"), { recursive: true });
    yield* fs.makeDirectory(path.join(packageDir, "dist", "src"), { recursive: true });
    yield* fs.writeFileString(path.join(packageDir, "bin", "agent-device.mjs"), "");
    yield* fs.writeFileString(
      path.join(packageDir, "dist", "src", "index.js"),
      "export const formatPinnedRef = (ref, generation) => `installed:${ref}@${generation}`;\n",
    );
    const sentinel = path.join(installDir, ".install-complete");
    yield* fs.writeFileString(sentinel, AGENT_DEVICE_VERSION);
    const installs: Array<ProcessRunner.ProcessRunInput> = [];

    yield* Effect.gen(function* () {
      const sdk = yield* AgentDeviceSdk.AgentDeviceSdk;
      const first = yield* sdk.load;
      expect(first.formatPinnedRef("e1", 3)).toBe("installed:e1@3");
      // A second load that reached the toolchain would reinstall and fail.
      yield* fs.remove(sentinel);
      expect(yield* sdk.load).toBe(first);
      expect(installs).toEqual([]);
    }).pipe(
      Effect.provide(
        AgentDeviceSdk.layer.pipe(
          Layer.provide(ServerConfig.layerTest(baseDir, baseDir)),
          Layer.provide(
            Layer.succeed(ProcessRunner.ProcessRunner, {
              run: (input) =>
                Effect.sync(() => installs.push(input)).pipe(Effect.andThen(Effect.die("npm"))),
            }),
          ),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
