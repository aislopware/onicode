// @effect-diagnostics nodeBuiltinImport:off - Effect has no synchronous digest.
import * as NodeCrypto from "node:crypto";

import { PluginError } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

const PLUGIN_TREE_LIMITS = {
  maxEntries: 5_000,
  maxTotalBytes: 100 * 1024 * 1024,
  maxFileBytes: 20 * 1024 * 1024,
  maxDepth: 32,
} as const;

export interface PluginTreeFile {
  /** Relative, `/`-separated. */
  readonly path: string;
  readonly size: number;
  readonly executable: boolean;
  readonly sha256: string;
}

export interface PluginTree {
  readonly root: string;
  /** Sorted by path. */
  readonly files: ReadonlyArray<PluginTreeFile>;
  readonly totalBytes: number;
  readonly contentHash: string;
}

const SKIPPED_NAMES = new Set([".git", ".DS_Store"]);

const sha256 = (bytes: Uint8Array | string) =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

/** One digest for the whole tree: paths, the executable bit and contents. */
function pluginContentHash(files: ReadonlyArray<PluginTreeFile>): string {
  const lines = files
    .toSorted((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
    .map((file) => `${file.path}\0${file.executable ? 1 : 0}\0${file.sha256}\n`);
  return sha256(lines.join(""));
}

const tooLarge = (detail: string) => new PluginError({ reason: "too_large", detail });

/**
 * Copies a plugin folder into `destination` as plain files, within {@link PLUGIN_TREE_LIMITS}.
 * A symlink that resolves outside the source fails the copy; one inside it is copied as what it
 * points at, since Codex refuses symlinked manifests and the copy must not depend on the source.
 */
export const copyPluginTree = Effect.fn("PluginTree.copy")(function* (input: {
  readonly source: string;
  readonly destination: string;
  /** Files to add where the source has none at that path, such as a manifest it lacks. */
  readonly extraFiles?: ReadonlyArray<{ readonly path: string; readonly text: string }>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const storage = (detail: string) => (cause: unknown) =>
    new PluginError({ reason: "storage", detail: `${detail}: ${String(cause)}` });
  const sourceInfo = yield* fs
    .stat(input.source)
    .pipe(
      Effect.mapError(
        () =>
          new PluginError({ reason: "invalid_source", detail: `${input.source} does not exist.` }),
      ),
    );
  if (sourceInfo.type !== "Directory") {
    return yield* new PluginError({
      reason: "invalid_source",
      detail: `${input.source} is not a folder.`,
    });
  }
  const realRoot = yield* fs.realPath(input.source).pipe(Effect.mapError(storage("realPath")));
  const inside = (real: string) => real === realRoot || real.startsWith(realRoot + path.sep);
  const files: Array<PluginTreeFile> = [];
  let entries = 0;
  let totalBytes = 0;

  const copyFile = Effect.fnUntraced(function* (
    from: string,
    relative: string,
    info: Pick<FileSystem.File.Info, "mode" | "size">,
  ) {
    // The size the walk saw is checked first, so a disk image in the folder is never read whole.
    const size = Number(info.size);
    if (size > PLUGIN_TREE_LIMITS.maxFileBytes) {
      return yield* tooLarge(`${relative} is larger than 20 MiB.`);
    }
    if (totalBytes + size > PLUGIN_TREE_LIMITS.maxTotalBytes) {
      return yield* tooLarge("The plugin is larger than 100 MiB.");
    }
    const mode = info.mode;
    const bytes = yield* fs.readFile(from).pipe(Effect.mapError(storage(`read ${relative}`)));
    if (bytes.byteLength > PLUGIN_TREE_LIMITS.maxFileBytes) {
      return yield* tooLarge(`${relative} is larger than 20 MiB.`);
    }
    totalBytes += bytes.byteLength;
    if (totalBytes > PLUGIN_TREE_LIMITS.maxTotalBytes) {
      return yield* tooLarge("The plugin is larger than 100 MiB.");
    }
    const target = path.join(input.destination, ...relative.split("/"));
    yield* fs
      .makeDirectory(path.dirname(target), { recursive: true })
      .pipe(Effect.mapError(storage("mkdir")));
    yield* fs.writeFile(target, bytes).pipe(Effect.mapError(storage(`write ${relative}`)));
    const executable = (mode & 0o111) !== 0;
    yield* fs
      .chmod(target, executable ? 0o755 : 0o644)
      .pipe(Effect.mapError(storage(`chmod ${relative}`)));
    files.push({ path: relative, size: bytes.byteLength, executable, sha256: sha256(bytes) });
  });

  // Untraced: one call per folder of the plugin.
  const walk: (
    directory: string,
    relative: string,
    depth: number,
    visited: ReadonlySet<string>,
  ) => Effect.Effect<void, PluginError> = Effect.fnUntraced(
    function* (directory, relative, depth, visited) {
      if (depth > PLUGIN_TREE_LIMITS.maxDepth) {
        return yield* tooLarge("The plugin's folders are nested more than 32 deep.");
      }
      const names = yield* fs
        .readDirectory(directory)
        .pipe(Effect.mapError(storage(`list ${relative || "."}`)));
      for (const name of names.toSorted()) {
        if (SKIPPED_NAMES.has(name)) continue;
        entries += 1;
        if (entries > PLUGIN_TREE_LIMITS.maxEntries) {
          return yield* tooLarge("The plugin has more than 5,000 files and folders.");
        }
        const full = path.join(directory, name);
        const childRelative = relative === "" ? name : `${relative}/${name}`;
        const info = yield* fs.lstat(full).pipe(Effect.mapError(storage(`stat ${childRelative}`)));
        if (info.type === "SymbolicLink") {
          const real = yield* fs.realPath(full).pipe(
            Effect.mapError(
              () =>
                new PluginError({
                  reason: "unsafe_symlink",
                  detail: `${childRelative} is a broken link.`,
                }),
            ),
          );
          if (!inside(real)) {
            return yield* new PluginError({
              reason: "unsafe_symlink",
              detail: `${childRelative} links outside the plugin.`,
            });
          }
          const target = yield* fs.stat(real).pipe(Effect.mapError(storage(`stat ${real}`)));
          if (target.type === "Directory") {
            if (visited.has(real)) {
              return yield* new PluginError({
                reason: "unsafe_symlink",
                detail: `${childRelative} links back into itself.`,
              });
            }
            yield* walk(real, childRelative, depth + 1, new Set([...visited, real]));
          } else if (target.type === "File") {
            yield* copyFile(real, childRelative, target);
          }
          continue;
        }
        if (info.type === "Directory") {
          const real = yield* fs.realPath(full).pipe(Effect.mapError(storage(`realPath ${full}`)));
          yield* walk(full, childRelative, depth + 1, new Set([...visited, real]));
        } else if (info.type === "File") {
          yield* copyFile(full, childRelative, info);
        }
      }
    },
  );

  yield* fs
    .makeDirectory(input.destination, { recursive: true })
    .pipe(Effect.mapError(storage("mkdir")));
  yield* walk(input.source, "", 0, new Set([realRoot]));
  for (const extra of input.extraFiles ?? []) {
    if (files.some((file) => file.path === extra.path)) continue;
    const bytes = new TextEncoder().encode(extra.text);
    const target = path.join(input.destination, ...extra.path.split("/"));
    yield* fs
      .makeDirectory(path.dirname(target), { recursive: true })
      .pipe(Effect.mapError(storage("mkdir")));
    yield* fs.writeFile(target, bytes).pipe(Effect.mapError(storage(`write ${extra.path}`)));
    totalBytes += bytes.byteLength;
    files.push({
      path: extra.path,
      size: bytes.byteLength,
      executable: false,
      sha256: sha256(bytes),
    });
  }
  const sorted = files.toSorted((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  );
  return {
    root: input.destination,
    files: sorted,
    totalBytes,
    contentHash: pluginContentHash(sorted),
  } satisfies PluginTree;
});

/** What changed between two trees, by path. */
export function diffPluginTrees(
  before: ReadonlyArray<PluginTreeFile>,
  after: ReadonlyArray<PluginTreeFile>,
) {
  const old = new Map(before.map((file) => [file.path, file]));
  const added: Array<string> = [];
  const modified: Array<string> = [];
  for (const file of after) {
    const previous = old.get(file.path);
    if (previous === undefined) added.push(file.path);
    else if (previous.sha256 !== file.sha256 || previous.executable !== file.executable) {
      modified.push(file.path);
    }
    old.delete(file.path);
  }
  return { added, removed: [...old.keys()].toSorted(), modified };
}
