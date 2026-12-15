import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Covers `CodeModeStateStore.evict` SUM(blob_bytes) fast guard (covering index) and oldest-blob scan per thread.
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_code_mode_calls_thread_blobs
    ON code_mode_calls(thread_id, started_at, seq, blob_bytes)
    WHERE result_blob_sha256 IS NOT NULL
  `;
});
