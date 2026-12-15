import { DatabaseReclaimError, type DatabaseStorageStatus } from "@onicode/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SqlClient from "effect/sql/SqlClient";

import { resolveHostCliCommand } from "../cli/invocation.ts";
import * as ServerConfig from "../config.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DatabaseMaintenance from "./DatabaseMaintenance.ts";
import { forkParked } from "../serverActivation.ts";

// Scale each 1-minute reclaim pass with the freelist (4 MiB up to 64 MiB at 4 KiB pages)
// while bounding wall-clock execution per pass so foreground work is never stalled.
const RECLAIM_MIN_PAGES_PER_PASS = 1024;
const RECLAIM_MAX_PAGES_PER_PASS = 16_384;
const RECLAIM_MAX_DURATION_MS = 50;
export const RECLAIM_CHUNK_PAGES = 256;
const RECLAIM_MAX_DURATION_NS = BigInt(RECLAIM_MAX_DURATION_MS) * 1_000_000n;
const COMPACTION_INTERVAL = Duration.hours(6);
const RECLAIM_BLOCKED_REPORT_INTERVAL_NS =
  BigInt(Duration.toMillis(COMPACTION_INTERVAL)) * 1_000_000n;

export function computeReclaimPageBudget(freelistCount: number): number {
  if (freelistCount <= 0) return 0;
  const scaled = Math.ceil(freelistCount / 4);
  return Math.min(
    freelistCount,
    RECLAIM_MAX_PAGES_PER_PASS,
    Math.max(RECLAIM_MIN_PAGES_PER_PASS, scaled),
  );
}

export interface DatabaseStorageMetrics {
  /** Called after each online incremental_vacuum pass that returns pages to the filesystem. */
  readonly onReclaimedBytes?: ((bytes: number) => void) | undefined;
}

/** Optional telemetry hook; defaults to no-ops so callers do not require extra layer wiring. */
export const DatabaseStorageMetricsRef = Context.Reference<DatabaseStorageMetrics>(
  "onicode/persistence/DatabaseStorage/Metrics",
  { defaultValue: () => ({}) },
);

export class DatabaseStorage extends Context.Service<
  DatabaseStorage,
  {
    /** Return free pages to the filesystem on databases with incremental auto_vacuum. */
    readonly reclaim: Effect.Effect<void>;
    /** Current file accounting, re-published after each maintenance pass. Null until first read. */
    readonly status: Stream.Stream<DatabaseStorageStatus | null>;
    /** Checks free space, then stops the server; its shutdown runs the offline repair. */
    readonly requestReclaim: Effect.Effect<void, DatabaseReclaimError>;
  }
>()("onicode/persistence/DatabaseStorage") {}

/** Stops this server so its desktop app or background service starts it again; null when run by hand. */
export const ServerRestart = Context.Reference<Effect.Effect<void> | null>(
  "onicode/persistence/DatabaseStorage/ServerRestart",
  { defaultValue: () => null },
);

const formatGiB = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GiB`;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const statusRef = yield* SubscriptionRef.make<DatabaseStorageStatus | null>(null);
  const settingsService = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const restart = yield* ServerRestart;
  const pending = yield* DatabaseMaintenance.ReclaimOnExit;
  const failure = DatabaseMaintenance.reclaimFailurePath(path, config.dbPath);
  let reclaimFailure = Option.getOrUndefined(yield* fs.readFileString(failure).pipe(Effect.option));

  // The notice shows host-shell quoting verbatim; desktop needs its launcher because onicode is absent from PATH.
  const { command: compactCommand } = yield* resolveHostCliCommand("doctor", [
    "--base-dir",
    config.baseDir,
  ]);
  // doctor --base-dir targets userdata, not implicit dev homes; suppress status to avoid touching the live install.
  const doctorTargetsThisDatabase =
    path.resolve(config.dbPath) ===
    path.resolve(config.baseDir, "userdata", path.basename(config.dbPath));
  const openedFile =
    restart && pending && doctorTargetsThisDatabase
      ? yield* fs.stat(config.dbPath).pipe(Effect.orElseSucceed(() => null))
      : null;
  // Only VACUUM changes these, and doctor refuses to VACUUM while a server has the database open.
  let layout:
    | {
        readonly pageSize: number;
        readonly autoVacuum: number;
        readonly incrementalVacuum: boolean;
      }
    | undefined;
  const readLayout = Effect.suspend(() =>
    layout !== undefined
      ? Effect.succeed(layout)
      : Effect.gen(function* () {
          const size = yield* sql<{ readonly page_size: number }>`PRAGMA page_size`;
          const mode = yield* sql<{ readonly auto_vacuum: number }>`PRAGMA auto_vacuum`;
          const autoVacuum = mode[0]?.auto_vacuum ?? 0;
          layout = {
            pageSize: size[0]?.page_size ?? 0,
            autoVacuum,
            incrementalVacuum: autoVacuum === 2,
          };
          return layout;
        }),
  );
  const readPages = Effect.gen(function* () {
    const { pageSize, incrementalVacuum } = yield* readLayout;
    const pages = yield* sql<{ readonly page_count: number }>`PRAGMA page_count`;
    const free = yield* sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`;
    return {
      databaseBytes: (pages[0]?.page_count ?? 0) * pageSize,
      reclaimableBytes: (free[0]?.freelist_count ?? 0) * pageSize,
      incrementalVacuum,
    };
  });
  const publishStatus = Effect.gen(function* () {
    if (!doctorTargetsThisDatabase) return;
    const { databaseBytes, reclaimableBytes, incrementalVacuum } = yield* readPages;
    const next: DatabaseStorageStatus = {
      databaseBytes,
      reclaimableBytes,
      incrementalVacuumEnabled: incrementalVacuum,
      compactCommand,
      canReclaim: openedFile !== null,
      ...(reclaimFailure === undefined ? {} : { reclaimFailure }),
    };
    // Every set reaches each open Storage page; most passes change nothing.
    if (!Equal.equals(yield* SubscriptionRef.get(statusRef), next)) {
      yield* SubscriptionRef.set(statusRef, next);
    }
  }).pipe(
    Effect.catch((cause) => Effect.logWarning("Database storage inspection failed", { cause })),
  );

  const reclaimLock = yield* Semaphore.make(1);
  let lastBlockedScheduledReportNanos: bigint | undefined;

  const reclaimWithTrigger = (trigger: "scheduled" | "backfill") =>
    reclaimLock.withPermits(1)(
      Effect.suspend(() => {
        let reclaimedPages = 0;
        let reclaimedBytes = 0;
        let reclaimBlockedReason: "auto_vacuum_none" | undefined;
        let blockedReclaimableBytes = 0;
        return Effect.gen(function* () {
          const currentLayout = yield* readLayout;
          if (!currentLayout.incrementalVacuum) {
            if (currentLayout.autoVacuum === 0) {
              const freeRows = yield* sql<{ readonly freelist_count: number }>`
                PRAGMA freelist_count
              `;
              blockedReclaimableBytes = (freeRows[0]?.freelist_count ?? 0) * currentLayout.pageSize;
              if (blockedReclaimableBytes > 0) {
                reclaimBlockedReason = "auto_vacuum_none";
                const nowNanos = yield* Clock.monotonicTimeNanos;
                const shouldReport =
                  trigger === "backfill" ||
                  lastBlockedScheduledReportNanos === undefined ||
                  nowNanos - lastBlockedScheduledReportNanos >= RECLAIM_BLOCKED_REPORT_INTERVAL_NS;
                if (shouldReport) {
                  if (trigger === "scheduled") {
                    lastBlockedScheduledReportNanos = nowNanos;
                  }
                  yield* FeatureMetrics.count(FeatureMetrics.storageReclaimBlocked, {
                    reason: "auto_vacuum_none",
                    trigger,
                  });
                  yield* Effect.logInfo(
                    "Database space reclamation blocked because auto_vacuum is disabled; offline compaction required",
                    {
                      autoVacuum: currentLayout.autoVacuum,
                      reclaimableBytes: blockedReclaimableBytes,
                      compactCommand,
                      trigger,
                    },
                  );
                }
              }
            }
            return;
          }
          const metrics = yield* DatabaseStorageMetricsRef;
          const initialFreeRows = yield* sql<{ readonly freelist_count: number }>`
            PRAGMA freelist_count
          `;
          let remainingFree = initialFreeRows[0]?.freelist_count ?? 0;
          const targetPages = computeReclaimPageBudget(remainingFree);
          if (targetPages <= 0) return;

          const passStarted = yield* Clock.monotonicTimeNanos;
          let steppedPages = 0;
          // Execute multi-page incremental_vacuum chunks under writer ownership (NodeSqliteClient
          // steps bounded PRAGMA incremental_vacuum(N) to completion) and measure true file shrinkage
          // via page_count before/after each chunk while keeping freelist step budgets separate.
          while (steppedPages < targetPages && remainingFree > 0) {
            if (
              steppedPages > 0 &&
              (yield* Clock.monotonicTimeNanos) - passStarted >= RECLAIM_MAX_DURATION_NS
            ) {
              break;
            }
            const chunkResult = yield* sql.withTransaction(
              Effect.gen(function* () {
                const beforePages =
                  (yield* sql<{ readonly page_count: number }>`PRAGMA page_count`)[0]?.page_count ??
                  0;
                const beforeFree =
                  (yield* sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`)[0]
                    ?.freelist_count ?? 0;
                const chunkSteps = Math.min(
                  RECLAIM_CHUNK_PAGES,
                  targetPages - steppedPages,
                  beforeFree,
                );
                if (chunkSteps <= 0) {
                  return { stepped: 0, pagesFreed: 0, remainingFree: beforeFree };
                }
                yield* sql.unsafe(`PRAGMA incremental_vacuum(${chunkSteps})`);
                const afterPages =
                  (yield* sql<{ readonly page_count: number }>`PRAGMA page_count`)[0]?.page_count ??
                  0;
                const afterFree =
                  (yield* sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`)[0]
                    ?.freelist_count ?? 0;
                return {
                  stepped: chunkSteps,
                  pagesFreed: Math.max(0, beforePages - afterPages),
                  remainingFree: afterFree,
                };
              }),
            );
            steppedPages += chunkResult.stepped;
            reclaimedPages += chunkResult.pagesFreed;
            reclaimedBytes = reclaimedPages * currentLayout.pageSize;
            remainingFree = chunkResult.remainingFree;
            yield* Effect.yieldNow;
            if (chunkResult.stepped === 0) break;
          }
          if (reclaimedBytes > 0) {
            metrics.onReclaimedBytes?.(reclaimedBytes);
            yield* FeatureMetrics.sample(FeatureMetrics.storageReclaimedBytes, reclaimedBytes, {
              trigger,
            });
          }
        }).pipe(
          Effect.ensuring(
            Effect.suspend(() =>
              Effect.annotateCurrentSpan({
                "db.reclaimed_pages": reclaimedPages,
                "db.reclaimed_bytes": reclaimedBytes,
                ...(reclaimBlockedReason === undefined
                  ? {}
                  : {
                      "db.reclaim_blocked_reason": reclaimBlockedReason,
                      "db.reclaimable_bytes": blockedReclaimableBytes,
                    }),
              }),
            ),
          ),
          Effect.catch((cause) =>
            Effect.logWarning("Database space reclamation failed", { cause }),
          ),
          // The pass owns the span; tracing each page's PRAGMAs floods the server trace.
          Effect.withTracerEnabled(false),
          Effect.withSpan("DatabaseStorage.reclaim"),
        );
      }),
    );

  const reclaim = reclaimWithTrigger("scheduled");

  // Even a pass that deletes nothing scans the event store. Persist completion
  // so restarting does not trigger another scan before the six-hour interval.
  // Versioned: a stamp from before passes purged deleted threads must not delay the first purge.
  const compactedAtPath = path.join(path.dirname(config.dbPath), "compacted-at-v2");
  const compact = Effect.gen(function* () {
    let sliceStarted = yield* Clock.monotonicTimeNanos;
    const betweenPages = Effect.gen(function* () {
      const elapsed = (yield* Clock.monotonicTimeNanos) - sliceStarted;
      if (elapsed < 25_000_000n) return;
      // Keep background maintenance at 10% duty, including pages that exceed the budget.
      yield* Effect.sleep((Number(elapsed) / 1_000_000) * 9);
      sliceStarted = yield* Clock.monotonicTimeNanos;
    });
    const coldPayloadsAfterDays = Option.isSome(settingsService)
      ? yield* settingsService.value.getSettings.pipe(
          Effect.map((settings) => settings.storageCleanup.coldPayloadsAfterDays),
          Effect.orElseSucceed(() => null),
        )
      : undefined;
    const result = yield* maintenance.pruneEventStore(
      betweenPages,
      coldPayloadsAfterDays === undefined ? undefined : { coldPayloadsAfterDays },
    );
    if (
      result.compactedColdTurnItemCount > 0 ||
      result.compactedColdNodeCount > 0 ||
      result.deletedOrphanColdChunkCount > 0 ||
      result.deletedEventCount > 0 ||
      result.deletedReceiptCount > 0 ||
      result.purgedRowCount > 0
    ) {
      yield* reclaimWithTrigger("backfill");
    }
    const completedAt = yield* Clock.currentTimeMillis;
    yield* fs.writeFileString(compactedAtPath, String(completedAt)).pipe(Effect.ignore);
    if (
      result.deletedEventCount > 0 ||
      result.deletedReceiptCount > 0 ||
      result.purgedRowCount > 0 ||
      result.compactedColdTurnItemCount > 0 ||
      result.compactedColdNodeCount > 0 ||
      result.deletedOrphanColdChunkCount > 0
    ) {
      yield* Effect.logInfo("Compacted orchestration history", result);
    }
  }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Orchestration history compaction failed", { cause }),
    ),
  );
  const lastCompactedAt = yield* fs.readFileString(compactedAtPath).pipe(
    Effect.map(Number),
    Effect.orElseSucceed(() => Number.NaN),
  );
  const intervalMs = Duration.toMillis(COMPACTION_INTERVAL);
  const untilDueMs = Number.isFinite(lastCompactedAt)
    ? lastCompactedAt + intervalMs - (yield* Clock.currentTimeMillis)
    : 0;
  const firstCompactionDelay = Duration.millis(
    Math.min(intervalMs, Math.max(Duration.toMillis(Duration.minutes(1)), untilDueMs)),
  );

  yield* forkParked(
    Effect.sleep(firstCompactionDelay).pipe(
      Effect.andThen(
        compact.pipe(
          Effect.andThen(publishStatus),
          Effect.repeat(Schedule.spaced(COMPACTION_INTERVAL)),
        ),
      ),
    ),
  );
  yield* forkParked(
    publishStatus.pipe(
      Effect.andThen(Effect.sleep("1 minute")),
      Effect.andThen(
        reclaim.pipe(Effect.andThen(publishStatus), Effect.repeat(Schedule.spaced("1 minute"))),
      ),
    ),
  );

  const requestReclaim = Effect.gen(function* () {
    if (restart === null || pending === null || openedFile === null) {
      return yield* new DatabaseReclaimError({
        reason: `Stop Onicode on this machine, then run: ${compactCommand}`,
      });
    }
    // Only databases without automatic shrinking need it; a stale dialog can ask after another client's repair.
    const { autoVacuum, databaseBytes, reclaimableBytes } =
      yield* DatabaseMaintenance.readStorage.pipe(Effect.provideService(SqlClient.SqlClient, sql));
    if (autoVacuum !== 0) {
      return yield* new DatabaseReclaimError({
        reason: "This database already shrinks on its own. Nothing to reclaim.",
      });
    }
    yield* DatabaseMaintenance.checkReclaimSpace(
      config.dbPath,
      databaseBytes - reclaimableBytes,
    ).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
    if (!DatabaseMaintenance.sameDatabase(openedFile, yield* fs.stat(config.dbPath))) {
      return yield* new DatabaseReclaimError({
        reason: "The database changed. Restart Onicode and try again.",
      });
    }
    yield* fs.remove(failure, { force: true });
    reclaimFailure = undefined;
    yield* publishStatus;
    const requestedAt = yield* Clock.monotonicTimeNanos;
    yield* Deferred.succeed(pending, { file: openedFile, requestedAt, restart });
    yield* Effect.logInfo("Restarting to reclaim database space");
  }).pipe(
    Effect.mapError((cause) => {
      if (cause._tag === "DatabaseReclaimError") return cause;
      if (cause._tag === "DiskSpaceCheckError") {
        return new DatabaseReclaimError({ reason: cause.message });
      }
      if (cause._tag === "DatabaseInsufficientSpaceError") {
        return new DatabaseReclaimError({
          reason: `Reclaiming needs ${formatGiB(cause.neededBytes)} of free disk space on this machine. ${formatGiB(cause.freeBytes)} is free.`,
        });
      }
      return new DatabaseReclaimError({ reason: "Could not prepare the repair. Try again." });
    }),
    Effect.withSpan("DatabaseStorage.requestReclaim"),
  );

  return DatabaseStorage.of({
    reclaim,
    status: SubscriptionRef.changes(statusRef),
    requestReclaim,
  });
});

export const layer = Layer.effect(DatabaseStorage, make);
