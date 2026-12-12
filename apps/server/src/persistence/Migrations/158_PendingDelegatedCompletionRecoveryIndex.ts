import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Startup recovery finds orphaned pending delegated completions without scanning settled subagents.
  // Keep this predicate aligned with ProjectionStore's delegated-completions recovery filter.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_subagents_pending_completion_idx
    ON orchestration_v2_projection_subagents(thread_id, run_id)
    WHERE completion_delivery_state = 'pending'
      AND status IN ('completed', 'failed', 'interrupted', 'cancelled')
      AND run_id IS NOT NULL
  `;
});
