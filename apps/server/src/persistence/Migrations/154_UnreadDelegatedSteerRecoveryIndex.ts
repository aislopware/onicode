import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Startup recovery reopens accepted unread delegated steers on terminal runs without walking
  // thread history. Keep this predicate aligned with ProjectionStore's recovery filter.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_turn_items_notification_unread_idx
    ON orchestration_v2_projection_turn_items(thread_id, run_id)
    WHERE type = 'notification' AND status IN ('pending', 'cancelled')
  `;
});
