import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@onicode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { DEFERRED_COMMAND_MESSAGE_CONDITION } from "../../orchestration-v2/deferredCommandMessage.ts";
import { runMigrations } from "../Migrations.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("212_AlignUpstreamSchema", (it) => {
  it.effect("keeps saved sessions and aligns touched threads and the turn-start index", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 211 });
      const created = "2026-12-01T00:00:00.000Z";
      const touched = "2026-12-02T00:00:00.000Z";
      yield* sql`
        INSERT INTO auth_sessions (session_id, subject, scopes, issued_at, expires_at)
        VALUES ('phone', 'phone', '[]', ${created}, ${touched})
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, payload_json
        ) VALUES (
          'thread', 'project', 'Thread', 'codex', 'full-access', 'default',
          ${created}, ${touched}, ${JSON.stringify({ id: "thread", updatedAt: created })}
        )
      `;
      // What 0.43 left behind: a predicate the turn-start read can no longer use.
      yield* sql`DROP INDEX orchestration_v2_projection_messages_deferred_command_idx`;
      yield* sql`
        CREATE INDEX orchestration_v2_projection_messages_deferred_command_idx
        ON orchestration_v2_projection_messages(thread_id, created_at, message_id)
        WHERE role = 'user' AND trim(json_extract(payload_json, '$.text')) GLOB '[/$]*'
      `;

      yield* runMigrations({ toMigrationInclusive: 212 });

      yield* sql`
        SELECT message_id FROM orchestration_v2_projection_messages
        INDEXED BY orchestration_v2_projection_messages_deferred_command_idx
        WHERE thread_id = 'thread' AND ${sql.literal(DEFERRED_COMMAND_MESSAGE_CONDITION)}
      `;

      const [session] = yield* sql`SELECT method FROM auth_sessions`;
      assert.deepEqual(session, { method: "bearer-access-token" });
      const [thread] = yield* sql`
        SELECT payload_json AS payload FROM orchestration_v2_projection_threads
      `;
      assert.deepEqual(JSON.parse(String(thread?.payload)), { id: "thread", updatedAt: touched });
    }),
  );
});
