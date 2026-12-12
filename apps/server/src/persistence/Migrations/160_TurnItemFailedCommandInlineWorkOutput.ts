import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Keep failed completed commands inline (inline_work_output = 2) so per-group
  // deferral never hides them from hideSuccessful or group failure indicators.
  yield* sql`
    UPDATE orchestration_v2_projection_turn_items
    SET inline_work_output = 2
    WHERE type = 'command_execution'
      AND status = 'completed'
      AND inline_work_output = 0
      AND json_valid(payload_json)
      AND (
        COALESCE(json_extract(payload_json, '$.exitCode'), 0) <> 0
        OR (
          json_extract(payload_json, '$.exitCode') IS NULL
          AND payload_json LIKE '%exited with exit code %'
          AND payload_json NOT LIKE '%exited with exit code 0>%'
        )
      )
  `;
});
