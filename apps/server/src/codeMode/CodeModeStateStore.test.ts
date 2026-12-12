// oxlint-disable effecttsgo/node-builtin-import -- lists blob files to check the store's disk state.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ExecId, RunId, ThreadId } from "@onicode/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  cleanupThreadState,
  make,
  type RecordedCall,
  sweepOrphanBlobs,
} from "./CodeModeStateStore.ts";
import { fromRecorded } from "./ops/stateOpRuns.ts";

const storeLayer = Layer.mergeAll(
  SqlitePersistence.layerMemory,
  ServerConfig.layerTest(process.cwd(), { prefix: "code-mode-call-journal" }),
).pipe(Layer.provideMerge(NodeServices.layer));

const threadId = ThreadId.make("thread-journal");
const encoder = new TextEncoder();

/** A result as the interpreter records it: tag 0 and JSON text, or tag 1 and raw bytes. */
const json = (value: unknown) => new Uint8Array([0, ...encoder.encode(JSON.stringify(value))]);

const call = (seq: number, result?: Uint8Array): RecordedCall => ({
  seq,
  op: "oni.threads.read",
  status: result === undefined ? "not_found" : "ok",
  result,
  startedAt: seq,
  completedAt: seq + 1,
});

const blobFiles = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const root = NodePath.join(config.stateDir, "code-mode-state", "blobs");
  return NodeFS.existsSync(root)
    ? NodeFS.readdirSync(root).flatMap((prefix) =>
        NodeFS.readdirSync(NodePath.join(root, prefix)).filter((name) => !name.includes(".")),
      )
    : [];
});

describe("CodeModeStateStore call journal", () => {
  it.effect("records an exec's calls, pages them and reads a result back", () =>
    Effect.gen(function* () {
      const store = yield* make();
      const execId = ExecId.make("exec-1");
      yield* store.record({
        threadId,
        execId,
        runId: RunId.make("run-1"),
        calls: [call(1, json({ id: 7 })), call(2), call(3, new Uint8Array([1, 9, 8]))],
      });
      const first = yield* store.calls(threadId, execId, { limit: 2 });
      assert.deepEqual(
        first.rows.map((row) => [row.seq, row.status, row.recorded]),
        [
          [1, "ok", true],
          [2, "not_found", false],
        ],
      );
      assert.equal(first.nextCursor, 2);
      const rest = yield* store.calls(threadId, execId, { cursor: 2, limit: 2 });
      assert.deepEqual(
        rest.rows.map((row) => row.seq),
        [3],
      );
      assert.equal(rest.nextCursor, undefined);
      const result = yield* store.callResult(threadId, execId, 1);
      assert.deepEqual(fromRecorded(result.bytes), { id: 7 });
      assert.deepEqual(
        fromRecorded((yield* store.callResult(threadId, execId, 3)).bytes),
        new Uint8Array([9, 8]),
      );
      // Older builds tagged saved-state values 2; they read as not recorded, not as a defect.
      assert.isUndefined(fromRecorded(new Uint8Array([2, 0x7b])));
      const notKept = yield* store.callResult(threadId, execId, 2).pipe(Effect.flip);
      assert.equal(notKept.reason, "not_recorded");
      // The store's scope outlives this layer's temp dir: let the write land before it goes.
      yield* store.idle;
    }).pipe(Effect.provide(storeLayer)),
  );

  it.effect("record returns while a sweep holds the blob gate; its calls read back meanwhile", () =>
    Effect.gen(function* () {
      const store = yield* make();
      const sql = yield* SqlClient.SqlClient;
      const fs = yield* FileSystem.FileSystem;
      const holding = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      yield* sweepOrphanBlobs().pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          exists: () =>
            Deferred.succeed(holding, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as(false),
            ),
        }),
        Effect.forkChild,
      );
      yield* Deferred.await(holding);
      const execId = ExecId.make("exec-gated");
      yield* store.record({
        threadId,
        execId,
        runId: RunId.make("run-1"),
        calls: [call(1, json("kept"))],
      });
      assert.deepEqual(
        (yield* store.calls(threadId, execId, { limit: 10 })).rows.map((row) => row.seq),
        [1],
      );
      assert.deepEqual(fromRecorded((yield* store.callResult(threadId, execId, 1)).bytes), "kept");
      yield* Deferred.succeed(release, undefined);
      yield* store.idle;
      const [landed] = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM code_mode_calls WHERE exec_id = ${execId}
      `;
      assert.equal(landed?.count, 1);
    }).pipe(Effect.provide(storeLayer)),
  );

  it.effect("an exec that recorded nothing is not found", () =>
    Effect.gen(function* () {
      const store = yield* make();
      const error = yield* store
        .calls(threadId, ExecId.make("exec-unknown"), { limit: 10 })
        .pipe(Effect.flip);
      assert.equal(error.reason, "exec_not_found");
    }).pipe(Effect.provide(storeLayer)),
  );

  it.effect("rollback drops a run's rows and the blobs only it held", () =>
    Effect.gen(function* () {
      const store = yield* make();
      const sql = yield* SqlClient.SqlClient;
      const shared = json("shared");
      yield* store.record({
        threadId,
        execId: ExecId.make("exec-1"),
        runId: RunId.make("run-1"),
        calls: [call(1, shared), call(2, json("only run 1"))],
      });
      yield* store.record({
        threadId,
        execId: ExecId.make("exec-2"),
        runId: RunId.make("run-2"),
        calls: [call(1, shared)],
      });
      yield* store.idle;
      assert.equal((yield* blobFiles).length, 2);
      yield* store.rollback(threadId, new Set(["run-1"]));
      const runs = yield* sql<{ readonly run_id: string }>`
        SELECT DISTINCT run_id FROM code_mode_calls WHERE thread_id = ${threadId}
      `;
      assert.deepEqual(
        runs.map((row) => row.run_id),
        ["run-2"],
      );
      assert.equal((yield* blobFiles).length, 1);
      assert.deepEqual(
        fromRecorded((yield* store.callResult(threadId, ExecId.make("exec-2"), 1)).bytes),
        "shared",
      );
    }).pipe(Effect.provide(storeLayer)),
  );

  it.effect("cleaning a thread up removes its rows and every blob no other thread holds", () =>
    Effect.gen(function* () {
      const store = yield* make();
      const other = ThreadId.make("thread-other");
      const shared = json("shared");
      yield* store.record({
        threadId,
        execId: ExecId.make("exec-1"),
        runId: RunId.make("run-1"),
        calls: [call(1, shared), call(2, json("mine"))],
      });
      yield* store.record({
        threadId: other,
        execId: ExecId.make("exec-9"),
        runId: RunId.make("run-9"),
        calls: [call(1, shared)],
      });
      yield* store.idle;
      yield* cleanupThreadState(threadId);
      const error = yield* store
        .calls(threadId, ExecId.make("exec-1"), { limit: 10 })
        .pipe(Effect.flip);
      assert.equal(error.reason, "exec_not_found");
      assert.equal((yield* blobFiles).length, 1);
      assert.equal(
        (yield* store.calls(other, ExecId.make("exec-9"), { limit: 10 })).rows.length,
        1,
      );
      // More distinct blobs than SQLite binds in one statement.
      const sql = yield* SqlClient.SqlClient;
      const many = ThreadId.make("thread-many-blobs");
      yield* sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 33000)
        INSERT INTO code_mode_calls (thread_id, exec_id, run_id, commit_seq, seq, op, status,
          result_blob_sha256, size_bytes, started_at, completed_at)
        SELECT ${many}, 'exec-many', 'run-many', 0, i, 'oni.threads.read', 'ok',
          printf('%064x', i), 0, '', '' FROM n
      `;
      yield* cleanupThreadState(many);
      const left = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM code_mode_calls WHERE thread_id = ${many}
      `;
      assert.equal(left[0]?.count, 0);
    }).pipe(Effect.provide(storeLayer)),
  );
});
