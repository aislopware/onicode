import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import type { DeviceInfo } from "@onicode/devicefarm-contracts/domain";
import { isPng } from "@onicode/devicefarm-contracts/serveSim";

import type { IosConfig } from "../AgentConfig.ts";
import * as CommandRunner from "../CommandRunner.ts";
import {
  type Driver,
  driverError,
  failureText,
  type PrepareRequest,
  type ReleaseRequest,
} from "./Driver.ts";
import {
  classifyIosModel,
  type CoreDevice,
  diffAdded,
  isPngOrJpeg,
  isSupportedImage,
  matchesAny,
  parseDevicectlAppsJson,
  parseDevicectlDevicesJson,
  sortById,
  STREAMING_CAPABILITIES,
} from "./parsers.ts";

const XCRUN = "/usr/bin/xcrun";
/** Scans of both iOS drivers within this window share one `devicectl` call. */
const SHARE_MS = 5_000;
/** A failed `devicectl` call falls back to the last good answer this long. */
const STALE_MS = 120_000;

/** `devicectl list devices`, shared by the physical and vphone drivers. */
export interface CoreDeviceSource {
  readonly list: Effect.Effect<ReadonlyArray<CoreDevice>>;
}

/** Runs `spec`, which writes JSON to the `--json-output` path, and returns that file or stdout. */
const runJsonOutput = Effect.fnUntraced(
  function* (args: (jsonPath: string) => ReadonlyArray<string>, timeoutSeconds: number) {
    const runner = yield* CommandRunner.CommandRunner;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "farm-devicectl-" });
    const jsonPath = path.join(dir, "out.json");
    const out = yield* runner.run({
      program: XCRUN,
      args: args(jsonPath),
      timeout: Duration.seconds(timeoutSeconds),
    });
    if (!CommandRunner.succeeded(out)) return undefined;
    const written = yield* fs
      .readFile(jsonPath)
      .pipe(Effect.orElseSucceed(() => new Uint8Array(0)));
    if (written.length > 0) return written;
    return out.stdout.length > 0 ? out.stdout : undefined;
  },
  Effect.scoped,
  Effect.orElseSucceed(() => undefined),
);

export const makeCoreDeviceSource = Effect.fn("IosPhysical.makeCoreDeviceSource")(function* () {
  const services = yield* Effect.context<
    CommandRunner.CommandRunner | FileSystem.FileSystem | Path.Path
  >();
  let last: { readonly at: number; readonly devices: ReadonlyArray<CoreDevice> } | undefined;

  const list = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (last !== undefined && now - last.at < SHARE_MS) return last.devices;
    const raw = yield* runJsonOutput(
      (jsonPath) => ["devicectl", "list", "devices", "--quiet", "--json-output", jsonPath],
      20,
    );
    const parsed = raw === undefined ? undefined : parseDevicectlDevicesJson(raw);
    if (parsed !== undefined) {
      last = { at: now, devices: parsed };
      return parsed;
    }
    return last !== undefined && now - last.at < STALE_MS ? last.devices : [];
  }).pipe(Effect.provideContext(services), Effect.withSpan("IosPhysical.listCoreDevices"));

  return { list } satisfies CoreDeviceSource;
});

/** PNG as-is; JPEG or TIFF through `sips`. */
export const convertToPng = Effect.fn("IosPhysical.convertToPng")(function* (raw: Uint8Array) {
  if (isPng(raw)) return raw;
  const runner = yield* CommandRunner.CommandRunner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs
    .makeTempDirectoryScoped({ prefix: "farm-ios-conv-" })
    .pipe(Effect.mapError((error) => `create temp dir for PNG conversion: ${error.message}`));
  const input = path.join(dir, "in.img");
  const output = path.join(dir, "out.png");
  yield* fs
    .writeFile(input, raw)
    .pipe(Effect.mapError((error) => `write temp image for PNG conversion: ${error.message}`));
  const out = yield* runner
    .run({
      program: "/usr/bin/sips",
      args: ["-s", "format", "png", input, "--out", output],
      timeout: Duration.seconds(15),
    })
    .pipe(Effect.mapError((error) => `convert iOS screenshot to PNG via sips: ${error.message}`));
  if (!CommandRunner.succeeded(out)) {
    return yield* Effect.fail(
      `sips PNG conversion failed: ${CommandRunner.stderrText(out).trim()}`,
    );
  }
  const written = yield* fs.readFile(output).pipe(Effect.orElseSucceed(() => new Uint8Array(0)));
  if (isPng(written)) return written;
  if (isPng(out.stdout)) return out.stdout;
  return yield* Effect.fail("sips PNG conversion produced no valid PNG bytes");
}, Effect.scoped);

/** Physical iPhones and iPads on USB or the network, through CoreDevice. */
export const make = Effect.fn("IosPhysical.make")(function* (
  config: IosConfig,
  source: CoreDeviceSource,
) {
  const runner = yield* CommandRunner.CommandRunner;
  const services = yield* Effect.context<
    CommandRunner.CommandRunner | FileSystem.FileSystem | Path.Path
  >();
  const snapshots = new Map<string, ReadonlyArray<string>>();

  const fail = (operation: string, device: DeviceInfo, detail: string) =>
    driverError("ios-physical", operation, device, detail);

  const installedApps = (udid: string) =>
    runJsonOutput(
      (jsonPath) => [
        "devicectl",
        "device",
        "info",
        "apps",
        "--device",
        udid,
        "--quiet",
        "--json-output",
        jsonPath,
      ],
      30,
    ).pipe(
      Effect.map((raw) => (raw === undefined ? undefined : parseDevicectlAppsJson(raw))),
      Effect.provideContext(services),
    );

  const scan = Effect.gen(function* () {
    const devices: Array<DeviceInfo> = [];
    for (const core of yield* source.list) {
      if (core.reality !== "physical" || matchesAny(config.exclude, core.udid, core.name)) continue;
      const [state, detail]: readonly [DeviceInfo["state"], string | undefined] = !core.paired
        ? ["unavailable", "not paired (trust this Mac on the phone)"]
        : core.transport === undefined
          ? ["unavailable", "not connected"]
          : core.boot !== undefined && core.boot !== "booted"
            ? ["unavailable", core.boot]
            : ["ready", undefined];
      const props: Record<string, string> = {
        product: core.product,
        developer_mode: core.developerMode,
      };
      if (core.transport !== undefined) props.transport = core.transport;
      const model = core.marketing === "" ? core.product : core.marketing;
      devices.push({
        id: `ios-${core.udid}`,
        platform: "ios",
        kind: "real",
        driver: "ios-physical",
        serial: core.udid,
        model,
        name: core.name,
        os_version: core.os,
        class: classifyIosModel(model),
        state,
        ...(detail === undefined ? {} : { detail }),
        tags: [],
        capabilities: STREAMING_CAPABILITIES,
        props,
      });
    }
    return { devices: sortById(devices), catalog: [] };
  }).pipe(Effect.withSpan("IosPhysical.scan"));

  const prepare = Effect.fn("IosPhysical.prepare")(function* (
    device: DeviceInfo,
    _request: PrepareRequest,
  ) {
    if (device.state !== "ready") {
      return yield* fail("prepare", device, `${device.name} is not ready: ${device.detail ?? "?"}`);
    }
    if (config.clean_apps_on_release) {
      const before = yield* installedApps(device.serial);
      if (before !== undefined) snapshots.set(device.serial, before);
    }
  });

  const release = Effect.fn("IosPhysical.release")(function* (
    device: DeviceInfo,
    _request: ReleaseRequest,
  ) {
    const before = snapshots.get(device.serial);
    snapshots.delete(device.serial);
    if (!config.clean_apps_on_release || before === undefined) return;
    const after = yield* installedApps(device.serial);
    if (after === undefined) return;
    for (const bundleId of diffAdded(before, after)) {
      yield* Effect.ignore(
        runner.run({
          program: XCRUN,
          args: ["devicectl", "device", "uninstall", "app", "--device", device.serial, bundleId],
          timeout: Duration.seconds(60),
        }),
      );
    }
  });

  const captureRaw = Effect.fn("IosPhysical.capture")(
    function* (device: DeviceInfo) {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs
        .makeTempDirectoryScoped({ prefix: "farm-ios-shot-" })
        .pipe(Effect.mapError((error) => fail("screenshot", device, error.message)));
      const shot = path.join(dir, "shot.png");
      const readShot = (stdout: Uint8Array) =>
        fs.readFile(shot).pipe(
          Effect.orElseSucceed(() => new Uint8Array(0)),
          Effect.map((bytes) =>
            isSupportedImage(bytes) ? bytes : isSupportedImage(stdout) ? stdout : undefined,
          ),
        );

      const primary = yield* Effect.result(
        runner.run({
          program: XCRUN,
          args: [
            "devicectl",
            "device",
            "capture",
            "screenshot",
            "--device",
            device.serial,
            "--destination",
            shot,
          ],
          timeout: Duration.seconds(25),
        }),
      );
      let devicectlError: string;
      if (primary._tag === "Success" && CommandRunner.succeeded(primary.success)) {
        const bytes = yield* readShot(primary.success.stdout);
        if (bytes !== undefined) return bytes;
        devicectlError = "devicectl succeeded but produced no valid PNG/JPEG screenshot";
      } else {
        devicectlError =
          primary._tag === "Success" ? failureText(primary.success) : primary.failure.message;
      }
      yield* Effect.ignore(fs.remove(shot, { force: true }));

      const fallback = yield* Effect.result(
        runner.run({
          program: "idevicescreenshot",
          args: ["-u", device.serial, shot],
          timeout: Duration.seconds(15),
        }),
      );
      if (fallback._tag === "Success" && CommandRunner.succeeded(fallback.success)) {
        const bytes = yield* readShot(fallback.success.stdout);
        if (bytes !== undefined) return bytes;
        return yield* fail(
          "screenshot",
          device,
          `real iOS screenshot failed (devicectl: ${devicectlError}; idevicescreenshot produced no valid image)`,
        );
      }
      const fallbackError =
        fallback._tag === "Success"
          ? CommandRunner.stderrText(fallback.success).trim()
          : fallback.failure.message;
      return yield* fail(
        "screenshot",
        device,
        `real iOS screenshot failed (devicectl: ${devicectlError}; idevicescreenshot: ${fallbackError})`,
      );
    },
    Effect.scoped,
    Effect.provideContext(services),
  );

  const screenshot = Effect.fn("IosPhysical.screenshot")(function* (device: DeviceInfo) {
    const raw = yield* captureRaw(device);
    return yield* convertToPng(raw).pipe(
      Effect.provideContext(services),
      Effect.mapError((detail) => fail("screenshot", device, detail)),
    );
  });

  const liveFrame = Effect.fn("IosPhysical.liveFrame")(function* (device: DeviceInfo) {
    const raw = yield* captureRaw(device);
    if (isPngOrJpeg(raw)) return raw;
    return yield* convertToPng(raw).pipe(
      Effect.provideContext(services),
      Effect.mapError((detail) => fail("screenshot", device, detail)),
    );
  });

  const logs = (device: DeviceInfo) =>
    Effect.succeed(
      `Direct host log capture is not available for physical iOS device ${device.name} (${device.serial}); use \`agent-device\` or \`xcrun devicectl\` on the host.\n`,
    );

  return {
    kinds: ["ios-physical"],
    scan,
    prepare,
    release,
    screenshot,
    liveFrame,
    logs,
  } satisfies Driver;
});
