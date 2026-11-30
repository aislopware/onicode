import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@onicode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const createdAt = "2026-11-01T00:00:00.000Z";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("133_ReadableLinkAddresses", (it) => {
  it.effect(
    "re-indexes a link whose address holds parentheses or angle brackets, escaped or entity-written",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 132 });
        // Earlier builds stopped the address at its first `)` or did not read <...> at all.
        const rows = [
          [
            "dunlin",
            String.raw`Open [\_\_dunlin\_\_.py](https://dunlin.dev/wiki/Dunlin_(bird)/sandpiper) now`,
            "Open __dunlin__.py/sandpiper) now",
          ],
          ["wader", String.raw`Open [\_x](</Users/me/Bittern Notes/x.md>) now`, null],
          [
            "plover",
            "Open [&#91;plover&#93;.md](</Users/me/Dotterel Notes/[plover].md>) now",
            null,
          ],
        ] as const;
        for (const [messageId, text, searchText] of rows) {
          yield* sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, role, streaming, created_at, updated_at, payload_json, search_text
          ) VALUES (
            ${messageId}, 'thread:waders', 'user', 0, ${createdAt}, ${createdAt},
            ${JSON.stringify({ text })}, ${searchText}
          )
        `;
        }

        assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 133 }), [
          [133, "ReadableLinkAddresses"],
        ]);
        const stored = yield* sql<{
          readonly message_id: string;
          readonly search_text: string | null;
        }>`
        SELECT message_id, search_text FROM orchestration_v2_projection_messages
        ORDER BY message_id
      `;
        assert.deepEqual(stored, [
          { message_id: "dunlin", search_text: "Open __dunlin__.py now" },
          { message_id: "plover", search_text: "Open [plover].md now" },
          { message_id: "wader", search_text: "Open _x now" },
        ]);
        for (const word of ["sandpiper", "bittern", "dotterel"]) {
          const indexed = yield* sql<{ readonly message_id: string }>`
          SELECT messages.message_id
          FROM orchestration_v2_message_search AS search
          INNER JOIN orchestration_v2_projection_messages AS messages
            ON messages.rowid = search.rowid
          WHERE orchestration_v2_message_search MATCH ${word}
        `;
          assert.deepEqual(indexed, []);
        }
      }),
  );
});
