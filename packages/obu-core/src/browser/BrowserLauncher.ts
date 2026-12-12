// oxlint-disable effecttsgo/node-builtin-import -- Launching Chrome subprocesses and capturing bounded stderr require Node builtins.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@onicode/shared/HostProcess";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as CdpClient from "../cdp/CdpClient.ts";
import { version as fetchVersion } from "../cdp/discovery.ts";
import { isJsonObject, numberAt, stringAt } from "../cdp/json.ts";
import * as WsTransport from "../cdp/transports/WsTransport.ts";
import * as HostLaunchMemory from "../core/HostLaunchMemory.ts";
import * as LaunchFacts from "../core/LaunchFacts.ts";
import * as ObuPaths from "../core/ObuPaths.ts";
import * as SecureFs from "../core/SecureFs.ts";
import * as WorkerConfig from "../core/WorkerConfig.ts";
import * as ProfileManager from "../profile/ProfileManager.ts";
import * as Alerts from "./alerts.ts";
import * as ChromeDiscovery from "./ChromeDiscovery.ts";
import { incognitoPolicy, prepareIncognito } from "./compat.ts";
import * as Display from "./Display.ts";
import {
  type IsolatedXdgData,
  discardStagedUploads,
  isFlatpakExport,
  prepareFlatpakLaunch,
} from "./Flatpak.ts";
import {
  audioEnabledFrom,
  classifyGl,
  launchArgs,
  launchArgsReal,
  needsShortTmpdir,
  orderedGlStages,
  prepareIsolatedXdgDataHome,
  readAudioPersisted,
  splitChromeFlags,
  stageLabel,
} from "./flags.ts";
import { preferredGlInfoFor, probeGlWs, recordWorkingGlStage } from "./glProbe.ts";
import {
  endpointOwnedByPid,
  hasChildExited,
  killChildTree,
  ownsBrowserProcess,
  stopProcessGroup,
  stopProfileProcesses,
} from "./processTree.ts";
import { resolveBrowserProxy } from "./proxy.ts";

const READY_TIMEOUT_MS = 20_000;
const FAST_POLL_WINDOW_MS = 2_000;
const STDERR_TAIL_BYTES = 4_096;
const NOFOLLOW = NodeFS.constants.O_NOFOLLOW ?? 0;

export class BrowserLaunchError extends Schema.TaggedError<BrowserLaunchError>()(
  "BrowserLaunchError",
  {
    reason: Schema.String,
    startupExit: Schema.Boolean,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export interface LaunchedBrowser {
  readonly port: number;
  readonly base: string;
  readonly wsUrl: string | undefined;
  readonly browserName: string;
  readonly protocolVersion: string;
  readonly pid: number;
  readonly profile: ProfileManager.SessionProfile;
  readonly flatpakStagingDir?: string | undefined;
  readonly hasExited: Effect.Effect<boolean>;
  readonly shutdownGracefully: Effect.Effect<void>;
}

export interface LaunchIsolatedOptions {
  readonly port?: number | undefined;
  readonly noActivate?: boolean | undefined;
  readonly remoteAllowOrigins?: string | undefined;
}

export interface LaunchRealOptions {
  readonly binary: string;
  readonly profile: ProfileManager.SessionProfile;
  readonly visible: boolean;
  readonly profileDirectory?: string | undefined;
  readonly remoteAllowOrigins?: string | undefined;
}

const currentHostEnv = (): Readonly<Record<string, string | undefined>> => process.env;

const formatExitStatus = (child: NodeChildProcess.ChildProcess): string => {
  if (child.signalCode !== null) return `signal ${child.signalCode}`;
  if (child.exitCode !== null) return `exit status ${child.exitCode}`;
  return "unknown status";
};

const isSandboxFatalStderr = (text: string): boolean =>
  text.includes("No usable sandbox!") ||
  (text.includes("SUID sandbox") && text.includes("--no-sandbox"));

const openStderrSinkFd = (logPath: string, isUnix: boolean): number | undefined => {
  try {
    const flags = NodeFS.constants.O_CREAT | NodeFS.constants.O_WRONLY | NOFOLLOW;
    const fd = NodeFS.openSync(logPath, flags, 0o600);
    const stat = NodeFS.fstatSync(fd);
    const uid = process.getuid?.();
    if (!stat.isFile() || (isUnix && uid !== undefined && stat.uid !== uid)) {
      NodeFS.closeSync(fd);
      return undefined;
    }
    NodeFS.ftruncateSync(fd, 0);
    return fd;
  } catch {
    return undefined;
  }
};

const closeFdQuietly = (fd: number | undefined): void => {
  if (fd === undefined) return;
  try {
    NodeFS.closeSync(fd);
  } catch {
    // Already closed.
  }
};

const readStderrTail = Effect.fn("BrowserLauncher.readStderrTail")(function* (
  logPath: string,
  fs: SecureFs.SecureFs["Service"],
) {
  const bytes = yield* Effect.result(fs.readFileNoFollow(logPath));
  if (Result.isFailure(bytes) || bytes.success.length === 0) return "";
  const slice =
    bytes.success.length > STDERR_TAIL_BYTES
      ? bytes.success.subarray(bytes.success.length - STDERR_TAIL_BYTES)
      : bytes.success;
  const text = new TextDecoder("utf-8", { fatal: false }).decode(slice).trim();
  return text.length === 0 ? "" : `\n--- chrome stderr (tail of last launch) ---\n${text}`;
});

const buildSpawnEnv = (options: {
  readonly xdg: IsolatedXdgData | undefined;
  readonly isFlatpak: boolean;
  readonly xvfb: Display.VirtualDisplayHandle | undefined;
  readonly ozoneX11: boolean;
}): Record<string, string | undefined> => {
  let env: Record<string, string | undefined> = { ...currentHostEnv() };
  if (needsShortTmpdir(NodeOS.tmpdir())) {
    env.TMPDIR = "/tmp";
  }
  if (!options.isFlatpak && options.xdg !== undefined) {
    env.XDG_DATA_HOME = options.xdg.dataHome;
    env.XDG_DATA_DIRS = options.xdg.dataDirs;
  }
  if (options.xvfb !== undefined) {
    env = Display.applyXvfbEnv(env, options.xvfb);
  }
  if (options.ozoneX11) {
    delete env.XDG_SESSION_TYPE;
  }
  return env;
};

const requestGracefulClose = Effect.fn("BrowserLauncher.requestGracefulClose")(function* (
  wsUrl: string | undefined,
  childPid: number,
  userDataDir: string,
) {
  if (wsUrl === undefined) return false;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const transport = yield* Effect.result(
        WsTransport.connect(wsUrl, { connectTimeoutMs: 2_000 }),
      );
      if (Result.isFailure(transport)) return false;
      const client = yield* CdpClient.make(transport.success);
      const info = yield* Effect.result(
        client.send("SystemInfo.getProcessInfo", undefined, { timeoutMs: 1_000 }),
      );
      if (Result.isFailure(info)) return false;

      const list = info.success.processInfo;
      if (!Array.isArray(list)) return false;
      const owned = list.some((entry) => {
        if (!isJsonObject(entry) || stringAt(entry, "type") !== "browser") return false;
        const browserPid = numberAt(entry, "id");
        return browserPid !== undefined && ownsBrowserProcess(childPid, browserPid, userDataDir);
      });
      if (!owned) return false;

      yield* client.send("Browser.close", undefined, { timeoutMs: 2_000 }).pipe(Effect.ignore);
      return true;
    }),
  );
});

const makeBrowserHandle = (options: {
  readonly port: number;
  readonly base: string;
  readonly wsUrl: string | undefined;
  readonly browserName: string;
  readonly protocolVersion: string;
  readonly child: NodeChildProcess.ChildProcess;
  readonly pid: number;
  readonly profile: ProfileManager.SessionProfile;
  readonly xvfb: Display.VirtualDisplayHandle | undefined;
  readonly flatpakStagingDir: string | undefined;
}): LaunchedBrowser => {
  let shuttingDown = false;
  const shutdownGracefully = Effect.suspend(() => {
    if (shuttingDown) return Effect.void;
    shuttingDown = true;
    return Effect.gen(function* () {
      const closeRequested = yield* requestGracefulClose(
        options.wsUrl,
        options.pid,
        options.profile.dir,
      );
      if (!closeRequested) {
        yield* Effect.logDebug(
          "[obu] graceful close of owned browser unavailable; falling back to process cleanup",
        );
      }
      yield* stopProcessGroup(options.child, { closeRequested });
      yield* stopProfileProcesses(options.profile.dir, options.profile.owned, closeRequested);
      yield* discardStagedUploads(options.flatpakStagingDir);
      if (options.xvfb !== undefined) yield* options.xvfb.close;
      yield* options.profile.cleanup;
    });
  }).pipe(Effect.withSpan("BrowserLauncher.shutdownGracefully"));

  return {
    port: options.port,
    base: options.base,
    wsUrl: options.wsUrl,
    browserName: options.browserName,
    protocolVersion: options.protocolVersion,
    pid: options.pid,
    profile: options.profile,
    ...(options.flatpakStagingDir === undefined
      ? {}
      : { flatpakStagingDir: options.flatpakStagingDir }),
    hasExited: Effect.sync(() => hasChildExited(options.child)),
    shutdownGracefully,
  };
};

export class BrowserLauncher extends Context.Service<
  BrowserLauncher,
  {
    readonly launchIsolated: (
      options?: LaunchIsolatedOptions,
    ) => Effect.Effect<LaunchedBrowser, BrowserLaunchError, Scope.Scope>;
    readonly launchReal: (
      options: LaunchRealOptions,
    ) => Effect.Effect<LaunchedBrowser, BrowserLaunchError, Scope.Scope>;
  }
>()("@onicode/obu-core/browser/BrowserLauncher") {}

const make = Effect.gen(function* () {
  const config = yield* WorkerConfig.WorkerConfig;
  const paths = yield* ObuPaths.ObuPaths;
  const fs = yield* SecureFs.SecureFs;
  const discovery = yield* ChromeDiscovery.ChromeDiscovery;
  const profiles = yield* ProfileManager.ProfileManager;
  const display = yield* Display.Display;
  const launchFacts = yield* LaunchFacts.LaunchFacts;
  const memory = yield* HostLaunchMemory.HostLaunchMemory;
  const alerts = yield* Alerts.Alerts;
  const platform = yield* HostProcess.Platform;
  const isLinux = platform === "linux" || platform === "android";
  const isUnix = platform !== "win32";

  const stderrLogPath = NodePath.join(paths.root, "logs", "chrome-last-launch.log");

  const prepareStderrSink = Effect.gen(function* () {
    yield* fs.createDirAll(NodePath.dirname(stderrLogPath)).pipe(Effect.ignore);
    return openStderrSinkFd(stderrLogPath, isUnix);
  });

  const resolveExtraFlags = Effect.fn("BrowserLauncher.resolveExtraFlags")(function* (
    includeIncognito: boolean,
  ) {
    const parsedFlags = splitChromeFlags(config.env.chromeFlags);
    if (Result.isFailure(parsedFlags)) {
      return yield* new BrowserLaunchError({ reason: parsedFlags.failure, startupExit: false });
    }
    const extra = [...parsedFlags.success];
    if (!includeIncognito) return { extra, incognito: false };

    const incResult = incognitoPolicy({
      incognitoEnv: config.env.incognito,
      profileDirEnv: config.env.profileDir,
      extraFlags: extra,
    });
    if (Result.isFailure(incResult)) {
      return yield* new BrowserLaunchError({ reason: incResult.failure, startupExit: false });
    }
    const incognito = incResult.success;
    if (incognito && !extra.includes("--incognito")) {
      extra.push("--incognito");
    }
    return { extra, incognito };
  });

  const waitForDebugEndpoint = Effect.fn("BrowserLauncher.waitForDebugEndpoint")(
    function* (options: {
      readonly port: number;
      readonly base: string;
      readonly child: NodeChildProcess.ChildProcess;
      readonly pid: number;
      readonly inheritStderr: boolean;
      readonly realLane: boolean;
      readonly noSandbox: boolean;
    }) {
      const startedMs = yield* Clock.currentTimeMillis;
      const deadlineMs = startedMs + READY_TIMEOUT_MS;
      let nextSandboxProbeMs = startedMs + 500;

      while (true) {
        const ver = yield* Effect.result(fetchVersion(options.base));
        if (Result.isSuccess(ver)) {
          if (!endpointOwnedByPid(options.port, options.pid)) {
            const nowMs = yield* Clock.currentTimeMillis;
            if (nowMs >= deadlineMs) {
              return yield* new BrowserLaunchError({
                reason:
                  "the debug endpoint on this port is not served by the browser process, refusing it (possible local port hijack)",
                startupExit: false,
              });
            }
            yield* Effect.sleep(Duration.millis(100));
            continue;
          }
          return ver.success;
        }

        if (hasChildExited(options.child)) {
          const nowMs = yield* Clock.currentTimeMillis;
          const tail = options.inheritStderr ? "" : yield* readStderrTail(stderrLogPath, fs);
          if (options.realLane && nowMs - startedMs < 5_000 && options.child.exitCode === 0) {
            return yield* new BrowserLaunchError({
              reason: `the browser exited immediately (status 0): another instance is almost certainly running on this profile and Chrome handed the launch off to it.${tail}`,
              startupExit: false,
            });
          }
          return yield* new BrowserLaunchError({
            reason: `Chrome exited during startup: ${formatExitStatus(options.child)}${tail}`,
            startupExit: true,
          });
        }

        const nowMs = yield* Clock.currentTimeMillis;
        // On AppArmor/userns-restricted Linux hosts, ZygoteHostImpl::Init() can abort while the
        // browser/crashpad process stays alive; detect the fatal sandbox banner and retry fast.
        if (!options.noSandbox && !options.inheritStderr && nowMs >= nextSandboxProbeMs) {
          nextSandboxProbeMs = nowMs + 500;
          const tail = yield* readStderrTail(stderrLogPath, fs);
          if (isSandboxFatalStderr(tail)) {
            return yield* new BrowserLaunchError({
              reason: `Chrome sandbox failed during startup${tail}`,
              startupExit: true,
            });
          }
        }

        if (nowMs >= deadlineMs) {
          const tail = options.inheritStderr ? "" : yield* readStderrTail(stderrLogPath, fs);
          return yield* new BrowserLaunchError({
            reason: `Chrome debug endpoint not responding after 20s${tail}`,
            startupExit: !options.noSandbox && isSandboxFatalStderr(tail),
          });
        }

        const pollMs = nowMs - startedMs < FAST_POLL_WINDOW_MS ? 50 : 300;
        yield* Effect.sleep(Duration.millis(pollMs));
      }
    },
  );

  const launchIsolatedStage = Effect.fn("BrowserLauncher.launchIsolatedStage")(function* (options: {
    readonly port: number;
    readonly noSandbox: boolean;
    readonly stage: HostLaunchMemory.GlStage;
    readonly chromePath: string;
    readonly noActivate: boolean;
    readonly remoteAllowOrigins: string | undefined;
    readonly cachedGl?: {
      readonly stage: HostLaunchMemory.GlStage;
      readonly hardware: boolean;
      readonly renderer?: string;
      readonly headful: boolean;
    };
  }) {
    const proxy = yield* resolveBrowserProxy(config.env.proxy).pipe(
      Effect.mapError(
        (error) => new BrowserLaunchError({ reason: error.message, startupExit: false }),
      ),
    );
    if (proxy !== undefined) {
      yield* Effect.logInfo(`[obu] using proxy: ${proxy.display}`);
    }

    const { extra, incognito } = yield* resolveExtraFlags(true);
    const stageScope = yield* Scope.make();

    return yield* Effect.gen(function* () {
      const [profile, xvfb] = isLinux
        ? yield* Effect.all(
            [
              profiles
                .create({ incognito })
                .pipe(
                  Effect.mapError(
                    (error) =>
                      new BrowserLaunchError({ reason: error.message, startupExit: false }),
                  ),
                ),
              display.start.pipe(Effect.orElseSucceed(() => undefined)),
            ],
            { concurrency: "unbounded" },
          )
        : ([
            yield* profiles
              .create({ incognito })
              .pipe(
                Effect.mapError(
                  (error) => new BrowserLaunchError({ reason: error.message, startupExit: false }),
                ),
              ),
            undefined,
          ] as const);

      const headful = isLinux ? xvfb !== undefined : true;
      if (isLinux && !headful) {
        yield* Effect.logWarning(
          "[obu] Xvfb unavailable, falling back to headless mode (reduced stealth)",
        );
      }

      yield* launchFacts.update({
        launchedHeadless: !headful,
        launchedNoSandbox: options.noSandbox,
        attachedBrowser: false,
        incognito,
      });

      const persistedAudio = yield* readAudioPersisted(paths.root, fs);
      const muteAudio = !audioEnabledFrom(config.env.audio, persistedAudio);
      const flatpak = isFlatpakExport(options.chromePath);
      const diskCacheDir = flatpak ? undefined : profile.httpCacheDir;

      const args = launchArgs({
        stage: options.stage,
        headful,
        noSandbox: options.noSandbox,
        muteAudio,
        port: options.port,
        userDataDir: profile.dir,
        diskCacheDir,
        proxy,
        remoteAllowOrigins: options.remoteAllowOrigins,
        extra,
      });

      const xdg = isLinux
        ? yield* prepareIsolatedXdgDataHome(profile.dir, { linkFonts: !flatpak, fs })
        : undefined;

      const flatpakCmd = isLinux
        ? yield* prepareFlatpakLaunch({
            chromePath: options.chromePath,
            userDataDir: profile.dir,
            obuRoot: paths.root,
            downloadsDir: paths.downloads,
            xdg,
            fs,
          })
        : undefined;

      const command = flatpakCmd?.command ?? options.chromePath;
      const spawnArgs = flatpakCmd === undefined ? [...args] : [...flatpakCmd.args, ...args];
      const env = buildSpawnEnv({
        xdg,
        isFlatpak: flatpakCmd !== undefined,
        xvfb,
        ozoneX11: false,
      });

      let handedOff: LaunchedBrowser | undefined;
      const child = yield* Effect.acquireRelease(
        Effect.acquireUseRelease(
          prepareStderrSink,
          (stderrFd) =>
            Effect.try({
              try: () =>
                NodeChildProcess.spawn(command, spawnArgs, {
                  env,
                  stdio: ["ignore", "ignore", stderrFd ?? "ignore"],
                  detached: isUnix,
                }),
              catch: (cause) =>
                new BrowserLaunchError({
                  reason: `failed to launch Chrome: ${cause instanceof Error ? cause.message : String(cause)}`,
                  startupExit: false,
                }),
            }),
          (stderrFd) => Effect.sync(() => closeFdQuietly(stderrFd)),
        ),
        (spawned) =>
          Effect.suspend(() => {
            if (handedOff !== undefined) {
              return handedOff.shutdownGracefully.pipe(Effect.ignore);
            }
            return killChildTree(spawned).pipe(
              Effect.andThen(stopProfileProcesses(profile.dir, profile.owned, false)),
              Effect.andThen(discardStagedUploads(flatpakCmd?.stagingDir)),
              Effect.andThen(profile.discardUnstarted),
              Effect.ignore,
            );
          }),
      );

      const pid = child.pid;
      if (pid === undefined) {
        return yield* new BrowserLaunchError({
          reason: "failed to launch Chrome: spawned process has no PID",
          startupExit: false,
        });
      }

      const base = `127.0.0.1:${options.port}`;
      const ready = yield* waitForDebugEndpoint({
        port: options.port,
        base,
        child,
        pid,
        inheritStderr: false,
        realLane: false,
        noSandbox: options.noSandbox,
      });

      if (incognito) {
        const ws = ready.webSocketDebuggerUrl;
        if (ws === undefined) {
          return yield* new BrowserLaunchError({
            reason: "Chrome returned no browser WebSocket URL",
            startupExit: false,
          });
        }
        yield* Effect.scoped(
          Effect.gen(function* () {
            const transport = yield* WsTransport.connect(ws);
            const client = yield* CdpClient.make(transport);
            yield* prepareIncognito(client, { noActivate: options.noActivate });
          }),
        ).pipe(
          Effect.mapError(
            (error) => new BrowserLaunchError({ reason: error.message, startupExit: false }),
          ),
        );
      }

      const cacheHit =
        options.cachedGl !== undefined &&
        options.cachedGl.stage === options.stage &&
        options.cachedGl.headful === headful
          ? options.cachedGl
          : undefined;
      const renderer =
        cacheHit !== undefined
          ? (cacheHit.renderer ?? (cacheHit.hardware ? "cached-hardware" : "SwiftShader (cached)"))
          : yield* probeGlWs(base);
      const browser = makeBrowserHandle({
        port: options.port,
        base,
        wsUrl: ready.webSocketDebuggerUrl,
        browserName: ready.browser,
        protocolVersion: ready.protocolVersion,
        child,
        pid,
        profile,
        xvfb,
        flatpakStagingDir: flatpakCmd?.stagingDir,
      });
      handedOff = browser;

      return { browser, renderer, headful, stageScope, cacheHit };
    }).pipe(
      Scope.provide(stageScope),
      Effect.onError(() => Scope.close(stageScope, Exit.void)),
    );
  });

  const launchIsolatedWithGlLadder = Effect.fn("BrowserLauncher.launchIsolatedWithGlLadder")(
    function* (options: {
      readonly port: number;
      readonly noSandbox: boolean;
      readonly noActivate: boolean;
      readonly remoteAllowOrigins: string | undefined;
    }) {
      const chromePath = yield* discovery.findChrome.pipe(
        Effect.mapError(
          (error) => new BrowserLaunchError({ reason: error.message, startupExit: false }),
        ),
      );
      const headfulHint = isLinux ? yield* display.available : true;
      const cached = yield* preferredGlInfoFor(memory, chromePath, headfulHint);
      const stages = orderedGlStages(cached?.stage);

      for (let i = 0; i < stages.length; i += 1) {
        const stage = stages[i];
        if (stage === undefined) continue;

        const attempt = yield* launchIsolatedStage({
          port: options.port,
          noSandbox: options.noSandbox,
          stage,
          chromePath,
          noActivate: options.noActivate,
          remoteAllowOrigins: options.remoteAllowOrigins,
          ...(i === 0 && cached !== undefined
            ? { cachedGl: { ...cached, headful: headfulHint } }
            : {}),
        });

        if (attempt.renderer !== undefined) {
          const renderer = attempt.renderer;
          return yield* Effect.gen(function* () {
            const gpuState =
              attempt.cacheHit !== undefined
                ? attempt.cacheHit.hardware
                  ? ({ _tag: "Hardware", renderer } as const)
                  : ({ _tag: "Software", renderer } as const)
                : classifyGl(renderer);
            const hardware = gpuState._tag === "Hardware";
            yield* Effect.logInfo(
              `[stealth] GL healthcheck: ${renderer} (${hardware ? "hardware" : "software"}${attempt.cacheHit !== undefined ? ", cached" : ""}) via ${stageLabel(stage)}`,
            );
            if (attempt.cacheHit === undefined) {
              yield* recordWorkingGlStage(
                memory,
                chromePath,
                attempt.headful,
                stage,
                hardware,
                renderer,
              );
            }
            yield* launchFacts.setGpuState(gpuState);
            yield* alerts.resetGlAlert;
            yield* Effect.addFinalizer(() => Scope.close(attempt.stageScope, Exit.void));
            return attempt.browser;
          }).pipe(Effect.onError(() => Scope.close(attempt.stageScope, Exit.void)));
        }

        const nextStage = stages[i + 1];
        if (nextStage !== undefined) {
          yield* Effect.logWarning(Alerts.glFallbackNotice(stage, nextStage)).pipe(
            Effect.ensuring(Scope.close(attempt.stageScope, Exit.void)),
          );
          continue;
        }

        return yield* Effect.gen(function* () {
          yield* Effect.logWarning(
            "[obu] no WebGL context after the full GL ladder: pages will see getContext('webgl') === null",
          );
          yield* launchFacts.setGpuState({ _tag: "Missing" });
          yield* Effect.addFinalizer(() => Scope.close(attempt.stageScope, Exit.void));
          return attempt.browser;
        }).pipe(Effect.onError(() => Scope.close(attempt.stageScope, Exit.void)));
      }

      return yield* new BrowserLaunchError({
        reason: "no GL stages configured",
        startupExit: false,
      });
    },
  );

  const launchIsolated = Effect.fn("BrowserLauncher.launchIsolated")(function* (
    options?: LaunchIsolatedOptions,
  ): Effect.fn.Return<LaunchedBrowser, BrowserLaunchError, Scope.Scope> {
    const requestedPort = options?.port ?? 0;
    const auto = requestedPort === 0;
    const noActivate = options?.noActivate ?? false;
    const remoteAllowOrigins = options?.remoteAllowOrigins;
    const attempts: ReadonlyArray<readonly [attempt: number, noSandbox: boolean]> = [
      [0, false],
      [1, true],
      [2, true],
    ];

    let lastError: BrowserLaunchError | undefined;
    for (const [attempt, noSandbox] of attempts) {
      const port = auto ? yield* discovery.freePort : requestedPort;
      if (port === undefined) {
        return yield* new BrowserLaunchError({
          reason: "cannot allocate a loopback debug port (ephemeral range exhausted)",
          startupExit: false,
        });
      }

      const launched = yield* Effect.result(
        launchIsolatedWithGlLadder({ port, noSandbox, noActivate, remoteAllowOrigins }),
      );
      if (Result.isSuccess(launched)) return launched.success;

      lastError = launched.failure;
      if (!auto || !launched.failure.startupExit) break;
      if (attempt === 0) {
        yield* Effect.logWarning(Alerts.sandboxFallbackNotice());
      } else if (attempt === 1) {
        yield* Effect.logWarning(
          "[obu] Chrome died at startup (port race?), retrying on a fresh port",
        );
      }
    }

    return yield* (
      lastError ?? new BrowserLaunchError({ reason: "launch failed", startupExit: false })
    );
  });

  const launchReal = Effect.fn("BrowserLauncher.launchReal")(function* (
    options: LaunchRealOptions,
  ): Effect.fn.Return<LaunchedBrowser, BrowserLaunchError, Scope.Scope> {
    let headless = !options.visible;
    let ozoneX11 = false;

    if (isLinux && !headless) {
      const env = currentHostEnv();
      const hasWayland = (env.WAYLAND_DISPLAY ?? "").length > 0;
      const hasX11 = (env.DISPLAY ?? "").length > 0;
      if (!hasWayland && !hasX11) {
        yield* Effect.logWarning(
          "[realbrowser] no display in this environment, falling back to --headless=new",
        );
        headless = true;
      } else if (!hasWayland && hasX11) {
        ozoneX11 = true;
      }
    }

    yield* launchFacts.update({
      launchedHeadless: headless,
      attachedBrowser: false,
      incognito: false,
    });

    const proxy = yield* resolveBrowserProxy(config.env.proxy).pipe(
      Effect.mapError(
        (error) => new BrowserLaunchError({ reason: error.message, startupExit: false }),
      ),
    );
    const { extra } = yield* resolveExtraFlags(false);
    const persistedAudio = yield* readAudioPersisted(paths.root, fs);
    const muteAudio = !audioEnabledFrom(config.env.audio, persistedAudio);
    const inheritStderr = config.env.rbDebug === "1";

    const flatpak = isFlatpakExport(options.binary);
    const xdg =
      isLinux && options.profile.owned
        ? yield* prepareIsolatedXdgDataHome(options.profile.dir, { linkFonts: !flatpak, fs })
        : undefined;

    let started = false;
    return yield* Effect.gen(function* () {
      let lastError: BrowserLaunchError | undefined;
      for (const [attempt, noSandbox] of [
        [0, false],
        [1, true],
      ] as const) {
        const port = yield* discovery.freePort;
        if (port === undefined) {
          lastError = new BrowserLaunchError({
            reason: "cannot allocate a loopback debug port (ephemeral range exhausted)",
            startupExit: false,
          });
          break;
        }

        yield* launchFacts.update({ launchedNoSandbox: noSandbox });
        const args = launchArgsReal({
          headless,
          noSandbox,
          muteAudio,
          ozoneX11,
          port,
          userDataDir: options.profile.dir,
          profileDirectory: options.profileDirectory,
          proxy,
          remoteAllowOrigins: options.remoteAllowOrigins,
          extra,
        });

        const flatpakCmd = isLinux
          ? yield* prepareFlatpakLaunch({
              chromePath: options.binary,
              userDataDir: options.profile.dir,
              obuRoot: paths.root,
              downloadsDir: paths.downloads,
              xdg,
              fs,
            })
          : undefined;

        const command = flatpakCmd?.command ?? options.binary;
        const spawnArgs = flatpakCmd === undefined ? [...args] : [...flatpakCmd.args, ...args];
        const env = buildSpawnEnv({
          xdg,
          isFlatpak: flatpakCmd !== undefined,
          xvfb: undefined,
          ozoneX11,
        });

        const attemptScope = yield* Scope.make();
        const attemptOutcome = yield* Effect.gen(function* () {
          let handedOff: LaunchedBrowser | undefined;
          const child = yield* Effect.acquireRelease(
            Effect.acquireUseRelease(
              inheritStderr ? Effect.undefined : prepareStderrSink,
              (stderrFd) =>
                Effect.try({
                  try: () =>
                    NodeChildProcess.spawn(command, spawnArgs, {
                      env,
                      stdio: [
                        "ignore",
                        "ignore",
                        inheritStderr ? "inherit" : (stderrFd ?? "ignore"),
                      ],
                      detached: isUnix,
                    }),
                  catch: (cause) =>
                    new BrowserLaunchError({
                      reason: `failed to launch ${options.binary}: ${cause instanceof Error ? cause.message : String(cause)}`,
                      startupExit: false,
                    }),
                }),
              (stderrFd) => Effect.sync(() => closeFdQuietly(stderrFd)),
            ),
            (spawned) =>
              Effect.suspend(() => {
                if (handedOff !== undefined) {
                  return handedOff.shutdownGracefully.pipe(Effect.ignore);
                }
                return killChildTree(spawned).pipe(
                  Effect.andThen(discardStagedUploads(flatpakCmd?.stagingDir)),
                  Effect.ignore,
                );
              }),
          );

          const pid = child.pid;
          if (pid === undefined) {
            return yield* new BrowserLaunchError({
              reason: `failed to launch ${options.binary}: spawned process has no PID`,
              startupExit: false,
            });
          }

          const base = `127.0.0.1:${port}`;
          const ready = yield* waitForDebugEndpoint({
            port,
            base,
            child,
            pid,
            inheritStderr,
            realLane: true,
            noSandbox,
          });

          const browser = makeBrowserHandle({
            port,
            base,
            wsUrl: ready.webSocketDebuggerUrl,
            browserName: ready.browser,
            protocolVersion: ready.protocolVersion,
            child,
            pid,
            profile: options.profile,
            xvfb: undefined,
            flatpakStagingDir: flatpakCmd?.stagingDir,
          });
          handedOff = browser;
          return browser;
        }).pipe(
          Scope.provide(attemptScope),
          Effect.onError(() => Scope.close(attemptScope, Exit.void)),
          Effect.result,
        );

        if (Result.isSuccess(attemptOutcome)) {
          yield* Effect.uninterruptible(
            Effect.sync(() => {
              started = true;
            }).pipe(
              Effect.andThen(Effect.addFinalizer(() => Scope.close(attemptScope, Exit.void))),
            ),
          );
          return attemptOutcome.success;
        }

        lastError = attemptOutcome.failure;
        if (!attemptOutcome.failure.startupExit) break;
        if (attempt === 0) {
          yield* Effect.logWarning(
            "[realbrowser] browser died at startup, retrying once with --no-sandbox",
          );
        }
      }

      yield* stopProfileProcesses(options.profile.dir, options.profile.owned, false);
      yield* options.profile.discardUnstarted;

      const failure =
        lastError ??
        new BrowserLaunchError({ reason: "real-browser launch failed", startupExit: false });
      if (headless) return yield* failure;
      return yield* new BrowserLaunchError({
        reason: `${failure.reason} (visible launches need a reachable display; re-run with OBU_RB_DEBUG=1 to see the browser's own error output)`,
        startupExit: failure.startupExit,
      });
    }).pipe(
      Effect.onInterrupt(() =>
        started
          ? Effect.void
          : stopProfileProcesses(options.profile.dir, options.profile.owned, false).pipe(
              Effect.andThen(options.profile.discardUnstarted),
              Effect.ignore,
            ),
      ),
    );
  });

  return BrowserLauncher.of({ launchIsolated, launchReal });
});

export const layer = Layer.effect(BrowserLauncher, make);
