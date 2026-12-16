// oxlint-disable effecttsgo/node-builtin-import -- parent watches need native filename filtering and path resolution.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { resolveSymlinkTarget } from "@onicode/shared/symlink";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

/**
 * fs.watch misses changes: macOS starts its event stream after watch() returns, and some mounts
 * report nothing. Emits when `identity` differs from `seen`, the one the caller last read. Every
 * read follows a new watch or an event, so the checks come soon after it, then slow down.
 * `scheduling` runs just before a check soon after a read is scheduled.
 */
export const pollUnreportedChanges = (
  identity: Effect.Effect<string>,
  seen: SubscriptionRef.SubscriptionRef<string>,
  scheduling: Effect.Effect<unknown> = Effect.void,
) =>
  SubscriptionRef.changes(seen).pipe(
    Stream.switchMap(() =>
      Stream.fromIterable(["250 millis", "750 millis"] as const).pipe(
        Stream.mapEffect((delay) => Effect.andThen(scheduling, Effect.sleep(delay))),
        Stream.concat(Stream.fromSchedule(Schedule.spaced("5 seconds"))),
      ),
    ),
    Stream.filterEffect(() =>
      Effect.zipWith(identity, SubscriptionRef.get(seen), (current, last) => current !== last),
    ),
    Stream.as(undefined),
  );

interface DirectoryWatchHandle {
  on(event: "error", listener: (error: unknown) => void): unknown;
  on(event: "close", listener: () => void): unknown;
  readonly close: () => void;
}

interface DirectoryWatchBackendService {
  readonly watch: (
    directory: string,
    listener: (event: string, filename: string | null) => void,
  ) => DirectoryWatchHandle;
  readonly statIdentity: (path: string) => string | null;
  readonly realPath: (entry: string) => Effect.Effect<string, NodeJS.ErrnoException>;
}

const defaultStatIdentity = (path: string): string | null => {
  try {
    const info = NodeFS.lstatSync(path, { bigint: true });
    const entry = `${info.dev}:${info.ino}:${info.birthtimeNs}`;
    if (!info.isSymbolicLink()) return entry;
    const link = NodeFS.readlinkSync(path);
    let target = "dangling";
    try {
      const resolved = NodeFS.statSync(path, { bigint: true });
      target = `${resolved.dev}:${resolved.ino}:${resolved.birthtimeNs}`;
    } catch {
      // Keep the link identity when the target is missing.
    }
    return `link:${entry}:${link}:${target}`;
  } catch {
    return null;
  }
};

// Node's JS realpath can collapse `..` before resolving a symlink in the preceding segment.
const defaultRealPath = (entry: string) =>
  Effect.callback<string, NodeJS.ErrnoException>((resume) => {
    NodeFS.realpath.native(entry, (error, resolved) => {
      resume(error ? Effect.fail(error) : Effect.succeed(resolved));
    });
  });

export const DirectoryWatchBackend = Context.Reference<DirectoryWatchBackendService>(
  "onicode/watchDirectoryReplacements/DirectoryWatchBackend",
  {
    defaultValue: () => ({
      watch: (directory, listener) => NodeFS.watch(directory, listener),
      statIdentity: defaultStatIdentity,
      realPath: defaultRealPath,
    }),
  },
);

/** Buffer parent events before opening the child watch so a replacement cannot strand it. */
export const watchDirectoryReplacements = <R>(
  watchParent: (ready: Deferred.Deferred<void>) => Stream.Stream<unknown, unknown>,
  watchChild: Stream.Stream<void, never, R>,
) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>();
      const replacements = yield* watchParent(ready).pipe(
        Stream.ignoreCause({ log: true }),
        Stream.ensuring(Deferred.succeed(ready, undefined)),
        Stream.toQueue({ capacity: 1, strategy: "sliding" }),
      );
      yield* Deferred.await(ready);

      return Stream.make(watchChild).pipe(
        Stream.concat(Stream.fromQueue(replacements).pipe(Stream.as(watchChild))),
        Stream.switchMap((events) => events),
      );
    }),
  );

/** Watch the parent for changes to the entry at `path`, which a watch on `path` itself misses. */
export const watchDirectoryEntry = (path: string, ready: Deferred.Deferred<void>) => {
  const directory = NodePath.dirname(path);
  const name = NodePath.basename(path);
  // On macOS a directory watch is an FSEvents stream over everything below it, so the root and
  // its children are never watched.
  if (NodePath.dirname(NodePath.dirname(directory)) === NodePath.dirname(directory)) {
    return Stream.unwrap(Deferred.succeed(ready, undefined).pipe(Effect.as(Stream.never)));
  }
  const watchError = (cause: unknown) =>
    PlatformError.systemError({
      _tag: "Unknown",
      module: "FileSystem",
      method: "watch",
      pathOrDescriptor: directory,
      cause,
    });
  // Filter in the native callback to avoid queueing and statting unrelated entries.
  return Stream.callback<void, PlatformError.PlatformError>(
    (events) =>
      Effect.gen(function* () {
        const backend = yield* DirectoryWatchBackend;
        return yield* Effect.acquireRelease(
          Effect.try({
            try: () => {
              let watched = backend.statIdentity(path);
              const watcher = backend.watch(directory, (_, filename) => {
                if (filename !== name && filename !== null) return;
                // Windows reports "change" for a folder whenever something inside it is written,
                // and Linux reports "rename" for a chmod of it, even one that changes nothing.
                const current = backend.statIdentity(path);
                const replaced = current !== watched;
                watched = current;
                if (replaced || filename === null) {
                  Queue.offerUnsafe(events, undefined);
                }
              });
              watcher.on("error", (error) =>
                Queue.failCauseUnsafe(events, Cause.fail(watchError(error))),
              );
              watcher.on("close", () => Queue.endUnsafe(events));
              return watcher;
            },
            catch: watchError,
          }),
          (watcher) => Effect.sync(() => watcher.close()),
        ).pipe(Effect.tap(() => Deferred.succeed(ready, undefined)));
      }),
    { bufferSize: 1, strategy: "sliding" },
  );
};

const realPath = (entry: string) =>
  Effect.flatMap(DirectoryWatchBackend, (backend) => backend.realPath(entry));

const resolveWatchTarget = Effect.fn("watchDirectoryReplacements.resolveWatchTarget")(function* (
  entry: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const link = yield* fs.readLink(entry).pipe(Effect.option);
  if (Option.isNone(link)) return entry;

  const resolved = yield* realPath(entry).pipe(Effect.option);
  if (Option.isSome(resolved)) return resolved.value;

  // A dangling link needs a watch on the directory where its target should appear.
  const rawTarget = path.isAbsolute(link.value)
    ? link.value
    : `${path.dirname(entry)}${path.sep}${link.value}`;
  const parent = yield* realPath(path.dirname(rawTarget)).pipe(Effect.option);
  const unresolved = Option.isSome(parent)
    ? path.join(parent.value, path.basename(rawTarget))
    : entry;
  return yield* resolveSymlinkTarget(unresolved).pipe(Effect.orElseSucceed(() => unresolved));
});

// Past this many links the chain is a loop; its final target is watched as before.
const MAX_SYMLINK_HOPS = 40;

const linkTarget = Effect.fn("watchDirectoryReplacements.linkTarget")(function* (entry: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const link = yield* fs.readLink(entry).pipe(Effect.option);
  if (Option.isNone(link)) return undefined;
  return path.isAbsolute(link.value)
    ? link.value
    : `${path.dirname(entry)}${path.sep}${link.value}`;
});

/** The outermost symlink between `entry`'s target and `below`, such as `release` in `release/assets/themes`. */
const linkAboveTarget = Effect.fn("watchDirectoryReplacements.linkAboveTarget")(function* (
  entry: string,
  below: string | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const rawTarget = yield* linkTarget(entry);
  if (rawTarget === undefined) return undefined;
  let link: string | undefined;
  for (let parent = path.dirname(rawTarget); parent !== below; parent = path.dirname(parent)) {
    if (Option.isSome(yield* fs.readLink(parent).pipe(Effect.option))) link = parent;
    if (path.dirname(parent) === parent) break;
  }
  if (link === undefined) return undefined;
  // Watch through the physical parent, since resolving `a/../link` by text skips the `a` link.
  const parent = yield* realPath(path.dirname(link)).pipe(Effect.option);
  return {
    link,
    watch: Option.isSome(parent) ? path.join(parent.value, path.basename(link)) : link,
  };
});

/** The next link in a chain `entry` starts, when its target is itself a symlink. */
const nextSymlinkHop = Effect.fn("watchDirectoryReplacements.nextSymlinkHop")(function* (
  entry: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const rawTarget = yield* linkTarget(entry);
  if (rawTarget === undefined) return undefined;
  const name = path.basename(rawTarget);
  if (name === "." || name === "..") return undefined;
  const parent = yield* realPath(path.dirname(rawTarget)).pipe(Effect.option);
  if (Option.isNone(parent)) return undefined;
  const hop = path.join(parent.value, name);
  return Option.isSome(yield* fs.readLink(hop).pipe(Effect.option)) ? hop : undefined;
});

/**
 * Watch replacements of a configured directory, every symlink it reaches the directory through
 * (including symlinks above a link's target), the final target, and the target's parent.
 */
export const watchDirectoryPath = (
  directory: string,
  watchChild: Stream.Stream<void, never, FileSystem.FileSystem | Path.Path>,
  hops = 0,
): Stream.Stream<void, never, FileSystem.FileSystem | Path.Path> => {
  const entry = NodePath.resolve(directory);
  // Each link above the target is watched outermost first; replacing one rediscovers those below.
  const followLink = (
    below?: string,
    depth = hops,
  ): Stream.Stream<void, never, FileSystem.FileSystem | Path.Path> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const following = depth < MAX_SYMLINK_HOPS;
        const above = following ? yield* linkAboveTarget(entry, below) : undefined;
        if (above !== undefined) {
          return watchDirectoryPath(above.watch, followLink(above.link, depth + 1), depth + 1);
        }
        const hop = following ? yield* nextSymlinkHop(entry) : undefined;
        if (hop !== undefined) return watchDirectoryPath(hop, watchChild, depth + 1);
        const target = yield* resolveWatchTarget(entry);
        if (target === entry) return watchChild;
        return watchDirectoryReplacements(
          (ready) => watchDirectoryEntry(NodePath.dirname(target), ready),
          watchDirectoryReplacements((ready) => watchDirectoryEntry(target, ready), watchChild),
        );
      }),
    );
  return watchDirectoryReplacements((ready) => watchDirectoryEntry(entry, ready), followLink());
};
