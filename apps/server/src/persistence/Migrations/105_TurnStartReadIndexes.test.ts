import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@onicode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { DEFERRED_COMMAND_MESSAGE_CONDITION } from "../../orchestration-v2/deferredCommandMessage.ts";
import { runMigrations } from "../Migrations.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));

layer("105_TurnStartReadIndexes", (it) => {
  it.effect("keeps user messages with malformed payloads migratable", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // From before 86, so every later migration that reads payload_json meets the bad rows.
      yield* runMigrations({ toMigrationInclusive: 85 });
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json
        )
        VALUES
          (
            'malformed', 'thread-1', 'user', 0,
            '2026-11-14T00:00:00.000Z', '2026-11-14T00:00:00.000Z', '{not json'
          ),
          (
            'malformed-link', 'thread-1', 'user', 0,
            '2026-11-14T00:00:30.000Z', '2026-11-14T00:00:30.000Z',
            '{"text":"see [a\\\\_b](oni-citation://x) $review'
          ),
          (
            'valid-slash', 'thread-1', 'user', 0,
            '2026-11-14T00:01:00.000Z', '2026-11-14T00:01:00.000Z', '{"text":"/compact"}'
          )
      `;
      yield* runMigrations();

      const deferred = yield* sql<{ readonly message_id: string }>`
        SELECT message_id
        FROM orchestration_v2_projection_messages
        WHERE thread_id = 'thread-1' AND ${sql.literal(DEFERRED_COMMAND_MESSAGE_CONDITION)}
        ORDER BY created_at ASC, message_id ASC
      `;
      assert.deepEqual(
        deferred.map((row) => row.message_id),
        ["valid-slash"],
      );
    }),
  );
});
