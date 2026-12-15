// oxlint-disable effecttsgo/node-builtin-import -- zstd and sha256 for content-addressed blobs.
import * as NodeCrypto from "node:crypto";
import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";

import {
  type ExecId,
  oniError,
  type OniError,
  type RunId,
  type ThreadId,
} from "@onicode/contracts";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import { ServerConfig } from "../config.ts";

/** A call result larger than this is not recorded for `oni.exec.callResult`. */
export const STATE_CALL_RESULT_BYTES = 2 * 1024 * 1024;
/** Calls one exec keeps in its journal; the oldest are dropped past it. */
export const EXEC_RECORDED_CALLS = 10_000;
/** Raw bytes of call results one exec may record in all. */
export const EXEC_RECORDED_RESULTS_BYTES = 32 * 1024 * 1024;
/** Compressed result blobs one thread keeps; the oldest are dropped past it. */
const THREAD_BLOB_BYTES = 256 * 1024 * 1024;
/** Global cap on compressed call-journal blobs across all threads; oldest idle threads evict first. */
export const CODE_MODE_STATE_GLOBAL_CAP_BYTES = 512 * 1024 * 1024;
/** Rows per INSERT and values per IN list, under SQLite's bound-variable limit. */
const INSERT_CHUNK_ROWS = 500;

/** One gate call of an exec, as the interpreter saw it. */
export interface RecordedCall {
  readonly seq: number;
  readonly op: string;
  /** `ok`, or the error code. */
  readonly status: string;
  readonly result?: Uint8Array | undefined;
  readonly startedAt: number;
  readonly completedAt: number;
}

export interface RecordInput {
  readonly threadId: ThreadId;
  readonly execId: ExecId;
  readonly runId: RunId;
  readonly calls: ReadonlyArray<RecordedCall>;
}

export interface CallRow {
  readonly seq: number;
  readonly op: string;
  readonly status: string;
  readonly bytes: number;
  readonly recorded: boolean;
}

export interface CodeModeStateUsage {
  readonly bytes: number;
  readonly threads: number;
  readonly blobs: number;
}

interface CallsPage {
  readonly rows: ReadonlyArray<CallRow>;
  readonly nextCursor?: number;
}

/** The per-exec call journal `oni.exec.calls` and `oni.exec.callResult` read. */
export class CodeModeStateStore extends Context.Service<
  CodeModeStateStore,
  {
    /**
     * Keeps an ended exec's calls. Returns at once: the calls read back from memory until their
     * write lands, so neither the exec's end nor a Stop waits on disk or the shared blob gate.
     */
    readonly record: (input: RecordInput) => Effect.Effect<void>;
    readonly calls: (
      threadId: ThreadId,
      execId: ExecId,
      page: { readonly cursor?: number | undefined; readonly limit: number },
    ) => Effect.Effect<CallsPage, OniError>;
    /** A recorded call's result, with the op that returned it. */
    readonly callResult: (
      threadId: ThreadId,
      execId: ExecId,
      seq: number,
    ) => Effect.Effect<{ readonly op: string; readonly bytes: Uint8Array }, OniError>;
    /** Drops the rows written under `runIds`. */
    readonly rollback: (
      threadId: ThreadId,
      runIds: ReadonlySet<string>,
    ) => Effect.Effect<void, OniError>;
    /** Resolves once every recorded journal has landed on disk; tests drain with it. */
    readonly idle: Effect.Effect<void>;
  }
>()("onicode/codeMode/CodeModeStateStore") {}

const pageLimit = (limit: number) => Math.max(1, Math.min(limit, 500));

/** A page of calls still in memory, as `calls` reads one from the table. */
export const pageCalls = (
  calls: ReadonlyArray<RecordedCall>,
  page: { readonly cursor?: number | undefined; readonly limit: number },
): CallsPage => {
  const limit = pageLimit(page.limit);
  const after = calls
    .filter((call) => call.seq > (page.cursor ?? -1))
    .toSorted((left, right) => left.seq - right.seq);
  const rows = after.slice(0, limit).map((call): CallRow => ({
    seq: call.seq,
    op: call.op,
    status: call.status,
    bytes: call.result?.length ?? 0,
    recorded: call.result !== undefined && call.result.length <= STATE_CALL_RESULT_BYTES,
  }));
  return after.length > limit ? { rows, nextCursor: rows.at(-1)!.seq } : { rows };
};

const noCall = (execId: ExecId, seq: number) =>
  oniError("not_found", `Exec ${execId} has no call ${seq}.`, {
    reason: "exec_not_found",
    data: { execId, seq },
  });

const notRecorded = (execId: ExecId, seq: number, status: string) =>
  oniError("not_found", `The result of call ${seq} was not kept (over 2 MiB, failed or evicted).`, {
    reason: "not_recorded",
    data: { execId, seq, status },
  });

/** A call result still in memory, as `callResult` reads one from disk. */
export const callResultIn = (calls: ReadonlyArray<RecordedCall>, execId: ExecId, seq: number) => {
  const call = calls.find((candidate) => candidate.seq === seq);
  if (call === undefined) return Effect.fail(noCall(execId, seq));
  return call.result === undefined || call.result.length > STATE_CALL_RESULT_BYTES
    ? Effect.fail(notRecorded(execId, seq, call.status))
    : Effect.succeed({ op: call.op, bytes: call.result });
};

// Blobs are shared across threads: every write and unlink of one goes through this gate, so a
// cleanup never unlinks a blob a concurrent record is about to reference.
const blobGate = Semaphore.makeUnsafe(1);

const zstdCompress = NodeUtil.promisify(NodeZlib.zstdCompress);
const zstdDecompress = NodeUtil.promisify(NodeZlib.zstdDecompress);

const sha256Hex = (bytes: Uint8Array | string) =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

class BlobCodecError extends Schema.TaggedError<BlobCodecError>()("BlobCodecError", {
  cause: Schema.Defect(),
}) {}

/** Logs the store's own error; the script sees only what failed, never database or file text. */
const storageFailure = (operation: string) => (cause: unknown) =>
  Effect.logError(`Script calls could not be ${operation}`, { cause }).pipe(
    Effect.andThen(Effect.fail(oniError("internal", `Script calls could not be ${operation}.`))),
  );

const blobFiles = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig;
  const root = path.join(config.stateDir, "code-mode-state", "blobs");
  const fileOf = (sha256: string) => path.join(root, sha256.slice(0, 2), sha256);

  const compress = Effect.fn("CodeModeStateStore.compressBlob")(function* (raw: Uint8Array) {
    return new Uint8Array(
      yield* Effect.tryPromise({
        try: () => zstdCompress(raw),
        catch: (cause) => new BlobCodecError({ cause }),
      }).pipe(Effect.catch(storageFailure("recorded"))),
    );
  });

  const existingSize = (sha256: string) =>
    fs.stat(fileOf(sha256)).pipe(
      Effect.map((info) => Number(info.size)),
      Effect.option,
    );

  const write = Effect.fn("CodeModeStateStore.writeBlob")(function* (
    sha256: string,
    raw: Uint8Array,
    precompressed?: Uint8Array,
  ) {
    const file = fileOf(sha256);
    const existing = yield* existingSize(sha256);
    if (Option.isSome(existing)) return existing.value;
    const compressed = precompressed ?? (yield* compress(raw));
    yield* fs.makeDirectory(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.tmp-${sha256Hex(`${file}${compressed.length}`).slice(0, 8)}`;
    yield* fs.writeFile(temporary, compressed, { mode: 0o600 });
    yield* fs.rename(temporary, file);
    return compressed.length;
  });

  const read = Effect.fn("CodeModeStateStore.readBlob")(function* (sha256: string) {
    const compressed = yield* fs.readFile(fileOf(sha256));
    return new Uint8Array(
      yield* Effect.tryPromise({
        try: () => zstdDecompress(compressed),
        catch: (cause) => new BlobCodecError({ cause }),
      }).pipe(Effect.catch(storageFailure("read"))),
    );
  });

  return { root, fileOf, compress, existingSize, write, read };
});

/** Unlinks each blob no row of any thread references any more. Hold `blobGate`. */
const unlinkUnreferenced = Effect.fn("CodeModeStateStore.unlinkUnreferenced")(function* (
  shas: ReadonlyArray<string>,
) {
  if (shas.length === 0) return;
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const blobs = yield* blobFiles;
  const unique = [...new Set(shas)];
  // In chunks: a thread can hold more blobs than SQLite binds in one statement.
  const referenced = new Set<string>();
  for (const chunk of Arr.chunksOf(unique, INSERT_CHUNK_ROWS)) {
    const rows = yield* sql<{ readonly sha: string }>`
      SELECT DISTINCT result_blob_sha256 AS sha FROM code_mode_calls
      WHERE result_blob_sha256 IN ${sql.in(chunk)}
    `;
    for (const row of rows) referenced.add(row.sha);
  }
  for (const sha of unique) {
    if (!referenced.has(sha)) yield* fs.remove(blobs.fileOf(sha), { force: true });
  }
});

/**
 * Deletes a thread's call journal: its rows, then each blob no other thread references. Used by
 * thread delete and the archive TTL.
 */
export const cleanupThreadState = Effect.fn("CodeModeStateStore.cleanupThreadState")(function* (
  threadId: ThreadId,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* Effect.gen(function* () {
    const shas = (yield* sql<{ readonly sha: string }>`
      SELECT DISTINCT result_blob_sha256 AS sha FROM code_mode_calls
      WHERE thread_id = ${threadId} AND result_blob_sha256 IS NOT NULL
    `).map((row) => row.sha);
    yield* sql`DELETE FROM code_mode_calls WHERE thread_id = ${threadId}`;
    yield* unlinkUnreferenced(shas);
  }).pipe(blobGate.withPermits(1));
});

/**
 * Unlinks blob files no row references: those a failed record left behind, and the saved values
 * of the script state that code mode no longer keeps.
 */
export const sweepOrphanBlobs = Effect.fn("CodeModeStateStore.sweepOrphanBlobs")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const blobs = yield* blobFiles;
  return yield* Effect.gen(function* () {
    if (!(yield* fs.exists(blobs.root))) return { blobs: 0, bytes: 0 };
    const referenced = new Set(
      (yield* sql<{ readonly sha: string }>`
        SELECT DISTINCT result_blob_sha256 AS sha FROM code_mode_calls
        WHERE result_blob_sha256 IS NOT NULL
      `).map((row) => row.sha),
    );
    let removed = 0;
    let bytes = 0;
    // Only what the store writes: two-hex-digit folders of files. Anything else is left alone.
    for (const prefix of yield* fs.readDirectory(blobs.root)) {
      if (!/^[0-9a-f]{2}$/.test(prefix)) continue;
      const directory = path.join(blobs.root, prefix);
      if ((yield* fs.stat(directory)).type !== "Directory") continue;
      for (const name of yield* fs.readDirectory(directory)) {
        if (referenced.has(name)) continue;
        const file = path.join(directory, name);
        const info = yield* fs.stat(file);
        if (info.type !== "File") continue;
        yield* fs.remove(file, { force: true });
        removed += 1;
        bytes += Number(info.size);
      }
    }
    return { blobs: removed, bytes };
  }).pipe(blobGate.withPermits(1));
});

/** Bytes on disk of every blob a row references, the threads holding calls, and the blob count. */
export const codeModeStateUsage = Effect.fn("CodeModeStateStore.usage")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [blobs] = yield* sql<{ readonly bytes: number | null; readonly blobs: number }>`
    SELECT SUM(bytes) AS bytes, COUNT(*) AS blobs FROM (
      SELECT result_blob_sha256 AS sha, MAX(blob_bytes) AS bytes FROM code_mode_calls
      WHERE result_blob_sha256 IS NOT NULL GROUP BY result_blob_sha256
    )
  `;
  const [threads] = yield* sql<{ readonly threads: number }>`
    SELECT COUNT(DISTINCT thread_id) AS threads FROM code_mode_calls
  `;
  return {
    bytes: blobs?.bytes ?? 0,
    blobs: blobs?.blobs ?? 0,
    threads: threads?.threads ?? 0,
  } satisfies CodeModeStateUsage;
});

/** Idle threads whose last activity is older than `idleBefore`, still holding recorded calls. */
export const idleThreadsWithState = Effect.fn("CodeModeStateStore.idleThreadsWithState")(function* (
  idleBefore: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const withCalls = yield* sql<{ readonly thread_id: ThreadId }>`
      SELECT DISTINCT thread_id FROM code_mode_calls
    `;
  if (withCalls.length === 0) return [];
  return (yield* sql<{ readonly thread_id: ThreadId }>`
      SELECT t.thread_id FROM orchestration_v2_projection_threads AS t
      WHERE t.deleted_at IS NULL
        AND julianday(t.updated_at) < julianday(${idleBefore})
        AND t.thread_id IN (SELECT DISTINCT thread_id FROM code_mode_calls)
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
          SELECT 1 FROM orchestration_v2_projection_subagents AS sub
          WHERE sub.thread_id = t.thread_id
            AND sub.status IN ('pending', 'starting', 'running', 'waiting')
        )
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_effect_outbox AS eff
          WHERE eff.thread_id = t.thread_id
            AND eff.status IN ('pending', 'running')
        )
      ORDER BY julianday(t.updated_at) ASC, t.thread_id ASC
    `)
    .map((row) => row.thread_id)
    .filter((threadId): threadId is ThreadId => typeof threadId === "string");
});

/**
 * Enforces the global call-journal blob ceiling by evicting oldest idle threads through
 * `cleanupThreadState`. Active threads are never evicted even when total usage exceeds `maxBytes`.
 */
export const enforceGlobalStateBlobCap = Effect.fn("CodeModeStateStore.enforceGlobalStateBlobCap")(
  function* (options?: {
    readonly maxBytes?: number;
    readonly isThreadActive?: (threadId: ThreadId) => Effect.Effect<boolean>;
  }) {
    const maxBytes = options?.maxBytes ?? CODE_MODE_STATE_GLOBAL_CAP_BYTES;
    const initial = yield* codeModeStateUsage();
    if (initial.bytes <= maxBytes) {
      return { evictedThreadIds: [], blobsRemoved: 0, bytesFreed: 0 };
    }
    const sql = yield* SqlClient.SqlClient;
    const candidates = yield* sql<{ readonly thread_id: ThreadId }>`
      SELECT c.thread_id
      FROM code_mode_calls AS c
      LEFT JOIN orchestration_v2_projection_threads AS t ON t.thread_id = c.thread_id
      WHERE c.result_blob_sha256 IS NOT NULL
        AND (
          t.thread_id IS NULL
          OR t.deleted_at IS NOT NULL
          OR (
            NOT EXISTS (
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
              SELECT 1 FROM orchestration_v2_projection_subagents AS sub
              WHERE sub.thread_id = t.thread_id
                AND sub.status IN ('pending', 'starting', 'running', 'waiting')
            )
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_effect_outbox AS eff
              WHERE eff.thread_id = t.thread_id
                AND eff.status IN ('pending', 'running')
            )
          )
        )
      GROUP BY c.thread_id
      ORDER BY
        CASE WHEN t.deleted_at IS NOT NULL THEN 0 ELSE 1 END ASC,
        julianday(COALESCE(NULLIF(t.updated_at, ''), MAX(c.completed_at))) ASC,
        c.thread_id ASC
    `;
    const isThreadActiveInSql = Effect.fnUntraced(function* (threadId: ThreadId) {
      const [row] = yield* sql<{ readonly active: number }>`
        SELECT (
          EXISTS (
            SELECT 1 FROM orchestration_v2_projection_threads AS t
            WHERE t.thread_id = ${threadId} AND t.deleted_at IS NULL
          )
          AND (
            EXISTS (
              SELECT 1 FROM orchestration_v2_projection_runs AS r
              WHERE r.thread_id = ${threadId}
                AND r.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
            )
            OR EXISTS (
              SELECT 1 FROM orchestration_v2_projection_runtime_requests AS req
              WHERE req.thread_id = ${threadId}
                AND req.status IN ('pending', 'waiting')
            )
            OR EXISTS (
              SELECT 1 FROM orchestration_v2_projection_subagents AS sub
              WHERE sub.thread_id = ${threadId}
                AND sub.status IN ('pending', 'starting', 'running', 'waiting')
            )
            OR EXISTS (
              SELECT 1 FROM orchestration_v2_effect_outbox AS eff
              WHERE eff.thread_id = ${threadId}
                AND eff.status IN ('pending', 'running')
            )
          )
        ) AS active
      `;
      return row?.active === 1;
    });
    const evictedThreadIds: Array<ThreadId> = [];
    let current = initial;
    let blobsRemoved = 0;
    let bytesFreed = 0;
    for (const candidate of candidates) {
      if (current.bytes <= maxBytes) break;
      if (
        (yield* isThreadActiveInSql(candidate.thread_id)) ||
        (options?.isThreadActive !== undefined &&
          (yield* options.isThreadActive(candidate.thread_id)))
      ) {
        continue;
      }
      yield* cleanupThreadState(candidate.thread_id);
      const next = yield* codeModeStateUsage();
      evictedThreadIds.push(candidate.thread_id);
      blobsRemoved += Math.max(0, current.blobs - next.blobs);
      bytesFreed += Math.max(0, current.bytes - next.bytes);
      current = next;
    }
    return { evictedThreadIds, blobsRemoved, bytesFreed };
  },
);

export interface StateLimits {
  readonly threadBlobBytes: number;
}

export const make = Effect.fn("CodeModeStateStore.make")(function* (
  limits: StateLimits = { threadBlobBytes: THREAD_BLOB_BYTES },
) {
  const sql = yield* SqlClient.SqlClient;
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path | ServerConfig>();
  const blobs = yield* blobFiles;
  const writes = yield* FiberSet.make<void>();
  // Runs before the set interrupts its fibers: a journal write in flight lands rather than racing
  // the shutdown that removes its files.
  yield* Effect.addFinalizer(() =>
    FiberSet.awaitEmpty(writes).pipe(Effect.timeoutOption("5 seconds"), Effect.asVoid),
  );
  /** Recorded journals whose write has not landed yet, by thread and exec. */
  const pending = new Map<
    string,
    { readonly input: RecordInput; readonly landed: Deferred.Deferred<void> }
  >();
  const pendingKey = (threadId: ThreadId, execId: ExecId) => `${threadId}\u0000${execId}`;

  const provideServices = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      FileSystem.FileSystem | Path.Path | ServerConfig | SqlClient.SqlClient
    >,
  ) =>
    effect.pipe(Effect.provideContext(services), Effect.provideService(SqlClient.SqlClient, sql));

  /** Drops the thread's oldest result blobs until it is back under its limit. Hold `blobGate`. */
  const evict = Effect.fn("CodeModeStateStore.evict")(function* (threadId: ThreadId) {
    // Upper bound on unique-blob bytes; skips row loading/sorting whenever the thread is under cap.
    const [summary] = yield* sql<{ readonly total: number }>`
      SELECT COALESCE(SUM(blob_bytes), 0) AS total FROM code_mode_calls
      WHERE thread_id = ${threadId} AND result_blob_sha256 IS NOT NULL
    `;
    if ((summary?.total ?? 0) <= limits.threadBlobBytes) return;
    const rows = yield* sql<{
      readonly exec_id: ExecId;
      readonly seq: number;
      readonly result_blob_sha256: string;
      readonly blob_bytes: number;
    }>`
      SELECT exec_id, seq, result_blob_sha256, blob_bytes FROM code_mode_calls
      WHERE thread_id = ${threadId} AND result_blob_sha256 IS NOT NULL
      ORDER BY started_at, seq
    `;
    const references = new Map<string, number>();
    const sizes = new Map<string, number>();
    for (const row of rows) {
      references.set(row.result_blob_sha256, (references.get(row.result_blob_sha256) ?? 0) + 1);
      sizes.set(row.result_blob_sha256, row.blob_bytes);
    }
    let total = [...sizes.values()].reduce((sum, bytes) => sum + bytes, 0);
    if (total <= limits.threadBlobBytes) return;
    const chosen: Array<(typeof rows)[number]> = [];
    for (const row of rows) {
      if (total <= limits.threadBlobBytes) break;
      chosen.push(row);
      const left = (references.get(row.result_blob_sha256) ?? 1) - 1;
      references.set(row.result_blob_sha256, left);
      if (left === 0) total -= sizes.get(row.result_blob_sha256) ?? 0;
    }
    yield* sql.withTransaction(
      Effect.forEach(
        chosen,
        (row) => sql`
          UPDATE code_mode_calls SET result_blob_sha256 = NULL, blob_bytes = 0
          WHERE thread_id = ${threadId} AND exec_id = ${row.exec_id} AND seq = ${row.seq}
        `,
        { discard: true },
      ),
    );
    yield* unlinkUnreferenced(chosen.map((row) => row.result_blob_sha256));
  });

  const threadDeleted = (threadId: ThreadId) =>
    sql<{ readonly deleted: number }>`
      SELECT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_threads
        WHERE thread_id = ${threadId} AND deleted_at IS NOT NULL
      ) AS deleted
    `.pipe(Effect.map(([row]) => row?.deleted === 1));

  const write = Effect.fn("CodeModeStateStore.record")(
    function* (input: RecordInput) {
      // A stopped exec can end after its thread was deleted: it records nothing.
      if (input.calls.length === 0 || (yield* threadDeleted(input.threadId))) return;
      const calls = input.calls.map((call) => {
        const recorded = call.result !== undefined && call.result.length <= STATE_CALL_RESULT_BYTES;
        return { call, sha: recorded ? sha256Hex(call.result!) : null };
      });
      // Compress unique missing blobs outside `blobGate` so CPU-bound zstd never stalls other threads.
      const precompressed = new Map<string, Uint8Array>();
      const seenShas = new Set<string>();
      for (const { call, sha } of calls) {
        if (sha === null || seenShas.has(sha)) continue;
        seenShas.add(sha);
        if (Option.isNone(yield* blobs.existingSize(sha))) {
          precompressed.set(sha, yield* blobs.compress(call.result!));
        }
      }
      yield* blobGate.withPermits(1)(
        Effect.gen(function* () {
          if (yield* threadDeleted(input.threadId)) return;
          const blobBytes = new Map<string, number>();
          for (const { call, sha } of calls) {
            if (sha !== null && !blobBytes.has(sha)) {
              blobBytes.set(sha, yield* blobs.write(sha, call.result!, precompressed.get(sha)));
            }
          }
          const rows = calls.map(({ call, sha }) => ({
            thread_id: input.threadId,
            exec_id: input.execId,
            run_id: input.runId,
            commit_seq: 0,
            seq: call.seq,
            op: call.op,
            status: call.status,
            result_blob_sha256: sha,
            blob_bytes: sha === null ? 0 : (blobBytes.get(sha) ?? 0),
            size_bytes: call.result?.length ?? 0,
            started_at: DateTime.formatIso(DateTime.makeUnsafe(call.startedAt)),
            completed_at: DateTime.formatIso(DateTime.makeUnsafe(call.completedAt)),
          }));
          const written = yield* sql.withTransaction(
            Effect.gen(function* () {
              // Deletion's cleanup waits on the blob gate this record holds, so this check is final.
              if (yield* threadDeleted(input.threadId)) return false;
              yield* Effect.forEach(
                Arr.chunksOf(rows, INSERT_CHUNK_ROWS),
                (chunk) => sql`INSERT OR REPLACE INTO code_mode_calls ${sql.insert(chunk)}`,
                { discard: true },
              );
              return true;
            }),
          );
          if (!written) return yield* unlinkUnreferenced([...blobBytes.keys()]);
          yield* evict(input.threadId);
        }),
      );
    },
    (effect) => provideServices(effect),
    Effect.catchTags({
      SqlError: storageFailure("recorded"),
      PlatformError: storageFailure("recorded"),
    }),
  );

  const record = (input: RecordInput) =>
    Effect.suspend(() => {
      if (input.calls.length === 0) return Effect.void;
      const key = pendingKey(input.threadId, input.execId);
      const landed = Deferred.makeUnsafe<void>();
      pending.set(key, { input, landed });
      return write(input).pipe(
        Effect.catch((error) =>
          Effect.logWarning("code mode call journal write failed", { error: error.message }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            if (pending.get(key)?.landed === landed) pending.delete(key);
            Deferred.doneUnsafe(landed, Exit.void);
          }),
        ),
        FiberSet.run(writes),
        Effect.asVoid,
      );
    });

  const callsOf = Effect.fn("CodeModeStateStore.calls")(
    function* (
      threadId: ThreadId,
      execId: ExecId,
      page: { readonly cursor?: number | undefined; readonly limit: number },
    ) {
      const unsaved = pending.get(pendingKey(threadId, execId));
      if (unsaved !== undefined) return pageCalls(unsaved.input.calls, page);
      const limit = pageLimit(page.limit);
      const rows = yield* sql<{
        readonly seq: number;
        readonly op: string;
        readonly status: string;
        readonly size_bytes: number;
        readonly result_blob_sha256: string | null;
      }>`
        SELECT seq, op, status, size_bytes, result_blob_sha256 FROM code_mode_calls
        WHERE thread_id = ${threadId} AND exec_id = ${execId} AND seq > ${page.cursor ?? -1}
        ORDER BY seq LIMIT ${limit + 1}
      `;
      if (rows.length === 0 && page.cursor === undefined) {
        return yield* oniError("not_found", `No calls of exec ${execId} in this thread.`, {
          reason: "exec_not_found",
          data: { execId },
        });
      }
      const pageRows = rows.slice(0, limit).map((row): CallRow => ({
        seq: row.seq,
        op: row.op,
        status: row.status,
        bytes: row.size_bytes,
        recorded: row.result_blob_sha256 !== null,
      }));
      return rows.length > limit
        ? { rows: pageRows, nextCursor: pageRows.at(-1)!.seq }
        : { rows: pageRows };
    },
    Effect.catchTags({ SqlError: storageFailure("read") }),
  );

  const callResult = Effect.fn("CodeModeStateStore.callResult")(
    function* (threadId: ThreadId, execId: ExecId, seq: number) {
      const unsaved = pending.get(pendingKey(threadId, execId));
      if (unsaved !== undefined) return yield* callResultIn(unsaved.input.calls, execId, seq);
      const [row] = yield* sql<{
        readonly op: string;
        readonly result_blob_sha256: string | null;
        readonly status: string;
      }>`
        SELECT op, result_blob_sha256, status FROM code_mode_calls
        WHERE thread_id = ${threadId} AND exec_id = ${execId} AND seq = ${seq}
      `;
      if (row === undefined) return yield* noCall(execId, seq);
      if (row.result_blob_sha256 === null) return yield* notRecorded(execId, seq, row.status);
      const bytes = yield* blobs.read(row.result_blob_sha256).pipe(Effect.option);
      if (bytes._tag === "None") return yield* notRecorded(execId, seq, row.status);
      return { op: row.op, bytes: bytes.value };
    },
    (effect) => provideServices(effect),
    Effect.catchTags({ SqlError: storageFailure("read") }),
  );

  const rollback = Effect.fn("CodeModeStateStore.rollback")(
    function* (threadId: ThreadId, runIds: ReadonlySet<string>) {
      if (runIds.size === 0) return;
      // A journal of these runs still landing would write its rows back after the delete.
      yield* Effect.forEach(
        [...pending.values()].filter(
          (unsaved) => unsaved.input.threadId === threadId && runIds.has(unsaved.input.runId),
        ),
        (unsaved) => Deferred.await(unsaved.landed),
        { discard: true },
      );
      yield* Effect.gen(function* () {
        const shas: Array<string> = [];
        for (const runs of Arr.chunksOf([...runIds], INSERT_CHUNK_ROWS)) {
          const rows = yield* sql<{ readonly sha: string }>`
            SELECT DISTINCT result_blob_sha256 AS sha FROM code_mode_calls
            WHERE thread_id = ${threadId} AND run_id IN ${sql.in(runs)}
              AND result_blob_sha256 IS NOT NULL
          `;
          for (const row of rows) shas.push(row.sha);
          yield* sql`
            DELETE FROM code_mode_calls WHERE thread_id = ${threadId} AND run_id IN ${sql.in(runs)}
          `;
        }
        yield* provideServices(unlinkUnreferenced(shas));
      }).pipe(blobGate.withPermits(1));
    },
    Effect.catchTags({
      SqlError: storageFailure("rolled back"),
      PlatformError: storageFailure("rolled back"),
    }),
  );

  return CodeModeStateStore.of({
    record,
    calls: callsOf,
    callResult,
    rollback,
    idle: FiberSet.awaitEmpty(writes),
  });
});

export const layer = Layer.effect(CodeModeStateStore, make());
