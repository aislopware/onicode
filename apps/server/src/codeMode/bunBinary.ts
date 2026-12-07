// @effect-diagnostics nodeBuiltinImport:off - finds the dev `bun` package's platform binary by path.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeModule from "node:module";

import { type OniError, oniError } from "@onicode/contracts";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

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
 * installed under Onicode home. A failed install fails the call and the next call retries.
 */
export const makeBunBinary = Effect.fn("CodeModeRunner.bunBinary")(function* (
  options: BunBinaryOptions,
) {
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const environment = yield* HostProcess.Environment;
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

  const executable = Effect.suspend(() => {
    const override = environment.ONICODE_BUN_BINARY?.trim();
    if (override) return Effect.succeed(override);
    if (dev !== undefined) return Effect.succeed(dev);
    if (installed !== undefined && NodeFS.existsSync(installed)) return Effect.succeed(installed);
    return lock.withPermit(install()).pipe(
      Effect.tap((path) => Effect.sync(() => (installed = path))),
      Effect.catchTags({
        PinnedToolUnsupportedError: (error) => {
          const failure = Effect.fail(unavailable({ platform: `${error.platform}-${error.arch}` }));
          if (unsupportedLogged) return failure;
          unsupportedLogged = true;
          return Effect.logError("code mode has no Bun for this platform", { error }).pipe(
            Effect.andThen(failure),
          );
        },
        PinnedToolInstallError: (error) =>
          Effect.logError("code mode could not install Bun", { error }).pipe(
            Effect.andThen(Effect.fail(unavailable({ detail: error.detail }))),
          ),
      }),
    );
  });

  return { executable } satisfies BunBinary;
});
