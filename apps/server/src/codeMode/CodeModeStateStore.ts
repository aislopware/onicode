// @effect-diagnostics nodeBuiltinImport:off -- zstd and sha256 for content-addressed blobs.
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
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { ServerConfig } from "../config.ts";
import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import {
  STATE_CALL_RESULT_BYTES,
  STATE_HISTORY_RAW_BYTES,
  STATE_RUN_RAW_BYTES,
} from "./codeModeVmLimits.ts";
import type { NpmPackage } from "./npm/NpmModuleResolver.ts";
import { CodeModeServerAllows } from "./upstream/CodeModeServerAllows.ts";

const STATE_THREAD_BLOB_BYTES = 256 * 1024 * 1024;
// Rows per INSERT: 17 columns × 500 stays under SQLite's 32766 bound parameters.
const INSERT_CHUNK_ROWS = 500;

/** One value the worker captured, its bytes in `ValueCodec`'s encoding. */
export interface CapturedValue {
  readonly name: string;
  /** `final`: the value at the end; `overwritten`: an old value an assignment replaced. */
  readonly kind: "final" | "overwritten";
  readonly line?: number | undefined;
  readonly col?: number | undefined;
  readonly type: string;
  readonly preview: string;
  readonly bytes: Uint8Array;
}

export interface CapturedDeclaration {
  readonly name: string;
  readonly declKind: "function" | "class";
  /** TypeScript sliced from the user's AST. */
  readonly source: string;
  /** Free names of the source, so a later script pulls in what this one calls. */
  readonly uses: ReadonlyArray<string>;
}

export interface RecordedCall {
  readonly seq: number;
  readonly op: string;
  /** `ok` or the failure's error code. */
  readonly status: string;
  readonly result?: Uint8Array | undefined;
  readonly startedAt: number;
  readonly completedAt: number;
}

/** What an exec started from: conflicts and unchanged values are judged against it. */
export interface StateBase {
  readonly commitSeq: number;
  /** Hydrated value name → its blob. */
  readonly hydrated: Readonly<Record<string, string>>;
}

export interface HydrateInput {
  readonly threadId: ThreadId;
  readonly from?: ExecId | undefined;
  readonly fresh?: boolean | undefined;
  readonly freeNames: ReadonlyArray<string>;
  /** Names the script imports from `oni:thread`, as exported (not the local alias). */
  readonly threadImports: ReadonlyArray<string>;
}

export interface HydratedValue {
  readonly name: string;
  readonly execId: ExecId;
  readonly blobSha256: string;
  readonly type: string;
  readonly bytes: Uint8Array;
}

export interface HydratedDeclaration {
  readonly name: string;
  readonly execId: ExecId;
  readonly declKind: "function" | "class";
  readonly source: string;
  readonly sourceSha256: string;
}

export interface Hydration {
  readonly base: StateBase;
  /** The `from` exec's place among the thread's scripts that saved state, the first being 1. */
  readonly fromOrdinal?: number | undefined;
  readonly values: ReadonlyArray<HydratedValue>;
  /** Dependencies before dependents. */
  readonly declarations: ReadonlyArray<HydratedDeclaration>;
  readonly lock: ReadonlyArray<NpmPackage>;
}

export interface CommitInput {
  readonly threadId: ThreadId;
  readonly execId: ExecId;
  readonly runId: RunId;
  readonly base: StateBase;
  readonly values: ReadonlyArray<CapturedValue>;
  readonly declarations: ReadonlyArray<CapturedDeclaration>;
  readonly calls: ReadonlyArray<RecordedCall>;
  readonly packages: ReadonlyArray<NpmPackage>;
  /** Names the worker could not encode, with why. */
  readonly notPersisted: Readonly<Record<string, string>>;
}

export interface CommitResult {
  readonly saved: ReadonlyArray<string>;
  readonly notPersisted: Readonly<Record<string, string>>;
  readonly conflicts: ReadonlyArray<string>;
}

export interface SavedValue {
  readonly name: string;
  readonly type: string;
  readonly size: number;
  readonly exec: ExecId;
  readonly pinned: boolean;
}

export interface ValueVersion {
  readonly exec: ExecId;
  readonly seq: number;
  readonly kind: "final" | "overwritten";
  readonly line: number | null;
  readonly col: number | null;
  readonly type: string;
  readonly size: number;
  readonly preview: string;
}

export interface CallRow {
  readonly seq: number;
  readonly op: string;
  readonly status: string;
  readonly bytes: number;
  readonly recorded: boolean;
}

export interface ScriptStateSummary {
  readonly values: ReadonlyArray<SavedValue>;
  readonly declarations: ReadonlyArray<{ readonly name: string; readonly exec: ExecId }>;
  readonly packages: ReadonlyArray<{ readonly name: string; readonly version: string }>;
  readonly totalBytes: number;
  readonly allowedServers?: ReadonlyArray<string>;
}

export interface CodeModeStateUsage {
  readonly bytes: number;
  readonly threads: number;
  readonly blobs: number;
}

export class CodeModeStateStore extends Context.Service<
  CodeModeStateStore,
  {
    readonly hydrate: (input: HydrateInput) => Effect.Effect<Hydration, OniError>;
    readonly commit: (input: CommitInput) => Effect.Effect<CommitResult, OniError>;
    readonly list: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<SavedValue>, OniError>;
    readonly history: (
      threadId: ThreadId,
      name: string,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<ValueVersion>, OniError>;
    /** The head, or the version at `{ execId, seq }`; the bytes are `ValueCodec`'s. */
    readonly get: (
      threadId: ThreadId,
      name: string,
      at?: { readonly execId?: ExecId | undefined; readonly seq?: number | undefined },
    ) => Effect.Effect<{ readonly type: string; readonly bytes: Uint8Array }, OniError>;
    readonly remove: (input: {
      readonly threadId: ThreadId;
      readonly execId: ExecId;
      readonly runId: RunId;
      readonly name: string;
    }) => Effect.Effect<void, OniError>;
    readonly pin: (threadId: ThreadId, name: string) => Effect.Effect<void, OniError>;
    readonly calls: (
      threadId: ThreadId,
      execId: ExecId,
      page: { readonly cursor?: number | undefined; readonly limit: number },
    ) => Effect.Effect<
      { readonly rows: ReadonlyArray<CallRow>; readonly nextCursor?: number },
      OniError
    >;
    /** A recorded call's result, with the op that returned it. */
    readonly callResult: (
      threadId: ThreadId,
      execId: ExecId,
      seq: number,
    ) => Effect.Effect<{ readonly op: string; readonly bytes: Uint8Array }, OniError>;
    readonly summary: (threadId: ThreadId) => Effect.Effect<ScriptStateSummary, OniError>;
    readonly clear: (threadId: ThreadId) => Effect.Effect<void, OniError>;
    /** Drops the rows, lock rows included, written under `runIds`. */
    readonly rollback: (
      threadId: ThreadId,
      runIds: ReadonlySet<string>,
    ) => Effect.Effect<void, OniError>;
  }
>()("onicode/codeMode/CodeModeStateStore") {}

// Blobs are shared across threads: every write and unlink of one goes through this gate, so a
// cleanup never unlinks a blob a concurrent commit is about to reference.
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
  Effect.logWarning(`Script state could not be ${operation}`, { cause }).pipe(
    Effect.andThen(Effect.fail(oniError("internal", `Script state could not be ${operation}.`))),
  );

const evicted = (names: ReadonlyArray<string>) =>
  oniError(
    "not_found",
    `Saved values were evicted to keep the thread under its limit: ${names.join(", ")}.`,
    {
      reason: "state_evicted",
      data: { names },
      hint: "Run with fresh: true, or recompute them.",
    },
  );

const decodeUses = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const encodeUses = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

interface PlannedValue extends CapturedValue {
  readonly sha256: string;
  /** False when the run's capture budget ran out: the row keeps its preview only. */
  readonly stored: boolean;
}

/**
 * Which captured values get a blob. Finals first, then history, each smallest first, within the
 * run's raw budget and history's own cap; the rest keep their preview. A final equal to what the
 * exec hydrated under that name is not written again. Last capture of a name wins.
 */
const planCapture = (
  values: ReadonlyArray<CapturedValue>,
  hydrated: Readonly<Record<string, string>>,
  limits: { readonly runBytes: number; readonly historyBytes: number } = {
    runBytes: STATE_RUN_RAW_BYTES,
    historyBytes: STATE_HISTORY_RAW_BYTES,
  },
): {
  readonly finals: ReadonlyArray<PlannedValue>;
  readonly history: ReadonlyArray<PlannedValue>;
} => {
  const finalsByName = new Map<string, CapturedValue>();
  const historyIn: Array<CapturedValue> = [];
  for (const value of values) {
    if (value.kind === "final") finalsByName.set(value.name, value);
    else historyIn.push(value);
  }
  const finalsIn = [...finalsByName.values()]
    .map((value) => ({ value, sha256: sha256Hex(value.bytes) }))
    .filter(({ value, sha256 }) => hydrated[value.name] !== sha256);
  let used = 0;
  const finals = finalsIn
    .map((entry, index) => ({ ...entry, index }))
    .toSorted((a, b) => a.value.bytes.length - b.value.bytes.length || a.index - b.index)
    .map(({ value, sha256, index }) => {
      const stored = used + value.bytes.length <= limits.runBytes;
      if (stored) used += value.bytes.length;
      return { planned: { ...value, sha256, stored }, index };
    })
    .toSorted((a, b) => a.index - b.index)
    .map(({ planned }) => planned);
  let historyUsed = 0;
  const history = historyIn
    .map((value, index) => ({ value, index }))
    .toSorted((a, b) => a.value.bytes.length - b.value.bytes.length || a.index - b.index)
    .map(({ value, index }) => {
      const size = value.bytes.length;
      const stored = used + size <= limits.runBytes && historyUsed + size <= limits.historyBytes;
      if (stored) {
        used += size;
        historyUsed += size;
      }
      return { planned: { ...value, sha256: sha256Hex(value.bytes), stored }, index };
    })
    .toSorted((a, b) => a.index - b.index)
    .map(({ planned }) => planned);
  return { finals, history };
};

interface HeadValueRow {
  readonly name: string;
  readonly exec_id: ExecId;
  readonly seq: number;
  readonly commit_seq: number;
  readonly kind: "final" | "overwritten" | "deleted";
  readonly blob_sha256: string | null;
  readonly value_type: string;
  readonly size_bytes: number;
  readonly pinned: number;
}

interface DeclRow {
  readonly name: string;
  readonly exec_id: ExecId;
  readonly commit_seq: number;
  readonly decl_kind: "function" | "class";
  readonly source: string;
  readonly source_sha256: string;
  readonly uses_json: string;
}

const newerFirst = (
  a: { readonly commit_seq: number; readonly seq?: number },
  b: { readonly commit_seq: number; readonly seq?: number },
) => b.commit_seq - a.commit_seq || (b.seq ?? 0) - (a.seq ?? 0);

/** The latest row per name. */
const headsOf = <R extends { readonly name: string; readonly commit_seq: number }>(
  rows: ReadonlyArray<R>,
  order: (a: R, b: R) => number,
): Map<string, R> => {
  const heads = new Map<string, R>();
  for (const row of rows.toSorted(order)) if (!heads.has(row.name)) heads.set(row.name, row);
  return heads;
};

const blobFiles = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig;
  const root = path.join(config.stateDir, "code-mode-state", "blobs");
  const fileOf = (sha256: string) => path.join(root, sha256.slice(0, 2), sha256);

  const write = Effect.fn("CodeModeStateStore.writeBlob")(function* (
    sha256: string,
    raw: Uint8Array,
  ) {
    const file = fileOf(sha256);
    const compressed = new Uint8Array(
      yield* Effect.tryPromise({
        try: () => zstdCompress(raw),
        catch: (cause) => new BlobCodecError({ cause }),
      }).pipe(Effect.catch(storageFailure("saved"))),
    );
    if (yield* fs.exists(file)) return compressed.length;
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

  return { root, fileOf, write, read };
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
  const referenced = new Set(
    (yield* sql<{ readonly sha: string }>`
      SELECT blob_sha256 AS sha FROM code_mode_values WHERE blob_sha256 IN ${sql.in(unique)}
      UNION
      SELECT result_blob_sha256 AS sha FROM code_mode_calls WHERE result_blob_sha256 IN ${sql.in(unique)}
    `).map((row) => row.sha),
  );
  for (const sha of unique) {
    if (!referenced.has(sha)) yield* fs.remove(blobs.fileOf(sha), { force: true });
  }
});

const threadBlobShas = Effect.fn("CodeModeStateStore.threadBlobShas")(function* (
  threadId: ThreadId,
) {
  const sql = yield* SqlClient.SqlClient;
  return (yield* sql<{ readonly sha: string }>`
    SELECT blob_sha256 AS sha FROM code_mode_values
    WHERE thread_id = ${threadId} AND blob_sha256 IS NOT NULL
    UNION
    SELECT result_blob_sha256 AS sha FROM code_mode_calls
    WHERE thread_id = ${threadId} AND result_blob_sha256 IS NOT NULL
  `).map((row) => row.sha);
});

const STATE_TABLES = [
  "code_mode_values",
  "code_mode_decls",
  "code_mode_calls",
  "code_mode_packages",
] as const;

/**
 * Deletes a thread's script state: its rows, then each blob no other thread references. Used by
 * thread delete, the archive TTL and "Clear script state".
 */
export const cleanupThreadState = Effect.fn("CodeModeStateStore.cleanupThreadState")(function* (
  threadId: ThreadId,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* Effect.gen(function* () {
    const shas = yield* threadBlobShas(threadId);
    yield* sql.withTransaction(
      Effect.forEach(
        STATE_TABLES,
        (table) => sql`DELETE FROM ${sql(table)} WHERE thread_id = ${threadId}`,
        { discard: true },
      ),
    );
    yield* unlinkUnreferenced(shas);
  }).pipe(blobGate.withPermits(1));
});

/** Unlinks blob files no row references, such as those a failed commit or purge left behind. */
export const sweepOrphanBlobs = Effect.fn("CodeModeStateStore.sweepOrphanBlobs")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const blobs = yield* blobFiles;
  return yield* Effect.gen(function* () {
    if (!(yield* fs.exists(blobs.root))) return { blobs: 0, bytes: 0 };
    const referenced = new Set(
      (yield* sql<{ readonly sha: string }>`
        SELECT blob_sha256 AS sha FROM code_mode_values WHERE blob_sha256 IS NOT NULL
        UNION
        SELECT result_blob_sha256 AS sha FROM code_mode_calls WHERE result_blob_sha256 IS NOT NULL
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

/** Bytes on disk of every blob a row references, the threads holding state, and the blob count. */
export const codeModeStateUsage = Effect.fn("CodeModeStateStore.usage")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [blobs] = yield* sql<{ readonly bytes: number | null; readonly blobs: number }>`
    SELECT SUM(bytes) AS bytes, COUNT(*) AS blobs FROM (
      SELECT blob_sha256 AS sha, MAX(blob_bytes) AS bytes FROM code_mode_values
      WHERE blob_sha256 IS NOT NULL GROUP BY blob_sha256
      UNION
      SELECT result_blob_sha256 AS sha, MAX(blob_bytes) AS bytes FROM code_mode_calls
      WHERE result_blob_sha256 IS NOT NULL GROUP BY result_blob_sha256
    )
  `;
  const [threads] = yield* sql<{ readonly threads: number }>`
    SELECT COUNT(DISTINCT thread_id) AS threads FROM (
      SELECT thread_id FROM code_mode_values UNION SELECT thread_id FROM code_mode_decls
      UNION SELECT thread_id FROM code_mode_calls UNION SELECT thread_id FROM code_mode_packages
    )
  `;
  return {
    bytes: blobs?.bytes ?? 0,
    blobs: blobs?.blobs ?? 0,
    threads: threads?.threads ?? 0,
  } satisfies CodeModeStateUsage;
});

/** Archived threads whose archive is older than `olderThanMs`, still holding script state. */
export const archivedThreadsWithState = Effect.fn("CodeModeStateStore.archivedThreadsWithState")(
  function* (archivedBefore: string) {
    const sql = yield* SqlClient.SqlClient;
    return (yield* sql<{ readonly thread_id: ThreadId }>`
      SELECT thread_id FROM orchestration_v2_projection_threads
      WHERE archived_at IS NOT NULL AND archived_at < ${archivedBefore}
        AND thread_id IN (
          SELECT thread_id FROM code_mode_values UNION SELECT thread_id FROM code_mode_decls
          UNION SELECT thread_id FROM code_mode_calls UNION SELECT thread_id FROM code_mode_packages
        )
    `).map((row) => row.thread_id);
  },
);

export interface StateLimits {
  readonly threadBlobBytes: number;
}

export const make = Effect.fn("CodeModeStateStore.make")(function* (
  limits: StateLimits = { threadBlobBytes: STATE_THREAD_BLOB_BYTES },
) {
  const sql = yield* SqlClient.SqlClient;
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path | ServerConfig>();
  const blobs = yield* blobFiles;
  const serverAllows = Option.getOrUndefined(yield* Effect.serviceOption(CodeModeServerAllows));

  const provideServices = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      FileSystem.FileSystem | Path.Path | ServerConfig | SqlClient.SqlClient
    >,
  ) =>
    effect.pipe(Effect.provideContext(services), Effect.provideService(SqlClient.SqlClient, sql));

  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  const latestCommitSeq = (threadId: ThreadId) =>
    sql<{ readonly seq: number | null }>`
      SELECT MAX(seq) AS seq FROM (
        SELECT commit_seq AS seq FROM code_mode_commit_seqs WHERE thread_id = ${threadId}
        UNION ALL SELECT MAX(commit_seq) FROM code_mode_values WHERE thread_id = ${threadId}
        UNION ALL SELECT MAX(commit_seq) FROM code_mode_decls WHERE thread_id = ${threadId}
        UNION ALL SELECT MAX(commit_seq) FROM code_mode_calls WHERE thread_id = ${threadId}
        UNION ALL SELECT MAX(commit_seq) FROM code_mode_packages WHERE thread_id = ${threadId}
      )
    `.pipe(Effect.map(([row]) => row?.seq ?? 0));

  /** The next commit order, recorded so it is never handed out again. Run inside the write. */
  const nextCommitSeq = (threadId: ThreadId) =>
    latestCommitSeq(threadId).pipe(
      Effect.map((latest) => latest + 1),
      Effect.tap(
        (next) => sql`
          INSERT INTO code_mode_commit_seqs (thread_id, commit_seq) VALUES (${threadId}, ${next})
          ON CONFLICT (thread_id) DO UPDATE SET commit_seq = excluded.commit_seq
        `,
      ),
    );

  const execCommitSeq = (threadId: ThreadId, execId: ExecId) =>
    sql<{ readonly seq: number | null }>`
      SELECT MAX(seq) AS seq FROM (
        SELECT MAX(commit_seq) AS seq FROM code_mode_values
        WHERE thread_id = ${threadId} AND exec_id = ${execId}
        UNION ALL SELECT MAX(commit_seq) FROM code_mode_decls
        WHERE thread_id = ${threadId} AND exec_id = ${execId}
        UNION ALL SELECT MAX(commit_seq) FROM code_mode_calls
        WHERE thread_id = ${threadId} AND exec_id = ${execId}
        UNION ALL SELECT MAX(commit_seq) FROM code_mode_packages
        WHERE thread_id = ${threadId} AND exec_id = ${execId}
      )
    `.pipe(Effect.map(([row]) => row?.seq ?? undefined));

  const execOrdinal = (threadId: ThreadId, execId: ExecId) =>
    sql<{ readonly ordinal: number }>`
      WITH firsts AS (
        SELECT exec_id, MIN(commit_seq) AS first FROM (
          SELECT exec_id, commit_seq FROM code_mode_values WHERE thread_id = ${threadId}
          UNION ALL SELECT exec_id, commit_seq FROM code_mode_decls WHERE thread_id = ${threadId}
          UNION ALL SELECT exec_id, commit_seq FROM code_mode_calls WHERE thread_id = ${threadId}
          UNION ALL SELECT exec_id, commit_seq FROM code_mode_packages WHERE thread_id = ${threadId}
        ) GROUP BY exec_id
      )
      SELECT COUNT(*) AS ordinal FROM firsts
      WHERE first <= (SELECT first FROM firsts WHERE exec_id = ${execId})
    `.pipe(Effect.map(([row]) => row?.ordinal ?? 0));

  const headValues = (threadId: ThreadId, names: ReadonlyArray<string>, atOrBelow: number) =>
    names.length === 0
      ? Effect.succeed(new Map<string, HeadValueRow>())
      : sql<HeadValueRow>`
          SELECT name, exec_id, seq, commit_seq, kind, blob_sha256, value_type, size_bytes, pinned
          FROM code_mode_values
          WHERE thread_id = ${threadId} AND kind IN ('final', 'deleted')
            AND commit_seq <= ${atOrBelow} AND name IN ${sql.in(names)}
        `.pipe(Effect.map((rows) => headsOf(rows, newerFirst)));

  const allHeadValues = (threadId: ThreadId) =>
    sql<HeadValueRow>`
      SELECT name, exec_id, seq, commit_seq, kind, blob_sha256, value_type, size_bytes, pinned
      FROM code_mode_values WHERE thread_id = ${threadId} AND kind IN ('final', 'deleted')
    `.pipe(
      Effect.map((rows) =>
        [...headsOf(rows, newerFirst).values()].filter((row) => row.kind === "final"),
      ),
    );

  const headDecls = (threadId: ThreadId, atOrBelow: number) =>
    sql<DeclRow>`
      SELECT name, exec_id, commit_seq, decl_kind, source, source_sha256, uses_json
      FROM code_mode_decls WHERE thread_id = ${threadId} AND commit_seq <= ${atOrBelow}
    `.pipe(Effect.map((rows) => headsOf(rows, newerFirst)));

  const lockOf = (threadId: ThreadId) =>
    sql<{
      readonly name: string;
      readonly version: string;
      readonly integrity: string;
      readonly commit_seq: number;
    }>`
      SELECT name, version, integrity, commit_seq FROM code_mode_packages WHERE thread_id = ${threadId}
    `.pipe(
      Effect.map((rows) =>
        [...headsOf(rows, newerFirst).values()]
          .map(({ name, version, integrity }) => ({ name, version, integrity }))
          .toSorted((a, b) => a.name.localeCompare(b.name)),
      ),
    );

  /**
   * Copies a run fork's source state up to the fork run: rows of that run and of earlier runs of
   * the source not rolled back, commit order kept. Once per thread; a clear before it counts as it.
   */
  const copyFork = Effect.fn("CodeModeStateStore.copyFork")(function* (threadId: ThreadId) {
    const copiedAt = yield* nowIso;
    const usedAt = yield* Clock.currentTimeMillis;
    // One transaction from the check to the mark, so a clear in between cannot be copied over.
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const [fork] = yield* sql<{
          readonly type: string | null;
          readonly source: ThreadId | null;
          readonly run: RunId | null;
          readonly copied: number;
        }>`
      SELECT json_extract(thread.payload_json, '$.forkedFrom.type') AS type,
        json_extract(thread.payload_json, '$.forkedFrom.threadId') AS source,
        json_extract(thread.payload_json, '$.forkedFrom.runId') AS run,
        EXISTS (SELECT 1 FROM code_mode_forks WHERE thread_id = ${threadId}) AS copied
      FROM orchestration_v2_projection_threads thread WHERE thread.thread_id = ${threadId}
    `;
        if (fork === undefined || fork.type !== "run" || fork.copied === 1) return;
        if (fork.source === null || fork.run === null) return;
        const source = fork.source;
        const runs = sql`
      SELECT run.run_id FROM orchestration_v2_projection_runs run
      WHERE run.thread_id = ${source} AND run.status <> 'rolled_back'
        AND run.ordinal <= (
          SELECT ordinal FROM orchestration_v2_projection_runs WHERE run_id = ${fork.run}
        )
    `;
        yield* sql`
          INSERT OR IGNORE INTO code_mode_values (thread_id, exec_id, run_id, commit_seq, seq, name,
            kind, blob_sha256, blob_bytes, value_type, preview, line, col, size_bytes, pinned,
            used_at, created_at)
          SELECT ${threadId}, exec_id, run_id, commit_seq, seq, name, kind, blob_sha256, blob_bytes,
            value_type, preview, line, col, size_bytes, pinned, ${usedAt}, created_at
          FROM code_mode_values WHERE thread_id = ${source} AND run_id IN (${runs})
        `;
        yield* sql`
          INSERT OR IGNORE INTO code_mode_decls (thread_id, exec_id, run_id, commit_seq, name,
            decl_kind, source, source_sha256, uses_json, created_at)
          SELECT ${threadId}, exec_id, run_id, commit_seq, name, decl_kind, source, source_sha256,
            uses_json, created_at
          FROM code_mode_decls WHERE thread_id = ${source} AND run_id IN (${runs})
        `;
        yield* sql`
          INSERT OR IGNORE INTO code_mode_calls (thread_id, exec_id, run_id, commit_seq, seq, op,
            status, result_blob_sha256, blob_bytes, size_bytes, started_at, completed_at)
          SELECT ${threadId}, exec_id, run_id, commit_seq, seq, op, status, result_blob_sha256,
            blob_bytes, size_bytes, started_at, completed_at
          FROM code_mode_calls WHERE thread_id = ${source} AND run_id IN (${runs})
        `;
        yield* sql`
          INSERT OR IGNORE INTO code_mode_packages (thread_id, exec_id, run_id, commit_seq, name,
            version, integrity, resolved_at)
          SELECT ${threadId}, exec_id, run_id, commit_seq, name, version, integrity, resolved_at
          FROM code_mode_packages WHERE thread_id = ${source} AND run_id IN (${runs})
        `;
        yield* sql`
          INSERT OR IGNORE INTO code_mode_forks (thread_id, copied_at) VALUES (${threadId}, ${copiedAt})
        `;
      }),
    );
  });

  const hydrate = Effect.fn("CodeModeStateStore.hydrate")(
    function* (input: HydrateInput) {
      yield* copyFork(input.threadId);
      const latest = yield* latestCommitSeq(input.threadId);
      const lock = yield* lockOf(input.threadId);
      if (input.fresh === true) {
        if (input.threadImports.length > 0) {
          return yield* oniError(
            "invalid_arguments",
            "A fresh run has no saved declarations to import from oni:thread.",
            {
              reason: "manifest_rejected",
              data: { why: "fresh_thread_import", names: input.threadImports },
            },
          );
        }
        return { base: { commitSeq: latest, hydrated: {} }, values: [], declarations: [], lock };
      }
      let at = latest;
      let fromOrdinal: number | undefined;
      if (input.from !== undefined) {
        const seq = yield* execCommitSeq(input.threadId, input.from);
        if (seq === undefined) {
          return yield* oniError(
            "not_found",
            `No saved state of exec ${input.from} in this thread.`,
            {
              reason: "exec_not_found",
              hint: "`from` takes an exec id (`exec-…`) from an earlier result. Leave it out to use the newest saved values.",
              data: { execId: input.from },
            },
          );
        }
        at = seq;
        fromOrdinal = yield* execOrdinal(input.threadId, input.from);
      }
      const wanted = [...new Set([...input.freeNames, ...input.threadImports])];
      const decls = yield* headDecls(input.threadId, at);
      const usesOf = new Map([...decls].map(([name, row]) => [name, decodeUses(row.uses_json)]));
      // Every name a declaration could reach: a later value or delete may hide any of them.
      const values = yield* headValues(
        input.threadId,
        [...new Set([...wanted, ...decls.keys(), ...[...usesOf.values()].flat()])],
        at,
      );

      const declarations: Array<HydratedDeclaration> = [];
      const visiting = new Set<string>();
      const used = new Set<string>();
      const visit = (name: string) => {
        if (visiting.has(name)) return;
        const row = decls.get(name);
        if (row === undefined) return;
        const value = values.get(name);
        // A later value or delete under the same name hides the declaration.
        if (value !== undefined && value.commit_seq > row.commit_seq) return;
        visiting.add(name);
        for (const usedName of usesOf.get(name) ?? []) {
          used.add(usedName);
          visit(usedName);
        }
        declarations.push({
          name: row.name,
          execId: row.exec_id,
          declKind: row.decl_kind,
          source: row.source,
          sourceSha256: row.source_sha256,
        });
      };
      for (const name of wanted) visit(name);

      const missingImports = input.threadImports.filter((name) => !visiting.has(name));
      if (missingImports.length > 0) {
        return yield* oniError(
          "not_found",
          `oni:thread has no saved declaration named ${missingImports.join(", ")}.`,
          { data: { names: missingImports } },
        );
      }

      // The script's own free names, and the saved values its declarations read.
      const hydratedRows = [...new Set([...input.freeNames, ...used])].flatMap((name) => {
        const row = values.get(name);
        if (row === undefined || row.kind !== "final" || visiting.has(name)) return [];
        return [row];
      });
      const evictedNames = hydratedRows
        .filter((row) => row.blob_sha256 === null)
        .map((row) => row.name);
      if (evictedNames.length > 0) return yield* evicted(evictedNames);

      const hydratedValues: Array<HydratedValue> = [];
      const missing: Array<string> = [];
      for (const row of hydratedRows) {
        const bytes = yield* blobs.read(row.blob_sha256!).pipe(Effect.option);
        if (bytes._tag === "None") missing.push(row.name);
        else {
          hydratedValues.push({
            name: row.name,
            execId: row.exec_id,
            blobSha256: row.blob_sha256!,
            type: row.value_type,
            bytes: bytes.value,
          });
        }
      }
      if (missing.length > 0) return yield* evicted(missing);
      if (hydratedRows.length > 0) {
        const usedAt = yield* Clock.currentTimeMillis;
        yield* Effect.forEach(
          hydratedRows,
          (row) => sql`
            UPDATE code_mode_values SET used_at = ${usedAt}
            WHERE thread_id = ${input.threadId} AND exec_id = ${row.exec_id} AND seq = ${row.seq}
          `,
          { discard: true },
        );
      }
      return {
        base: {
          commitSeq: latest,
          hydrated: Object.fromEntries(
            hydratedValues.map((value) => [value.name, value.blobSha256]),
          ),
        },
        ...(fromOrdinal === undefined ? {} : { fromOrdinal }),
        values: hydratedValues,
        declarations,
        lock,
      } satisfies Hydration;
    },
    (effect) => provideServices(effect),
    Effect.catchTags({ SqlError: storageFailure("read") }),
  );

  /**
   * Keeps the thread under its compressed cap: drops blobs of unpinned non-head versions and call
   * results oldest first, then of unpinned head values least recently used first. Rows stay, so
   * a later hydration names what was evicted. Hold `blobGate`.
   */
  const evict = Effect.fn("CodeModeStateStore.evict")(function* (threadId: ThreadId) {
    const values = yield* sql<{
      readonly exec_id: ExecId;
      readonly seq: number;
      readonly commit_seq: number;
      readonly name: string;
      readonly kind: "final" | "overwritten" | "deleted";
      readonly blob_sha256: string | null;
      readonly blob_bytes: number;
      readonly pinned: number;
      readonly used_at: number;
    }>`
      SELECT exec_id, seq, commit_seq, name, kind, blob_sha256, blob_bytes, pinned, used_at
      FROM code_mode_values WHERE thread_id = ${threadId}
    `;
    const calls = yield* sql<{
      readonly exec_id: ExecId;
      readonly seq: number;
      readonly commit_seq: number;
      readonly result_blob_sha256: string | null;
      readonly blob_bytes: number;
    }>`
      SELECT exec_id, seq, commit_seq, result_blob_sha256, blob_bytes
      FROM code_mode_calls WHERE thread_id = ${threadId} AND result_blob_sha256 IS NOT NULL
    `;
    const references = new Map<string, number>();
    const sizes = new Map<string, number>();
    const reference = (sha: string | null, bytes: number) => {
      if (sha === null) return;
      references.set(sha, (references.get(sha) ?? 0) + 1);
      sizes.set(sha, bytes);
    };
    for (const row of values) reference(row.blob_sha256, row.blob_bytes);
    for (const row of calls) reference(row.result_blob_sha256, row.blob_bytes);
    let total = [...sizes.values()].reduce((sum, bytes) => sum + bytes, 0);
    if (total <= limits.threadBlobBytes) return;

    const heads = new Set(
      [
        ...headsOf(
          values.filter((row) => row.kind !== "overwritten"),
          newerFirst,
        ).values(),
      ].map((row) => `${row.exec_id}\u0000${row.seq}`),
    );
    type Candidate =
      | {
          readonly table: "values";
          readonly execId: ExecId;
          readonly seq: number;
          readonly sha: string;
        }
      | {
          readonly table: "calls";
          readonly execId: ExecId;
          readonly seq: number;
          readonly sha: string;
        };
    const oldFirst = [
      ...values
        .filter(
          (row) =>
            row.blob_sha256 !== null &&
            row.pinned === 0 &&
            !heads.has(`${row.exec_id}\u0000${row.seq}`),
        )
        .map((row) => ({
          order: [row.commit_seq, row.seq],
          candidate: {
            table: "values",
            execId: row.exec_id,
            seq: row.seq,
            sha: row.blob_sha256!,
          } as Candidate,
        })),
      ...calls.map((row) => ({
        order: [row.commit_seq, row.seq],
        candidate: {
          table: "calls",
          execId: row.exec_id,
          seq: row.seq,
          sha: row.result_blob_sha256!,
        } as Candidate,
      })),
    ]
      .toSorted((a, b) => a.order[0]! - b.order[0]! || a.order[1]! - b.order[1]!)
      .map((entry) => entry.candidate);
    const lru = values
      .filter(
        (row) =>
          row.blob_sha256 !== null &&
          row.pinned === 0 &&
          heads.has(`${row.exec_id}\u0000${row.seq}`),
      )
      .toSorted((a, b) => a.used_at - b.used_at || a.commit_seq - b.commit_seq)
      .map((row): Candidate => ({
        table: "values",
        execId: row.exec_id,
        seq: row.seq,
        sha: row.blob_sha256!,
      }));

    const chosen: Array<Candidate> = [];
    for (const candidate of [...oldFirst, ...lru]) {
      if (total <= limits.threadBlobBytes) break;
      chosen.push(candidate);
      const left = (references.get(candidate.sha) ?? 1) - 1;
      references.set(candidate.sha, left);
      if (left === 0) total -= sizes.get(candidate.sha) ?? 0;
    }
    yield* sql.withTransaction(
      Effect.forEach(
        chosen,
        (candidate) =>
          candidate.table === "values"
            ? sql`
                UPDATE code_mode_values SET blob_sha256 = NULL, blob_bytes = 0
                WHERE thread_id = ${threadId} AND exec_id = ${candidate.execId} AND seq = ${candidate.seq}
              `
            : sql`
                UPDATE code_mode_calls SET result_blob_sha256 = NULL, blob_bytes = 0
                WHERE thread_id = ${threadId} AND exec_id = ${candidate.execId} AND seq = ${candidate.seq}
              `,
        { discard: true },
      ),
    );
    yield* unlinkUnreferenced(chosen.map((candidate) => candidate.sha));
  });

  const threadDeleted = (threadId: ThreadId) =>
    sql<{ readonly deleted: number }>`
      SELECT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_threads
        WHERE thread_id = ${threadId} AND deleted_at IS NOT NULL
      ) AS deleted
    `.pipe(Effect.map(([row]) => row?.deleted === 1));

  const commit = Effect.fn("CodeModeStateStore.commit")(
    function* (input: CommitInput) {
      // A capture can land after its thread was deleted (a Stop's capture runs on): it saves nothing.
      const discarded = {
        saved: [],
        notPersisted: input.notPersisted,
        conflicts: [],
      } satisfies CommitResult;
      if (yield* threadDeleted(input.threadId)) return discarded;
      const plan = planCapture(input.values, input.base.hydrated);
      const deletedHere = new Set(
        (yield* sql<{ readonly name: string }>`
          SELECT name FROM code_mode_values
          WHERE thread_id = ${input.threadId} AND exec_id = ${input.execId} AND kind = 'deleted'
        `).map((row) => row.name),
      );
      const finals = plan.finals.filter((value) => !deletedHere.has(value.name));
      const blobBytes = new Map<string, number>();
      for (const value of [...finals, ...plan.history]) {
        if (!value.stored || blobBytes.has(value.sha256)) continue;
        blobBytes.set(value.sha256, yield* blobs.write(value.sha256, value.bytes));
      }
      const calls = input.calls.map((call) => {
        const recorded = call.result !== undefined && call.result.length <= STATE_CALL_RESULT_BYTES;
        return { call, sha: recorded ? sha256Hex(call.result!) : null };
      });
      for (const { call, sha } of calls) {
        if (sha !== null && !blobBytes.has(sha)) {
          blobBytes.set(sha, yield* blobs.write(sha, call.result!));
        }
      }
      const createdAt = yield* nowIso;
      const usedAt = yield* Clock.currentTimeMillis;

      const conflicts = yield* sql.withTransaction(
        Effect.gen(function* () {
          // Deletion's cleanup waits on the blob gate this commit holds, so this check is final.
          if (yield* threadDeleted(input.threadId)) return undefined;
          const commitSeq = yield* nextCommitSeq(input.threadId);
          const names = finals.map((value) => value.name);
          const moved =
            names.length === 0
              ? []
              : yield* sql<{ readonly name: string }>`
                  SELECT DISTINCT name FROM code_mode_values
                  WHERE thread_id = ${input.threadId} AND kind IN ('final', 'deleted')
                    AND commit_seq > ${input.base.commitSeq} AND exec_id <> ${input.execId}
                    AND name IN ${sql.in(names)}
                `;
          const pinnedNames =
            names.length === 0
              ? new Set<string>()
              : new Set(
                  [...(yield* headValues(input.threadId, names, commitSeq)).values()]
                    .filter((row) => row.pinned === 1 && row.kind === "final")
                    .map((row) => row.name),
                );
          const firstSeq =
            (yield* sql<{ readonly seq: number | null }>`
              SELECT MAX(seq) AS seq FROM code_mode_values
              WHERE thread_id = ${input.threadId} AND exec_id = ${input.execId}
            `)[0]?.seq ?? -1;
          const ordered = [...plan.history, ...finals];
          const valueRows = ordered.map((value, index) => ({
            thread_id: input.threadId,
            exec_id: input.execId,
            run_id: input.runId,
            commit_seq: commitSeq,
            seq: Math.max(firstSeq, -1) + 1 + index,
            name: value.name,
            kind: value.kind,
            blob_sha256: value.stored ? value.sha256 : null,
            blob_bytes: value.stored ? (blobBytes.get(value.sha256) ?? 0) : 0,
            value_type: value.type,
            preview: value.preview,
            line: value.line ?? null,
            col: value.col ?? null,
            size_bytes: value.bytes.length,
            pinned: value.kind === "final" && pinnedNames.has(value.name) ? 1 : 0,
            used_at: usedAt,
            created_at: createdAt,
          }));
          if (valueRows.length > 0) {
            if (pinnedNames.size > 0) {
              yield* sql`
                UPDATE code_mode_values SET pinned = 0
                WHERE thread_id = ${input.threadId} AND name IN ${sql.in([...pinnedNames])}
              `;
            }
            yield* Effect.forEach(
              Arr.chunksOf(valueRows, INSERT_CHUNK_ROWS),
              (rows) => sql`INSERT INTO code_mode_values ${sql.insert(rows)}`,
              { discard: true },
            );
          }

          const currentDecls = yield* headDecls(input.threadId, commitSeq);
          const declRows = input.declarations
            .map((decl) => ({ decl, sha: sha256Hex(decl.source) }))
            .filter(({ decl, sha }) => currentDecls.get(decl.name)?.source_sha256 !== sha)
            .map(({ decl, sha }) => ({
              thread_id: input.threadId,
              exec_id: input.execId,
              run_id: input.runId,
              commit_seq: commitSeq,
              name: decl.name,
              decl_kind: decl.declKind,
              source: decl.source,
              source_sha256: sha,
              uses_json: encodeUses([...new Set(decl.uses)].toSorted()),
              created_at: createdAt,
            }));
          if (declRows.length > 0) {
            yield* Effect.forEach(
              Arr.chunksOf(declRows, INSERT_CHUNK_ROWS),
              (rows) => sql`INSERT OR REPLACE INTO code_mode_decls ${sql.insert(rows)}`,
              { discard: true },
            );
          }

          const callRows = calls.map(({ call, sha }) => ({
            thread_id: input.threadId,
            exec_id: input.execId,
            run_id: input.runId,
            commit_seq: commitSeq,
            seq: call.seq,
            op: call.op,
            status: call.status,
            result_blob_sha256: sha,
            blob_bytes: sha === null ? 0 : (blobBytes.get(sha) ?? 0),
            size_bytes: call.result?.length ?? 0,
            started_at: DateTime.formatIso(DateTime.makeUnsafe(call.startedAt)),
            completed_at: DateTime.formatIso(DateTime.makeUnsafe(call.completedAt)),
          }));
          if (callRows.length > 0) {
            yield* Effect.forEach(
              Arr.chunksOf(callRows, INSERT_CHUNK_ROWS),
              (rows) => sql`INSERT OR REPLACE INTO code_mode_calls ${sql.insert(rows)}`,
              { discard: true },
            );
          }

          const lock = new Map(
            (yield* lockOf(input.threadId)).map((entry) => [entry.name, entry] as const),
          );
          const packageRows = input.packages
            .filter((entry) => {
              const current = lock.get(entry.name);
              return current?.version !== entry.version || current.integrity !== entry.integrity;
            })
            .map((entry) => ({
              thread_id: input.threadId,
              exec_id: input.execId,
              run_id: input.runId,
              commit_seq: commitSeq,
              name: entry.name,
              version: entry.version,
              integrity: entry.integrity,
              resolved_at: createdAt,
            }));
          if (packageRows.length > 0) {
            yield* Effect.forEach(
              Arr.chunksOf(packageRows, INSERT_CHUNK_ROWS),
              (rows) => sql`INSERT OR REPLACE INTO code_mode_packages ${sql.insert(rows)}`,
              { discard: true },
            );
          }
          return moved.map((row) => row.name);
        }),
      );
      if (conflicts === undefined) {
        yield* unlinkUnreferenced([...blobBytes.keys()]);
        return discarded;
      }
      yield* evict(input.threadId);

      const notPersisted: Record<string, string> = { ...input.notPersisted };
      for (const value of finals) if (!value.stored) notPersisted[value.name] = "too_large";
      return {
        saved: [
          ...new Set([
            ...finals.filter((value) => value.stored).map((value) => value.name),
            ...input.declarations.map((decl) => decl.name),
          ]),
        ].toSorted(),
        notPersisted,
        conflicts: conflicts.toSorted(),
      } satisfies CommitResult;
    },
    (effect) => provideServices(effect),
    blobGate.withPermits(1),
    Effect.catchTags({
      SqlError: storageFailure("saved"),
      PlatformError: storageFailure("saved"),
    }),
  );

  const list = Effect.fn("CodeModeStateStore.list")(
    function* (threadId: ThreadId) {
      return (yield* allHeadValues(threadId))
        .map((row): SavedValue => ({
          name: row.name,
          type: row.value_type,
          size: row.size_bytes,
          exec: row.exec_id,
          pinned: row.pinned === 1,
        }))
        .toSorted((a, b) => a.name.localeCompare(b.name));
    },
    Effect.catchTags({ SqlError: storageFailure("read") }),
  );

  const history = Effect.fn("CodeModeStateStore.history")(
    function* (threadId: ThreadId, name: string, limit: number) {
      const rows = yield* sql<{
        readonly exec_id: ExecId;
        readonly seq: number;
        readonly commit_seq: number;
        readonly kind: "final" | "overwritten";
        readonly line: number | null;
        readonly col: number | null;
        readonly value_type: string;
        readonly size_bytes: number;
        readonly preview: string;
      }>`
        SELECT exec_id, seq, commit_seq, kind, line, col, value_type, size_bytes, preview
        FROM code_mode_values
        WHERE thread_id = ${threadId} AND name = ${name} AND kind IN ('final', 'overwritten')
        ORDER BY commit_seq DESC, seq DESC
        LIMIT ${Math.max(1, Math.min(limit, 500))}
      `;
      return rows.map((row): ValueVersion => ({
        exec: row.exec_id,
        seq: row.seq,
        kind: row.kind,
        line: row.line,
        col: row.col,
        type: row.value_type,
        size: row.size_bytes,
        preview: row.preview,
      }));
    },
    Effect.catchTags({ SqlError: storageFailure("read") }),
  );

  const get = Effect.fn("CodeModeStateStore.get")(
    function* (
      threadId: ThreadId,
      name: string,
      at?: { readonly execId?: ExecId | undefined; readonly seq?: number | undefined },
    ) {
      const rows = yield* sql<{
        readonly exec_id: ExecId;
        readonly seq: number;
        readonly commit_seq: number;
        readonly kind: "final" | "overwritten" | "deleted";
        readonly blob_sha256: string | null;
        readonly value_type: string;
      }>`
        SELECT exec_id, seq, commit_seq, kind, blob_sha256, value_type FROM code_mode_values
        WHERE thread_id = ${threadId} AND name = ${name}
        ORDER BY commit_seq DESC, seq DESC
      `;
      const row =
        at?.execId === undefined && at?.seq === undefined
          ? rows.find((candidate) => candidate.kind !== "overwritten")
          : rows.find(
              (candidate) =>
                candidate.kind !== "deleted" &&
                (at.execId === undefined || candidate.exec_id === at.execId) &&
                (at.seq === undefined || candidate.seq === at.seq),
            );
      if (row === undefined || row.kind === "deleted") {
        return yield* oniError("not_found", `No saved value named ${name}.`, {
          data: { name, ...at },
        });
      }
      if (row.blob_sha256 === null) return yield* evicted([name]);
      const bytes = yield* blobs.read(row.blob_sha256).pipe(Effect.option);
      if (bytes._tag === "None") return yield* evicted([name]);
      yield* sql`
        UPDATE code_mode_values SET used_at = ${yield* Clock.currentTimeMillis}
        WHERE thread_id = ${threadId} AND exec_id = ${row.exec_id} AND seq = ${row.seq}
      `;
      return { type: row.value_type, bytes: bytes.value };
    },
    (effect) => provideServices(effect),
    Effect.catchTags({ SqlError: storageFailure("read") }),
  );

  const remove = Effect.fn("CodeModeStateStore.remove")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly execId: ExecId;
      readonly runId: RunId;
      readonly name: string;
    }) {
      const createdAt = yield* nowIso;
      const usedAt = yield* Clock.currentTimeMillis;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          const commitSeq = yield* nextCommitSeq(input.threadId);
          const [lowest] = yield* sql<{ readonly seq: number | null }>`
            SELECT MIN(seq) AS seq FROM code_mode_values
            WHERE thread_id = ${input.threadId} AND exec_id = ${input.execId}
          `;
          // Deletes take negative seqs so the exec's own capture keeps 0, 1, 2…
          const seq = Math.min(lowest?.seq ?? 0, 0) - 1;
          yield* sql`
            INSERT INTO code_mode_values ${sql.insert({
              thread_id: input.threadId,
              exec_id: input.execId,
              run_id: input.runId,
              commit_seq: commitSeq,
              seq,
              name: input.name,
              kind: "deleted",
              blob_sha256: null,
              blob_bytes: 0,
              value_type: "deleted",
              preview: "",
              line: null,
              col: null,
              size_bytes: 0,
              pinned: 0,
              used_at: usedAt,
              created_at: createdAt,
            })}
          `;
        }),
      );
    },
    Effect.catchTags({ SqlError: storageFailure("saved") }),
  );

  const pin = Effect.fn("CodeModeStateStore.pin")(
    function* (threadId: ThreadId, name: string) {
      const head = (yield* headValues(threadId, [name], Number.MAX_SAFE_INTEGER)).get(name);
      if (head === undefined || head.kind !== "final") {
        return yield* oniError("not_found", `No saved value named ${name}.`, { data: { name } });
      }
      yield* sql`
        UPDATE code_mode_values SET pinned = 1
        WHERE thread_id = ${threadId} AND exec_id = ${head.exec_id} AND seq = ${head.seq}
      `;
    },
    Effect.catchTags({ SqlError: storageFailure("saved") }),
  );

  const callsOf = Effect.fn("CodeModeStateStore.calls")(
    function* (
      threadId: ThreadId,
      execId: ExecId,
      page: { readonly cursor?: number | undefined; readonly limit: number },
    ) {
      const limit = Math.max(1, Math.min(page.limit, 500));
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
        const known = yield* execCommitSeq(threadId, execId);
        if (known === undefined) {
          return yield* oniError("not_found", `No exec ${execId} in this thread.`, {
            reason: "exec_not_found",
            data: { execId },
          });
        }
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
      const [row] = yield* sql<{
        readonly op: string;
        readonly result_blob_sha256: string | null;
        readonly status: string;
      }>`
        SELECT op, result_blob_sha256, status FROM code_mode_calls
        WHERE thread_id = ${threadId} AND exec_id = ${execId} AND seq = ${seq}
      `;
      if (row === undefined) {
        return yield* oniError("not_found", `Exec ${execId} has no call ${seq}.`, {
          reason: "exec_not_found",
          data: { execId, seq },
        });
      }
      const notRecorded = oniError(
        "not_found",
        `The result of call ${seq} was not kept (over 2 MiB, failed or evicted).`,
        { reason: "not_recorded", data: { execId, seq, status: row.status } },
      );
      if (row.result_blob_sha256 === null) return yield* notRecorded;
      const bytes = yield* blobs.read(row.result_blob_sha256).pipe(Effect.option);
      if (bytes._tag === "None") return yield* notRecorded;
      return { op: row.op, bytes: bytes.value };
    },
    (effect) => provideServices(effect),
    Effect.catchTags({ SqlError: storageFailure("read") }),
  );

  const summary = Effect.fn("CodeModeStateStore.summary")(
    function* (threadId: ThreadId) {
      const values = yield* list(threadId);
      const decls = [...(yield* headDecls(threadId, Number.MAX_SAFE_INTEGER)).values()];
      const valueHeads = yield* headValues(
        threadId,
        decls.map((row) => row.name),
        Number.MAX_SAFE_INTEGER,
      );
      const [bytes] = yield* sql<{ readonly bytes: number | null }>`
        SELECT SUM(bytes) AS bytes FROM (
          SELECT blob_sha256, MAX(blob_bytes) AS bytes FROM code_mode_values
          WHERE thread_id = ${threadId} AND blob_sha256 IS NOT NULL GROUP BY blob_sha256
          UNION
          SELECT result_blob_sha256, MAX(blob_bytes) AS bytes FROM code_mode_calls
          WHERE thread_id = ${threadId} AND result_blob_sha256 IS NOT NULL GROUP BY result_blob_sha256
        )
      `;
      return {
        values,
        declarations: decls
          .filter((row) => (valueHeads.get(row.name)?.commit_seq ?? -1) < row.commit_seq)
          .map((row) => ({ name: row.name, exec: row.exec_id }))
          .toSorted((a, b) => a.name.localeCompare(b.name)),
        packages: (yield* lockOf(threadId)).map(({ name, version }) => ({ name, version })),
        totalBytes: bytes?.bytes ?? 0,
        ...(serverAllows === undefined
          ? {}
          : { allowedServers: yield* serverAllows.list(threadId) }),
      } satisfies ScriptStateSummary;
    },
    Effect.catchTags({ SqlError: storageFailure("read") }),
  );

  const clear = Effect.fn("CodeModeStateStore.clear")(
    function* (threadId: ThreadId) {
      // A run fork not copied yet stays empty: the clear stands in for its copy.
      yield* sql`
        INSERT OR IGNORE INTO code_mode_forks (thread_id, copied_at) VALUES (${threadId}, ${yield* nowIso})
      `;
      yield* provideServices(cleanupThreadState(threadId));
    },
    Effect.catchTags({
      SqlError: storageFailure("cleared"),
      PlatformError: storageFailure("cleared"),
    }),
  );

  const rollback = Effect.fn("CodeModeStateStore.rollback")(
    function* (threadId: ThreadId, runIds: ReadonlySet<string>) {
      if (runIds.size === 0) return;
      const runs = [...runIds];
      yield* Effect.gen(function* () {
        const shas = (yield* sql<{ readonly sha: string }>`
          SELECT blob_sha256 AS sha FROM code_mode_values
          WHERE thread_id = ${threadId} AND run_id IN ${sql.in(runs)} AND blob_sha256 IS NOT NULL
          UNION
          SELECT result_blob_sha256 AS sha FROM code_mode_calls
          WHERE thread_id = ${threadId} AND run_id IN ${sql.in(runs)}
            AND result_blob_sha256 IS NOT NULL
        `).map((row) => row.sha);
        yield* sql.withTransaction(
          Effect.forEach(
            STATE_TABLES,
            (table) =>
              sql`DELETE FROM ${sql(table)} WHERE thread_id = ${threadId} AND run_id IN ${sql.in(runs)}`,
            { discard: true },
          ),
        );
        yield* provideServices(unlinkUnreferenced(shas));
      }).pipe(blobGate.withPermits(1));
    },
    Effect.catchTags({
      SqlError: storageFailure("rolled back"),
      PlatformError: storageFailure("rolled back"),
    }),
  );

  return {
    service: CodeModeStateStore.of({
      hydrate,
      commit,
      list,
      history,
      get,
      remove,
      pin,
      calls: callsOf,
      callResult,
      summary,
      clear,
      rollback,
    }),
    copyFork,
  };
});

/** The store, plus a follower that copies a run fork's state as soon as the fork exists. */
const layerWith = (limits?: StateLimits) =>
  Layer.effect(
    CodeModeStateStore,
    Effect.gen(function* () {
      const { service, copyFork } = yield* make(limits);
      const eventSink = yield* EventSinkV2;
      const afterSequence = yield* eventSink.latestSequence();
      yield* eventSink.stream({ eventType: "thread.created", afterSequence }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "thread.created" &&
            stored.event.payload.forkedFrom?.type === "run",
        ),
        Stream.runForEach((stored) =>
          copyFork(stored.event.threadId).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("code-mode state fork copy failed", { cause }),
            ),
          ),
        ),
        Effect.forkScoped,
      );
      return service;
    }),
  );

export const layer = layerWith();
