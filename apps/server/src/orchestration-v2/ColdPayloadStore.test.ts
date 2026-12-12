import { assert, describe, it } from "@effect/vitest";
import { MCP_APP_OUTPUT_KEY } from "@onicode/shared/mcpApp";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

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
      turnItemPayloadHasAttachmentReference('{"output":{"htmlRender":{"attachmentId":"a"}}}'),
    );
    assert.isTrue(turnItemPayloadHasAttachmentReference(`{"output":{"${MCP_APP_OUTPUT_KEY}":{}}}`));
    assert.isTrue(turnItemPayloadHasAttachmentReference('{"toolName":"preview_recording_stop"}'));
    assert.isTrue(turnItemPayloadHasAttachmentReference('{"toolName":"run_code","output":"hi"}'));
    assert.isTrue(turnItemPayloadHasAttachmentReference('{"output":{"attachmentId":"att-1"}}'));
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
});
