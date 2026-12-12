import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@onicode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const t0 = "2026-12-01T00:00:00.000Z";
const t1 = "2026-12-01T01:00:00.000Z";

describe("162_ThreadTouchIndexes", () => {
  it.effect(
    "recreates active-shell and pull-request indexes without updated_at and narrows FTS thread triggers",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 161 });

        const indexSql = (name: string) =>
          sql<{ readonly sql: string | null }>`
            SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ${name}
          `.pipe(Effect.map((rows) => rows[0]?.sql ?? ""));
        const triggerSql = (name: string) =>
          sql<{ readonly sql: string | null }>`
            SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ${name}
          `.pipe(Effect.map((rows) => rows[0]?.sql ?? ""));

        // Pre-162 schema includes updated_at in both indexes.
        assert.include(
          yield* indexSql("orchestration_v2_projection_threads_active_shell_idx"),
          "updated_at",
        );
        assert.include(
          yield* indexSql("orchestration_v2_projection_threads_pull_requests_idx"),
          "updated_at",
        );

        // Simulate a database migrated before 162 existed, whose FTS triggers used broad AFTER UPDATE.
        const currentExclude = yield* triggerSql("orchestration_v2_message_search_thread_exclude");
        const currentInclude = yield* triggerSql("orchestration_v2_message_search_thread_include");
        yield* sql`DROP TRIGGER orchestration_v2_message_search_thread_exclude`;
        yield* sql`DROP TRIGGER orchestration_v2_message_search_thread_include`;
        yield* sql.unsafe(
          currentExclude.replace(/AFTER UPDATE OF[\s\S]*?\bON\b/i, "AFTER UPDATE ON"),
        );
        yield* sql.unsafe(
          currentInclude.replace(/AFTER UPDATE OF[\s\S]*?\bON\b/i, "AFTER UPDATE ON"),
        );
        assert.notInclude(
          yield* triggerSql("orchestration_v2_message_search_thread_exclude"),
          "AFTER UPDATE OF",
        );
        assert.notInclude(
          yield* triggerSql("orchestration_v2_message_search_thread_include"),
          "AFTER UPDATE OF",
        );

        const threadPayload = JSON.stringify({
          id: "thread-162",
          projectId: "project-162",
          title: "Migration 162 thread",
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: "thread-162",
          },
          pullRequests: [
            {
              host: "github.com",
              repository: "owner/repo",
              number: 42,
              url: "https://github.com/owner/repo/pull/42",
              source: "manual",
              linkedAt: t0,
              snapshot: null,
              stack: null,
            },
          ],
          updatedAt: t0,
        });
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, payload_json
          ) VALUES (
            'thread-162', 'project-162', 'Migration 162 thread', 'codex', 'full-access', 'default',
            ${t0}, ${t0}, ${threadPayload}
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, role, streaming, created_at, updated_at, payload_json
          ) VALUES (
            'msg-162', 'thread-162', 'assistant', 0, ${t0}, ${t0},
            ${JSON.stringify({ text: "unique touch-index needle" })}
          )
        `;

        assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 162 }), [
          [162, "ThreadTouchIndexes"],
        ]);

        // Both indexes drop updated_at while preserving their predicates and expressions.
        const activeIdxSql = yield* indexSql(
          "orchestration_v2_projection_threads_active_shell_idx",
        );
        assert.notInclude(activeIdxSql, "updated_at");
        assert.include(activeIdxSql, "WHERE deleted_at IS NULL AND archived_at IS NULL");
        const activeColumns = yield* sql<{ readonly name: string | null }>`
          PRAGMA index_info('orchestration_v2_projection_threads_active_shell_idx')
        `;
        assert.equal(activeColumns[0]?.name, "thread_id");
        assert.equal(activeColumns[1]?.name, "project_id");
        assert.isFalse(activeColumns.some((column) => column.name === "updated_at"));

        const prIdxSql = yield* indexSql("orchestration_v2_projection_threads_pull_requests_idx");
        assert.notInclude(prIdxSql, "updated_at");
        assert.include(prIdxSql, "json_type(payload_json, '$.pullRequests[0]')");
        const prColumns = yield* sql<{ readonly name: string | null }>`
          PRAGMA index_info('orchestration_v2_projection_threads_pull_requests_idx')
        `;
        assert.deepEqual(
          prColumns.map((column) => column.name),
          ["thread_id", "archived_at"],
        );

        // Both FTS thread triggers narrow to archived_at, deleted_at, payload_json.
        for (const name of [
          "orchestration_v2_message_search_thread_exclude",
          "orchestration_v2_message_search_thread_include",
        ] as const) {
          assert.include(
            yield* triggerSql(name),
            "AFTER UPDATE OF archived_at, deleted_at, payload_json ON orchestration_v2_projection_threads",
          );
        }

        // An updated_at-only touch calls zero JSON functions (no expression indexes or FTS triggers).
        const touchProgram = yield* sql<{ readonly opcode: string; readonly p4: unknown }>`
          EXPLAIN UPDATE orchestration_v2_projection_threads
          SET updated_at = ${t1}
          WHERE thread_id = 'thread-162'
        `;
        const touchJsonCalls = touchProgram
          .filter(
            (op) =>
              (op.opcode === "Function" || op.opcode === "PureFunc") &&
              String(op.p4).startsWith("json_"),
          )
          .map((op) => String(op.p4));
        assert.deepEqual(touchJsonCalls, []);

        const indexedMessages = () =>
          sql<{ readonly messageId: string }>`
            SELECT messages.message_id AS "messageId"
            FROM orchestration_v2_message_search AS search
            INNER JOIN orchestration_v2_projection_messages AS messages
              ON messages.rowid = search.rowid
            WHERE orchestration_v2_message_search MATCH '"touch-index"'
          `.pipe(Effect.map((rows) => rows.map((row) => row.messageId)));

        assert.deepEqual(yield* indexedMessages(), ["msg-162"]);

        // An updated_at-only update leaves FTS untouched (total_changes advances by 1).
        const changes = () =>
          sql<{ readonly n: number }>`SELECT total_changes() AS n`.pipe(
            Effect.map((rows) => rows[0]?.n ?? 0),
          );
        const beforeTouch = yield* changes();
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET updated_at = ${t1}
          WHERE thread_id = 'thread-162'
        `;
        assert.strictEqual((yield* changes()) - beforeTouch, 1);
        assert.deepEqual(yield* indexedMessages(), ["msg-162"]);

        // Narrowed triggers still exclude/include on archived_at, deleted_at, and payload_json.
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET archived_at = ${t1}
          WHERE thread_id = 'thread-162'
        `;
        assert.deepEqual(yield* indexedMessages(), []);
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET archived_at = NULL
          WHERE thread_id = 'thread-162'
        `;
        assert.deepEqual(yield* indexedMessages(), ["msg-162"]);

        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET deleted_at = ${t1}
          WHERE thread_id = 'thread-162'
        `;
        assert.deepEqual(yield* indexedMessages(), []);
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET deleted_at = NULL
          WHERE thread_id = 'thread-162'
        `;
        assert.deepEqual(yield* indexedMessages(), ["msg-162"]);

        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET payload_json = json_set(payload_json, '$.handoff', json('{"state":"departed"}'))
          WHERE thread_id = 'thread-162'
        `;
        assert.deepEqual(yield* indexedMessages(), []);
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET payload_json = ${threadPayload}
          WHERE thread_id = 'thread-162'
        `;
        assert.deepEqual(yield* indexedMessages(), ["msg-162"]);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("succeeds when the optional FTS5 table is absent", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 161 });
      yield* sql`DROP TABLE IF EXISTS orchestration_v2_message_search`;

      assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 162 }), [
        [162, "ThreadTouchIndexes"],
      ]);
      const activeColumns = yield* sql<{ readonly name: string | null }>`
        PRAGMA index_info('orchestration_v2_projection_threads_active_shell_idx')
      `;
      assert.equal(activeColumns[0]?.name, "thread_id");
      assert.isFalse(activeColumns.some((column) => column.name === "updated_at"));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
