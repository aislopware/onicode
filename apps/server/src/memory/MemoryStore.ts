// oxlint-disable effecttsgo/node-builtin-import -- scope directory names hash the scope key synchronously.
import * as NodeCrypto from "node:crypto";

import {
  MEMORY_BODY_MAX_BYTES,
  MEMORY_DESCRIPTION_MAX_LENGTH,
  MEMORY_TITLE_MAX_LENGTH,
  type MemoryNote,
  type MemoryNoteSummary,
  type MemoryRevision,
  type MemoryRevisionOp,
  MemoryScopeId,
  ScheduledTaskId,
} from "@onicode/contracts";
import { leadingFrontmatterLength } from "@onicode/shared/markdownFrontmatter";
import { writeFileStringAtomically } from "@onicode/shared/atomicWrite";
import {
  findSecret,
  MEMORY_NAME_PATTERN,
  singleLine,
  stripInvisible,
} from "@onicode/shared/memoryText";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { parse as parseYaml } from "yaml";

import * as ServerConfig from "../config.ts";
import {
  byNewest,
  type DailyNoteUsage,
  dayCutoffKey,
  fitIndex,
  indexLine,
  isReservedNoteName,
  memoryIndexStats,
  noteContentBytes,
  parseNote,
  parseRevisionMeta,
  priorDayUsageCounts,
  recordDailyUsage,
  serializeNote,
  serializeRevision,
  utcDayKey,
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
/** Left when a synced soft-delete tombstone arrives for a note with no local revisions. */
const TOMBSTONE_MARKER = ".tombstone";
const CONFIG_FILE = "config.json";
/** Local, unsynced, day-bucketed note read counts for turn-index ranking. */
const USAGE_FILE = "usage.json";
/** Local gate marker directory checked by nightly consolidation `gateScript`. */
const TIDY_GATES_DIR = ".tidy-gates";

const TIDY_SUGGESTION_MIN_NOTES = 25;

const UTF8_ENCODER = new TextEncoder();

export const parseTimestampMs = (value: string | undefined): number | undefined => {
  if (value === undefined) return undefined;
  const parsed = DateTime.make(value);
  return Option.isSome(parsed) ? DateTime.toEpochMillis(parsed.value) : undefined;
};

export const maxIso = (left: string | undefined, right: string | undefined): string | undefined =>
  left === undefined ? right : right === undefined ? left : left >= right ? left : right;

export const latestNoteTimestamp = (
  notes: ReadonlyArray<Pick<MemoryNote, "updatedAt" | "createdAt">>,
  fallback?: string,
): string | undefined => {
  let latest = fallback;
  for (const note of notes) {
    latest = maxIso(latest, note.updatedAt ?? note.createdAt);
  }
  return latest;
};

/** True when a repo scope meets the size/compaction threshold and notes changed since last run. */
export const shouldRunNightlyConsolidation = (input: {
  readonly noteCount: number;
  readonly indexCompacted: boolean;
  readonly latestNoteAt: string | undefined;
  readonly lastConsolidationAt: string | undefined;
}): boolean => {
  if (input.noteCount < TIDY_SUGGESTION_MIN_NOTES && !input.indexCompacted) return false;
  if (input.latestNoteAt === undefined) return false;
  if (input.lastConsolidationAt === undefined) return true;
  const latestMs = parseTimestampMs(input.latestNoteAt);
  const lastRunMs = parseTimestampMs(input.lastConsolidationAt);
  if (latestMs !== undefined && lastRunMs !== undefined) return latestMs > lastRunMs;
  return input.latestNoteAt > input.lastConsolidationAt;
};

type ScreenedInboundNote =
  | {
      readonly ok: true;
      readonly title: string;
      readonly description: string;
      readonly body: string;
    }
  | { readonly ok: false; readonly reason: string };

/**
 * Screens inbound synced peer notes before writing to disk, matching the publish-path rules:
 * strips invisible/bidi characters, enforces title/description/body size limits, and rejects secrets.
 */
function screenInboundSyncedNote(
  note: Pick<SyncedMemoryNote, "title" | "description" | "body">,
): ScreenedInboundNote {
  const title = singleLine(stripInvisible(note.title));
  const description = singleLine(stripInvisible(note.description));
  const body = stripInvisible(note.body).trim();
  if (title.length === 0) return { ok: false, reason: "empty_title" };
  if (description.length === 0) return { ok: false, reason: "empty_description" };
  if (title.length > MEMORY_TITLE_MAX_LENGTH) return { ok: false, reason: "title_too_long" };
  if (description.length > MEMORY_DESCRIPTION_MAX_LENGTH) {
    return { ok: false, reason: "description_too_long" };
  }
  if (UTF8_ENCODER.encode(body).byteLength > MEMORY_BODY_MAX_BYTES) {
    return { ok: false, reason: "body_too_large" };
  }
  if (findSecret(`${title}\n${description}\n${body}`) !== undefined) {
    return { ok: false, reason: "secret_detected" };
  }
  return { ok: true, title, description, body };
}

export const GLOBAL_SCOPE = MemoryScopeId.make("global");

export const repoScope = (key: string) => MemoryScopeId.make(`repo:${key}`);

/** The repository grouping key of a `repo:` scope. */
export const repoKeyOf = (scope: MemoryScopeId): string | undefined =>
  scope.startsWith("repo:") ? scope.slice("repo:".length) : undefined;

/** Only `global` and bound `repo:<key>` scopes sync; `repo:local:*` stays machine-local. */
export const isSyncableMemoryScope = (scope: MemoryScopeId): boolean =>
  scope === GLOBAL_SCOPE || (scope.startsWith("repo:") && !scope.startsWith("repo:local:"));

export interface MemoryNoteOrigin {
  readonly originEnvironmentId?: string;
  readonly originMemberId?: string;
}

export type SyncedMemoryNote = MemoryNote & MemoryNoteOrigin;

export type SyncedMemoryBatchEntry =
  | {
      readonly scope: MemoryScopeId;
      readonly scopeLabel?: string;
      readonly name: string;
      readonly deleted: 0;
      readonly note: SyncedMemoryNote;
      /** LWW loser preserved as an `op: "update"` revision (safe for older mobile builds). */
      readonly loserNote?: SyncedMemoryNote;
      /**
       * When set, overwrite the live file on disk ONLY if the current on-disk note still matches
       * this snapshot (checked under the scope lock). Otherwise, archive `loserNote` (or this
       * snapshot) in revision history without clobbering a newer projected winner.
       */
      readonly onlyOverwriteIfCurrentMatches?: SyncedMemoryNote;
      /**
       * When true, never touch the live file on disk — only archive `loserNote` as a revision
       * snapshot (used when a backfill clash entry became tombstoned/superseded concurrently).
       */
      readonly archiveLoserOnly?: boolean;
    }
  | {
      readonly scope: MemoryScopeId;
      readonly scopeLabel?: string;
      readonly name: string;
      readonly deleted: 1 | 2;
      readonly loserNote?: SyncedMemoryNote;
    };

export interface ApplySyncedMemoryBatchResult {
  readonly applied: number;
  readonly deleted: number;
  readonly purged: number;
  readonly skipped: number;
}

export interface ExportedSyncableMemoryNote {
  readonly scope: MemoryScopeId;
  readonly scopeLabel: string;
  readonly note: SyncedMemoryNote;
}

function serializeNoteWithOrigin(note: SyncedMemoryNote): string {
  const base = serializeNote(note);
  const extraLines: Array<string> = [];
  if (note.originEnvironmentId !== undefined && note.originEnvironmentId.trim().length > 0) {
    extraLines.push(`origin_environment: ${JSON.stringify(note.originEnvironmentId.trim())}`);
  }
  if (note.originMemberId !== undefined && note.originMemberId.trim().length > 0) {
    extraLines.push(`origin_member: ${JSON.stringify(note.originMemberId.trim())}`);
  }
  if (extraLines.length === 0) return base;
  return `---\n${extraLines.join("\n")}\n${base.slice(4)}`;
}

function parseOriginMetadata(contents: string): MemoryNoteOrigin {
  const end = leadingFrontmatterLength(contents);
  if (end === 0) return {};
  const header = contents.slice(0, end).replace(/^\uFEFF?---[ \t]*\r?\n?/, "");
  const yaml = header.replace(/\r?\n?(?:---|\.\.\.)[ \t]*$/, "");
  try {
    const parsed = parseYaml(yaml);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const fields = parsed as Record<string, unknown>;
    const envId =
      typeof fields.origin_environment === "string" && fields.origin_environment.trim().length > 0
        ? fields.origin_environment.trim()
        : undefined;
    const memberId =
      typeof fields.origin_member === "string" && fields.origin_member.trim().length > 0
        ? fields.origin_member.trim()
        : undefined;
    return {
      ...(envId !== undefined ? { originEnvironmentId: envId } : {}),
      ...(memberId !== undefined ? { originMemberId: memberId } : {}),
    };
  } catch {
    return {};
  }
}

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

const MemoryTidyState = Schema.Struct({
  lastRunAt: Schema.optional(Schema.String),
  dismissedAt: Schema.optional(Schema.String),
  lastShownAt: Schema.optional(Schema.String),
  lastNoteChangeAt: Schema.optional(Schema.String),
});
export type MemoryTidyState = typeof MemoryTidyState.Type;

const MemoryConfig = Schema.Struct({
  consolidation: Schema.optional(Schema.Record(Schema.String, ScheduledTaskId)),
  /** A `local:` key's last known repository scope, kept while its remote cannot be read. */
  roots: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        key: Schema.String,
        label: Schema.String,
        reason: Schema.optional(Schema.Literals(["bound", "standalone"])),
      }),
    ),
  ),
  /** Per-repository tidy nudge and consolidation run timestamps (local, unsynced). */
  tidy: Schema.optional(Schema.Record(Schema.String, MemoryTidyState)),
});
export type MemoryConfig = typeof MemoryConfig.Type;
const decodeConfig = Schema.decodeUnknownOption(Schema.fromJsonString(MemoryConfig));
const encodeConfig = Schema.encodeSync(Schema.fromJsonString(MemoryConfig));

const MemoryUsageFile = Schema.Struct({
  scopes: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Number)),
    ),
  ),
});
type MemoryUsageFile = typeof MemoryUsageFile.Type;
const decodeUsageFile = Schema.decodeUnknownOption(Schema.fromJsonString(MemoryUsageFile));
const encodeUsageFile = Schema.encodeSync(Schema.fromJsonString(MemoryUsageFile));

export interface StoredScope {
  readonly scope: MemoryScopeId;
  readonly label: string;
}

export interface WriteResult {
  /** The revision holding the note's state before this write; absent when the write created it. */
  readonly revisionId?: string;
  readonly created: boolean;
}

export type MemoryStoreMutationEvent =
  | {
      readonly kind: "write";
      readonly scope: MemoryScopeId;
      readonly scopeLabel?: string;
      readonly name: string;
      readonly note: SyncedMemoryNote;
    }
  | {
      readonly kind: "delete";
      readonly scope: MemoryScopeId;
      readonly name: string;
      readonly purge: boolean;
    };

export interface MemoryStoreRekeyEvent {
  readonly from: MemoryScopeId;
  readonly to: MemoryScopeId;
  readonly label?: string;
  readonly movedTaskId?: ScheduledTaskId;
}

export interface SyncConsolidationGateOptions {
  readonly label?: string;
  readonly notes?: ReadonlyArray<MemoryNote>;
  readonly globalNotes?: ReadonlyArray<MemoryNote>;
  readonly config?: MemoryConfig;
  readonly taskLastRunAt?: string | null;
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
      note: SyncedMemoryNote,
      op: MemoryRevisionOp,
    ) => Effect.Effect<WriteResult, MemoryStoreError>;
    /**
     * Saves each note as `write` does, then writes the index once. Notes that failed are named with
     * their error; the effect fails only when the index cannot be written.
     */
    readonly writeMany: (
      scope: MemoryScopeId,
      notes: ReadonlyArray<SyncedMemoryNote>,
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
    /** Applies synced notes, tombstones, hard purges, and LWW losers directly into store + caches. */
    readonly applySyncedBatch: (
      entries: ReadonlyArray<SyncedMemoryBatchEntry>,
    ) => Effect.Effect<ApplySyncedMemoryBatchResult, MemoryStoreError>;
    /** Registers known synced tombstones so native import never resurrects synced-deleted notes. */
    readonly recordSyncedTombstones: (
      scope: MemoryScopeId,
      names: ReadonlyArray<string>,
    ) => Effect.Effect<void>;
    /** Exports syncable `global` and `repo:<key>` notes (excluding `repo:local:*` and `config.json`). */
    readonly exportSyncableNotes: () => Effect.Effect<
      ReadonlyArray<ExportedSyncableMemoryNote>,
      MemoryStoreError
    >;
    readonly config: Effect.Effect<MemoryConfig, MemoryStoreError>;
    readonly updateConfig: (
      update: (config: MemoryConfig) => MemoryConfig,
    ) => Effect.Effect<MemoryConfig, MemoryStoreError>;
    /** Day-bucketed local read counts for `scope` (never creates directories or syncs). */
    readonly usage: (scope: MemoryScopeId) => Effect.Effect<DailyNoteUsage, MemoryStoreError>;
    /** Increments today's local read bucket for `names` in `scope`. */
    readonly recordUsage: (
      scope: MemoryScopeId,
      names: ReadonlyArray<string>,
      today: string,
    ) => Effect.Effect<void, MemoryStoreError>;
    /** Path of the local gate marker file used by nightly consolidation for `scope`. */
    readonly consolidationGateFile: (scope: MemoryScopeId) => string;
    /** Recomputes and writes/removes the local nightly consolidation `.ready` gate for `scope`. */
    readonly syncConsolidationGate: (
      scope: MemoryScopeId,
      options?: SyncConsolidationGateOptions,
    ) => Effect.Effect<void>;
    readonly registerMutationListener?: (
      listener: ((event: MemoryStoreMutationEvent) => Effect.Effect<void>) | null,
    ) => Effect.Effect<void>;
    readonly registerRekeyListener?: (
      listener: ((event: MemoryStoreRekeyEvent) => Effect.Effect<void>) | null,
    ) => Effect.Effect<void>;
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
  const syncedTombstones = new Map<MemoryScopeId, Set<string>>();
  // Split labels into desired (in memory) vs persisted (written to `scope.json`) so reads stay lazy.
  const desiredLabels = new Map<MemoryScopeId, string>();
  const persistedLabels = new Map<MemoryScopeId, string>();
  const mutationListenerRef = yield* Ref.make<
    ((event: MemoryStoreMutationEvent) => Effect.Effect<void>) | null
  >(null);
  const notifyMutation = (event: MemoryStoreMutationEvent) =>
    Ref.get(mutationListenerRef).pipe(
      Effect.flatMap((listener) =>
        listener === null ? Effect.void : listener(event).pipe(Effect.ignore),
      ),
    );
  const rekeyListenerRef = yield* Ref.make<
    ((event: MemoryStoreRekeyEvent) => Effect.Effect<void>) | null
  >(null);
  const notifyRekey = (event: MemoryStoreRekeyEvent) =>
    Ref.get(rekeyListenerRef).pipe(
      Effect.flatMap((listener) =>
        listener === null ? Effect.void : listener(event).pipe(Effect.ignore),
      ),
    );
  // `(from, to)` scope pairs already moved, or with nothing to move; a change to `from` clears its entries.
  const rekeyed = new Map<MemoryScopeId, Set<MemoryScopeId>>();
  const isRekeyed = (from: MemoryScopeId, to: MemoryScopeId): boolean =>
    rekeyed.get(from)?.has(to) === true;
  const markRekeyed = (from: MemoryScopeId, to: MemoryScopeId): void => {
    let targets = rekeyed.get(from);
    if (targets === undefined) {
      targets = new Set<MemoryScopeId>();
      rekeyed.set(from, targets);
    }
    targets.add(to);
  };
  const clearRekeyed = (scope: MemoryScopeId): void => {
    rekeyed.delete(scope);
  };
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
  const consolidationGateFile = (scope: MemoryScopeId) =>
    path.join(directory, TIDY_GATES_DIR, `${scopeDirectoryName(scope)}.ready`);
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
        const prev = yield* readConfig;
        const next = update(prev);
        yield* writeText(configFile, encodeConfig(next));
        cachedConfig = { stamp: yield* stampOf(configFile), value: next };
        for (const [key, value] of Object.entries(next.consolidation ?? {})) {
          if (prev.consolidation?.[key] !== value) clearRekeyed(repoScope(key));
        }
        for (const [key, value] of Object.entries(next.tidy ?? {})) {
          if (prev.tidy?.[key] !== value) clearRekeyed(repoScope(key));
        }
        return next;
      }),
    );
  });

  const usageFile = path.join(directory, USAGE_FILE);
  let cachedUsage:
    | { readonly stamp: string | undefined; readonly value: MemoryUsageFile }
    | undefined;
  const readUsageFile = Effect.gen(function* () {
    const stamp = yield* stampOf(usageFile);
    if (cachedUsage !== undefined && cachedUsage.stamp === stamp) {
      return cachedUsage.value;
    }
    const contents = yield* readText(usageFile);
    const value = Option.getOrElse(
      Option.flatMap(contents, decodeUsageFile),
      (): MemoryUsageFile => ({}),
    );
    cachedUsage = { stamp, value };
    return value;
  });
  const usage = Effect.fn("MemoryStore.usage")(function* (scope: MemoryScopeId) {
    const file = yield* readUsageFile;
    return (file.scopes?.[scope] ?? {}) as DailyNoteUsage;
  });
  const recordUsage = Effect.fn("MemoryStore.recordUsage")(function* (
    scope: MemoryScopeId,
    names: ReadonlyArray<string>,
    today: string,
  ) {
    if (names.length === 0) return;
    yield* lockFor(USAGE_FILE).withPermits(1)(
      Effect.gen(function* () {
        cachedUsage = undefined;
        const current = yield* readUsageFile;
        const currentScope = (current.scopes?.[scope] ?? {}) as DailyNoteUsage;
        const updatedScope = recordDailyUsage(currentScope, names, today);
        const next: MemoryUsageFile = {
          scopes: { ...current.scopes, [scope]: updatedScope },
        };
        yield* writeText(usageFile, encodeUsageFile(next));
        cachedUsage = { stamp: yield* stampOf(usageFile), value: next };
        clearRekeyed(scope);
      }),
    );
  });

  /** Persists `scope.json` before the first write in a repo scope so `scopes` discovers it on disk. */
  const persistScopeFile = Effect.fn("MemoryStore.persistScopeFile")(function* (
    scope: MemoryScopeId,
    labelOverride?: string,
  ) {
    const key = repoKeyOf(scope);
    if (key === undefined) return;
    if (labelOverride !== undefined) desiredLabels.set(scope, labelOverride);
    const label = desiredLabels.get(scope) ?? key;
    if (persistedLabels.get(scope) === label) return;
    const file = path.join(scopeDir(scope), SCOPE_FILE);
    const current = Option.flatMap(yield* readText(file), decodeScopeFile);
    // A folder renamed from a `local:` scope still holds that scope's key.
    if (Option.isNone(current) || current.value.key !== key || current.value.label !== label) {
      yield* writeText(file, encodeScopeFile({ key, label }));
      clearRekeyed(scope);
    }
    desiredLabels.set(scope, label);
    persistedLabels.set(scope, label);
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
    clearRekeyed(scope);
  });

  const syncConsolidationGate = Effect.fnUntraced(function* (
    scope: MemoryScopeId,
    options?: SyncConsolidationGateOptions,
  ) {
    const key = repoKeyOf(scope);
    if (key === undefined) return;
    yield* lockFor(`gate:${scope}`).withPermits(1)(
      Effect.gen(function* () {
        const config =
          options?.config ??
          (yield* readConfig.pipe(Effect.orElseSucceed((): MemoryConfig => ({}))));
        if (config.consolidation?.[key] === undefined) return;
        const gateFile = consolidationGateFile(scope);
        const notes =
          options?.notes ?? (yield* loadNotes(scope).pipe(Effect.orElseSucceed(() => [])));
        const globalNotes =
          options?.globalNotes ??
          (yield* loadNotes(GLOBAL_SCOPE).pipe(Effect.orElseSucceed(() => [])));
        const today = utcDayKey(yield* Clock.currentTimeMillis);
        const [repoUsageRaw, globalUsageRaw] = yield* Effect.all([
          usage(scope).pipe(Effect.orElseSucceed(() => ({}))),
          usage(GLOBAL_SCOPE).pipe(Effect.orElseSucceed(() => ({}))),
        ]);
        const index = memoryIndexStats(
          `This repository (${singleLine(options?.label ?? desiredLabels.get(scope) ?? persistedLabels.get(scope) ?? key)})`,
          notes,
          globalNotes,
          {
            repoUsage: priorDayUsageCounts(repoUsageRaw, today),
            globalUsage: priorDayUsageCounts(globalUsageRaw, today),
          },
        );
        const tidyState = config.tidy?.[key];
        const lastConsolidationAt = maxIso(
          tidyState?.lastRunAt,
          options?.taskLastRunAt ?? undefined,
        );
        const latestNoteAt = latestNoteTimestamp(notes, tidyState?.lastNoteChangeAt);
        const shouldRun = shouldRunNightlyConsolidation({
          noteCount: notes.length,
          indexCompacted: index.compacted,
          latestNoteAt,
          lastConsolidationAt,
        });
        if (shouldRun) {
          yield* fs
            .makeDirectory(path.dirname(gateFile), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(gateFile, "1\n")), Effect.ignore);
        } else {
          yield* fs.remove(gateFile, { force: true }).pipe(Effect.ignore);
        }
      }),
    );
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
    const tombstones = syncedTombstones.get(scope);
    if (tombstones !== undefined) {
      for (const name of tombstones) names.add(name);
    }
    return names as ReadonlySet<string>;
  });

  /** One note's file and revision, without the index; the caller holds the scope's lock. */
  const writeNote = Effect.fn("MemoryStore.writeNote")(function* (
    scope: MemoryScopeId,
    note: SyncedMemoryNote,
    op: MemoryRevisionOp,
  ) {
    if (isReservedNoteName(note.name)) {
      return yield* new MemoryStoreError({ message: `${note.name} is reserved for the index.` });
    }
    yield* persistScopeFile(scope);
    const current = yield* readNote(scope, note.name);
    const revisionId = current === undefined ? undefined : yield* snapshot(scope, current, op);
    const serialized = serializeNoteWithOrigin(note);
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
    note: SyncedMemoryNote,
    op: MemoryRevisionOp,
  ) {
    return yield* lockFor(scope).withPermits(1)(
      Effect.gen(function* () {
        const before = yield* loadNotes(scope);
        const written = yield* writeNote(scope, note, op);
        yield* commit(scope, withWritten(before, [written.note]));
        const scopeLabel = desiredLabels.get(scope) ?? persistedLabels.get(scope);
        yield* notifyMutation({
          kind: "write",
          scope,
          ...(scopeLabel !== undefined ? { scopeLabel } : {}),
          name: written.note.name,
          note: { ...written.note },
        });
        return written.result;
      }),
    );
  });

  const writeMany = Effect.fn("MemoryStore.writeMany")(function* (
    scope: MemoryScopeId,
    notes: ReadonlyArray<SyncedMemoryNote>,
    op: MemoryRevisionOp,
  ) {
    if (notes.length === 0) return [];
    return yield* lockFor(scope).withPermits(1)(
      Effect.gen(function* () {
        yield* persistScopeFile(scope);
        const before = yield* loadNotes(scope);
        const written: Array<MemoryNote> = [];
        const failed: Array<{ readonly name: string; readonly error: MemoryStoreError }> = [];
        for (const note of notes) {
          const outcome = yield* Effect.result(writeNote(scope, note, op));
          if (outcome._tag === "Success") written.push(outcome.success.note);
          else failed.push({ name: note.name, error: outcome.failure });
        }
        if (written.length > 0) {
          yield* commit(scope, withWritten(before, written));
          const scopeLabel = desiredLabels.get(scope) ?? persistedLabels.get(scope);
          for (const note of written) {
            yield* notifyMutation({
              kind: "write",
              scope,
              ...(scopeLabel !== undefined ? { scopeLabel } : {}),
              name: note.name,
              note: { ...note },
            });
          }
        }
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
        yield* notifyMutation({ kind: "delete", scope, name, purge: false });
        return revisionId;
      }),
    );
  });

  const purge = Effect.fn("MemoryStore.purge")(function* (scope: MemoryScopeId, name: string) {
    yield* lockFor(scope).withPermits(1)(
      Effect.gen(function* () {
        yield* persistScopeFile(scope);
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
        yield* notifyMutation({ kind: "delete", scope, name, purge: true });
      }),
    );
  });

  /** Registers the scope's desired label in memory without touching disk until the first write. */
  const ensureScope = Effect.fn("MemoryStore.ensureScope")((stored: StoredScope) =>
    Effect.sync(() => {
      const key = repoKeyOf(stored.scope);
      if (key === undefined) return;
      desiredLabels.set(stored.scope, stored.label);
    }),
  );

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
        if (entry === PURGED_MARKER || entry === TOMBSTONE_MARKER) continue;
        const sourceEntry = path.join(historyDir(from, name), entry);
        const free = yield* freeRevisionName(into, entry);
        if (free === undefined) {
          if (REVISION_FILE.test(entry)) {
            const contents = yield* readText(sourceEntry);
            if (Option.isSome(contents)) {
              const meta = parseRevisionMeta(contents.value);
              yield* snapshot(to, parseNamed(contents.value, name), meta?.op ?? "import");
            }
          }
          continue;
        }
        yield* fs
          .makeDirectory(into, { recursive: true })
          .pipe(Effect.mapError(fail("Could not create the memory directory.")));
        yield* move(sourceEntry, path.join(into, free));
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
    if (isRekeyed(from, to.scope)) return undefined;
    const source = scopeDir(from);
    const target = scopeDir(to.scope);
    if (source === target) return undefined;
    const [first, second] = from < to.scope ? [from, to.scope] : [to.scope, from];
    // Two turns, or a turn and Settings, can prepare the same project at once.
    const outcome = yield* lockFor(first).withPermits(1)(
      lockFor(second).withPermits(1)(
        Effect.gen(function* () {
          if (isRekeyed(from, to.scope)) {
            return {
              moved: false as const,
              displaced: undefined,
              movedTaskId: undefined,
            };
          }
          const fromKey = repoKeyOf(from);
          const toKey = repoKeyOf(to.scope);
          let moved = false;
          if (yield* fs.exists(source).pipe(Effect.orElseSucceed(() => false))) {
            moved = true;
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
              desiredLabels.delete(scope);
              persistedLabels.delete(scope);
            }
            yield* persistScopeFile(to.scope, to.label);
          } else if (
            toKey !== undefined &&
            (yield* fs.exists(target).pipe(Effect.orElseSucceed(() => false)))
          ) {
            // Repair scope.json if a prior rekey renamed the directory and crashed before writing it.
            const currentScope = Option.flatMap(
              yield* readText(path.join(target, SCOPE_FILE)),
              decodeScopeFile,
            );
            if (
              Option.isNone(currentScope) ||
              currentScope.value.key !== toKey ||
              currentScope.value.label !== to.label
            ) {
              if (Option.isNone(currentScope) || currentScope.value.key !== toKey) {
                moved = true;
                cache.delete(to.scope);
                deletedCache.delete(to.scope);
              }
              desiredLabels.delete(to.scope);
              persistedLabels.delete(to.scope);
              yield* persistScopeFile(to.scope, to.label);
            }
          }
          // The repository's consolidation task follows its notes, or could no longer write them;
          // when the target has its own, the moved one has nothing left to tidy.
          let displaced: ScheduledTaskId | undefined;
          let movedTaskId: ScheduledTaskId | undefined;
          const currentConfig = yield* readConfig;
          if (
            fromKey !== undefined &&
            toKey !== undefined &&
            (currentConfig.consolidation?.[fromKey] !== undefined ||
              currentConfig.tidy?.[fromKey] !== undefined)
          ) {
            moved = true;
            yield* updateConfig((config) => {
              let next = config;
              const { [fromKey]: task, ...rest } = next.consolidation ?? {};
              if (task !== undefined) {
                const kept = rest[toKey];
                displaced = kept === undefined || kept === task ? undefined : task;
                movedTaskId = kept === undefined || kept === task ? task : undefined;
                next = { ...next, consolidation: { ...rest, [toKey]: kept ?? task } };
              }
              const { [fromKey]: movedTidy, ...restTidy } = next.tidy ?? {};
              if (movedTidy !== undefined) {
                const existing = restTidy[toKey];
                const lastRunAt = maxIso(existing?.lastRunAt, movedTidy.lastRunAt);
                const dismissedAt = maxIso(existing?.dismissedAt, movedTidy.dismissedAt);
                const lastShownAt = maxIso(existing?.lastShownAt, movedTidy.lastShownAt);
                const lastNoteChangeAt = maxIso(
                  existing?.lastNoteChangeAt,
                  movedTidy.lastNoteChangeAt,
                );
                next = {
                  ...next,
                  tidy: {
                    ...restTidy,
                    [toKey]: {
                      ...(lastRunAt === undefined ? {} : { lastRunAt }),
                      ...(dismissedAt === undefined ? {} : { dismissedAt }),
                      ...(lastShownAt === undefined ? {} : { lastShownAt }),
                      ...(lastNoteChangeAt === undefined ? {} : { lastNoteChangeAt }),
                    },
                  },
                };
              }
              return next;
            });
          }
          // Move local day-bucketed usage counts alongside the rekeyed scope, pruning expired days.
          const currentUsage = yield* readUsageFile;
          if (currentUsage.scopes?.[from] !== undefined) {
            moved = true;
            yield* lockFor(USAGE_FILE).withPermits(1)(
              Effect.gen(function* () {
                cachedUsage = undefined;
                const fresh = yield* readUsageFile;
                const { [from]: movedUsage, ...restScopes } = fresh.scopes ?? {};
                if (movedUsage === undefined) return;
                const today = utcDayKey(yield* Clock.currentTimeMillis);
                const cutoff = dayCutoffKey(today);
                const merged: Record<string, Record<string, number>> = {};
                const mergeBuckets = (bucketsByNote: DailyNoteUsage) => {
                  for (const [name, buckets] of Object.entries(bucketsByNote)) {
                    for (const [day, count] of Object.entries(buckets)) {
                      if (count <= 0 || (cutoff.length > 0 && day < cutoff)) continue;
                      const targetBuckets = merged[name] ?? {};
                      targetBuckets[day] = (targetBuckets[day] ?? 0) + count;
                      merged[name] = targetBuckets;
                    }
                  }
                };
                mergeBuckets((restScopes[to.scope] ?? {}) as DailyNoteUsage);
                mergeBuckets(movedUsage as DailyNoteUsage);
                const nextScopes: Record<string, DailyNoteUsage> = {
                  ...restScopes,
                };
                if (Object.keys(merged).length > 0) {
                  nextScopes[to.scope] = merged;
                } else {
                  delete nextScopes[to.scope];
                }
                const nextUsage: MemoryUsageFile = { scopes: nextScopes };
                yield* writeText(usageFile, encodeUsageFile(nextUsage));
                cachedUsage = { stamp: yield* stampOf(usageFile), value: nextUsage };
              }),
            );
          }
          yield* fs
            .remove(consolidationGateFile(from), { force: true })
            .pipe(Effect.orElseSucceed(() => undefined));
          markRekeyed(from, to.scope);
          return { moved, displaced, movedTaskId };
        }),
      ),
    );
    if (outcome.moved) {
      yield* syncConsolidationGate(to.scope, { label: to.label });
      yield* notifyRekey({
        from,
        to: to.scope,
        label: to.label,
        ...(outcome.movedTaskId === undefined ? {} : { movedTaskId: outcome.movedTaskId }),
      });
    }
    return outcome.displaced;
  });

  const recordSyncedTombstones = Effect.fn("MemoryStore.recordSyncedTombstones")(
    (scope: MemoryScopeId, names: ReadonlyArray<string>) =>
      Effect.sync(() => {
        if (names.length === 0) return;
        let set = syncedTombstones.get(scope);
        if (set === undefined) {
          set = new Set<string>();
          syncedTombstones.set(scope, set);
        }
        for (const name of names) {
          if (MEMORY_NAME_PATTERN.test(name)) set.add(name);
        }
      }),
  );

  const applySyncedBatch = Effect.fn("MemoryStore.applySyncedBatch")(function* (
    entries: ReadonlyArray<SyncedMemoryBatchEntry>,
  ) {
    let applied = 0;
    let deletedCount = 0;
    let purgedCount = 0;
    let skipped = 0;

    const byScope = new Map<MemoryScopeId, Array<SyncedMemoryBatchEntry>>();
    for (const entry of entries) {
      if (
        !isSyncableMemoryScope(entry.scope) ||
        !MEMORY_NAME_PATTERN.test(entry.name) ||
        isReservedNoteName(entry.name)
      ) {
        skipped += 1;
        continue;
      }
      const list = byScope.get(entry.scope);
      if (list === undefined) byScope.set(entry.scope, [entry]);
      else list.push(entry);
    }

    const mutatedRepoScopes = new Map<MemoryScopeId, string | undefined>();
    const deletedRepoScopes = new Set<MemoryScopeId>();
    let globalMutated = false;

    for (const [scope, scopeEntries] of byScope) {
      yield* lockFor(scope).withPermits(1)(
        Effect.gen(function* () {
          const labelEntry = scopeEntries.find((item) => item.scopeLabel !== undefined);
          if (repoKeyOf(scope) !== undefined) {
            const label =
              labelEntry?.scopeLabel ?? desiredLabels.get(scope) ?? repoKeyOf(scope) ?? "";
            yield* ensureScope({ scope, label });
            yield* persistScopeFile(scope, label);
          }
          yield* loadNotes(scope);
          const nextEntries = new Map(cache.get(scope)?.entries ?? []);
          let scopeTombstones = syncedTombstones.get(scope);
          if (scopeTombstones === undefined) {
            scopeTombstones = new Set<string>();
            syncedTombstones.set(scope, scopeTombstones);
          }
          let scopeMutated = false;
          let scopeSnapshotted = false;

          for (const entry of scopeEntries) {
            if (entry.deleted !== 0) {
              if (entry.deleted === 2) {
                for (const target of [noteFile(scope, entry.name), historyDir(scope, entry.name)]) {
                  yield* fs
                    .remove(target, { recursive: true, force: true })
                    .pipe(Effect.mapError(fail(`Could not purge synced note ${entry.name}.`)));
                }
                yield* writeText(path.join(historyDir(scope, entry.name), PURGED_MARKER), "");
                nextEntries.delete(entry.name);
                scopeTombstones.add(entry.name);
                purgedCount += 1;
                scopeMutated = true;
                if (repoKeyOf(scope) !== undefined) deletedRepoScopes.add(scope);
                continue;
              }

              const current =
                nextEntries.get(entry.name)?.note ?? (yield* readNote(scope, entry.name));
              if (current !== undefined) {
                yield* snapshot(scope, current, "delete");
                yield* fs
                  .remove(noteFile(scope, entry.name), { force: true })
                  .pipe(Effect.mapError(fail(`Could not delete synced note ${entry.name}.`)));
              } else {
                // Leave a marker in history so `knownNames` keeps the tombstone across restarts.
                yield* writeText(path.join(historyDir(scope, entry.name), TOMBSTONE_MARKER), "");
              }
              if (entry.loserNote !== undefined) {
                yield* snapshot(scope, entry.loserNote, "update");
              }
              nextEntries.delete(entry.name);
              scopeTombstones.add(entry.name);
              deletedCount += 1;
              scopeMutated = true;
              if (repoKeyOf(scope) !== undefined) deletedRepoScopes.add(scope);
              continue;
            }

            // Live note (`deleted === 0`): screen inbound peer content before touching disk.
            const noteToWrite: SyncedMemoryNote =
              entry.note.name === entry.name ? entry.note : { ...entry.note, name: entry.name };
            const screened = screenInboundSyncedNote(noteToWrite);
            if (!screened.ok) {
              yield* Effect.logWarning("MemoryStore.applySyncedBatch rejected inbound peer note", {
                scope,
                name: entry.name,
                reason: screened.reason,
              });
              yield* snapshot(scope, noteToWrite, "update");
              scopeSnapshotted = true;
              skipped += 1;
              continue;
            }
            const cleanOriginEnv =
              noteToWrite.originEnvironmentId === undefined
                ? undefined
                : singleLine(stripInvisible(noteToWrite.originEnvironmentId));
            const cleanOriginMember =
              noteToWrite.originMemberId === undefined
                ? undefined
                : singleLine(stripInvisible(noteToWrite.originMemberId));
            const sanitizedNote: SyncedMemoryNote = {
              ...noteToWrite,
              title: screened.title,
              description: screened.description,
              body: screened.body,
              ...(cleanOriginEnv === undefined ? {} : { originEnvironmentId: cleanOriginEnv }),
              ...(cleanOriginMember === undefined ? {} : { originMemberId: cleanOriginMember }),
            };
            const current =
              nextEntries.get(entry.name)?.note ?? (yield* readNote(scope, entry.name));
            if (entry.archiveLoserOnly === true) {
              const loser = entry.loserNote ?? entry.onlyOverwriteIfCurrentMatches;
              if (loser !== undefined) {
                yield* snapshot(scope, loser, "update");
                scopeSnapshotted = true;
              }
              continue;
            }
            if (entry.onlyOverwriteIfCurrentMatches !== undefined) {
              const expectedSerialized = serializeNote(entry.onlyOverwriteIfCurrentMatches);
              const currentMatchesExpected =
                current !== undefined && serializeNote(current) === expectedSerialized;
              if (!currentMatchesExpected) {
                const loser = entry.loserNote ?? entry.onlyOverwriteIfCurrentMatches;
                yield* snapshot(scope, loser, "update");
                scopeSnapshotted = true;
                continue;
              }
            }
            const serialized = serializeNoteWithOrigin(sanitizedNote);
            const parsed = parseNamed(serialized, entry.name);
            if (current !== undefined && serializeNote(current) !== serializeNote(parsed)) {
              yield* snapshot(scope, current, "update");
            }
            if (
              entry.loserNote !== undefined &&
              (current === undefined || serializeNote(current) !== serializeNote(entry.loserNote))
            ) {
              yield* snapshot(scope, entry.loserNote, "update");
            }
            yield* writeText(noteFile(scope, entry.name), serialized);
            // Clear stale purge/tombstone markers when a note is resurrected after a purge/delete.
            for (const marker of [PURGED_MARKER, TOMBSTONE_MARKER]) {
              yield* fs
                .remove(path.join(historyDir(scope, entry.name), marker), { force: true })
                .pipe(Effect.orElseSucceed(() => undefined));
            }
            scopeTombstones.delete(entry.name);
            const stamp = (yield* stampOf(noteFile(scope, entry.name))) ?? "";
            nextEntries.set(entry.name, { stamp, note: parsed });
            applied += 1;
            scopeMutated = true;
          }

          if (scopeMutated) {
            const nextNotes = [...nextEntries.values()].map((item) => item.note).sort(byNewest);
            cache.set(scope, { entries: nextEntries, notes: nextNotes });
            yield* commit(scope, nextNotes);
            if (scope === GLOBAL_SCOPE) {
              globalMutated = true;
            } else {
              mutatedRepoScopes.set(
                scope,
                labelEntry?.scopeLabel ?? desiredLabels.get(scope) ?? persistedLabels.get(scope),
              );
            }
          } else if (scopeSnapshotted) {
            deletedCache.delete(scope);
          }
        }),
      );
    }

    if (mutatedRepoScopes.size > 0 || globalMutated) {
      let latestConfig = yield* readConfig.pipe(Effect.orElseSucceed((): MemoryConfig => ({})));
      if (deletedRepoScopes.size > 0) {
        const keysToBump = [...deletedRepoScopes]
          .map((scope) => repoKeyOf(scope))
          .filter(
            (key): key is string =>
              key !== undefined &&
              (latestConfig.consolidation?.[key] !== undefined ||
                latestConfig.tidy?.[key] !== undefined),
          );
        if (keysToBump.length > 0) {
          const changeAt = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
          latestConfig = yield* updateConfig((current) => {
            const nextTidy: Record<string, MemoryTidyState> = { ...current.tidy };
            for (const key of keysToBump) {
              nextTidy[key] = { ...nextTidy[key], lastNoteChangeAt: changeAt };
            }
            return { ...current, tidy: nextTidy };
          }).pipe(Effect.orElseSucceed(() => latestConfig));
        }
      }
      const gatesToSync = new Map<MemoryScopeId, string | undefined>(mutatedRepoScopes);
      if (globalMutated) {
        for (const key of Object.keys(latestConfig.consolidation ?? {})) {
          const targetScope = repoScope(key);
          if (!gatesToSync.has(targetScope)) {
            gatesToSync.set(
              targetScope,
              desiredLabels.get(targetScope) ?? persistedLabels.get(targetScope),
            );
          }
        }
      }
      for (const [targetScope, label] of gatesToSync) {
        yield* syncConsolidationGate(targetScope, {
          ...(label === undefined ? {} : { label }),
          config: latestConfig,
        });
      }
    }

    return {
      applied,
      deleted: deletedCount,
      purged: purgedCount,
      skipped,
    } satisfies ApplySyncedMemoryBatchResult;
  });

  const exportSyncableNotes = Effect.fn("MemoryStore.exportSyncableNotes")(function* () {
    const allScopes = yield* scopes;
    const out: Array<ExportedSyncableMemoryNote> = [];
    for (const storedScope of allScopes) {
      if (!isSyncableMemoryScope(storedScope.scope)) continue;
      const dir = scopeDir(storedScope.scope);
      for (const entry of (yield* listDir(dir)).toSorted()) {
        if (!isNoteFile(entry)) continue;
        const name = entry.slice(0, -".md".length);
        const contents = yield* readText(path.join(dir, entry));
        if (Option.isNone(contents)) continue;
        const note = parseNamed(contents.value, name);
        const origin = parseOriginMetadata(contents.value);
        out.push({
          scope: storedScope.scope,
          scopeLabel: storedScope.label,
          note: { ...note, ...origin },
        });
      }
    }
    return out.toSorted(
      (left, right) =>
        left.scope.localeCompare(right.scope) || left.note.name.localeCompare(right.note.name),
    ) as ReadonlyArray<ExportedSyncableMemoryNote>;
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
    applySyncedBatch,
    recordSyncedTombstones,
    exportSyncableNotes,
    config: readConfig,
    updateConfig,
    usage,
    recordUsage,
    consolidationGateFile,
    syncConsolidationGate,
    registerMutationListener: Effect.fn("MemoryStore.registerMutationListener")((listener) =>
      Ref.set(mutationListenerRef, listener),
    ),
    registerRekeyListener: Effect.fn("MemoryStore.registerRekeyListener")((listener) =>
      Ref.set(rekeyListenerRef, listener),
    ),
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
