import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Exclude idle turn items (e.g. settled Antigravity subagent snapshots) so the partial index
  // stays covering for mayBeLiveSql and skips non-pending rows.
  // Keep this predicate aligned with ProjectionStore's pending-item query.
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_turn_items_shell_pending_idx`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_turn_items_shell_pending_idx
    ON orchestration_v2_projection_turn_items(thread_id, run_id)
    WHERE type IN ('command_execution', 'dynamic_tool', 'subagent')
      AND status NOT IN ('idle', 'completed', 'interrupted', 'failed', 'cancelled')
  `;
});
