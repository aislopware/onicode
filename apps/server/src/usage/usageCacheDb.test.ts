// oxlint-disable effecttsgo/node-builtin-import -- SQLite usage cache tests inspect temporary directories, WAL databases, and legacy JSON files on disk.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { describe, expect, it } from "@effect/vitest";
import type { UsageRecord } from "@onicode/provider-core/server/usage";

import {
  ANTIGRAVITY_CACHE_FILE_NAME,
  encodeAntigravityUsageCache,
  makeAntigravityUsageCache,
  type CachedDatabase,
} from "../provider/Drivers/antigravityUsageReader.ts";
import { QUARTER_HOUR_MS, UsageAggregator } from "./usageAggregation.ts";
import {
  canAntigravityOpenUsageCacheDb,
  isSqliteBusyError,
  isSqliteCorruptionOrIoError,
  isSqliteFullError,
  isSqliteTransientWriteError,
  MISSING_RETIRE_AFTER_MS,
  openAntigravityUsageCacheDb,
  openUsageCacheWithMigration,
  readUsageCacheRevision,
  RETIRED_BLOB_GRACE_MS,
  USAGE_CACHE_DB_FILE_NAME,
  UsageCacheDb,
  volumeDeviceId,
} from "./usageCacheDb.ts";
import { parseRateTable, PROMPT_BAND_THRESHOLDS } from "./usagePricing.ts";
import {
  makeScanCacheWriter,
  SCAN_CACHE_FILE_NAME,
  type CachedFile,
  type ScanCache,
} from "./usageScanCache.ts";
import { TEST_FORMAT_MAP } from "./usageTestFormats.ts";

const BASE_MS = Date.parse("2026-08-01T10:00:00.000Z");

function withTempDir<T>(fn: (dir: string) => T): T {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "usage-cache-db-test-"));
  try {
    return fn(dir);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
}

function makeRecord(overrides: Partial<UsageRecord> = {}): UsageRecord {
  return {
    provider: "claude",
    timestampMs: BASE_MS,
    model: "claude-fable-5",
    sessionId: "session-1",
    totals: {
      uncachedInputTokens: 100,
      cachedInputTokens: 1_000,
      cacheCreationTokens: 50,
      outputTokens: 200,
      reasoningTokens: 0,
    },
    reportedCostUsd: null,
    speed: "standard",
    dedupeKey: "msg_1:req_1",
    ...overrides,
  };
}

function makeCachedFile(
  records: readonly UsageRecord[],
  overrides: Partial<CachedFile> = {},
): CachedFile {
  return {
    size: 256,
    mtimeMs: BASE_MS,
    provider: records[0]?.provider ?? "claude",
    records,
    tailRecords: [],
    malformedRecords: [],
    position: {
      fileId: "1:100",
      resumeOffset: 256,
      guardLength: 64,
      guardHash: 0x12345678,
      state: null,
    },
    ...overrides,
  };
}

describe("UsageCacheDb", () => {
  it("initializes WAL schema, pragmas, incremental writes, seq-only updates, and meta.revision", () => {
    withTempDir((dir) => {
      const dbPath = NodePath.join(dir, USAGE_CACHE_DB_FILE_NAME);
      const db = UsageCacheDb.open(dbPath);
      try {
        const journalMode = db.rawConnection.prepare("PRAGMA journal_mode").get() as {
          readonly journal_mode: string;
        };
        const synchronous = db.rawConnection.prepare("PRAGMA synchronous").get() as {
          readonly synchronous: number;
        };
        const busyTimeout = db.rawConnection.prepare("PRAGMA busy_timeout").get() as {
          readonly timeout: number;
        };
        expect(journalMode.journal_mode.toLowerCase()).toBe("wal");
        expect(synchronous.synchronous).toBe(1);
        expect(busyTimeout.timeout).toBe(5000);

        const tables = (
          db.rawConnection
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
            .all() as Array<{ readonly name: string }>
        ).map((row) => row.name);
        expect(tables).toEqual(
          expect.arrayContaining([
            "meta",
            "source",
            "file",
            "file_blob",
            "agy_database",
            "retired_rollup",
            "retired_key",
          ]),
        );

        // Before import_state = complete, fast revision peek returns null.
        expect(readUsageCacheRevision(dbPath)).toBeNull();
        db.setMeta("import_state", "complete");

        const entryA = makeCachedFile([makeRecord({ dedupeKey: "k-a" })]);
        const entryB = makeCachedFile([makeRecord({ dedupeKey: "k-b", sessionId: "session-2" })]);

        const first = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS,
          sources: [
            {
              provider: "claude",
              root: "/projects",
              volumeId: "16777233:42",
              coveredSince: BASE_MS - 1_000,
            },
          ],
          dirtyFiles: [
            { path: "/projects/a.jsonl", root: "/projects", entry: entryA, seq: 1 },
            { path: "/projects/b.jsonl", root: "/projects", entry: entryB, seq: 2 },
          ],
          runMaintenance: false,
        });
        expect(first.changed).toBe(true);
        expect(first.revision).toBe("1");
        expect(readUsageCacheRevision(dbPath)).toBe("1");

        // Verify volumeDeviceId extracted the device id (dev) from dev:ino.
        expect(volumeDeviceId("16777233:42")).toBe("16777233");
        expect(db.listSources()[0]?.volumeId).toBe("16777233");

        // Seq-only update changes file order and bumps revision without touching blobs.
        const second = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS + 1_000,
          dirtySeqs: [
            { path: "/projects/b.jsonl", provider: "claude", seq: 1 },
            { path: "/projects/a.jsonl", provider: "claude", seq: 2 },
          ],
          runMaintenance: false,
        });
        expect(second.changed).toBe(true);
        expect(second.revision).toBe("2");

        const loaded = db.loadActiveFiles(TEST_FORMAT_MAP);
        expect(loaded.complete).toBe(true);
        expect([...loaded.files.keys()]).toEqual(["/projects/b.jsonl", "/projects/a.jsonl"]);
        expect(loaded.files.get("/projects/a.jsonl")).toEqual(entryA);
        expect(loaded.files.get("/projects/b.jsonl")).toEqual(entryB);

        // No-op commit does not bump revision.
        const noop = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS + 2_000,
          runMaintenance: false,
        });
        expect(noop.changed).toBe(false);
        expect(noop.revision).toBe("2");
      } finally {
        db.close();
      }
    });
  });

  it("guards missing_since by volume_id, retires after 7 days, and purges retired blobs after 30 days", () => {
    withTempDir((dir) => {
      const dbPath = NodePath.join(dir, USAGE_CACHE_DB_FILE_NAME);
      const db = UsageCacheDb.open(dbPath);
      try {
        const entry = makeCachedFile([
          makeRecord({
            dedupeKey: "msg_retire:1",
            totals: {
              uncachedInputTokens: 500,
              cachedInputTokens: 2_000,
              cacheCreationTokens: 100,
              outputTokens: 300,
              reasoningTokens: 20,
            },
            cacheCreation1hTokens: 40,
          }),
        ]);
        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS,
          sources: [{ provider: "claude", root: "/ext/projects", volumeId: "dev-ext:10" }],
          dirtyFiles: [{ path: "/ext/projects/a.jsonl", root: "/ext/projects", entry, seq: 1 }],
          runMaintenance: false,
        });

        // Unmounted volume (different dev) MUST NOT mark files missing even if walk returned empty!
        const unmounted = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS + 1_000,
          walkObservations: [
            {
              provider: "claude",
              root: "/ext/projects",
              walkedVolumeId: "dev-root:99",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: BASE_MS + 1_000,
            },
          ],
        });
        expect(unmounted.skippedUnmountedCount).toBe(1);
        expect(unmounted.retiredCount).toBe(0);
        const rowAfterUnmount = db.rawConnection
          .prepare("SELECT missing_since, retired_at FROM file WHERE path = ?")
          .get("/ext/projects/a.jsonl") as {
          readonly missing_since: number | null;
          readonly retired_at: number | null;
        };
        expect(rowAfterUnmount.missing_since).toBeNull();
        expect(rowAfterUnmount.retired_at).toBeNull();

        // Incomplete walk (failedPaths > 0 -> fullWalk: false) MUST NOT mark files missing.
        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS + 2_000,
          walkObservations: [
            {
              provider: "claude",
              root: "/ext/projects",
              walkedVolumeId: "dev-ext:10",
              presentPaths: new Set(),
              fullWalk: false,
              nowMs: BASE_MS + 2_000,
            },
          ],
        });
        expect(
          (
            db.rawConnection
              .prepare("SELECT missing_since FROM file WHERE path = ?")
              .get("/ext/projects/a.jsonl") as { readonly missing_since: number | null }
          ).missing_since,
        ).toBeNull();

        // Full walk on the SAME volume marks missing_since.
        const missingAt = BASE_MS + 10_000;
        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: missingAt,
          walkObservations: [
            {
              provider: "claude",
              root: "/ext/projects",
              walkedVolumeId: "dev-ext:10",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: missingAt,
            },
          ],
        });
        expect(
          (
            db.rawConnection
              .prepare("SELECT missing_since FROM file WHERE path = ?")
              .get("/ext/projects/a.jsonl") as { readonly missing_since: number | null }
          ).missing_since,
        ).toBe(missingAt);

        // If the file reappears before 7 days, missing_since is cleared.
        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: missingAt + MISSING_RETIRE_AFTER_MS - 1_000,
          walkObservations: [
            {
              provider: "claude",
              root: "/ext/projects",
              walkedVolumeId: "dev-ext:10",
              presentPaths: new Set(["/ext/projects/a.jsonl"]),
              fullWalk: true,
              nowMs: missingAt + MISSING_RETIRE_AFTER_MS - 1_000,
            },
          ],
        });
        expect(
          (
            db.rawConnection
              .prepare("SELECT missing_since FROM file WHERE path = ?")
              .get("/ext/projects/a.jsonl") as { readonly missing_since: number | null }
          ).missing_since,
        ).toBeNull();

        // Delete again at T1; 1ms before 7 days it must NOT retire.
        const missingAgainAt = BASE_MS + 100_000;
        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: missingAgainAt,
          walkObservations: [
            {
              provider: "claude",
              root: "/ext/projects",
              walkedVolumeId: "dev-ext:10",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: missingAgainAt,
            },
          ],
        });
        const tooEarlyAt = missingAgainAt + MISSING_RETIRE_AFTER_MS - 1;
        const tooEarly = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: tooEarlyAt,
          walkObservations: [
            {
              provider: "claude",
              root: "/ext/projects",
              walkedVolumeId: "dev-ext:10",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: tooEarlyAt,
            },
          ],
        });
        expect(tooEarly.retiredCount).toBe(0);
        expect(db.getRetiredRevision()).toBe("0");

        // At 7 days WITHOUT a current same-volume walk observation: MUST NOT retire!
        const retiredAt = missingAgainAt + MISSING_RETIRE_AFTER_MS;
        const unobserved = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: retiredAt,
        });
        expect(unobserved.retiredCount).toBe(0);

        // At 7 days WITH a current same-volume walk observation: retires into retired_rollup + retired_key, keeps file_blob for 30 days.
        const retired = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: retiredAt,
          walkObservations: [
            {
              provider: "claude",
              root: "/ext/projects",
              walkedVolumeId: "dev-ext:10",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: retiredAt,
            },
          ],
        });
        expect(retired.retiredCount).toBe(1);
        expect(retired.retiredRevision).toBe("1");
        expect(db.getRetiredRevision()).toBe("1");
        expect(retired.retiredPaths).toEqual(["/ext/projects/a.jsonl"]);
        expect(retired.purgedCount).toBe(0);
        expect(db.loadActiveFiles(TEST_FORMAT_MAP).files.size).toBe(0);
        expect(db.hasRetiredKeys()).toBe(true);
        expect(db.findRetiredKeys(["msg_retire:1", "other"])).toEqual(new Set(["msg_retire:1"]));
        expect(db.getCacheByteStats().retiredBlobBytes).toBeGreaterThan(0);

        // 1ms before 30-day blob grace expiry: file_blob is still kept.
        const beforePurge = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: retiredAt + RETIRED_BLOB_GRACE_MS - 1,
        });
        expect(beforePurge.purgedCount).toBe(0);
        expect(db.getCacheByteStats().retiredBlobBytes).toBeGreaterThan(0);

        // At 30 days (with NO walkObservations): file_blob is still purged independently while retired_rollup and retired_key remain intact.
        const afterPurge = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: retiredAt + RETIRED_BLOB_GRACE_MS,
        });
        expect(afterPurge.purgedCount).toBe(1);
        expect(afterPurge.retiredRevision).toBe("1");
        expect(db.getCacheByteStats().retiredBlobBytes).toBe(0);
        const rollups = db.queryRetiredRollups({
          provider: "claude",
          root: "/ext/projects",
          minSlot: Math.floor(BASE_MS / QUARTER_HOUR_MS) - 1,
          maxSlot: Math.floor(BASE_MS / QUARTER_HOUR_MS) + 1,
        });
        expect(rollups).toHaveLength(1);
        expect(rollups[0]?.totals.outputTokens).toBe(300);
        expect(rollups[0]?.cacheCreation1hTokens).toBe(40);
      } finally {
        db.close();
      }
    });
  });

  it("keeps Codex shared-session, null-dedupeKey, and unresolved-service-tier files raw", () => {
    withTempDir((dir) => {
      const dbPath = NodePath.join(dir, USAGE_CACHE_DB_FILE_NAME);
      const db = UsageCacheDb.open(dbPath);
      try {
        const codexFile = makeCachedFile(
          [makeRecord({ provider: "codex", model: "gpt-6-astra", dedupeKey: "codex:s1:r1" })],
          { provider: "codex" },
        );
        const nullKeyFile = makeCachedFile([makeRecord({ dedupeKey: null })]);
        const unresolvedTierFile = makeCachedFile([
          makeRecord({ dedupeKey: "msg_tier:1", unresolvedServiceTierTurnId: "turn-9" }),
        ]);

        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS,
          sources: [
            { provider: "codex", root: "/codex", volumeId: "dev-1:1" },
            { provider: "claude", root: "/claude", volumeId: "dev-1:2" },
          ],
          dirtyFiles: [
            { path: "/codex/c.jsonl", root: "/codex", entry: codexFile, seq: 1 },
            { path: "/claude/null-key.jsonl", root: "/claude", entry: nullKeyFile, seq: 2 },
            {
              path: "/claude/unresolved.jsonl",
              root: "/claude",
              entry: unresolvedTierFile,
              seq: 3,
            },
          ],
          runMaintenance: false,
        });

        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS + 1_000,
          walkObservations: [
            {
              provider: "codex",
              root: "/codex",
              walkedVolumeId: "dev-1:1",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: BASE_MS + 1_000,
            },
            {
              provider: "claude",
              root: "/claude",
              walkedVolumeId: "dev-1:2",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: BASE_MS + 1_000,
            },
          ],
        });

        const retireAt = BASE_MS + 1_000 + MISSING_RETIRE_AFTER_MS;
        const res = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: retireAt,
          walkObservations: [
            {
              provider: "codex",
              root: "/codex",
              walkedVolumeId: "dev-1:1",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: retireAt,
            },
            {
              provider: "claude",
              root: "/claude",
              walkedVolumeId: "dev-1:2",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: retireAt,
            },
          ],
        });
        expect(res.retiredCount).toBe(0);
        // Codex is excluded directly in SQL, so only the 2 ineligible Claude files are counted.
        expect(res.skippedIneligibleCount).toBe(2);
        expect(db.loadActiveFiles(TEST_FORMAT_MAP).files.size).toBe(3);
      } finally {
        db.close();
      }
    });
  });

  it("globally deduplicates retiring files in seq order and suppresses late duplicates via retired_key", () => {
    withTempDir((dir) => {
      const dbPath = NodePath.join(dir, USAGE_CACHE_DB_FILE_NAME);
      const db = UsageCacheDb.open(dbPath);
      try {
        const slot1Ts = Date.parse("2026-08-01T10:02:00.000Z");
        const slot2Ts = Date.parse("2026-08-01T11:02:00.000Z");

        // seq=1 (retiring) has partial copy of "dup-both" at slot1.
        const file1 = makeCachedFile([
          makeRecord({
            timestampMs: slot1Ts,
            sessionId: "sess-first",
            dedupeKey: "dup-both",
            totals: {
              uncachedInputTokens: 100,
              cachedInputTokens: 500,
              cacheCreationTokens: 10,
              outputTokens: 20,
              reasoningTokens: 0,
            },
          }),
        ]);
        // seq=2 (retiring) has final copy of "dup-both" at slot2 + unique "only-second".
        const file2 = makeCachedFile([
          makeRecord({
            timestampMs: slot2Ts,
            sessionId: "sess-second",
            dedupeKey: "dup-both",
            totals: {
              uncachedInputTokens: 100,
              cachedInputTokens: 500,
              cacheCreationTokens: 10,
              outputTokens: 90,
              reasoningTokens: 0,
            },
          }),
          makeRecord({
            timestampMs: slot2Ts,
            sessionId: "sess-second",
            dedupeKey: "only-second",
            totals: {
              uncachedInputTokens: 10,
              cachedInputTokens: 0,
              cacheCreationTokens: 0,
              outputTokens: 40,
              reasoningTokens: 0,
            },
          }),
        ]);
        // seq=3 (LIVE!) holds an independent key "live-only".
        const fileLive = makeCachedFile([
          makeRecord({
            timestampMs: slot1Ts,
            sessionId: "sess-live",
            dedupeKey: "live-only",
            totals: {
              uncachedInputTokens: 50,
              cachedInputTokens: 0,
              cacheCreationTokens: 0,
              outputTokens: 30,
              reasoningTokens: 0,
            },
          }),
        ]);

        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS,
          sources: [{ provider: "claude", root: "/p", volumeId: "dev-1:1" }],
          dirtyFiles: [
            { path: "/p/1.jsonl", root: "/p", entry: file1, seq: 1 },
            { path: "/p/2.jsonl", root: "/p", entry: file2, seq: 2 },
            { path: "/p/live.jsonl", root: "/p", entry: fileLive, seq: 3 },
          ],
          runMaintenance: false,
        });

        // Walk sees only /p/live.jsonl; 1.jsonl and 2.jsonl are missing.
        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS + 1_000,
          walkObservations: [
            {
              provider: "claude",
              root: "/p",
              walkedVolumeId: "dev-1:1",
              presentPaths: new Set(["/p/live.jsonl"]),
              fullWalk: true,
              nowMs: BASE_MS + 1_000,
            },
          ],
        });

        const t1 = BASE_MS + 1_000 + MISSING_RETIRE_AFTER_MS;
        const firstRetire = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: t1,
          walkObservations: [
            {
              provider: "claude",
              root: "/p",
              walkedVolumeId: "dev-1:1",
              presentPaths: new Set(["/p/live.jsonl"]),
              fullWalk: true,
              nowMs: t1,
            },
          ],
        });
        expect(firstRetire.retiredPaths).toEqual(["/p/1.jsonl", "/p/2.jsonl"]);

        const rollups1 = db.queryRetiredRollups({
          provider: "claude",
          root: "/p",
          minSlot: Math.floor(slot1Ts / QUARTER_HOUR_MS) - 1,
          maxSlot: Math.floor(slot2Ts / QUARTER_HOUR_MS) + 1,
        });
        // "dup-both" placed in seq=1's slot1/sess-first with merged channel max output=90;
        // "only-second" placed in slot2; "live-only" still active.
        expect(rollups1).toHaveLength(2);
        const dupRollup = rollups1.find((r) => r.sessionId === "sess-first");
        expect(dupRollup?.slot).toBe(Math.floor(slot1Ts / QUARTER_HOUR_MS));
        expect(dupRollup?.totals.outputTokens).toBe(90);
        expect(dupRollup?.records).toBe(1);
        expect(db.findRetiredKeys(["dup-both", "only-second", "live-only"])).toEqual(
          new Set(["dup-both", "only-second"]),
        );

        // Now a late-arriving file containing "dup-both" is added and deleted.
        const t2 = BASE_MS + 10_000 + MISSING_RETIRE_AFTER_MS;
        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: t2,
          dirtyFiles: [
            {
              path: "/p/late.jsonl",
              root: "/p",
              entry: makeCachedFile([
                makeRecord({ timestampMs: slot2Ts, dedupeKey: "dup-both", sessionId: "sess-late" }),
              ]),
              seq: 4,
            },
          ],
          runMaintenance: false,
        });
        // Delete both live.jsonl and late.jsonl.
        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: t2 + 1_000,
          walkObservations: [
            {
              provider: "claude",
              root: "/p",
              walkedVolumeId: "dev-1:1",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: t2 + 1_000,
            },
          ],
        });
        const t3 = t2 + 1_000 + MISSING_RETIRE_AFTER_MS;
        const secondRetire = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: t3,
          walkObservations: [
            {
              provider: "claude",
              root: "/p",
              walkedVolumeId: "dev-1:1",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: t3,
            },
          ],
        });
        expect(secondRetire.retiredPaths).toEqual(["/p/live.jsonl", "/p/late.jsonl"]);

        const rollups2 = db.queryRetiredRollups({
          provider: "claude",
          root: "/p",
          minSlot: Math.floor(slot1Ts / QUARTER_HOUR_MS) - 1,
          maxSlot: Math.floor(slot2Ts / QUARTER_HOUR_MS) + 1,
        });
        // Total output across all retired rollups: 90 (dup-both) + 40 (only-second) + 30 (live-only) = 160!
        // "dup-both" from late.jsonl was skipped via retired_key.
        const totalOutput = rollups2.reduce((sum, r) => sum + r.totals.outputTokens, 0);
        expect(totalOutput).toBe(160);
        expect(rollups2.find((r) => r.sessionId === "sess-late")).toBeUndefined();
      } finally {
        db.close();
      }
    });
  });

  it("migrates legacy transcript + Antigravity JSON atomically with two-phase parity verification", () => {
    withTempDir((stateDir) => {
      const scanCache: ScanCache = new Map([
        [
          "/projects/a.jsonl",
          makeCachedFile([
            makeRecord({ dedupeKey: "m1", reportedCostUsd: 0.25, cacheCreation1hTokens: 12 }),
            makeRecord({
              dedupeKey: "m2",
              model: "claude-opus-5-5",
              speed: "fast",
              totals: {
                uncachedInputTokens: 200,
                cachedInputTokens: 3_000,
                cacheCreationTokens: 40,
                outputTokens: 500,
                reasoningTokens: 0,
              },
            }),
          ]),
        ],
      ]);
      const agyCache = makeAntigravityUsageCache();
      const agyEntry: CachedDatabase = {
        fingerprint: "100:200:300/-",
        data: {
          models: new Map([[1026, "claude-opus-4-6"]]),
          candidates: [
            {
              record: {
                provider: "antigravity",
                sessionId: "agy-s1",
                timestampMs: BASE_MS,
                model: "claude-opus-4-6",
                totals: {
                  uncachedInputTokens: 70,
                  cachedInputTokens: 20,
                  cacheCreationTokens: 5,
                  outputTokens: 35,
                  reasoningTokens: 10,
                },
                reportedCostUsd: null,
                speed: "standard",
                dedupeKey: "antigravity:11:resp-1",
              },
              modelId: 1026,
              modelQuality: 4,
              keys: ["antigravity:11:resp-1"],
              timestampQuality: 2,
            },
          ],
        },
      };
      agyCache.databases.set("/agy/conversations/agy-s1.db", agyEntry);

      const scanJsonPath = NodePath.join(stateDir, SCAN_CACHE_FILE_NAME);
      const agyJsonPath = NodePath.join(stateDir, ANTIGRAVITY_CACHE_FILE_NAME);
      const writeScan = makeScanCacheWriter(TEST_FORMAT_MAP);
      NodeFS.writeFileSync(
        scanJsonPath,
        [
          ...writeScan(scanCache, {
            sources: { "claude\0/projects": { dir: "/projects", volumeId: "42:99" } },
            coveredSince: { "claude\0/projects": BASE_MS - 60_000 },
          }),
        ].join(""),
      );
      NodeFS.writeFileSync(agyJsonPath, encodeAntigravityUsageCache(agyCache));

      const migrated = openUsageCacheWithMigration({ stateDir, formats: TEST_FORMAT_MAP });
      expect(migrated.mode).toBe("sqlite");
      expect(migrated.outcome).toBe("migrated");
      expect(NodeFS.existsSync(scanJsonPath)).toBe(false);
      expect(NodeFS.existsSync(agyJsonPath)).toBe(false);
      expect(migrated.db?.getImportState()).toBe("complete");

      const active = migrated.db!.loadActiveFiles(TEST_FORMAT_MAP);
      expect(active.files).toEqual(scanCache);
      const agyLoaded = migrated.db!.loadAntigravityDatabases();
      expect(agyLoaded.size).toBe(1);
      expect(agyLoaded.get("/agy/conversations/agy-s1.db")?.data).toEqual(agyEntry.data);
      migrated.db!.close();

      // Reopening after completed migration returns outcome: null without re-migrating.
      const reopened = openUsageCacheWithMigration({ stateDir, formats: TEST_FORMAT_MAP });
      expect(reopened.mode).toBe("sqlite");
      expect(reopened.outcome).toBeNull();
      reopened.db?.close();

      // Standalone Antigravity open also sees completed migration.
      const agyOpen = openAntigravityUsageCacheDb({ stateDir });
      expect(agyOpen.mode).toBe("sqlite");
      expect(agyOpen.outcome).toBeNull();
      agyOpen.db?.close();
    });
  });

  it("keeps legacy JSON untouched and falls back on pre-commit or post-reopen parity mismatch", () => {
    for (const phase of ["pre-commit", "post-reopen"] as const) {
      withTempDir((stateDir) => {
        const scanCache: ScanCache = new Map([
          ["/projects/a.jsonl", makeCachedFile([makeRecord({ dedupeKey: "m1" })])],
        ]);
        const scanJsonPath = NodePath.join(stateDir, SCAN_CACHE_FILE_NAME);
        const scanText = [...makeScanCacheWriter(TEST_FORMAT_MAP)(scanCache, {})].join("");
        NodeFS.writeFileSync(scanJsonPath, scanText);

        const result = openUsageCacheWithMigration({
          stateDir,
          formats: TEST_FORMAT_MAP,
          testHooks:
            phase === "pre-commit"
              ? {
                  corruptAfterImport: (rawDb) => {
                    rawDb.exec("DELETE FROM file_blob");
                  },
                }
              : {
                  corruptAfterReopen: (dbPath) => {
                    const tamper = new NodeSqlite.DatabaseSync(dbPath);
                    try {
                      tamper.exec("DELETE FROM file_blob");
                    } finally {
                      tamper.close();
                    }
                  },
                },
        });

        expect(result.mode).toBe("fallback-json");
        expect(result.outcome).toBe("mismatch");
        expect(result.db).toBeNull();
        // Legacy JSON must remain byte-for-byte untouched!
        expect(NodeFS.existsSync(scanJsonPath)).toBe(true);
        expect(NodeFS.readFileSync(scanJsonPath, "utf8")).toBe(scanText);
      });
    }
  });

  it("falls back cleanly with outcome 'failed' on corrupt legacy JSON and skips fresh empty dirs", () => {
    withTempDir((freshDir) => {
      const fresh = openUsageCacheWithMigration({ stateDir: freshDir, formats: TEST_FORMAT_MAP });
      expect(fresh.mode).toBe("sqlite");
      expect(fresh.outcome).toBe("skipped");
      expect(fresh.db?.getImportState()).toBe("complete");
      fresh.db?.close();
    });

    withTempDir((corruptDir) => {
      const scanJsonPath = NodePath.join(corruptDir, SCAN_CACHE_FILE_NAME);
      NodeFS.writeFileSync(scanJsonPath, "{not valid json");
      const failed = openUsageCacheWithMigration({
        stateDir: corruptDir,
        formats: TEST_FORMAT_MAP,
      });
      expect(failed.mode).toBe("fallback-json");
      expect(failed.outcome).toBe("failed");
      expect(NodeFS.existsSync(scanJsonPath)).toBe(true);
      expect(NodeFS.readFileSync(scanJsonPath, "utf8")).toBe("{not valid json");
    });
  });

  it("matches raw UsageAggregator totals after 7-day retirement and 30-day blob purge across time zones and tiers", () => {
    withTempDir((dir) => {
      const db = UsageCacheDb.open(NodePath.join(dir, USAGE_CACHE_DB_FILE_NAME));
      try {
        const tieredSpec: Record<string, unknown> = {
          input_cost_per_token: 1e-6,
          output_cost_per_token: 5e-6,
          cache_read_input_token_cost: 1e-7,
          cache_creation_input_token_cost: 1.25e-6,
          cache_creation_input_token_cost_above_1hr: 2e-6,
        };
        for (const [idx, threshold] of PROMPT_BAND_THRESHOLDS.entries()) {
          const k = threshold / 1_000;
          tieredSpec[`input_cost_per_token_above_${k}k_tokens`] = (idx + 2) * 1e-6;
          tieredSpec[`output_cost_per_token_above_${k}k_tokens`] = (idx + 2) * 5e-6;
          tieredSpec[`cache_read_input_token_cost_above_${k}k_tokens`] = (idx + 2) * 1e-7;
          tieredSpec[`cache_creation_input_token_cost_above_${k}k_tokens`] = (idx + 2) * 1.25e-6;
          tieredSpec[`cache_creation_input_token_cost_above_1hr_above_${k}k_tokens`] =
            (idx + 2) * 2e-6;
        }
        const rates = parseRateTable({ "claude-tiered": tieredSpec });

        const records: UsageRecord[] = PROMPT_BAND_THRESHOLDS.map((threshold, idx) =>
          makeRecord({
            timestampMs: Date.parse("2026-08-01T18:20:00.000Z") + idx * 60_000,
            model: "claude-tiered",
            sessionId: `s-${idx % 2}`,
            dedupeKey: `tier-k-${idx}`,
            totals: {
              uncachedInputTokens: 1_000,
              cachedInputTokens: threshold - 500,
              cacheCreationTokens: 500 + (idx % 2 === 0 ? 1 : 0),
              outputTokens: 400,
              reasoningTokens: 50,
            },
            cacheCreation1hTokens: 200,
          }),
        );

        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS,
          sources: [{ provider: "claude", root: "/p", volumeId: "dev-9:1" }],
          dirtyFiles: [{ path: "/p/t.jsonl", root: "/p", entry: makeCachedFile(records), seq: 1 }],
          runMaintenance: false,
        });
        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS + 1_000,
          walkObservations: [
            {
              provider: "claude",
              root: "/p",
              walkedVolumeId: "dev-9:1",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: BASE_MS + 1_000,
            },
          ],
        });
        const retiredAt = BASE_MS + 1_000 + MISSING_RETIRE_AFTER_MS;
        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: retiredAt,
          walkObservations: [
            {
              provider: "claude",
              root: "/p",
              walkedVolumeId: "dev-9:1",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: retiredAt,
            },
          ],
        });
        db.commitBatch({ formats: TEST_FORMAT_MAP, nowMs: retiredAt + RETIRED_BLOB_GRACE_MS });
        expect(db.getCacheByteStats().retiredBlobBytes).toBe(0);

        const rollups = db.queryRetiredRollups({
          provider: "claude",
          root: "/p",
          minSlot: Math.floor(Date.parse("2026-08-01T00:00:00Z") / QUARTER_HOUR_MS),
          maxSlot: Math.floor(Date.parse("2026-08-02T23:59:59Z") / QUARTER_HOUR_MS),
        });

        for (const timeZone of ["UTC", "America/Los_Angeles", "Asia/Kathmandu"]) {
          const rawAgg = new UsageAggregator({
            timeZone,
            sinceDay: "2026-08-01",
            untilDay: "2026-08-03",
            rates,
          });
          const rollupAgg = new UsageAggregator({
            timeZone,
            sinceDay: "2026-08-01",
            untilDay: "2026-08-03",
            rates,
          });
          for (const rec of records) rawAgg.add(rec, "/p");
          for (const entry of rollups) rollupAgg.addRetiredRollup(entry, "/p");
          const expected = rawAgg.finish().buckets;
          const actual = rollupAgg.finish().buckets;
          expect(actual).toHaveLength(expected.length);
          expect(actual[0]?.day).toBe(expected[0]?.day);
          expect(actual[0]?.totals).toEqual(expected[0]?.totals);
          expect(actual[0]?.records).toBe(expected[0]?.records);
          expect(actual[0]?.sessions).toBe(expected[0]?.sessions);
          expect(actual[0]?.costUsd).toBeCloseTo(expected[0]!.costUsd, 9);
          expect(actual[0]?.cacheSavingsUsd).toBeCloseTo(expected[0]!.cacheSavingsUsd, 9);
        }
      } finally {
        db.close();
      }
    });
  });

  it("defers retiring missing files sharing a dedupeKey with an active file (including transitive chains) to preserve channel max", () => {
    withTempDir((dir) => {
      const db = UsageCacheDb.open(NodePath.join(dir, USAGE_CACHE_DB_FILE_NAME));
      try {
        // Missing file A has higher outputTokens (90) on "shared-k" than active file (30),
        // plus "chain-k" shared with missing file B.
        const missingA = makeCachedFile([
          makeRecord({
            dedupeKey: "shared-k",
            sessionId: "s-shared",
            totals: {
              uncachedInputTokens: 100,
              cachedInputTokens: 0,
              cacheCreationTokens: 0,
              outputTokens: 90,
              reasoningTokens: 0,
            },
          }),
          makeRecord({
            dedupeKey: "chain-k",
            sessionId: "s-chain",
            totals: {
              uncachedInputTokens: 10,
              cachedInputTokens: 0,
              cacheCreationTokens: 0,
              outputTokens: 15,
              reasoningTokens: 0,
            },
          }),
        ]);
        // Missing file B shares "chain-k" with deferred missingA (transitively deferred!).
        const missingB = makeCachedFile([
          makeRecord({
            dedupeKey: "chain-k",
            sessionId: "s-chain",
            totals: {
              uncachedInputTokens: 10,
              cachedInputTokens: 0,
              cacheCreationTokens: 0,
              outputTokens: 50,
              reasoningTokens: 0,
            },
          }),
        ]);
        // Missing file C is independent and should still retire immediately.
        const missingC = makeCachedFile([
          makeRecord({
            dedupeKey: "independent-k",
            sessionId: "s-ind",
            totals: {
              uncachedInputTokens: 10,
              cachedInputTokens: 0,
              cacheCreationTokens: 0,
              outputTokens: 25,
              reasoningTokens: 0,
            },
          }),
        ]);
        // Active file holds lower outputTokens (30) on "shared-k".
        const activeLive = makeCachedFile([
          makeRecord({
            dedupeKey: "shared-k",
            sessionId: "s-shared",
            totals: {
              uncachedInputTokens: 100,
              cachedInputTokens: 0,
              cacheCreationTokens: 0,
              outputTokens: 30,
              reasoningTokens: 0,
            },
          }),
        ]);

        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS,
          sources: [{ provider: "claude", root: "/p", volumeId: "dev-1:1" }],
          dirtyFiles: [
            // Put missingB BEFORE missingA to verify fixed-point loop handles reverse order!
            { path: "/p/b.jsonl", root: "/p", entry: missingB, seq: 1 },
            { path: "/p/a.jsonl", root: "/p", entry: missingA, seq: 2 },
            { path: "/p/c.jsonl", root: "/p", entry: missingC, seq: 3 },
            { path: "/p/live.jsonl", root: "/p", entry: activeLive, seq: 4 },
          ],
          runMaintenance: false,
        });

        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS + 1_000,
          walkObservations: [
            {
              provider: "claude",
              root: "/p",
              walkedVolumeId: "dev-1:1",
              presentPaths: new Set(["/p/live.jsonl"]),
              fullWalk: true,
              nowMs: BASE_MS + 1_000,
            },
          ],
        });

        const tRetire = BASE_MS + 1_000 + MISSING_RETIRE_AFTER_MS;
        const firstPass = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: tRetire,
          walkObservations: [
            {
              provider: "claude",
              root: "/p",
              walkedVolumeId: "dev-1:1",
              presentPaths: new Set(["/p/live.jsonl"]),
              fullWalk: true,
              nowMs: tRetire,
            },
          ],
        });

        expect(firstPass.retiredPaths).toEqual(["/p/c.jsonl"]);
        expect(firstPass.skippedIneligibleCount).toBe(2);
        const remainingActive = db.loadActiveFiles(TEST_FORMAT_MAP).files;
        expect(remainingActive.has("/p/a.jsonl")).toBe(true);
        expect(remainingActive.has("/p/b.jsonl")).toBe(true);
        expect(remainingActive.has("/p/live.jsonl")).toBe(true);
        // The 90-token copy in /p/a.jsonl is preserved!
        expect(remainingActive.get("/p/a.jsonl")?.records[0]?.totals.outputTokens).toBe(90);

        // Once live.jsonl also disappears and ages 7 days, all three retire together preserving maxes!
        const tLiveMissing = tRetire + 1_000;
        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: tLiveMissing,
          walkObservations: [
            {
              provider: "claude",
              root: "/p",
              walkedVolumeId: "dev-1:1",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: tLiveMissing,
            },
          ],
        });
        const tAllRetire = tLiveMissing + MISSING_RETIRE_AFTER_MS;
        const secondPass = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: tAllRetire,
          walkObservations: [
            {
              provider: "claude",
              root: "/p",
              walkedVolumeId: "dev-1:1",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: tAllRetire,
            },
          ],
        });
        expect(secondPass.retiredPaths).toEqual(["/p/b.jsonl", "/p/a.jsonl", "/p/live.jsonl"]);
        expect(secondPass.skippedIneligibleCount).toBe(0);
        const rollups = db.queryRetiredRollups({
          provider: "claude",
          root: "/p",
          minSlot: Math.floor(BASE_MS / QUARTER_HOUR_MS) - 1,
          maxSlot: Math.floor(BASE_MS / QUARTER_HOUR_MS) + 1,
        });
        expect(rollups.find((r) => r.sessionId === "s-shared")?.totals.outputTokens).toBe(90);
        expect(rollups.find((r) => r.sessionId === "s-chain")?.totals.outputTokens).toBe(50);
        expect(rollups.find((r) => r.sessionId === "s-ind")?.totals.outputTokens).toBe(25);
      } finally {
        db.close();
      }
    });
  });

  it("excludes Codex missing files from hasPendingMaintenance and honors passed liveDedupeKeysByPath without decompressing active blobs", () => {
    withTempDir((dir) => {
      const db = UsageCacheDb.open(NodePath.join(dir, USAGE_CACHE_DB_FILE_NAME));
      try {
        // Part A: Missing Codex file does not keep hasPendingMaintenance true or count as skippedIneligible.
        const codexFile = makeCachedFile(
          [makeRecord({ provider: "codex", model: "gpt-6-astra", dedupeKey: "codex:s1:r1" })],
          { provider: "codex" },
        );
        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS,
          sources: [{ provider: "codex", root: "/codex", volumeId: "dev-1:1" }],
          dirtyFiles: [{ path: "/codex/missing.jsonl", root: "/codex", entry: codexFile, seq: 1 }],
          runMaintenance: false,
        });
        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS + 1_000,
          walkObservations: [
            {
              provider: "codex",
              root: "/codex",
              walkedVolumeId: "dev-1:1",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: BASE_MS + 1_000,
            },
          ],
        });
        expect(db.hasPendingMaintenance()).toBe(false);
        const codexPass = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS + 1_000 + MISSING_RETIRE_AFTER_MS,
          walkObservations: [
            {
              provider: "codex",
              root: "/codex",
              walkedVolumeId: "dev-1:1",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: BASE_MS + 1_000 + MISSING_RETIRE_AFTER_MS,
            },
          ],
        });
        expect(codexPass.retiredCount).toBe(0);
        expect(codexPass.skippedIneligibleCount).toBe(0);

        // Part B: Passed liveDedupeKeysByPath is used instead of decompressing active file_blobs.
        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS,
          sources: [{ provider: "claude", root: "/p", volumeId: "dev-1:2" }],
          dirtyFiles: [
            {
              path: "/p/live.jsonl",
              root: "/p",
              entry: makeCachedFile([makeRecord({ dedupeKey: "k-live" })]),
              seq: 2,
            },
            {
              path: "/p/overlap.jsonl",
              root: "/p",
              entry: makeCachedFile([makeRecord({ dedupeKey: "k-live" })]),
              seq: 3,
            },
            {
              path: "/p/clean.jsonl",
              root: "/p",
              entry: makeCachedFile([makeRecord({ dedupeKey: "k-clean" })]),
              seq: 4,
            },
          ],
          runMaintenance: false,
        });
        // Corrupt /p/live.jsonl's stored blob in SQLite so DB decompression would decode nothing.
        db.rawConnection
          .prepare(
            "UPDATE file_blob SET data = ? WHERE file_id = (SELECT file_id FROM file WHERE path = ?)",
          )
          .run(new Uint8Array([0xde, 0xad, 0xbe, 0xef]), "/p/live.jsonl");

        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS + 2_000,
          walkObservations: [
            {
              provider: "claude",
              root: "/p",
              walkedVolumeId: "dev-1:2",
              presentPaths: new Set(["/p/live.jsonl"]),
              fullWalk: true,
              nowMs: BASE_MS + 2_000,
            },
          ],
        });
        const tRetire = BASE_MS + 2_000 + MISSING_RETIRE_AFTER_MS;
        const retireRes = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: tRetire,
          walkObservations: [
            {
              provider: "claude",
              root: "/p",
              walkedVolumeId: "dev-1:2",
              presentPaths: new Set(["/p/live.jsonl"]),
              fullWalk: true,
              nowMs: tRetire,
            },
          ],
          liveDedupeKeysByPath: new Map([
            ["/p/live.jsonl", ["k-live"]],
            ["/p/overlap.jsonl", ["k-live"]],
            ["/p/clean.jsonl", ["k-clean"]],
          ]),
        });
        // /p/overlap.jsonl was deferred because passed-in liveDedupeKeysByPath supplied "k-live"
        // without touching /p/live.jsonl's corrupted blob; /p/clean.jsonl still retired cleanly.
        expect(retireRes.retiredPaths).toEqual(["/p/clean.jsonl"]);
        expect(retireRes.skippedIneligibleCount).toBe(1);
      } finally {
        db.close();
      }
    });
  });

  it("requires current same-volume observation allowlist, adopts remounted volume_id, and counts accurate skippedUnmounted", () => {
    withTempDir((dir) => {
      const db = UsageCacheDb.open(NodePath.join(dir, USAGE_CACHE_DB_FILE_NAME));
      try {
        // Seed two sources: /volA and /volB, plus an empty /volEmpty.
        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS,
          sources: [
            { provider: "claude", root: "/volA", volumeId: "dev-A:1" },
            { provider: "claude", root: "/volB", volumeId: "dev-B:1" },
            { provider: "claude", root: "/volEmpty", volumeId: "dev-E:1" },
          ],
          dirtyFiles: [
            {
              path: "/volA/a.jsonl",
              root: "/volA",
              entry: makeCachedFile([makeRecord({ dedupeKey: "k-a" })]),
              seq: 1,
            },
            {
              path: "/volB/b.jsonl",
              root: "/volB",
              entry: makeCachedFile([makeRecord({ dedupeKey: "k-b" })]),
              seq: 2,
            },
          ],
          runMaintenance: false,
        });

        // Mark both missing on their respective same volumes.
        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS + 1_000,
          walkObservations: [
            {
              provider: "claude",
              root: "/volA",
              walkedVolumeId: "dev-A:1",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: BASE_MS + 1_000,
            },
            {
              provider: "claude",
              root: "/volB",
              walkedVolumeId: "dev-B:1",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: BASE_MS + 1_000,
            },
          ],
        });

        // 7 days later: only /volB is observed (e.g. /volA's drive is unmounted and not walked).
        // Only /volB retires; /volA MUST NOT retire!
        const tRetire = BASE_MS + 1_000 + MISSING_RETIRE_AFTER_MS;
        const partialObserved = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: tRetire,
          walkObservations: [
            {
              provider: "claude",
              root: "/volB",
              walkedVolumeId: "dev-B:1",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: tRetire,
            },
          ],
        });
        expect(partialObserved.retiredPaths).toEqual(["/volB/b.jsonl"]);
        expect(db.loadActiveFiles(TEST_FORMAT_MAP).files.has("/volA/a.jsonl")).toBe(true);

        // Accurate skippedUnmounted: 0 active files on mismatched volume -> 0 (NOT 1!).
        const emptyMismatch = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: tRetire + 1_000,
          walkObservations: [
            {
              provider: "claude",
              root: "/volEmpty",
              walkedVolumeId: "dev-other:99",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: tRetire + 1_000,
            },
          ],
          runMaintenance: false,
        });
        expect(emptyMismatch.skippedUnmountedCount).toBe(0);

        // Remounted volume adoption: /ext has keep.jsonl (still on disk) and gone.jsonl (deleted).
        // When walked on new st_dev "dev-ext-new", keep.jsonl proves the volume is mounted -> adopt!
        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS,
          sources: [{ provider: "claude", root: "/ext", volumeId: "dev-ext-old:1" }],
          dirtyFiles: [
            {
              path: "/ext/keep.jsonl",
              root: "/ext",
              entry: makeCachedFile([makeRecord({ dedupeKey: "k-keep" })]),
              seq: 3,
            },
            {
              path: "/ext/gone.jsonl",
              root: "/ext",
              entry: makeCachedFile([makeRecord({ dedupeKey: "k-gone" })]),
              seq: 4,
            },
          ],
          runMaintenance: false,
        });

        // Walk with null volumeId when ALL files are present -> wouldMiss === 0 -> skippedUnmounted === 0!
        const nullVolAllPresent = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS + 2_000,
          walkObservations: [
            {
              provider: "claude",
              root: "/ext",
              walkedVolumeId: null,
              presentPaths: new Set(["/ext/keep.jsonl", "/ext/gone.jsonl"]),
              fullWalk: true,
              nowMs: BASE_MS + 2_000,
            },
          ],
          runMaintenance: false,
        });
        expect(nullVolAllPresent.skippedUnmountedCount).toBe(0);

        // Walk on different device with NO files present -> skippedUnmounted === 2 (exact wouldMiss)!
        const unmountedAllAbsent = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS + 3_000,
          walkObservations: [
            {
              provider: "claude",
              root: "/ext",
              walkedVolumeId: "dev-rootfs:99",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: BASE_MS + 3_000,
            },
          ],
          runMaintenance: false,
        });
        expect(unmountedAllAbsent.skippedUnmountedCount).toBe(2);
        expect(db.listSources().find((s) => s.root === "/ext")?.volumeId).toBe("dev-ext-old");

        // Reboot/remount changes st_dev to "dev-ext-new", and keep.jsonl IS present -> adopts new volume_id!
        const tRemount = BASE_MS + 4_000;
        const remounted = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: tRemount,
          walkObservations: [
            {
              provider: "claude",
              root: "/ext",
              walkedVolumeId: "dev-ext-new:1",
              presentPaths: new Set(["/ext/keep.jsonl"]),
              fullWalk: true,
              nowMs: tRemount,
            },
          ],
        });
        expect(remounted.skippedUnmountedCount).toBe(0);
        expect(db.listSources().find((s) => s.root === "/ext")?.volumeId).toBe("dev-ext-new");

        // 7 days later on the adopted volume_id, /ext/gone.jsonl retires cleanly!
        const tExtRetire = tRemount + MISSING_RETIRE_AFTER_MS;
        const extRetired = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: tExtRetire,
          walkObservations: [
            {
              provider: "claude",
              root: "/ext",
              walkedVolumeId: "dev-ext-new:1",
              presentPaths: new Set(["/ext/keep.jsonl"]),
              fullWalk: true,
              nowMs: tExtRetire,
            },
          ],
        });
        expect(extRetired.retiredPaths).toEqual(["/ext/gone.jsonl"]);
      } finally {
        db.close();
      }
    });
  });

  it("deduplicates overlapping nested roots in queryRetiredSnapshot, scopes retired_key by source_id, prunes retired_key on expiry, and migrates v1 schema", () => {
    withTempDir((dir) => {
      const dbPath = NodePath.join(dir, USAGE_CACHE_DB_FILE_NAME);
      const db = UsageCacheDb.open(dbPath);
      try {
        const slotTs = Date.parse("2026-08-01T10:05:00.000Z");
        const slot = Math.floor(slotTs / QUARTER_HOUR_MS);

        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS,
          sources: [
            { provider: "claude", root: "/p", volumeId: "dev-1:1" },
            { provider: "claude", root: "/p/team", volumeId: "dev-1:2" },
            { provider: "claude", root: "/other", volumeId: "dev-1:3" },
          ],
          dirtyFiles: [
            {
              path: "/p/root-file.jsonl",
              root: "/p",
              entry: makeCachedFile([
                makeRecord({
                  timestampMs: slotTs,
                  dedupeKey: "k-root",
                  totals: {
                    uncachedInputTokens: 10,
                    cachedInputTokens: 0,
                    cacheCreationTokens: 0,
                    outputTokens: 100,
                    reasoningTokens: 0,
                  },
                }),
              ]),
              seq: 1,
            },
            {
              path: "/p/team/team-file.jsonl",
              root: "/p/team",
              entry: makeCachedFile([
                makeRecord({
                  timestampMs: slotTs,
                  dedupeKey: "k-team",
                  totals: {
                    uncachedInputTokens: 10,
                    cachedInputTokens: 0,
                    cacheCreationTokens: 0,
                    outputTokens: 250,
                    reasoningTokens: 0,
                  },
                }),
              ]),
              seq: 2,
            },
          ],
          runMaintenance: false,
        });

        // Retire both files under /p and /p/team.
        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS + 1_000,
          walkObservations: [
            {
              provider: "claude",
              root: "/p",
              walkedVolumeId: "dev-1:1",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: BASE_MS + 1_000,
            },
            {
              provider: "claude",
              root: "/p/team",
              walkedVolumeId: "dev-1:2",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: BASE_MS + 1_000,
            },
          ],
        });
        const tRetire = BASE_MS + 1_000 + MISSING_RETIRE_AFTER_MS;
        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: tRetire,
          walkObservations: [
            {
              provider: "claude",
              root: "/p",
              walkedVolumeId: "dev-1:1",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: tRetire,
            },
            {
              provider: "claude",
              root: "/p/team",
              walkedVolumeId: "dev-1:2",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: tRetire,
            },
          ],
        });

        // Overlapping roots /p and /p/team: /p/team's rollup MUST only appear under /p/team (longest root wins)!
        const nestedSnap = db.queryRetiredSnapshot({
          dirs: [
            { provider: "claude", root: "/p" },
            { provider: "claude", root: "/p/team" },
          ],
          minSlot: slot - 1,
          maxSlot: slot + 1,
          candidateDedupeKeys: ["k-root", "k-team"],
        });
        expect(nestedSnap.revision).toBe(db.getRevision());
        expect(nestedSnap.rollupsByDir[0]!.reduce((s, r) => s + r.totals.outputTokens, 0)).toBe(
          100,
        );
        expect(nestedSnap.rollupsByDir[1]!.reduce((s, r) => s + r.totals.outputTokens, 0)).toBe(
          250,
        );
        expect(nestedSnap.retiredKeys).toEqual(new Set(["k-root", "k-team"]));

        // Moving a transcript from retired /p/team to /other: when ONLY /other is scanned,
        // /other's live copy with "k-team" MUST NOT be suppressed!
        const otherOnlySnap = db.queryRetiredSnapshot({
          dirs: [{ provider: "claude", root: "/other" }],
          minSlot: slot - 1,
          maxSlot: slot + 1,
          candidateDedupeKeys: ["k-root", "k-team"],
        });
        expect(otherOnlySnap.retiredKeys.size).toBe(0);

        // Expiring retired rollups ALSO deletes retired_key rows so a restored transcript is NOT suppressed!
        const expiryCutoffMs = (slot + 1) * QUARTER_HOUR_MS;
        expect(db.hasExpiredRetiredRollups(expiryCutoffMs)).toBe(true);
        const expiredRes = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: tRetire + 1_000,
          retentionCutoffMs: expiryCutoffMs,
          runMaintenance: false,
        });
        expect(expiredRes.expiredRollups).toBe(true);
        expect(db.hasExpiredRetiredRollups(expiryCutoffMs)).toBe(false);
        expect(db.hasRetiredKeys()).toBe(false);
        const afterExpirySnap = db.queryRetiredSnapshot({
          dirs: [{ provider: "claude", root: "/p" }],
          minSlot: slot - 1,
          maxSlot: slot + 1,
          candidateDedupeKeys: ["k-root", "k-team"],
        });
        expect(afterExpirySnap.retiredKeys.size).toBe(0);
      } finally {
        db.close();
      }

      // v1 -> v2 schema migration upgrades old single-column retired_key(hash) cleanly.
      const v1Path = NodePath.join(dir, "legacy-v1.sqlite");
      const rawV1 = new NodeSqlite.DatabaseSync(v1Path);
      try {
        rawV1.exec(`
          CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
          INSERT INTO meta (key, value) VALUES ('version', '1'), ('import_state', 'complete');
          CREATE TABLE retired_key (hash BLOB PRIMARY KEY) WITHOUT ROWID;
          INSERT INTO retired_key (hash) VALUES (X'0102030405060708090a0b0c0d0e0f10');
        `);
      } finally {
        rawV1.close();
      }
      const migratedV2 = UsageCacheDb.open(v1Path);
      try {
        const cols = (
          migratedV2.rawConnection.prepare("PRAGMA table_info(retired_key)").all() as Array<{
            readonly name: string;
          }>
        ).map((c) => c.name);
        expect(cols).toEqual(expect.arrayContaining(["hash", "source_id", "slot"]));
        expect(migratedV2.getMeta("version")).toBe("2");
      } finally {
        migratedV2.close();
      }
    });
  });

  it("aborts migration and keeps legacy JSON intact when any transcript or Antigravity entry fails to decode", () => {
    // Case A: transcript JSON with one valid entry and one rejected/corrupt entry.
    withTempDir((stateDir) => {
      const scanCache: ScanCache = new Map([
        ["/projects/good.jsonl", makeCachedFile([makeRecord({ dedupeKey: "m-good" })])],
      ]);
      const encoded = JSON.parse(
        [...makeScanCacheWriter(TEST_FORMAT_MAP)(scanCache, {})].join(""),
      ) as {
        files: Record<string, unknown>;
      };
      encoded.files["/projects/bad.jsonl"] = { s: "not-a-number", p: "claude", r: [], t: [] };
      const scanJsonPath = NodePath.join(stateDir, SCAN_CACHE_FILE_NAME);
      const scanText = JSON.stringify(encoded);
      NodeFS.writeFileSync(scanJsonPath, scanText);

      const res = openUsageCacheWithMigration({ stateDir, formats: TEST_FORMAT_MAP });
      expect(res.mode).toBe("fallback-json");
      expect(res.outcome).toBe("mismatch");
      expect(res.db).toBeNull();
      expect(NodeFS.existsSync(scanJsonPath)).toBe(true);
      expect(NodeFS.readFileSync(scanJsonPath, "utf8")).toBe(scanText);
      expect(readUsageCacheRevision(NodePath.join(stateDir, USAGE_CACHE_DB_FILE_NAME))).toBeNull();
    });

    // Case B: Antigravity JSON with one valid DB and one rejected/corrupt DB (negative tokens).
    withTempDir((stateDir) => {
      const agyCache = makeAntigravityUsageCache();
      agyCache.databases.set("/agy/good.db", {
        fingerprint: "1:2:3/-",
        data: { models: new Map(), candidates: [] },
      });
      const encoded = JSON.parse(encodeAntigravityUsageCache(agyCache)) as {
        databases: Record<string, unknown>;
      };
      encoded.databases["/agy/bad.db"] = { f: 12345, c: "invalid" };
      const agyJsonPath = NodePath.join(stateDir, ANTIGRAVITY_CACHE_FILE_NAME);
      const agyText = JSON.stringify(encoded);
      NodeFS.writeFileSync(agyJsonPath, agyText);

      const res = openUsageCacheWithMigration({ stateDir, formats: TEST_FORMAT_MAP });
      expect(res.mode).toBe("fallback-json");
      expect(res.outcome).toBe("mismatch");
      expect(res.db).toBeNull();
      expect(NodeFS.existsSync(agyJsonPath)).toBe(true);
      expect(NodeFS.readFileSync(agyJsonPath, "utf8")).toBe(agyText);
    });
  });

  it("sets 0o600 permissions, refuses empty JSON fallback on transient lock for complete DB, and guards concurrent import_state transitions", () => {
    withTempDir((stateDir) => {
      const opened = openUsageCacheWithMigration({ stateDir, formats: TEST_FORMAT_MAP });
      expect(opened.mode).toBe("sqlite");
      const dbPath = opened.db!.path;
      opened.db!.close();

      if (NodePath.sep === "/") {
        expect(NodeFS.statSync(dbPath).mode & 0o777).toBe(0o600);
        for (const suffix of ["-wal", "-shm"]) {
          if (NodeFS.existsSync(`${dbPath}${suffix}`)) {
            expect(NodeFS.statSync(`${dbPath}${suffix}`).mode & 0o777).toBe(0o600);
          }
        }
      }

      // Hold a true OS-level exclusive lock on the already-complete DB (in WAL mode a bare
      // BEGIN EXCLUSIVE still lets readers open, whereas locking_mode=EXCLUSIVE blocks all peers):
      // openUsageCacheWithMigration MUST NOT silently fall back to an empty JSON cache!
      const blocker = new NodeSqlite.DatabaseSync(dbPath);
      try {
        blocker.exec("PRAGMA locking_mode = EXCLUSIVE");
        blocker.exec("BEGIN EXCLUSIVE");
        blocker.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('_lock_probe', '1')");
        blocker.exec("COMMIT");
        let caught: unknown;
        try {
          openUsageCacheWithMigration({
            stateDir,
            formats: TEST_FORMAT_MAP,
            openOptions: { busyTimeoutMs: 15, retryDelaysMs: [5, 5] },
          });
        } catch (cause) {
          caught = cause;
        }
        expect(isSqliteBusyError(caught)).toBe(true);
      } finally {
        try {
          if (blocker.isTransaction) blocker.exec("ROLLBACK");
          blocker.exec("DELETE FROM meta WHERE key = '_lock_probe'");
          blocker.exec("PRAGMA locking_mode = NORMAL");
        } catch {}
        blocker.close();
      }
    });

    // Concurrent opener race: if a competing opener already reached 'complete' before our
    // Step 3 parity check fails, we adopt SQLite and NEVER overwrite 'complete' with 'mismatch'.
    withTempDir((stateDir) => {
      const scanCache: ScanCache = new Map([
        ["/projects/a.jsonl", makeCachedFile([makeRecord({ dedupeKey: "m1" })])],
      ]);
      const scanJsonPath = NodePath.join(stateDir, SCAN_CACHE_FILE_NAME);
      NodeFS.writeFileSync(
        scanJsonPath,
        [...makeScanCacheWriter(TEST_FORMAT_MAP)(scanCache, {})].join(""),
      );

      const res = openUsageCacheWithMigration({
        stateDir,
        formats: TEST_FORMAT_MAP,
        testHooks: {
          corruptAfterReopen: (dbPath) => {
            const peer = new NodeSqlite.DatabaseSync(dbPath);
            try {
              // Simulate a peer completing migration and mutating state afterwards.
              peer.exec("DELETE FROM file_blob");
              peer.exec("UPDATE meta SET value = 'complete' WHERE key = 'import_state'");
            } finally {
              peer.close();
            }
          },
        },
      });
      expect(res.mode).toBe("sqlite");
      expect(res.outcome).toBeNull();
      expect(res.db?.getImportState()).toBe("complete");
      res.db?.close();
    });
  });

  it("reparents migrated files under synthetic subdirectory roots only once mounted and retires them cleanly", () => {
    withTempDir((stateDir) => {
      // Legacy JSON with NO sourceAliases or coveredSince -> migration creates synthetic source
      // /projects/repo-sub with volume_id = NULL.
      const scanCache: ScanCache = new Map([
        [
          "/projects/repo-sub/s1.jsonl",
          makeCachedFile([
            makeRecord({
              dedupeKey: "syn-1",
              totals: {
                uncachedInputTokens: 20,
                cachedInputTokens: 0,
                cacheCreationTokens: 0,
                outputTokens: 77,
                reasoningTokens: 0,
              },
            }),
          ]),
        ],
        [
          "/projects/repo-sub/keep.jsonl",
          makeCachedFile([makeRecord({ dedupeKey: "syn-keep", sessionId: "session-keep" })]),
        ],
      ]);
      NodeFS.writeFileSync(
        NodePath.join(stateDir, SCAN_CACHE_FILE_NAME),
        [...makeScanCacheWriter(TEST_FORMAT_MAP)(scanCache, {})].join(""),
      );

      const migrated = openUsageCacheWithMigration({ stateDir, formats: TEST_FORMAT_MAP });
      expect(migrated.mode).toBe("sqlite");
      const db = migrated.db!;
      try {
        expect(db.listSources()).toEqual([
          expect.objectContaining({
            provider: "claude",
            root: "/projects/repo-sub",
            volumeId: null,
          }),
        ]);

        // An empty walk of /projects MUST NOT adopt volume_id or mark migrated files missing.
        const emptyWalk = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS + 500,
          sources: [{ provider: "claude", root: "/projects", volumeId: "dev-rootfs:99" }],
          walkObservations: [
            {
              provider: "claude",
              root: "/projects",
              walkedVolumeId: "dev-rootfs:99",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: BASE_MS + 500,
            },
          ],
        });
        expect(emptyWalk.skippedUnmountedCount).toBe(2);
        expect(emptyWalk.changed).toBe(false);
        expect(db.listSources()).toEqual([
          expect.objectContaining({ root: "/projects/repo-sub", volumeId: null }),
        ]);

        // Full walk of /projects with sibling keep.jsonl present proves the volume is mounted ->
        // reparents both files to /projects, removes synthetic source, and marks s1.jsonl missing!
        const walk1 = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS + 1_000,
          sources: [{ provider: "claude", root: "/projects", volumeId: "dev-1:1" }],
          walkObservations: [
            {
              provider: "claude",
              root: "/projects",
              walkedVolumeId: "dev-1:1",
              presentPaths: new Set(["/projects/repo-sub/keep.jsonl"]),
              fullWalk: true,
              nowMs: BASE_MS + 1_000,
            },
          ],
        });
        expect(walk1.changed).toBe(true);
        expect(walk1.skippedUnmountedCount).toBe(0);
        expect(db.listSources()).toEqual([
          expect.objectContaining({ root: "/projects", volumeId: "dev-1" }),
        ]);

        // 7 days later, the reparented missing file retires cleanly into /projects's retired_rollup!
        const tRetire = BASE_MS + 1_000 + MISSING_RETIRE_AFTER_MS;
        const walk2 = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: tRetire,
          walkObservations: [
            {
              provider: "claude",
              root: "/projects",
              walkedVolumeId: "dev-1:1",
              presentPaths: new Set(["/projects/repo-sub/keep.jsonl"]),
              fullWalk: true,
              nowMs: tRetire,
            },
          ],
        });
        expect(walk2.retiredPaths).toEqual(["/projects/repo-sub/s1.jsonl"]);
        const snap = db.queryRetiredSnapshot({
          dirs: [{ provider: "claude", root: "/projects" }],
          minSlot: Math.floor(BASE_MS / QUARTER_HOUR_MS) - 1,
          maxSlot: Math.floor(BASE_MS / QUARTER_HOUR_MS) + 1,
          candidateDedupeKeys: ["syn-1"],
        });
        expect(snap.rollupsByDir[0]).toHaveLength(1);
        expect(snap.rollupsByDir[0]![0]?.totals.outputTokens).toBe(77);
      } finally {
        db.close();
      }
    });
  });

  it("preserves volume_id = NULL unmounted guard against batch.sources pre-upsert and descendant synthetic walks", () => {
    withTempDir((dir) => {
      const db = UsageCacheDb.open(NodePath.join(dir, USAGE_CACHE_DB_FILE_NAME));
      try {
        // Path A: Existing legacy source with volume_id = NULL and an active file.
        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS,
          sources: [{ provider: "claude", root: "/legacy", volumeId: null, coveredSince: BASE_MS }],
          dirtyFiles: [
            {
              path: "/legacy/a.jsonl",
              root: "/legacy",
              entry: makeCachedFile([makeRecord({ dedupeKey: "k-leg" })]),
              seq: 1,
            },
          ],
          runMaintenance: false,
        });
        expect(db.listSources().find((s) => s.root === "/legacy")?.volumeId).toBeNull();

        // Batch supplying BOTH sources (with observed dev) AND empty walkObservation MUST NOT
        // overwrite volume_id from NULL or mark /legacy/a.jsonl missing!
        const legacyEmpty = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS + 1_000,
          sources: [{ provider: "claude", root: "/legacy", volumeId: "dev-rootfs:99" }],
          walkObservations: [
            {
              provider: "claude",
              root: "/legacy",
              walkedVolumeId: "dev-rootfs:99",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: BASE_MS + 1_000,
            },
          ],
        });
        expect(legacyEmpty.skippedUnmountedCount).toBe(1);
        expect(legacyEmpty.retiredCount).toBe(0);
        expect(db.listSources().find((s) => s.root === "/legacy")?.volumeId).toBeNull();
        expect(
          (
            db.rawConnection
              .prepare("SELECT missing_since FROM file WHERE path = ?")
              .get("/legacy/a.jsonl") as { readonly missing_since: number | null }
          ).missing_since,
        ).toBeNull();

        // Path B: Descendant synthetic source (volume_id = NULL) with NO parent source yet.
        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS,
          sources: [{ provider: "claude", root: "/ext/sub", volumeId: null }],
          dirtyFiles: [
            {
              path: "/ext/sub/b.jsonl",
              root: "/ext/sub",
              entry: makeCachedFile([makeRecord({ dedupeKey: "k-sub" })]),
              seq: 2,
            },
          ],
          runMaintenance: false,
        });

        // Empty walk over parent /ext WITHOUT batch.sources MUST NOT create parent /ext or mark missing.
        const descWalkOnly = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS + 2_000,
          walkObservations: [
            {
              provider: "claude",
              root: "/ext",
              walkedVolumeId: "dev-rootfs:99",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: BASE_MS + 2_000,
            },
          ],
        });
        expect(descWalkOnly.skippedUnmountedCount).toBe(1);
        expect(descWalkOnly.changed).toBe(false);
        expect(db.listSources().find((s) => s.root === "/ext")).toBeUndefined();
        expect(
          (
            db.rawConnection
              .prepare("SELECT missing_since FROM file WHERE path = ?")
              .get("/ext/sub/b.jsonl") as { readonly missing_since: number | null }
          ).missing_since,
        ).toBeNull();

        // Empty walk over parent /ext WITH batch.sources (including coveredSince) still leaves volume_id NULL.
        const descWithSource = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS + 3_000,
          sources: [
            { provider: "claude", root: "/ext", volumeId: "dev-rootfs:99", coveredSince: BASE_MS },
          ],
          walkObservations: [
            {
              provider: "claude",
              root: "/ext",
              walkedVolumeId: "dev-rootfs:99",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: BASE_MS + 3_000,
            },
          ],
        });
        expect(descWithSource.skippedUnmountedCount).toBe(1);
        expect(db.listSources().find((s) => s.root === "/ext")?.volumeId).toBeNull();
        expect(
          (
            db.rawConnection
              .prepare("SELECT missing_since FROM file WHERE path = ?")
              .get("/ext/sub/b.jsonl") as { readonly missing_since: number | null }
          ).missing_since,
        ).toBeNull();
      } finally {
        db.close();
      }
    });
  });

  it("tracks meta.retired_revision independently of Antigravity/file writes and classifies SQLITE_FULL as transient", () => {
    withTempDir((stateDir) => {
      const opened = openUsageCacheWithMigration({ stateDir, formats: TEST_FORMAT_MAP });
      expect(opened.mode).toBe("sqlite");
      const db = opened.db!;
      try {
        expect(db.getMeta("retired_revision")).toBe("0");
        expect(db.getRetiredRevision()).toBe("0");

        const slotTs = Date.parse("2026-08-01T10:05:00.000Z");
        const slot = Math.floor(slotTs / QUARTER_HOUR_MS);
        const batch1 = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS,
          sources: [{ provider: "claude", root: "/p", volumeId: "dev-1:1" }],
          dirtyFiles: [
            {
              path: "/p/a.jsonl",
              root: "/p",
              entry: makeCachedFile([makeRecord({ timestampMs: slotTs, dedupeKey: "k-rev" })]),
              seq: 1,
            },
          ],
          runMaintenance: false,
        });
        expect(batch1.revision).toBe("1");
        expect(batch1.retiredRevision).toBe("0");

        // Antigravity writes bump meta.revision ONLY; meta.retired_revision stays "0".
        db.upsertAntigravityDatabases(
          new Map([
            ["/agy/a.db", { fingerprint: "1:2:3/-", data: { models: new Map(), candidates: [] } }],
          ]),
        );
        expect(db.getRevision()).toBe("2");
        expect(db.getRetiredRevision()).toBe("0");

        const snapBefore = db.queryRetiredSnapshot({
          dirs: [{ provider: "claude", root: "/p" }],
          minSlot: slot - 1,
          maxSlot: slot + 1,
          candidateDedupeKeys: [],
        });
        expect(snapBefore.revision).toBe("2");
        expect(snapBefore.retiredRevision).toBe("0");

        // Retiring a file bumps retired_revision ("0" -> "1").
        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS + 1_000,
          walkObservations: [
            {
              provider: "claude",
              root: "/p",
              walkedVolumeId: "dev-1:1",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: BASE_MS + 1_000,
            },
          ],
        });
        const tRetire = BASE_MS + 1_000 + MISSING_RETIRE_AFTER_MS;
        const retired = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: tRetire,
          walkObservations: [
            {
              provider: "claude",
              root: "/p",
              walkedVolumeId: "dev-1:1",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: tRetire,
            },
          ],
        });
        expect(retired.retiredCount).toBe(1);
        expect(retired.retiredRevision).toBe("1");

        // Expiring retired rollups bumps retired_revision ("1" -> "2").
        const expired = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: tRetire + 1_000,
          retentionCutoffMs: (slot + 1) * QUARTER_HOUR_MS,
          runMaintenance: false,
        });
        expect(expired.expiredRollups).toBe(true);
        expect(expired.retiredRevision).toBe("2");
        expect(
          db.queryRetiredSnapshot({
            dirs: [{ provider: "claude", root: "/p" }],
            minSlot: slot - 1,
            maxSlot: slot + 1,
            candidateDedupeKeys: [],
          }).retiredRevision,
        ).toBe("2");

        // Real SQLITE_FULL (errcode 13) triggered by max_page_count is classified as transient.
        db.rawConnection.exec("PRAGMA max_page_count = 1");
        let fullErr: unknown;
        try {
          db.setMeta("pad", NodeCrypto.randomBytes(65_536).toString("hex"));
        } catch (cause) {
          fullErr = cause;
        }
        expect(isSqliteFullError(fullErr)).toBe(true);
        expect(isSqliteTransientWriteError(fullErr)).toBe(true);
        expect(isSqliteCorruptionOrIoError(fullErr)).toBe(false);
        expect(isSqliteBusyError(fullErr)).toBe(false);
      } finally {
        db.close();
      }
    });
  });

  it("keeps cross-root duplicate copies raw on retirement (both late against retired_key and same-batch)", () => {
    withTempDir((dir) => {
      const db = UsageCacheDb.open(NodePath.join(dir, USAGE_CACHE_DB_FILE_NAME));
      try {
        const slotTs = Date.parse("2026-08-01T10:05:00.000Z");
        const slot = Math.floor(slotTs / QUARTER_HOUR_MS);

        // Part A: Retire "k-shared" under /rootA, then add a late copy under /rootB.
        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS,
          sources: [
            { provider: "claude", root: "/rootA", volumeId: "dev-1:1" },
            { provider: "claude", root: "/rootB", volumeId: "dev-1:2" },
          ],
          dirtyFiles: [
            {
              path: "/rootA/a.jsonl",
              root: "/rootA",
              entry: makeCachedFile([
                makeRecord({
                  timestampMs: slotTs,
                  dedupeKey: "k-shared",
                  totals: {
                    uncachedInputTokens: 10,
                    cachedInputTokens: 0,
                    cacheCreationTokens: 0,
                    outputTokens: 100,
                    reasoningTokens: 0,
                  },
                }),
              ]),
              seq: 1,
            },
          ],
          runMaintenance: false,
        });
        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS + 1_000,
          walkObservations: [
            {
              provider: "claude",
              root: "/rootA",
              walkedVolumeId: "dev-1:1",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: BASE_MS + 1_000,
            },
          ],
        });
        const tRetireA = BASE_MS + 1_000 + MISSING_RETIRE_AFTER_MS;
        const retireA = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: tRetireA,
          walkObservations: [
            {
              provider: "claude",
              root: "/rootA",
              walkedVolumeId: "dev-1:1",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: tRetireA,
            },
          ],
        });
        expect(retireA.retiredPaths).toEqual(["/rootA/a.jsonl"]);

        // Now a copy of "k-shared" appears under /rootB, disappears, and ages 7 days -> MUST stay raw!
        const tLate = tRetireA + 1_000;
        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: tLate,
          dirtyFiles: [
            {
              path: "/rootB/b-late.jsonl",
              root: "/rootB",
              entry: makeCachedFile([
                makeRecord({
                  timestampMs: slotTs,
                  dedupeKey: "k-shared",
                  totals: {
                    uncachedInputTokens: 10,
                    cachedInputTokens: 0,
                    cacheCreationTokens: 0,
                    outputTokens: 100,
                    reasoningTokens: 0,
                  },
                }),
              ]),
              seq: 2,
            },
          ],
          runMaintenance: false,
        });
        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: tLate + 1_000,
          walkObservations: [
            {
              provider: "claude",
              root: "/rootB",
              walkedVolumeId: "dev-1:2",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: tLate + 1_000,
            },
          ],
        });
        const tRetireB = tLate + 1_000 + MISSING_RETIRE_AFTER_MS;
        const retireLateB = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: tRetireB,
          walkObservations: [
            {
              provider: "claude",
              root: "/rootB",
              walkedVolumeId: "dev-1:2",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: tRetireB,
            },
          ],
        });
        expect(retireLateB.retiredCount).toBe(0);
        expect(retireLateB.skippedIneligibleCount).toBe(1);
        expect(db.loadActiveFiles(TEST_FORMAT_MAP).files.has("/rootB/b-late.jsonl")).toBe(true);

        // When both /rootA and /rootB are enabled, /rootA's retired_key suppresses /rootB's raw copy.
        const bothSnap = db.queryRetiredSnapshot({
          dirs: [
            { provider: "claude", root: "/rootA" },
            { provider: "claude", root: "/rootB" },
          ],
          minSlot: slot - 1,
          maxSlot: slot + 1,
          candidateDedupeKeys: ["k-shared"],
        });
        expect(bothSnap.retiredKeys.has("k-shared")).toBe(true);
        expect(bothSnap.rollupsByDir[1]).toHaveLength(0);

        // When ONLY /rootB is enabled, retiredKeys is empty so /rootB's raw copy IS still counted!
        const onlyBSnap = db.queryRetiredSnapshot({
          dirs: [{ provider: "claude", root: "/rootB" }],
          minSlot: slot - 1,
          maxSlot: slot + 1,
          candidateDedupeKeys: ["k-shared"],
        });
        expect(onlyBSnap.retiredKeys.size).toBe(0);

        // Part B: Two copies under different roots retiring together in the same batch stay raw
        // (along with transitively linked files), while independent files still retire.
        const tBatch = tRetireB + 1_000;
        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: tBatch,
          dirtyFiles: [
            {
              path: "/rootA/cross-a.jsonl",
              root: "/rootA",
              entry: makeCachedFile([
                makeRecord({ timestampMs: slotTs, dedupeKey: "k-batch-cross" }),
                makeRecord({ timestampMs: slotTs, dedupeKey: "k-batch-chain" }),
              ]),
              seq: 3,
            },
            {
              path: "/rootA/chain-a.jsonl",
              root: "/rootA",
              entry: makeCachedFile([
                makeRecord({ timestampMs: slotTs, dedupeKey: "k-batch-chain" }),
              ]),
              seq: 4,
            },
            {
              path: "/rootA/ind-a.jsonl",
              root: "/rootA",
              entry: makeCachedFile([
                makeRecord({ timestampMs: slotTs, dedupeKey: "k-batch-ind" }),
              ]),
              seq: 5,
            },
            {
              path: "/rootB/cross-b.jsonl",
              root: "/rootB",
              entry: makeCachedFile([
                makeRecord({ timestampMs: slotTs, dedupeKey: "k-batch-cross" }),
              ]),
              seq: 6,
            },
          ],
          runMaintenance: false,
        });
        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: tBatch + 1_000,
          walkObservations: [
            {
              provider: "claude",
              root: "/rootA",
              walkedVolumeId: "dev-1:1",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: tBatch + 1_000,
            },
            {
              provider: "claude",
              root: "/rootB",
              walkedVolumeId: "dev-1:2",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: tBatch + 1_000,
            },
          ],
        });
        const tRetireBatch = tBatch + 1_000 + MISSING_RETIRE_AFTER_MS;
        const batchRetire = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: tRetireBatch,
          walkObservations: [
            {
              provider: "claude",
              root: "/rootA",
              walkedVolumeId: "dev-1:1",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: tRetireBatch,
            },
            {
              provider: "claude",
              root: "/rootB",
              walkedVolumeId: "dev-1:2",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: tRetireBatch,
            },
          ],
        });
        expect(batchRetire.retiredPaths).toEqual(["/rootA/ind-a.jsonl"]);
        // b-late.jsonl + cross-a.jsonl + chain-a.jsonl + cross-b.jsonl = 4 deferred raw files.
        expect(batchRetire.skippedIneligibleCount).toBe(4);
        const activeAfter = db.loadActiveFiles(TEST_FORMAT_MAP).files;
        expect(activeAfter.has("/rootA/cross-a.jsonl")).toBe(true);
        expect(activeAfter.has("/rootA/chain-a.jsonl")).toBe(true);
        expect(activeAfter.has("/rootB/cross-b.jsonl")).toBe(true);
        expect(activeAfter.has("/rootA/ind-a.jsonl")).toBe(false);
      } finally {
        db.close();
      }
    });
  });

  it("does not let a newly scanned file on a replacement volume adopt volume_id or mark pre-existing files missing", () => {
    withTempDir((dir) => {
      const db = UsageCacheDb.open(NodePath.join(dir, USAGE_CACHE_DB_FILE_NAME));
      try {
        // Case A: source.volume_id IS NULL with a pre-existing file.
        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS,
          sources: [{ provider: "claude", root: "/legacy", volumeId: null }],
          dirtyFiles: [
            {
              path: "/legacy/old.jsonl",
              root: "/legacy",
              entry: makeCachedFile([makeRecord({ dedupeKey: "k-leg-old" })]),
              seq: 1,
            },
            {
              path: "/legacy/gone.jsonl",
              root: "/legacy",
              entry: makeCachedFile([makeRecord({ dedupeKey: "k-leg-gone" })]),
              seq: 2,
            },
          ],
          runMaintenance: false,
        });

        // Brand-new file scanned from a replacement volume in the same commitBatch MUST NOT adopt volume_id.
        const legacyReplace = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS + 1_000,
          sources: [{ provider: "claude", root: "/legacy", volumeId: "dev-replace:1" }],
          dirtyFiles: [
            {
              path: "/legacy/new-on-replace.jsonl",
              root: "/legacy",
              entry: makeCachedFile([makeRecord({ dedupeKey: "k-leg-new" })]),
              seq: 3,
            },
          ],
          walkObservations: [
            {
              provider: "claude",
              root: "/legacy",
              walkedVolumeId: "dev-replace:1",
              presentPaths: new Set(["/legacy/new-on-replace.jsonl"]),
              fullWalk: true,
              nowMs: BASE_MS + 1_000,
            },
          ],
        });
        expect(legacyReplace.skippedUnmountedCount).toBe(2);
        expect(db.listSources().find((s) => s.root === "/legacy")?.volumeId).toBeNull();
        expect(
          (
            db.rawConnection
              .prepare("SELECT missing_since FROM file WHERE path = ?")
              .get("/legacy/old.jsonl") as { readonly missing_since: number | null }
          ).missing_since,
        ).toBeNull();

        // Case B: Descendant synthetic source (volume_id IS NULL) with no parent source yet.
        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS,
          sources: [{ provider: "claude", root: "/ext/sub", volumeId: null }],
          dirtyFiles: [
            {
              path: "/ext/sub/old.jsonl",
              root: "/ext/sub",
              entry: makeCachedFile([makeRecord({ dedupeKey: "k-ext-old" })]),
              seq: 4,
            },
          ],
          runMaintenance: false,
        });
        const extReplace = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS + 2_000,
          dirtyFiles: [
            {
              path: "/ext/new.jsonl",
              root: "/ext",
              entry: makeCachedFile([makeRecord({ dedupeKey: "k-ext-new" })]),
              seq: 5,
            },
          ],
          walkObservations: [
            {
              provider: "claude",
              root: "/ext",
              walkedVolumeId: "dev-replace:2",
              presentPaths: new Set(["/ext/new.jsonl"]),
              fullWalk: true,
              nowMs: BASE_MS + 2_000,
            },
          ],
        });
        expect(extReplace.skippedUnmountedCount).toBe(1);
        expect(db.listSources().find((s) => s.root === "/ext")?.volumeId).toBeNull();
        expect(db.listSources().find((s) => s.root === "/ext/sub")?.volumeId).toBeNull();
        expect(
          (
            db.rawConnection
              .prepare("SELECT missing_since FROM file WHERE path = ?")
              .get("/ext/sub/old.jsonl") as { readonly missing_since: number | null }
          ).missing_since,
        ).toBeNull();

        // Case C: Existing source with saved volume_id = "dev-orig" and a new file on "dev-replace".
        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS,
          sources: [{ provider: "claude", root: "/vol", volumeId: "dev-orig:10" }],
          dirtyFiles: [
            {
              path: "/vol/old.jsonl",
              root: "/vol",
              entry: makeCachedFile([makeRecord({ dedupeKey: "k-vol-old" })]),
              seq: 6,
            },
          ],
          runMaintenance: false,
        });
        const volReplace = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS + 3_000,
          dirtyFiles: [
            {
              path: "/vol/new.jsonl",
              root: "/vol",
              entry: makeCachedFile([makeRecord({ dedupeKey: "k-vol-new" })]),
              seq: 7,
            },
          ],
          walkObservations: [
            {
              provider: "claude",
              root: "/vol",
              walkedVolumeId: "dev-replace:3",
              presentPaths: new Set(["/vol/new.jsonl"]),
              fullWalk: true,
              nowMs: BASE_MS + 3_000,
            },
          ],
        });
        expect(volReplace.skippedUnmountedCount).toBe(1);
        expect(db.listSources().find((s) => s.root === "/vol")?.volumeId).toBe("dev-orig");
        expect(
          (
            db.rawConnection
              .prepare("SELECT missing_since FROM file WHERE path = ?")
              .get("/vol/old.jsonl") as { readonly missing_since: number | null }
          ).missing_since,
        ).toBeNull();

        // Case D: A previously known active file (even if modified in dirtyFiles) DOES authorize adoption.
        const legacyValid = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS + 4_000,
          dirtyFiles: [
            {
              path: "/legacy/old.jsonl",
              root: "/legacy",
              entry: makeCachedFile([makeRecord({ dedupeKey: "k-leg-old" })], {
                size: 512,
                mtimeMs: BASE_MS + 4_000,
              }),
              seq: 1,
            },
          ],
          walkObservations: [
            {
              provider: "claude",
              root: "/legacy",
              walkedVolumeId: "dev-real:7",
              presentPaths: new Set(["/legacy/old.jsonl"]),
              fullWalk: true,
              nowMs: BASE_MS + 4_000,
            },
          ],
        });
        expect(legacyValid.skippedUnmountedCount).toBe(0);
        expect(db.listSources().find((s) => s.root === "/legacy")?.volumeId).toBe("dev-real");
        expect(
          (
            db.rawConnection
              .prepare("SELECT missing_since FROM file WHERE path = ?")
              .get("/legacy/gone.jsonl") as { readonly missing_since: number | null }
          ).missing_since,
        ).toBe(BASE_MS + 4_000);
      } finally {
        db.close();
      }
    });
  });

  it("propagates retirement deferrals across long transitive chains via O(N) BFS while retiring independent files", () => {
    withTempDir((dir) => {
      const db = UsageCacheDb.open(NodePath.join(dir, USAGE_CACHE_DB_FILE_NAME));
      try {
        const slotTs = Date.parse("2026-08-01T10:05:00.000Z");
        // First retire a key under /rootC to exercise retired_key cross-root seeding too.
        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS,
          sources: [
            { provider: "claude", root: "/rootA", volumeId: "dev-1:1" },
            { provider: "claude", root: "/rootB", volumeId: "dev-1:2" },
            { provider: "claude", root: "/rootC", volumeId: "dev-1:3" },
          ],
          dirtyFiles: [
            {
              path: "/rootC/retired-seed.jsonl",
              root: "/rootC",
              entry: makeCachedFile([makeRecord({ timestampMs: slotTs, dedupeKey: "k-ret-seed" })]),
              seq: 1,
            },
          ],
          runMaintenance: false,
        });
        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS + 1_000,
          walkObservations: [
            {
              provider: "claude",
              root: "/rootC",
              walkedVolumeId: "dev-1:3",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: BASE_MS + 1_000,
            },
          ],
        });
        const tRetireSeed = BASE_MS + 1_000 + MISSING_RETIRE_AFTER_MS;
        expect(
          db.commitBatch({
            formats: TEST_FORMAT_MAP,
            nowMs: tRetireSeed,
            walkObservations: [
              {
                provider: "claude",
                root: "/rootC",
                walkedVolumeId: "dev-1:3",
                presentPaths: new Set(),
                fullWalk: true,
                nowMs: tRetireSeed,
              },
            ],
          }).retiredPaths,
        ).toEqual(["/rootC/retired-seed.jsonl"]);

        const tSetup = tRetireSeed + 1_000;
        const chainLen = 30;
        const dirtyFiles: Array<{
          readonly path: string;
          readonly root: string;
          readonly entry: CachedFile;
          readonly seq: number;
        }> = [];
        let seq = 10;

        // Live file anchoring a 30-hop transitive chain in /rootA.
        dirtyFiles.push({
          path: "/rootA/live-anchor.jsonl",
          root: "/rootA",
          entry: makeCachedFile([makeRecord({ timestampMs: slotTs, dedupeKey: "live-0" })]),
          seq: seq++,
        });
        for (let i = 0; i < chainLen; i++) {
          dirtyFiles.push({
            path: `/rootA/live-chain-${i}.jsonl`,
            root: "/rootA",
            entry: makeCachedFile([
              makeRecord({ timestampMs: slotTs, dedupeKey: `live-${i}` }),
              makeRecord({ timestampMs: slotTs, dedupeKey: `live-${i + 1}` }),
            ]),
            seq: seq++,
          });
        }

        // Cross-root conflict between /rootA and /rootB propagating through a 30-hop chain in /rootA.
        dirtyFiles.push({
          path: "/rootB/cross-seed.jsonl",
          root: "/rootB",
          entry: makeCachedFile([makeRecord({ timestampMs: slotTs, dedupeKey: "cross-0" })]),
          seq: seq++,
        });
        for (let i = 0; i < chainLen; i++) {
          dirtyFiles.push({
            path: `/rootA/cross-chain-${i}.jsonl`,
            root: "/rootA",
            entry: makeCachedFile([
              makeRecord({ timestampMs: slotTs, dedupeKey: `cross-${i}` }),
              makeRecord({ timestampMs: slotTs, dedupeKey: `cross-${i + 1}` }),
            ]),
            seq: seq++,
          });
        }

        // Retired-key conflict from /rootC propagating through a 2-hop chain in /rootA.
        dirtyFiles.push(
          {
            path: "/rootA/ret-hop-0.jsonl",
            root: "/rootA",
            entry: makeCachedFile([
              makeRecord({ timestampMs: slotTs, dedupeKey: "k-ret-seed" }),
              makeRecord({ timestampMs: slotTs, dedupeKey: "k-ret-link" }),
            ]),
            seq: seq++,
          },
          {
            path: "/rootA/ret-hop-1.jsonl",
            root: "/rootA",
            entry: makeCachedFile([makeRecord({ timestampMs: slotTs, dedupeKey: "k-ret-link" })]),
            seq: seq++,
          },
        );

        // Two independent files in /rootA sharing a same-root key + one independent file in /rootB.
        dirtyFiles.push(
          {
            path: "/rootA/ind-1.jsonl",
            root: "/rootA",
            entry: makeCachedFile([
              makeRecord({ timestampMs: slotTs, dedupeKey: "ind-same-root" }),
            ]),
            seq: seq++,
          },
          {
            path: "/rootA/ind-2.jsonl",
            root: "/rootA",
            entry: makeCachedFile([
              makeRecord({ timestampMs: slotTs, dedupeKey: "ind-same-root" }),
            ]),
            seq: seq++,
          },
          {
            path: "/rootB/ind-b.jsonl",
            root: "/rootB",
            entry: makeCachedFile([makeRecord({ timestampMs: slotTs, dedupeKey: "ind-b-key" })]),
            seq: seq++,
          },
        );

        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: tSetup,
          dirtyFiles,
          runMaintenance: false,
        });

        // Mark everything missing except /rootA/live-anchor.jsonl.
        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: tSetup + 1_000,
          walkObservations: [
            {
              provider: "claude",
              root: "/rootA",
              walkedVolumeId: "dev-1:1",
              presentPaths: new Set(["/rootA/live-anchor.jsonl"]),
              fullWalk: true,
              nowMs: tSetup + 1_000,
            },
            {
              provider: "claude",
              root: "/rootB",
              walkedVolumeId: "dev-1:2",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: tSetup + 1_000,
            },
          ],
        });

        const tRetireAll = tSetup + 1_000 + MISSING_RETIRE_AFTER_MS;
        const res = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: tRetireAll,
          walkObservations: [
            {
              provider: "claude",
              root: "/rootA",
              walkedVolumeId: "dev-1:1",
              presentPaths: new Set(["/rootA/live-anchor.jsonl"]),
              fullWalk: true,
              nowMs: tRetireAll,
            },
            {
              provider: "claude",
              root: "/rootB",
              walkedVolumeId: "dev-1:2",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: tRetireAll,
            },
          ],
        });

        expect(res.retiredPaths).toEqual([
          "/rootA/ind-1.jsonl",
          "/rootA/ind-2.jsonl",
          "/rootB/ind-b.jsonl",
        ]);
        // 30 live-chain + 1 cross-seed + 30 cross-chain + 2 ret-hop = 63 deferred candidates.
        expect(res.skippedIneligibleCount).toBe(chainLen + 1 + chainLen + 2);
      } finally {
        db.close();
      }
    });
  });

  it("reconciles fallback legacy JSON on restart when import_state is complete while preserving surviving SQLite history", () => {
    withTempDir((stateDir) => {
      const dbPath = NodePath.join(stateDir, USAGE_CACHE_DB_FILE_NAME);
      const scanJsonPath = NodePath.join(stateDir, SCAN_CACHE_FILE_NAME);
      const agyJsonPath = NodePath.join(stateDir, ANTIGRAVITY_CACHE_FILE_NAME);
      const slotTs = Date.parse("2026-08-01T10:05:00.000Z");
      const slot = Math.floor(slotTs / QUARTER_HOUR_MS);

      // 1. Seed a complete SQLite DB with surviving retired history, active files, and Antigravity DBs.
      const initial = openUsageCacheWithMigration({ stateDir, formats: TEST_FORMAT_MAP });
      expect(initial.mode).toBe("sqlite");
      const db = initial.db!;
      let revBeforeFailure: string;
      try {
        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS,
          sources: [
            { provider: "claude", root: "/retired", volumeId: "dev-r:1" },
            { provider: "claude", root: "/p", volumeId: "dev-p:2" },
          ],
          dirtyFiles: [
            {
              path: "/retired/old.jsonl",
              root: "/retired",
              entry: makeCachedFile([
                makeRecord({
                  timestampMs: slotTs,
                  dedupeKey: "k-retired",
                  totals: {
                    uncachedInputTokens: 10,
                    cachedInputTokens: 0,
                    cacheCreationTokens: 0,
                    outputTokens: 41,
                    reasoningTokens: 0,
                  },
                }),
              ]),
              seq: 1,
            },
            {
              path: "/p/a.jsonl",
              root: "/p",
              entry: makeCachedFile([makeRecord({ timestampMs: slotTs, dedupeKey: "k-a-1" })], {
                size: 100,
                mtimeMs: BASE_MS,
              }),
              seq: 2,
            },
          ],
          runMaintenance: false,
        });
        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS + 1_000,
          walkObservations: [
            {
              provider: "claude",
              root: "/retired",
              walkedVolumeId: "dev-r:1",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: BASE_MS + 1_000,
            },
          ],
        });
        const tRetire = BASE_MS + 1_000 + MISSING_RETIRE_AFTER_MS;
        expect(
          db.commitBatch({
            formats: TEST_FORMAT_MAP,
            nowMs: tRetire,
            walkObservations: [
              {
                provider: "claude",
                root: "/retired",
                walkedVolumeId: "dev-r:1",
                presentPaths: new Set(),
                fullWalk: true,
                nowMs: tRetire,
              },
            ],
          }).retiredPaths,
        ).toEqual(["/retired/old.jsonl"]);

        db.upsertAntigravityDatabases(
          new Map<string, CachedDatabase>([
            [
              "/agy/existing.db",
              {
                root: "/agy",
                fingerprint: "100:200:300/-",
                data: { models: new Map(), candidates: [] },
                goneAt: null,
              },
            ],
          ]),
        );
        revBeforeFailure = db.getRevision();
        expect(db.getRetiredRevision()).toBe("1");

        // 2. Simulate runtime SQLite table drop (meta.import_state remains 'complete').
        db.rawConnection.exec("DROP TABLE file_blob; DROP TABLE agy_database;");
      } finally {
        db.close();
      }

      // 3. Fallback JSON caches capture updated + newly discovered entries while SQLite was broken.
      const fallbackScan: ScanCache = new Map([
        [
          "/p/a.jsonl",
          makeCachedFile(
            [
              makeRecord({ timestampMs: slotTs, dedupeKey: "k-a-1" }),
              makeRecord({ timestampMs: slotTs, dedupeKey: "k-a-2" }),
            ],
            { size: 220, mtimeMs: BASE_MS + 5_000 },
          ),
        ],
        [
          "/p/b-new.jsonl",
          makeCachedFile([makeRecord({ timestampMs: slotTs, dedupeKey: "k-b-1" })], {
            size: 150,
            mtimeMs: BASE_MS + 6_000,
          }),
        ],
      ]);
      NodeFS.writeFileSync(
        scanJsonPath,
        [...makeScanCacheWriter(TEST_FORMAT_MAP)(fallbackScan, {})].join(""),
      );

      const fallbackAgy = makeAntigravityUsageCache();
      fallbackAgy.databases.set("/agy/existing.db", {
        root: "/agy",
        fingerprint: "100:200:300/-",
        data: { models: new Map(), candidates: [] },
      });
      fallbackAgy.databases.set("/agy/fallback-new.db", {
        root: "/agy",
        fingerprint: "150:400:500/-",
        data: {
          models: new Map([[1026, "claude-opus-4-6"]]),
          candidates: [
            {
              record: {
                provider: "antigravity",
                sessionId: "agy-fallback",
                timestampMs: slotTs,
                model: "claude-opus-4-6",
                totals: {
                  uncachedInputTokens: 30,
                  cachedInputTokens: 0,
                  cacheCreationTokens: 0,
                  outputTokens: 19,
                  reasoningTokens: 0,
                },
                reportedCostUsd: null,
                speed: "standard",
                dedupeKey: "antigravity:22:fb-1",
              },
              modelId: 1026,
              modelQuality: 4,
              keys: ["antigravity:22:fb-1"],
              timestampQuality: 2,
            },
          ],
        },
      });
      NodeFS.writeFileSync(agyJsonPath, encodeAntigravityUsageCache(fallbackAgy));

      // Parity failure during reconciliation MUST preserve fallback JSON and roll back cleanly.
      const failedReconcile = openUsageCacheWithMigration({
        stateDir,
        formats: TEST_FORMAT_MAP,
        testHooks: {
          corruptAfterImport: (rawDb) => {
            rawDb.exec("DELETE FROM agy_database");
          },
        },
      });
      expect(failedReconcile.mode).toBe("fallback-json");
      expect(failedReconcile.outcome).toBe("mismatch");
      expect(NodeFS.existsSync(scanJsonPath)).toBe(true);
      expect(NodeFS.existsSync(agyJsonPath)).toBe(true);

      // 4. Restart reconciles BOTH fallback JSON files into SQLite, verifies, removes them, and
      // preserves surviving retired_rollup, retired_key, retired_revision, and source volume_ids!
      const recovered = openUsageCacheWithMigration({ stateDir, formats: TEST_FORMAT_MAP });
      expect(recovered.mode).toBe("sqlite");
      expect(recovered.outcome).toBe("migrated");
      expect(NodeFS.existsSync(scanJsonPath)).toBe(false);
      expect(NodeFS.existsSync(agyJsonPath)).toBe(false);

      const recoveredDb = recovered.db!;
      try {
        expect(recoveredDb.getImportState()).toBe("complete");
        expect(recoveredDb.getRetiredRevision()).toBe("1");
        expect(Number(recoveredDb.getRevision())).toBeGreaterThan(Number(revBeforeFailure));

        const active = recoveredDb.loadActiveFiles(TEST_FORMAT_MAP);
        expect(active.complete).toBe(true);
        expect(active.files.get("/p/a.jsonl")?.records).toHaveLength(2);
        expect(active.files.get("/p/b-new.jsonl")?.records).toHaveLength(1);
        expect(recoveredDb.listSources().find((s) => s.root === "/p")?.volumeId).toBe("dev-p");

        const agyLoaded = recoveredDb.loadAntigravityDatabases();
        expect(agyLoaded.has("/agy/existing.db")).toBe(true);
        expect(agyLoaded.get("/agy/fallback-new.db")?.data?.candidates).toHaveLength(1);

        const retiredSnap = recoveredDb.queryRetiredSnapshot({
          dirs: [{ provider: "claude", root: "/retired" }],
          minSlot: slot - 1,
          maxSlot: slot + 1,
          candidateDedupeKeys: ["k-retired"],
        });
        expect(retiredSnap.retiredKeys.has("k-retired")).toBe(true);
        expect(retiredSnap.rollupsByDir[0]?.[0]?.totals.outputTokens).toBe(41);
      } finally {
        recoveredDb.close();
      }

      // 5. Antigravity-only fallback JSON reconciliation via openAntigravityUsageCacheDb also works
      // without disturbing surviving transcript files.
      const agyOnly = makeAntigravityUsageCache();
      agyOnly.databases.set("/agy/extra-only.db", {
        root: "/agy",
        fingerprint: "200:500:600/-",
        data: { models: new Map(), candidates: [] },
      });
      NodeFS.writeFileSync(agyJsonPath, encodeAntigravityUsageCache(agyOnly));
      const agyRecovered = openAntigravityUsageCacheDb({ stateDir });
      expect(agyRecovered.mode).toBe("sqlite");
      expect(agyRecovered.outcome).toBe("migrated");
      expect(NodeFS.existsSync(agyJsonPath)).toBe(false);
      try {
        const agyDbs = agyRecovered.db!.loadAntigravityDatabases();
        expect(agyDbs.has("/agy/existing.db")).toBe(true);
        expect(agyDbs.has("/agy/fallback-new.db")).toBe(true);
        expect(agyDbs.has("/agy/extra-only.db")).toBe(true);
        expect(agyRecovered.db!.loadActiveFiles(TEST_FORMAT_MAP).files.has("/p/a.jsonl")).toBe(
          true,
        );
      } finally {
        agyRecovered.db!.close();
      }
      expect(NodeFS.existsSync(dbPath)).toBe(true);
    });
  });

  it("keeps verified SQLite history readable and leaves malformed leftover legacy JSON untouched when import_state is complete", () => {
    withTempDir((stateDir) => {
      const scanJsonPath = NodePath.join(stateDir, SCAN_CACHE_FILE_NAME);
      const agyJsonPath = NodePath.join(stateDir, ANTIGRAVITY_CACHE_FILE_NAME);
      const slotTs = Date.parse("2026-08-01T10:05:00.000Z");
      const slot = Math.floor(slotTs / QUARTER_HOUR_MS);

      // Seed a complete SQLite DB with retired rollup history, active files, and Antigravity data.
      const initial = openUsageCacheWithMigration({ stateDir, formats: TEST_FORMAT_MAP });
      expect(initial.mode).toBe("sqlite");
      const db = initial.db!;
      try {
        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS,
          sources: [
            { provider: "claude", root: "/retired", volumeId: "dev-r:1" },
            { provider: "claude", root: "/active", volumeId: "dev-a:1" },
          ],
          dirtyFiles: [
            {
              path: "/retired/gone.jsonl",
              root: "/retired",
              entry: makeCachedFile([
                makeRecord({
                  timestampMs: slotTs,
                  dedupeKey: "k-retired-keep",
                  totals: {
                    uncachedInputTokens: 10,
                    cachedInputTokens: 0,
                    cacheCreationTokens: 0,
                    outputTokens: 67,
                    reasoningTokens: 0,
                  },
                }),
              ]),
              seq: 1,
            },
            {
              path: "/active/live.jsonl",
              root: "/active",
              entry: makeCachedFile([
                makeRecord({ timestampMs: slotTs, dedupeKey: "k-live-keep" }),
              ]),
              seq: 2,
            },
          ],
          runMaintenance: false,
        });
        db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS + 1_000,
          walkObservations: [
            {
              provider: "claude",
              root: "/retired",
              walkedVolumeId: "dev-r:1",
              presentPaths: new Set(),
              fullWalk: true,
              nowMs: BASE_MS + 1_000,
            },
          ],
        });
        const tRetire = BASE_MS + 1_000 + MISSING_RETIRE_AFTER_MS;
        expect(
          db.commitBatch({
            formats: TEST_FORMAT_MAP,
            nowMs: tRetire,
            walkObservations: [
              {
                provider: "claude",
                root: "/retired",
                walkedVolumeId: "dev-r:1",
                presentPaths: new Set(),
                fullWalk: true,
                nowMs: tRetire,
              },
            ],
          }).retiredPaths,
        ).toEqual(["/retired/gone.jsonl"]);
        db.upsertAntigravityDatabases(
          new Map<string, CachedDatabase>([
            [
              "/agy/verified.db",
              {
                root: "/agy",
                fingerprint: "100:200:300/-",
                data: { models: new Map(), candidates: [] },
                goneAt: null,
              },
            ],
          ]),
        );
      } finally {
        db.close();
      }

      const verifyHistoryReadable = (openedDb: UsageCacheDb) => {
        expect(openedDb.getImportState()).toBe("complete");
        expect(openedDb.loadActiveFiles(TEST_FORMAT_MAP).files.has("/active/live.jsonl")).toBe(
          true,
        );
        expect(openedDb.loadAntigravityDatabases().has("/agy/verified.db")).toBe(true);
        const snap = openedDb.queryRetiredSnapshot({
          dirs: [{ provider: "claude", root: "/retired" }],
          minSlot: slot - 1,
          maxSlot: slot + 1,
          candidateDedupeKeys: ["k-retired-keep"],
        });
        expect(snap.retiredKeys.has("k-retired-keep")).toBe(true);
        expect(snap.rollupsByDir[0]?.[0]?.totals.outputTokens).toBe(67);
      };

      // Case 1: Syntactically unparseable leftover transcript JSON.
      const brokenTranscript = "{not-valid-json";
      NodeFS.writeFileSync(scanJsonPath, brokenTranscript);
      const warnings1: string[] = [];
      const res1 = openUsageCacheWithMigration({
        stateDir,
        formats: TEST_FORMAT_MAP,
        onWarning: (msg) => warnings1.push(msg),
      });
      expect(res1.mode).toBe("sqlite");
      expect(res1.outcome).toBeNull();
      expect(warnings1.length).toBeGreaterThan(0);
      expect(res1.mode === "sqlite" ? res1.warnings : []).toEqual(warnings1);
      expect(NodeFS.readFileSync(scanJsonPath, "utf8")).toBe(brokenTranscript);
      try {
        verifyHistoryReadable(res1.db!);
      } finally {
        res1.db!.close();
      }

      // Case 2: Structurally malformed leftover transcript JSON (incomplete entry decode).
      const structuralBad = JSON.stringify({
        version: 19,
        models: [],
        sessions: [],
        files: { "/bad.jsonl": { s: "nope", p: "claude", r: [], t: [] } },
      });
      NodeFS.writeFileSync(scanJsonPath, structuralBad);
      const warnings2: string[] = [];
      const res2 = openUsageCacheWithMigration({
        stateDir,
        formats: TEST_FORMAT_MAP,
        onWarning: (msg) => warnings2.push(msg),
      });
      expect(res2.mode).toBe("sqlite");
      expect(res2.outcome).toBeNull();
      expect(warnings2.length).toBeGreaterThan(0);
      expect(NodeFS.readFileSync(scanJsonPath, "utf8")).toBe(structuralBad);
      try {
        verifyHistoryReadable(res2.db!);
      } finally {
        res2.db!.close();
      }
      NodeFS.unlinkSync(scanJsonPath);

      // Case 3: Syntactically unparseable leftover Antigravity JSON via openAntigravityUsageCacheDb.
      const brokenAgy = "{broken-agy";
      NodeFS.writeFileSync(agyJsonPath, brokenAgy);
      const warnings3: string[] = [];
      const res3 = openAntigravityUsageCacheDb({
        stateDir,
        onWarning: (msg) => warnings3.push(msg),
      });
      expect(res3.mode).toBe("sqlite");
      expect(res3.outcome).toBeNull();
      expect(warnings3.length).toBeGreaterThan(0);
      expect(NodeFS.readFileSync(agyJsonPath, "utf8")).toBe(brokenAgy);
      try {
        verifyHistoryReadable(res3.db!);
      } finally {
        res3.db!.close();
      }
    });
  });

  it("opens SQLite directly via openAntigravityUsageCacheDb when import_state is complete and only a malformed transcript JSON remains", () => {
    withTempDir((stateDir) => {
      const scanJsonPath = NodePath.join(stateDir, SCAN_CACHE_FILE_NAME);
      const agyJsonPath = NodePath.join(stateDir, ANTIGRAVITY_CACHE_FILE_NAME);

      const initial = openUsageCacheWithMigration({ stateDir, formats: TEST_FORMAT_MAP });
      expect(initial.mode).toBe("sqlite");
      try {
        initial.db!.upsertAntigravityDatabases(
          new Map<string, CachedDatabase>([
            [
              "/agy/existing.db",
              {
                root: "/agy",
                fingerprint: "100:200:300/-",
                data: { models: new Map(), candidates: [] },
                goneAt: null,
              },
            ],
          ]),
        );
      } finally {
        initial.db!.close();
      }

      const brokenTranscript = "{not-valid-json";
      NodeFS.writeFileSync(scanJsonPath, brokenTranscript);
      expect(NodeFS.existsSync(agyJsonPath)).toBe(false);
      expect(canAntigravityOpenUsageCacheDb(stateDir)).toBe(true);

      const opened = openAntigravityUsageCacheDb({ stateDir });
      expect(opened.mode).toBe("sqlite");
      expect(opened.outcome).toBeNull();
      expect(opened.db).not.toBeNull();
      try {
        expect(opened.db!.loadAntigravityDatabases().has("/agy/existing.db")).toBe(true);
        opened.db!.upsertAntigravityDatabases(
          new Map<string, CachedDatabase>([
            [
              "/agy/new-after-malformed.db",
              {
                root: "/agy",
                fingerprint: "101:201:301/-",
                data: { models: new Map(), candidates: [] },
                goneAt: null,
              },
            ],
          ]),
        );
      } finally {
        opened.db!.close();
      }

      expect(NodeFS.readFileSync(scanJsonPath, "utf8")).toBe(brokenTranscript);
      const reopened = openAntigravityUsageCacheDb({ stateDir });
      expect(reopened.mode).toBe("sqlite");
      try {
        const dbs = reopened.db!.loadAntigravityDatabases();
        expect(dbs.has("/agy/existing.db")).toBe(true);
        expect(dbs.has("/agy/new-after-malformed.db")).toBe(true);
      } finally {
        reopened.db!.close();
      }
    });
  });

  it("reconciles a valid coexisting Antigravity JSON when transcript JSON is malformed under import_state complete", () => {
    withTempDir((stateDir) => {
      const scanJsonPath = NodePath.join(stateDir, SCAN_CACHE_FILE_NAME);
      const agyJsonPath = NodePath.join(stateDir, ANTIGRAVITY_CACHE_FILE_NAME);

      const initial = openUsageCacheWithMigration({ stateDir, formats: TEST_FORMAT_MAP });
      expect(initial.mode).toBe("sqlite");
      try {
        initial.db!.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS,
          sources: [{ provider: "claude", root: "/active", volumeId: "dev-a:1" }],
          dirtyFiles: [
            {
              path: "/active/live.jsonl",
              root: "/active",
              entry: makeCachedFile([makeRecord({ dedupeKey: "k-live-reconcile" })]),
              seq: 1,
            },
          ],
          runMaintenance: false,
        });
        initial.db!.upsertAntigravityDatabases(
          new Map<string, CachedDatabase>([
            [
              "/agy/existing.db",
              {
                root: "/agy",
                fingerprint: "100:200:300/-",
                data: { models: new Map(), candidates: [] },
                goneAt: null,
              },
            ],
          ]),
        );
      } finally {
        initial.db!.close();
      }

      // Case A: Syntactically unparseable transcript JSON + valid coexisting Antigravity JSON.
      const brokenTranscript = "{not-valid-json";
      NodeFS.writeFileSync(scanJsonPath, brokenTranscript);
      const agyCacheSyntax = makeAntigravityUsageCache();
      agyCacheSyntax.databases.set("/agy/reconciled-syntax.db", {
        root: "/agy",
        fingerprint: "200:500:600/-",
        data: { models: new Map(), candidates: [] },
      });
      NodeFS.writeFileSync(agyJsonPath, encodeAntigravityUsageCache(agyCacheSyntax));

      const warningsSyntax: string[] = [];
      const resSyntax = openUsageCacheWithMigration({
        stateDir,
        formats: TEST_FORMAT_MAP,
        onWarning: (msg) => warningsSyntax.push(msg),
      });
      expect(resSyntax.mode).toBe("sqlite");
      expect(resSyntax.outcome).toBe("migrated");
      expect(warningsSyntax.length).toBeGreaterThan(0);
      expect(resSyntax.mode === "sqlite" ? resSyntax.warnings : []).toEqual(warningsSyntax);
      expect(NodeFS.readFileSync(scanJsonPath, "utf8")).toBe(brokenTranscript);
      expect(NodeFS.existsSync(agyJsonPath)).toBe(false);
      try {
        expect(resSyntax.db!.loadActiveFiles(TEST_FORMAT_MAP).files.has("/active/live.jsonl")).toBe(
          true,
        );
        const agyDbs = resSyntax.db!.loadAntigravityDatabases();
        expect(agyDbs.has("/agy/existing.db")).toBe(true);
        expect(agyDbs.has("/agy/reconciled-syntax.db")).toBe(true);
      } finally {
        resSyntax.db!.close();
      }

      // Case B: Structurally malformed transcript JSON + valid coexisting Antigravity JSON.
      const structuralBad = JSON.stringify({
        version: 19,
        models: [],
        sessions: [],
        files: { "/bad.jsonl": { s: "nope", p: "claude", r: [], t: [] } },
      });
      NodeFS.writeFileSync(scanJsonPath, structuralBad);
      const agyCacheStructural = makeAntigravityUsageCache();
      agyCacheStructural.databases.set("/agy/reconciled-structural.db", {
        root: "/agy",
        fingerprint: "201:501:601/-",
        data: { models: new Map(), candidates: [] },
      });
      NodeFS.writeFileSync(agyJsonPath, encodeAntigravityUsageCache(agyCacheStructural));

      const warningsStructural: string[] = [];
      const resStructural = openUsageCacheWithMigration({
        stateDir,
        formats: TEST_FORMAT_MAP,
        onWarning: (msg) => warningsStructural.push(msg),
      });
      expect(resStructural.mode).toBe("sqlite");
      expect(resStructural.outcome).toBe("migrated");
      expect(warningsStructural.length).toBeGreaterThan(0);
      expect(resStructural.mode === "sqlite" ? resStructural.warnings : []).toEqual(
        warningsStructural,
      );
      expect(NodeFS.readFileSync(scanJsonPath, "utf8")).toBe(structuralBad);
      expect(NodeFS.existsSync(agyJsonPath)).toBe(false);
      try {
        expect(
          resStructural.db!.loadActiveFiles(TEST_FORMAT_MAP).files.has("/active/live.jsonl"),
        ).toBe(true);
        const agyDbs = resStructural.db!.loadAntigravityDatabases();
        expect(agyDbs.has("/agy/existing.db")).toBe(true);
        expect(agyDbs.has("/agy/reconciled-syntax.db")).toBe(true);
        expect(agyDbs.has("/agy/reconciled-structural.db")).toBe(true);
      } finally {
        resStructural.db!.close();
      }
    });
  });
});
