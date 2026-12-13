import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@onicode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import Migration0163 from "./163_ColdPayloads.ts";

describe("163_ColdPayloads", () => {
  it.effect("creates orchestration_v2_cold_payloads and its thread index without backfilling", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 162 });

      const existingPayload = JSON.stringify({
        id: "item:pre-163",
        threadId: "thread:pre-163",
        type: "command_execution",
        status: "completed",
        input: "echo hi",
        output: "x".repeat(2048),
      });
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json
        )
        VALUES (
          'item:pre-163', 'thread:pre-163', 1, 'command_execution', 'completed',
          '2026-01-01T00:00:00.000Z', ${existingPayload}
        )
      `;

      const executed = yield* runMigrations({ toMigrationInclusive: 163 });
      assert.deepStrictEqual(executed, [[163, "ColdPayloads"]]);

      const columns = yield* sql<{ readonly name: string; readonly type: string }>`
        SELECT name, type FROM pragma_table_info('orchestration_v2_cold_payloads')
        ORDER BY cid ASC
      `;
      assert.deepStrictEqual(columns, [
        { name: "chunk_id", type: "INTEGER" },
        { name: "thread_id", type: "TEXT" },
        { name: "codec", type: "TEXT" },
        { name: "raw_bytes", type: "INTEGER" },
        { name: "sha256", type: "BLOB" },
        { name: "data", type: "BLOB" },
      ]);

      const indexes = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'index' AND tbl_name = 'orchestration_v2_cold_payloads'
        ORDER BY name ASC
      `;
      assert.deepStrictEqual(indexes, [{ name: "idx_cold_payloads_thread" }]);

      // Migration 163 is schema-only: existing rows must remain untouched.
      const [row] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = 'item:pre-163'
      `;
      assert.strictEqual(row?.payload_json, existingPayload);

      const chunks = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM orchestration_v2_cold_payloads
      `;
      assert.strictEqual(chunks[0]?.count, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("is idempotent when re-executed on an existing table with rows", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 163 });

      const sha = new Uint8Array(32).fill(7);
      const data = new Uint8Array([1, 2, 3, 4]);
      yield* sql`
        INSERT INTO orchestration_v2_cold_payloads (thread_id, codec, raw_bytes, sha256, data)
        VALUES ('thread:idempotent', 'zstd', 128, ${sha}, ${data})
      `;

      yield* Migration0163;

      const rows = yield* sql<{
        readonly thread_id: string;
        readonly codec: string;
        readonly raw_bytes: number;
      }>`
        SELECT thread_id, codec, raw_bytes FROM orchestration_v2_cold_payloads
      `;
      assert.deepStrictEqual(rows, [
        { thread_id: "thread:idempotent", codec: "zstd", raw_bytes: 128 },
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
