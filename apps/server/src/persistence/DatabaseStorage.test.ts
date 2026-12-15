import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

import * as ServerConfig from "../config.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as DatabaseMaintenance from "./DatabaseMaintenance.ts";
import * as DatabaseStorage from "./DatabaseStorage.ts";
import * as Sqlite from "./Sqlite.ts";

const freePages = Effect.map(
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`,
  ),
  (rows) => rows[0]?.freelist_count ?? 0,
);

const totalPages = Effect.map(
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ readonly page_count: number }>`PRAGMA page_count`,
  ),
  (rows) => rows[0]?.page_count ?? 0,
);

const testConfig = ServerConfig.layerTest(process.cwd(), { prefix: "database-storage-" });

const storageLayer = (file: boolean) =>
  DatabaseStorage.layer.pipe(
    Layer.provide(ProjectionMaintenance.layer),
    Layer.provideMerge(file ? Sqlite.layerConfig : Sqlite.layerMemory),
    Layer.provideMerge(testConfig),
    Layer.provide(NodeServices.layer),
  );

it.effect.each([false, true])("returns freed pages online without losing data (file=%s)", (file) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const storage = yield* DatabaseStorage.DatabaseStorage;
    assert.deepEqual(yield* sql`PRAGMA auto_vacuum`, [{ auto_vacuum: 2 }]);
    yield* sql`CREATE TABLE retained (value TEXT)`;
    yield* sql`INSERT INTO retained VALUES ('keep')`;
    yield* sql`CREATE TABLE discarded (value BLOB)`;
    yield* sql`INSERT INTO discarded VALUES (zeroblob(6291456))`;
    yield* sql`DROP TABLE discarded`;
    const initial = yield* freePages;
    assert.lengthOf(yield* sql`PRAGMA incremental_vacuum(8)`, 8);
    const before = yield* freePages;
    assert.equal(initial - before, 8);
    const beforeTotal = yield* totalPages;
    const pageSize =
      (yield* sql<{ readonly page_size: number }>`PRAGMA page_size`)[0]?.page_size ?? 4096;
    assert.isAbove(before, 1024);
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const reclaim = storage.reclaim.pipe(Effect.withTracer(tracer), Effect.withTracerEnabled(true));
    yield* reclaim;
    const actualPagesReclaimed = beforeTotal - (yield* totalPages);
    assert.equal(before - (yield* freePages), 1024);
    assert.isAtLeast(actualPagesReclaimed, 1024);
    assert.deepEqual(
      spans.map((span) => span.name),
      ["DatabaseStorage.reclaim"],
    );
    assert.equal(spans[0]?.attributes.get("db.reclaimed_pages"), actualPagesReclaimed);
    assert.equal(spans[0]?.attributes.get("db.reclaimed_bytes"), actualPagesReclaimed * pageSize);
    const beforeSecondTotal = yield* totalPages;
    yield* reclaim;
    assert.equal(yield* freePages, 0);
    const secondActualReclaimed = beforeSecondTotal - (yield* totalPages);
    assert.isAtLeast(secondActualReclaimed, before - 1024);
    assert.equal(spans[1]?.attributes.get("db.reclaimed_pages"), secondActualReclaimed);
    assert.deepEqual(yield* sql`SELECT value FROM retained`, [{ value: "keep" }]);
  }).pipe(Effect.provide(storageLayer(file))),
);

// NONE is a database from before automatic shrinking, which the repair converts.
const reclaimLayer = (
  restart: Effect.Effect<void> | null,
  autoVacuum: "NONE" | "FULL" | "INCREMENTAL" = "NONE",
) =>
  DatabaseStorage.layer.pipe(
    Layer.provide(ProjectionMaintenance.layer),
    Layer.provide(Layer.succeed(DatabaseStorage.ServerRestart, restart)),
    Layer.provide(
      Layer.effectDiscard(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql.unsafe(`PRAGMA auto_vacuum = ${autoVacuum}`);
          yield* sql`VACUUM`;
        }),
      ).pipe(Layer.provideMerge(Sqlite.layerConfig)),
    ),
  );

it.effect(
  "a reclaim from Settings saves its request, then restarts the server after replying",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const failure = DatabaseMaintenance.reclaimFailurePath(path, config.dbPath);
      const restarted = yield* Deferred.make<void>();
      const restart = Deferred.succeed(restarted, undefined).pipe(Effect.asVoid);
      const replied = yield* Deferred.make<void>();

      const server = Effect.gen(function* () {
        const request = Effect.flatMap(
          DatabaseStorage.DatabaseStorage,
          (storage) => storage.requestReclaim,
        );
        const unsupervised = yield* request.pipe(Effect.flip, Effect.provide(reclaimLayer(null)));
        assert.equal(unsupervised._tag, "DatabaseReclaimError");
        for (const autoVacuum of ["FULL", "INCREMENTAL"] as const) {
          const refused = yield* request.pipe(
            Effect.flip,
            Effect.provide(reclaimLayer(restart, autoVacuum)),
          );
          assert.include(refused.reason, "already shrinks");
        }
        yield* fs.writeFileString(failure, "an earlier failure");
        return yield* Effect.gen(function* () {
          const storage = yield* DatabaseStorage.DatabaseStorage;
          const shownFailure = storage.status.pipe(
            Stream.filter((status) => status !== null),
            Stream.runHead,
            Effect.map((status) => Option.getOrThrow(status)?.reclaimFailure),
          );
          assert.equal(yield* shownFailure, "an earlier failure");
          yield* storage.requestReclaim;
          assert.isUndefined(yield* shownFailure);
          yield* Deferred.succeed(replied, undefined);
          return yield* Effect.never;
        }).pipe(Effect.provide(reclaimLayer(restart)));
      });
      const run = yield* DatabaseMaintenance.withReclaimOnExit(config, server).pipe(
        Effect.forkChild,
      );
      yield* Effect.raceFirst(Deferred.await(replied), Fiber.join(run));
      assert.isFalse(yield* fs.exists(failure));
      assert.isFalse(yield* Deferred.isDone(restarted), "the reply must go out before the restart");
      yield* TestClock.adjust(500);
      yield* Fiber.join(run);
      assert.isTrue(yield* Deferred.isDone(restarted));
      const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
      assert.equal((yield* maintenance.inspect(config.dbPath)).autoVacuum, 2);
    }).pipe(
      Effect.provide(
        Layer.merge(testConfig, DatabaseMaintenance.layer).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);

it("scales reclaim page budget with freelist size between 1024 and 16384 pages", () => {
  assert.strictEqual(DatabaseStorage.computeReclaimPageBudget(0), 0);
  assert.strictEqual(DatabaseStorage.computeReclaimPageBudget(500), 500);
  assert.strictEqual(DatabaseStorage.computeReclaimPageBudget(1536), 1024);
  assert.strictEqual(DatabaseStorage.computeReclaimPageBudget(8192), 2048);
  assert.strictEqual(DatabaseStorage.computeReclaimPageBudget(32_768), 8192);
  assert.strictEqual(DatabaseStorage.computeReclaimPageBudget(100_000), 16_384);
});

it.effect(
  "batches multi-page reclaim above 1024 pages for large freelists and measures actual page_count shrinkage",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const storage = yield* DatabaseStorage.DatabaseStorage;
      yield* sql`CREATE TABLE large_discarded (value BLOB)`;
      // 24 MiB = ~6144 4 KiB pages (> 4096 so scaled budget exceeds 1024).
      yield* sql`INSERT INTO large_discarded VALUES (zeroblob(25165824))`;
      yield* sql`DROP TABLE large_discarded`;

      const before = yield* freePages;
      const beforeTotal = yield* totalPages;
      const expectedBudget = DatabaseStorage.computeReclaimPageBudget(before);
      assert.isAbove(expectedBudget, 1024);
      const pageSize =
        (yield* sql<{ readonly page_size: number }>`PRAGMA page_size`)[0]?.page_size ?? 4096;

      const reportedBytes: Array<number> = [];
      const sentMetrics: Array<{
        readonly name: string;
        readonly value: number;
        readonly attributes: Record<string, string | boolean>;
      }> = [];
      const metricSink: FeatureMetrics.SentryMetricsApi = {
        count: () => {},
        distribution: (name, value, { attributes }) =>
          sentMetrics.push({ name, value, attributes }),
      };
      let pageCountStatements = 0;
      const countPageChecks: Statement.Transformer = (statement) => {
        if (statement.compile()[0].includes("PRAGMA page_count")) {
          pageCountStatements++;
        }
        return Effect.succeed(statement);
      };
      const spans: Array<Tracer.NativeSpan> = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });

      yield* storage.reclaim.pipe(
        Effect.provideService(DatabaseStorage.DatabaseStorageMetricsRef, {
          onReclaimedBytes: (bytes) => reportedBytes.push(bytes),
        }),
        Effect.provideService(FeatureMetrics.FeatureMetricSink, metricSink),
        Effect.provideService(Statement.CurrentTransformer, countPageChecks),
        Effect.withTracer(tracer),
        Effect.withTracerEnabled(true),
      );

      const freedFreePages = before - (yield* freePages);
      const actualPagesReclaimed = beforeTotal - (yield* totalPages);
      assert.strictEqual(freedFreePages, expectedBudget);
      // SQLite also frees pointer-map pages alongside freelist pages, so page_count shrinkage >= budget.
      assert.isAtLeast(actualPagesReclaimed, expectedBudget);
      // Each transactional chunk reads page_count before and after its batch of up to RECLAIM_CHUNK_PAGES.
      assert.strictEqual(
        pageCountStatements / 2,
        Math.ceil(expectedBudget / DatabaseStorage.RECLAIM_CHUNK_PAGES),
      );
      assert.strictEqual(spans[0]?.attributes.get("db.reclaimed_pages"), actualPagesReclaimed);
      assert.strictEqual(
        spans[0]?.attributes.get("db.reclaimed_bytes"),
        actualPagesReclaimed * pageSize,
      );
      assert.deepStrictEqual(reportedBytes, [actualPagesReclaimed * pageSize]);
      assert.deepStrictEqual(sentMetrics, [
        {
          name: "storage.reclaimed_bytes",
          value: actualPagesReclaimed * pageSize,
          attributes: { trigger: "scheduled" },
        },
      ]);
    }).pipe(Effect.provide(storageLayer(false))),
);

it.effect("stops multi-page reclaim early when the per-pass wall-clock cap is reached", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const storage = yield* DatabaseStorage.DatabaseStorage;
    yield* sql`CREATE TABLE timecap_discarded (value BLOB)`;
    yield* sql`INSERT INTO timecap_discarded VALUES (zeroblob(6291456))`;
    yield* sql`DROP TABLE timecap_discarded`;

    const before = yield* freePages;
    const beforeTotal = yield* totalPages;
    const pageSize =
      (yield* sql<{ readonly page_size: number }>`PRAGMA page_size`)[0]?.page_size ?? 4096;
    assert.isAbove(before, 1024);

    // Advance TestClock by 10ms on each PRAGMA page_count (20ms per 256-page chunk) so the 50ms
    // cap stops cleanly after 3 chunks (768 freelist pages) instead of all 1024.
    const advanceClockOnChunk: Statement.Transformer = (statement) =>
      statement.compile()[0].includes("PRAGMA page_count")
        ? TestClock.adjust("10 millis").pipe(Effect.as(statement))
        : Effect.succeed(statement);

    const reportedBytes: Array<number> = [];
    yield* storage.reclaim.pipe(
      Effect.provideService(Statement.CurrentTransformer, advanceClockOnChunk),
      Effect.provideService(DatabaseStorage.DatabaseStorageMetricsRef, {
        onReclaimedBytes: (bytes) => reportedBytes.push(bytes),
      }),
    );

    const freed = before - (yield* freePages);
    const actualPagesReclaimed = beforeTotal - (yield* totalPages);
    assert.strictEqual(freed, 3 * DatabaseStorage.RECLAIM_CHUNK_PAGES);
    assert.isAbove(yield* freePages, 700);
    assert.deepStrictEqual(reportedBytes, [actualPagesReclaimed * pageSize]);
  }).pipe(Effect.provide(storageLayer(false))),
);

it.effect(
  "does not falsely inflate reclaimed bytes when foreground writes consume free pages between chunks",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const storage = yield* DatabaseStorage.DatabaseStorage;
      yield* sql`CREATE TABLE absorber (value BLOB)`;
      yield* sql`CREATE TABLE reclaim_race (value BLOB)`;
      yield* sql`INSERT INTO reclaim_race VALUES (zeroblob(6291456))`;
      yield* sql`DROP TABLE reclaim_race`;

      const beforeFree = yield* freePages;
      const pageSize =
        (yield* sql<{ readonly page_size: number }>`PRAGMA page_size`)[0]?.page_size ?? 4096;
      assert.isAbove(beforeFree, 1024);

      // After chunk 1 completes (2 PRAGMA page_count reads), simulate a foreground write absorbing
      // all remaining free pages right before chunk 2 begins measuring its page_count.
      let pageCountCalls = 0;
      const absorbRemainingFreePages: Statement.Transformer = (statement) => {
        if (!statement.compile()[0].includes("PRAGMA page_count")) {
          return Effect.succeed(statement);
        }
        pageCountCalls++;
        if (pageCountCalls === 3) {
          return sql`INSERT INTO absorber VALUES (zeroblob(5242880))`.pipe(
            Effect.orDie,
            Effect.as(statement),
          );
        }
        return Effect.succeed(statement);
      };

      const reportedBytes: Array<number> = [];
      yield* storage.reclaim.pipe(
        Effect.provideService(Statement.CurrentTransformer, absorbRemainingFreePages),
        Effect.provideService(DatabaseStorage.DatabaseStorageMetricsRef, {
          onReclaimedBytes: (bytes) => reportedBytes.push(bytes),
        }),
      );

      assert.strictEqual(yield* freePages, 0);
      assert.lengthOf(reportedBytes, 1);
      // Only chunk 1's actual page_count shrinkage (~256-257 pages) was reclaimed, NOT the
      // ~1280 free pages consumed by the foreground write.
      assert.isAtLeast(reportedBytes[0]!, DatabaseStorage.RECLAIM_CHUNK_PAGES * pageSize);
      assert.isBelow(reportedBytes[0]!, (DatabaseStorage.RECLAIM_CHUNK_PAGES + 16) * pageSize);
    }).pipe(Effect.provide(storageLayer(false))),
);

it.effect("emits the backfill trigger when reclaiming pages freed by cold-payload compaction", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;

    // Advance TestClock 30 days so the seeded thread is past the 7-day cold compaction threshold.
    yield* TestClock.adjust("30 days");
    const oldIso = "1970-01-01T00:00:00.000Z";
    const threadId = "thread:backfill-reclaim";
    yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, payload_json
        )
        VALUES (
          ${threadId}, 'proj:backfill', 'Old idle thread', 'codex', 'full-access', 'default',
          ${oldIso}, ${oldIso}, '{}'
        )
      `;
    for (let i = 0; i < 8; i++) {
      const payload = JSON.stringify({
        id: `item:backfill:${i}`,
        threadId,
        type: "command_execution",
        startedAt: oldIso,
        input: `cmd-${i}`,
        output: `compressible-output-${i}-`.repeat(2800),
      });
      yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json, inline_work_output
          )
          VALUES (
            ${`item:backfill:${i}`}, ${threadId}, ${i + 1}, 'command_execution', 'completed',
            ${oldIso}, ${payload}, 0
          )
        `;
    }
    // Start with zero free pages so the 1-minute scheduled reclaim pass is a no-op.
    yield* sql`VACUUM`;
    assert.strictEqual(yield* freePages, 0);

    // Schedule first compaction at 90s (between the 60s and 120s scheduled reclaim ticks).
    const compactedAtPath = path.join(path.dirname(config.dbPath), "compacted-at-v2");
    const nowMs = yield* Clock.currentTimeMillis;
    yield* fs.writeFileString(compactedAtPath, String(nowMs - 6 * 3600 * 1000 + 90_000));

    const sentMetrics: Array<{
      readonly name: string;
      readonly value: number;
      readonly attributes: Record<string, string | boolean>;
    }> = [];
    const metricSink: FeatureMetrics.SentryMetricsApi = {
      count: () => {},
      distribution: (name, value, { attributes }) => sentMetrics.push({ name, value, attributes }),
    };

    yield* Effect.gen(function* () {
      yield* DatabaseStorage.DatabaseStorage;
      // 1 minute: scheduled reclaim sees 0 free pages -> emits nothing.
      yield* TestClock.adjust("1 minute");
      assert.isFalse(sentMetrics.some((m) => m.name === "storage.reclaimed_bytes"));
      // +30 seconds (90s total): compaction compacts the old thread and immediately reclaims
      // the newly freed pages under the "backfill" trigger.
      yield* TestClock.adjust("30 seconds");
    }).pipe(
      Effect.provide(DatabaseStorage.layer),
      Effect.provideService(FeatureMetrics.FeatureMetricSink, metricSink),
    );

    const backfillSamples = sentMetrics.filter(
      (m) => m.name === "storage.reclaimed_bytes" && m.attributes.trigger === "backfill",
    );
    assert.lengthOf(backfillSamples, 1);
    assert.isAbove(backfillSamples[0]!.value, 0);
    assert.strictEqual(yield* freePages, 0);
  }).pipe(
    Effect.provide(
      ProjectionMaintenance.layer.pipe(
        Layer.provideMerge(Sqlite.layerMemory),
        Layer.provideMerge(testConfig),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);

it.effect(
  "emits storage.reclaim_blocked with span annotations and throttles scheduled repeats when auto_vacuum is disabled",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql.unsafe("PRAGMA auto_vacuum = NONE");
      yield* sql`VACUUM`;
      assert.deepEqual(yield* sql`PRAGMA auto_vacuum`, [{ auto_vacuum: 0 }]);

      yield* sql`CREATE TABLE blocked_discarded (value BLOB)`;
      yield* sql`INSERT INTO blocked_discarded VALUES (zeroblob(1048576))`;
      yield* sql`DROP TABLE blocked_discarded`;

      const beforeFree = yield* freePages;
      const pageSize =
        (yield* sql<{ readonly page_size: number }>`PRAGMA page_size`)[0]?.page_size ?? 4096;
      assert.isAbove(beforeFree, 0);

      const sentCounts: Array<{
        readonly name: string;
        readonly value: number;
        readonly attributes: Record<string, string | boolean>;
      }> = [];
      const metricSink: FeatureMetrics.SentryMetricsApi = {
        count: (name, value, { attributes }) => sentCounts.push({ name, value, attributes }),
        distribution: () => {},
      };
      const spans: Array<Tracer.NativeSpan> = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });

      yield* Effect.gen(function* () {
        const storage = yield* DatabaseStorage.DatabaseStorage;
        const reclaim = storage.reclaim.pipe(
          Effect.withTracer(tracer),
          Effect.withTracerEnabled(true),
        );
        yield* reclaim;
        // Immediate repeat inside the 6-hour throttle window still annotates the span without re-emitting.
        yield* reclaim;
        assert.lengthOf(sentCounts, 1);
        // Advancing 5 hours keeps the 6-hour throttle active even across background 1-minute ticks.
        yield* TestClock.adjust("5 hours");
        assert.lengthOf(sentCounts, 1);
        // Advancing past 6 hours allows the scheduled metric to report again.
        yield* TestClock.adjust("2 hours");
        yield* reclaim;
      }).pipe(
        Effect.provide(DatabaseStorage.layer),
        Effect.provideService(FeatureMetrics.FeatureMetricSink, metricSink),
      );

      // Freelist remains intact because online VACUUM must never run automatically.
      assert.strictEqual(yield* freePages, beforeFree);
      assert.lengthOf(spans, 3);
      for (const span of [spans[0], spans[1], spans[2]]) {
        assert.strictEqual(span?.attributes.get("db.reclaim_blocked_reason"), "auto_vacuum_none");
        assert.strictEqual(span?.attributes.get("db.reclaimable_bytes"), beforeFree * pageSize);
        assert.strictEqual(span?.attributes.get("db.reclaimed_bytes"), 0);
      }
      assert.deepStrictEqual(sentCounts, [
        {
          name: "storage.reclaim_blocked",
          value: 1,
          attributes: { reason: "auto_vacuum_none", trigger: "scheduled" },
        },
        {
          name: "storage.reclaim_blocked",
          value: 1,
          attributes: { reason: "auto_vacuum_none", trigger: "scheduled" },
        },
      ]);
    }).pipe(
      Effect.provide(
        ProjectionMaintenance.layer.pipe(
          Layer.provideMerge(Sqlite.layerMemory),
          Layer.provideMerge(testConfig),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);
