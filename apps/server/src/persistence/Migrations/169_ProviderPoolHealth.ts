import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS provider_pool_health_marks (
      identity_key TEXT NOT NULL,
      scope TEXT NOT NULL,
      state TEXT NOT NULL,
      kind TEXT NOT NULL,
      marked_at_ms INTEGER NOT NULL,
      until_ms INTEGER,
      strikes INTEGER NOT NULL DEFAULT 0,
      epoch INTEGER NOT NULL DEFAULT 0,
      last_probe_started_at_ms INTEGER,
      updated_at_ms INTEGER NOT NULL,
      PRIMARY KEY (identity_key, scope)
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS provider_pool_thread_state (
      thread_id TEXT PRIMARY KEY,
      last_voluntary_epoch_key TEXT,
      updated_at_ms INTEGER NOT NULL
    )
  `;
});
