import * as NodeNet from "node:net";

import * as HostProcess from "@onicode/shared/HostProcess";

import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import type { CatalogTemplate, DeviceInfo } from "@onicode/devicefarm-contracts/domain";

import * as AdbHostClient from "../../adb/AdbHostClient.ts";
import { type AndroidEmuConfig, homeDir } from "../AgentConfig.ts";
import * as CommandRunner from "../CommandRunner.ts";
import {
  clampLogLines,
  type Driver,
  driverError,
  type PrepareRequest,
  type ReleaseRequest,
} from "./Driver.ts";
import {
  ANDROID_CAPABILITIES,
  filterAndCapLogs,
  isBootReady,
  matchesAny,
  parseAdbDevicesOutput,
  parseAvdConfigIni,
  parseAvdList,
  sortById,
  textLines,
} from "./parsers.ts";

export const SHARED_ADB_PORT = AdbHostClient.SHARED_ADB_PORT;
export const DEFAULT_ISOLATED_ADB_PORT = 5038;
const CONSOLE_PORT_MIN = 5586;
const CONSOLE_PORT_MAX = 5682;

/** Why `port` cannot host the private adb server, or `undefined` when it can. */
export const adbServerPortProblem = (port: number): string | undefined => {
  if (!Number.isInteger(port) || port < 1024 || port > 0xffff) {
    return `invalid isolated adb_server_port ${port}: must be in 1024..=65535`;
  }
  if (port === SHARED_ADB_PORT) {
    return `refusing adb_server_port ${SHARED_ADB_PORT}: port ${SHARED_ADB_PORT} belongs to the shared host adb server`;
  }
  return undefined;
};

/** Keeps the private server away from USB devices, other emulators, and `adb kill-server`. */
export const isolatedAdbEnv = (port: number): Readonly<Record<string, string>> => ({
  ADB_EMU: "0",
  ADB_USB: "0",
  ADB_MDNS: "0",
  ADB_REJECT_KILL_SERVER: "1",
  ADB_LOCAL_TRANSPORT_MAX_PORT: "5683",
  ANDROID_ADB_SERVER_PORT: String(port),
});

export const emulatorLaunchArgs = (
  avdName: string,
  consolePort: number,
  config: AndroidEmuConfig,
  snapshot: string | undefined,
): ReadonlyArray<string> => {
  const args = [
    "-avd",
    avdName,
    "-port",
    String(consolePort),
    "-no-snapshot-save",
    // Cloned snapshots otherwise collide on netsimd's shared Wi-Fi MAC.
    "-feature",
    "-WiFiPacketStream",
    "-crash-report-mode",
    "never",
  ];
  if (config.headless) args.push("-no-window");
  if (!config.audio) args.push("-no-audio");
  if (!config.boot_animation) args.push("-no-boot-anim");
  if (config.gpu !== "" && config.gpu !== "auto") args.push("-gpu", config.gpu);
  if (config.cores !== undefined && config.cores > 0) args.push("-cores", String(config.cores));
  if (snapshot !== undefined) args.push("-snapshot", snapshot);
  return args;
};

export const emulatorLaunchEnv = (
  config: AndroidEmuConfig,
  avdHome: string,
  crashDb: string,
): Readonly<Record<string, string>> => ({
  ANDROID_ADB_SERVER_PORT: String(config.adb_server_port),
  ANDROID_AVD_HOME: avdHome,
  ANDROID_EMU_CRASH_REPORTING_DATABASE: crashDb,
});

/** Whether `127.0.0.1:<port>` is free right now. */
const canBind = (port: number): Effect.Effect<boolean> =>
  Effect.callback<boolean>((resume) => {
    const server = NodeNet.createServer();
    server.once("error", () => resume(Effect.succeed(false)));
    server.listen({ port, host: "127.0.0.1", exclusive: true }, () => {
      server.close(() => resume(Effect.succeed(true)));
    });
    return Effect.sync(() => void server.close());
  });

const formatAdbServerRecord = (record: {
  readonly pid: number;
  readonly port: number;
  readonly started_at: number;
}): string => JSON.stringify(record, null, 2);

const isDirectory = (fs: FileSystem.FileSystem, path: string) =>
  fs.stat(path).pipe(
    Effect.map((info) => info.type === "Directory"),
    Effect.orElseSucceed(() => false),
  );

const isFile = (fs: FileSystem.FileSystem, path: string) =>
  fs.stat(path).pipe(
    Effect.map((info) => info.type === "File"),
    Effect.orElseSucceed(() => false),
  );

/** `ANDROID_HOME`, `ANDROID_SDK_ROOT`, then the Android Studio defaults. */
export const detectSdkRoot = Effect.fn("AndroidEmu.detectSdkRoot")(function* (
  envOverride?: NodeJS.ProcessEnv,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = envOverride ?? (yield* HostProcess.Environment);
  for (const name of ["ANDROID_HOME", "ANDROID_SDK_ROOT"]) {
    const value = env[name];
    if (value !== undefined && value.trim() !== "" && (yield* isDirectory(fs, value))) return value;
  }
  const home = env.HOME;
  if (home === undefined) return undefined;
  for (const relative of ["Library/Android/sdk", "Android/Sdk"]) {
    const candidate = path.join(home, relative);
    if (yield* isDirectory(fs, candidate)) return candidate;
  }
  return undefined;
});

const scanSystemImagesWith = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  sdkRoot: string,
  agentId: string,
) {
  const list = (dir: string) =>
    fs.readDirectory(dir).pipe(Effect.orElseSucceed((): Array<string> => []));
  const templates: Array<CatalogTemplate> = [];
  const root = path.join(sdkRoot, "system-images");
  for (const api of yield* list(root)) {
    if (!api.startsWith("android-")) continue;
    const osVersion = api.slice("android-".length);
    for (const tag of yield* list(path.join(root, api))) {
      const tagDir = path.join(root, api, tag);
      if (!(yield* isDirectory(fs, tagDir))) continue;
      for (const abi of yield* list(tagDir)) {
        if (!(yield* isDirectory(fs, path.join(tagDir, abi)))) continue;
        templates.push({
          id: `android-emu:${osVersion}:${tag}:${abi}`,
          platform: "android",
          driver: "android-emulator",
          model: `Pixel (${tag})`,
          class: "phone",
          os_version: osVersion,
          image_tag: tag,
          agents: [agentId],
        });
      }
    }
  }
  return sortById(templates);
});

/** Installed system images under `<sdkRoot>/system-images/android-<api>/<tag>/<abi>`. */
export const scanSystemImages = Effect.fn("AndroidEmu.scanSystemImages")(function* (
  sdkRoot: string,
  agentId: string,
) {
  return yield* scanSystemImagesWith(
    yield* FileSystem.FileSystem,
    yield* Path.Path,
    sdkRoot,
    agentId,
  );
});

/** Android emulators behind a private adb server, plus stopped AVDs and installable images. */
export const make = Effect.fn("AndroidEmu.make")(function* (
  config: AndroidEmuConfig,
  agentId: string,
) {
  const runner = yield* CommandRunner.CommandRunner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;

  const sdkRoot = yield* detectSdkRoot(env);
  const resolveBin = Effect.fnUntraced(function* (
    configured: string | undefined,
    sdkRelative: string,
    fallback: string,
  ) {
    if (configured !== undefined && configured.trim() !== "") return configured;
    if (sdkRoot !== undefined) {
      const candidate = path.join(sdkRoot, sdkRelative);
      if (yield* isFile(fs, candidate)) return candidate;
    }
    return fallback;
  });
  const adbBin = yield* resolveBin(config.adb_bin, "platform-tools/adb", "adb");
  const emulatorBin = yield* resolveBin(config.emulator_bin, "emulator/emulator", "emulator");

  const avdHome =
    config.avd_home ??
    (env.ANDROID_AVD_HOME !== undefined && env.ANDROID_AVD_HOME.trim() !== ""
      ? env.ANDROID_AVD_HOME
      : path.join(homeDir(env), ".android/avd"));
  const stateDir = config.crash_db_dir ?? avdHome;
  const crashDbPath = path.join(stateDir, "emu-crash.db");
  const adbRecordPath = path.join(stateDir, "adb-server.json");
  const privateServer = AdbHostClient.localAdbServer(config.adb_server_port);

  /** device id -> `[adb server port, emulator serial]` for emulators seen running. */
  let running = new Map<string, readonly [number, string]>();
  const ephemeral = new Set<string>();
  const bootLock = Semaphore.makeUnsafe(1);

  const fail = (operation: string, device: DeviceInfo | undefined, detail: string) =>
    driverError("android-emulator", operation, device, detail);

  const adbRun = (port: number, args: ReadonlyArray<string>, timeoutSeconds: number) =>
    runner.run({
      program: adbBin,
      args: ["-P", String(port), ...args],
      env:
        port === SHARED_ADB_PORT
          ? { ANDROID_ADB_SERVER_PORT: String(port) }
          : { ...isolatedAdbEnv(port), ANDROID_ADB_SERVER_PORT: String(port) },
      timeout: Duration.seconds(timeoutSeconds),
    });

  const ensureAdbServer = Effect.fnUntraced(function* (device: DeviceInfo) {
    const problem = adbServerPortProblem(config.adb_server_port);
    if (problem !== undefined) return yield* fail("prepare", device, problem);
    if (yield* AdbHostClient.isListening(privateServer)) return;
    const port = config.adb_server_port;
    yield* fs
      .makeDirectory(stateDir, { recursive: true })
      .pipe(
        Effect.mapError((error) => fail("prepare", device, `create ${stateDir}: ${error.message}`)),
      );
    const pid = yield* runner
      .spawnDetached({
        program: adbBin,
        args: ["-P", String(port), "nodaemon", "server"],
        env: isolatedAdbEnv(port),
        logFile: path.join(stateDir, "adb-server.log"),
      })
      .pipe(
        Effect.mapError((error) =>
          fail("prepare", device, `spawn isolated adb server on :${port}: ${error.message}`),
        ),
      );
    const startedAt = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    yield* Effect.ignore(
      fs.writeFileString(
        adbRecordPath,
        formatAdbServerRecord({ pid, port, started_at: startedAt }),
      ),
    );
    const deadline = (yield* Clock.currentTimeMillis) + 10_000;
    while ((yield* Clock.currentTimeMillis) < deadline) {
      if (yield* AdbHostClient.isListening(privateServer)) return;
      yield* Effect.sleep(Duration.millis(100));
    }
    return yield* fail(
      "prepare",
      device,
      `isolated adb server did not start on :${port} within 10s`,
    );
  });

  const runningOnPort = Effect.fnUntraced(function* (port: number) {
    const out = yield* Effect.option(adbRun(port, ["devices"], 5));
    if (out._tag === "None" || !CommandRunner.succeeded(out.value)) return [];
    return parseAdbDevicesOutput(CommandRunner.stdoutText(out.value)).filter(([serial]) =>
      serial.startsWith("emulator-"),
    );
  });

  const avdNameForSerial = Effect.fnUntraced(function* (port: number, serial: string) {
    const out = yield* Effect.option(adbRun(port, ["-s", serial, "emu", "avd", "name"], 5));
    if (out._tag === "None" || !CommandRunner.succeeded(out.value)) return undefined;
    return textLines(CommandRunner.stdoutText(out.value))
      .map((line) => line.trim())
      .find((line) => line !== "" && line !== "OK");
  });

  const readAvdFacts = (avd: string) =>
    fs.readFileString(path.join(avdHome, `${avd}.avd`, "config.ini")).pipe(
      Effect.map(parseAvdConfigIni),
      Effect.orElseSucceed(() => ({ model: avd, api: "", imageTag: undefined, screen: undefined })),
    );

  const scan = Effect.gen(function* () {
    const devices: Array<DeviceInfo> = [];
    const seen = new Set<string>();
    const nextRunning = new Map<string, readonly [number, string]>();
    const ports: Array<number> = [];
    if (adbServerPortProblem(config.adb_server_port) === undefined)
      ports.push(config.adb_server_port);
    if (config.adopt_existing) ports.push(SHARED_ADB_PORT);

    for (const port of ports) {
      for (const [serial, raw] of yield* runningOnPort(port)) {
        if (matchesAny(config.exclude, serial)) continue;
        const avd = (yield* avdNameForSerial(port, serial)) ?? serial;
        if (matchesAny(config.exclude, avd) || seen.has(avd)) continue;
        seen.add(avd);
        const id = `android-emu-${avd}`;
        const ready = raw === "device";
        const facts = yield* readAvdFacts(avd);
        let osVersion = facts.api;
        const props: Record<string, string> = { avd, adb_server_port: String(port) };
        if (facts.imageTag !== undefined) props.image_tag = facts.imageTag;
        if (facts.screen !== undefined) props.screen = facts.screen;
        if (ready) {
          const release = yield* Effect.option(
            adbRun(port, ["-s", serial, "shell", "getprop", "ro.build.version.release"], 5),
          );
          if (release._tag === "Some" && CommandRunner.succeeded(release.value)) {
            const value = CommandRunner.stdoutText(release.value).trim();
            if (value !== "") osVersion = value;
          }
        }
        nextRunning.set(id, [port, serial]);
        devices.push({
          id,
          platform: "android",
          kind: "virtual",
          driver: "android-emulator",
          serial,
          model: facts.model === "" ? avd : facts.model,
          name: avd,
          os_version: osVersion,
          class: "phone",
          state: ready ? "ready" : "unavailable",
          ...(ready ? {} : { detail: raw }),
          tags: facts.imageTag === undefined ? ["emulator"] : ["emulator", facts.imageTag],
          capabilities: ANDROID_CAPABILITIES,
          props,
        });
      }
    }

    const listed = yield* Effect.option(
      runner.run({
        program: emulatorBin,
        args: ["-list-avds"],
        env: { ANDROID_AVD_HOME: avdHome },
        timeout: Duration.seconds(10),
      }),
    );
    if (listed._tag === "Some" && CommandRunner.succeeded(listed.value)) {
      for (const avd of parseAvdList(CommandRunner.stdoutText(listed.value))) {
        if (seen.has(avd) || matchesAny(config.exclude, avd)) continue;
        seen.add(avd);
        const facts = yield* readAvdFacts(avd);
        const props: Record<string, string> = {
          avd,
          adb_server_port: String(config.adb_server_port),
        };
        if (facts.screen !== undefined) props.screen = facts.screen;
        if (facts.imageTag !== undefined) props.image_tag = facts.imageTag;
        devices.push({
          id: `android-emu-${avd}`,
          platform: "android",
          kind: "virtual",
          driver: "android-emulator",
          serial: avd,
          model: facts.model === "" ? avd : facts.model,
          name: avd,
          os_version: facts.api,
          class: "phone",
          state: "stopped",
          tags: facts.imageTag === undefined ? ["emulator"] : ["emulator", facts.imageTag],
          capabilities: ANDROID_CAPABILITIES,
          props,
        });
      }
    }

    running = nextRunning;
    const catalog =
      sdkRoot === undefined ? [] : yield* scanSystemImagesWith(fs, path, sdkRoot, agentId);
    return { devices: sortById(devices), catalog };
  }).pipe(Effect.withSpan("AndroidEmu.scan"));

  const allocateConsolePort = Effect.fnUntraced(function* (device: DeviceInfo) {
    const used = new Set(
      [...running.values()].flatMap(([, serial]) => {
        const port = Number(
          serial.startsWith("emulator-") ? serial.slice("emulator-".length) : NaN,
        );
        return Number.isInteger(port) ? [port] : [];
      }),
    );
    for (let port = CONSOLE_PORT_MIN; port <= CONSOLE_PORT_MAX; port += 2) {
      if (!used.has(port) && (yield* canBind(port)) && (yield* canBind(port + 1))) return port;
    }
    return yield* fail(
      "prepare",
      device,
      `no free Android emulator console port in ${CONSOLE_PORT_MIN}..=${CONSOLE_PORT_MAX}`,
    );
  });

  const activeTarget = (device: DeviceInfo): readonly [number, string] => {
    const known = running.get(device.id);
    if (known !== undefined) return known;
    const port = Number(device.props.adb_server_port);
    return [
      Number.isInteger(port) && port > 0 && port <= 0xffff ? port : config.adb_server_port,
      device.serial,
    ];
  };

  const waitUntilReady = Effect.fnUntraced(function* (
    device: DeviceInfo,
    adbPort: number,
    serial: string,
    consolePort: number,
  ) {
    const started = yield* Clock.currentTimeMillis;
    const budgetMs = Math.max(30, config.boot_timeout_secs) * 1000;
    const shellText = (args: ReadonlyArray<string>) =>
      adbRun(adbPort, ["-s", serial, "shell", ...args], 10).pipe(
        Effect.map(CommandRunner.stdoutText),
        Effect.orElseSucceed(() => ""),
      );
    while ((yield* Clock.currentTimeMillis) - started < budgetMs) {
      if ((yield* Clock.currentTimeMillis) - started >= 5000) {
        yield* Effect.ignore(
          AdbHostClient.registerEmulator(AdbHostClient.localAdbServer(adbPort), consolePort + 1),
        );
      }
      const completed = yield* Effect.option(
        adbRun(adbPort, ["-s", serial, "shell", "getprop", "sys.boot_completed"], 10),
      );
      if (
        completed._tag === "Some" &&
        CommandRunner.succeeded(completed.value) &&
        CommandRunner.stdoutText(completed.value).trim() === "1"
      ) {
        const animation = yield* shellText(["getprop", "init.svc.bootanim"]);
        const pmPath = yield* shellText(["pm", "path", "android"]);
        if (isBootReady("1", animation, pmPath)) return;
      }
      yield* Effect.sleep(Duration.seconds(2));
    }
    return yield* fail(
      "prepare",
      device,
      `emulator ${serial} did not finish booting within ${config.boot_timeout_secs}s`,
    );
  });

  const boot = Effect.fnUntraced(function* (device: DeviceInfo, baseline: string | undefined) {
    yield* ensureAdbServer(device);
    const consolePort = yield* allocateConsolePort(device);
    const serial = `emulator-${consolePort}`;
    const avd = device.props.avd ?? device.name;
    yield* fs
      .makeDirectory(stateDir, { recursive: true })
      .pipe(
        Effect.mapError((error) => fail("prepare", device, `create ${stateDir}: ${error.message}`)),
      );
    yield* runner
      .spawnDetached({
        program: emulatorBin,
        args: emulatorLaunchArgs(avd, consolePort, config, baseline),
        env: emulatorLaunchEnv(config, avdHome, crashDbPath),
        logFile: path.join(stateDir, `emulator-${avd}.log`),
      })
      .pipe(
        Effect.mapError((error) =>
          fail("prepare", device, `spawn emulator for ${avd}: ${error.message}`),
        ),
      );
    const port = config.adb_server_port;
    yield* waitUntilReady(device, port, serial, consolePort).pipe(
      Effect.tapError(() => Effect.ignore(adbRun(port, ["-s", serial, "emu", "kill"], 15))),
    );
    const target = [port, serial] as const;
    running.set(device.id, target);
    return target;
  });

  const prepare = Effect.fn("AndroidEmu.prepare")(function* (
    device: DeviceInfo,
    request: PrepareRequest,
  ) {
    if (request.options.ephemeral) ephemeral.add(request.leaseId);
    let target: readonly [number, string];
    if (device.state === "ready") {
      target = activeTarget(device);
    } else if (device.state === "stopped") {
      target = yield* bootLock.withPermits(1)(boot(device, request.options.baseline));
    } else {
      // An unavailable emulator is still running (offline or unauthorized); booting it again
      // would start a second instance of the same AVD.
      return yield* fail(
        "prepare",
        device,
        `${device.name} is unavailable (${device.detail ?? "not ready"}); refusing to boot it again`,
      );
    }
    const [port, serial] = target;
    for (const args of [
      ["svc", "power", "stayon", "true"],
      ["input", "keyevent", "KEYCODE_WAKEUP"],
      ["wm", "dismiss-keyguard"],
    ]) {
      yield* Effect.ignore(adbRun(port, ["-s", serial, "shell", ...args], 10));
    }
  });

  const reboot = Effect.fn("AndroidEmu.reboot")(function* (device: DeviceInfo) {
    const [port, serial] = activeTarget(device);
    yield* Effect.ignore(adbRun(port, ["-s", serial, "emu", "kill"], 15));
    running.delete(device.id);
    yield* Effect.sleep(Duration.seconds(2));
    yield* prepare(
      { ...device, state: "stopped" },
      { leaseId: "", holder: "", options: { agent_device: false, except: [], ephemeral: false } },
    );
  });

  const release = Effect.fn("AndroidEmu.release")(function* (
    device: DeviceInfo,
    request: ReleaseRequest,
  ) {
    const wasEphemeral = ephemeral.delete(request.leaseId);
    const [port, serial] = activeTarget(device);
    yield* Effect.ignore(adbRun(port, ["-s", serial, "forward", "--remove-all"], 5));
    yield* Effect.ignore(adbRun(port, ["-s", serial, "reverse", "--remove-all"], 5));
    if (request.stop || wasEphemeral) {
      yield* Effect.ignore(adbRun(port, ["-s", serial, "emu", "kill"], 20));
      running.delete(device.id);
    }
  });

  const screenshot = Effect.fn("AndroidEmu.screenshot")(function* (device: DeviceInfo) {
    const [port, serial] = activeTarget(device);
    const out = yield* adbRun(port, ["-s", serial, "exec-out", "screencap", "-p"], 15).pipe(
      Effect.mapError((error) =>
        fail("screenshot", device, `emulator screencap: ${error.message}`),
      ),
    );
    if (!CommandRunner.succeeded(out) || out.stdout.length === 0) {
      return yield* fail(
        "screenshot",
        device,
        `emulator screencap failed: ${CommandRunner.stderrText(out).trim()}`,
      );
    }
    return out.stdout;
  });

  const logs = Effect.fn("AndroidEmu.logs")(function* (
    device: DeviceInfo,
    lines: number,
    filter: string | undefined,
  ) {
    const limit = clampLogLines(lines);
    const [port, serial] = activeTarget(device);
    const out = yield* adbRun(port, ["-s", serial, "logcat", "-d", "-t", String(limit)], 20).pipe(
      Effect.mapError((error) => fail("logs", device, `emulator logcat: ${error.message}`)),
    );
    if (!CommandRunner.succeeded(out)) {
      return yield* fail(
        "logs",
        device,
        `emulator logcat failed: ${CommandRunner.stderrText(out).trim()}`,
      );
    }
    return filterAndCapLogs(CommandRunner.stdoutText(out), limit, filter);
  });

  return {
    kinds: ["android-emulator"],
    scan,
    prepare,
    release,
    reboot,
    screenshot,
    liveFrame: screenshot,
    logs,
    adbTarget: (device: DeviceInfo) =>
      Effect.sync(() => {
        const [port, serial] = activeTarget(device);
        return { server: AdbHostClient.localAdbServer(port), serial };
      }),
    inputTarget: (device: DeviceInfo) =>
      Effect.sync(() => {
        const [port, serial] = activeTarget(device);
        return { adbBin, adbServerPort: port, serial };
      }),
  } satisfies Driver;
});
