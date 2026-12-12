import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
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

const storageLayer = <E>(
  config: Layer.Layer<ServerConfig.ServerConfig, E, FileSystem.FileSystem | Path.Path>,
) =>
  DatabaseStorage.layer.pipe(
    Layer.provide(ProjectionMaintenance.layer),
    Layer.provideMerge(Sqlite.layerMemory),
    Layer.provideMerge(config),
    Layer.provide(NodeServices.layer),
  );

const testConfig = ServerConfig.layerTest(process.cwd(), { prefix: "database-storage-" });

it.effect("a new database returns freed pages online without losing data", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const storage = yield* DatabaseStorage.DatabaseStorage;
    assert.deepEqual(yield* sql`PRAGMA auto_vacuum`, [{ auto_vacuum: 2 }]);
    yield* sql`CREATE TABLE retained (value TEXT)`;
    yield* sql`INSERT INTO retained VALUES ('keep')`;
    yield* sql`CREATE TABLE discarded (value BLOB)`;
    yield* sql`INSERT INTO discarded VALUES (zeroblob(6291456))`;
    yield* sql`DROP TABLE discarded`;
    const before = yield* freePages;
    assert.isAbove(before, 1024);
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    yield* storage.reclaim.pipe(Effect.withTracer(tracer), Effect.withTracerEnabled(true));
    assert.equal(before - (yield* freePages), 1024);
    assert.lengthOf(spans, 1);
    assert.deepEqual(
      spans.map((span) => span.name),
      ["DatabaseStorage.reclaim"],
    );
    assert.equal(spans[0]?.attributes.get("db.reclaimed_pages"), 1024);
    yield* storage.reclaim;
    assert.equal(yield* freePages, 0);
    assert.deepEqual(yield* sql`SELECT value FROM retained`, [{ value: "keep" }]);
  }).pipe(Effect.provide(storageLayer(testConfig))),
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
      ).pipe(Layer.provideMerge(Sqlite.layerMemory)),
    ),
  );

it.effect(
  "a reclaim from Settings saves its request, then restarts the server after replying",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const files = DatabaseMaintenance.reclaimFiles(path, config.dbPath);
      const request = Effect.flatMap(
        DatabaseStorage.DatabaseStorage,
        (storage) => storage.requestReclaim,
      );
      const restarted = yield* Deferred.make<void>();
      const restart = Deferred.succeed(restarted, undefined).pipe(Effect.asVoid);

      // Nothing starts a server run by hand again, so it keeps pointing at the command.
      const unsupervised = yield* request.pipe(Effect.flip, Effect.provide(reclaimLayer(null)));
      assert.equal(unsupervised._tag, "DatabaseReclaimError");
      // A database that already shrinks on its own (or a stale dialog after another client's
      // repair) has nothing to reclaim, so it must not restart.
      for (const autoVacuum of ["FULL", "INCREMENTAL"] as const) {
        const refused = yield* request.pipe(
          Effect.flip,
          Effect.provide(reclaimLayer(restart, autoVacuum)),
        );
        assert.equal(refused._tag, "DatabaseReclaimError", autoVacuum);
      }
      assert.isFalse(yield* fs.exists(files.request));

      yield* fs.writeFileString(files.failure, "an earlier failure");
      yield* Effect.gen(function* () {
        const storage = yield* DatabaseStorage.DatabaseStorage;
        const shownFailure = storage.status.pipe(
          Stream.filter((status) => status !== null),
          Stream.runHead,
          Effect.map((status) => Option.getOrThrow(status)?.reclaimFailure),
        );
        assert.equal(yield* shownFailure, "an earlier failure");
        yield* storage.requestReclaim;
        // The retry clears it at once, so Settings shows the restart, not the old failure.
        assert.isUndefined(yield* shownFailure);
      }).pipe(Effect.provide(reclaimLayer(restart)));
      assert.isTrue(yield* fs.exists(files.request));
      assert.isFalse(yield* fs.exists(files.failure));
      assert.isFalse(yield* Deferred.isDone(restarted), "the reply must go out before the restart");
      yield* TestClock.adjust(500);
      yield* Deferred.await(restarted);
    }).pipe(Effect.provide(testConfig.pipe(Layer.provideMerge(NodeServices.layer)))),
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
  "scales online reclaim above 1024 pages for large freelists and reports reclaimed bytes",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const storage = yield* DatabaseStorage.DatabaseStorage;
      yield* sql`CREATE TABLE large_discarded (value BLOB)`;
      // 24 MiB = ~6144 4 KiB pages (> 4096 so scaled budget exceeds 1024).
      yield* sql`INSERT INTO large_discarded VALUES (zeroblob(25165824))`;
      yield* sql`DROP TABLE large_discarded`;

      const before = yield* freePages;
      const expectedBudget = DatabaseStorage.computeReclaimPageBudget(before);
      assert.isAbove(expectedBudget, 1024);
      const pageSize =
        (yield* sql<{ readonly page_size: number }>`PRAGMA page_size`)[0]?.page_size ?? 4096;

      const reportedBytes: Array<number> = [];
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
        Effect.withTracer(tracer),
        Effect.withTracerEnabled(true),
      );

      const freed = before - (yield* freePages);
      assert.strictEqual(freed, expectedBudget);
      assert.strictEqual(spans[0]?.attributes.get("db.reclaimed_pages"), expectedBudget);
      assert.strictEqual(spans[0]?.attributes.get("db.reclaimed_bytes"), expectedBudget * pageSize);
      assert.deepStrictEqual(reportedBytes, [expectedBudget * pageSize]);
    }).pipe(Effect.provide(storageLayer(testConfig))),
);

it.effect("stops online reclaim early when the per-pass wall-clock cap is reached", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const storage = yield* DatabaseStorage.DatabaseStorage;
    yield* sql`CREATE TABLE timecap_discarded (value BLOB)`;
    yield* sql`INSERT INTO timecap_discarded VALUES (zeroblob(6291456))`;
    yield* sql`DROP TABLE timecap_discarded`;

    const before = yield* freePages;
    assert.isAbove(before, 1024);

    // Advance TestClock by 20ms on every incremental_vacuum step so the 50ms cap stops after 3 pages.
    const advanceClockOnVacuum: Statement.Transformer = (statement) =>
      statement.compile()[0].includes("incremental_vacuum")
        ? TestClock.adjust("20 millis").pipe(Effect.as(statement))
        : Effect.succeed(statement);

    yield* storage.reclaim.pipe(
      Effect.provideService(Statement.CurrentTransformer, advanceClockOnVacuum),
    );

    const freed = before - (yield* freePages);
    assert.strictEqual(freed, 3);
    assert.isAbove(yield* freePages, 1000);
  }).pipe(Effect.provide(storageLayer(testConfig))),
);
