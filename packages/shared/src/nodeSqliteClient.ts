import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";
import * as NodeWorkerThreads from "node:worker_threads";

import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { identity } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Scheduler from "effect/Scheduler";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Context from "effect/Context";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Client from "effect/sql/SqlClient";
import type { Borrower, Connection } from "effect/sql/SqlConnection";
import { SqlError, classifySqliteError } from "effect/sql/SqlError";
import * as Statement from "effect/sql/Statement";

const ATTR_DB_SYSTEM_NAME = "db.system.name";

export interface SqliteClientConfig {
  readonly filename: string;
  readonly readonly?: boolean | undefined;
  readonly spanAttributes?: Record<string, unknown> | undefined;
  /** Ignored for in-memory databases, which cannot share a second connection. */
  readonly readerWorker?: boolean | undefined;
  /** Runs the writer and WAL checkpoints off the event loop. Ignored for in-memory databases. */
  readonly writerWorker?: boolean | undefined;
  /** How long the caller's thread waits for each worker reply before going back to the event loop. */
  readonly replyWait?: Duration.Input | undefined;
}

// SqlClient masks transaction acquisition, so readOnly carries the caller's interruption policy.
const ReadOnly = Context.Reference<typeof Effect.interruptible | undefined>(
  "@onicode/shared/nodeSqliteClient/ReadOnly",
  { defaultValue: () => undefined },
);

/** Wrap the whole transaction; existing write transactions retain the writer, and writes on the reader fail as readonly. */
export const readOnly = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.uninterruptibleMask((restore) =>
    restore(Effect.provideService(effect, ReadOnly, restore)),
  );

interface Acquired {
  readonly connection: "writer" | "reader";
  readonly lockWaitMs: number;
}

interface ConnectionOwner {
  readonly fiberId: number;
  readonly name: string;
  readonly traceId?: string;
  readonly spanId?: string;
}

const connectionOwner = (fiber: Fiber.Fiber<unknown, unknown>): ConnectionOwner => {
  const current = Context.getOrUndefined(fiber.context, Tracer.ParentSpan);
  if (current?._tag !== "Span") return { fiberId: fiber.id, name: "untraced" };
  let span: Tracer.Span = current;
  while (span.name === "sqlite" || span.name === "sql.transaction") {
    const parent: Tracer.AnySpan | undefined = Option.getOrUndefined(span.parent);
    if (parent?._tag !== "Span") break;
    span = parent;
  }
  return { fiberId: fiber.id, name: span.name, traceId: span.traceId, spanId: span.spanId };
};

const annotateAcquired = (
  fiber: Fiber.Fiber<unknown, unknown>,
  acquired: Acquired | undefined,
  ownerAtWaitStart?: ConnectionOwner,
) => {
  const span = Context.getOrUndefined(fiber.context, Tracer.ParentSpan);
  if (span?._tag !== "Span" || acquired === undefined) return;
  span.attribute("db.connection", acquired.connection);
  span.attribute("db.lock_wait_ms", acquired.lockWaitMs);
  if (ownerAtWaitStart !== undefined) {
    span.attribute("db.lock_owner_at_start.fiber_id", ownerAtWaitStart.fiberId);
    span.attribute("db.lock_owner_at_start.name", ownerAtWaitStart.name);
    if (ownerAtWaitStart.traceId !== undefined) {
      span.attribute("db.lock_owner_at_start.trace_id", ownerAtWaitStart.traceId);
    }
    if (ownerAtWaitStart.spanId !== undefined) {
      span.attribute("db.lock_owner_at_start.span_id", ownerAtWaitStart.spanId);
    }
  }
};

const TransactionAcquire = Context.Reference<
  | {
      acquired?: Acquired;
      ownerAtWaitStart: ConnectionOwner | undefined;
      restore: typeof Effect.interruptible | undefined;
    }
  | undefined
>("@onicode/shared/nodeSqliteClient/TransactionAcquire", { defaultValue: () => undefined });

export class UnsupportedNodeSqliteVersionError extends Schema.TaggedError<UnsupportedNodeSqliteVersionError>()(
  "UnsupportedNodeSqliteVersionError",
  {
    nodeVersion: Schema.String,
    requirement: Schema.String,
  },
) {
  override get message(): string {
    return `Node.js ${this.nodeVersion} is missing required node:sqlite APIs. Upgrade to ${this.requirement}.`;
  }
}

export class UnsupportedNodeSqliteOperationError extends Schema.TaggedError<UnsupportedNodeSqliteOperationError>()(
  "UnsupportedNodeSqliteOperationError",
  {},
) {
  override get message(): string {
    return "Node SQLite does not support executeStream.";
  }
}

const checkNodeSqliteCompat = Effect.fn("checkNodeSqliteCompat")(function () {
  const parts = process.versions.node.split(".").map(Number);
  const major = parts[0] ?? 0;
  const minor = parts[1] ?? 0;
  // Node 23 never gained DatabaseSync.isTransaction, which the writer needs to track savepoints.
  const supported = (major === 22 && minor >= 16) || major >= 24;

  if (!supported) {
    return Effect.die(
      new UnsupportedNodeSqliteVersionError({
        nodeVersion: process.versions.node,
        requirement: "Node.js 22.16 or later 22.x, or >=24",
      }),
    );
  }
  return Effect.void;
});

// node:sqlite supplies errcode; classifySqliteError expects errno.
const classifyError = (cause: unknown, message: string, operation: string) => {
  if (
    Predicate.hasProperty(cause, "errcode") &&
    typeof cause.errcode === "number" &&
    !Predicate.hasProperty(cause, "errno")
  ) {
    Object.assign(cause, { errno: cause.errcode });
  }
  return classifySqliteError(cause, { message, operation });
};

// SQLite retains text/blob bindings until rebind or finalization; node:sqlite cannot clear them.
const LARGE_BINDING_SIZE = 64 * 1024;

const isBlob = (value: unknown): value is ArrayBufferView | ArrayBufferLike =>
  ArrayBuffer.isView(value) || NodeUtil.types.isAnyArrayBuffer(value);

const bindingSize = (value: unknown): number => {
  if (typeof value === "string") {
    return value.length;
  }
  return isBlob(value) ? value.byteLength : 0;
};

const hasLargeBinding = (params: ReadonlyArray<unknown>): boolean => {
  try {
    let size = 0;
    for (const param of params) {
      if (
        (typeof param === "object" || typeof param === "function") &&
        param !== null &&
        !isBlob(param)
      ) {
        // Named parameters may be callable objects; read data properties only to avoid invoking getters twice.
        for (const property of Object.values(Object.getOwnPropertyDescriptors(param))) {
          if (!property.enumerable) continue;
          if (!("value" in property)) return true;
          size += bindingSize(property.value);
        }
      } else {
        size += bindingSize(param);
      }
    }
    return size > LARGE_BINDING_SIZE;
  } catch {
    return true;
  }
};

// A reader refuses a database outside WAL mode with this code; retrying cannot change that.
const NOT_WAL = "ERR_SQLITE_NOT_WAL";

const ENDS_TRANSACTION = /^\s*(?:COMMIT|END|ROLLBACK)(?:\s+TRANSACTION)?\s*;?\s*$/i;
const BEGINS_TRANSACTION = /^\s*BEGIN\b/i;
const ROLLED_BACK = "The transaction was rolled back by an earlier error: ";
// A ROLLBACK or ROLLBACK TO that fails leaves writes its caller meant to undo, so the transaction
// must not commit; its statements fail until a ROLLBACK ends it.
const ROLLBACK_FAILED = "The transaction cannot commit after a rollback failed: ";
const ROLLS_BACK = /^\s*ROLLBACK\b/i;
// SQLITE_ABORT_ROLLBACK, so no caller mistakes a refused statement for the original failure.
const ROLLED_BACK_CODES = {
  code: "ERR_SQLITE_ERROR",
  errcode: 516,
  errstr: "abort due to ROLLBACK",
};
// incremental_vacuum yields one zero-column row per freed page. run() stops at the first.
// Only drain small batches: zero and overflowing counts can vacuum the entire free list.
const incrementalVacuum = /^\s*PRAGMA\s+incremental_vacuum\s*\(\s*[1-9]\d{0,3}\s*\)/i;

// Inline worker source also runs in bundles and single-executable builds without module files.
const workerSource = `
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const { replies, replied } = workerData;
// The parent may be asleep on this counter instead of in its event loop.
const reply = (message) => {
  replies.postMessage(message);
  Atomics.add(replied, 0, 1);
  Atomics.notify(replied, 0);
};
const describe = (error) => ({
  message: String(error && error.message ? error.message : error),
  code: error && error.code,
  errcode: error && error.errcode,
  errstr: error && error.errstr,
  cause: error && error.cause,
});
let db;
try {
  // A read-only open cannot be undone by SQL, unlike PRAGMA query_only.
  const next = new DatabaseSync(workerData.filename, {
    readOnly: workerData.readOnly,
    allowExtension: workerData.allowExtension,
  });
  next.exec("PRAGMA busy_timeout = 5000;");
  // Reads the header, so a file that is not a database fails here rather than on first use.
  const mode = String(next.prepare("PRAGMA journal_mode").get().journal_mode).toLowerCase();
  // Without WAL a reader's shared lock blocks the writer's commits, so refuse.
  if (workerData.requireWal && mode !== "wal") {
    throw Object.assign(new Error("database uses journal_mode " + mode + ", not wal"), { code: ${JSON.stringify(NOT_WAL)} });
  }
  db = next;
  parentPort.postMessage({ type: "ready" });
} catch (error) {
  parentPort.postMessage({ type: "unavailable", ...describe(error) });
}
const statements = new Map();
const endsTransaction = new RegExp(${JSON.stringify(ENDS_TRANSACTION.source)}, "i");
const beginsTransaction = new RegExp(${JSON.stringify(BEGINS_TRANSACTION.source)}, "i");
const rollsBack = new RegExp(${JSON.stringify(ROLLS_BACK.source)}, "i");
// Keeps the original error as the cause, so its code, such as SQLITE_FULL, still reaches the user.
const rolledBack = (error, message = ${JSON.stringify(ROLLED_BACK)}) => {
  const cause = describe(error);
  return Object.assign(new Error(message + cause.message), ${JSON.stringify(ROLLED_BACK_CODES)}, { cause });
};
// SQLite can roll back a whole transaction on an error, as SQLITE_FULL may. Later statements fail
// until the caller ends it, so none, a queued savepoint included, runs outside it.
let lost;
// The savepoints the parent deferred, with the error of one that could not open. Statements in
// such a scope fail with that error, as a direct connection never runs them, until it ends.
// Effect's release is a comment, so it only ends a scope here; SQLite keeps the savepoint, as direct.
const scopes = [];
const control = (sql) => {
  const [, verb, name] = /^(SAVEPOINT|ROLLBACK TO SAVEPOINT|-- release) (\\S+)$/.exec(sql);
  if (verb === "SAVEPOINT") {
    let error;
    try {
      db.exec(sql);
    } catch (cause) {
      error = cause;
    }
    scopes.push({ name, error });
    return;
  }
  const at = scopes.findLastIndex((scope) => scope.name === name);
  if (at === -1) return db.exec(sql);
  const target = scopes[at];
  scopes.splice(verb === "ROLLBACK TO SAVEPOINT" ? at + 1 : at);
  if (target.error === undefined) return db.exec(sql);
  // Effect saw the scope fail if it rolls back. If it releases one no statement failed in, as an
  // empty one, the failure is returned so its parent fails as on a direct connection.
  if (verb === "ROLLBACK TO SAVEPOINT") target.reported = true;
  else if (!target.reported) return target.error;
};
const prepare = (sql, cached) => {
  if (!cached) return { statement: db.prepare(sql) };
  const entry = statements.get(sql) ?? { statement: db.prepare(sql) };
  statements.delete(sql);
  if (statements.size >= workerData.prepareCacheSize) statements.delete(statements.keys().next().value);
  statements.set(sql, entry);
  return entry;
};
parentPort.on("message", (request) => {
  if (request.type === "close") {
    // Closing lets SQLite checkpoint and remove the WAL, which terminating would skip.
    try {
      if (db !== undefined) db.close();
    } catch {}
    parentPort.close();
    return;
  }
  const { id, values, raw, safeIntegers, received, savepoints, batch } = request;
  let sql = request.sql;
  let operation = "open";
  let iterator;
  let open = false;
  let atomic = false;
  try {
    if (db === undefined) throw new Error("database connection is unavailable");
    operation = "execute";
    const controlSql = sql ?? "";
    let failure;
    let released;
    for (const savepoint of savepoints) {
      if (lost !== undefined) break;
      const wasOpen = db.isTransaction;
      let error;
      try {
        // Every control runs, even after an empty scope reported its savepoint's failure.
        const releasedError = control(savepoint);
        released ??= releasedError;
      } catch (cause) {
        error = cause;
        failure ??= cause;
      }
      // A savepoint whose FTS5 flush fails, as on SQLITE_FULL, can roll back the transaction too.
      if (wasOpen && !db.isTransaction) lost = rolledBack(error ?? scopes.at(-1)?.error);
      else if (error !== undefined && db.isTransaction && rollsBack.test(savepoint)) {
        lost = rolledBack(error, ${JSON.stringify(ROLLBACK_FAILED)});
      }
    }
    if (lost !== undefined && db.isTransaction) {
      if (!rollsBack.test(controlSql) || !endsTransaction.test(controlSql)) throw lost;
    } else if (lost !== undefined && !beginsTransaction.test(controlSql)) {
      const error = lost;
      if (!endsTransaction.test(controlSql)) throw error;
      lost = undefined;
      // Nothing is left to roll back, but a commit must not report the lost writes as saved.
      if (/^\\s*ROLLBACK/i.test(controlSql)) return reply({ id, rows: [] });
      throw error;
    }
    lost = undefined;
    // A transaction's end still runs, so a failed control cannot keep it open.
    if (!endsTransaction.test(controlSql)) {
      // A caller's release is not queued, since it can commit, but ends its scopes here too.
      const release = /^\\s*RELEASE\\s+(?:SAVEPOINT\\s+)?(effect_sql_\\d+)\\s*;?\\s*$/i.exec(controlSql);
      const at = release === null ? -1 : scopes.findLastIndex((scope) => scope.name === release[1]);
      if (at !== -1) {
        scopes.splice(at);
      } else if (release === null) {
        const failed = scopes.filter((scope) => scope.error !== undefined);
        for (const scope of failed) scope.reported = true;
        failure ??= released ?? failed.at(-1)?.error;
      }
      if (failure !== undefined) throw failure;
    }
    open = db.isTransaction;
    if (request.atomic) {
      db.exec("BEGIN IMMEDIATE");
      atomic = true;
    }
    const canceled = () => workerData.readOnly && Atomics.load(received, 1);
    let rows = [];
    let bytes = 0;
    let pendingBatch = false;
    const counts = batch ? [] : undefined;
    for (const query of batch ?? [request]) {
      sql = query.sql;
      operation = "prepare";
      const entry = prepare(sql, query.cached);
      const { statement } = entry;
      operation = "execute";
      entry.hasRows ??= statement.columns().length > 0 || ${incrementalVacuum}.test(sql);
      if (!entry.hasRows) {
        // A discarded result is read as BigInt: see the same line in the in-process client.
        statement.setReadBigInts(!raw || safeIntegers);
        const result = statement.run(...query.params);
        if (raw) rows = result;
        counts?.push(0);
        continue;
      }
      // A sort or aggregate can scan the entire table before yielding its first row.
      if (canceled()) break;
      statement.setReadBigInts(safeIntegers);
      let count = 0;
      // Node 23.11 returns objects and has no array mode. Atomic batches use objects.
      if (values || statement.setReturnArrays) statement.setReturnArrays(values ?? false);
      iterator = statement.iterate(...query.params);
      for (const row of iterator) {
        let rowBytes = 0;
        for (const key in row) {
          const value = row[key];
          rowBytes += typeof value === "string" ? value.length * 2
            : ArrayBuffer.isView(value) ? value.byteLength : 8;
        }
        if (rows.length > 0 && (rows.length >= 16384 || bytes + rowBytes > 8 * 1024 * 1024)) {
          // Build the next batch during receipt, but allow only one unacknowledged message.
          if (pendingBatch) Atomics.wait(received, 0, 0);
          if (canceled()) break;
          Atomics.store(received, 0, 0);
          reply({ id, rows, more: true });
          rows = [];
          bytes = 0;
          pendingBatch = true;
        }
        rows.push(row);
        count++;
        bytes += rowBytes;
      }
      counts?.push(count);
    }
    if (pendingBatch) Atomics.wait(received, 0, 0);
    if (atomic) {
      db.exec("COMMIT");
      atomic = false;
    }
    if (counts) reply({ id, rows, counts });
    else reply({ id, rows: canceled() ? [] : rows });
  } catch (error) {
    const transaction = db !== undefined && db.isTransaction;
    const failedSql = sql ?? "";
    if (transaction && rollsBack.test(failedSql)) lost ??= rolledBack(error, ${JSON.stringify(ROLLBACK_FAILED)});
    else if (open && !transaction && !endsTransaction.test(failedSql)) lost = rolledBack(error);
    // A step that throws leaves its statement active; an active write blocks every later COMMIT.
    try {
      iterator?.return();
    } catch {}
    if (atomic && db.isTransaction !== false) {
      // Never lend a connection with a failed rollback to another writer.
      try {
        db.exec("ROLLBACK");
      } catch (rollback) {
        // Older node:sqlite versions lack isTransaction, and SQLite can roll back on its own.
        if (!/no transaction is active/i.test(rollback.message)) {
          try { db.close(); } catch {}
          db = undefined;
          parentPort.close();
        }
      }
    }
    // A failed iterator can report its previous SQLite error when the statement is reused.
    statements.delete(sql);
    reply({ id, error: { operation, ...describe(error), transaction } });
  } finally {
    if (db !== undefined && !db.isTransaction) scopes.length = 0;
  }
});
`;

const workerClients = new WeakSet<Client.SqlClient>();
const AtomicWrite = Context.Reference<boolean>("@onicode/shared/nodeSqliteClient/AtomicWrite", {
  defaultValue: () => false,
});

/** Hold one writer reservation across a failed batch and any ordered retries. */
export const withAtomicBatches = Effect.fn("SqliteClient.withAtomicBatches")(function* <A, E, R>(
  sql: Client.SqlClient,
  use: (batch: Client.SqlClient["batch"]) => Effect.Effect<A, E, R>,
) {
  if (
    !workerClients.has(sql) ||
    (yield* ReadOnly) ||
    Option.isSome(yield* Effect.serviceOption(sql.transactionService))
  ) {
    return yield* sql.withTransaction(
      Effect.suspend(() => use((statements) => sql.withTransaction(sql.batch(statements)))),
    );
  }
  // The worker owns BEGIN/COMMIT. Bind only the submitted batches to the
  // reservation so the caller cannot run other SQL outside their transactions.
  return yield* Effect.scoped(
    Effect.flatMap(sql.reserve, (connection) =>
      use((statements) =>
        sql
          .batch(statements)
          .pipe(
            Effect.provideService(sql.transactionService, [connection, 0]),
            Effect.provideService(AtomicWrite, true),
          ),
      ),
    ),
  );
});

interface WorkerStatement {
  readonly sql: string;
  readonly params: ReadonlyArray<unknown>;
  readonly cached: boolean;
}

type WorkerRequest =
  | (WorkerStatement & { readonly values: boolean; readonly raw: boolean })
  | { readonly batch: ReadonlyArray<WorkerStatement>; readonly atomic?: boolean };

interface WorkerFailure {
  readonly message: string;
  /** Whether the worker's connection is still in a transaction after the failure. */
  readonly transaction?: boolean;
  readonly code?: unknown;
  readonly errcode?: unknown;
  readonly errstr?: unknown;
  readonly cause?: unknown;
}

type WorkerStartup =
  | { readonly type: "ready" }
  | ({ readonly type: "unavailable" } & WorkerFailure);

type WorkerReply =
  | {
      readonly id: number;
      readonly rows: ReadonlyArray<any>;
      readonly more?: boolean;
      readonly counts?: ReadonlyArray<number>;
    }
  | {
      readonly id: number;
      readonly error: WorkerFailure & { readonly operation: "open" | "prepare" | "execute" };
    };

const workerFailureMessages = {
  open: "Failed to open database",
  prepare: "Failed to prepare statement",
  execute: "Failed to execute statement",
} as const;

const failed = (cause: unknown, message: string, operation: string) =>
  new SqlError({ reason: classifyError(cause, message, operation) });

const failedWith = (
  { message, code, errcode, errstr, cause }: WorkerFailure,
  operation: keyof typeof workerFailureMessages,
) =>
  failed(
    Object.assign(new Error(message, { cause }), { code, errcode, errstr }),
    workerFailureMessages[operation],
    operation,
  );

const isRollback = (sql: string) => ROLLS_BACK.test(sql) && ENDS_TRANSACTION.test(sql);
// Connections a failed ROLLBACK left in a transaction; their next user retries it first, or any
// write would join a transaction that never ends.
const rollbackPending = new WeakSet<Connection>();
const settleRollback = (connection: Connection, sql: string, transaction: boolean) => {
  if (!isRollback(sql)) return;
  if (transaction) rollbackPending.add(connection);
  else rollbackPending.delete(connection);
};

// Read-transaction cleanup succeeds after worker exit because it can no longer change anything.
const endsReadTransaction = (sql: string) => /^\s*ROLLBACK\b|^\s*COMMIT\b/i.test(sql);

// WAL readers run concurrently; one worker serialized every read behind the slowest transaction.
const READER_POOL_SIZE = 4;
// Most statements finish in microseconds, but a reply that needs an event-loop turn makes a busy
// loop hold a transaction and its lock for seconds. The caller's thread waits this long for each
// reply instead; a slower statement still leaves the loop free. Readers wait less, because the
// loop could be handing statements to the other readers meanwhile.
const WRITER_REPLY_WAIT = Duration.millis(1);
const READER_REPLY_WAIT = Duration.micros(250n);
const READER_STARTUP_TIMEOUT = Duration.seconds(10);
const READER_RETRY_DELAY = Duration.seconds(1);
const READER_RETRY_MAX_DELAY = Duration.minutes(1);

// Bind transactions to one worker; fail after its exit instead of resuming outside the transaction on a replacement.
const makeWorkerConnection = Effect.fnUntraced(function* (options: {
  readonly filename: string;
  readonly role: "reader" | "writer";
  readonly readOnly: boolean;
  readonly replyWait: Duration.Input | undefined;
  readonly onReply?: () => void;
}) {
  const label = options.role === "reader" ? "Database reader" : "Database writer";
  const readOnly = options.readOnly;
  const replyWaitMs = Duration.toMillis(
    options.replyWait === undefined
      ? options.role === "reader"
        ? READER_REPLY_WAIT
        : WRITER_REPLY_WAIT
      : Duration.fromInputUnsafe(options.replyWait),
  );
  let current:
    | {
        readonly worker: NodeWorkerThreads.Worker;
        readonly connection: Connection;
        readonly started: Promise<WorkerStartup>;
      }
    | undefined;
  let nextRequestId = 0;
  // Savepoint statements wait in order for the next statement, so nested jobs need no worker
  // round trip; the worker runs them first and tracks which ones opened.
  const pendingSavepoints: string[] = [];
  // A replacement writer would lose the pragmas callers set on it, such as foreign_keys.
  let writerStopped: string | undefined;

  const start = () => {
    // Replies need a port of their own: a Worker cannot be read synchronously.
    const { port1: replies, port2 } = new NodeWorkerThreads.MessageChannel();
    const replied = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    const worker = new NodeWorkerThreads.Worker(workerSource, {
      eval: true,
      workerData: {
        filename: options.filename,
        readOnly,
        requireWal: options.role === "reader",
        allowExtension: false,
        prepareCacheSize: 200,
        replies: port2,
        replied,
      },
      transferList: [port2],
    });
    let announce: (startup: WorkerStartup) => void = () => {};
    const started = new Promise<WorkerStartup>((resolve) => {
      announce = resolve;
    });
    let stoppedMessage: string | undefined;
    const pending = new Map<
      number,
      {
        readonly endsTransaction: boolean;
        readonly received: Int32Array;
        readonly rows: Array<unknown>;
        readonly resume: (reply: WorkerReply) => void;
      }
    >();
    const stop = (message: string) => {
      stoppedMessage = message;
      if (options.role === "writer") writerStopped = message;
      announce({ type: "unavailable", message });
      if (current?.worker === worker) current = undefined;
      // The exit can overtake replies sent just before it. Their callers resume synchronously, so the
      // worker must already look stopped, or a closing scope would wait for this exit again.
      for (
        let next = NodeWorkerThreads.receiveMessageOnPort(replies);
        next !== undefined;
        next = NodeWorkerThreads.receiveMessageOnPort(replies)
      ) {
        receive(next.message);
      }
      replies.close();
      for (const [id, request] of pending) {
        request.resume(
          request.endsTransaction
            ? { id, rows: [] }
            : { id, error: { operation: "execute", message } },
        );
      }
      pending.clear();
    };
    worker.on("message", (startup: WorkerStartup) => {
      announce(startup);
      if (pending.size === 0) worker.unref();
    });
    const receive = (reply: WorkerReply) => {
      const request = pending.get(reply.id);
      if (request === undefined) return;
      if ("rows" in reply && reply.more) {
        for (const row of reply.rows) request.rows.push(row);
        Atomics.store(request.received, 0, 1);
        Atomics.notify(request.received, 0);
        return;
      }
      pending.delete(reply.id);
      if (pending.size === 0) worker.unref();
      options.onReply?.();
      if ("rows" in reply && request.rows.length > 0) {
        for (const row of reply.rows) request.rows.push(row);
        request.resume({ ...reply, rows: request.rows });
      } else {
        request.resume(reply);
      }
    };
    replies.on("message", receive);
    // The worker's own ref keeps the loop alive while a request is pending.
    replies.unref();
    worker.on("error", (cause) =>
      stop(`${label} failed: ${cause instanceof Error ? cause.message : String(cause)}`),
    );
    worker.on("exit", (code) => stop(`${label} exited with code ${code}`));

    const request = (input: WorkerRequest) =>
      Effect.withFiber<ReadonlyArray<any>, SqlError>((fiber) => {
        // A COMMIT that never reached a writer must fail; only its ROLLBACK is moot.
        const endsTransaction =
          "sql" in input &&
          (readOnly ? endsReadTransaction(input.sql) : /^\s*ROLLBACK\b/i.test(input.sql));
        const safeIntegers = Boolean(Context.get(fiber.context, Client.SafeIntegers));
        const reply = Effect.callback<ReadonlyArray<any>, SqlError>((resume) => {
          // Checked beside the post: the worker can stop while the fiber yields, and a post to it is dropped.
          if (stoppedMessage !== undefined) {
            resume(
              endsTransaction
                ? Effect.succeed([])
                : Effect.fail(failedWith({ message: stoppedMessage }, "execute")),
            );
            return;
          }
          const id = nextRequestId++;
          // A late batch acknowledgment in slot 0 must not clear the cancellation flag in slot 1.
          const received = new Int32Array(new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT));
          const cached = "sql" in input && input.cached && !hasLargeBinding(input.params);
          // Every post carries the queue, COMMIT too, so no savepoint outlives the statements after it.
          const message = {
            id,
            safeIntegers,
            ...input,
            cached,
            received,
            savepoints: [...pendingSavepoints],
          };
          const seen = replyWaitMs > 0 ? Atomics.load(replied, 0) : 0;
          try {
            // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
            worker.postMessage(message);
          } catch (cause) {
            // An uncloneable binding never reaches the worker, so nothing may wait for its reply.
            resume(Effect.fail(failed(cause, workerFailureMessages.execute, "execute")));
            return;
          }
          // An unsent savepoint must stay queued, or its rollback would target an older sibling's.
          pendingSavepoints.length = 0;
          // Replies arrive on the event loop or in the drain below, so registering after the post is safe.
          pending.set(id, {
            endsTransaction,
            received,
            rows: [],
            resume: (reply) => {
              if ("sql" in input) {
                settleRollback(
                  connection,
                  input.sql,
                  "error" in reply && !!reply.error.transaction,
                );
              }
              if ("error" in reply) {
                return resume(Effect.fail(failedWith(reply.error, reply.error.operation)));
              }
              if (!reply.counts) {
                return resume(Effect.succeed(reply.rows));
              }
              let offset = 0;
              return resume(
                Effect.succeed(
                  reply.counts.map((count) => {
                    const rows = reply.rows.slice(offset, offset + count);
                    offset += count;
                    return rows;
                  }),
                ),
              );
            },
          });
          if (pending.size === 1) worker.ref();
          if (replyWaitMs > 0 && Atomics.wait(replied, 0, seen, replyWaitMs) !== "timed-out") {
            for (
              let next = NodeWorkerThreads.receiveMessageOnPort(replies);
              next !== undefined;
              next = NodeWorkerThreads.receiveMessageOnPort(replies)
            ) {
              receive(next.message);
            }
          }
          if (options.role === "writer") return;
          return Effect.sync(() => {
            Atomics.store(received, 1, 1);
          });
        });
        // A posted write runs to the end, as it did on the event loop; the caller and its lock
        // must not move on while the worker is still applying it. Reads stay cancellable.
        return options.role === "writer" ? Effect.uninterruptible(reply) : reply;
      });

    const connection = identity<Connection>({
      execute(sql, params, rowTransform) {
        const effect = request({ sql, params, cached: true, values: false, raw: false });
        return rowTransform ? Effect.map(effect, rowTransform) : effect;
      },
      ...(options.role === "writer" && {
        // SqlClient.batch already owns a span for the group.
        executeBatch: Effect.fnUntraced(function* (statements) {
          if (yield* AtomicWrite) {
            const batch = statements.map(([sql, params]) => ({
              sql,
              params,
              cached: !hasLargeBinding(params),
            }));
            return yield* request({ batch, atomic: true });
          }
          let batch: WorkerStatement[] = [];
          const groups = [batch];
          let hasLarge = false;
          for (const [sql, params] of statements) {
            const large = hasLargeBinding(params);
            // Avoid cloning multiple large snapshots in one synchronous postMessage.
            if (large && hasLarge) {
              batch = [];
              groups.push(batch);
            }
            batch.push({ sql, params, cached: !large });
            hasLarge ||= large;
          }
          if (groups.length === 1) return yield* request({ batch });
          const results = yield* Effect.forEach(groups, (group) => request({ batch: group }));
          return results.flat();
        }),
      }),
      executeRaw(sql, params) {
        return request({ sql, params, cached: true, values: false, raw: true });
      },
      executeValues(sql, params) {
        return request({ sql, params, cached: true, values: true, raw: false });
      },
      executeValuesUnprepared(sql, params) {
        return request({ sql, params: params ?? [], cached: false, values: true, raw: false });
      },
      executeUnprepared(sql, params, rowTransform) {
        // Read snapshots need deferred BEGIN; readonly connections reject IMMEDIATE and EXCLUSIVE.
        const statement = readOnly && /^\s*BEGIN\b/i.test(sql) ? "BEGIN" : sql;
        const effect = Effect.suspend(() => {
          const savepoint = /^(SAVEPOINT|ROLLBACK TO SAVEPOINT|-- release) (effect_sql_\d+)$/.exec(
            statement,
          );
          // Only the writer queues savepoints, and only its worker needs their release.
          if (readOnly && savepoint?.[1] === "-- release") return Effect.succeed([]);
          if (!readOnly && savepoint !== null) {
            pendingSavepoints.push(statement);
            return Effect.succeed([]);
          }
          return request({
            sql: statement,
            params: params ?? [],
            cached: false,
            values: false,
            raw: false,
          });
        });
        return rowTransform ? Effect.map(effect, rowTransform) : effect;
      },
      executeStream(_sql, _params) {
        return Stream.die(new UnsupportedNodeSqliteOperationError());
      },
    });
    current = { worker, connection, started };
    return current;
  };

  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      const open = current;
      if (open === undefined) return;
      if (options.role === "writer") {
        await new Promise<void>((resolve) => {
          open.worker.once("exit", () => resolve());
          open.worker.ref();
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
          open.worker.postMessage({ type: "close" });
        });
      }
      await open.worker.terminate();
    }),
  );

  const retire = (worker: NodeWorkerThreads.Worker) => {
    if (current?.worker === worker) current = undefined;
    void worker.terminate();
  };

  return Effect.suspend((): Effect.Effect<Connection, SqlError> => {
    if (current === undefined && writerStopped !== undefined) {
      return Effect.fail(failedWith({ message: writerStopped }, "execute"));
    }
    let entry: NonNullable<typeof current>;
    try {
      entry = current ?? start();
    } catch (cause) {
      return Effect.fail(failed(cause, workerFailureMessages.open, "open"));
    }
    const started = Effect.promise(() => entry.started);
    return Effect.flatMap(
      Effect.withFiber((fiber) => {
        const restore = Context.get(fiber.context, ReadOnly) ?? identity;
        // Readers fall back to the writer; the writer has no fallback, so a slow disk only delays it.
        return restore(
          options.role === "reader"
            ? Effect.timeoutOption(started, READER_STARTUP_TIMEOUT)
            : Effect.asSome(started),
        );
      }),
      (startup): Effect.Effect<Connection, SqlError> => {
        const outcome = Option.getOrUndefined(startup);
        if (outcome?.type === "ready") {
          // A late ready event must not hand out a worker retired by another acquire timeout.
          return current === entry
            ? Effect.succeed(entry.connection)
            : Effect.fail(failedWith({ message: `${label} stopped while starting` }, "open"));
        }
        retire(entry.worker);
        return Effect.fail(
          failedWith(
            outcome ?? {
              message: `${label} did not open the database within ${Duration.toMillis(READER_STARTUP_TIMEOUT)} ms`,
            },
            "open",
          ),
        );
      },
    );
  });
});

const startFailure = (error: SqlError) => {
  const cause = error.reason.cause;
  return {
    reason: cause instanceof Error ? cause.message : error.message,
    permanent: Predicate.hasProperty(cause, "code") && cause.code === NOT_WAL,
  };
};

// A reader that cannot start turns off the whole pool, so routing never picks a dead slot, until
// one background retry starts it again.
const makeReader = Effect.fnUntraced(function* (
  filename: string,
  replyWait: Duration.Input | undefined,
  pool: { unavailable: boolean },
) {
  const acquire = yield* makeWorkerConnection({
    filename,
    role: "reader",
    readOnly: true,
    replyWait,
  });
  const scope = yield* Effect.scope;
  const context = yield* Effect.context<never>();

  const recover = (delay: Duration.Duration): Effect.Effect<void> =>
    Effect.sleep(delay).pipe(
      Effect.andThen(acquire),
      Effect.matchEffect({
        onSuccess: () =>
          Effect.suspend(() => {
            pool.unavailable = false;
            return Effect.logInfo(
              "SQLite reader worker available again; reads use the reader workers",
            );
          }),
        onFailure: (error) => {
          const { reason, permanent } = startFailure(error);
          return permanent
            ? Effect.logInfo(
                "SQLite reader worker retries stopped permanently; reads use the writer",
                { reason },
              )
            : recover(Duration.min(Duration.times(delay, 2), READER_RETRY_MAX_DELAY));
        },
      }),
    );

  return Effect.suspend((): Effect.Effect<Connection | undefined> =>
    pool.unavailable
      ? Effect.undefined
      : acquire.pipe(
          Effect.map((connection) => (pool.unavailable ? undefined : connection)),
          Effect.catch((error) => {
            if (pool.unavailable) return Effect.undefined;
            pool.unavailable = true;
            const { reason, permanent } = startFailure(error);
            // Pool state belongs to the client: never log or retry with the failed read's services.
            return Effect.logWarning("SQLite reader worker unavailable; reads use the writer", {
              reason,
            }).pipe(
              Effect.andThen(
                permanent ? Effect.void : Effect.forkIn(recover(READER_RETRY_DELAY), scope),
              ),
              Effect.updateContext((_: Context.Context<never>) => context),
              Effect.as(undefined),
            );
          }),
        ),
  );
});

// A checkpoint copies WAL pages into the database and syncs it. On the writer's thread every
// write would wait for that sync, so a second connection checkpoints beside the writes.
const CHECKPOINT_FRAMES = 1000;
const CHECKPOINT_IDLE_MS = 100;
const CHECKPOINT_NOTIFY_MS = 50;
// If checkpoints fall behind constant writes, the writer checkpoints itself, delaying writes only.
const WRITER_BACKSTOP_FRAMES = 10_000;

const checkpointWorkerSource = `
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
let db;
let frames;
let passive;
let idle;
const check = (force) => {
  if (db === undefined) {
    db = new DatabaseSync(workerData.filename);
    db.exec("PRAGMA busy_timeout = 5000;");
    // macOS requires F_FULLFSYNC to flush the drive cache.
    db.exec("PRAGMA checkpoint_fullfsync = ON;");
    frames = db.prepare("PRAGMA wal_checkpoint(NOOP)");
    passive = db.prepare("PRAGMA wal_checkpoint(PASSIVE)");
  }
  const before = frames.get();
  let state = before;
  if (state.log - state.checkpointed >= workerData.frames || (force && state.log > state.checkpointed)) {
    passive.get();
    state = frames.get();
  }
  // The WAL restarts only once every frame is checkpointed, so catch up when writes pause.
  // A reader pinning the WAL stops progress; the next write retries instead of a timer loop.
  const progressed = !force || state.checkpointed > before.checkpointed;
  if (state.log > state.checkpointed && progressed) {
    idle = setTimeout(() => run(true), workerData.idleMs);
  }
  parentPort.postMessage({ type: "checked", log: state.log, checkpointed: state.checkpointed });
};
const run = (force) => {
  clearTimeout(idle);
  try {
    check(force);
  } catch (error) {
    parentPort.postMessage({ type: "failed", message: String(error && error.message ? error.message : error) });
  }
};
parentPort.on("message", () => run(false));
`;

const sqliteVersion = () => {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  try {
    return String(db.prepare("SELECT sqlite_version() AS version").get()?.version);
  } finally {
    db.close();
  }
};

// Returns the writer's per-statement notification, or undefined when the writer checkpoints alone.
const startCheckpointWorker = Effect.fnUntraced(function* (filename: string) {
  const warn = (reason: string) =>
    Effect.logWarning("SQLite checkpoint worker unavailable; the writer checkpoints its own WAL", {
      reason,
    });
  const version = sqliteVersion();
  const [major = 0, minor = 0] = version.split(".").map(Number);
  // Older SQLite treats NOOP as PASSIVE, so counting frames would checkpoint on every write.
  if (major < 3 || (major === 3 && minor < 51)) {
    yield* warn(`SQLite ${version} has no NOOP checkpoint`);
    return undefined;
  }
  const started = Result.try(
    () =>
      new NodeWorkerThreads.Worker(checkpointWorkerSource, {
        eval: true,
        workerData: { filename, frames: CHECKPOINT_FRAMES, idleMs: CHECKPOINT_IDLE_MS },
      }),
  );
  if (Result.isFailure(started)) {
    yield* warn(String(started.failure));
    return undefined;
  }
  const worker = started.success;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  let stopped = false;
  let notifyTimer: ReturnType<typeof setTimeout> | undefined;
  const clearNotifyTimer = () => {
    if (notifyTimer !== undefined) {
      clearTimeout(notifyTimer);
      notifyTimer = undefined;
    }
  };
  const stop = (reason: string) => {
    if (stopped) return;
    stopped = true;
    clearNotifyTimer();
    void worker.terminate();
    runFork(warn(reason));
  };
  worker.on("message", (message: { readonly type?: unknown; readonly message?: unknown }) => {
    if (message?.type === "failed") stop(String(message.message));
  });
  worker.on("error", (cause) => stop(cause instanceof Error ? cause.message : String(cause)));
  worker.on("exit", (code) => stop(`exited with code ${code}`));
  // A message listener refs the worker again, so unref only after adding listeners.
  worker.unref();
  yield* Effect.addFinalizer(() =>
    Effect.promise(() => {
      stopped = true;
      clearNotifyTimer();
      return worker.terminate();
    }),
  );
  return () => {
    if (stopped || notifyTimer !== undefined) return;
    // Writes in the window share one check, which also runs after the last write.
    // oxlint-disable-next-line effecttsgo/global-timers -- Called from the writer's reply callback, outside a fiber.
    const timer = setTimeout(() => {
      notifyTimer = undefined;
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
      if (!stopped) worker.postMessage(0);
    }, CHECKPOINT_NOTIFY_MS);
    timer.unref();
    notifyTimer = timer;
  };
});

const make = Effect.fn("makeWithDatabase")(function* (
  options: SqliteClientConfig,
): Effect.fn.Return<Client.SqlClient, SqlError, Scope.Scope | Reactivity.Reactivity> {
  yield* checkNodeSqliteCompat();

  const compiler = Statement.makeCompilerSqlite();
  const isFileDatabase = options.filename !== ":memory:" && options.filename !== "";

  const makeConnection = Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const db = yield* Effect.try({
      try: () =>
        new NodeSqlite.DatabaseSync(options.filename, {
          readOnly: options.readonly ?? false,
          allowExtension: false,
        }),
      catch: (cause) =>
        new SqlError({
          reason: classifyError(cause, "Failed to open database", "open"),
        }),
    });
    yield* Scope.addFinalizer(
      scope,
      Effect.try({
        try: () => db.close(),
        catch: (cause) =>
          new SqlError({
            reason: classifyError(cause, "Failed to close database", "close"),
          }),
      }).pipe(Effect.orDie),
    );
    const statementReaderCache = new WeakMap<NodeSqlite.StatementSync, boolean>();
    const hasRows = (statement: NodeSqlite.StatementSync): boolean => {
      const cached = statementReaderCache.get(statement);
      if (cached !== undefined) {
        return cached;
      }
      const value = statement.columns().length > 0 || incrementalVacuum.test(statement.sourceSQL);
      statementReaderCache.set(statement, value);
      return value;
    };

    const prepare = (sql: string) =>
      Effect.try({
        try: () => db.prepare(sql),
        catch: (cause) =>
          new SqlError({
            reason: classifyError(cause, "Failed to prepare statement", "prepare"),
          }),
      });

    const prepareCache = yield* Cache.makeWith(prepare, {
      capacity: 200,
      // A transient prepare failure must not outlive the lock or missing schema.
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.minutes(10) : Duration.zero),
    });

    const statementFor = (sql: string, params: ReadonlyArray<unknown>) =>
      hasLargeBinding(params) ? prepare(sql) : Cache.get(prepareCache, sql);

    const runStatement = (
      statement: NodeSqlite.StatementSync,
      params: ReadonlyArray<unknown>,
      mode: "rows" | "raw" | "values" = "rows",
    ) =>
      Effect.withFiber<ReadonlyArray<any>, SqlError>((fiber) => {
        let arrays = false;
        let result: Exit.Exit<ReadonlyArray<unknown>, SqlError>;
        try {
          statement.setReadBigInts(Boolean(Context.get(fiber.context, Client.SafeIntegers)));
          if (hasRows(statement)) {
            arrays = mode === "values";
            if (arrays) statement.setReturnArrays(true);
            result = Exit.succeed(statement.all(...(params as any)));
          } else {
            // `run` reports the connection's last insert rowid even for BEGIN. One above 2^53
            // throws on conversion after the statement already took effect, so a discarded
            // result is read as BigInt.
            if (mode !== "raw") statement.setReadBigInts(true);
            const value = statement.run(...(params as any));
            result = Exit.succeed(
              mode === "raw" ? (value as unknown as ReadonlyArray<unknown>) : [],
            );
          }
        } catch (cause) {
          result = Exit.fail(
            new SqlError({
              reason: classifyError(cause, "Failed to execute statement", "execute"),
            }),
          );
        }
        if (arrays) {
          try {
            statement.setReturnArrays(false);
          } catch (cause) {
            return Exit.die(
              new SqlError({
                reason: classifyError(
                  cause,
                  "Failed to reset statement result mode",
                  "resetResultMode",
                ),
              }),
            );
          }
        }
        return result;
      });

    const run = (sql: string, params: ReadonlyArray<unknown>, raw = false) =>
      Effect.flatMap(statementFor(sql, params), (statement) =>
        runStatement(statement, params, raw ? "raw" : "rows"),
      );
    const runValues = (sql: string, params: ReadonlyArray<unknown>) =>
      Effect.flatMap(statementFor(sql, params), (statement) =>
        runStatement(statement, params, "values"),
      );

    // As the writer worker does: after SQLite rolls back a whole transaction on a statement's
    // error, later statements fail until the caller ends it, so none runs outside it.
    let lost: SqlError | undefined;
    const guarded = (
      sql: string,
      effect: Effect.Effect<ReadonlyArray<any>, SqlError>,
    ): Effect.Effect<ReadonlyArray<any>, SqlError> => {
      const guardedEffect = Effect.suspend(() => {
        if (lost !== undefined && db.isTransaction) {
          if (!isRollback(sql)) return Effect.fail(lost);
        } else if (lost !== undefined && !BEGINS_TRANSACTION.test(sql)) {
          const error = lost;
          if (!ENDS_TRANSACTION.test(sql)) return Effect.fail(error);
          lost = undefined;
          return /^\s*ROLLBACK/i.test(sql) ? Effect.succeed([]) : Effect.fail(error);
        }
        lost = undefined;
        const open = db.isTransaction;
        return Effect.tapError(effect, (error) =>
          Effect.sync(() => {
            const rollbackFailed = db.isTransaction && ROLLS_BACK.test(sql);
            if (!rollbackFailed && (!open || db.isTransaction || ENDS_TRANSACTION.test(sql))) {
              return;
            }
            const cause = error.reason.cause;
            const message = cause instanceof Error ? cause.message : error.message;
            lost = failedWith(
              {
                message: (rollbackFailed ? ROLLBACK_FAILED : ROLLED_BACK) + message,
                ...ROLLED_BACK_CODES,
                cause,
              },
              "execute",
            );
          }),
        );
      });
      // Only a ROLLBACK changes whether the connection owes one; other statements skip the step.
      return isRollback(sql)
        ? Effect.ensuring(
            guardedEffect,
            Effect.sync(() => settleRollback(connection, sql, db.isTransaction)),
          )
        : guardedEffect;
    };

    const connection: Connection = identity<Connection>({
      execute(sql, params, rowTransform) {
        const effect = guarded(sql, run(sql, params));
        return rowTransform ? Effect.map(effect, rowTransform) : effect;
      },
      executeRaw(sql, params) {
        return guarded(sql, run(sql, params, true));
      },
      executeValues(sql, params) {
        return guarded(sql, runValues(sql, params));
      },
      executeValuesUnprepared(sql, params) {
        return guarded(
          sql,
          Effect.flatMap(prepare(sql), (statement) =>
            runStatement(statement, params ?? [], "values"),
          ),
        );
      },
      executeUnprepared(sql, params, rowTransform) {
        const effect = guarded(
          sql,
          prepare(sql).pipe(Effect.flatMap((statement) => runStatement(statement, params ?? []))),
        );
        return rowTransform ? Effect.map(effect, rowTransform) : effect;
      },
      executeStream(_sql, _params) {
        return Stream.die(new UnsupportedNodeSqliteOperationError());
      },
    });
    return connection;
  });

  const semaphore = yield* Semaphore.make(1);
  const writerWorker = options.writerWorker === true && isFileDatabase;
  let checkpointAfterWrite: (() => void) | undefined;
  const writerConnection: Effect.Effect<Connection, SqlError> = writerWorker
    ? yield* makeWorkerConnection({
        filename: options.filename,
        role: "writer",
        readOnly: options.readonly ?? false,
        replyWait: options.replyWait,
        onReply: () => checkpointAfterWrite?.(),
      })
    : Effect.succeed(yield* makeConnection);
  // Opening now fails the layer for a file that is not a database, not its first query.
  const opened = yield* writerConnection;
  // Started after the writer, so it stops first and the writer's close can checkpoint.
  if (writerWorker && options.readonly !== true) {
    checkpointAfterWrite = yield* startCheckpointWorker(options.filename);
    if (checkpointAfterWrite !== undefined) {
      yield* opened.executeUnprepared(
        `PRAGMA wal_autocheckpoint = ${WRITER_BACKSTOP_FRAMES}`,
        [],
        undefined,
      );
    }
  }
  const readerPool = { unavailable: false };
  const readers =
    options.readerWorker && isFileDatabase
      ? yield* Effect.forEach(Array.from({ length: READER_POOL_SIZE }), () =>
          Effect.map(
            Effect.all([
              makeReader(options.filename, options.replyWait, readerPool),
              Semaphore.make(1),
            ]),
            ([acquire, lock]) => ({
              acquire,
              lock,
              claimed: false,
            }),
          ),
        )
      : [];
  // One permit per slot, so a queued read waits for any reader, not one it picked while all were busy.
  const readerAdmission = yield* Semaphore.make(readers.length);

  interface Target {
    readonly name: Acquired["connection"];
    readonly lock: Semaphore.Semaphore;
    readonly connection: Connection;
  }
  const writer = Effect.map(writerConnection, (connection): Target => ({
    name: "writer",
    lock: semaphore,
    connection,
  }));
  let activeWriter: ConnectionOwner | undefined;
  // Callers must run route uninterruptibly and pass `claimed` a finalizer that runs `release` once.
  // Waits use the caller's `restore`, not readOnly's, which may have been captured outside a mask.
  const route = (
    claimed: (release: Effect.Effect<void>) => Effect.Effect<void>,
    restore: typeof Effect.interruptible,
  ) =>
    Effect.withFiber((fiber): Effect.Effect<Target, SqlError> => {
      if (readers.length === 0 || readerPool.unavailable || !Context.get(fiber.context, ReadOnly)) {
        return writer;
      }
      const claim = Effect.andThen(
        restore(readerAdmission.take(1)),
        Effect.suspend(() => {
          // Holding a permit leaves a slot idle; the lowest wins, so idle slots never start a worker.
          const reader = readers.find((slot) => !slot.claimed)!;
          reader.claimed = true;
          const release = Effect.andThen(
            Effect.sync(() => {
              reader.claimed = false;
            }),
            readerAdmission.release(1),
          );
          return Effect.as(claimed(release), reader);
        }),
      );
      return Effect.flatMap(
        // A scheduler yield after taking the permit must not precede its release finalizer.
        Effect.provideService(claim, Scheduler.PreventSchedulerYield, true),
        (reader) =>
          Effect.flatMap(
            Effect.provideService(reader.acquire, ReadOnly, restore),
            (readerConnection) =>
              readerConnection === undefined
                ? writer
                : Effect.succeed<Target>({
                    name: "reader",
                    lock: reader.lock,
                    connection: readerConnection,
                  }),
          ),
      );
    });

  // Runs under the connection's lock, before its next user's first statement. Checked only then,
  // since a holder's failed ROLLBACK can mark it while the next user waits.
  const finishRollback = (connection: Connection) =>
    Effect.suspend(() =>
      rollbackPending.has(connection)
        ? Effect.asVoid(connection.executeUnprepared("ROLLBACK", [], undefined))
        : Effect.void,
    );

  const acquired = (
    target: { readonly name: Acquired["connection"] },
    clock: Clock.Clock,
    start: bigint,
  ): Acquired => ({
    connection: target.name,
    lockWaitMs: Number((clock.monotonicTimeNanosUnsafe() - start) / 1000n) / 1000,
  });

  const borrower: Borrower = (use) =>
    Effect.uninterruptibleMask((restore) => {
      let release: Effect.Effect<void> = Effect.void;
      const claimed = (next: Effect.Effect<void>) =>
        Effect.sync(() => {
          release = next;
        });
      // Started before routing, so lock wait includes waiting for reader admission.
      return Effect.withFiber((fiber) => {
        const start = fiber.getRef(Clock.Clock).monotonicTimeNanosUnsafe();
        return Effect.flatMap(route(claimed, restore), (target) =>
          restore(borrowTarget(target, use, start)),
        );
      }).pipe(Effect.ensuring(Effect.suspend(() => release)));
    });
  const borrowTarget = <A, E, R>(
    target: Target,
    use: (connection: Connection) => Effect.Effect<A, E, R>,
    start: bigint,
  ): Effect.Effect<A, E | SqlError, R> =>
    Effect.withFiber((fiber) => {
      const clock = fiber.getRef(Clock.Clock);
      const ownerAtWaitStart = target.name === "writer" ? activeWriter : undefined;
      const owner = target.name === "writer" ? connectionOwner(fiber) : undefined;
      const useConnection = Effect.suspend(() => {
        if (target.name === "writer") activeWriter = owner;
        if (
          fiber.getRef(References.TracerEnabled) &&
          fiber.getRef(Statement.SpanPropagationEnabled)
        ) {
          annotateAcquired(fiber, acquired(target, clock, start), ownerAtWaitStart);
        }
        return Effect.andThen(finishRollback(target.connection), () => use(target.connection));
      });
      const useOwnedConnection =
        target.name === "writer"
          ? Effect.onExit(useConnection, () =>
              Effect.sync(() => {
                if (activeWriter === owner) activeWriter = undefined;
              }),
            )
          : useConnection;
      return target.lock.withPermits(1)(useOwnedConnection);
    });
  const claimedUntilScopeCloses = (release: Effect.Effect<void>) =>
    Effect.withFiber((fiber) =>
      Scope.addFinalizer(Context.getUnsafe(fiber.context, Scope.Scope), release),
    );
  // Started before routing, so lock wait includes waiting for reader admission.
  const transactionAcquirer = Effect.uninterruptibleMask((maskRestore) =>
    Effect.withFiber((fiber) => {
      const start = fiber.getRef(Clock.Clock).monotonicTimeNanosUnsafe();
      const pending = fiber.getRef(TransactionAcquire);
      const restore = pending?.restore ?? maskRestore;
      return Effect.flatMap(route(claimedUntilScopeCloses, restore), (target) => {
        const scope = Context.getUnsafe(fiber.context, Scope.Scope);
        const clock = fiber.getRef(Clock.Clock);
        const ownerAtWaitStart = target.name === "writer" ? activeWriter : undefined;
        const owner = target.name === "writer" ? connectionOwner(fiber) : undefined;
        const acquire = Effect.tap(restore(target.lock.take(1)), () => {
          if (target.name === "writer") activeWriter = owner;
          if (pending !== undefined) {
            pending.acquired = acquired(target, clock, start);
            pending.ownerAtWaitStart = ownerAtWaitStart;
          }
          return Scope.addFinalizer(
            scope,
            Effect.sync(() => {
              if (target.name === "writer" && activeWriter === owner) activeWriter = undefined;
            }).pipe(Effect.andThen(target.lock.release(1))),
          );
        });
        // A scheduler yield after taking the permit must not precede its release finalizer.
        return Effect.provideService(acquire, Scheduler.PreventSchedulerYield, true).pipe(
          Effect.andThen(finishRollback(target.connection)),
          Effect.as(target.connection),
        );
      });
    }),
  );

  const isNoTransactionError = (error: SqlError): boolean => {
    const cause = error.reason.cause;
    const message =
      typeof cause === "string"
        ? cause
        : Predicate.hasProperty(cause, "message") && typeof cause.message === "string"
          ? cause.message
          : "";
    return /no transaction is active/i.test(message);
  };

  const client = yield* Client.make({
    driver: "node:sqlite",
    acquirer: transactionAcquirer,
    borrower,
    compiler,
    transactionAcquirer,
    // BEGIN IMMEDIATE avoids read-then-write SQLITE_BUSY_SNAPSHOT, which busy_timeout cannot resolve.
    beginTransaction: options.readonly === true ? "BEGIN" : "BEGIN IMMEDIATE",
    // A COMMIT can fail and leave the transaction open, as on a deferred foreign key violation;
    // every later write would then join it and never commit.
    onCommitFailure: (connection) =>
      connection.executeUnprepared("ROLLBACK", [], undefined).pipe(
        Effect.asVoid,
        // SQLite may have rolled it back itself.
        Effect.catchIf(isNoTransactionError, () => Effect.void),
      ),
    // Tells the writer worker that a nested scope ended, so a savepoint that could not open stops
    // mattering. A comment, so it never commits or flushes anything a direct connection would not.
    releaseSavepoint: writerWorker ? (name) => `-- release ${name}` : undefined,
    spanAttributes: [
      ...(options.spanAttributes ? Object.entries(options.spanAttributes) : []),
      [ATTR_DB_SYSTEM_NAME, "sqlite"],
    ],
  });
  if (writerWorker && !options.readonly) workerClients.add(client);
  const withTransaction = client.withTransaction;
  return Object.assign(client, {
    withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.uninterruptibleMask((restore) => {
        // SqlClient masks setup; acquisition must preserve the caller's interruptibility.
        const pending: {
          acquired?: Acquired;
          ownerAtWaitStart: ConnectionOwner | undefined;
          restore: typeof Effect.interruptible | undefined;
        } = {
          ownerAtWaitStart: undefined,
          restore,
        };
        const body = Effect.withFiber<A, E, R>((fiber) => {
          annotateAcquired(fiber, pending.acquired, pending.ownerAtWaitStart);
          pending.restore = undefined;
          return effect;
        });
        return restore(
          withTransaction(body).pipe(Effect.provideService(TransactionAcquire, pending)),
        );
      }),
  });
});

export const layer = (config: SqliteClientConfig): Layer.Layer<Client.SqlClient, SqlError> =>
  Layer.effect(Client.SqlClient, make(config)).pipe(Layer.provide(Reactivity.layer));
