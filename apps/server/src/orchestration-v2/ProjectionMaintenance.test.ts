import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ContextTransferId,
  EventId,
  MessageId,
  NodeId,
  PlanId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ServerSettingsError,
  ThreadId,
  TurnItemId,
} from "@onicode/contracts";
import * as NodeSqliteClient from "@onicode/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import type * as Tracer from "effect/Tracer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ColdPayloadStore from "./ColdPayloadStore.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import {
  makeDynamicToolItem,
  makeMessage,
  makeNode,
  makePersistenceLayers,
  makeProviderThread,
  makeRun,
  makeThread as makeFixtureThread,
  messageUpdatedEvent,
  nodeUpdatedEvent,
  providerThreadUpdatedEvent,
  runEvent,
  TEST_MODEL_SELECTION,
  TEST_PROVIDER_DRIVER,
  TEST_PROVIDER_INSTANCE_ID,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProjectionReplay from "../../testkit/ProjectionReplay.ts";

const database = SqlitePersistence.layerMemory;
const eventStoreProvided = EventStore.layer.pipe(Layer.provideMerge(database));
const projectionStoreProvided = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(database),
);
const stores = Layer.mergeAll(database, eventStoreProvided, projectionStoreProvided);
const layerTest = Layer.mergeAll(
  stores,
  OrchestrationEventStore.layer.pipe(Layer.provide(database)),
  EventSink.layer.pipe(Layer.provide(stores)),
  ProjectionMaintenance.layer.pipe(Layer.provide(stores)),
);

const providerInstanceId = ProviderInstanceId.make("codex");
const providerDriver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };

function makeThread(threadId: ThreadId, now: DateTime.Utc): OrchestrationV2AppThread {
  return {
    id: threadId,
    projectId: ProjectId.make(`project:${threadId}`),
    title: "Turn item compaction",
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

function threadCreated(thread: OrchestrationV2AppThread, now: DateTime.Utc) {
  return {
    id: EventId.make("event:turn-item-compaction:thread"),
    type: "thread.created",
    threadId: thread.id,
    providerInstanceId,
    occurredAt: now,
    payload: thread,
  } satisfies OrchestrationV2DomainEvent;
}

const itemSpecs = [
  { key: "command", type: "command_execution", ordinal: 10 },
  { key: "reasoning", type: "reasoning", ordinal: 20 },
  { key: "todo", type: "todo_list", ordinal: 30 },
  { key: "commanded", type: "command_execution", ordinal: 40 },
] as const;

function itemEvent(
  threadId: ThreadId,
  now: DateTime.Utc,
  spec: (typeof itemSpecs)[number],
  revision: number,
  eventId = `event:turn-item-compaction:${spec.key}:${revision}`,
): OrchestrationV2DomainEvent {
  const id = TurnItemId.make(`turn-item:compaction:${spec.key}`);
  const growing = `${spec.key}:${revision}:` + "x".repeat((revision + 1) * 192);
  const completed = revision === 69;
  const base = {
    id,
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: spec.ordinal,
    status: completed ? ("completed" as const) : ("running" as const),
    title: spec.key,
    startedAt: now,
    completedAt: completed ? now : null,
    updatedAt: now,
  };
  let payload: OrchestrationV2TurnItem;
  switch (spec.type) {
    case "command_execution":
      payload = {
        ...base,
        type: "command_execution",
        input: `run ${spec.key}`,
        output: growing,
      };
      break;
    case "reasoning":
      payload = { ...base, type: "reasoning", text: growing, streaming: !completed };
      break;
    case "todo_list":
      payload = {
        ...base,
        type: "todo_list",
        planId: PlanId.make("plan:turn-item-compaction"),
        steps: [{ id: "step", text: growing, status: completed ? "completed" : "running" }],
        explanation: growing,
      };
      break;
  }
  return {
    id: EventId.make(eventId),
    type: "turn-item.updated",
    threadId,
    occurredAt: now,
    payload,
  };
}

function subagentEvents(
  threadId: ThreadId,
  now: DateTime.Utc,
  revision: number,
  eventSuffix = String(revision),
): ReadonlyArray<OrchestrationV2DomainEvent> {
  const id = NodeId.make("subagent:turn-item-compaction");
  const prompt = revision === 0 ? "Review prompt A. ".repeat(40) : "Review prompt B. ".repeat(40);
  const progress = `Review progress ${revision}`;
  return [
    {
      id: EventId.make(`event:turn-item-compaction:subagent:${eventSuffix}`),
      type: "subagent.updated",
      threadId,
      occurredAt: now,
      payload: {
        id,
        threadId,
        runId: null,
        parentNodeId: NodeId.make("node:turn-item-compaction-parent"),
        origin: "provider_native",
        createdBy: "agent",
        driver: providerDriver,
        providerInstanceId,
        providerThreadId: null,
        childThreadId: null,
        nativeTaskRef: {
          driver: providerDriver,
          nativeId: "compaction-review",
          strength: "strong",
        },
        prompt,
        progress,
        title: "Review",
        model: null,
        status: "running",
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    },
    {
      id: EventId.make(`event:turn-item-compaction:subagent-item:${eventSuffix}`),
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("turn-item:compaction:subagent"),
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 50,
        status: "running",
        title: "Review",
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "subagent",
        subagentId: id,
        origin: "provider_native",
        driver: providerDriver,
        providerInstanceId,
        childThreadId: null,
        prompt,
        progress,
        result: null,
      },
    },
  ] satisfies ReadonlyArray<OrchestrationV2DomainEvent>;
}

const insertRunningRunUpdate = (threadId: ThreadId) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ readonly sequence: number }>`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (
        'event:prune:run-running', 'thread', ${threadId},
        (SELECT MAX(stream_version) + 1 FROM orchestration_events WHERE stream_id = ${threadId}),
        'run.updated', '2026-11-01T00:00:00.000Z', 'server', '{"status":"running"}', '{}', 2
      ) RETURNING sequence
    `,
  );

const remainingEventIds = (threadId: ThreadId) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ readonly event_id: string }>`
      SELECT event_id FROM orchestration_events WHERE stream_id = ${threadId} ORDER BY sequence
    `,
  ).pipe(Effect.map((rows) => rows.map((row) => row.event_id)));

it.effect.each([false, true])(
  "prunes events the projections cover once the retained day has passed (offline=%s)",
  (offline) =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const eventStore = yield* EventStore.EventStoreV2;
      const events = yield* OrchestrationEventStore.OrchestrationEventStore;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const prune = () => maintenance.pruneEventStore(Effect.void, { offline });
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:prune");
      yield* sink.write({ events: [threadCreated(makeThread(threadId, now), now)] });
      for (const revision of [0, 1, 2]) {
        yield* sink.write({ events: [itemEvent(threadId, now, itemSpecs[0], revision)] });
      }
      yield* sink.write({ events: subagentEvents(threadId, now, 0) });
      yield* insertRunningRunUpdate(threadId);
      yield* sink.write({ events: [itemEvent(threadId, now, itemSpecs[1], 0)] });

      // The first pass only marks the head; nothing is a day old yet.
      assert.equal((yield* prune()).deletedEventCount, 0);
      const markedThrough = yield* eventStore.latestSequence();

      // Repeating prompt A borrows it from the anchors written before the mark.
      yield* sink.write({ events: subagentEvents(threadId, now, 0, "repeat") });
      yield* sink.write({ events: [itemEvent(threadId, now, itemSpecs[0], 3)] });
      const highWater = yield* eventStore.latestSequence();
      const projection = yield* projections.getThreadProjection(threadId);

      yield* TestClock.adjust("23 hours");
      assert.equal((yield* prune()).deletedEventCount, 0);
      yield* TestClock.adjust("1 hour");
      assert.equal((yield* prune()).deletedEventCount, 4);

      assert.deepEqual(yield* remainingEventIds(threadId), [
        "event:turn-item-compaction:thread",
        "event:turn-item-compaction:subagent:0",
        "event:turn-item-compaction:subagent-item:0",
        "event:prune:run-running",
        "event:turn-item-compaction:subagent:repeat",
        "event:turn-item-compaction:subagent-item:repeat",
        "event:turn-item-compaction:command:3",
      ]);
      assert.equal(yield* events.prunedThroughSequence, markedThrough);
      assert.equal(yield* eventStore.latestSequence(), highWater);
      assert.equal(yield* eventStore.latestSequence({ threadId }), highWater);
      assert.deepEqual(yield* projections.getThreadProjection(threadId), projection);
      const repeated = yield* eventStore
        .read({ threadId, eventType: "subagent.updated", afterSequence: markedThrough })
        .pipe(Stream.runCollect);
      assert.deepEqual(
        Array.from(repeated, (stored) =>
          stored.event.type === "subagent.updated" ? stored.event.payload.prompt : null,
        ),
        ["Review prompt A. ".repeat(40)],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([false, true])(
  "keeps the anchor a retained stream head borrows from (offline=%s)",
  (offline) =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const eventStore = yield* EventStore.EventStoreV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const prune = () => maintenance.pruneEventStore(Effect.void, { offline });
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:prune-head");
      yield* sink.write({ events: [threadCreated(makeThread(threadId, now), now)] });
      yield* sink.write({ events: subagentEvents(threadId, now, 0) });
      // The stream's newest row borrows prompt A, so it is kept below the boundary.
      yield* sink.write({ events: subagentEvents(threadId, now, 0, "repeat") });
      yield* prune();
      yield* TestClock.adjust("1 day");
      assert.isAbove((yield* prune()).deletedEventCount, 0);

      assert.include(
        yield* remainingEventIds(threadId),
        "event:turn-item-compaction:subagent-item:0",
      );
      const stored = yield* eventStore.read({ threadId }).pipe(Stream.runCollect);
      const head = Array.from(stored).at(-1)?.event;
      assert.deepEqual(
        head?.type === "turn-item.updated" && head.payload.type === "subagent"
          ? head.payload.prompt
          : null,
        "Review prompt A. ".repeat(40),
      );
    }).pipe(Effect.provide(layerTest)),
);

function messageUpdated(threadId: ThreadId, now: DateTime.Utc, text: string) {
  return {
    id: EventId.make(`event:purge:${threadId}:message`),
    type: "message.updated",
    threadId,
    occurredAt: now,
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: MessageId.make(`message:${threadId}`),
      threadId,
      runId: null,
      nodeId: null,
      role: "user",
      text,
      attachments: [],
      streaming: false,
      createdAt: now,
      updatedAt: now,
    },
  } satisfies OrchestrationV2DomainEvent;
}

const writeThread = (thread: OrchestrationV2AppThread, now: DateTime.Utc) =>
  Effect.flatMap(EventSink.EventSinkV2, (sink) =>
    Effect.gen(function* () {
      yield* sink.write({
        events: [{ ...threadCreated(thread, now), id: EventId.make(`event:purge:${thread.id}`) }],
      });
      yield* sink.write({ events: [messageUpdated(thread.id, now, `secret in ${thread.id}`)] });
      yield* sink.write({
        events: [itemEvent(thread.id, now, itemSpecs[0], 0, `event:purge:${thread.id}:item`)],
      });
    }),
  );

const deleteThread = (thread: OrchestrationV2AppThread, now: DateTime.Utc) =>
  Effect.flatMap(EventSink.EventSinkV2, (sink) =>
    sink.write({
      events: [
        {
          id: EventId.make(`event:purge:${thread.id}:deleted`),
          type: "thread.deleted",
          threadId: thread.id,
          providerInstanceId,
          occurredAt: now,
          payload: { ...thread, deletedAt: now, updatedAt: now },
        },
      ],
    }),
  );

const contentRowCount = (threadId: ThreadId) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.forEach(ProjectionMaintenance.DELETED_THREAD_CONTENT_TABLES, (table) =>
      sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM ${sql(table)} WHERE thread_id = ${threadId}
        `.pipe(Effect.map((rows) => rows[0]?.count ?? 0)),
    ),
  ).pipe(Effect.map((counts) => counts.reduce((sum, count) => sum + count, 0)));

const searchMatches = (text: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM orchestration_v2_message_search
      WHERE orchestration_v2_message_search MATCH ${`"${text}"`}
    `,
  ).pipe(Effect.map((rows) => rows[0]?.count ?? 0));

it.effect("a deleted thread keeps only its tombstone", () =>
  Effect.gen(function* () {
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const deleted = makeThread(ThreadId.make("thread:purge-deleted"), now);
    const live = makeThread(ThreadId.make("thread:purge-live"), now);
    yield* writeThread(deleted, now);
    yield* writeThread(live, now);
    yield* Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql`
        INSERT INTO code_mode_calls (thread_id, exec_id, run_id, commit_seq, seq, op, status,
          size_bytes, started_at, completed_at)
        VALUES (${deleted.id}, 'exec-1', 'run-1', 1, 1, 'oni.threads.list', 'ok', 2,
            ${DateTime.formatIso(now)}, ${DateTime.formatIso(now)}),
          (${live.id}, 'exec-2', 'run-2', 1, 1, 'oni.threads.list', 'ok', 2,
            ${DateTime.formatIso(now)}, ${DateTime.formatIso(now)})
      `,
    );
    const liveProjection = yield* projections.getThreadProjection(live.id);
    assert.equal(yield* searchMatches("secret in thread:purge-deleted"), 1);

    yield* deleteThread(deleted, now);
    const first = yield* maintenance.purgeDeletedThread(deleted.id);
    assert.isTrue(first.purged);
    assert.isAbove(first.purgedRowCount, 0);

    assert.equal(yield* contentRowCount(deleted.id), 0);
    assert.equal(yield* searchMatches("secret in thread:purge-deleted"), 0);
    assert.deepEqual(yield* remainingEventIds(deleted.id), [
      "event:purge:thread:purge-deleted",
      "event:purge:thread:purge-deleted:deleted",
    ]);
    const tombstone = yield* Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql<{ readonly deleted_at: string | null; readonly title: string }>`
        SELECT deleted_at, title FROM orchestration_v2_projection_threads
        WHERE thread_id = ${deleted.id}
      `,
    );
    assert.isNotNull(tombstone[0]?.deleted_at ?? null);
    assert.equal(tombstone[0]?.title, ProjectionMaintenance.DELETED_THREAD_TITLE);
    const leaked = yield* Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql<{ readonly count: number }>`
        SELECT
          (SELECT COUNT(*) FROM orchestration_events
            WHERE stream_id = ${deleted.id} AND payload_json LIKE ${`%${deleted.title}%`})
          + (SELECT COUNT(*) FROM orchestration_v2_projection_threads
            WHERE thread_id = ${deleted.id} AND payload_json LIKE ${`%${deleted.title}%`})
          AS count
      `,
    );
    assert.equal(leaked[0]?.count, 0);
    assert.deepEqual(yield* projections.getThreadProjection(live.id), liveProjection);
    const liveCalls = yield* Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql<{ readonly exec_id: string }>`
        SELECT exec_id FROM code_mode_calls WHERE thread_id = ${live.id}
      `,
    );
    assert.deepEqual(liveCalls, [{ exec_id: "exec-2" }]);
    assert.deepEqual(yield* maintenance.purgeDeletedThread(deleted.id), {
      purgedRowCount: 0,
      purged: true,
    });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a deleted run-fork source stays until its last live fork is deleted", () =>
  Effect.gen(function* () {
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const now = yield* DateTime.now;
    const source = makeThread(ThreadId.make("thread:purge-source"), now);
    const fork: OrchestrationV2AppThread = {
      ...makeThread(ThreadId.make("thread:purge-fork"), now),
      forkedFrom: { type: "run", threadId: source.id, runId: RunId.make("run:purge-source") },
    };
    yield* writeThread(source, now);
    yield* writeThread(fork, now);

    yield* deleteThread(source, now);
    assert.deepEqual(yield* maintenance.purgeDeletedThread(source.id), {
      purgedRowCount: 0,
      purged: false,
    });
    assert.isAbove(yield* contentRowCount(source.id), 0);

    yield* deleteThread(fork, now);
    yield* maintenance.purgeDeletedThread(fork.id);
    assert.equal(yield* contentRowCount(source.id), 0);
    assert.equal(yield* contentRowCount(fork.id), 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([false, true])(
  "the maintenance pass purges threads deleted before purging existed (offline=%s)",
  (offline) =>
    Effect.gen(function* () {
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const prune = () => maintenance.pruneEventStore(Effect.void, { offline });
      const now = yield* DateTime.now;
      const deleted = makeThread(ThreadId.make("thread:purge-backfill"), now);
      // Renamed to the placeholder before deletion; its first title is still on record.
      const renamed = makeThread(ThreadId.make("thread:purge-renamed"), now);
      yield* Effect.flatMap(EventSink.EventSinkV2, (sink) =>
        sink.write({
          events: [{ ...threadCreated(renamed, now), id: EventId.make("event:purge:renamed") }],
        }),
      );
      yield* deleteThread({ ...renamed, title: ProjectionMaintenance.DELETED_THREAD_TITLE }, now);
      yield* writeThread(deleted, now);
      yield* deleteThread(deleted, now);
      // A late transcript import leaves a content event as the stream head.
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: [itemEvent(deleted.id, now, itemSpecs[1], 0, "event:purge:late-item")],
      });
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO orchestration_v2_effect_outbox (
          effect_id, command_id, thread_id, effect_type, payload_json, status,
          available_at, created_at, updated_at
        ) VALUES (
          'effect:purge-backfill', 'command:purge-backfill', ${deleted.id}, 'terminal.cleanup',
          '{"type":"terminal.cleanup"}', 'pending', '2026-11-01T00:00:00.000Z',
          '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z'
        )
      `;

      // An earlier effect still reads the thread, so the pass waits for it.
      yield* prune();
      assert.isAbove(yield* contentRowCount(deleted.id), 0);
      yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'succeeded'`;

      assert.isAbove((yield* prune()).purgedRowCount, 0);
      assert.equal(yield* contentRowCount(deleted.id), 0);
      assert.deepEqual(yield* sql`SELECT effect_id FROM orchestration_v2_effect_outbox`, []);
      const stream = yield* EventStore.EventStoreV2.pipe(
        Effect.flatMap((store) => store.read({ threadId: deleted.id }).pipe(Stream.runCollect)),
      );
      assert.deepEqual(
        Array.from(stream, (stored) => stored.event.type),
        ["thread.created", "thread.deleted", "thread.deleted"],
      );
      const leaked = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM orchestration_events
        WHERE stream_id = ${deleted.id}
          AND (payload_json LIKE '%reasoning:0%' OR payload_json LIKE ${`%${deleted.title}%`})
      `;
      assert.equal(leaked[0]?.count, 0);
      const renamedLeaks = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM orchestration_events
        WHERE stream_id = ${renamed.id} AND payload_json LIKE ${`%${renamed.title}%`}
      `;
      assert.equal(renamedLeaks[0]?.count, 0);
      assert.equal((yield* prune()).purgedRowCount, 0);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("an interrupted purge leaves a stream that still decodes", () =>
  Effect.gen(function* () {
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const eventStore = yield* EventStore.EventStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const thread = makeThread(ThreadId.make("thread:purge-interrupted"), now);
    yield* sink.write({ events: [{ ...threadCreated(thread, now), id: EventId.make("event:i") }] });
    yield* sink.write({ events: subagentEvents(thread.id, now, 0, "anchor") });
    yield* deleteThread(thread, now);
    // A late update borrows the anchor's prompt and becomes the stream head.
    yield* sink.write({ events: subagentEvents(thread.id, now, 0, "borrower") });

    const failAfterEvents: Statement.Transformer = (statement) =>
      statement.compile()[0].includes("DELETE FROM orchestration_v2_effect_outbox")
        ? Effect.die("interrupted")
        : Effect.succeed(statement);
    const exit = yield* maintenance
      .purgeDeletedThread(thread.id)
      .pipe(Effect.provideService(Statement.CurrentTransformer, failAfterEvents), Effect.exit);
    assert.isTrue(exit._tag === "Failure");

    const stream = yield* eventStore.read({ threadId: thread.id }).pipe(Stream.runCollect);
    assert.equal(Array.from(stream).at(-1)?.event.type, "thread.deleted");
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "compacts idle threads, skips active or concurrently changed rows, thaws on upsert, sweeps orphans, and purges chunks on thread delete",
  () =>
    Effect.gen(function* () {
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;

      const idleThreadId = ThreadId.make("thread:cold-maint-idle");
      const activeRunThreadId = ThreadId.make("thread:cold-maint-active-run");
      const pendingReqThreadId = ThreadId.make("thread:cold-maint-pending-req");
      const bgTaskThreadId = ThreadId.make("thread:cold-maint-bg-task");
      const deleteThreadId = ThreadId.make("thread:cold-maint-z-delete");

      const writeCompletedItem = (
        threadId: ThreadId,
        id: string,
        ordinal: number,
        outputChar: string,
      ) =>
        sink.write({
          events: [
            {
              id: EventId.make(`evt:cold-maint:${id}`),
              type: "turn-item.updated",
              threadId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make(id),
                threadId,
                runId: null,
                nodeId: null,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal,
                status: "completed",
                title: id,
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                type: "command_execution",
                input: `run ${id}`,
                output: outputChar.repeat(1200),
                exitCode: 0,
              },
            },
          ],
        });

      const writeNode = (threadId: ThreadId, id: string) =>
        sink.write({
          events: [
            {
              id: EventId.make(`evt:cold-maint:node:${id}`),
              type: "node.updated",
              threadId,
              occurredAt: now,
              payload: {
                id: NodeId.make(id),
                threadId,
                runId: null,
                parentNodeId: null,
                rootNodeId: NodeId.make(id),
                kind: "root_turn",
                status: "completed",
                countsForRun: true,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: {
                  driver: providerDriver,
                  nativeId: id,
                  strength: "strong",
                  fingerprint: "n".repeat(700),
                },
                runtimeRequestId: null,
                checkpointScopeId: null,
                startedAt: now,
                completedAt: now,
              } satisfies OrchestrationV2ExecutionNode,
            },
          ],
        });

      // Seed idle thread with 2 items + 1 node, plus 3 ineligible threads and 1 thread to delete.
      for (const id of [
        idleThreadId,
        activeRunThreadId,
        pendingReqThreadId,
        bgTaskThreadId,
        deleteThreadId,
      ]) {
        yield* sink.write({
          events: [
            {
              ...threadCreated(makeThread(id, now), now),
              id: EventId.make(`evt:cold-maint:create:${id}`),
            },
          ],
        });
      }
      yield* writeCompletedItem(idleThreadId, "item:idle:1", 1, "a");
      yield* writeCompletedItem(idleThreadId, "item:idle:2", 2, "b");
      yield* writeNode(idleThreadId, "node:idle:1");

      yield* writeCompletedItem(activeRunThreadId, "item:active-run:1", 1, "c");
      yield* sink.write({
        events: [
          {
            id: EventId.make("evt:cold-maint:running-run"),
            type: "run.created",
            threadId: activeRunThreadId,
            driver: providerDriver,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: RunId.make("run:cold-maint:active"),
              threadId: activeRunThreadId,
              ordinal: 1,
              providerInstanceId,
              modelSelection,
              providerThreadId: null,
              userMessageId: MessageId.make("msg:cold-maint:active"),
              rootNodeId: NodeId.make("node:cold-maint:active-root"),
              activeAttemptId: null,
              status: "running",
              requestedAt: now,
              startedAt: now,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
        ],
      });

      yield* writeCompletedItem(pendingReqThreadId, "item:pending-req:1", 1, "d");
      yield* sink.write({
        events: [
          {
            id: EventId.make("evt:cold-maint:pending-req"),
            type: "runtime-request.updated",
            threadId: pendingReqThreadId,
            nodeId: NodeId.make("node:cold-maint:req"),
            occurredAt: now,
            payload: {
              id: RuntimeRequestId.make("req:cold-maint:pending"),
              nodeId: NodeId.make("node:cold-maint:req"),
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "user_input",
              status: "pending",
              responseCapability: { type: "message" },
              createdAt: now,
              resolvedAt: null,
            },
          },
        ],
      });

      yield* writeCompletedItem(bgTaskThreadId, "item:bg-task:1", 1, "e");
      yield* sink.write({
        events: [
          {
            id: EventId.make("evt:cold-maint:bg-pt"),
            type: "provider-thread.updated",
            threadId: bgTaskThreadId,
            driver: providerDriver,
            occurredAt: now,
            payload: {
              id: ProviderThreadId.make("pt:cold-maint:bg"),
              driver: providerDriver,
              providerInstanceId,
              providerSessionId: null,
              appThreadId: bgTaskThreadId,
              ownerNodeId: null,
              nativeThreadRef: null,
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              handoffIds: [],
              forkedFrom: null,
              pendingBackgroundTasks: [{ taskId: "bg-1", kind: "command" }],
              createdAt: now,
              updatedAt: now,
            },
          },
        ],
      });

      yield* writeCompletedItem(deleteThreadId, "item:delete:1", 1, "f");

      // Before 7 days have passed, nothing compacts.
      const tooFresh = yield* maintenance.compactColdPayloads({ coldPayloadsAfterDays: 7 });
      assert.strictEqual(tooFresh.compactedTurnItems, 0);
      assert.strictEqual(tooFresh.compactedNodes, 0);

      // Advance clock past 7 days.
      yield* TestClock.adjust("8 days");

      // Disabled when coldPayloadsAfterDays is null.
      const disabled = yield* maintenance.compactColdPayloads({ coldPayloadsAfterDays: null });
      assert.strictEqual(disabled.compactedTurnItems, 0);

      // Simulate a concurrent update to item:idle:2 between candidate scan and transaction re-check.
      const updatedPayload = JSON.stringify({
        id: "item:idle:2",
        threadId: idleThreadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "completed",
        title: "item:idle:2",
        startedAt: DateTime.formatIso(now),
        completedAt: DateTime.formatIso(now),
        updatedAt: DateTime.formatIso(now),
        type: "command_execution",
        input: "run item:idle:2",
        output: "UPDATED-CONCURRENTLY".repeat(80),
        exitCode: 0,
      });
      let injectedChange = false;
      const injectConcurrentUpdate = Effect.gen(function* () {
        if (injectedChange) return;
        const [item1] = yield* sql<{ readonly payload_json: string }>`
          SELECT payload_json FROM orchestration_v2_projection_turn_items
          WHERE turn_item_id = 'item:idle:1'
        `;
        if (item1 === undefined || !ColdPayloadStore.isColdStubJson(item1.payload_json)) return;
        injectedChange = true;
        yield* sql`
          UPDATE orchestration_v2_projection_turn_items
          SET payload_json = ${updatedPayload}
          WHERE turn_item_id = 'item:idle:2'
        `;
      }).pipe(Effect.orDie);

      const firstPass = yield* maintenance.compactColdPayloads({
        coldPayloadsAfterDays: 7,
        maxRawChunkBytes: 2000,
        betweenPages: injectConcurrentUpdate,
      });
      assert.isTrue(injectedChange);
      assert.strictEqual(firstPass.skippedChangedCount, 1);
      // item:idle:1, node:idle:1, and item:delete:1 compacted; ineligible threads & item:idle:2 stayed hot.
      assert.strictEqual(firstPass.compactedTurnItems, 2);
      assert.strictEqual(firstPass.compactedNodes, 1);

      const checkStub = (itemId: string) =>
        sql<{ readonly payload_json: string }>`
          SELECT payload_json FROM orchestration_v2_projection_turn_items
          WHERE turn_item_id = ${itemId}
        `.pipe(Effect.map((rows) => ColdPayloadStore.isColdStubJson(rows[0]!.payload_json)));

      assert.isTrue(yield* checkStub("item:idle:1"));
      assert.isFalse(yield* checkStub("item:idle:2"));
      assert.isFalse(yield* checkStub("item:active-run:1"));
      assert.isFalse(yield* checkStub("item:pending-req:1"));
      assert.isFalse(yield* checkStub("item:bg-task:1"));
      assert.isTrue(yield* checkStub("item:delete:1"));

      // Upserting item:idle:1 thaws it; orphan sweep deletes ONLY its unreferenced chunk and keeps node:idle:1's chunk.
      const later = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            id: EventId.make("evt:cold-maint:thaw-item"),
            type: "turn-item.updated",
            threadId: idleThreadId,
            occurredAt: later,
            payload: {
              id: TurnItemId.make("item:idle:1"),
              threadId: idleThreadId,
              runId: null,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed",
              title: "thawed",
              startedAt: now,
              completedAt: later,
              updatedAt: later,
              type: "command_execution",
              input: "run item:idle:1",
              output: "thawed output",
              exitCode: 0,
            },
          },
        ],
      });
      assert.isFalse(yield* checkStub("item:idle:1"));
      const thawedProjection = yield* projections.getThreadProjection(idleThreadId);
      assert.strictEqual(
        thawedProjection.turnItems.find((item) => item.id === "item:idle:1")?.title,
        "thawed",
      );

      const firstSweep = yield* maintenance.sweepOrphanColdChunks();
      assert.strictEqual(firstSweep.deletedChunkCount, 1);
      const idleChunksAfterItemThaw = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM orchestration_v2_cold_payloads WHERE thread_id = ${idleThreadId}
      `;
      assert.strictEqual(idleChunksAfterItemThaw[0]?.count, 1);

      // Now thaw node:idle:1; orphan sweep removes the remaining chunk for idleThreadId.
      yield* sink.write({
        events: [
          {
            id: EventId.make("evt:cold-maint:thaw-node"),
            type: "node.updated",
            threadId: idleThreadId,
            occurredAt: later,
            payload: {
              id: NodeId.make("node:idle:1"),
              threadId: idleThreadId,
              runId: null,
              parentNodeId: null,
              rootNodeId: NodeId.make("node:idle:1"),
              kind: "root_turn",
              status: "completed",
              countsForRun: true,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: now,
              completedAt: later,
            },
          },
        ],
      });
      const secondSweep = yield* maintenance.sweepOrphanColdChunks();
      assert.strictEqual(secondSweep.deletedChunkCount, 1);
      const idleChunksLeft = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM orchestration_v2_cold_payloads WHERE thread_id = ${idleThreadId}
      `;
      assert.strictEqual(idleChunksLeft[0]?.count, 0);

      // Deleting deleteThreadId and purging wipes its orchestration_v2_cold_payloads rows.
      const deleteChunksBefore = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM orchestration_v2_cold_payloads WHERE thread_id = ${deleteThreadId}
      `;
      assert.strictEqual(deleteChunksBefore[0]?.count, 1);

      yield* deleteThread(makeThread(deleteThreadId, now), later);
      const purged = yield* maintenance.purgeDeletedThread(deleteThreadId);
      assert.isTrue(purged.purged);
      const deleteChunksAfter = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM orchestration_v2_cold_payloads WHERE thread_id = ${deleteThreadId}
      `;
      assert.strictEqual(deleteChunksAfter[0]?.count, 0);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "rolls back cold payload compaction transaction cleanly when read-back verification fails",
  () =>
    Effect.gen(function* () {
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const sink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:cold-maint-corrupt");

      yield* sink.write({
        events: [
          {
            ...threadCreated(makeThread(threadId, now), now),
            id: EventId.make("evt:cold-corrupt:thread"),
          },
          {
            id: EventId.make("evt:cold-corrupt:item"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("item:cold-corrupt:1"),
              threadId,
              runId: null,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed",
              title: "Corrupt test",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "command_execution",
              input: "echo test",
              output: "verify-me-".repeat(200),
              exitCode: 0,
            },
          },
        ],
      });

      const [beforeRow] = yield* sql<{ readonly payload_json: string }>`
      SELECT payload_json FROM orchestration_v2_projection_turn_items
      WHERE turn_item_id = 'item:cold-corrupt:1'
    `;

      yield* sql`
      CREATE TRIGGER corrupt_cold_chunk_maint_test
      AFTER INSERT ON orchestration_v2_cold_payloads
      BEGIN
        UPDATE orchestration_v2_cold_payloads
        SET data = zeroblob(length(new.data))
        WHERE chunk_id = new.chunk_id;
      END
    `;

      yield* TestClock.adjust("8 days");
      const result = yield* maintenance.compactColdPayloads({ coldPayloadsAfterDays: 7 });
      assert.strictEqual(result.verifyFailedCount, 1);
      assert.strictEqual(result.compactedTurnItems, 0);
      assert.strictEqual(result.chunksWritten, 0);

      const [afterRow] = yield* sql<{ readonly payload_json: string }>`
      SELECT payload_json FROM orchestration_v2_projection_turn_items
      WHERE turn_item_id = 'item:cold-corrupt:1'
    `;
      assert.strictEqual(afterRow?.payload_json, beforeRow?.payload_json);

      const [chunkCount] = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM orchestration_v2_cold_payloads
    `;
      assert.strictEqual(chunkCount?.count, 0);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "isolates per-thread compaction SQL failures and keeps orphan sweep running if compaction fails during pruneEventStore",
  () =>
    Effect.gen(function* () {
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const sink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const badThreadId = ThreadId.make("thread:cold-isolate:1-bad");
      const goodThreadId = ThreadId.make("thread:cold-isolate:2-good");
      const orphanThreadId = ThreadId.make("thread:cold-isolate:3-orphan");

      for (const [tid, itemId] of [
        [badThreadId, "item:isolate:bad"],
        [goodThreadId, "item:isolate:good"],
      ] as const) {
        yield* sink.write({
          events: [
            {
              ...threadCreated(makeThread(tid, now), now),
              id: EventId.make(`evt:isolate:create:${tid}`),
            },
            {
              id: EventId.make(`evt:isolate:item:${itemId}`),
              type: "turn-item.updated",
              threadId: tid,
              occurredAt: now,
              payload: {
                id: TurnItemId.make(itemId),
                threadId: tid,
                runId: null,
                nodeId: null,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                status: "completed",
                title: itemId,
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                type: "command_execution",
                input: `echo ${itemId}`,
                output: "isolate-payload-".repeat(100),
                exitCode: 0,
              },
            },
          ],
        });
      }

      yield* TestClock.adjust("8 days");

      // Part 1: Failing a single thread's scan inside compactColdPayloads must not stop the next thread.
      const failBadThreadScan: Statement.Transformer = (statement, ctor) => {
        const [query, params] = statement.compile();
        if (query.includes("SELECT rowid AS row_id") && params.includes(badThreadId)) {
          return Effect.succeed(ctor.unsafe("SELECT * FROM __missing_table_bad_thread__"));
        }
        return Effect.succeed(statement);
      };
      const partial = yield* maintenance
        .compactColdPayloads({ coldPayloadsAfterDays: 7 })
        .pipe(Effect.provideService(Statement.CurrentTransformer, failBadThreadScan));
      assert.strictEqual(partial.compactedTurnItems, 1);
      assert.strictEqual(partial.chunksWritten, 1);

      const [badRow] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = 'item:isolate:bad'
      `;
      const [goodRow] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = 'item:isolate:good'
      `;
      assert.isFalse(ColdPayloadStore.isColdStubJson(badRow!.payload_json));
      assert.isTrue(ColdPayloadStore.isColdStubJson(goodRow!.payload_json));

      // Part 2: Failing compactColdPayloads's outer thread scan during pruneEventStore must still
      // run sweepOrphanColdChunks and return reclaimableBytes.
      const encodedOrphan = ColdPayloadStore.encodeColdChunk(['{"orphan":true}']);
      yield* sql`
        INSERT INTO orchestration_v2_cold_payloads (thread_id, codec, raw_bytes, sha256, data)
        VALUES (
          ${orphanThreadId},
          ${ColdPayloadStore.COLD_PAYLOAD_CODEC},
          ${encodedOrphan.rawBytes},
          ${encodedOrphan.sha256},
          ${encodedOrphan.data}
        )
      `;

      const failOuterCompactionScan: Statement.Transformer = (statement, ctor) => {
        const [query] = statement.compile();
        if (
          query.includes("FROM orchestration_v2_projection_threads AS t") &&
          query.includes("orchestration_v2_projection_turn_items AS item")
        ) {
          return Effect.succeed(ctor.unsafe("SELECT * FROM __missing_table_outer_compaction__"));
        }
        return Effect.succeed(statement);
      };

      const pruned = yield* maintenance
        .pruneEventStore(Effect.void, { coldPayloadsAfterDays: 7 })
        .pipe(Effect.provideService(Statement.CurrentTransformer, failOuterCompactionScan));
      assert.strictEqual(pruned.compactedColdTurnItemCount, 0);
      assert.strictEqual(pruned.compactedColdNodeCount, 0);
      assert.strictEqual(pruned.deletedOrphanColdChunkCount, 1);
      assert.isAtLeast(pruned.reclaimableBytes, 0);

      const [orphanRemaining] = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM orchestration_v2_cold_payloads WHERE thread_id = ${orphanThreadId}
      `;
      assert.strictEqual(orphanRemaining?.count, 0);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "guards orchestration_v2_cold_payloads via sqlite_master on pre-163 DBs and defaults coldPayloadsAfterDays to 7 with settings",
  () =>
    Effect.gen(function* () {
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const sink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const deletedThreadId = ThreadId.make("thread:pre163:deleted");
      const liveThreadId = ThreadId.make("thread:pre163:live");

      const deletedThread = makeThread(deletedThreadId, now);
      yield* sink.write({
        events: [
          {
            ...threadCreated(deletedThread, now),
            id: EventId.make("evt:pre163:del:create"),
          },
          {
            id: EventId.make("evt:pre163:del:item"),
            type: "turn-item.updated",
            threadId: deletedThreadId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("item:pre163:del"),
              threadId: deletedThreadId,
              runId: null,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed",
              title: "Deleted item",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "command_execution",
              input: "echo deleted",
              output: "deleted-content-".repeat(80),
              exitCode: 0,
            },
          },
          {
            id: EventId.make("evt:pre163:del:delete"),
            type: "thread.deleted",
            threadId: deletedThreadId,
            occurredAt: now,
            payload: { ...deletedThread, deletedAt: now, updatedAt: now },
          },
          {
            ...threadCreated(makeThread(liveThreadId, now), now),
            id: EventId.make("evt:pre163:live:create"),
          },
          {
            id: EventId.make("evt:pre163:live:item"),
            type: "turn-item.updated",
            threadId: liveThreadId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("item:pre163:live"),
              threadId: liveThreadId,
              runId: null,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed",
              title: "Live item",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "command_execution",
              input: "echo live",
              output: "live-content-".repeat(80),
              exitCode: 0,
            },
          },
        ],
      });

      // Part 1: Settings service defaults coldPayloadsAfterDays to 7 and honors null disables.
      const settingsService = yield* ServerSettings.ServerSettingsService;
      yield* TestClock.adjust("8 days");
      const disabledExplicit = yield* maintenance.compactColdPayloads({
        coldPayloadsAfterDays: null,
      });
      assert.strictEqual(disabledExplicit.compactedTurnItems, 0);

      yield* settingsService.updateSettings({ storageCleanup: { coldPayloadsAfterDays: null } });
      const disabledViaSettings = yield* maintenance.compactColdPayloads();
      assert.strictEqual(disabledViaSettings.compactedTurnItems, 0);

      yield* settingsService.updateSettings({ storageCleanup: { coldPayloadsAfterDays: 7 } });
      const defaultWithSettings = yield* maintenance.compactColdPayloads();
      assert.strictEqual(defaultWithSettings.compactedTurnItems, 1);
      assert.strictEqual(defaultWithSettings.chunksWritten, 1);

      // Part 2: Drop orchestration_v2_cold_payloads (simulating pre-163 offline doctor compaction).
      yield* sql`DROP TABLE orchestration_v2_cold_payloads`;

      const prunedPre163 = yield* maintenance.pruneEventStore();
      assert.isAbove(prunedPre163.purgedRowCount, 0);
      assert.strictEqual(prunedPre163.compactedColdTurnItemCount, 0);
      assert.strictEqual(prunedPre163.compactedColdNodeCount, 0);
      assert.strictEqual(prunedPre163.deletedOrphanColdChunkCount, 0);

      const directCompactPre163 = yield* maintenance.compactColdPayloads();
      assert.strictEqual(directCompactPre163.compactedTurnItems, 0);
      assert.strictEqual(directCompactPre163.chunksWritten, 0);

      const directSweepPre163 = yield* maintenance.sweepOrphanColdChunks();
      assert.strictEqual(directSweepPre163.deletedChunkCount, 0);

      const [tombstone] = yield* sql<{ readonly title: string }>`
        SELECT title FROM orchestration_v2_projection_threads WHERE thread_id = ${deletedThreadId}
      `;
      assert.strictEqual(tombstone?.title, ProjectionMaintenance.DELETED_THREAD_TITLE);
    }).pipe(Effect.provide(Layer.merge(layerTest, ServerSettings.layerTest()))),
);

it.effect(
  "fails closed and skips cold payload compaction when ServerSettingsService.getSettings fails",
  () =>
    Effect.gen(function* () {
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const sink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const baseSettings = yield* ServerSettings.ServerSettingsService;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:settings-failure:live");

      yield* sink.write({
        events: [
          {
            ...threadCreated(makeThread(threadId, now), now),
            id: EventId.make("evt:settings-failure:create"),
          },
          {
            id: EventId.make("evt:settings-failure:item"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("item:settings-failure:live"),
              threadId,
              runId: null,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed",
              title: "Live item",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "command_execution",
              input: "echo live",
              output: "live-content-".repeat(80),
              exitCode: 0,
            },
          },
        ],
      });

      yield* TestClock.adjust("8 days");

      const failingSettings = ServerSettings.ServerSettingsService.of({
        ...baseSettings,
        getSettings: Effect.fail(
          new ServerSettingsError({
            settingsPath: "<memory>",
            operation: "read-file",
            cause: new Error("simulated settings read failure"),
          }),
        ),
      });

      const compactWhenSettingsFail = yield* maintenance
        .compactColdPayloads()
        .pipe(Effect.provideService(ServerSettings.ServerSettingsService, failingSettings));
      assert.strictEqual(compactWhenSettingsFail.compactedTurnItems, 0);
      assert.strictEqual(compactWhenSettingsFail.chunksWritten, 0);

      const pruneWhenSettingsFail = yield* maintenance
        .pruneEventStore()
        .pipe(Effect.provideService(ServerSettings.ServerSettingsService, failingSettings));
      assert.strictEqual(pruneWhenSettingsFail.compactedColdTurnItemCount, 0);
      assert.strictEqual(pruneWhenSettingsFail.compactedColdNodeCount, 0);

      const [stillHot] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = 'item:settings-failure:live'
      `;
      assert.isFalse(ColdPayloadStore.isColdStubJson(stillHot!.payload_json));

      // Confirm the same item compacts normally once getSettings succeeds with the default 7 days.
      const compactedNormally = yield* maintenance.compactColdPayloads();
      assert.strictEqual(compactedNormally.compactedTurnItems, 1);
      assert.strictEqual(compactedNormally.chunksWritten, 1);
    }).pipe(Effect.provide(Layer.merge(layerTest, ServerSettings.layerTest()))),
);

it.effect(
  "prunes v1 thread events and receipts for migrated v2 threads without a legacy_imports row while keeping pending imports and v1 project events",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);

      const migratedThreadId = ThreadId.make("thread:v1-migrated-no-legacy-row");
      const pendingThreadId = ThreadId.make("thread:v1-pending-transcript");
      yield* sink.write({
        events: [
          {
            ...threadCreated(makeThread(migratedThreadId, now), now),
            id: EventId.make("evt:v2:migrated-created"),
          },
          {
            ...threadCreated(makeThread(pendingThreadId, now), now),
            id: EventId.make("evt:v2:pending-created"),
          },
        ],
      });

      yield* sql`
        INSERT INTO orchestration_v2_legacy_imports (
          thread_id, source_updated_at, shell_imported_at, transcript_imported_at,
          imported_message_count, last_error
        )
        VALUES (${pendingThreadId}, ${nowIso}, ${nowIso}, NULL, 0, NULL)
      `;

      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        )
        VALUES
          ('evt:v1:migrated', 'thread', ${migratedThreadId}, 1, 'thread.message-appended', ${nowIso}, 'user', '{}', '{}', 1),
          ('evt:v1:pending', 'thread', ${pendingThreadId}, 1, 'thread.message-appended', ${nowIso}, 'user', '{}', '{}', 1),
          ('evt:v1:project', 'project', 'project:keep', 1, 'project.created', ${nowIso}, 'user', '{}', '{}', 1)
      `;
      yield* sql`
        INSERT INTO orchestration_command_receipts (
          command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, command_type
        )
        VALUES
          ('cmd:v1:migrated', 'thread', ${migratedThreadId}, ${nowIso}, 1, 'accepted', 'legacy'),
          ('cmd:v1:pending', 'thread', ${pendingThreadId}, ${nowIso}, 1, 'accepted', 'legacy')
      `;

      const result = yield* maintenance.pruneEventStore();
      assert.strictEqual(result.deletedEventCount, 1);
      assert.strictEqual(result.deletedReceiptCount, 1);

      const remainingV1Events = yield* sql<{ readonly event_id: string }>`
        SELECT event_id FROM orchestration_events
        WHERE application_event_version = 1
        ORDER BY sequence ASC
      `;
      assert.deepStrictEqual(
        remainingV1Events.map((row) => row.event_id),
        ["evt:v1:pending", "evt:v1:project"],
      );

      const remainingReceipts = yield* sql<{ readonly command_id: string }>`
        SELECT command_id FROM orchestration_command_receipts
        WHERE command_type = 'legacy'
        ORDER BY rowid ASC
      `;
      assert.deepStrictEqual(
        remainingReceipts.map((row) => row.command_id),
        ["cmd:v1:pending"],
      );
    }).pipe(Effect.provide(layerTest)),
);

const { layerAll: compactionReplayLayer } = makePersistenceLayers();

it.layer(compactionReplayLayer)("ProjectionMaintenanceV2 and ProjectionReplay", (it) => {
  it.effect("prunes covered history, imported v1 events, and legacy receipts", () =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const threadId = ThreadId.make("thread:maintenance-compact");
      const thread = makeFixtureThread(threadId, now);
      const messageId = MessageId.make("message:maintenance-compact");
      const nodeId = NodeId.make("node:maintenance-compact");

      const threadStateEvent = (
        suffix: string,
        type: "thread.visited" | "thread.metadata-updated" | "thread.tags-updated",
      ): OrchestrationV2DomainEvent => ({
        id: EventId.make(`event:maintenance-compact:${suffix}`),
        type,
        threadId,
        providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
        occurredAt: now,
        payload: { ...thread, lastVisitedAt: now },
      });
      const userMessageEvent = (suffix: string, text: string) =>
        messageUpdatedEvent(
          `event:maintenance-compact:${suffix}`,
          makeMessage(threadId, messageId, now, { role: "user", text }),
        );
      const nodeStateEvent = (suffix: string, status: "running" | "completed") =>
        nodeUpdatedEvent(
          `event:maintenance-compact:${suffix}`,
          makeNode(threadId, nodeId, now, { status }),
        );
      const itemStateEvent = (suffix: string, text: string) =>
        turnItemUpdatedEvent(`event:maintenance-compact:${suffix}`, {
          id: TurnItemId.make("turn-item:maintenance-compact"),
          threadId,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "assistant_message",
          messageId,
          text,
          streaming: false,
        });

      yield* eventSink.write({
        events: [
          threadCreatedEvent("event:maintenance-compact:create", thread),
          threadStateEvent("meta", "thread.metadata-updated"),
          threadStateEvent("visit-1", "thread.visited"),
          userMessageEvent("message-1", "streaming"),
          nodeStateEvent("node-1", "running"),
          itemStateEvent("item-1", "streaming"),
          itemStateEvent("item-middle", "still streaming"),
          ...Array.from({ length: 501 }, (_, index) =>
            threadStateEvent(`history-${index}`, "thread.visited"),
          ),
          threadStateEvent("tags-1", "thread.tags-updated"),
          threadStateEvent("visit-2", "thread.visited"),
          userMessageEvent("message-2", "final"),
          nodeStateEvent("node-2", "completed"),
          itemStateEvent("item-2", "final"),
          // Older clients skip tag events, so these must not remove the rename above.
          threadStateEvent("tags-2", "thread.tags-updated"),
        ],
      });
      const beforeCompaction = yield* projections.getThreadProjection(threadId);

      const importedV1ThreadId = "thread:maintenance-compact-v1-imported";
      const pendingV1ThreadId = "thread:maintenance-compact-v1-pending";
      const insertV1Event = (streamId: string, version: number) => sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        )
        VALUES (
          ${`event:v1:${streamId}:${version}`}, 'thread', ${streamId}, ${version},
          'thread.message-appended', ${nowIso}, 'user', '{}', '{}', 1
        )
      `;
      yield* insertV1Event(importedV1ThreadId, 1);
      yield* insertV1Event(importedV1ThreadId, 2);
      yield* insertV1Event(pendingV1ThreadId, 1);
      yield* sql`
        INSERT INTO orchestration_v2_legacy_imports (
          thread_id, source_updated_at, shell_imported_at, transcript_imported_at,
          imported_message_count, last_error
        )
        VALUES
          (${importedV1ThreadId}, ${nowIso}, ${nowIso}, ${nowIso}, 2, NULL),
          (${pendingV1ThreadId}, ${nowIso}, ${nowIso}, NULL, 0, NULL)
        ON CONFLICT(thread_id) DO NOTHING
      `;
      yield* sql`
        INSERT INTO orchestration_command_receipts (
          command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, command_type
        )
        VALUES
          ('command:maintenance-compact:legacy', 'thread', ${importedV1ThreadId}, ${nowIso}, 1, 'accepted', 'legacy'),
          ('command:maintenance-compact:pending', 'thread', ${pendingV1ThreadId}, ${nowIso}, 1, 'accepted', 'legacy')
        ON CONFLICT(command_id) DO NOTHING
      `;

      const marked = yield* maintenance.pruneEventStore();
      yield* TestClock.adjust("1 day");
      const summary = yield* maintenance.pruneEventStore();
      assert.isAtLeast(summary.deletedEventCount, 504);
      assert.equal(marked.deletedReceiptCount + summary.deletedReceiptCount, 1);

      const remaining = yield* sql<{ readonly event_id: string }>`
        SELECT event_id FROM orchestration_events
        WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
        ORDER BY sequence ASC
      `;
      assert.deepEqual(
        remaining.map((row) => row.event_id),
        ["event:maintenance-compact:create", "event:maintenance-compact:tags-2"],
      );

      const remainingV1 = yield* sql<{ readonly stream_id: string }>`
        SELECT stream_id FROM orchestration_events
        WHERE application_event_version = 1
          AND stream_id IN (${importedV1ThreadId}, ${pendingV1ThreadId})
      `;
      assert.deepEqual(
        remainingV1.map((row) => row.stream_id),
        [pendingV1ThreadId],
      );

      const remainingReceipts = yield* sql<{ readonly command_id: string }>`
        SELECT command_id FROM orchestration_command_receipts
        WHERE command_id IN ('command:maintenance-compact:legacy', 'command:maintenance-compact:pending')
      `;
      assert.deepEqual(
        remainingReceipts.map((row) => row.command_id),
        ["command:maintenance-compact:pending"],
      );

      yield* sql`
        INSERT INTO orchestration_command_receipts (
          command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, command_type
        )
        VALUES ('command:maintenance-compact:ordinary', 'thread', ${threadId}, ${nowIso}, 1, 'accepted', 'thread.turn.start')
      `;
      yield* sql`
        UPDATE orchestration_v2_legacy_imports SET transcript_imported_at = ${nowIso}
        WHERE thread_id = ${pendingV1ThreadId}
      `;
      const afterImport = yield* maintenance.pruneEventStore();
      assert.equal(afterImport.deletedReceiptCount, 1);
      assert.deepEqual(yield* projections.getThreadProjection(threadId), beforeCompaction);
    }),
  );

  it.effect("verifies and rebuilds projections with cross-thread subagent relations", () =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const replay = yield* ProjectionReplay.ProjectionReplay;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const parentThreadId = ThreadId.make("thread:maintenance-cross-thread:parent");
      const childThreadId = ThreadId.make("thread:maintenance-cross-thread:child");
      const childProviderThreadId = ProviderThreadId.make(
        "provider-thread:maintenance-cross-thread:child",
      );
      const subagentId = NodeId.make("subagent:maintenance-cross-thread");
      const spawnTransferId = ContextTransferId.make("transfer:maintenance-cross-thread:spawn");
      const resultTransferId = ContextTransferId.make("transfer:maintenance-cross-thread:result");

      yield* eventSink.write({
        events: [
          threadCreatedEvent(
            "event:maintenance-cross:parent",
            makeFixtureThread(parentThreadId, now),
          ),
          threadCreatedEvent(
            "event:maintenance-cross:child",
            makeFixtureThread(childThreadId, now, {
              createdBy: "agent",
              creationSource: "provider",
              lineage: {
                parentThreadId,
                relationshipToParent: "subagent",
                rootThreadId: parentThreadId,
              },
            }),
          ),
          {
            id: EventId.make("event:maintenance-cross:subagent"),
            type: "subagent.updated",
            threadId: parentThreadId,
            nodeId: subagentId,
            providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
            occurredAt: now,
            payload: {
              id: subagentId,
              threadId: parentThreadId,
              runId: null,
              parentNodeId: NodeId.make("node:maintenance-cross:parent"),
              origin: "app_owned",
              createdBy: "agent",
              driver: TEST_PROVIDER_DRIVER,
              providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
              providerThreadId: childProviderThreadId,
              childThreadId,
              nativeTaskRef: null,
              prompt: "Inspect the child flow",
              title: "Cross-thread child",
              model: TEST_MODEL_SELECTION.model,
              status: "completed",
              result: "done",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          },
          {
            id: EventId.make("event:maintenance-cross:spawn-transfer"),
            type: "context-transfer.created",
            threadId: childThreadId,
            providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
            occurredAt: now,
            payload: {
              id: spawnTransferId,
              type: "subagent_spawn",
              sourceThreadId: parentThreadId,
              targetThreadId: childThreadId,
              sourcePoint: { threadId: parentThreadId },
              basePoint: null,
              sourceProviderInstanceId: TEST_PROVIDER_INSTANCE_ID,
              targetProviderInstanceId: TEST_PROVIDER_INSTANCE_ID,
              targetRunId: null,
              status: "consumed",
              resolution: null,
              createdBy: "agent",
              error: null,
              createdAt: now,
              updatedAt: now,
              consumedAt: now,
            },
          },
          providerThreadUpdatedEvent(
            "event:maintenance-cross:provider-thread",
            makeProviderThread(childThreadId, childProviderThreadId, now),
            now,
            parentThreadId,
          ),
          {
            id: EventId.make("event:maintenance-cross:result-transfer"),
            type: "context-transfer.created",
            threadId: parentThreadId,
            providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
            occurredAt: now,
            payload: {
              id: resultTransferId,
              type: "subagent_result",
              sourceThreadId: childThreadId,
              targetThreadId: parentThreadId,
              sourcePoint: { threadId: childThreadId },
              basePoint: null,
              sourceProviderInstanceId: TEST_PROVIDER_INSTANCE_ID,
              targetProviderInstanceId: TEST_PROVIDER_INSTANCE_ID,
              targetRunId: null,
              status: "consumed",
              resolution: null,
              createdBy: "system",
              error: null,
              createdAt: now,
              updatedAt: now,
              consumedAt: now,
            },
          },
        ],
      });

      const assertCrossThreadProjection = Effect.gen(function* () {
        const parent = yield* projectionStore.getThreadProjection(parentThreadId);
        const child = yield* projectionStore.getThreadProjection(childThreadId);
        const expectedTransferIds = [spawnTransferId, resultTransferId].toSorted();
        assert.deepEqual(
          parent.contextTransfers.map((transfer) => transfer.id).toSorted(),
          expectedTransferIds,
        );
        assert.deepEqual(
          child.contextTransfers.map((transfer) => transfer.id).toSorted(),
          expectedTransferIds,
        );
        assert.deepEqual(
          parent.providerThreads.map((providerThread) => providerThread.id),
          [childProviderThreadId],
        );
        assert.equal(child.thread.activeProviderThreadId, childProviderThreadId);
      });

      yield* assertCrossThreadProjection;
      assert.isTrue((yield* replay.verify).valid);
      yield* sql`
        UPDATE orchestration_v2_projection_provider_threads SET payload_json = '{}'
        WHERE provider_thread_id = ${childProviderThreadId}
      `;
      assert.deepEqual(
        new Set((yield* replay.verify).unreadableThreadIds),
        new Set([parentThreadId, childThreadId]),
      );
      assert.isTrue((yield* replay.rebuild).valid);
      yield* assertCrossThreadProjection;
    }),
  );

  it.effect(
    "allocates collision-free item positions beyond 100 items and rebuilds equivalently",
    () =>
      Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const replay = yield* ProjectionReplay.ProjectionReplay;
        const sql = yield* SqlClient.SqlClient;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:maintenance-many-items");
        const runId = RunId.make("run:maintenance-many-items");
        const providerThreadId = ProviderThreadId.make("provider-thread:maintenance-many-items");

        const items = Array.from({ length: 151 }, (_, index) =>
          makeDynamicToolItem(threadId, TurnItemId.make(`turn-item:many:${index}`), now, {
            runId,
            ordinal: index % 3,
            toolName: `tool-${index}`,
            input: { index },
            output: { completed: true },
          }),
        );

        yield* eventSink.write({
          events: [
            threadCreatedEvent("event:maintenance-many:thread", makeFixtureThread(threadId, now)),
            providerThreadUpdatedEvent(
              "event:maintenance-many:provider-thread",
              makeProviderThread(threadId, providerThreadId, now, { status: "active" }),
            ),
            runEvent("event:maintenance-many:run", "run.created", makeRun(threadId, runId, now)),
            ...items.map((item, index) =>
              turnItemUpdatedEvent(`event:maintenance-many:item:${index}`, item),
            ),
          ],
        });

        const beforeUpdate = yield* projectionStore.getThreadProjection(threadId);
        assert.equal(beforeUpdate.thread.activeProviderThreadId, providerThreadId);
        const ordinals = beforeUpdate.turnItems.map((item) => item.ordinal);
        assert.lengthOf(ordinals, 151);
        assert.equal(new Set(ordinals).size, 151);
        assert.isTrue(ordinals.every((ordinal) => ordinal > 1_000_000));
        assert.isTrue(
          ordinals.every((ordinal, index) => index === 0 || ordinal > ordinals[index - 1]!),
        );

        yield* eventSink.write({
          events: [
            turnItemUpdatedEvent("event:maintenance-many:update", {
              ...items[0]!,
              ordinal: 99_999_999,
              title: "Updated",
            }),
          ],
        });
        const afterUpdate = yield* projectionStore.getThreadProjection(threadId);
        assert.equal(afterUpdate.turnItems[0]?.ordinal, ordinals[0]);
        assert.equal((yield* projectionStore.getThreadShell(threadId))?.itemCount, 151);
        assert.isTrue((yield* replay.verify).valid);

        yield* sql`
          UPDATE orchestration_v2_projection_turn_items SET payload_json = '{}'
          WHERE turn_item_id = ${items[75]!.id}
        `;
        const broken = yield* replay.verify;
        assert.isFalse(broken.valid);
        assert.deepEqual(broken.unreadableThreadIds, [threadId]);

        const rebuilt = yield* replay.rebuild;
        assert.isTrue(rebuilt.valid);
        assert.lengthOf((yield* projectionStore.getThreadProjection(threadId)).turnItems, 151);
        assert.equal((yield* projectionStore.getThreadShell(threadId))?.itemCount, 151);
      }),
  );
});

it.effect.each(["events", "receipts"] as const)(
  "allows writes while compaction waits for the reader to discover obsolete %s",
  (kind) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "compaction-reader-" });
      const database = SqlitePersistence.layerFromPath(path.join(directory, "statev2.sqlite"));
      const maintenanceLayer = ProjectionMaintenance.layer.pipe(Layer.provideMerge(database));

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          INSERT INTO orchestration_v2_legacy_imports (
            thread_id, source_updated_at, shell_imported_at, transcript_imported_at,
            imported_message_count, last_error
          ) VALUES ('imported', ${now}, ${now}, ${now}, 1, NULL)
        `;
        for (const streamId of ["imported", "pending"]) {
          if (kind === "events") {
            yield* sql`
              INSERT INTO orchestration_events (
                event_id, aggregate_kind, stream_id, stream_version, event_type,
                occurred_at, actor_kind, payload_json, metadata_json, application_event_version
              ) VALUES (
                ${streamId}, 'thread', ${streamId}, 1, 'thread.message-appended',
                ${now}, 'user', '{}', '{}', 1
              )
            `;
          } else {
            yield* sql`
              INSERT INTO orchestration_command_receipts (
                command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence,
                status, command_type
              ) VALUES (${streamId}, 'thread', ${streamId}, ${now}, 1, 'accepted', 'legacy')
            `;
          }
        }
        yield* sql`CREATE TABLE concurrent_writes (value TEXT)`;

        const readerHeld = yield* Deferred.make<void>();
        const releaseReader = yield* Deferred.make<void>();
        const discoveryStarted = yield* Deferred.make<Tracer.Span>();
        const observeDiscovery: Statement.Transformer = (statement, _sql, _fiber, span) => {
          const [query] = statement.compile();
          const pageQuery =
            kind === "events" ? /^\s*SELECT\s+event\.sequence/ : /^\s*SELECT\s+receipt\.rowid/;
          return pageQuery.test(query)
            ? Deferred.succeed(discoveryStarted, span).pipe(
                Effect.andThen(Deferred.await(readerHeld)),
                Effect.as(statement),
              )
            : Effect.succeed(statement);
        };

        const compacted = yield* Deferred.make<void>();
        const compaction = yield* maintenance.pruneEventStore().pipe(
          Effect.provideService(Statement.CurrentTransformer, observeDiscovery),
          Effect.provideService(Statement.SpanPropagationEnabled, true),
          Effect.tap(() => Deferred.succeed(compacted, undefined)),
          Effect.forkChild,
        );
        const discoverySpan = yield* Deferred.await(discoveryStarted);

        const reader = yield* sql
          .withTransaction(
            Deferred.succeed(readerHeld, undefined).pipe(
              Effect.andThen(Deferred.await(releaseReader)),
            ),
          )
          .pipe(NodeSqliteClient.readOnly, Effect.forkChild);
        yield* Deferred.await(readerHeld);

        yield* sql`INSERT INTO concurrent_writes VALUES ('committed')`;
        assert.isFalse(yield* Deferred.isDone(compacted));
        assert.deepEqual(yield* sql`SELECT value FROM concurrent_writes`, [{ value: "committed" }]);

        if (kind === "events") {
          yield* sql`
            INSERT INTO orchestration_events (
              event_id, aggregate_kind, stream_id, stream_version, event_type,
              occurred_at, actor_kind, payload_json, metadata_json, application_event_version
            ) VALUES (
              'after-bound', 'thread', 'imported', 2, 'thread.message-appended',
              ${now}, 'user', '{}', '{}', 1
            )
          `;
        } else {
          yield* sql`
            INSERT INTO orchestration_command_receipts (
              command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence,
              status, command_type
            ) VALUES ('after-bound', 'thread', 'imported', ${now}, 1, 'accepted', 'legacy')
          `;
        }

        yield* Deferred.succeed(releaseReader, undefined);
        yield* Fiber.join(reader);
        const result = yield* Fiber.join(compaction);
        assert.equal(discoverySpan.attributes.get("db.connection"), "reader");
        assert.equal(result.deletedEventCount, kind === "events" ? 1 : 0);
        assert.equal(result.deletedReceiptCount, kind === "receipts" ? 1 : 0);
        const retained =
          kind === "events"
            ? yield* sql`SELECT event_id AS id FROM orchestration_events ORDER BY sequence`
            : yield* sql`SELECT command_id AS id FROM orchestration_command_receipts ORDER BY rowid`;
        assert.deepEqual(retained, [{ id: "pending" }, { id: "after-bound" }]);
      }).pipe(Effect.provide(maintenanceLayer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
