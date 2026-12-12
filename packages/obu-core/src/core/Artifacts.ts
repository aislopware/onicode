// oxlint-disable effecttsgo/node-builtin-import -- Artifact paths are joined and compared with the platform rules.
import * as NodePath from "node:path";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { type Json, decodeJsonText, isJsonObject, toJsonText } from "../cdp/json.ts";
import { utf8ByteLength } from "../cdp/utf8.ts";
import * as ObuPaths from "./ObuPaths.ts";
import * as SecureFs from "./SecureFs.ts";

const MiB = 1024 * 1024;
export const MAX_ARTIFACTS = 300;
export const MAX_ARTIFACT_BYTES = 256 * MiB;
const MAX_DOWNLOADS = 100;
const MAX_DOWNLOAD_BYTES = 512 * MiB;
const MAX_TEXT_READ = 64 * MiB;
const MAX_ITEMS_READ = 32 * MiB;
const MAX_CHARS_PER_READ = 200_000;
const MAX_ITEMS_PER_READ = 500;
const MAX_ITEMS_PAGE_BYTES = 200_000;
const TEXT_EXTENSIONS: ReadonlySet<string> = new Set(["json", "txt", "log", "csv", "md", "html"]);

export class ArtifactError extends Schema.TaggedError<ArtifactError>()("ArtifactError", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

/** What an oversized result returns in its place: where the whole of it went. */
export const artifactEnvelope = (path: string, content: string): string =>
  toJsonText({ artifact: path, bytes: utf8ByteLength(content), next_offset: 0 });

export interface FileEntry {
  readonly path: string;
  readonly mtimeMs: number;
  readonly size: number;
}

/** The oldest files to delete until at most `maxFiles` and `maxBytes` remain. */
export const rotationVictims = (
  files: ReadonlyArray<FileEntry>,
  maxFiles: number,
  maxBytes: number,
): ReadonlyArray<FileEntry> => {
  let remaining = files.length;
  let total = files.reduce((sum, file) => sum + file.size, 0);
  if (remaining <= maxFiles && total <= maxBytes) return [];
  const victims: Array<FileEntry> = [];
  for (const file of [...files].sort((a, b) => a.mtimeMs - b.mtimeMs)) {
    if (remaining <= maxFiles && total <= maxBytes) break;
    victims.push(file);
    remaining -= 1;
    total -= file.size;
  }
  return victims;
};

/** Code points `[offset, offset + limit)` of `text`, as obu pages artifacts. */
export const sliceChars = (text: string, offset: number, limit: number) => {
  let total = 0;
  let start = -1;
  let end = -1;
  for (let index = 0; index < text.length;) {
    if (total === offset) start = index;
    if (total === offset + limit) end = index;
    const point = text.codePointAt(index) ?? 0;
    index += point > 0xffff ? 2 : 1;
    total += 1;
  }
  const from = Math.min(offset, total);
  const chunk = text.slice(start === -1 ? text.length : start, end === -1 ? text.length : end);
  return { chunk, offset: from, next: Math.min(from + limit, total), total };
};

const clampLimit = (limit: number, max: number) => Math.min(max, Math.max(1, Math.trunc(limit)));
const clampOffset = (offset: number) => Math.max(0, Math.trunc(offset));

/** The rows of a JSON artifact: an array, an items/data/pages array, or a template's single list. */
export const artifactRows = (value: Json): ReadonlyArray<Json> | undefined => {
  if (Array.isArray(value)) return value;
  if (!isJsonObject(value)) return undefined;
  const data = value.data;
  const candidates = [
    value.items,
    data,
    isJsonObject(data) ? data.items : undefined,
    isJsonObject(data) ? data.pages : undefined,
    value.pages,
  ];
  for (const candidate of candidates) if (Array.isArray(candidate)) return candidate;
  const lists = Object.keys(value)
    .filter((key) => !key.startsWith("__obu_"))
    .map((key) => value[key])
    .filter((child): child is ReadonlyArray<Json> => Array.isArray(child));
  return lists.length === 1 ? lists[0] : undefined;
};

/** The rows from `offset` that fit one page, or why not even the first one does. */
export const pageRows = (
  rows: ReadonlyArray<Json>,
  offset: number,
  limit: number,
): { readonly offset: number; readonly end: number } | string => {
  const from = Math.min(clampOffset(offset), rows.length);
  let end = from;
  let bytes = 0;
  for (const row of rows.slice(from, from + clampLimit(limit, MAX_ITEMS_PER_READ))) {
    bytes += utf8ByteLength(JSON.stringify(row));
    if (bytes > MAX_ITEMS_PAGE_BYTES) {
      if (end === from) return "one item exceeds 200000 bytes; use char paging or a file tool";
      break;
    }
    end += 1;
  }
  return { offset: from, end };
};

/**
 * Large results go to files named `obu-<pid>-<seq>.<ext>` under `<home>/artifacts`, each name
 * claimed exclusively so a reused pid never overwrites an earlier session's file. Reads are
 * confined to that directory and to text files.
 */
export class Artifacts extends Context.Service<
  Artifacts,
  {
    readonly dir: string;
    /** Writes `data` and returns its absolute path; the oldest artifacts rotate out. */
    readonly write: (
      data: string | Uint8Array,
      ext: string,
    ) => Effect.Effect<string, ArtifactError>;
    /** A page of an artifact's characters, with a header naming the next offset. */
    readonly read: (
      path: string,
      offset: number,
      limit: number,
    ) => Effect.Effect<string, ArtifactError>;
    /** The same page as JSON: `{path, offset, next_offset, total_chars, data}`. */
    readonly readJson: (
      path: string,
      offset: number,
      limit: number,
    ) => Effect.Effect<string, ArtifactError>;
    /** A page of a JSON artifact's rows: `{path, offset, next_offset, total_items, items}`. */
    readonly readItems: (
      path: string,
      offset: number,
      limit: number,
    ) => Effect.Effect<string, ArtifactError>;
    /** Keeps `<home>/downloads` within 100 files and 512 MiB. */
    readonly rotateDownloads: Effect.Effect<void>;
  }
>()("@onicode/obu-core/core/Artifacts") {}

const make = Effect.gen(function* () {
  const paths = yield* ObuPaths.ObuPaths;
  const fs = yield* SecureFs.SecureFs;
  const dir = paths.artifacts;
  let sequence = 0;

  const failure = (reason: string) => new ArtifactError({ reason });

  // Untraced helpers run under the span of the public operation that calls them.
  const claimName = Effect.fnUntraced(function* (ext: string) {
    while (true) {
      sequence += 1;
      const path = NodePath.join(
        dir,
        `obu-${process.pid}-${String(sequence).padStart(4, "0")}.${ext}`,
      );
      const claimed = yield* fs.createExclusive(path).pipe(
        Effect.as(true),
        Effect.catchIf(
          (error) => error.code === "EEXIST",
          () => Effect.succeed(false),
        ),
        Effect.mapError((error) => failure(`artifact write: ${error.detail}`)),
      );
      if (claimed) return path;
    }
  });

  const filesIn = Effect.fnUntraced(function* (
    directory: string,
    accept: (name: string) => boolean,
  ) {
    const names = yield* fs.readDir(directory).pipe(Effect.orElseSucceed(() => []));
    const files: Array<FileEntry> = [];
    for (const name of names) {
      if (!accept(name)) continue;
      const path = NodePath.join(directory, name);
      const entry = yield* fs.lstat(path).pipe(Effect.orElseSucceed(() => undefined));
      if (entry?.isFile === true) files.push({ path, mtimeMs: entry.mtimeMs, size: entry.size });
    }
    return files;
  });

  /** Best effort: rotation is hygiene, not correctness. */
  const rotate = Effect.fnUntraced(function* (
    directory: string,
    accept: (name: string) => boolean,
    maxFiles: number,
    maxBytes: number,
  ) {
    const files = yield* filesIn(directory, accept);
    for (const victim of rotationVictims(files, maxFiles, maxBytes)) {
      yield* fs.remove(victim.path).pipe(Effect.ignore);
    }
  });

  const write = Effect.fn("Artifacts.write")(function* (data: string | Uint8Array, ext: string) {
    yield* fs
      .createDirAll(dir)
      .pipe(Effect.mapError((error) => failure(`artifact dir: ${error.detail}`)));
    const path = yield* claimName(ext);
    yield* fs.writeFile(path, data).pipe(
      Effect.tapError(() => fs.remove(path).pipe(Effect.ignore)),
      Effect.mapError((error) => failure(`artifact write: ${error.detail}`)),
    );
    yield* rotate(dir, (name) => name.startsWith("obu-"), MAX_ARTIFACTS, MAX_ARTIFACT_BYTES);
    return path;
  });

  /** The canonical path of a text artifact inside the artifacts directory. */
  const artifactPath = Effect.fnUntraced(function* (path: string) {
    const root = yield* fs
      .realPath(dir)
      .pipe(Effect.mapError((error) => failure(`artifact dir: ${error.detail}`)));
    const canon = yield* fs
      .realPath(path)
      .pipe(Effect.mapError((error) => failure(`artifact not found: ${path} (${error.detail})`)));
    if (canon !== root && !canon.startsWith(root + NodePath.sep)) {
      return yield* failure(
        `artifact read refused: ${path} is outside the artifacts directory (${root}). Use the CLI or any file tool for arbitrary paths`,
      );
    }
    const ext = NodePath.extname(canon).slice(1).toLowerCase();
    if (!TEXT_EXTENSIONS.has(ext)) {
      const entry = yield* fs.stat(canon).pipe(Effect.orElseSucceed(() => undefined));
      return yield* failure(
        `artifact is binary (${ext}, ${entry?.size ?? 0} bytes), not text: ${canon}`,
      );
    }
    return canon;
  });

  const readCapped = Effect.fnUntraced(function* (
    canon: string,
    cap: number,
    tooBig: string,
    grew: string,
  ) {
    const entry = yield* fs
      .stat(canon)
      .pipe(Effect.mapError((error) => failure(`artifact read: ${error.detail}`)));
    if ((entry?.size ?? 0) > cap) return yield* failure(tooBig);
    const bytes = yield* fs
      .readFileNoFollow(canon)
      .pipe(Effect.mapError((error) => failure(`artifact read: ${error.detail}`)));
    if (bytes.length > cap) return yield* failure(grew);
    return new TextDecoder().decode(bytes);
  });

  const chunkOf = Effect.fnUntraced(function* (path: string, offset: number, limit: number) {
    const canon = yield* artifactPath(path);
    const text = yield* readCapped(
      canon,
      MAX_TEXT_READ,
      "artifact exceeds 64 MiB; read it with a file tool instead",
      "artifact grew beyond 64 MiB; read it with a file tool instead",
    );
    return {
      canon,
      ...sliceChars(text, clampOffset(offset), clampLimit(limit, MAX_CHARS_PER_READ)),
    };
  });

  const read = Effect.fn("Artifacts.read")(function* (path: string, offset: number, limit: number) {
    const chunk = yield* chunkOf(path, offset, limit);
    const tail =
      chunk.next >= chunk.total ? "end of artifact" : `read more with offset=${chunk.next}`;
    return `artifact ${chunk.canon}: chars ${chunk.offset}..${chunk.next} of ${chunk.total} (${tail})\n${chunk.chunk}`;
  });

  const readJson = Effect.fn("Artifacts.readJson")(function* (
    path: string,
    offset: number,
    limit: number,
  ) {
    const chunk = yield* chunkOf(path, offset, limit);
    return toJsonText({
      path: chunk.canon,
      offset: chunk.offset,
      next_offset: chunk.next >= chunk.total ? null : chunk.next,
      total_chars: chunk.total,
      data: chunk.chunk,
    });
  });

  const readItems = Effect.fn("Artifacts.readItems")(function* (
    path: string,
    offset: number,
    limit: number,
  ) {
    const canon = yield* artifactPath(path);
    const text = yield* readCapped(
      canon,
      MAX_ITEMS_READ,
      "JSON item reads require <=32 MiB; use char paging or a file tool",
      "artifact grew beyond 32 MiB",
    );
    const value = yield* decodeJsonText(text).pipe(
      Effect.mapError(() => failure("JSON error: the artifact is not valid JSON")),
    );
    const rows = artifactRows(value);
    if (rows === undefined) {
      return yield* failure(
        "items=true requires a JSON array, or an items/data/pages array; use char paging for other shapes",
      );
    }
    const page = pageRows(rows, offset, limit);
    if (typeof page === "string") return yield* failure(page);
    return toJsonText({
      path: canon,
      offset: page.offset,
      next_offset: page.end < rows.length ? page.end : null,
      total_items: rows.length,
      items: rows.slice(page.offset, page.end),
    });
  });

  return Artifacts.of({
    dir,
    write,
    read,
    readJson,
    readItems,
    rotateDownloads: rotate(paths.downloads, () => true, MAX_DOWNLOADS, MAX_DOWNLOAD_BYTES),
  });
});

export const layer = Layer.effect(Artifacts, make);
