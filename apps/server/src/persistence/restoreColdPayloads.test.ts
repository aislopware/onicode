// oxlint-disable effecttsgo/node-builtin-import -- builds the compressed chunks of older builds.
import * as NodeCrypto from "node:crypto";
import * as NodeZlib from "node:zlib";

import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@onicode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { BUILD_MIGRATION_HEAD, runMigrations } from "./Migrations.ts";

const storeChunk = Effect.fn(function* (
  threadId: string,
  payloads: ReadonlyArray<string>,
  corrupt = false,
) {
  const sql = yield* SqlClient.SqlClient;
  const raw = Buffer.from(JSON.stringify(payloads));
  const sha256 = NodeCrypto.createHash("sha256")
    .update(corrupt ? "other" : raw)
    .digest();
  const [row] = yield* sql<{ readonly chunk_id: number }>`
    INSERT INTO orchestration_v2_cold_payloads (thread_id, codec, raw_bytes, sha256, data)
    VALUES (${threadId}, 'zstd', ${raw.byteLength}, ${sha256}, ${NodeZlib.zstdCompressSync(raw)})
    RETURNING chunk_id
  `;
  return row!.chunk_id;
});

const stub = (chunkId: number, index: number, payload: string, rest = {}) =>
  JSON.stringify({ $cold: [chunkId, index, Buffer.byteLength(payload)], ...rest });

const insertItem = Effect.fn(function* (id: string, threadId: string, payload: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_projection_turn_items (
      turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json
    ) VALUES (${id}, ${threadId}, 1, 'command_execution', 'completed', '2026-01-01', ${payload})
  `;
});

const itemPayload = Effect.fn(function* (id: string) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ readonly payload_json: string }>`
    SELECT payload_json FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ${id}
  `;
  return row?.payload_json;
});

const coldTable = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql`
    SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'orchestration_v2_cold_payloads'
  `;
});

it.effect("writes compressed thread history back and drops the chunk table", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 182 });
    const first = JSON.stringify({ type: "command_execution", output: "xin chào ".repeat(500) });
    const second = JSON.stringify({ type: "command_execution", output: "two" });
    const node = JSON.stringify({ id: "node", kind: "root_turn" });
    const hot = JSON.stringify({ type: "command_execution", output: '{"$cold":[1,0,3]}' });
    const items = yield* storeChunk("thread", [first, second]);
    const nodes = yield* storeChunk("thread", [node]);
    yield* storeChunk("deleted-thread", [node]);
    yield* insertItem("first", "thread", stub(items, 0, first, { type: "command_execution" }));
    yield* insertItem("second", "thread", stub(items, 1, second));
    yield* insertItem("hot", "thread", hot);
    yield* sql`
      INSERT INTO orchestration_v2_projection_nodes (
        node_id, thread_id, root_node_id, kind, status, payload_json
      ) VALUES ('node', 'thread', 'node', 'root_turn', 'completed', ${stub(nodes, 0, node)})
    `;

    yield* runMigrations();

    assert.strictEqual(yield* itemPayload("first"), first);
    assert.strictEqual(yield* itemPayload("second"), second);
    assert.strictEqual(yield* itemPayload("hot"), hot);
    const [row] = yield* sql<{ readonly payload_json: string }>`
      SELECT payload_json FROM orchestration_v2_projection_nodes WHERE node_id = 'node'
    `;
    assert.strictEqual(row?.payload_json, node);
    assert.deepStrictEqual(yield* coldTable, []);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("keeps a chunk it cannot read and still upgrades", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 182 });
    const payload = JSON.stringify({ type: "command_execution", output: "one" });
    const broken = yield* storeChunk("thread", [payload], true);
    const good = yield* storeChunk("thread", [payload]);
    const brokenStub = stub(broken, 0, payload);
    yield* insertItem("broken", "thread", brokenStub);
    yield* insertItem("good", "thread", stub(good, 0, payload));

    const executed = yield* runMigrations();

    assert.strictEqual(executed.at(-1)?.[0], BUILD_MIGRATION_HEAD);
    assert.strictEqual(yield* itemPayload("broken"), brokenStub);
    assert.strictEqual(yield* itemPayload("good"), payload);
    const chunks = yield* sql<{ readonly chunk_id: number }>`
      SELECT chunk_id FROM orchestration_v2_cold_payloads
    `;
    assert.deepStrictEqual(chunks, [{ chunk_id: broken }]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
