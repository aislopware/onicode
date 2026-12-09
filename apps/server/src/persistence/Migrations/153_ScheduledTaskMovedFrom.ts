import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Tracks provenance for scheduled tasks moved from another synced machine.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const existingCols = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(scheduled_task_moved_from)
  `;
  if (existingCols.length === 0) {
    yield* sql`
      CREATE TABLE scheduled_task_moved_from (
        task_id TEXT PRIMARY KEY,
        source_member_id TEXT NOT NULL,
        source_task_id TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `;
    return;
  }
  const colNames = new Set(existingCols.map((col) => col.name));
  if (!colNames.has("source_member_id")) {
    yield* sql`
      CREATE TABLE scheduled_task_moved_from_migrated (
        task_id TEXT PRIMARY KEY,
        source_member_id TEXT NOT NULL,
        source_task_id TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `;
    yield* sql`
      INSERT INTO scheduled_task_moved_from_migrated (
        task_id, source_member_id, source_task_id, updated_at
      )
      SELECT task_id, member_id, source_task_id, CURRENT_TIMESTAMP
      FROM scheduled_task_moved_from
    `;
    yield* sql`DROP TABLE scheduled_task_moved_from`;
    yield* sql`ALTER TABLE scheduled_task_moved_from_migrated RENAME TO scheduled_task_moved_from`;
  }
});
