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
  type CachedFile,
  type ScanCache,
} from "./usageScanCache.ts";

export const USAGE_CACHE_DB_FILE_NAME = "usage-cache.sqlite";
const USAGE_CACHE_SCHEMA_VERSION = 1;
export const MISSING_RETIRE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
export const RETIRED_BLOB_GRACE_MS = 30 * 24 * 60 * 60 * 1000;

const CURRENT_SCAN_CACHE_JSON_VERSION = 19;

export type FormatMap = ReadonlyMap<UsageProviderKind, TranscriptUsageFormat<unknown>>;
export type MigrationOutcome = "migrated" | "mismatch" | "failed" | "skipped";

export interface StoredSourceAlias {
  readonly dir: string;
  readonly volumeId: string;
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
  readonly dirtyFiles?: readonly DirtyFileUpsert[];
  readonly deletedPaths?: ReadonlySet<string>;
  readonly dirtySeqs?: readonly SeqUpdate[];
  readonly walkObservations?: readonly WalkObservation[];
  readonly retentionCutoffMs?: number;
  readonly runMaintenance?: boolean;
}

export interface UsageCacheCommitResult {
  readonly changed: boolean;
  readonly revision: string;
  readonly retiredPaths: readonly string[];
  readonly retiredCount: number;
  readonly purgedCount: number;
  readonly skippedUnmountedCount: number;
  readonly skippedIneligibleCount: number;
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
  readonly testHooks?: MigrationTestHooks;
}

export type OpenUsageCacheResult =
  | {
      readonly mode: "sqlite";
      readonly db: UsageCacheDb;
      readonly outcome: MigrationOutcome | null;
    }
  | {
      readonly mode: "fallback-json";
      readonly db: null;
      readonly outcome: MigrationOutcome | null;
    };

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
export function readUsageCacheRevision(dbPath: string): string | null {
  if (!NodeFS.existsSync(dbPath)) return null;
  let db: NodeSqlite.DatabaseSync | undefined;
  try {
    db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true, allowExtension: false });
    db.exec("PRAGMA busy_timeout = 5000");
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
  hash BLOB PRIMARY KEY
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_file_retired_seq ON file (retired_at, seq);
CREATE INDEX IF NOT EXISTS idx_file_source_retired ON file (source_id, retired_at);
CREATE INDEX IF NOT EXISTS idx_agy_database_root ON agy_database (root);
`;

export class UsageCacheDb {
  readonly #db: NodeSqlite.DatabaseSync;
  readonly #dbPath: string;
  #closed = false;

  private constructor(db: NodeSqlite.DatabaseSync, dbPath: string) {
    this.#db = db;
    this.#dbPath = dbPath;
  }

  static open(dbPath: string): UsageCacheDb {
    const dir = NodePath.dirname(dbPath);
    if (dbPath !== ":memory:") {
      NodeFS.mkdirSync(dir, { recursive: true });
    }
    const db = new NodeSqlite.DatabaseSync(dbPath, { allowExtension: false });
    try {
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA synchronous = NORMAL");
      db.exec("PRAGMA busy_timeout = 5000");
      db.exec(SCHEMA_SQL);
      return new UsageCacheDb(db, dbPath);
    } catch (cause) {
      try {
        db.close();
      } catch {}
      throw cause;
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

  getImportState(): string | null {
    return this.getMeta("import_state");
  }

  #bumpRevisionInTransaction(): string {
    const current = Number.parseInt(this.getRevision(), 10);
    const next = String(Number.isFinite(current) && current >= 0 ? current + 1 : 1);
    this.setMeta("revision", next);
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
        const entry = value as { readonly dir?: unknown; readonly volumeId?: unknown };
        if (typeof entry.dir === "string" && typeof entry.volumeId === "string") {
          aliases.set(key, { dir: entry.dir, volumeId: entry.volumeId });
        }
      }
    } catch {}
    return aliases;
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

  #applyWalkInTransaction(observation: WalkObservation): {
    readonly changed: boolean;
    readonly skippedUnmounted: number;
    readonly skippedSourceId: number | null;
  } {
    if (!observation.fullWalk) {
      return { changed: false, skippedUnmounted: 0, skippedSourceId: null };
    }
    const source = this.#db
      .prepare("SELECT source_id, volume_id FROM source WHERE provider = ? AND root = ?")
      .get(observation.provider, observation.root) as
      | { readonly source_id: number; readonly volume_id: string | null }
      | undefined;
    if (source === undefined) {
      return { changed: false, skippedUnmounted: 0, skippedSourceId: null };
    }
    const activeFiles = this.#db
      .prepare(
        "SELECT file_id, path, missing_since FROM file WHERE source_id = ? AND retired_at IS NULL",
      )
      .all(source.source_id) as Array<{
      readonly file_id: number;
      readonly path: string;
      readonly missing_since: number | null;
    }>;
    if (activeFiles.length === 0) {
      return { changed: false, skippedUnmounted: 0, skippedSourceId: null };
    }
    const observedDev = volumeDeviceId(observation.walkedVolumeId);
    const savedDev = volumeDeviceId(source.volume_id);
    if (observedDev === null || savedDev === null || observedDev !== savedDev) {
      // Never mark files missing when the root's volume changed or is unmounted.
      const wouldMiss = activeFiles.filter(
        (file) => !observation.presentPaths.has(file.path),
      ).length;
      return {
        changed: false,
        skippedUnmounted: wouldMiss > 0 ? wouldMiss : 1,
        skippedSourceId: source.source_id,
      };
    }

    let changed = false;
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
    return { changed, skippedUnmounted: 0, skippedSourceId: null };
  }

  #retireEligibleInTransaction(
    nowMs: number,
    formats: FormatMap,
    excludedSourceIds: ReadonlySet<number>,
  ): {
    readonly retiredPaths: readonly string[];
    readonly skippedIneligibleCount: number;
    readonly changed: boolean;
  } {
    const cutoffMs = nowMs - MISSING_RETIRE_AFTER_MS;
    const candidates = this.#db
      .prepare(
        `SELECT f.file_id, f.source_id, s.provider, f.path, f.seq, b.data
         FROM file f
         JOIN source s ON s.source_id = f.source_id
         JOIN file_blob b ON b.file_id = f.file_id
         WHERE f.retired_at IS NULL
           AND f.missing_since IS NOT NULL
           AND f.missing_since <= ?
         ORDER BY f.seq ASC, f.file_id ASC`,
      )
      .all(cutoffMs) as Array<{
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
    const eligible: Array<{
      readonly fileId: number;
      readonly sourceId: number;
      readonly provider: UsageProviderKind;
      readonly path: string;
      readonly records: readonly UsageRecord[];
    }> = [];
    let skippedIneligibleCount = 0;

    for (const candidate of candidates) {
      if (excludedSourceIds.has(candidate.source_id)) continue;
      const format = formats.get(candidate.provider);
      // Keep shared-session providers (Codex) raw so cross-file session dedupe remains exact.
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
      eligible.push({
        fileId: candidate.file_id,
        sourceId: candidate.source_id,
        provider: candidate.provider,
        path: candidate.path,
        records: allRecords,
      });
    }

    if (eligible.length === 0) {
      return { retiredPaths: [], skippedIneligibleCount, changed: false };
    }

    const eligibleIds = new Set(eligible.map((item) => item.fileId));
    // Collect dedupe keys from all remaining non-retiring active files so folding never
    // double-counts a record that still lives in another transcript.
    const liveKeys = new Set<string>();
    const activeRows = this.#db
      .prepare(
        `SELECT f.file_id, s.provider, b.data
         FROM file f
         JOIN source s ON s.source_id = f.source_id
         JOIN file_blob b ON b.file_id = f.file_id
         WHERE f.retired_at IS NULL`,
      )
      .all() as Array<{
      readonly file_id: number;
      readonly provider: UsageProviderKind;
      readonly data: Uint8Array;
    }>;
    for (const row of activeRows) {
      if (eligibleIds.has(row.file_id)) continue;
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

    // Merge duplicates across retiring files in seq order (first copy decides source & bucket).
    const hasRetiredKeyStmt = this.#db.prepare("SELECT 1 FROM retired_key WHERE hash = ?");
    const mergedByKey = new Map<
      string,
      { readonly sourceId: number; readonly keyHash: Uint8Array; record: UsageRecord }
    >();
    for (const item of eligible) {
      for (const record of item.records) {
        const dedupeKey = record.dedupeKey!;
        if (liveKeys.has(dedupeKey)) continue;
        const existing = mergedByKey.get(dedupeKey);
        if (existing !== undefined) {
          existing.record =
            record.provider === "grok"
              ? smallestGrokCopy(existing.record, record)
              : mergeUsageCopies(existing.record, record);
          continue;
        }
        const keyHash = hashRetiredDedupeKey(dedupeKey);
        if (hasRetiredKeyStmt.get(keyHash) !== undefined) continue;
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
      "INSERT OR IGNORE INTO retired_key (hash) VALUES (?)",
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
      insertRetiredKey.run(keyHash);
    }

    const markRetired = this.#db.prepare("UPDATE file SET retired_at = ? WHERE file_id = ?");
    const retiredPaths: string[] = [];
    for (const item of eligible) {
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

  commitBatch(batch: UsageCacheCommitBatch): UsageCacheCommitResult {
    return this.#runImmediate(() => {
      let changed = false;
      const codec = makeCachedFileBlobCodec(batch.formats);

      if (batch.sources !== undefined) {
        for (const source of batch.sources) {
          const result = this.#ensureSourceInTransaction(
            source.provider,
            source.root,
            source.volumeId,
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

      if (batch.dirtyFiles !== undefined && batch.dirtyFiles.length > 0) {
        for (const item of batch.dirtyFiles) {
          const { sourceId } = this.#ensureSourceInTransaction(
            item.entry.provider,
            item.root,
            null,
          );
          this.#upsertFileInTransaction(sourceId, item.path, item.entry, item.seq, codec.encode);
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
      const unmountedSourceIds = new Set<number>();
      if (batch.walkObservations !== undefined) {
        for (const observation of batch.walkObservations) {
          const res = this.#applyWalkInTransaction(observation);
          if (res.changed) changed = true;
          skippedUnmountedCount += res.skippedUnmounted;
          if (res.skippedSourceId !== null) unmountedSourceIds.add(res.skippedSourceId);
        }
      }

      let retiredPaths: readonly string[] = [];
      let skippedIneligibleCount = 0;
      let purgedCount = 0;
      if (batch.runMaintenance !== false) {
        const retired = this.#retireEligibleInTransaction(
          batch.nowMs,
          batch.formats,
          unmountedSourceIds,
        );
        retiredPaths = retired.retiredPaths;
        skippedIneligibleCount = retired.skippedIneligibleCount;
        if (retired.changed) changed = true;

        purgedCount = this.#purgeExpiredRetiredBlobsInTransaction(batch.nowMs);
        if (purgedCount > 0) changed = true;
      }

      if (batch.retentionCutoffMs !== undefined && batch.retentionCutoffMs > 0) {
        // Delete slots whose entire 15-minute range ended before the retention cutoff.
        const maxExpiredSlot = Math.floor(batch.retentionCutoffMs / QUARTER_HOUR_MS) - 1;
        const res = this.#db
          .prepare("DELETE FROM retired_rollup WHERE slot <= ?")
          .run(maxExpiredSlot);
        if (Number(res.changes) > 0) changed = true;
      }

      const revision = changed ? this.#bumpRevisionInTransaction() : this.getRevision();
      return {
        changed,
        revision,
        retiredPaths,
        retiredCount: retiredPaths.length,
        purgedCount,
        skippedUnmountedCount,
        skippedIneligibleCount,
      };
    });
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
           LEFT JOIN file_blob b ON b.file_id = f.file_id
           WHERE (f.retired_at IS NULL AND f.missing_since IS NOT NULL)
              OR (f.retired_at IS NOT NULL AND b.file_id IS NOT NULL)
           LIMIT 1`,
        )
        .get() !== undefined
    );
  }

  hasExpiredRetiredRollups(retentionCutoffMs: number): boolean {
    if (retentionCutoffMs <= 0) return false;
    const maxExpiredSlot = Math.floor(retentionCutoffMs / QUARTER_HOUR_MS) - 1;
    return (
      this.#db
        .prepare("SELECT 1 FROM retired_rollup WHERE slot <= ? LIMIT 1")
        .get(maxExpiredSlot) !== undefined
    );
  }

  findRetiredKeys(dedupeKeys: Iterable<string>): ReadonlySet<string> {
    const found = new Set<string>();
    if (!this.hasRetiredKeys()) return found;
    const stmt = this.#db.prepare("SELECT 1 FROM retired_key WHERE hash = ?");
    for (const key of dedupeKeys) {
      if (stmt.get(hashRetiredDedupeKey(key)) !== undefined) {
        found.add(key);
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
      const entry = value as { readonly dir?: unknown; readonly volumeId?: unknown };
      if (typeof entry.dir === "string" && typeof entry.volumeId === "string") {
        sourceAliases.set(key, { dir: entry.dir, volumeId: entry.volumeId });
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

  let db: UsageCacheDb | undefined;
  try {
    db = UsageCacheDb.open(dbPath);
  } catch {
    return { mode: "fallback-json", db: null, outcome: "failed" };
  }

  try {
    if (db.getImportState() === "complete") {
      return { mode: "sqlite", db, outcome: null };
    }

    if (!hasAnyLegacy) {
      db.rawConnection.exec("BEGIN IMMEDIATE");
      try {
        if (db.getImportState() !== "complete") {
          db.setMeta("version", String(USAGE_CACHE_SCHEMA_VERSION));
          if (db.getMeta("revision") === null) db.setMeta("revision", "0");
          db.setMeta("import_state", "complete");
        }
        db.rawConnection.exec("COMMIT");
      } catch (cause) {
        try {
          if (db.rawConnection.isTransaction) db.rawConnection.exec("ROLLBACK");
        } catch {}
        throw cause;
      }
      return { mode: "sqlite", db, outcome: "skipped" };
    }

    // Parse legacy JSON files before taking the SQLite write lock.
    let decodedScanCache: ScanCache = new Map();
    let sourceAliases = new Map<string, StoredSourceAlias>();
    let coveredSince = new Map<string, number>();
    let scanComplete = false;
    let scanIsCurrent = false;

    if (legacyTranscriptFiles.length > 0) {
      const chosen = legacyTranscriptFiles[0]!;
      const rawJson = NodeFS.readFileSync(chosen.filePath, "utf8");
      const parsedDoc: unknown = JSON.parse(rawJson);
      if (
        typeof parsedDoc === "object" &&
        parsedDoc !== null &&
        "version" in parsedDoc &&
        typeof (parsedDoc as { readonly version?: unknown }).version === "number" &&
        (parsedDoc as { readonly version: number }).version > CURRENT_SCAN_CACHE_JSON_VERSION
      ) {
        db.close();
        return { mode: "fallback-json", db: null, outcome: "failed" };
      }
      decodedScanCache = decodeScanCache(parsedDoc, options.formats);
      const rawFiles =
        typeof parsedDoc === "object" && parsedDoc !== null && "files" in parsedDoc
          ? (parsedDoc as { readonly files?: unknown }).files
          : undefined;
      scanIsCurrent = chosen.isCurrentVersion;
      scanComplete =
        typeof rawFiles === "object" &&
        rawFiles !== null &&
        Object.keys(rawFiles as Record<string, unknown>).length === decodedScanCache.size;
      const parsedMeta = parseLegacySourcesAndCoverage(parsedDoc);
      sourceAliases = parsedMeta.sourceAliases;
      if (scanIsCurrent && scanComplete && decodedScanCache.size > 0) {
        coveredSince = parsedMeta.coveredSince;
      }
    }

    let decodedAgyCache = new Map<string, CachedDatabase>();
    if (hasLegacyAgy) {
      const rawAgy = NodeFS.readFileSync(legacyAgyPath, "utf8");
      const parsedAgy: unknown = JSON.parse(rawAgy);
      if (
        typeof parsedAgy === "object" &&
        parsedAgy !== null &&
        "version" in parsedAgy &&
        typeof (parsedAgy as { readonly version?: unknown }).version === "number" &&
        (parsedAgy as { readonly version: number }).version > 1
      ) {
        db.close();
        return { mode: "fallback-json", db: null, outcome: "failed" };
      }
      decodedAgyCache = decodeAntigravityUsageCache(parsedAgy);
    }

    const expectedParity = computeParityFromCaches(decodedScanCache, decodedAgyCache);
    const codec = makeCachedFileBlobCodec(options.formats);

    // Step 1 & 2: Import BOTH legacy caches in ONE transaction and verify parity before COMMIT.
    const rawDb = db.rawConnection;
    rawDb.exec("BEGIN IMMEDIATE");
    let alreadyImported = false;
    try {
      if (db.getImportState() === "complete") {
        alreadyImported = true;
        rawDb.exec("ROLLBACK");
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
        for (const [covKey, since] of coveredSince) {
          const sep = covKey.indexOf("\0");
          if (sep <= 0) continue;
          const provider = covKey.slice(0, sep) as UsageProviderKind;
          const root = covKey.slice(sep + 1);
          ensureSource(provider, root, null, since);
        }
        if (sourceAliases.size > 0) {
          db.setMeta("source_aliases", JSON.stringify(Object.fromEntries(sourceAliases)));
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
      return { mode: "sqlite", db, outcome: null };
    }

    // Step 3: Close, reopen, and verify parity AGAIN against persisted on-disk SQLite.
    db.close();
    db = undefined;

    options.testHooks?.corruptAfterReopen?.(dbPath);

    db = UsageCacheDb.open(dbPath);
    const reopenedParity = db.computeParitySummary(options.formats);
    if (!compareMigrationParity(expectedParity, reopenedParity)) {
      try {
        db.setMeta("import_state", "mismatch");
      } catch {}
      db.close();
      return { mode: "fallback-json", db: null, outcome: "mismatch" };
    }

    // Step 4: Both checks passed -> mark complete and delete legacy JSON files.
    db.rawConnection.exec("BEGIN IMMEDIATE");
    try {
      db.setMeta("import_state", "complete");
      db.rawConnection.exec("COMMIT");
    } catch (cause) {
      try {
        if (db.rawConnection.isTransaction) db.rawConnection.exec("ROLLBACK");
      } catch {}
      throw cause;
    }

    for (const candidate of legacyTranscriptFiles) {
      try {
        NodeFS.unlinkSync(candidate.filePath);
      } catch {}
    }
    if (hasLegacyAgy) {
      try {
        NodeFS.unlinkSync(legacyAgyPath);
      } catch {}
    }

    return { mode: "sqlite", db, outcome: "migrated" };
  } catch {
    try {
      db?.close();
    } catch {}
    return { mode: "fallback-json", db: null, outcome: "failed" };
  }
}

/**
 * Opens `usage-cache.sqlite` for Antigravity usage persistence.
 * If legacy transcript JSON files also exist and migration has not yet completed, defers combined
 * two-file atomic migration to `UsageService` and reads legacy Antigravity JSON read-only.
 */
export function openAntigravityUsageCacheDb(options: {
  readonly stateDir: string;
  readonly testHooks?: MigrationTestHooks;
}): OpenUsageCacheResult {
  const dbPath = NodePath.join(options.stateDir, USAGE_CACHE_DB_FILE_NAME);
  if (readUsageCacheRevision(dbPath) !== null) {
    try {
      const db = UsageCacheDb.open(dbPath);
      if (db.getImportState() === "complete") {
        return { mode: "sqlite", db, outcome: null };
      }
      db.close();
    } catch {
      return { mode: "fallback-json", db: null, outcome: "failed" };
    }
  }
  const legacyTranscriptFiles = findLegacyTranscriptJsonFiles(options.stateDir);
  if (legacyTranscriptFiles.length > 0) {
    // Let UsageService migrate both legacy JSON caches together in a single atomic transaction.
    return { mode: "fallback-json", db: null, outcome: null };
  }
  return openUsageCacheWithMigration({
    stateDir: options.stateDir,
    formats: new Map(),
    ...(options.testHooks === undefined ? {} : { testHooks: options.testHooks }),
  });
}
