// oxlint-disable effecttsgo/node-builtin-import -- HTTP cache slot directory mode/ownership checks require Node fs primitives.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as HostProcess from "@onicode/shared/HostProcess";

import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import type * as Scope from "effect/Scope";

import type { SecureFs } from "../core/SecureFs.ts";
import { type LockHandle, acquireLock } from "./locks.ts";

/** Pool of reusable HTTP cache directories so concurrent sessions avoid sharing one disk cache. */
export const HTTP_CACHE_SLOTS = 4;

export interface HttpCacheSlot {
  readonly slot: number;
  readonly dir: string;
  readonly claimPath: string;
  readonly release: Effect.Effect<void>;
}

export interface AcquireHttpCacheSlotOptions {
  readonly slots?: number | undefined;
  readonly pid?: number | undefined;
  readonly pidAlive?: ((pid: number) => boolean) | undefined;
}

const isPrivateOwnedDir = async (dir: string, isUnix: boolean): Promise<boolean> => {
  try {
    const stat = await NodeFSP.lstat(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    if (!isUnix) return true;
    const uid = process.getuid?.();
    if (uid !== undefined && stat.uid !== uid) return false;
    if ((stat.mode & 0o022) !== 0) {
      await NodeFSP.chmod(dir, 0o700).catch(() => undefined);
      const refreshed = await NodeFSP.lstat(dir);
      if ((refreshed.mode & 0o022) !== 0) return false;
    }
    return true;
  } catch {
    return false;
  }
};

/**
 * Claims an idle HTTP cache slot under `<root>/http-cache/slot-<n>.claim` using O_EXCL.
 * Live PID claims never expire by TTL; dead PID claims are reclaimed automatically.
 */
export const acquireHttpCacheSlot = Effect.fn("httpCacheSlots.acquire")(function* (
  root: string,
  fs: SecureFs["Service"],
  options?: AcquireHttpCacheSlotOptions,
): Effect.fn.Return<HttpCacheSlot | undefined, never, Scope.Scope> {
  const isUnix = (yield* HostProcess.Platform) !== "win32";
  const base = NodePath.join(root, "http-cache");
  const createdBase = yield* Effect.result(fs.createDirAll(base));
  if (Result.isFailure(createdBase)) {
    const none: HttpCacheSlot | undefined = undefined;
    return none;
  }
  const baseOk = yield* Effect.promise(() => isPrivateOwnedDir(base, isUnix));
  if (!baseOk) {
    const none: HttpCacheSlot | undefined = undefined;
    return none;
  }

  const slotCount = Math.max(1, options?.slots ?? HTTP_CACHE_SLOTS);
  for (let slot = 0; slot < slotCount; slot += 1) {
    const claimPath = NodePath.join(base, `slot-${slot}.claim`);
    const lock: LockHandle | undefined = yield* acquireLock(claimPath, {
      attempts: 1,
      // Live sessions can stay open for hours; only dead PIDs or corrupt files are reclaimed.
      staleMs: null,
      unparseableStaleMs: 60_000,
      supersedeSelf: false,
      ...(options?.pid === undefined ? {} : { pid: options.pid }),
      ...(options?.pidAlive === undefined ? {} : { pidAlive: options.pidAlive }),
    });
    if (lock === undefined) continue;

    const dir = NodePath.join(base, `slot-${slot}`);
    const madeDir = yield* Effect.result(fs.createDirAll(dir));
    if (
      Result.isFailure(madeDir) ||
      !(yield* Effect.promise(() => isPrivateOwnedDir(dir, isUnix)))
    ) {
      yield* lock.release;
      continue;
    }

    const acquired: HttpCacheSlot = {
      slot,
      dir,
      claimPath,
      release: lock.release,
    };
    return acquired;
  }

  const none: HttpCacheSlot | undefined = undefined;
  return none;
});
