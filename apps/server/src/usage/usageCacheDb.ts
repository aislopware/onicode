// oxlint-disable effecttsgo/node-builtin-import -- Usage cache uses node:sqlite, node:zlib zstd, node:crypto, node:fs, and node:path for atomic WAL storage and verified JSON migration.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeZlib from "node:zlib";

import type { UsageProviderKind } from "@onicode/contracts";
import {
  totalTokens,
  type TranscriptUsageFormat,
  type UsageRecord,
  type UsageSpeed,
} from "@onicode/provider-core/server/usage";

import {
  ANTIGRAVITY_CACHE_FILE_NAME,
  ANTIGRAVITY_CACHE_VERSION,
  decodeAntigravityDatabasePayload,
  decodeAntigravityUsageCache,
  encodeAntigravityDatabasePayload,
  type CachedDatabase,
} from "../provider/Drivers/antigravityUsageReader.ts";
import {
  mergeUsageCopies,
  QUARTER_HOUR_MS,
  retiredSlotForTimestamp,
  smallestGrokCopy,
  type RetiredRollupEntry,
} from "./usageAggregation.ts";
import { promptBandFor } from "./usagePricing.ts";
import {
  decodeScanCache,
  LEGACY_SCAN_CACHE_FILE_NAMES,
  makeCachedFileBlobCodec,
  SCAN_CACHE_FILE_NAME,
  USAGE_SCAN_CACHE_VERSION,
  type CachedFile,
  type ScanCache,
} from "./usageScanCache.ts";

export const USAGE_CACHE_DB_FILE_NAME = "usage-cache.sqlite";
const USAGE_CACHE_SCHEMA_VERSION = 2;
export const MISSING_RETIRE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
export const RETIRED_BLOB_GRACE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Providers whose sessions span multiple transcript files and therefore stay raw rather than
 * retiring into `retired_rollup`. Excluded directly in SQL queries so missing files are never
 * repeatedly reloaded or counted as `skipped_ineligible`.
 */
export const RETIREMENT_EXCLUDED_PROVIDERS: readonly UsageProviderKind[] = ["codex"] as const;
const RETIREMENT_EXCLUDED_PROVIDER_SQL = RETIREMENT_EXCLUDED_PROVIDERS.map(() => "?").join(", ");

const CURRENT_SCAN_CACHE_JSON_VERSION = USAGE_SCAN_CACHE_VERSION;
const MIN_SCAN_CACHE_JSON_VERSION = 4;
const CURRENT_ANTIGRAVITY_CACHE_JSON_VERSION = ANTIGRAVITY_CACHE_VERSION;
const OPEN_BUSY_RETRY_DELAYS_MS = [25, 75, 150, 300] as const;

export interface UsageCacheOpenOptions {
  readonly busyTimeoutMs?: number;
  readonly retryDelaysMs?: readonly number[];
}

export type FormatMap = ReadonlyMap<UsageProviderKind, TranscriptUsageFormat<unknown>>;
export type MigrationOutcome = "migrated" | "mismatch" | "failed" | "skipped";

export interface StoredSourceAlias {
  readonly dir: string;
  readonly volumeId: string;
  readonly transcriptDirs?: Readonly<Record<string, string>> | undefined;
}

export interface StoredSourceRow {
  readonly sourceId: number;
  readonly provider: UsageProviderKind;
  readonly root: string;
  readonly volumeId: string | null;
  readonly coveredSince: number | null;
}

export interface LoadedActiveFiles {
  readonly files: ScanCache;
  readonly seqs: Map<string, number>;
  readonly fileSources: Map<
    string,
    { readonly provider: UsageProviderKind; readonly root: string }
  >;
  readonly complete: boolean;
  readonly maxSeq: number;
}

export interface WalkObservation {
  readonly provider: UsageProviderKind;
  readonly root: string;
  readonly walkedVolumeId: string | null;
  readonly presentPaths: ReadonlySet<string>;
  readonly fullWalk: boolean;
  readonly nowMs: number;
}

export interface SourceUpsertInput {
  readonly provider: UsageProviderKind;
  readonly root: string;
  readonly volumeId: string | null;
  readonly coveredSince?: number | null;
}

export interface DirtyFileUpsert {
  readonly path: string;
  readonly root: string;
  readonly entry: CachedFile;
  readonly seq: number;
}

export interface SeqUpdate {
  readonly path: string;
  readonly provider: UsageProviderKind;
  readonly seq: number;
}

export interface UsageCacheCommitBatch {
  readonly formats: FormatMap;
  readonly nowMs: number;
  readonly sources?: readonly SourceUpsertInput[];
  readonly sourceAliases?: ReadonlyMap<string, StoredSourceAlias>;
  readonly coveredSinceKeys?: ReadonlyMap<string, number>;
  readonly dirtyFiles?: readonly DirtyFileUpsert[];
  readonly deletedPaths?: ReadonlySet<string>;
  readonly dirtySeqs?: readonly SeqUpdate[];
  readonly walkObservations?: readonly WalkObservation[];
  /**
   * Optional caller-supplied map from active file path to its non-null `dedupeKey`s.
   * Lets retirement check live-key overlap without decompressing active `file_blob` rows.
   */
  readonly liveDedupeKeysByPath?: ReadonlyMap<string, readonly string[]>;
  readonly retentionCutoffMs?: number;
  readonly runMaintenance?: boolean;
}

export interface UsageCacheCommitResult {
  readonly changed: boolean;
  readonly previousRevision: string;
  readonly revision: string;
  readonly retiredRevision: string;
  readonly expiredRollups: boolean;
  readonly retiredPaths: readonly string[];
  readonly retiredCount: number;
  readonly purgedCount: number;
  readonly skippedUnmountedCount: number;
  readonly skippedIneligibleCount: number;
}

export interface RetiredSnapshotDirQuery {
  readonly provider: UsageProviderKind;
  readonly root: string;
}

export interface RetiredSnapshotQuery {
  readonly dirs: readonly (RetiredSnapshotDirQuery | null)[];
  readonly minSlot: number;
  readonly maxSlot: number;
  readonly candidateDedupeKeys: Iterable<string>;
}

export interface RetiredSnapshotResult {
  readonly revision: string;
  readonly retiredRevision: string;
  readonly rollupsByDir: readonly (readonly RetiredRollupEntry[])[];
  readonly retiredKeys: ReadonlySet<string>;
  readonly includedSourceIds: ReadonlySet<number>;
}

export interface CacheByteStats {
  readonly sqliteBytes: number;
  readonly retiredBlobBytes: number;
  readonly agyBlobBytes: number;
}

export interface ProviderModelTotals {
  readonly records: number;
  readonly uncachedInputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheCreationTokens: number;
  readonly cacheCreation1hTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly reportedCostUsd: number;
}

export interface MigrationParitySummary {
  readonly transcriptFiles: number;
  readonly transcriptRecords: number;
  readonly agyDatabases: number;
  readonly agyRecords: number;
  readonly byProviderModel: Readonly<Record<string, ProviderModelTotals>>;
}

export interface MigrationTestHooks {
  readonly corruptAfterImport?: (db: NodeSqlite.DatabaseSync) => void;
  readonly corruptAfterReopen?: (dbPath: string) => void;
}

export interface OpenUsageCacheOptions {
  readonly stateDir: string;
  readonly formats: FormatMap;
  readonly nowMs?: number;
  readonly openOptions?: UsageCacheOpenOptions;
  readonly testHooks?: MigrationTestHooks;
  readonly onWarning?: (message: string, details?: Readonly<Record<string, unknown>>) => void;
}

export type OpenUsageCacheResult =
  | {
      readonly mode: "sqlite";
      readonly db: UsageCacheDb;
      readonly outcome: MigrationOutcome | null;
      readonly warnings?: readonly string[];
    }
  | {
      readonly mode: "fallback-json";
      readonly db: null;
      readonly outcome: MigrationOutcome | null;
    };

/** Classifies transient SQLite lock/busy errors (must be retried, never quarantined). */
export function isSqliteBusyError(cause: unknown): boolean {
  if (typeof cause !== "object" || cause === null) return false;
  const err = cause as {
    readonly errcode?: unknown;
    readonly code?: unknown;
    readonly errstr?: unknown;
    readonly message?: unknown;
  };
  if (err.errcode === 5 || err.errcode === 6) return true;
  const text =
    `${String(err.code ?? "")} ${String(err.errstr ?? "")} ${String(err.message ?? "")}`.toLowerCase();
  return (
    text.includes("sqlite_busy") ||
    text.includes("sqlite_locked") ||
    text.includes("database is locked") ||
    text.includes("database is busy") ||
    text.includes("database table is locked")
  );
}

/** Classifies transient SQLite disk-full errors (must stay retryable, never quarantined). */
export function isSqliteFullError(cause: unknown): boolean {
  if (typeof cause !== "object" || cause === null) return false;
  const err = cause as {
    readonly errcode?: unknown;
    readonly code?: unknown;
    readonly errstr?: unknown;
    readonly message?: unknown;
  };
  if (err.errcode === 13) return true;
  const text =
    `${String(err.code ?? "")} ${String(err.errstr ?? "")} ${String(err.message ?? "")}`.toLowerCase();
  return text.includes("sqlite_full") || text.includes("database or disk is full");
}

/** Classifies transient SQLite write errors (busy/locked/full) that must retry without detaching. */
export function isSqliteTransientWriteError(cause: unknown): boolean {
  return isSqliteBusyError(cause) || isSqliteFullError(cause);
}

/** Classifies SQLite corruption or I/O errors that warrant quarantining the DB file. */
export function isSqliteCorruptionOrIoError(cause: unknown): boolean {
  if (isSqliteTransientWriteError(cause)) return false;
  if (typeof cause !== "object" || cause === null) return false;
  const err = cause as {
    readonly errcode?: unknown;
    readonly code?: unknown;
    readonly errstr?: unknown;
    readonly message?: unknown;
  };
  // SQLITE_IOERR (10), SQLITE_CORRUPT (11), SQLITE_NOTADB (26)
  if (err.errcode === 10 || err.errcode === 11 || err.errcode === 26) return true;
  const text =
    `${String(err.code ?? "")} ${String(err.errstr ?? "")} ${String(err.message ?? "")}`.toLowerCase();
  return (
    text.includes("sqlite_corrupt") ||
    text.includes("sqlite_notadb") ||
    text.includes("sqlite_ioerr") ||
    text.includes("database disk image is malformed") ||
    text.includes("file is not a database") ||
    text.includes("disk i/o error") ||
    text.includes("malformed")
  );
}

export function safeCloseUsageCacheDb(db: UsageCacheDb | null | undefined): void {
  try {
    db?.close();
  } catch {}
}

/**
 * Closes a handle (if open) and best-effort renames a corrupt `usage-cache.sqlite` and its
 * `-wal`/`-shm` sidecars to `.corrupt-<timestamp>` so subsequent boots recover cleanly.
 */
export function quarantineUsageCacheDb(
  dbPath: string,
  nowMs: number = 0,
  db?: UsageCacheDb | null,
): string | null {
  safeCloseUsageCacheDb(db);
  if (dbPath === ":memory:") return null;
  const suffix = `.corrupt-${Math.max(0, Math.trunc(nowMs))}`;
  let quarantinedPath: string | null = null;
  for (const sidecar of ["", "-wal", "-shm"]) {
    const src = `${dbPath}${sidecar}`;
    const dst = `${dbPath}${suffix}${sidecar}`;
    try {
      if (NodeFS.existsSync(src)) {
        NodeFS.renameSync(src, dst);
        if (sidecar === "") quarantinedPath = dst;
      }
    } catch {}
  }
  return quarantinedPath;
}

function sleepSyncMs(delayMs: number): void {
  if (delayMs <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
  } catch {}
}

function restrictSqliteFilePermissions(dbPath: string): void {
  if (dbPath === ":memory:") return;
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      NodeFS.chmodSync(`${dbPath}${suffix}`, 0o600);
    } catch {}
  }
}

/** Extracts the mount/device identifier from a `${dev}:${ino}` volume string or bare `dev`. */
export function volumeDeviceId(volumeId: string | null | undefined): string | null {
  if (volumeId === null || volumeId === undefined) return null;
  const trimmed = volumeId.trim();
  if (trimmed.length === 0) return null;
  const colon = trimmed.indexOf(":");
  const dev = colon === -1 ? trimmed : trimmed.slice(0, colon);
  return dev.length > 0 ? dev : null;
}

/** 128-bit truncated SHA-256 hash stored in `retired_key`. */
function hashRetiredDedupeKey(dedupeKey: string): Uint8Array {
  const digest = NodeCrypto.createHash("sha256").update(dedupeKey, "utf8").digest();
  return new Uint8Array(digest.buffer, digest.byteOffset, 16);
}

function isWithinNativePath(filePath: string, root: string): boolean {
  const relative = NodePath.relative(root, filePath);
  return (
    relative !== ".." && !relative.startsWith(`..${NodePath.sep}`) && !NodePath.isAbsolute(relative)
  );
}

function compressText(text: string): Uint8Array {
  return NodeZlib.zstdCompressSync(Buffer.from(text, "utf8"));
}

function decompressText(blob: Uint8Array): string {
  return NodeZlib.zstdDecompressSync(blob).toString("utf8");
}

function isUsageSpeed(value: unknown): value is UsageSpeed {
  return value === "standard" || value === "fast" || value === "ultrafast";
}

function addRecordToParity(
  byProviderModel: Map<
    string,
    {
      records: number;
      uncachedInputTokens: number;
      cachedInputTokens: number;
      cacheCreationTokens: number;
      cacheCreation1hTokens: number;
      outputTokens: number;
      reasoningTokens: number;
      reportedCostUsd: number;
    }
  >,
  record: UsageRecord,
): void {
  const key = `${record.provider}\0${record.model}`;
  let bucket = byProviderModel.get(key);
  if (bucket === undefined) {
    bucket = {
      records: 0,
      uncachedInputTokens: 0,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      cacheCreation1hTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      reportedCostUsd: 0,
    };
    byProviderModel.set(key, bucket);
  }
  bucket.records += 1;
  bucket.uncachedInputTokens += record.totals.uncachedInputTokens;
  bucket.cachedInputTokens += record.totals.cachedInputTokens;
  bucket.cacheCreationTokens += record.totals.cacheCreationTokens;
  bucket.cacheCreation1hTokens += record.cacheCreation1hTokens ?? 0;
  bucket.outputTokens += record.totals.outputTokens;
  bucket.reasoningTokens += record.totals.reasoningTokens;
  if (record.reportedCostUsd !== null && Number.isFinite(record.reportedCostUsd)) {
    bucket.reportedCostUsd += record.reportedCostUsd;
  }
}

function computeParityFromCaches(
  scanCache: ScanCache,
  agyDatabases: ReadonlyMap<string, CachedDatabase>,
): MigrationParitySummary {
  const byProviderModel = new Map<
    string,
    {
      records: number;
      uncachedInputTokens: number;
      cachedInputTokens: number;
      cacheCreationTokens: number;
      cacheCreation1hTokens: number;
      outputTokens: number;
      reasoningTokens: number;
      reportedCostUsd: number;
    }
  >();
  let transcriptRecords = 0;
  for (const entry of scanCache.values()) {
    for (const record of entry.records) {
      transcriptRecords += 1;
      addRecordToParity(byProviderModel, record);
    }
    for (const record of entry.tailRecords) {
      transcriptRecords += 1;
      addRecordToParity(byProviderModel, record);
    }
  }
  let agyRecords = 0;
  for (const entry of agyDatabases.values()) {
    if (entry.data === null) continue;
    for (const candidate of entry.data.candidates) {
      agyRecords += 1;
      addRecordToParity(byProviderModel, candidate.record);
    }
  }
  const sortedEntries: Record<string, ProviderModelTotals> = {};
  for (const key of [...byProviderModel.keys()].toSorted()) {
    sortedEntries[key] = byProviderModel.get(key)!;
  }
  return {
    transcriptFiles: scanCache.size,
    transcriptRecords,
    agyDatabases: agyDatabases.size,
    agyRecords,
    byProviderModel: sortedEntries,
  };
}

function compareMigrationParity(
  expected: MigrationParitySummary,
  actual: MigrationParitySummary,
): boolean {
  if (
    expected.transcriptFiles !== actual.transcriptFiles ||
    expected.transcriptRecords !== actual.transcriptRecords ||
    expected.agyDatabases !== actual.agyDatabases ||
    expected.agyRecords !== actual.agyRecords
  ) {
    return false;
  }
  const expectedKeys = Object.keys(expected.byProviderModel);
  const actualKeys = Object.keys(actual.byProviderModel);
  if (expectedKeys.length !== actualKeys.length) return false;
  for (const key of expectedKeys) {
    const a = expected.byProviderModel[key];
    const b = actual.byProviderModel[key];
    if (a === undefined || b === undefined) return false;
    if (
      a.records !== b.records ||
      a.uncachedInputTokens !== b.uncachedInputTokens ||
      a.cachedInputTokens !== b.cachedInputTokens ||
      a.cacheCreationTokens !== b.cacheCreationTokens ||
      a.cacheCreation1hTokens !== b.cacheCreation1hTokens ||
      a.outputTokens !== b.outputTokens ||
      a.reasoningTokens !== b.reasoningTokens
    ) {
      return false;
    }
    const tol = 1e-9 * Math.max(1, Math.abs(a.reportedCostUsd), Math.abs(b.reportedCostUsd));
    if (Math.abs(a.reportedCostUsd - b.reportedCostUsd) > tol) return false;
  }
  return true;
}

/**
 * Fast readonly peek of `meta.revision` when `meta.import_state === 'complete'`.
 * Used to validate `usage-summary-cache-v1.json` on startup without loading file blobs.
 */
export function readUsageCacheRevision(dbPath: string, busyTimeoutMs = 5000): string | null {
  if (!NodeFS.existsSync(dbPath)) return null;
  let db: NodeSqlite.DatabaseSync | undefined;
  try {
    db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true, allowExtension: false });
    db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(busyTimeoutMs))}`);
    const rows = db
      .prepare("SELECT key, value FROM meta WHERE key IN ('import_state', 'revision')")
      .all() as Array<{ readonly key?: unknown; readonly value?: unknown }>;
    let importState: string | null = null;
    let revision: string | null = null;
    for (const row of rows) {
      if (row.key === "import_state" && typeof row.value === "string") importState = row.value;
      if (row.key === "revision" && typeof row.value === "string") revision = row.value;
    }
    return importState === "complete" ? revision : null;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS source (
  source_id INTEGER PRIMARY KEY,
  provider TEXT NOT NULL,
  root TEXT NOT NULL,
  volume_id TEXT,
  covered_since INTEGER,
  UNIQUE(provider, root)
);
CREATE TABLE IF NOT EXISTS file (
  file_id INTEGER PRIMARY KEY,
  source_id INTEGER NOT NULL,
  path TEXT NOT NULL,
  size INTEGER,
  mtime_ms INTEGER,
  seq INTEGER NOT NULL,
  missing_since INTEGER,
  retired_at INTEGER,
  UNIQUE(source_id, path)
);
CREATE TABLE IF NOT EXISTS file_blob (
  file_id INTEGER PRIMARY KEY,
  data BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS agy_database (
  path TEXT PRIMARY KEY,
  root TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  data BLOB NOT NULL,
  gone_at INTEGER
);
CREATE TABLE IF NOT EXISTS retired_rollup (
  slot INTEGER NOT NULL,
  source_id INTEGER NOT NULL,
  model TEXT NOT NULL,
  rate_model TEXT NOT NULL,
  speed TEXT NOT NULL,
  prompt_band INTEGER NOT NULL,
  session TEXT NOT NULL,
  has_reported_cost INTEGER NOT NULL DEFAULT 0,
  input INTEGER NOT NULL,
  cache_read INTEGER NOT NULL,
  cache_write INTEGER NOT NULL,
  cache_write_1h INTEGER NOT NULL,
  output INTEGER NOT NULL,
  reasoning INTEGER NOT NULL,
  reported_cost REAL,
  records INTEGER NOT NULL,
  model_calls INTEGER NOT NULL,
  PRIMARY KEY (slot, source_id, model, rate_model, speed, prompt_band, session, has_reported_cost)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS retired_key (
  hash BLOB NOT NULL,
  source_id INTEGER NOT NULL,
  slot INTEGER NOT NULL,
  PRIMARY KEY (hash, source_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_file_retired_seq ON file (retired_at, seq);
CREATE INDEX IF NOT EXISTS idx_file_source_retired ON file (source_id, retired_at);
CREATE INDEX IF NOT EXISTS idx_agy_database_root ON agy_database (root);
`;

const EXPECTED_TABLES = [
  "meta",
  "source",
  "file",
  "file_blob",
  "agy_database",
  "retired_rollup",
  "retired_key",
] as const;

function isCurrentSchemaReady(db: NodeSqlite.DatabaseSync): boolean {
  const existingTables = new Set(
    (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
        readonly name?: unknown;
      }>
    )
      .map((row) => row.name)
      .filter((name): name is string => typeof name === "string"),
  );
  for (const table of EXPECTED_TABLES) {
    if (!existingTables.has(table)) return false;
  }
  const cols = new Set(
    (db.prepare("PRAGMA table_info(retired_key)").all() as Array<{ readonly name?: unknown }>)
      .map((row) => row.name)
      .filter((name): name is string => typeof name === "string"),
  );
  if (!cols.has("hash") || !cols.has("source_id") || !cols.has("slot")) return false;
  const idx = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_retired_key_slot'")
    .get();
  return idx !== undefined;
}

function migrateRetiredKeySchemaIfNeeded(db: NodeSqlite.DatabaseSync): void {
  const cols = new Set(
    (db.prepare("PRAGMA table_info(retired_key)").all() as Array<{ readonly name?: unknown }>)
      .map((row) => row.name)
      .filter((name): name is string => typeof name === "string"),
  );
  if (cols.has("source_id") && cols.has("slot")) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    const colsInTxn = new Set(
      (db.prepare("PRAGMA table_info(retired_key)").all() as Array<{ readonly name?: unknown }>)
        .map((row) => row.name)
        .filter((name): name is string => typeof name === "string"),
    );
    if (!colsInTxn.has("source_id") || !colsInTxn.has("slot")) {
      db.exec(`
        DROP TABLE retired_key;
        CREATE TABLE retired_key (
          hash BLOB NOT NULL,
          source_id INTEGER NOT NULL,
          slot INTEGER NOT NULL,
          PRIMARY KEY (hash, source_id)
        ) WITHOUT ROWID;
      `);
      db.prepare(
        "INSERT INTO meta (key, value) VALUES ('version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      ).run(String(USAGE_CACHE_SCHEMA_VERSION));
    }
    db.exec("COMMIT");
  } catch (cause) {
    try {
      if (db.isTransaction) db.exec("ROLLBACK");
    } catch {}
    throw cause;
  }
}

export class UsageCacheDb {
  readonly #db: NodeSqlite.DatabaseSync;
  readonly #dbPath: string;
  #closed = false;

  private constructor(db: NodeSqlite.DatabaseSync, dbPath: string) {
    this.#db = db;
    this.#dbPath = dbPath;
  }

  static open(dbPath: string, options?: UsageCacheOpenOptions): UsageCacheDb {
    const dir = NodePath.dirname(dbPath);
    if (dbPath !== ":memory:") {
      NodeFS.mkdirSync(dir, { recursive: true });
      try {
        const fd = NodeFS.openSync(
          dbPath,
          NodeFS.constants.O_CREAT | NodeFS.constants.O_RDWR,
          0o600,
        );
        NodeFS.closeSync(fd);
      } catch {}
    }
    const busyTimeoutMs = Math.max(0, Math.trunc(options?.busyTimeoutMs ?? 5000));
    const retryDelaysMs = options?.retryDelaysMs ?? OPEN_BUSY_RETRY_DELAYS_MS;

    for (let attempt = 0; ; attempt++) {
      let db: NodeSqlite.DatabaseSync | undefined;
      try {
        db = new NodeSqlite.DatabaseSync(dbPath, { allowExtension: false });
        // Set busy_timeout BEFORE journal_mode = WAL so concurrent openers wait instead of
        // immediately failing with SQLITE_BUSY when acquiring the journal-mode lock.
        db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
        const journalRow = db.prepare("PRAGMA journal_mode").get() as
          | { readonly journal_mode?: unknown }
          | undefined;
        const currentJournalMode =
          typeof journalRow?.journal_mode === "string" ? journalRow.journal_mode.toLowerCase() : "";
        if (currentJournalMode !== "wal") {
          db.exec("PRAGMA journal_mode = WAL");
        }
        db.exec("PRAGMA synchronous = NORMAL");
        if (!isCurrentSchemaReady(db)) {
          db.exec(SCHEMA_SQL);
          migrateRetiredKeySchemaIfNeeded(db);
          db.exec("CREATE INDEX IF NOT EXISTS idx_retired_key_slot ON retired_key (slot)");
        }
        restrictSqliteFilePermissions(dbPath);
        return new UsageCacheDb(db, dbPath);
      } catch (cause) {
        try {
          db?.close();
        } catch {}
        if (isSqliteBusyError(cause) && attempt < retryDelaysMs.length) {
          sleepSyncMs(retryDelaysMs[attempt]!);
          continue;
        }
        throw cause;
      }
    }
  }

  get path(): string {
    return this.#dbPath;
  }

  /** Exposed strictly for internal migration tests. */
  get rawConnection(): NodeSqlite.DatabaseSync {
    return this.#db;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    try {
      this.#db.close();
    } catch {}
  }

  getMeta(key: string): string | null {
    const row = this.#db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as
      | { readonly value?: unknown }
      | undefined;
    return typeof row?.value === "string" ? row.value : null;
  }

  setMeta(key: string, value: string): void {
    this.#db
      .prepare(
        "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(key, value);
  }

  getRevision(): string {
    return this.getMeta("revision") ?? "0";
  }

  getRetiredRevision(): string {
    return this.getMeta("retired_revision") ?? "0";
  }

  getImportState(): string | null {
    return this.getMeta("import_state");
  }

  #bumpRevisionInTransaction(): string {
    const current = Number.parseInt(this.getRevision(), 10);
    const next = String(Number.isFinite(current) && current >= 0 ? current + 1 : 1);
    this.setMeta("revision", next);
    return next;
  }

  #bumpRetiredRevisionInTransaction(): string {
    const current = Number.parseInt(this.getRetiredRevision(), 10);
    const next = String(Number.isFinite(current) && current >= 0 ? current + 1 : 1);
    this.setMeta("retired_revision", next);
    return next;
  }

  #runImmediate<T>(fn: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.#db.exec("COMMIT");
      return result;
    } catch (cause) {
      try {
        if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      } catch {}
      throw cause;
    }
  }

  getSourceAliases(): Map<string, StoredSourceAlias> {
    const aliases = new Map<string, StoredSourceAlias>();
    const raw = this.getMeta("source_aliases");
    if (raw === null) return aliases;
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null) return aliases;
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof value !== "object" || value === null) continue;
        const entry = value as {
          readonly dir?: unknown;
          readonly volumeId?: unknown;
          readonly transcriptDirs?: unknown;
        };
        if (typeof entry.dir === "string" && typeof entry.volumeId === "string") {
          const transcriptDirs = parseStoredTranscriptDirs(entry.transcriptDirs);
          aliases.set(key, {
            dir: entry.dir,
            volumeId: entry.volumeId,
            ...(transcriptDirs === undefined ? {} : { transcriptDirs }),
          });
        }
      }
    } catch {}
    return aliases;
  }

  getCoveredSinceKeys(): Map<string, number> {
    const keys = new Map<string, number>();
    const raw = this.getMeta("covered_since_keys");
    if (raw === null) return keys;
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null) return keys;
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof value === "number" && Number.isFinite(value)) {
          keys.set(key, value);
        }
      }
    } catch {}
    return keys;
  }

  listSources(): readonly StoredSourceRow[] {
    const rows = this.#db
      .prepare(
        "SELECT source_id, provider, root, volume_id, covered_since FROM source ORDER BY source_id ASC",
      )
      .all() as Array<{
      readonly source_id: number;
      readonly provider: UsageProviderKind;
      readonly root: string;
      readonly volume_id: string | null;
      readonly covered_since: number | null;
    }>;
    return rows.map((row) => ({
      sourceId: row.source_id,
      provider: row.provider,
      root: row.root,
      volumeId: row.volume_id,
      coveredSince: row.covered_since,
    }));
  }

  #ensureSourceInTransaction(
    provider: UsageProviderKind,
    root: string,
    volumeId: string | null,
    coveredSince?: number | null,
  ): { readonly sourceId: number; readonly changed: boolean } {
    const normalizedVol = volumeDeviceId(volumeId);
    const existing = this.#db
      .prepare(
        "SELECT source_id, volume_id, covered_since FROM source WHERE provider = ? AND root = ?",
      )
      .get(provider, root) as
      | {
          readonly source_id: number;
          readonly volume_id: string | null;
          readonly covered_since: number | null;
        }
      | undefined;
    if (existing === undefined) {
      const inserted = this.#db
        .prepare(
          "INSERT INTO source (provider, root, volume_id, covered_since) VALUES (?, ?, ?, ?)",
        )
        .run(provider, root, normalizedVol, coveredSince ?? null);
      return { sourceId: Number(inserted.lastInsertRowid), changed: true };
    }
    // Preserve an already-recorded volume_id so an unmounted disk never overwrites the mount identity.
    const nextVolumeId = existing.volume_id ?? normalizedVol;
    const nextCoveredSince = coveredSince === undefined ? existing.covered_since : coveredSince;
    if (nextVolumeId !== existing.volume_id || nextCoveredSince !== existing.covered_since) {
      this.#db
        .prepare("UPDATE source SET volume_id = ?, covered_since = ? WHERE source_id = ?")
        .run(nextVolumeId, nextCoveredSince, existing.source_id);
      return { sourceId: existing.source_id, changed: true };
    }
    return { sourceId: existing.source_id, changed: false };
  }

  upsertSource(input: SourceUpsertInput): number {
    return this.#runImmediate(() => {
      const result = this.#ensureSourceInTransaction(
        input.provider,
        input.root,
        input.volumeId,
        input.coveredSince,
      );
      if (result.changed) this.#bumpRevisionInTransaction();
      return result.sourceId;
    });
  }

  #upsertFileInTransaction(
    sourceId: number,
    path: string,
    entry: CachedFile,
    seq: number,
    encode: (entry: CachedFile) => string,
  ): number {
    // Clean up any stale row for the same provider + path previously stored under a synthetic root.
    const moved = this.#db
      .prepare(
        `SELECT f.file_id FROM file f
         JOIN source s ON s.source_id = f.source_id
         WHERE s.provider = ? AND f.path = ? AND f.source_id != ?`,
      )
      .all(entry.provider, path, sourceId) as Array<{ readonly file_id: number }>;
    for (const row of moved) {
      this.#db.prepare("DELETE FROM file_blob WHERE file_id = ?").run(row.file_id);
      this.#db.prepare("DELETE FROM file WHERE file_id = ?").run(row.file_id);
    }

    const existing = this.#db
      .prepare("SELECT file_id FROM file WHERE source_id = ? AND path = ?")
      .get(sourceId, path) as { readonly file_id: number } | undefined;
    const blob = compressText(encode(entry));
    let fileId: number;
    if (existing === undefined) {
      const inserted = this.#db
        .prepare(
          `INSERT INTO file (source_id, path, size, mtime_ms, seq, missing_since, retired_at)
           VALUES (?, ?, ?, ?, ?, NULL, NULL)`,
        )
        .run(sourceId, path, entry.size, entry.mtimeMs, seq);
      fileId = Number(inserted.lastInsertRowid);
    } else {
      fileId = existing.file_id;
      this.#db
        .prepare(
          `UPDATE file
           SET size = ?, mtime_ms = ?, seq = ?, missing_since = NULL, retired_at = NULL
           WHERE file_id = ?`,
        )
        .run(entry.size, entry.mtimeMs, seq, fileId);
    }
    this.#db
      .prepare(
        `INSERT INTO file_blob (file_id, data) VALUES (?, ?)
         ON CONFLICT(file_id) DO UPDATE SET data = excluded.data`,
      )
      .run(fileId, blob);
    return fileId;
  }

  loadActiveFiles(formats: FormatMap): LoadedActiveFiles {
    const codec = makeCachedFileBlobCodec(formats);
    const rows = this.#db
      .prepare(
        `SELECT f.file_id, s.provider, s.root, f.path, f.seq, b.data
         FROM file f
         JOIN source s ON s.source_id = f.source_id
         LEFT JOIN file_blob b ON b.file_id = f.file_id
         WHERE f.retired_at IS NULL
         ORDER BY f.seq ASC, f.file_id ASC`,
      )
      .all() as Array<{
      readonly file_id: number;
      readonly provider: UsageProviderKind;
      readonly root: string;
      readonly path: string;
      readonly seq: number;
      readonly data: Uint8Array | null;
    }>;

    const files: ScanCache = new Map();
    const seqs = new Map<string, number>();
    const fileSources = new Map<
      string,
      { readonly provider: UsageProviderKind; readonly root: string }
    >();
    let complete = true;
    let maxSeq = 0;

    for (const row of rows) {
      if (row.seq > maxSeq) maxSeq = row.seq;
      if (!(row.data instanceof Uint8Array)) {
        complete = false;
        continue;
      }
      let decoded: CachedFile | null = null;
      try {
        decoded = codec.decode(decompressText(row.data), row.provider);
      } catch {
        decoded = null;
      }
      if (decoded === null) {
        complete = false;
        continue;
      }
      files.set(row.path, decoded);
      seqs.set(row.path, row.seq);
      fileSources.set(row.path, { provider: row.provider, root: row.root });
    }

    return { files, seqs, fileSources, complete, maxSeq };
  }

  loadAntigravityDatabases(): Map<string, CachedDatabase> {
    const databases = new Map<string, CachedDatabase>();
    const rows = this.#db
      .prepare("SELECT path, root, fingerprint, data, gone_at FROM agy_database ORDER BY path ASC")
      .all() as Array<{
      readonly path: string;
      readonly root: string;
      readonly fingerprint: string;
      readonly data: Uint8Array;
      readonly gone_at: number | null;
    }>;
    for (const row of rows) {
      if (!(row.data instanceof Uint8Array)) continue;
      let decoded: Pick<CachedDatabase, "fingerprint" | "data"> | null = null;
      try {
        decoded = decodeAntigravityDatabasePayload(decompressText(row.data));
      } catch {
        decoded = null;
      }
      if (decoded === null) continue;
      databases.set(row.path, {
        root: row.root,
        fingerprint: row.fingerprint,
        data: decoded.data,
        goneAt: row.gone_at,
      });
    }
    return databases;
  }

  upsertAntigravityDatabases(entries: ReadonlyMap<string, CachedDatabase>): number {
    if (entries.size === 0) return 0;
    return this.#runImmediate(() => {
      const stmt = this.#db.prepare(
        `INSERT INTO agy_database (path, root, fingerprint, data, gone_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(path) DO UPDATE SET
           root = excluded.root,
           fingerprint = excluded.fingerprint,
           data = excluded.data,
           gone_at = excluded.gone_at`,
      );
      let count = 0;
      for (const [canonical, entry] of entries) {
        const root = entry.root ?? NodePath.dirname(canonical);
        const blob = compressText(encodeAntigravityDatabasePayload(entry));
        stmt.run(canonical, root, entry.fingerprint, blob, entry.goneAt ?? null);
        count += 1;
      }
      if (count > 0) this.#bumpRevisionInTransaction();
      return count;
    });
  }

  #applyWalkInTransaction(
    observation: WalkObservation,
    newBatchFileKeys: ReadonlySet<string>,
  ): {
    readonly changed: boolean;
    readonly skippedUnmounted: number;
    readonly observedSourceId: number | null;
  } {
    if (!observation.fullWalk) {
      return { changed: false, skippedUnmounted: 0, observedSourceId: null };
    }
    const isPreExisting = (file: { readonly path: string }) =>
      !newBatchFileKeys.has(`${observation.provider}\0${file.path}`);
    let changed = false;
    let source = this.#db
      .prepare("SELECT source_id, volume_id FROM source WHERE provider = ? AND root = ?")
      .get(observation.provider, observation.root) as
      | { readonly source_id: number; readonly volume_id: string | null }
      | undefined;

    // Also match descendant synthetic sources (volume_id IS NULL) created during legacy JSON
    // migration so their files are adopted/reparented under the real observed root.
    const descendantSyntheticSources = (
      this.#db
        .prepare(
          "SELECT source_id, root FROM source WHERE provider = ? AND volume_id IS NULL AND root != ?",
        )
        .all(observation.provider, observation.root) as Array<{
        readonly source_id: number;
        readonly root: string;
      }>
    ).filter((row) => isWithinNativePath(row.root, observation.root));

    const observedDev = volumeDeviceId(observation.walkedVolumeId);
    const selectActiveBySource = this.#db.prepare(
      "SELECT file_id, path, missing_since FROM file WHERE source_id = ? AND retired_at IS NULL",
    );
    const descendantActiveFiles: Array<{
      readonly file_id: number;
      readonly path: string;
      readonly missing_since: number | null;
    }> = [];
    for (const desc of descendantSyntheticSources) {
      const rows = selectActiveBySource.all(desc.source_id) as Array<{
        readonly file_id: number;
        readonly path: string;
        readonly missing_since: number | null;
      }>;
      for (const row of rows) descendantActiveFiles.push(row);
    }

    if (source === undefined) {
      if (descendantSyntheticSources.length === 0) {
        return { changed: false, skippedUnmounted: 0, observedSourceId: null };
      }
      if (observedDev === null) {
        const wouldMiss = descendantActiveFiles.filter(
          (file) => !observation.presentPaths.has(file.path),
        ).length;
        return { changed: false, skippedUnmounted: wouldMiss, observedSourceId: null };
      }
      const preExistingDescendants = descendantActiveFiles.filter(isPreExisting);
      if (preExistingDescendants.length > 0) {
        const anyPresent = preExistingDescendants.some((file) =>
          observation.presentPaths.has(file.path),
        );
        if (!anyPresent) {
          // Never create a parent volume_id or mark migrated descendant files missing on an empty walk.
          return {
            changed: false,
            skippedUnmounted: preExistingDescendants.length,
            observedSourceId: null,
          };
        }
      }
      const ensured = this.#ensureSourceInTransaction(
        observation.provider,
        observation.root,
        observedDev,
      );
      if (ensured.changed) changed = true;
      source = { source_id: ensured.sourceId, volume_id: observedDev };
    }

    const directActiveFiles = selectActiveBySource.all(source.source_id) as Array<{
      readonly file_id: number;
      readonly path: string;
      readonly missing_since: number | null;
    }>;

    const allActiveFiles =
      descendantActiveFiles.length === 0
        ? directActiveFiles
        : [...directActiveFiles, ...descendantActiveFiles];
    const preExistingActiveFiles = allActiveFiles.filter(isPreExisting);
    const savedDev = volumeDeviceId(source.volume_id);

    if (observedDev === null) {
      const wouldMiss = allActiveFiles.filter(
        (file) => !observation.presentPaths.has(file.path),
      ).length;
      return { changed, skippedUnmounted: wouldMiss, observedSourceId: null };
    }

    if (savedDev !== null && savedDev !== observedDev) {
      const anyPresent = preExistingActiveFiles.some((file) =>
        observation.presentPaths.has(file.path),
      );
      if (!anyPresent) {
        // Never mark files missing when the root's volume changed or is unmounted with no known files present.
        const wouldMiss = allActiveFiles.filter(
          (file) => !observation.presentPaths.has(file.path),
        ).length;
        return { changed, skippedUnmounted: wouldMiss, observedSourceId: null };
      }
      // Reboot/remount changed st_dev while known active files are still present: adopt the new volume_id.
      this.#db
        .prepare("UPDATE source SET volume_id = ? WHERE source_id = ?")
        .run(observedDev, source.source_id);
      changed = true;
    } else if (savedDev === null) {
      const anyPresent = preExistingActiveFiles.some((file) =>
        observation.presentPaths.has(file.path),
      );
      if (preExistingActiveFiles.length === 0 || anyPresent) {
        this.#db
          .prepare("UPDATE source SET volume_id = ? WHERE source_id = ?")
          .run(observedDev, source.source_id);
        changed = true;
      } else {
        const wouldMiss = allActiveFiles.filter(
          (file) => !observation.presentPaths.has(file.path),
        ).length;
        return { changed, skippedUnmounted: wouldMiss, observedSourceId: null };
      }
    }

    // Reparent active files from descendant synthetic subdirectory sources onto this observed source.
    const activeFiles: Array<{
      readonly file_id: number;
      readonly path: string;
      readonly missing_since: number | null;
    }> = [...directActiveFiles];
    if (descendantSyntheticSources.length > 0) {
      const findExistingInParent = this.#db.prepare(
        "SELECT file_id FROM file WHERE source_id = ? AND path = ?",
      );
      const reparentFile = this.#db.prepare("UPDATE file SET source_id = ? WHERE file_id = ?");
      const delBlob = this.#db.prepare("DELETE FROM file_blob WHERE file_id = ?");
      const delFile = this.#db.prepare("DELETE FROM file WHERE file_id = ?");
      for (const df of descendantActiveFiles) {
        if (findExistingInParent.get(source.source_id, df.path) !== undefined) {
          delBlob.run(df.file_id);
          delFile.run(df.file_id);
        } else {
          reparentFile.run(source.source_id, df.file_id);
          activeFiles.push(df);
        }
        changed = true;
      }
      const hasFiles = this.#db.prepare("SELECT 1 FROM file WHERE source_id = ? LIMIT 1");
      const hasRollups = this.#db.prepare(
        "SELECT 1 FROM retired_rollup WHERE source_id = ? LIMIT 1",
      );
      const hasKeys = this.#db.prepare("SELECT 1 FROM retired_key WHERE source_id = ? LIMIT 1");
      const delSource = this.#db.prepare("DELETE FROM source WHERE source_id = ?");
      for (const desc of descendantSyntheticSources) {
        if (
          hasFiles.get(desc.source_id) === undefined &&
          hasRollups.get(desc.source_id) === undefined &&
          hasKeys.get(desc.source_id) === undefined
        ) {
          delSource.run(desc.source_id);
          changed = true;
        }
      }
    }

    const markMissing = this.#db.prepare("UPDATE file SET missing_since = ? WHERE file_id = ?");
    const clearMissing = this.#db.prepare("UPDATE file SET missing_since = NULL WHERE file_id = ?");
    for (const file of activeFiles) {
      if (observation.presentPaths.has(file.path)) {
        if (file.missing_since !== null) {
          clearMissing.run(file.file_id);
          changed = true;
        }
      } else if (file.missing_since === null) {
        markMissing.run(observation.nowMs, file.file_id);
        changed = true;
      }
    }
    return { changed, skippedUnmounted: 0, observedSourceId: source.source_id };
  }

  #retireEligibleInTransaction(
    nowMs: number,
    formats: FormatMap,
    observedSourceIds: ReadonlySet<number>,
    liveDedupeKeysByPath: ReadonlyMap<string, readonly string[]> | undefined,
    dirtyOverlayByPath: ReadonlyMap<string, readonly string[]>,
  ): {
    readonly retiredPaths: readonly string[];
    readonly skippedIneligibleCount: number;
    readonly changed: boolean;
  } {
    if (observedSourceIds.size === 0) {
      return { retiredPaths: [], skippedIneligibleCount: 0, changed: false };
    }
    const cutoffMs = nowMs - MISSING_RETIRE_AFTER_MS;
    const observedIdsList = [...observedSourceIds];
    const observedPlaceholders = observedIdsList.map(() => "?").join(", ");
    const candidates = this.#db
      .prepare(
        `SELECT f.file_id, f.source_id, s.provider, f.path, f.seq, b.data
         FROM file f
         JOIN source s ON s.source_id = f.source_id
         JOIN file_blob b ON b.file_id = f.file_id
         WHERE f.retired_at IS NULL
           AND f.missing_since IS NOT NULL
           AND f.missing_since <= ?
           AND f.source_id IN (${observedPlaceholders})
           AND s.provider NOT IN (${RETIREMENT_EXCLUDED_PROVIDER_SQL})
         ORDER BY f.seq ASC, f.file_id ASC`,
      )
      .all(cutoffMs, ...observedIdsList, ...RETIREMENT_EXCLUDED_PROVIDERS) as Array<{
      readonly file_id: number;
      readonly source_id: number;
      readonly provider: UsageProviderKind;
      readonly path: string;
      readonly seq: number;
      readonly data: Uint8Array;
    }>;

    if (candidates.length === 0) {
      return { retiredPaths: [], skippedIneligibleCount: 0, changed: false };
    }

    const codec = makeCachedFileBlobCodec(formats);
    interface EligibleCandidate {
      readonly fileId: number;
      readonly sourceId: number;
      readonly provider: UsageProviderKind;
      readonly path: string;
      readonly records: readonly UsageRecord[];
      readonly dedupeKeys: ReadonlySet<string>;
    }
    const eligible: EligibleCandidate[] = [];
    let skippedIneligibleCount = 0;

    for (const candidate of candidates) {
      const format = formats.get(candidate.provider);
      // Keep shared-session providers raw so cross-file session dedupe remains exact.
      if (format === undefined || format.sharedSessionsAcrossFiles === true) {
        skippedIneligibleCount += 1;
        continue;
      }
      let decoded: CachedFile | null = null;
      try {
        decoded = codec.decode(decompressText(candidate.data), candidate.provider);
      } catch {
        decoded = null;
      }
      if (decoded === null) {
        skippedIneligibleCount += 1;
        continue;
      }
      const allRecords =
        decoded.tailRecords.length === 0
          ? decoded.records
          : [...decoded.records, ...decoded.tailRecords];
      const hasIneligibleRecord = allRecords.some(
        (record) => record.dedupeKey === null || record.unresolvedServiceTierTurnId !== undefined,
      );
      if (hasIneligibleRecord) {
        skippedIneligibleCount += 1;
        continue;
      }
      const dedupeKeys = new Set<string>();
      for (const record of allRecords) {
        dedupeKeys.add(record.dedupeKey!);
      }
      eligible.push({
        fileId: candidate.file_id,
        sourceId: candidate.source_id,
        provider: candidate.provider,
        path: candidate.path,
        records: allRecords,
        dedupeKeys,
      });
    }

    if (eligible.length === 0) {
      return { retiredPaths: [], skippedIneligibleCount, changed: false };
    }

    const eligibleIds = new Set(eligible.map((item) => item.fileId));
    // Collect dedupe keys from all remaining non-retiring active files so folding never
    // loses a higher channel max or double-counts a record still living in another transcript.
    const liveKeys = new Set<string>();
    if (liveDedupeKeysByPath !== undefined) {
      const activeMetaRows = this.#db
        .prepare(
          `SELECT f.file_id, f.path, s.provider
           FROM file f
           JOIN source s ON s.source_id = f.source_id
           WHERE f.retired_at IS NULL`,
        )
        .all() as Array<{
        readonly file_id: number;
        readonly path: string;
        readonly provider: UsageProviderKind;
      }>;
      let selectBlobStmt: NodeSqlite.StatementSync | undefined;
      for (const row of activeMetaRows) {
        if (eligibleIds.has(row.file_id)) continue;
        const providedKeys = dirtyOverlayByPath.get(row.path) ?? liveDedupeKeysByPath.get(row.path);
        if (providedKeys !== undefined) {
          for (const key of providedKeys) liveKeys.add(key);
          continue;
        }
        selectBlobStmt ??= this.#db.prepare("SELECT data FROM file_blob WHERE file_id = ?");
        const blobRow = selectBlobStmt.get(row.file_id) as { readonly data?: unknown } | undefined;
        if (!(blobRow?.data instanceof Uint8Array)) continue;
        let decoded: CachedFile | null = null;
        try {
          decoded = codec.decode(decompressText(blobRow.data), row.provider);
        } catch {
          decoded = null;
        }
        if (decoded === null) continue;
        for (const record of decoded.records) {
          if (record.dedupeKey !== null) liveKeys.add(record.dedupeKey);
        }
        for (const record of decoded.tailRecords) {
          if (record.dedupeKey !== null) liveKeys.add(record.dedupeKey);
        }
      }
    } else {
      const activeRows = this.#db
        .prepare(
          `SELECT f.file_id, f.path, s.provider, b.data
           FROM file f
           JOIN source s ON s.source_id = f.source_id
           JOIN file_blob b ON b.file_id = f.file_id
           WHERE f.retired_at IS NULL`,
        )
        .all() as Array<{
        readonly file_id: number;
        readonly path: string;
        readonly provider: UsageProviderKind;
        readonly data: Uint8Array;
      }>;
      for (const row of activeRows) {
        if (eligibleIds.has(row.file_id)) continue;
        const dirtyKeys = dirtyOverlayByPath.get(row.path);
        if (dirtyKeys !== undefined) {
          for (const key of dirtyKeys) liveKeys.add(key);
          continue;
        }
        let decoded: CachedFile | null = null;
        try {
          decoded = codec.decode(decompressText(row.data), row.provider);
        } catch {
          decoded = null;
        }
        if (decoded === null) continue;
        for (const record of decoded.records) {
          if (record.dedupeKey !== null) liveKeys.add(record.dedupeKey);
        }
        for (const record of decoded.tailRecords) {
          if (record.dedupeKey !== null) liveKeys.add(record.dedupeKey);
        }
      }
    }

    const retiredSourcesByKey = new Map<string, readonly number[]>();
    if (this.hasRetiredKeys()) {
      const selectRetiredSources = this.#db.prepare(
        "SELECT source_id FROM retired_key WHERE hash = ?",
      );
      for (const item of eligible) {
        for (const key of item.dedupeKeys) {
          if (retiredSourcesByKey.has(key)) continue;
          const rows = selectRetiredSources.all(hashRetiredDedupeKey(key)) as Array<{
            readonly source_id: number;
          }>;
          retiredSourcesByKey.set(
            key,
            rows.map((row) => row.source_id),
          );
        }
      }
    }

    // Index candidates by dedupeKey once and propagate deferrals via O(N) BFS so live-key
    // and cross-root conflicts keep connected copies raw while independent candidates retire.
    const candidatesByKey = new Map<string, number[]>();
    const keySourceOwner = new Map<string, number>();
    const crossRootBatchKeys = new Set<string>();
    for (let idx = 0; idx < eligible.length; idx++) {
      const item = eligible[idx]!;
      for (const key of item.dedupeKeys) {
        let list = candidatesByKey.get(key);
        if (list === undefined) {
          list = [idx];
          candidatesByKey.set(key, list);
        } else {
          list.push(idx);
        }
        const prevSourceId = keySourceOwner.get(key);
        if (prevSourceId === undefined) {
          keySourceOwner.set(key, item.sourceId);
        } else if (prevSourceId !== item.sourceId) {
          crossRootBatchKeys.add(key);
        }
      }
    }

    const deferred = new Uint8Array(eligible.length);
    const queue: number[] = [];
    const enqueue = (idx: number) => {
      if (deferred[idx] === 1) return;
      deferred[idx] = 1;
      queue.push(idx);
    };

    for (let idx = 0; idx < eligible.length; idx++) {
      const item = eligible[idx]!;
      for (const key of item.dedupeKeys) {
        if (liveKeys.has(key) || crossRootBatchKeys.has(key)) {
          enqueue(idx);
          break;
        }
        const retiredSources = retiredSourcesByKey.get(key);
        if (
          retiredSources !== undefined &&
          (retiredSources.length > 1 ||
            (retiredSources.length === 1 && retiredSources[0] !== item.sourceId))
        ) {
          enqueue(idx);
          break;
        }
      }
    }

    const visitedKeys = new Set<string>();
    for (let head = 0; head < queue.length; head++) {
      const item = eligible[queue[head]!]!;
      for (const key of item.dedupeKeys) {
        if (visitedKeys.has(key)) continue;
        visitedKeys.add(key);
        const neighbors = candidatesByKey.get(key);
        if (neighbors === undefined) continue;
        for (const neighborIdx of neighbors) {
          enqueue(neighborIdx);
        }
      }
    }

    const remaining: EligibleCandidate[] = [];
    for (let idx = 0; idx < eligible.length; idx++) {
      if (deferred[idx] === 1) {
        skippedIneligibleCount += 1;
      } else {
        remaining.push(eligible[idx]!);
      }
    }

    if (remaining.length === 0) {
      return { retiredPaths: [], skippedIneligibleCount, changed: false };
    }

    // Merge duplicates across retiring files in seq order (first copy decides source & bucket).
    const hasRetiredKeyStmt = this.#db.prepare(
      "SELECT 1 FROM retired_key WHERE hash = ? AND source_id = ?",
    );
    const mergedByKey = new Map<
      string,
      { readonly sourceId: number; readonly keyHash: Uint8Array; record: UsageRecord }
    >();
    for (const item of remaining) {
      for (const record of item.records) {
        const dedupeKey = record.dedupeKey!;
        const existing = mergedByKey.get(dedupeKey);
        if (existing !== undefined) {
          existing.record =
            record.provider === "grok"
              ? smallestGrokCopy(existing.record, record)
              : mergeUsageCopies(existing.record, record);
          continue;
        }
        const keyHash = hashRetiredDedupeKey(dedupeKey);
        if (hasRetiredKeyStmt.get(keyHash, item.sourceId) !== undefined) continue;
        mergedByKey.set(dedupeKey, { sourceId: item.sourceId, keyHash, record });
      }
    }

    const upsertRollup = this.#db.prepare(
      `INSERT INTO retired_rollup (
         slot, source_id, model, rate_model, speed, prompt_band, session, has_reported_cost,
         input, cache_read, cache_write, cache_write_1h, output, reasoning,
         reported_cost, records, model_calls
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(slot, source_id, model, rate_model, speed, prompt_band, session, has_reported_cost)
       DO UPDATE SET
         input = input + excluded.input,
         cache_read = cache_read + excluded.cache_read,
         cache_write = cache_write + excluded.cache_write,
         cache_write_1h = cache_write_1h + excluded.cache_write_1h,
         output = output + excluded.output,
         reasoning = reasoning + excluded.reasoning,
         reported_cost = CASE
           WHEN excluded.has_reported_cost = 0 THEN NULL
           ELSE COALESCE(reported_cost, 0) + excluded.reported_cost
         END,
         records = records + excluded.records,
         model_calls = model_calls + excluded.model_calls`,
    );
    const insertRetiredKey = this.#db.prepare(
      `INSERT INTO retired_key (hash, source_id, slot)
       VALUES (?, ?, ?)
       ON CONFLICT(hash, source_id) DO UPDATE SET slot = MAX(retired_key.slot, excluded.slot)`,
    );

    for (const { sourceId, keyHash, record } of mergedByKey.values()) {
      const slot = retiredSlotForTimestamp(record.timestampMs);
      if (slot === null) continue;
      const band = promptBandFor(record.totals, record.modelCalls);
      const hasReported =
        record.reportedCostUsd === null || !Number.isFinite(record.reportedCostUsd)
          ? 0
          : totalTokens(record.totals) > 0
            ? 1
            : 2;
      const oneHour = Math.min(
        Math.max(0, record.cacheCreation1hTokens ?? 0),
        record.totals.cacheCreationTokens,
      );
      upsertRollup.run(
        slot,
        sourceId,
        record.model,
        record.rateModel ?? "",
        record.speed,
        band,
        record.sessionId,
        hasReported,
        record.totals.uncachedInputTokens,
        record.totals.cachedInputTokens,
        record.totals.cacheCreationTokens,
        oneHour,
        record.totals.outputTokens,
        record.totals.reasoningTokens,
        hasReported === 0 ? null : record.reportedCostUsd,
        1,
        Math.max(1, record.modelCalls ?? 1),
      );
      insertRetiredKey.run(keyHash, sourceId, slot);
    }

    const markRetired = this.#db.prepare("UPDATE file SET retired_at = ? WHERE file_id = ?");
    const retiredPaths: string[] = [];
    for (const item of remaining) {
      markRetired.run(nowMs, item.fileId);
      retiredPaths.push(item.path);
    }

    return { retiredPaths, skippedIneligibleCount, changed: true };
  }

  #purgeExpiredRetiredBlobsInTransaction(nowMs: number): number {
    const cutoffMs = nowMs - RETIRED_BLOB_GRACE_MS;
    const rows = this.#db
      .prepare(
        `SELECT f.file_id
         FROM file f
         INNER JOIN file_blob b ON b.file_id = f.file_id
         WHERE f.retired_at IS NOT NULL AND f.retired_at <= ?`,
      )
      .all(cutoffMs) as Array<{ readonly file_id: number }>;
    if (rows.length === 0) return 0;
    const delBlob = this.#db.prepare("DELETE FROM file_blob WHERE file_id = ?");
    for (const row of rows) {
      delBlob.run(row.file_id);
    }
    return rows.length;
  }

  #resolveSafeBatchSourceInTransaction(
    provider: UsageProviderKind,
    root: string,
    volumeId: string | null,
  ): { readonly exists: boolean; readonly volumeId: string | null } {
    const normalizedVol = volumeDeviceId(volumeId);
    const existing = this.#db
      .prepare("SELECT source_id, volume_id FROM source WHERE provider = ? AND root = ?")
      .get(provider, root) as
      | { readonly source_id: number; readonly volume_id: string | null }
      | undefined;
    if (normalizedVol === null) {
      return { exists: existing !== undefined, volumeId: null };
    }
    if (existing !== undefined && existing.volume_id !== null) {
      return { exists: true, volumeId: normalizedVol };
    }
    const hasActiveInSource = this.#db.prepare(
      "SELECT 1 FROM file WHERE source_id = ? AND retired_at IS NULL LIMIT 1",
    );
    if (existing !== undefined && hasActiveInSource.get(existing.source_id) !== undefined) {
      return { exists: true, volumeId: null };
    }
    const descendantSynthetics = (
      this.#db
        .prepare(
          "SELECT source_id, root FROM source WHERE provider = ? AND volume_id IS NULL AND root != ?",
        )
        .all(provider, root) as Array<{ readonly source_id: number; readonly root: string }>
    ).filter((row) => isWithinNativePath(row.root, root));
    for (const desc of descendantSynthetics) {
      if (hasActiveInSource.get(desc.source_id) !== undefined) {
        return { exists: existing !== undefined, volumeId: null };
      }
    }
    return { exists: existing !== undefined, volumeId: normalizedVol };
  }

  commitBatch(batch: UsageCacheCommitBatch): UsageCacheCommitResult {
    return this.#runImmediate(() => {
      const previousRevision = this.getRevision();
      let changed = false;
      const codec = makeCachedFileBlobCodec(batch.formats);

      if (batch.sources !== undefined) {
        for (const source of batch.sources) {
          const safe = this.#resolveSafeBatchSourceInTransaction(
            source.provider,
            source.root,
            source.volumeId,
          );
          if (!safe.exists && safe.volumeId === null && source.coveredSince === undefined) {
            // Defer parent source creation over active synthetic descendants to walk validation.
            continue;
          }
          const result = this.#ensureSourceInTransaction(
            source.provider,
            source.root,
            safe.volumeId,
            source.coveredSince,
          );
          if (result.changed) changed = true;
        }
      }

      if (batch.sourceAliases !== undefined) {
        const serialized = JSON.stringify(Object.fromEntries(batch.sourceAliases));
        if (this.getMeta("source_aliases") !== serialized) {
          this.setMeta("source_aliases", serialized);
          changed = true;
        }
      }

      if (batch.coveredSinceKeys !== undefined) {
        const serialized = JSON.stringify(Object.fromEntries(batch.coveredSinceKeys));
        if (this.getMeta("covered_since_keys") !== serialized) {
          this.setMeta("covered_since_keys", serialized);
          changed = true;
        }
      }

      if (batch.deletedPaths !== undefined && batch.deletedPaths.size > 0) {
        const findByPath = this.#db.prepare("SELECT file_id FROM file WHERE path = ?");
        const delBlob = this.#db.prepare("DELETE FROM file_blob WHERE file_id = ?");
        const delFile = this.#db.prepare("DELETE FROM file WHERE file_id = ?");
        for (const path of batch.deletedPaths) {
          const rows = findByPath.all(path) as Array<{ readonly file_id: number }>;
          for (const row of rows) {
            delBlob.run(row.file_id);
            delFile.run(row.file_id);
            changed = true;
          }
        }
      }

      // Track brand-new batch files before inserting so replacement-volume adoption only
      // trusts previously known active rows, never a newly scanned file on a different disk.
      const newBatchFileKeys = new Set<string>();
      if (
        batch.walkObservations !== undefined &&
        batch.walkObservations.length > 0 &&
        batch.dirtyFiles !== undefined &&
        batch.dirtyFiles.length > 0
      ) {
        const hasPreExistingActive = this.#db.prepare(
          `SELECT 1 FROM file f
           JOIN source s ON s.source_id = f.source_id
           WHERE s.provider = ? AND f.path = ? AND f.retired_at IS NULL
           LIMIT 1`,
        );
        for (const item of batch.dirtyFiles) {
          if (hasPreExistingActive.get(item.entry.provider, item.path) === undefined) {
            newBatchFileKeys.add(`${item.entry.provider}\0${item.path}`);
          }
        }
      }

      const dirtyOverlayByPath = new Map<string, readonly string[]>();
      if (batch.dirtyFiles !== undefined && batch.dirtyFiles.length > 0) {
        for (const item of batch.dirtyFiles) {
          const { sourceId } = this.#ensureSourceInTransaction(
            item.entry.provider,
            item.root,
            null,
          );
          this.#upsertFileInTransaction(sourceId, item.path, item.entry, item.seq, codec.encode);
          const keys = new Set<string>();
          for (const record of item.entry.records) {
            if (record.dedupeKey !== null) keys.add(record.dedupeKey);
          }
          for (const record of item.entry.tailRecords) {
            if (record.dedupeKey !== null) keys.add(record.dedupeKey);
          }
          dirtyOverlayByPath.set(item.path, [...keys]);
          changed = true;
        }
      }

      if (batch.dirtySeqs !== undefined && batch.dirtySeqs.length > 0) {
        const updateSeq = this.#db.prepare(
          `UPDATE file
           SET seq = ?
           WHERE path = ?
             AND retired_at IS NULL
             AND source_id IN (SELECT source_id FROM source WHERE provider = ?)`,
        );
        for (const item of batch.dirtySeqs) {
          const res = updateSeq.run(item.seq, item.path, item.provider);
          if (Number(res.changes) > 0) changed = true;
        }
      }

      let skippedUnmountedCount = 0;
      const observedSourceIds = new Set<number>();
      if (batch.walkObservations !== undefined) {
        for (const observation of batch.walkObservations) {
          const res = this.#applyWalkInTransaction(observation, newBatchFileKeys);
          if (res.changed) changed = true;
          skippedUnmountedCount += res.skippedUnmounted;
          if (res.observedSourceId !== null) observedSourceIds.add(res.observedSourceId);
        }
      }

      let retiredPaths: readonly string[] = [];
      let skippedIneligibleCount = 0;
      let purgedCount = 0;
      if (batch.runMaintenance !== false) {
        if (observedSourceIds.size > 0) {
          const retired = this.#retireEligibleInTransaction(
            batch.nowMs,
            batch.formats,
            observedSourceIds,
            batch.liveDedupeKeysByPath,
            dirtyOverlayByPath,
          );
          retiredPaths = retired.retiredPaths;
          skippedIneligibleCount = retired.skippedIneligibleCount;
          if (retired.changed) changed = true;
        }

        // 30-day retired-blob purging is independent of walk observations.
        purgedCount = this.#purgeExpiredRetiredBlobsInTransaction(batch.nowMs);
        if (purgedCount > 0) changed = true;
      }

      let expiredRollups = false;
      if (batch.retentionCutoffMs !== undefined && batch.retentionCutoffMs > 0) {
        // Delete slots whose entire 15-minute range ended before the retention cutoff,
        // and prune corresponding retired_key rows so restored transcripts are not suppressed.
        const minRetainedSlot = Math.floor(batch.retentionCutoffMs / QUARTER_HOUR_MS);
        const res = this.#db
          .prepare("DELETE FROM retired_rollup WHERE slot < ?")
          .run(minRetainedSlot);
        const keyRes = this.#db
          .prepare("DELETE FROM retired_key WHERE slot < ?")
          .run(minRetainedSlot);
        if (Number(res.changes) > 0 || Number(keyRes.changes) > 0) {
          expiredRollups = true;
          changed = true;
        }
      }

      const retiredChanged = retiredPaths.length > 0 || expiredRollups;
      const retiredRevision = retiredChanged
        ? this.#bumpRetiredRevisionInTransaction()
        : this.getRetiredRevision();
      const revision = changed ? this.#bumpRevisionInTransaction() : previousRevision;
      return {
        changed,
        previousRevision,
        revision,
        retiredRevision,
        expiredRollups,
        retiredPaths,
        retiredCount: retiredPaths.length,
        purgedCount,
        skippedUnmountedCount,
        skippedIneligibleCount,
      };
    });
  }

  /**
   * Atomically reads `meta.revision` and `meta.retired_revision`, deduplicated `retired_rollup`s
   * across requested dirs (longest matching root wins), and matching `retired_key`s scoped to them.
   */
  queryRetiredSnapshot(query: RetiredSnapshotQuery): RetiredSnapshotResult {
    this.#db.exec("BEGIN");
    try {
      const revision = this.getRevision();
      const retiredRevision = this.getRetiredRevision();
      const rollupsByDir: RetiredRollupEntry[][] = query.dirs.map(() => []);
      const includedSourceIds = new Set<number>();
      const requestedProviders = new Set<UsageProviderKind>();
      for (const dir of query.dirs) {
        if (dir !== null) requestedProviders.add(dir.provider);
      }

      if (requestedProviders.size > 0) {
        const sources = this.listSources();
        const dirIndexBySourceId = new Map<number, number>();
        for (const src of sources) {
          if (!requestedProviders.has(src.provider)) continue;
          let bestDirIndex = -1;
          let bestRootLen = -1;
          for (let dirIndex = 0; dirIndex < query.dirs.length; dirIndex++) {
            const target = query.dirs[dirIndex];
            if (target === undefined || target === null || target.provider !== src.provider)
              continue;
            if (src.root === target.root || isWithinNativePath(src.root, target.root)) {
              if (target.root.length > bestRootLen) {
                bestRootLen = target.root.length;
                bestDirIndex = dirIndex;
              }
            }
          }
          if (bestDirIndex !== -1) {
            dirIndexBySourceId.set(src.sourceId, bestDirIndex);
            includedSourceIds.add(src.sourceId);
          }
        }

        if (includedSourceIds.size > 0) {
          const rows = this.#db
            .prepare(
              `SELECT
                 r.slot,
                 r.source_id,
                 s.provider,
                 r.model,
                 r.rate_model,
                 r.speed,
                 r.prompt_band,
                 r.session,
                 r.has_reported_cost,
                 r.input,
                 r.cache_read,
                 r.cache_write,
                 r.cache_write_1h,
                 r.output,
                 r.reasoning,
                 r.reported_cost,
                 r.records,
                 r.model_calls
               FROM retired_rollup r
               JOIN source s ON s.source_id = r.source_id
               WHERE r.slot >= ? AND r.slot <= ?`,
            )
            .all(query.minSlot, query.maxSlot) as Array<{
            readonly slot: number;
            readonly source_id: number;
            readonly provider: UsageProviderKind;
            readonly model: string;
            readonly rate_model: string;
            readonly speed: string;
            readonly prompt_band: number;
            readonly session: string;
            readonly has_reported_cost: number;
            readonly input: number;
            readonly cache_read: number;
            readonly cache_write: number;
            readonly cache_write_1h: number;
            readonly output: number;
            readonly reasoning: number;
            readonly reported_cost: number | null;
            readonly records: number;
            readonly model_calls: number;
          }>;
          for (const row of rows) {
            const dirIndex = dirIndexBySourceId.get(row.source_id);
            if (dirIndex === undefined) continue;
            if (!isUsageSpeed(row.speed)) continue;
            rollupsByDir[dirIndex]!.push({
              slot: row.slot,
              provider: row.provider,
              model: row.model,
              ...(row.rate_model.length > 0 ? { rateModel: row.rate_model } : {}),
              speed: row.speed,
              promptBand: row.prompt_band,
              sessionId: row.session,
              totals: {
                uncachedInputTokens: row.input,
                cachedInputTokens: row.cache_read,
                cacheCreationTokens: row.cache_write,
                outputTokens: row.output,
                reasoningTokens: row.reasoning,
              },
              ...(row.cache_write_1h > 0 ? { cacheCreation1hTokens: row.cache_write_1h } : {}),
              reportedCostUsd: row.has_reported_cost === 0 ? null : row.reported_cost,
              records: row.records,
              modelCalls: row.model_calls,
            });
          }
        }
      }

      const retiredKeys = new Set<string>();
      if (includedSourceIds.size > 0 && this.hasRetiredKeys()) {
        const stmt = this.#db.prepare("SELECT source_id FROM retired_key WHERE hash = ?");
        for (const key of query.candidateDedupeKeys) {
          const keyRows = stmt.all(hashRetiredDedupeKey(key)) as Array<{
            readonly source_id: number;
          }>;
          for (const keyRow of keyRows) {
            if (includedSourceIds.has(keyRow.source_id)) {
              retiredKeys.add(key);
              break;
            }
          }
        }
      }

      this.#db.exec("COMMIT");
      return { revision, retiredRevision, rollupsByDir, retiredKeys, includedSourceIds };
    } catch (cause) {
      try {
        if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      } catch {}
      throw cause;
    }
  }

  queryRetiredRollups(query: {
    readonly provider: UsageProviderKind;
    readonly root: string;
    readonly minSlot: number;
    readonly maxSlot: number;
  }): readonly RetiredRollupEntry[] {
    const rows = this.#db
      .prepare(
        `SELECT
           r.slot,
           s.provider,
           s.root,
           r.model,
           r.rate_model,
           r.speed,
           r.prompt_band,
           r.session,
           r.has_reported_cost,
           r.input,
           r.cache_read,
           r.cache_write,
           r.cache_write_1h,
           r.output,
           r.reasoning,
           r.reported_cost,
           r.records,
           r.model_calls
         FROM retired_rollup r
         JOIN source s ON s.source_id = r.source_id
         WHERE s.provider = ? AND r.slot >= ? AND r.slot <= ?`,
      )
      .all(query.provider, query.minSlot, query.maxSlot) as Array<{
      readonly slot: number;
      readonly provider: UsageProviderKind;
      readonly root: string;
      readonly model: string;
      readonly rate_model: string;
      readonly speed: string;
      readonly prompt_band: number;
      readonly session: string;
      readonly has_reported_cost: number;
      readonly input: number;
      readonly cache_read: number;
      readonly cache_write: number;
      readonly cache_write_1h: number;
      readonly output: number;
      readonly reasoning: number;
      readonly reported_cost: number | null;
      readonly records: number;
      readonly model_calls: number;
    }>;

    const results: RetiredRollupEntry[] = [];
    for (const row of rows) {
      if (row.root !== query.root && !isWithinNativePath(row.root, query.root)) continue;
      if (!isUsageSpeed(row.speed)) continue;
      results.push({
        slot: row.slot,
        provider: row.provider,
        model: row.model,
        ...(row.rate_model.length > 0 ? { rateModel: row.rate_model } : {}),
        speed: row.speed,
        promptBand: row.prompt_band,
        sessionId: row.session,
        totals: {
          uncachedInputTokens: row.input,
          cachedInputTokens: row.cache_read,
          cacheCreationTokens: row.cache_write,
          outputTokens: row.output,
          reasoningTokens: row.reasoning,
        },
        ...(row.cache_write_1h > 0 ? { cacheCreation1hTokens: row.cache_write_1h } : {}),
        reportedCostUsd: row.has_reported_cost === 0 ? null : row.reported_cost,
        records: row.records,
        modelCalls: row.model_calls,
      });
    }
    return results;
  }

  hasRetiredKeys(): boolean {
    return this.#db.prepare("SELECT 1 FROM retired_key LIMIT 1").get() !== undefined;
  }

  hasPendingMaintenance(): boolean {
    return (
      this.#db
        .prepare(
          `SELECT 1 FROM file f
           JOIN source s ON s.source_id = f.source_id
           LEFT JOIN file_blob b ON b.file_id = f.file_id
           WHERE (f.retired_at IS NULL AND f.missing_since IS NOT NULL AND s.provider NOT IN (${RETIREMENT_EXCLUDED_PROVIDER_SQL}))
              OR (f.retired_at IS NOT NULL AND b.file_id IS NOT NULL)
           LIMIT 1`,
        )
        .get(...RETIREMENT_EXCLUDED_PROVIDERS) !== undefined
    );
  }

  hasExpiredRetiredRollups(retentionCutoffMs: number): boolean {
    if (retentionCutoffMs <= 0) return false;
    const minRetainedSlot = Math.floor(retentionCutoffMs / QUARTER_HOUR_MS);
    return (
      this.#db
        .prepare("SELECT 1 FROM retired_rollup WHERE slot < ? LIMIT 1")
        .get(minRetainedSlot) !== undefined ||
      this.#db.prepare("SELECT 1 FROM retired_key WHERE slot < ? LIMIT 1").get(minRetainedSlot) !==
        undefined
    );
  }

  findRetiredKeys(
    dedupeKeys: Iterable<string>,
    sourceIds?: ReadonlySet<number>,
  ): ReadonlySet<string> {
    const found = new Set<string>();
    if (sourceIds !== undefined && sourceIds.size === 0) return found;
    if (!this.hasRetiredKeys()) return found;
    if (sourceIds === undefined) {
      const stmt = this.#db.prepare("SELECT 1 FROM retired_key WHERE hash = ? LIMIT 1");
      for (const key of dedupeKeys) {
        if (stmt.get(hashRetiredDedupeKey(key)) !== undefined) {
          found.add(key);
        }
      }
      return found;
    }
    const stmt = this.#db.prepare("SELECT source_id FROM retired_key WHERE hash = ?");
    for (const key of dedupeKeys) {
      const rows = stmt.all(hashRetiredDedupeKey(key)) as Array<{ readonly source_id: number }>;
      for (const row of rows) {
        if (sourceIds.has(row.source_id)) {
          found.add(key);
          break;
        }
      }
    }
    return found;
  }

  getCacheByteStats(): CacheByteStats {
    let sqliteBytes = 0;
    if (this.#dbPath !== ":memory:") {
      for (const suffix of ["", "-wal", "-shm"]) {
        try {
          sqliteBytes += NodeFS.statSync(`${this.#dbPath}${suffix}`).size;
        } catch {}
      }
    }
    const retiredRow = this.#db
      .prepare(
        `SELECT COALESCE(SUM(LENGTH(b.data)), 0) AS bytes
         FROM file_blob b
         JOIN file f ON f.file_id = b.file_id
         WHERE f.retired_at IS NOT NULL`,
      )
      .get() as { readonly bytes?: unknown } | undefined;
    const agyRow = this.#db
      .prepare("SELECT COALESCE(SUM(LENGTH(data)), 0) AS bytes FROM agy_database")
      .get() as { readonly bytes?: unknown } | undefined;
    return {
      sqliteBytes,
      retiredBlobBytes: typeof retiredRow?.bytes === "number" ? retiredRow.bytes : 0,
      agyBlobBytes: typeof agyRow?.bytes === "number" ? agyRow.bytes : 0,
    };
  }

  computeParitySummary(formats: FormatMap): MigrationParitySummary {
    const active = this.loadActiveFiles(formats);
    const agy = this.loadAntigravityDatabases();
    return computeParityFromCaches(active.files, agy);
  }
}

interface LegacyScanJsonCandidate {
  readonly filePath: string;
  readonly isCurrentVersion: boolean;
}

function findLegacyTranscriptJsonFiles(stateDir: string): readonly LegacyScanJsonCandidate[] {
  const candidates: LegacyScanJsonCandidate[] = [];
  const allNames = [SCAN_CACHE_FILE_NAME, ...LEGACY_SCAN_CACHE_FILE_NAMES];
  for (const [index, name] of allNames.entries()) {
    const filePath = NodePath.join(stateDir, name);
    if (NodeFS.existsSync(filePath)) {
      candidates.push({ filePath, isCurrentVersion: index === 0 });
    }
  }
  return candidates;
}

export function hasPendingLegacyUsageJsonFiles(stateDir: string): boolean {
  return (
    findLegacyTranscriptJsonFiles(stateDir).length > 0 ||
    NodeFS.existsSync(NodePath.join(stateDir, ANTIGRAVITY_CACHE_FILE_NAME))
  );
}

/**
 * Returns true when `usage-cache.sqlite` already has `import_state === 'complete'` and no legacy
 * Antigravity JSON remains to reconcile, so `AntigravityUsage` can open or promote to SQLite even
 * if a leftover/malformed legacy transcript JSON stays untouched on disk.
 */
export function canAntigravityOpenUsageCacheDb(stateDir: string): boolean {
  if (NodeFS.existsSync(NodePath.join(stateDir, ANTIGRAVITY_CACHE_FILE_NAME))) {
    return false;
  }
  const dbPath = NodePath.join(stateDir, USAGE_CACHE_DB_FILE_NAME);
  return readUsageCacheRevision(dbPath) !== null;
}

function isExistingScanEntryNewer(existing: CachedFile, legacy: CachedFile): boolean {
  return (
    existing.provider === legacy.provider &&
    (existing.mtimeMs > legacy.mtimeMs ||
      (existing.mtimeMs === legacy.mtimeMs && existing.size > legacy.size))
  );
}

function parseAgyFingerprintFreshness(
  fingerprint: string,
): { readonly maxMtimeMs: number; readonly totalSize: number } | null {
  const slash = fingerprint.indexOf("/");
  const mainPart = slash === -1 ? fingerprint : fingerprint.slice(0, slash);
  const walPart = slash === -1 ? "-" : fingerprint.slice(slash + 1);
  const parsePart = (part: string): { readonly size: number; readonly mtimeMs: number } | null => {
    const pieces = part.split(":");
    if (pieces.length < 2) return null;
    const size = Number(pieces[0]);
    const mtimeMs = Number(pieces[1]);
    if (!Number.isFinite(size) || !Number.isFinite(mtimeMs)) return null;
    return { size, mtimeMs };
  };
  const main = parsePart(mainPart);
  if (main === null) return null;
  if (walPart === "-" || walPart.length === 0) {
    return { maxMtimeMs: main.mtimeMs, totalSize: main.size };
  }
  const wal = parsePart(walPart);
  if (wal === null) return { maxMtimeMs: main.mtimeMs, totalSize: main.size };
  return {
    maxMtimeMs: Math.max(main.mtimeMs, wal.mtimeMs),
    totalSize: main.size + wal.size,
  };
}

function isExistingAgyEntryNewer(existing: CachedDatabase, legacy: CachedDatabase): boolean {
  if (existing.fingerprint === legacy.fingerprint) {
    return existing.data !== null || legacy.data === null;
  }
  const existingFresh = parseAgyFingerprintFreshness(existing.fingerprint);
  const legacyFresh = parseAgyFingerprintFreshness(legacy.fingerprint);
  if (existingFresh !== null && legacyFresh !== null) {
    if (existingFresh.maxMtimeMs !== legacyFresh.maxMtimeMs) {
      return existingFresh.maxMtimeMs > legacyFresh.maxMtimeMs;
    }
    if (existingFresh.totalSize !== legacyFresh.totalSize) {
      return existingFresh.totalSize > legacyFresh.totalSize;
    }
  }
  const existingCount = existing.data?.candidates.length ?? 0;
  const legacyCount = legacy.data?.candidates.length ?? 0;
  return existingCount > legacyCount;
}

function computeReconcileParity(
  db: UsageCacheDb,
  formats: FormatMap,
  includeTranscripts: boolean,
): MigrationParitySummary {
  const files: ScanCache = includeTranscripts ? db.loadActiveFiles(formats).files : new Map();
  const agy = db.loadAntigravityDatabases();
  return computeParityFromCaches(files, agy);
}

function parseStoredTranscriptDirs(value: unknown): Readonly<Record<string, string>> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const result: Record<string, string> = {};
  for (const [root, canonical] of Object.entries(value as Record<string, unknown>)) {
    if (typeof canonical !== "string") return undefined;
    result[root] = canonical;
  }
  return result;
}

function parseLegacySourcesAndCoverage(document: unknown): {
  readonly sourceAliases: Map<string, StoredSourceAlias>;
  readonly coveredSince: Map<string, number>;
} {
  const sourceAliases = new Map<string, StoredSourceAlias>();
  const coveredSince = new Map<string, number>();
  if (typeof document !== "object" || document === null) {
    return { sourceAliases, coveredSince };
  }
  const root = document as {
    readonly sources?: unknown;
    readonly coveredSince?: unknown;
  };
  if (typeof root.sources === "object" && root.sources !== null) {
    for (const [key, value] of Object.entries(root.sources as Record<string, unknown>)) {
      if (typeof value !== "object" || value === null) continue;
      const entry = value as {
        readonly dir?: unknown;
        readonly volumeId?: unknown;
        readonly transcriptDirs?: unknown;
      };
      if (typeof entry.dir === "string" && typeof entry.volumeId === "string") {
        const transcriptDirs = parseStoredTranscriptDirs(entry.transcriptDirs);
        sourceAliases.set(key, {
          dir: entry.dir,
          volumeId: entry.volumeId,
          ...(transcriptDirs === undefined ? {} : { transcriptDirs }),
        });
      }
    }
  }
  if (typeof root.coveredSince === "object" && root.coveredSince !== null) {
    for (const [key, value] of Object.entries(root.coveredSince as Record<string, unknown>)) {
      if (typeof value === "number" && Number.isFinite(value)) {
        coveredSince.set(key, value);
      }
    }
  }
  return { sourceAliases, coveredSince };
}

function resolveBestRootForFile(
  provider: UsageProviderKind,
  filePath: string,
  knownRoots: ReadonlyMap<UsageProviderKind, readonly string[]>,
): string {
  const roots = knownRoots.get(provider);
  if (roots !== undefined) {
    let best: string | undefined;
    for (const root of roots) {
      if (isWithinNativePath(filePath, root)) {
        if (best === undefined || root.length > best.length) best = root;
      }
    }
    if (best !== undefined) return best;
  }
  return NodePath.dirname(filePath);
}

/**
 * Opens `usage-cache.sqlite` and atomically migrates legacy JSON caches with pre-commit and
 * post-reopen parity checks; deletes legacy JSON only if both pass, else falls back cleanly.
 */
export function openUsageCacheWithMigration(options: OpenUsageCacheOptions): OpenUsageCacheResult {
  const dbPath = NodePath.join(options.stateDir, USAGE_CACHE_DB_FILE_NAME);
  const legacyTranscriptFiles = findLegacyTranscriptJsonFiles(options.stateDir);
  const legacyAgyPath = NodePath.join(options.stateDir, ANTIGRAVITY_CACHE_FILE_NAME);
  const hasLegacyAgy = NodeFS.existsSync(legacyAgyPath);
  const hasAnyLegacy = legacyTranscriptFiles.length > 0 || hasLegacyAgy;
  const dbExistedBeforeOpen = NodeFS.existsSync(dbPath);
  const shouldThrowOnBusy = () =>
    (dbExistedBeforeOpen && !hasAnyLegacy) ||
    readUsageCacheRevision(dbPath, Math.min(options.openOptions?.busyTimeoutMs ?? 250, 250)) !==
      null;

  let db: UsageCacheDb | undefined;
  try {
    db = UsageCacheDb.open(dbPath, options.openOptions);
  } catch (cause) {
    if (isSqliteBusyError(cause) && shouldThrowOnBusy()) {
      throw cause;
    }
    if (isSqliteCorruptionOrIoError(cause)) {
      quarantineUsageCacheDb(dbPath, options.nowMs ?? 0);
    }
    return { mode: "fallback-json", db: null, outcome: "failed" };
  }

  try {
    // Fast read-only check for already-complete DBs with no leftover or fallback legacy JSON.
    if (db.getImportState() === "complete" && !hasAnyLegacy) {
      return { mode: "sqlite", db, outcome: null };
    }

    if (!hasAnyLegacy) {
      let alreadyComplete = false;
      db.rawConnection.exec("BEGIN IMMEDIATE");
      try {
        if (db.getImportState() === "complete") {
          alreadyComplete = true;
        } else {
          db.setMeta("version", String(USAGE_CACHE_SCHEMA_VERSION));
          if (db.getMeta("revision") === null) db.setMeta("revision", "0");
          if (db.getMeta("retired_revision") === null) db.setMeta("retired_revision", "0");
          db.setMeta("import_state", "complete");
        }
        db.rawConnection.exec("COMMIT");
      } catch (cause) {
        try {
          if (db.rawConnection.isTransaction) db.rawConnection.exec("ROLLBACK");
        } catch {}
        throw cause;
      }
      return { mode: "sqlite", db, outcome: alreadyComplete ? null : "skipped" };
    }

    const warnings: string[] = [];
    const emitWarning = (message: string, details?: Readonly<Record<string, unknown>>) => {
      warnings.push(message);
      options.onWarning?.(message, details);
    };
    const isImportComplete = () => {
      try {
        return db?.getImportState() === "complete";
      } catch {
        return false;
      }
    };
    const warnMalformedLegacy = (filePaths: readonly string[], cause?: unknown) => {
      emitWarning(
        "Skipping malformed leftover legacy usage JSON cache; keeping file untouched and continuing with verified usage-cache.sqlite",
        { filePaths, ...(cause === undefined ? {} : { cause }) },
      );
    };

    // Parse legacy JSON files before taking the SQLite write lock.
    let decodedScanCache: ScanCache = new Map();
    let sourceAliases = new Map<string, StoredSourceAlias>();
    let coveredSince = new Map<string, number>();
    let scanComplete = true;
    let scanIsCurrent = false;
    let skippedMalformedTranscript = false;

    if (legacyTranscriptFiles.length > 0) {
      const chosen = legacyTranscriptFiles[0]!;
      let parsedDoc: unknown;
      let transcriptParseFailed = false;
      try {
        const rawJson = NodeFS.readFileSync(chosen.filePath, "utf8");
        parsedDoc = JSON.parse(rawJson);
      } catch (parseCause) {
        if (isImportComplete()) {
          warnMalformedLegacy([chosen.filePath], parseCause);
          skippedMalformedTranscript = true;
          transcriptParseFailed = true;
        } else {
          throw parseCause;
        }
      }
      if (!transcriptParseFailed) {
        if (
          typeof parsedDoc === "object" &&
          parsedDoc !== null &&
          "version" in parsedDoc &&
          typeof (parsedDoc as { readonly version?: unknown }).version === "number" &&
          (parsedDoc as { readonly version: number }).version > CURRENT_SCAN_CACHE_JSON_VERSION
        ) {
          if (isImportComplete()) {
            warnMalformedLegacy([chosen.filePath]);
            skippedMalformedTranscript = true;
          } else {
            db.close();
            return { mode: "fallback-json", db: null, outcome: "failed" };
          }
        } else {
          decodedScanCache = decodeScanCache(parsedDoc, options.formats);
          const parsedScanDoc =
            typeof parsedDoc === "object" && parsedDoc !== null && !Array.isArray(parsedDoc)
              ? (parsedDoc as {
                  readonly version?: unknown;
                  readonly models?: unknown;
                  readonly sessions?: unknown;
                  readonly files?: unknown;
                })
              : null;
          const rawFiles =
            parsedScanDoc !== null &&
            typeof parsedScanDoc.files === "object" &&
            parsedScanDoc.files !== null &&
            !Array.isArray(parsedScanDoc.files)
              ? (parsedScanDoc.files as Record<string, unknown>)
              : null;
          const scanVersionValid =
            parsedScanDoc !== null &&
            typeof parsedScanDoc.version === "number" &&
            parsedScanDoc.version >= MIN_SCAN_CACHE_JSON_VERSION &&
            parsedScanDoc.version <= CURRENT_SCAN_CACHE_JSON_VERSION;
          const scanTablesValid =
            parsedScanDoc !== null &&
            Array.isArray(parsedScanDoc.models) &&
            parsedScanDoc.models.every((value): value is string => typeof value === "string") &&
            Array.isArray(parsedScanDoc.sessions) &&
            parsedScanDoc.sessions.every((value): value is string => typeof value === "string");
          scanIsCurrent = chosen.isCurrentVersion;
          scanComplete =
            scanVersionValid &&
            scanTablesValid &&
            rawFiles !== null &&
            Object.keys(rawFiles).length === decodedScanCache.size;
          if (scanComplete) {
            const parsedMeta = parseLegacySourcesAndCoverage(parsedDoc);
            sourceAliases = parsedMeta.sourceAliases;
            if (scanIsCurrent && decodedScanCache.size > 0) {
              coveredSince = parsedMeta.coveredSince;
            }
          } else {
            decodedScanCache = new Map();
          }
        }
      }
    }

    let agyComplete = true;
    let decodedAgyCache = new Map<string, CachedDatabase>();
    let skippedMalformedAgy = false;
    if (hasLegacyAgy) {
      let parsedAgy: unknown;
      let agyParseFailed = false;
      try {
        const rawAgy = NodeFS.readFileSync(legacyAgyPath, "utf8");
        parsedAgy = JSON.parse(rawAgy);
      } catch (parseCause) {
        if (isImportComplete()) {
          warnMalformedLegacy([legacyAgyPath], parseCause);
          skippedMalformedAgy = true;
          agyParseFailed = true;
        } else {
          throw parseCause;
        }
      }
      if (!agyParseFailed) {
        if (
          typeof parsedAgy === "object" &&
          parsedAgy !== null &&
          "version" in parsedAgy &&
          typeof (parsedAgy as { readonly version?: unknown }).version === "number" &&
          (parsedAgy as { readonly version: number }).version >
            CURRENT_ANTIGRAVITY_CACHE_JSON_VERSION
        ) {
          if (isImportComplete()) {
            warnMalformedLegacy([legacyAgyPath]);
            skippedMalformedAgy = true;
          } else {
            db.close();
            return { mode: "fallback-json", db: null, outcome: "failed" };
          }
        } else {
          decodedAgyCache = decodeAntigravityUsageCache(parsedAgy);
          const parsedAgyDoc =
            typeof parsedAgy === "object" && parsedAgy !== null && !Array.isArray(parsedAgy)
              ? (parsedAgy as {
                  readonly version?: unknown;
                  readonly strings?: unknown;
                  readonly databases?: unknown;
                })
              : null;
          const rawDatabases =
            parsedAgyDoc !== null &&
            typeof parsedAgyDoc.databases === "object" &&
            parsedAgyDoc.databases !== null &&
            !Array.isArray(parsedAgyDoc.databases)
              ? (parsedAgyDoc.databases as Record<string, unknown>)
              : null;
          agyComplete =
            parsedAgyDoc !== null &&
            parsedAgyDoc.version === CURRENT_ANTIGRAVITY_CACHE_JSON_VERSION &&
            Array.isArray(parsedAgyDoc.strings) &&
            parsedAgyDoc.strings.every((value): value is string => typeof value === "string") &&
            rawDatabases !== null &&
            Object.keys(rawDatabases).length === decodedAgyCache.size;
          if (!agyComplete) {
            decodedAgyCache = new Map();
          }
        }
      }
    }

    // Never complete migration or delete legacy JSON files if any legacy entry was rejected.
    if (!scanComplete || !agyComplete) {
      let alreadyComplete = false;
      db.rawConnection.exec("BEGIN IMMEDIATE");
      try {
        if (db.getImportState() === "complete") {
          alreadyComplete = true;
        } else {
          db.setMeta("import_state", "mismatch");
        }
        db.rawConnection.exec("COMMIT");
      } catch (cause) {
        try {
          if (db.rawConnection.isTransaction) db.rawConnection.exec("ROLLBACK");
        } catch {}
        throw cause;
      }
      if (alreadyComplete) {
        const malformedPaths: string[] = [];
        if (!scanComplete && legacyTranscriptFiles[0] !== undefined) {
          skippedMalformedTranscript = true;
          if (NodeFS.existsSync(legacyTranscriptFiles[0].filePath)) {
            malformedPaths.push(legacyTranscriptFiles[0].filePath);
          }
        }
        if (!agyComplete && hasLegacyAgy) {
          skippedMalformedAgy = true;
          if (NodeFS.existsSync(legacyAgyPath)) {
            malformedPaths.push(legacyAgyPath);
          }
        }
        if (malformedPaths.length > 0) {
          warnMalformedLegacy(malformedPaths);
        }
      } else {
        db.close();
        return { mode: "fallback-json", db: null, outcome: "mismatch" };
      }
    }

    const hasTranscriptToProcess = legacyTranscriptFiles.length > 0 && !skippedMalformedTranscript;
    const hasAgyToProcess = hasLegacyAgy && !skippedMalformedAgy;
    if (!hasTranscriptToProcess && !hasAgyToProcess) {
      return {
        mode: "sqlite",
        db,
        outcome: null,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    }

    let expectedParity = computeParityFromCaches(decodedScanCache, decodedAgyCache);
    const codec = makeCachedFileBlobCodec(options.formats);

    // Step 1 & 2: Import or reconcile BOTH legacy caches in ONE transaction and verify parity.
    const rawDb = db.rawConnection;
    rawDb.exec("BEGIN IMMEDIATE");
    let alreadyImported = false;
    let reconciledFallback = false;
    let reconciledIncludeTranscripts = false;
    try {
      if (db.getImportState() === "complete") {
        const stillHasTranscript =
          hasTranscriptToProcess &&
          legacyTranscriptFiles.some((c) => NodeFS.existsSync(c.filePath));
        const stillHasAgy = hasAgyToProcess && NodeFS.existsSync(legacyAgyPath);
        if (!stillHasTranscript && !stillHasAgy) {
          alreadyImported = true;
          rawDb.exec("ROLLBACK");
        } else {
          reconciledFallback = true;
          reconciledIncludeTranscripts = stillHasTranscript;
          const existingActive = reconciledIncludeTranscripts
            ? db.loadActiveFiles(options.formats)
            : null;
          const existingAgy = db.loadAntigravityDatabases();
          const expectedScanCache: ScanCache =
            existingActive === null ? new Map() : new Map(existingActive.files);
          const expectedAgyCache = new Map<string, CachedDatabase>(existingAgy);

          const knownRootsByProvider = new Map<UsageProviderKind, string[]>();
          const sourceIdByKey = new Map<string, number>();
          for (const src of db.listSources()) {
            const key = `${src.provider}\0${src.root}`;
            sourceIdByKey.set(key, src.sourceId);
            let roots = knownRootsByProvider.get(src.provider);
            if (roots === undefined) {
              roots = [];
              knownRootsByProvider.set(src.provider, roots);
            }
            if (!roots.includes(src.root)) roots.push(src.root);
          }

          const insertSource = rawDb.prepare(
            `INSERT INTO source (provider, root, volume_id, covered_since)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(provider, root) DO UPDATE SET
               volume_id = COALESCE(source.volume_id, excluded.volume_id),
               covered_since = CASE
                 WHEN source.covered_since IS NULL THEN excluded.covered_since
                 WHEN excluded.covered_since IS NULL THEN source.covered_since
                 ELSE MIN(source.covered_since, excluded.covered_since)
               END`,
          );
          const selectSourceId = rawDb.prepare(
            "SELECT source_id FROM source WHERE provider = ? AND root = ?",
          );
          const ensureSource = (
            provider: UsageProviderKind,
            root: string,
            volumeId: string | null,
            covered: number | null,
          ): number => {
            const key = `${provider}\0${root}`;
            const cachedId = sourceIdByKey.get(key);
            if (cachedId !== undefined && volumeId === null && covered === null) return cachedId;
            insertSource.run(provider, root, volumeDeviceId(volumeId), covered);
            const row = selectSourceId.get(provider, root) as { readonly source_id: number };
            sourceIdByKey.set(key, row.source_id);
            let roots = knownRootsByProvider.get(provider);
            if (roots === undefined) {
              roots = [];
              knownRootsByProvider.set(provider, roots);
            }
            if (!roots.includes(root)) roots.push(root);
            return row.source_id;
          };

          for (const [aliasKey, alias] of sourceAliases) {
            const sep = aliasKey.indexOf("\0");
            if (sep <= 0) continue;
            const provider = aliasKey.slice(0, sep) as UsageProviderKind;
            const cov = coveredSince.get(`${provider}\0${alias.dir}`) ?? null;
            ensureSource(provider, alias.dir, alias.volumeId, cov);
          }
          for (const [covKey, since] of coveredSince) {
            const sep = covKey.indexOf("\0");
            if (sep <= 0) continue;
            const provider = covKey.slice(0, sep) as UsageProviderKind;
            const root = covKey.slice(sep + 1);
            ensureSource(provider, root, null, since);
          }
          if (sourceAliases.size > 0) {
            const mergedAliases = db.getSourceAliases();
            for (const [aliasKey, alias] of sourceAliases) {
              if (!mergedAliases.has(aliasKey)) mergedAliases.set(aliasKey, alias);
            }
            db.setMeta("source_aliases", JSON.stringify(Object.fromEntries(mergedAliases)));
          }

          if (reconciledIncludeTranscripts) {
            const maxSeqRow = rawDb
              .prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM file")
              .get() as { readonly max_seq?: unknown } | undefined;
            const maxFileSeq = typeof maxSeqRow?.max_seq === "number" ? maxSeqRow.max_seq : 0;
            let nextSeq = Math.max(1, existingActive!.maxSeq + 1, maxFileSeq + 1);

            const selectExistingFile = rawDb.prepare(
              `SELECT f.file_id, f.source_id, f.seq
               FROM file f
               JOIN source s ON s.source_id = f.source_id
               WHERE s.provider = ? AND f.path = ?
               ORDER BY f.file_id ASC`,
            );
            const delBlobById = rawDb.prepare("DELETE FROM file_blob WHERE file_id = ?");
            const delFileById = rawDb.prepare("DELETE FROM file WHERE file_id = ?");
            const updateFileById = rawDb.prepare(
              `UPDATE file
               SET size = ?, mtime_ms = ?, seq = ?, missing_since = NULL, retired_at = NULL
               WHERE file_id = ?`,
            );
            const insertFile = rawDb.prepare(
              `INSERT INTO file (source_id, path, size, mtime_ms, seq, missing_since, retired_at)
               VALUES (?, ?, ?, ?, ?, NULL, NULL)`,
            );
            const upsertBlob = rawDb.prepare(
              `INSERT INTO file_blob (file_id, data) VALUES (?, ?)
               ON CONFLICT(file_id) DO UPDATE SET data = excluded.data`,
            );

            for (const [filePath, legacyEntry] of decodedScanCache) {
              const existingEntry = existingActive!.files.get(filePath);
              if (
                existingEntry !== undefined &&
                isExistingScanEntryNewer(existingEntry, legacyEntry)
              ) {
                continue;
              }
              const blob = compressText(codec.encode(legacyEntry));
              const existingRows = selectExistingFile.all(legacyEntry.provider, filePath) as Array<{
                readonly file_id: number;
                readonly source_id: number;
                readonly seq: number;
              }>;
              if (existingRows.length > 0) {
                const keep = existingRows[0]!;
                for (let idx = 1; idx < existingRows.length; idx++) {
                  const dup = existingRows[idx]!;
                  delBlobById.run(dup.file_id);
                  delFileById.run(dup.file_id);
                }
                updateFileById.run(legacyEntry.size, legacyEntry.mtimeMs, keep.seq, keep.file_id);
                upsertBlob.run(keep.file_id, blob);
              } else {
                const root = resolveBestRootForFile(
                  legacyEntry.provider,
                  filePath,
                  knownRootsByProvider,
                );
                const sourceId = ensureSource(legacyEntry.provider, root, null, null);
                const inserted = insertFile.run(
                  sourceId,
                  filePath,
                  legacyEntry.size,
                  legacyEntry.mtimeMs,
                  nextSeq++,
                );
                upsertBlob.run(Number(inserted.lastInsertRowid), blob);
              }
              expectedScanCache.set(filePath, legacyEntry);
            }
          }

          if (stillHasAgy) {
            const upsertAgy = rawDb.prepare(
              `INSERT INTO agy_database (path, root, fingerprint, data, gone_at)
               VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(path) DO UPDATE SET
                 root = excluded.root,
                 fingerprint = excluded.fingerprint,
                 data = excluded.data,
                 gone_at = excluded.gone_at`,
            );
            for (const [canonical, legacyEntry] of decodedAgyCache) {
              const existingEntry = existingAgy.get(canonical);
              if (
                existingEntry !== undefined &&
                isExistingAgyEntryNewer(existingEntry, legacyEntry)
              ) {
                continue;
              }
              const root = legacyEntry.root ?? existingEntry?.root ?? NodePath.dirname(canonical);
              const goneAt = legacyEntry.goneAt ?? null;
              upsertAgy.run(
                canonical,
                root,
                legacyEntry.fingerprint,
                compressText(encodeAntigravityDatabasePayload(legacyEntry)),
                goneAt,
              );
              expectedAgyCache.set(canonical, { ...legacyEntry, root, goneAt });
            }
          }

          const currentRev = Number.parseInt(db.getRevision(), 10);
          const nextRev = String(
            Number.isFinite(currentRev) && currentRev >= 0 ? currentRev + 1 : 1,
          );
          db.setMeta("version", String(USAGE_CACHE_SCHEMA_VERSION));
          db.setMeta("revision", nextRev);
          if (db.getMeta("retired_revision") === null) db.setMeta("retired_revision", "0");

          options.testHooks?.corruptAfterImport?.(rawDb);

          expectedParity = computeParityFromCaches(expectedScanCache, expectedAgyCache);
          const inTxnParity = computeReconcileParity(
            db,
            options.formats,
            reconciledIncludeTranscripts,
          );
          if (!compareMigrationParity(expectedParity, inTxnParity)) {
            rawDb.exec("ROLLBACK");
            db.close();
            return { mode: "fallback-json", db: null, outcome: "mismatch" };
          }
          rawDb.exec("COMMIT");
        }
      } else {
        rawDb.exec(`
          DELETE FROM file_blob;
          DELETE FROM file;
          DELETE FROM source;
          DELETE FROM agy_database;
          DELETE FROM retired_rollup;
          DELETE FROM retired_key;
        `);

        // Seed known canonical sources from sourceAliases and coveredSince.
        const knownRootsByProvider = new Map<UsageProviderKind, string[]>();
        const sourceIdByKey = new Map<string, number>();
        const insertSource = rawDb.prepare(
          `INSERT INTO source (provider, root, volume_id, covered_since)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(provider, root) DO UPDATE SET
             volume_id = COALESCE(source.volume_id, excluded.volume_id),
             covered_since = COALESCE(excluded.covered_since, source.covered_since)`,
        );
        const selectSourceId = rawDb.prepare(
          "SELECT source_id FROM source WHERE provider = ? AND root = ?",
        );
        const ensureSource = (
          provider: UsageProviderKind,
          root: string,
          volumeId: string | null,
          covered: number | null,
        ): number => {
          const key = `${provider}\0${root}`;
          const cachedId = sourceIdByKey.get(key);
          if (cachedId !== undefined) return cachedId;
          insertSource.run(provider, root, volumeDeviceId(volumeId), covered);
          const row = selectSourceId.get(provider, root) as { readonly source_id: number };
          sourceIdByKey.set(key, row.source_id);
          let roots = knownRootsByProvider.get(provider);
          if (roots === undefined) {
            roots = [];
            knownRootsByProvider.set(provider, roots);
          }
          if (!roots.includes(root)) roots.push(root);
          return row.source_id;
        };

        for (const [aliasKey, alias] of sourceAliases) {
          const sep = aliasKey.indexOf("\0");
          if (sep <= 0) continue;
          const provider = aliasKey.slice(0, sep) as UsageProviderKind;
          const cov = coveredSince.get(`${provider}\0${alias.dir}`) ?? null;
          ensureSource(provider, alias.dir, alias.volumeId, cov);
        }
        const multiRootCoveredSince = new Map<string, number>();
        for (const [covKey, since] of coveredSince) {
          const sep = covKey.indexOf("\0");
          if (sep <= 0) continue;
          const provider = covKey.slice(0, sep) as UsageProviderKind;
          const rest = covKey.slice(sep + 1);
          const nextSep = rest.indexOf("\0");
          if (nextSep !== -1) {
            multiRootCoveredSince.set(covKey, since);
            ensureSource(provider, rest.slice(0, nextSep), null, since);
          } else {
            ensureSource(provider, rest, null, since);
          }
        }
        if (sourceAliases.size > 0) {
          db.setMeta("source_aliases", JSON.stringify(Object.fromEntries(sourceAliases)));
        }
        if (multiRootCoveredSince.size > 0) {
          db.setMeta(
            "covered_since_keys",
            JSON.stringify(Object.fromEntries(multiRootCoveredSince)),
          );
        }

        const insertFile = rawDb.prepare(
          `INSERT INTO file (source_id, path, size, mtime_ms, seq, missing_since, retired_at)
           VALUES (?, ?, ?, ?, ?, NULL, NULL)`,
        );
        const insertBlob = rawDb.prepare("INSERT INTO file_blob (file_id, data) VALUES (?, ?)");
        let seq = 1;
        for (const [filePath, entry] of decodedScanCache) {
          const root = resolveBestRootForFile(entry.provider, filePath, knownRootsByProvider);
          const sourceId = ensureSource(entry.provider, root, null, null);
          const inserted = insertFile.run(sourceId, filePath, entry.size, entry.mtimeMs, seq++);
          insertBlob.run(Number(inserted.lastInsertRowid), compressText(codec.encode(entry)));
        }

        const insertAgy = rawDb.prepare(
          `INSERT INTO agy_database (path, root, fingerprint, data, gone_at)
           VALUES (?, ?, ?, ?, NULL)`,
        );
        for (const [canonical, entry] of decodedAgyCache) {
          const root = entry.root ?? NodePath.dirname(canonical);
          insertAgy.run(
            canonical,
            root,
            entry.fingerprint,
            compressText(encodeAntigravityDatabasePayload(entry)),
          );
        }

        db.setMeta("version", String(USAGE_CACHE_SCHEMA_VERSION));
        db.setMeta("revision", "1");
        db.setMeta("retired_revision", "0");
        db.setMeta("import_state", "verifying");

        options.testHooks?.corruptAfterImport?.(rawDb);

        // Pre-commit parity check inside the transaction.
        const inTxnParity = db.computeParitySummary(options.formats);
        if (!compareMigrationParity(expectedParity, inTxnParity)) {
          rawDb.exec("ROLLBACK");
          db.close();
          return { mode: "fallback-json", db: null, outcome: "mismatch" };
        }
        rawDb.exec("COMMIT");
      }
    } catch (cause) {
      try {
        if (rawDb.isTransaction) rawDb.exec("ROLLBACK");
      } catch {}
      throw cause;
    }

    if (alreadyImported) {
      return {
        mode: "sqlite",
        db,
        outcome: null,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    }

    // Step 3: Close, reopen, and verify parity AGAIN against persisted on-disk SQLite.
    db.close();
    db = undefined;

    options.testHooks?.corruptAfterReopen?.(dbPath);

    db = UsageCacheDb.open(dbPath, options.openOptions);
    const reopenedParity = reconciledFallback
      ? computeReconcileParity(db, options.formats, reconciledIncludeTranscripts)
      : db.computeParitySummary(options.formats);
    if (!compareMigrationParity(expectedParity, reopenedParity)) {
      if (reconciledFallback) {
        db.close();
        return { mode: "fallback-json", db: null, outcome: "mismatch" };
      }
      let alreadyComplete = false;
      try {
        db.rawConnection.exec("BEGIN IMMEDIATE");
        try {
          if (db.getImportState() === "complete") {
            alreadyComplete = true;
          } else {
            db.rawConnection
              .prepare(
                "UPDATE meta SET value = 'mismatch' WHERE key = 'import_state' AND value = 'verifying'",
              )
              .run();
          }
          db.rawConnection.exec("COMMIT");
        } catch (cause) {
          try {
            if (db.rawConnection.isTransaction) db.rawConnection.exec("ROLLBACK");
          } catch {}
          throw cause;
        }
      } catch {}
      if (alreadyComplete) {
        return { mode: "sqlite", db, outcome: null };
      }
      db.close();
      return { mode: "fallback-json", db: null, outcome: "mismatch" };
    }

    if (!reconciledFallback) {
      // Step 4: Both checks passed -> transition verifying -> complete atomically and delete legacy JSON files.
      let adoptedComplete = false;
      let transitionedToComplete = false;
      db.rawConnection.exec("BEGIN IMMEDIATE");
      try {
        if (db.getImportState() === "complete") {
          adoptedComplete = true;
        } else {
          const updated = db.rawConnection
            .prepare(
              "UPDATE meta SET value = 'complete' WHERE key = 'import_state' AND value = 'verifying'",
            )
            .run();
          if (Number(updated.changes) > 0) {
            transitionedToComplete = true;
          } else if (db.getImportState() === "complete") {
            adoptedComplete = true;
          }
        }
        db.rawConnection.exec("COMMIT");
      } catch (cause) {
        try {
          if (db.rawConnection.isTransaction) db.rawConnection.exec("ROLLBACK");
        } catch {}
        throw cause;
      }

      if (adoptedComplete) {
        return { mode: "sqlite", db, outcome: null };
      }
      if (!transitionedToComplete) {
        db.close();
        return { mode: "fallback-json", db: null, outcome: "mismatch" };
      }
    }

    if (hasTranscriptToProcess) {
      for (const candidate of legacyTranscriptFiles) {
        try {
          NodeFS.unlinkSync(candidate.filePath);
        } catch {}
      }
    }
    if (hasAgyToProcess) {
      try {
        NodeFS.unlinkSync(legacyAgyPath);
      } catch {}
    }

    return {
      mode: "sqlite",
      db,
      outcome: "migrated",
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  } catch (cause) {
    try {
      db?.close();
    } catch {}
    if (isSqliteBusyError(cause) && shouldThrowOnBusy()) {
      throw cause;
    }
    if (isSqliteCorruptionOrIoError(cause)) {
      quarantineUsageCacheDb(dbPath, options.nowMs ?? 0);
    }
    return { mode: "fallback-json", db: null, outcome: "failed" };
  }
}

/**
 * Opens `usage-cache.sqlite` for Antigravity persistence when `import_state === 'complete'` and no
 * legacy Antigravity JSON remains; otherwise defers combined migration to `UsageService`.
 */
export function openAntigravityUsageCacheDb(options: {
  readonly stateDir: string;
  readonly nowMs?: number;
  readonly openOptions?: UsageCacheOpenOptions;
  readonly testHooks?: MigrationTestHooks;
  readonly onWarning?: (message: string, details?: Readonly<Record<string, unknown>>) => void;
}): OpenUsageCacheResult {
  const dbPath = NodePath.join(options.stateDir, USAGE_CACHE_DB_FILE_NAME);
  const legacyTranscriptFiles = findLegacyTranscriptJsonFiles(options.stateDir);
  if (canAntigravityOpenUsageCacheDb(options.stateDir)) {
    let db: UsageCacheDb | undefined;
    try {
      db = UsageCacheDb.open(dbPath, options.openOptions);
      if (db.getImportState() === "complete") {
        return { mode: "sqlite", db, outcome: null };
      }
      db.close();
    } catch (cause) {
      try {
        db?.close();
      } catch {}
      if (isSqliteBusyError(cause)) {
        throw cause;
      }
      if (isSqliteCorruptionOrIoError(cause)) {
        quarantineUsageCacheDb(dbPath, options.nowMs ?? 0);
      }
      return { mode: "fallback-json", db: null, outcome: "failed" };
    }
  }
  if (legacyTranscriptFiles.length > 0) {
    // Let UsageService migrate or reconcile both legacy JSON caches together atomically.
    return { mode: "fallback-json", db: null, outcome: null };
  }
  return openUsageCacheWithMigration({
    stateDir: options.stateDir,
    formats: new Map(),
    ...(options.nowMs === undefined ? {} : { nowMs: options.nowMs }),
    ...(options.openOptions === undefined ? {} : { openOptions: options.openOptions }),
    ...(options.testHooks === undefined ? {} : { testHooks: options.testHooks }),
    ...(options.onWarning === undefined ? {} : { onWarning: options.onWarning }),
  });
}
