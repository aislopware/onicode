#!/usr/bin/env node

import * as NodeOS from "node:os";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@onicode/shared/Net";
import { resolveGitWorktreePath, resolveWorktreeOniHome } from "@onicode/shared/devHome";
import * as HostProcess from "@onicode/shared/HostProcess";
import { resolveSpawnCommand } from "@onicode/shared/shell";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Hash from "effect/Hash";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag } from "effect/cli";
import { ChildProcess } from "effect/process";

import { defaultDevMemoryLimitBytes, enforceDevMemoryLimit } from "./lib/dev-memory-limit.ts";
import { acquireDevRunnerLock } from "./lib/dev-runner-lock.ts";
import { loadRepoEnv } from "./lib/public-config.ts";

Object.assign(process.env, loadRepoEnv());

const BASE_SERVER_PORT = 13773;
const BASE_WEB_PORT = 5733;
// Clear of common CDP ports such as 9222 and 9333 that a developer's own browser may hold.
const BASE_DEBUG_PORT = 19222;
const MAX_HASH_OFFSET = 3000;
// Chromium refuses these (ERR_UNSAFE_PORT); kRestrictedPorts in net/base/port_util.cc, unprivileged ones.
const CHROMIUM_RESTRICTED_PORTS = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697,
  10080,
]);
const MAX_PORT = 65535;
const DESKTOP_DEV_LOOPBACK_HOST = "127.0.0.1";
// Dev binds loopback; other interfaces cannot establish port availability.
const DEV_PORT_PROBE_HOSTS = ["127.0.0.1", "::1"] as const;
// Migration prunes after copying, so large sources also need an automatic-seeding limit.
const LARGE_DEV_DATABASE_BYTES = 500 * 1024 * 1024;

export const DEFAULT_ONICODE_HOME = Effect.map(Effect.service(Path.Path), (path) =>
  path.join(NodeOS.homedir(), ".onicode"),
);

const MODE_ARGS = {
  // The desktop task depends on the server build; Electron starts that server itself.
  dev: ["run", "--filter=@onicode/desktop", "--filter=@onicode/web", "dev"],
  // The server alone, for the mobile app and CLI work.
  "dev:server": ["run", "--filter=onicode", "dev"],
} as const satisfies Record<string, ReadonlyArray<string>>;

type DevMode = keyof typeof MODE_ARGS;
// Only the backend port honors --host/ONICODE_HOST; the others stay loopback.
type PortAvailabilityCheck<R = never> = (
  port: number,
  role?: "server" | "loopback",
) => Effect.Effect<boolean, NetService.NetListenError, R>;

const DEV_RUNNER_MODES = Object.keys(MODE_ARGS) as Array<DevMode>;

export class DevRunnerConfigurationError extends Schema.TaggedError<DevRunnerConfigurationError>()(
  "DevRunnerConfigurationError",
  {
    configKeys: Schema.Array(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to read dev-runner configuration: ${this.configKeys.join(", ")}.`;
  }
}

export class DevRunnerInvalidPortOffsetError extends Schema.TaggedError<DevRunnerInvalidPortOffsetError>()(
  "DevRunnerInvalidPortOffsetError",
  {
    configKey: Schema.Literal("ONICODE_PORT_OFFSET"),
    portOffset: Schema.Number,
    minimum: Schema.Number,
  },
) {
  override get message(): string {
    return `${this.configKey} must be at least ${this.minimum}; received ${this.portOffset}.`;
  }
}

export class DevRunnerPortExhaustedError extends Schema.TaggedError<DevRunnerPortExhaustedError>()(
  "DevRunnerPortExhaustedError",
  {
    startOffset: Schema.Number,
    requireServerPort: Schema.Boolean,
    requireWebPort: Schema.Boolean,
    baseServerPort: Schema.Number,
    baseWebPort: Schema.Number,
    maximumPort: Schema.Number,
  },
) {
  override get message(): string {
    return `No required dev ports were available from offset ${this.startOffset} through maximum port ${this.maximumPort}.`;
  }
}

export class DevRunnerProcessError extends Schema.TaggedError<DevRunnerProcessError>()(
  "DevRunnerProcessError",
  {
    operation: Schema.Literals(["spawn", "wait-for-exit"]),
    mode: Schema.Literals(["dev", "dev:server"]),
    executable: Schema.Literal("vp"),
    argumentCount: Schema.Number,
    shell: Schema.Boolean,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Dev-runner process operation "${this.operation}" failed for mode "${this.mode}".`;
  }
}

export class DevRunnerProcessExitError extends Schema.TaggedError<DevRunnerProcessExitError>()(
  "DevRunnerProcessExitError",
  {
    mode: Schema.Literals(["dev", "dev:server"]),
    executable: Schema.Literal("vp"),
    argumentCount: Schema.Number,
    shell: Schema.Boolean,
    exitCode: Schema.Number,
  },
) {
  override get message(): string {
    return `Dev-runner process exited with code ${this.exitCode} in mode "${this.mode}".`;
  }
}

const optionalStringConfig = (name: string): Config.Config<string | undefined> =>
  Config.String(name).pipe(
    Config.option,
    Config.map((value) => Option.getOrUndefined(value)),
  );
const optionalBooleanConfig = (name: string): Config.Config<boolean | undefined> =>
  Config.Boolean(name).pipe(
    Config.option,
    Config.map((value) => Option.getOrUndefined(value)),
  );
const optionalIntegerConfig = (name: string): Config.Config<number | undefined> =>
  Config.Int(name).pipe(
    Config.option,
    Config.map((value) => Option.getOrUndefined(value)),
  );
const OffsetConfig = Config.all({
  portOffset: optionalIntegerConfig("ONICODE_PORT_OFFSET"),
  devInstance: optionalStringConfig("ONICODE_DEV_INSTANCE"),
});

export function resolveOffset(config: {
  readonly portOffset: number | undefined;
  readonly devInstance: string | undefined;
  readonly worktreePath?: string | undefined;
}): Effect.Effect<
  { readonly offset: number; readonly source: string },
  DevRunnerInvalidPortOffsetError
> {
  if (config.portOffset !== undefined) {
    if (config.portOffset < 0) {
      return Effect.fail(
        new DevRunnerInvalidPortOffsetError({
          configKey: "ONICODE_PORT_OFFSET",
          portOffset: config.portOffset,
          minimum: 0,
        }),
      );
    }
    return Effect.succeed({
      offset: config.portOffset,
      source: `ONICODE_PORT_OFFSET=${config.portOffset}`,
    });
  }

  const seed = config.devInstance?.trim();
  if (seed) {
    if (/^\d+$/.test(seed)) {
      return Effect.succeed({
        offset: Number(seed),
        source: `numeric ONICODE_DEV_INSTANCE=${seed}`,
      });
    }

    const offset = ((Hash.string(seed) >>> 0) % MAX_HASH_OFFSET) + 1;
    return Effect.succeed({ offset, source: `hashed ONICODE_DEV_INSTANCE=${seed}` });
  }

  const worktreePath = config.worktreePath?.trim();
  if (worktreePath) {
    const offset = ((Hash.string(worktreePath) >>> 0) % MAX_HASH_OFFSET) + 1;
    return Effect.succeed({ offset, source: `worktree ${worktreePath}` });
  }

  return Effect.succeed({ offset: 0, source: "default ports" });
}

const resolveBaseDir = Effect.fn("dev-runner.resolveBaseDir")(function* (
  baseDir: string | undefined,
): Effect.fn.Return<string, never, Path.Path> {
  const path = yield* Path.Path;
  const configured = baseDir?.trim();

  if (configured === "~") {
    return yield* HostProcess.HomeDirectory;
  }
  if (configured?.startsWith("~/") || configured?.startsWith("~\\")) {
    return path.join(yield* HostProcess.HomeDirectory, configured.slice(2));
  }
  if (configured) {
    return path.resolve(configured);
  }

  return yield* DEFAULT_ONICODE_HOME;
});

interface CreateDevRunnerEnvInput {
  readonly mode: DevMode;
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly serverOffset: number;
  readonly webOffset: number;
  readonly oniHome: string | undefined;
  readonly autoBootstrapProjectFromCwd: boolean | undefined;
  readonly logWebSocketEvents: boolean | undefined;
  readonly host: string | undefined;
  readonly port: number | undefined;
  readonly devUrl: URL | undefined;
}

export const createDevRunnerEnv = Effect.fn("dev-runner.createDevRunnerEnv")(function* ({
  mode,
  baseEnv,
  serverOffset,
  webOffset,
  oniHome,
  autoBootstrapProjectFromCwd,
  logWebSocketEvents,
  host,
  port,
  devUrl,
}: CreateDevRunnerEnvInput): Effect.fn.Return<
  NodeJS.ProcessEnv,
  never,
  FileSystem.FileSystem | Path.Path
> {
  const { webPort, debugPort } = portsForOffset(webOffset);
  const serverPort = port ?? BASE_SERVER_PORT + serverOffset;
  const configuredBaseDir = oniHome?.trim() || undefined;
  const resolvedBaseDir = yield* resolveBaseDir(configuredBaseDir);

  const output: NodeJS.ProcessEnv = {
    ...baseEnv,
    ONICODE_PORT: String(serverPort),
    // The server launches Replay (dev) with this node.
    ONICODE_DEV_NODE_PATH: yield* HostProcess.ExecutablePath,
  };

  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  // Device and inode, as macOS paths can differ in case or go through a firmlink.
  const identity = (target: string) =>
    fileSystem.stat(target).pipe(
      Effect.map((info) =>
        Option.match(info.ino, { onNone: () => target, onSome: (ino) => `${info.dev}:${ino}` }),
      ),
      Effect.orElseSucceed(() => target),
    );
  // The server stores an explicit home's state in userdata, which for ~/.onicode (or a home whose
  // userdata links to its own) is the live install. Left implicit, dev state goes to ~/.onicode/dev.
  const liveHome = path.join(yield* HostProcess.HomeDirectory, ".onicode");
  const isLiveHome =
    (yield* identity(resolvedBaseDir)) === (yield* identity(liveHome)) ||
    (yield* identity(path.join(resolvedBaseDir, "userdata"))) ===
      (yield* identity(path.join(liveHome, "userdata")));
  if (configuredBaseDir !== undefined && !isLiveHome) {
    output.ONICODE_HOME = resolvedBaseDir;
  } else {
    delete output.ONICODE_HOME;
  }

  // Managed Onicode service shells leak launcher variables that make dev servers fail version checks.
  // Dev-runner servers are never launcher-managed (serviceLauncherClient.ts resolveStartup).
  delete output.ONICODE_SERVICE_LAUNCHER_CONTEXT;
  delete output.ONICODE_BOOT_SERVICE_UNIT;
  delete output.ONICODE_DESKTOP_WS_URL;

  if (mode === "dev") {
    output.PORT = String(webPort);
    output.VITE_DEV_SERVER_URL =
      devUrl?.toString() ?? `http://${DESKTOP_DEV_LOOPBACK_HOST}:${webPort}`;
    output.ONICODE_DESKTOP_REMOTE_DEBUGGING_PORT = String(debugPort);
    // Electron starts and owns the server, always on loopback, and passes it `--dev` itself.
    delete output.ONICODE_MODE;
    delete output.ONICODE_HOST;
    delete output.ONICODE_DEV;
  } else {
    output.ONICODE_MODE = "standalone";
    output.ONICODE_DEV = "1";
    delete output.VITE_DEV_SERVER_URL;
    // Agent shells inherit the parent Onicode server's bind settings; only --host widens the dev server.
    if (host !== undefined) {
      output.ONICODE_HOST = host;
    } else {
      delete output.ONICODE_HOST;
    }
  }
  delete output.ONICODE_LAN;

  if (autoBootstrapProjectFromCwd !== undefined) {
    output.ONICODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD = autoBootstrapProjectFromCwd ? "1" : "0";
  } else {
    delete output.ONICODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD;
  }

  if (logWebSocketEvents !== undefined) {
    output.ONICODE_LOG_WS_EVENTS = logWebSocketEvents ? "1" : "0";
  } else {
    delete output.ONICODE_LOG_WS_EVENTS;
  }

  return output;
});

function portsForOffset(offset: number): {
  readonly serverPort: number;
  readonly webPort: number;
  readonly debugPort: number;
} {
  return {
    serverPort: BASE_SERVER_PORT + offset,
    webPort: BASE_WEB_PORT + offset,
    debugPort: BASE_DEBUG_PORT + offset,
  };
}

export const checkPortAvailabilityOnHosts = Effect.fn("dev-runner.checkPortAvailabilityOnHosts")(
  function* <E, R>(
    port: number,
    hosts: ReadonlyArray<string>,
    canListenOnHost: (port: number, host: string) => Effect.Effect<boolean, E, R>,
  ): Effect.fn.Return<boolean, E, R> {
    for (const host of hosts) {
      if (!(yield* canListenOnHost(port, host))) {
        return false;
      }
    }

    return true;
  },
);

export function devPortProbeHosts(configuredHost: string | undefined): ReadonlyArray<string> {
  const host = configuredHost?.trim();
  if (!host || DEV_PORT_PROBE_HOSTS.includes(host as (typeof DEV_PORT_PROBE_HOSTS)[number])) {
    return DEV_PORT_PROBE_HOSTS;
  }
  return [...DEV_PORT_PROBE_HOSTS, host];
}

// Windows reserves port ranges (Hyper-V, WSL, Docker), so one port can be denied while binding
// still works.
const probePortSkippingReserved = (
  net: NetService.NetServiceShape,
  port: number,
  host: string,
): Effect.Effect<boolean, NetService.NetListenError> =>
  net.probeListenOnHost(port, host).pipe(
    Effect.catchTags({
      NetListenError: (error) =>
        error.code === "EACCES" || error.code === "EPERM"
          ? net.probeListenOnHost(0, host).pipe(
              Effect.as(false),
              Effect.mapError(() => error),
            )
          : Effect.fail(error),
    }),
  );

const makeDefaultCheckPortAvailability =
  (configuredHost: string | undefined): PortAvailabilityCheck<NetService.NetService> =>
  (port, role) =>
    Effect.gen(function* () {
      const net = yield* NetService.NetService;
      const hosts = role === "loopback" ? DEV_PORT_PROBE_HOSTS : devPortProbeHosts(configuredHost);
      return yield* checkPortAvailabilityOnHosts(port, hosts, (candidatePort, host) =>
        probePortSkippingReserved(net, candidatePort, host),
      );
    });

const defaultCheckPortAvailability = makeDefaultCheckPortAvailability(undefined);

interface FindFirstAvailableOffsetInput<R = NetService.NetService> {
  readonly startOffset: number;
  readonly requireServerPort: boolean;
  readonly requireWebPort: boolean;
  readonly checkPortAvailability?: PortAvailabilityCheck<R>;
}

export const findFirstAvailableOffset = Effect.fn("dev-runner.findFirstAvailableOffset")(function* <
  R = NetService.NetService,
>({
  startOffset,
  requireServerPort,
  requireWebPort,
  checkPortAvailability,
}: FindFirstAvailableOffsetInput<R>): Effect.fn.Return<
  number,
  DevRunnerPortExhaustedError | NetService.NetListenError,
  R
> {
  const checkPort = (checkPortAvailability ??
    defaultCheckPortAvailability) as PortAvailabilityCheck<R>;

  for (let candidate = startOffset; ; candidate += 1) {
    const { serverPort, webPort, debugPort } = portsForOffset(candidate);
    const serverPortOutOfRange = serverPort > MAX_PORT;
    const webPortOutOfRange = debugPort > MAX_PORT;

    if (
      (requireServerPort && serverPortOutOfRange) ||
      (requireWebPort && webPortOutOfRange) ||
      (!requireServerPort && !requireWebPort && (serverPortOutOfRange || webPortOutOfRange))
    ) {
      break;
    }

    if (
      (requireServerPort && CHROMIUM_RESTRICTED_PORTS.has(serverPort)) ||
      (requireWebPort &&
        (CHROMIUM_RESTRICTED_PORTS.has(webPort) || CHROMIUM_RESTRICTED_PORTS.has(debugPort)))
    ) {
      continue;
    }

    const checks: Array<Effect.Effect<boolean, NetService.NetListenError, R>> = [];
    if (requireServerPort) {
      checks.push(checkPort(serverPort, "server"));
    }
    if (requireWebPort) {
      checks.push(checkPort(webPort, "loopback"), checkPort(debugPort, "loopback"));
    }

    if (checks.length === 0) {
      return candidate;
    }

    const availability = yield* Effect.all(checks);
    if (availability.every(Boolean)) {
      return candidate;
    }
  }

  return yield* new DevRunnerPortExhaustedError({
    startOffset,
    requireServerPort,
    requireWebPort,
    baseServerPort: BASE_SERVER_PORT,
    baseWebPort: BASE_WEB_PORT,
    maximumPort: MAX_PORT,
  });
});

interface ResolveModePortOffsetsInput<R = NetService.NetService> {
  readonly mode: DevMode;
  readonly startOffset: number;
  readonly hasExplicitServerPort: boolean;
  readonly hasExplicitDevUrl: boolean;
  readonly checkPortAvailability?: PortAvailabilityCheck<R>;
}

export const resolveModePortOffsets = Effect.fn("dev-runner.resolveModePortOffsets")(function* <
  R = NetService.NetService,
>({
  mode,
  startOffset,
  hasExplicitServerPort,
  hasExplicitDevUrl,
  checkPortAvailability,
}: ResolveModePortOffsetsInput<R>): Effect.fn.Return<
  { readonly serverOffset: number; readonly webOffset: number },
  DevRunnerPortExhaustedError | NetService.NetListenError,
  R
> {
  const checkPort = (checkPortAvailability ??
    defaultCheckPortAvailability) as PortAvailabilityCheck<R>;

  if (mode === "dev:server") {
    if (hasExplicitServerPort) {
      return { serverOffset: startOffset, webOffset: startOffset };
    }

    const serverOffset = yield* findFirstAvailableOffset({
      startOffset,
      requireServerPort: true,
      requireWebPort: false,
      checkPortAvailability: checkPort,
    });
    return { serverOffset, webOffset: serverOffset };
  }

  const sharedOffset = yield* findFirstAvailableOffset({
    startOffset,
    requireServerPort: !hasExplicitServerPort,
    requireWebPort: !hasExplicitDevUrl,
    checkPortAvailability: checkPort,
  });

  return { serverOffset: sharedOffset, webOffset: sharedOffset };
});

/** Best effort: a failed first-start step warns, and dev still starts. */
const runRepoScript = Effect.fn("dev-runner.runRepoScript")(function* (
  script: string,
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
) {
  const path = yield* Path.Path;
  const repoRoot = path.dirname(import.meta.dirname);
  const exitCode = yield* ChildProcess.make(
    yield* HostProcess.ExecutablePath,
    [path.join(repoRoot, script), ...args],
    { cwd: repoRoot, stdin: "ignore", stdout: "inherit", stderr: "inherit", env, extendEnv: false },
  ).pipe(
    Effect.flatMap((child) => child.exitCode),
    Effect.scoped,
    Effect.orElseSucceed(() => -1),
  );
  if (exitCode !== 0) {
    yield* Effect.logWarning(`[dev-runner] ${script} failed; starting anyway.`);
  }
});

/**
 * The first start in a worktree seeds its empty database from a small live database,
 * builds the native resource monitor, and warms the web dependency cache. Each step
 * checks for its own output, so later starts skip it.
 */
const prepareFirstStart = Effect.fn("dev-runner.prepareFirstStart")(function* (input: {
  readonly mode: DevMode;
  readonly seed: boolean;
  readonly worktreeHome: string | undefined;
  readonly env: NodeJS.ProcessEnv;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const exists = (file: string) => fs.exists(file).pipe(Effect.orElseSucceed(() => false));

  if (input.worktreeHome !== undefined) {
    const stateDir = path.join(input.worktreeHome, "userdata");
    for (const name of ["statev2.sqlite", "state.sqlite"]) {
      const file = path.join(stateDir, name);
      const info = yield* fs.stat(file).pipe(Effect.option);
      if (Option.isSome(info) && Number(info.value.size) > LARGE_DEV_DATABASE_BYTES) {
        yield* Effect.logWarning(
          `[dev-runner] ${file} is ${Math.round(Number(info.value.size) / 1024 / 1024)} MB. With the dev server stopped, \`vp run migrate-dev-db\` rebuilds statev2.sqlite as a small copy of recent data.`,
        );
      }
    }
    const source = path.join(
      yield* HostProcess.HomeDirectory,
      ".onicode",
      "userdata",
      "statev2.sqlite",
    );
    // A V1 state.sqlite counts as data too: the server imports it only while
    // statev2.sqlite is missing, so seeding would hide it.
    if (
      input.seed &&
      !(yield* exists(path.join(stateDir, "statev2.sqlite"))) &&
      !(yield* exists(path.join(stateDir, "state.sqlite")))
    ) {
      const info = yield* fs.stat(source).pipe(Effect.option);
      if (Option.isSome(info)) {
        if (Number(info.value.size) > LARGE_DEV_DATABASE_BYTES) {
          yield* Effect.logWarning(
            `[dev-runner] ${source} exceeds 500 MiB; skipping automatic database seeding and starting with an empty database. Run \`vp run migrate-dev-db\` manually with dev stopped if needed; it may use substantial disk space before pruning.`,
          );
        } else {
          yield* Effect.logInfo(
            `[dev-runner] seeding ${input.worktreeHome} from ${source} (read-only). --no-seed or ONICODE_DEV_SEED=0 skips this.`,
          );
          yield* runRepoScript(
            "apps/server/scripts/migrate-dev-db.ts",
            ["--base-dir", input.worktreeHome, "--source", source],
            input.env,
          );
        }
      }
    }
  }

  const repoRoot = path.dirname(import.meta.dirname);
  // Dev backends load the monitor from its Cargo output, which a fresh
  // checkout or worktree does not have yet.
  const crate = path.join(repoRoot, "native/resource-monitor");
  const binary =
    (yield* HostProcess.Platform) === "win32" ? "oni-resource-monitor.exe" : "oni-resource-monitor";
  if (
    !(yield* exists(path.join(crate, "target/release", binary))) &&
    !(yield* exists(path.join(crate, "target/debug", binary)))
  ) {
    yield* Effect.logInfo("[dev-runner] building the resource monitor (first start only).");
    const exitCode = yield* ChildProcess.make(
      "cargo",
      ["build", "--locked", "--release", "--manifest-path", path.join(crate, "Cargo.toml")],
      {
        cwd: repoRoot,
        stdin: "ignore",
        stdout: "inherit",
        stderr: "inherit",
        env: input.env,
        extendEnv: false,
      },
    ).pipe(
      Effect.flatMap((child) => child.exitCode),
      Effect.scoped,
      Effect.orElseSucceed(() => -1),
    );
    if (exitCode !== 0) {
      yield* Effect.logWarning(
        "[dev-runner] could not build the resource monitor; starting without process telemetry. Install Rust and run `vp run build:resource-monitor`.",
      );
    }
  }

  if (
    input.mode !== "dev:server" &&
    !(yield* exists(path.join(repoRoot, "apps/web/node_modules/.vite/deps/_metadata.json")))
  ) {
    yield* runRepoScript("apps/web/scripts/warm-dep-cache.ts", [], input.env);
  }
});

interface DevRunnerCliInput {
  readonly mode: DevMode;
  readonly oniHome: string | undefined;
  readonly autoBootstrapProjectFromCwd: boolean | undefined;
  readonly logWebSocketEvents: boolean | undefined;
  readonly host: string | undefined;
  readonly port: number | undefined;
  readonly devUrl: URL | undefined;
  readonly dryRun: boolean;
  readonly seed?: boolean | undefined;
  readonly memoryLimitGb?: number | undefined;
  readonly runArgs: ReadonlyArray<string>;
}

export const runDevRunnerWithInput = Effect.fn("dev-runner.runDevRunnerWithInput")(function* (
  input: DevRunnerCliInput,
) {
  const { portOffset, devInstance } = yield* OffsetConfig.pipe(
    Effect.mapError(
      (cause) =>
        new DevRunnerConfigurationError({
          configKeys: ["ONICODE_PORT_OFFSET", "ONICODE_DEV_INSTANCE"],
          cause,
        }),
    ),
  );

  const worktreePath = yield* resolveGitWorktreePath(yield* HostProcess.WorkingDirectory);

  const { offset, source } = yield* resolveOffset({
    portOffset,
    devInstance,
    worktreePath,
  });

  const { serverOffset, webOffset } = yield* resolveModePortOffsets({
    mode: input.mode,
    startOffset: offset,
    hasExplicitServerPort: input.port !== undefined,
    hasExplicitDevUrl: input.devUrl !== undefined,
    checkPortAvailability: makeDefaultCheckPortAvailability(input.host),
  });

  const hostEnvironment = yield* HostProcess.Environment;
  // A dev server started inside a worktree defaults to that worktree's own
  // (gitignored) `.onicode` — see @onicode/shared/devHome for why this must
  // outrank an ambient ONICODE_HOME. `--home-dir` still wins.
  const worktreeHome = yield* resolveWorktreeOniHome(yield* HostProcess.WorkingDirectory);
  // Trim before choosing: `--home-dir ""` is not a selection, and treating it
  // as one would skip the worktree default and land on the shared home —
  // exactly the outcome this precedence exists to prevent.
  const resolvedOniHome =
    (input.oniHome?.trim() || undefined) ??
    worktreeHome ??
    (hostEnvironment.ONICODE_HOME?.trim() || undefined);
  const env = yield* createDevRunnerEnv({
    mode: input.mode,
    baseEnv: hostEnvironment,
    serverOffset,
    webOffset,
    oniHome: resolvedOniHome,
    autoBootstrapProjectFromCwd: input.autoBootstrapProjectFromCwd,
    logWebSocketEvents: input.logWebSocketEvents,
    host: input.host,
    port: input.port,
    devUrl: input.devUrl,
  });

  const selectionSuffix =
    serverOffset !== offset || webOffset !== offset
      ? ` selectedOffset(server=${serverOffset},web=${webOffset})`
      : "";
  const baseDir = env.ONICODE_HOME ?? (yield* DEFAULT_ONICODE_HOME);

  yield* Effect.logInfo(
    `[dev-runner] mode=${input.mode} source=${source}${selectionSuffix} serverPort=${String(env.ONICODE_PORT)}${
      input.mode === "dev"
        ? ` webPort=${String(env.PORT)} cdpPort=${String(env.ONICODE_DESKTOP_REMOTE_DEBUGGING_PORT)}`
        : ""
    } baseDir=${baseDir}`,
  );

  if (input.dryRun) {
    return;
  }

  // Same state directory as the server's deriveServerPaths, so a second runner never seeds it.
  const path = yield* Path.Path;
  yield* acquireDevRunnerLock(
    env.ONICODE_HOME ? path.join(env.ONICODE_HOME, "userdata") : path.join(baseDir, "dev"),
    `pid ${String(process.pid)}, ${input.mode}, server port ${String(env.ONICODE_PORT)}, web port ${String(env.PORT)}`,
  );

  yield* prepareFirstStart({
    mode: input.mode,
    seed: input.seed !== false,
    worktreeHome: baseDir === worktreeHome ? worktreeHome : undefined,
    env,
  });

  const args = [...MODE_ARGS[input.mode], ...input.runArgs];
  const spawnCommand = yield* resolveSpawnCommand("vp", args, { env });
  const processContext = {
    mode: input.mode,
    executable: "vp" as const,
    argumentCount: args.length,
    shell: spawnCommand.shell,
  } as const;
  const child = yield* ChildProcess.make(spawnCommand.command, spawnCommand.args, {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
    env,
    extendEnv: false,
    shell: spawnCommand.shell,
    // Its own process group: teardown signals the whole group, because vp
    // does not pass SIGTERM on to Vite and the server. Windows tears down with
    // taskkill /T instead, and a detached shell there leaves vp to open a
    // visible console of its own.
    detached: (yield* HostProcess.Platform) !== "win32",
    forceKillAfter: "1500 millis",
  }).pipe(
    Effect.mapError(
      (cause) =>
        new DevRunnerProcessError({
          ...processContext,
          operation: "spawn",
          cause,
        }),
    ),
  );

  const memoryLimitBytes =
    input.memoryLimitGb === undefined
      ? defaultDevMemoryLimitBytes()
      : input.memoryLimitGb * 1024 ** 3;
  const exitCode = yield* child.exitCode.pipe(
    Effect.mapError(
      (cause) =>
        new DevRunnerProcessError({
          ...processContext,
          operation: "wait-for-exit",
          cause,
        }),
    ),
    Effect.raceFirst(enforceDevMemoryLimit(memoryLimitBytes)),
  );
  if (exitCode !== 0) {
    return yield* new DevRunnerProcessExitError({
      ...processContext,
      exitCode,
    });
  }
});

const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const devRunnerCli = Command.make("dev-runner", {
  mode: Argument.Literals("mode", DEV_RUNNER_MODES).pipe(
    Argument.withDescription("Development mode to run."),
  ),
  oniHome: Flag.String("home-dir").pipe(
    Flag.withDescription(
      "Explicit Onicode data directory; runtime state is stored under userdata (equivalent to ONICODE_HOME). Inside a git worktree this defaults to that worktree's own .onicode so dev state stays off the shared home.",
    ),
    Flag.optional,
    Flag.map(Option.getOrUndefined),
  ),
  autoBootstrapProjectFromCwd: Flag.Boolean("auto-bootstrap-project-from-cwd").pipe(
    Flag.withDescription(
      "Auto-bootstrap toggle (equivalent to ONICODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD).",
    ),
    Flag.withFallbackConfig(optionalBooleanConfig("ONICODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD")),
  ),
  logWebSocketEvents: Flag.Boolean("log-websocket-events").pipe(
    Flag.withDescription("WebSocket event logging toggle (equivalent to ONICODE_LOG_WS_EVENTS)."),
    Flag.withAlias("log-ws-events"),
    Flag.withFallbackConfig(optionalBooleanConfig("ONICODE_LOG_WS_EVENTS")),
  ),
  host: Flag.String("host").pipe(
    Flag.withDescription(
      "Server host/interface override for `dev:server` (forwards to ONICODE_HOST). The desktop app always binds its server to loopback. Ambient ONICODE_HOST is ignored: agent shells inherit it from the Onicode server that spawned them.",
    ),
    Flag.optional,
    Flag.map(Option.getOrUndefined),
  ),
  port: Flag.Int("port").pipe(
    Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))),
    Flag.withDescription(
      "Server port override (forwards to ONICODE_PORT). Ambient ONICODE_PORT is ignored: agent shells inherit it from the Onicode server that spawned them.",
    ),
    Flag.optional,
    Flag.map(Option.getOrUndefined),
  ),
  devUrl: Flag.String("dev-url").pipe(
    Flag.withSchema(Schema.URLFromString),
    Flag.withDescription(
      "Renderer dev server URL override for `dev` (forwards to VITE_DEV_SERVER_URL). Ambient VITE_DEV_SERVER_URL values are ignored so a parent dev app cannot redirect the child runner.",
    ),
    Flag.optional,
    Flag.map(Option.getOrUndefined),
  ),
  dryRun: Flag.Boolean("dry-run").pipe(
    Flag.withDescription("Resolve mode/ports/env and print, but do not spawn Vite+."),
    Flag.withDefault(false),
  ),
  seed: Flag.Boolean("seed").pipe(
    Flag.withDescription(
      "Seed an empty worktree database from ~/.onicode on first start (read-only, via migrate-dev-db) if the source is at most 500 MiB. On by default; --no-seed or ONICODE_DEV_SEED=0 skips it.",
    ),
    Flag.withFallbackConfig(optionalBooleanConfig("ONICODE_DEV_SEED")),
  ),
  memoryLimitGb: Flag.Int("memory-limit-gb").pipe(
    Flag.withSchema(NonNegativeInt),
    Flag.withDescription(
      "Stop the dev server when it and its child processes use more than this many GiB of RAM plus swap (equivalent to ONICODE_DEV_MEMORY_LIMIT_GB). Defaults to half of RAM, at most 16. 0 turns it off. Linux only.",
    ),
    Flag.withFallbackConfig(
      Config.schema(NonNegativeInt, "ONICODE_DEV_MEMORY_LIMIT_GB").pipe(
        Config.option,
        Config.map(Option.getOrUndefined),
      ),
    ),
  ),
  runArgs: Argument.String("run-arg").pipe(
    Argument.withDescription("Additional Vite+ run args (pass after `--`)."),
    Argument.variadic(),
  ),
}).pipe(
  Command.withDescription("Run monorepo development modes with deterministic port/env wiring."),
  Command.withHandler((input) => runDevRunnerWithInput(input)),
);

const cliRuntimeLayer = Layer.mergeAll(
  Logger.layer([Logger.consolePretty()]),
  NodeServices.layer,
  NetService.layer,
);

if (import.meta.main) {
  Command.run(devRunnerCli, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(cliRuntimeLayer),
    NodeRuntime.runMain,
  );
}
