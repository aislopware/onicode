// oxlint-disable effecttsgo/node-builtin-import -- Uses node:fs/promises lstat/rename/rm, node:crypto, node:path, and read-only node:sqlite for symlink-safe GC and crash-safe trash journaling.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

const NodeFSP = NodeFS.promises;

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as FeatureMetrics from "../../observability/FeatureMetrics.ts";
import {
  isAntigravityDbUsageSaved,
  listSavedAntigravityDbFingerprints,
} from "../Drivers/antigravityUsageReader.ts";
import {
  antigravityManagedPath,
  antigravityProfileRoot,
  type AntigravityManagedPathOptions,
} from "./AntigravitySessionFiles.ts";

const DEFAULT_ANTIGRAVITY_KNOWN_AFTER_DAYS = 14;
const DEFAULT_ANTIGRAVITY_UNKNOWN_AFTER_DAYS = 30;
export const ANTIGRAVITY_GC_TRASH_DIR_NAME = ".onicode-gc-trash";
export const ANTIGRAVITY_GC_JOURNAL_FILE_NAME = "journal.json";
const ANTIGRAVITY_STALE_TMP_MAX_AGE_MS = 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;
const JETBOX_TMP_PREFIX = "jetbox_summaries_proto.pb.";
const JETBOX_TMP_SUFFIX = ".tmp";
const SUMMARY_DB_FILE_NAME = "conversation_summaries.db";
const SYSTEM_GENERATED_DIR = ".system_generated";
const BRAIN_SYSTEM_REMOVABLE_SUBDIRS = ["logs", "steps", "tasks", "messages"] as const;
const BRAIN_SYSTEM_REMOVABLE_SET: ReadonlySet<string> = new Set(BRAIN_SYSTEM_REMOVABLE_SUBDIRS);
const RESERVED_CONVERSATION_BASENAMES: ReadonlySet<string> = new Set([
  "conversation_summaries",
  "jetbox_summaries_proto",
]);
const CONVERSATION_DB_SUFFIXES = [".db", ".sqlite", ".pb"] as const;
const CONVERSATION_ALL_SUFFIXES = [
  ".db-journal",
  ".db-wal",
  ".db-shm",
  ".db",
  ".sqlite-journal",
  ".sqlite-wal",
  ".sqlite-shm",
  ".sqlite",
  ".pb",
  ".meta",
] as const;
const ANNOTATION_SUFFIXES = [".pbtxt", ".pb"] as const;

export type AntigravityGcFamilyOutcome = "evicted" | "skipped" | "error" | "dry_run";
export type AntigravityGcFamilyReason =
  | "eligible"
  | "live"
  | "recent"
  | "pinned"
  | "pending"
  | "usage_unsaved"
  | "unknown"
  | "size_budget"
  | "none";

export interface AntigravityKnownThreadInfo {
  readonly threadId?: string | undefined;
  readonly providerThreadId?: string | undefined;
  readonly idle: boolean;
  readonly pinned: boolean;
  readonly hasActiveRun: boolean;
  readonly hasPendingRequest: boolean;
  readonly hasPendingBackgroundWork: boolean;
}

export class AntigravitySessionGcCallbackError extends Schema.TaggedError<AntigravitySessionGcCallbackError>()(
  "AntigravitySessionGcCallbackError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export interface AntigravitySessionGcInput {
  /** Onicode-managed Antigravity profile directory (e.g. `<stateDir>/providers/antigravity/<hash>`). */
  readonly profileDirectory: string;
  /** Optional Onicode managed profiles root (`<stateDir>/providers/antigravity`) enforced by path guards. */
  readonly managedProfilesRoot?: string | undefined;
  /** Optional home directory override used to reject `~/.gemini` paths (defaults to OS home dir). */
  readonly homeDirectory?: string | undefined;
  /** Onicode state directory containing `usage-cache.sqlite` (used when `isUsageSaved` / `savedFingerprints` are omitted). */
  readonly stateDir?: string | undefined;
  /** Safety window in days for families known to Onicode. Default: 14. `null` disables known-family eviction. */
  readonly knownAfterDays?: number | null | undefined;
  /** Safety window in days for unknown root families. Default: 30. `null` disables unknown-family eviction. */
  readonly unknownAfterDays?: number | null | undefined;
  /** Optional managed-session byte budget; evicts oldest eligible families first until under budget, never overriding safety windows. */
  readonly sizeBudgetBytes?: number | undefined;
  /** Current epoch time in ms (defaults to `Clock.currentTimeMillis`). */
  readonly nowMs?: number | undefined;
  /** Report-only mode: evaluates families and measures bytes without modifying or deleting files. */
  readonly dryRun?: boolean | undefined;
  /** Known Onicode threads keyed by native Antigravity conversation ID. */
  readonly knownThreads?: ReadonlyMap<string, AntigravityKnownThreadInfo> | undefined;
  /** Optional live re-check of Onicode thread state immediately before evicting a family. */
  readonly recheckThread?:
    | ((
        conversationId: string,
      ) => Effect.Effect<AntigravityKnownThreadInfo | undefined, AntigravitySessionGcCallbackError>)
    | undefined;
  /** Returns whether `conversationId` is currently live; `undefined` (indeterminable) skips the family with `"live"`. */
  readonly isSessionLive?:
    | ((
        conversationId: string,
      ) => Effect.Effect<boolean | undefined, AntigravitySessionGcCallbackError>)
    | undefined;
  /** Optional preloaded map of canonical DB path -> committed fingerprint from `usage-cache.sqlite`. */
  readonly savedFingerprints?: ReadonlyMap<string, string> | undefined;
  /** Optional custom predicate verifying a DB file's current fingerprint is committed in `usage-cache.sqlite`. */
  readonly isUsageSaved?:
    | ((
        dbPath: string,
        fingerprint: string,
      ) => Effect.Effect<boolean, AntigravitySessionGcCallbackError>)
    | undefined;
  /** Marks a known root's provider thread as `status: "error"` before deleting its DB so reopen uses handoff. */
  readonly markProviderThreadError?:
    | ((
        conversationId: string,
        info: AntigravityKnownThreadInfo,
      ) => Effect.Effect<void, AntigravitySessionGcCallbackError>)
    | undefined;
  /** Reverts a prior `markProviderThreadError` when GC aborts before mutating any session files. */
  readonly revertProviderThreadError?:
    | ((
        conversationId: string,
        info: AntigravityKnownThreadInfo,
      ) => Effect.Effect<void, AntigravitySessionGcCallbackError>)
    | undefined;
  /** Optional live check before each eviction; returning `false` halts further evictions (e.g. user turned retention off). */
  readonly isStillEnabled?: (() => Effect.Effect<boolean>) | undefined;
}

export interface AntigravitySessionGcFamilyResult {
  readonly rootId: string;
  readonly memberIds: ReadonlyArray<string>;
  readonly known: boolean;
  readonly outcome: AntigravityGcFamilyOutcome;
  readonly reason: AntigravityGcFamilyReason;
  readonly newestMtimeMs: number;
  readonly dbBytes: number;
  readonly brainSystemBytes: number;
  readonly keptUserBytes: number;
}

export interface AntigravitySessionGcResult {
  readonly profileRoot: string | null;
  readonly dryRun: boolean;
  readonly summaryDbAvailable: boolean;
  readonly families: ReadonlyArray<AntigravitySessionGcFamilyResult>;
  readonly evictedFamilyCount: number;
  readonly skippedFamilyCount: number;
  readonly errorFamilyCount: number;
  readonly recoveredJournalEntries: number;
  readonly removedTmpFiles: number;
  readonly removedDbBytes: number;
  readonly removedBrainSystemBytes: number;
  readonly removedTmpBytes: number;
  readonly keptUserBytes: number;
}

const TrashJournalEntrySchema = Schema.Struct({
  entryId: Schema.String,
  rootId: Schema.String,
  memberIds: Schema.Array(Schema.String),
  createdAtMs: Schema.Number,
  fileTargets: Schema.Array(Schema.Array(Schema.String)),
  brainSystemTargets: Schema.Array(Schema.Array(Schema.String)),
});
type TrashJournalEntry = typeof TrashJournalEntrySchema.Type;

const TrashJournalSchema = Schema.Struct({
  version: Schema.Literal(1),
  entries: Schema.Array(TrashJournalEntrySchema),
});
type TrashJournal = typeof TrashJournalSchema.Type;

const decodeTrashJournalOption = Schema.decodeUnknownOption(
  Schema.fromJsonString(TrashJournalSchema),
);
const encodeTrashJournal = Schema.encodeSync(Schema.fromJsonString(TrashJournalSchema));

interface ManagedFileRef {
  readonly segments: ReadonlyArray<string>;
  readonly path: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly isDbPrimary: boolean;
}

interface ManagedBrainSystemDirRef {
  readonly segments: ReadonlyArray<string>;
  readonly path: string;
  readonly bytes: number;
  readonly maxMtimeMs: number;
}

interface DiscoveredFamily {
  readonly rootId: string;
  readonly memberIds: ReadonlyArray<string>;
  readonly livenessMemberIds: ReadonlyArray<string>;
  readonly hasCycle: boolean;
  readonly dbFiles: ReadonlyArray<ManagedFileRef>;
  readonly removableFiles: ReadonlyArray<ManagedFileRef>;
  readonly brainSystemDirs: ReadonlyArray<ManagedBrainSystemDirRef>;
  readonly newestMtimeMs: number;
  readonly dbBytes: number;
  readonly brainSystemBytes: number;
  readonly keptUserBytes: number;
}

type SummaryDbReadResult =
  | {
      readonly status: "ok";
      readonly parentById: ReadonlyMap<string, string>;
      readonly childrenByParent: ReadonlyMap<string, ReadonlySet<string>>;
    }
  | { readonly status: "missing" }
  | { readonly status: "unreadable"; readonly detail: string };

const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:/;

function isSafeSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment !== "." &&
    segment !== ".." &&
    !segment.includes("/") &&
    !segment.includes("\\") &&
    !segment.includes("\0") &&
    !WINDOWS_DRIVE_PREFIX.test(segment)
  );
}

function isSafeConversationId(id: string): boolean {
  return isSafeSegment(id) && !id.startsWith(".") && !RESERVED_CONVERSATION_BASENAMES.has(id);
}

function parseConversationFileName(
  fileName: string,
): { readonly conversationId: string; readonly isDbPrimary: boolean } | undefined {
  if (fileName.startsWith(".")) return undefined;
  for (const suffix of CONVERSATION_ALL_SUFFIXES) {
    if (!fileName.endsWith(suffix)) continue;
    const conversationId = fileName.slice(0, -suffix.length);
    if (!isSafeConversationId(conversationId)) return undefined;
    const isDbPrimary = (CONVERSATION_DB_SUFFIXES as ReadonlyArray<string>).includes(suffix);
    return { conversationId, isDbPrimary };
  }
  return undefined;
}

function parseAnnotationFileName(fileName: string): string | undefined {
  if (fileName.startsWith(".")) return undefined;
  for (const suffix of ANNOTATION_SUFFIXES) {
    if (!fileName.endsWith(suffix)) continue;
    const conversationId = fileName.slice(0, -suffix.length);
    if (!isSafeConversationId(conversationId)) return undefined;
    return conversationId;
  }
  return undefined;
}

/** Computes the exact DB+WAL fingerprint string used by `antigravityUsageReader.ts`. */
export async function computeAntigravityDbFingerprint(dbPath: string): Promise<string | undefined> {
  const stat = await NodeFSP.lstat(dbPath).catch(() => undefined);
  if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) return undefined;
  const mainPart = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  let walPart = "-";
  const walStat = await NodeFSP.lstat(`${dbPath}-wal`).catch(() => undefined);
  // Match antigravityUsageReader.ts: an empty WAL left by a read-only open holds no commits.
  if (walStat !== undefined && !walStat.isSymbolicLink() && walStat.isFile() && walStat.size > 0) {
    walPart = `${walStat.size}:${walStat.mtimeMs}:${walStat.ctimeMs}`;
  }
  return `${mainPart}/${walPart}`;
}

async function resolveAcpSegments(
  profileRoot: string,
  pathOptions: AntigravityManagedPathOptions,
): Promise<ReadonlyArray<string> | undefined> {
  const nested = await antigravityManagedPath(
    profileRoot,
    ["antigravity-acp"],
    "directory",
    pathOptions,
  );
  if (nested !== undefined) return ["antigravity-acp"];
  const directConversations = await antigravityManagedPath(
    profileRoot,
    ["conversations"],
    "directory",
    pathOptions,
  );
  if (directConversations !== undefined) return [];
  const directBrain = await antigravityManagedPath(
    profileRoot,
    ["brain"],
    "directory",
    pathOptions,
  );
  if (directBrain !== undefined) return [];
  return undefined;
}

async function measureTreeStats(
  rootDir: string,
  excludedSubdirNames?: ReadonlySet<string>,
): Promise<{
  readonly bytes: number;
  readonly fileCount: number;
  readonly maxFileMtimeMs: number;
  readonly maxDirMtimeMs: number;
}> {
  let bytes = 0;
  let fileCount = 0;
  let maxFileMtimeMs = 0;
  let maxDirMtimeMs = 0;
  const visit = async (dir: string, isRoot: boolean): Promise<void> => {
    const dirStat = await NodeFSP.lstat(dir).catch(() => undefined);
    if (dirStat === undefined || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;
    if (dirStat.mtimeMs > maxDirMtimeMs) maxDirMtimeMs = dirStat.mtimeMs;
    const names = await NodeFSP.readdir(dir).catch(() => [] as string[]);
    for (const name of names) {
      if (isRoot && excludedSubdirNames?.has(name)) continue;
      if (!isSafeSegment(name)) continue;
      const child = NodePath.join(dir, name);
      const stat = await NodeFSP.lstat(child).catch(() => undefined);
      if (stat === undefined || stat.isSymbolicLink()) continue;
      if (stat.isFile()) {
        bytes += stat.size;
        fileCount += 1;
        if (stat.mtimeMs > maxFileMtimeMs) maxFileMtimeMs = stat.mtimeMs;
      } else if (stat.isDirectory()) {
        await visit(child, false);
      }
    }
  };
  await visit(rootDir, true);
  return { bytes, fileCount, maxFileMtimeMs, maxDirMtimeMs };
}

/** Measures all non-system user files inside `brain/<id>` (scratch/, captures, uploads, root files). */
async function measureBrainKeptUserBytes(
  profileRoot: string,
  acpSegments: ReadonlyArray<string>,
  memberId: string,
  pathOptions: AntigravityManagedPathOptions,
): Promise<number> {
  const brainDir = await antigravityManagedPath(
    profileRoot,
    [...acpSegments, "brain", memberId],
    "directory",
    pathOptions,
  );
  if (brainDir === undefined) return 0;
  let bytes = 0;
  const names = await NodeFSP.readdir(brainDir.path).catch(() => [] as string[]);
  for (const name of names) {
    if (!isSafeSegment(name)) continue;
    const entryPath = NodePath.join(brainDir.path, name);
    const stat = await NodeFSP.lstat(entryPath).catch(() => undefined);
    if (stat === undefined || stat.isSymbolicLink()) continue;
    if (name === SYSTEM_GENERATED_DIR && stat.isDirectory()) {
      const preserved = await measureTreeStats(entryPath, BRAIN_SYSTEM_REMOVABLE_SET);
      bytes += preserved.bytes;
    } else if (stat.isFile()) {
      bytes += stat.size;
    } else if (stat.isDirectory()) {
      const subtree = await measureTreeStats(entryPath);
      bytes += subtree.bytes;
    }
  }
  return bytes;
}

function segmentsStartWith(
  segments: ReadonlyArray<string>,
  prefix: ReadonlyArray<string>,
): boolean {
  if (segments.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (segments[i] !== prefix[i]) return false;
  }
  return true;
}

function isSafeTrashFileTarget(
  segments: ReadonlyArray<string>,
  acpSegments: ReadonlyArray<string>,
): boolean {
  if (!segmentsStartWith(segments, acpSegments)) return false;
  if (segments.length !== acpSegments.length + 2) return false;
  const folder = segments[acpSegments.length];
  const fileName = segments[acpSegments.length + 1];
  if (folder === undefined || fileName === undefined || !isSafeSegment(fileName)) return false;
  if (folder === "conversations") return parseConversationFileName(fileName) !== undefined;
  if (folder === "annotations") return parseAnnotationFileName(fileName) !== undefined;
  return false;
}

function isSafeBrainSystemTarget(
  segments: ReadonlyArray<string>,
  acpSegments: ReadonlyArray<string>,
): boolean {
  if (!segmentsStartWith(segments, acpSegments)) return false;
  if (segments.length !== acpSegments.length + 4) return false;
  const brainDir = segments[acpSegments.length];
  const memberId = segments[acpSegments.length + 1];
  const systemDir = segments[acpSegments.length + 2];
  const subdir = segments[acpSegments.length + 3];
  return (
    brainDir === "brain" &&
    memberId !== undefined &&
    isSafeConversationId(memberId) &&
    systemDir === SYSTEM_GENERATED_DIR &&
    subdir !== undefined &&
    BRAIN_SYSTEM_REMOVABLE_SET.has(subdir)
  );
}

async function ensureTrashDirectory(
  profileRoot: string,
  pathOptions: AntigravityManagedPathOptions,
): Promise<string | undefined> {
  const existing = await antigravityManagedPath(
    profileRoot,
    [ANTIGRAVITY_GC_TRASH_DIR_NAME],
    "directory",
    pathOptions,
  );
  if (existing !== undefined) return existing.path;
  const candidate = NodePath.join(profileRoot, ANTIGRAVITY_GC_TRASH_DIR_NAME);
  const stat = await NodeFSP.lstat(candidate).catch(() => undefined);
  if (stat !== undefined) return undefined;
  await NodeFSP.mkdir(candidate, { mode: 0o700 }).catch(() => undefined);
  const verified = await antigravityManagedPath(
    profileRoot,
    [ANTIGRAVITY_GC_TRASH_DIR_NAME],
    "directory",
    pathOptions,
  );
  return verified?.path;
}

type ReadTrashJournalResult =
  | { readonly status: "ok"; readonly journal: TrashJournal }
  | { readonly status: "missing" }
  | { readonly status: "unreadable"; readonly detail: string };

async function readTrashJournal(
  profileRoot: string,
  pathOptions: AntigravityManagedPathOptions,
): Promise<ReadTrashJournalResult> {
  const journalFile = await antigravityManagedPath(
    profileRoot,
    [ANTIGRAVITY_GC_TRASH_DIR_NAME, ANTIGRAVITY_GC_JOURNAL_FILE_NAME],
    "file",
    pathOptions,
  );
  if (journalFile === undefined) {
    const rawPath = NodePath.join(
      profileRoot,
      ANTIGRAVITY_GC_TRASH_DIR_NAME,
      ANTIGRAVITY_GC_JOURNAL_FILE_NAME,
    );
    try {
      await NodeFSP.lstat(rawPath);
      return {
        status: "unreadable",
        detail: "Trash journal exists but failed managed file validation.",
      };
    } catch (cause) {
      if (isMissingPathError(cause)) {
        return { status: "missing" };
      }
      return {
        status: "unreadable",
        detail: cause instanceof Error ? cause.message : String(cause),
      };
    }
  }
  let raw: string;
  try {
    raw = await NodeFSP.readFile(journalFile.path, "utf8");
  } catch (cause) {
    if (isMissingPathError(cause)) {
      return { status: "missing" };
    }
    return {
      status: "unreadable",
      detail: cause instanceof Error ? cause.message : String(cause),
    };
  }
  const decoded = decodeTrashJournalOption(raw);
  if (Option.isNone(decoded)) {
    return { status: "unreadable", detail: "Trash journal JSON failed schema decoding." };
  }
  return { status: "ok", journal: decoded.value };
}

async function writeTrashJournal(
  profileRoot: string,
  journal: TrashJournal,
  pathOptions: AntigravityManagedPathOptions,
): Promise<boolean> {
  const trashDir = await ensureTrashDirectory(profileRoot, pathOptions);
  if (trashDir === undefined) return false;
  const journalPath = NodePath.join(trashDir, ANTIGRAVITY_GC_JOURNAL_FILE_NAME);
  if (journal.entries.length === 0) {
    const existingJournal = await antigravityManagedPath(
      profileRoot,
      [ANTIGRAVITY_GC_TRASH_DIR_NAME, ANTIGRAVITY_GC_JOURNAL_FILE_NAME],
      "file",
      pathOptions,
    );
    if (existingJournal !== undefined) {
      try {
        await NodeFSP.rm(existingJournal.path, { force: true });
      } catch (cause) {
        if (!isMissingPathError(cause)) return false;
      }
    }
    await NodeFSP.rmdir(trashDir).catch(() => undefined);
    return true;
  }
  const tmpName = `${ANTIGRAVITY_GC_JOURNAL_FILE_NAME}.${NodeCrypto.randomUUID()}.tmp`;
  const tmpPath = NodePath.join(trashDir, tmpName);
  const encoded = encodeTrashJournal(journal);
  const openFlags =
    NodeFS.constants.O_WRONLY |
    NodeFS.constants.O_CREAT |
    NodeFS.constants.O_EXCL |
    (NodeFS.constants.O_NOFOLLOW ?? 0);
  const handle = await NodeFSP.open(tmpPath, openFlags, 0o600);
  try {
    await handle.writeFile(encoded, "utf8");
  } finally {
    await handle.close();
  }
  const verifiedTmp = await antigravityManagedPath(
    profileRoot,
    [ANTIGRAVITY_GC_TRASH_DIR_NAME, tmpName],
    "file",
    pathOptions,
  );
  if (verifiedTmp === undefined) {
    await NodeFSP.rm(tmpPath, { force: true }).catch(() => undefined);
    return false;
  }
  await NodeFSP.rename(verifiedTmp.path, journalPath);
  return true;
}

function isEnoentError(cause: unknown): boolean {
  return (
    cause !== null &&
    typeof cause === "object" &&
    "code" in cause &&
    (cause as { readonly code?: unknown }).code === "ENOENT"
  );
}

function isMissingPathError(cause: unknown): boolean {
  if (cause === null || typeof cause !== "object" || !("code" in cause)) return false;
  const code = (cause as { readonly code?: unknown }).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

async function finishSingleJournalEntry(
  profileRoot: string,
  acpSegments: ReadonlyArray<string>,
  entry: TrashJournalEntry,
  pathOptions: AntigravityManagedPathOptions,
): Promise<
  | { readonly completed: true; readonly mutatedFiles: boolean }
  | { readonly completed: false; readonly error: unknown; readonly mutatedFiles: boolean }
> {
  if (!isSafeSegment(entry.entryId)) {
    return {
      completed: false,
      error: new Error(`Unsafe trash journal entryId: ${entry.entryId}`),
      mutatedFiles: false,
    };
  }
  const trashDir = await ensureTrashDirectory(profileRoot, pathOptions);
  if (trashDir === undefined) {
    return {
      completed: false,
      error: new Error("Could not ensure Antigravity GC trash directory."),
      mutatedFiles: false,
    };
  }
  const stagePath = NodePath.join(trashDir, entry.entryId);
  let existingStage: Awaited<ReturnType<typeof NodeFSP.lstat>> | undefined;
  try {
    existingStage = await NodeFSP.lstat(stagePath);
  } catch (cause) {
    if (!isEnoentError(cause)) {
      return { completed: false, error: cause, mutatedFiles: false };
    }
  }
  if (existingStage !== undefined && existingStage.isSymbolicLink()) {
    return {
      completed: false,
      error: new Error("Antigravity GC stage directory path is a symbolic link."),
      mutatedFiles: false,
    };
  }
  if (existingStage === undefined) {
    try {
      await NodeFSP.mkdir(stagePath, { mode: 0o700 });
    } catch (cause) {
      return { completed: false, error: cause, mutatedFiles: false };
    }
  }
  const verifiedStage = await antigravityManagedPath(
    profileRoot,
    [ANTIGRAVITY_GC_TRASH_DIR_NAME, entry.entryId],
    "directory",
    pathOptions,
  );
  if (verifiedStage === undefined) {
    return {
      completed: false,
      error: new Error("Could not verify Antigravity GC stage directory."),
      mutatedFiles: false,
    };
  }

  let firstError: unknown;
  let mutatedFiles = false;
  const recordError = (cause: unknown) => {
    if (firstError === undefined) firstError = cause;
  };

  let index = 0;
  for (const fileSegments of entry.fileTargets) {
    if (!isSafeTrashFileTarget(fileSegments, acpSegments)) continue;
    const managed = await antigravityManagedPath(profileRoot, fileSegments, "file", pathOptions);
    if (managed === undefined) {
      const rawPath = NodePath.join(profileRoot, ...fileSegments);
      try {
        const rawStat = await NodeFSP.lstat(rawPath);
        if (!rawStat.isSymbolicLink()) {
          recordError(
            new Error(`Target file failed managed path check: ${fileSegments.join("/")}`),
          );
        }
      } catch (cause) {
        if (!isMissingPathError(cause)) {
          recordError(cause);
        }
      }
      continue;
    }
    const baseName = fileSegments[fileSegments.length - 1] ?? `file-${index}`;
    const stagedDest = NodePath.join(verifiedStage.path, `${index}-${baseName}`);
    index += 1;
    try {
      await NodeFSP.rename(managed.path, stagedDest);
      mutatedFiles = true;
    } catch (renameCause) {
      let sourceMissing = false;
      if (isEnoentError(renameCause)) {
        try {
          await NodeFSP.lstat(managed.path);
        } catch (statCause) {
          sourceMissing = isMissingPathError(statCause);
        }
      }
      if (!sourceMissing) {
        try {
          await NodeFSP.rm(managed.path, { force: true });
          mutatedFiles = true;
        } catch (rmCause) {
          if (!isEnoentError(rmCause)) {
            recordError(rmCause);
          }
        }
      }
    }
  }

  for (const brainSegments of entry.brainSystemTargets) {
    if (!isSafeBrainSystemTarget(brainSegments, acpSegments)) continue;
    const managed = await antigravityManagedPath(
      profileRoot,
      brainSegments,
      "directory",
      pathOptions,
    );
    if (managed === undefined) {
      const rawPath = NodePath.join(profileRoot, ...brainSegments);
      try {
        const rawStat = await NodeFSP.lstat(rawPath);
        if (!rawStat.isSymbolicLink()) {
          recordError(
            new Error(`Target brain dir failed managed path check: ${brainSegments.join("/")}`),
          );
        }
      } catch (cause) {
        if (!isMissingPathError(cause)) {
          recordError(cause);
        }
      }
      continue;
    }
    try {
      await NodeFSP.rm(managed.path, { recursive: true, force: true });
      mutatedFiles = true;
    } catch (cause) {
      if (!isEnoentError(cause)) {
        recordError(cause);
      }
    }
  }

  try {
    await NodeFSP.rm(verifiedStage.path, { recursive: true, force: true });
  } catch (cause) {
    if (!isEnoentError(cause)) {
      recordError(cause);
    }
  }

  if (firstError !== undefined) {
    return { completed: false, error: firstError, mutatedFiles };
  }
  return { completed: true, mutatedFiles };
}

async function recoverPendingTrashJournal(
  profileRoot: string,
  acpSegments: ReadonlyArray<string>,
  pathOptions: AntigravityManagedPathOptions,
): Promise<{
  readonly recoveredEntries: number;
  readonly blocked: boolean;
  readonly blockedDetail?: string;
}> {
  const trashDir = await antigravityManagedPath(
    profileRoot,
    [ANTIGRAVITY_GC_TRASH_DIR_NAME],
    "directory",
    pathOptions,
  );
  if (trashDir === undefined) return { recoveredEntries: 0, blocked: false };

  let recoveredEntries = 0;
  let remaining: ReadonlyArray<TrashJournalEntry> = [];
  const journalRead = await readTrashJournal(profileRoot, pathOptions);
  if (journalRead.status === "unreadable") {
    // Preserve journal.json and all stage directories until the entry list can be read safely.
    return { recoveredEntries: 0, blocked: true, blockedDetail: journalRead.detail };
  }
  if (journalRead.status === "ok" && journalRead.journal.entries.length > 0) {
    remaining = journalRead.journal.entries;
    for (const entry of journalRead.journal.entries) {
      const finished = await finishSingleJournalEntry(profileRoot, acpSegments, entry, pathOptions);
      if (!finished.completed) {
        continue;
      }
      const nextRemaining = remaining.filter((candidate) => candidate.entryId !== entry.entryId);
      const persisted = await writeTrashJournal(
        profileRoot,
        { version: 1, entries: nextRemaining },
        pathOptions,
      ).catch(() => false);
      if (!persisted) {
        continue;
      }
      remaining = nextRemaining;
      recoveredEntries += 1;
    }
  }

  // Sweep any orphaned stage directories left if a previous run crashed after clearing journal.json.
  const activeEntryIds = new Set(remaining.map((entry) => entry.entryId));
  const leftoverNames = await NodeFSP.readdir(trashDir.path).catch(() => [] as string[]);
  for (const name of leftoverNames) {
    if (
      name === ANTIGRAVITY_GC_JOURNAL_FILE_NAME ||
      name.startsWith(`${ANTIGRAVITY_GC_JOURNAL_FILE_NAME}.`) ||
      activeEntryIds.has(name) ||
      !isSafeSegment(name)
    ) {
      continue;
    }
    const stageDir = await antigravityManagedPath(
      profileRoot,
      [ANTIGRAVITY_GC_TRASH_DIR_NAME, name],
      "directory",
      pathOptions,
    );
    if (stageDir !== undefined) {
      await NodeFSP.rm(stageDir.path, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  await NodeFSP.rmdir(trashDir.path).catch(() => undefined);
  return { recoveredEntries, blocked: false };
}

async function cleanStaleJetboxTmpFiles(
  profileRoot: string,
  acpSegments: ReadonlyArray<string>,
  nowMs: number,
  dryRun: boolean,
  pathOptions: AntigravityManagedPathOptions,
): Promise<{ readonly removedTmpFiles: number; readonly removedTmpBytes: number }> {
  const cutoffMs = nowMs - ANTIGRAVITY_STALE_TMP_MAX_AGE_MS;
  const candidateDirs: ReadonlyArray<ReadonlyArray<string>> =
    acpSegments.length > 0 ? [[...acpSegments, "conversations"], acpSegments] : [["conversations"]];
  const seenPaths = new Set<string>();
  let removedTmpFiles = 0;
  let removedTmpBytes = 0;

  for (const dirSegments of candidateDirs) {
    const dir = await antigravityManagedPath(profileRoot, dirSegments, "directory", pathOptions);
    if (dir === undefined) continue;
    const names = await NodeFSP.readdir(dir.path).catch(() => [] as string[]);
    for (const name of names) {
      if (!name.startsWith(JETBOX_TMP_PREFIX) || !name.endsWith(JETBOX_TMP_SUFFIX)) continue;
      if (!isSafeSegment(name)) continue;
      const managed = await antigravityManagedPath(
        profileRoot,
        [...dirSegments, name],
        "file",
        pathOptions,
      );
      if (managed === undefined || seenPaths.has(managed.path)) continue;
      seenPaths.add(managed.path);
      if (managed.info.mtimeMs >= cutoffMs) continue;
      if (!dryRun) {
        const unlinked = await NodeFSP.unlink(managed.path).then(
          () => true,
          () => false,
        );
        if (!unlinked) continue;
      }
      removedTmpFiles += 1;
      removedTmpBytes += managed.info.size;
    }
  }
  return { removedTmpFiles, removedTmpBytes };
}

async function readConversationSummaryParents(
  profileRoot: string,
  acpSegments: ReadonlyArray<string>,
  pathOptions: AntigravityManagedPathOptions,
): Promise<SummaryDbReadResult> {
  const candidates: ReadonlyArray<ReadonlyArray<string>> = [
    [...acpSegments, "conversations", SUMMARY_DB_FILE_NAME],
    ...(acpSegments.length > 0 ? [[...acpSegments, SUMMARY_DB_FILE_NAME]] : []),
  ];

  let targetSegments: ReadonlyArray<string> | undefined;
  for (const segments of candidates) {
    const rawPath = NodePath.join(profileRoot, ...segments);
    try {
      await NodeFSP.lstat(rawPath);
      targetSegments = segments;
      break;
    } catch (cause) {
      if (isMissingPathError(cause)) {
        continue;
      }
      return {
        status: "unreadable",
        detail: `Could not stat conversation_summaries.db: ${String(cause)}`,
      };
    }
  }
  if (targetSegments === undefined) return { status: "missing" };

  const managed = await antigravityManagedPath(profileRoot, targetSegments, "file", pathOptions);
  if (managed === undefined) {
    return { status: "unreadable", detail: "conversation_summaries.db failed managed path check" };
  }

  let db: NodeSqlite.DatabaseSync | undefined;
  try {
    db = new NodeSqlite.DatabaseSync(managed.path, { readOnly: true, allowExtension: false });
    db.exec("PRAGMA busy_timeout = 100");
    const columns = (
      db.prepare("PRAGMA table_info(conversation_summaries)").all() as Array<{
        readonly name?: unknown;
      }>
    )
      .map((row) => row.name)
      .filter((name): name is string => typeof name === "string");
    if (!columns.includes("conversation_id")) {
      return {
        status: "unreadable",
        detail: "conversation_summaries table missing conversation_id column",
      };
    }
    if (!columns.includes("parent_conversation_id")) {
      return {
        status: "unreadable",
        detail: "missing parent_conversation_id column",
      };
    }

    const parentById = new Map<string, string>();
    const childrenByParent = new Map<string, Set<string>>();
    const rows = db
      .prepare("SELECT conversation_id, parent_conversation_id FROM conversation_summaries")
      .all() as Array<{
      readonly conversation_id?: unknown;
      readonly parent_conversation_id?: unknown;
    }>;
    for (const row of rows) {
      if (typeof row.conversation_id !== "string" || !isSafeConversationId(row.conversation_id)) {
        continue;
      }
      if (
        typeof row.parent_conversation_id === "string" &&
        row.parent_conversation_id.length > 0 &&
        isSafeConversationId(row.parent_conversation_id)
      ) {
        parentById.set(row.conversation_id, row.parent_conversation_id);
        let children = childrenByParent.get(row.parent_conversation_id);
        if (children === undefined) {
          children = new Set<string>();
          childrenByParent.set(row.parent_conversation_id, children);
        }
        children.add(row.conversation_id);
      }
    }
    return { status: "ok", parentById, childrenByParent };
  } catch (cause) {
    return { status: "unreadable", detail: String(cause) };
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

function resolveFamilyRoot(
  id: string,
  parentById: ReadonlyMap<string, string>,
): { readonly rootId: string; readonly hasCycle: boolean } {
  const seen = new Set<string>([id]);
  let current = id;
  while (true) {
    const parent = parentById.get(current);
    if (parent === undefined || parent.length === 0) {
      return { rootId: current, hasCycle: false };
    }
    if (seen.has(parent)) {
      return { rootId: current, hasCycle: true };
    }
    seen.add(parent);
    current = parent;
  }
}

function collectFamilySummaryMembers(
  rootId: string,
  childrenByParent: ReadonlyMap<string, ReadonlySet<string>>,
): ReadonlySet<string> {
  const collected = new Set<string>([rootId]);
  const queue: string[] = [rootId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const children = childrenByParent.get(current);
    if (children === undefined) continue;
    for (const child of children) {
      if (!collected.has(child)) {
        collected.add(child);
        queue.push(child);
      }
    }
  }
  return collected;
}

async function inspectMemberArtifacts(
  profileRoot: string,
  acpSegments: ReadonlyArray<string>,
  memberId: string,
  pathOptions: AntigravityManagedPathOptions,
): Promise<{
  readonly dbFiles: ReadonlyArray<ManagedFileRef>;
  readonly removableFiles: ReadonlyArray<ManagedFileRef>;
  readonly brainSystemDirs: ReadonlyArray<ManagedBrainSystemDirRef>;
  readonly newestMtimeMs: number;
  readonly dbBytes: number;
  readonly brainSystemBytes: number;
  readonly keptUserBytes: number;
}> {
  const dbFiles: ManagedFileRef[] = [];
  const removableFiles: ManagedFileRef[] = [];
  const brainSystemDirs: ManagedBrainSystemDirRef[] = [];
  let newestMtimeMs = 0;
  let dbBytes = 0;
  let brainSystemBytes = 0;

  for (const suffix of CONVERSATION_ALL_SUFFIXES) {
    const segments = [...acpSegments, "conversations", `${memberId}${suffix}`];
    const managed = await antigravityManagedPath(profileRoot, segments, "file", pathOptions);
    if (managed === undefined) continue;
    const isDbPrimary = (CONVERSATION_DB_SUFFIXES as ReadonlyArray<string>).includes(suffix);
    const ref: ManagedFileRef = {
      segments,
      path: managed.path,
      size: managed.info.size,
      mtimeMs: managed.info.mtimeMs,
      isDbPrimary,
    };
    removableFiles.push(ref);
    if (isDbPrimary) dbFiles.push(ref);
    dbBytes += managed.info.size;
    if (managed.info.mtimeMs > newestMtimeMs) newestMtimeMs = managed.info.mtimeMs;
  }

  for (const suffix of ANNOTATION_SUFFIXES) {
    const segments = [...acpSegments, "annotations", `${memberId}${suffix}`];
    const managed = await antigravityManagedPath(profileRoot, segments, "file", pathOptions);
    if (managed === undefined) continue;
    const ref: ManagedFileRef = {
      segments,
      path: managed.path,
      size: managed.info.size,
      mtimeMs: managed.info.mtimeMs,
      isDbPrimary: false,
    };
    removableFiles.push(ref);
    dbBytes += managed.info.size;
    if (managed.info.mtimeMs > newestMtimeMs) newestMtimeMs = managed.info.mtimeMs;
  }

  // Check file mtimes across the whole `.system_generated` tree so recent runtime logs protect the family.
  const systemRoot = await antigravityManagedPath(
    profileRoot,
    [...acpSegments, "brain", memberId, SYSTEM_GENERATED_DIR],
    "directory",
    pathOptions,
  );
  if (systemRoot !== undefined) {
    const systemTree = await measureTreeStats(systemRoot.path);
    if (systemTree.fileCount > 0 && systemTree.maxFileMtimeMs > newestMtimeMs) {
      newestMtimeMs = systemTree.maxFileMtimeMs;
    } else if (
      systemTree.fileCount === 0 &&
      removableFiles.length === 0 &&
      systemTree.maxDirMtimeMs > newestMtimeMs
    ) {
      newestMtimeMs = systemTree.maxDirMtimeMs;
    }
    for (const subdir of BRAIN_SYSTEM_REMOVABLE_SUBDIRS) {
      const segments = [...acpSegments, "brain", memberId, SYSTEM_GENERATED_DIR, subdir];
      const managed = await antigravityManagedPath(profileRoot, segments, "directory", pathOptions);
      if (managed === undefined) continue;
      const stats = await measureTreeStats(managed.path);
      const subdirMtimeMs = stats.fileCount > 0 ? stats.maxFileMtimeMs : stats.maxDirMtimeMs;
      brainSystemDirs.push({
        segments,
        path: managed.path,
        bytes: stats.bytes,
        maxMtimeMs: subdirMtimeMs,
      });
      brainSystemBytes += stats.bytes;
      if (stats.fileCount > 0 && stats.maxFileMtimeMs > newestMtimeMs) {
        newestMtimeMs = stats.maxFileMtimeMs;
      }
    }
  }

  const keptUserBytes = await measureBrainKeptUserBytes(
    profileRoot,
    acpSegments,
    memberId,
    pathOptions,
  );

  return {
    dbFiles,
    removableFiles,
    brainSystemDirs,
    newestMtimeMs,
    dbBytes,
    brainSystemBytes,
    keptUserBytes,
  };
}

async function inspectFamilyArtifacts(
  profileRoot: string,
  acpSegments: ReadonlyArray<string>,
  rootId: string,
  memberIds: ReadonlyArray<string>,
  livenessMemberIds: ReadonlyArray<string>,
  hasCycle: boolean,
  pathOptions: AntigravityManagedPathOptions,
): Promise<DiscoveredFamily> {
  const dbFiles: ManagedFileRef[] = [];
  const removableFiles: ManagedFileRef[] = [];
  const brainSystemDirs: ManagedBrainSystemDirRef[] = [];
  let newestMtimeMs = 0;
  let dbBytes = 0;
  let brainSystemBytes = 0;
  let keptUserBytes = 0;

  for (const memberId of memberIds) {
    const member = await inspectMemberArtifacts(profileRoot, acpSegments, memberId, pathOptions);
    dbFiles.push(...member.dbFiles);
    removableFiles.push(...member.removableFiles);
    brainSystemDirs.push(...member.brainSystemDirs);
    dbBytes += member.dbBytes;
    brainSystemBytes += member.brainSystemBytes;
    keptUserBytes += member.keptUserBytes;
    if (member.newestMtimeMs > newestMtimeMs) newestMtimeMs = member.newestMtimeMs;
  }

  return {
    rootId,
    memberIds,
    livenessMemberIds,
    hasCycle,
    dbFiles,
    removableFiles,
    brainSystemDirs,
    newestMtimeMs,
    dbBytes,
    brainSystemBytes,
    keptUserBytes,
  };
}

async function discoverFamilies(
  profileRoot: string,
  acpSegments: ReadonlyArray<string>,
  summary: SummaryDbReadResult,
  pathOptions: AntigravityManagedPathOptions,
): Promise<ReadonlyArray<DiscoveredFamily>> {
  const discoveredIds = new Set<string>();

  const conversationsDir = await antigravityManagedPath(
    profileRoot,
    [...acpSegments, "conversations"],
    "directory",
    pathOptions,
  );
  if (conversationsDir !== undefined) {
    const names = await NodeFSP.readdir(conversationsDir.path).catch(() => [] as string[]);
    for (const name of names) {
      const parsed = parseConversationFileName(name);
      if (parsed === undefined) continue;
      const managed = await antigravityManagedPath(
        profileRoot,
        [...acpSegments, "conversations", name],
        "file",
        pathOptions,
      );
      if (managed !== undefined) discoveredIds.add(parsed.conversationId);
    }
  }

  const annotationsDir = await antigravityManagedPath(
    profileRoot,
    [...acpSegments, "annotations"],
    "directory",
    pathOptions,
  );
  if (annotationsDir !== undefined) {
    const names = await NodeFSP.readdir(annotationsDir.path).catch(() => [] as string[]);
    for (const name of names) {
      const id = parseAnnotationFileName(name);
      if (id === undefined) continue;
      const managed = await antigravityManagedPath(
        profileRoot,
        [...acpSegments, "annotations", name],
        "file",
        pathOptions,
      );
      if (managed !== undefined) discoveredIds.add(id);
    }
  }

  const brainDir = await antigravityManagedPath(
    profileRoot,
    [...acpSegments, "brain"],
    "directory",
    pathOptions,
  );
  if (brainDir !== undefined) {
    const names = await NodeFSP.readdir(brainDir.path).catch(() => [] as string[]);
    for (const name of names) {
      if (!isSafeConversationId(name)) continue;
      for (const subdir of BRAIN_SYSTEM_REMOVABLE_SUBDIRS) {
        const managed = await antigravityManagedPath(
          profileRoot,
          [...acpSegments, "brain", name, SYSTEM_GENERATED_DIR, subdir],
          "directory",
          pathOptions,
        );
        if (managed !== undefined) {
          discoveredIds.add(name);
          break;
        }
      }
    }
  }

  const parentById = summary.status === "ok" ? summary.parentById : new Map<string, string>();
  const childrenByParent =
    summary.status === "ok" ? summary.childrenByParent : new Map<string, ReadonlySet<string>>();

  const membersByRoot = new Map<string, { readonly members: Set<string>; hasCycle: boolean }>();
  for (const id of [...discoveredIds].toSorted()) {
    const { rootId, hasCycle } = resolveFamilyRoot(id, parentById);
    let bucket = membersByRoot.get(rootId);
    if (bucket === undefined) {
      bucket = { members: new Set<string>(), hasCycle: false };
      membersByRoot.set(rootId, bucket);
    }
    bucket.members.add(id);
    if (hasCycle) bucket.hasCycle = true;
  }

  const families: DiscoveredFamily[] = [];
  for (const rootId of [...membersByRoot.keys()].toSorted()) {
    const bucket = membersByRoot.get(rootId)!;
    const orderedMembers = [
      ...(bucket.members.has(rootId) ? [rootId] : []),
      ...[...bucket.members].filter((id) => id !== rootId).toSorted(),
    ];
    const livenessSet = new Set<string>([rootId, ...orderedMembers]);
    for (const summaryMember of collectFamilySummaryMembers(rootId, childrenByParent)) {
      livenessSet.add(summaryMember);
    }
    const orderedLivenessMembers = [
      rootId,
      ...[...livenessSet].filter((id) => id !== rootId).toSorted(),
    ];
    const family = await inspectFamilyArtifacts(
      profileRoot,
      acpSegments,
      rootId,
      orderedMembers,
      orderedLivenessMembers,
      bucket.hasCycle,
      pathOptions,
    );
    if (family.removableFiles.length > 0 || family.brainSystemDirs.length > 0) {
      families.push(family);
    }
  }

  return families;
}

async function normalizeFingerprintMap(
  raw: ReadonlyMap<string, string>,
): Promise<ReadonlyMap<string, string>> {
  const normalized = new Map<string, string>();
  for (const [key, fingerprint] of raw) {
    normalized.set(key, fingerprint);
    const real = await NodeFSP.realpath(key).catch(() => undefined);
    if (real !== undefined) normalized.set(real, fingerprint);
  }
  return normalized;
}

async function evictFamilyWithJournal(input: {
  readonly profileRoot: string;
  readonly acpSegments: ReadonlyArray<string>;
  readonly family: DiscoveredFamily;
  readonly entryId: string;
  readonly nowMs: number;
  readonly pathOptions: AntigravityManagedPathOptions;
}): Promise<
  | { readonly ok: true; readonly keptUserBytes: number }
  | { readonly ok: false; readonly cause: unknown; readonly mutatedFiles: boolean }
> {
  try {
    const existingRead = await readTrashJournal(input.profileRoot, input.pathOptions);
    if (existingRead.status === "unreadable") {
      return {
        ok: false,
        cause: `Antigravity GC trash journal is unreadable: ${existingRead.detail}`,
        mutatedFiles: false,
      };
    }
    const existingEntries = existingRead.status === "ok" ? existingRead.journal.entries : [];
    const entry: TrashJournalEntry = {
      entryId: input.entryId,
      rootId: input.family.rootId,
      memberIds: [...input.family.memberIds],
      createdAtMs: input.nowMs,
      fileTargets: input.family.removableFiles.map((file) => [...file.segments]),
      brainSystemTargets: input.family.brainSystemDirs.map((dir) => [...dir.segments]),
    };

    // Deduplicate any prior unfinished entry for the same rootId so retries never grow the journal unboundedly.
    const replacedEntries = existingEntries.filter(
      (candidate) => candidate.rootId === entry.rootId,
    );
    const nextEntries = [
      ...existingEntries.filter((candidate) => candidate.rootId !== entry.rootId),
      entry,
    ];
    const wroteJournal = await writeTrashJournal(
      input.profileRoot,
      { version: 1, entries: nextEntries },
      input.pathOptions,
    );
    if (!wroteJournal) {
      return {
        ok: false,
        cause: "Could not write Antigravity GC trash journal.",
        mutatedFiles: false,
      };
    }

    const finished = await finishSingleJournalEntry(
      input.profileRoot,
      input.acpSegments,
      entry,
      input.pathOptions,
    );
    if (!finished.completed) {
      if (!finished.mutatedFiles) {
        // Remove the untouched journal entry (and restore any earlier unfinished same-root entries
        // deduplicated above) before returning `mutatedFiles: false`, otherwise reverting the
        // provider thread's `"error"` mark would let the next GC sweep replay this entry.
        const rollbackRead = await readTrashJournal(input.profileRoot, input.pathOptions);
        const replacedIds = new Set(replacedEntries.map((candidate) => candidate.entryId));
        const removed =
          rollbackRead.status === "ok" &&
          (await writeTrashJournal(
            input.profileRoot,
            {
              version: 1,
              entries: [
                ...replacedEntries,
                ...rollbackRead.journal.entries.filter(
                  (candidate) =>
                    candidate.entryId !== entry.entryId && !replacedIds.has(candidate.entryId),
                ),
              ],
            },
            input.pathOptions,
          ));
        if (!removed) {
          return { ok: false, cause: finished.error, mutatedFiles: true };
        }
      }
      return { ok: false, cause: finished.error, mutatedFiles: finished.mutatedFiles };
    }

    const afterRead = await readTrashJournal(input.profileRoot, input.pathOptions);
    if (afterRead.status === "ok") {
      await writeTrashJournal(
        input.profileRoot,
        {
          version: 1,
          entries: afterRead.journal.entries.filter(
            (candidate) => candidate.entryId !== entry.entryId,
          ),
        },
        input.pathOptions,
      );
    }

    let keptUserBytes = 0;
    for (const memberId of input.family.memberIds) {
      keptUserBytes += await measureBrainKeptUserBytes(
        input.profileRoot,
        input.acpSegments,
        memberId,
        input.pathOptions,
      );
    }
    return { ok: true, keptUserBytes };
  } catch (cause) {
    return { ok: false, cause, mutatedFiles: true };
  }
}

function emptyGcResult(profileRoot: string | null, dryRun: boolean): AntigravitySessionGcResult {
  return {
    profileRoot,
    dryRun,
    summaryDbAvailable: false,
    families: [],
    evictedFamilyCount: 0,
    skippedFamilyCount: 0,
    errorFamilyCount: 0,
    recoveredJournalEntries: 0,
    removedTmpFiles: 0,
    removedDbBytes: 0,
    removedBrainSystemBytes: 0,
    removedTmpBytes: 0,
    keptUserBytes: 0,
  };
}

/**
 * Runs crash-safe, family-aware Antigravity session garbage collection on one Onicode-managed
 * profile root, preserving user files in `brain/<id>` and never touching `~/.gemini`.
 */
export const runAntigravitySessionGc = Effect.fn("runAntigravitySessionGc")(function* (
  input: AntigravitySessionGcInput,
): Effect.fn.Return<AntigravitySessionGcResult> {
  const dryRun = input.dryRun === true;
  const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
  const knownAfterDays =
    input.knownAfterDays === undefined
      ? DEFAULT_ANTIGRAVITY_KNOWN_AFTER_DAYS
      : input.knownAfterDays;
  const unknownAfterDays =
    input.unknownAfterDays === undefined
      ? DEFAULT_ANTIGRAVITY_UNKNOWN_AFTER_DAYS
      : input.unknownAfterDays;
  const pathOptions: AntigravityManagedPathOptions = {
    ...(input.managedProfilesRoot === undefined
      ? {}
      : { managedProfilesRoot: input.managedProfilesRoot }),
    ...(input.homeDirectory === undefined ? {} : { homeDirectory: input.homeDirectory }),
  };

  const profileRoot = yield* Effect.promise(() =>
    antigravityProfileRoot(input.profileDirectory, pathOptions),
  );
  if (profileRoot === undefined) {
    return emptyGcResult(null, dryRun);
  }

  const acpSegments = yield* Effect.promise(() => resolveAcpSegments(profileRoot, pathOptions));
  if (acpSegments === undefined) {
    return emptyGcResult(profileRoot, dryRun);
  }

  // Step 1: Finish any leftover crash-recovery journal entries from a previous interrupted sweep.
  const recovery = dryRun
    ? { recoveredEntries: 0, blocked: false as const }
    : yield* Effect.promise(() =>
        recoverPendingTrashJournal(profileRoot, acpSegments, pathOptions),
      );
  if (recovery.blocked) {
    yield* Effect.logWarning(
      "Skipping Antigravity session GC evictions because the existing trash journal could not be read safely.",
      { detail: recovery.blockedDetail },
    );
  }

  // Step 2: Sweep stale jetbox_summaries_proto.pb.*.tmp files older than 1 hour.
  const tmpSweep = yield* Effect.promise(() =>
    cleanStaleJetboxTmpFiles(profileRoot, acpSegments, nowMs, dryRun, pathOptions),
  );
  if (!dryRun && tmpSweep.removedTmpBytes > 0) {
    yield* FeatureMetrics.count(
      FeatureMetrics.storageAgyGcBytes,
      { kind: "tmp" },
      tmpSweep.removedTmpBytes,
    );
  }

  // Step 3: Open conversation_summaries.db read-only and discover session families.
  const summary = yield* Effect.promise(() =>
    readConversationSummaryParents(profileRoot, acpSegments, pathOptions),
  );
  if (summary.status === "unreadable") {
    yield* Effect.logWarning(
      "Skipping Antigravity session GC family eviction because conversation_summaries.db could not be read safely.",
      { detail: summary.detail },
    );
  }
  const summaryDbAvailable = summary.status === "ok";
  const discoveredFamilies = yield* Effect.promise(() =>
    discoverFamilies(profileRoot, acpSegments, summary, pathOptions),
  );

  // Preload saved DB fingerprints once when checking against usage-cache.sqlite.
  const conversationsDir = NodePath.join(profileRoot, ...acpSegments, "conversations");
  const preloadedFingerprints =
    input.isUsageSaved !== undefined
      ? undefined
      : input.savedFingerprints !== undefined
        ? yield* Effect.promise(() => normalizeFingerprintMap(input.savedFingerprints!))
        : input.stateDir !== undefined
          ? yield* Effect.promise(() =>
              normalizeFingerprintMap(
                listSavedAntigravityDbFingerprints(input.stateDir!, { root: conversationsDir }),
              ),
            )
          : undefined;

  const checkUsageSaved = Effect.fnUntraced(function* (
    dbPath: string,
    fingerprint: string,
    recheckLiveDb: boolean,
  ): Effect.fn.Return<boolean> {
    if (input.isUsageSaved !== undefined) {
      return yield* input.isUsageSaved(dbPath, fingerprint).pipe(Effect.orElseSucceed(() => false));
    }
    if (recheckLiveDb && input.stateDir !== undefined && input.savedFingerprints === undefined) {
      return yield* Effect.sync(() =>
        isAntigravityDbUsageSaved(input.stateDir!, dbPath, { expectedFingerprint: fingerprint }),
      );
    }
    return preloadedFingerprints?.get(dbPath) === fingerprint;
  });

  const checkFamilyLive = Effect.fnUntraced(function* (
    memberIds: ReadonlyArray<string>,
  ): Effect.fn.Return<boolean> {
    if (input.isSessionLive === undefined) return true;
    for (const memberId of memberIds) {
      const exit = yield* Effect.exit(input.isSessionLive(memberId));
      if (Exit.isFailure(exit) || exit.value !== false) return true;
    }
    return false;
  });

  const resolveKnownEntries = Effect.fnUntraced(function* (
    memberIds: ReadonlyArray<string>,
    useRecheck: boolean,
  ): Effect.fn.Return<{
    readonly knownEntries: ReadonlyArray<readonly [string, AntigravityKnownThreadInfo]>;
    readonly recheckFailed: boolean;
  }> {
    let recheckFailed = false;
    const knownEntries: Array<readonly [string, AntigravityKnownThreadInfo]> = [];
    for (const memberId of memberIds) {
      if (useRecheck && input.recheckThread !== undefined) {
        const exit = yield* Effect.exit(input.recheckThread(memberId));
        if (Exit.isFailure(exit)) {
          recheckFailed = true;
          continue;
        }
        if (exit.value !== undefined) {
          knownEntries.push([memberId, exit.value] as const);
          continue;
        }
      }
      const initial = input.knownThreads?.get(memberId);
      if (initial !== undefined) {
        knownEntries.push([memberId, initial] as const);
      }
    }
    return { knownEntries, recheckFailed };
  });

  const evaluateFamilyEligibility = Effect.fnUntraced(function* (
    family: DiscoveredFamily,
    recheckLive: boolean,
  ): Effect.fn.Return<
    | {
        readonly eligible: true;
        readonly known: boolean;
        readonly knownEntries: ReadonlyArray<readonly [string, AntigravityKnownThreadInfo]>;
      }
    | {
        readonly eligible: false;
        readonly known: boolean;
        readonly reason: AntigravityGcFamilyReason;
      }
  > {
    const { knownEntries, recheckFailed } = yield* resolveKnownEntries(
      family.livenessMemberIds,
      recheckLive,
    );
    const known =
      knownEntries.length > 0 ||
      family.livenessMemberIds.some((id) => input.knownThreads?.has(id) === true);

    if (summary.status !== "ok" || family.hasCycle) {
      return { eligible: false, known, reason: "unknown" };
    }
    if (yield* checkFamilyLive(family.livenessMemberIds)) {
      return { eligible: false, known, reason: "live" };
    }
    if (recheckFailed) {
      return { eligible: false, known, reason: "pending" };
    }
    for (const [, info] of knownEntries) {
      if (info.pinned) return { eligible: false, known, reason: "pinned" };
    }
    for (const [, info] of knownEntries) {
      if (
        !info.idle ||
        info.hasActiveRun ||
        info.hasPendingRequest ||
        info.hasPendingBackgroundWork
      ) {
        return { eligible: false, known, reason: "pending" };
      }
    }

    const windowDays = known ? knownAfterDays : unknownAfterDays;
    if (windowDays === null) {
      return { eligible: false, known, reason: known ? "none" : "unknown" };
    }
    if (!Number.isFinite(windowDays) || windowDays < 0) {
      return { eligible: false, known, reason: "none" };
    }
    const cutoffMs = nowMs - windowDays * DAY_MS;
    if (family.newestMtimeMs <= 0 || family.newestMtimeMs >= cutoffMs) {
      return { eligible: false, known, reason: "recent" };
    }

    for (const dbFile of family.dbFiles) {
      const fingerprint = yield* Effect.promise(() => computeAntigravityDbFingerprint(dbFile.path));
      if (fingerprint === undefined) {
        return { eligible: false, known, reason: "usage_unsaved" };
      }
      const saved = yield* checkUsageSaved(dbFile.path, fingerprint, recheckLive);
      if (!saved) {
        return { eligible: false, known, reason: "usage_unsaved" };
      }
    }

    return { eligible: true, known, knownEntries };
  });

  // Evaluate every family first so total managed footprint and oldest-first eviction order are exact.
  const evaluated = yield* Effect.forEach(discoveredFamilies, (family) =>
    evaluateFamilyEligibility(family, false).pipe(Effect.map((verdict) => ({ family, verdict }))),
  );

  let remainingManagedBytes = 0;
  for (const family of discoveredFamilies) {
    remainingManagedBytes += family.dbBytes + family.brainSystemBytes;
  }

  const skippedInitial: ReadonlyArray<AntigravitySessionGcFamilyResult> = evaluated.flatMap(
    ({ family, verdict }) =>
      verdict.eligible
        ? []
        : [
            {
              rootId: family.rootId,
              memberIds: family.memberIds,
              known: verdict.known,
              outcome: "skipped" as const,
              reason: verdict.reason,
              newestMtimeMs: family.newestMtimeMs,
              dbBytes: family.dbBytes,
              brainSystemBytes: family.brainSystemBytes,
              keptUserBytes: family.keptUserBytes,
            },
          ],
  );

  const eligibleOrdered = evaluated
    .filter((item) => item.verdict.eligible)
    .toSorted(
      (left, right) =>
        left.family.newestMtimeMs - right.family.newestMtimeMs ||
        left.family.rootId.localeCompare(right.family.rootId),
    );

  const sizeBudgetBytes =
    input.sizeBudgetBytes !== undefined && Number.isFinite(input.sizeBudgetBytes)
      ? Math.max(0, input.sizeBudgetBytes)
      : undefined;

  let entrySeq = 0;
  const processedEligible = yield* Effect.forEach(
    eligibleOrdered,
    Effect.fnUntraced(function* ({
      family,
    }: {
      readonly family: DiscoveredFamily;
    }): Effect.fn.Return<AntigravitySessionGcFamilyResult> {
      if (sizeBudgetBytes !== undefined && remainingManagedBytes <= sizeBudgetBytes) {
        const known = family.livenessMemberIds.some((id) => input.knownThreads?.has(id) === true);
        return {
          rootId: family.rootId,
          memberIds: family.memberIds,
          known,
          outcome: "skipped",
          reason: "size_budget",
          newestMtimeMs: family.newestMtimeMs,
          dbBytes: family.dbBytes,
          brainSystemBytes: family.brainSystemBytes,
          keptUserBytes: family.keptUserBytes,
        };
      }

      if (dryRun) {
        const known = family.livenessMemberIds.some((id) => input.knownThreads?.has(id) === true);
        remainingManagedBytes = Math.max(
          0,
          remainingManagedBytes - (family.dbBytes + family.brainSystemBytes),
        );
        return {
          rootId: family.rootId,
          memberIds: family.memberIds,
          known,
          outcome: "dry_run",
          reason: "eligible",
          newestMtimeMs: family.newestMtimeMs,
          dbBytes: family.dbBytes,
          brainSystemBytes: family.brainSystemBytes,
          keptUserBytes: family.keptUserBytes,
        };
      }

      if (recovery.blocked) {
        const known = family.livenessMemberIds.some((id) => input.knownThreads?.has(id) === true);
        return {
          rootId: family.rootId,
          memberIds: family.memberIds,
          known,
          outcome: "skipped",
          reason: "none",
          newestMtimeMs: family.newestMtimeMs,
          dbBytes: family.dbBytes,
          brainSystemBytes: family.brainSystemBytes,
          keptUserBytes: family.keptUserBytes,
        };
      }

      if (input.isStillEnabled !== undefined && !(yield* input.isStillEnabled())) {
        const known = family.livenessMemberIds.some((id) => input.knownThreads?.has(id) === true);
        return {
          rootId: family.rootId,
          memberIds: family.memberIds,
          known,
          outcome: "skipped",
          reason: "none",
          newestMtimeMs: family.newestMtimeMs,
          dbBytes: family.dbBytes,
          brainSystemBytes: family.brainSystemBytes,
          keptUserBytes: family.keptUserBytes,
        };
      }

      // Step 4.1: Re-stat and re-verify eligibility (liveness, thread state, mtime, usage fingerprint).
      const refreshed = yield* Effect.promise(() =>
        inspectFamilyArtifacts(
          profileRoot,
          acpSegments,
          family.rootId,
          family.memberIds,
          family.livenessMemberIds,
          family.hasCycle,
          pathOptions,
        ),
      );
      if (refreshed.removableFiles.length === 0 && refreshed.brainSystemDirs.length === 0) {
        remainingManagedBytes = Math.max(
          0,
          remainingManagedBytes - (family.dbBytes + family.brainSystemBytes),
        );
        const known = refreshed.livenessMemberIds.some(
          (id) => input.knownThreads?.has(id) === true,
        );
        return {
          rootId: refreshed.rootId,
          memberIds: refreshed.memberIds,
          known,
          outcome: "skipped",
          reason: "none",
          newestMtimeMs: refreshed.newestMtimeMs,
          dbBytes: 0,
          brainSystemBytes: 0,
          keptUserBytes: refreshed.keptUserBytes,
        };
      }
      const recheck = yield* evaluateFamilyEligibility(refreshed, true);
      if (!recheck.eligible) {
        return {
          rootId: refreshed.rootId,
          memberIds: refreshed.memberIds,
          known: recheck.known,
          outcome: "skipped",
          reason: recheck.reason,
          newestMtimeMs: refreshed.newestMtimeMs,
          dbBytes: refreshed.dbBytes,
          brainSystemBytes: refreshed.brainSystemBytes,
          keptUserBytes: refreshed.keptUserBytes,
        };
      }

      // Step 4.2: Mark known provider thread(s) as status: "error" before removing files so reopen uses handoff.
      const markedEntries: Array<readonly [string, AntigravityKnownThreadInfo]> = [];
      const revertMarkedEntries = Effect.gen(function* () {
        if (input.revertProviderThreadError === undefined || markedEntries.length === 0) return;
        for (const [conversationId, info] of [...markedEntries].reverse()) {
          yield* input
            .revertProviderThreadError(conversationId, info)
            .pipe(
              Effect.catch((cause) =>
                Effect.logWarning(
                  "Could not revert Antigravity provider thread error mark after aborted GC eviction.",
                  { rootId: refreshed.rootId, conversationId, cause },
                ),
              ),
            );
        }
      });
      if (recheck.knownEntries.length > 0) {
        if (input.markProviderThreadError === undefined) {
          yield* Effect.logWarning(
            "Skipping Antigravity GC eviction for known family because markProviderThreadError was not provided.",
            { rootId: refreshed.rootId },
          );
          return {
            rootId: refreshed.rootId,
            memberIds: refreshed.memberIds,
            known: true,
            outcome: "error",
            reason: "none",
            newestMtimeMs: refreshed.newestMtimeMs,
            dbBytes: refreshed.dbBytes,
            brainSystemBytes: refreshed.brainSystemBytes,
            keptUserBytes: refreshed.keptUserBytes,
          };
        }
        let markFailed = false;
        for (const [conversationId, info] of recheck.knownEntries) {
          const ok = yield* input.markProviderThreadError(conversationId, info).pipe(
            Effect.as(true),
            Effect.catch((cause) =>
              Effect.logWarning(
                "Could not mark Antigravity provider thread as error before GC eviction; skipping family.",
                { rootId: refreshed.rootId, conversationId, cause },
              ).pipe(Effect.as(false)),
            ),
          );
          if (!ok) {
            markFailed = true;
            break;
          }
          markedEntries.push([conversationId, info]);
        }
        if (markFailed) {
          yield* revertMarkedEntries;
          return {
            rootId: refreshed.rootId,
            memberIds: refreshed.memberIds,
            known: true,
            outcome: "error",
            reason: "eligible",
            newestMtimeMs: refreshed.newestMtimeMs,
            dbBytes: refreshed.dbBytes,
            brainSystemBytes: refreshed.brainSystemBytes,
            keptUserBytes: refreshed.keptUserBytes,
          };
        }
      }

      // Step 4.2b: Re-verify liveness immediately after marking provider threads as error and
      // before writing the trash journal.
      if (yield* checkFamilyLive(refreshed.livenessMemberIds)) {
        yield* revertMarkedEntries;
        return {
          rootId: refreshed.rootId,
          memberIds: refreshed.memberIds,
          known: recheck.known,
          outcome: "skipped",
          reason: "live",
          newestMtimeMs: refreshed.newestMtimeMs,
          dbBytes: refreshed.dbBytes,
          brainSystemBytes: refreshed.brainSystemBytes,
          keptUserBytes: refreshed.keptUserBytes,
        };
      }

      // Step 4.3 & 4.4: Journaled rename to profile trash dir, selective brain cleanup, delete trash, clear journal.
      entrySeq += 1;
      const rootHash = NodeCrypto.createHash("sha256")
        .update(refreshed.rootId)
        .digest("hex")
        .slice(0, 12);
      const entryId = `${Math.max(0, Math.trunc(nowMs))}-${entrySeq}-${rootHash}`;
      const evicted = yield* Effect.promise(() =>
        evictFamilyWithJournal({
          profileRoot,
          acpSegments,
          family: refreshed,
          entryId,
          nowMs,
          pathOptions,
        }),
      );
      if (!evicted.ok) {
        yield* Effect.logWarning("Antigravity GC family eviction failed.", {
          rootId: refreshed.rootId,
          cause: evicted.cause,
        });
        if (!evicted.mutatedFiles) {
          yield* revertMarkedEntries;
        }
        return {
          rootId: refreshed.rootId,
          memberIds: refreshed.memberIds,
          known: recheck.known,
          outcome: "error",
          reason: "eligible",
          newestMtimeMs: refreshed.newestMtimeMs,
          dbBytes: refreshed.dbBytes,
          brainSystemBytes: refreshed.brainSystemBytes,
          keptUserBytes: refreshed.keptUserBytes,
        };
      }

      remainingManagedBytes = Math.max(
        0,
        remainingManagedBytes - (refreshed.dbBytes + refreshed.brainSystemBytes),
      );
      return {
        rootId: refreshed.rootId,
        memberIds: refreshed.memberIds,
        known: recheck.known,
        outcome: "evicted",
        reason: "eligible",
        newestMtimeMs: refreshed.newestMtimeMs,
        dbBytes: refreshed.dbBytes,
        brainSystemBytes: refreshed.brainSystemBytes,
        keptUserBytes: evicted.keptUserBytes,
      };
    }),
  );

  const allFamilyResults = [...skippedInitial, ...processedEligible].toSorted((a, b) =>
    a.rootId.localeCompare(b.rootId),
  );

  let evictedFamilyCount = 0;
  let skippedFamilyCount = 0;
  let errorFamilyCount = 0;
  let removedDbBytes = 0;
  let removedBrainSystemBytes = 0;
  let keptUserBytes = 0;

  const familyMetricTallies = new Map<
    string,
    {
      readonly outcome: AntigravityGcFamilyOutcome;
      readonly reason: AntigravityGcFamilyReason;
      count: number;
    }
  >();

  for (const result of allFamilyResults) {
    const tallyKey = `${result.outcome}\u0000${result.reason}`;
    const existingTally = familyMetricTallies.get(tallyKey);
    if (existingTally !== undefined) {
      existingTally.count += 1;
    } else {
      familyMetricTallies.set(tallyKey, {
        outcome: result.outcome,
        reason: result.reason,
        count: 1,
      });
    }
    if (result.outcome === "evicted") {
      evictedFamilyCount += 1;
      removedDbBytes += result.dbBytes;
      removedBrainSystemBytes += result.brainSystemBytes;
      keptUserBytes += result.keptUserBytes;
    } else if (result.outcome === "dry_run") {
      removedDbBytes += result.dbBytes;
      removedBrainSystemBytes += result.brainSystemBytes;
      keptUserBytes += result.keptUserBytes;
    } else if (result.outcome === "skipped") {
      skippedFamilyCount += 1;
    } else {
      errorFamilyCount += 1;
    }
  }

  for (const tally of familyMetricTallies.values()) {
    yield* FeatureMetrics.count(
      FeatureMetrics.storageAgyGcFamilies,
      { outcome: tally.outcome, reason: tally.reason },
      tally.count,
    );
  }

  if (!dryRun) {
    if (removedDbBytes > 0) {
      yield* FeatureMetrics.count(FeatureMetrics.storageAgyGcBytes, { kind: "db" }, removedDbBytes);
    }
    if (removedBrainSystemBytes > 0) {
      yield* FeatureMetrics.count(
        FeatureMetrics.storageAgyGcBytes,
        { kind: "brain_system" },
        removedBrainSystemBytes,
      );
    }
    if (keptUserBytes > 0) {
      yield* FeatureMetrics.count(
        FeatureMetrics.storageAgyGcBytes,
        { kind: "kept_user" },
        keptUserBytes,
      );
    }
  }

  return {
    profileRoot,
    dryRun,
    summaryDbAvailable,
    families: allFamilyResults,
    evictedFamilyCount,
    skippedFamilyCount,
    errorFamilyCount,
    recoveredJournalEntries: recovery.recoveredEntries,
    removedTmpFiles: tmpSweep.removedTmpFiles,
    removedDbBytes,
    removedBrainSystemBytes,
    removedTmpBytes: tmpSweep.removedTmpBytes,
    keptUserBytes,
  };
});
