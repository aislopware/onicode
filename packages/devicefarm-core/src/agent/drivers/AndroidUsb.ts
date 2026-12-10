import * as HostProcess from "@onicode/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import type { DeviceInfo } from "@onicode/devicefarm-contracts/domain";

import * as AdbHostClient from "../../adb/AdbHostClient.ts";
import type { AndroidConfig } from "../AgentConfig.ts";
import * as CommandRunner from "../CommandRunner.ts";
import { clampLogLines, type Driver, type DriverError, driverError, EMPTY_SCAN } from "./Driver.ts";
import {
  ANDROID_CAPABILITIES,
  diffAdded,
  filterAndCapLogs,
  matchesAny,
  parseAdbDevicesOutput,
  parseGetprop,
  parseThirdPartyPackages,
  sortById,
  textLines,
  utf8Text,
} from "./parsers.ts";

const FACTS_TTL_MS = 600_000;

interface Facts {
  readonly model: string;
  readonly name: string;
  readonly os: string;
  readonly class: string;
  readonly props: Readonly<Record<string, string>>;
  readonly at: number;
}

export interface AndroidUsbOptions {
  /** The adb server the host protocol talks to; `FARM_ADB_SERVER` or `127.0.0.1:5037` by default. */
  readonly adbServer?: AdbHostClient.AdbServerAddress;
}

/** Physical Android phones on the host adb server. */
export const make = Effect.fn("AndroidUsb.make")(function* (
  config: AndroidConfig,
  options: AndroidUsbOptions = {},
) {
  const runner = yield* CommandRunner.CommandRunner;
  const env = yield* HostProcess.Environment;
  const server = options.adbServer ?? AdbHostClient.parseAdbServerAddress(env.FARM_ADB_SERVER);
  const adbBin = config.adb_bin;
  const facts = new Map<string, Facts>();
  const snapshots = new Map<string, ReadonlyArray<string>>();

  const fail = (operation: string, device: DeviceInfo | undefined, detail: string) =>
    driverError("android-usb", operation, device, detail);

  const cli = (args: ReadonlyArray<string>, timeoutSeconds: number) =>
    runner.run({
      program: adbBin ?? "adb",
      args,
      timeout: Duration.seconds(timeoutSeconds),
    });

  const listDevices: Effect.Effect<
    ReadonlyArray<readonly [string, string]>,
    DriverError
  > = adbBin === undefined
    ? AdbHostClient.devices(server).pipe(
        Effect.mapError((error) => fail("scan", undefined, error.message)),
      )
    : Effect.gen(function* () {
        const output = yield* cli(["devices"], 5).pipe(
          Effect.mapError((error) => fail("scan", undefined, error.message)),
        );
        if (!CommandRunner.succeeded(output)) {
          return yield* fail(
            "scan",
            undefined,
            `adb devices failed: ${CommandRunner.stderrText(output).trim()}`,
          );
        }
        return parseAdbDevicesOutput(CommandRunner.stdoutText(output));
      });

  const shell = Effect.fnUntraced(function* (
    serial: string,
    command: string,
  ): Effect.fn.Return<string, DriverError> {
    if (adbBin === undefined) {
      return yield* AdbHostClient.shell(server, serial, command).pipe(
        Effect.mapError((error) => fail("shell", undefined, error.message)),
        Effect.timeoutOrElse({
          duration: Duration.seconds(15),
          orElse: () => Effect.fail(fail("shell", undefined, `adb shell ${command} timed out`)),
        }),
      );
    }
    const output = yield* cli(["-s", serial, "shell", command], 15).pipe(
      Effect.mapError((error) => fail("shell", undefined, error.message)),
    );
    if (!CommandRunner.succeeded(output)) {
      return yield* fail(
        "shell",
        undefined,
        `adb shell failed: ${CommandRunner.stderrText(output).trim()}`,
      );
    }
    return CommandRunner.stdoutText(output).trim();
  });

  const clearForwards = (serial: string) =>
    adbBin === undefined
      ? Effect.forEach(
          [
            AdbHostClient.hostQuery(server, `host-serial:${serial}:killforward-all`),
            AdbHostClient.runToEnd(server, serial, "reverse:killforward-all", Duration.seconds(2)),
          ],
          (effect) => Effect.ignore(effect),
          { discard: true },
        )
      : Effect.forEach(
          [
            cli(["-s", serial, "forward", "--remove-all"], 5),
            cli(["-s", serial, "reverse", "--remove-all"], 5),
          ],
          (effect) => Effect.ignore(effect),
          { discard: true },
        );

  const factsFor = Effect.fnUntraced(function* (serial: string) {
    const now = yield* Clock.currentTimeMillis;
    const cached = facts.get(serial);
    if (cached !== undefined && now - cached.at < FACTS_TTL_MS) return cached;
    const out = yield* Effect.option(shell(serial, "getprop"));
    if (out._tag === "None") return undefined;
    const props = parseGetprop(out.value);
    const get = (key: string) => props.get(key) ?? "";
    const kept: Record<string, string> = {};
    for (const [name, key] of [
      ["abi", "ro.product.cpu.abi"],
      ["sdk", "ro.build.version.sdk"],
      ["build", "ro.build.display.id"],
    ] as const) {
      const value = props.get(key);
      if (value !== undefined) kept[name] = value;
    }
    const size = yield* Effect.option(shell(serial, "wm size"));
    if (size._tag === "Some") {
      const last = textLines(size.value).at(-1);
      if (last !== undefined) kept.screen = last.split(": ").at(-1) ?? last;
    }
    const model = get("ro.product.model");
    const entry: Facts = {
      model,
      name: `${get("ro.product.manufacturer")} ${model}`.trim(),
      os: get("ro.build.version.release"),
      class: get("ro.build.characteristics").toLowerCase().includes("tablet") ? "tablet" : "phone",
      props: kept,
      at: now,
    };
    facts.set(serial, entry);
    return entry;
  });

  const scan = Effect.gen(function* () {
    const list = yield* Effect.option(listDevices);
    if (list._tag === "None") return EMPTY_SCAN;
    const devices: Array<DeviceInfo> = [];
    for (const [serial, raw] of list.value) {
      if (
        serial.startsWith("emulator-") ||
        (!config.network_devices && serial.includes(":")) ||
        matchesAny(config.exclude, serial)
      ) {
        continue;
      }
      const ready = raw === "device";
      const fact = ready ? yield* factsFor(serial) : undefined;
      const props: Record<string, string> = { ...fact?.props };
      if (ready) {
        const battery = yield* Effect.option(shell(serial, "dumpsys battery | grep -m1 level"));
        if (battery._tag === "Some") props.battery = (battery.value.split(":").at(-1) ?? "").trim();
      }
      devices.push({
        id: `android-${serial}`,
        platform: "android",
        kind: "real",
        driver: "android-usb",
        serial,
        model: fact?.model ?? "",
        name: fact?.name ?? serial,
        os_version: fact?.os ?? "",
        class: fact?.class ?? "phone",
        state: ready ? "ready" : "unavailable",
        ...(ready ? {} : { detail: raw }),
        tags: [],
        capabilities: ANDROID_CAPABILITIES,
        props,
      });
    }
    return { devices: sortById(devices), catalog: [] };
  }).pipe(Effect.withSpan("AndroidUsb.scan"));

  const prepare: Driver["prepare"] = Effect.fn("AndroidUsb.prepare")(function* (
    device: DeviceInfo,
  ) {
    const serial = device.serial;
    const failed = (error: DriverError) => fail("prepare", device, error.detail);
    yield* shell(serial, "svc power stayon usb").pipe(Effect.mapError(failed));
    yield* shell(serial, "input keyevent KEYCODE_WAKEUP").pipe(Effect.mapError(failed));
    yield* Effect.ignore(shell(serial, "wm dismiss-keyguard"));
    if (config.clean_apps_on_release) {
      const out = yield* Effect.option(shell(serial, "pm list packages -3"));
      if (out._tag === "Some") snapshots.set(serial, parseThirdPartyPackages(out.value));
    }
  });

  const release: Driver["release"] = Effect.fn("AndroidUsb.release")(function* (
    device: DeviceInfo,
  ) {
    const serial = device.serial;
    for (const pkg of config.stop_on_release) {
      yield* Effect.ignore(shell(serial, `am force-stop ${pkg}`));
    }
    const before = snapshots.get(serial);
    snapshots.delete(serial);
    if (config.clean_apps_on_release && before !== undefined) {
      const out = yield* Effect.option(shell(serial, "pm list packages -3"));
      if (out._tag === "Some") {
        for (const pkg of diffAdded(before, parseThirdPartyPackages(out.value))) {
          yield* Effect.ignore(shell(serial, `pm uninstall ${pkg}`));
        }
      }
    }
    yield* Effect.ignore(shell(serial, "input keyevent KEYCODE_HOME"));
    yield* clearForwards(serial);
  });

  const screenshot: Driver["screenshot"] = Effect.fn("AndroidUsb.screenshot")(function* (
    device: DeviceInfo,
  ) {
    let bytes: Uint8Array;
    if (adbBin === undefined) {
      bytes = yield* AdbHostClient.execOut(server, device.serial, "screencap -p").pipe(
        Effect.mapError((error) => fail("screenshot", device, error.message)),
      );
    } else {
      const output = yield* cli(["-s", device.serial, "exec-out", "screencap -p"], 15).pipe(
        Effect.mapError((error) => fail("screenshot", device, error.message)),
      );
      if (!CommandRunner.succeeded(output)) {
        return yield* fail(
          "screenshot",
          device,
          `adb exec-out failed: ${CommandRunner.stderrText(output).trim()}`,
        );
      }
      bytes = output.stdout;
    }
    if (bytes.length === 0)
      return yield* fail("screenshot", device, "adb screencap returned no image");
    return bytes;
  });

  const logs: Driver["logs"] = Effect.fn("AndroidUsb.logs")(function* (
    device: DeviceInfo,
    lines: number,
    filter: string | undefined,
  ) {
    const limit = clampLogLines(lines);
    let raw: string;
    if (adbBin === undefined) {
      raw = utf8Text(
        yield* AdbHostClient.execOut(server, device.serial, `logcat -d -t ${limit}`).pipe(
          Effect.mapError((error) => fail("logs", device, error.message)),
          Effect.timeoutOrElse({
            duration: Duration.seconds(20),
            orElse: () => Effect.fail(fail("logs", device, "adb logcat timed out")),
          }),
        ),
      );
    } else {
      const output = yield* cli(
        ["-s", device.serial, "logcat", "-d", "-t", String(limit)],
        20,
      ).pipe(Effect.mapError((error) => fail("logs", device, error.message)));
      if (!CommandRunner.succeeded(output)) {
        return yield* fail(
          "logs",
          device,
          `adb logcat failed: ${CommandRunner.stderrText(output).trim()}`,
        );
      }
      raw = CommandRunner.stdoutText(output);
    }
    return filterAndCapLogs(raw, limit, filter);
  });

  const track: Driver["track"] =
    adbBin === undefined
      ? (onChange: Effect.Effect<void>) =>
          AdbHostClient.trackDevices(server, () => onChange).pipe(
            Effect.ignore,
            Effect.andThen(Effect.sleep(Duration.seconds(5))),
            Effect.forever,
          )
      : undefined;

  return {
    kinds: ["android-usb"],
    scan,
    prepare,
    release,
    screenshot,
    liveFrame: screenshot,
    logs,
    adbTarget: (device: DeviceInfo) => Effect.succeed({ server, serial: device.serial }),
    inputTarget: (device: DeviceInfo) =>
      Effect.succeed({ adbBin: adbBin ?? "adb", adbServerPort: undefined, serial: device.serial }),
    ...(track === undefined ? {} : { track }),
  } satisfies Driver;
});
