// oxlint-disable effecttsgo/node-builtin-import -- Browser binary discovery, version probing and ephemeral port allocation require Node builtins.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import * as HostProcess from "@onicode/shared/HostProcess";

import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as WorkerConfig from "../core/WorkerConfig.ts";
import { type EnvLookup, findFlatpakBrowser } from "./Flatpak.ts";

export class ChromeDiscoveryError extends Schema.TaggedError<ChromeDiscoveryError>()(
  "ChromeDiscoveryError",
  {
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

const hostEnv: EnvLookup = (key) => process.env[key];

export const isExecutable = (
  path: string,
  platform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
): boolean => {
  try {
    const stat = NodeFS.statSync(path);
    if (!stat.isFile()) return false;
    return platform === "win32" ? true : (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
};

/** Snap-confined installs cannot read hidden state roots such as `~/.local/state/obu`. */
export const isSnapConfined = (path: string): boolean =>
  path.startsWith("/snap/") || path.startsWith("/var/lib/snapd/");

/** Prefers the first non-snap install over snap-confined ones, preserving candidate order within each tier. */
export const pickBrowser = (
  candidates: ReadonlyArray<readonly [name: string, path: string]>,
): string | undefined => {
  let snap: string | undefined;
  for (const [, candidatePath] of candidates) {
    if (isSnapConfined(candidatePath)) {
      if (snap === undefined) snap = candidatePath;
    } else {
      return candidatePath;
    }
  }
  return snap;
};

export const pathBrowserNames = (
  platform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
): ReadonlyArray<string> => {
  if (platform === "darwin") {
    return ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"];
  }
  if (platform === "win32") {
    return ["chrome", "chromium"];
  }
  return ["chromium", "google-chrome", "google-chrome-stable", "chromium-browser"];
};

export const commonChromePaths = (
  platform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
): ReadonlyArray<string> => {
  if (platform === "linux") {
    return [
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/opt/google/chrome/chrome",
      "/run/current-system/sw/bin/chromium",
      "/run/current-system/sw/bin/google-chrome",
      "/snap/bin/chromium",
    ];
  }
  if (platform === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/usr/local/bin/google-chrome",
      "/opt/homebrew/bin/chromium",
    ];
  }
  if (platform === "win32") {
    return [
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    ];
  }
  return [];
};

export const findInPath = (
  cmd: string,
  env: EnvLookup = hostEnv,
  platform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
  checkExecutable: (path: string) => boolean = (p) => isExecutable(p, platform),
): string | undefined => {
  const pathVar = env("PATH");
  if (pathVar === undefined || pathVar.length === 0) return undefined;
  const sep = platform === "win32" ? ";" : ":";
  const joiner = platform === "win32" ? NodePath.win32.join : NodePath.posix.join;
  for (const dir of pathVar.split(sep)) {
    if (dir.length === 0) continue;
    const full = joiner(dir, cmd);
    if (checkExecutable(full)) return full;
    if (platform === "win32") {
      const withExe = joiner(dir, `${cmd}.exe`);
      if (checkExecutable(withExe)) return withExe;
    }
  }
  return undefined;
};

export const findXvfb = (
  env: EnvLookup = hostEnv,
  platform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
  checkExecutable: (path: string) => boolean = (p) => isExecutable(p, platform),
): string | undefined => {
  if (platform !== "linux" && platform !== "android") return undefined;
  for (const candidate of [
    "/run/current-system/sw/bin/Xvfb",
    "/usr/bin/Xvfb",
    "/usr/local/bin/Xvfb",
    "/opt/Xvfb/bin/Xvfb",
  ]) {
    if (checkExecutable(candidate)) return candidate;
  }
  return findInPath("Xvfb", env, platform, checkExecutable);
};

const runSyncStdout = (command: string, args: ReadonlyArray<string>): string | undefined => {
  try {
    return NodeChildProcess.execFileSync(command, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
    });
  } catch {
    return undefined;
  }
};

const defaultFindInNixStore = (): string | undefined => {
  const fdOut = runSyncStdout("fd", [
    "-t",
    "x",
    "-1",
    "chromium$",
    "/nix/store",
    "--max-depth",
    "3",
  ]);
  if (fdOut !== undefined) {
    for (const line of fdOut.split("\n")) {
      if (line.endsWith("/bin/chromium")) return line;
    }
  }
  const findOut = runSyncStdout("find", [
    "/nix/store",
    "-maxdepth",
    "3",
    "-name",
    "chromium",
    "-type",
    "f",
  ]);
  if (findOut !== undefined) {
    for (const line of findOut.split("\n")) {
      if (line.endsWith("/bin/chromium")) return line;
    }
  }
  return undefined;
};

const defaultFindViaNixShell = (checkExecutable: (path: string) => boolean): string | undefined => {
  const out = runSyncStdout("nix-shell", ["-p", "chromium", "--run", "which chromium"]);
  const trimmed = out?.trim();
  return trimmed !== undefined && trimmed.length > 0 && checkExecutable(trimmed)
    ? trimmed
    : undefined;
};

export interface DiscoverChromeOptions {
  readonly platform?: NodeJS.Platform | undefined;
  readonly env?: EnvLookup | undefined;
  readonly checkExecutable?: ((path: string) => boolean) | undefined;
  readonly hasNixStore?: boolean | undefined;
  readonly findInNixStore?: (() => string | undefined) | undefined;
  readonly findViaNixShell?: (() => string | undefined) | undefined;
}

/**
 * Pure, testable Chrome discovery matching Rust `browser/discover.rs` order:
 * PATH (non-snap before snap) → common paths → Windows LOCALAPPDATA → /nix/store → Flatpak → nix-shell.
 */
export const discoverChromeWith = (options?: DiscoverChromeOptions): string | undefined => {
  const platform = options?.platform ?? HostProcess.Platform.defaultValue();
  const env = options?.env ?? hostEnv;
  const checkExecutable = options?.checkExecutable ?? ((p) => isExecutable(p, platform));

  const pathCandidates: Array<readonly [string, string]> = [];
  for (const name of pathBrowserNames(platform)) {
    const found = findInPath(name, env, platform, checkExecutable);
    if (found !== undefined) pathCandidates.push([name, found]);
  }
  const fromPath = pickBrowser(pathCandidates);
  if (fromPath !== undefined) return fromPath;

  for (const candidate of commonChromePaths(platform)) {
    if (checkExecutable(candidate)) return candidate;
  }

  if (platform === "win32") {
    const local = env("LOCALAPPDATA");
    if (local !== undefined && local.length > 0) {
      const perUser = `${local}\\Google\\Chrome\\Application\\chrome.exe`;
      if (checkExecutable(perUser)) return perUser;
    }
  }

  const hasNix = options?.hasNixStore ?? NodeFS.existsSync("/nix/store");
  if (hasNix) {
    const nixPath = (options?.findInNixStore ?? defaultFindInNixStore)();
    if (nixPath !== undefined) return nixPath;
  }

  if (platform === "linux") {
    const flatpak = findFlatpakBrowser(env, checkExecutable);
    if (flatpak !== undefined) return flatpak;
  }

  if (hasNix) {
    const nixShell = (
      options?.findViaNixShell ?? (() => defaultFindViaNixShell(checkExecutable))
    )();
    if (nixShell !== undefined) return nixShell;
  }

  return undefined;
};

/** Probes `<chromePath> --version` with a bounded 3s timeout. */
export const probeChromeVersion = (chromePath: string): Effect.Effect<string | undefined> =>
  Effect.callback<string | undefined>((resume) => {
    const child = NodeChildProcess.execFile(
      chromePath,
      ["--version"],
      { encoding: "utf8", maxBuffer: 64 * 1024 },
      (error, stdout) => {
        const trimmed = error === null ? stdout.trim() : "";
        const result: string | undefined = trimmed.length > 0 ? trimmed : undefined;
        resume(Effect.succeed(result));
      },
    );
    return Effect.sync(() => {
      child.kill("SIGKILL");
    });
  }).pipe(Effect.timeoutOption(Duration.millis(3_000)), Effect.map(Option.getOrUndefined));

/** Allocates an ephemeral loopback port by binding `127.0.0.1:0` and releasing it immediately. */
export const freePort = (): Effect.Effect<number | undefined> =>
  Effect.callback<number | undefined>((resume) => {
    const server = NodeNet.createServer();
    let settled = false;
    const finish = (port: number | undefined) => {
      if (settled) return;
      settled = true;
      resume(Effect.succeed(port));
    };
    server.once("error", () => {
      server.close(() => finish(undefined));
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : undefined;
      server.close(() => finish(port));
    });
    return Effect.sync(() => {
      settled = true;
      server.close();
    });
  });

export class ChromeDiscovery extends Context.Service<
  ChromeDiscovery,
  {
    readonly findChrome: Effect.Effect<string, ChromeDiscoveryError>;
    readonly findXvfb: Effect.Effect<string | undefined>;
    readonly probeVersion: (chromePath: string) => Effect.Effect<string | undefined>;
    readonly freePort: Effect.Effect<number | undefined>;
  }
>()("@onicode/obu-core/browser/ChromeDiscovery") {}

const make = Effect.gen(function* () {
  const config = yield* WorkerConfig.WorkerConfig;
  const cached = yield* Ref.make<string | undefined>(undefined);

  const findChrome = Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    const configured = config.chromePath ?? config.env.chromePath;
    if (configured !== undefined && configured.length > 0) {
      if (isExecutable(configured, platform)) return configured;
      return yield* new ChromeDiscoveryError({
        reason:
          "CHROME_PATH is not an executable file; set it to the Chrome/Chromium binary or unset it for automatic discovery",
      });
    }

    const previous = yield* Ref.get(cached);
    if (previous !== undefined && isExecutable(previous, platform)) return previous;

    const found = discoverChromeWith({ platform });
    if (found !== undefined) {
      yield* Ref.set(cached, found);
      return found;
    }

    return yield* new ChromeDiscoveryError({
      reason:
        platform === "linux"
          ? "Chrome/Chromium not found. Set CHROME_PATH env var, add chromium to PATH, or install Chrome (read-only systems such as SteamOS: `flatpak install flathub org.chromium.Chromium`)."
          : "Chrome/Chromium not found. Set CHROME_PATH env var, add chromium to PATH, or install Chrome.",
    });
  }).pipe(Effect.withSpan("ChromeDiscovery.findChrome"));

  return ChromeDiscovery.of({
    findChrome,
    findXvfb: Effect.map(HostProcess.Platform, (platform) => findXvfb(hostEnv, platform)),
    probeVersion: probeChromeVersion,
    freePort: freePort(),
  });
});

export const layer = Layer.effect(ChromeDiscovery, make);
