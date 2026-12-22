import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // ProjectionStore.getFailoverCandidates now reads every failed error item, not four classes.
  yield* sql`DROP INDEX IF EXISTS idx_ov2_turn_items_pool_failover_candidates`;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_ov2_turn_items_failed_errors
    ON orchestration_v2_projection_turn_items (thread_id, updated_at)
    WHERE type = 'error' AND status = 'failed'
  `;
});
