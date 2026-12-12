// oxlint-disable effecttsgo/node-builtin-import -- lists blob files to check the store's disk state.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ExecId, RunId, ThreadId } from "@onicode/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as CodeModeDirs from "./CodeModeDirs.ts";
import * as CodeModeDocs from "./CodeModeDocs.ts";
import {
  CODE_MODE_MEDIA_GLOBAL_CAP_BYTES,
  CODE_MODE_SPILLS_GLOBAL_CAP_BYTES,
  sweepCodeModeArtifacts,
} from "./codeModeCleanup.ts";
import { codeModeThreadDirs } from "./codeModePaths.ts";
import {
  CODE_MODE_STATE_GLOBAL_CAP_BYTES,
  cleanupThreadState,
  codeModeStateUsage,
  enforceGlobalStateBlobCap,
  idleThreadsWithState,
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

  it("exposes expected 256 MiB spills and 512 MiB media/state global caps", () => {
    assert.equal(CODE_MODE_SPILLS_GLOBAL_CAP_BYTES, 256 * 1024 * 1024);
    assert.equal(CODE_MODE_MEDIA_GLOBAL_CAP_BYTES, 512 * 1024 * 1024);
    assert.equal(CODE_MODE_STATE_GLOBAL_CAP_BYTES, 512 * 1024 * 1024);
  });

  it.effect(
    "cleans idle threads past codeModeArtifactsAfterDays while protecting active and recent threads",
    () =>
      Effect.gen(function* () {
        const store = yield* make();
        const sql = yield* SqlClient.SqlClient;
        const nowMs = Date.parse("2026-06-10T12:00:00.000Z");
        const dayMs = 24 * 60 * 60 * 1_000;
        const iso = (offsetDays: number) =>
          DateTime.formatIso(DateTime.makeUnsafe(nowMs + offsetDays * dayMs));

        const insertThread = (id: ThreadId, updatedDays: number) =>
          sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
            thread_id: id,
            project_id: "project-1",
            title: id,
            default_provider: "codex",
            runtime_mode: "full-access",
            interaction_mode: "default",
            created_at: iso(-30),
            updated_at: iso(updatedDays),
            archived_at: null,
            deleted_at: null,
            payload_json: "{}",
          })}`;

        const oldIdle = ThreadId.make("thread-old-idle");
        const recentIdle = ThreadId.make("thread-recent-idle");
        const activeOld = ThreadId.make("thread-active-old");
        yield* insertThread(oldIdle, -10);
        yield* insertThread(recentIdle, -3);
        yield* insertThread(activeOld, -10);
        yield* sql`INSERT INTO orchestration_v2_projection_runs ${sql.insert({
          run_id: "run-active",
          thread_id: activeOld,
          ordinal: 1,
          provider: "codex",
          provider_thread_id: null,
          status: "running",
          requested_at: iso(-10),
          completed_at: null,
          payload_json: "{}",
        })}`;

        for (const [id, label] of [
          [oldIdle, "old-idle-payload"],
          [recentIdle, "recent-idle-payload"],
          [activeOld, "active-old-payload"],
        ] as const) {
          yield* store.record({
            threadId: id,
            execId: ExecId.make(`exec-${id}`),
            runId: RunId.make(`run-${id}`),
            calls: [call(1, json(label))],
          });
        }
        yield* store.idle;

        const eligible = yield* idleThreadsWithState(iso(-7));
        assert.deepEqual(eligible, [oldIdle]);
      }).pipe(Effect.provide(storeLayer)),
  );

  it.effect(
    "enforces spills, media, and state blob caps oldest-idle-first while keeping active threads and CodeModeDirs coherent",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const store = yield* make();
        const docsLayer = Layer.succeed(
          CodeModeDocs.CodeModeDocs,
          CodeModeDocs.CodeModeDocs.of({
            ensure: () =>
              Effect.succeed({
                dir: `${config.stateDir}/code-mode-docs`,
                index: `${config.stateDir}/code-mode-docs/index.d.ts`,
                signatures: "# sigs",
                coreSignatures: "# core",
                surfaceSignatures: "",
              }),
          }),
        );
        const dirsContext = yield* Layer.build(CodeModeDirs.layer.pipe(Layer.provide(docsLayer)));
        const dirs = Context.get(dirsContext, CodeModeDirs.CodeModeDirs);

        const nowMs = Date.parse("2026-06-10T12:00:00.000Z");
        const dayMs = 24 * 60 * 60 * 1_000;
        const oldestIdle = ThreadId.make("thread-cap-oldest");
        const newerIdle = ThreadId.make("thread-cap-newer");
        const activeThread = ThreadId.make("thread-cap-active");

        // Ensure directories through CodeModeDirs so `ensured` caches all three threads.
        for (const id of [oldestIdle, newerIdle, activeThread]) {
          const threadDirs = yield* dirs.forThread(id);
          yield* fs.writeFileString(`${threadDirs.spills}/spill.txt`, "s".repeat(100));
          yield* fs.writeFileString(`${threadDirs.media}/shot.png`, "m".repeat(100));
        }

        const oldestPayload = json({ payload: "a".repeat(2048), tag: 1 });
        const newerPayload = json({ payload: "b".repeat(2048), tag: 2 });
        const activePayload = json({ payload: "c".repeat(2048), tag: 3 });
        yield* store.record({
          threadId: oldestIdle,
          execId: ExecId.make("exec-oldest"),
          runId: RunId.make("run-oldest"),
          calls: [
            {
              seq: 1,
              op: "oni.threads.read",
              status: "ok",
              result: oldestPayload,
              startedAt: nowMs - 5 * dayMs,
              completedAt: nowMs - 5 * dayMs,
            },
          ],
        });
        yield* store.record({
          threadId: newerIdle,
          execId: ExecId.make("exec-newer"),
          runId: RunId.make("run-newer"),
          calls: [
            {
              seq: 1,
              op: "oni.threads.read",
              status: "ok",
              result: newerPayload,
              startedAt: nowMs - 2 * dayMs,
              completedAt: nowMs - 2 * dayMs,
            },
          ],
        });
        yield* store.record({
          threadId: activeThread,
          execId: ExecId.make("exec-active"),
          runId: RunId.make("run-active"),
          calls: [
            {
              seq: 1,
              op: "oni.threads.read",
              status: "ok",
              result: activePayload,
              startedAt: nowMs - 10 * dayMs,
              completedAt: nowMs - 10 * dayMs,
            },
          ],
        });
        yield* store.idle;

        const usageBefore = yield* codeModeStateUsage();
        const perThreadBlobBytes = Math.floor(usageBefore.bytes / 3);

        // Caps allow two threads' worth of spills/media/state, forcing only the oldest idle thread out.
        const result = yield* sweepCodeModeArtifacts({
          stateDir: config.stateDir,
          now: nowMs,
          afterDays: null,
          candidates: [
            { threadId: oldestIdle, idleAtMs: nowMs - 5 * dayMs, active: false },
            { threadId: newerIdle, idleAtMs: nowMs - 2 * dayMs, active: false },
            { threadId: activeThread, idleAtMs: nowMs - 10 * dayMs, active: true },
          ],
          cleanupThread: (id) => dirs.cleanupThread(id),
          spillsCapBytes: 220,
          mediaCapBytes: 220,
          stateCapBytes: perThreadBlobBytes * 2 + 10,
        });

        assert.equal(
          yield* fs.exists(codeModeThreadDirs(config.stateDir, oldestIdle).spills),
          false,
        );
        assert.equal(yield* fs.exists(codeModeThreadDirs(config.stateDir, newerIdle).spills), true);
        assert.equal(
          yield* fs.exists(codeModeThreadDirs(config.stateDir, activeThread).spills),
          true,
        );
        assert.isAbove(result.metrics.capSpillsBytes, 0);
        assert.isAbove(result.metrics.capStateBytes, 0);

        // Oldest idle thread's state was evicted while newer idle and active threads kept theirs.
        const evictedErr = yield* store
          .calls(oldestIdle, ExecId.make("exec-oldest"), { limit: 10 })
          .pipe(Effect.flip);
        assert.equal(evictedErr.reason, "exec_not_found");
        assert.equal(
          (yield* store.calls(newerIdle, ExecId.make("exec-newer"), { limit: 10 })).rows.length,
          1,
        );
        assert.equal(
          (yield* store.calls(activeThread, ExecId.make("exec-active"), { limit: 10 })).rows.length,
          1,
        );

        // CodeModeDirs cache stayed coherent: calling forThread recreates the evicted directories.
        const recreated = yield* dirs.forThread(oldestIdle);
        assert.equal(yield* fs.exists(recreated.spills), true);
        assert.equal(yield* fs.exists(recreated.media), true);

        // Even with a 0-byte state cap, an active thread is never evicted.
        const activeCap = yield* enforceGlobalStateBlobCap({
          maxBytes: 0,
          isThreadActive: (id) => Effect.succeed(id === activeThread),
        });
        assert.deepEqual(activeCap.evictedThreadIds, [newerIdle]);
        assert.equal(
          (yield* store.calls(activeThread, ExecId.make("exec-active"), { limit: 10 })).rows.length,
          1,
        );
      }).pipe(Effect.provide(storeLayer)),
  );
});
