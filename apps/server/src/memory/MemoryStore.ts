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

interface CachedScope {
  readonly mtime: number;
  readonly notes: ReadonlyArray<MemoryNote>;
}

export class MemoryStore extends Context.Service<
  MemoryStore,
  {
    readonly directory: string;
    readonly scopes: Effect.Effect<ReadonlyArray<StoredScope>, MemoryStoreError>;
    /** Records the scope's label, so Settings can name a repository no project here uses. */
    readonly ensureScope: (scope: StoredScope) => Effect.Effect<void, MemoryStoreError>;
    /** Moves a scope's notes to another key, when a repository gains a remote. */
    readonly rekey: (from: MemoryScopeId, to: StoredScope) => Effect.Effect<void, MemoryStoreError>;
    readonly notes: (
      scope: MemoryScopeId,
    ) => Effect.Effect<ReadonlyArray<MemoryNote>, MemoryStoreError>;
    readonly deleted: (
      scope: MemoryScopeId,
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
const isNoteFile = (entry: string) =>
  entry.endsWith(".md") && MEMORY_NAME_PATTERN.test(entry.slice(0, -".md".length));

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
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(Option.none<string>()),
      ),
      Effect.mapError(fail(`Could not read ${filePath}.`)),
    );
  const listDir = (dir: string) =>
    fs.readDirectory(dir).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed([] as ReadonlyArray<string>),
      ),
      Effect.mapError(fail(`Could not list ${dir}.`)),
    );
  const mtimeOf = (dir: string) =>
    fs.stat(dir).pipe(
      Effect.map((info) => Option.getOrUndefined(info.mtime)?.getTime() ?? 0),
      Effect.orElseSucceed(() => -1),
    );

  const configFile = path.join(directory, CONFIG_FILE);
  const readConfig = readText(configFile).pipe(
    Effect.map((contents) =>
      Option.getOrElse(Option.flatMap(contents, decodeConfig), (): MemoryConfig => ({})),
    ),
  );
  const updateConfig = Effect.fn("MemoryStore.updateConfig")(function* (
    update: (config: MemoryConfig) => MemoryConfig,
  ) {
    return yield* lockFor(CONFIG_FILE).withPermits(1)(
      Effect.gen(function* () {
        const next = update(yield* readConfig);
        yield* writeText(configFile, encodeConfig(next));
        return next;
      }),
    );
  });

  const parseNamed = (contents: string, name: string) => {
    const note = parseNote(contents, name, { writer: "user" });
    // A file's own name wins: renaming a file renames its note.
    return note.name === name ? note : { ...note, name };
  };

  const loadNotes = Effect.fn("MemoryStore.loadNotes")(function* (scope: MemoryScopeId) {
    const dir = scopeDir(scope);
    const mtime = yield* mtimeOf(dir);
    const cached = cache.get(scope);
    if (cached !== undefined && cached.mtime === mtime) return cached.notes;
    const notes: Array<MemoryNote> = [];
    for (const entry of yield* listDir(dir)) {
      if (!isNoteFile(entry)) continue;
      const contents = yield* readText(path.join(dir, entry));
      if (Option.isNone(contents)) continue;
      notes.push(parseNamed(contents.value, entry.slice(0, -".md".length)));
    }
    notes.sort(byNewest);
    cache.set(scope, { mtime, notes });
    return notes as ReadonlyArray<MemoryNote>;
  });

  /** Writes the index for `notes`, the scope's notes after a change, and caches them. */
  const commit = Effect.fn("MemoryStore.commit")(function* (
    scope: MemoryScopeId,
    notes: ReadonlyArray<MemoryNote>,
  ) {
    const body = fitIndex([{ heading: "Notes", lines: notes.map(indexLine) }]);
    yield* writeText(path.join(scopeDir(scope), INDEX_FILE), `# Memory\n\n${body}\n`);
    // The index write moved the directory's mtime: cache the notes under the new one.
    cache.set(scope, { mtime: yield* mtimeOf(scopeDir(scope)), notes });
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

  const deleted = Effect.fn("MemoryStore.deleted")(function* (scope: MemoryScopeId) {
    const live = new Set((yield* loadNotes(scope)).map((note) => note.name));
    const historyRoot = path.join(scopeDir(scope), HISTORY_DIR);
    // Revisions land only beside a note write, which moves the scope directory's mtime.
    const key = `${yield* mtimeOf(scopeDir(scope))}:${yield* mtimeOf(historyRoot)}`;
    const cached = deletedCache.get(scope);
    if (cached !== undefined && cached.key === key) return cached.notes;
    const out: Array<MemoryNoteSummary> = [];
    for (const name of yield* listDir(historyRoot)) {
      if (live.has(name)) continue;
      const ids = yield* revisionIds(scope, name);
      const last = ids.at(-1);
      if (last === undefined) continue;
      const note = yield* readRevision(scope, name, last);
      if (note === undefined) continue;
      const { body: _body, ...summary } = note;
      out.push(summary);
    }
    const notes = out.sort(byNewest) as ReadonlyArray<MemoryNoteSummary>;
    deletedCache.set(scope, { key, notes });
    return notes;
  });

  const knownNames = Effect.fn("MemoryStore.knownNames")(function* (scope: MemoryScopeId) {
    const names = new Set((yield* loadNotes(scope)).map((note) => note.name));
    for (const name of yield* listDir(path.join(scopeDir(scope), HISTORY_DIR))) names.add(name);
    return names as ReadonlySet<string>;
  });

  const write = Effect.fn("MemoryStore.write")(function* (
    scope: MemoryScopeId,
    note: MemoryNote,
    op: MemoryRevisionOp,
  ) {
    return yield* lockFor(scope).withPermits(1)(
      Effect.gen(function* () {
        const before = yield* loadNotes(scope);
        const current = yield* readNote(scope, note.name);
        const revisionId = current === undefined ? undefined : yield* snapshot(scope, current, op);
        const serialized = serializeNote(note);
        yield* writeText(noteFile(scope, note.name), serialized);
        yield* commit(
          scope,
          [
            ...before.filter((entry) => entry.name !== note.name),
            parseNamed(serialized, note.name),
          ].sort(byNewest),
        );
        return {
          ...(revisionId === undefined ? {} : { revisionId }),
          created: current === undefined,
        } satisfies WriteResult;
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
    if (Option.isNone(current) || current.value.label !== stored.label) {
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

  const rekey = Effect.fn("MemoryStore.rekey")(function* (from: MemoryScopeId, to: StoredScope) {
    if (rekeyed.has(from)) return;
    const source = scopeDir(from);
    const target = scopeDir(to.scope);
    if (source === target) return;
    if (
      (yield* fs.exists(source).pipe(Effect.orElseSucceed(() => false))) &&
      !(yield* fs.exists(target).pipe(Effect.orElseSucceed(() => true)))
    ) {
      yield* fs
        .makeDirectory(path.dirname(target), { recursive: true })
        .pipe(Effect.mapError(fail("Could not create the memory directory.")));
      yield* fs.rename(source, target).pipe(Effect.mapError(fail("Could not move the notes.")));
      cache.delete(from);
      deletedCache.delete(from);
      labels.delete(from);
      yield* ensureScope(to);
    }
    // The repository's consolidation task follows its notes, or it could no longer write them.
    const fromKey = repoKeyOf(from);
    const toKey = repoKeyOf(to.scope);
    if (
      fromKey !== undefined &&
      toKey !== undefined &&
      (yield* readConfig).consolidation?.[fromKey] !== undefined
    ) {
      yield* updateConfig((config) => {
        const { [fromKey]: task, ...rest } = config.consolidation ?? {};
        if (task === undefined || rest[toKey] !== undefined) return config;
        return { ...config, consolidation: { ...rest, [toKey]: task } };
      });
    }
    rekeyed.add(from);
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
