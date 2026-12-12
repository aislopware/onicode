// oxlint-disable effecttsgo/node-builtin-import -- Effect has no synchronous digest or bounded 4 KiB header read.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import { PluginError } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { canonicalTreeManifestHash, validatePortableTreePaths } from "../skills/skillTree.ts";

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

export type BinaryPlatform = "linux" | "darwin" | "win32";
export type BinaryArch = "x64" | "arm64" | "ia32" | "arm" | "other";
export type BinaryClassification =
  | {
      readonly kind: "native";
      readonly platform: BinaryPlatform;
      readonly arches: ReadonlyArray<BinaryArch>;
    }
  | { readonly kind: "script_or_other" };

const MAX_BINARY_HEADER_BYTES = 4096;

function machOCpuToArch(cpuType: number): BinaryArch {
  switch (cpuType >>> 0) {
    case 0x0100000c:
      return "arm64";
    case 0x01000007:
      return "x64";
    case 0x00000007:
      return "ia32";
    case 0x0000000c:
      return "arm";
    default:
      return "other";
  }
}

/**
 * Classifies an executable header (at most 4 KiB) as ELF, Mach-O thin/fat, or PE.
 * Disambiguates Mach-O Fat (`0xCAFEBABE`) from Java `.class` via `nfat in 1..20 && major < 45`.
 */
export function classifyBinaryHeader(bytes: Uint8Array): BinaryClassification {
  const len = Math.min(bytes.byteLength, MAX_BINARY_HEADER_BYTES);
  if (len < 4) return { kind: "script_or_other" };
  const view = new DataView(bytes.buffer, bytes.byteOffset, len);

  // ELF: 0x7f 'E' 'L' 'F'
  if (bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) {
    if (len < 20) return { kind: "script_or_other" };
    const eiData = bytes[5];
    if (eiData !== 1 && eiData !== 2) return { kind: "script_or_other" };
    const machine = view.getUint16(18, eiData === 1) >>> 0;
    const arch: BinaryArch =
      machine === 0x3e
        ? "x64"
        : machine === 0xb7
          ? "arm64"
          : machine === 0x03
            ? "ia32"
            : machine === 0x28
              ? "arm"
              : "other";
    return { kind: "native", platform: "linux", arches: [arch] };
  }

  const magicBe = view.getUint32(0, false) >>> 0;
  // Mach-O thin (32/64, big/little endian)
  if (
    magicBe === 0xfeedfacf ||
    magicBe === 0xcffaedfe ||
    magicBe === 0xfeedface ||
    magicBe === 0xcefaedfe
  ) {
    if (len < 8) return { kind: "script_or_other" };
    const le = magicBe === 0xcffaedfe || magicBe === 0xcefaedfe;
    return { kind: "native", platform: "darwin", arches: [machOCpuToArch(view.getUint32(4, le))] };
  }

  // Mach-O fat / universal (disambiguated from Java .class files sharing 0xCAFEBABE)
  if (
    magicBe === 0xcafebabe ||
    magicBe === 0xbebafeca ||
    magicBe === 0xcafebabf ||
    magicBe === 0xbfbafeca
  ) {
    if (len < 8) return { kind: "script_or_other" };
    const le = magicBe === 0xbebafeca || magicBe === 0xbfbafeca;
    const stride = magicBe === 0xcafebabf || magicBe === 0xbfbafeca ? 32 : 20;
    const majorVersion = view.getUint16(6, false) >>> 0;
    const nfat = view.getUint32(4, le) >>> 0;
    if (magicBe === 0xcafebabe && majorVersion >= 45) return { kind: "script_or_other" };
    if (nfat < 1 || nfat > 20 || len < 8 + nfat * stride) return { kind: "script_or_other" };
    const arches: Array<BinaryArch> = [];
    for (let index = 0; index < nfat; index += 1) {
      const arch = machOCpuToArch(view.getUint32(8 + index * stride, le));
      if (!arches.includes(arch)) arches.push(arch);
    }
    return { kind: "native", platform: "darwin", arches };
  }

  // PE (Windows): "MZ" + e_lfanew @ 60 -> "PE\0\0" + machine @ +4
  if (bytes[0] === 0x4d && bytes[1] === 0x5a && len >= 64) {
    const peOffset = view.getUint32(60, true) >>> 0;
    if (
      peOffset + 6 <= len &&
      bytes[peOffset] === 0x50 &&
      bytes[peOffset + 1] === 0x45 &&
      bytes[peOffset + 2] === 0x00 &&
      bytes[peOffset + 3] === 0x00
    ) {
      const machine = view.getUint16(peOffset + 4, true) >>> 0;
      const arch: BinaryArch =
        machine === 0x8664
          ? "x64"
          : machine === 0xaa64
            ? "arm64"
            : machine === 0x014c
              ? "ia32"
              : machine === 0x01c0 || machine === 0x01c4
                ? "arm"
                : "other";
      return { kind: "native", platform: "win32", arches: [arch] };
    }
  }

  return { kind: "script_or_other" };
}

/** Reads at most 4 KiB from `filePath` and classifies the binary header. */
export const classifyBinaryFile = Effect.fn("PluginTree.classifyBinaryFile")(function* (
  filePath: string,
) {
  return yield* Effect.try({
    try: () => {
      const fd = NodeFS.openSync(filePath, "r");
      try {
        const buffer = Buffer.allocUnsafe(MAX_BINARY_HEADER_BYTES);
        const bytesRead = NodeFS.readSync(fd, buffer, 0, MAX_BINARY_HEADER_BYTES, 0);
        return classifyBinaryHeader(buffer.subarray(0, bytesRead));
      } finally {
        NodeFS.closeSync(fd);
      }
    },
    catch: () => ({ kind: "script_or_other" as const }),
  }).pipe(Effect.orElseSucceed((): BinaryClassification => ({ kind: "script_or_other" })));
});

export interface BinaryCompatibilityResult {
  readonly compatible: boolean;
  readonly rosetta?: boolean;
}

export function isBinaryCompatibleWithHost(
  classification: BinaryClassification,
  hostPlatform: NodeJS.Platform,
  hostArch: string,
): BinaryCompatibilityResult {
  if (classification.kind === "script_or_other") return { compatible: true };
  if (classification.platform !== hostPlatform) return { compatible: false };
  if (classification.arches.includes(hostArch as BinaryArch)) return { compatible: true };
  if (
    hostPlatform === "darwin" &&
    hostArch === "arm64" &&
    classification.platform === "darwin" &&
    classification.arches.includes("x64")
  ) {
    return { compatible: true, rosetta: true };
  }
  return { compatible: false };
}

/** Reuses the shared cross-platform path validation (traversal, Windows reserved names, case collisions). */
export const validatePluginTreePaths = validatePortableTreePaths;

/** Canonical signed manifest digest over `(path, exec, sha256)`. */
export function canonicalPluginManifestHash(
  files: ReadonlyArray<Pick<PluginTreeFile, "path" | "executable" | "sha256">>,
): string {
  return canonicalTreeManifestHash(
    files.map((file) => ({ path: file.path, exec: file.executable, sha256: file.sha256 })),
  );
}

/** One digest for the whole tree: paths, the executable bit and contents. */
function pluginContentHash(files: ReadonlyArray<PluginTreeFile>): string {
  return canonicalPluginManifestHash(files);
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
  const sourceInfo = yield* fs.stat(input.source).pipe(
    Effect.tapError((cause) =>
      Effect.logDebug("plugin.tree.source_stat_failed", { source: input.source, cause }),
    ),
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
            Effect.tapError((cause) =>
              Effect.logDebug("plugin.tree.symlink_realpath_failed", { childRelative, cause }),
            ),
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
