import * as NodeNet from "node:net";
import * as NodeOS from "node:os";

import * as HostProcess from "@onicode/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import * as SecretBrokerBinary from "./SecretBrokerBinary.ts";

const STATUS_PROBE_TIMEOUT_MS = 1_500;
const READY_TIMEOUT_MS = 5_000;
const READY_POLL_INTERVAL_MS = 75;
const MAX_RESTARTS_IN_WINDOW = 5;
const RESTART_WINDOW_MS = 60_000;
const INITIAL_RESTART_BACKOFF_MS = 500;
const MAX_RESTART_BACKOFF_MS = 5_000;
const TERMINATE_GRACE = Duration.seconds(3);
const MAX_STATUS_FRAME_BYTES = 1024 * 1024;
// macOS sockaddr_un.sun_path is strictly 104 bytes (103 chars + NUL).
const MAX_UNIX_SOCKET_PATH_BYTES = 96;

export type BrokerSupervisionMode = "isolated" | "managed" | "unavailable";

export interface BrokerSupervisorSnapshot {
  readonly mode: BrokerSupervisionMode;
  readonly socketPath: string | null;
  readonly runningVersion: string | null;
  readonly runningProtocolVersion: number | null;
  readonly runningBinarySha256: string | null;
  readonly bundledBinaryPath: string | null;
  readonly bundledBinarySha256: string | null;
  readonly shimBinaryPath: string | null;
  readonly approverBinaryPath: string | null;
  readonly upgradeRecommended: boolean;
  readonly managedPid: number | null;
  readonly lastError: string | null;
}

export interface BrokerSupervisorOptions {
  /** Override whether managed auto-start is enabled (defaults to true on macOS/Linux unless disabled via env). */
  readonly autoStart?: boolean | undefined;
  /** Override Tier B isolated socket candidates (for deterministic tests). */
  readonly isolatedSocketCandidates?: ReadonlyArray<string> | undefined;
}

export class BrokerSupervisor extends Context.Service<
  BrokerSupervisor,
  {
    readonly snapshot: Effect.Effect<BrokerSupervisorSnapshot>;
    readonly preferredSocketPath: Effect.Effect<string | undefined>;
    readonly invalidateCachedEndpoint: Effect.Effect<void>;
    readonly ensureReady: Effect.Effect<BrokerSupervisorSnapshot>;
  }
>()("onicode/secrets/BrokerSupervisor") {}

interface RawBrokerStatus {
  readonly version?: string;
  readonly protocolVersion?: number;
  readonly mode?: string;
  readonly binarySha256?: string;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", copy);
  return Buffer.from(digest).toString("hex");
}

function defaultIsolatedSocketCandidates(platform: NodeJS.Platform): ReadonlyArray<string> {
  if (platform === "darwin") {
    return ["/var/db/onicode-broker/run/control.sock", "/var/run/onicode-broker/control.sock"];
  }
  if (platform === "linux") {
    return ["/run/onicode-broker/control.sock"];
  }
  return [];
}

function probeBrokerSocketRaw(
  socketPath: string,
  signal: AbortSignal,
): Promise<RawBrokerStatus | null> {
  return new Promise((resolve) => {
    const socket = NodeNet.createConnection(socketPath);
    let settled = false;
    const finish = (value: RawBrokerStatus | null) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      socket.destroy();
      resolve(value);
    };
    const onAbort = () => finish(null);
    signal.addEventListener("abort", onAbort, { once: true });

    socket.on("error", () => finish(null));
    socket.on("close", () => finish(null));
    socket.on("connect", () => {
      const payload = Buffer.from(
        JSON.stringify({ v: 1, id: 1, method: "status", params: {} }),
        "utf8",
      );
      const frame = Buffer.allocUnsafe(4 + payload.byteLength);
      frame.writeUInt32BE(payload.byteLength, 0);
      payload.copy(frame, 4);
      socket.write(frame);
    });

    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.byteLength < 4) return;
      const expected = buffer.readUInt32BE(0);
      if (expected === 0 || expected > MAX_STATUS_FRAME_BYTES) {
        finish(null);
        return;
      }
      if (buffer.byteLength < 4 + expected) return;
      try {
        const parsed = JSON.parse(buffer.subarray(4, 4 + expected).toString("utf8")) as {
          readonly ok?: RawBrokerStatus;
        };
        finish(parsed.ok ?? null);
      } catch {
        finish(null);
      }
    });
  });
}

const probeBrokerSocket = Effect.fn("secrets.brokerSupervisor.probeBrokerSocket")(function* (
  socketPath: string,
) {
  const result = yield* Effect.tryPromise({
    try: (signal) => probeBrokerSocketRaw(socketPath, signal),
    catch: () => null,
  }).pipe(
    Effect.timeoutOption(Duration.millis(STATUS_PROBE_TIMEOUT_MS)),
    Effect.orElseSucceed(() => Option.none<RawBrokerStatus | null>()),
  );
  return Option.getOrElse(result, () => null);
});

const allocateManagedSocketPath = Effect.fn("secrets.brokerSupervisor.allocateManagedSocketPath")(
  function* (
    fs: FileSystem.FileSystem,
    path: Path.Path,
    managedStateDir: string,
    xdgRuntimeDir?: string,
  ) {
    const inStateDir = path.join(managedStateDir, "control.sock");
    if (Buffer.byteLength(inStateDir, "utf8") <= MAX_UNIX_SOCKET_PATH_BYTES) {
      return { socketDir: managedStateDir, socketPath: inStateDir, ownsSocketDir: false } as const;
    }
    // Use an unpredictable 0700 temp directory (`mkdtemp`) when `managedStateDir` would exceed
    // macOS's 104-byte `sun_path` limit, preventing local socket-path pre-creation/squatting attacks.
    const bases = [xdgRuntimeDir?.trim(), NodeOS.tmpdir(), "/tmp"].filter(
      (candidate): candidate is string => Boolean(candidate),
    );
    for (const base of bases) {
      // Reserve 18 bytes for `/ob-XXXXXX/c.sock` + safety margin.
      if (Buffer.byteLength(base, "utf8") + 20 > MAX_UNIX_SOCKET_PATH_BYTES) {
        continue;
      }
      const created = yield* fs
        .makeTempDirectory({ directory: base, prefix: "ob-" })
        .pipe(Effect.option);
      if (Option.isNone(created)) continue;
      const socketDir = created.value;
      const socketPath = path.join(socketDir, "c.sock");
      if (Buffer.byteLength(socketPath, "utf8") <= MAX_UNIX_SOCKET_PATH_BYTES) {
        yield* fs.chmod(socketDir, 0o700).pipe(Effect.ignore);
        return { socketDir, socketPath, ownsSocketDir: true } as const;
      }
      yield* fs.remove(socketDir, { recursive: true, force: true }).pipe(Effect.ignore);
    }
    const fallbackDir = yield* fs.makeTempDirectory({ directory: "/tmp", prefix: "ob-" });
    yield* fs.chmod(fallbackDir, 0o700).pipe(Effect.ignore);
    return {
      socketDir: fallbackDir,
      socketPath: path.join(fallbackDir, "c.sock"),
      ownsSocketDir: true,
    } as const;
  },
);

const computeFileSha256 = Effect.fn("secrets.brokerSupervisor.computeFileSha256")(function* (
  fs: FileSystem.FileSystem,
  filePath: string,
) {
  const bytes = yield* fs.readFile(filePath).pipe(Effect.option);
  if (Option.isNone(bytes)) return null;
  return yield* Effect.promise(() => sha256Hex(bytes.value));
});

const emptySnapshot = (): BrokerSupervisorSnapshot => ({
  mode: "unavailable",
  socketPath: null,
  runningVersion: null,
  runningProtocolVersion: null,
  runningBinarySha256: null,
  bundledBinaryPath: null,
  bundledBinarySha256: null,
  shimBinaryPath: null,
  approverBinaryPath: null,
  upgradeRecommended: false,
  managedPid: null,
  lastError: null,
});

const make = Effect.fn("secrets.brokerSupervisor.make")(function* (
  options?: BrokerSupervisorOptions,
) {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const hostEnv = yield* HostProcess.Environment;
  const binaries = yield* SecretBrokerBinary.SecretBrokerBinary;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const scope = yield* Scope.Scope;

  const stateRef = yield* Ref.make<BrokerSupervisorSnapshot>(emptySnapshot());
  const supervisorFiberRef = yield* Ref.make<Option.Option<Fiber.Fiber<void, never>>>(
    Option.none(),
  );
  const ownsManagedChildRef = yield* Ref.make<boolean>(false);
  const exhaustedUntilMsRef = yield* Ref.make<number>(0);
  const managedSocketInfoRef = yield* Ref.make<
    Option.Option<{
      readonly socketDir: string;
      readonly socketPath: string;
      readonly ownsSocketDir: boolean;
    }>
  >(Option.none());
  const ensureLock = yield* Semaphore.make(1);

  if (platform !== "darwin" && platform !== "linux") {
    return BrokerSupervisor.of({
      snapshot: Ref.get(stateRef),
      preferredSocketPath: Effect.undefined,
      invalidateCachedEndpoint: Effect.void,
      ensureReady: Ref.get(stateRef),
    });
  }

  const brokerDisabled = hostEnv.ONICODE_SECRET_BROKER_ENABLED?.trim() === "0";
  const managedSupervisorDisabled =
    brokerDisabled || hostEnv.ONICODE_BROKER_SUPERVISOR?.trim() === "0";
  const isolatedCandidates =
    options?.isolatedSocketCandidates ?? defaultIsolatedSocketCandidates(platform);
  const managedStateDir = path.join(config.stateDir, "broker");
  const activeSocketPointerPath = path.join(managedStateDir, "active.socket");

  const ensureManagedSocketInfo = Effect.gen(function* () {
    const existing = yield* Ref.get(managedSocketInfoRef);
    if (Option.isSome(existing)) return existing.value;
    const allocated = yield* allocateManagedSocketPath(
      fs,
      path,
      managedStateDir,
      hostEnv.XDG_RUNTIME_DIR,
    );
    yield* Ref.set(managedSocketInfoRef, Option.some(allocated));
    return allocated;
  });

  const recordLifecycleMetric = (
    mode: BrokerSupervisionMode,
    event: "started" | "adopted" | "restarted" | "crashed" | "version_drift" | "stopped",
  ) =>
    FeatureMetrics.count(FeatureMetrics.vaultBrokerLifecycle, { mode, event }).pipe(Effect.ignore);

  const resolveBundledMetadata = Effect.gen(function* () {
    const [brokerOutcome, shimOpt, approverOpt] = yield* Effect.all([
      binaries.resolveBroker.pipe(
        Effect.map((binaryPath) => ({ binaryPath, error: null as string | null })),
        Effect.catch((error) =>
          Effect.succeed({ binaryPath: null as string | null, error: error.message }),
        ),
      ),
      binaries.resolveShim.pipe(Effect.option),
      binaries.resolveApprover.pipe(Effect.option),
    ]);
    const bundledBinaryPath = brokerOutcome.binaryPath;
    const bundledBinarySha256 =
      bundledBinaryPath !== null ? yield* computeFileSha256(fs, bundledBinaryPath) : null;
    return {
      bundledBinaryPath,
      bundledBinaryError: brokerOutcome.error,
      bundledBinarySha256,
      shimBinaryPath: Option.getOrNull(shimOpt),
      approverBinaryPath: Option.getOrNull(approverOpt),
    };
  });

  const probeIsolated = Effect.gen(function* () {
    for (const candidate of isolatedCandidates) {
      const exists = yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false));
      if (!exists) continue;
      const status = yield* probeBrokerSocket(candidate);
      if (status !== null) {
        return Option.some({ socketPath: candidate, status });
      }
    }
    return Option.none<{
      readonly socketPath: string;
      readonly status: RawBrokerStatus;
    }>();
  });

  const waitForManagedSocket = Effect.fn("secrets.brokerSupervisor.waitForManagedSocket")(
    function* (socketPath: string) {
      const deadline = (yield* Clock.currentTimeMillis) + READY_TIMEOUT_MS;
      while ((yield* Clock.currentTimeMillis) < deadline) {
        const exists = yield* fs.exists(socketPath).pipe(Effect.orElseSucceed(() => false));
        if (exists) {
          const status = yield* probeBrokerSocket(socketPath);
          if (status !== null) {
            return Option.some(status);
          }
        }
        yield* Effect.sleep(Duration.millis(READY_POLL_INTERVAL_MS));
      }
      return Option.none<RawBrokerStatus>();
    },
  );

  const stopManagedSupervisor = Effect.gen(function* () {
    const fiber = yield* Ref.getAndSet(supervisorFiberRef, Option.none());
    const socketInfo = yield* Ref.get(managedSocketInfoRef);
    const wasOwned = yield* Ref.get(ownsManagedChildRef);
    if (Option.isSome(fiber)) {
      yield* Fiber.interrupt(fiber.value);
      const stillOwned = yield* Ref.getAndSet(ownsManagedChildRef, false);
      if (wasOwned || stillOwned) {
        if (Option.isSome(socketInfo)) {
          yield* fs.remove(socketInfo.value.socketPath, { force: true }).pipe(Effect.ignore);
        }
        yield* fs.remove(activeSocketPointerPath, { force: true }).pipe(Effect.ignore);
        yield* recordLifecycleMetric("managed", "stopped");
      }
    }
  });

  yield* Scope.addFinalizer(
    scope,
    stopManagedSupervisor.pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          const socketInfo = yield* Ref.get(managedSocketInfoRef);
          if (Option.isSome(socketInfo) && socketInfo.value.ownsSocketDir) {
            yield* fs
              .remove(socketInfo.value.socketDir, { recursive: true, force: true })
              .pipe(Effect.ignore);
          }
        }),
      ),
    ),
  );

  const startManagedLoop = Effect.fn("secrets.brokerSupervisor.startManagedLoop")(function* (
    meta: {
      readonly bundledBinaryPath: string;
      readonly bundledBinarySha256: string | null;
      readonly shimBinaryPath: string | null;
      readonly approverBinaryPath: string | null;
    },
    socketInfo: {
      readonly socketDir: string;
      readonly socketPath: string;
      readonly ownsSocketDir: boolean;
    },
    firstReady: Deferred.Deferred<BrokerSupervisorSnapshot>,
  ) {
    const { socketDir: managedSocketDir, socketPath: managedSocketPath } = socketInfo;
    const dirResult = yield* Effect.gen(function* () {
      yield* fs.makeDirectory(managedStateDir, { recursive: true, mode: 0o700 });
      yield* fs.chmod(managedStateDir, 0o700).pipe(Effect.ignore);
      if (managedSocketDir !== managedStateDir) {
        yield* fs.makeDirectory(managedSocketDir, { recursive: true, mode: 0o700 });
        yield* fs.chmod(managedSocketDir, 0o700).pipe(Effect.ignore);
      }
    }).pipe(
      Effect.as(Option.none<string>()),
      Effect.catchCause((cause) => Effect.succeedSome(Cause.pretty(cause))),
    );
    if (Option.isSome(dirResult)) {
      const failedSnapshot = yield* Ref.updateAndGet(
        stateRef,
        (prev): BrokerSupervisorSnapshot => ({
          ...prev,
          mode: "unavailable",
          socketPath: null,
          managedPid: null,
          lastError: `Failed to prepare managed broker state directory: ${dirResult.value}`,
        }),
      );
      yield* Deferred.succeed(firstReady, failedSnapshot).pipe(Effect.ignore);
      return;
    }

    const crashTimestamps: number[] = [];
    let backoffMs = INITIAL_RESTART_BACKOFF_MS;
    let restartCount = 0;

    while (true) {
      // Probe before unlinking so a second server sharing stateDir never deletes a live broker's socket.
      const pointerSocketPath = yield* fs.readFileString(activeSocketPointerPath).pipe(
        Effect.map((raw) => raw.trim()),
        Effect.map((trimmed) => (trimmed.length > 0 ? trimmed : null)),
        Effect.orElseSucceed(() => null),
      );
      const probeCandidates = [
        managedSocketPath,
        ...(pointerSocketPath !== null && pointerSocketPath !== managedSocketPath
          ? [pointerSocketPath]
          : []),
      ];
      let adoptedSocket: { readonly socketPath: string; readonly status: RawBrokerStatus } | null =
        null;
      for (const candidate of probeCandidates) {
        if (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))) {
          const status = yield* probeBrokerSocket(candidate);
          if (status !== null) {
            adoptedSocket = { socketPath: candidate, status };
            break;
          }
        }
      }
      if (adoptedSocket !== null) {
        yield* Ref.set(ownsManagedChildRef, false);
        const adoptedSnapshot: BrokerSupervisorSnapshot = {
          mode: "managed",
          socketPath: adoptedSocket.socketPath,
          runningVersion: adoptedSocket.status.version ?? null,
          runningProtocolVersion: adoptedSocket.status.protocolVersion ?? null,
          runningBinarySha256: adoptedSocket.status.binarySha256 ?? null,
          bundledBinaryPath: meta.bundledBinaryPath,
          bundledBinarySha256: meta.bundledBinarySha256,
          shimBinaryPath: meta.shimBinaryPath,
          approverBinaryPath: meta.approverBinaryPath,
          upgradeRecommended: false,
          managedPid: null,
          lastError: null,
        };
        yield* Ref.set(stateRef, adoptedSnapshot);
        yield* Deferred.succeed(firstReady, adoptedSnapshot).pipe(Effect.ignore);
        return;
      }
      yield* Ref.set(ownsManagedChildRef, true);
      yield* fs.remove(managedSocketPath, { force: true }).pipe(Effect.ignore);
      const exitCodeResult = yield* Effect.scoped(
        Effect.gen(function* () {
          const stderrTail = yield* Ref.make("");
          const handle = yield* spawner.spawn(
            ChildProcess.make(
              meta.bundledBinaryPath,
              [
                "serve",
                "--managed",
                "--exit-on-stdin-eof",
                "--state-dir",
                managedStateDir,
                "--socket",
                managedSocketPath,
              ],
              {
                // Kept open for the child's lifetime so the kernel delivers EOF to
                // `--exit-on-stdin-eof` immediately if the server dies abruptly (e.g. SIGKILL).
                stdin: "pipe",
                stdout: "ignore",
                stderr: "pipe",
                killSignal: "SIGTERM",
                forceKillAfter: TERMINATE_GRACE,
              },
            ),
          );
          yield* Stream.runForEach(Stream.decodeText(handle.stderr), (chunk) =>
            Ref.update(stderrTail, (acc) => {
              const combined = acc + chunk;
              return combined.length > 2048 ? combined.slice(-2048) : combined;
            }),
          ).pipe(Effect.ignore, Effect.forkScoped);
          const pid = Number(handle.pid);
          const readinessOutcome = yield* Effect.raceFirst(
            waitForManagedSocket(managedSocketPath).pipe(
              Effect.map((status) =>
                Option.isSome(status)
                  ? { _tag: "Ready" as const, status: status.value }
                  : { _tag: "Timeout" as const },
              ),
            ),
            handle.exitCode.pipe(Effect.map((code) => ({ _tag: "Exited" as const, code }))),
          );
          if (readinessOutcome._tag === "Ready") {
            const readyAtMs = yield* Clock.currentTimeMillis;
            const readyStatus = readinessOutcome.status;
            const readySnapshot: BrokerSupervisorSnapshot = {
              mode: "managed",
              socketPath: managedSocketPath,
              runningVersion: readyStatus.version ?? null,
              runningProtocolVersion: readyStatus.protocolVersion ?? null,
              runningBinarySha256: readyStatus.binarySha256 ?? null,
              bundledBinaryPath: meta.bundledBinaryPath,
              bundledBinarySha256: meta.bundledBinarySha256,
              shimBinaryPath: meta.shimBinaryPath,
              approverBinaryPath: meta.approverBinaryPath,
              upgradeRecommended: false,
              managedPid: pid,
              lastError: null,
            };
            yield* fs
              .writeFileString(activeSocketPointerPath, `${managedSocketPath}\n`, { mode: 0o600 })
              .pipe(Effect.ignore);
            yield* Ref.set(stateRef, readySnapshot);
            yield* Deferred.succeed(firstReady, readySnapshot).pipe(Effect.ignore);
            yield* recordLifecycleMetric("managed", restartCount === 0 ? "started" : "restarted");
            yield* Effect.logInfo("Managed secret broker is ready.", {
              component: "vault-broker-supervisor",
              pid,
              version: readyStatus.version ?? null,
            });
            const code = yield* handle.exitCode;
            // Only reset exponential backoff if the broker ran stably past the restart window.
            if ((yield* Clock.currentTimeMillis) - readyAtMs >= RESTART_WINDOW_MS) {
              backoffMs = INITIAL_RESTART_BACKOFF_MS;
            }
            return code;
          }

          if (readinessOutcome._tag === "Timeout") {
            yield* handle
              .kill({ killSignal: "SIGTERM", forceKillAfter: TERMINATE_GRACE })
              .pipe(Effect.ignore);
          }
          const detail = (yield* Ref.get(stderrTail)).trim();
          const failedSnapshot = yield* Ref.updateAndGet(
            stateRef,
            (prev): BrokerSupervisorSnapshot => ({
              ...prev,
              mode: "unavailable",
              socketPath: null,
              managedPid: null,
              lastError:
                detail.length > 0
                  ? `Managed secret broker did not become ready: ${detail}`
                  : readinessOutcome._tag === "Exited"
                    ? `Managed secret broker exited before becoming ready (code ${String(readinessOutcome.code)}).`
                    : "Managed secret broker did not become ready in time.",
            }),
          );
          yield* Deferred.succeed(firstReady, failedSnapshot).pipe(Effect.ignore);
          return readinessOutcome._tag === "Exited"
            ? readinessOutcome.code
            : ChildProcessSpawner.ExitCode(1);
        }),
      ).pipe(
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) {
            return Effect.interrupt;
          }
          const detail = Cause.pretty(cause);
          return Effect.logWarning("Managed secret broker spawn failed.", {
            component: "vault-broker-supervisor",
            detail,
          }).pipe(
            Effect.andThen(
              Ref.updateAndGet(stateRef, (prev): BrokerSupervisorSnapshot => ({
                ...prev,
                mode: "unavailable",
                socketPath: null,
                managedPid: null,
                lastError: detail,
              })),
            ),
            Effect.tap((failedSnapshot) =>
              Deferred.succeed(firstReady, failedSnapshot).pipe(Effect.ignore),
            ),
            Effect.as(ChildProcessSpawner.ExitCode(1)),
          );
        }),
      );

      const now = yield* Clock.currentTimeMillis;
      crashTimestamps.push(now);
      while (crashTimestamps.length > 0 && now - crashTimestamps[0]! > RESTART_WINDOW_MS) {
        crashTimestamps.shift();
      }

      yield* recordLifecycleMetric("managed", "crashed");
      yield* Ref.set(ownsManagedChildRef, false);
      yield* fs.remove(activeSocketPointerPath, { force: true }).pipe(Effect.ignore);
      yield* Ref.update(stateRef, (prev): BrokerSupervisorSnapshot => ({
        ...prev,
        mode: "unavailable",
        socketPath: null,
        managedPid: null,
        lastError:
          prev.lastError && prev.lastError.length > 0
            ? prev.lastError
            : `Managed secret broker exited unexpectedly (code ${String(exitCodeResult)}).`,
      }));

      if (crashTimestamps.length >= MAX_RESTARTS_IN_WINDOW) {
        yield* Ref.set(exhaustedUntilMsRef, now + RESTART_WINDOW_MS);
        yield* Effect.logError(
          "Managed secret broker exceeded crash restart budget; leaving inactive.",
          {
            component: "vault-broker-supervisor",
            restartsInWindow: crashTimestamps.length,
            exitCode: Number(exitCodeResult),
          },
        );
        return;
      }

      restartCount += 1;
      yield* Effect.sleep(Duration.millis(backoffMs));
      backoffMs = Math.min(backoffMs * 2, MAX_RESTART_BACKOFF_MS);
    }
  });

  const ensureReady: BrokerSupervisor["Service"]["ensureReady"] = ensureLock.withPermits(1)(
    Effect.gen(function* () {
      if (brokerDisabled) {
        const disabledSnapshot: BrokerSupervisorSnapshot = {
          ...emptySnapshot(),
          lastError: "Zero-exposure secret broker disabled via ONICODE_SECRET_BROKER_ENABLED=0.",
        };
        yield* Ref.set(stateRef, disabledSnapshot);
        return disabledSnapshot;
      }

      const meta = yield* resolveBundledMetadata;

      // 1. Prefer an already-running Tier B separate-UID isolated daemon.
      const isolated = yield* probeIsolated;
      if (Option.isSome(isolated)) {
        yield* stopManagedSupervisor;
        const { socketPath, status } = isolated.value;
        const runningSha = status.binarySha256 ?? null;
        const upgradeRecommended =
          meta.bundledBinarySha256 !== null &&
          runningSha !== null &&
          runningSha !== meta.bundledBinarySha256;
        const next: BrokerSupervisorSnapshot = {
          mode: "isolated",
          socketPath,
          runningVersion: status.version ?? null,
          runningProtocolVersion: status.protocolVersion ?? null,
          runningBinarySha256: runningSha,
          bundledBinaryPath: meta.bundledBinaryPath,
          bundledBinarySha256: meta.bundledBinarySha256,
          shimBinaryPath: meta.shimBinaryPath,
          approverBinaryPath: meta.approverBinaryPath,
          upgradeRecommended,
          managedPid: null,
          lastError: null,
        };
        yield* Ref.set(stateRef, next);
        yield* recordLifecycleMetric("isolated", "adopted");
        if (upgradeRecommended) {
          yield* recordLifecycleMetric("isolated", "version_drift");
          yield* Effect.logWarning(
            "Isolated secret broker binary differs from bundled version; run `sudo onicode-broker upgrade`.",
            {
              component: "vault-broker-supervisor",
              runningVersion: status.version ?? null,
              bundledBinaryPath: meta.bundledBinaryPath,
            },
          );
        }
        return next;
      }

      // If managed supervision is explicitly disabled (ONICODE_BROKER_SUPERVISOR=0), allow Tier B
      // isolated daemon adoption above, but never spawn a managed child process.
      if (managedSupervisorDisabled) {
        const unavailable: BrokerSupervisorSnapshot = {
          ...emptySnapshot(),
          bundledBinaryPath: meta.bundledBinaryPath,
          bundledBinarySha256: meta.bundledBinarySha256,
          shimBinaryPath: meta.shimBinaryPath,
          approverBinaryPath: meta.approverBinaryPath,
          lastError:
            "Managed broker supervision disabled (ONICODE_BROKER_SUPERVISOR=0) and no isolated daemon is running.",
        };
        yield* Ref.set(stateRef, unavailable);
        return unavailable;
      }

      // 2. Reuse an already-running managed broker loop for this stateDir (including during
      // crash backoff so repeated ensureReady calls do not bypass the crash restart budget),
      // or re-probe an adopted live managed socket owned by another server without tearing it down.
      const currentSnapshot = yield* Ref.get(stateRef);
      if (
        currentSnapshot.mode === "managed" &&
        currentSnapshot.managedPid === null &&
        currentSnapshot.socketPath !== null
      ) {
        const adoptedStatus = yield* probeBrokerSocket(currentSnapshot.socketPath);
        if (adoptedStatus !== null) {
          const refreshed: BrokerSupervisorSnapshot = {
            ...currentSnapshot,
            runningVersion: adoptedStatus.version ?? currentSnapshot.runningVersion,
            runningProtocolVersion:
              adoptedStatus.protocolVersion ?? currentSnapshot.runningProtocolVersion,
            runningBinarySha256: adoptedStatus.binarySha256 ?? currentSnapshot.runningBinarySha256,
            lastError: null,
          };
          yield* Ref.set(stateRef, refreshed);
          return refreshed;
        }
      }
      const existingManagedFiber = yield* Ref.get(supervisorFiberRef);
      if (Option.isSome(existingManagedFiber)) {
        const running = existingManagedFiber.value.pollUnsafe() === undefined;
        const current = yield* Ref.get(stateRef);
        if (running) {
          return current;
        }
        yield* stopManagedSupervisor;
      }

      // Respect crash-budget cooldown so persistently failing binaries do not stall every secret request.
      const exhaustedUntil = yield* Ref.get(exhaustedUntilMsRef);
      if ((yield* Clock.currentTimeMillis) < exhaustedUntil) {
        return yield* Ref.get(stateRef);
      }

      if (meta.bundledBinaryPath === null) {
        const unavailable: BrokerSupervisorSnapshot = {
          ...emptySnapshot(),
          shimBinaryPath: meta.shimBinaryPath,
          approverBinaryPath: meta.approverBinaryPath,
          lastError: meta.bundledBinaryError ?? "Bundled onicode-broker binary not found.",
        };
        yield* Ref.set(stateRef, unavailable);
        return unavailable;
      }

      const socketInfoOpt = yield* ensureManagedSocketInfo.pipe(
        Effect.map((info) => ({ ok: true as const, info })),
        Effect.catch((error) => Effect.succeed({ ok: false as const, detail: error.message })),
      );
      if (!socketInfoOpt.ok) {
        const unavailable: BrokerSupervisorSnapshot = {
          ...emptySnapshot(),
          bundledBinaryPath: meta.bundledBinaryPath,
          bundledBinarySha256: meta.bundledBinarySha256,
          shimBinaryPath: meta.shimBinaryPath,
          approverBinaryPath: meta.approverBinaryPath,
          lastError: `Failed to allocate managed broker socket path: ${socketInfoOpt.detail}`,
        };
        yield* Ref.set(stateRef, unavailable);
        return unavailable;
      }
      const socketInfo = socketInfoOpt.info;
      const firstReady = yield* Deferred.make<BrokerSupervisorSnapshot>();
      const fiber = yield* Effect.forkIn(
        startManagedLoop(
          {
            bundledBinaryPath: meta.bundledBinaryPath,
            bundledBinarySha256: meta.bundledBinarySha256,
            shimBinaryPath: meta.shimBinaryPath,
            approverBinaryPath: meta.approverBinaryPath,
          },
          socketInfo,
          firstReady,
        ).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              const owned = yield* Ref.getAndSet(ownsManagedChildRef, false);
              // Only remove socket when this supervisor actually spawned the child process.
              if (owned) {
                yield* fs.remove(socketInfo.socketPath, { force: true }).pipe(Effect.ignore);
                yield* fs.remove(activeSocketPointerPath, { force: true }).pipe(Effect.ignore);
              }
            }),
          ),
        ),
        scope,
      );
      yield* Ref.set(supervisorFiberRef, Option.some(fiber));

      const awaited = yield* Deferred.await(firstReady).pipe(
        Effect.timeoutOption(Duration.millis(READY_TIMEOUT_MS + 1_000)),
      );
      return Option.getOrElse(awaited, () => emptySnapshot());
    }).pipe(Effect.withSpan("secrets.brokerSupervisor.ensureReady")),
  );

  const autoStart = options?.autoStart ?? !managedSupervisorDisabled;

  if (!managedSupervisorDisabled && autoStart) {
    yield* ensureReady.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Secret broker supervisor failed during startup.", {
          component: "vault-broker-supervisor",
          detail: Cause.pretty(cause),
        }),
      ),
      Effect.forkIn(scope),
    );
  }

  const preferredSocketPath: BrokerSupervisor["Service"]["preferredSocketPath"] = Effect.gen(
    function* () {
      if (brokerDisabled) {
        return undefined;
      }
      const current = yield* Ref.get(stateRef);
      if (current.socketPath !== null) {
        return current.socketPath;
      }
      const isolated = yield* probeIsolated;
      if (Option.isSome(isolated)) {
        return isolated.value.socketPath;
      }
      return undefined;
    },
  );

  const invalidateCachedEndpoint: BrokerSupervisor["Service"]["invalidateCachedEndpoint"] =
    Ref.update(stateRef, (prev): BrokerSupervisorSnapshot =>
      prev.mode === "isolated"
        ? {
            ...prev,
            mode: "unavailable",
            socketPath: null,
          }
        : prev,
    );

  return BrokerSupervisor.of({
    snapshot: Ref.get(stateRef),
    preferredSocketPath,
    invalidateCachedEndpoint,
    ensureReady,
  });
});

export const layer = Layer.effect(BrokerSupervisor, make());
export const layerWithOptions = (options: BrokerSupervisorOptions) =>
  Layer.effect(BrokerSupervisor, make(options));
