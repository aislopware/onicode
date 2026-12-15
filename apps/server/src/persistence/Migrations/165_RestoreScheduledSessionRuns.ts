import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Restores `scheduledSession` marks on fresh-session schedule provider threads and their runs
 * that were previously cleared on schedule-launched threads.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    UPDATE orchestration_v2_projection_provider_threads
    SET payload_json = json_set(payload_json, '$.scheduledSession', json('true'))
    WHERE json_valid(payload_json)
      AND COALESCE(json_extract(payload_json, '$.scheduledSession'), 0) != 1
      AND provider_thread_id IN (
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
  yield* sql`
    UPDATE orchestration_v2_projection_runs AS run
    SET scheduled_session = 1
    WHERE run.scheduled_session = 0
      AND (
        run.provider_thread_id IN (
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
      )
  `;
});
