import * as NodeSqliteClient from "@onicode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import Migration0001 from "./Migrations/0001_init.ts";
import Migration0002 from "./Migrations/0002_analytics.ts";
import Migration0003 from "./Migrations/0003_hardening.ts";
import { MIGRATIONS_TABLE, bootstrapFromSqlx } from "./sqlxBootstrap.ts";

const loader = Migrator.fromRecord({
  "1_init": Migration0001,
  "2_analytics": Migration0002,
  "3_hardening": Migration0003,
});

const runMigrator = Migrator.make({});

export const migrate = Effect.fn("FarmDb.migrate")(function* () {
  yield* bootstrapFromSqlx();
  return yield* runMigrator({ loader, table: MIGRATIONS_TABLE });
});

const setup = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA busy_timeout = 5000;`;
    yield* sql`PRAGMA foreign_keys = ON;`;
    yield* sql`PRAGMA journal_mode = WAL;`;
    yield* sql`PRAGMA synchronous = NORMAL;`;
    yield* migrate();
  }).pipe(Effect.withSpan("FarmDb.setup")),
);

/** The hub database at `filename` (`:memory:` for tests), with pragmas set and migrations applied. */
export const layer = (filename: string) =>
  setup.pipe(
    Layer.provideMerge(
      NodeSqliteClient.layer({ filename, readerWorker: false, writerWorker: false }),
    ),
  );
