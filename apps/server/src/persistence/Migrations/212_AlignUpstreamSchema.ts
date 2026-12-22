import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { DEFERRED_COMMAND_MESSAGE_CONDITION } from "../../orchestration-v2/deferredCommandMessage.ts";

/** Restores what earlier Onicode versions changed in the schema the shared code reads. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Migration 084 kept bearer sessions only, so every row left is one.
  yield* sql`
    ALTER TABLE auth_sessions ADD COLUMN method TEXT NOT NULL DEFAULT 'bearer-access-token'
  `;
  yield* sql`ALTER TABLE auth_sessions ADD COLUMN client_browser TEXT`;

  yield* sql`
    CREATE TABLE IF NOT EXISTS scheduled_task_webhook_relay_deliveries (
      relay_delivery_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      seen_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_scheduled_task_webhook_relay_deliveries_seen
    ON scheduled_task_webhook_relay_deliveries(seen_at)
  `;

  // Queries match these by exact predicate and column order.
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_messages_deferred_command_idx`;
  yield* sql.unsafe(`
    CREATE INDEX orchestration_v2_projection_messages_deferred_command_idx
    ON orchestration_v2_projection_messages(thread_id, created_at, message_id)
    WHERE ${DEFERRED_COMMAND_MESSAGE_CONDITION}
  `);
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_runs_restart_continuation_idx`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_runs_restart_continuation_idx ON orchestration_v2_projection_runs( thread_id, json_extract(payload_json, '$.restartContinuationOfRunId'), ordinal ) WHERE json_valid(payload_json) AND json_extract(payload_json, '$.restartContinuationOfRunId') IS NOT NULL
  `;
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_threads_active_shell_idx`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_threads_active_shell_idx ON orchestration_v2_projection_threads( updated_at, thread_id, project_id, CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.relationshipToParent') END, CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.parentThreadId') END, CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.rootThreadId') END, CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.sideChat') END, CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.delegatedFrom.environmentId') END, CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.delegatedFrom.threadId') END, CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.delegatedFrom.title') END, CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledOverride') END, CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledAt') END, CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.pinnedAt') END, CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.pinOrderKey') END, CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.snoozedUntil') END, CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.pullRequests[0]') END ) WHERE deleted_at IS NULL AND archived_at IS NULL
  `;
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_threads_pending_handoff_idx`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_threads_pending_handoff_idx ON orchestration_v2_projection_threads(updated_at, thread_id) WHERE deleted_at IS NULL AND archived_at IS NULL AND (CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.handoff.state') END) IN ('pending', 'departing')
  `;
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_threads_pull_requests_idx`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_threads_pull_requests_idx ON orchestration_v2_projection_threads(updated_at, thread_id, archived_at) WHERE deleted_at IS NULL AND (CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.pullRequests[0]') END) IS NOT NULL
  `;
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_turn_items_shell_pending_idx`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_turn_items_shell_pending_idx ON orchestration_v2_projection_turn_items(thread_id, run_id) WHERE type IN ('command_execution', 'dynamic_tool', 'subagent') AND status NOT IN ('completed', 'interrupted', 'failed', 'cancelled')
  `;

  // Touches used to move only the column; the thread is read from its payload.
  yield* sql`
    UPDATE orchestration_v2_projection_threads
    SET payload_json = json_set(payload_json, '$.updatedAt', updated_at)
    WHERE json_valid(payload_json)
      AND json_extract(payload_json, '$.updatedAt') IS NOT updated_at
  `;
});
