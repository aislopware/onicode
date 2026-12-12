import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Schema only: older idle threads are compacted incrementally in background maintenance,
  // never backfilled during startup migrations.
  yield* sql`
    CREATE TABLE IF NOT EXISTS orchestration_v2_cold_payloads (
      chunk_id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL,
      codec TEXT NOT NULL,
      raw_bytes INTEGER NOT NULL,
      sha256 BLOB NOT NULL,
      data BLOB NOT NULL
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_cold_payloads_thread
    ON orchestration_v2_cold_payloads(thread_id)
  `;
});
