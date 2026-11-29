import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@onicode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const at = "2026-11-01T00:00:00.000Z";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("131_ScheduledSessionRuns", (it) => {
  it.effect("marks the provider threads and runs of fresh-session schedules", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 130 });
      // Run 3 is a /clear, run 4 a fresh run whose prompt is missing, run 5 a wake. Runs 6 and 7
      // are scheduled fresh runs whose provider thread is missing or names no first run; run 8's
      // provider thread has a malformed payload, and run 9's own payload is malformed.
      for (const [ordinal, providerThreadId, fresh] of [
        [1, "main", false],
        [2, "scheduled", true],
        [3, "cleared", true],
        [4, "unprompted", true],
        [5, "scheduled", false],
        [6, null, true],
        [7, "placeholder", true],
        [8, "malformed", true],
        [9, "broken-run", null],
      ] as const) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at,
            payload_json
          ) VALUES (${`run-${ordinal}`}, 'thread', ${ordinal}, 'codex', ${providerThreadId},
            'completed', ${at},
            ${fresh === null ? "{broken" : JSON.stringify(fresh ? { freshContext: true } : {})})
        `;
      }
      for (const [ordinal, payload] of [
        [2, { scheduledTaskId: "hourly" }],
        [3, {}],
        [6, { scheduledTaskId: "hourly" }],
        [7, { scheduledTaskId: "hourly" }],
        [8, { scheduledTaskId: "hourly" }],
        [9, { scheduledTaskId: "hourly" }],
      ] as const) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (${`prompt-${ordinal}`}, 'thread', ${`run-${ordinal}`}, ${ordinal * 10},
            'user_message', 'completed', ${at}, ${JSON.stringify(payload)})
        `;
      }
      for (const [id, firstRunOrdinal] of [
        ["main", 1],
        ["scheduled", 2],
        ["cleared", 3],
        ["unprompted", 4],
        ["placeholder", null],
        ["malformed", 8],
        ["broken-run", 9],
      ] as const) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_threads (
            provider_thread_id, thread_id, provider, status, first_run_ordinal, updated_at,
            payload_json
          ) VALUES (${id}, 'thread', 'codex', 'idle', ${firstRunOrdinal}, ${at},
            ${id === "malformed" ? "{broken" : JSON.stringify({ id })})
        `;
      }

      assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 131 }), [
        [131, "ScheduledSessionRuns"],
      ]);
      const providerThreads = yield* sql<{
        readonly provider_thread_id: string;
        readonly payload_json: string;
      }>`
        SELECT provider_thread_id, payload_json FROM orchestration_v2_projection_provider_threads
        ORDER BY provider_thread_id
      `;
      // Appended last, as the payload encodes it, so conditional writes still match the row.
      assert.deepEqual(
        providerThreads.map((row) => [row.provider_thread_id, row.payload_json]),
        [
          ["broken-run", '{"id":"broken-run"}'],
          ["cleared", '{"id":"cleared"}'],
          ["main", '{"id":"main"}'],
          ["malformed", "{broken"],
          ["placeholder", '{"id":"placeholder"}'],
          ["scheduled", '{"id":"scheduled","scheduledSession":true}'],
          ["unprompted", '{"id":"unprompted"}'],
        ],
      );
      const runs = yield* sql<{ readonly ordinal: number; readonly scheduled_session: number }>`
        SELECT ordinal, scheduled_session FROM orchestration_v2_projection_runs ORDER BY ordinal
      `;
      assert.deepEqual(
        runs.map((run) => [run.ordinal, run.scheduled_session]),
        [
          [1, 0],
          [2, 1],
          [3, 0],
          [4, 0],
          [5, 1],
          [6, 1],
          [7, 1],
          [8, 0],
          [9, 0],
        ],
      );
    }),
  );
});
