// @effect-diagnostics nodeBuiltinImport:off - finds the dev `bun` package's platform binary by path.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeModule from "node:module";

import { type OniError, oniError } from "@onicode/contracts";
import * as HostProcess from "@onicode/shared/HostProcess";
import { resolveCommandPaths } from "@onicode/shared/shell";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import * as PinnedTool from "../tools/PinnedTool.ts";
import PINNED_TOOLS from "../tools/pinnedTools.json" with { type: "json" };

// pinnedTools.json holds the size and hash of each npm tarball
// https://registry.npmjs.org/@oven/bun-<platform>/-/bun-<platform>-<version>.tgz.
export const { version: BUN_VERSION } = PINNED_TOOLS.bun;
const TARBALLS = PINNED_TOOLS.bun.assets;
type BunPlatform = keyof typeof TARBALLS;

/** The `@oven/bun-*` package for this machine; null where Onicode runs no Bun. */
export const bunPlatform = (
  platform: NodeJS.Platform,
  arch: NodeJS.Architecture,
): BunPlatform | null => {
  if (platform === "darwin" && arch === "arm64") return "darwin-aarch64";
  if (platform === "linux" && arch === "x64") return "linux-x64";
  if (platform === "linux" && arch === "arm64") return "linux-aarch64";
  if (platform === "win32" && arch === "x64") return "windows-x64";
  if (platform === "win32" && arch === "arm64") return "windows-aarch64";
  return null;
};

const executableName = (platform: NodeJS.Platform) => (platform === "win32" ? "bun.exe" : "bun");

export const bunRelease = (
  platform: NodeJS.Platform,
  arch: NodeJS.Architecture,
): PinnedTool.PinnedToolRelease | null => {
  const target = bunPlatform(platform, arch);
  if (target === null) return null;
  return {
    version: BUN_VERSION,
    url: `https://registry.npmjs.org/@oven/bun-${target}/-/bun-${target}-${BUN_VERSION}.tgz`,
    ...TARBALLS[target],
  };
};

/**
 * The `bun` devDependency's platform binary, present in dev and CI and absent from packaged
 * builds: resolved from this module, then through `bun`, which pnpm gives the platform package.
 */
const DEV_BINARY_MIN_BYTES = 1024 * 1024;

export const devBunBinary = (
  platform: NodeJS.Platform,
  arch: NodeJS.Architecture,
  from: string = import.meta.url,
): string | undefined => {
  const target = bunPlatform(platform, arch);
  if (target === null) return undefined;
  const id = `@oven/bun-${target}/bin/${executableName(platform)}`;
  const require = NodeModule.createRequire(from);
  const candidates = [
    () => require.resolve(id),
    () => NodeModule.createRequire(require.resolve("bun/package.json")).resolve(id),
    // `bun`'s install script moves the platform binary over `bin/bun.exe`, a small stub before it.
    () => NodePath.join(NodePath.dirname(require.resolve("bun/package.json")), "bin", "bun.exe"),
  ];
  for (const candidate of candidates) {
    try {
      const path = candidate();
      const stat = NodeFS.statSync(path);
      if (stat.isFile() && stat.size > DEV_BINARY_MIN_BYTES) return path;
    } catch {
      // Not installed this way; try the next.
    }
  }
  return undefined;
};

const MAJOR_MINOR = /^v?(\d+)\.(\d+)\./;

/** Whether a `bun --version` is at least the pinned build's major.minor. */
export const meetsPinnedBun = (version: string, pinned: string = BUN_VERSION): boolean => {
  const found = MAJOR_MINOR.exec(version.trim());
  const wanted = MAJOR_MINOR.exec(pinned);
  if (found === null || wanted === null) return false;
  const [major, minor] = [Number(found[1]), Number(found[2])];
  const [wantedMajor, wantedMinor] = [Number(wanted[1]), Number(wanted[2])];
  return major > wantedMajor || (major === wantedMajor && minor >= wantedMinor);
};

const VERSION_PROBE_TIMEOUT = "10 seconds";

export interface BunBinary {
  /** The binary to spawn, installing the pinned build first when nothing else provides one. */
  readonly executable: Effect.Effect<string, OniError>;
}

export interface BunBinaryOptions {
  readonly baseDir: string;
  readonly release?: PinnedTool.PinnedToolRelease | null;
  /** Where the dev binary comes from; tests pass `() => undefined` to force the install. */
  readonly devBinary?: () => string | undefined;
}

const unavailable = (data: Readonly<Record<string, string>>) =>
  oniError("unavailable", "Code mode's Bun runtime is not available on this machine.", {
    reason: "runtime_unavailable",
    tool: "run_code",
    data,
  });

/**
 * Bun for code mode: `ONICODE_BUN_BINARY`, else the dev package, else the pinned npm tarball
 * installed under Onicode home, else, when that install fails or this platform has no build, a
 * `bun` on PATH at least the pinned major.minor, kept for the server's life. With none of them
 * the call fails and the next call retries the install.
 */
export const makeBunBinary = Effect.fn("CodeModeRunner.bunBinary")(function* (
  options: BunBinaryOptions,
) {
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const environment = yield* HostProcess.Environment;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const release = options.release === undefined ? bunRelease(platform, arch) : options.release;
  const tool = yield* PinnedTool.makePinnedTool({
    name: "bun",
    baseDir: options.baseDir,
    executableName: `package/bin/${executableName(platform)}`,
    release,
    payload: { kind: "archive", exclude: [] },
  });
  const dev = (options.devBinary ?? (() => devBunBinary(platform, arch)))();
  const lock = yield* Semaphore.make(1);
  let installed: string | undefined;
  let fromPath: string | undefined;
  let unsupportedLogged = false;

  const install = Effect.fn("CodeModeRunner.install")(function* () {
    if ((yield* tool.state).state === "installed") return yield* tool.executable;
    const started = yield* Clock.currentTimeMillis;
    return yield* tool.executable.pipe(
      Effect.tapError((error) =>
        FeatureMetrics.count(FeatureMetrics.codeModeRunnerInstall, {
          outcome: error._tag === "PinnedToolUnsupportedError" ? "unsupported" : "failed",
        }),
      ),
      Effect.tap(() =>
        Effect.gen(function* () {
          yield* FeatureMetrics.count(FeatureMetrics.codeModeRunnerInstall, { outcome: "ok" });
          yield* FeatureMetrics.sample(
            FeatureMetrics.codeModeRunnerInstallMs,
            (yield* Clock.currentTimeMillis) - started,
            {},
          );
        }),
      ),
    );
  });

  /** The first `bun` on PATH, in PATH order, whose version is new enough. */
  const findOnPath = Effect.fn("CodeModeRunner.bunOnPath")(function* () {
    const matches = yield* resolveCommandPaths("bun", {
      env: environment,
      until: () => false,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HostProcess.Platform, platform),
    );
    // A Windows npm shim (`bun.cmd`) does not spawn without a shell.
    const spawnable = matches.filter(
      (match) => platform !== "win32" || match.toLowerCase().endsWith(".exe"),
    );
    for (const match of spawnable) {
      const version = yield* spawner
        .string(ChildProcess.make(match, ["--version"], { shell: false }))
        .pipe(Effect.timeout(VERSION_PROBE_TIMEOUT), Effect.option);
      if (Option.isSome(version) && meetsPinnedBun(version.value)) {
        return { path: match, version: version.value.trim() };
      }
    }
    return undefined;
  });

  /** Falls back to a `bun` on PATH, or fails with `failure` when there is none. */
  const orPathBun = Effect.fn("CodeModeRunner.pathBunFallback")(function* (
    failure: Effect.Effect<never, OniError>,
    why: Readonly<Record<string, string>>,
  ) {
    const found = yield* findOnPath();
    if (found === undefined) return yield* failure;
    fromPath = found.path;
    yield* FeatureMetrics.count(FeatureMetrics.codeModeRunnerInstall, { outcome: "path_fallback" });
    yield* Effect.logWarning("code mode runs the bun on PATH: the pinned Bun is not available", {
      path: found.path,
      version: found.version,
      pinned: BUN_VERSION,
      ...why,
    });
    return found.path;
  });

  const resolve = Effect.fn("CodeModeRunner.resolveBun")(function* () {
    if (fromPath !== undefined && NodeFS.existsSync(fromPath)) return fromPath;
    return yield* install().pipe(
      Effect.tap((executablePath) => Effect.sync(() => (installed = executablePath))),
      Effect.catchTags({
        PinnedToolUnsupportedError: (error) => {
          const target = `${error.platform}-${error.arch}`;
          const failure = Effect.suspend(() => {
            const fail = Effect.fail(unavailable({ platform: target }));
            if (unsupportedLogged) return fail;
            unsupportedLogged = true;
            return Effect.logError("code mode has no Bun for this platform", { error }).pipe(
              Effect.andThen(fail),
            );
          });
          return orPathBun(failure, { platform: target });
        },
        PinnedToolInstallError: (error) =>
          orPathBun(
            Effect.logError("code mode could not install Bun", { error }).pipe(
              Effect.andThen(Effect.fail(unavailable({ detail: error.detail }))),
            ),
            { detail: error.detail },
          ),
      }),
    );
  });

  const executable = Effect.suspend(() => {
    const override = environment.ONICODE_BUN_BINARY?.trim();
    if (override) return Effect.succeed(override);
    if (dev !== undefined) return Effect.succeed(dev);
    if (installed !== undefined && NodeFS.existsSync(installed)) return Effect.succeed(installed);
    if (fromPath !== undefined && NodeFS.existsSync(fromPath)) return Effect.succeed(fromPath);
    return lock.withPermit(resolve());
  });

  return { executable } satisfies BunBinary;
});
