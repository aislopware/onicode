// oxlint-disable effecttsgo/node-builtin-import -- Test injects a walkFs wrapper over node:fs/promises to exercise names-only fallback lstat errors.
import * as NodeFSP from "node:fs/promises";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@onicode/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { USAGE_CACHE_DB_FILE_NAME, UsageCacheDb } from "../../usage/usageCacheDb.ts";
import { parseRateTable, priceUsage } from "../../usage/usagePricing.ts";

import {
  decodeAntigravityUsageCache,
  encodeAntigravityUsageCache,
  isAntigravityDbUsageSaved,
  listSavedAntigravityDbFingerprints,
  listSavedAntigravityDbPaths,
  makeAntigravityUsageCache,
  readAntigravityUsage,
  readAntigravityUsageFromCache,
  type AntigravityWalkFs,
} from "./antigravityUsageReader.ts";

const openDatabase = Effect.fn("openDatabase")(function* (filename: string) {
  const context = yield* Layer.build(NodeSqliteClient.layer({ filename }));
  const sql = Context.get(context, SqlClient.SqlClient);
  return {
    exec: (statement: string) => sql.unsafe(statement),
    run: (statement: string, params: ReadonlyArray<unknown>) => sql.unsafe(statement, params),
  };
});

const seedDatabase = <E>(
  filename: string,
  seed: (db: Effect.Success<ReturnType<typeof openDatabase>>) => Effect.Effect<void, E>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* seed(yield* openDatabase(filename));
    }),
  );

const tempDir = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-reader-test-" });
});

function protoNumber(field: number, value: number): number[] {
  const varint = (number: number) => {
    const bytes: number[] = [];
    do {
      const byte = number % 128;
      number = Math.floor(number / 128);
      bytes.push(byte + (number > 0 ? 128 : 0));
    } while (number > 0);
    return bytes;
  };
  return [...varint(field * 8), ...varint(value)];
}

function protoBytes(field: number, bytes: readonly number[]): number[] {
  const encoded = protoNumber(field, bytes.length);
  encoded[0] = encoded[0]! + 2;
  return [...encoded, ...bytes];
}

function protoText(field: number, value: string): number[] {
  return protoBytes(field, [...Buffer.from(value)]);
}

const TABLES =
  "CREATE TABLE gen_metadata (idx INTEGER, data BLOB); CREATE TABLE steps (idx INTEGER, metadata BLOB)";

const createTables = (db: Effect.Success<ReturnType<typeof openDatabase>>) =>
  Effect.forEach(TABLES.split("; "), db.exec, { discard: true });

const records = (result: Pick<Effect.Success<ReturnType<typeof readAntigravityUsage>>, "files">) =>
  result.files.flatMap((file) => file.records);

describe("readAntigravityUsage", () => {
  it.effect(
    "deduplicates Antigravity generation and step usage while preserving retry model and token buckets",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        const stamp = protoNumber(1, 1780000000);
        const usage = [
          ...protoNumber(2, 100),
          ...protoNumber(3, 40),
          ...protoNumber(4, 5),
          ...protoNumber(5, 20),
          ...protoNumber(9, 10),
          ...protoText(11, "response-1"),
        ];
        const retry = [
          ...protoNumber(1, 1026),
          ...protoNumber(2, 12),
          ...protoNumber(3, 3),
          ...protoText(11, "retry-1"),
        ];
        const generation = protoBytes(1, [
          ...protoBytes(4, usage),
          ...protoText(19, "Gemini 3 Pro"),
          ...protoBytes(9, protoBytes(4, stamp)),
        ]);
        const step = [
          ...protoBytes(9, usage),
          ...protoBytes(8, stamp),
          ...protoBytes(28, protoBytes(2, retry)),
        ];
        yield* seedDatabase(path.join(dir, "session-1.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              new Uint8Array(generation),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [0, new Uint8Array(step)]);
          }),
        );
        const result = yield* readAntigravityUsage(dir, 0);
        assert.deepStrictEqual(result.errors, []);
        const read = records(result);
        assert.strictEqual(read.length, 2);
        const main = read.find((record) => record.model === "gemini-3-pro");
        assert.isDefined(main);
        assert.strictEqual(main?.timestampMs, 1780000000000);
        assert.strictEqual(main?.sessionId, "session-1");
        assert.deepStrictEqual(main?.totals, {
          uncachedInputTokens: 100,
          cachedInputTokens: 20,
          cacheCreationTokens: 5,
          outputTokens: 40,
          reasoningTokens: 10,
        });
        assert.strictEqual(
          read.find((record) => record.model === "claude-opus-4-6")?.totals.uncachedInputTokens,
          12,
        );
        assert.deepStrictEqual(records(yield* readAntigravityUsage(dir, 1780000000001)), []);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("uses the matching Antigravity generation model for each model-less step", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      yield* seedDatabase(path.join(dir, "model-switch.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          for (const [idx, name] of ["Gemini 3 Pro", "Claude Opus 4.6"].entries()) {
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              idx,
              new Uint8Array(protoBytes(1, protoText(19, name))),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              idx,
              new Uint8Array(protoBytes(9, protoNumber(2, 10 + idx))),
            ]);
          }
        }),
      );
      const result = yield* readAntigravityUsage(dir, 0);
      assert.deepStrictEqual(result.errors, []);
      assert.deepStrictEqual(
        records(result).map((record) => record.model),
        ["gemini-3-pro", "claude-opus-4-6"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("prices Antigravity effort and routing variants at their base model", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      yield* seedDatabase(path.join(dir, "variants.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            0,
            new Uint8Array(protoBytes(1, protoText(19, "Gemini 3.7 Flash Control"))),
          ]);
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            0,
            new Uint8Array(protoBytes(9, protoNumber(2, 10))),
          ]);
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            1,
            new Uint8Array(protoBytes(9, [...protoNumber(1, 1319), ...protoNumber(2, 11)])),
          ]);
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            2,
            new Uint8Array(protoBytes(9, [...protoNumber(1, 1132), ...protoNumber(2, 12)])),
          ]);
          // A model-less step that only learns its model by merging with a named generation.
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            5,
            new Uint8Array(protoBytes(9, [...protoNumber(2, 100), ...protoText(11, "response")])),
          ]);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            3,
            new Uint8Array(
              protoBytes(1, [
                ...protoText(19, "Gemini 3.8 Flash High"),
                ...protoBytes(4, [...protoNumber(2, 100), ...protoText(11, "response")]),
              ]),
            ),
          ]);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            4,
            new Uint8Array(
              protoBytes(1, [
                ...protoText(19, "gemini-4-neon-h"),
                ...protoBytes(4, [...protoNumber(2, 20), ...protoText(11, "response-h")]),
              ]),
            ),
          ]);
        }),
      );
      const result = yield* readAntigravityUsage(dir, 0);
      assert.deepStrictEqual(result.errors, []);
      assert.deepStrictEqual(
        records(result).map((record) => [record.model, record.rateModel]),
        [
          ["gemini-3.7-flash-control", "gemini-3.7-flash"],
          ["gemini-3.8-flash-medium", "gemini-3.8-flash"],
          ["gemini-3.5-flash-high", "gemini-3.5-flash"],
          ["gemini-3.8-flash-high", "gemini-3.8-flash"],
          ["gemini-4-neon-h", "gemini-4-neon"],
        ],
      );
      const table = parseRateTable({
        "gemini-3.7-flash": { input_cost_per_token: 0.75e-6, output_cost_per_token: 3.75e-6 },
        "gemini-3.8-flash": { input_cost_per_token: 0.75e-6, output_cost_per_token: 3.75e-6 },
        "gemini-3.5-flash": { input_cost_per_token: 0.5e-6, output_cost_per_token: 3e-6 },
        "gemini-4-neon": { input_cost_per_token: 2e-6, output_cost_per_token: 12e-6 },
      });
      const priced = records(result).map((record) => priceUsage(table, record));
      assert.deepStrictEqual(
        priced.map(({ costSource }) => costSource),
        Array(5).fill("modelPriced"),
      );
      for (const [index, expected] of [7.5e-6, 8.25e-6, 6e-6, 75e-6, 40e-6].entries()) {
        assert.closeTo(priced[index]!.costUsd, expected, 1e-12);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reads Antigravity step-only stores, skips index files and reports malformed databases",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        // agy 1.5.x keeps this index beside its conversations; it is not a conversation store.
        yield* seedDatabase(path.join(dir, "conversation_summaries.db"), (db) =>
          db.exec(
            "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, step_count INTEGER)",
          ),
        );
        yield* seedDatabase(path.join(dir, "steps.db"), (db) =>
          Effect.gen(function* () {
            yield* db.exec("CREATE TABLE steps (idx INTEGER, metadata BLOB)");
            const usage = [...protoNumber(1, 246), ...protoNumber(2, 10), ...protoNumber(3, 5)];
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([
                ...protoBytes(9, usage),
                ...protoBytes(8, protoNumber(1, 1780000000)),
              ]),
            ]);
          }),
        );
        yield* fileSystem.writeFileString(path.join(dir, "broken.db"), "not a sqlite database");
        const result = yield* readAntigravityUsage(dir, 0);
        assert.deepStrictEqual(result.errors, [path.join(dir, "broken.db")]);
        assert.strictEqual(records(result)[0]?.model, "gemini-2.5-pro");
        assert.strictEqual(records(result)[0]?.totals.outputTokens, 5);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "persists and reloads the Antigravity usage cache and serves fromMemory reads without disk I/O",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.realPath(yield* tempDir);
        const stamp1 = [...protoNumber(1, 1780000000), ...protoNumber(2, 0)];
        const stamp2 = [...protoNumber(1, 1780500000), ...protoNumber(2, 0)];
        const usage1 = [...protoNumber(1, 1026), ...protoNumber(2, 50), ...protoText(11, "r-1")];
        const usage2 = [...protoNumber(1, 1026), ...protoNumber(2, 80), ...protoText(11, "r-2")];
        yield* seedDatabase(path.join(dir, "cached-session.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              new Uint8Array(
                protoBytes(1, [
                  ...protoBytes(4, usage1),
                  ...protoText(19, "Claude Opus 4.6"),
                  ...protoBytes(9, protoBytes(4, stamp1)),
                ]),
              ),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([...protoBytes(9, usage2), ...protoBytes(8, stamp2)]),
            ]);
          }),
        );
        yield* seedDatabase(path.join(dir, "empty-session.db"), (db) => createTables(db));

        // Equal-quality cross-file dedupe across nested dir `a/nested.db` vs sibling `a-db.db`:
        // disk walk visits `a/nested.db` before `a-db.db`, and cache reload must assign the same owner.
        const nestedDir = path.join(dir, "a");
        yield* fs.makeDirectory(nestedDir);
        const sharedUsageNested = [
          ...protoNumber(1, 1026),
          ...protoNumber(2, 30),
          ...protoText(11, "r-shared"),
        ];
        const sharedUsageSibling = [
          ...protoNumber(1, 246),
          ...protoNumber(2, 30),
          ...protoText(11, "r-shared"),
        ];
        yield* seedDatabase(path.join(nestedDir, "nested.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([...protoBytes(9, sharedUsageNested), ...protoBytes(8, stamp1)]),
            ]);
          }),
        );
        yield* seedDatabase(path.join(dir, "a-db.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([...protoBytes(9, sharedUsageSibling), ...protoBytes(8, stamp1)]),
            ]);
          }),
        );

        const firstCache = makeAntigravityUsageCache();
        const first = yield* readAntigravityUsage(dir, 0, firstCache);
        assert.isTrue(firstCache.dirty);
        assert.strictEqual(records(first).length, 3);
        const diskShared = records(first).find(
          (record) => record.dedupeKey === "antigravity:11:r-shared",
        );
        assert.strictEqual(diskShared?.sessionId, "nested");
        assert.strictEqual(diskShared?.model, "claude-opus-4-6");

        const encodedPayload = JSON.parse(encodeAntigravityUsageCache(firstCache)) as {
          readonly databases: Record<string, { readonly c?: unknown[][] }>;
        };
        const reloadedCache = makeAntigravityUsageCache();
        const decoded = decodeAntigravityUsageCache(encodedPayload);
        for (const [canonical, entry] of decoded) reloadedCache.databases.set(canonical, entry);

        const fromMemoryFull = yield* readAntigravityUsageFromCache([dir], 0, reloadedCache);
        const cachedShared = records(fromMemoryFull).find(
          (record) => record.dedupeKey === "antigravity:11:r-shared",
        );
        assert.strictEqual(cachedShared?.sessionId, diskShared?.sessionId);
        assert.strictEqual(cachedShared?.model, diskShared?.model);
        assert.deepStrictEqual(
          records(fromMemoryFull).map((record) => [
            record.dedupeKey,
            record.totals.uncachedInputTokens,
          ]),
          [
            ["antigravity:11:r-shared", 30],
            ["antigravity:11:r-2", 80],
            ["antigravity:11:r-1", 50],
          ],
        );

        // Negative token counts in persisted cache entries are rejected rather than reused.
        const corruptedKey = path.join(dir, "cached-session.db");
        const corruptedRow = [...(encodedPayload.databases[corruptedKey]?.c?.[0] ?? [])];
        corruptedRow[3] = -50;
        const corruptedDecoded = decodeAntigravityUsageCache({
          ...encodedPayload,
          databases: {
            ...encodedPayload.databases,
            [corruptedKey]: { ...encodedPayload.databases[corruptedKey], c: [corruptedRow] },
          },
        });
        assert.isFalse(corruptedDecoded.has(corruptedKey));

        const fromMemoryWindowed = yield* readAntigravityUsageFromCache(
          [dir],
          1780400000000,
          reloadedCache,
        );
        assert.deepStrictEqual(
          records(fromMemoryWindowed).map((record) => record.dedupeKey),
          ["antigravity:11:r-2"],
        );

        // Unchanged disk scan against reloaded cache keeps dirty false and reuses cached resolution.
        const second = yield* readAntigravityUsage(dir, 0, reloadedCache);
        assert.isFalse(reloadedCache.dirty);
        assert.deepStrictEqual(records(second), records(first));

        // Creating or removing an empty configured root updates cache.resolved.existingDirs on hit.
        const emptyRoot = path.join(dir, "extra-root");
        const missingExtra = yield* readAntigravityUsage([dir, emptyRoot], 0, reloadedCache);
        assert.deepStrictEqual([...missingExtra.existingDirs], [dir]);
        yield* fs.makeDirectory(emptyRoot);
        const withExtra = yield* readAntigravityUsage([dir, emptyRoot], 0, reloadedCache);
        assert.deepStrictEqual([...withExtra.existingDirs], [dir, emptyRoot]);
        assert.deepStrictEqual([...(reloadedCache.resolved?.existingDirs ?? [])], [dir, emptyRoot]);
        const cachedWithExtra = yield* readAntigravityUsageFromCache(
          [dir, emptyRoot],
          0,
          reloadedCache,
        );
        assert.deepStrictEqual([...cachedWithExtra.existingDirs], [dir, emptyRoot]);

        // Corrupting a previously cached database reports an error without evicting saved usage.
        yield* fs.writeFileString(path.join(dir, "cached-session.db"), "corrupted");
        const afterCorrupt = yield* readAntigravityUsage([dir, emptyRoot], 0, reloadedCache);
        assert.include(afterCorrupt.errors, path.join(dir, "cached-session.db"));
        assert.isTrue(reloadedCache.databases.has(path.join(dir, "cached-session.db")));
        assert.deepStrictEqual(records(afterCorrupt), records(first));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "preserves Antigravity usage totals via gone_at after deleting a conversation DB and exposes GC query helpers",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_781_000_000_000);
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.realPath(yield* tempDir);
        const stateDir = yield* fs.realPath(yield* tempDir);

        const stamp = [...protoNumber(1, 1780000000), ...protoNumber(2, 0)];
        const usageA = [
          ...protoNumber(1, 1026),
          ...protoNumber(2, 120),
          ...protoNumber(3, 45),
          ...protoText(11, "resp-a"),
        ];
        const usageB = [
          ...protoNumber(1, 246),
          ...protoNumber(2, 80),
          ...protoNumber(3, 25),
          ...protoText(11, "resp-b"),
        ];
        const dbAPath = path.join(dir, "conv-a.db");
        const dbBPath = path.join(dir, "conv-b.db");

        yield* seedDatabase(dbAPath, (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([...protoBytes(9, usageA), ...protoBytes(8, stamp)]),
            ]);
          }),
        );
        yield* seedDatabase(dbBPath, (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([...protoBytes(9, usageB), ...protoBytes(8, stamp)]),
            ]);
          }),
        );

        const cache = makeAntigravityUsageCache();
        const beforeDelete = yield* readAntigravityUsage(dir, 0, cache);
        assert.deepStrictEqual(beforeDelete.errors, []);
        assert.strictEqual(records(beforeDelete).length, 2);

        const dbPath = path.join(stateDir, USAGE_CACHE_DB_FILE_NAME);
        yield* Effect.acquireUseRelease(
          Effect.sync(() => UsageCacheDb.open(dbPath)),
          (cacheDb) =>
            Effect.gen(function* () {
              cacheDb.upsertAntigravityDatabases(cache.databases);
              cache.dirtyKeys.clear();
              cache.dirty = false;

              const savedFingerprintA = cache.databases.get(dbAPath)!.fingerprint;
              const savedFingerprintB = cache.databases.get(dbBPath)!.fingerprint;

              // Before meta.import_state = 'complete', all saved-usage helpers MUST reject.
              assert.isFalse(
                isAntigravityDbUsageSaved(stateDir, dbAPath, {
                  expectedFingerprint: savedFingerprintA,
                }),
              );
              assert.strictEqual(listSavedAntigravityDbPaths(stateDir, { root: dir }).size, 0);
              assert.strictEqual(
                listSavedAntigravityDbFingerprints(stateDir, { root: dir }).size,
                0,
              );

              // Mark import_state = 'complete': exact fingerprint & valid zstd blob now pass.
              cacheDb.setMeta("import_state", "complete");
              assert.isTrue(
                isAntigravityDbUsageSaved(stateDir, dbAPath, {
                  expectedFingerprint: savedFingerprintA,
                }),
              );
              assert.isFalse(
                isAntigravityDbUsageSaved(stateDir, dbAPath, { expectedFingerprint: "" }),
              );
              assert.isFalse(
                isAntigravityDbUsageSaved(stateDir, dbAPath, { expectedFingerprint: "stale-fp" }),
              );
              assert.isFalse(
                isAntigravityDbUsageSaved(stateDir, path.join(dir, "never-seen.db"), {
                  expectedFingerprint: savedFingerprintA,
                }),
              );
              assert.deepStrictEqual(
                [...listSavedAntigravityDbPaths(stateDir, { root: dir })].toSorted(),
                [dbAPath, dbBPath].toSorted(),
              );
              assert.deepStrictEqual(
                listSavedAntigravityDbFingerprints(stateDir, { root: dir }),
                new Map([
                  [dbAPath, savedFingerprintA],
                  [dbBPath, savedFingerprintB],
                ]),
              );

              // A corrupted zstd payload in agy_database MUST be rejected by all saved-usage helpers.
              cacheDb.rawConnection
                .prepare("UPDATE agy_database SET data = ? WHERE path = ?")
                .run(new Uint8Array([0x01, 0x02, 0x03]), dbBPath);
              assert.isFalse(
                isAntigravityDbUsageSaved(stateDir, dbBPath, {
                  expectedFingerprint: savedFingerprintB,
                }),
              );
              assert.deepStrictEqual(
                [...listSavedAntigravityDbPaths(stateDir, { root: dir })],
                [dbAPath],
              );
              assert.deepStrictEqual(
                listSavedAntigravityDbFingerprints(stateDir, { root: dir }),
                new Map([[dbAPath, savedFingerprintA]]),
              );
              // Restore dbBPath before testing gone_at flow.
              cacheDb.upsertAntigravityDatabases(
                new Map([[dbBPath, cache.databases.get(dbBPath)!]]),
              );

              // Delete conv-a.db from disk (simulating PR 2B Antigravity GC).
              yield* fs.remove(dbAPath);
              yield* TestClock.setTime(1_781_000_500_000);
              const afterDelete = yield* readAntigravityUsage(dir, 0, cache);
              assert.deepStrictEqual(afterDelete.errors, []);
              assert.isTrue(cache.dirty);
              assert.strictEqual(cache.databases.get(dbAPath)?.goneAt, 1_781_000_500_000);
              assert.isNull(cache.databases.get(dbBPath)?.goneAt);
              // Usage records and totals must be 100% UNCHANGED after deletion!
              assert.deepStrictEqual(records(afterDelete), records(beforeDelete));

              // Persist gone_at to usage-cache.sqlite and verify reload preserves gone_at + totals.
              cacheDb.upsertAntigravityDatabases(
                new Map([...cache.dirtyKeys].map((key) => [key, cache.databases.get(key)!])),
              );
              assert.deepStrictEqual(
                [...listSavedAntigravityDbPaths(stateDir, { root: dir, includeGone: false })],
                [dbBPath],
              );
              assert.deepStrictEqual(
                [
                  ...listSavedAntigravityDbPaths(stateDir, { root: dir, includeGone: true }),
                ].toSorted(),
                [dbAPath, dbBPath].toSorted(),
              );

              const reloaded = makeAntigravityUsageCache();
              for (const [key, entry] of cacheDb.loadAntigravityDatabases()) {
                reloaded.databases.set(key, entry);
              }
              assert.strictEqual(reloaded.databases.get(dbAPath)?.goneAt, 1_781_000_500_000);
              const fromMemory = yield* readAntigravityUsageFromCache([dir], 0, reloaded);
              assert.deepStrictEqual(records(fromMemory), records(beforeDelete));
              const afterReloadScan = yield* readAntigravityUsage(dir, 0, reloaded);
              assert.isFalse(reloaded.dirty);
              assert.deepStrictEqual(records(afterReloadScan), records(beforeDelete));

              // Removing the entire root dir does NOT stamp goneAt on conv-b.db and keeps returning history.
              yield* fs.remove(dir, { recursive: true });
              yield* TestClock.setTime(1_781_000_900_000);
              const afterRootRemoved = yield* readAntigravityUsage(dir, 0, reloaded);
              assert.deepStrictEqual(afterRootRemoved.errors, []);
              assert.isNull(reloaded.databases.get(dbBPath)?.goneAt);
              assert.deepStrictEqual(records(afterRootRemoved), records(beforeDelete));
            }),
          (cacheDb) => Effect.sync(() => cacheDb.close()),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "treats non-ENOENT child lstat errors in names-only fallback as incomplete walks so cached DBs are not stamped goneAt",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_782_000_000_000);
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.realPath(yield* tempDir);
        const subDir = path.join(dir, "sub");
        yield* fs.makeDirectory(subDir);

        const stamp = [...protoNumber(1, 1780000000), ...protoNumber(2, 0)];
        const usageTop = [
          ...protoNumber(1, 1026),
          ...protoNumber(2, 50),
          ...protoNumber(3, 15),
          ...protoText(11, "resp-top"),
        ];
        const usageSub = [
          ...protoNumber(1, 246),
          ...protoNumber(2, 60),
          ...protoNumber(3, 25),
          ...protoText(11, "resp-sub"),
        ];
        const topDb = path.join(dir, "top.db");
        const subDb = path.join(subDir, "nested.db");
        yield* seedDatabase(topDb, (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([...protoBytes(9, usageTop), ...protoBytes(8, stamp)]),
            ]);
          }),
        );
        yield* seedDatabase(subDb, (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([...protoBytes(9, usageSub), ...protoBytes(8, stamp)]),
            ]);
          }),
        );

        const cache = makeAntigravityUsageCache();
        const baseline = yield* readAntigravityUsage(dir, 0, cache);
        assert.deepStrictEqual(baseline.errors, []);
        assert.strictEqual(records(baseline).length, 2);

        // Simulate readdir({ withFileTypes: true }) throwing ENOENT (triggering names-only fallback)
        // followed by lstat failing with EACCES on `sub`.
        const eaccesWalkFs: AntigravityWalkFs = {
          readdir: ((
            target: Parameters<typeof NodeFSP.readdir>[0],
            options?: Parameters<typeof NodeFSP.readdir>[1],
          ) => {
            if (
              String(target) === dir &&
              typeof options === "object" &&
              options !== null &&
              "withFileTypes" in options &&
              options.withFileTypes === true
            ) {
              return Promise.reject(Object.assign(new Error("race ENOENT"), { code: "ENOENT" }));
            }
            return (NodeFSP.readdir as (...args: unknown[]) => Promise<unknown>)(target, options);
          }) as typeof NodeFSP.readdir,
          lstat: ((
            target: Parameters<typeof NodeFSP.lstat>[0],
            options?: Parameters<typeof NodeFSP.lstat>[1],
          ) => {
            if (String(target) === subDir) {
              return Promise.reject(
                Object.assign(new Error("permission denied"), { code: "EACCES" }),
              );
            }
            return (NodeFSP.lstat as (...args: unknown[]) => Promise<unknown>)(target, options);
          }) as typeof NodeFSP.lstat,
        };

        yield* TestClock.setTime(1_782_000_500_000);
        const afterEacces = yield* readAntigravityUsage(dir, 0, cache, { walkFs: eaccesWalkFs });
        assert.include(afterEacces.errors, subDir);
        assert.isNull(cache.databases.get(subDb)?.goneAt);
        assert.deepStrictEqual(records(afterEacces), records(baseline));

        // Now verify ENOENT on a vanished child during names-only fallback does NOT mark the walk incomplete.
        const enoentWalkFs: AntigravityWalkFs = {
          readdir: ((
            target: Parameters<typeof NodeFSP.readdir>[0],
            options?: Parameters<typeof NodeFSP.readdir>[1],
          ) => {
            if (String(target) === dir) {
              if (
                typeof options === "object" &&
                options !== null &&
                "withFileTypes" in options &&
                options.withFileTypes === true
              ) {
                return Promise.reject(Object.assign(new Error("race ENOENT"), { code: "ENOENT" }));
              }
              return Promise.resolve(["vanished", "top.db"]);
            }
            return (NodeFSP.readdir as (...args: unknown[]) => Promise<unknown>)(target, options);
          }) as typeof NodeFSP.readdir,
          lstat: ((
            target: Parameters<typeof NodeFSP.lstat>[0],
            options?: Parameters<typeof NodeFSP.lstat>[1],
          ) => {
            if (String(target) === path.join(dir, "vanished")) {
              return Promise.reject(Object.assign(new Error("gone"), { code: "ENOENT" }));
            }
            return (NodeFSP.lstat as (...args: unknown[]) => Promise<unknown>)(target, options);
          }) as typeof NodeFSP.lstat,
        };

        yield* fs.remove(subDb);
        yield* TestClock.setTime(1_782_000_900_000);
        const afterEnoent = yield* readAntigravityUsage(dir, 0, cache, { walkFs: enoentWalkFs });
        assert.deepStrictEqual(afterEnoent.errors, []);
        assert.strictEqual(cache.databases.get(subDb)?.goneAt, 1_782_000_900_000);
        assert.deepStrictEqual(records(afterEnoent), records(baseline));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("an empty WAL left by the reader's own read-only open keeps the cache valid", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      const file = path.join(dir, "wal-session.db");
      yield* seedDatabase(file, (db) =>
        Effect.gen(function* () {
          yield* db.exec("PRAGMA journal_mode=WAL");
          yield* createTables(db);
        }),
      );
      assert.isFalse(yield* fs.exists(`${file}-wal`));

      const cache = makeAntigravityUsageCache();
      yield* readAntigravityUsage(dir, 0, cache);
      assert.strictEqual((yield* fs.stat(`${file}-wal`)).size, 0n);

      cache.dirty = false;
      yield* readAntigravityUsage(dir, 0, cache);
      assert.isFalse(cache.dirty);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
