import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Marks the provider threads of fresh-session schedules as the event sink does once a thread has
 * its first run, and copies the mark onto their runs. The thread's own conversation is then its
 * newest started unmarked run, one seek in the partial index below.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    ALTER TABLE orchestration_v2_projection_runs
    ADD COLUMN scheduled_session INTEGER NOT NULL DEFAULT 0
  `;
  // json_set appends the key, as encoding the field last in the schema does.
  yield* sql`
    UPDATE orchestration_v2_projection_provider_threads
    SET payload_json = json_set(payload_json, '$.scheduledSession', json('true'))
    WHERE json_valid(payload_json) AND provider_thread_id IN (
      SELECT conversation.provider_thread_id
      FROM orchestration_v2_projection_provider_threads AS conversation
      INNER JOIN orchestration_v2_projection_runs AS fresh
        ON fresh.thread_id = conversation.thread_id
        AND fresh.ordinal = conversation.first_run_ordinal
      WHERE CASE WHEN json_valid(fresh.payload_json)
          THEN json_extract(fresh.payload_json, '$.freshContext') END = 1
        AND (
          SELECT CASE WHEN json_valid(prompt.payload_json)
            THEN json_extract(prompt.payload_json, '$.scheduledTaskId') END
          FROM orchestration_v2_projection_turn_items AS prompt
          WHERE prompt.run_id = fresh.run_id AND prompt.type = 'user_message'
          ORDER BY prompt.ordinal
          LIMIT 1
        ) IS NOT NULL
    )
  `;
  // A provider thread with no first run recorded leaves its fresh run to its own first prompt.
  yield* sql`
    UPDATE orchestration_v2_projection_runs AS run
    SET scheduled_session = 1
    WHERE run.provider_thread_id IN (
      SELECT provider_thread_id FROM orchestration_v2_projection_provider_threads
      WHERE CASE WHEN json_valid(payload_json)
        THEN json_extract(payload_json, '$.scheduledSession') END = 1
    ) OR (
      CASE WHEN json_valid(run.payload_json)
        THEN json_extract(run.payload_json, '$.freshContext') END = 1
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_provider_threads AS conversation
        WHERE conversation.provider_thread_id = run.provider_thread_id
          AND conversation.first_run_ordinal IS NOT NULL
      )
      AND (
        SELECT CASE WHEN json_valid(prompt.payload_json)
            THEN json_extract(prompt.payload_json, '$.scheduledTaskId') END
        FROM orchestration_v2_projection_turn_items AS prompt
        WHERE prompt.run_id = run.run_id AND prompt.type = 'user_message'
        ORDER BY prompt.ordinal
        LIMIT 1
      ) IS NOT NULL
    )
  `;
  // ProjectionStore's main session read spells this predicate for SQLite to use the index.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_runs_main_session_idx
    ON orchestration_v2_projection_runs(thread_id, ordinal)
    WHERE scheduled_session = 0 AND json_valid(payload_json)
      AND json_extract(payload_json, '$.startedAt') IS NOT NULL
  `;
});
