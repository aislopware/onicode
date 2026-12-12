import { commandIndicatesFailure } from "@onicode/shared/toolOutput";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const CommandFailurePayloadSchema = Schema.Struct({
  exitCode: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  outputIndicatesFailure: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  output: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const decodeCommandFailurePayload = Schema.decodeUnknownOption(
  Schema.fromJsonString(CommandFailurePayloadSchema),
);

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
      AND COALESCE(json_extract(payload_json, '$.exitCode'), 0) <> 0
  `;

  // Providers such as Claude omit `exitCode` on commands; prefilter candidates with a
  // broad LIKE matching `FAILURE_HINT` and apply `commandIndicatesFailure` in JS so the
  // backfill matches the runtime classifier exactly.
  const candidates = yield* sql<{ readonly rowid: number; readonly payload_json: string }>`
    SELECT rowid, payload_json
    FROM orchestration_v2_projection_turn_items
    WHERE type = 'command_execution'
      AND status = 'completed'
      AND inline_work_output = 0
      AND json_valid(payload_json)
      AND json_extract(payload_json, '$.exitCode') IS NULL
      AND (
        payload_json LIKE '%outputIndicatesFailure%'
        OR payload_json LIKE '%exit%'
        OR payload_json LIKE '%not found%'
        OR payload_json LIKE '%commandnotfound%'
        OR payload_json LIKE '%no such%'
        OR payload_json LIKE '%enoent%'
        OR payload_json LIKE '%no files found%'
        OR payload_json LIKE '%not recognized%'
        OR payload_json LIKE '%cannot find path%'
        OR payload_json LIKE '%cannot be found%'
      )
  `;

  const failedRowids: number[] = [];
  for (const row of candidates) {
    const parsed = decodeCommandFailurePayload(row.payload_json);
    if (
      Option.isSome(parsed) &&
      commandIndicatesFailure({
        exitCode: parsed.value.exitCode ?? undefined,
        outputIndicatesFailure: parsed.value.outputIndicatesFailure ?? undefined,
        output: parsed.value.output ?? undefined,
      })
    ) {
      failedRowids.push(row.rowid);
    }
  }

  for (let offset = 0; offset < failedRowids.length; offset += 500) {
    const chunk = failedRowids.slice(offset, offset + 500);
    yield* sql`
      UPDATE orchestration_v2_projection_turn_items
      SET inline_work_output = 2
      WHERE rowid IN ${sql.in(chunk)}
    `;
  }
});
