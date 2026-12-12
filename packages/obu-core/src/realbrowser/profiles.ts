// oxlint-disable effecttsgo/node-builtin-import -- Reading browser profiles, DevToolsActivePort, SingletonLock and loopback probes require Node builtins.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import * as HostProcess from "@onicode/shared/HostProcess";

import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  cmdlineIsChromium,
  cmdlineNamesUserDataDir,
  endpointOwnedByOwnBrowser,
  isPidAlive,
  processIsChrome,
} from "../browser/processTree.ts";
import { devtoolsListening } from "../cdp/discovery.ts";
import { isJsonObject } from "../cdp/json.ts";

export { devtoolsListening };

const isLinuxPlatform = (platform: NodeJS.Platform): boolean =>
  platform === "linux" || platform === "android";

export interface ProfileInfo {
  /** Directory key (`Default`, `Profile 1`, or `.` for Opera flat-root). */
  readonly key: string;
  /** Display name from `Local State` (`profile.info_cache`), or `key`. */
  readonly name: string;
  /** Profile directory where Preferences/Cookies live. */
  readonly path: string;
  /** User-data-dir root passed to `--user-data-dir`. */
  readonly root: string;
  /** Latest modification timestamp in Unix seconds across active profile files. */
  readonly lastUsed: number;
}

const statSyncSafe = (path: string): NodeFS.Stats | undefined => {
  try {
    return NodeFS.statSync(path);
  } catch {
    return undefined;
  }
};

const lstatSyncSafe = (path: string): NodeFS.Stats | undefined => {
  try {
    return NodeFS.lstatSync(path);
  } catch {
    return undefined;
  }
};

const readTextSync = (path: string): string | undefined => {
  try {
    return NodeFS.readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

const readBytesSync = (path: string): Uint8Array | undefined => {
  try {
    return new Uint8Array(NodeFS.readFileSync(path));
  } catch {
    return undefined;
  }
};

const readDirSync = (path: string): ReadonlyArray<string> => {
  try {
    return NodeFS.readdirSync(path);
  } catch {
    return [];
  }
};

const readLinkSync = (path: string): string | undefined => {
  try {
    return NodeFS.readlinkSync(path);
  } catch {
    return undefined;
  }
};

const parseJsonSafe = (raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
};

const isFileSync = (path: string): boolean => statSyncSafe(path)?.isFile() === true;
const isDirSync = (path: string): boolean => statSyncSafe(path)?.isDirectory() === true;

const profileLastUsedSecs = (profileDir: string): number => {
  const candidates = [
    NodePath.join(profileDir, "Preferences"),
    NodePath.join(profileDir, "Cookies"),
    NodePath.join(profileDir, "Cookies-wal"),
    NodePath.join(profileDir, "Network", "Cookies"),
    NodePath.join(profileDir, "Network", "Cookies-wal"),
    NodePath.join(profileDir, "History"),
    NodePath.join(profileDir, "Local Storage", "leveldb"),
  ];
  let maxSecs = 0;
  for (const candidate of candidates) {
    const stat = statSyncSafe(candidate);
    if (stat !== undefined) {
      const secs = Math.floor(stat.mtimeMs / 1000);
      if (secs > maxSecs) maxSecs = secs;
    }
  }
  return maxSecs;
};

/**
 * Enumerates user profiles under `root` from `Local State` + directory scan (excluding Chrome's
 * internal `System Profile` / `Guest Profile`, rejecting traversal/symlinks, supporting Opera's
 * flat-root `.` sentinel), sorted most-recently-used first.
 */
export const listProfiles = (root: string): ReadonlyArray<ProfileInfo> => {
  const names = new Map<string, string>();
  const activeKeys = new Set<string>();

  const localStateRaw = readTextSync(NodePath.join(root, "Local State"));
  const parsed = localStateRaw === undefined ? undefined : parseJsonSafe(localStateRaw);
  const profileObj =
    isJsonObject(parsed) && isJsonObject(parsed.profile) ? parsed.profile : undefined;

  if (profileObj !== undefined) {
    if (typeof profileObj.last_used === "string" && profileObj.last_used.length > 0) {
      activeKeys.add(profileObj.last_used);
    }
    if (Array.isArray(profileObj.last_active_profiles)) {
      for (const item of profileObj.last_active_profiles) {
        if (typeof item === "string" && item.length > 0) activeKeys.add(item);
      }
    }
    if (isJsonObject(profileObj.info_cache)) {
      for (const [key, entry] of Object.entries(profileObj.info_cache)) {
        const displayName =
          isJsonObject(entry) && typeof entry.name === "string" && entry.name.length > 0
            ? entry.name
            : key;
        names.set(key, displayName);
      }
    }
  }

  for (const entry of readDirSync(root)) {
    const full = NodePath.join(root, entry);
    if (!isDirSync(full)) continue;
    if (
      isFileSync(NodePath.join(full, "Preferences")) ||
      isFileSync(NodePath.join(full, "Cookies")) ||
      isFileSync(NodePath.join(full, "Network", "Cookies")) ||
      isFileSync(NodePath.join(full, "History"))
    ) {
      if (!names.has(entry)) names.set(entry, "");
    }
  }

  names.delete("System Profile");
  names.delete("Guest Profile");

  const out: Array<ProfileInfo> = [];
  for (const [key, rawName] of names.entries()) {
    if (key.length === 0 || key === "." || key === ".." || /[/\\:\0]/u.test(key)) {
      continue;
    }
    const profilePath = NodePath.join(root, key);
    const lstat = lstatSyncSafe(profilePath);
    if (lstat === undefined || !lstat.isDirectory() || lstat.isSymbolicLink()) continue;

    out.push({
      key,
      name: rawName.length > 0 ? rawName : key,
      path: profilePath,
      root,
      lastUsed: profileLastUsedSecs(profilePath),
    });
  }

  // Flat-root browsers (Opera / Opera GX) keep Preferences directly inside root.
  if (out.length === 0 && isFileSync(NodePath.join(root, "Preferences"))) {
    out.push({
      key: ".",
      name: "Default",
      path: root,
      root,
      lastUsed: profileLastUsedSecs(root),
    });
  }

  out.sort((a, b) => {
    if (b.lastUsed !== a.lastUsed) return b.lastUsed - a.lastUsed;
    const aActive = activeKeys.has(a.key) ? 1 : 0;
    const bActive = activeKeys.has(b.key) ? 1 : 0;
    if (bActive !== aActive) return bActive - aActive;
    return a.key.localeCompare(b.key);
  });

  return out;
};

/** Parses line 1 of Chrome's `DevToolsActivePort` file into a port in 1..65535. */
export const parseDevToolsActivePort = (body: string): number | undefined => {
  const firstLine = body.split(/\r?\n/u)[0]?.trim();
  if (firstLine === undefined || !/^\d+$/u.test(firstLine)) return undefined;
  const port = Number(firstLine);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined;
};

/** Parses `--remote-debugging-port=<N>` (N > 0) from a NUL- or whitespace-delimited cmdline. */
export const parseRemoteDebuggingPortArg = (cmdline: Uint8Array | string): number | undefined => {
  const text =
    typeof cmdline === "string"
      ? cmdline
      : new TextDecoder("utf-8", { fatal: false }).decode(cmdline);
  for (const token of text.split(/[\0 \t\n\r]+/u)) {
    if (!token.startsWith("--remote-debugging-port=")) continue;
    const raw = token.slice("--remote-debugging-port=".length);
    if (!/^\d+$/u.test(raw)) continue;
    const port = Number(raw);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) return port;
  }
  return undefined;
};

/** Parses the PID from Chrome's `SingletonLock` symlink target (`<hostname>-<pid>`). */
export const parseSingletonOwner = (target: string): number | undefined => {
  const dash = target.lastIndexOf("-");
  if (dash === -1) return undefined;
  const tail = target.slice(dash + 1);
  if (!/^\d+$/u.test(tail)) return undefined;
  const pid = Number(tail);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
};

const procFdsTouchRoot = (
  pid: number,
  root: string,
  canon: string | undefined,
  rootDevIno: readonly [number, number] | undefined,
): boolean => {
  for (const fd of readDirSync(`/proc/${pid}/fd`)) {
    const fdPath = `/proc/${pid}/fd/${fd}`;
    const link = readLinkSync(fdPath);
    if (link === undefined) continue;
    if (
      link === root ||
      link.startsWith(`${root}/`) ||
      (canon !== undefined && (link === canon || link.startsWith(`${canon}/`)))
    ) {
      return true;
    }
    if (!link.startsWith("/") || rootDevIno === undefined) continue;
    const stat = statSyncSafe(fdPath);
    if (stat !== undefined && stat.dev === rootDevIno[0] && stat.ino === rootDevIno[1]) {
      return true;
    }
  }
  return false;
};

const sandboxBrowserHoldingRoot = (root: string): number | undefined => {
  if (!isLinuxPlatform(HostProcess.Platform.defaultValue())) return undefined;
  const me = process.pid;
  let canon: string | undefined;
  try {
    canon = NodeFS.realpathSync(root);
  } catch {
    canon = undefined;
  }
  const rootStat = statSyncSafe(root);
  const rootDevIno: readonly [number, number] | undefined =
    rootStat === undefined ? undefined : [rootStat.dev, rootStat.ino];

  for (const entry of readDirSync("/proc")) {
    if (!/^\d+$/u.test(entry)) continue;
    const pid = Number(entry);
    if (pid <= 2 || pid === me) continue;
    const cmdline = readBytesSync(`/proc/${pid}/cmdline`);
    if (cmdline === undefined || cmdline.length === 0) continue;
    const text = new TextDecoder("utf-8", { fatal: false }).decode(cmdline);
    if (text.split(/[\0 ]/u).some((arg) => arg.startsWith("--type="))) continue;
    if (!cmdlineIsChromium(cmdline)) continue;
    if (
      cmdlineNamesUserDataDir(cmdline, root) ||
      (canon !== undefined && cmdlineNamesUserDataDir(cmdline, canon)) ||
      procFdsTouchRoot(pid, root, canon, rootDevIno)
    ) {
      return pid;
    }
  }
  return undefined;
};

/** Returns the PID of the live Chromium process holding `root`, if any. */
export const profileOwnerPid = (root: string): number | undefined => {
  const target = readLinkSync(NodePath.join(root, "SingletonLock"));
  if (target !== undefined) {
    const pid = parseSingletonOwner(target);
    if (pid !== undefined && pid > 1 && isPidAlive(pid) && processIsChrome(pid)) {
      return pid;
    }
  }
  return sandboxBrowserHoldingRoot(root);
};

/** Debug port advertised by `DevToolsActivePort` or (on Linux) the live browser's cmdline flag. */
export const devtoolsPort = (root: string): number | undefined => {
  const body = readTextSync(NodePath.join(root, "DevToolsActivePort"));
  if (body !== undefined) {
    const port = parseDevToolsActivePort(body);
    if (port !== undefined) return port;
  }
  if (isLinuxPlatform(HostProcess.Platform.defaultValue())) {
    const pid = profileOwnerPid(root);
    if (pid !== undefined) {
      const cmdline = readBytesSync(`/proc/${pid}/cmdline`);
      if (cmdline !== undefined) {
        const port = parseRemoteDebuggingPortArg(cmdline);
        if (port !== undefined) return port;
      }
    }
  }
  return undefined;
};

const tcpConnectOk = (host: string, port: number, timeoutMs: number): Effect.Effect<boolean> =>
  Effect.callback<boolean>((resume) => {
    let settled = false;
    const socket = NodeNet.connect({ host, port });
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resume(Effect.succeed(ok));
    };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    return Effect.sync(() => {
      settled = true;
      socket.destroy();
    });
  }).pipe(
    Effect.timeoutOption(Duration.millis(timeoutMs)),
    Effect.map(Option.getOrElse(() => false)),
  );

/** Probes `127.0.0.1:port` then `[::1]:port` within 80ms each. */
export const loopbackPortReachable = Effect.fn("realbrowser.loopbackPortReachable")(function* (
  port: number,
) {
  if (yield* tcpConnectOk("127.0.0.1", port, 80)) return true;
  return yield* tcpConnectOk("::1", port, 80);
});

/** Probes `127.0.0.1:port` within 250ms. */
export const loopbackListening = (port: number): Effect.Effect<boolean> =>
  tcpConnectOk("127.0.0.1", port, 250);

/** Live debug port owned by a real browser of this user on `root`, filtering stale `DevToolsActivePort` files. */
export const devtoolsPortLive = Effect.fn("realbrowser.devtoolsPortLive")(function* (root: string) {
  // Untraced: internal check inside devtoolsPortLive.
  const isLive = Effect.fnUntraced(function* (port: number) {
    if (!endpointOwnedByOwnBrowser(port)) return false;
    return yield* loopbackPortReachable(port);
  });

  const body = readTextSync(NodePath.join(root, "DevToolsActivePort"));
  if (body !== undefined) {
    const port = parseDevToolsActivePort(body);
    if (port !== undefined && (yield* isLive(port))) {
      const livePort: number | undefined = port;
      return livePort;
    }
  }

  if (isLinuxPlatform(yield* HostProcess.Platform)) {
    const pid = profileOwnerPid(root);
    if (pid !== undefined) {
      const cmdline = readBytesSync(`/proc/${pid}/cmdline`);
      const port = cmdline === undefined ? undefined : parseRemoteDebuggingPortArg(cmdline);
      if (port !== undefined && (yield* isLive(port))) {
        const livePort: number | undefined = port;
        return livePort;
      }
    }
  }

  const none: number | undefined = undefined;
  return none;
});

const singletonSocketActive = (root: string, platform: NodeJS.Platform): Effect.Effect<boolean> => {
  if (platform === "win32") return Effect.succeed(false);
  const socketPath = NodePath.join(root, "SingletonSocket");
  return Effect.callback<boolean>((resume) => {
    let settled = false;
    const socket = NodeNet.connect({ path: socketPath });
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resume(Effect.succeed(ok));
    };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    return Effect.sync(() => {
      settled = true;
      socket.destroy();
    });
  }).pipe(Effect.timeoutOption(Duration.millis(80)), Effect.map(Option.getOrElse(() => false)));
};

/** Describes who holds `root` if a live browser process is currently using it. */
export const profileInUse = Effect.fn("realbrowser.profileInUse")(function* (root: string) {
  const pid = profileOwnerPid(root);
  if (pid !== undefined) {
    const label: string | undefined = `pid ${pid}`;
    return label;
  }
  const platform = yield* HostProcess.Platform;
  if (platform !== "win32" && (yield* singletonSocketActive(root, platform))) {
    const target = readLinkSync(NodePath.join(root, "SingletonLock"));
    const owner = target === undefined ? undefined : parseSingletonOwner(target);
    const label: string | undefined =
      owner === undefined ? "SingletonSocket active" : `pid ${owner}`;
    return label;
  }
  if (platform === "win32" && NodeFS.existsSync(NodePath.join(root, "lockfile"))) {
    const label: string | undefined = "lock file held";
    return label;
  }
  const none: string | undefined = undefined;
  return none;
});

export const sameDir = (a: string, b: string): boolean => {
  if (a === b) return true;
  try {
    return NodeFS.realpathSync(a) === NodeFS.realpathSync(b);
  } catch {
    return false;
  }
};
