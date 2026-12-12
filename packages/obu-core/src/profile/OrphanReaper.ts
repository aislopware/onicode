// oxlint-disable effecttsgo/node-builtin-import -- Orphan reaping inspects SingletonLock symlinks and Linux /proc Xvfb entries.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as HostProcess from "@onicode/shared/HostProcess";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import {
  cmdlineHasToken,
  isPidAlive,
  killProcessForce,
  killProcessGraceful,
  processIsChrome,
  processUid,
  processUsesDir,
  processesOnUserDataDir,
  procPpid,
} from "../browser/processTree.ts";
import * as ObuPaths from "../core/ObuPaths.ts";
import * as SecureFs from "../core/SecureFs.ts";
import { parseSessionDirPid, removeTree, syncBackSession } from "./copy.ts";
import { acquireTemplateLock, parseLockContent } from "./locks.ts";

const XVFB_DISPLAY_MIN = 99;
const XVFB_DISPLAY_MAX = 199;
const XVFB_START_SLACK_SECS = 5;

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

let cachedClkTck: number | undefined;
const clockTicksPerSec = (): number => {
  if (cachedClkTck !== undefined) return cachedClkTck;
  try {
    const raw = NodeChildProcess.execFileSync("getconf", ["CLK_TCK"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1_000,
    }).trim();
    const parsed = Number(raw);
    cachedClkTck = Number.isInteger(parsed) && parsed > 0 ? parsed : 100;
  } catch {
    cachedClkTck = 100;
  }
  return cachedClkTck;
};

/**
 * Returns `true` when `dirPath` is a `sess-<pid>` directory whose owner (from `.obu-owner`,
 * falling back to the directory name) is neither this process nor alive.
 */
export const sessionOwnerDead = (
  dirOrName: string,
  pidAlive: (pid: number) => boolean = isPidAlive,
  selfPid: number = process.pid,
): boolean => {
  const name = NodePath.basename(dirOrName);
  const namePid = parseSessionDirPid(name);
  if (namePid === undefined) return false;
  const ownerRaw = readTextSync(NodePath.join(dirOrName, ".obu-owner"))?.trim();
  const ownerPid =
    ownerRaw !== undefined && /^\d+$/u.test(ownerRaw) && Number.isSafeInteger(Number(ownerRaw))
      ? Number(ownerRaw)
      : namePid;
  return ownerPid > 0 && ownerPid !== selfPid && !pidAlive(ownerPid);
};

/** Parses the Chrome PID encoded in `<dir>/SingletonLock` (symlink target `<host>-<pid>`). */
export const readSingletonPid = (dir: string): Effect.Effect<number | undefined> =>
  Effect.promise(async () => {
    try {
      const target = await NodeFSP.readlink(NodePath.join(dir, "SingletonLock"));
      const dash = target.lastIndexOf("-");
      if (dash === -1) return undefined;
      const tail = target.slice(dash + 1);
      if (!/^\d+$/u.test(tail)) return undefined;
      const pid = Number(tail);
      return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
    } catch {
      return undefined;
    }
  });

/** Returns `true` if a live Chrome process still owns `dir`. */
export const profileInUse = Effect.fn("OrphanReaper.profileInUse")(function* (dir: string) {
  const singletonPid = yield* readSingletonPid(dir);
  if (
    singletonPid !== undefined &&
    isPidAlive(singletonPid) &&
    processIsChrome(singletonPid) &&
    processUsesDir(singletonPid, dir)
  ) {
    return true;
  }
  return processesOnUserDataDir(dir).length > 0;
});

/** Recovers from a crash mid-swap between `templateDir` and `oldDir`, removing stale `tmpDir`. */
export const restoreInterruptedSwap = Effect.fn("OrphanReaper.restoreInterruptedSwap")(function* (
  templateDir: string,
  oldDir: string,
  tmpDir: string,
  fs: SecureFs.SecureFs["Service"],
) {
  const hasTemplate =
    (yield* fs.lstat(templateDir).pipe(Effect.orElseSucceed(() => undefined))) !== undefined;
  const hasOld =
    (yield* fs.lstat(oldDir).pipe(Effect.orElseSucceed(() => undefined))) !== undefined;
  if (!hasTemplate && hasOld) {
    yield* fs.rename(oldDir, templateDir).pipe(Effect.ignore);
  } else if (hasOld) {
    yield* removeTree(oldDir);
  }
  yield* removeTree(tmpDir);
});

export const restoreInterruptedRealSwap = Effect.fn("OrphanReaper.restoreInterruptedRealSwap")(
  function* (realRoot: string, fs: SecureFs.SecureFs["Service"]) {
    const templateDir = NodePath.join(realRoot, "template");
    for (const oldName of [".template.old", "template.old"]) {
      const oldDir = NodePath.join(realRoot, oldName);
      const hasTemplate =
        (yield* fs.lstat(templateDir).pipe(Effect.orElseSucceed(() => undefined))) !== undefined;
      const hasOld =
        (yield* fs.lstat(oldDir).pipe(Effect.orElseSucceed(() => undefined))) !== undefined;
      if (!hasTemplate && hasOld) {
        yield* fs.rename(oldDir, templateDir).pipe(Effect.ignore);
      } else if (hasOld) {
        yield* removeTree(oldDir);
      }
    }
    yield* removeTree(NodePath.join(realRoot, "template.sync"));
    yield* removeTree(NodePath.join(realRoot, "template.tmp"));
  },
);

/** Matches Linux `/proc/<pid>/cmdline` for an `Xvfb :<displayNum>` server. */
export const xvfbCmdlineMatches = (cmdline: Uint8Array | string, displayNum: number): boolean => {
  const text =
    typeof cmdline === "string"
      ? cmdline
      : new TextDecoder("utf-8", { fatal: false }).decode(cmdline);
  const argv0 = text.split("\0")[0] ?? "";
  if (NodePath.posix.basename(argv0) !== "Xvfb") return false;
  return cmdlineHasToken(text, `:${displayNum}`);
};

const isOrphanedLinuxProcess = (pid: number): boolean => {
  const ppid = procPpid(pid);
  if (ppid === 1) return true;
  if (ppid <= 0) return false;
  const comm = readTextSync(`/proc/${ppid}/comm`)?.trim();
  return comm === "systemd";
};

const procStartEpochSecs = (pid: number, nowSecs: number): number | undefined => {
  const stat = readTextSync(`/proc/${pid}/stat`);
  const uptimeText = readTextSync("/proc/uptime");
  if (stat === undefined || uptimeText === undefined) return undefined;
  const close = stat.lastIndexOf(")");
  if (close === -1) return undefined;
  const fields = stat
    .slice(close + 1)
    .trim()
    .split(/\s+/u);
  // Field 22 (1-indexed) is starttime; after ') ' (fields 1 & 2) it is index 19.
  const ticksRaw = fields[19];
  const uptimeRaw = uptimeText.trim().split(/\s+/u)[0];
  if (ticksRaw === undefined || uptimeRaw === undefined || !/^\d+$/u.test(ticksRaw))
    return undefined;
  const uptimeSecs = Number(uptimeRaw);
  if (!Number.isFinite(uptimeSecs)) return undefined;
  const ticks = Number(ticksRaw);
  const bootEpoch = nowSecs - uptimeSecs;
  return bootEpoch + ticks / clockTicksPerSec();
};

const findOrphanedXvfbPid = (
  displayNum: number,
  claimMtimeSecs: number,
  nowSecs: number,
): number | undefined => {
  const uid = process.getuid?.();
  if (uid === undefined) return undefined;
  for (const entry of readDirSync("/proc")) {
    if (!/^\d+$/u.test(entry)) continue;
    const pid = Number(entry);
    if (processUid(pid) !== uid) continue;
    if (!isOrphanedLinuxProcess(pid)) continue;
    const cmdline = readBytesSync(`/proc/${pid}/cmdline`);
    if (cmdline === undefined || !xvfbCmdlineMatches(cmdline, displayNum)) continue;
    const startSecs = procStartEpochSecs(pid, nowSecs);
    if (startSecs !== undefined && startSecs > claimMtimeSecs + XVFB_START_SLACK_SECS) continue;
    return pid;
  }
  return undefined;
};

export interface ReapOptions {
  readonly pidAlive?: ((pid: number) => boolean) | undefined;
}

export class OrphanReaper extends Context.Service<
  OrphanReaper,
  {
    readonly reapOrphans: (options?: ReapOptions) => Effect.Effect<number>;
    readonly reapOrphansAt: (obuDir: string, options?: ReapOptions) => Effect.Effect<number>;
    readonly reapRealRoots: (obuDir: string, options?: ReapOptions) => Effect.Effect<number>;
    readonly reapDeadSession: (
      root: string,
      sessionDir: string,
      options?: {
        readonly realRoot?: boolean | undefined;
        readonly pidAlive?: ((pid: number) => boolean) | undefined;
      },
    ) => Effect.Effect<boolean>;
    readonly reapXvfb: (tmpDir?: string) => Effect.Effect<number>;
  }
>()("@onicode/obu-core/profile/OrphanReaper") {}

const make = Effect.gen(function* () {
  const paths = yield* ObuPaths.ObuPaths;
  const fs = yield* SecureFs.SecureFs;

  const stopSessionProcesses = Effect.fn("OrphanReaper.stopSessionProcesses")(function* (
    sessionDir: string,
  ) {
    const collectPids = Effect.gen(function* () {
      const pids = new Set<number>();
      const singletonPid = yield* readSingletonPid(sessionDir);
      if (
        singletonPid !== undefined &&
        isPidAlive(singletonPid) &&
        processIsChrome(singletonPid) &&
        processUsesDir(singletonPid, sessionDir)
      ) {
        pids.add(singletonPid);
      }
      for (const pid of processesOnUserDataDir(sessionDir)) pids.add(pid);
      return [...pids];
    });

    // Untraced: internal polling loop inside stopSessionProcesses.
    const waitReleased = Effect.fnUntraced(function* () {
      for (let attempt = 0; attempt < 20; attempt += 1) {
        if (!(yield* profileInUse(sessionDir))) return true;
        yield* Effect.sleep(Duration.millis(100));
      }
      return !(yield* profileInUse(sessionDir));
    });

    const firstPids = yield* collectPids;
    if (firstPids.length === 0) return true;
    for (const pid of firstPids) killProcessGraceful(pid);
    if (yield* waitReleased()) return true;

    const remainingPids = yield* collectPids;
    for (const pid of remainingPids) killProcessForce(pid);
    return yield* waitReleased();
  });

  const reapDeadSession = Effect.fn("OrphanReaper.reapDeadSession")(function* (
    root: string,
    sessionDir: string,
    options?: {
      readonly realRoot?: boolean | undefined;
      readonly pidAlive?: ((pid: number) => boolean) | undefined;
    },
  ) {
    if (yield* profileInUse(sessionDir)) {
      const stopped = yield* stopSessionProcesses(sessionDir);
      if (!stopped) {
        yield* Effect.logWarning(`[profile] leaving ${sessionDir} in place: Chrome still holds it`);
        return false;
      }
    }

    const ownerPid = parseSessionDirPid(NodePath.basename(sessionDir)) ?? 0;
    const isReal = options?.realRoot === true;
    const templateDir = NodePath.join(root, isReal ? "template" : "profile");
    const tmpDir = NodePath.join(root, isReal ? "template.sync" : ".profile.sync");
    const oldDir = NodePath.join(root, isReal ? "template.old" : ".profile.old");
    const profilesDir = NodePath.join(root, "profiles");

    yield* syncBackSession({
      root,
      sessionDir,
      templateDir,
      tmpDir,
      oldDir,
      profilesDir,
      ownerPid,
      fs,
      ...(options?.pidAlive === undefined ? {} : { pidAlive: options.pidAlive }),
    });
    return true;
  });

  const reapRealRoots = Effect.fn("OrphanReaper.reapRealRoots")(function* (
    obuDir: string,
    options?: ReapOptions,
  ) {
    const realBase = NodePath.join(obuDir, "realbrowser");
    const entries = yield* fs.readDir(realBase).pipe(Effect.orElseSucceed(() => [] as const));
    let reaped = 0;

    for (const entry of entries) {
      const realRoot = NodePath.join(realBase, entry);
      const stat = yield* fs.lstat(realRoot).pipe(Effect.orElseSucceed(() => undefined));
      if (stat === undefined || !stat.isDirectory || stat.isSymbolicLink) continue;

      yield* Effect.scoped(
        Effect.gen(function* () {
          const lock = yield* acquireTemplateLock(realRoot, {
            attempts: 1,
            ...(options?.pidAlive === undefined ? {} : { pidAlive: options.pidAlive }),
          });
          if (lock !== undefined) {
            yield* restoreInterruptedRealSwap(realRoot, fs);
          }
        }),
      );

      const profilesDir = NodePath.join(realRoot, "profiles");
      const sessions = yield* fs.readDir(profilesDir).pipe(Effect.orElseSucceed(() => [] as const));
      for (const session of sessions) {
        const sessionDir = NodePath.join(profilesDir, session);
        if (!sessionOwnerDead(sessionDir, options?.pidAlive)) continue;
        const ok = yield* reapDeadSession(realRoot, sessionDir, {
          realRoot: true,
          ...(options?.pidAlive === undefined ? {} : { pidAlive: options.pidAlive }),
        });
        if (ok) reaped += 1;
      }
    }
    return reaped;
  });

  const reapOrphansAt = Effect.fn("OrphanReaper.reapOrphansAt")(function* (
    obuDir: string,
    options?: ReapOptions,
  ) {
    yield* Effect.scoped(
      Effect.gen(function* () {
        const lock = yield* acquireTemplateLock(obuDir, {
          attempts: 1,
          ...(options?.pidAlive === undefined ? {} : { pidAlive: options.pidAlive }),
        });
        if (lock !== undefined) {
          yield* restoreInterruptedSwap(
            NodePath.join(obuDir, "profile"),
            NodePath.join(obuDir, ".profile.old"),
            NodePath.join(obuDir, ".profile.sync"),
            fs,
          );
        }
      }),
    );

    let reaped = 0;
    const profilesDir = NodePath.join(obuDir, "profiles");
    const sessions = yield* fs.readDir(profilesDir).pipe(Effect.orElseSucceed(() => [] as const));
    for (const session of sessions) {
      const sessionDir = NodePath.join(profilesDir, session);
      if (!sessionOwnerDead(sessionDir, options?.pidAlive)) continue;
      const ok = yield* reapDeadSession(obuDir, sessionDir, {
        realRoot: false,
        ...(options?.pidAlive === undefined ? {} : { pidAlive: options.pidAlive }),
      });
      if (ok) reaped += 1;
    }

    reaped += yield* reapRealRoots(obuDir, options);
    return reaped;
  });

  const reapXvfb = Effect.fn("OrphanReaper.reapXvfb")(function* (tmpDir?: string) {
    const platform = yield* HostProcess.Platform;
    if (platform !== "linux" && platform !== "android") return 0;
    const dir = tmpDir ?? "/tmp";
    let reaped = 0;
    const tmpEntries = yield* fs.readDir(dir).pipe(Effect.orElseSucceed(() => [] as const));

    for (let display = XVFB_DISPLAY_MIN; display <= XVFB_DISPLAY_MAX; display += 1) {
      const claimPath = NodePath.join(dir, `.obu-x${display}-claim`);
      const stat = yield* fs.lstat(claimPath).pipe(Effect.orElseSucceed(() => undefined));
      if (stat === undefined || stat.isSymbolicLink || !stat.isFile) continue;

      const bytes = yield* Effect.result(fs.readFileNoFollow(claimPath));
      if (Result.isFailure(bytes)) continue;
      const parsed = parseLockContent(new TextDecoder().decode(bytes.success));
      if (parsed === undefined || parsed.pid <= 1 || isPidAlive(parsed.pid)) continue;

      const xauthPrefix = `.obu-x${display}-xauth-`;
      for (const entry of tmpEntries) {
        if (entry.startsWith(xauthPrefix)) {
          yield* fs.remove(NodePath.join(dir, entry)).pipe(Effect.ignore);
        }
      }

      const lockPath = NodePath.join(dir, `.X${display}-lock`);
      const sockPath = NodePath.join(dir, `.X11-unix`, `X${display}`);
      const lockBytes = yield* Effect.result(fs.readFileNoFollow(lockPath));
      if (Result.isFailure(lockBytes)) {
        yield* fs.remove(claimPath).pipe(Effect.ignore);
        reaped += 1;
        continue;
      }

      const lockParsed = parseLockContent(new TextDecoder().decode(lockBytes.success));
      if (lockParsed === undefined) continue;

      const nowSecs = Math.floor((yield* Clock.currentTimeMillis) / 1000);
      if (isPidAlive(lockParsed.pid)) {
        const startSecs = procStartEpochSecs(lockParsed.pid, nowSecs);
        const cmdline = readBytesSync(`/proc/${lockParsed.pid}/cmdline`);
        const matchesDisplay = cmdline !== undefined && xvfbCmdlineMatches(cmdline, display);
        const withinClaim =
          startSecs !== undefined && startSecs <= stat.mtimeMs / 1000 + XVFB_START_SLACK_SECS;
        if (isOrphanedLinuxProcess(lockParsed.pid) && matchesDisplay && withinClaim) {
          killProcessForce(lockParsed.pid);
          yield* fs.remove(lockPath).pipe(Effect.ignore);
          yield* fs.remove(sockPath).pipe(Effect.ignore);
          reaped += 1;
        }
        yield* fs.remove(claimPath).pipe(Effect.ignore);
        continue;
      }

      yield* fs.remove(lockPath).pipe(Effect.ignore);
      yield* fs.remove(sockPath).pipe(Effect.ignore);
      const orphanPid = findOrphanedXvfbPid(display, stat.mtimeMs / 1000, nowSecs);
      if (orphanPid !== undefined) killProcessForce(orphanPid);
      yield* fs.remove(claimPath).pipe(Effect.ignore);
      reaped += 1;
    }

    return reaped;
  });

  return OrphanReaper.of({
    reapOrphans: Effect.fn("OrphanReaper.reapOrphans")((options) =>
      reapOrphansAt(paths.root, options),
    ),
    reapOrphansAt,
    reapRealRoots,
    reapDeadSession,
    reapXvfb,
  });
});

export const layer = Layer.effect(OrphanReaper, make);
