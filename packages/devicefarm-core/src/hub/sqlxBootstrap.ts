import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const MIGRATIONS_TABLE = "effect_sql_migrations";

const SQLX_TO_EFFECT: ReadonlyArray<readonly [version: number, name: string]> = [
  [1, "init"],
  [2, "analytics"],
];

/**
 * A database the Rust hub created records its schema in sqlx's `_sqlx_migrations`. Mark the
 * migrations sqlx already applied as done so the Effect migrator starts at 0003.
 */
export const bootstrapFromSqlx = Effect.fn("FarmDb.bootstrapFromSqlx")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master
    WHERE type = 'table' AND name IN ('_sqlx_migrations', ${MIGRATIONS_TABLE})
  `;
  const names = new Set(tables.map((row) => row.name));
  if (!names.has("_sqlx_migrations") || names.has(MIGRATIONS_TABLE)) return false;

  const applied = yield* sql<{ readonly version: number }>`
    SELECT version FROM _sqlx_migrations WHERE success = 1
  `;
  const versions = new Set(applied.map((row) => Number(row.version)));
  const rows = SQLX_TO_EFFECT.filter(([version]) => versions.has(version));

  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`
        CREATE TABLE IF NOT EXISTS ${sql(MIGRATIONS_TABLE)} (
          migration_id integer PRIMARY KEY NOT NULL,
          created_at datetime NOT NULL DEFAULT current_timestamp,
          name VARCHAR(255) NOT NULL
        )
      `;
      for (const [migrationId, name] of rows) {
        yield* sql`INSERT INTO ${sql(MIGRATIONS_TABLE)} ${sql.insert({ migration_id: migrationId, name })}`;
      }
    }),
  );
  return true;
});
