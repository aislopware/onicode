// @effect-diagnostics nodeBuiltinImport:off - O_EXCL lock files with 0600 permissions and O_NOFOLLOW reads require Node fs primitives.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

import { isPidAlive } from "../browser/processTree.ts";

export { isPidAlive };

export const DEFAULT_STALE_MS = 120_000;
export const GUARD_RETRY_ATTEMPTS = 50;
export const GUARD_RETRY_INTERVAL_MS = 10;
export const TEMPLATE_GUARD_FILE = ".template.guard";
export const TEMPLATE_LOCK_FILE = ".template.lock";

const NOFOLLOW = NodeFS.constants.O_NOFOLLOW ?? 0;

export interface ParsedLock {
  readonly pid: number;
  readonly timestampSecs: number | undefined;
}

export interface LockHandle {
  readonly path: string;
  readonly pid: number;
  readonly acquiredAtSecs: number;
  readonly release: Effect.Effect<void>;
}

export interface AcquireLockOptions {
  /** Number of acquisition attempts (default 1 = try once, reclaiming stale if encountered). */
  readonly attempts?: number | undefined;
  /** Delay between retry attempts in milliseconds (default 10). */
  readonly retryIntervalMs?: number | undefined;
  /**
   * Maximum age in ms before a lock held by a live PID is treated as stale.
   * Pass `null` to disable live-PID TTL expiry (e.g. long-lived HTTP cache slot claims).
   * Defaults to `DEFAULT_STALE_MS` (120_000).
   */
  readonly staleMs?: number | null | undefined;
  /** Maximum age in ms before an unreadable/corrupt lock file is reclaimed (default 120_000). */
  readonly unparseableStaleMs?: number | undefined;
  /** Treat locks holding our own PID as stale (handles container PID reuse across restarts). */
  readonly supersedeSelf?: boolean | undefined;
  /** Override PID written into the lock (primarily for tests). */
  readonly pid?: number | undefined;
  /** Override liveness check (primarily for tests). */
  readonly pidAlive?: ((pid: number) => boolean) | undefined;
}

const errnoOf = (cause: unknown): string | undefined =>
  typeof cause === "object" && cause !== null && "code" in cause && typeof cause.code === "string"
    ? cause.code
    : undefined;

/** Parses `<pid> <unixSecs>` or `<pid>` from an O_EXCL lock/claim file. */
export const parseLockContent = (raw: string): ParsedLock | undefined => {
  const parts = raw
    .trim()
    .split(/\s+/u)
    .filter((part) => part.length > 0);
  if (parts.length === 0) return undefined;
  const pidStr = parts[0];
  if (pidStr === undefined || !/^\d+$/u.test(pidStr)) return undefined;
  const pid = Number(pidStr);
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  const tsStr = parts[1];
  const timestampSecs =
    tsStr !== undefined && /^\d+$/u.test(tsStr) && Number.isSafeInteger(Number(tsStr))
      ? Number(tsStr)
      : undefined;
  return { pid, timestampSecs };
};

export interface StaleCheckInput {
  readonly content: string | undefined;
  readonly mtimeMs: number | undefined;
  readonly nowMs: number;
  readonly staleMs: number | null;
  readonly unparseableStaleMs: number;
  readonly supersedeSelf: boolean;
  readonly selfPid: number;
  readonly pidAlive: (pid: number) => boolean;
}

export const isLockStale = (input: StaleCheckInput): boolean => {
  const parsed = input.content === undefined ? undefined : parseLockContent(input.content);
  if (parsed === undefined) {
    if (input.mtimeMs === undefined) return false;
    return Math.max(0, input.nowMs - input.mtimeMs) >= input.unparseableStaleMs;
  }
  if (input.supersedeSelf && parsed.pid === input.selfPid) return true;
  if (!input.pidAlive(parsed.pid)) return true;
  if (input.staleMs === null) return false;
  const createdMs =
    parsed.timestampSecs !== undefined ? parsed.timestampSecs * 1000 : input.mtimeMs;
  if (createdMs === undefined) return false;
  return Math.max(0, input.nowMs - createdMs) >= input.staleMs;
};

interface ExistingLockInfo {
  readonly exists: boolean;
  readonly isSymbolicLink: boolean;
  readonly content: string | undefined;
  readonly mtimeMs: number | undefined;
}

const inspectLockFile = async (path: string): Promise<ExistingLockInfo> => {
  let stat: NodeFS.Stats;
  try {
    stat = await NodeFSP.lstat(path);
  } catch (cause) {
    if (errnoOf(cause) === "ENOENT") {
      return { exists: false, isSymbolicLink: false, content: undefined, mtimeMs: undefined };
    }
    return { exists: true, isSymbolicLink: false, content: undefined, mtimeMs: undefined };
  }
  if (stat.isSymbolicLink()) {
    return { exists: true, isSymbolicLink: true, content: undefined, mtimeMs: stat.mtimeMs };
  }
  try {
    const handle = await NodeFSP.open(path, NodeFS.constants.O_RDONLY | NOFOLLOW);
    try {
      const bytes = await handle.readFile();
      return {
        exists: true,
        isSymbolicLink: false,
        content: bytes.toString("utf8"),
        mtimeMs: stat.mtimeMs,
      };
    } finally {
      await handle.close();
    }
  } catch {
    return { exists: true, isSymbolicLink: false, content: undefined, mtimeMs: stat.mtimeMs };
  }
};

type CreateOutcome = "created" | "exists" | "error";

const tryCreateExclusive = async (path: string, payload: string): Promise<CreateOutcome> => {
  try {
    const handle = await NodeFSP.open(path, "wx", 0o600);
    try {
      await handle.writeFile(payload, "utf8");
      await handle.sync().catch(() => undefined);
    } finally {
      await handle.close();
    }
    return "created";
  } catch (cause) {
    return errnoOf(cause) === "EEXIST" ? "exists" : "error";
  }
};

const removeIfMatching = async (
  path: string,
  expectedContent: string | undefined,
): Promise<void> => {
  try {
    if (expectedContent !== undefined) {
      const current = await inspectLockFile(path);
      if (!current.exists || current.isSymbolicLink || current.content !== expectedContent) return;
    }
    await NodeFSP.unlink(path);
  } catch {
    // Already removed or inaccessible.
  }
};

const removeStaleLock = async (path: string, observed: ExistingLockInfo): Promise<boolean> => {
  try {
    const current = await inspectLockFile(path);
    if (!current.exists) return true;
    // Refuse to unlink symlinks; only remove if the observed file hasn't been replaced since inspection.
    if (current.isSymbolicLink) return false;
    if (observed.content !== undefined && current.content !== observed.content) return false;
    if (observed.mtimeMs !== undefined && current.mtimeMs !== observed.mtimeMs) return false;
    await NodeFSP.unlink(path);
    return true;
  } catch {
    return false;
  }
};

export const readLockOwner = (path: string): Effect.Effect<ParsedLock | undefined> =>
  Effect.promise(async () => {
    const info = await inspectLockFile(path);
    return info.exists && !info.isSymbolicLink && info.content !== undefined
      ? parseLockContent(info.content)
      : undefined;
  });

/**
 * Acquires an O_EXCL lock file scoped to the caller's `Scope`.
 * Reclaims stale locks (dead PID or expired TTL) and removes the lock file when the scope closes.
 */
export const acquireLock = Effect.fn("locks.acquireLock")(function* (
  path: string,
  options?: AcquireLockOptions,
) {
  const attempts = Math.max(1, options?.attempts ?? 1);
  const retryIntervalMs = options?.retryIntervalMs ?? GUARD_RETRY_INTERVAL_MS;
  const staleMs = options?.staleMs === undefined ? DEFAULT_STALE_MS : options.staleMs;
  const unparseableStaleMs =
    options?.unparseableStaleMs ?? (staleMs === null ? DEFAULT_STALE_MS : staleMs);
  const supersedeSelf = options?.supersedeSelf === true;
  const pid = options?.pid ?? process.pid;
  const pidAlive = options?.pidAlive ?? isPidAlive;

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const nowMs = yield* Clock.currentTimeMillis;
    const nowSecs = Math.floor(nowMs / 1000);
    const payload = `${pid} ${nowSecs}\n`;
    const created = yield* Effect.promise(() => tryCreateExclusive(path, payload));
    if (created === "created") {
      let released = false;
      const release = Effect.suspend(() => {
        if (released) return Effect.void;
        released = true;
        return Effect.promise(() => removeIfMatching(path, payload));
      });
      yield* Effect.addFinalizer(() => release);
      const handle: LockHandle = { path, pid, acquiredAtSecs: nowSecs, release };
      return handle;
    }
    if (created === "error") {
      const none: LockHandle | undefined = undefined;
      return none;
    }

    const existing = yield* Effect.promise(() => inspectLockFile(path));
    if (!existing.exists) {
      const retryCreated = yield* Effect.promise(() => tryCreateExclusive(path, payload));
      if (retryCreated === "created") {
        let released = false;
        const release = Effect.suspend(() => {
          if (released) return Effect.void;
          released = true;
          return Effect.promise(() => removeIfMatching(path, payload));
        });
        yield* Effect.addFinalizer(() => release);
        const handle: LockHandle = { path, pid, acquiredAtSecs: nowSecs, release };
        return handle;
      }
    } else if (
      !existing.isSymbolicLink &&
      isLockStale({
        content: existing.content,
        mtimeMs: existing.mtimeMs,
        nowMs,
        staleMs,
        unparseableStaleMs,
        supersedeSelf,
        selfPid: pid,
        pidAlive,
      })
    ) {
      const reclaimed = yield* Effect.promise(() => removeStaleLock(path, existing));
      if (reclaimed) {
        const retryCreated = yield* Effect.promise(() => tryCreateExclusive(path, payload));
        if (retryCreated === "created") {
          let released = false;
          const release = Effect.suspend(() => {
            if (released) return Effect.void;
            released = true;
            return Effect.promise(() => removeIfMatching(path, payload));
          });
          yield* Effect.addFinalizer(() => release);
          const handle: LockHandle = { path, pid, acquiredAtSecs: nowSecs, release };
          return handle;
        }
      }
    }

    if (attempt + 1 < attempts) {
      yield* Effect.sleep(Duration.millis(retryIntervalMs));
    }
  }

  const none: LockHandle | undefined = undefined;
  return none;
});

/** Runs `effect` while holding an O_EXCL lock, returning `undefined` when the lock is busy. */
export const withLock = <A, E, R>(
  path: string,
  effect: (lock: LockHandle) => Effect.Effect<A, E, R>,
  options?: AcquireLockOptions,
): Effect.Effect<A | undefined, E, Exclude<R, Scope.Scope>> =>
  Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* acquireLock(path, options);
      if (handle === undefined) return undefined;
      return yield* effect(handle);
    }),
  );

export interface TemplateLockOptions {
  readonly attempts?: number | undefined;
  readonly retryIntervalMs?: number | undefined;
  readonly staleMs?: number | undefined;
  readonly pid?: number | undefined;
  readonly pidAlive?: ((pid: number) => boolean) | undefined;
}

/**
 * Serializes seasoned-template and clone-template copy/swap operations with two O_EXCL files:
 * a short-lived `.template.guard` around stale inspection/takeover of `.template.lock`.
 */
export const acquireTemplateLock = Effect.fn("locks.acquireTemplateLock")(function* (
  root: string,
  options?: TemplateLockOptions,
) {
  const guardPath = NodePath.join(root, TEMPLATE_GUARD_FILE);
  const lockPath = NodePath.join(root, TEMPLATE_LOCK_FILE);
  const staleMs = options?.staleMs ?? DEFAULT_STALE_MS;
  const attempts = Math.max(1, options?.attempts ?? 1);
  const retryIntervalMs = options?.retryIntervalMs ?? 100;

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const acquired = yield* Effect.scoped(
      Effect.gen(function* () {
        const guard = yield* acquireLock(guardPath, {
          attempts: GUARD_RETRY_ATTEMPTS,
          retryIntervalMs: GUARD_RETRY_INTERVAL_MS,
          staleMs,
          supersedeSelf: true,
          ...(options?.pid === undefined ? {} : { pid: options.pid }),
          ...(options?.pidAlive === undefined ? {} : { pidAlive: options.pidAlive }),
        });
        if (guard === undefined) return undefined;

        const nowMs = yield* Clock.currentTimeMillis;
        const nowSecs = Math.floor(nowMs / 1000);
        const pid = options?.pid ?? process.pid;
        const pidAlive = options?.pidAlive ?? isPidAlive;
        const payload = `${pid} ${nowSecs}\n`;

        const first = yield* Effect.promise(() => tryCreateExclusive(lockPath, payload));
        if (first === "created") return { payload, pid, nowSecs };
        if (first === "error") return undefined;

        const existing = yield* Effect.promise(() => inspectLockFile(lockPath));
        if (
          existing.exists &&
          !existing.isSymbolicLink &&
          isLockStale({
            content: existing.content,
            mtimeMs: existing.mtimeMs,
            nowMs,
            staleMs,
            unparseableStaleMs: staleMs,
            supersedeSelf: true,
            selfPid: pid,
            pidAlive,
          })
        ) {
          const removed = yield* Effect.promise(() => removeStaleLock(lockPath, existing));
          if (removed) {
            const second = yield* Effect.promise(() => tryCreateExclusive(lockPath, payload));
            if (second === "created") return { payload, pid, nowSecs };
          }
        }
        return undefined;
      }),
    );

    if (acquired !== undefined) {
      let released = false;
      const release = Effect.suspend(() => {
        if (released) return Effect.void;
        released = true;
        return Effect.promise(() => removeIfMatching(lockPath, acquired.payload));
      });
      yield* Effect.addFinalizer(() => release);
      const handle: LockHandle = {
        path: lockPath,
        pid: acquired.pid,
        acquiredAtSecs: acquired.nowSecs,
        release,
      };
      return handle;
    }

    if (attempt + 1 < attempts) {
      yield* Effect.sleep(Duration.millis(retryIntervalMs));
    }
  }

  const none: LockHandle | undefined = undefined;
  return none;
});
