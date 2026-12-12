import type { ThreadId } from "@onicode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";
import * as SqlClient from "effect/sql/SqlClient";

import { codeModeThreadDirs, legacyCodeModeThreadDirs } from "./codeModePaths.ts";
import {
  CODE_MODE_STATE_GLOBAL_CAP_BYTES,
  cleanupThreadState,
  codeModeStateUsage,
  enforceGlobalStateBlobCap,
  idleThreadsWithState,
  sweepOrphanBlobs,
  type CodeModeStateUsage,
} from "./CodeModeStateStore.ts";

const DAY_MS = 86_400_000;

/** Global disk ceilings across all code-mode threads, evicting oldest idle threads first. */
export const CODE_MODE_SPILLS_GLOBAL_CAP_BYTES = 256 * 1024 * 1024;
export const CODE_MODE_MEDIA_GLOBAL_CAP_BYTES = 512 * 1024 * 1024;

export interface CodeModeThreadCandidate {
  readonly threadId: ThreadId;
  /** Epoch ms of last thread activity, settlement, or archive. */
  readonly idleAtMs: number;
  /** True when the thread has active runs, pending work, or an active code-mode exec. */
  readonly active: boolean;
}

interface SweepCodeModeArtifactsInput {
  readonly stateDir: string;
  readonly now: number;
  /** Idle retention window in days, or `null` when age-based deletion is off or grace-delayed. */
  readonly afterDays: number | null;
  readonly candidates: ReadonlyArray<CodeModeThreadCandidate>;
  /** Must route through `CodeModeDirs.cleanupThread` so its directory cache stays coherent. */
  readonly cleanupThread: (threadId: ThreadId) => Effect.Effect<void, PlatformError>;
  /** Live recheck immediately before evicting a thread's directories, subdir files, or state blobs. */
  readonly isThreadActive?: (threadId: ThreadId) => Effect.Effect<boolean>;
  /** Optional live check before each age-based eviction; returning `false` halts further age evictions (cap passes remain independent). */
  readonly isAgeEvictionEnabled?: () => Effect.Effect<boolean>;
  /** When `false`, skips global spills, media, and state-blob cap passes (e.g. during grace delay). */
  readonly enforceCaps?: boolean;
  readonly spillsCapBytes?: number;
  readonly mediaCapBytes?: number;
  readonly stateCapBytes?: number;
}

interface SweepCodeModeArtifactsResult {
  readonly usage: CodeModeStateUsage;
  readonly removed: {
    readonly bytes: number;
    readonly threads: number;
    readonly files: number;
    readonly blobs: number;
  };
  readonly orphanBlobBytes: number;
  readonly metrics: {
    readonly ageSpillsBytes: number;
    readonly capSpillsBytes: number;
    readonly ageMediaBytes: number;
    readonly capMediaBytes: number;
    readonly ageJournalBytes: number;
    readonly capStateBytes: number;
    readonly orphanBlobBytes: number;
  };
}

interface TreeUsage {
  files: number;
  bytes: number;
}

const measureTree = Effect.fn("CodeModeCleanup.measureTree")(function* (
  target: string,
  total: TreeUsage,
): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stat = yield* fs.lstat(target).pipe(Effect.option);
  if (stat._tag === "None" || stat.value.type === "SymbolicLink") return;
  if (stat.value.type === "File") {
    total.files += 1;
    total.bytes += Number(stat.value.size);
    return;
  }
  if (stat.value.type === "Directory") {
    const entries = yield* fs.readDirectory(target).pipe(Effect.orElseSucceed(() => []));
    for (const name of entries) {
      yield* measureTree(path.join(target, name), total);
    }
  }
});

const measurePaths = Effect.fn("CodeModeCleanup.measurePaths")(function* (
  targets: ReadonlyArray<string>,
): Effect.fn.Return<TreeUsage, never, FileSystem.FileSystem | Path.Path> {
  const total: TreeUsage = { files: 0, bytes: 0 };
  for (const target of targets) {
    yield* measureTree(target, total);
  }
  return total;
});

/** Removes only children inside `targetDir`, leaving the directory itself intact for `CodeModeDirs`. */
const emptyDirectoryContents = Effect.fn("CodeModeCleanup.emptyDirectoryContents")(function* (
  targetDir: string,
): Effect.fn.Return<void, PlatformError, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stat = yield* fs
    .lstat(targetDir)
    .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined));
  if (stat === undefined || stat.type !== "Directory") return;
  const entries = yield* fs
    .readDirectory(targetDir)
    .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([] as string[])));
  for (const name of entries) {
    yield* fs.remove(path.join(targetDir, name), { recursive: true, force: true });
  }
});

/**
 * Sweeps idle code-mode artifacts past `afterDays`, enforces global spills (256 MiB), media
 * (512 MiB), and state blob (512 MiB) caps oldest-idle-first, and sweeps orphaned blobs.
 */
export const sweepCodeModeArtifacts = Effect.fn("CodeModeCleanup.sweep")(function* (
  input: SweepCodeModeArtifactsInput,
) {
  const sql = yield* SqlClient.SqlClient;
  const enforceCaps = input.enforceCaps !== false;
  const spillsCapBytes = input.spillsCapBytes ?? CODE_MODE_SPILLS_GLOBAL_CAP_BYTES;
  const mediaCapBytes = input.mediaCapBytes ?? CODE_MODE_MEDIA_GLOBAL_CAP_BYTES;
  const stateCapBytes = input.stateCapBytes ?? CODE_MODE_STATE_GLOBAL_CAP_BYTES;

  const activeSet = new Set(
    input.candidates.filter((candidate) => candidate.active).map((candidate) => candidate.threadId),
  );
  const checkThreadActive = Effect.fnUntraced(function* (threadId: ThreadId) {
    if (activeSet.has(threadId)) return true;
    if (input.isThreadActive === undefined) return false;
    return yield* input.isThreadActive(threadId);
  });
  const threadsWithState = new Set(
    (yield* sql<{ readonly thread_id: ThreadId }>`
      SELECT DISTINCT thread_id FROM code_mode_calls
    `)
      .map((row) => row.thread_id)
      .filter((threadId): threadId is ThreadId => typeof threadId === "string"),
  );

  interface MeasuredCandidate {
    readonly candidate: CodeModeThreadCandidate;
    readonly spills: TreeUsage;
    readonly media: TreeUsage;
    readonly mcpDocs: TreeUsage;
  }

  const measured: Array<MeasuredCandidate> = [];
  let totalSpillsBytes = 0;
  let totalMediaBytes = 0;
  for (const candidate of input.candidates) {
    const dirs = codeModeThreadDirs(input.stateDir, candidate.threadId);
    const legacy = legacyCodeModeThreadDirs(input.stateDir, candidate.threadId);
    const spills = yield* measurePaths([dirs.spills, legacy.spills]);
    const media = yield* measurePaths([dirs.media, legacy.media]);
    const mcpDocs = yield* measurePaths([dirs.mcpDocs, legacy.mcpDocs]);
    totalSpillsBytes += spills.bytes;
    totalMediaBytes += media.bytes;
    measured.push({ candidate, spills, media, mcpDocs });
  }

  const evaluatedCandidateIds = new Set(measured.map((entry) => entry.candidate.threadId));
  const evictedDirThreads = new Set<ThreadId>();
  const evictedSpillsThreads = new Set<ThreadId>();
  const evictedMediaThreads = new Set<ThreadId>();
  const evictedAnyThreads = new Set<ThreadId>();
  let filesRemoved = 0;
  let blobsRemoved = 0;
  let ageSpillsBytes = 0;
  let capSpillsBytes = 0;
  let ageMediaBytes = 0;
  let capMediaBytes = 0;
  let ageJournalBytes = 0;
  let capStateBytes = 0;

  const evictDirsForAge = Effect.fnUntraced(function* (entry: MeasuredCandidate) {
    const threadId = entry.candidate.threadId;
    if (evictedDirThreads.has(threadId)) return;
    if (input.isAgeEvictionEnabled !== undefined && !(yield* input.isAgeEvictionEnabled())) return;
    if (yield* checkThreadActive(threadId)) return;
    const removed = yield* input.cleanupThread(threadId).pipe(
      Effect.as(true),
      Effect.catch((error) =>
        Effect.logWarning("code mode thread directory cleanup failed", { threadId, error }).pipe(
          Effect.as(false),
        ),
      ),
    );
    if (!removed) return;
    evictedDirThreads.add(threadId);
    evictedSpillsThreads.add(threadId);
    evictedMediaThreads.add(threadId);
    evictedAnyThreads.add(threadId);
    totalSpillsBytes = Math.max(0, totalSpillsBytes - entry.spills.bytes);
    totalMediaBytes = Math.max(0, totalMediaBytes - entry.media.bytes);
    filesRemoved += entry.spills.files + entry.media.files + entry.mcpDocs.files;
    ageSpillsBytes += entry.spills.bytes + entry.mcpDocs.bytes;
    ageMediaBytes += entry.media.bytes;
  });

  const evictSubdirForCap = Effect.fnUntraced(function* (
    entry: MeasuredCandidate,
    kind: "spills" | "media",
  ) {
    const threadId = entry.candidate.threadId;
    const evictedKindThreads = kind === "spills" ? evictedSpillsThreads : evictedMediaThreads;
    const usage = kind === "spills" ? entry.spills : entry.media;
    if (evictedDirThreads.has(threadId) || evictedKindThreads.has(threadId) || usage.bytes === 0) {
      return;
    }
    if (yield* checkThreadActive(threadId)) return;
    const dirs = codeModeThreadDirs(input.stateDir, threadId);
    const legacy = legacyCodeModeThreadDirs(input.stateDir, threadId);
    const emptied = yield* emptyDirectoryContents(dirs[kind]).pipe(
      Effect.andThen(emptyDirectoryContents(legacy[kind])),
      Effect.as(true),
      Effect.catch((error) =>
        Effect.logWarning("code mode cap eviction failed", { threadId, kind, error }).pipe(
          Effect.as(false),
        ),
      ),
    );
    if (!emptied) return;
    evictedKindThreads.add(threadId);
    evictedAnyThreads.add(threadId);
    filesRemoved += usage.files;
    if (kind === "spills") {
      totalSpillsBytes = Math.max(0, totalSpillsBytes - usage.bytes);
      capSpillsBytes += usage.bytes;
    } else {
      totalMediaBytes = Math.max(0, totalMediaBytes - usage.bytes);
      capMediaBytes += usage.bytes;
    }
  });

  const evictStateForAge = Effect.fnUntraced(function* (threadId: ThreadId) {
    if (!threadsWithState.has(threadId)) return;
    if (input.isAgeEvictionEnabled !== undefined && !(yield* input.isAgeEvictionEnabled())) return;
    if (yield* checkThreadActive(threadId)) return;
    const before = yield* codeModeStateUsage();
    const cleaned = yield* cleanupThreadState(threadId).pipe(
      Effect.as(true),
      Effect.catch((error) =>
        Effect.logWarning("code mode state cleanup failed", { threadId, error }).pipe(
          Effect.as(false),
        ),
      ),
    );
    if (!cleaned) return;
    const after = yield* codeModeStateUsage();
    threadsWithState.delete(threadId);
    evictedAnyThreads.add(threadId);
    ageJournalBytes += Math.max(0, before.bytes - after.bytes);
    blobsRemoved += Math.max(0, before.blobs - after.blobs);
  });

  if (input.afterDays !== null) {
    const cutoffMs = input.now - input.afterDays * DAY_MS;
    const cutoffIso = DateTime.formatIso(DateTime.makeUnsafe(cutoffMs));
    for (const entry of measured) {
      if (entry.candidate.active || entry.candidate.idleAtMs >= cutoffMs) continue;
      if (entry.spills.files + entry.media.files + entry.mcpDocs.files > 0) {
        yield* evictDirsForAge(entry);
      }
      yield* evictStateForAge(entry.candidate.threadId);
    }
    if (threadsWithState.size > 0) {
      for (const threadId of yield* idleThreadsWithState(cutoffIso)) {
        if (evaluatedCandidateIds.has(threadId) || activeSet.has(threadId)) continue;
        yield* evictStateForAge(threadId);
      }
    }
  }

  if (enforceCaps) {
    const idleOldestFirst = measured
      .filter((entry) => !entry.candidate.active)
      .toSorted(
        (left, right) =>
          left.candidate.idleAtMs - right.candidate.idleAtMs ||
          left.candidate.threadId.localeCompare(right.candidate.threadId),
      );

    if (totalSpillsBytes > spillsCapBytes) {
      for (const entry of idleOldestFirst) {
        if (totalSpillsBytes <= spillsCapBytes) break;
        if (
          evictedDirThreads.has(entry.candidate.threadId) ||
          evictedSpillsThreads.has(entry.candidate.threadId) ||
          entry.spills.bytes === 0
        ) {
          continue;
        }
        yield* evictSubdirForCap(entry, "spills");
      }
    }

    if (totalMediaBytes > mediaCapBytes) {
      for (const entry of idleOldestFirst) {
        if (totalMediaBytes <= mediaCapBytes) break;
        if (
          evictedDirThreads.has(entry.candidate.threadId) ||
          evictedMediaThreads.has(entry.candidate.threadId) ||
          entry.media.bytes === 0
        ) {
          continue;
        }
        yield* evictSubdirForCap(entry, "media");
      }
    }

    const stateCap = yield* enforceGlobalStateBlobCap({
      maxBytes: stateCapBytes,
      isThreadActive: checkThreadActive,
    });
    capStateBytes += stateCap.bytesFreed;
    blobsRemoved += stateCap.blobsRemoved;
    for (const threadId of stateCap.evictedThreadIds) {
      evictedAnyThreads.add(threadId);
    }
  }

  const orphans = yield* sweepOrphanBlobs();
  const usage = yield* codeModeStateUsage();
  const removedBytes =
    ageSpillsBytes +
    capSpillsBytes +
    ageMediaBytes +
    capMediaBytes +
    ageJournalBytes +
    capStateBytes;

  return {
    usage,
    removed: {
      bytes: removedBytes,
      threads: evictedAnyThreads.size,
      files: filesRemoved,
      blobs: blobsRemoved,
    },
    orphanBlobBytes: orphans.bytes,
    metrics: {
      ageSpillsBytes,
      capSpillsBytes,
      ageMediaBytes,
      capMediaBytes,
      ageJournalBytes,
      capStateBytes,
      orphanBlobBytes: orphans.bytes,
    },
  } satisfies SweepCodeModeArtifactsResult;
});
