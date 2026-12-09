// @effect-diagnostics nodeBuiltinImport:off -- scope directory names hash the scope key synchronously.
import * as NodeCrypto from "node:crypto";

import {
  type MemoryNote,
  type MemoryNoteSummary,
  type MemoryRevision,
  type MemoryRevisionOp,
  MemoryScopeId,
  ScheduledTaskId,
} from "@onicode/contracts";
import { writeFileStringAtomically } from "@onicode/shared/atomicWrite";
import { MEMORY_NAME_PATTERN } from "@onicode/shared/memoryText";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import {
  byNewest,
  fitIndex,
  indexLine,
  isReservedNoteName,
  noteContentBytes,
  parseNote,
  parseRevisionMeta,
  serializeNote,
  serializeRevision,
} from "./MemoryFiles.ts";

export class MemoryStoreError extends Schema.TaggedError<MemoryStoreError>()("MemoryStoreError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const GLOBAL_DIR = "global";
const REPOS_DIR = "repos";
const HISTORY_DIR = ".history";
const INDEX_FILE = "MEMORY.md";
const SCOPE_FILE = "scope.json";
/** Left in a purged note's history directory so a native import never brings the note back. */
const PURGED_MARKER = ".purged";
const CONFIG_FILE = "config.json";

export const GLOBAL_SCOPE = MemoryScopeId.make("global");

export const repoScope = (key: string) => MemoryScopeId.make(`repo:${key}`);

/** The repository grouping key of a `repo:` scope. */
export const repoKeyOf = (scope: MemoryScopeId): string | undefined =>
  scope.startsWith("repo:") ? scope.slice("repo:".length) : undefined;

/** A directory name for a scope: readable, file-safe, and unique by a hash of the key. */
const scopeDirectoryName = (scope: MemoryScopeId): string => {
  const key = repoKeyOf(scope);
  if (key === undefined) return GLOBAL_DIR;
  const slug = key
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(-48)
    .replace(/^-+/, "");
  const hash = NodeCrypto.createHash("sha256").update(key).digest("hex").slice(0, 8);
  return `${slug.length > 0 ? slug : "repo"}-${hash}`;
};

const ScopeFile = Schema.Struct({ key: Schema.String, label: Schema.String });
const decodeScopeFile = Schema.decodeUnknownOption(Schema.fromJsonString(ScopeFile));
const encodeScopeFile = Schema.encodeSync(Schema.fromJsonString(ScopeFile));

const MemoryConfig = Schema.Struct({
  consolidation: Schema.optional(Schema.Record(Schema.String, ScheduledTaskId)),
  /** A `local:` key's last known repository scope, kept while its remote cannot be read. */
  roots: Schema.optional(
    Schema.Record(Schema.String, Schema.Struct({ key: Schema.String, label: Schema.String })),
  ),
});
export type MemoryConfig = typeof MemoryConfig.Type;
const decodeConfig = Schema.decodeUnknownOption(Schema.fromJsonString(MemoryConfig));
const encodeConfig = Schema.encodeSync(Schema.fromJsonString(MemoryConfig));

export interface StoredScope {
  readonly scope: MemoryScopeId;
  readonly label: string;
}

export interface WriteResult {
  /** The revision holding the note's state before this write; absent when the write created it. */
  readonly revisionId?: string;
  readonly created: boolean;
}

interface CachedNote {
  readonly stamp: string;
  readonly note: MemoryNote;
}

interface CachedScope {
  readonly entries: ReadonlyMap<string, CachedNote>;
  readonly notes: ReadonlyArray<MemoryNote>;
}

export class MemoryStore extends Context.Service<
  MemoryStore,
  {
    readonly directory: string;
    readonly scopes: Effect.Effect<ReadonlyArray<StoredScope>, MemoryStoreError>;
    /** Records the scope's label, so Settings can name a repository no project here uses. */
    readonly ensureScope: (scope: StoredScope) => Effect.Effect<void, MemoryStoreError>;
    /**
     * Moves a scope's notes to another key, when a repository gains a remote. A name the target
     * already holds keeps the target's note; the moved one becomes a revision of it. Returns the
     * moved scope's consolidation task when the target has its own, for the caller to delete.
     */
    readonly rekey: (
      from: MemoryScopeId,
      to: StoredScope,
    ) => Effect.Effect<ScheduledTaskId | undefined, MemoryStoreError>;
    readonly notes: (
      scope: MemoryScopeId,
    ) => Effect.Effect<ReadonlyArray<MemoryNote>, MemoryStoreError>;
    readonly deleted: (
      scope: MemoryScopeId,
      /** Already-loaded live notes for `scope`, avoiding a second stat pass in `list`. */
      liveNotes?: ReadonlyArray<MemoryNote>,
    ) => Effect.Effect<ReadonlyArray<MemoryNoteSummary>, MemoryStoreError>;
    /** Every name the scope has held: live, deleted, or purged. */
    readonly knownNames: (
      scope: MemoryScopeId,
    ) => Effect.Effect<ReadonlySet<string>, MemoryStoreError>;
    readonly read: (
      scope: MemoryScopeId,
      name: string,
    ) => Effect.Effect<MemoryNote | undefined, MemoryStoreError>;
    readonly revisions: (
      scope: MemoryScopeId,
      name: string,
    ) => Effect.Effect<ReadonlyArray<MemoryRevision>, MemoryStoreError>;
    readonly readRevision: (
      scope: MemoryScopeId,
      name: string,
      revisionId: string,
    ) => Effect.Effect<MemoryNote | undefined, MemoryStoreError>;
    /** Saves `note`, first keeping the note it replaces as a revision named for `op`. */
    readonly write: (
      scope: MemoryScopeId,
      note: MemoryNote,
      op: MemoryRevisionOp,
    ) => Effect.Effect<WriteResult, MemoryStoreError>;
    /**
     * Saves each note as `write` does, then writes the index once. Notes that failed are named with
     * their error; the effect fails only when the index cannot be written.
     */
    readonly writeMany: (
      scope: MemoryScopeId,
      notes: ReadonlyArray<MemoryNote>,
      op: MemoryRevisionOp,
    ) => Effect.Effect<
      ReadonlyArray<{ readonly name: string; readonly error: MemoryStoreError }>,
      MemoryStoreError
    >;
    /** Removes the live note, keeping its last state as a revision; undefined when there was none. */
    readonly remove: (
      scope: MemoryScopeId,
      name: string,
    ) => Effect.Effect<string | undefined, MemoryStoreError>;
    /** Removes the note and every revision of it, remembering only that the name was purged. */
    readonly purge: (scope: MemoryScopeId, name: string) => Effect.Effect<void, MemoryStoreError>;
    readonly config: Effect.Effect<MemoryConfig, MemoryStoreError>;
    readonly updateConfig: (
      update: (config: MemoryConfig) => MemoryConfig,
    ) => Effect.Effect<MemoryConfig, MemoryStoreError>;
  }
>()("onicode/memory/MemoryStore") {}

/** Only files named like a note are notes; any other Markdown in the folder is left alone. */
const isNoteFile = (entry: string) => {
  const name = entry.slice(0, -".md".length);
  return entry.endsWith(".md") && MEMORY_NAME_PATTERN.test(name) && !isReservedNoteName(name);
};

/** Missing, or a file where a folder belongs (Finder's `.DS_Store`), or the reverse. */
const isAbsent = (error: { readonly reason: { readonly _tag: string } }) =>
  error.reason._tag === "NotFound" || error.reason._tag === "BadResource";

const REVISION_FILE = /^([0-9]{14})-([0-9]{3})\.md$/;

export const make = Effect.fn("MemoryStore.make")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const cache = new Map<MemoryScopeId, CachedScope>();
  const deletedCache = new Map<
    MemoryScopeId,
    { readonly key: string; readonly notes: ReadonlyArray<MemoryNoteSummary> }
  >();
  const labels = new Map<MemoryScopeId, string>();
  // `local:` scopes already moved, or with nothing to move; a change there clears the mark.
  const rekeyed = new Set<MemoryScopeId>();
  const locks = new Map<string, Semaphore.Semaphore>();
  const lockFor = (key: string) => {
    let lock = locks.get(key);
    if (lock === undefined) {
      lock = Semaphore.makeUnsafe(1);
      locks.set(key, lock);
    }
    return lock;
  };
  const fail = (message: string) => (cause: unknown) => new MemoryStoreError({ message, cause });
  const scopeDir = (scope: MemoryScopeId) =>
    repoKeyOf(scope) === undefined
      ? path.join(directory, GLOBAL_DIR)
      : path.join(directory, REPOS_DIR, scopeDirectoryName(scope));
  const noteFile = (scope: MemoryScopeId, name: string) => path.join(scopeDir(scope), `${name}.md`);
  const historyDir = (scope: MemoryScopeId, name: string) =>
    path.join(scopeDir(scope), HISTORY_DIR, name);

  const writeText = (filePath: string, contents: string) =>
    writeFileStringAtomically({ filePath, contents }).pipe(
      Effect.provide(context),
      Effect.mapError(fail(`Could not write ${filePath}.`)),
    );
  const readText = (filePath: string) =>
    fs.readFileString(filePath).pipe(
      Effect.asSome,
      Effect.catchIf(isAbsent, () => Effect.succeed(Option.none<string>())),
      Effect.mapError(fail(`Could not read ${filePath}.`)),
    );
  const listDir = (dir: string) =>
    fs.readDirectory(dir).pipe(
      Effect.catchIf(isAbsent, () => Effect.succeed([] as ReadonlyArray<string>)),
      Effect.mapError(fail(`Could not list ${dir}.`)),
    );
  // An atomic write replaces the file, so its inode changes even within one millisecond.
  const stampOf = (filePath: string) =>
    fs.stat(filePath).pipe(
      Effect.map((info) =>
        info.type === "File"
          ? `${Option.getOrUndefined(info.ino) ?? ""}:${Option.getOrUndefined(info.mtime)?.getTime() ?? 0}:${info.size}`
          : undefined,
      ),
      Effect.catchIf(isAbsent, () => Effect.undefined),
      Effect.mapError(fail(`Could not read ${filePath}.`)),
    );
  const mtimeOf = (dir: string) =>
    fs.stat(dir).pipe(
      Effect.map((info) => Option.getOrUndefined(info.mtime)?.getTime() ?? 0),
      Effect.orElseSucceed(() => -1),
    );

  const configFile = path.join(directory, CONFIG_FILE);
  let cachedConfig:
    | { readonly stamp: string | undefined; readonly value: MemoryConfig }
    | undefined;
  const readConfig = Effect.gen(function* () {
    const stamp = yield* stampOf(configFile);
    if (cachedConfig !== undefined && cachedConfig.stamp === stamp) {
      return cachedConfig.value;
    }
    const contents = yield* readText(configFile);
    const value = Option.getOrElse(
      Option.flatMap(contents, decodeConfig),
      (): MemoryConfig => ({}),
    );
    cachedConfig = { stamp, value };
    return value;
  });
  const updateConfig = Effect.fn("MemoryStore.updateConfig")(function* (
    update: (config: MemoryConfig) => MemoryConfig,
  ) {
    return yield* lockFor(CONFIG_FILE).withPermits(1)(
      Effect.gen(function* () {
        cachedConfig = undefined;
        const next = update(yield* readConfig);
        yield* writeText(configFile, encodeConfig(next));
        cachedConfig = { stamp: yield* stampOf(configFile), value: next };
        return next;
      }),
    );
  });

  const parseNamed = (contents: string, name: string) => {
    const note = parseNote(contents, name, { writer: "user" });
    // A file's own name wins: renaming a file renames its note.
    return note.name === name ? note : { ...note, name };
  };

  /**
   * The scope's notes, re-parsing only files whose stamp changed: a note edited in place on disk
   * leaves its folder's mtime alone, so the folder cannot key the cache.
   */
  const loadNotes = Effect.fn("MemoryStore.loadNotes")(function* (scope: MemoryScopeId) {
    const dir = scopeDir(scope);
    const cached = cache.get(scope);
    const entries = new Map<string, CachedNote>();
    let changed = false;
    for (const entry of yield* listDir(dir)) {
      if (!isNoteFile(entry)) continue;
      const name = entry.slice(0, -".md".length);
      const file = path.join(dir, entry);
      const stamp = yield* stampOf(file);
      if (stamp === undefined) continue;
      const known = cached?.entries.get(name);
      if (known !== undefined && known.stamp === stamp) {
        entries.set(name, known);
        continue;
      }
      const contents = yield* readText(file);
      if (Option.isNone(contents)) continue;
      entries.set(name, { stamp, note: parseNamed(contents.value, name) });
      changed = true;
    }
    if (cached !== undefined && !changed && cached.entries.size === entries.size) {
      return cached.notes;
    }
    const notes = [...entries.values()].map((entry) => entry.note).sort(byNewest);
    cache.set(scope, { entries, notes });
    return notes as ReadonlyArray<MemoryNote>;
  });

  /** Writes the index for `notes`, the scope's notes after a change. */
  const commit = Effect.fn("MemoryStore.commit")(function* (
    scope: MemoryScopeId,
    notes: ReadonlyArray<MemoryNote>,
  ) {
    const body = fitIndex([{ heading: "Notes", lines: notes.map((note) => indexLine(note)) }]);
    yield* writeText(path.join(scopeDir(scope), INDEX_FILE), `# Memory\n\n${body}\n`);
    deletedCache.delete(scope);
    rekeyed.delete(scope);
  });

  const revisionIds = (scope: MemoryScopeId, name: string) =>
    listDir(historyDir(scope, name)).pipe(
      Effect.map((entries) =>
        entries
          .filter((entry) => entry.endsWith(".md"))
          .map((entry) => entry.slice(0, -".md".length))
          .sort(),
      ),
    );

  const snapshot = Effect.fn("MemoryStore.snapshot")(function* (
    scope: MemoryScopeId,
    note: MemoryNote,
    op: MemoryRevisionOp,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const existing = new Set(yield* revisionIds(scope, note.name));
    let sequence = 0;
    let id = `${String(now).padStart(14, "0")}-${String(sequence).padStart(3, "0")}`;
    while (existing.has(id)) {
      sequence += 1;
      id = `${String(now).padStart(14, "0")}-${String(sequence).padStart(3, "0")}`;
    }
    yield* writeText(
      path.join(historyDir(scope, note.name), `${id}.md`),
      serializeRevision(note, op, DateTime.formatIso(DateTime.makeUnsafe(now))),
    );
    return id;
  });

  const readNote = Effect.fn("MemoryStore.read")(function* (scope: MemoryScopeId, name: string) {
    if (isReservedNoteName(name)) return undefined;
    const contents = yield* readText(noteFile(scope, name));
    if (Option.isNone(contents)) return undefined;
    return parseNamed(contents.value, name);
  });

  const readRevision = Effect.fn("MemoryStore.readRevision")(function* (
    scope: MemoryScopeId,
    name: string,
    revisionId: string,
  ) {
    if (!/^[0-9]{14}-[0-9]{3}$/.test(revisionId)) return undefined;
    const contents = yield* readText(path.join(historyDir(scope, name), `${revisionId}.md`));
    if (Option.isNone(contents)) return undefined;
    const note = parseNote(contents.value, name, { writer: "user" });
    return { ...note, name };
  });

  const revisions = Effect.fn("MemoryStore.revisions")(function* (
    scope: MemoryScopeId,
    name: string,
  ) {
    const out: Array<MemoryRevision> = [];
    for (const id of (yield* revisionIds(scope, name)).toReversed()) {
      const contents = yield* readText(path.join(historyDir(scope, name), `${id}.md`));
      if (Option.isNone(contents)) continue;
      const meta = parseRevisionMeta(contents.value);
      if (meta === undefined) continue;
      const note = parseNote(contents.value, name, { writer: "user" });
      out.push({ id, op: meta.op, at: meta.at, title: note.title, description: note.description });
    }
    return out as ReadonlyArray<MemoryRevision>;
  });

  const deleted = Effect.fn("MemoryStore.deleted")(function* (
    scope: MemoryScopeId,
    liveNotes?: ReadonlyArray<MemoryNote>,
  ) {
    const loadedLive = liveNotes ?? (yield* loadNotes(scope));
    const live = new Set(loadedLive.map((note) => note.name));
    const liveKey = [...live].sort().join(",");
    const historyRoot = path.join(scopeDir(scope), HISTORY_DIR);
    // Revisions land only beside a note write, which moves the scope directory's mtime; include liveKey
    // so a concurrent delete between loadNotes and deleted cannot poison the cache under post-delete mtimes.
    const key = `${yield* mtimeOf(scopeDir(scope))}:${yield* mtimeOf(historyRoot)}:${liveKey}`;
    const cached = deletedCache.get(scope);
    if (cached !== undefined && cached.key === key) return cached.notes;
    const out: Array<MemoryNoteSummary> = [];
    for (const name of yield* listDir(historyRoot)) {
      if (live.has(name) || !MEMORY_NAME_PATTERN.test(name)) continue;
      const ids = yield* revisionIds(scope, name);
      const last = ids.at(-1);
      if (last === undefined) continue;
      const note = yield* readRevision(scope, name, last);
      if (note === undefined) continue;
      const { body: _body, ...summary } = note;
      out.push({ ...summary, sizeBytes: noteContentBytes(note), latestRevisionId: last });
    }
    const notes = out.sort(byNewest) as ReadonlyArray<MemoryNoteSummary>;
    deletedCache.set(scope, { key, notes });
    return notes;
  });

  const knownNames = Effect.fn("MemoryStore.knownNames")(function* (scope: MemoryScopeId) {
    const names = new Set((yield* loadNotes(scope)).map((note) => note.name));
    for (const name of yield* listDir(path.join(scopeDir(scope), HISTORY_DIR))) {
      if (MEMORY_NAME_PATTERN.test(name)) names.add(name);
    }
    return names as ReadonlySet<string>;
  });

  /** One note's file and revision, without the index; the caller holds the scope's lock. */
  const writeNote = Effect.fn("MemoryStore.writeNote")(function* (
    scope: MemoryScopeId,
    note: MemoryNote,
    op: MemoryRevisionOp,
  ) {
    if (isReservedNoteName(note.name)) {
      return yield* new MemoryStoreError({ message: `${note.name} is reserved for the index.` });
    }
    const current = yield* readNote(scope, note.name);
    const revisionId = current === undefined ? undefined : yield* snapshot(scope, current, op);
    const serialized = serializeNote(note);
    yield* writeText(noteFile(scope, note.name), serialized);
    return {
      note: parseNamed(serialized, note.name),
      result: {
        ...(revisionId === undefined ? {} : { revisionId }),
        created: current === undefined,
      } satisfies WriteResult,
    };
  });

  const withWritten = (before: ReadonlyArray<MemoryNote>, written: ReadonlyArray<MemoryNote>) => {
    const names = new Set(written.map((note) => note.name));
    return [...before.filter((entry) => !names.has(entry.name)), ...written].sort(byNewest);
  };

  const write = Effect.fn("MemoryStore.write")(function* (
    scope: MemoryScopeId,
    note: MemoryNote,
    op: MemoryRevisionOp,
  ) {
    return yield* lockFor(scope).withPermits(1)(
      Effect.gen(function* () {
        const before = yield* loadNotes(scope);
        const written = yield* writeNote(scope, note, op);
        yield* commit(scope, withWritten(before, [written.note]));
        return written.result;
      }),
    );
  });

  const writeMany = Effect.fn("MemoryStore.writeMany")(function* (
    scope: MemoryScopeId,
    notes: ReadonlyArray<MemoryNote>,
    op: MemoryRevisionOp,
  ) {
    if (notes.length === 0) return [];
    return yield* lockFor(scope).withPermits(1)(
      Effect.gen(function* () {
        const before = yield* loadNotes(scope);
        const written: Array<MemoryNote> = [];
        const failed: Array<{ readonly name: string; readonly error: MemoryStoreError }> = [];
        for (const note of notes) {
          const outcome = yield* Effect.result(writeNote(scope, note, op));
          if (outcome._tag === "Success") written.push(outcome.success.note);
          else failed.push({ name: note.name, error: outcome.failure });
        }
        if (written.length > 0) yield* commit(scope, withWritten(before, written));
        return failed as ReadonlyArray<{
          readonly name: string;
          readonly error: MemoryStoreError;
        }>;
      }),
    );
  });

  const remove = Effect.fn("MemoryStore.remove")(function* (scope: MemoryScopeId, name: string) {
    return yield* lockFor(scope).withPermits(1)(
      Effect.gen(function* () {
        const before = yield* loadNotes(scope);
        const current = yield* readNote(scope, name);
        if (current === undefined) return undefined;
        const revisionId = yield* snapshot(scope, current, "delete");
        yield* fs
          .remove(noteFile(scope, name))
          .pipe(Effect.mapError(fail(`Could not delete the note ${name}.`)));
        yield* commit(
          scope,
          before.filter((entry) => entry.name !== name),
        );
        return revisionId;
      }),
    );
  });

  const purge = Effect.fn("MemoryStore.purge")(function* (scope: MemoryScopeId, name: string) {
    yield* lockFor(scope).withPermits(1)(
      Effect.gen(function* () {
        const before = yield* loadNotes(scope);
        for (const target of [noteFile(scope, name), historyDir(scope, name)]) {
          yield* fs
            .remove(target, { recursive: true, force: true })
            .pipe(Effect.mapError(fail(`Could not delete the note ${name}.`)));
        }
        yield* writeText(path.join(historyDir(scope, name), PURGED_MARKER), "");
        yield* commit(
          scope,
          before.filter((entry) => entry.name !== name),
        );
      }),
    );
  });

  const ensureScope = Effect.fn("MemoryStore.ensureScope")(function* (stored: StoredScope) {
    const key = repoKeyOf(stored.scope);
    if (key === undefined || labels.get(stored.scope) === stored.label) return;
    const file = path.join(scopeDir(stored.scope), SCOPE_FILE);
    const current = Option.flatMap(yield* readText(file), decodeScopeFile);
    // A folder renamed from a `local:` scope still holds that scope's key.
    if (
      Option.isNone(current) ||
      current.value.key !== key ||
      current.value.label !== stored.label
    ) {
      yield* writeText(file, encodeScopeFile({ key, label: stored.label }));
      rekeyed.delete(stored.scope);
    }
    labels.set(stored.scope, stored.label);
  });

  const scopes = Effect.gen(function* () {
    const out: Array<StoredScope> = [{ scope: GLOBAL_SCOPE, label: "" }];
    for (const entry of yield* listDir(path.join(directory, REPOS_DIR))) {
      const file = yield* readText(path.join(directory, REPOS_DIR, entry, SCOPE_FILE));
      const decoded = Option.flatMap(file, decodeScopeFile);
      if (Option.isNone(decoded)) continue;
      const scope = repoScope(decoded.value.key);
      // A directory whose name no longer matches its key was copied by hand; skip it.
      if (scopeDirectoryName(scope) !== entry) continue;
      out.push({ scope, label: decoded.value.label });
    }
    return out as ReadonlyArray<StoredScope>;
  }).pipe(Effect.withSpan("MemoryStore.scopes"));

  const move = (from: string, to: string) =>
    fs.rename(from, to).pipe(Effect.mapError(fail("Could not move the notes.")));
  const taken = (file: string) =>
    fs.exists(file).pipe(Effect.mapError(fail(`Could not read ${file}.`)));

  /** A free name in `dir` for revision `entry`, keeping its time; undefined for a marker there. */
  const freeRevisionName = Effect.fn("MemoryStore.freeRevisionName")(function* (
    dir: string,
    entry: string,
  ) {
    if (!(yield* taken(path.join(dir, entry)))) return entry;
    const match = REVISION_FILE.exec(entry);
    if (match === null) return undefined;
    for (let sequence = Number(match[2]) + 1; sequence < 1000; sequence += 1) {
      const name = `${match[1]}-${String(sequence).padStart(3, "0")}.md`;
      if (!(yield* taken(path.join(dir, name)))) return name;
    }
    return undefined;
  });

  /** Moves every note, revision and file of `from` into the existing scope `to`. */
  const mergeInto = Effect.fn("MemoryStore.mergeInto")(function* (
    from: MemoryScopeId,
    to: MemoryScopeId,
  ) {
    const source = scopeDir(from);
    const target = scopeDir(to);
    // A name the target deleted or purged must not come back live. Live notes move before their
    // histories: a retry after a failure in between would read a moved history as a deletion.
    const known = yield* knownNames(to);
    for (const entry of yield* listDir(source)) {
      if (entry === SCOPE_FILE || entry === INDEX_FILE || entry === HISTORY_DIR) continue;
      const file = path.join(source, entry);
      const name = isNoteFile(entry) ? entry.slice(0, -".md".length) : undefined;
      if (name === undefined || !known.has(name)) {
        if (!(yield* taken(path.join(target, entry)))) {
          yield* move(file, path.join(target, entry));
          continue;
        }
        if (name === undefined) continue;
      }
      const contents = yield* readText(file);
      if (Option.isSome(contents)) yield* snapshot(to, parseNamed(contents.value, name), "import");
      yield* fs.remove(file).pipe(Effect.mapError(fail(`Could not move the note ${name}.`)));
    }
    for (const name of yield* listDir(path.join(source, HISTORY_DIR))) {
      if (!MEMORY_NAME_PATTERN.test(name)) continue;
      const into = historyDir(to, name);
      for (const entry of yield* listDir(historyDir(from, name))) {
        const free = yield* freeRevisionName(into, entry);
        if (free === undefined) continue;
        yield* fs
          .makeDirectory(into, { recursive: true })
          .pipe(Effect.mapError(fail("Could not create the memory directory.")));
        yield* move(path.join(historyDir(from, name), entry), path.join(into, free));
      }
    }
    // Only files the target already had a same-named copy of stay behind; keep the user's own.
    const left = (yield* listDir(source)).filter(
      (entry) => entry !== SCOPE_FILE && entry !== INDEX_FILE && entry !== HISTORY_DIR,
    );
    const leftovers =
      left.length === 0
        ? [source]
        : [SCOPE_FILE, INDEX_FILE, HISTORY_DIR].map((entry) => path.join(source, entry));
    for (const leftover of leftovers) {
      yield* fs
        .remove(leftover, { recursive: true, force: true })
        .pipe(Effect.mapError(fail("Could not remove the moved notes' folder.")));
    }
    yield* commit(to, yield* loadNotes(to));
  });

  const rekey = Effect.fn("MemoryStore.rekey")(function* (from: MemoryScopeId, to: StoredScope) {
    if (rekeyed.has(from)) return undefined;
    const source = scopeDir(from);
    const target = scopeDir(to.scope);
    if (source === target) return undefined;
    const [first, second] = from < to.scope ? [from, to.scope] : [to.scope, from];
    // Two turns, or a turn and Settings, can prepare the same project at once.
    return yield* lockFor(first).withPermits(1)(
      lockFor(second).withPermits(1)(
        Effect.gen(function* () {
          if (rekeyed.has(from)) return undefined;
          if (yield* fs.exists(source).pipe(Effect.orElseSucceed(() => false))) {
            if (yield* fs.exists(target).pipe(Effect.orElseSucceed(() => true))) {
              yield* mergeInto(from, to.scope);
            } else {
              yield* fs
                .makeDirectory(path.dirname(target), { recursive: true })
                .pipe(Effect.mapError(fail("Could not create the memory directory.")));
              yield* move(source, target);
            }
            for (const scope of [from, to.scope]) {
              cache.delete(scope);
              deletedCache.delete(scope);
              labels.delete(scope);
            }
            yield* ensureScope(to);
          }
          // The repository's consolidation task follows its notes, or could no longer write them;
          // when the target has its own, the moved one has nothing left to tidy.
          const fromKey = repoKeyOf(from);
          const toKey = repoKeyOf(to.scope);
          let displaced: ScheduledTaskId | undefined;
          if (
            fromKey !== undefined &&
            toKey !== undefined &&
            (yield* readConfig).consolidation?.[fromKey] !== undefined
          ) {
            yield* updateConfig((config) => {
              const { [fromKey]: task, ...rest } = config.consolidation ?? {};
              if (task === undefined) return config;
              const kept = rest[toKey];
              displaced = kept === undefined || kept === task ? undefined : task;
              return { ...config, consolidation: { ...rest, [toKey]: kept ?? task } };
            });
          }
          rekeyed.add(from);
          return displaced;
        }),
      ),
    );
  });

  return MemoryStore.of({
    directory,
    scopes,
    ensureScope,
    rekey,
    notes: loadNotes,
    deleted,
    knownNames,
    read: readNote,
    revisions,
    readRevision,
    write,
    writeMany,
    remove,
    purge,
    config: readConfig,
    updateConfig,
  });
});

export const layer = Layer.effect(
  MemoryStore,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return yield* make(path.join(config.stateDir, "memory"));
  }),
);
