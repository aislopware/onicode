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

/**
 * Sweeps idle code-mode artifacts past `afterDays`, enforces global spills (256 MiB), media
 * (512 MiB), and state blob (512 MiB) caps oldest-idle-first, and sweeps orphaned blobs.
 */
export const sweepCodeModeArtifacts = Effect.fn("CodeModeCleanup.sweep")(function* (
  input: SweepCodeModeArtifactsInput,
) {
  const sql = yield* SqlClient.SqlClient;
  const spillsCapBytes = input.spillsCapBytes ?? CODE_MODE_SPILLS_GLOBAL_CAP_BYTES;
  const mediaCapBytes = input.mediaCapBytes ?? CODE_MODE_MEDIA_GLOBAL_CAP_BYTES;
  const stateCapBytes = input.stateCapBytes ?? CODE_MODE_STATE_GLOBAL_CAP_BYTES;

  const activeSet = new Set(
    input.candidates.filter((candidate) => candidate.active).map((candidate) => candidate.threadId),
  );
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

  const evictedDirThreads = new Set<ThreadId>();
  const evictedAnyThreads = new Set<ThreadId>();
  let filesRemoved = 0;
  let blobsRemoved = 0;
  let ageSpillsBytes = 0;
  let capSpillsBytes = 0;
  let ageMediaBytes = 0;
  let capMediaBytes = 0;
  let ageJournalBytes = 0;
  let capStateBytes = 0;

  const evictDirs = Effect.fnUntraced(function* (entry: MeasuredCandidate, reason: "age" | "cap") {
    if (evictedDirThreads.has(entry.candidate.threadId)) return;
    yield* input.cleanupThread(entry.candidate.threadId);
    evictedDirThreads.add(entry.candidate.threadId);
    evictedAnyThreads.add(entry.candidate.threadId);
    totalSpillsBytes = Math.max(0, totalSpillsBytes - entry.spills.bytes);
    totalMediaBytes = Math.max(0, totalMediaBytes - entry.media.bytes);
    filesRemoved += entry.spills.files + entry.media.files + entry.mcpDocs.files;
    if (reason === "age") {
      ageSpillsBytes += entry.spills.bytes + entry.mcpDocs.bytes;
      ageMediaBytes += entry.media.bytes;
    } else {
      capSpillsBytes += entry.spills.bytes + entry.mcpDocs.bytes;
      capMediaBytes += entry.media.bytes;
    }
  });

  const evictStateForAge = Effect.fnUntraced(function* (threadId: ThreadId) {
    if (!threadsWithState.has(threadId)) return;
    const before = yield* codeModeStateUsage();
    yield* cleanupThreadState(threadId);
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
        yield* evictDirs(entry, "age");
      }
      yield* evictStateForAge(entry.candidate.threadId);
    }
    if (threadsWithState.size > 0) {
      for (const threadId of yield* idleThreadsWithState(cutoffIso)) {
        if (activeSet.has(threadId)) continue;
        yield* evictStateForAge(threadId);
      }
    }
  }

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
      if (evictedDirThreads.has(entry.candidate.threadId) || entry.spills.bytes === 0) continue;
      yield* evictDirs(entry, "cap");
    }
  }

  if (totalMediaBytes > mediaCapBytes) {
    for (const entry of idleOldestFirst) {
      if (totalMediaBytes <= mediaCapBytes) break;
      if (evictedDirThreads.has(entry.candidate.threadId) || entry.media.bytes === 0) continue;
      yield* evictDirs(entry, "cap");
    }
  }

  const stateCap = yield* enforceGlobalStateBlobCap({
    maxBytes: stateCapBytes,
    isThreadActive: (threadId) => Effect.succeed(activeSet.has(threadId)),
  });
  capStateBytes += stateCap.bytesFreed;
  blobsRemoved += stateCap.blobsRemoved;
  for (const threadId of stateCap.evictedThreadIds) {
    evictedAnyThreads.add(threadId);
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
