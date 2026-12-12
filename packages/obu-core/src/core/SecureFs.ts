// oxlint-disable effecttsgo/node-builtin-import -- O_NOFOLLOW, creation modes and directory fsync have no Effect FileSystem equivalent.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as HostProcess from "@onicode/shared/HostProcess";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

/** A file operation failed. `code` is the errno (`ENOENT`, `EEXIST`, …) or `REFUSED`. */
export class SecureFsError extends Schema.TaggedError<SecureFsError>()("SecureFsError", {
  operation: Schema.String,
  path: Schema.String,
  code: Schema.String,
  detail: Schema.String,
}) {
  override get message(): string {
    return this.code === "REFUSED" ? this.detail : `${this.operation} ${this.path}: ${this.detail}`;
  }
}

export const isNotFound = (error: SecureFsError): boolean => error.code === "ENOENT";

export interface EntryStat {
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly isSymbolicLink: boolean;
  readonly size: number;
  readonly mtimeMs: number;
  readonly uid: number;
}

/**
 * File access for state that holds cookies, profiles and fingerprints: directories are created
 * 0700, files written 0600 through a temp file, fsync and rename, and sidecars are read without
 * following a symlink a co-user could plant.
 */
export class SecureFs extends Context.Service<
  SecureFs,
  {
    /** Creates `path` and missing parents; only the components it creates are set to 0700. */
    readonly createDirAll: (path: string) => Effect.Effect<void, SecureFsError>;
    /** Replaces `path` atomically with `data`, mode 0600. */
    readonly writeFile: (
      path: string,
      data: Uint8Array | string,
    ) => Effect.Effect<void, SecureFsError>;
    /** Creates an empty 0600 file that must not exist yet (`EEXIST` otherwise). */
    readonly createExclusive: (path: string) => Effect.Effect<void, SecureFsError>;
    /** Reads a file, refusing a symlink as its last component (`ELOOP`). */
    readonly readFileNoFollow: (path: string) => Effect.Effect<Uint8Array, SecureFsError>;
    /** The entry itself, not a symlink's target; `undefined` when missing. */
    readonly lstat: (path: string) => Effect.Effect<EntryStat | undefined, SecureFsError>;
    /** What `path` resolves to; `undefined` when missing. */
    readonly stat: (path: string) => Effect.Effect<EntryStat | undefined, SecureFsError>;
    /** Entry names; empty when the directory is missing. */
    readonly readDir: (path: string) => Effect.Effect<ReadonlyArray<string>, SecureFsError>;
    /** Removes a file; a missing one is not an error. */
    readonly remove: (path: string) => Effect.Effect<void, SecureFsError>;
    readonly rename: (from: string, to: string) => Effect.Effect<void, SecureFsError>;
    readonly realPath: (path: string) => Effect.Effect<string, SecureFsError>;
    /**
     * Every existing ancestor must be a real directory (or an OS-owned symlink) owned by this
     * user or root, and not group/other-writable unless sticky.
     */
    readonly validateDirAncestors: (path: string) => Effect.Effect<void, SecureFsError>;
  }
>()("@onicode/obu-core/core/SecureFs") {}

const errnoOf = (cause: unknown): string =>
  typeof cause === "object" && cause !== null && "code" in cause && typeof cause.code === "string"
    ? cause.code
    : "EIO";

const detailOf = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

const attempt = <A>(operation: string, path: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      new SecureFsError({ operation, path, code: errnoOf(cause), detail: detailOf(cause) }),
  });

const refused = (operation: string, path: string, detail: string) =>
  new SecureFsError({ operation, path, code: "REFUSED", detail });

const NOFOLLOW = NodeFS.constants.O_NOFOLLOW ?? 0;

const make = () => {
  let writes = 0;

  const statWith = (follow: boolean) => (path: string) =>
    attempt("stat", path, async (): Promise<EntryStat | undefined> => {
      try {
        const stat = follow ? await NodeFSP.stat(path) : await NodeFSP.lstat(path);
        return {
          isFile: stat.isFile(),
          isDirectory: stat.isDirectory(),
          isSymbolicLink: stat.isSymbolicLink(),
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          uid: stat.uid,
        };
      } catch (cause) {
        if (errnoOf(cause) === "ENOENT") return undefined;
        throw cause;
      }
    });
  const lstat = statWith(false);
  const stat = statWith(true);

  const createDirAll = Effect.fn("SecureFs.createDirAll")(function* (path: string) {
    const isUnix = (yield* HostProcess.Platform) !== "win32";
    const target = NodePath.resolve(path);
    const missing: Array<string> = [];
    let current = target;
    while ((yield* lstat(current)) === undefined) {
      missing.unshift(current);
      const parent = NodePath.dirname(current);
      if (parent === current) break;
      current = parent;
    }
    if (missing.length === 0) return;
    yield* attempt("create directory", target, () =>
      NodeFSP.mkdir(target, { recursive: true, mode: 0o700 }),
    );
    if (!isUnix) return;
    for (const created of missing) {
      yield* attempt("chmod", created, () => NodeFSP.chmod(created, 0o700)).pipe(Effect.ignore);
    }
  });

  const writeFile = Effect.fn("SecureFs.writeFile")(function* (
    path: string,
    data: Uint8Array | string,
  ) {
    const isUnix = (yield* HostProcess.Platform) !== "win32";
    const parent = NodePath.dirname(path);
    const nanos = yield* Clock.currentTimeNanos;
    writes += 1;
    const temp = NodePath.join(parent, `.obu-write-${process.pid}-${nanos}-${writes}`);
    // A create collision is not ours to remove on the failure path.
    const handle = yield* attempt("create", temp, () => NodeFSP.open(temp, "wx", 0o600));
    yield* attempt("write", path, async () => {
      try {
        await handle.writeFile(data);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await NodeFSP.rename(temp, path);
      if (isUnix) {
        const directory = await NodeFSP.open(parent, "r");
        try {
          await directory.sync();
        } finally {
          await directory.close();
        }
      }
    }).pipe(
      Effect.tapError(() =>
        Effect.promise(() => NodeFSP.rm(temp, { force: true }).catch(() => undefined)),
      ),
    );
  });

  const createExclusive = Effect.fn("SecureFs.createExclusive")(function* (path: string) {
    yield* attempt("create", path, async () => {
      const handle = await NodeFSP.open(path, "wx", 0o600);
      await handle.close();
    });
  });

  const readFileNoFollow = Effect.fn("SecureFs.readFileNoFollow")(function* (path: string) {
    const isUnix = (yield* HostProcess.Platform) !== "win32";
    if (!isUnix) {
      const entry = yield* lstat(path);
      if (entry?.isSymbolicLink === true) {
        return yield* new SecureFsError({
          operation: "read",
          path,
          code: "ELOOP",
          detail: "refusing to read through a symlink",
        });
      }
    }
    return yield* attempt("read", path, async () => {
      const handle = await NodeFSP.open(path, NodeFS.constants.O_RDONLY | NOFOLLOW);
      try {
        return new Uint8Array(await handle.readFile());
      } finally {
        await handle.close();
      }
    });
  });

  const readDir = Effect.fn("SecureFs.readDir")(function* (path: string) {
    return yield* attempt("list", path, async (): Promise<ReadonlyArray<string>> => {
      try {
        return await NodeFSP.readdir(path);
      } catch (cause) {
        if (errnoOf(cause) === "ENOENT") return [];
        throw cause;
      }
    });
  });

  const remove = Effect.fn("SecureFs.remove")(function* (path: string) {
    yield* attempt("remove", path, () => NodeFSP.rm(path, { force: true }));
  });

  const rename = Effect.fn("SecureFs.rename")(function* (from: string, to: string) {
    yield* attempt("rename", from, () => NodeFSP.rename(from, to));
  });

  const realPath = Effect.fn("SecureFs.realPath")(function* (path: string) {
    return yield* attempt("resolve", path, () => NodeFSP.realpath(path));
  });

  const validateDirAncestors = Effect.fn("SecureFs.validateDirAncestors")(function* (path: string) {
    const isUnix = (yield* HostProcess.Platform) !== "win32";
    const uid = process.getuid?.();
    if (!isUnix || uid === undefined) return;
    const resolved = NodePath.resolve(path);
    const { root } = NodePath.parse(resolved);
    const components = resolved
      .slice(root.length)
      .split(NodePath.sep)
      .filter((part) => part !== "");
    let current = root;
    for (const component of components.slice(0, -1)) {
      current = NodePath.join(current, component);
      const entry = yield* attempt("stat", current, async () => {
        try {
          return await NodeFSP.lstat(current);
        } catch (cause) {
          if (errnoOf(cause) === "ENOENT") return undefined;
          throw cause;
        }
      });
      if (entry === undefined) continue;
      // Root-owned symlinks are the OS's own layout (macOS /var, /tmp); a co-user cannot make one.
      if (entry.isSymbolicLink()) {
        if (entry.uid === 0) continue;
        return yield* refused(
          "check",
          current,
          `${current} resolves through a symlink, refusing it`,
        );
      }
      if (!entry.isDirectory())
        return yield* refused("check", current, `${current} is not a directory`);
      if (entry.uid !== 0 && entry.uid !== uid) {
        return yield* refused("check", current, `${current} is owned by another user, refusing it`);
      }
      if ((entry.mode & 0o022) !== 0 && (entry.mode & 0o1000) === 0) {
        return yield* refused(
          "check",
          current,
          `${current} is group/other-writable and not sticky, refusing it`,
        );
      }
    }
  });

  return SecureFs.of({
    createDirAll,
    writeFile,
    createExclusive,
    readFileNoFollow,
    lstat,
    stat,
    readDir,
    remove,
    rename,
    realPath,
    validateDirAncestors,
  });
};

export const layer = Layer.sync(SecureFs, make);
