// oxlint-disable-next-line effecttsgo/node-builtin-import -- generating per-lease proxy auth tokens requires node:crypto
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";

import * as HostProcess from "@onicode/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import type { DeviceInfo } from "@onicode/devicefarm-contracts/domain";

import type { AgentDeviceConfig } from "./AgentConfig.ts";
import * as CommandRunner from "./CommandRunner.ts";

const PORT_SPAN = 200;
const STARTUP_TIMEOUT_MS = 60_000;
export const HEALTH_POLL_INITIAL_MS = 50;
export const HEALTH_POLL_MAX_MS = 1_000;

const VPHONE_STRIPPED_SIGNING_ENV_KEYS = [
  "AGENT_DEVICE_IOS_TEAM_ID",
  "AGENT_DEVICE_IOS_PROVISIONING_PROFILE",
  "AGENT_DEVICE_IOS_SIGNING_IDENTITY",
] as const;

export const nextHealthPollDelayMs = (currentMs: number): number =>
  Math.min(HEALTH_POLL_MAX_MS, Math.max(HEALTH_POLL_INITIAL_MS, currentMs * 2));

/**
 * Builds the `agent-device` child process env. For `vphone`, strips physical Apple Team signing
 * vars and isolates `AGENT_DEVICE_IOS_RUNNER_DERIVED_PATH` before applying `virtual_env`.
 */
export const buildProxyEnv = (options: {
  readonly config: Pick<AgentDeviceConfig, "env" | "virtual_env" | "state_root">;
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
  readonly pathEnv: string;
  readonly device?: Pick<DeviceInfo, "driver"> | undefined;
  readonly stateDir?: string | undefined;
  readonly pathApi: Pick<Path.Path, "join" | "dirname">;
}): Record<string, string> => {
  const result: Record<string, string> = {
    HOME: options.hostEnv.HOME ?? "",
    USER: options.hostEnv.USER ?? "",
    PATH: options.pathEnv,
    ...(options.hostEnv.TMPDIR !== undefined && options.hostEnv.TMPDIR !== ""
      ? { TMPDIR: options.hostEnv.TMPDIR }
      : {}),
    ...(options.hostEnv.LANG !== undefined && options.hostEnv.LANG !== ""
      ? { LANG: options.hostEnv.LANG }
      : {}),
    ...options.config.env,
  };
  if (options.device?.driver === "vphone") {
    for (const key of VPHONE_STRIPPED_SIGNING_ENV_KEYS) {
      delete result[key];
    }
    const derivedRoot =
      options.config.state_root.trim() !== ""
        ? options.config.state_root
        : options.stateDir !== undefined
          ? options.pathApi.dirname(options.stateDir)
          : "";
    if (derivedRoot !== "") {
      result.AGENT_DEVICE_IOS_RUNNER_DERIVED_PATH = options.pathApi.join(
        derivedRoot,
        "apple-runner-vphone",
      );
    }
    const bundleId = result.AGENT_DEVICE_IOS_BUNDLE_ID?.trim();
    if (bundleId !== undefined && bundleId !== "" && !bundleId.endsWith(".vphone")) {
      result.AGENT_DEVICE_IOS_BUNDLE_ID = `${bundleId}.vphone`;
    }
    Object.assign(result, options.config.virtual_env);
  }
  return result;
};

export class AgentDeviceProcessError extends Schema.TaggedError<AgentDeviceProcessError>()(
  "AgentDeviceProcessError",
  {
    operation: Schema.Literals(["port", "start", "timeout"]),
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export interface AgentDeviceManager {
  readonly version: Effect.Effect<string | undefined>;
  readonly cleanupStale: Effect.Effect<void>;
  readonly port: (leaseId: string) => Effect.Effect<number | undefined>;
  readonly token: (leaseId: string) => Effect.Effect<string | undefined>;
  readonly start: (
    leaseId: string,
    device: DeviceInfo,
  ) => Effect.Effect<string, AgentDeviceProcessError>;
  readonly stop: (leaseId: string) => Effect.Effect<void>;
  readonly stopAll: Effect.Effect<void>;
}

interface RunningProxy {
  readonly pid: number;
  readonly port: number;
  readonly token: string;
  readonly stateDir: string;
  readonly pathEnv: string;
}

/** Sanitizes a device id into a single safe path component. */
export const sanitizeId = (id: string): string => id.replace(/[^A-Za-z0-9.-]/g, "_");

export const parseAgentDeviceVersion = (stdout: string): string | undefined => {
  const trimmed = stdout.trim();
  return trimmed === "" ? undefined : trimmed;
};

const canBind = (port: number): Effect.Effect<boolean> =>
  Effect.callback<boolean>((resume) => {
    const server = NodeNet.createServer();
    server.once("error", () => resume(Effect.succeed(false)));
    server.listen({ port, host: "127.0.0.1", exclusive: true }, () => {
      server.close(() => resume(Effect.succeed(true)));
    });
    return Effect.sync(() => void server.close());
  });

const isDirectory = (fs: FileSystem.FileSystem, target: string) =>
  fs.stat(target).pipe(
    Effect.map((info) => info.type === "Directory"),
    Effect.orElseSucceed(() => false),
  );

/** Manages one loopback `agent-device proxy` per lease with per-device reusable state directories. */
export const make = Effect.fn("AgentDeviceProcess.make")(function* (config: AgentDeviceConfig) {
  const runner = yield* CommandRunner.CommandRunner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const env = yield* HostProcess.Environment;

  const procs = new Map<string, RunningProxy>();
  const reservedPorts = new Set<number>();
  const portLock = yield* Semaphore.make(1);

  const baseEnv = (
    pathEnv: string,
    device?: Pick<DeviceInfo, "driver">,
    stateDir?: string,
  ): Readonly<Record<string, string>> =>
    buildProxyEnv({
      config,
      hostEnv: env,
      pathEnv,
      device,
      stateDir,
      pathApi: path,
    });

  const version = Effect.gen(function* () {
    const out = yield* Effect.option(
      runner.run({
        program: config.bin,
        args: ["--version"],
        env: baseEnv(config.path),
        envClear: true,
        timeout: Duration.seconds(5),
      }),
    );
    if (out._tag === "None" || !CommandRunner.succeeded(out.value)) return undefined;
    return parseAgentDeviceVersion(CommandRunner.stdoutText(out.value));
  }).pipe(Effect.withSpan("AgentDeviceProcess.version"));

  // Covered by cleanupStale / start / stop's enclosing span.
  const daemonStop = Effect.fnUntraced(function* (stateDir: string, pathEnv: string) {
    if (!(yield* isDirectory(fs, stateDir))) return;
    yield* Effect.ignore(
      runner.run({
        program: config.bin,
        args: ["daemon", "stop", "--clean", "--state-dir", stateDir],
        env: baseEnv(pathEnv),
        envClear: true,
        timeout: Duration.seconds(120),
      }),
    );
    yield* Effect.ignore(
      fs.remove(path.join(stateDir, "sessions"), { recursive: true, force: true }),
    );
  });

  const cleanupStale = Effect.gen(function* () {
    const entries = yield* fs
      .readDirectory(config.state_root)
      .pipe(Effect.orElseSucceed((): Array<string> => []));
    for (const entry of entries) {
      const dir = path.join(config.state_root, entry);
      const pidFile = path.join(dir, "farm-proxy.pid");
      const rawPid = yield* Effect.option(fs.readFileString(pidFile));
      if (rawPid._tag === "None") continue;
      const pid = Number.parseInt(rawPid.value.trim(), 10);
      if (Number.isSafeInteger(pid) && pid > 0) {
        yield* runner.killGroup(pid, "SIGTERM");
      }
      yield* Effect.ignore(fs.remove(pidFile, { force: true }));
      const pathEnv = yield* fs
        .readFileString(path.join(dir, "farm-proxy.path"))
        .pipe(Effect.orElseSucceed(() => config.path));
      yield* daemonStop(dir, pathEnv.trim());
    }
  }).pipe(Effect.withSpan("AgentDeviceProcess.cleanupStale"));

  const stop = Effect.fn("AgentDeviceProcess.stop")(function* (leaseId: string) {
    const running = procs.get(leaseId);
    if (running === undefined) return;
    procs.delete(leaseId);
    yield* Effect.gen(function* () {
      if (running.pid > 0) {
        yield* runner.killGroup(running.pid, "SIGTERM");
      }
      yield* Effect.ignore(
        fs.remove(path.join(running.stateDir, "farm-proxy.pid"), { force: true }),
      );
      yield* daemonStop(running.stateDir, running.pathEnv);
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          reservedPorts.delete(running.port);
        }),
      ),
    );
  });

  const stopAll = Effect.gen(function* () {
    for (const leaseId of Array.from(procs.keys())) {
      yield* stop(leaseId);
    }
  }).pipe(Effect.withSpan("AgentDeviceProcess.stopAll"));

  // Covered by AgentDeviceProcess.start's enclosing span.
  const reserveFreePort = Effect.fnUntraced(function* () {
    return yield* portLock.withPermit(
      Effect.gen(function* () {
        const used = new Set([...procs.values()].map((proc) => proc.port));
        const maxPort = Math.min(0xffff, config.port_base + PORT_SPAN - 1);
        for (let port = config.port_base; port <= maxPort; port += 1) {
          if (!used.has(port) && !reservedPorts.has(port) && (yield* canBind(port))) {
            reservedPorts.add(port);
            return port;
          }
        }
        return yield* new AgentDeviceProcessError({
          operation: "port",
          detail: "no free port for agent-device",
        });
      }),
    );
  });

  const start = Effect.fn("AgentDeviceProcess.start")(function* (
    leaseId: string,
    device: DeviceInfo,
  ) {
    yield* stop(leaseId);
    const port = yield* reserveFreePort();

    return yield* Effect.gen(function* () {
      const token = yield* Effect.sync(() => NodeCrypto.randomBytes(24).toString("hex"));
      const safeId = sanitizeId(device.id);
      const stateDir = path.join(config.state_root, safeId);
      yield* fs.makeDirectory(stateDir, { recursive: true }).pipe(
        Effect.mapError(
          (cause) =>
            new AgentDeviceProcessError({
              operation: "start",
              detail: `create state dir ${stateDir}`,
              cause,
            }),
        ),
      );

      const pathEnv =
        config.virtual_path_prefix !== undefined &&
        device.platform === "ios" &&
        device.kind === "virtual"
          ? `${config.virtual_path_prefix}:${config.path}`
          : config.path;

      const proxyEnv = baseEnv(pathEnv, device, stateDir);
      yield* daemonStop(stateDir, pathEnv);
      yield* fs.makeDirectory(config.log_dir, { recursive: true }).pipe(
        Effect.mapError(
          (cause) =>
            new AgentDeviceProcessError({
              operation: "start",
              detail: `create log dir ${config.log_dir}`,
              cause,
            }),
        ),
      );
      const logFile = path.join(config.log_dir, `ad-${safeId}.log`);
      const pid = yield* runner
        .spawnDetached({
          program: config.bin,
          args: [
            "proxy",
            "--host",
            "127.0.0.1",
            "--port",
            String(port),
            "--daemon-auth-token",
            token,
            "--state-dir",
            stateDir,
          ],
          env: proxyEnv,
          envClear: true,
          cwd: config.cwd,
          logFile,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new AgentDeviceProcessError({
                operation: "start",
                detail: `spawn agent-device proxy: ${cause.message}`,
                cause,
              }),
          ),
        );

      procs.set(leaseId, { pid, port, token, stateDir, pathEnv });
      yield* Effect.ignore(fs.writeFileString(path.join(stateDir, "farm-proxy.pid"), String(pid)));
      yield* Effect.ignore(fs.writeFileString(path.join(stateDir, "farm-proxy.path"), pathEnv));

      const deadline = (yield* Clock.currentTimeMillis) + STARTUP_TIMEOUT_MS;
      const probeHealth = http
        .execute(HttpClientRequest.get(`http://127.0.0.1:${port}/health`))
        .pipe(
          Effect.map((response) => response.status >= 200 && response.status < 300),
          Effect.timeoutOrElse({
            duration: Duration.seconds(5),
            orElse: () => Effect.succeed(false),
          }),
          Effect.orElseSucceed(() => false),
        );

      let pollDelayMs = HEALTH_POLL_INITIAL_MS;
      while ((yield* Clock.currentTimeMillis) < deadline) {
        if (yield* probeHealth) return token;
        const remainingMs = deadline - (yield* Clock.currentTimeMillis);
        if (remainingMs <= 0) break;
        yield* Effect.sleep(Duration.millis(Math.min(pollDelayMs, remainingMs)));
        pollDelayMs = nextHealthPollDelayMs(pollDelayMs);
      }
      return yield* new AgentDeviceProcessError({
        operation: "timeout",
        detail: `agent-device proxy did not start (log ${logFile})`,
      });
    }).pipe(
      Effect.onExit((exit) => {
        if (Exit.isSuccess(exit)) return Effect.void;
        if (procs.get(leaseId)?.port === port) {
          return stop(leaseId);
        }
        return Effect.sync(() => {
          reservedPorts.delete(port);
        });
      }),
    );
  });

  return {
    version,
    cleanupStale,
    port: (leaseId: string) => Effect.sync(() => procs.get(leaseId)?.port),
    token: (leaseId: string) => Effect.sync(() => procs.get(leaseId)?.token),
    start,
    stop,
    stopAll,
  } satisfies AgentDeviceManager;
});
