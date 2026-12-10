import * as HostProcess from "@onicode/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import type { DeviceInfo } from "@onicode/devicefarm-contracts/domain";

import { homeDir, type IosSimConfig } from "../AgentConfig.ts";
import * as CommandRunner from "../CommandRunner.ts";
import {
  clampLogLines,
  type Driver,
  type DriverError,
  driverError,
  EMPTY_SCAN,
  type PrepareRequest,
  type PrepareResult,
  type ReleaseRequest,
} from "./Driver.ts";
import { filterAndCapLogs, parseSimctlListJson } from "./parsers.ts";
import {
  buildDisabledPlistXml,
  DEFAULT_OVERRIDES_ROOT,
  disabledLabelsFor,
  overridesDir,
  overridesPlistPath,
  parseLaunchctlPrintDisabled,
  slimReadbackMismatches,
  supportsSlim,
} from "./slim.ts";

const XCRUN = "/usr/bin/xcrun";
const CP = "/bin/cp";
const DEFAULTS = "/usr/bin/defaults";
const OPEN = "/usr/bin/open";
const BASELINE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

interface ActiveClone {
  readonly leaseId: string;
  readonly deviceId: string;
  readonly udid: string;
  readonly set: string;
}

export interface IosSimDriver extends Driver {
  readonly deviceSet: string | undefined;
  readonly createSimulator: (
    name: string,
    deviceTypeId: string,
    runtimeId: string,
  ) => Effect.Effect<string, DriverError>;
  readonly cloneApfsData: (srcData: string, dstData: string) => Effect.Effect<void, DriverError>;
  readonly activeTarget: (device: DeviceInfo) => {
    readonly udid: string;
    readonly deviceSet: string | undefined;
  };
}

const isDirectory = (fs: FileSystem.FileSystem, target: string) =>
  fs.stat(target).pipe(
    Effect.map((info) => info.type === "Directory"),
    Effect.orElseSucceed(() => false),
  );

/** First-class iOS Simulator driver (`xcrun simctl`) with isolated sets, slim mode, baselines, and safe ephemeral clones. */
export const make = Effect.fn("IosSim.make")(function* (config: IosSimConfig, agentId: string) {
  const runner = yield* CommandRunner.CommandRunner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;

  const home = homeDir(env);
  const overridesRoot = config.overrides_root ?? DEFAULT_OVERRIDES_ROOT;
  const defaultCloneSet =
    config.clone_set ?? config.device_set ?? path.join(home, ".farm", "ios", "ephemeral");

  const ephemeralByLease = new Map<string, ActiveClone>();
  const activeCloneByDevice = new Map<string, ActiveClone>();

  const fail = (operation: string, device: DeviceInfo | undefined, detail: string) =>
    driverError("ios-simulator", operation, device, detail);

  const simctlSpec = (
    deviceSet: string | undefined,
    args: ReadonlyArray<string>,
    timeoutSeconds: number,
  ): CommandRunner.CommandSpec => ({
    program: XCRUN,
    args: deviceSet === undefined ? ["simctl", ...args] : ["simctl", "--set", deviceSet, ...args],
    timeout: Duration.seconds(timeoutSeconds),
  });

  const activeTarget = (device: DeviceInfo) => {
    const cloned = activeCloneByDevice.get(device.id);
    if (cloned !== undefined) {
      return { udid: cloned.udid, deviceSet: cloned.set };
    }
    return { udid: device.serial, deviceSet: config.device_set };
  };

  const cloneApfsData = Effect.fn("IosSim.cloneApfsData")(function* (
    srcData: string,
    dstData: string,
  ) {
    const exists = yield* fs.exists(dstData).pipe(Effect.orElseSucceed(() => false));
    if (exists) {
      yield* Effect.ignore(fs.remove(dstData, { recursive: true, force: true }));
    }
    const fast = yield* Effect.option(
      runner.run({
        program: CP,
        args: ["-cR", srcData, dstData],
        timeout: Duration.seconds(120),
      }),
    );
    if (fast._tag === "Some" && CommandRunner.succeeded(fast.value)) {
      return;
    }
    const fallback = yield* runner
      .run({
        program: CP,
        args: ["-R", srcData, dstData],
        timeout: Duration.seconds(180),
      })
      .pipe(
        Effect.mapError((error) =>
          fail("clone", undefined, `copy simulator data: ${error.message}`),
        ),
      );
    if (!CommandRunner.succeeded(fallback)) {
      return yield* fail(
        "clone",
        undefined,
        `copy simulator data failed: ${CommandRunner.stderrText(fallback).trim()}`,
      );
    }
  });

  const createSimulator = Effect.fn("IosSim.createSimulator")(function* (
    name: string,
    deviceTypeId: string,
    runtimeId: string,
  ) {
    if (config.device_set !== undefined) {
      yield* fs
        .makeDirectory(config.device_set, { recursive: true })
        .pipe(
          Effect.mapError((error) =>
            fail("create", undefined, `create ${config.device_set}: ${error.message}`),
          ),
        );
    }
    const out = yield* runner
      .run(simctlSpec(config.device_set, ["create", name, deviceTypeId, runtimeId], 60))
      .pipe(
        Effect.mapError((error) => fail("create", undefined, `simctl create: ${error.message}`)),
      );
    if (!CommandRunner.succeeded(out)) {
      return yield* fail(
        "create",
        undefined,
        `simctl create failed: ${CommandRunner.stderrText(out).trim()}`,
      );
    }
    const udid = CommandRunner.stdoutText(out).trim();
    if (udid === "") {
      return yield* fail("create", undefined, "simctl create returned empty UDID");
    }
    return udid;
  });

  // Covered by IosSim.prepare / IosSim.reboot's enclosing span.
  const bootAndWait = Effect.fnUntraced(function* (
    device: DeviceInfo,
    deviceSet: string | undefined,
    udid: string,
  ) {
    const bootTimeout = Math.max(30, config.boot_timeout_secs);
    const boot = yield* runner
      .run(simctlSpec(deviceSet, ["boot", udid], 60))
      .pipe(Effect.mapError((error) => fail("boot", device, `simctl boot: ${error.message}`)));
    if (!CommandRunner.succeeded(boot)) {
      const stderr = CommandRunner.stderrText(boot);
      if (!stderr.toLowerCase().includes("current state: booted")) {
        return yield* fail("boot", device, `simctl boot ${udid} failed: ${stderr.trim()}`);
      }
    }
    const status = yield* runner
      .run(simctlSpec(deviceSet, ["bootstatus", udid, "-b"], bootTimeout))
      .pipe(
        Effect.mapError((error) => fail("boot", device, `simctl bootstatus: ${error.message}`)),
      );
    if (!CommandRunner.succeeded(status)) {
      return yield* fail(
        "boot",
        device,
        `simctl bootstatus ${udid} failed: ${CommandRunner.stderrText(status).trim()}`,
      );
    }
  });

  // Covered by IosSim.prepare / IosSim.reboot's enclosing span.
  const runBootCourtesies = Effect.fnUntraced(function* (
    deviceSet: string | undefined,
    udid: string,
  ) {
    if (config.mute_audio) {
      for (const args of [
        ["spawn", udid, "notifyutil", "-s", "com.apple.springboard.volumestate", "0"],
        ["spawn", udid, "notifyutil", "-p", "com.apple.springboard.volumestate"],
      ]) {
        yield* Effect.ignore(runner.run(simctlSpec(deviceSet, args, 15)));
      }
    }
    if (!config.headless) {
      yield* Effect.ignore(
        runner.run({
          program: OPEN,
          args: [
            "-g",
            "-b",
            "com.apple.iphonesimulator",
            "--args",
            "-CurrentDeviceUDID",
            udid,
            "-DetachOnWindowClose",
            "YES",
            "-DetachOnAppQuit",
            "YES",
          ],
          timeout: Duration.seconds(15),
        }),
      );
    }
  });

  // Covered by IosSim.prepare / IosSim.release's enclosing span.
  const deleteClone = Effect.fnUntraced(function* (cloned: ActiveClone) {
    ephemeralByLease.delete(cloned.leaseId);
    if (activeCloneByDevice.get(cloned.deviceId)?.leaseId === cloned.leaseId) {
      activeCloneByDevice.delete(cloned.deviceId);
    }
    yield* Effect.ignore(runner.run(simctlSpec(cloned.set, ["shutdown", cloned.udid], 30)));
    yield* Effect.ignore(runner.run(simctlSpec(cloned.set, ["delete", cloned.udid], 30)));
    yield* Effect.ignore(
      fs.remove(overridesDir(overridesRoot, cloned.udid), { recursive: true, force: true }),
    );
  });

  // Ephemeral clones live in the farm-owned `cloneSet` so release never deletes a real simulator.
  const createEphemeralClone = Effect.fnUntraced(function* (
    device: DeviceInfo,
    leaseId: string,
    hasBaseline: boolean,
  ) {
    yield* fs
      .makeDirectory(defaultCloneSet, { recursive: true })
      .pipe(
        Effect.mapError((error) =>
          fail("prepare", device, `create ephemeral set ${defaultCloneSet}: ${error.message}`),
        ),
      );
    const cloneName = `${device.name} (ephemeral ${leaseId})`;
    const clonedOut = yield* Effect.result(
      runner.run(simctlSpec(defaultCloneSet, ["clone", device.serial, cloneName], 60)),
    );
    if (clonedOut._tag === "Success" && CommandRunner.succeeded(clonedOut.success)) {
      const udid = CommandRunner.stdoutText(clonedOut.success).trim();
      if (udid !== "") {
        return { leaseId, deviceId: device.id, udid, set: defaultCloneSet } satisfies ActiveClone;
      }
    }

    const deviceType = device.props.device_type;
    const runtime = device.props.runtime;
    if (
      defaultCloneSet !== config.device_set &&
      deviceType !== undefined &&
      runtime !== undefined
    ) {
      const createdOut = yield* runner
        .run(simctlSpec(defaultCloneSet, ["create", cloneName, deviceType, runtime], 60))
        .pipe(
          Effect.mapError((error) =>
            fail("prepare", device, `simctl create ephemeral clone: ${error.message}`),
          ),
        );
      if (!CommandRunner.succeeded(createdOut)) {
        return yield* fail(
          "prepare",
          device,
          `simctl create ephemeral clone failed: ${CommandRunner.stderrText(createdOut).trim()}`,
        );
      }
      const udid = CommandRunner.stdoutText(createdOut).trim();
      if (udid === "") {
        return yield* fail("prepare", device, "simctl create ephemeral clone returned empty UDID");
      }
      if (!hasBaseline) {
        const sourceRoot =
          config.device_set ?? path.join(home, "Library/Developer/CoreSimulator/Devices");
        const sourceData = path.join(sourceRoot, device.serial, "data");
        if (yield* isDirectory(fs, sourceData)) {
          yield* cloneApfsData(sourceData, path.join(defaultCloneSet, udid, "data")).pipe(
            Effect.mapError((error) => fail("prepare", device, error.detail)),
          );
        }
      }
      return { leaseId, deviceId: device.id, udid, set: defaultCloneSet } satisfies ActiveClone;
    }

    const detail =
      clonedOut._tag === "Success"
        ? CommandRunner.stderrText(clonedOut.success).trim() || "simctl clone returned empty UDID"
        : clonedOut.failure.message;
    return yield* fail("prepare", device, `simctl clone ${device.serial} failed: ${detail}`);
  });

  const scan = Effect.gen(function* () {
    if (config.device_set !== undefined) {
      yield* Effect.ignore(fs.makeDirectory(config.device_set, { recursive: true }));
    }
    const out = yield* Effect.option(
      runner.run(
        simctlSpec(config.device_set, ["list", "-j", "devicetypes", "runtimes", "devices"], 20),
      ),
    );
    if (out._tag === "None" || !CommandRunner.succeeded(out.value)) return EMPTY_SCAN;
    const parsed = parseSimctlListJson(out.value.stdout, {
      agentId,
      deviceSet: config.device_set,
      exclude: config.exclude,
    });
    if (parsed === undefined) return EMPTY_SCAN;
    if (activeCloneByDevice.size === 0) return parsed;
    const activeCloneUdids = new Set([...activeCloneByDevice.values()].map((clone) => clone.udid));
    return {
      devices: parsed.devices.filter((device) => !activeCloneUdids.has(device.serial)),
      catalog: parsed.catalog,
    };
  }).pipe(Effect.withSpan("IosSim.scan"));

  const prepare = Effect.fn("IosSim.prepare")(function* (
    device: DeviceInfo,
    request: PrepareRequest,
  ): Effect.fn.Return<PrepareResult | void, DriverError> {
    if (
      request.options.baseline !== undefined &&
      !BASELINE_NAME_PATTERN.test(request.options.baseline)
    ) {
      return yield* fail("prepare", device, `invalid baseline name: ${request.options.baseline}`);
    }

    const isEphemeral = request.options.ephemeral || config.ephemeral_default;
    let clone: ActiveClone | undefined;
    let targetUdid = device.serial;
    let targetSet = config.device_set;
    let alreadyBooted = device.state === "ready";

    if (isEphemeral) {
      clone = yield* createEphemeralClone(
        device,
        request.leaseId,
        request.options.baseline !== undefined,
      );
      ephemeralByLease.set(request.leaseId, clone);
      activeCloneByDevice.set(device.id, clone);
      targetUdid = clone.udid;
      targetSet = clone.set;
      alreadyBooted = false;
    }

    yield* Effect.gen(function* () {
      let baselineRestored = false;
      if (request.options.baseline !== undefined && config.baselines_dir !== undefined) {
        const baseline = request.options.baseline;
        const baselinesRoot = path.resolve(config.baselines_dir);
        const srcData = path.resolve(baselinesRoot, baseline, "data");
        const rootPrefix = baselinesRoot.endsWith(path.sep)
          ? baselinesRoot
          : `${baselinesRoot}${path.sep}`;
        if (!srcData.startsWith(rootPrefix)) {
          return yield* fail("prepare", device, `baseline path escapes baselines_dir: ${baseline}`);
        }
        const devicesRoot = targetSet ?? path.join(home, "Library/Developer/CoreSimulator/Devices");
        if (yield* isDirectory(fs, srcData)) {
          yield* Effect.ignore(runner.run(simctlSpec(targetSet, ["shutdown", targetUdid], 30)));
          yield* cloneApfsData(srcData, path.join(devicesRoot, targetUdid, "data")).pipe(
            Effect.mapError((error) => fail("prepare", device, error.detail)),
          );
          baselineRestored = true;
          alreadyBooted = false;
        }
      }

      const mode = request.options.mode ?? config.default_mode;
      const plistPath = overridesPlistPath(overridesRoot, targetUdid);
      let slimWanted: ReadonlyMap<string, boolean> | undefined;
      let slimStateChanged = false;

      if (mode === "slim" && supportsSlim(device.os_version)) {
        const map = disabledLabelsFor(
          config.slim_categories,
          request.options.except,
          config.slim_include,
          config.slim_exclude,
        );
        yield* fs
          .makeDirectory(overridesDir(overridesRoot, targetUdid), { recursive: true })
          .pipe(
            Effect.mapError((error) =>
              fail("prepare", device, `create overrides dir: ${error.message}`),
            ),
          );
        yield* fs
          .writeFileString(plistPath, buildDisabledPlistXml(map))
          .pipe(
            Effect.mapError((error) =>
              fail("prepare", device, `write ${plistPath}: ${error.message}`),
            ),
          );
        slimWanted = map;
        slimStateChanged = true;
      } else {
        const hadPlist = yield* fs.exists(plistPath).pipe(Effect.orElseSucceed(() => false));
        if (hadPlist) {
          yield* Effect.ignore(fs.remove(plistPath, { force: true }));
          slimStateChanged = true;
        }
      }

      if (config.disable_pasteboard_sync) {
        for (const domain of ["com.apple.iphonesimulator", "com.apple.dt.Devices"]) {
          yield* Effect.ignore(
            runner.run({
              program: DEFAULTS,
              args: ["write", domain, "PasteboardAutomaticSync", "-bool", "false"],
              timeout: Duration.seconds(10),
            }),
          );
        }
      }

      if (!alreadyBooted || slimStateChanged || baselineRestored) {
        if (alreadyBooted && slimStateChanged) {
          yield* Effect.ignore(runner.run(simctlSpec(targetSet, ["shutdown", targetUdid], 30)));
        }
        yield* bootAndWait(device, targetSet, targetUdid);
      }

      if (slimWanted !== undefined) {
        const readback = yield* Effect.option(
          runner.run(
            simctlSpec(
              targetSet,
              ["spawn", targetUdid, "launchctl", "print-disabled", "system"],
              30,
            ),
          ),
        );
        if (readback._tag === "Some" && CommandRunner.succeeded(readback.value)) {
          const actual = parseLaunchctlPrintDisabled(CommandRunner.stdoutText(readback.value));
          const mismatched = slimReadbackMismatches(slimWanted, actual);
          if (mismatched.length > 0) {
            yield* Effect.logWarning(
              `slim launchd override readback mismatch on ${targetUdid} (${mismatched.length}, first ${mismatched[0] ?? ""})`,
            );
          }
        }
      }

      yield* runBootCourtesies(targetSet, targetUdid);
    }).pipe(
      Effect.onExit((exit) =>
        Exit.isSuccess(exit) || clone === undefined ? Effect.void : deleteClone(clone),
      ),
    );

    if (clone !== undefined) {
      return {
        effectiveSerial: clone.udid,
        effectiveSimctlDeviceSet: clone.set,
      };
    }
  });

  const reboot = Effect.fn("IosSim.reboot")(function* (device: DeviceInfo) {
    const target = activeTarget(device);
    yield* Effect.ignore(runner.run(simctlSpec(target.deviceSet, ["shutdown", target.udid], 30)));
    yield* bootAndWait(device, target.deviceSet, target.udid);
    yield* runBootCourtesies(target.deviceSet, target.udid);
  });

  const release = Effect.fn("IosSim.release")(function* (
    device: DeviceInfo,
    request: ReleaseRequest,
  ) {
    const cloned = ephemeralByLease.get(request.leaseId);
    if (cloned !== undefined) {
      yield* deleteClone(cloned);
    } else if (request.stop) {
      yield* Effect.ignore(
        runner.run(simctlSpec(config.device_set, ["shutdown", device.serial], 30)),
      );
    }
  });

  // Covered by IosSim.screenshot / IosSim.liveFrame's enclosing span.
  const captureImage = Effect.fnUntraced(function* (device: DeviceInfo, format: "png" | "jpeg") {
    const target = activeTarget(device);
    const out = yield* runner
      .run(
        simctlSpec(
          target.deviceSet,
          ["io", target.udid, "screenshot", `--type=${format}`, "-"],
          15,
        ),
      )
      .pipe(
        Effect.mapError((error) =>
          fail("screenshot", device, `simctl screenshot: ${error.message}`),
        ),
      );
    if (!CommandRunner.succeeded(out)) {
      return yield* fail(
        "screenshot",
        device,
        `simctl screenshot failed: ${CommandRunner.stderrText(out).trim()}`,
      );
    }
    if (out.stdout.length === 0) {
      return yield* fail("screenshot", device, "simctl screenshot returned empty image");
    }
    return out.stdout;
  });

  const screenshot = Effect.fn("IosSim.screenshot")(function* (device: DeviceInfo) {
    return yield* captureImage(device, "png");
  });

  const liveFrame = Effect.fn("IosSim.liveFrame")(function* (device: DeviceInfo) {
    return yield* captureImage(device, "jpeg");
  });

  const logs = Effect.fn("IosSim.logs")(function* (
    device: DeviceInfo,
    lines: number,
    filter: string | undefined,
  ) {
    const limit = clampLogLines(lines);
    const target = activeTarget(device);
    const out = yield* runner
      .run(
        simctlSpec(
          target.deviceSet,
          ["spawn", target.udid, "log", "show", "--last", "2m", "--style", "compact"],
          25,
        ),
      )
      .pipe(Effect.mapError((error) => fail("logs", device, `simctl log show: ${error.message}`)));
    if (!CommandRunner.succeeded(out)) {
      return yield* fail(
        "logs",
        device,
        `simctl log show failed: ${CommandRunner.stderrText(out).trim()}`,
      );
    }
    return filterAndCapLogs(CommandRunner.stdoutText(out), limit, filter);
  });

  return {
    kinds: ["ios-simulator"],
    deviceSet: config.device_set,
    scan,
    prepare,
    release,
    reboot,
    screenshot,
    liveFrame,
    logs,
    createSimulator,
    cloneApfsData,
    activeTarget,
  } satisfies IosSimDriver;
});
