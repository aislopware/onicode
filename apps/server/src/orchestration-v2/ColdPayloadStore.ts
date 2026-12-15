// oxlint-disable effecttsgo/node-builtin-import -- zstd and sha256 for lossless cold payload chunks.
import * as NodeCrypto from "node:crypto";
import * as NodeZlib from "node:zlib";

import { MCP_APP_OUTPUT_KEY } from "@onicode/shared/mcpApp";
import * as NodeSqliteClient from "@onicode/shared/nodeSqliteClient";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as FeatureMetrics from "../observability/FeatureMetrics.ts";

export const COLD_PAYLOAD_CODEC = "zstd" as const;
/** Every cold stub emitted by this store starts with this exact prefix for O(1) SQL and JS checks. */
export const COLD_STUB_PREFIX = '{"$cold":[';
const COLD_PAYLOAD_MIN_BYTES = 512;
export const COLD_PAYLOAD_MAX_CHUNK_RAW_BYTES = 262_144; // 256 KiB
const DEFAULT_COLD_PAYLOADS_AFTER_DAYS = 7;

const CHUNK_SELECT_BATCH_SIZE = 200;
const THREAD_SCAN_PAGE_SIZE = 50;
const ROW_SCAN_PAGE_SIZE = 200;

export class ColdPayloadError extends Schema.TaggedError<ColdPayloadError>()("ColdPayloadError", {
  reason: Schema.String,
  chunkId: Schema.optional(Schema.Number),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.chunkId === undefined
      ? `Cold payload error: ${this.reason}`
      : `Cold payload error (chunk ${this.chunkId}): ${this.reason}`;
  }
}

const isColdPayloadError = Schema.is(ColdPayloadError);

class ColdPayloadVerificationError extends Schema.TaggedError<ColdPayloadVerificationError>()(
  "ColdPayloadVerificationError",
  {
    reason: Schema.String,
    chunkId: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export type ColdBatchOutcome = "ok" | "changed" | "verify_failed";

export interface ColdPayloadMetrics {
  /** Called with total original payload bytes moved to cold storage in a committed chunk. */
  readonly onColdBytesCompacted?: ((bytes: number) => void) | undefined;
  /** Called once per compaction batch with its outcome. */
  readonly onColdBatch?: ((outcome: ColdBatchOutcome) => void) | undefined;
  /** Called with wall-clock hydration duration in milliseconds when >=1 cold row was hydrated. */
  readonly onColdHydrateMs?: ((durationMs: number) => void) | undefined;
}

/** Optional telemetry hook; defaults to no-ops so callers do not require extra layer wiring. */
export const ColdPayloadMetricsRef = Context.Reference<ColdPayloadMetrics>(
  "onicode/orchestration-v2/ColdPayloadStore/ColdPayloadMetrics",
  { defaultValue: () => ({}) },
);

export interface ColdStubPointer {
  readonly chunkId: number;
  readonly index: number;
  readonly originalBytes: number;
}

export interface EncodedColdChunk {
  readonly rawBytes: number;
  readonly sha256: Uint8Array;
  readonly data: Uint8Array;
}

export interface ColdChunkRow {
  readonly chunk_id: number;
  readonly thread_id?: string | undefined;
  readonly codec: string;
  readonly sha256: Uint8Array;
  readonly data: Uint8Array;
}

export interface HydrateColdPayloadOptions {
  /** When known, verify every loaded cold chunk belongs to this thread. */
  readonly threadId?: string | undefined;
  /** Per-row thread IDs aligned with the input payloads/rows array. */
  readonly threadIds?: ReadonlyArray<string | null | undefined> | undefined;
}

export interface CompactColdPayloadsOptions {
  /** Compact threads idle longer than this many days. `null` disables compaction. Default: 7. */
  readonly coldPayloadsAfterDays?: number | null | undefined;
  /** Cooperative yield hook invoked between pages and committed batches. */
  readonly betweenPages?: Effect.Effect<void> | undefined;
  /** Maximum uncompressed JSON-array bytes packed into one chunk (default 256 KiB). */
  readonly maxRawChunkBytes?: number | undefined;
  /** Minimum payload length eligible for compaction (default 512). */
  readonly minPayloadBytes?: number | undefined;
  /** Override current timestamp (defaults to `DateTime.now`). */
  readonly now?: DateTime.Utc | undefined;
}

export interface CompactColdPayloadsResult {
  readonly compactedTurnItems: number;
  readonly compactedNodes: number;
  readonly chunksWritten: number;
  readonly rawBytesCompacted: number;
  readonly compressedBytesWritten: number;
  readonly skippedChangedCount: number;
  readonly verifyFailedCount: number;
}

// Mirrors ProjectionStore.runAttachmentIds (dynamic_tool + user_input_request) and
// user/assistant attachment queries so a cold stub can never hide a stored attachment reference.
// Plain `run_code` dynamic_tool items stay eligible: buildTurnItemColdStub preserves `toolName`,
// so ProjectionStore.runAttachmentIds still matches `%run_code%` and hydrates them on demand.
const DYNAMIC_TOOL_ATTACHMENT_PATTERN = new RegExp(
  `htmlRender|${MCP_APP_OUTPUT_KEY}|preview_recording_stop|"attachmentId"`,
  "i",
);
const QUESTION_ATTACHMENT_PATTERN = /attachmentsByQuestionId/i;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toUint8Array(bytes: Uint8Array): Uint8Array {
  return bytes instanceof Buffer
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : bytes;
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let i = 0; i < left.byteLength; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

export function parseColdStub(raw: string): ColdStubPointer | undefined {
  // Fast O(1) reject for hot payloads (including large diffs/code outputs that mention "$cold").
  const hasPrefix = raw.startsWith(COLD_STUB_PREFIX);
  if (!hasPrefix && (raw.length > 2048 || !raw.includes('"$cold":'))) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isPlainRecord(parsed)) return undefined;
  const tuple = parsed.$cold;
  if (!Array.isArray(tuple) || tuple.length !== 3) return undefined;
  const [chunkId, index, originalBytes] = tuple;
  if (
    typeof chunkId !== "number" ||
    !Number.isSafeInteger(chunkId) ||
    chunkId <= 0 ||
    typeof index !== "number" ||
    !Number.isSafeInteger(index) ||
    index < 0 ||
    typeof originalBytes !== "number" ||
    !Number.isSafeInteger(originalBytes) ||
    originalBytes < 0
  ) {
    return undefined;
  }
  return { chunkId, index, originalBytes };
}

export function isColdStubJson(raw: string): boolean {
  return parseColdStub(raw) !== undefined;
}

export function coldStubOriginalBytes(raw: string): number | undefined {
  return parseColdStub(raw)?.originalBytes;
}

export function buildNodeColdStub(pointer: ColdStubPointer): string {
  return JSON.stringify({
    $cold: [pointer.chunkId, pointer.index, pointer.originalBytes],
  });
}

/**
 * Builds the compact JSON stub for `turn_items.payload_json`, preserving `type`, `toolName`,
 * `startedAt`, command `input`, and SQL-indexed scalar fields without inflating stub size.
 */
export function buildTurnItemColdStub(
  pointer: ColdStubPointer,
  originalPayloadJson: string,
): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(originalPayloadJson);
  } catch {
    return undefined;
  }
  if (!isPlainRecord(parsed)) return undefined;

  const stub: Record<string, unknown> = {
    $cold: [pointer.chunkId, pointer.index, pointer.originalBytes],
  };

  const itemType = typeof parsed.type === "string" ? parsed.type : undefined;
  if (itemType !== undefined) stub.type = itemType;
  if (typeof parsed.toolName === "string") stub.toolName = parsed.toolName;
  if (typeof parsed.startedAt === "string") stub.startedAt = parsed.startedAt;
  if (itemType === "command_execution" && typeof parsed.input === "string") {
    stub.input = parsed.input;
  }

  switch (itemType) {
    case "user_message":
      if (typeof parsed.messageId === "string") stub.messageId = parsed.messageId;
      if (typeof parsed.inputIntent === "string") stub.inputIntent = parsed.inputIntent;
      if (typeof parsed.createdBy === "string") stub.createdBy = parsed.createdBy;
      if (typeof parsed.scheduledTaskId === "string") stub.scheduledTaskId = parsed.scheduledTaskId;
      break;
    case "assistant_message":
      if (typeof parsed.messageId === "string") stub.messageId = parsed.messageId;
      if (typeof parsed.phase === "string") stub.phase = parsed.phase;
      if (typeof parsed.delivery === "string") stub.delivery = parsed.delivery;
      if (typeof parsed.streaming === "boolean") stub.streaming = parsed.streaming;
      break;
    case "subagent":
      if (typeof parsed.subagentId === "string") stub.subagentId = parsed.subagentId;
      break;
    case "approval_request":
      if (typeof parsed.requestId === "string") stub.requestId = parsed.requestId;
      break;
    case "user_input_request":
      if (typeof parsed.requestId === "string") stub.requestId = parsed.requestId;
      if (parsed.questionAnswer !== undefined && parsed.questionAnswer !== null) {
        stub.questionAnswer = {};
      }
      break;
    case "todo_list":
      if (typeof parsed.planId === "string") stub.planId = parsed.planId;
      break;
    case "error":
      if (isPlainRecord(parsed.failure)) {
        const failure: Record<string, unknown> = {};
        if (typeof parsed.failure.class === "string") failure.class = parsed.failure.class;
        if (typeof parsed.failure.resetAt === "string") failure.resetAt = parsed.failure.resetAt;
        if (typeof parsed.failure.limitKind === "string") {
          failure.limitKind = parsed.failure.limitKind;
        }
        if (Object.keys(failure).length > 0) stub.failure = failure;
      }
      break;
    case "compaction":
      if (parsed.instructionsRestated === true) stub.instructionsRestated = true;
      break;
    case "notification":
      if (isPlainRecord(parsed.source) && typeof parsed.source.kind === "string") {
        stub.source = { kind: parsed.source.kind };
      }
      break;
  }

  if (typeof parsed.historyOrigin === "string") {
    stub.historyOrigin = parsed.historyOrigin;
  }

  return JSON.stringify(stub);
}

/**
 * True if a turn item may hold an attachment reference read without hydration by `ProjectionStore`.
 * Scoped by item `type`; plain `run_code` items stay eligible since stubs preserve `toolName`.
 */
export function turnItemPayloadHasAttachmentReference(raw: string, itemType?: string): boolean {
  let parsed: Record<string, unknown> | undefined;
  let resolvedType = itemType;
  if (resolvedType === undefined) {
    let decoded: unknown;
    try {
      decoded = JSON.parse(raw);
    } catch {
      return true;
    }
    if (!isPlainRecord(decoded)) return true;
    parsed = decoded;
    resolvedType = typeof decoded.type === "string" ? decoded.type : undefined;
  }

  if (resolvedType === "dynamic_tool") {
    return DYNAMIC_TOOL_ATTACHMENT_PATTERN.test(raw);
  }
  if (resolvedType === "user_input_request") {
    return QUESTION_ATTACHMENT_PATTERN.test(raw);
  }
  if (resolvedType === "user_message" || resolvedType === "assistant_message") {
    if (!raw.includes('"attachments"')) return false;
    if (parsed === undefined) {
      let decoded: unknown;
      try {
        decoded = JSON.parse(raw);
      } catch {
        return true;
      }
      if (!isPlainRecord(decoded)) return true;
      parsed = decoded;
    }
    return Array.isArray(parsed.attachments) && parsed.attachments.length > 0;
  }
  if (resolvedType !== undefined) {
    return false;
  }
  if (DYNAMIC_TOOL_ATTACHMENT_PATTERN.test(raw) || QUESTION_ATTACHMENT_PATTERN.test(raw)) {
    return true;
  }
  return Array.isArray(parsed?.attachments) && parsed.attachments.length > 0;
}

/**
 * Computes the exact byte sum of all text leaves under `$.output` for a tool payload JSON string,
 * matching SQLite's `SELECT SUM(octet_length(leaf.value)) FROM json_tree(payload_json, '$.output') WHERE leaf.type = 'text'`.
 */
export function jsonOutputTextBytes(payloadJson: string): number {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadJson);
  } catch {
    return 0;
  }
  if (!isPlainRecord(parsed) || parsed.output === undefined) return 0;
  let total = 0;
  const stack: Array<unknown> = [parsed.output];
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current === "string") {
      total += Buffer.byteLength(current, "utf8");
    } else if (Array.isArray(current)) {
      for (let i = current.length - 1; i >= 0; i--) {
        stack.push(current[i]);
      }
    } else if (isPlainRecord(current)) {
      for (const value of Object.values(current)) {
        stack.push(value);
      }
    }
  }
  return total;
}

export function encodeColdChunk(payloads: ReadonlyArray<string>): EncodedColdChunk {
  const raw = Buffer.from(JSON.stringify(payloads), "utf8");
  const sha256 = toUint8Array(NodeCrypto.createHash("sha256").update(raw).digest());
  const data = toUint8Array(NodeZlib.zstdCompressSync(raw));
  return { rawBytes: raw.byteLength, sha256, data };
}

export function decodeColdChunk(chunk: ColdChunkRow): ReadonlyArray<string> {
  if (chunk.codec !== COLD_PAYLOAD_CODEC) {
    throw new ColdPayloadError({
      reason: `Unsupported cold payload codec: ${chunk.codec}`,
      chunkId: chunk.chunk_id,
    });
  }
  let raw: Buffer;
  try {
    raw = NodeZlib.zstdDecompressSync(chunk.data);
  } catch (cause) {
    throw new ColdPayloadError({
      reason: "Failed to zstd-decompress cold payload chunk",
      chunkId: chunk.chunk_id,
      cause,
    });
  }
  const actualSha = toUint8Array(NodeCrypto.createHash("sha256").update(raw).digest());
  const expectedSha = toUint8Array(chunk.sha256);
  if (!bytesEqual(actualSha, expectedSha)) {
    throw new ColdPayloadError({
      reason: "Cold payload chunk sha256 verification failed",
      chunkId: chunk.chunk_id,
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch (cause) {
    throw new ColdPayloadError({
      reason: "Cold payload chunk JSON parse failed",
      chunkId: chunk.chunk_id,
      cause,
    });
  }
  if (
    !Array.isArray(parsed) ||
    !parsed.every((entry): entry is string => typeof entry === "string")
  ) {
    throw new ColdPayloadError({
      reason: "Cold payload chunk did not decode to an array of payload strings",
      chunkId: chunk.chunk_id,
    });
  }
  return parsed;
}

function tryDecodeColdChunk(
  chunkId: number,
  chunk: ColdChunkRow,
):
  | { readonly ok: true; readonly entries: ReadonlyArray<string> }
  | { readonly ok: false; readonly error: ColdPayloadError } {
  try {
    return { ok: true, entries: decodeColdChunk(chunk) };
  } catch (cause) {
    return {
      ok: false,
      error: isColdPayloadError(cause)
        ? cause
        : new ColdPayloadError({
            reason: "Failed to decode cold payload chunk",
            chunkId,
            cause,
          }),
    };
  }
}

function jsonStringUtf8Bytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text), "utf8");
}

interface LoadedColdChunkRow extends ColdChunkRow {
  readonly thread_id: string;
}

const loadColdChunks = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  chunkIds: ReadonlyArray<number>,
  threadId?: string,
) {
  const chunksById = new Map<number, LoadedColdChunkRow>();
  for (const batch of Arr.chunksOf(chunkIds, CHUNK_SELECT_BATCH_SIZE)) {
    const rows =
      threadId === undefined
        ? yield* sql<LoadedColdChunkRow>`
            SELECT chunk_id, thread_id, codec, sha256, data
            FROM orchestration_v2_cold_payloads
            WHERE chunk_id IN ${sql.in(batch)}
          `
        : yield* sql<LoadedColdChunkRow>`
            SELECT chunk_id, thread_id, codec, sha256, data
            FROM orchestration_v2_cold_payloads
            WHERE chunk_id IN ${sql.in(batch)}
              AND thread_id = ${threadId}
          `;
    for (const row of rows) {
      chunksById.set(row.chunk_id, row);
    }
  }
  return chunksById;
});

function expectedThreadIdAt(
  options: HydrateColdPayloadOptions | undefined,
  index: number,
): string | undefined {
  if (options?.threadId !== undefined) return options.threadId;
  const perRow = options?.threadIds?.[index];
  return perRow ?? undefined;
}

/**
 * Hydrates an array of `payload_json` strings, batch-loading any referenced cold chunks in a single
 * query and decompressing/verifying each chunk once. Zero-hop synchronous fast path when all rows
 * are hot.
 */
export function hydrateColdPayloadStrings(
  sql: SqlClient.SqlClient,
  payloads: ReadonlyArray<string>,
  options?: HydrateColdPayloadOptions,
): Effect.Effect<ReadonlyArray<string>, ColdPayloadError | SqlError.SqlError> {
  if (payloads.length === 0) return Effect.succeed(payloads);

  let pointers: Array<ColdStubPointer | undefined> | undefined;
  const chunkIdSet = new Set<number>();

  for (let i = 0; i < payloads.length; i++) {
    const pointer = parseColdStub(payloads[i]!);
    if (pointer !== undefined) {
      if (pointers === undefined) {
        pointers = new Array<ColdStubPointer | undefined>(payloads.length);
      }
      pointers[i] = pointer;
      chunkIdSet.add(pointer.chunkId);
    }
  }

  if (pointers === undefined) return Effect.succeed(payloads);

  const resolvedPointers = pointers;
  return Effect.gen(function* () {
    const startedAtNs = yield* Clock.monotonicTimeNanos;
    const metrics = yield* ColdPayloadMetricsRef;
    const chunksById = yield* loadColdChunks(sql, [...chunkIdSet], options?.threadId);

    const decodedByChunkId = new Map<number, ReadonlyArray<string>>();
    for (const chunkId of chunkIdSet) {
      const chunk = chunksById.get(chunkId);
      if (chunk === undefined) {
        return yield* new ColdPayloadError({
          reason: "Referenced cold payload chunk is missing",
          chunkId,
        });
      }
      const entries = yield* Effect.try({
        try: () => decodeColdChunk(chunk),
        catch: (cause) =>
          isColdPayloadError(cause)
            ? cause
            : new ColdPayloadError({
                reason: "Failed to decode cold payload chunk",
                chunkId,
                cause,
              }),
      });
      decodedByChunkId.set(chunkId, entries);
    }

    const hydrated = new Array<string>(payloads.length);
    for (let i = 0; i < payloads.length; i++) {
      const pointer = resolvedPointers[i];
      if (pointer === undefined) {
        hydrated[i] = payloads[i]!;
        continue;
      }
      const chunk = chunksById.get(pointer.chunkId);
      const expectedThreadId = expectedThreadIdAt(options, i);
      if (
        chunk !== undefined &&
        expectedThreadId !== undefined &&
        chunk.thread_id !== expectedThreadId
      ) {
        return yield* new ColdPayloadError({
          reason: "Cold payload chunk thread_id mismatch",
          chunkId: pointer.chunkId,
        });
      }
      const entries = decodedByChunkId.get(pointer.chunkId);
      const entry = entries?.[pointer.index];
      if (entry === undefined) {
        return yield* new ColdPayloadError({
          reason: `Cold payload index ${pointer.index} out of bounds`,
          chunkId: pointer.chunkId,
        });
      }
      const actualBytes = Buffer.byteLength(entry, "utf8");
      if (actualBytes !== pointer.originalBytes) {
        return yield* new ColdPayloadError({
          reason: `Cold payload byte length mismatch (${actualBytes} !== ${pointer.originalBytes})`,
          chunkId: pointer.chunkId,
        });
      }
      hydrated[i] = entry;
    }

    const elapsedMs = Number((yield* Clock.monotonicTimeNanos) - startedAtNs) / 1_000_000;
    metrics.onColdHydrateMs?.(elapsedMs);
    const table = payloads.some(
      (raw) => raw.startsWith(COLD_STUB_PREFIX) && raw.includes('"type":'),
    )
      ? ("turn_items" as const)
      : ("nodes" as const);
    yield* FeatureMetrics.sample(FeatureMetrics.storageColdHydrateMs, elapsedMs, { table });
    return hydrated;
  });
}

/**
 * Hydrates `{ payload_json }` rows in-place order, returning the original array untouched with
 * zero extra fiber hops when no row holds a `$cold` stub.
 */
export function hydrateColdPayloads<Row extends { readonly payload_json: string }>(
  sql: SqlClient.SqlClient,
  rows: ReadonlyArray<Row>,
  options?: HydrateColdPayloadOptions,
): Effect.Effect<
  ReadonlyArray<Row & { readonly payload_json: string }>,
  ColdPayloadError | SqlError.SqlError
> {
  if (rows.length === 0 || !rows.some((row) => isColdStubJson(row.payload_json))) {
    return Effect.succeed(rows);
  }
  return Effect.gen(function* () {
    const rawPayloads = rows.map((row) => row.payload_json);
    const hydrated = yield* hydrateColdPayloadStrings(sql, rawPayloads, options);
    if (hydrated === rawPayloads) return rows;
    return rows.map((row, index) => {
      const nextPayload = hydrated[index]!;
      return nextPayload === row.payload_json ? row : { ...row, payload_json: nextPayload };
    });
  });
}

/** Hydrates a single `payload_json` string with a zero-hop synchronous fast path for hot rows. */
export function hydrateColdPayload(
  sql: SqlClient.SqlClient,
  payloadJson: string,
  options?: { readonly threadId?: string | undefined },
): Effect.Effect<string, ColdPayloadError | SqlError.SqlError> {
  if (!isColdStubJson(payloadJson)) return Effect.succeed(payloadJson);
  return hydrateColdPayloadStrings(sql, [payloadJson], options).pipe(
    Effect.map((hydrated) => hydrated[0]!),
  );
}

export type PerRowHydrationResult =
  | { readonly ok: true; readonly payload: string }
  | { readonly ok: false; readonly error: ColdPayloadError };

/**
 * Per-row hydration that isolates missing or corrupted chunks to the affected rows rather than
 * failing the whole batch (used by `ProjectionStore.getUnreadableThreadIds` and shell hydration).
 * Zero-hop synchronous fast path when all rows are hot.
 */
export function hydrateColdPayloadsPerRow(
  sql: SqlClient.SqlClient,
  payloads: ReadonlyArray<string>,
  options?: HydrateColdPayloadOptions,
): Effect.Effect<ReadonlyArray<PerRowHydrationResult>, SqlError.SqlError> {
  if (payloads.length === 0) return Effect.succeed([]);

  let pointers: Array<ColdStubPointer | undefined> | undefined;
  const chunkIdSet = new Set<number>();

  for (let i = 0; i < payloads.length; i++) {
    const pointer = parseColdStub(payloads[i]!);
    if (pointer !== undefined) {
      if (pointers === undefined) {
        pointers = new Array<ColdStubPointer | undefined>(payloads.length);
      }
      pointers[i] = pointer;
      chunkIdSet.add(pointer.chunkId);
    }
  }

  if (pointers === undefined) {
    return Effect.succeed(
      payloads.map((payload): PerRowHydrationResult => ({ ok: true, payload })),
    );
  }

  const resolvedPointers = pointers;
  return Effect.gen(function* () {
    const startedAtNs = yield* Clock.monotonicTimeNanos;
    const metrics = yield* ColdPayloadMetricsRef;
    const chunksById = yield* loadColdChunks(sql, [...chunkIdSet], options?.threadId);

    const decodedByChunkId = new Map<
      number,
      | { readonly ok: true; readonly entries: ReadonlyArray<string> }
      | { readonly ok: false; readonly error: ColdPayloadError }
    >();
    for (const chunkId of chunkIdSet) {
      const chunk = chunksById.get(chunkId);
      if (chunk === undefined) {
        decodedByChunkId.set(chunkId, {
          ok: false,
          error: new ColdPayloadError({
            reason: "Referenced cold payload chunk is missing",
            chunkId,
          }),
        });
        continue;
      }
      decodedByChunkId.set(chunkId, tryDecodeColdChunk(chunkId, chunk));
    }

    const results = new Array<PerRowHydrationResult>(payloads.length);
    for (let i = 0; i < payloads.length; i++) {
      const pointer = resolvedPointers[i];
      if (pointer === undefined) {
        results[i] = { ok: true, payload: payloads[i]! };
        continue;
      }
      const chunk = chunksById.get(pointer.chunkId);
      const expectedThreadId = expectedThreadIdAt(options, i);
      if (
        chunk !== undefined &&
        expectedThreadId !== undefined &&
        chunk.thread_id !== expectedThreadId
      ) {
        results[i] = {
          ok: false,
          error: new ColdPayloadError({
            reason: "Cold payload chunk thread_id mismatch",
            chunkId: pointer.chunkId,
          }),
        };
        continue;
      }
      const decoded = decodedByChunkId.get(pointer.chunkId);
      if (decoded === undefined || !decoded.ok) {
        results[i] = {
          ok: false,
          error:
            decoded?.error ??
            new ColdPayloadError({
              reason: "Referenced cold payload chunk is missing",
              chunkId: pointer.chunkId,
            }),
        };
        continue;
      }
      const entry = decoded.entries[pointer.index];
      if (entry === undefined) {
        results[i] = {
          ok: false,
          error: new ColdPayloadError({
            reason: `Cold payload index ${pointer.index} out of bounds`,
            chunkId: pointer.chunkId,
          }),
        };
        continue;
      }
      const actualBytes = Buffer.byteLength(entry, "utf8");
      if (actualBytes !== pointer.originalBytes) {
        results[i] = {
          ok: false,
          error: new ColdPayloadError({
            reason: `Cold payload byte length mismatch (${actualBytes} !== ${pointer.originalBytes})`,
            chunkId: pointer.chunkId,
          }),
        };
        continue;
      }
      results[i] = { ok: true, payload: entry };
    }

    const elapsedMs = Number((yield* Clock.monotonicTimeNanos) - startedAtNs) / 1_000_000;
    metrics.onColdHydrateMs?.(elapsedMs);
    const table = payloads.some(
      (raw) => raw.startsWith(COLD_STUB_PREFIX) && raw.includes('"type":'),
    )
      ? ("turn_items" as const)
      : ("nodes" as const);
    yield* FeatureMetrics.sample(FeatureMetrics.storageColdHydrateMs, elapsedMs, { table });
    return results;
  });
}

type CompactionCandidate = {
  readonly kind: "turn_item" | "node";
  readonly id: string;
  readonly payloadJson: string;
  readonly originalBytes: number;
};

const threadEligiblePredicate = (sql: SqlClient.SqlClient, cutoffIso: string) => sql`
  t.deleted_at IS NULL
  AND julianday(t.updated_at) < julianday(${cutoffIso})
  AND NOT EXISTS (
    SELECT 1 FROM orchestration_v2_projection_runs AS r
    WHERE r.thread_id = t.thread_id
      AND r.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
  )
  AND NOT EXISTS (
    SELECT 1 FROM orchestration_v2_projection_runtime_requests AS req
    WHERE req.thread_id = t.thread_id
      AND req.status IN ('pending', 'waiting')
  )
  AND NOT EXISTS (
    SELECT 1 FROM orchestration_v2_projection_turn_items AS active_item
    WHERE active_item.thread_id = t.thread_id
      AND (
        (active_item.type IN ('command_execution', 'dynamic_tool', 'subagent')
          AND active_item.status NOT IN ('idle', 'completed', 'interrupted', 'failed', 'cancelled'))
        OR (active_item.type IN ('secret_request', 'link_request', 'approval_request', 'user_input_request')
          AND active_item.status IN ('pending', 'running', 'waiting'))
      )
  )
  AND NOT EXISTS (
    SELECT 1 FROM orchestration_v2_projection_subagents AS sub
    WHERE sub.thread_id = t.thread_id
      AND sub.status IN ('pending', 'starting', 'running', 'waiting')
  )
  AND NOT EXISTS (
    SELECT 1 FROM orchestration_v2_projection_provider_threads AS pt
    WHERE pt.thread_id = t.thread_id
      AND CASE WHEN json_valid(pt.payload_json)
        THEN json_array_length(pt.payload_json, '$.pendingBackgroundTasks') > 0
        ELSE 0 END
  )
  AND NOT EXISTS (
    SELECT 1 FROM orchestration_v2_effect_outbox AS eff
    WHERE eff.thread_id = t.thread_id
      AND eff.status IN ('pending', 'running')
  )
`;

const compactChunkBatch = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  cutoffIso: string,
  candidates: ReadonlyArray<CompactionCandidate>,
) {
  const metrics = yield* ColdPayloadMetricsRef;

  const commitBatch = sql.withTransaction(
    Effect.gen(function* () {
      // 1. Re-verify thread eligibility under the write lock.
      const eligible = yield* sql<{ readonly ok: number }>`
        SELECT 1 AS ok
        FROM orchestration_v2_projection_threads AS t
        WHERE t.thread_id = ${threadId}
          AND ${threadEligiblePredicate(sql, cutoffIso)}
        LIMIT 1
      `;
      if (eligible.length === 0) {
        return {
          status: "thread_ineligible" as const,
          compactedTurnItems: 0,
          compactedNodes: 0,
          rawBytesCompacted: 0,
          compressedBytesWritten: 0,
          skippedChangedCount: candidates.length,
        };
      }

      // 2. Re-read candidate payloads inside the write transaction and verify byte equality.
      const turnItemIds = candidates.filter((c) => c.kind === "turn_item").map((c) => c.id);
      const nodeIds = candidates.filter((c) => c.kind === "node").map((c) => c.id);

      const currentTurnItems = new Map<
        string,
        {
          readonly type: string;
          readonly payload_json: string;
          readonly inline_work_output: number;
        }
      >();
      for (const idBatch of Arr.chunksOf(turnItemIds, CHUNK_SELECT_BATCH_SIZE)) {
        const rows = yield* sql<{
          readonly turn_item_id: string;
          readonly type: string;
          readonly payload_json: string;
          readonly inline_work_output: number;
        }>`
          SELECT turn_item_id, payload_json, inline_work_output, type
          FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND turn_item_id IN ${sql.in(idBatch)}
        `;
        for (const row of rows) currentTurnItems.set(row.turn_item_id, row);
      }

      const currentNodes = new Map<string, string>();
      for (const idBatch of Arr.chunksOf(nodeIds, CHUNK_SELECT_BATCH_SIZE)) {
        const rows = yield* sql<{ readonly node_id: string; readonly payload_json: string }>`
          SELECT node_id, payload_json
          FROM orchestration_v2_projection_nodes
          WHERE thread_id = ${threadId} AND node_id IN ${sql.in(idBatch)}
        `;
        for (const row of rows) currentNodes.set(row.node_id, row.payload_json);
      }

      const unchanged: Array<CompactionCandidate> = [];
      let skippedChangedCount = 0;
      for (const candidate of candidates) {
        if (candidate.kind === "turn_item") {
          const current = currentTurnItems.get(candidate.id);
          if (
            current !== undefined &&
            current.inline_work_output !== 1 &&
            current.payload_json === candidate.payloadJson &&
            !isColdStubJson(current.payload_json) &&
            !turnItemPayloadHasAttachmentReference(current.payload_json, current.type)
          ) {
            unchanged.push(candidate);
          } else {
            skippedChangedCount++;
          }
        } else {
          const currentPayload = currentNodes.get(candidate.id);
          if (
            currentPayload !== undefined &&
            currentPayload === candidate.payloadJson &&
            !isColdStubJson(currentPayload)
          ) {
            unchanged.push(candidate);
          } else {
            skippedChangedCount++;
          }
        }
      }

      if (unchanged.length === 0) {
        return {
          status: "changed" as const,
          compactedTurnItems: 0,
          compactedNodes: 0,
          rawBytesCompacted: 0,
          compressedBytesWritten: 0,
          skippedChangedCount,
        };
      }

      // 3. Compress payloads, compute sha256, and INSERT the cold chunk.
      const payloads = unchanged.map((c) => c.payloadJson);
      const encoded = encodeColdChunk(payloads);
      const inserted = yield* sql<{ readonly chunk_id: number }>`
        INSERT INTO orchestration_v2_cold_payloads (thread_id, codec, raw_bytes, sha256, data)
        VALUES (${threadId}, ${COLD_PAYLOAD_CODEC}, ${encoded.rawBytes}, ${encoded.sha256}, ${encoded.data})
        RETURNING chunk_id
      `;
      const chunkId = inserted[0]?.chunk_id;
      if (chunkId === undefined) {
        return yield* new ColdPayloadVerificationError({
          reason: "INSERT into orchestration_v2_cold_payloads returned no chunk_id",
        });
      }

      // 4. Read the inserted chunk BACK from SQLite, verify sha256, decompress, and compare
      // every single payload byte-for-byte before touching any live row.
      const [stored] = yield* sql<ColdChunkRow & { readonly raw_bytes: number }>`
        SELECT chunk_id, codec, raw_bytes, sha256, data
        FROM orchestration_v2_cold_payloads
        WHERE chunk_id = ${chunkId}
      `;
      if (stored === undefined) {
        return yield* new ColdPayloadVerificationError({
          reason: "Inserted cold chunk could not be read back",
          chunkId,
        });
      }
      if (
        stored.raw_bytes !== encoded.rawBytes ||
        !bytesEqual(toUint8Array(stored.sha256), encoded.sha256)
      ) {
        return yield* new ColdPayloadVerificationError({
          reason: "Read-back cold chunk metadata or sha256 did not match written values",
          chunkId,
        });
      }
      const roundTripped = yield* Effect.try({
        try: () => decodeColdChunk(stored),
        catch: (cause) =>
          new ColdPayloadVerificationError({
            reason: "Read-back cold chunk failed sha256 or zstd verification",
            chunkId,
            cause,
          }),
      });
      if (roundTripped.length !== payloads.length) {
        return yield* new ColdPayloadVerificationError({
          reason: `Read-back cold chunk length mismatch (${roundTripped.length} !== ${payloads.length})`,
          chunkId,
        });
      }
      for (let i = 0; i < payloads.length; i++) {
        if (roundTripped[i] !== payloads[i]) {
          return yield* new ColdPayloadVerificationError({
            reason: `Read-back cold chunk payload mismatch at index ${i}`,
            chunkId,
          });
        }
      }

      // 5. Replace each verified row's payload_json with its compact stub.
      let compactedTurnItems = 0;
      let compactedNodes = 0;
      let rawBytesCompacted = 0;

      for (let index = 0; index < unchanged.length; index++) {
        const candidate = unchanged[index]!;
        const pointer: ColdStubPointer = {
          chunkId,
          index,
          originalBytes: candidate.originalBytes,
        };
        const stub =
          candidate.kind === "turn_item"
            ? buildTurnItemColdStub(pointer, candidate.payloadJson)
            : buildNodeColdStub(pointer);
        if (stub === undefined) {
          return yield* new ColdPayloadVerificationError({
            reason: `Could not build cold stub for ${candidate.kind} ${candidate.id}`,
            chunkId,
          });
        }
        const updated =
          candidate.kind === "turn_item"
            ? yield* sql<{ readonly updated: number }>`
                UPDATE orchestration_v2_projection_turn_items
                SET payload_json = ${stub}
                WHERE turn_item_id = ${candidate.id}
                  AND thread_id = ${threadId}
                  AND inline_work_output <> 1
                  AND payload_json = ${candidate.payloadJson}
                RETURNING 1 AS updated
              `
            : yield* sql<{ readonly updated: number }>`
                UPDATE orchestration_v2_projection_nodes
                SET payload_json = ${stub}
                WHERE node_id = ${candidate.id}
                  AND thread_id = ${threadId}
                  AND payload_json = ${candidate.payloadJson}
                RETURNING 1 AS updated
              `;
        if (updated.length !== 1) {
          return yield* new ColdPayloadVerificationError({
            reason: `Guarded stub update did not match ${candidate.kind} ${candidate.id}`,
            chunkId,
          });
        }
        if (candidate.kind === "turn_item") compactedTurnItems++;
        else compactedNodes++;
        rawBytesCompacted += candidate.originalBytes;
      }

      return {
        status: "ok" as const,
        compactedTurnItems,
        compactedNodes,
        rawBytesCompacted,
        compressedBytesWritten: encoded.data.byteLength,
        skippedChangedCount,
      };
    }),
  );

  const outcome = yield* commitBatch.pipe(
    Effect.catchTags({
      ColdPayloadVerificationError: (error) =>
        Effect.logWarning("Rolled back cold payload chunk after verification failure", {
          threadId,
          chunkId: error.chunkId,
          reason: error.reason,
          cause: error.cause,
        }).pipe(
          Effect.as({
            status: "verify_failed" as const,
            compactedTurnItems: 0,
            compactedNodes: 0,
            rawBytesCompacted: 0,
            compressedBytesWritten: 0,
            skippedChangedCount: 0,
          }),
        ),
    }),
  );

  if (outcome.status === "ok") {
    if (outcome.rawBytesCompacted > 0) {
      metrics.onColdBytesCompacted?.(outcome.rawBytesCompacted);
      const table = outcome.compactedTurnItems > 0 ? ("turn_items" as const) : ("nodes" as const);
      yield* FeatureMetrics.sample(FeatureMetrics.storageColdBytes, outcome.rawBytesCompacted, {
        table,
        stage: "raw",
      });
      yield* FeatureMetrics.sample(
        FeatureMetrics.storageColdBytes,
        outcome.compressedBytesWritten,
        { table, stage: "compressed" },
      );
    }
    metrics.onColdBatch?.("ok");
    yield* FeatureMetrics.count(FeatureMetrics.storageColdBatches, { outcome: "committed" });
  } else if (outcome.status === "changed" || outcome.status === "thread_ineligible") {
    metrics.onColdBatch?.("changed");
    yield* FeatureMetrics.count(FeatureMetrics.storageColdBatches, { outcome: "changed" });
  } else {
    metrics.onColdBatch?.("verify_failed");
    yield* FeatureMetrics.count(FeatureMetrics.storageColdBatches, { outcome: "verify_failed" });
  }

  return outcome;
});

const eligibleTurnItemPredicate = (
  sql: SqlClient.SqlClient,
  prefix: "" | "item",
  minPayloadBytes: number,
) => {
  const col = (name: string) => sql.literal(prefix === "" ? name : `${prefix}.${name}`);
  return sql`
    ${col("inline_work_output")} <> 1
    AND octet_length(${col("payload_json")}) >= ${minPayloadBytes}
    AND substr(${col("payload_json")}, 1, 10) <> ${COLD_STUB_PREFIX}
    AND json_valid(${col("payload_json")})
    AND CASE
      WHEN ${col("type")} = 'dynamic_tool'
        THEN CASE
          WHEN ${col("payload_json")} LIKE '%htmlRender%'
            OR ${col("payload_json")} LIKE ${`%${MCP_APP_OUTPUT_KEY}%`}
            OR ${col("payload_json")} LIKE '%preview_recording_stop%'
            OR ${col("payload_json")} LIKE '%"attachmentId"%'
            THEN 1
          ELSE 0
        END
      WHEN ${col("type")} = 'user_input_request'
        THEN CASE
          WHEN ${col("payload_json")} LIKE '%attachmentsByQuestionId%'
            THEN 1
          ELSE 0
        END
      WHEN ${col("type")} IN ('user_message', 'assistant_message')
        AND json_valid(${col("payload_json")})
        THEN CASE
          WHEN json_type(${col("payload_json")}, '$.attachments') = 'array'
            AND json_array_length(${col("payload_json")}, '$.attachments') > 0
            THEN 1
          ELSE 0
        END
      ELSE 0
    END = 0
  `;
};

/**
 * Background lossless zstd compactor for idle threads' `turn_items` and `nodes` payloads.
 * Packs eligible payloads into `<= 256 KiB` raw chunks (never mixing tables in a chunk), verifies
 * every chunk round-trip inside its SQLite transaction before writing stubs, isolates per-thread
 * failures, and yields cooperatively via `betweenPages`.
 */
export const compactColdPayloads = Effect.fn("ColdPayloadStore.compactColdPayloads")(function* (
  sql: SqlClient.SqlClient,
  options: CompactColdPayloadsOptions = {},
): Effect.fn.Return<CompactColdPayloadsResult, SqlError.SqlError> {
  const afterDays =
    options.coldPayloadsAfterDays === undefined
      ? DEFAULT_COLD_PAYLOADS_AFTER_DAYS
      : options.coldPayloadsAfterDays;

  if (afterDays === null || !Number.isFinite(afterDays) || afterDays < 0) {
    return {
      compactedTurnItems: 0,
      compactedNodes: 0,
      chunksWritten: 0,
      rawBytesCompacted: 0,
      compressedBytesWritten: 0,
      skippedChangedCount: 0,
      verifyFailedCount: 0,
    };
  }

  const betweenPages = options.betweenPages ?? Effect.void;
  const maxRawChunkBytes = options.maxRawChunkBytes ?? COLD_PAYLOAD_MAX_CHUNK_RAW_BYTES;
  const minPayloadBytes = options.minPayloadBytes ?? COLD_PAYLOAD_MIN_BYTES;
  const now = options.now ?? (yield* DateTime.now);
  const cutoffIso = DateTime.formatIso(
    DateTime.subtract(now, { milliseconds: Math.round(afterDays * 86_400_000) }),
  );

  let compactedTurnItems = 0;
  let compactedNodes = 0;
  let chunksWritten = 0;
  let rawBytesCompacted = 0;
  let compressedBytesWritten = 0;
  let skippedChangedCount = 0;
  let verifyFailedCount = 0;

  const compactThread = Effect.fnUntraced(function* (threadId: string) {
    let pendingBatch: Array<CompactionCandidate> = [];
    let pendingRawBytes = 2; // "[]"
    let abortThread = false;

    const flushBatch = Effect.fnUntraced(function* () {
      if (pendingBatch.length === 0) return;
      const batch = pendingBatch;
      pendingBatch = [];
      pendingRawBytes = 2;
      const result = yield* compactChunkBatch(sql, threadId, cutoffIso, batch);
      compactedTurnItems += result.compactedTurnItems;
      compactedNodes += result.compactedNodes;
      rawBytesCompacted += result.rawBytesCompacted;
      compressedBytesWritten += result.compressedBytesWritten;
      skippedChangedCount += result.skippedChangedCount;
      if (result.status === "ok") {
        chunksWritten++;
      } else if (result.status === "verify_failed") {
        verifyFailedCount++;
        abortThread = true;
      } else if (result.status === "thread_ineligible") {
        abortThread = true;
      }
      yield* Effect.yieldNow;
      yield* betweenPages;
    });

    const enqueueCandidate = Effect.fnUntraced(function* (candidate: CompactionCandidate) {
      const jsonEntryBytes = jsonStringUtf8Bytes(candidate.payloadJson);
      const serializedEntryBytes = jsonEntryBytes + (pendingBatch.length > 0 ? 1 : 0);
      if (pendingBatch.length > 0 && pendingRawBytes + serializedEntryBytes > maxRawChunkBytes) {
        yield* flushBatch();
        if (abortThread) return;
      }
      pendingBatch.push(candidate);
      pendingRawBytes += jsonEntryBytes + (pendingBatch.length > 1 ? 1 : 0);
    });

    // Scan eligible turn items in rowid pages.
    let afterItemRowId = 0;
    while (!abortThread) {
      const rows = yield* sql<{
        readonly row_id: number;
        readonly turn_item_id: string;
        readonly type: string;
        readonly payload_json: string;
      }>`
        SELECT rowid AS row_id, turn_item_id, type, payload_json
        FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${threadId}
          AND rowid > ${afterItemRowId}
          AND ${eligibleTurnItemPredicate(sql, "", minPayloadBytes)}
        ORDER BY rowid ASC
        LIMIT ${ROW_SCAN_PAGE_SIZE}
      `.pipe(NodeSqliteClient.readOnly);

      yield* Effect.yieldNow;
      for (const row of rows) {
        if (abortThread) break;
        if (
          isColdStubJson(row.payload_json) ||
          turnItemPayloadHasAttachmentReference(row.payload_json, row.type)
        ) {
          continue;
        }
        const originalBytes = Buffer.byteLength(row.payload_json, "utf8");
        const previewStub = buildTurnItemColdStub(
          { chunkId: 1, index: 0, originalBytes },
          row.payload_json,
        );
        if (previewStub === undefined || Buffer.byteLength(previewStub, "utf8") >= originalBytes) {
          continue;
        }
        yield* enqueueCandidate({
          kind: "turn_item",
          id: row.turn_item_id,
          payloadJson: row.payload_json,
          originalBytes,
        });
      }
      if (rows.length < ROW_SCAN_PAGE_SIZE) break;
      afterItemRowId = rows[rows.length - 1]!.row_id;
      yield* betweenPages;
    }

    // Flush turn_items before scanning nodes so chunks never mix tables.
    if (!abortThread) {
      yield* flushBatch();
    }

    // Scan eligible nodes in rowid pages.
    let afterNodeRowId = 0;
    while (!abortThread) {
      const rows = yield* sql<{
        readonly row_id: number;
        readonly node_id: string;
        readonly payload_json: string;
      }>`
        SELECT rowid AS row_id, node_id, payload_json
        FROM orchestration_v2_projection_nodes
        WHERE thread_id = ${threadId}
          AND rowid > ${afterNodeRowId}
          AND octet_length(payload_json) >= ${minPayloadBytes}
          AND substr(payload_json, 1, 10) <> ${COLD_STUB_PREFIX}
          AND json_valid(payload_json)
        ORDER BY rowid ASC
        LIMIT ${ROW_SCAN_PAGE_SIZE}
      `.pipe(NodeSqliteClient.readOnly);

      yield* Effect.yieldNow;
      for (const row of rows) {
        if (abortThread) break;
        if (isColdStubJson(row.payload_json)) continue;
        const originalBytes = Buffer.byteLength(row.payload_json, "utf8");
        yield* enqueueCandidate({
          kind: "node",
          id: row.node_id,
          payloadJson: row.payload_json,
          originalBytes,
        });
      }
      if (rows.length < ROW_SCAN_PAGE_SIZE) break;
      afterNodeRowId = rows[rows.length - 1]!.row_id;
      yield* betweenPages;
    }

    if (!abortThread) {
      yield* flushBatch();
    }
  });

  let afterThreadId = "";
  while (true) {
    const threads = yield* sql<{ readonly thread_id: string }>`
      SELECT t.thread_id
      FROM orchestration_v2_projection_threads AS t
      WHERE t.thread_id > ${afterThreadId}
        AND ${threadEligiblePredicate(sql, cutoffIso)}
        AND (
          EXISTS (
            SELECT 1 FROM orchestration_v2_projection_turn_items AS item
            WHERE item.thread_id = t.thread_id
              AND ${eligibleTurnItemPredicate(sql, "item", minPayloadBytes)}
          )
          OR EXISTS (
            SELECT 1 FROM orchestration_v2_projection_nodes AS node
            WHERE node.thread_id = t.thread_id
              AND octet_length(node.payload_json) >= ${minPayloadBytes}
              AND substr(node.payload_json, 1, 10) <> ${COLD_STUB_PREFIX}
              AND json_valid(node.payload_json)
          )
        )
      ORDER BY t.thread_id ASC
      LIMIT ${THREAD_SCAN_PAGE_SIZE}
    `.pipe(NodeSqliteClient.readOnly);

    if (threads.length === 0) break;

    for (const { thread_id: threadId } of threads) {
      yield* compactThread(threadId).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Skipping cold payload compaction for thread after error", {
            threadId,
            cause,
          }),
        ),
      );
    }

    if (threads.length < THREAD_SCAN_PAGE_SIZE) break;
    afterThreadId = threads[threads.length - 1]!.thread_id;
    yield* betweenPages;
  }

  return {
    compactedTurnItems,
    compactedNodes,
    chunksWritten,
    rawBytesCompacted,
    compressedBytesWritten,
    skippedChangedCount,
    verifyFailedCount,
  };
});

/**
 * Deletes chunks in `orchestration_v2_cold_payloads` that are no longer referenced by any `$cold`
 * stub in `orchestration_v2_projection_turn_items` or `orchestration_v2_projection_nodes`.
 * Scans each thread read-only first so threads with no orphans never acquire a write lock; only
 * threads with candidate orphans enter a write transaction to re-verify and delete.
 */
export const sweepOrphanColdChunks = Effect.fn("ColdPayloadStore.sweepOrphanColdChunks")(function* (
  sql: SqlClient.SqlClient,
  betweenPages: Effect.Effect<void> = Effect.void,
): Effect.fn.Return<{ readonly deletedChunkCount: number }, SqlError.SqlError> {
  const findOrphanChunkIds = (threadId: string) =>
    sql<{ readonly chunk_id: number }>`
      SELECT chunk_id
      FROM orchestration_v2_cold_payloads
      WHERE thread_id = ${threadId}
      EXCEPT
      SELECT CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.$cold[0]') END
      FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ${threadId}
        AND substr(payload_json, 1, 10) = ${COLD_STUB_PREFIX}
        AND json_valid(payload_json)
      EXCEPT
      SELECT CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.$cold[0]') END
      FROM orchestration_v2_projection_nodes
      WHERE thread_id = ${threadId}
        AND substr(payload_json, 1, 10) = ${COLD_STUB_PREFIX}
        AND json_valid(payload_json)
    `;

  let deletedChunkCount = 0;
  let afterThreadId = "";

  while (true) {
    const threads = yield* sql<{ readonly thread_id: string }>`
        SELECT DISTINCT thread_id
        FROM orchestration_v2_cold_payloads
        WHERE thread_id > ${afterThreadId}
        ORDER BY thread_id ASC
        LIMIT ${THREAD_SCAN_PAGE_SIZE}
      `.pipe(NodeSqliteClient.readOnly);

    if (threads.length === 0) break;

    for (const { thread_id: threadId } of threads) {
      const candidateOrphans = yield* findOrphanChunkIds(threadId).pipe(NodeSqliteClient.readOnly);
      if (candidateOrphans.length > 0) {
        const candidateSet = new Set(candidateOrphans.map((row) => row.chunk_id));
        deletedChunkCount += yield* sql.withTransaction(
          Effect.gen(function* () {
            const confirmedRows = yield* findOrphanChunkIds(threadId);
            const confirmedOrphans = confirmedRows
              .map((row) => row.chunk_id)
              .filter((chunkId) => candidateSet.has(chunkId));
            if (confirmedOrphans.length === 0) return 0;

            let deleted = 0;
            for (const batch of Arr.chunksOf(confirmedOrphans, CHUNK_SELECT_BATCH_SIZE)) {
              const removed = yield* sql<{ readonly chunk_id: number }>`
                DELETE FROM orchestration_v2_cold_payloads
                WHERE thread_id = ${threadId}
                  AND chunk_id IN ${sql.in(batch)}
                RETURNING chunk_id
              `;
              deleted += removed.length;
            }
            return deleted;
          }),
        );
      }
      yield* Effect.yieldNow;
      yield* betweenPages;
    }

    if (threads.length < THREAD_SCAN_PAGE_SIZE) break;
    afterThreadId = threads[threads.length - 1]!.thread_id;
  }

  return { deletedChunkCount };
});
