// oxlint-disable effecttsgo/node-builtin-import -- zstd and sha256 of the stored chunks.
import * as NodeCrypto from "node:crypto";
import * as NodeZlib from "node:zlib";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

// Builds up to 0.43 moved payloads of idle threads into compressed chunks and left a
// `{"$cold":[chunkId,index,bytes],…}` stub in each row. This writes the payloads back.
const TABLES = [
  { table: "orchestration_v2_projection_turn_items", key: "turn_item_id" },
  { table: "orchestration_v2_projection_nodes", key: "node_id" },
] as const;

const STUB = /^\{"\$cold":\[(\d+),(\d+),(\d+)\]/;

interface ChunkRow {
  readonly codec: string;
  readonly sha256: Uint8Array;
  readonly data: Uint8Array;
}

class ColdChunkError extends Schema.TaggedError<ColdChunkError>()("ColdChunkError", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

const decodePayloads = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

const readChunk = Effect.fnUntraced(function* (chunk: ChunkRow) {
  if (chunk.codec !== "zstd") {
    return yield* new ColdChunkError({ reason: `Unknown codec ${chunk.codec}` });
  }
  const raw = yield* Effect.try({
    try: () => NodeZlib.zstdDecompressSync(chunk.data),
    catch: (cause) => new ColdChunkError({ reason: String(cause) }),
  });
  if (!NodeCrypto.createHash("sha256").update(raw).digest().equals(chunk.sha256)) {
    return yield* new ColdChunkError({ reason: "Checksum mismatch" });
  }
  return yield* decodePayloads(raw.toString("utf8"));
});

/**
 * Restores one chunk per transaction, so a stop part way resumes with the chunks still stored.
 * A chunk that cannot be read is logged and kept; it never blocks startup.
 */
export const restoreColdPayloads = Effect.fn("restoreColdPayloads")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* sql<{ readonly thread_id: string }>`
    SELECT DISTINCT thread_id FROM orchestration_v2_cold_payloads ORDER BY thread_id
  `;
  let restored = 0;
  let failed = 0;
  for (const { thread_id: threadId } of threads) {
    const stubs = new Map<
      number,
      Array<{ target: (typeof TABLES)[number]; id: string; index: number; bytes: number }>
    >();
    for (const target of TABLES) {
      const rows = yield* sql<{ readonly id: string; readonly stub: string }>`
        SELECT ${sql(target.key)} AS id, substr(payload_json, 1, 80) AS stub
        FROM ${sql(target.table)}
        WHERE thread_id = ${threadId} AND substr(payload_json, 1, 10) = '{"$cold":['
      `;
      for (const { id, stub } of rows) {
        const match = STUB.exec(stub);
        if (match === null) continue;
        const chunkId = Number(match[1]);
        const entry = { target, id, index: Number(match[2]), bytes: Number(match[3]) };
        const entries = stubs.get(chunkId);
        if (entries === undefined) stubs.set(chunkId, [entry]);
        else entries.push(entry);
      }
    }
    const chunks = yield* sql<{ readonly chunk_id: number }>`
      SELECT chunk_id FROM orchestration_v2_cold_payloads
      WHERE thread_id = ${threadId} ORDER BY chunk_id
    `;
    for (const { chunk_id: chunkId } of chunks) {
      const entries = stubs.get(chunkId) ?? [];
      const outcome = yield* Effect.gen(function* () {
        if (entries.length > 0) {
          const [chunk] = yield* sql<ChunkRow>`
            SELECT codec, sha256, data FROM orchestration_v2_cold_payloads
            WHERE chunk_id = ${chunkId}
          `;
          if (chunk === undefined) return 0;
          const payloads = yield* readChunk(chunk);
          for (const { target, id, index, bytes } of entries) {
            const payload = payloads[index];
            if (payload === undefined || Buffer.byteLength(payload) !== bytes) {
              return yield* new ColdChunkError({
                reason: `Payload ${index} of the chunk does not match`,
              });
            }
            yield* sql`
              UPDATE ${sql(target.table)} SET payload_json = ${payload}
              WHERE ${sql(target.key)} = ${id}
            `;
          }
        }
        yield* sql`DELETE FROM orchestration_v2_cold_payloads WHERE chunk_id = ${chunkId}`;
        return entries.length;
      }).pipe(sql.withTransaction, Effect.result);
      if (outcome._tag === "Success") {
        restored += outcome.success;
        continue;
      }
      // A SQL failure (disk full, busy) must stop the upgrade; the next start resumes it.
      if (SqlError.isSqlError(outcome.failure)) return yield* outcome.failure;
      failed += 1;
      yield* Effect.logWarning("Could not restore a compressed history chunk").pipe(
        Effect.annotateLogs({ chunkId, threadId, cause: String(outcome.failure) }),
      );
    }
  }
  if (restored > 0 || failed > 0) {
    yield* Effect.log("Restored compressed thread history").pipe(
      Effect.annotateLogs({ rows: restored, failedChunks: failed }),
    );
  }
});
