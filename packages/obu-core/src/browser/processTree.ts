// oxlint-disable effecttsgo/node-builtin-import -- Process inspection, /proc reads and signal delivery require Node builtins.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as HostProcess from "@onicode/shared/HostProcess";

import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

const MAX_I32 = 0x7fff_ffff;
const isUnixPlatform = (platform: NodeJS.Platform): boolean => platform !== "win32";
const isLinuxPlatform = (platform: NodeJS.Platform): boolean =>
  platform === "linux" || platform === "android";
const currentPlatform = (): NodeJS.Platform => HostProcess.Platform.defaultValue();

const CHROMIUM_EXE_NAMES = [
  "chrome",
  "chromium",
  "chromium-browser",
  "google-chrome",
  "google-chrome-stable",
  "chrome_crashpad_handler",
  "brave",
  "brave-browser",
  "helium",
  "microsoft-edge",
  "msedge",
  "vivaldi",
  "opera",
] as const;

const errnoOf = (cause: unknown): string | undefined =>
  typeof cause === "object" && cause !== null && "code" in cause && typeof cause.code === "string"
    ? cause.code
    : undefined;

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

const runSyncText = (command: string, args: ReadonlyArray<string>): string | undefined => {
  try {
    return NodeChildProcess.execFileSync(command, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3_000,
    });
  } catch {
    return undefined;
  }
};

export const isPidAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (isUnixPlatform(currentPlatform())) {
    if (pid > MAX_I32) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (cause) {
      return errnoOf(cause) === "EPERM";
    }
  }
  const output = runSyncText("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"]);
  if (output === undefined) return false;
  for (const line of output.split(/\r?\n/u)) {
    const field = line.split(",")[1]?.replaceAll('"', "").trim();
    if (field !== undefined && /^\d+$/u.test(field) && Number(field) === pid) return true;
  }
  return false;
};

export const isProcessGroupAlive = (pgid: number): boolean => {
  if (
    !isUnixPlatform(currentPlatform()) ||
    !Number.isInteger(pgid) ||
    pgid <= 1 ||
    pgid > MAX_I32
  ) {
    return false;
  }
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (cause) {
    return errnoOf(cause) === "EPERM";
  }
};

export const exeNameIsChromium = (name: string): boolean => {
  const lower = name.toLowerCase();
  const base = (lower.endsWith(".exe") ? lower.slice(0, -4) : lower).replaceAll(" ", "-");
  return CHROMIUM_EXE_NAMES.some((family) => base === family || base.startsWith(`${family}-`));
};

const decodeBytes = (value: Uint8Array | string): string =>
  typeof value === "string" ? value : new TextDecoder("utf-8", { fatal: false }).decode(value);

/** Checks both the NUL-delimited argv0 and the first space-delimited token (Chromium rewrites argv into one string). */
export const cmdlineIsChromium = (cmdline: Uint8Array | string): boolean => {
  const text = decodeBytes(cmdline);
  const firstArg = text.split("\0")[0] ?? "";
  const firstToken = text.split(/[\0 ]/u).find((token) => token.length > 0) ?? "";
  return [firstArg, firstToken].some((exe) => {
    const fileName = NodePath.posix.basename(exe.replaceAll("\\", "/"));
    return fileName.length > 0 && !fileName.includes(" ") && exeNameIsChromium(fileName);
  });
};

export const cmdlineHasToken = (cmdline: Uint8Array | string, needle: string): boolean => {
  if (needle.length === 0) return false;
  const text = decodeBytes(cmdline);
  const isSep = (char: string | undefined) => char === undefined || char === "\0" || char === " ";
  let at = text.indexOf(needle);
  while (at !== -1) {
    const before = at === 0 ? undefined : text[at - 1];
    const after = text[at + needle.length];
    if (isSep(before) && isSep(after)) return true;
    at = text.indexOf(needle, at + 1);
  }
  return false;
};

export const cmdlineNamesUserDataDir = (cmdline: Uint8Array | string, dir: string): boolean =>
  cmdlineHasToken(cmdline, `--user-data-dir=${dir}`);

export const processIsChrome = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const platform = currentPlatform();
  if (isLinuxPlatform(platform)) {
    const raw = readBytesSync(`/proc/${pid}/cmdline`);
    return raw !== undefined && cmdlineIsChromium(raw);
  }
  if (platform === "darwin") {
    const comm = runSyncText("ps", ["-p", String(pid), "-o", "comm="])?.trim();
    if (comm === undefined || comm.length === 0) return false;
    return comm.toLowerCase().includes("chrom") || exeNameIsChromium(NodePath.basename(comm));
  }
  const output = runSyncText("tasklist", ["/FI", `PID eq ${pid}`, "/NH"]);
  return output !== undefined && output.toLowerCase().includes("chrome");
};

export const processUsesDir = (pid: number, dir: string): boolean => {
  const platform = currentPlatform();
  if (isLinuxPlatform(platform)) {
    const raw = readBytesSync(`/proc/${pid}/cmdline`);
    return raw !== undefined && cmdlineNamesUserDataDir(raw, dir);
  }
  if (platform === "darwin") {
    const output = runSyncText("ps", ["-p", String(pid), "-o", "command="]);
    return output !== undefined && cmdlineNamesUserDataDir(output.trimEnd(), dir);
  }
  // Windows has no cheap command-line query without deprecated wmic; trust processIsChrome.
  return true;
};

export const procPpid = (pid: number): number => {
  const stat = readTextSync(`/proc/${pid}/stat`);
  if (stat === undefined) return 0;
  const close = stat.lastIndexOf(")");
  if (close === -1) return 0;
  const field = stat
    .slice(close + 1)
    .trim()
    .split(/\s+/u)[1];
  return field !== undefined && /^\d+$/u.test(field) ? Number(field) : 0;
};

export const procPgid = (pid: number): number | undefined => {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  const platform = currentPlatform();
  if (isLinuxPlatform(platform)) {
    const stat = readTextSync(`/proc/${pid}/stat`);
    if (stat === undefined) return undefined;
    const close = stat.lastIndexOf(")");
    if (close === -1) return undefined;
    const field = stat
      .slice(close + 1)
      .trim()
      .split(/\s+/u)[2];
    return field !== undefined && /^\d+$/u.test(field) ? Number(field) : undefined;
  }
  if (isUnixPlatform(platform)) {
    const out = runSyncText("ps", ["-p", String(pid), "-o", "pgid="])?.trim();
    return out !== undefined && /^\d+$/u.test(out) ? Number(out) : undefined;
  }
  return undefined;
};

export const pidWithinProcessTree = (pid: number, root: number): boolean => {
  let current = pid;
  for (let hop = 0; hop < 64; hop += 1) {
    if (current === root) return true;
    if (current <= 1) return false;
    current = procPpid(current);
  }
  return false;
};

export const processUid = (pid: number): number | undefined => {
  const status = readTextSync(`/proc/${pid}/status`);
  if (status === undefined) return undefined;
  for (const line of status.split("\n")) {
    if (!line.startsWith("Uid:")) continue;
    const first = line.slice(4).trim().split(/\s+/u)[0];
    return first !== undefined && /^\d+$/u.test(first) ? Number(first) : undefined;
  }
  return undefined;
};

export const pidHoldsSocket = (pid: number, inode: bigint): boolean => {
  const want = `socket:[${inode}]`;
  for (const entry of readDirSync(`/proc/${pid}/fd`)) {
    if (readLinkSync(`/proc/${pid}/fd/${entry}`) === want) return true;
  }
  return false;
};

const scanProcNetTcp = (
  path: string,
  prefixes: ReadonlyArray<string>,
  portHex: string,
): bigint | undefined => {
  const text = readTextSync(path);
  if (text === undefined) return undefined;
  for (const line of text.split("\n").slice(1)) {
    const fields = line.trim().split(/\s+/u);
    const local = fields[1];
    const state = fields[3];
    const inode = fields[9];
    if (local === undefined || state !== "0A" || inode === undefined) continue;
    if (!prefixes.some((prefix) => local.startsWith(prefix))) continue;
    const colon = local.lastIndexOf(":");
    if (colon === -1 || local.slice(colon + 1) !== portHex) continue;
    if (/^\d+$/u.test(inode)) return BigInt(inode);
  }
  return undefined;
};

export const loopbackListenerInode = (port: number): bigint | undefined => {
  if (!isLinuxPlatform(currentPlatform()) || !Number.isInteger(port) || port < 1 || port > 65535) {
    return undefined;
  }
  const hex = port.toString(16).toUpperCase().padStart(4, "0");
  return (
    scanProcNetTcp("/proc/net/tcp", ["0100007F:"], hex) ??
    scanProcNetTcp(
      "/proc/net/tcp6",
      ["00000000000000000000000001000000:", "0000000000000000FFFF00000100007F:"],
      hex,
    )
  );
};

export const endpointOwnedByPid = (port: number, pid: number): boolean => {
  if (!isLinuxPlatform(currentPlatform())) return true;
  const inode = loopbackListenerInode(port);
  if (inode === undefined) return false;
  if (pidHoldsSocket(pid, inode)) return true;
  for (const entry of readDirSync("/proc")) {
    if (!/^\d+$/u.test(entry)) continue;
    const candidate = Number(entry);
    if (
      candidate !== pid &&
      pidWithinProcessTree(candidate, pid) &&
      pidHoldsSocket(candidate, inode)
    ) {
      return true;
    }
  }
  return false;
};

export const endpointOwnedByOwnBrowser = (port: number): boolean => {
  if (!isLinuxPlatform(currentPlatform())) return true;
  const inode = loopbackListenerInode(port);
  if (inode === undefined) return false;
  const uid = process.getuid?.();
  if (uid === undefined) return false;
  for (const entry of readDirSync("/proc")) {
    if (!/^\d+$/u.test(entry)) continue;
    const pid = Number(entry);
    if (processUid(pid) !== uid) continue;
    if (!processIsChrome(pid)) continue;
    if (pidHoldsSocket(pid, inode)) return true;
  }
  return false;
};

export const processesNamingDir = (
  dir: string,
): ReadonlyArray<{ readonly pid: number; readonly cmdline: Uint8Array }> => {
  if (!isLinuxPlatform(currentPlatform())) return [];
  const me = process.pid;
  const out: Array<{ readonly pid: number; readonly cmdline: Uint8Array }> = [];
  for (const entry of readDirSync("/proc")) {
    if (!/^\d+$/u.test(entry)) continue;
    const pid = Number(entry);
    if (pid === me) continue;
    const cmdline = readBytesSync(`/proc/${pid}/cmdline`);
    if (cmdline !== undefined && cmdlineNamesUserDataDir(cmdline, dir)) {
      out.push({ pid, cmdline });
    }
  }
  return out;
};

export const processesOnUserDataDir = (dir: string): ReadonlyArray<number> => {
  if (!isLinuxPlatform(currentPlatform())) return [];
  const uid = process.getuid?.();
  if (uid === undefined) return [];
  return processesNamingDir(dir)
    .filter(({ pid }) => processUid(pid) === uid)
    .map(({ pid }) => pid);
};

const namespacedPidOwned = (childPid: number, nsPid: number, userDataDir: string): boolean => {
  const needle = `--user-data-dir=${userDataDir}`;
  for (const entry of readDirSync("/proc")) {
    if (!/^\d+$/u.test(entry)) continue;
    const pid = Number(entry);
    if (pid <= 1) continue;
    const status = readTextSync(`/proc/${pid}/status`);
    if (status === undefined) continue;
    const nsLine = status.split("\n").find((line) => line.startsWith("NSpid:"));
    if (nsLine === undefined) continue;
    const ids = nsLine
      .slice(6)
      .trim()
      .split(/\s+/u)
      .filter((v) => /^\d+$/u.test(v))
      .map(Number);
    if (ids.length <= 1 || ids[ids.length - 1] !== nsPid) continue;
    const cmdline = readBytesSync(`/proc/${pid}/cmdline`);
    if (cmdline === undefined || !cmdlineHasToken(cmdline, needle)) continue;
    if (procPgid(pid) === childPid || pidWithinProcessTree(pid, childPid)) return true;
  }
  return false;
};

export const ownsBrowserProcess = (
  childPid: number,
  browserPid: number,
  userDataDir: string,
): boolean => {
  const platform = currentPlatform();
  if (isUnixPlatform(platform)) {
    if (childPid <= 1 || childPid > MAX_I32 || browserPid <= 1 || browserPid > MAX_I32) {
      return false;
    }
    if (procPgid(browserPid) === childPid) return true;
    if (isLinuxPlatform(platform)) return namespacedPidOwned(childPid, browserPid, userDataDir);
    return false;
  }
  return browserPid === childPid || isPidAlive(browserPid);
};

const signalPid = (pid: number, signal: NodeJS.Signals): void => {
  try {
    process.kill(pid, signal);
  } catch {
    // Process already gone or permission denied.
  }
};

export const killProcessGraceful = (pid: number): void => {
  if (!Number.isInteger(pid) || pid <= 1) return;
  if (isUnixPlatform(currentPlatform())) {
    if (pid <= MAX_I32) signalPid(pid, "SIGTERM");
    return;
  }
  runSyncText("taskkill", ["/PID", String(pid), "/T"]);
};

export const killProcessForce = (pid: number): void => {
  if (!Number.isInteger(pid) || pid <= 1) return;
  if (isUnixPlatform(currentPlatform())) {
    if (pid <= MAX_I32) signalPid(pid, "SIGKILL");
    return;
  }
  runSyncText("taskkill", ["/PID", String(pid), "/T", "/F"]);
};

export const hasChildExited = (child: NodeChildProcess.ChildProcess): boolean =>
  child.exitCode !== null || child.signalCode !== null;

const killGroupSignal = (pgid: number, signal: NodeJS.Signals, isUnix: boolean): void => {
  if (!isUnix || pgid <= 1 || pgid > MAX_I32) return;
  try {
    process.kill(-pgid, signal);
  } catch {
    // Process group already gone.
  }
};

const killChildHandle = (child: NodeChildProcess.ChildProcess, signal: NodeJS.Signals): void => {
  try {
    child.kill(signal);
  } catch {
    // Child already exited.
  }
};

export const stopProcessGroup = Effect.fn("processTree.stopProcessGroup")(function* (
  child: NodeChildProcess.ChildProcess,
  options?: { readonly closeRequested?: boolean | undefined },
) {
  const isUnix = isUnixPlatform(yield* HostProcess.Platform);
  const closeRequested = options?.closeRequested === true;
  const pid = child.pid;
  if (isUnix) {
    const pgid = pid !== undefined && pid > 1 && pid <= MAX_I32 ? pid : undefined;
    if (pgid !== undefined && !closeRequested) {
      killGroupSignal(pgid, "SIGTERM", isUnix);
    }
    for (let attempt = 0; attempt < 38; attempt += 1) {
      const childDone = hasChildExited(child);
      const groupDone = pgid === undefined || !isProcessGroupAlive(pgid);
      if (childDone && groupDone) break;
      yield* Effect.sleep(Duration.millis(attempt < 10 ? 20 : 100));
    }
    if (pgid !== undefined) killGroupSignal(pgid, "SIGKILL", isUnix);
    killChildHandle(child, "SIGKILL");
    return;
  }
  if (closeRequested) {
    for (let attempt = 0; attempt < 30; attempt += 1) {
      if (hasChildExited(child)) return;
      yield* Effect.sleep(Duration.millis(100));
    }
  }
  if (pid !== undefined) killProcessForce(pid);
  killChildHandle(child, "SIGKILL");
});

export const killChildTree = Effect.fn("processTree.killChildTree")(function* (
  child: NodeChildProcess.ChildProcess,
) {
  const isUnix = isUnixPlatform(yield* HostProcess.Platform);
  const pid = child.pid;
  if (isUnix) {
    if (pid !== undefined && pid > 1 && pid <= MAX_I32) killGroupSignal(pid, "SIGKILL", isUnix);
    killChildHandle(child, "SIGKILL");
  } else {
    if (pid !== undefined) killProcessForce(pid);
    killChildHandle(child, "SIGKILL");
  }
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (hasChildExited(child)) break;
    yield* Effect.sleep(Duration.millis(25));
  }
});

/** Stops Linux sandbox helpers (Flatpak portal / zypak) left outside the launcher's process group. */
export const stopProfileProcesses = Effect.fn("processTree.stopProfileProcesses")(function* (
  dir: string,
  owned: boolean,
  closeRequested: boolean,
) {
  if (!owned || !isLinuxPlatform(yield* HostProcess.Platform)) return;
  const waitUntilGone = Effect.fnUntraced(function* (polls: number) {
    for (let attempt = 0; attempt < polls; attempt += 1) {
      if (processesOnUserDataDir(dir).length === 0) return true;
      yield* Effect.sleep(Duration.millis(100));
    }
    return processesOnUserDataDir(dir).length === 0;
  });
  if (processesOnUserDataDir(dir).length === 0) return;
  if (closeRequested && (yield* waitUntilGone(20))) return;
  for (const pid of processesOnUserDataDir(dir)) killProcessGraceful(pid);
  if (yield* waitUntilGone(20)) return;
  for (const pid of processesOnUserDataDir(dir)) killProcessForce(pid);
});
