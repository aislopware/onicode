import * as NodeURL from "node:url";

import type * as AgentDevice from "agent-device";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../config.ts";
import { AGENT_DEVICE_VERSION, ensureAgentDevice } from "../../device/DeviceToolchain.ts";
import * as ProcessRunner from "../../processRunner.ts";

/** The agent-device SDK, imported from the installed tool so it matches the daemon it attaches to. */
export type AgentDeviceModule = typeof AgentDevice;

/** Derived from the exported functions since agent-device 0.22+ trims internal helper type exports. */
export type AgentDeviceNormalizedError = ReturnType<AgentDeviceModule["normalizeAgentDeviceError"]>;
export type AgentDeviceDaemonTransport = NonNullable<
  NonNullable<Parameters<AgentDeviceModule["createAgentDeviceClient"]>[1]>["transport"]
>;

export class AgentDeviceSdkError extends Schema.TaggedError<AgentDeviceSdkError>()(
  "AgentDeviceSdkError",
  { step: Schema.Literals(["install", "import"]), cause: Schema.Defect() },
) {
  override get message(): string {
    return this.step === "install"
      ? "Installing agent-device failed."
      : "Loading the agent-device SDK failed.";
  }
}

export class AgentDeviceSdk extends Context.Service<
  AgentDeviceSdk,
  { readonly load: Effect.Effect<AgentDeviceModule, AgentDeviceSdkError> }
>()("onicode/codeMode/ui/AgentDeviceSdk") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const services = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ProcessRunner.ProcessRunner
  >();
  const loaded = yield* Ref.make<ReadonlyMap<string, AgentDeviceModule>>(new Map());

  const load = Effect.fn("AgentDeviceSdk.load")(function* () {
    const cached = (yield* Ref.get(loaded)).get(AGENT_DEVICE_VERSION);
    if (cached) return cached;
    const tool = yield* ensureAgentDevice(config.baseDir).pipe(
      Effect.provide(services),
      Effect.mapError((cause) => new AgentDeviceSdkError({ step: "install", cause })),
    );
    const entry = tool.sdkEntryPath;
    if (entry === undefined)
      return yield* new AgentDeviceSdkError({ step: "import", cause: "no SDK entry" });
    // The SEA bootstrap's resolve hook passes file URLs outside its assets on to Node (bin.ts).
    const sdk = yield* Effect.tryPromise({
      try: (): Promise<AgentDeviceModule> => import(NodeURL.pathToFileURL(entry).href),
      catch: (cause) => new AgentDeviceSdkError({ step: "import", cause }),
    });
    yield* Ref.update(loaded, (current) => new Map(current).set(AGENT_DEVICE_VERSION, sdk));
    return sdk;
  });

  return AgentDeviceSdk.of({ load: load() });
});

export const layer = Layer.effect(AgentDeviceSdk, make);
