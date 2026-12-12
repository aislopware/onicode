// oxlint-disable effecttsgo/node-builtin-import -- sha256 over a skill's files, as attachmentStore does.
import * as NodeCrypto from "node:crypto";
import * as HostProcess from "@onicode/shared/HostProcess";

import { SKILL_SLUG_PATTERN, SkillsError, type SkillFileChange } from "@onicode/contracts";
import { graphemeFloor } from "@onicode/shared/String";
import { createTwoFilesPatch } from "diff";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { isMap, parse as parseYamlDocument, parseDocument } from "yaml";

import { FRONTMATTER_PATTERN } from "../provider/Drivers/ClaudeSkillDispatch.ts";

/** A skill is a small folder; one far larger is a repository picked by mistake. */
const MAX_SKILL_FILES = 2_000;
const MAX_SKILL_BYTES = 8 * 1024 * 1024;
const MAX_DIFF_FILE_BYTES = 256 * 1024;
const SKIPPED_SKILL_ENTRY_NAMES: ReadonlySet<string> = new Set([".git", ".DS_Store", "__MACOSX"]);
const DEPENDENCY_DIR_NAMES: ReadonlySet<string> = new Set(["node_modules", ".venv", "__pycache__"]);

export interface SkillTreeFile {
  /** Relative to the skill folder, with `/` separators. */
  readonly path: string;
  readonly bytes: Uint8Array;
  /** POSIX execute bit; never inferred from NTFS or file extensions on Windows. */
  readonly executable?: boolean;
}

export interface SkillManifestFileEntry {
  readonly path: string;
  readonly exec: boolean;
  readonly sha256: string;
}

const WINDOWS_RESERVED_BASENAMES: ReadonlySet<string> = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  "com1",
  "com2",
  "com3",
  "com4",
  "com5",
  "com6",
  "com7",
  "com8",
  "com9",
  "lpt1",
  "lpt2",
  "lpt3",
  "lpt4",
  "lpt5",
  "lpt6",
  "lpt7",
  "lpt8",
  "lpt9",
]);

const FORBIDDEN_PATH_CHARS = /[\0-\x1f\\:"<>|?*]/;

/**
 * Validates relative tree paths for cross-platform safety: rejects traversal (`..`), absolute
 * paths, Windows reserved device names, trailing dots/spaces, colons, and case-insensitive
 * file/directory collisions within the same tree. Returns an error message or `null` when valid.
 */
export function validatePortableTreePaths(paths: ReadonlyArray<string>): string | null {
  const seenLower = new Map<string, string>();
  const dirPrefixesLower = new Set<string>();
  const filePathsLower = new Set<string>();

  for (const rawPath of paths) {
    if (rawPath.length === 0) return "Tree contains an empty path.";
    if (rawPath.startsWith("/") || rawPath.endsWith("/") || rawPath.startsWith("\\")) {
      return `Unsafe absolute or edge-slashed path: ${rawPath}`;
    }
    if (FORBIDDEN_PATH_CHARS.test(rawPath)) {
      return `Unsafe characters in path: ${rawPath}`;
    }
    const segments = rawPath.split("/");
    for (const segment of segments) {
      if (segment.length === 0 || segment === "." || segment === "..") {
        return `Unsafe path segment in ${rawPath}`;
      }
      if (segment.endsWith(".") || segment.endsWith(" ")) {
        return `Trailing dot or space not portable on Windows: ${rawPath}`;
      }
      const base = segment.split(".")[0]?.toLowerCase() ?? "";
      if (WINDOWS_RESERVED_BASENAMES.has(base)) {
        return `Windows reserved filename in path: ${rawPath}`;
      }
    }
    const lower = rawPath.toLowerCase();
    const existing = seenLower.get(lower);
    if (existing !== undefined) {
      return `Case-insensitive path collision: ${existing} vs ${rawPath}`;
    }
    seenLower.set(lower, rawPath);
    filePathsLower.add(lower);
    for (let idx = 1; idx < segments.length; idx += 1) {
      dirPrefixesLower.add(segments.slice(0, idx).join("/").toLowerCase());
    }
  }
  for (const fileLower of filePathsLower) {
    if (dirPrefixesLower.has(fileLower)) {
      return `Path collides with a directory prefix: ${seenLower.get(fileLower)}`;
    }
  }
  return null;
}

export function sha256HexBytes(bytes: Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(bytes).digest("hex");
}

function writeUint32Be(hash: NodeCrypto.Hash, value: number): void {
  const buf = Buffer.allocUnsafe(4);
  buf.writeUInt32BE(value >>> 0, 0);
  hash.update(buf);
}

/** Canonical signed manifest hash over `(path, exec, sha256)` using length-prefixed framing. */
export function canonicalTreeManifestHash(manifest: ReadonlyArray<SkillManifestFileEntry>): string {
  const sorted = [...manifest].toSorted((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  );
  const hash = NodeCrypto.createHash("sha256");
  hash.update("onicode-tree-manifest-v1");
  writeUint32Be(hash, sorted.length);
  for (const entry of sorted) {
    const pathBytes = Buffer.from(entry.path, "utf8");
    writeUint32Be(hash, pathBytes.byteLength);
    hash.update(pathBytes);
    hash.update(Buffer.from([entry.exec ? 1 : 0]));
    const digestBytes = Buffer.from(entry.sha256, "utf8");
    writeUint32Be(hash, digestBytes.byteLength);
    hash.update(digestBytes);
  }
  return hash.digest("hex");
}

export function buildSkillManifest(
  files: ReadonlyArray<SkillTreeFile>,
): ReadonlyArray<SkillManifestFileEntry> {
  return [...files]
    .toSorted((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
    .map((file) => ({
      path: file.path,
      exec: file.executable === true,
      sha256: sha256HexBytes(file.bytes),
    }));
}

const decoder = new TextDecoder("utf-8", { fatal: false });

const ioError = (message: string) => (cause: unknown) =>
  new SkillsError({ reason: "io", message, cause });

/**
 * Every regular file below `directory`, sorted by path. A symlink is refused: a copied link could
 * point anywhere on the machine, and providers would follow it.
 */
export const readSkillTree = Effect.fn("SkillTree.read")(function* (
  directory: string,
  options?: {
    readonly preservedExecPaths?: ReadonlySet<string>;
    /** Omit dependency/cache dirs when scanning in-place plugin trees for hashing/frontmatter. */
    readonly skipDependencyDirs?: boolean;
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files: Array<SkillTreeFile> = [];
  let total = 0;
  const isPosix = (yield* HostProcess.Platform) !== "win32";
  const visit: (relative: string) => Effect.Effect<void, SkillsError> = Effect.fn(
    "SkillTree.visit",
  )(function* (relative: string) {
    const absolute = relative === "" ? directory : path.join(directory, relative);
    const entries = yield* fs
      .readDirectory(absolute)
      .pipe(Effect.mapError(ioError(`Couldn't read ${absolute}.`)));
    for (const entry of entries.toSorted()) {
      if (SKIPPED_SKILL_ENTRY_NAMES.has(entry)) continue;
      if (options?.skipDependencyDirs === true && DEPENDENCY_DIR_NAMES.has(entry)) continue;
      const child = relative === "" ? entry : `${relative}/${entry}`;
      const info = yield* fs
        .lstat(path.join(directory, child))
        .pipe(Effect.mapError(ioError(`Couldn't read ${child}.`)));
      if (info.type === "SymbolicLink") {
        return yield* new SkillsError({
          reason: "invalid-source",
          message: `The skill contains a symbolic link, ${child}, which Onicode doesn't copy.`,
        });
      }
      if (info.type === "Directory") {
        yield* visit(child);
        continue;
      }
      if (info.type !== "File") continue;
      if (files.length >= MAX_SKILL_FILES || total + Number(info.size) > MAX_SKILL_BYTES) {
        return yield* new SkillsError({
          reason: "too-large",
          message: `The skill is larger than ${MAX_SKILL_FILES} files or ${MAX_SKILL_BYTES / 1024 / 1024} MiB.`,
        });
      }
      const bytes = yield* fs
        .readFile(path.join(directory, child))
        .pipe(Effect.mapError(ioError(`Couldn't read ${child}.`)));
      const executable = isPosix
        ? (info.mode & 0o111) !== 0
        : options?.preservedExecPaths?.has(child) === true;
      total += bytes.byteLength;
      files.push({ path: child, bytes, ...(executable ? { executable: true } : {}) });
    }
  });
  yield* visit("");
  return files;
});

const MAX_READ_CHARS = 128 * 1024;

const isSkillEntry = (name: string) => name.toLowerCase() === "skill.md";

/** The name a skill folder gives its SKILL.md: providers also accept `skill.md`. */
export const skillEntryName = Effect.fn("SkillTree.entryName")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const entries = yield* fs.readDirectory(directory);
  return entries.includes("SKILL.md") ? "SKILL.md" : (entries.find(isSkillEntry) ?? "SKILL.md");
});

/**
 * One file of a skill folder, SKILL.md by default, with the folder's other files named. Only read,
 * never copied, so a provider's own skill may hold links: they are listed and followed.
 */
export const readSkillFile = Effect.fn("SkillTree.readFile")(function* (
  directory: string,
  file = "SKILL.md",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.resolve(directory);
  const requested = path.resolve(root, file);
  if (!requested.startsWith(`${root}${path.sep}`)) {
    return yield* new SkillsError({
      reason: "invalid-source",
      message: `${file} is outside the skill's folder.`,
    });
  }
  const files: Array<string> = [];
  const visit: (relative: string) => Effect.Effect<void, SkillsError> = Effect.fn(
    "SkillTree.visitListed",
  )(function* (relative: string) {
    const absolute = relative === "" ? root : path.join(root, relative);
    const entries = yield* fs
      .readDirectory(absolute)
      .pipe(Effect.mapError(ioError(`Couldn't read ${absolute}.`)));
    for (const entry of entries.toSorted()) {
      if (files.length >= MAX_SKILL_FILES) return;
      if (SKIPPED_SKILL_ENTRY_NAMES.has(entry)) continue;
      const child = relative === "" ? entry : `${relative}/${entry}`;
      const info = yield* fs.lstat(path.join(root, child)).pipe(Effect.option);
      if (Option.isNone(info)) continue;
      if (info.value.type === "Directory") yield* visit(child);
      else if (info.value.type === "File" || info.value.type === "SymbolicLink") {
        files.push(child);
      }
    }
  });
  yield* visit("");
  const relative = path.relative(root, requested).split(path.sep).join("/");
  const entry =
    files.find((name) => name === relative) ??
    (isSkillEntry(relative) ? files.find(isSkillEntry) : undefined);
  if (entry === undefined) {
    return yield* new SkillsError({
      reason: "not-found",
      message: `The skill has no file ${file}.`,
    });
  }
  const target = path.resolve(root, entry);
  const info = yield* fs.stat(target).pipe(Effect.mapError(ioError(`Couldn't read ${file}.`)));
  if (Number(info.size) > MAX_SKILL_BYTES) {
    return yield* new SkillsError({
      reason: "too-large",
      message: `${file} is larger than ${MAX_SKILL_BYTES / 1024 / 1024} MiB.`,
    });
  }
  const text = decoder.decode(
    yield* fs.readFile(target).pipe(Effect.mapError(ioError(`Couldn't read ${file}.`))),
  );
  return {
    text: text.length > MAX_READ_CHARS ? text.slice(0, graphemeFloor(text, MAX_READ_CHARS)) : text,
    truncated: text.length > MAX_READ_CHARS,
    files,
  };
});

export function skillTreeHash(files: ReadonlyArray<SkillTreeFile>): string {
  return canonicalTreeManifestHash(buildSkillManifest(files));
}

/** Writes a tree into a new folder, rejecting unsafe paths and restoring POSIX exec bits. */
export const writeSkillTree = Effect.fn("SkillTree.write")(function* (
  directory: string,
  files: ReadonlyArray<SkillTreeFile>,
) {
  const pathError = validatePortableTreePaths(files.map((file) => file.path));
  if (pathError !== null) {
    return yield* new SkillsError({ reason: "invalid-source", message: pathError });
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const isPosix = (yield* HostProcess.Platform) !== "win32";
  yield* fs.makeDirectory(directory, { recursive: true });
  for (const file of files) {
    const target = path.join(directory, ...file.path.split("/"));
    yield* fs.makeDirectory(path.dirname(target), { recursive: true });
    yield* fs.writeFile(target, file.bytes);
    if (file.executable === true && isPosix) {
      yield* fs.chmod(target, 0o755);
    }
  }
});

function isBinary(bytes: Uint8Array): boolean {
  const length = Math.min(bytes.byteLength, 8_000);
  for (let index = 0; index < length; index++) if (bytes[index] === 0) return true;
  return false;
}

/** What applying `next` over `current` changes, file by file. */
export function diffSkillTrees(
  current: ReadonlyArray<SkillTreeFile>,
  next: ReadonlyArray<SkillTreeFile>,
): ReadonlyArray<SkillFileChange> {
  const before = new Map(current.map((file) => [file.path, file.bytes]));
  const after = new Map(next.map((file) => [file.path, file.bytes]));
  const paths = [...new Set([...before.keys(), ...after.keys()])].toSorted();
  const changes: Array<SkillFileChange> = [];
  for (const file of paths) {
    const old = before.get(file);
    const updated = after.get(file);
    if (old !== undefined && updated !== undefined && Buffer.from(old).equals(updated)) continue;
    const status = old === undefined ? "added" : updated === undefined ? "removed" : "changed";
    const binary =
      (old !== undefined && isBinary(old)) || (updated !== undefined && isBinary(updated));
    const large =
      (old?.byteLength ?? 0) > MAX_DIFF_FILE_BYTES ||
      (updated?.byteLength ?? 0) > MAX_DIFF_FILE_BYTES;
    changes.push({
      path: file,
      status,
      ...(binary ? { binary: true } : {}),
      ...(binary || large
        ? {}
        : {
            diff: createTwoFilesPatch(
              `a/${file}`,
              `b/${file}`,
              old === undefined ? "" : decoder.decode(old),
              updated === undefined ? "" : decoder.decode(updated),
            ),
          }),
    });
  }
  return changes;
}

export interface SkillFrontmatter {
  readonly name?: string;
  readonly description?: string;
}

export function parseSkillFrontmatter(contents: string): SkillFrontmatter {
  const match = FRONTMATTER_PATTERN.exec(contents);
  if (!match) return {};
  try {
    const parsed: unknown = parseYamlDocument(match[1] ?? "");
    if (typeof parsed !== "object" || parsed === null) return {};
    const record = parsed as Record<string, unknown>;
    const text = (value: unknown) =>
      typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
    const name = text(record.name);
    const description = text(record.description);
    return {
      ...(name === undefined ? {} : { name }),
      ...(description === undefined ? {} : { description }),
    };
  } catch {
    return {};
  }
}

/**
 * The tree with SKILL.md's `name` set to the store folder, so every provider lists the skill under
 * the one name Onicode switches and expands. Frontmatter that doesn't parse is left as it is.
 */
export function nameSkillTree(
  files: ReadonlyArray<SkillTreeFile>,
  slug: string,
): ReadonlyArray<SkillTreeFile> {
  return files.map((file) => {
    // A provider's skill may name it `skill.md`; the store keeps what it was given.
    if (file.path.toLowerCase() !== "skill.md") return file;
    const text = decoder.decode(file.bytes);
    const match = FRONTMATTER_PATTERN.exec(text);
    if (!match) return file;
    const document = parseDocument(match[1] ?? "");
    // Frontmatter that is a bare value or a list has no `name` to set.
    if (document.contents !== null && !isMap(document.contents)) return file;
    if (document.errors.length > 0 || document.get("name") === slug) return file;
    document.set("name", slug);
    const frontmatter = document.toString().replace(/\n$/, "");
    const renamed = `---\n${frontmatter}\n---\n${text.slice(match[0].length)}`;
    return { path: file.path, bytes: new TextEncoder().encode(renamed) };
  });
}

/** A store folder for a declared name: lowercase, invalid characters as `-`, at most 64. */
export function skillSlugFor(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+/, "")
    .slice(0, 64)
    .replace(/[-_]+$/, "");
  return SKILL_SLUG_PATTERN.test(slug) ? slug : "skill";
}
