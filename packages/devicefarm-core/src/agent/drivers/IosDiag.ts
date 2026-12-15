import * as HostProcess from "@onicode/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import type { DeviceInfo, DriverKind } from "@onicode/devicefarm-contracts/domain";
import {
  clampIosDiagDurationSecs,
  IOS_DIAG_MAX_BYTES,
  type IosDiagOp,
  validateIosBundleId,
  validateIosProfileId,
  validateIosRelPath,
} from "@onicode/devicefarm-contracts/iosDiag";

import { homeDir } from "../AgentConfig.ts";
import * as CommandRunner from "../CommandRunner.ts";
import { makeKeyedSemaphore } from "../LeaseManager.ts";
import { type DriverError, driverError, effectiveDriver, failureText } from "./Driver.ts";
import type { CoreDeviceSource } from "./IosPhysical.ts";

const XCRUN = "/usr/bin/xcrun";
const CONDITION_READY_MARKER = "Press Ctrl+C";
const CONDITION_READY_TIMEOUT_MS = 15_000;
const CONDITION_POLL_INTERVAL = Duration.millis(100);
const DEFAULT_KILL_GRACE_MS = 500;
const KILL_POLL_INTERVAL = Duration.millis(50);
const utf8Encoder = new TextEncoder();

interface ActiveCondition {
  readonly pid: number;
  readonly udid: string;
  readonly deviceId: string | undefined;
  readonly profileId: string;
  readonly logDir: string;
  readonly logFile: string;
}

export interface IosDiagOptions {
  readonly pymobiledevice3Bin?: string | undefined;
  readonly isPidAlive?: ((pid: number) => boolean) | undefined;
  readonly conditionReadyTimeoutMs?: number | undefined;
  readonly conditionKillGraceMs?: number | undefined;
}

export interface IosDiagService {
  readonly run: (device: DeviceInfo, op: IosDiagOp) => Effect.Effect<Uint8Array, DriverError>;
  readonly runForUdid: (
    udid: string,
    op: IosDiagOp,
    driver?: DriverKind,
    device?: DeviceInfo,
  ) => Effect.Effect<Uint8Array, DriverError>;
  readonly clearCondition: (udid: string) => Effect.Effect<void>;
  readonly clearConditionForDevice: (device: DeviceInfo) => Effect.Effect<void>;
  readonly clearConditionForDeviceId: (
    deviceId: string,
    device?: DeviceInfo,
  ) => Effect.Effect<void>;
  readonly clearAllConditions: Effect.Effect<void>;
}

const defaultIsPidAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    globalThis.process.kill(pid, 0);
    return true;
  } catch (error) {
    return typeof error === "object" && error !== null && "code" in error && error.code === "EPERM";
  }
};

const jsonBytes = (value: unknown): Uint8Array => utf8Encoder.encode(`${JSON.stringify(value)}\n`);

/** For Python CLIs (pymobiledevice3), keep the final exception line rather than the Traceback header. */
const pmdFailureText = (output: CommandRunner.CommandOutput): string => {
  const stderr = CommandRunner.stderrText(output).trim();
  if (stderr !== "") {
    const lines = stderr
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== "");
    const tail = lines.at(-1);
    if (tail !== undefined) return tail;
  }
  return failureText(output);
};

const validateRelPathOrFail = (
  value: string,
  fail: (detail: string) => DriverError,
): Effect.Effect<string, DriverError> => {
  const err = validateIosRelPath(value);
  return err === undefined ? Effect.succeed(value) : Effect.fail(fail(err));
};

const validateBundleIdOrFail = (
  value: string,
  fail: (detail: string) => DriverError,
): Effect.Effect<string, DriverError> => {
  const err = validateIosBundleId(value);
  return err === undefined ? Effect.succeed(value) : Effect.fail(fail(err));
};

const validateProfileIdOrFail = (
  value: string,
  fail: (detail: string) => DriverError,
): Effect.Effect<string, DriverError> => {
  const err = validateIosProfileId(value);
  return err === undefined ? Effect.succeed(value) : Effect.fail(fail(err));
};

/**
 * Host-side iOS diagnostics backed by `xcrun devicectl` and `pymobiledevice3 developer dvt`
 * for physical iPhones/iPads and `vphone` VMs. Tracks active `condition set` holders per UDID
 * under a keyed semaphore so conditions are serialized and cleaned up on `condition_clear`,
 * lease release (even if the device vanished from inventory), and agent shutdown.
 */
export const make = Effect.fn("IosDiag.make")(function* (
  coreDevices?: CoreDeviceSource,
  options: IosDiagOptions = {},
) {
  const runner = yield* CommandRunner.CommandRunner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  const services = yield* Effect.context<
    CommandRunner.CommandRunner | FileSystem.FileSystem | Path.Path
  >();

  const home = homeDir(env);
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const readyTimeoutMs = options.conditionReadyTimeoutMs ?? CONDITION_READY_TIMEOUT_MS;
  const killGraceMs = options.conditionKillGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const activeConditions = new Map<string, ActiveCondition>();
  const conditionLocks = makeKeyedSemaphore<string>();

  const resolvePymobiledevice3 = Effect.fnUntraced(function* () {
    if (options.pymobiledevice3Bin !== undefined && options.pymobiledevice3Bin.trim() !== "") {
      return options.pymobiledevice3Bin.trim();
    }
    const envBin = env.PYMOBILEDEVICE3_BIN?.trim();
    if (envBin !== undefined && envBin !== "") return envBin;
    const candidates = [
      path.join(home, ".local/bin/pymobiledevice3"),
      "/opt/homebrew/bin/pymobiledevice3",
      "/usr/local/bin/pymobiledevice3",
    ];
    for (const candidate of candidates) {
      const exists = yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false));
      if (exists) return candidate;
    }
    return "pymobiledevice3";
  });

  const runDevicectlJson = Effect.fnUntraced(function* (
    args: (jsonPath: string) => ReadonlyArray<string>,
    timeoutSeconds: number,
    fail: (detail: string) => DriverError,
  ) {
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const dir = yield* fs
          .makeTempDirectoryScoped({ prefix: "farm-ios-diag-" })
          .pipe(Effect.mapError((error) => fail(`create temp dir: ${error.message}`)));
        const jsonPath = path.join(dir, "out.json");
        const out = yield* runner
          .run({
            program: XCRUN,
            args: args(jsonPath),
            timeout: Duration.seconds(timeoutSeconds),
          })
          .pipe(Effect.mapError((error) => fail(`devicectl failed: ${error.message}`)));
        if (!CommandRunner.succeeded(out)) {
          return yield* fail(`devicectl failed: ${failureText(out)}`);
        }
        const statOpt = yield* Effect.option(fs.stat(jsonPath));
        if (statOpt._tag === "Some") {
          const size = Number(statOpt.value.size);
          if (size > IOS_DIAG_MAX_BYTES) {
            return yield* fail(
              `devicectl JSON output exceeds ${IOS_DIAG_MAX_BYTES} byte cap (${size} bytes)`,
            );
          }
          if (size > 0) {
            const written = yield* fs
              .readFile(jsonPath)
              .pipe(Effect.orElseSucceed(() => new Uint8Array(0)));
            if (written.byteLength > 0) return written;
          }
        }
        if (out.stdout.byteLength > IOS_DIAG_MAX_BYTES) {
          return yield* fail(
            `devicectl stdout exceeds ${IOS_DIAG_MAX_BYTES} byte cap (${out.stdout.byteLength} bytes)`,
          );
        }
        if (out.stdout.byteLength > 0) return out.stdout;
        return jsonBytes({ ok: true });
      }),
    );
  });

  const readPulledFile = Effect.fnUntraced(function* (
    dir: string,
    filePath: string,
    label: string,
    fail: (detail: string) => DriverError,
  ) {
    // Reject symlinks before stat/readFile so a malicious app container symlink cannot read host files.
    const symlinkTarget = yield* Effect.option(fs.readLink(filePath));
    if (symlinkTarget._tag === "Some") {
      return yield* fail(`${label} is a symbolic link; refusing to read`);
    }
    const info = yield* fs
      .stat(filePath)
      .pipe(Effect.mapError((error) => fail(`${label} missing: ${error.message}`)));
    if (info.type !== "File") {
      return yield* fail(`${label} is a ${info.type}; pass a regular file path`);
    }
    const [realDir, realFile] = yield* Effect.all([fs.realPath(dir), fs.realPath(filePath)]).pipe(
      Effect.mapError((error) => fail(`resolve ${label}: ${error.message}`)),
    );
    const prefix = realDir.endsWith(path.sep) ? realDir : `${realDir}${path.sep}`;
    if (!realFile.startsWith(prefix)) {
      return yield* fail(`${label} resolved outside staging directory; refusing to read`);
    }
    const size = Number(info.size);
    if (size > IOS_DIAG_MAX_BYTES) {
      return yield* fail(`${label} exceeds ${IOS_DIAG_MAX_BYTES} byte cap (${size} bytes)`);
    }
    if (size === 0) {
      return yield* fail(`${label} is empty`);
    }
    return yield* fs
      .readFile(realFile)
      .pipe(Effect.mapError((error) => fail(`read ${label}: ${error.message}`)));
  });

  const runPmd = Effect.fnUntraced(function* (
    args: ReadonlyArray<string>,
    timeoutSeconds: number,
    fail: (detail: string) => DriverError,
    captureOnTimeout?: boolean,
  ) {
    const pmd = yield* resolvePymobiledevice3();
    const out = yield* runner
      .run({
        program: pmd,
        args,
        env: { NO_COLOR: "1", PYTHONUNBUFFERED: "1" },
        timeout: Duration.seconds(timeoutSeconds),
        ...(captureOnTimeout === true ? { captureOnTimeout: true } : {}),
      })
      .pipe(Effect.mapError((error) => fail(`pymobiledevice3 failed: ${error.message}`)));
    if (!CommandRunner.succeeded(out)) {
      return yield* fail(`pymobiledevice3 failed: ${pmdFailureText(out)}`);
    }
    return out;
  });

  const resolveTargetPid = Effect.fnUntraced(function* (
    udid: string,
    target: { readonly pid?: number; readonly bundle_id?: string },
    fail: (detail: string) => DriverError,
  ) {
    if (target.pid !== undefined) {
      if (!Number.isInteger(target.pid) || target.pid < 1 || target.pid > 0x7fff_ffff) {
        return yield* fail(`invalid pid: ${target.pid}`);
      }
      return target.pid;
    }
    if (target.bundle_id === undefined) {
      return yield* fail("either pid or bundle_id is required");
    }
    const bundleId = yield* validateBundleIdOrFail(target.bundle_id, fail);
    const out = yield* runPmd(
      ["developer", "dvt", "process-id-for-bundle-id", bundleId, "--udid", udid],
      20,
      fail,
    );
    const raw = CommandRunner.stdoutText(out).trim();
    const pid = /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : 0;
    if (!Number.isSafeInteger(pid) || pid < 1) {
      return yield* fail(
        `app ${bundleId} is not running on ${udid} (resolved pid: ${raw || "none"})`,
      );
    }
    return pid;
  });

  const terminateHolder = Effect.fnUntraced(function* (pid: number, logDir: string) {
    yield* runner.killGroup(pid, "SIGTERM");
    if (killGraceMs > 0) {
      const deadline = (yield* Clock.currentTimeMillis) + killGraceMs;
      while (isPidAlive(pid) && (yield* Clock.currentTimeMillis) < deadline) {
        yield* Effect.sleep(KILL_POLL_INTERVAL);
      }
      if (isPidAlive(pid)) {
        yield* runner.killGroup(pid, "SIGKILL");
      }
    }
    yield* fs.remove(logDir, { recursive: true, force: true }).pipe(Effect.ignore);
  });

  /** Caller must hold `conditionLocks.withPermit(udid)`. */
  const stopConditionHolderUnlocked = Effect.fnUntraced(function* (udid: string) {
    const active = activeConditions.get(udid);
    if (active === undefined) return false;
    activeConditions.delete(udid);
    yield* terminateHolder(active.pid, active.logDir);
    return true;
  });

  const clearCondition = Effect.fn("IosDiag.clearCondition")(function* (udid: string) {
    yield* conditionLocks.withPermit(
      udid,
      Effect.gen(function* () {
        const hadHolder = yield* stopConditionHolderUnlocked(udid);
        if (!hadHolder) return;
        const pmd = yield* resolvePymobiledevice3();
        yield* runner
          .run({
            program: pmd,
            args: ["developer", "dvt", "condition", "clear", "--udid", udid],
            env: { NO_COLOR: "1" },
            timeout: Duration.seconds(15),
          })
          .pipe(Effect.ignore);
      }),
    );
  });

  const clearAllConditions = Effect.fn("IosDiag.clearAllConditions")(function* () {
    const udids = [...activeConditions.keys()];
    if (udids.length === 0) return;
    yield* Effect.forEach(udids, (udid) => clearCondition(udid), { concurrency: "unbounded" });
  });

  const clearConditionForDeviceId = Effect.fn("IosDiag.clearConditionForDeviceId")(function* (
    deviceId: string,
    device?: DeviceInfo,
  ) {
    if (activeConditions.size === 0) return;
    // First clear any tracked condition keyed by deviceId, even if the device already vanished.
    const matchedUdids = [...activeConditions.values()]
      .filter((entry) => entry.deviceId === deviceId)
      .map((entry) => entry.udid);
    if (matchedUdids.length > 0) {
      yield* Effect.forEach(matchedUdids, (udid) => clearCondition(udid), {
        concurrency: "unbounded",
      });
      return;
    }
    if (device === undefined) return;
    const kind = effectiveDriver(device);
    if (kind === "ios-physical") {
      yield* clearCondition(device.serial);
      return;
    }
    if (kind === "vphone") {
      const propUdid = device.props.udid?.trim();
      if (propUdid !== undefined && propUdid !== "") {
        yield* clearCondition(propUdid);
        return;
      }
      if (coreDevices !== undefined) {
        const list = yield* coreDevices.list;
        const match = list.find(
          (core) => core.reality === "virtual" && core.name === device.serial,
        );
        if (match !== undefined) {
          yield* clearCondition(match.udid);
        }
      }
    }
  });

  const clearConditionForDevice = Effect.fn("IosDiag.clearConditionForDevice")(function* (
    device: DeviceInfo,
  ) {
    yield* clearConditionForDeviceId(device.id, device);
  });

  const resolveDeviceUdid = Effect.fnUntraced(function* (device: DeviceInfo) {
    const kind = effectiveDriver(device);
    if (kind === "ios-physical") return device.serial;
    if (kind === "vphone") {
      const propUdid = device.props.udid?.trim();
      if (propUdid !== undefined && propUdid !== "") return propUdid;
      if (coreDevices !== undefined) {
        const list = yield* coreDevices.list;
        const match = list.find(
          (core) => core.reality === "virtual" && core.name === device.serial,
        );
        if (match !== undefined) return match.udid;
      }
      return yield* driverError(
        kind,
        "ios_diag",
        device,
        `vphone ${device.serial} has no CoreDevice UDID yet (is it booted and paired?)`,
      );
    }
    return yield* driverError(
      kind,
      "ios_diag",
      device,
      `iOS diagnostics require a physical iOS device or vphone VM (driver ${kind} is unsupported)`,
    );
  });

  const runForUdid = Effect.fn("IosDiag.runForUdid")(function* (
    udid: string,
    op: IosDiagOp,
    driver: DriverKind = "ios-physical",
    device?: DeviceInfo,
  ): Effect.fn.Return<Uint8Array, DriverError> {
    const fail = (detail: string) => driverError(driver, `ios_diag:${op.op}`, device, detail);

    switch (op.op) {
      case "crash_list":
        return yield* runDevicectlJson(
          (jsonPath) => [
            "devicectl",
            "device",
            "info",
            "files",
            "--device",
            udid,
            "--domain-type",
            "systemCrashLogs",
            "--quiet",
            "--json-output",
            jsonPath,
          ],
          30,
          fail,
        );

      case "crash_pull": {
        const relPath = yield* validateRelPathOrFail(op.path, fail);
        return yield* Effect.scoped(
          Effect.gen(function* () {
            const dir = yield* fs
              .makeTempDirectoryScoped({ prefix: "farm-ios-crash-" })
              .pipe(Effect.mapError((error) => fail(`create temp dir: ${error.message}`)));
            const dest = path.join(dir, "crash.file");
            const out = yield* runner
              .run({
                program: XCRUN,
                args: [
                  "devicectl",
                  "device",
                  "copy",
                  "from",
                  "--device",
                  udid,
                  "--domain-type",
                  "systemCrashLogs",
                  "--source",
                  relPath,
                  "--destination",
                  dest,
                  "--quiet",
                ],
                timeout: Duration.seconds(45),
              })
              .pipe(Effect.mapError((error) => fail(`devicectl copy failed: ${error.message}`)));
            if (!CommandRunner.succeeded(out)) {
              return yield* fail(`devicectl copy failed: ${failureText(out)}`);
            }
            return yield* readPulledFile(dir, dest, `crash file '${relPath}'`, fail);
          }),
        );
      }

      case "container_list": {
        const bundleId = yield* validateBundleIdOrFail(op.bundle_id, fail);
        const subdir =
          op.subdirectory === undefined
            ? undefined
            : yield* validateRelPathOrFail(op.subdirectory, fail);
        return yield* runDevicectlJson(
          (jsonPath) => [
            "devicectl",
            "device",
            "info",
            "files",
            "--device",
            udid,
            "--domain-type",
            "appDataContainer",
            "--domain-identifier",
            bundleId,
            ...(subdir === undefined ? [] : ["--subdirectory", subdir]),
            "--quiet",
            "--json-output",
            jsonPath,
          ],
          30,
          fail,
        );
      }

      case "container_pull": {
        const bundleId = yield* validateBundleIdOrFail(op.bundle_id, fail);
        const relPath = yield* validateRelPathOrFail(op.path, fail);
        return yield* Effect.scoped(
          Effect.gen(function* () {
            const dir = yield* fs
              .makeTempDirectoryScoped({ prefix: "farm-ios-container-" })
              .pipe(Effect.mapError((error) => fail(`create temp dir: ${error.message}`)));
            const dest = path.join(dir, "container.file");
            const out = yield* runner
              .run({
                program: XCRUN,
                args: [
                  "devicectl",
                  "device",
                  "copy",
                  "from",
                  "--device",
                  udid,
                  "--domain-type",
                  "appDataContainer",
                  "--domain-identifier",
                  bundleId,
                  "--source",
                  relPath,
                  "--destination",
                  dest,
                  "--quiet",
                ],
                timeout: Duration.seconds(60),
              })
              .pipe(Effect.mapError((error) => fail(`devicectl copy failed: ${error.message}`)));
            if (!CommandRunner.succeeded(out)) {
              return yield* fail(`devicectl copy failed: ${failureText(out)}`);
            }
            return yield* readPulledFile(dir, dest, `container file '${relPath}'`, fail);
          }),
        );
      }

      case "processes":
        return yield* runDevicectlJson(
          (jsonPath) => [
            "devicectl",
            "device",
            "info",
            "processes",
            "--device",
            udid,
            "--quiet",
            "--json-output",
            jsonPath,
          ],
          30,
          fail,
        );

      case "sysmon": {
        const out = yield* runPmd(
          ["developer", "dvt", "sysmon", "process", "single", "--udid", udid],
          30,
          fail,
        );
        if (out.stdout.byteLength === 0) {
          return yield* fail(`sysmon produced empty output: ${pmdFailureText(out)}`);
        }
        return out.stdout;
      }

      case "fps":
      case "graphics": {
        const durationSecs = clampIosDiagDurationSecs(op.duration_secs);
        // Allow ~3s for userspace RSD tunnel startup before collecting `durationSecs` of samples.
        const out = yield* runPmd(
          ["developer", "dvt", op.op, "--udid", udid],
          durationSecs + 3,
          fail,
          true,
        );
        if (out.stdout.byteLength === 0) {
          return yield* fail(
            `pymobiledevice3 dvt ${op.op} produced no samples: ${pmdFailureText(out)}`,
          );
        }
        return out.stdout;
      }

      case "memgraph": {
        const pid = yield* resolveTargetPid(udid, op, fail);
        return yield* Effect.scoped(
          Effect.gen(function* () {
            const dir = yield* fs
              .makeTempDirectoryScoped({ prefix: "farm-ios-memgraph-" })
              .pipe(Effect.mapError((error) => fail(`create temp dir: ${error.message}`)));
            const outPath = path.join(dir, "app.memgraph");
            yield* runPmd(
              ["developer", "dvt", "memgraph", String(pid), outPath, "--udid", udid],
              90,
              fail,
            );
            return yield* readPulledFile(dir, outPath, `memgraph for pid ${pid}`, fail);
          }),
        );
      }

      case "dyld_metrics": {
        const pid = yield* resolveTargetPid(udid, op, fail);
        const out = yield* runPmd(
          ["developer", "dvt", "dyld-metrics", String(pid), "--udid", udid],
          30,
          fail,
        );
        if (out.stdout.byteLength === 0) {
          return yield* fail(`dyld-metrics produced empty output: ${pmdFailureText(out)}`);
        }
        return out.stdout;
      }

      case "vm_regions": {
        const pid = yield* resolveTargetPid(udid, op, fail);
        const out = yield* runPmd(
          ["developer", "dvt", "vm-regions", String(pid), "--udid", udid],
          45,
          fail,
        );
        if (out.stdout.byteLength === 0) {
          return yield* fail(`vm-regions produced empty output: ${pmdFailureText(out)}`);
        }
        return out.stdout;
      }

      case "memory_warning": {
        const pid = yield* resolveTargetPid(udid, op, fail);
        return yield* runDevicectlJson(
          (jsonPath) => [
            "devicectl",
            "device",
            "process",
            "sendMemoryWarning",
            "--device",
            udid,
            "--pid",
            String(pid),
            "--quiet",
            "--json-output",
            jsonPath,
          ],
          20,
          fail,
        );
      }

      case "condition_list": {
        const out = yield* runPmd(
          ["developer", "dvt", "condition", "list", "--udid", udid],
          30,
          fail,
        );
        if (out.stdout.byteLength === 0) {
          return yield* fail(`condition list produced empty output: ${pmdFailureText(out)}`);
        }
        return out.stdout;
      }

      case "condition_set": {
        const profileId = yield* validateProfileIdOrFail(op.profile_id, fail);
        return yield* conditionLocks.withPermit(
          udid,
          Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              yield* stopConditionHolderUnlocked(udid);
              const pmd = yield* resolvePymobiledevice3();
              const logDir = yield* fs
                .makeTempDirectory({ prefix: "farm-ios-cond-" })
                .pipe(
                  Effect.mapError((error) => fail(`create condition temp dir: ${error.message}`)),
                );
              const logFile = path.join(logDir, "condition.log");
              const spawned = yield* Effect.result(
                runner.spawnDetached({
                  program: pmd,
                  args: ["developer", "dvt", "condition", "set", profileId, "--udid", udid],
                  env: { NO_COLOR: "1", PYTHONUNBUFFERED: "1" },
                  logFile,
                }),
              );
              if (spawned._tag === "Failure") {
                yield* fs.remove(logDir, { recursive: true, force: true }).pipe(Effect.ignore);
                return yield* fail(`spawn condition set failed: ${spawned.failure.message}`);
              }
              const pid = spawned.success;
              activeConditions.set(udid, {
                pid,
                udid,
                deviceId: device?.id,
                profileId,
                logDir,
                logFile,
              });

              const cleanupThisPid = Effect.gen(function* () {
                if (activeConditions.get(udid)?.pid === pid) {
                  activeConditions.delete(udid);
                }
                yield* terminateHolder(pid, logDir);
              });

              return yield* restore(
                Effect.gen(function* () {
                  const deadline = (yield* Clock.currentTimeMillis) + readyTimeoutMs;
                  for (;;) {
                    const logText = yield* fs
                      .readFileString(logFile)
                      .pipe(Effect.orElseSucceed(() => ""));
                    if (logText.includes(CONDITION_READY_MARKER)) {
                      return jsonBytes({ ok: true, profile_id: profileId, udid });
                    }
                    if (!isPidAlive(pid)) {
                      yield* cleanupThisPid;
                      const detail =
                        logText.trim() || "condition set process exited before activating";
                      return yield* fail(`condition set '${profileId}' failed: ${detail}`);
                    }
                    if ((yield* Clock.currentTimeMillis) >= deadline) {
                      yield* cleanupThisPid;
                      const detail = logText.trim() || "timed out waiting for condition activation";
                      return yield* fail(`condition set '${profileId}' timed out: ${detail}`);
                    }
                    yield* Effect.sleep(CONDITION_POLL_INTERVAL);
                  }
                }),
              ).pipe(Effect.onInterrupt(() => cleanupThisPid));
            }),
          ),
        );
      }

      case "condition_clear": {
        return yield* conditionLocks.withPermit(
          udid,
          Effect.gen(function* () {
            yield* stopConditionHolderUnlocked(udid);
            yield* runPmd(["developer", "dvt", "condition", "clear", "--udid", udid], 20, fail);
            return jsonBytes({ ok: true, udid });
          }),
        );
      }
    }
  });

  const run = Effect.fn("IosDiag.run")(function* (device: DeviceInfo, op: IosDiagOp) {
    const udid = yield* resolveDeviceUdid(device);
    return yield* runForUdid(udid, op, effectiveDriver(device), device).pipe(
      Effect.provideContext(services),
    );
  });

  return {
    run,
    runForUdid: (udid, op, driver, device) =>
      runForUdid(udid, op, driver, device).pipe(Effect.provideContext(services)),
    clearCondition: (udid) => clearCondition(udid).pipe(Effect.provideContext(services)),
    clearConditionForDevice: (device) =>
      clearConditionForDevice(device).pipe(Effect.provideContext(services)),
    clearConditionForDeviceId: (deviceId, device) =>
      clearConditionForDeviceId(deviceId, device).pipe(Effect.provideContext(services)),
    clearAllConditions: clearAllConditions().pipe(Effect.provideContext(services)),
  } satisfies IosDiagService;
});
