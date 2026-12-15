import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Match getPendingHandoffSnapshot so startup only visits moves that need recovery.
  // Omit updated_at so updated_at-only thread touches do not re-evaluate json_extract (Migration 162).
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_pending_handoff_idx
    ON orchestration_v2_projection_threads(thread_id)
    WHERE deleted_at IS NULL AND archived_at IS NULL
      AND (CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.handoff.state') END)
        IN ('pending', 'departing')
  `;
});
