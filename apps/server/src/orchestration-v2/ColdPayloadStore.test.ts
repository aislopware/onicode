import { assert, describe, it } from "@effect/vitest";
import { MCP_APP_OUTPUT_KEY } from "@onicode/shared/mcpApp";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  buildNodeColdStub,
  buildTurnItemColdStub,
  COLD_PAYLOAD_CODEC,
  COLD_PAYLOAD_MAX_CHUNK_RAW_BYTES,
  ColdPayloadError,
  ColdPayloadMetricsRef,
  coldStubOriginalBytes,
  compactColdPayloads,
  decodeColdChunk,
  encodeColdChunk,
  hydrateColdPayload,
  hydrateColdPayloads,
  hydrateColdPayloadsPerRow,
  hydrateColdPayloadStrings,
  isColdStubJson,
  jsonOutputTextBytes,
  parseColdStub,
  sweepOrphanColdChunks,
  turnItemPayloadHasAttachmentReference,
  type ColdBatchOutcome,
} from "./ColdPayloadStore.ts";

describe("ColdPayloadStore", () => {
  it("round-trips zstd chunks and rejects sha256 or codec corruption", () => {
    const payloads = [
      JSON.stringify({ id: "item:1", type: "command_execution", output: "line\n".repeat(400) }),
      JSON.stringify({
        id: "item:2",
        type: "reasoning",
        text: "Thinking with UTF-8 🚀🔥".repeat(80),
      }),
    ];
    const encoded = encodeColdChunk(payloads);
    assert.isBelow(encoded.data.byteLength, encoded.rawBytes);
    assert.strictEqual(encoded.sha256.byteLength, 32);

    const decoded = decodeColdChunk({
      chunk_id: 1,
      codec: COLD_PAYLOAD_CODEC,
      sha256: encoded.sha256,
      data: encoded.data,
    });
    assert.deepStrictEqual(decoded, payloads);

    // Corrupted sha256 fails verification.
    const badSha = new Uint8Array(encoded.sha256);
    badSha[0] = badSha[0]! ^ 0xff;
    assert.throws(
      () =>
        decodeColdChunk({
          chunk_id: 1,
          codec: COLD_PAYLOAD_CODEC,
          sha256: badSha,
          data: encoded.data,
        }),
      ColdPayloadError,
    );

    // Corrupted zstd payload fails decompression.
    const badData = new Uint8Array(encoded.data);
    badData[badData.byteLength - 1] = badData[badData.byteLength - 1]! ^ 0xff;
    assert.throws(
      () =>
        decodeColdChunk({
          chunk_id: 1,
          codec: COLD_PAYLOAD_CODEC,
          sha256: encoded.sha256,
          data: badData,
        }),
      ColdPayloadError,
    );

    // Unsupported codec is rejected.
    assert.throws(
      () =>
        decodeColdChunk({
          chunk_id: 1,
          codec: "gzip",
          sha256: encoded.sha256,
          data: encoded.data,
        }),
      ColdPayloadError,
    );
  });

  it("builds tiny stubs with required metadata and never misclassifies hot payloads", () => {
    const commandRaw = JSON.stringify({
      id: "item:cmd",
      type: "command_execution",
      startedAt: "2026-10-01T00:00:00.000Z",
      input: "vp test run foo",
      output: "ok\n".repeat(500),
    });
    const commandStub = buildTurnItemColdStub(
      { chunkId: 42, index: 3, originalBytes: Buffer.byteLength(commandRaw, "utf8") },
      commandRaw,
    );
    assert.isDefined(commandStub);
    assert.isTrue(isColdStubJson(commandStub!));
    assert.deepStrictEqual(parseColdStub(commandStub!), {
      chunkId: 42,
      index: 3,
      originalBytes: Buffer.byteLength(commandRaw, "utf8"),
    });
    assert.strictEqual(coldStubOriginalBytes(commandStub!), Buffer.byteLength(commandRaw, "utf8"));
    assert.deepStrictEqual(JSON.parse(commandStub!), {
      $cold: [42, 3, Buffer.byteLength(commandRaw, "utf8")],
      type: "command_execution",
      startedAt: "2026-10-01T00:00:00.000Z",
      input: "vp test run foo",
    });

    // Dynamic tool keeps toolName & startedAt but drops input/output.
    const toolRaw = JSON.stringify({
      id: "item:tool",
      type: "dynamic_tool",
      toolName: "Read",
      startedAt: "2026-10-01T00:00:00.000Z",
      input: { path: "/huge/path" },
      output: { content: "z".repeat(2048) },
    });
    const toolStub = buildTurnItemColdStub({ chunkId: 7, index: 0, originalBytes: 2200 }, toolRaw);
    assert.deepStrictEqual(JSON.parse(toolStub!), {
      $cold: [7, 0, 2200],
      type: "dynamic_tool",
      toolName: "Read",
      startedAt: "2026-10-01T00:00:00.000Z",
    });

    // Node stub holds only $cold.
    const nodeStub = buildNodeColdStub({ chunkId: 9, index: 1, originalBytes: 980 });
    assert.strictEqual(nodeStub, '{"$cold":[9,1,980]}');
    assert.deepStrictEqual(parseColdStub(nodeStub), { chunkId: 9, index: 1, originalBytes: 980 });

    // Hot payload mentioning "$cold" inside source code text is NOT a cold stub.
    const hotMention = JSON.stringify({
      id: "item:diff",
      type: "dynamic_tool",
      toolName: "Read",
      output: `const stub = '{"$cold":[1,0,999]}'; // ${"a".repeat(3000)}`,
    });
    assert.isFalse(isColdStubJson(hotMention));
    assert.isUndefined(parseColdStub(hotMention));

    // Attachment reference detector mirrors runAttachmentIds + message attachments.
    assert.isTrue(
      turnItemPayloadHasAttachmentReference(
        '{"type":"dynamic_tool","output":{"htmlRender":{"attachmentId":"a"}}}',
      ),
    );
    assert.isTrue(
      turnItemPayloadHasAttachmentReference(
        `{"type":"dynamic_tool","output":{"${MCP_APP_OUTPUT_KEY}":{}}}`,
      ),
    );
    assert.isTrue(
      turnItemPayloadHasAttachmentReference(
        '{"type":"dynamic_tool","toolName":"preview_recording_stop"}',
      ),
    );
    // Plain run_code items compact because cold stubs preserve toolName for runAttachmentIds hydration.
    assert.isFalse(
      turnItemPayloadHasAttachmentReference(
        '{"type":"dynamic_tool","toolName":"run_code","output":"hi"}',
      ),
    );
    // Non-attachment item types compact even when their text mentions htmlRender, run_code, or attachmentId.
    assert.isFalse(
      turnItemPayloadHasAttachmentReference(
        '{"type":"command_execution","output":"rg htmlRender run_code \\"attachmentId\\" attachmentsByQuestionId"}',
      ),
    );
    assert.isFalse(
      turnItemPayloadHasAttachmentReference(
        '{"type":"reasoning","text":"checking htmlRender and oniMcpApp handling"}',
      ),
    );
    assert.isTrue(
      turnItemPayloadHasAttachmentReference(
        '{"type":"dynamic_tool","output":{"attachmentId":"att-1"}}',
      ),
    );
    assert.isTrue(
      turnItemPayloadHasAttachmentReference(
        '{"type":"user_input_request","questionAnswer":{"attachmentsByQuestionId":{"q1":[{"id":"a1"}]}}}',
      ),
    );
    assert.isTrue(
      turnItemPayloadHasAttachmentReference(
        '{"type":"user_message","attachments":[{"id":"att-1"}]}',
      ),
    );
    assert.isFalse(
      turnItemPayloadHasAttachmentReference(
        '{"type":"user_message","attachments":[],"text":"plain message"}',
      ),
    );

    // Output text byte floor matches nested text leaves.
    const nestedTool = JSON.stringify({
      output: { a: "hello", b: ["world", { c: "🚀" }], n: 123 },
    });
    assert.strictEqual(
      jsonOutputTextBytes(nestedTool),
      Buffer.byteLength("hello", "utf8") +
        Buffer.byteLength("world", "utf8") +
        Buffer.byteLength("🚀", "utf8"),
    );
  });

  it.effect("packs <=256 KiB chunks, rolls back on corruption, and hydrates in a batch", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = DateTime.makeUnsafe("2026-10-20T00:00:00.000Z");
      const oldIso = "2026-10-01T00:00:00.000Z";
      const threadId = "thread:cold-store-unit";

      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, payload_json
        )
        VALUES (
          ${threadId}, 'proj:1', 'Old thread', 'codex', 'full-access', 'default',
          ${oldIso}, ${oldIso}, '{}'
        )
      `;

      // Insert 3 large payloads (~110 KiB each) so packing must split across >1 chunk (<=256 KiB raw each).
      const originals = new Map<string, string>();
      for (let i = 0; i < 3; i++) {
        const id = `item:big:${i}`;
        const payload = JSON.stringify({
          id,
          threadId,
          type: "command_execution",
          startedAt: oldIso,
          input: `cmd-${i}`,
          output: `chunk-${i}-` + "abcdef0123456789".repeat(7000),
        });
        originals.set(id, payload);
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json, inline_work_output
          )
          VALUES (${id}, ${threadId}, ${i + 1}, 'command_execution', 'completed', ${oldIso}, ${payload}, 0)
        `;
      }

      // First test corruption rollback via an AFTER INSERT trigger that corrupts chunk bytes.
      yield* sql`
        CREATE TRIGGER corrupt_cold_chunk_test
        AFTER INSERT ON orchestration_v2_cold_payloads
        BEGIN
          UPDATE orchestration_v2_cold_payloads
          SET data = zeroblob(length(new.data))
          WHERE chunk_id = new.chunk_id;
        END
      `;

      const recordedBatches: Array<ColdBatchOutcome> = [];
      const recordedCompactedBytes: Array<number> = [];
      const recordedHydrateMs: Array<number> = [];
      const provideMetrics = Effect.provideService(ColdPayloadMetricsRef, {
        onColdBatch: (outcome) => recordedBatches.push(outcome),
        onColdBytesCompacted: (bytes) => recordedCompactedBytes.push(bytes),
        onColdHydrateMs: (ms) => recordedHydrateMs.push(ms),
      });

      const failedResult = yield* compactColdPayloads(sql, {
        coldPayloadsAfterDays: 7,
        now,
      }).pipe(provideMetrics);
      assert.strictEqual(failedResult.compactedTurnItems, 0);
      assert.strictEqual(failedResult.chunksWritten, 0);
      assert.strictEqual(failedResult.verifyFailedCount, 1);
      assert.deepStrictEqual(recordedBatches, ["verify_failed"]);
      assert.strictEqual(
        (yield* sql<{
          count: number;
        }>`SELECT COUNT(*) AS count FROM orchestration_v2_cold_payloads`)[0]?.count,
        0,
      );
      // Original payloads remained untouched after rollback.
      const untouchedRows = yield* sql<{ turn_item_id: string; payload_json: string }>`
        SELECT turn_item_id, payload_json FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${threadId} ORDER BY ordinal ASC
      `;
      for (const row of untouchedRows) {
        assert.strictEqual(row.payload_json, originals.get(row.turn_item_id));
      }

      // Drop corruption trigger and run compaction cleanly.
      yield* sql`DROP TRIGGER corrupt_cold_chunk_test`;
      recordedBatches.length = 0;

      const compacted = yield* compactColdPayloads(sql, {
        coldPayloadsAfterDays: 7,
        now,
      }).pipe(provideMetrics);
      assert.strictEqual(compacted.compactedTurnItems, 3);
      assert.strictEqual(compacted.verifyFailedCount, 0);
      assert.isAtLeast(compacted.chunksWritten, 2);
      assert.isAbove(compacted.rawBytesCompacted, 300_000);
      assert.isBelow(compacted.compressedBytesWritten, compacted.rawBytesCompacted / 10);
      assert.isAbove(
        recordedCompactedBytes.reduce((a, b) => a + b, 0),
        300_000,
      );
      assert.isTrue(recordedBatches.every((outcome) => outcome === "ok"));

      const chunks = yield* sql<{ chunk_id: number; raw_bytes: number }>`
        SELECT chunk_id, raw_bytes FROM orchestration_v2_cold_payloads ORDER BY chunk_id ASC
      `;
      assert.strictEqual(chunks.length, compacted.chunksWritten);
      for (const chunk of chunks) {
        assert.isAtMost(chunk.raw_bytes, COLD_PAYLOAD_MAX_CHUNK_RAW_BYTES);
      }

      // Hydrate all rows and verify exact byte-for-byte equality.
      const storedRows = yield* sql<{ turn_item_id: string; payload_json: string }>`
        SELECT turn_item_id, payload_json FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${threadId} ORDER BY ordinal ASC
      `;
      for (const row of storedRows) {
        assert.isTrue(isColdStubJson(row.payload_json));
      }
      const hydratedRows = yield* hydrateColdPayloads(sql, storedRows).pipe(provideMetrics);
      for (const row of hydratedRows) {
        assert.strictEqual(row.payload_json, originals.get(row.turn_item_id));
      }
      assert.isAtLeast(recordedHydrateMs.length, 1);

      // Single-row hydrate works too.
      assert.strictEqual(
        yield* hydrateColdPayload(sql, storedRows[0]!.payload_json),
        originals.get(storedRows[0]!.turn_item_id),
      );

      // Corrupt one chunk and confirm hydrateColdPayloadsPerRow isolates the failure.
      const firstChunkId = chunks[0]!.chunk_id;
      yield* sql`
        UPDATE orchestration_v2_cold_payloads SET data = zeroblob(16)
        WHERE chunk_id = ${firstChunkId}
      `;
      const perRow = yield* hydrateColdPayloadsPerRow(
        sql,
        storedRows.map((r) => r.payload_json),
      );
      assert.isFalse(perRow[0]!.ok);
      assert.isTrue(perRow[2]!.ok);
      if (perRow[2]!.ok) {
        assert.strictEqual(perRow[2]!.payload, originals.get(storedRows[2]!.turn_item_id));
      }
      const singleFail = yield* Effect.exit(hydrateColdPayload(sql, storedRows[0]!.payload_json));
      assert.isTrue(Exit.isFailure(singleFail));

      // Thaw all rows referencing chunk 0 and verify orphan sweep removes ONLY chunk 0.
      for (const row of storedRows) {
        if (parseColdStub(row.payload_json)?.chunkId === firstChunkId) {
          yield* sql`
            UPDATE orchestration_v2_projection_turn_items
            SET payload_json = ${originals.get(row.turn_item_id)!}
            WHERE turn_item_id = ${row.turn_item_id}
          `;
        }
      }
      const swept = yield* sweepOrphanColdChunks(sql);
      assert.strictEqual(swept.deletedChunkCount, 1);
      const remainingChunks = yield* sql<{ chunk_id: number }>`
        SELECT chunk_id FROM orchestration_v2_cold_payloads
      `;
      assert.isFalse(remainingChunks.some((c) => c.chunk_id === firstChunkId));
      assert.isAbove(remainingChunks.length, 0);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "handles malformed JSON turn_items safely, compacts valid rows in the same and other threads, and skips excluded-only threads in the outer scan",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const now = DateTime.makeUnsafe("2026-10-20T00:00:00.000Z");
        const oldIso = "2026-10-01T00:00:00.000Z";
        const threadSame = "thread:cold-malformed:1-same";
        const threadOther = "thread:cold-malformed:2-other";
        const threadExcludedOnly = "thread:cold-malformed:3-excluded-only";

        for (const tid of [threadSame, threadOther, threadExcludedOnly]) {
          yield* sql`
            INSERT INTO orchestration_v2_projection_threads (
              thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
              created_at, updated_at, payload_json
            )
            VALUES (
              ${tid}, 'proj:malformed', 'Idle thread', 'codex', 'full-access', 'default',
              ${oldIso}, ${oldIso}, '{}'
            )
          `;
        }

        const brokenUserPayload = `{"type":"user_message","text":"${"u".repeat(600)}`;
        const brokenCmdPayload = `{"type":"command_execution","output":"${"c".repeat(600)}`;
        const validSamePayload = JSON.stringify({
          id: "item:valid:same",
          threadId: threadSame,
          type: "command_execution",
          startedAt: oldIso,
          input: "echo same",
          output: "valid-same-".repeat(80),
        });
        const validOtherPayload = JSON.stringify({
          id: "item:valid:other",
          threadId: threadOther,
          type: "command_execution",
          startedAt: oldIso,
          input: "echo other",
          output: "valid-other-".repeat(80),
        });

        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json, inline_work_output
          )
          VALUES
            ('item:broken:user', ${threadSame}, 1, 'user_message', 'completed', ${oldIso}, ${brokenUserPayload}, 0),
            ('item:broken:cmd', ${threadSame}, 2, 'command_execution', 'completed', ${oldIso}, ${brokenCmdPayload}, 0),
            ('item:valid:same', ${threadSame}, 3, 'command_execution', 'completed', ${oldIso}, ${validSamePayload}, 0),
            ('item:valid:other', ${threadOther}, 1, 'command_execution', 'completed', ${oldIso}, ${validOtherPayload}, 0),
            ('item:excl:recording', ${threadExcludedOnly}, 1, 'dynamic_tool', 'completed', ${oldIso}, ${JSON.stringify(
              {
                id: "item:excl:recording",
                type: "dynamic_tool",
                toolName: "preview_recording_stop",
                output: "r".repeat(700),
              },
            )}, 0),
            ('item:excl:attid', ${threadExcludedOnly}, 2, 'dynamic_tool', 'completed', ${oldIso}, ${JSON.stringify(
              {
                id: "item:excl:attid",
                type: "dynamic_tool",
                toolName: "Read",
                output: { attachmentId: "att-1", body: "a".repeat(700) },
              },
            )}, 0),
            ('item:excl:qatt', ${threadExcludedOnly}, 3, 'user_input_request', 'completed', ${oldIso}, ${JSON.stringify(
              {
                id: "item:excl:qatt",
                type: "user_input_request",
                questionAnswer: { attachmentsByQuestionId: { q1: [{ id: "a1" }] } },
                text: "q".repeat(700),
              },
            )}, 0),
            ('item:excl:useratt', ${threadExcludedOnly}, 4, 'user_message', 'completed', ${oldIso}, ${JSON.stringify(
              {
                id: "item:excl:useratt",
                type: "user_message",
                attachments: [{ id: "att-2" }],
                text: "m".repeat(700),
              },
            )}, 0),
            ('item:excl:broken', ${threadExcludedOnly}, 5, 'user_message', 'completed', ${oldIso}, ${brokenUserPayload}, 0)
        `;

        const result = yield* compactColdPayloads(sql, { coldPayloadsAfterDays: 7, now });
        assert.strictEqual(result.verifyFailedCount, 0);
        assert.strictEqual(result.compactedTurnItems, 2);
        assert.strictEqual(result.chunksWritten, 2);

        const rows = yield* sql<{ readonly turn_item_id: string; readonly payload_json: string }>`
          SELECT turn_item_id, payload_json FROM orchestration_v2_projection_turn_items
        `;
        const byId = new Map(rows.map((row) => [row.turn_item_id, row.payload_json]));
        assert.strictEqual(byId.get("item:broken:user"), brokenUserPayload);
        assert.strictEqual(byId.get("item:broken:cmd"), brokenCmdPayload);
        assert.isTrue(isColdStubJson(byId.get("item:valid:same")!));
        assert.isTrue(isColdStubJson(byId.get("item:valid:other")!));
        assert.isFalse(isColdStubJson(byId.get("item:excl:recording")!));
        assert.isFalse(isColdStubJson(byId.get("item:excl:attid")!));
        assert.isFalse(isColdStubJson(byId.get("item:excl:qatt")!));
        assert.isFalse(isColdStubJson(byId.get("item:excl:useratt")!));

        assert.strictEqual(
          yield* hydrateColdPayload(sql, byId.get("item:valid:same")!, { threadId: threadSame }),
          validSamePayload,
        );
        assert.strictEqual(
          yield* hydrateColdPayload(sql, byId.get("item:valid:other")!, { threadId: threadOther }),
          validOtherPayload,
        );

        // Second pass should not even enter inner per-thread row scans because outer EXISTS filters
        // out malformed, attachment-bearing, and already-compacted rows.
        let innerScanQueries = 0;
        const countInnerScans: Statement.Transformer = (statement) => {
          const text = statement.compile()[0];
          if (text.includes("SELECT rowid AS row_id")) {
            innerScanQueries++;
          }
          return Effect.succeed(statement);
        };
        const secondPass = yield* compactColdPayloads(sql, { coldPayloadsAfterDays: 7, now }).pipe(
          Effect.provideService(Statement.CurrentTransformer, countInnerScans),
        );
        assert.strictEqual(secondPass.compactedTurnItems, 0);
        assert.strictEqual(innerScanQueries, 0);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "separates turn_items and nodes chunks with accurate metrics, validates originalBytes/thread_id, preserves AUTOINCREMENT chunk IDs, and avoids write locks when sweeping zero orphans",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const now = DateTime.makeUnsafe("2026-10-20T00:00:00.000Z");
        const oldIso = "2026-10-01T00:00:00.000Z";
        const threadA = "thread:cold-sep:a";
        const threadB = "thread:cold-sep:b";

        for (const tid of [threadA, threadB]) {
          yield* sql`
            INSERT INTO orchestration_v2_projection_threads (
              thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
              created_at, updated_at, payload_json
            )
            VALUES (
              ${tid}, 'proj:sep', 'Sep thread', 'codex', 'full-access', 'default',
              ${oldIso}, ${oldIso}, '{}'
            )
          `;
        }

        const itemA1 = JSON.stringify({
          id: "item:sep:a1",
          threadId: threadA,
          type: "command_execution",
          startedAt: oldIso,
          input: "echo a1",
          output: "item-a1-".repeat(120),
        });
        const itemA2 = JSON.stringify({
          id: "item:sep:a2",
          threadId: threadA,
          type: "command_execution",
          startedAt: oldIso,
          input: "echo a2",
          output: "item-a2-".repeat(120),
        });
        const itemA2Mutated = JSON.stringify({
          id: "item:sep:a2",
          threadId: threadA,
          type: "command_execution",
          startedAt: oldIso,
          input: "echo a2",
          output: "item-a2-mutated-".repeat(120),
        });
        const nodeA1 = JSON.stringify({
          id: "node:sep:a1",
          threadId: threadA,
          kind: "root_turn",
          status: "completed",
          fingerprint: "n".repeat(700),
        });

        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json, inline_work_output
          )
          VALUES
            ('item:sep:a1', ${threadA}, 1, 'command_execution', 'completed', ${oldIso}, ${itemA1}, 0),
            ('item:sep:a2', ${threadA}, 2, 'command_execution', 'completed', ${oldIso}, ${itemA2}, 0)
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_nodes (
            node_id, thread_id, root_node_id, kind, status, payload_json
          )
          VALUES ('node:sep:a1', ${threadA}, 'node:sep:a1', 'root_turn', 'completed', ${nodeA1})
        `;

        const sentMetrics: Array<{
          readonly type: "count" | "distribution";
          readonly name: string;
          readonly value: number;
          readonly attributes: Record<string, string | boolean>;
        }> = [];
        const metricSink: FeatureMetrics.SentryMetricsApi = {
          count: (name, value, { attributes }) =>
            sentMetrics.push({ type: "count", name, value, attributes }),
          distribution: (name, value, { attributes }) =>
            sentMetrics.push({ type: "distribution", name, value, attributes }),
        };
        const recordedBatches: Array<ColdBatchOutcome> = [];

        // Mutate item:sep:a2 right before compactChunkBatch re-reads the turn_items batch so the
        // batch commits item:sep:a1 while skipping item:sep:a2 (skippedChangedCount = 1).
        let mutatedA2 = false;
        const mutateOneInBatch: Statement.Transformer = (statement) => {
          const text = statement.compile()[0];
          if (
            !mutatedA2 &&
            text.includes("SELECT turn_item_id, payload_json, inline_work_output")
          ) {
            mutatedA2 = true;
            return sql`
              UPDATE orchestration_v2_projection_turn_items
              SET payload_json = ${itemA2Mutated}
              WHERE turn_item_id = 'item:sep:a2'
            `.pipe(Effect.orDie, Effect.as(statement));
          }
          return Effect.succeed(statement);
        };

        const compacted = yield* compactColdPayloads(sql, { coldPayloadsAfterDays: 7, now }).pipe(
          Effect.provideService(Statement.CurrentTransformer, mutateOneInBatch),
          Effect.provideService(FeatureMetrics.FeatureMetricSink, metricSink),
          Effect.provideService(ColdPayloadMetricsRef, {
            onColdBatch: (outcome) => recordedBatches.push(outcome),
          }),
        );

        assert.isTrue(mutatedA2);
        assert.strictEqual(compacted.compactedTurnItems, 1);
        assert.strictEqual(compacted.compactedNodes, 1);
        assert.strictEqual(compacted.skippedChangedCount, 1);
        // turn_items and nodes MUST land in separate chunks even though both fit in 256 KiB.
        assert.strictEqual(compacted.chunksWritten, 2);

        // Batch outcomes must NOT double-count "changed" when the batch committed remaining rows.
        assert.deepStrictEqual(recordedBatches, ["ok", "ok"]);
        const batchCounts = sentMetrics.filter((m) => m.name === "storage.cold_batches");
        assert.deepStrictEqual(
          batchCounts.map((m) => m.attributes.outcome),
          ["committed", "committed"],
        );

        // storage.cold_bytes reports turn_items and nodes separately.
        const byteSamples = sentMetrics.filter((m) => m.name === "storage.cold_bytes");
        assert.isTrue(
          byteSamples.some(
            (m) => m.attributes.table === "turn_items" && m.attributes.stage === "raw",
          ),
        );
        assert.isTrue(
          byteSamples.some((m) => m.attributes.table === "nodes" && m.attributes.stage === "raw"),
        );

        const [itemStubRow] = yield* sql<{ readonly payload_json: string }>`
          SELECT payload_json FROM orchestration_v2_projection_turn_items WHERE turn_item_id = 'item:sep:a1'
        `;
        const [nodeStubRow] = yield* sql<{ readonly payload_json: string }>`
          SELECT payload_json FROM orchestration_v2_projection_nodes WHERE node_id = 'node:sep:a1'
        `;
        const itemPointer = parseColdStub(itemStubRow!.payload_json)!;
        const nodePointer = parseColdStub(nodeStubRow!.payload_json)!;
        assert.notStrictEqual(itemPointer.chunkId, nodePointer.chunkId);

        // Integrity checks: originalBytes mismatch and cross-thread chunk_id access both fail.
        const wrongBytesStub = buildNodeColdStub({
          chunkId: nodePointer.chunkId,
          index: nodePointer.index,
          originalBytes: nodePointer.originalBytes + 1,
        });
        const wrongBytesExit = yield* Effect.exit(
          hydrateColdPayload(sql, wrongBytesStub, { threadId: threadA }),
        );
        assert.isTrue(Exit.isFailure(wrongBytesExit));
        if (Exit.isFailure(wrongBytesExit)) {
          const err = Cause.findErrorOption(wrongBytesExit.cause);
          assert.strictEqual(err._tag, "Some");
          if (err._tag === "Some" && err.value._tag === "ColdPayloadError") {
            assert.include(err.value.reason, "byte length mismatch");
          }
        }

        const wrongThreadExit = yield* Effect.exit(
          hydrateColdPayloadStrings(sql, [itemStubRow!.payload_json], { threadId: threadB }),
        );
        assert.isTrue(Exit.isFailure(wrongThreadExit));

        const perRowChecked = yield* hydrateColdPayloadsPerRow(
          sql,
          [wrongBytesStub, itemStubRow!.payload_json, itemStubRow!.payload_json],
          { threadIds: [threadA, threadB, threadA] },
        );
        assert.isFalse(perRowChecked[0]!.ok);
        assert.isFalse(perRowChecked[1]!.ok);
        if (!perRowChecked[1]!.ok) {
          assert.include(perRowChecked[1]!.error.reason, "thread_id mismatch");
        }
        assert.isTrue(perRowChecked[2]!.ok);

        // Orphan sweep with zero orphans must NOT open a write transaction or execute DELETE.
        const writeStatements: Array<string> = [];
        let orphanScanCount = 0;
        const recordWrites: Statement.Transformer = (statement) => {
          const text = statement.compile()[0];
          if (text.includes("EXCEPT")) {
            orphanScanCount++;
          }
          if (text.trim().toUpperCase().startsWith("DELETE")) {
            writeStatements.push(text);
          }
          return Effect.succeed(statement);
        };
        const noOrphans = yield* sweepOrphanColdChunks(sql).pipe(
          Effect.provideService(Statement.CurrentTransformer, recordWrites),
        );
        assert.strictEqual(noOrphans.deletedChunkCount, 0);
        assert.strictEqual(orphanScanCount, 1);
        assert.deepStrictEqual(writeStatements, []);

        // Deleting the highest chunk via row delete+sweep must NOT allow AUTOINCREMENT chunk_id reuse.
        const maxChunkIdBeforeDelete = Math.max(itemPointer.chunkId, nodePointer.chunkId);
        yield* sql`
          DELETE FROM orchestration_v2_projection_nodes
          WHERE node_id = 'node:sep:a1'
        `;
        const sweptOne = yield* sweepOrphanColdChunks(sql);
        assert.strictEqual(sweptOne.deletedChunkCount, 1);

        const nodeB1 = JSON.stringify({
          id: "node:sep:b1",
          threadId: threadB,
          kind: "root_turn",
          status: "completed",
          fingerprint: "b".repeat(700),
        });
        yield* sql`
          INSERT INTO orchestration_v2_projection_nodes (
            node_id, thread_id, root_node_id, kind, status, payload_json
          )
          VALUES ('node:sep:b1', ${threadB}, 'node:sep:b1', 'root_turn', 'completed', ${nodeB1})
        `;
        const compactedB = yield* compactColdPayloads(sql, { coldPayloadsAfterDays: 7, now });
        assert.strictEqual(compactedB.compactedNodes, 1);
        const [nodeBStubRow] = yield* sql<{ readonly payload_json: string }>`
          SELECT payload_json FROM orchestration_v2_projection_nodes WHERE node_id = 'node:sep:b1'
        `;
        const nodeBPointer = parseColdStub(nodeBStubRow!.payload_json)!;
        assert.isAbove(nodeBPointer.chunkId, maxChunkIdBeforeDelete);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "uses UTF-8 octet_length rather than character length for CJK payloads in outer and inner scans",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const now = DateTime.makeUnsafe("2026-10-20T00:00:00.000Z");
        const oldIso = "2026-10-01T00:00:00.000Z";
        const threadTurnItem = "thread:cold-cjk:item";
        const threadNode = "thread:cold-cjk:node";

        for (const tid of [threadTurnItem, threadNode]) {
          yield* sql`
            INSERT INTO orchestration_v2_projection_threads (
              thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
              created_at, updated_at, payload_json
            )
            VALUES (
              ${tid}, 'proj:cjk', 'CJK thread', 'codex', 'full-access', 'default',
              ${oldIso}, ${oldIso}, '{}'
            )
          `;
        }

        // 200 CJK chars = 600 UTF-8 bytes (>= 512) while total JS/SQLite char length stays < 512.
        const cjkEligibleItem = JSON.stringify({
          id: "item:cjk:eligible",
          threadId: threadTurnItem,
          type: "command_execution",
          startedAt: oldIso,
          input: "echo cjk",
          output: "漢".repeat(200),
        });
        const cjkShortItem = JSON.stringify({
          id: "item:cjk:short",
          threadId: threadTurnItem,
          type: "command_execution",
          startedAt: oldIso,
          input: "echo short",
          output: "漢".repeat(80),
        });
        const cjkEligibleNode = JSON.stringify({
          id: "node:cjk:eligible",
          threadId: threadNode,
          kind: "root_turn",
          status: "completed",
          summary: "語".repeat(200),
        });
        const cjkShortNode = JSON.stringify({
          id: "node:cjk:short",
          threadId: threadNode,
          kind: "root_turn",
          status: "completed",
          summary: "語".repeat(80),
        });

        assert.isBelow(cjkEligibleItem.length, 512);
        assert.isAtLeast(Buffer.byteLength(cjkEligibleItem, "utf8"), 512);
        assert.isBelow(Buffer.byteLength(cjkShortItem, "utf8"), 512);
        assert.isBelow(cjkEligibleNode.length, 512);
        assert.isAtLeast(Buffer.byteLength(cjkEligibleNode, "utf8"), 512);
        assert.isBelow(Buffer.byteLength(cjkShortNode, "utf8"), 512);

        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json, inline_work_output
          )
          VALUES
            ('item:cjk:eligible', ${threadTurnItem}, 1, 'command_execution', 'completed', ${oldIso}, ${cjkEligibleItem}, 0),
            ('item:cjk:short', ${threadTurnItem}, 2, 'command_execution', 'completed', ${oldIso}, ${cjkShortItem}, 0)
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_nodes (
            node_id, thread_id, root_node_id, kind, status, payload_json
          )
          VALUES
            ('node:cjk:eligible', ${threadNode}, 'node:cjk:eligible', 'root_turn', 'completed', ${cjkEligibleNode}),
            ('node:cjk:short', ${threadNode}, 'node:cjk:short', 'root_turn', 'completed', ${cjkShortNode})
        `;

        const compacted = yield* compactColdPayloads(sql, { coldPayloadsAfterDays: 7, now });
        assert.strictEqual(compacted.compactedTurnItems, 1);
        assert.strictEqual(compacted.compactedNodes, 1);
        assert.strictEqual(compacted.chunksWritten, 2);

        const itemRows = yield* sql<{
          readonly turn_item_id: string;
          readonly payload_json: string;
        }>`
          SELECT turn_item_id, payload_json FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadTurnItem}
        `;
        const itemById = new Map(itemRows.map((row) => [row.turn_item_id, row.payload_json]));
        assert.isTrue(isColdStubJson(itemById.get("item:cjk:eligible")!));
        assert.strictEqual(
          coldStubOriginalBytes(itemById.get("item:cjk:eligible")!),
          Buffer.byteLength(cjkEligibleItem, "utf8"),
        );
        assert.strictEqual(
          yield* hydrateColdPayload(sql, itemById.get("item:cjk:eligible")!, {
            threadId: threadTurnItem,
          }),
          cjkEligibleItem,
        );
        assert.strictEqual(itemById.get("item:cjk:short"), cjkShortItem);

        const nodeRows = yield* sql<{ readonly node_id: string; readonly payload_json: string }>`
          SELECT node_id, payload_json FROM orchestration_v2_projection_nodes
          WHERE thread_id = ${threadNode}
        `;
        const nodeById = new Map(nodeRows.map((row) => [row.node_id, row.payload_json]));
        assert.isTrue(isColdStubJson(nodeById.get("node:cjk:eligible")!));
        assert.strictEqual(
          coldStubOriginalBytes(nodeById.get("node:cjk:eligible")!),
          Buffer.byteLength(cjkEligibleNode, "utf8"),
        );
        assert.strictEqual(
          yield* hydrateColdPayload(sql, nodeById.get("node:cjk:eligible")!, {
            threadId: threadNode,
          }),
          cjkEligibleNode,
        );
        assert.strictEqual(nodeById.get("node:cjk:short"), cjkShortNode);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "compacts plain run_code items (preserving toolName on the stub) and non-dynamic_tool items mentioning attachment keywords",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const now = DateTime.makeUnsafe("2026-10-20T00:00:00.000Z");
        const oldIso = "2026-10-01T00:00:00.000Z";
        const threadId = "thread:cold-runcode-and-cmd";

        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, payload_json
          )
          VALUES (
            ${threadId}, 'proj:runcode', 'Run code thread', 'antigravity', 'full-access', 'default',
            ${oldIso}, ${oldIso}, '{}'
          )
        `;

        const runCodePayload = JSON.stringify({
          id: "item:runcode:plain",
          threadId,
          type: "dynamic_tool",
          toolName: "mcp__onicode__run_code",
          startedAt: oldIso,
          output: { stdout: "script output ".repeat(80) },
        });
        const runCodeWithAttachmentPayload = JSON.stringify({
          id: "item:runcode:attach",
          threadId,
          type: "dynamic_tool",
          toolName: "mcp__onicode__run_code",
          startedAt: oldIso,
          output: { images: [{ attachmentId: "att-keep-hot" }], pad: "x".repeat(800) },
        });
        const cmdMentioningKeywords = JSON.stringify({
          id: "item:cmd:keywords",
          threadId,
          type: "command_execution",
          startedAt: oldIso,
          input: "rg htmlRender",
          output: `matched htmlRender, ${MCP_APP_OUTPUT_KEY}, "attachmentId", run_code: ${"z".repeat(800)}`,
        });

        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json, inline_work_output
          )
          VALUES
            ('item:runcode:plain', ${threadId}, 1, 'dynamic_tool', 'completed', ${oldIso}, ${runCodePayload}, 0),
            ('item:runcode:attach', ${threadId}, 2, 'dynamic_tool', 'completed', ${oldIso}, ${runCodeWithAttachmentPayload}, 0),
            ('item:cmd:keywords', ${threadId}, 3, 'command_execution', 'completed', ${oldIso}, ${cmdMentioningKeywords}, 0)
        `;

        const compacted = yield* compactColdPayloads(sql, { coldPayloadsAfterDays: 7, now });
        assert.strictEqual(compacted.compactedTurnItems, 2);
        assert.strictEqual(compacted.verifyFailedCount, 0);

        const rows = yield* sql<{ readonly turn_item_id: string; readonly payload_json: string }>`
          SELECT turn_item_id, payload_json FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId}
        `;
        const byId = new Map(rows.map((row) => [row.turn_item_id, row.payload_json]));
        const runCodeStub = byId.get("item:runcode:plain")!;
        assert.isTrue(isColdStubJson(runCodeStub));
        // Stub retains toolName so ProjectionStore.runAttachmentIds still matches '%run_code%' and hydrates on demand.
        assert.include(runCodeStub, '"toolName":"mcp__onicode__run_code"');
        assert.isFalse(isColdStubJson(byId.get("item:runcode:attach")!));
        assert.isTrue(isColdStubJson(byId.get("item:cmd:keywords")!));

        assert.strictEqual(
          yield* hydrateColdPayload(sql, runCodeStub, { threadId }),
          runCodePayload,
        );
        assert.strictEqual(
          yield* hydrateColdPayload(sql, byId.get("item:cmd:keywords")!, { threadId }),
          cmdMentioningKeywords,
        );
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});
