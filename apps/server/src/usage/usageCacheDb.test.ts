// oxlint-disable effecttsgo/node-builtin-import -- SQLite usage cache tests inspect temporary directories, WAL databases, and legacy JSON files on disk.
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
        const tooEarly = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: missingAgainAt + MISSING_RETIRE_AFTER_MS - 1,
        });
        expect(tooEarly.retiredCount).toBe(0);

        // At exactly 7 days: retires into retired_rollup + retired_key, keeps file_blob for 30 days.
        const retiredAt = missingAgainAt + MISSING_RETIRE_AFTER_MS;
        const retired = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: retiredAt,
        });
        expect(retired.retiredCount).toBe(1);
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

        // At 30 days: file_blob is purged while retired_rollup and retired_key remain intact.
        const afterPurge = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: retiredAt + RETIRED_BLOB_GRACE_MS,
        });
        expect(afterPurge.purgedCount).toBe(1);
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

        const res = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS + 1_000 + MISSING_RETIRE_AFTER_MS,
        });
        expect(res.retiredCount).toBe(0);
        expect(res.skippedIneligibleCount).toBe(3);
        expect(db.loadActiveFiles(TEST_FORMAT_MAP).files.size).toBe(3);
      } finally {
        db.close();
      }
    });
  });

  it("globally deduplicates across live files, retiring files in seq order, and retired_key", () => {
    withTempDir((dir) => {
      const dbPath = NodePath.join(dir, USAGE_CACHE_DB_FILE_NAME);
      const db = UsageCacheDb.open(dbPath);
      try {
        const slot1Ts = Date.parse("2026-08-01T10:02:00.000Z");
        const slot2Ts = Date.parse("2026-08-01T11:02:00.000Z");

        // seq=1 (retiring) has partial copy of "dup-both" at slot1 and "shared-with-live".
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
          makeRecord({
            timestampMs: slot1Ts,
            sessionId: "sess-live",
            dedupeKey: "shared-with-live",
            totals: {
              uncachedInputTokens: 50,
              cachedInputTokens: 0,
              cacheCreationTokens: 0,
              outputTokens: 30,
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
        // seq=3 (LIVE!) holds "shared-with-live".
        const fileLive = makeCachedFile([
          makeRecord({
            timestampMs: slot1Ts,
            sessionId: "sess-live",
            dedupeKey: "shared-with-live",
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

        const firstRetire = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: BASE_MS + 1_000 + MISSING_RETIRE_AFTER_MS,
        });
        expect(firstRetire.retiredPaths).toEqual(["/p/1.jsonl", "/p/2.jsonl"]);

        const rollups1 = db.queryRetiredRollups({
          provider: "claude",
          root: "/p",
          minSlot: Math.floor(slot1Ts / QUARTER_HOUR_MS) - 1,
          maxSlot: Math.floor(slot2Ts / QUARTER_HOUR_MS) + 1,
        });
        // "dup-both" placed in seq=1's slot1/sess-first with merged channel max output=90;
        // "only-second" placed in slot2; "shared-with-live" skipped because live.jsonl still owns it!
        expect(rollups1).toHaveLength(2);
        const dupRollup = rollups1.find((r) => r.sessionId === "sess-first");
        expect(dupRollup?.slot).toBe(Math.floor(slot1Ts / QUARTER_HOUR_MS));
        expect(dupRollup?.totals.outputTokens).toBe(90);
        expect(dupRollup?.records).toBe(1);
        expect(db.findRetiredKeys(["dup-both", "only-second", "shared-with-live"])).toEqual(
          new Set(["dup-both", "only-second"]),
        );

        // Now a late-arriving file containing "dup-both" + "shared-with-live" is added and deleted.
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
        const secondRetire = db.commitBatch({
          formats: TEST_FORMAT_MAP,
          nowMs: t2 + 1_000 + MISSING_RETIRE_AFTER_MS,
        });
        expect(secondRetire.retiredPaths).toEqual(["/p/live.jsonl", "/p/late.jsonl"]);

        const rollups2 = db.queryRetiredRollups({
          provider: "claude",
          root: "/p",
          minSlot: Math.floor(slot1Ts / QUARTER_HOUR_MS) - 1,
          maxSlot: Math.floor(slot2Ts / QUARTER_HOUR_MS) + 1,
        });
        // Total output across all retired rollups: 90 (dup-both) + 40 (only-second) + 30 (shared-with-live) = 160!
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
        db.commitBatch({ formats: TEST_FORMAT_MAP, nowMs: retiredAt });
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
});
