// oxlint-disable effecttsgo/node-builtin-import -- XDG font symlink setup and path joining require Node builtins.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as HostProcess from "@onicode/shared/HostProcess";

import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import { booleanAt, decodeJsonText } from "../cdp/json.ts";
import type { GlStage } from "../core/HostLaunchMemory.ts";
import type { SecureFs } from "../core/SecureFs.ts";
import { classifyGl, isSoftwareRenderer, reconcileGl } from "../stealth/gpu.ts";
import type { EnvLookup, IsolatedXdgData } from "./Flatpak.ts";
import { type ProxySpec, formatProxyFlags } from "./proxy.ts";

export { classifyGl, isSoftwareRenderer, reconcileGl };

/** 100 MiB cap on the cross-session RFC-9111 HTTP cache. */
export const DISK_CACHE_SIZE_BYTES = 104_857_600;

/** Flags applied to every isolated Chrome launch (parity with Rust obu v4.15.0 `STEALTH_FLAGS`). */
export const STEALTH_FLAGS: ReadonlyArray<string> = [
  "--disable-extensions",
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-default-apps",
  "--disable-domain-reliability",
  "--disable-breakpad",
  "--disable-dev-shm-usage",
  "--disable-background-networking",
  "--disable-sync",
  "--disable-features=PdfPlugin,OptimizationHints,OptimizationGuideModelDownloading,Translate,InterestFeedContentSuggestions",
  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
];

/** Headless mode flag; omits `--disable-gpu` so the GL ladder can still reach hardware EGL. */
export const HEADLESS_FLAGS: ReadonlyArray<string> = ["--headless=new"];

/** Default GL ladder: native EGL retried once, then platform native GL, then SwiftShader. */
export const GL_STAGES: ReadonlyArray<GlStage> = ["gl-egl", "gl-egl", "gl", "swiftshader"];

export const stageLabel = (stage: GlStage): string => {
  switch (stage) {
    case "gl-egl":
      return "native-gl-egl";
    case "gl":
      return "native-gl";
    case "swiftshader":
      return "swiftshader";
  }
};

/** Promotes a host-learned working GL stage to the front while keeping every fallback behind it. */
export const orderedGlStages = (preferred: GlStage | undefined): ReadonlyArray<GlStage> => {
  if (preferred === undefined || GL_STAGES[0] === preferred) return [...GL_STAGES];
  const out: Array<GlStage> = [preferred];
  for (const stage of GL_STAGES) {
    if (stage !== preferred) out.push(stage);
  }
  return out;
};

/** Resolves effective audio opt-in from `OBU_AUDIO` override and persisted `audio.json` (default muted). */
export const audioEnabledFrom = (envOverride: string | undefined, persisted: boolean): boolean => {
  const normalized = envOverride?.trim().toLowerCase();
  if (normalized === "1" || normalized === "on" || normalized === "true" || normalized === "yes") {
    return true;
  }
  if (normalized === "0" || normalized === "off" || normalized === "false" || normalized === "no") {
    return false;
  }
  return persisted;
};

export const readAudioPersisted = Effect.fn("flags.readAudioPersisted")(function* (
  obuRoot: string,
  fs: SecureFs["Service"],
) {
  const bytes = yield* Effect.result(fs.readFileNoFollow(NodePath.join(obuRoot, "audio.json")));
  if (Result.isFailure(bytes)) return false;
  const decoded = yield* Effect.result(decodeJsonText(new TextDecoder().decode(bytes.success)));
  if (Result.isFailure(decoded)) return false;
  return booleanAt(decoded.success, "enabled") === true;
});

/**
 * Splits `OBU_CHROME_FLAGS` shell-style (`'` and `"` group tokens, mid-word quotes allowed,
 * backslashes literal for Windows paths). Errors never echo input.
 */
export const splitChromeFlags = (
  raw: string | undefined,
): Result.Result<ReadonlyArray<string>, string> => {
  if (raw === undefined || raw.length === 0) return Result.succeed([]);
  const args: Array<string> = [];
  let current = "";
  let inArg = false;
  let quote: "'" | '"' | undefined;

  for (const ch of raw) {
    if (quote !== undefined) {
      if (ch === quote) {
        quote = undefined;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inArg = true;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (inArg) {
        args.push(current);
        current = "";
        inArg = false;
      }
      continue;
    }
    current += ch;
    inArg = true;
  }

  if (quote !== undefined) {
    return Result.fail(
      'OBU_CHROME_FLAGS has an unterminated quote (value not shown); close it, e.g. --user-agent="Mozilla/5.0 (X11; Linux x86_64) ..."',
    );
  }
  if (inArg) args.push(current);
  return Result.succeed(args);
};

const FEATURE_KEYS = ["--enable-features=", "--disable-features="] as const;

/** Folds every `--enable-features=` / `--disable-features=` into the first occurrence of each. */
export const mergeFeatureLists = (args: ReadonlyArray<string>): ReadonlyArray<string> => {
  const out: Array<string> = [];
  for (const arg of args) {
    const key = FEATURE_KEYS.find((prefix) => arg.startsWith(prefix));
    if (key === undefined) {
      out.push(arg);
      continue;
    }
    const existingIdx = out.findIndex((item) => item.startsWith(key));
    if (existingIdx === -1) {
      out.push(arg);
      continue;
    }
    let merged = out[existingIdx] ?? key;
    const incoming = arg
      .slice(key.length)
      .split(",")
      .filter((feature) => feature.length > 0);
    const present = new Set(
      merged
        .slice(key.length)
        .split(",")
        .filter((feature) => feature.length > 0),
    );
    for (const feature of incoming) {
      if (!present.has(feature)) {
        merged = merged.length > key.length ? `${merged},${feature}` : `${merged}${feature}`;
        present.add(feature);
      }
    }
    out[existingIdx] = merged;
  }
  return out;
};

export interface LaunchArgsConfig {
  readonly stage: GlStage;
  readonly headful: boolean;
  readonly noSandbox: boolean;
  readonly muteAudio: boolean;
  readonly port: number;
  readonly userDataDir: string;
  readonly diskCacheDir?: string | undefined;
  readonly proxy?: ProxySpec | undefined;
  readonly proxyBypassList?: string | undefined;
  readonly userAgent?: string | undefined;
  readonly lang?: string | undefined;
  readonly remoteAllowOrigins?: string | undefined;
  readonly extra: ReadonlyArray<string>;
  readonly platform?: NodeJS.Platform | undefined;
}

/** Builds isolated agent-lane Chrome CLI arguments (WS transport only; parity with Rust `launch_args`). */
export const launchArgs = (cfg: LaunchArgsConfig): ReadonlyArray<string> => {
  const platform = cfg.platform ?? HostProcess.Platform.defaultValue();
  const isLinuxLike = platform === "linux" || platform === "android";
  const args: Array<string> = [...STEALTH_FLAGS];

  if (cfg.muteAudio) args.push("--mute-audio");
  if (platform === "darwin" && !cfg.extra.includes("--use-mock-keychain")) {
    args.push("--use-mock-keychain");
  }
  if (cfg.noSandbox) args.push("--no-sandbox");
  if (!cfg.headful) args.push(...HEADLESS_FLAGS);

  args.push("--enable-unsafe-swiftshader", "--ignore-gpu-blocklist");

  if (isLinuxLike && cfg.headful) {
    args.push("--ozone-platform=x11");
  }

  switch (cfg.stage) {
    case "gl-egl":
      if (isLinuxLike) args.push("--use-angle=gl-egl");
      break;
    case "gl":
      if (isLinuxLike) args.push("--use-angle=gl");
      else if (platform === "darwin") args.push("--use-angle=metal");
      else if (platform === "win32") args.push("--use-angle=d3d11");
      break;
    case "swiftshader":
      args.push("--use-angle=swiftshader");
      break;
  }

  args.push(`--remote-debugging-port=${cfg.port}`);
  if (cfg.remoteAllowOrigins !== undefined && cfg.remoteAllowOrigins.length > 0) {
    args.push(`--remote-allow-origins=${cfg.remoteAllowOrigins}`);
  }
  args.push(`--user-data-dir=${cfg.userDataDir}`);

  if (
    cfg.diskCacheDir !== undefined &&
    !cfg.extra.some((flag) => flag.startsWith("--disk-cache-dir"))
  ) {
    args.push(`--disk-cache-dir=${cfg.diskCacheDir}`);
    if (!cfg.extra.some((flag) => flag.startsWith("--disk-cache-size"))) {
      args.push(`--disk-cache-size=${DISK_CACHE_SIZE_BYTES}`);
    }
  }

  if (cfg.proxy !== undefined) {
    args.push(
      ...formatProxyFlags(cfg.proxy, {
        bypassList: cfg.proxyBypassList,
        forceWebRtcProxy: false,
      }),
    );
  }

  if (cfg.userAgent !== undefined && cfg.userAgent.length > 0) {
    args.push(`--user-agent=${cfg.userAgent}`);
  }
  if (cfg.lang !== undefined && cfg.lang.length > 0) {
    args.push(`--lang=${cfg.lang}`);
  }

  if (isLinuxLike && cfg.headful) {
    args.push("--window-size=1920,1080");
  }

  args.push(...cfg.extra);
  return mergeFeatureLists(args);
};

export interface RealLaunchArgsConfig {
  readonly headless: boolean;
  readonly noSandbox: boolean;
  readonly muteAudio: boolean;
  readonly ozoneX11: boolean;
  readonly port: number;
  readonly userDataDir: string;
  readonly profileDirectory?: string | undefined;
  readonly proxy?: ProxySpec | undefined;
  readonly proxyBypassList?: string | undefined;
  readonly remoteAllowOrigins?: string | undefined;
  readonly extra: ReadonlyArray<string>;
}

/** Builds personal-clone Chrome CLI arguments without stealth masks (parity with Rust `launch_args_real`). */
export const launchArgsReal = (cfg: RealLaunchArgsConfig): ReadonlyArray<string> => {
  const args: Array<string> = [
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-dev-shm-usage",
    "--disable-features=PdfPlugin",
  ];

  if (cfg.muteAudio) args.push("--mute-audio");
  if (cfg.noSandbox) args.push("--no-sandbox");
  if (cfg.headless) {
    args.push(
      ...HEADLESS_FLAGS,
      "--window-size=1920,1080",
      "--enable-unsafe-swiftshader",
      "--ignore-gpu-blocklist",
    );
  }
  if (cfg.ozoneX11) args.push("--ozone-platform=x11");

  args.push(`--remote-debugging-port=${cfg.port}`);
  if (cfg.remoteAllowOrigins !== undefined && cfg.remoteAllowOrigins.length > 0) {
    args.push(`--remote-allow-origins=${cfg.remoteAllowOrigins}`);
  }
  args.push(`--user-data-dir=${cfg.userDataDir}`);

  if (
    cfg.profileDirectory !== undefined &&
    cfg.profileDirectory.length > 0 &&
    cfg.profileDirectory !== "."
  ) {
    args.push(`--profile-directory=${cfg.profileDirectory}`);
  }

  if (cfg.proxy !== undefined) {
    args.push(
      ...formatProxyFlags(cfg.proxy, {
        bypassList: cfg.proxyBypassList,
        forceWebRtcProxy: true,
      }),
    );
  }

  args.push(...cfg.extra);
  return mergeFeatureLists(args);
};

const hostEnv: EnvLookup = (key) => process.env[key];

/**
 * Prepares `<userDataDir>/.obu-xdg-data` (0700) on Linux so Chromium cannot overwrite the user's
 * real `.desktop` launchers or icons while preserving read access to user fonts and XDG_DATA_DIRS.
 */
export const prepareIsolatedXdgDataHome = Effect.fn("flags.prepareIsolatedXdgDataHome")(function* (
  userDataDir: string,
  options: {
    readonly linkFonts: boolean;
    readonly fs: SecureFs["Service"];
    readonly env?: EnvLookup | undefined;
  },
) {
  const env = options.env ?? hostEnv;
  const dataHome = NodePath.join(userDataDir, ".obu-xdg-data");
  yield* options.fs.createDirAll(NodePath.join(dataHome, "applications")).pipe(Effect.ignore);

  const rawXdgHome = env("XDG_DATA_HOME")?.trim();
  const home = env("HOME")?.trim();
  const realDataHome =
    rawXdgHome !== undefined && rawXdgHome.length > 0 && NodePath.isAbsolute(rawXdgHome)
      ? rawXdgHome
      : home !== undefined && home.length > 0
        ? NodePath.join(home, ".local", "share")
        : undefined;

  if (options.linkFonts && realDataHome !== undefined) {
    const srcFonts = NodePath.join(realDataHome, "fonts");
    const dstFonts = NodePath.join(dataHome, "fonts");
    yield* Effect.promise(async () => {
      try {
        const srcStat = await NodeFSP.stat(srcFonts);
        if (!srcStat.isDirectory()) return;
        const dstExists = await NodeFSP.lstat(dstFonts)
          .then(() => true)
          .catch(() => false);
        if (!dstExists) await NodeFSP.symlink(srcFonts, dstFonts);
      } catch {
        // Optional user fonts directory does not exist.
      }
    });
  }

  const existingDirs = env("XDG_DATA_DIRS")?.trim();
  const baseDirs =
    existingDirs !== undefined && existingDirs.length > 0
      ? existingDirs.split(":").filter((part) => part.length > 0)
      : ["/usr/local/share", "/usr/share"];
  const dirs =
    realDataHome !== undefined && !baseDirs.includes(realDataHome)
      ? [realDataHome, ...baseDirs]
      : baseDirs;

  const result: IsolatedXdgData = {
    dataHome,
    dataDirs: dirs.join(":"),
  };
  return result;
});

/** True when `/tmp` (or platform tmpdir) exceeds 48 bytes and macOS needs `TMPDIR=/tmp` for Chromium's unix socket. */
export const needsShortTmpdir = (
  tmpdir: string,
  platform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
): boolean =>
  platform !== "win32" && NodeFS.existsSync("/tmp") && Buffer.byteLength(tmpdir, "utf8") > 48;
