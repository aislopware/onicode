import * as HostProcess from "@onicode/shared/HostProcess";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- detached daemon spawn requires node:child_process
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- sha256 and cryptographically secure token generation require node:crypto
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- detached daemon log file descriptor requires node:fs
import * as NodeFS from "node:fs";

import * as ConfigStore from "./ConfigStore.ts";
import { nonEmptyTrimmed } from "./url.ts";

export interface LocalPaths {
  readonly root: string;
  readonly dbPath: string;
  readonly urlFile: string;
  readonly tokenFile: string;
  readonly pidFile: string;
  readonly logFile: string;
  readonly iosSet: string;
  readonly androidHome: string;
  readonly baselinesDir: string;
  readonly seedsDir: string;
}

export interface LocalDaemonStatus {
  readonly running: boolean;
  readonly pid: number | undefined;
  readonly hub_url: string | undefined;
  readonly data_dir: string;
  readonly log_file: string;
}

export class LocalDaemonError extends Schema.TaggedError<LocalDaemonError>()("LocalDaemonError", {
  operation: Schema.Literals(["ensure", "spawn", "timeout", "stop", "io"]),
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.reason;
  }
}

export interface LocalHubConfigShape {
  readonly listen: string;
  readonly db: string;
  readonly adb_port_base: number;
  readonly tailscale_socket: string;
  readonly public_url: string;
  readonly admins: ReadonlyArray<string>;
  readonly allow_users: ReadonlyArray<string>;
  readonly allow_tags: ReadonlyArray<string>;
  readonly default_minutes: number;
  readonly max_minutes_user: number;
  readonly max_minutes_ci: number;
  readonly max_leases_user: number;
  readonly max_leases_ci: number;
  readonly sticky_days: number;
  readonly expire_every_secs: number;
  readonly agents: ReadonlyArray<{ readonly id: string; readonly token_sha256: string }>;
  readonly tokens: ReadonlyArray<{
    readonly name: string;
    readonly sha256: string;
    readonly admin: boolean;
    readonly role: string;
    readonly max_leases: number;
    readonly max_minutes: number;
  }>;
  readonly tailnet_only: boolean;
}

export interface LocalAgentConfigShape {
  readonly hub: string;
  readonly id: string;
  readonly token: string;
  readonly android: { readonly enabled: boolean };
  readonly android_emu: {
    readonly enabled: boolean;
    readonly avd_home: string | undefined;
    readonly crash_db_dir: string;
  };
  readonly ios:
    | {
        readonly enabled: boolean;
        readonly real: boolean;
        readonly vphone: boolean;
      }
    | undefined;
  readonly ios_sim:
    | {
        readonly enabled: boolean;
        readonly device_set: string;
        readonly baselines_dir: string;
        readonly seeds_dir: string;
      }
    | undefined;
  readonly agent_device:
    | {
        readonly bin: string;
        readonly path: string;
        readonly state_root: string;
        readonly log_dir: string;
        readonly port_base: number;
      }
    | undefined;
  readonly tags: ReadonlyArray<string>;
}

export interface LocalDaemonConfigBundle {
  readonly hubUrl: string;
  readonly wsUrl: string;
  readonly adminToken: string;
  readonly agentToken: string;
  readonly hub: LocalHubConfigShape;
  readonly agent: LocalAgentConfigShape;
}

export const pathsForRoot = (root: string, path: Path.Path): LocalPaths => ({
  root,
  dbPath: path.join(root, "farm.db"),
  urlFile: path.join(root, "local.url"),
  tokenFile: path.join(root, "local.token"),
  pidFile: path.join(root, "daemon.pid"),
  logFile: path.join(root, "daemon.log"),
  iosSet: path.join(root, "ios", "devices"),
  androidHome: path.join(root, "android"),
  baselinesDir: path.join(root, "baselines"),
  seedsDir: path.join(root, "seeds"),
});

export const resolveLocalStateDir = (
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string | undefined,
  path: Path.Path,
): string => {
  const farmHome = nonEmptyTrimmed(env.FARM_HOME);
  if (farmHome !== undefined) return farmHome;
  const stateDir = nonEmptyTrimmed(env.FARM_STATE_DIR);
  if (stateDir !== undefined) return stateDir;
  const home = nonEmptyTrimmed(env.HOME) ?? nonEmptyTrimmed(homeDir);
  return home !== undefined ? path.join(home, ".farm") : ".farm";
};

export const resolveLocalPaths = Effect.fn("LocalDaemon.resolveLocalPaths")(function* (
  dataDir?: string | undefined,
) {
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  const homeDir = yield* HostProcess.HomeDirectory;
  const root = nonEmptyTrimmed(dataDir) ?? resolveLocalStateDir(env, homeDir, path);
  return pathsForRoot(root, path);
});

export const sha256Hex = (value: string): string =>
  NodeCrypto.createHash("sha256").update(value, "utf8").digest("hex");

export const generateRandomToken = (bytes = 32): string =>
  NodeCrypto.randomBytes(bytes).toString("hex");

export interface LocalDaemonHubConfigOptions {
  readonly paths: LocalPaths;
  readonly port: number;
  readonly adminToken: string;
  readonly agentToken: string;
  readonly platform: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly agentDeviceBin?: string | undefined;
  readonly pathApi: Path.Path;
}

/**
 * Build loopback embedded hub + local agent configs; defaults macOS `ios_sim.device_set`
 * to `<root>/ios/devices` unless `FARM_IOS_DEVICE_SET` overrides it.
 */
export const localDaemonHubConfig = (
  options: LocalDaemonHubConfigOptions,
): LocalDaemonConfigBundle => {
  const listen = `127.0.0.1:${options.port}`;
  const hubUrl = `http://${listen}`;
  const wsUrl = `ws://${listen}`;
  const env = options.env ?? {};
  const isMac = options.platform === "darwin";
  const iosDeviceSet = nonEmptyTrimmed(env.FARM_IOS_DEVICE_SET) ?? options.paths.iosSet;
  const pathEnv = nonEmptyTrimmed(env.PATH) ?? "/usr/local/bin:/usr/bin:/bin";

  const hub: LocalHubConfigShape = {
    listen,
    db: options.paths.dbPath,
    adb_port_base: 15001,
    tailscale_socket: "",
    public_url: hubUrl,
    admins: ["local"],
    allow_users: [],
    allow_tags: [],
    default_minutes: 60,
    max_minutes_user: 1440,
    max_minutes_ci: 1440,
    max_leases_user: 64,
    max_leases_ci: 64,
    sticky_days: 14,
    expire_every_secs: 10,
    agents: [
      {
        id: "local",
        token_sha256: sha256Hex(options.agentToken),
      },
    ],
    tokens: [
      {
        name: "local",
        sha256: sha256Hex(options.adminToken),
        admin: true,
        role: "admin",
        max_leases: 64,
        max_minutes: 1440,
      },
    ],
    tailnet_only: true,
  };

  const agent: LocalAgentConfigShape = {
    hub: wsUrl,
    id: "local",
    token: options.agentToken,
    android: { enabled: true },
    android_emu: {
      enabled: true,
      avd_home: undefined,
      crash_db_dir: options.paths.androidHome,
    },
    ios: isMac ? { enabled: true, real: true, vphone: false } : undefined,
    ios_sim: isMac
      ? {
          enabled: true,
          device_set: iosDeviceSet,
          baselines_dir: options.paths.baselinesDir,
          seeds_dir: options.paths.seedsDir,
        }
      : undefined,
    agent_device:
      options.agentDeviceBin !== undefined
        ? {
            bin: options.agentDeviceBin,
            path: pathEnv,
            state_root: options.pathApi.join(options.paths.root, "agent-device", "state"),
            log_dir: options.pathApi.join(options.paths.root, "agent-device", "logs"),
            port_base: 4800,
          }
        : undefined,
    tags: ["local"],
  };

  return {
    hubUrl,
    wsUrl,
    adminToken: options.adminToken,
    agentToken: options.agentToken,
    hub,
    agent,
  };
};

export const isPidAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return typeof error === "object" && error !== null && "code" in error && error.code === "EPERM";
  }
};

const sendSignal = (pid: number, signal: NodeJS.Signals): boolean => {
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
};

const readTrimmedOptional = Effect.fnUntraced(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(filePath).pipe(
    Effect.map((raw) => nonEmptyTrimmed(raw)),
    Effect.orElseSucceed(() => undefined),
  );
});

export const readDaemonPid = Effect.fn("LocalDaemon.readDaemonPid")(function* (paths: LocalPaths) {
  const raw = yield* readTrimmedOptional(paths.pidFile);
  if (raw === undefined || !/^\d+$/.test(raw)) return undefined;
  const pid = Number(raw);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
});

export const isLocalDaemonRunning = Effect.fn("LocalDaemon.isLocalDaemonRunning")(function* (
  paths: LocalPaths,
) {
  const pid = yield* readDaemonPid(paths);
  return pid !== undefined && isPidAlive(pid);
});

const probeHealthz = Effect.fnUntraced(function* (url: string) {
  const http = yield* HttpClient.HttpClient;
  const endpoint = `${url.replace(/\/+$/, "")}/healthz`;
  return yield* http.execute(HttpClientRequest.get(endpoint)).pipe(
    Effect.map((resp) => resp.status >= 200 && resp.status < 300),
    Effect.timeoutOrElse({
      duration: Duration.seconds(2),
      orElse: () => Effect.succeed(false),
    }),
    Effect.orElseSucceed(() => false),
  );
});

export interface EnsureLocalDaemonOptions {
  readonly timeout?: Duration.Input | undefined;
  readonly pollInterval?: Duration.Input | undefined;
  readonly spawnCommand?:
    | {
        readonly executable: string;
        readonly prefixArgs?: ReadonlyArray<string> | undefined;
      }
    | undefined;
}

const spawnDetachedWithLogFd = (
  executable: string,
  args: ReadonlyArray<string>,
  logFile: string,
): void => {
  const logFd = NodeFS.openSync(logFile, "a", 0o600);
  try {
    const child = NodeChildProcess.spawn(executable, args, {
      detached: true,
      stdio: ["ignore", logFd, logFd],
    });
    child.unref();
  } finally {
    NodeFS.closeSync(logFd);
  }
};

const spawnDetachedDaemon = Effect.fn("LocalDaemon.spawnDetachedDaemon")(function* (
  paths: LocalPaths,
  override?: EnsureLocalDaemonOptions["spawnCommand"],
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(paths.root, { recursive: true }).pipe(
    Effect.mapError(
      (cause) =>
        new LocalDaemonError({
          operation: "spawn",
          reason: `failed to create local daemon directory ${paths.root}`,
          cause,
        }),
    ),
  );

  const execPath = yield* HostProcess.ExecutablePath;
  const argv = yield* HostProcess.Arguments;
  const isExe = yield* HostProcess.IsExecutable;

  const executable = override?.executable ?? execPath;
  const prefixArgs =
    override?.prefixArgs !== undefined
      ? [...override.prefixArgs]
      : !isExe && argv[1] !== undefined
        ? [argv[1]]
        : [];
  const args = [...prefixArgs, "daemon", "serve", "--data-dir", paths.root];

  yield* Effect.try({
    try: () => spawnDetachedWithLogFd(executable, args, paths.logFile),
    catch: (cause) =>
      new LocalDaemonError({
        operation: "spawn",
        reason: `failed to spawn local farm daemon (${executable})`,
        cause,
      }),
  });
});

export const ensureLocalDaemon = Effect.fn("LocalDaemon.ensureLocalDaemon")(function* (
  paths: LocalPaths,
  options?: EnsureLocalDaemonOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const existingUrl = yield* readTrimmedOptional(paths.urlFile);
  const existingToken = yield* readTrimmedOptional(paths.tokenFile);
  if (existingUrl !== undefined && existingToken !== undefined) {
    if (yield* probeHealthz(existingUrl)) {
      return { hubUrl: existingUrl, token: existingToken };
    }
  }

  const running = yield* isLocalDaemonRunning(paths);
  if (!running) {
    yield* fs.remove(paths.pidFile, { force: true }).pipe(Effect.ignore);
    yield* fs.remove(paths.urlFile, { force: true }).pipe(Effect.ignore);
    yield* spawnDetachedDaemon(paths, options?.spawnCommand);
  }

  const checkOnce = Effect.gen(function* () {
    const url = yield* readTrimmedOptional(paths.urlFile);
    const token = yield* readTrimmedOptional(paths.tokenFile);
    if (url !== undefined && token !== undefined && (yield* probeHealthz(url))) {
      return Option.some({ hubUrl: url, token });
    }
    return Option.none<{ readonly hubUrl: string; readonly token: string }>();
  });

  const pollInterval = options?.pollInterval ?? Duration.millis(150);
  const timeout = options?.timeout ?? Duration.seconds(20);

  const ready = yield* checkOnce.pipe(
    Effect.repeat({
      schedule: Schedule.spaced(pollInterval),
      until: Option.isSome,
    }),
    Effect.timeoutOrElse({
      duration: timeout,
      orElse: () => Effect.succeedNone,
    }),
  );

  if (Option.isNone(ready)) {
    return yield* new LocalDaemonError({
      operation: "timeout",
      reason: `local farm daemon did not become healthy within 20s (inspect ${paths.logFile})`,
    });
  }
  return ready.value;
});

export const writeLocalToken = Effect.fn("LocalDaemon.writeLocalToken")(function* (
  paths: LocalPaths,
  token: string,
) {
  yield* ConfigStore.writeFileAtomic(paths.tokenFile, `${token}\n`, { mode: 0o600 }).pipe(
    Effect.mapError(
      (cause) =>
        new LocalDaemonError({
          operation: "io",
          reason: `failed to write local token at ${paths.tokenFile}`,
          cause,
        }),
    ),
  );
});

export const stopLocalDaemon = Effect.fn("LocalDaemon.stopLocalDaemon")(function* (
  paths: LocalPaths,
) {
  const fs = yield* FileSystem.FileSystem;
  const pid = yield* readDaemonPid(paths);
  if (pid === undefined || !isPidAlive(pid)) {
    yield* fs.remove(paths.pidFile, { force: true }).pipe(Effect.ignore);
    yield* fs.remove(paths.urlFile, { force: true }).pipe(Effect.ignore);
    return false;
  }

  sendSignal(pid, "SIGTERM");

  const exitedGracefully = yield* Effect.sync(() => !isPidAlive(pid)).pipe(
    Effect.repeat({
      schedule: Schedule.spaced(Duration.millis(100)),
      until: (dead) => dead,
    }),
    Effect.timeoutOrElse({
      duration: Duration.seconds(5),
      orElse: () => Effect.succeed(false),
    }),
  );

  if (!exitedGracefully && isPidAlive(pid)) {
    sendSignal(pid, "SIGKILL");
    yield* Effect.sleep(Duration.millis(200));
  }

  yield* fs.remove(paths.pidFile, { force: true }).pipe(Effect.ignore);
  yield* fs.remove(paths.urlFile, { force: true }).pipe(Effect.ignore);
  return true;
});

export const getLocalDaemonStatus = Effect.fn("LocalDaemon.getLocalDaemonStatus")(function* (
  paths: LocalPaths,
) {
  const rawPid = yield* readDaemonPid(paths);
  const pid = rawPid !== undefined && isPidAlive(rawPid) ? rawPid : undefined;
  const url = yield* readTrimmedOptional(paths.urlFile);
  const healthy = url !== undefined ? yield* probeHealthz(url) : false;
  const running = pid !== undefined || healthy;
  return {
    running,
    pid,
    hub_url: running ? url : undefined,
    data_dir: paths.root,
    log_file: paths.logFile,
  } satisfies LocalDaemonStatus;
});

export const readLocalDaemonLogs = Effect.fn("LocalDaemon.readLocalDaemonLogs")(function* (
  paths: LocalPaths,
  lines = 100,
) {
  const fs = yield* FileSystem.FileSystem;
  const raw = yield* fs.readFileString(paths.logFile).pipe(
    Effect.asSome,
    Effect.catchIf(
      (err) => err.reason._tag === "NotFound",
      () => Effect.succeedNone,
    ),
    Effect.mapError(
      (cause) =>
        new LocalDaemonError({
          operation: "io",
          reason: `failed to read daemon logs at ${paths.logFile}`,
          cause,
        }),
    ),
  );
  if (Option.isNone(raw)) return "";
  const allLines = raw.value.split(/\r?\n/);
  if (allLines.length > 0 && allLines[allLines.length - 1] === "") {
    allLines.pop();
  }
  const keep = Math.max(1, Math.trunc(lines));
  return allLines.slice(-keep).join("\n");
});

export class LocalDaemon extends Context.Service<
  LocalDaemon,
  {
    readonly paths: (dataDir?: string | undefined) => Effect.Effect<LocalPaths>;
    readonly ensureStarted: (
      paths: LocalPaths,
      options?: EnsureLocalDaemonOptions,
    ) => Effect.Effect<{ readonly hubUrl: string; readonly token: string }, LocalDaemonError>;
    readonly stop: (paths: LocalPaths) => Effect.Effect<boolean>;
    readonly status: (paths: LocalPaths) => Effect.Effect<LocalDaemonStatus>;
    readonly readLogs: (
      paths: LocalPaths,
      lines?: number,
    ) => Effect.Effect<string, LocalDaemonError>;
  }
>()("@onicode/devicefarm-core/client/LocalDaemon") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;

  return LocalDaemon.of({
    paths: Effect.fn("LocalDaemon.paths")((dataDir?: string | undefined) =>
      resolveLocalPaths(dataDir).pipe(Effect.provideService(Path.Path, path)),
    ),
    ensureStarted: Effect.fn("LocalDaemon.ensureStarted")(
      (paths: LocalPaths, options?: EnsureLocalDaemonOptions) =>
        ensureLocalDaemon(paths, options).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(HttpClient.HttpClient, http),
        ),
    ),
    stop: Effect.fn("LocalDaemon.stop")((paths: LocalPaths) =>
      stopLocalDaemon(paths).pipe(Effect.provideService(FileSystem.FileSystem, fs)),
    ),
    status: Effect.fn("LocalDaemon.status")((paths: LocalPaths) =>
      getLocalDaemonStatus(paths).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(HttpClient.HttpClient, http),
      ),
    ),
    readLogs: Effect.fn("LocalDaemon.readLogs")((paths: LocalPaths, lines?: number) =>
      readLocalDaemonLogs(paths, lines).pipe(Effect.provideService(FileSystem.FileSystem, fs)),
    ),
  });
});

export const layer = Layer.effect(LocalDaemon, make);
