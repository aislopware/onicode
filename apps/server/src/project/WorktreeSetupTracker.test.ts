import { describe, expect, it } from "@effect/vitest";
import { ThreadId, WORKTREE_SETUP_ERROR_MAX_LENGTH } from "@onicode/contracts";
import * as NodeSqliteClient from "@onicode/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { runMigrations } from "../persistence/Migrations.ts";
import * as WorktreeSetupTracker from "./WorktreeSetupTracker.ts";

const threadId = ThreadId.make("thread-1");

describe("WorktreeSetupTracker", () => {
  it.effect("records stage transitions, checkout progress, and the final phase", () =>
    Effect.gen(function* () {
      const tracker = yield* WorktreeSetupTracker.make;
      yield* tracker.begin({
        threadId,
        branch: "feature",
        baseRef: "main",
        stages: ["checkout", "fetch", "agent"],
        fiber: null,
      });

      const initial = yield* tracker.get(threadId);
      expect(initial?.stages.map((stage) => stage.id)).toEqual(["fetch", "checkout", "agent"]);
      expect(initial?.phase).toBe("running");

      yield* tracker.stageStatus(threadId, "fetch", "running");
      yield* tracker.stageStatus(threadId, "fetch", "done", "origin/main at abc1234");
      yield* tracker.stageStatus(threadId, "checkout", "running");
      yield* tracker.stage(threadId, "checkout", { percent: 42, detail: "42 / 100 files" });
      yield* tracker.finish(threadId, "failed", "boom");

      const final = yield* tracker.get(threadId);
      expect(final?.phase).toBe("failed");
      expect(final?.error).toBe("boom");
      const [fetch, checkout, agent] = final?.stages ?? [];
      expect(fetch).toMatchObject({ status: "done", detail: "origin/main at abc1234" });
      expect(fetch?.startedAt).not.toBeNull();
      expect(fetch?.endedAt).not.toBeNull();
      expect(checkout).toMatchObject({ status: "failed", percent: 42 });
      expect(agent?.status).toBe("pending");
      expect(final?.sequence).toBeGreaterThan(initial?.sequence ?? 0);
    }),
  );

  it.effect("stream emits the current snapshot first and then only newer ones", () =>
    Effect.gen(function* () {
      const tracker = yield* WorktreeSetupTracker.make;
      yield* tracker.begin({
        threadId,
        branch: null,
        baseRef: null,
        stages: ["agent"],
        fiber: null,
      });

      const collected = yield* tracker.stream({ threadId }).pipe(
        Stream.takeUntil((snapshot) => snapshot?.sequence === 2),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      yield* tracker.stageStatus(threadId, "agent", "running");
      yield* tracker.appendTail(threadId, "agent", "line 1");

      const snapshots = yield* Fiber.join(collected);
      const sequences = snapshots.map((snapshot) => snapshot?.sequence ?? -1);
      expect(sequences.at(-1)).toBe(2);
      expect(sequences).toEqual([...sequences].toSorted((a, b) => a - b));
      expect(snapshots.at(-1)?.stages[0]?.tail).toEqual(["line 1"]);
    }),
  );

  it.effect("only sends the extra project check to subscribers that understand it", () =>
    Effect.gen(function* () {
      const tracker = yield* WorktreeSetupTracker.make;
      yield* tracker.begin({
        threadId,
        branch: null,
        baseRef: "HEAD",
        stages: ["fetch", "checkout"],
        projectCheckStartedAt: "2026-01-01T00:00:00.000Z",
        fiber: null,
      });
      const [legacy] = yield* tracker.stream({ threadId }).pipe(Stream.take(1), Stream.runCollect);
      const [current] = yield* tracker
        .stream({ threadId, includeProjectCheck: true })
        .pipe(Stream.take(1), Stream.runCollect);
      expect(legacy?.stages.map((stage) => stage.id)).toEqual(["fetch", "checkout"]);
      expect(current?.stages[0]).toMatchObject({ id: "check-project", status: "done" });
      expect(current?.stages.slice(1)).toEqual(legacy?.stages);
    }),
  );

  it.effect("cancel interrupts the bootstrap fiber and reports whether one was running", () =>
    Effect.gen(function* () {
      const tracker = yield* WorktreeSetupTracker.make;
      const started = yield* Deferred.make<void>();
      const fiber = yield* Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.forkChild,
      );
      yield* Deferred.await(started);
      yield* tracker.begin({ threadId, branch: null, baseRef: null, stages: ["agent"], fiber });

      expect(yield* tracker.cancel(threadId)).toBe(true);
      const exit = yield* Fiber.await(fiber);
      expect(Exit.hasInterrupts(exit)).toBe(true);

      yield* tracker.finish(threadId, "cancelled");
      expect(yield* tracker.cancel(threadId)).toBe(false);
      expect(yield* tracker.cancel(ThreadId.make("unknown"))).toBe(false);
    }),
  );

  it.effect(
    "persists workspace failures across restarts, clamps details, and clears them on hold or clear",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const sql = yield* SqlClient.SqlClient;
        const persistedId = ThreadId.make("thread-persisted");
        const clearedId = ThreadId.make("thread-cleared");
        const heldId = ThreadId.make("thread-held");
        const oversized = "x".repeat(WORKTREE_SETUP_ERROR_MAX_LENGTH + 50);
        const now = "2026-12-12T00:00:00.000Z";
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads
            (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, deleted_at, payload_json)
          VALUES
            (${persistedId}, 'proj-1', 'Persisted', 'claude', 'auto', 'default', ${now}, ${now}, NULL, '{"worktreePath":null}'),
            (${clearedId}, 'proj-1', 'Cleared', 'claude', 'auto', 'default', ${now}, ${now}, NULL, '{"worktreePath":null}'),
            (${heldId}, 'proj-1', 'Held', 'claude', 'auto', 'default', ${now}, ${now}, NULL, '{"worktreePath":null}')
        `;

        const first = yield* WorktreeSetupTracker.make;
        yield* first.failWorkspace(persistedId, oversized);
        yield* first.failWorkspace(clearedId, "cleared failure");
        yield* first.failWorkspace(heldId, "held failure");

        const clamped = yield* first.workspaceFailure(persistedId);
        expect(clamped).not.toBeNull();
        expect(clamped?.length).toBeLessThanOrEqual(WORKTREE_SETUP_ERROR_MAX_LENGTH);

        yield* first.clearWorkspaceFailure(clearedId);
        expect(yield* first.workspaceFailure(clearedId)).toBeNull();

        const release = yield* first.holdWorkspace(heldId);
        expect(yield* first.workspaceFailure(heldId)).toBeNull();
        yield* release;

        // Simulate a server restart with a fresh tracker instance against the same SQLite database.
        const restarted = yield* WorktreeSetupTracker.make;
        expect(yield* restarted.workspaceFailure(persistedId)).toBe(clamped);
        expect(yield* restarted.workspaceFailure(clearedId)).toBeNull();
        expect(yield* restarted.workspaceFailure(heldId)).toBeNull();
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "prunes persisted workspace failures for deleted, bound, or orphan threads on startup even with malformed payload_json",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const sql = yield* SqlClient.SqlClient;
        const activeId = ThreadId.make("thread-active");
        const malformedId = ThreadId.make("thread-malformed");
        const deletedId = ThreadId.make("thread-deleted");
        const boundId = ThreadId.make("thread-bound");
        const orphanId = ThreadId.make("thread-orphan");

        const first = yield* WorktreeSetupTracker.make;
        yield* first.failWorkspace(activeId, "still broken");
        yield* first.failWorkspace(malformedId, "malformed json row");
        yield* first.failWorkspace(deletedId, "deleted later");
        yield* first.failWorkspace(boundId, "bound later");
        yield* first.failWorkspace(orphanId, "no projection row");

        const now = "2026-12-12T00:00:00.000Z";
        yield* sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, deleted_at, payload_json)
        VALUES
          (${activeId}, 'proj-1', 'Active', 'claude', 'auto', 'default', ${now}, ${now}, NULL, '{"worktreePath":null}'),
          (${malformedId}, 'proj-1', 'Malformed', 'claude', 'auto', 'default', ${now}, ${now}, NULL, '{not-json'),
          (${deletedId}, 'proj-1', 'Deleted', 'claude', 'auto', 'default', ${now}, ${now}, ${now}, '{"worktreePath":null}'),
          (${boundId}, 'proj-1', 'Bound', 'claude', 'auto', 'default', ${now}, ${now}, NULL, '{"worktreePath":"/wt/bound"}')
      `;

        const restarted = yield* WorktreeSetupTracker.make;
        expect(yield* restarted.workspaceFailure(activeId)).toBe("still broken");
        expect(yield* restarted.workspaceFailure(malformedId)).toBe("malformed json row");
        expect(yield* restarted.workspaceFailure(deletedId)).toBeNull();
        expect(yield* restarted.workspaceFailure(boundId)).toBeNull();
        expect(yield* restarted.workspaceFailure(orphanId)).toBeNull();

        const rows = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM worktree_setup_failures ORDER BY thread_id
      `;
        expect(rows.map((row) => row.thread_id)).toEqual([activeId, malformedId]);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "fails closed when startup hydration failed until storage recovers and retries failed writes/deletes",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const missingTableId = ThreadId.make("thread-unhydrated");
        const retryInsertId = ThreadId.make("thread-retry-insert");
        const retryDeleteId = ThreadId.make("thread-retry-delete");

        // Build tracker before migrations so startup SELECT fails (table missing).
        const tracker = yield* WorktreeSetupTracker.make;
        // While storage is unreadable, workspaceFailure fails closed instead of returning null.
        expect(yield* tracker.workspaceFailure(missingTableId)).toContain(
          "could not be verified from storage",
        );

        // Recording a failure while storage is unavailable keeps it in memory and queues an upsert.
        yield* tracker.failWorkspace(retryInsertId, "git failed while disk busy");
        expect(yield* tracker.workspaceFailure(retryInsertId)).toBe("git failed while disk busy");

        // Storage recovers (migrations run and projection rows exist).
        yield* runMigrations();
        const now = "2026-12-12T00:00:00.000Z";
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads
            (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, deleted_at, payload_json)
          VALUES
            (${missingTableId}, 'proj-1', 'Unhydrated', 'claude', 'auto', 'default', ${now}, ${now}, NULL, '{"worktreePath":null}'),
            (${retryInsertId}, 'proj-1', 'RetryInsert', 'claude', 'auto', 'default', ${now}, ${now}, NULL, '{"worktreePath":null}'),
            (${retryDeleteId}, 'proj-1', 'RetryDelete', 'claude', 'auto', 'default', ${now}, ${now}, NULL, '{"worktreePath":null}')
        `;
        yield* sql`
          INSERT INTO worktree_setup_failures (thread_id, detail)
          VALUES (${missingTableId}, 'persisted before outage'), (${retryDeleteId}, 'stale failure')
        `;

        // On-demand read now succeeds and returns the persisted row instead of the fail-closed fallback.
        expect(yield* tracker.workspaceFailure(missingTableId)).toBe("persisted before outage");

        // Triggering another write flushes the queued upsert for retryInsertId to SQLite.
        yield* tracker.clearWorkspaceFailure(retryDeleteId);
        const restarted = yield* WorktreeSetupTracker.make;
        expect(yield* restarted.workspaceFailure(retryInsertId)).toBe("git failed while disk busy");
        expect(yield* restarted.workspaceFailure(retryDeleteId)).toBeNull();
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
