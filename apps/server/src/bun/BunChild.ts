// oxlint-disable effecttsgo/node-builtin-import -- spawns Bun with a Node IPC channel and writes its runtime files.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as HostProcess from "@onicode/shared/HostProcess";
import { windowsSystem32Path } from "@onicode/shared/windowsSystem";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const STOP_GRACE = "2 seconds";
/** How long stdout and stderr may stay open after Bun exits, held by a stray grandchild. */
export const CLOSE_GRACE = "1 second";
/** Two builds' servers may share a home: another build's runtime goes once unused this long. */
const RUNTIME_IDLE_MS = 24 * 60 * 60 * 1000;

class BunChildSpawnError extends Schema.TaggedError<BunChildSpawnError>()("BunChildSpawnError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Bun could not start.";
  }
}

class BunRuntimeWriteError extends Schema.TaggedError<BunRuntimeWriteError>()(
  "BunRuntimeWriteError",
  { dir: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Bun's runtime files could not be written to ${this.dir}.`;
  }
}

const PS_PATHS = ["/bin/ps", "/usr/bin/ps"] as const;

/**
 * `root`'s live descendants and the process groups they lead, from a `ps -o pid=,ppid=,pgid=`
 * table: a child that left Bun's group with `detached` or `setsid` is still found by its parent.
 */
const processTree = (table: string, root: number) => {
  const rows = table.split("\n").flatMap((line) => {
    const [pid, ppid, pgid] = line.trim().split(/\s+/).map(Number);
    return pid !== undefined && ppid !== undefined && pgid !== undefined && pid > 0
      ? [{ pid, ppid, pgid }]
      : [];
  });
  const pids = new Set([root]);
  const groups = new Set([root]);
  for (let grew = true; grew;) {
    grew = false;
    for (const row of rows) {
      if (pids.has(row.pid) || !(pids.has(row.ppid) || groups.has(row.pgid))) continue;
      pids.add(row.pid);
      if (row.pid === row.pgid) groups.add(row.pid);
      grew = true;
    }
  }
  return { pids, groups };
};

const processTable = Effect.callback<string>((resume) => {
  const ps = PS_PATHS.find((path) => NodeFS.existsSync(path)) ?? "ps";
  NodeChildProcess.execFile(
    ps,
    ["-A", "-o", "pid=,ppid=,pgid="],
    { timeout: 2_000, maxBuffer: 16 * 1024 * 1024 },
    (error, stdout) => resume(Effect.succeed(error === null ? stdout : "")),
  );
});

const sigkill = (pid: number) => {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone.
  }
};

/**
 * Kills Bun and everything it started: its process group on POSIX, its tree on Windows. `forced`
 * (Bun did not stop) walks the tree first: SIGKILL leaves `--no-orphans` no chance to reach a
 * child in a group of its own, such as one a script blocked in `spawnSync` started detached.
 */
export const killTree = Effect.fn("BunChild.killTree")(function* (pid: number, forced: boolean) {
  const platform = yield* HostProcess.Platform;
  if (platform !== "win32") {
    const tree = forced ? processTree(yield* processTable, pid) : undefined;
    yield* Effect.sync(() => {
      for (const group of tree?.groups ?? [pid]) sigkill(-group);
      for (const member of tree?.pids ?? []) sigkill(member);
    });
    return;
  }
  const env = yield* HostProcess.Environment;
  yield* Effect.callback<void>((resume) => {
    const killer = NodeChildProcess.spawn(
      windowsSystem32Path(env, "taskkill.exe"),
      ["/PID", String(pid), "/T", "/F"],
      { stdio: "ignore", windowsHide: true },
    );
    killer.once("error", () => resume(Effect.void));
    killer.once("exit", () => resume(Effect.void));
  });
});

const touchEntries = (dir: string, files: ReadonlyArray<string>, nowSeconds: number): boolean => {
  try {
    if (!NodeFS.statSync(dir).isDirectory()) return false;
    for (const name of files) {
      const filePath = NodePath.join(dir, name);
      if (!NodeFS.statSync(filePath).isFile()) return false;
      NodeFS.utimesSync(filePath, nowSeconds, nowSeconds);
    }
    NodeFS.utimesSync(dir, nowSeconds, nowSeconds);
    return true;
  } catch {
    return false;
  }
};

/**
 * Publishes `files` as `<root>/<buildHash>` once, through a staging dir and one rename, and drops
 * other builds' dirs unused for `idleMs`. Returns the build's dir.
 */
export const materializeRuntime = Effect.fn("BunChild.materializeRuntime")(function* (input: {
  readonly root: string;
  readonly buildHash: string;
  readonly files: Readonly<Record<string, string | Uint8Array>>;
  readonly idleMs?: number;
}) {
  const now = yield* Clock.currentTimeMillis;
  const nowSeconds = now / 1000;
  const idleMs = input.idleMs ?? RUNTIME_IDLE_MS;
  const dir = NodePath.join(input.root, input.buildHash);
  const fileNames = Object.keys(input.files);
  yield* Effect.try({
    try: () => {
      NodeFS.mkdirSync(input.root, { recursive: true });
      for (const entry of NodeFS.readdirSync(input.root)) {
        if (entry === input.buildHash) continue;
        const at = NodePath.join(input.root, entry);
        const used = NodeFS.statSync(at, { throwIfNoEntry: false })?.mtimeMs;
        if (used === undefined || now - used < idleMs) continue;
        NodeFS.rmSync(at, { recursive: true, force: true });
      }
      if (touchEntries(dir, fileNames, nowSeconds)) return;
      const staging = `${dir}.staging-${process.pid}`;
      NodeFS.rmSync(staging, { recursive: true, force: true });
      NodeFS.mkdirSync(staging, { recursive: true });
      for (const [name, content] of Object.entries(input.files)) {
        NodeFS.writeFileSync(NodePath.join(staging, name), content);
      }
      try {
        NodeFS.renameSync(staging, dir);
      } catch (error) {
        // Another server sharing this home may have published the same build first.
        if (touchEntries(dir, fileNames, nowSeconds)) {
          NodeFS.rmSync(staging, { recursive: true, force: true });
          return;
        }
        // Otherwise `dir` exists in an incomplete state (e.g. OS temp pruning deleted a file).
        if (NodeFS.existsSync(dir)) {
          NodeFS.rmSync(dir, { recursive: true, force: true });
          try {
            NodeFS.renameSync(staging, dir);
          } catch (retryError) {
            NodeFS.rmSync(staging, { recursive: true, force: true });
            if (touchEntries(dir, fileNames, nowSeconds)) return;
            throw retryError;
          }
        } else {
          NodeFS.rmSync(staging, { recursive: true, force: true });
          throw error;
        }
      }
      touchEntries(dir, fileNames, nowSeconds);
    },
    catch: (cause) => new BunRuntimeWriteError({ dir, cause }),
  });
  return dir;
});

/**
 * Moves `dir` and its expected `files`' mtime to now, so other builds and OS temp cleaners see
 * them in use. Returns `false` if `dir` or any expected file is missing.
 */
export const touchRuntime = Effect.fn("BunChild.touchRuntime")(function* (
  dir: string,
  files: ReadonlyArray<string> = [],
) {
  const now = yield* Clock.currentTimeMillis;
  return yield* Effect.sync(() => touchEntries(dir, files, now / 1000));
});

export interface BunChildExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface BunChild {
  readonly pid: number | undefined;
  readonly exited: Deferred.Deferred<BunChildExit>;
  readonly closed: Deferred.Deferred<void>;
  readonly disconnected: Deferred.Deferred<void>;
  /** Sends over IPC while connected; a message to a gone child is dropped. */
  readonly send: (message: object) => void;
}

export interface StopBunChildOptions {
  /** Sent over IPC first, asking the child to end itself within `STOP_GRACE`. */
  readonly message?: object;
  /**
   * Signal only the child itself, never its group or tree: what it started may be a browser the
   * user owns, which must outlive it.
   */
  readonly skipKillTreeOnStop?: boolean;
}

/**
 * Starts Bun with an IPC channel, in a process group of its own on POSIX. The scope's close stops
 * it with `stopBunChild`. A spawn error after start comes through `onError`, with no `pid`.
 */
export const spawnBunChild = Effect.fn("BunChild.spawn")(function* (input: {
  readonly bun: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Written to stdin, which then closes; without it stdin is ignored. */
  readonly stdin?: string;
  readonly onStdout?: (chunk: Buffer) => void;
  readonly onStderr?: (chunk: Buffer) => void;
  readonly onMessage: (message: unknown) => void;
  readonly onError: (error: Error) => void;
  /** Called after `exited` completes. */
  readonly onExit?: (exit: BunChildExit) => void;
  readonly stop?: StopBunChildOptions;
}) {
  const platform = yield* HostProcess.Platform;
  const exited = yield* Deferred.make<BunChildExit>();
  const closed = yield* Deferred.make<void>();
  const disconnected = yield* Deferred.make<void>();
  return yield* Effect.acquireRelease(
    Effect.try({
      try: () => {
        const child = NodeChildProcess.spawn(input.bun, input.args, {
          ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
          env: input.env,
          stdio: [
            input.stdin === undefined ? "ignore" : "pipe",
            input.onStdout === undefined ? "ignore" : "pipe",
            input.onStderr === undefined ? "ignore" : "pipe",
            "ipc",
          ],
          serialization: "json",
          // POSIX: a process group of its own, so a stop kills what the child started too.
          detached: platform !== "win32",
          windowsHide: true,
        });
        const { onStdout, onStderr, onExit } = input;
        if (onStdout !== undefined) child.stdout?.on("data", (chunk: Buffer) => onStdout(chunk));
        if (onStderr !== undefined) child.stderr?.on("data", (chunk: Buffer) => onStderr(chunk));
        child.on("message", (message: unknown) => input.onMessage(message));
        child.on("error", (error) => input.onError(error));
        child.on("exit", (code, signal) => {
          Deferred.doneUnsafe(exited, Exit.succeed({ code, signal }));
          onExit?.({ code, signal });
        });
        child.on("close", () => Deferred.doneUnsafe(closed, Exit.void));
        child.on("disconnect", () => Deferred.doneUnsafe(disconnected, Exit.void));
        if (input.stdin !== undefined) {
          child.stdin?.on("error", () => undefined);
          child.stdin?.end(input.stdin);
        }
        const send = (message: object) => {
          if (child.connected) child.send(message, () => undefined);
        };
        return { pid: child.pid, exited, closed, disconnected, send } satisfies BunChild;
      },
      catch: (cause) => new BunChildSpawnError({ cause }),
    }),
    (child) => stopBunChild(child, input.stop),
  );
});

/** Stops Bun and what it started, then waits for its output to close. */
export const stopBunChild = Effect.fn("BunChild.stop")(function* (
  child: BunChild,
  options: StopBunChildOptions = {},
) {
  // No pid: the spawn itself failed, so there is nothing to stop.
  if (child.pid === undefined) return;
  const { pid } = child;
  const platform = yield* HostProcess.Platform;
  const kill = (forced: boolean) => {
    if (options.skipKillTreeOnStop !== true) return killTree(pid, forced);
    return forced ? Effect.sync(() => sigkill(pid)) : Effect.void;
  };
  if (!(yield* Deferred.isDone(child.exited))) {
    if (options.message !== undefined) child.send(options.message);
    const ended = yield* Deferred.await(child.exited).pipe(Effect.timeoutOption(STOP_GRACE));
    if (Option.isNone(ended)) {
      yield* kill(true);
      yield* Deferred.await(child.exited).pipe(Effect.timeoutOption(STOP_GRACE));
    }
  }
  // `--no-orphans` ends the child's children on a normal exit; this ends the rest. A
  // Windows tree cannot be found once its root has exited.
  if (platform !== "win32") yield* kill(false);
  yield* Deferred.await(child.closed).pipe(Effect.timeoutOption(CLOSE_GRACE));
});
