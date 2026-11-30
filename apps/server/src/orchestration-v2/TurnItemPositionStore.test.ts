import { assert, it } from "@effect/vitest";
import { type OrchestrationV2TurnItem, RunId, ThreadId, TurnItemId } from "@onicode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const layerTest = TurnItemPositionStore.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

it.effect("reuses an item's position without attempting another allocation insert", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const input = {
      threadId: ThreadId.make("thread:position-reuse"),
      turnItemId: TurnItemId.make("item:streaming"),
      runId: null,
    };
    const first = yield* positions.allocate(input);
    assert.equal(first, 1);

    // BEFORE INSERT runs even when ON CONFLICT would discard the allocation.
    yield* sql`
      CREATE TEMP TRIGGER reject_redundant_position_insert
      BEFORE INSERT ON orchestration_v2_turn_item_positions
      WHEN EXISTS (
        SELECT 1 FROM orchestration_v2_turn_item_positions
        WHERE thread_id = NEW.thread_id AND turn_item_id = NEW.turn_item_id
      )
      BEGIN
        SELECT RAISE(ABORT, 'Existing item positions must be reused');
      END
    `;

    const next = yield* positions.allocate({
      ...input,
      turnItemId: TurnItemId.make("item:next"),
    });
    assert.equal(next, first + 1);
    assert.equal(yield* positions.allocate(input), first);
    assert.equal(
      yield* positions.allocate({
        ...input,
        runId: RunId.make("run:moved"),
        runOrdinal: 2,
      }),
      2_000_001,
    );
    assert.equal(
      yield* positions.allocate({ ...input, threadId: ThreadId.make("thread:other") }),
      1,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("places a run-start item ahead of the run's items, then appends once taken", () =>
  Effect.gen(function* () {
    const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const threadId = ThreadId.make("thread:run-start");
    const allocate = (id: string, placement?: "run_start") =>
      positions.allocate({
        threadId,
        turnItemId: TurnItemId.make(id),
        runId: RunId.make("run:2"),
        runOrdinal: 2,
        ...(placement === undefined ? {} : { placement }),
      });
    const message = yield* allocate("item:message");
    const recovery = yield* allocate("item:recovery", "run_start");
    assert.isBelow(recovery, message);
    assert.isAbove(recovery, 1_999_999);
    assert.equal(yield* allocate("item:retry-recovery", "run_start"), message + 1);
    assert.equal(yield* allocate("item:reply"), message + 2);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("moves a requeued notice into the run that delivers it", () =>
  Effect.gen(function* () {
    const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const threadId = ThreadId.make("thread:requeued-notice");
    const at = DateTime.makeUnsafe("2026-11-30T00:00:00.000Z");
    const notice = {
      id: TurnItemId.make("item:notice"),
      threadId,
      runId: RunId.make("run:1"),
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "pending",
      title: null,
      startedAt: at,
      completedAt: null,
      updatedAt: at,
      type: "notification",
      source: { kind: "command" },
      outcome: "completed",
      summary: "Command finished",
    } satisfies OrchestrationV2TurnItem;
    const steered = yield* positions.normalize(notice, 1);
    assert.equal(steered.ordinal, 1_000_001);
    // The unread steer is cancelled in run 1, then starts run 2 under the same item id.
    const cancelled = { ...notice, status: "cancelled" as const };
    assert.equal((yield* positions.normalize(cancelled, 1)).ordinal, 1_000_001);
    const requeued = { ...notice, runId: RunId.make("run:2"), status: "completed" as const };
    assert.equal((yield* positions.normalize(requeued, 2)).ordinal, 2_000_001);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("reserves a run's unplaced items in order, and none before the run is projected", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const threadId = ThreadId.make("thread:reserve");
    const runId = RunId.make("run:reserve");
    const reserve = positions.reserve({
      threadId,
      runId,
      turnItemIds: ["item:earlier", "item:placed", "item:later"].map((id) => TurnItemId.make(id)),
    });
    const ordinals = sql<{ readonly turn_item_id: string; readonly ordinal: number }>`
      SELECT turn_item_id, ordinal
      FROM orchestration_v2_turn_item_positions
      WHERE thread_id = ${threadId}
      ORDER BY ordinal
    `;

    yield* reserve;
    assert.deepStrictEqual(yield* ordinals, []);

    yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
      VALUES (${runId}, ${threadId}, 2, 'codex', 'running', '2026-01-01', '{}')
    `;
    yield* positions.allocate({ threadId, turnItemId: TurnItemId.make("item:placed"), runId });
    yield* reserve;
    assert.deepStrictEqual(yield* ordinals, [
      { turn_item_id: "item:placed", ordinal: 2_000_001 },
      { turn_item_id: "item:earlier", ordinal: 2_000_002 },
      { turn_item_id: "item:later", ordinal: 2_000_003 },
    ]);

    // A kept position skips the run lookup, but a move to the end still needs the run's range.
    const moveToEnd = positions.allocate({
      threadId,
      turnItemId: TurnItemId.make("item:placed"),
      runId,
      keepExisting: true,
      moveToEnd: true,
    });
    assert.equal(yield* moveToEnd, 2_000_004);
    assert.equal(yield* moveToEnd, 2_000_004);
  }).pipe(Effect.provide(layerTest)),
);
