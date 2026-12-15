import * as NodeWorkerThreads from "node:worker_threads";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
} from "@onicode/contracts";
import type * as ProviderAdapter from "@onicode/provider-core/server/ProviderAdapter";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Scheduler from "effect/Scheduler";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import { vi } from "vite-plus/test";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ColdPayloadStore from "./ColdPayloadStore.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import { LIVE_STREAM_MAX_ITEMS, LiveStreamBufferError } from "./LiveStreamBudget.ts";
import { planProjectCommand } from "./ProjectCommands.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";
import {
  makeDynamicToolItem,
  makeMessage,
  makeNode,
  makePersistenceLayers,
  makeProviderSession,
  makeProviderThread,
  makeRun,
  makeThread,
  messageUpdatedEvent,
  nodeUpdatedEvent,
  noopEffectWorker,
  providerThreadUpdatedEvent,
  runEvent,
  TEST_PROVIDER_DRIVER,
  TEST_PROVIDER_INSTANCE_ID,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";

const layer = EventSink.layer.pipe(
  Layer.provideMerge(
    Layer.merge(
      EventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ),
  ),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "gpt-5" };
const driver = ProviderDriverKind.make("codex");

const appThread = (id: ThreadId, now: DateTime.Utc): OrchestrationV2AppThread => ({
  id,
  projectId: ProjectId.make("project"),
  title: id,
  createdBy: "user",
  creationSource: "web",
  providerInstanceId,
  modelSelection,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  deletedAt: null,
  settledOverride: null,
  settledAt: null,
  snoozedUntil: null,
  snoozedAt: null,
  lastVisitedAt: null,
});

const threadCreated = (id: ThreadId, now: DateTime.Utc): OrchestrationV2DomainEvent => ({
  id: EventId.make(`thread-created:${id}`),
  type: "thread.created",
  threadId: id,
  occurredAt: now,
  payload: appThread(id, now),
});

// Writers rebuild the record without the mark, as a provider adapter does on a wake.
const providerThreadUpdated = (input: {
  readonly event: string;
  readonly threadId: ThreadId;
  readonly id: ProviderThreadId;
  readonly firstRunOrdinal: number | null;
  readonly lastRunOrdinal: number | null;
  readonly scheduledSession?: boolean;
  readonly appThreadId?: ThreadId | null;
  readonly now: DateTime.Utc;
}): OrchestrationV2DomainEvent => ({
  id: EventId.make(`provider-thread:${input.event}`),
  type: "provider-thread.updated",
  threadId: input.threadId,
  driver,
  occurredAt: input.now,
  payload: {
    id: input.id,
    driver,
    providerInstanceId,
    providerSessionId: null,
    appThreadId: input.appThreadId === undefined ? input.threadId : input.appThreadId,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "active",
    firstRunOrdinal: input.firstRunOrdinal,
    lastRunOrdinal: input.lastRunOrdinal,
    handoffIds: [],
    forkedFrom: null,
    createdAt: input.now,
    updatedAt: input.now,
    ...(input.scheduledSession === undefined ? {} : { scheduledSession: input.scheduledSession }),
  },
});

it.effect("rejects a planned fork whose source was deleted before it committed", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const sourceId = ThreadId.make("fork-source");
    const targetId = ThreadId.make("fork-target");
    const source = appThread(sourceId, now);
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-created"),
          type: "thread.created",
          threadId: sourceId,
          occurredAt: now,
          payload: source,
        },
      ],
    });
    const plannedFork = {
      commandId: CommandId.make("fork"),
      commandType: "thread.fork",
      threadId: targetId,
      acceptedAt: now,
      effects: [],
      events: [
        {
          id: EventId.make("fork-created"),
          type: "thread.created" as const,
          threadId: targetId,
          occurredAt: now,
          payload: {
            ...source,
            id: targetId,
            forkedFrom: { type: "run" as const, threadId: sourceId, runId: RunId.make("run") },
          },
        },
      ],
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-deleted"),
          type: "thread.deleted",
          threadId: sourceId,
          occurredAt: now,
          payload: { ...source, deletedAt: now },
        },
      ],
    });
    const rejected = yield* sink.commitCommand(plannedFork);
    assert.equal(rejected.receipt.status, "rejected");
    assert.isFalse(rejected.committed);
    const replayed = yield* sink.commitCommand(plannedFork);
    assert.deepEqual(replayed.receipt, rejected.receipt);
    assert.isFalse(replayed.committed);
    const missing = yield* projections.getThread(targetId).pipe(Effect.flip);
    assert.instanceOf(missing, ProjectionStore.ProjectionStoreThreadNotFoundError);
  }).pipe(Effect.provide(layer)),
);

it.effect("marks a schedule's fresh session on every update of its provider thread", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("scheduled-session");
    const mainThreadId = ProviderThreadId.make("provider-thread:main");
    const sideThreadId = ProviderThreadId.make("provider-thread:scheduled");
    const laterThreadId = ProviderThreadId.make("provider-thread:later-schedule");
    const runId = (ordinal: number) => RunId.make(`run:${ordinal}`);
    const nodeId = (ordinal: number) => NodeId.make(`node:${ordinal}`);
    const runCreated = (
      ordinal: number,
      providerThreadId: ProviderThreadId,
      fresh = false,
    ): OrchestrationV2DomainEvent => ({
      id: EventId.make(`run-created:${ordinal}`),
      type: "run.created",
      threadId,
      runId: runId(ordinal),
      occurredAt: now,
      payload: {
        id: runId(ordinal),
        threadId,
        ordinal,
        providerInstanceId,
        modelSelection,
        providerThreadId,
        userMessageId: MessageId.make(`message:${ordinal}`),
        rootNodeId: nodeId(ordinal),
        activeAttemptId: null,
        status: "running",
        requestedAt: now,
        startedAt: now,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
        ...(fresh ? { freshContext: true } : {}),
      },
    });
    const conversation = (
      event: string,
      id: ProviderThreadId,
      firstRunOrdinal: number | null,
      lastRunOrdinal: number,
      scheduledSession?: boolean,
    ) =>
      providerThreadUpdated({
        event,
        threadId,
        id,
        firstRunOrdinal,
        lastRunOrdinal,
        now,
        ...(scheduledSession === undefined ? {} : { scheduledSession }),
      });
    const prompt = (
      id: string,
      ordinal: number,
      providerThreadId: ProviderThreadId,
      scheduled: boolean,
    ): OrchestrationV2DomainEvent => ({
      id: EventId.make(id),
      type: "turn-item.updated",
      threadId,
      runId: runId(ordinal),
      nodeId: nodeId(ordinal),
      occurredAt: now,
      payload: {
        id: TurnItemId.make(id),
        threadId,
        runId: runId(ordinal),
        nodeId: nodeId(ordinal),
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "user_message",
        createdBy: "system",
        creationSource: "server",
        ...(scheduled ? { scheduledTaskId: ScheduledTaskId.make("hourly") } : {}),
        messageId: MessageId.make(id),
        inputIntent: scheduled ? "turn_start" : "steer",
        text: scheduled ? "Check the build" : "Also run the tests",
        attachments: [],
      },
    });
    const marks = (events: ReadonlyArray<{ readonly event: OrchestrationV2DomainEvent }>) =>
      events.flatMap(({ event }) =>
        event.type === "provider-thread.updated" ? [event.payload.scheduledSession] : [],
      );

    yield* sink.write({ events: [threadCreated(threadId, now)] });
    const main = yield* sink.write({
      events: [runCreated(1, mainThreadId), conversation("main:1", mainThreadId, 1, 1)],
    });
    // The schedule's prompt comes after the provider thread in the same batch.
    const scheduled = yield* sink.write({
      events: [
        runCreated(2, sideThreadId, true),
        conversation("scheduled:2", sideThreadId, 2, 2),
        prompt("prompt:2", 2, sideThreadId, true),
      ],
    });
    // A live wake long after: clients may hold neither run 2 nor its prompt.
    const wake = yield* sink.write({
      events: [runCreated(3, sideThreadId), conversation("scheduled:3", sideThreadId, 2, 3)],
    });
    // A record rebuilt without its first run keeps the mark; a carried one is not trusted.
    const rebuilt = yield* sink.write({
      events: [
        conversation("scheduled:rebuilt", sideThreadId, null, 3),
        conversation("main:carried", mainThreadId, null, 1, true),
      ],
    });
    // The first prompt is the lowest placed, here not the first in the batch.
    yield* sink.write({ events: [runCreated(4, laterThreadId, true)] });
    const placed = yield* sink.write({
      reserveTurnItemPositions: {
        threadId,
        runId: runId(4),
        turnItemIds: [TurnItemId.make("prompt:4"), TurnItemId.make("steer:4")],
      },
      events: [
        conversation("later:4", laterThreadId, 4, 4),
        prompt("steer:4", 4, laterThreadId, false),
        prompt("prompt:4", 4, laterThreadId, true),
      ],
    });

    assert.deepEqual(
      [marks(main), marks(scheduled), marks(wake), marks(rebuilt), marks(placed)],
      [[undefined], [true], [true], [true, undefined], [true]],
    );
    const sql = yield* SqlClient.SqlClient;
    const runs = yield* sql<{ readonly ordinal: number; readonly scheduled_session: number }>`
      SELECT ordinal, scheduled_session FROM orchestration_v2_projection_runs
      WHERE thread_id = ${threadId} ORDER BY ordinal
    `;
    // Runs 2 and 4 were projected before their provider threads were marked.
    assert.deepEqual(
      runs.map((run) => [run.ordinal, run.scheduled_session]),
      [
        [1, 0],
        [2, 1],
        [3, 1],
        [4, 1],
      ],
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps a provider thread with the app thread that owns it", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const ownerId = ThreadId.make("native-session-owner");
    const otherId = ThreadId.make("native-session-other");
    const importId = ThreadId.make("native-session-import");
    // Both ids derive from the same native session, as an ACP child session's and an import's do.
    const providerThreadId = ProviderThreadId.make("provider-thread:native-session");
    const owner = () => sql<{ readonly thread_id: string }>`
      SELECT thread_id FROM orchestration_v2_projection_provider_threads
      WHERE provider_thread_id = ${providerThreadId}
    `;
    const record = (event: string, threadId: ThreadId, appThreadId: ThreadId | null = threadId) =>
      providerThreadUpdated({
        event,
        threadId,
        id: providerThreadId,
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        appThreadId,
        now,
      });

    yield* sink.write({
      events: [threadCreated(ownerId, now), threadCreated(otherId, now)],
    });
    yield* sink.write({ events: [record("owner", ownerId)] });
    const taken = yield* sink.write({ events: [record("other", otherId)] });
    assert.deepEqual(taken, []);
    assert.deepEqual(yield* owner(), [{ thread_id: ownerId }]);
    // A copy without an app thread neither takes the record nor frees it for the next writer.
    assert.deepEqual(yield* sink.write({ events: [record("other:unowned", otherId, null)] }), []);
    yield* sink.write({ events: [record("owner:unowned", ownerId, null)] });
    assert.deepEqual(yield* owner(), [{ thread_id: ownerId }]);
    assert.deepEqual(yield* sink.write({ events: [record("other:after", otherId)] }), []);

    // An import planned before the adapter recorded the session fails instead of taking it.
    const plannedImport = {
      commandId: CommandId.make("import"),
      commandType: "thread.create",
      threadId: importId,
      acceptedAt: now,
      effects: [],
      events: [threadCreated(importId, now), record("import", importId)],
    };
    const rejected = yield* sink.commitCommand(plannedImport);
    assert.equal(rejected.receipt.status, "rejected");
    assert.isFalse(rejected.committed);
    assert.deepEqual(yield* owner(), [{ thread_id: ownerId }]);
    const missing = yield* projections.getThread(importId).pipe(Effect.flip);
    assert.instanceOf(missing, ProjectionStore.ProjectionStoreThreadNotFoundError);
  }).pipe(Effect.provide(layer)),
);

it.effect("a malformed stored payload does not fail its provider thread's updates", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const at = DateTime.formatIso(now);
    const threadId = ThreadId.make("malformed-payloads");
    const brokenRun = ProviderThreadId.make("provider-thread:broken-run");
    const brokenPrompt = ProviderThreadId.make("provider-thread:broken-prompt");
    const brokenRecord = ProviderThreadId.make("provider-thread:broken-record");
    const update = (event: string, id: ProviderThreadId, firstRunOrdinal: number | null) =>
      providerThreadUpdated({
        event,
        threadId,
        id,
        firstRunOrdinal,
        lastRunOrdinal: firstRunOrdinal,
        now,
      });

    yield* sink.write({ events: [threadCreated(threadId, now)] });
    // Run 1's payload is broken; run 2 is fresh and its first prompt's payload is broken.
    for (const [ordinal, providerThreadId, payloadJson] of [
      [1, brokenRun, "{broken"],
      [2, brokenPrompt, JSON.stringify({ freshContext: true })],
    ] as const) {
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at,
          payload_json
        ) VALUES (${`run:${ordinal}`}, ${threadId}, ${ordinal}, 'codex', ${providerThreadId},
          'completed', ${at}, ${payloadJson})
      `;
    }
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items (
        turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
      ) VALUES ('prompt:2', ${threadId}, 'run:2', 1, 'user_message', 'completed', ${at},
        '{broken')
    `;
    // New first runs read the stored run and prompt.
    yield* sink.write({
      events: [
        update("broken-run:1", brokenRun, 1),
        update("broken-prompt:2", brokenPrompt, 2),
        update("broken-record", brokenRecord, null),
      ],
    });
    yield* sql`
      UPDATE orchestration_v2_projection_provider_threads SET payload_json = '{broken'
      WHERE provider_thread_id = ${brokenRecord}
    `;
    // Dropping the first run recomputes run 1's mark from its own payload.
    const written = yield* sink.write({
      events: [
        update("broken-run:reset", brokenRun, null),
        update("broken-record:again", brokenRecord, null),
      ],
    });
    assert.lengthOf(written, 2);
    const runs = yield* sql<{ readonly ordinal: number; readonly scheduled_session: number }>`
      SELECT ordinal, scheduled_session FROM orchestration_v2_projection_runs
      WHERE thread_id = ${threadId} ORDER BY ordinal
    `;
    assert.deepEqual(
      runs.map((run) => [run.ordinal, run.scheduled_session]),
      [
        [1, 0],
        [2, 0],
      ],
    );

    // A broken run is not current, and a broken record owns no native session.
    const attempt = { runId: RunId.make("run:1"), activeAttemptId: RunAttemptId.make("attempt") };
    const notCurrent = { committed: false, storedEvents: [] };
    assert.deepEqual(
      yield* sink.writeIfRunCurrent({
        ...attempt,
        threadId,
        expectedStatus: "completed",
        events: [],
      }),
      notCurrent,
    );
    assert.deepEqual(
      yield* sink.writeIfProviderThreadOwner({
        ...attempt,
        providerThreadId: brokenRun,
        expectedLastRunOrdinal: 1,
        events: [],
      }),
      notCurrent,
    );
    yield* sql`
      UPDATE orchestration_v2_projection_provider_threads SET payload_json = '{broken'
      WHERE provider_thread_id = ${brokenRecord}
    `;
    const importId = ThreadId.make("malformed-payloads:import");
    const imported = yield* sink.write({
      unlessNativeThreadOwned: {
        driver,
        providerInstanceId,
        appThreadId: importId,
        nativeThreadRef: { driver, nativeId: "native:import", strength: "strong" },
      },
      events: [threadCreated(importId, now)],
    });
    assert.lengthOf(imported, 1);
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps usage reported after a turn settled over the run's older snapshots", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const settledAt = yield* DateTime.now;
    const threadId = ThreadId.make("late-usage-thread");
    const providerInstanceId = ProviderInstanceId.make("acp");
    const driver = ProviderDriverKind.make("acp");
    const providerThread: OrchestrationV2ProviderThread = {
      id: ProviderThreadId.make("late-usage-provider-thread"),
      driver,
      providerInstanceId,
      providerSessionId: null,
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "active",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      contextUsage: { usedTokens: 22_468 },
      nativeMetadata: null,
      createdAt: settledAt,
      updatedAt: settledAt,
    };
    const runId = RunId.make("late-usage-run");
    const providerThreadUpdate = (
      id: string,
      payload: OrchestrationV2ProviderThread,
      fromRun: boolean,
    ): OrchestrationV2DomainEvent => ({
      id: EventId.make(id),
      type: "provider-thread.updated",
      threadId,
      ...(fromRun ? { runId } : {}),
      driver,
      providerInstanceId,
      occurredAt: payload.updatedAt,
      payload,
    });
    yield* sink.write({
      events: [
        {
          id: EventId.make("late-usage-thread-created"),
          type: "thread.created",
          threadId,
          occurredAt: settledAt,
          payload: {
            id: threadId,
            projectId: ProjectId.make("project"),
            title: "Late usage",
            createdBy: "user",
            creationSource: "web",
            providerInstanceId,
            modelSelection: { instanceId: providerInstanceId, model: "kimi" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
            forkedFrom: null,
            createdAt: settledAt,
            updatedAt: settledAt,
            archivedAt: null,
            deletedAt: null,
            settledOverride: null,
            settledAt: null,
            snoozedUntil: null,
            snoozedAt: null,
            lastVisitedAt: null,
          },
        },
      ],
    });
    const at = (milliseconds: number) => DateTime.add(settledAt, { milliseconds });
    // The run snapshots the thread while active (t=0) and at its close (t=10), both with
    // 22,468 tokens; the agent reports 22,521 at t=11; the run settles at t=15.
    const runTurn = (name: string) => {
      const thread = { ...providerThread, id: ProviderThreadId.make(name) };
      const write = (id: string, payload: OrchestrationV2ProviderThread, fromRun: boolean) =>
        sink.write({ events: [providerThreadUpdate(`${name}-${id}`, payload, fromRun)] });
      return {
        report: write(
          "report",
          { ...thread, status: "idle", contextUsage: { usedTokens: 22_521 }, updatedAt: at(11) },
          false,
        ),
        active: write("active", thread, true),
        closing: write("closing", { ...thread, updatedAt: at(10) }, true),
        settle: sink.writeWithEffects({
          keepStoredContextUsage: true,
          effects: [],
          events: [
            providerThreadUpdate(
              `${name}-settled`,
              { ...thread, status: "idle", updatedAt: at(15) },
              false,
            ),
          ],
        }),
        storedUsage: projections
          .getThreadRecords(threadId, ["providerThreads"])
          .pipe(
            Effect.map(
              ({ providerThreads }) =>
                providerThreads.find((candidate) => candidate.id === thread.id)?.contextUsage
                  ?.usedTokens,
            ),
          ),
      };
    };

    // The report is stored while the run's snapshots are still queued.
    const reportFirst = runTurn("report-first");
    yield* reportFirst.report;
    yield* reportFirst.active;
    yield* reportFirst.closing;
    yield* reportFirst.settle;
    assert.equal(yield* reportFirst.storedUsage, 22_521);

    // The run settles before the report is stored.
    const reportLast = runTurn("report-last");
    yield* reportLast.active;
    yield* reportLast.closing;
    yield* reportLast.settle;
    yield* reportLast.report;
    assert.equal(yield* reportLast.storedUsage, 22_521);

    // A compaction resets usage in the closing snapshot, in the same tick as the run's last update.
    const compacted = runTurn("compacted");
    yield* compacted.closing;
    yield* sink.write({
      events: [
        providerThreadUpdate(
          "compacted-reset",
          {
            ...providerThread,
            id: ProviderThreadId.make("compacted"),
            contextUsage: null,
            updatedAt: at(10),
          },
          true,
        ),
      ],
    });
    yield* compacted.settle;
    assert.isUndefined(yield* compacted.storedUsage);
  }).pipe(Effect.provide(layer)),
);

it.effect("tolerates malformed or schema-drifted stored rows when preserving context usage", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("corrupt-usage-thread");
    const providerInstanceId = ProviderInstanceId.make("acp");
    const driver = ProviderDriverKind.make("acp");
    const runId = RunId.make("corrupt-usage-run");
    const makeProviderThread = (id: string, usedTokens: number): OrchestrationV2ProviderThread => ({
      id: ProviderThreadId.make(id),
      driver,
      providerInstanceId,
      providerSessionId: null,
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      contextUsage: { usedTokens },
      nativeMetadata: null,
      createdAt: now,
      updatedAt: now,
    });

    yield* sink.write({ events: [threadCreated(threadId, now)] });

    // Case 1: malformed JSON in stored provider-thread payload_json must not fail writes or wipe usage.
    const malformedId = "corrupt-usage-malformed";
    yield* sink.write({
      events: [
        {
          id: EventId.make("corrupt-usage-seed-1"),
          type: "provider-thread.updated",
          threadId,
          driver,
          providerInstanceId,
          occurredAt: now,
          payload: makeProviderThread(malformedId, 100),
        },
      ],
    });
    yield* sql`
      UPDATE orchestration_v2_projection_provider_threads
      SET payload_json = '{broken'
      WHERE provider_thread_id = ${malformedId}
    `;
    yield* sink.writeWithEffects({
      keepStoredContextUsage: true,
      effects: [],
      events: [
        {
          id: EventId.make("corrupt-usage-heal-1"),
          type: "provider-thread.updated",
          threadId,
          runId,
          driver,
          providerInstanceId,
          occurredAt: now,
          payload: makeProviderThread(malformedId, 456),
        },
      ],
    });
    const healedMalformed = yield* projections
      .getThreadRecords(threadId, ["providerThreads"])
      .pipe(
        Effect.map(
          ({ providerThreads }) =>
            providerThreads.find((candidate) => candidate.id === ProviderThreadId.make(malformedId))
              ?.contextUsage?.usedTokens,
        ),
      );
    assert.equal(healedMalformed, 456);

    // Case 2: valid JSON with invalid updatedAt / schema-drifted contextUsage falls back to incoming event.
    const driftedId = "corrupt-usage-drifted";
    yield* sink.write({
      events: [
        {
          id: EventId.make("corrupt-usage-seed-2"),
          type: "provider-thread.updated",
          threadId,
          driver,
          providerInstanceId,
          occurredAt: now,
          payload: makeProviderThread(driftedId, 200),
        },
      ],
    });
    yield* sql`
      UPDATE orchestration_v2_projection_provider_threads
      SET payload_json = '{"contextUsage":{"usedTokens":"bad"},"updatedAt":"not-a-date"}'
      WHERE provider_thread_id = ${driftedId}
    `;
    yield* sink.writeWithEffects({
      keepStoredContextUsage: true,
      effects: [],
      events: [
        {
          id: EventId.make("corrupt-usage-heal-2"),
          type: "provider-thread.updated",
          threadId,
          runId,
          driver,
          providerInstanceId,
          occurredAt: now,
          payload: makeProviderThread(driftedId, 789),
        },
      ],
    });
    const healedDrifted = yield* projections
      .getThreadRecords(threadId, ["providerThreads"])
      .pipe(
        Effect.map(
          ({ providerThreads }) =>
            providerThreads.find((candidate) => candidate.id === ProviderThreadId.make(driftedId))
              ?.contextUsage?.usedTokens,
        ),
      );
    assert.equal(healedDrifted, 789);
  }).pipe(Effect.provide(layer)),
);

it.effect("skips a project command's pre-commit write when a thread command owns its id", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const commandId = CommandId.make("shared-command");
    yield* sink.commitRejectedCommand({
      commandId,
      threadId: ThreadId.make("thread"),
      commandType: "thread.archive",
      rejectedAt: now,
      error: "rejected",
    });
    const projectId = ProjectId.make("project");
    const planned = planProjectCommand({
      command: { type: "project.create", commandId, projectId, title: "P", workspaceRoot: "/p" },
      state: { project: undefined, workspaceOwner: undefined },
      eventId: EventId.make("project-created"),
      now,
    });
    assert.isTrue(Result.isSuccess(planned));
    if (!Result.isSuccess(planned)) return;
    let wrote = false;
    yield* sink
      .commitProjectCommand({
        commandId,
        projectId,
        commandType: "project.create",
        acceptedAt: now,
        event: planned.success,
        beforeCommit: Effect.sync(() => {
          wrote = true;
        }),
      })
      .pipe(Effect.flip);
    assert.isFalse(wrote);
  }).pipe(Effect.provide(layer)),
);

it.effect("drops a turn-end cancellation of a question answered after the terminal read it", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("question-race");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const providerTurnId = ProviderTurnId.make("provider-turn:question-race");
    const providerThreadId = ProviderThreadId.make("provider-thread:question-race");
    const nodeId = NodeId.make("node:question-race");
    const request: OrchestrationV2RuntimeRequest = {
      id: RuntimeRequestId.make("request:question-race"),
      nodeId,
      providerTurnId,
      nativeRequestRef: null,
      kind: "user_input",
      status: "pending",
      responseCapability: {
        type: "live",
        providerSessionId: ProviderSessionId.make("provider-session:question-race"),
      },
      createdAt: now,
      resolvedAt: null,
    };
    const node: OrchestrationV2ExecutionNode = {
      id: nodeId,
      threadId,
      runId: null,
      parentNodeId: null,
      rootNodeId: nodeId,
      kind: "user_input_request",
      status: "waiting",
      countsForRun: false,
      providerThreadId,
      providerTurnId,
      nativeItemRef: null,
      runtimeRequestId: request.id,
      checkpointScopeId: null,
      startedAt: now,
      completedAt: null,
    };
    const item: OrchestrationV2TurnItem = {
      id: TurnItemId.make("item:question-race"),
      threadId,
      runId: null,
      nodeId,
      providerThreadId,
      providerTurnId,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "waiting",
      title: "Which option?",
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "user_input_request",
      requestId: request.id,
      questions: [],
    };
    let eventSeq = 0;
    const events = (
      payloads: ReadonlyArray<
        | {
            readonly type: "runtime-request.updated";
            readonly payload: OrchestrationV2RuntimeRequest;
          }
        | { readonly type: "node.updated"; readonly payload: OrchestrationV2ExecutionNode }
        | { readonly type: "turn-item.updated"; readonly payload: OrchestrationV2TurnItem }
      >,
    ): Array<OrchestrationV2DomainEvent> =>
      payloads.map((entry) => ({
        ...entry,
        id: EventId.make(`question-race:${++eventSeq}`),
        threadId,
        occurredAt: now,
      }));
    const question = (status: {
      readonly request: OrchestrationV2RuntimeRequest["status"];
      readonly node: OrchestrationV2ExecutionNode["status"];
      readonly item: OrchestrationV2TurnItem["status"];
    }) =>
      events([
        {
          type: "runtime-request.updated",
          payload: {
            ...request,
            status: status.request,
            resolvedAt: status.request === "pending" ? null : now,
          },
        },
        {
          type: "node.updated",
          payload: {
            ...node,
            status: status.node,
            completedAt: status.node === "waiting" ? null : now,
          },
        },
        {
          type: "turn-item.updated",
          payload: {
            ...item,
            status: status.item,
            completedAt: status.item === "waiting" ? null : now,
          },
        },
      ]);
    const thread: OrchestrationV2AppThread = {
      id: threadId,
      projectId: ProjectId.make("project"),
      title: "Question race",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastVisitedAt: null,
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("question-race:thread"),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: thread,
        },
        ...question({ request: "pending", node: "waiting", item: "waiting" }),
      ],
    });
    // The turn's terminal read the question as pending, then the user's answer committed first.
    const staleCancellation = question({
      request: "cancelled",
      node: "cancelled",
      item: "cancelled",
    });
    yield* sink.write({
      events: question({ request: "resolved", node: "completed", item: "completed" }),
    });
    const stored = yield* sink.write({
      guardPendingRequestCancellations: true,
      events: staleCancellation,
    });
    assert.deepEqual(stored, []);
    const projection = yield* projections.getThreadProjection(threadId);
    assert.equal(
      projection.runtimeRequests.find((entry) => entry.id === request.id)?.status,
      "resolved",
    );
    assert.equal(projection.nodes.find((entry) => entry.id === nodeId)?.status, "completed");
    assert.equal(projection.turnItems.find((entry) => entry.id === item.id)?.status, "completed");
  }).pipe(Effect.provide(layer)),
);

it.effect("writeIfTurnItemUnchanged hydrates cold stubs before comparing payloads", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:cold-cas");
    const itemId = TurnItemId.make("item:cold-cas:1");

    const originalItem: OrchestrationV2TurnItem = {
      id: itemId,
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: "Original command",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "command_execution",
      input: "echo cas-test",
      output: "payload-line\n".repeat(120),
      exitCode: 0,
    };

    yield* sink.write({
      events: [
        threadCreated(threadId, now),
        {
          id: EventId.make("evt:cold-cas:item"),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: originalItem,
        },
      ],
    });

    const compacted = yield* ColdPayloadStore.compactColdPayloads(sql, {
      coldPayloadsAfterDays: 7,
      now: DateTime.add(now, { days: 10 }),
    });
    assert.strictEqual(compacted.compactedTurnItems, 1);

    const [stubRow] = yield* sql<{ readonly payload_json: string }>`
      SELECT payload_json FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ${itemId}
    `;
    assert.isTrue(ColdPayloadStore.isColdStubJson(stubRow!.payload_json));

    // Mismatched expected payload must NOT commit.
    const mismatched = yield* sink.writeIfTurnItemUnchanged({
      expected: { ...originalItem, title: "Wrong title" },
      events: [
        {
          id: EventId.make("evt:cold-cas:reject"),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: { ...originalItem, title: "Should not land" },
        },
      ],
    });
    assert.isFalse(mismatched.committed);

    // Matching expected payload MUST hydrate the cold stub, match, commit, and thaw the row.
    const matched = yield* sink.writeIfTurnItemUnchanged({
      expected: originalItem,
      events: [
        {
          id: EventId.make("evt:cold-cas:accept"),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: { ...originalItem, title: "Updated after CAS" },
        },
      ],
    });
    assert.isTrue(matched.committed);

    const [thawedRow] = yield* sql<{ readonly payload_json: string }>`
      SELECT payload_json FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ${itemId}
    `;
    assert.isFalse(ColdPayloadStore.isColdStubJson(thawedRow!.payload_json));
    assert.strictEqual(
      (yield* projections.getTurnItem({ threadId, itemId }))?.title,
      "Updated after CAS",
    );
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "keepRecordedAnswer preserves valid stored answers and tolerates malformed or schema-drifted runtime request rows",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:keep-recorded-answer");
      const providerTurnId = ProviderTurnId.make("provider-turn:keep-recorded-answer");
      const nodeId = NodeId.make("node:keep-recorded-answer");
      const providerSessionId = ProviderSessionId.make("provider-session:keep-recorded-answer");
      const later = DateTime.add(now, { seconds: 5 });
      const baseRequest = (
        id: RuntimeRequestId,
        options?: {
          readonly resolvedAt?: DateTime.Utc | null;
          readonly answers?: { readonly [key: string]: string | ReadonlyArray<string> };
        },
      ): OrchestrationV2RuntimeRequest => ({
        id,
        nodeId,
        providerTurnId,
        nativeRequestRef: null,
        kind: "user_input",
        status: "resolved",
        responseCapability: { type: "live", providerSessionId },
        createdAt: now,
        resolvedAt: options?.resolvedAt ?? now,
        ...(options?.answers === undefined ? {} : { answers: options.answers }),
      });

      const validId = RuntimeRequestId.make("req:valid");
      const malformedId = RuntimeRequestId.make("req:malformed");
      const driftedObjectId = RuntimeRequestId.make("req:drifted-object");
      const driftedPrimitiveId = RuntimeRequestId.make("req:drifted-primitive");

      yield* sink.write({
        events: [
          threadCreated(threadId, now),
          {
            id: EventId.make("evt:keep-answer:seed-valid"),
            type: "runtime-request.updated",
            threadId,
            occurredAt: now,
            payload: baseRequest(validId, { answers: { q1: "Yes" } }),
          },
          {
            id: EventId.make("evt:keep-answer:seed-malformed"),
            type: "runtime-request.updated",
            threadId,
            occurredAt: now,
            payload: baseRequest(malformedId, { answers: { q1: "Before corruption" } }),
          },
          {
            id: EventId.make("evt:keep-answer:seed-drifted-object"),
            type: "runtime-request.updated",
            threadId,
            occurredAt: now,
            payload: baseRequest(driftedObjectId, { answers: { q1: "Before drift" } }),
          },
          {
            id: EventId.make("evt:keep-answer:seed-drifted-primitive"),
            type: "runtime-request.updated",
            threadId,
            occurredAt: now,
            payload: baseRequest(driftedPrimitiveId, { answers: { q1: "Before primitive drift" } }),
          },
        ],
      });

      yield* sql`
        UPDATE orchestration_v2_projection_runtime_requests
        SET payload_json = ${"{not valid json"}
        WHERE thread_id = ${threadId} AND runtime_request_id = ${malformedId}
      `;
      yield* sql`
        UPDATE orchestration_v2_projection_runtime_requests
        SET payload_json = ${JSON.stringify({ answers: ["not-a-record"] })}
        WHERE thread_id = ${threadId} AND runtime_request_id = ${driftedObjectId}
      `;
      yield* sql`
        UPDATE orchestration_v2_projection_runtime_requests
        SET payload_json = ${JSON.stringify({ answers: 42 })}
        WHERE thread_id = ${threadId} AND runtime_request_id = ${driftedPrimitiveId}
      `;

      // Adapter re-reports resolved requests without answers: valid answers survive, bad rows do not crash projection.
      yield* sink.write({
        events: [
          {
            id: EventId.make("evt:keep-answer:update-valid"),
            type: "runtime-request.updated",
            threadId,
            occurredAt: later,
            payload: baseRequest(validId, { resolvedAt: later }),
          },
          {
            id: EventId.make("evt:keep-answer:update-malformed"),
            type: "runtime-request.updated",
            threadId,
            occurredAt: later,
            payload: baseRequest(malformedId, { resolvedAt: later }),
          },
          {
            id: EventId.make("evt:keep-answer:update-drifted-object"),
            type: "runtime-request.updated",
            threadId,
            occurredAt: later,
            payload: baseRequest(driftedObjectId, { resolvedAt: later }),
          },
          {
            id: EventId.make("evt:keep-answer:update-drifted-primitive"),
            type: "runtime-request.updated",
            threadId,
            occurredAt: later,
            payload: baseRequest(driftedPrimitiveId, { resolvedAt: later }),
          },
        ],
      });

      const projection = yield* projections.getThreadProjection(threadId);
      const byId = new Map(projection.runtimeRequests.map((entry) => [entry.id, entry]));
      assert.deepEqual(byId.get(validId)?.answers, { q1: "Yes" });
      assert.deepEqual(byId.get(malformedId)?.resolvedAt, later);
      assert.isUndefined(byId.get(malformedId)?.answers);
      assert.deepEqual(byId.get(driftedObjectId)?.resolvedAt, later);
      assert.isUndefined(byId.get(driftedObjectId)?.answers);
      assert.deepEqual(byId.get(driftedPrimitiveId)?.resolvedAt, later);
      assert.isUndefined(byId.get(driftedPrimitiveId)?.answers);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "dispatches EffectOutbox.onCancelled off-fiber for pending-only effects without deadlocking publishLane or caller locks",
  () => {
    const layerWithOutbox = EventSink.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          EventStore.layer,
          ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
          EffectOutbox.layer,
        ),
      ),
      Layer.provideMerge(SqlitePersistence.layerMemory),
    );
    return Effect.scoped(
      Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:outbox-cancel-no-deadlock");
        const callerLock = yield* Semaphore.make(1);
        const notifiedIds: Array<string> = [];
        const listenerDone = yield* Deferred.make<void>();

        yield* sink.write({
          events: [
            {
              id: EventId.make("evt:outbox-cancel:thread"),
              type: "thread.created",
              threadId,
              occurredAt: now,
              payload: appThread(threadId, now),
            },
          ],
        });

        const makeSteerEffect = (id: string) => ({
          id,
          commandId: CommandId.make(`cmd:${id}`),
          threadId,
          request: {
            type: "provider-turn.steer" as const,
            providerSessionId: ProviderSessionId.make("session:outbox-cancel"),
            providerThreadId: ProviderThreadId.make("provider-thread:outbox-cancel"),
            providerTurnId: ProviderTurnId.make("provider-turn:outbox-cancel"),
            runId: RunId.make("run:outbox-cancel:1"),
            messageId: MessageId.make(`msg:${id}`),
          },
        });

        yield* outbox.enqueue([
          makeSteerEffect("effect:steer:pending"),
          makeSteerEffect("effect:steer:running"),
        ]);
        // Claim one steer so it is `running` while the other stays `pending`.
        const firstClaim = yield* outbox.claimNext({ workerId: "worker-1" });
        assert.isTrue(Option.isSome(firstClaim));
        if (Option.isNone(firstClaim)) return;
        const runningId = firstClaim.value.id;
        const pendingId =
          runningId === "effect:steer:pending" ? "effect:steer:running" : "effect:steer:pending";

        yield* outbox.onCancelled!((effect) =>
          // Re-acquire the caller's non-reentrant lock AND write through EventSink's publishLane;
          // synchronous invocation inside signalCancellations would deadlock here.
          callerLock
            .withPermits(1)(
              sink.write({ events: [] }).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    notifiedIds.push(effect.id);
                  }),
                ),
                Effect.andThen(Deferred.succeed(listenerDone, undefined)),
              ),
            )
            .pipe(Effect.ignore),
        );

        yield* callerLock.withPermits(1)(
          sink.commitCommand({
            commandId: CommandId.make("cmd:stop:outbox-cancel"),
            threadId,
            commandType: "thread.stop",
            acceptedAt: now,
            events: [
              {
                id: EventId.make("evt:outbox-cancel:stop"),
                type: "thread.visited",
                threadId,
                occurredAt: now,
                payload: appThread(threadId, now),
              },
            ],
            effects: [],
            cancelUnsettledEffects: {
              effectTypes: ["provider-turn.steer"],
              reason: "stopped",
            },
          }),
        );

        yield* Deferred.await(listenerDone);
        assert.deepEqual(notifiedIds, [pendingId]);
      }),
    ).pipe(Effect.provide(layerWithOutbox));
  },
);

const isLiveStreamBufferError = Schema.is(LiveStreamBufferError);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const {
  layerDatabase,
  layerStores,
  layerEffectOutbox,
  layerCommandReceiptStore,
  layerAll: layerTest,
} = makePersistenceLayers();

describe("EventSinkV2 batching and isolation", () => {
  it.effect(
    "commits an ordered provider batch atomically and publishes only after the outer commit",
    () =>
      Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const store = yield* EventStore.EventStoreV2;
        const now = yield* DateTime.now;
        const thread = makeThread(ThreadId.make("thread:single-stream-batch"), now);
        yield* sink.write({ events: [threadCreatedEvent("batch-created", thread, now)] });

        const messageEvent = (id: string) =>
          messageUpdatedEvent(
            id,
            makeMessage(thread.id, MessageId.make("batch-message"), now, {
              text: id,
              streaming: true,
            }),
            now,
          );

        const highWater = yield* sink.latestSequence();
        const callerError = { _tag: "CallerError" } as const;
        assert.strictEqual(
          yield* sink.withProviderBatch(Effect.fail(callerError)).pipe(Effect.flip),
          callerError,
        );

        const failed = yield* sink
          .withProviderBatch(
            Effect.gen(function* () {
              yield* sink.write({ events: [messageEvent("batch-duplicate")] });
              yield* sink.write({ events: [messageEvent("batch-duplicate")] });
            }),
          )
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(failed));
        assert.equal(yield* sink.latestSequence(), highWater);
        assert.isEmpty((yield* projections.getThreadRecords(thread.id, ["messages"])).messages);

        const firstPublished = yield* Deferred.make<void>();
        const writesApplied = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const live = yield* sink.stream({ afterSequence: highWater }).pipe(
          Stream.tap(() => Deferred.succeed(firstPublished, undefined)),
          Stream.take(2),
          Stream.runCollect,
          Effect.forkScoped({ startImmediately: true }),
        );
        const batch = yield* sink
          .withProviderBatch(
            Effect.gen(function* () {
              yield* sink.write({ events: [messageEvent("batch-first")] });
              yield* sink.write({ events: [messageEvent("batch-second")] });
              assert.equal(
                (yield* projections.getThreadRecords(thread.id, ["messages"])).messages[0]?.text,
                "batch-second",
              );
              yield* Deferred.succeed(writesApplied, undefined);
              yield* Deferred.await(release);
            }),
          )
          .pipe(Effect.forkScoped({ startImmediately: true }));

        yield* Deferred.await(writesApplied);
        yield* TestClock.adjust(0);
        assert.isFalse(yield* Deferred.isDone(firstPublished));
        assert.isUndefined(yield* Effect.sync(() => batch.pollUnsafe()));

        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(batch);
        const published = yield* Fiber.join(live);
        assert.deepEqual(
          published.map((stored) => stored.event.id),
          ["batch-first", "batch-second"],
        );
        assert.deepEqual(
          yield* store.read({ afterSequence: highWater }).pipe(Stream.runCollect),
          published,
        );
      }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect(
    "isolates a rejected progress write and skips repeated tool state without touching its thread",
    () =>
      Effect.gen(function* () {
        const atomicBatches: Array<Set<unknown>> = [];
        const originalPostMessage = NodeWorkerThreads.Worker.prototype.postMessage;
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            vi
              .spyOn(NodeWorkerThreads.Worker.prototype, "postMessage")
              .mockImplementation(function (this: NodeWorkerThreads.Worker, ...args) {
                const [message] = args as [
                  {
                    readonly atomic?: boolean;
                    readonly batch?: ReadonlyArray<{ readonly params: unknown[] }>;
                  },
                ];
                if (message?.atomic === true && message.batch) {
                  atomicBatches.push(new Set(message.batch.flatMap((stmt) => stmt.params)));
                }
                return originalPostMessage.apply(this, args);
              }),
          ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        );

        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "progress-retry-" });
        const stores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provideMerge(SqlitePersistence.layerFromPath(path.join(dir, "statev2.sqlite"))),
        );

        yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const sql = yield* SqlClient.SqlClient;
          const now = yield* DateTime.now;
          const threads = ["repeat", "valid", "rejected"].map((id) =>
            makeThread(ThreadId.make(id), now),
          );
          yield* sink.write({
            events: threads.map((thread) => threadCreatedEvent(`created:${thread.id}`, thread)),
          });

          const nodes = threads.map((thread) =>
            nodeUpdatedEvent(
              `node-cache:${thread.id}`,
              makeNode(thread.id, NodeId.make(`node:${thread.id}`), now),
              now,
            ),
          );
          const first = nodes[0]!;
          yield* sink.write({ events: [first] });
          const before = yield* sink.latestSequence();
          const repeat = {
            ...first,
            id: EventId.make("repeat"),
            occurredAt: DateTime.add(now, { minutes: 1 }),
          };
          const writeProgress = (event: typeof first) =>
            sink.write({ events: [event], skipUnchangedNode: true });
          assert.deepEqual(yield* writeProgress(repeat), []);

          const acquired = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const lock = yield* sql
            .withTransaction(
              Deferred.succeed(acquired, undefined).pipe(Effect.andThen(Deferred.await(release))),
            )
            .pipe(Effect.forkScoped({ startImmediately: true }));
          yield* Deferred.await(acquired);

          atomicBatches.length = 0;
          const writers = yield* Effect.forEach(
            [nodes[1]!, { ...nodes[2]!, id: first.id }, repeat],
            (event) =>
              writeProgress(event).pipe(Effect.exit, Effect.forkScoped({ startImmediately: true })),
          );
          yield* TestClock.adjust(0);
          // A writer waiting behind the group must see its valid members, even on rollback.
          const next = yield* sql
            .withTransaction(projections.isNodeStored(nodes[1]!.payload))
            .pipe(Effect.forkScoped({ startImmediately: true }));

          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(lock);
          const [valid, rejected, skipped] = yield* Effect.forEach(writers, Fiber.join);
          assert.isTrue(yield* Fiber.join(next));

          const ids = [nodes[1]!.id, first.id, repeat.id];
          assert.deepEqual(
            atomicBatches.map((params) => ids.filter((id) => params.has(id))),
            [ids, ...ids.map((id) => [id])],
          );
          assert.deepEqual(
            valid,
            Exit.succeed([{ sequence: before + 1, commandId: null, event: nodes[1]! }]),
          );
          assert.isTrue(Exit.isFailure(rejected!));
          assert.deepEqual(skipped, Exit.succeed([]));
          assert.equal(yield* sink.latestSequence(), before + 1);
          assert.isTrue(yield* projections.isNodeStored(nodes[1]!.payload));
          assert.isFalse(yield* projections.isNodeStored(nodes[2]!.payload));
          assert.deepEqual((yield* projections.getThread(first.threadId)).updatedAt, now);
          assert.deepEqual(
            yield* sql`SELECT last_sequence FROM orchestration_v2_projection_metadata
              WHERE projection_name = 'thread-projections'`,
            [{ last_sequence: before + 1 }],
          );
        }).pipe(Effect.provide(EventSink.layer.pipe(Layer.provideMerge(stores))));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("commits other threads' writes ahead of a thread's queued provider snapshots", () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const busy = makeThread(ThreadId.make("busy"), now);
      const independent = makeThread(ThreadId.make("independent"), now);
      yield* sink.write({
        events: [
          threadCreatedEvent(`created:${busy.id}`, busy),
          threadCreatedEvent(`created:${independent.id}`, independent),
        ],
      });
      const highWater = yield* sink.latestSequence();
      const busyNode = nodeUpdatedEvent(
        `node-cache:${busy.id}`,
        makeNode(busy.id, NodeId.make(`node:${busy.id}`), now),
        now,
      );
      const snapshot = {
        type: "node.updated" as const,
        driver: TEST_PROVIDER_DRIVER,
        node: busyNode.payload,
      };
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const pulled = yield* Deferred.make<void>();
      let writes = 0;
      let pulls = 0;
      const input = yield* Queue.unbounded<typeof snapshot>();

      const provider = yield* sink
        .consumeProviderEvents(
          Stream.fromQueue(input).pipe(
            Stream.take(3),
            Stream.tap(() => (++pulls === 3 ? Deferred.succeed(pulled, undefined) : Effect.void)),
          ),
          () =>
            Effect.gen(function* () {
              const id = EventId.make(`busy-provider-${++writes}`);
              yield* sink.write({ events: [{ ...busyNode, id }] });
              if (writes > 1) return;
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(release);
            }),
          Effect.succeed(false),
          Effect.succeed(true),
        )
        .pipe(Effect.forkScoped({ startImmediately: true }));

      yield* Queue.offer(input, snapshot);
      yield* Deferred.await(started);
      yield* Queue.offerAll(
        input,
        [2, 3].map((n) => ({
          ...snapshot,
          node: { ...busyNode.payload, id: NodeId.make(`node:busy:${n}`) },
        })),
      );
      yield* Deferred.await(pulled);
      yield* TestClock.adjust(0);

      const writeEvent = (event: OrchestrationV2DomainEvent) =>
        sink.write({ events: [event] }).pipe(Effect.forkScoped({ startImmediately: true }));
      const sameThread = yield* writeEvent({ ...busyNode, id: EventId.make("busy-command") });
      const otherThread = yield* writeEvent(
        nodeUpdatedEvent(
          "independent",
          makeNode(independent.id, NodeId.make(`node:${independent.id}`), now),
          now,
        ),
      );
      const childOfBusy = yield* writeEvent(
        providerThreadUpdatedEvent(
          "busy-child",
          makeProviderThread(busy.id, ProviderThreadId.make("provider-thread:busy-child"), now),
          now,
          independent.id,
        ),
      );

      yield* TestClock.adjust(0);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(provider);
      yield* Fiber.join(sameThread);
      yield* Fiber.join(otherThread);
      yield* Fiber.join(childOfBusy);

      const store = yield* EventStore.EventStoreV2;
      const events = yield* store.read({ afterSequence: highWater }).pipe(Stream.runCollect);
      assert.deepEqual(
        events.map((stored) => stored.event.id),
        [
          "busy-provider-1",
          "independent",
          "busy-provider-2",
          "busy-provider-3",
          "busy-command",
          "busy-child",
        ],
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect.each(
    (["none", "duplicate", "after-write"] as const).flatMap((failure) =>
      [1, 10].map((streams) => ({ failure, streams })),
    ),
  )(
    "shares the writer and isolates failure=$failure across $streams independent consumers",
    ({ failure, streams }) => {
      const rollback = failure !== "none";
      const failedIndex = failure === "after-write" ? 0 : streams - 1;
      const jobError = { _tag: "InvalidUpdate" } as const;
      const writes: number[] = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (time, exit) => {
            end(time, exit);
            if (span.name === "orchestrationV2.EventSink.providerBatch" && Exit.isSuccess(exit)) {
              writes.push(Number(span.attributes.get("orchestration_v2.batch_writes")));
            }
          };
          return span;
        },
      });

      return Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const threads = Array.from({ length: streams }, (_, index) =>
          makeThread(ThreadId.make(`shared:${index}`), now),
        );
        yield* sink.write({
          events: threads.map((thread, index) => threadCreatedEvent(`created:${index}`, thread)),
        });
        const node = nodeUpdatedEvent(
          `node-cache:${threads[0]!.id}`,
          makeNode(threads[0]!.id, NodeId.make(`node:${threads[0]!.id}`), now),
          now,
        );
        yield* sink.write({ events: [node] });
        const highWater = yield* sink.latestSequence();
        const store = yield* EventStore.EventStoreV2;
        const publications = yield* Queue.unbounded<EventId>();
        yield* sink.stream({ afterSequence: highWater }).pipe(
          Stream.runForEach((stored) => Queue.offer(publications, stored.event.id)),
          Effect.forkScoped({ startImmediately: true }),
        );

        const pulled = yield* Deferred.make<void>();
        let arrivals = 0;
        const inputs = yield* Effect.forEach(threads, () =>
          Queue.unbounded<ProviderAdapter.ProviderAdapterEvent, Cause.Done>(),
        );
        const consumers = yield* Effect.forEach(inputs, (input, index) =>
          sink
            .consumeProviderEvents(
              Stream.fromQueue(input).pipe(
                Stream.tap(() =>
                  ++arrivals === streams ? Deferred.succeed(pulled, undefined) : Effect.void,
                ),
              ),
              (raw) =>
                raw.type === "message.updated"
                  ? Effect.gen(function* () {
                      if (failure === "after-write" && index !== failedIndex) {
                        assert.isTrue(yield* projections.isNodeStored(node.payload));
                      }
                      yield* sink.write({
                        events: [
                          {
                            id: EventId.make(
                              failure === "duplicate" && index === failedIndex
                                ? "created:0"
                                : `shared-event:${index}`,
                            ),
                            threadId: raw.message.threadId,
                            occurredAt: DateTime.add(now, { minutes: index + 1 }),
                            type: "message.updated",
                            payload: raw.message,
                          },
                          ...(failure === "after-write" && index === failedIndex
                            ? [
                                {
                                  ...node,
                                  id: EventId.make("rolled-back-node"),
                                  occurredAt: DateTime.add(now, { hours: 1 }),
                                  payload: {
                                    ...node.payload,
                                    status: "completed" as const,
                                    completedAt: now,
                                  },
                                },
                              ]
                            : []),
                        ],
                      });
                      if (failure === "after-write" && index === failedIndex) {
                        return yield* Effect.fail(jobError);
                      }
                    })
                  : Effect.void,
              Effect.succeed(false),
              Effect.succeed(true),
            )
            .pipe(Effect.exit, Effect.forkScoped({ startImmediately: true })),
        );

        for (let index = 0; index < threads.length; index++) {
          yield* Queue.offer(inputs[index]!, {
            type: "message.updated",
            driver: ProviderDriverKind.make("codex"),
            message: makeMessage(threads[index]!.id, MessageId.make(`message:${index}`), now, {
              text: `stream:${index}`,
              streaming: true,
            }),
          });
        }
        yield* Deferred.await(pulled);
        yield* Effect.forEach(inputs, Queue.end, { discard: true });
        const exits = yield* Effect.forEach(consumers, Fiber.join);

        if (rollback) {
          const exit = exits[failedIndex]!;
          assert.isTrue(Exit.isFailure(exit));
          if (failure === "after-write" && Exit.isFailure(exit)) {
            assert.strictEqual(Cause.squash(exit.cause), jobError);
          }
        }
        yield* TestClock.adjust(0);

        const replay = yield* store.read({ afterSequence: highWater }).pipe(Stream.runCollect);
        assert.deepEqual(
          replay.length === 0 ? [] : yield* Queue.takeN(publications, replay.length),
          replay.map((stored) => stored.event.id),
        );
        assert.equal(yield* Queue.size(publications), 0);
        assert.deepEqual(writes, rollback && streams === 1 ? [] : [streams - (rollback ? 1 : 0)]);
        assert.equal(yield* sink.latestSequence(), highWater + streams - (rollback ? 1 : 0));

        const sql = yield* SqlClient.SqlClient;
        assert.deepEqual(
          yield* sql`SELECT last_sequence FROM orchestration_v2_projection_metadata
            WHERE projection_name = 'thread-projections'`,
          [{ last_sequence: yield* sink.latestSequence() }],
        );
        for (let index = 0; index < threads.length; index++) {
          const failed = rollback && index === failedIndex;
          assert.lengthOf(
            (yield* projections.getThreadRecords(threads[index]!.id, ["messages"])).messages,
            failed ? 0 : 1,
          );
          assert.equal(
            DateTime.toEpochMillis((yield* projections.getThread(threads[index]!.id)).updatedAt),
            DateTime.toEpochMillis(failed ? now : DateTime.add(now, { minutes: index + 1 })),
          );
        }
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.fresh(layerTest)),
        Effect.withTracer(tracer),
        Effect.withTracerEnabled(true),
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({ ONICODE_PROVIDER_COMMIT_BATCHING: true }),
        ),
      );
    },
  );

  it.effect("groups shutdown commits across batches and stays idempotent", () => {
    let commits = 0;
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (time, exit) => {
          end(time, exit);
          if (span.name === "COMMIT") commits++;
        };
        return span;
      },
    });

    return Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const events = yield* EventStore.EventStoreV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const now = yield* DateTime.now;
      const threads = Array.from({ length: 65 }, (_, i) =>
        ThreadId.make(`shutdown-group:${String(i).padStart(2, "0")}`),
      );
      const sharedSession = makeProviderSession(ProviderSessionId.make("shutdown-shared"), now);

      yield* sink.write({
        events: threads.flatMap((threadId, i): OrchestrationV2DomainEvent[] => [
          threadCreatedEvent(`shutdown-create:${i}`, makeThread(threadId, now)),
          ...(i < 2
            ? [
                {
                  id: EventId.make(`shutdown-session:${i}`),
                  type: "provider-session.attached" as const,
                  threadId,
                  occurredAt: now,
                  payload: sharedSession,
                },
              ]
            : []),
          providerThreadUpdatedEvent(
            `shutdown-provider:${i}`,
            makeProviderThread(threadId, ProviderThreadId.make(`shutdown-provider:${i}`), now, {
              providerSessionId: i < 2 ? sharedSession.id : null,
              status: i === 1 || i === 32 ? "idle" : "active",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
            }),
          ),
        ]),
      });
      yield* outbox.enqueue(
        threads.map((threadId, i) => ({
          id: `shutdown-effect:${i}`,
          commandId: CommandId.make(`shutdown-command:${i}`),
          threadId,
          request: { type: "provider-turn.start" as const, runId: RunId.make(`shutdown-run:${i}`) },
        })),
      );

      let eventlessNotifications = 0;
      const recovery = yield* ProviderRuntimeRecovery.make.pipe(
        Effect.provide(ServerSettings.layerTest()),
        Effect.provideService(EffectOutbox.EffectOutboxV2, {
          ...outbox,
          signalCancellations: (ids) =>
            Effect.gen(function* () {
              assert.isTrue(Option.isNone(yield* Effect.serviceOption(sql.transactionService)));
              eventlessNotifications += ids.length;
              yield* outbox.signalCancellations(ids);
            }),
        }),
        Effect.provideService(EffectWorker.OrchestrationEffectWorkerV2, noopEffectWorker),
      );

      commits = 0;
      yield* recovery.reconcile("shutdown");
      assert.equal(commits, 3);

      const receipts =
        yield* sql`SELECT aggregate_id FROM orchestration_command_receipts WHERE command_type = 'provider-runtime.reconcile' ORDER BY aggregate_id`;
      assert.deepEqual(
        receipts.map((row) => row.aggregate_id),
        threads.filter((_, i) => i !== 1 && i !== 32),
      );
      assert.deepEqual(yield* projections.getRecoveryThreadIds("runtime"), []);
      assert.equal(eventlessNotifications, 2);
      for (const [i] of threads.entries()) {
        assert.equal(
          Option.getOrThrow(yield* outbox.get(`shutdown-effect:${i}`)).status,
          "cancelled",
        );
      }
      assert.equal(
        (yield* events.read({ afterSequence: 0 }).pipe(Stream.runCollect)).filter(
          (entry) =>
            entry.event.type === "provider-session.updated" &&
            entry.event.payload.id === sharedSession.id,
        ).length,
        1,
      );

      const highWater = yield* sink.latestSequence();
      yield* recovery.reconcile("shutdown");
      assert.equal(yield* sink.latestSequence(), highWater);
    }).pipe(
      Effect.provide(Layer.fresh(layerTest)),
      Effect.withTracer(tracer),
      Effect.withTracerEnabled(true),
      Effect.provideService(Statement.SpanPropagationEnabled, true),
    );
  });
});

it.layer(layerTest)("EventSinkV2 streaming, guards, and atomicity", (it) => {
  it.effect("projects oversized tool bodies once before replay and live RPC retention", () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const store = yield* EventStore.EventStoreV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const thread = makeThread(ThreadId.make("thread:large-stream-body"), now);
      const output = {
        content: [{ type: "text", text: "first line\n" + "x".repeat(9 * 1024 * 1024) }],
      };
      const tool = makeDynamicToolItem(thread.id, TurnItemId.make("tool:large-stream-body"), now, {
        status: "running",
        title: "Large tool",
        toolName: "mcp__large_tool",
        input: { query: "details" },
        output,
      });

      const [created] = yield* sink.write({
        events: [
          threadCreatedEvent("event:large-stream-body:created", thread),
          turnItemUpdatedEvent("event:large-stream-body:replay", tool),
        ],
      });
      const subscribe = () =>
        Stream.toPull(
          sink.stream({
            threadId: thread.id,
            afterSequence: created!.sequence,
            bounded: true,
          }),
        );
      const pull = yield* subscribe();
      const other = yield* subscribe();
      const replay = yield* pull;
      assert.lengthOf(replay, 1);
      assert.lengthOf(yield* other, 1);
      assert.equal(replay[0]!.event.type, "turn-item.updated");
      assert.isBelow(Buffer.byteLength(yield* encodeJson(replay)), 4_000);

      const stringify = yield* Effect.acquireRelease(
        Effect.sync(() => vi.spyOn(JSON, "stringify")),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      const [completed] = yield* sink.write({
        events: [
          turnItemUpdatedEvent("event:large-stream-body:live", {
            ...tool,
            status: "completed",
            completedAt: now,
          }),
        ],
      });
      const live = yield* pull;
      const otherLive = yield* other;
      assert.deepEqual(
        live.map((stored) => stored.sequence),
        [completed!.sequence],
      );
      // Both subscribers share one projected copy and the live budget estimates size without JSON.stringify.
      assert.strictEqual(otherLive[0], live[0]);
      assert.isEmpty(
        stringify.mock.calls.filter(([value]) => value === live[0] || value === otherLive[0]),
      );
      assert.isBelow(Buffer.byteLength(yield* encodeJson(live)), 4_000);
      for (const stored of [...replay, ...live]) {
        if (
          stored.event.type !== "turn-item.updated" ||
          stored.event.payload.type !== "dynamic_tool"
        ) {
          assert.fail("Expected dynamic_tool turn-item.updated event");
        }
        assert.notProperty(stored.event.payload, "output");
      }

      const persisted = yield* store.read({ threadId: thread.id }).pipe(Stream.runCollect);
      const fullEvent = persisted.find((stored) => stored.sequence === completed!.sequence)!.event;
      if (fullEvent.type !== "turn-item.updated" || fullEvent.payload.type !== "dynamic_tool") {
        assert.fail("Expected persisted dynamic_tool turn-item.updated event");
      }
      assert.deepEqual(fullEvent.payload.output, output);
      const detail = (yield* projections.getThreadProjection(thread.id)).turnItems.find(
        (item) => item.id === tool.id,
      );
      if (detail?.type !== "dynamic_tool") {
        assert.fail("Expected projected dynamic_tool turn item");
      }
      assert.deepEqual(detail.output, output);
    }),
  );

  it.effect("bounds live events while the high-water query is blocked for RPC subscribers", () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const thread = makeThread(ThreadId.make("thread:blocked-high-water"), now);
      const [created] = yield* sink.write({
        events: [threadCreatedEvent("event:blocked-high-water:created", thread)],
      });
      const readStarted = yield* Deferred.make<void>();
      const readClosed = yield* Deferred.make<void>();
      const blockHighWater: Statement.Transformer = (statement) => {
        const [query] = statement.compile();
        return query.includes("FROM orchestration_events") && query.includes("MAX(sequence)")
          ? Deferred.succeed(readStarted, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.ensuring(Deferred.succeed(readClosed, undefined)),
              Effect.as(statement),
            )
          : Effect.succeed(statement);
      };

      const reader = yield* sink
        .stream({ threadId: thread.id, afterSequence: created!.sequence, bounded: true })
        .pipe(
          Stream.provideService(Statement.CurrentTransformer, blockHighWater),
          Stream.runDrain,
          Effect.result,
          Effect.forkScoped,
        );
      yield* Deferred.await(readStarted);
      yield* sink.write({
        events: Array.from({ length: LIVE_STREAM_MAX_ITEMS + 1 }, (_, index) => ({
          id: EventId.make(`event:blocked-high-water:${index}`),
          type: "thread.metadata-updated" as const,
          threadId: thread.id,
          occurredAt: now,
          payload: { ...thread, title: `Updated ${index}` },
        })),
      });
      yield* Deferred.await(readClosed);
      const result = yield* Fiber.join(reader);
      assert.equal(result._tag, "Failure");
      if (result._tag === "Failure") {
        assert.equal(result.failure._tag, "EventSinkStreamError");
        assert.isTrue(isLiveStreamBufferError(result.failure.cause));
      }
    }),
  );

  it.effect(
    "keeps internal streams subscribed while replay is blocked beyond the RPC buffer cap",
    () =>
      Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const thread = makeThread(ThreadId.make("thread:internal-stream-burst"), now);
        const [created] = yield* sink.write({
          events: [threadCreatedEvent("event:internal-stream-burst:created", thread)],
        });
        const readStarted = yield* Deferred.make<void>();
        const releaseRead = yield* Deferred.make<void>();
        const blockHighWater: Statement.Transformer = (statement) => {
          const [query] = statement.compile();
          return query.includes("MAX(sequence)") && query.includes("FROM orchestration_events")
            ? Deferred.succeed(readStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseRead)),
                Effect.as(statement),
              )
            : Effect.succeed(statement);
        };
        const eventCount = LIVE_STREAM_MAX_ITEMS + 1;
        const reader = yield* sink
          .stream({ threadId: thread.id, afterSequence: created!.sequence })
          .pipe(
            Stream.provideService(Statement.CurrentTransformer, blockHighWater),
            Stream.take(eventCount),
            Stream.runCollect,
            Effect.forkScoped,
          );
        yield* Deferred.await(readStarted);
        const written = yield* sink.write({
          events: Array.from({ length: eventCount }, (_, index) => ({
            id: EventId.make(`event:internal-stream-burst:${index}`),
            type: "thread.metadata-updated" as const,
            threadId: thread.id,
            occurredAt: now,
            payload: { ...thread, title: `Updated ${index}` },
          })),
        });
        yield* Deferred.succeed(releaseRead, undefined);
        assert.deepEqual(
          (yield* Fiber.join(reader)).map((event) => event.sequence),
          written.map((event) => event.sequence),
        );
      }),
  );

  it.effect("filters worker replay and live queues without losing matching events", () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const thread = makeThread(ThreadId.make("thread:filtered-worker"), now);
      const other = makeThread(ThreadId.make("thread:filtered-worker-other"), now);
      const run = makeRun(thread.id, RunId.make("run:filtered-worker"), now);
      const otherRun = makeRun(other.id, RunId.make("run:filtered-worker-other"), now);

      const history = yield* sink.write({
        events: [
          threadCreatedEvent("event:filtered-worker:created", thread),
          threadCreatedEvent("event:filtered-worker:other", other),
          runEvent("event:filtered-worker:history", "run.updated", run),
          runEvent("event:filtered-worker:other-history", "run.updated", otherRun),
        ],
      });
      const original = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_events WHERE sequence = ${history[0]!.sequence}
      `;
      yield* Effect.acquireRelease(
        sql`UPDATE orchestration_events SET payload_json = 'unreadable unrelated payload'
            WHERE sequence = ${history[0]!.sequence}`,
        () =>
          sql`UPDATE orchestration_events SET payload_json = ${original[0]!.payload_json}
              WHERE sequence = ${history[0]!.sequence}`.pipe(Effect.orDie),
      );

      const pull = yield* Stream.toPull(
        sink.stream({ threadId: thread.id, eventType: "run.updated" }),
      );
      assert.deepEqual(
        (yield* pull).map((stored) => stored.sequence),
        [history[2]!.sequence],
      );
      // Closing a viewer must leave the worker subscribed to the same thread.
      yield* sink
        .stream({ threadId: thread.id, afterSequence: history[0]!.sequence, bounded: true })
        .pipe(Stream.runHead);

      yield* sink.write({
        events: Array.from({ length: LIVE_STREAM_MAX_ITEMS + 1 }, (_, index) => ({
          id: EventId.make(`event:filtered-worker:output:${index}`),
          type: "thread.metadata-updated" as const,
          threadId: thread.id,
          occurredAt: now,
          payload: { ...thread, title: `Output ${index}` },
        })),
      });
      const live = yield* sink.write({
        events: [
          runEvent("event:filtered-worker:live:1", "run.updated", {
            ...run,
            status: "interrupted",
          }),
          runEvent("event:filtered-worker:other-live", "run.updated", {
            ...otherRun,
            status: "interrupted",
          }),
          runEvent("event:filtered-worker:live:2", "run.updated", { ...run, status: "failed" }),
        ],
      });
      assert.deepEqual(
        (yield* pull).map((stored) => stored.sequence),
        [live[0]!.sequence, live[2]!.sequence],
      );
    }),
  );

  it.effect(
    "paginates catch-up beyond the event-store read limit and hands off cleanly to live",
    () =>
      Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:foundation-large-catch-up");
        const thread = makeThread(threadId, now);
        const eventCount = 1_005;
        const writtenCatchUp = yield* eventSink.write({
          events: [
            threadCreatedEvent("event:foundation-catch-up:0", thread),
            ...Array.from({ length: eventCount - 1 }, (_, index) => ({
              id: EventId.make(`event:foundation-catch-up:${index + 1}`),
              type: "thread.metadata-updated" as const,
              threadId,
              providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
              occurredAt: now,
              payload: { ...thread, title: `Catch-up update ${index + 1}` },
            })),
          ],
        });
        const replayed = yield* eventSink.stream({ threadId, afterSequence: 0 }).pipe(
          Stream.take(eventCount),
          Stream.runCollect,
          Effect.map((events) => Array.from(events)),
        );
        assert.lengthOf(replayed, eventCount);
        assert.deepEqual(
          replayed.map((stored) => stored.sequence),
          writtenCatchUp.map((stored) => stored.sequence),
        );

        let afterSequence = writtenCatchUp.at(-1)!.sequence;
        for (let index = 1; index <= 16; index += 1) {
          const nextEvent = {
            id: EventId.make(`event:foundation-stream-race:${index}`),
            type: "thread.metadata-updated" as const,
            threadId,
            providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
            occurredAt: now,
            payload: { ...thread, title: `Race update ${index}` },
          } satisfies OrchestrationV2DomainEvent;
          const reader = yield* eventSink
            .stream({ threadId, afterSequence })
            .pipe(Stream.runHead, Effect.forkChild);
          yield* Effect.yieldNow;
          const written = yield* eventSink.write({ events: [nextEvent] });
          const received = yield* Fiber.join(reader);
          assert.isTrue(Option.isSome(received));
          if (Option.isSome(received)) {
            assert.equal(received.value.sequence, written[0]!.sequence);
            afterSequence = written[0]!.sequence;
          }
        }
      }),
  );

  it.effect(
    "rolls back events, projections, receipts, and effects after a projection failure",
    () =>
      Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const eventStore = yield* EventStore.EventStoreV2;
        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const sql = yield* SqlClient.SqlClient;
        const now = yield* DateTime.now;
        const commandId = CommandId.make("command:foundation-atomic-failure");
        const threadId = ThreadId.make("thread:foundation-atomic-failure");
        const scopeId = CheckpointScopeId.make("scope:foundation-atomic-failure");

        const duplicateScopeOrdinalEvents = [1, 2].map(
          (index) =>
            ({
              id: EventId.make(`event:foundation-atomic-failure:${index}`),
              type: "checkpoint.captured",
              threadId,
              occurredAt: now,
              payload: {
                id: CheckpointId.make(`checkpoint:foundation-atomic-failure:${index}`),
                threadId,
                scopeId,
                runId: null,
                nodeId: NodeId.make("node:foundation-atomic-failure"),
                parentCheckpointId: null,
                ordinalWithinScope: 1,
                appRunOrdinal: null,
                ref: CheckpointRef.make(`checkpoint-ref:foundation-atomic-failure:${index}`),
                status: "ready" as const,
                files: [],
                capturedAt: now,
              },
            }) satisfies OrchestrationV2DomainEvent,
        );

        const exit = yield* Effect.exit(
          eventSink.commitCommand({
            commandId,
            threadId,
            commandType: "checkpoint.atomicity-test",
            acceptedAt: now,
            events: duplicateScopeOrdinalEvents,
            effects: [
              {
                id: "effect:foundation-atomic-failure",
                commandId,
                threadId,
                request: {
                  type: "provider-turn.start",
                  runId: RunId.make("run:foundation-atomic-failure"),
                },
              },
            ],
          }),
        );
        assert.equal(exit._tag, "Failure");
        assert.isTrue(Option.isNone(yield* receipts.getByCommandId(commandId)));
        assert.deepEqual(yield* outbox.listByCommandId(commandId), []);
        assert.deepEqual(
          yield* eventStore.readByCommandId({ commandId }).pipe(
            Stream.runCollect,
            Effect.map((events) => Array.from(events)),
          ),
          [],
        );
        const checkpointRows = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM orchestration_v2_projection_checkpoints
          WHERE thread_id = ${threadId}
        `;
        assert.equal(checkpointRows[0]?.count, 0);
      }),
  );

  it.effect("does not publish a stale provider start after an interrupt wins", () =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:foundation-stale-provider-start");
      const runId = RunId.make("run:foundation-stale-provider-start");
      const attemptId = RunAttemptId.make("run-attempt:foundation-stale-provider-start");
      const startingRun = makeRun(threadId, runId, now, {
        activeAttemptId: attemptId,
        status: "starting",
      });
      yield* eventSink.write({
        events: [
          threadCreatedEvent(
            "event:foundation-stale-provider-start:thread",
            makeThread(threadId, now),
          ),
          runEvent("event:foundation-stale-provider-start:run", "run.created", startingRun),
        ],
      });

      const captureEffect = {
        id: "effect:foundation-current-capture",
        commandId: CommandId.make("command:foundation-current-capture"),
        threadId,
        request: {
          type: "checkpoint.capture" as const,
          runId,
          scopeId: CheckpointScopeId.make("scope:foundation-current-capture"),
        },
      };
      assert.isTrue(
        (yield* eventSink.writeIfRunCurrent({
          threadId,
          runId,
          activeAttemptId: attemptId,
          expectedStatus: "starting",
          events: [],
          effects: [captureEffect],
        })).committed,
      );
      assert.isTrue(Option.isSome(yield* outbox.get(captureEffect.id)));
      yield* outbox.awaitAvailable;

      const staleCaptureEffect = { ...captureEffect, id: "effect:foundation-stale-capture" };
      const reachedPrecommitGap = yield* Deferred.make<void>();
      const releaseStaleStart = yield* Deferred.make<void>();
      const providerStartCount = yield* Ref.make(0);
      const staleStartFiber = yield* Effect.gen(function* () {
        yield* Deferred.succeed(reachedPrecommitGap, undefined);
        yield* Deferred.await(releaseStaleStart);
        const result = yield* eventSink.writeIfRunCurrent({
          threadId,
          runId,
          activeAttemptId: attemptId,
          expectedStatus: "starting",
          effects: [staleCaptureEffect],
          events: [
            runEvent("event:foundation-stale-provider-start:running", "run.updated", {
              ...startingRun,
              status: "running",
              startedAt: now,
            }),
          ],
        });
        if (result.committed) yield* Ref.update(providerStartCount, (count) => count + 1);
        return result;
      }).pipe(Effect.forkChild);

      yield* Deferred.await(reachedPrecommitGap);
      const interruptedAt = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          runEvent(
            "event:foundation-stale-provider-start:cancelled",
            "run.updated",
            { ...startingRun, status: "cancelled", completedAt: interruptedAt },
            interruptedAt,
          ),
        ],
      });
      yield* Deferred.succeed(releaseStaleStart, undefined);

      const staleResult = yield* Fiber.join(staleStartFiber);
      assert.isFalse(staleResult.committed);
      assert.isTrue(Option.isNone(yield* outbox.get(staleCaptureEffect.id)));
      assert.deepEqual(staleResult.storedEvents, []);
      assert.equal(yield* Ref.get(providerStartCount), 0);
      assert.equal(
        (yield* projectionStore.getThreadProjection(threadId)).runs[0]?.status,
        "cancelled",
      );
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("refuses a run-current write once an unpaired interrupt request is stored", () =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:foundation-interrupt-guard");
      const runId = RunId.make("run:foundation-interrupt-guard");
      const attemptId = RunAttemptId.make("run-attempt:foundation-interrupt-guard");
      const requestId = TurnItemId.make("turn-item:foundation-interrupt-guard:request");
      const resultId = TurnItemId.make("turn-item:foundation-interrupt-guard:result");
      const run = makeRun(threadId, runId, now, { activeAttemptId: attemptId, status: "running" });

      yield* eventSink.write({
        events: [
          threadCreatedEvent("event:foundation-interrupt-guard:thread", makeThread(threadId, now)),
          runEvent("event:foundation-interrupt-guard:run", "run.created", run),
        ],
      });
      const signalItem = (id: TurnItemId, type: "run_interrupt_request" | "run_interrupt_result") =>
        turnItemUpdatedEvent(`event:${id}`, {
          id,
          threadId,
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "completed",
          title: "Interrupt",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type,
          message: "Stopped",
        });
      const completeRun = (suffix: string) =>
        eventSink.writeIfRunCurrent({
          threadId,
          runId,
          activeAttemptId: attemptId,
          expectedStatus: "running",
          unlessInterruptRequested: { requestId, resultId },
          events: [
            runEvent(`event:foundation-interrupt-guard:waiting:${suffix}`, "run.updated", {
              ...run,
              status: "waiting",
            }),
          ],
        });

      yield* eventSink.write({ events: [signalItem(requestId, "run_interrupt_request")] });
      const refused = yield* completeRun("refused");
      assert.isFalse(refused.committed);
      assert.deepEqual(refused.storedEvents, []);

      yield* eventSink.write({ events: [signalItem(resultId, "run_interrupt_result")] });
      assert.isTrue((yield* completeRun("paired")).committed);
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("guards post-terminal provider-thread writes by attempt and run ordinal", () =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:foundation-provider-thread-owner");
      const runId = RunId.make("run:foundation-provider-thread-owner");
      const attemptId = RunAttemptId.make("attempt:foundation-provider-thread-owner");
      const replacementAttemptId = RunAttemptId.make(
        "attempt:foundation-provider-thread-owner:replacement",
      );
      const rootNodeId = NodeId.make("node:foundation-provider-thread-owner");
      const providerThreadId = ProviderThreadId.make(
        "provider-thread:foundation-provider-thread-owner",
      );
      const run = makeRun(threadId, runId, now, {
        providerThreadId,
        rootNodeId,
        activeAttemptId: attemptId,
        status: "completed",
      });
      const baseProviderThread = makeProviderThread(threadId, providerThreadId, now, {
        pendingBackgroundTasks: [
          { taskId: "bg-owner", description: "sleep 20", kind: "command" as const },
        ],
      });

      yield* eventSink.write({
        events: [
          threadCreatedEvent(
            "event:foundation-provider-thread-owner:thread",
            makeThread(threadId, now),
          ),
          runEvent("event:foundation-provider-thread-owner:run", "run.created", run),
          providerThreadUpdatedEvent(
            "event:foundation-provider-thread-owner:provider-thread",
            baseProviderThread,
          ),
        ],
      });

      const ownedClear = yield* eventSink.writeIfProviderThreadOwner({
        providerThreadId,
        runId,
        activeAttemptId: attemptId,
        expectedLastRunOrdinal: 1,
        events: [
          providerThreadUpdatedEvent("event:foundation-provider-thread-owner:clear", {
            ...baseProviderThread,
            pendingBackgroundTasks: [],
          }),
        ],
      });
      assert.isTrue(ownedClear.committed);
      assert.lengthOf(ownedClear.storedEvents, 1);

      const afterReplacement = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          runEvent(
            "event:foundation-provider-thread-owner:replacement-attempt",
            "run.updated",
            { ...run, activeAttemptId: replacementAttemptId, status: "running" },
            afterReplacement,
          ),
        ],
      });

      const supersededAttemptWrite = yield* eventSink.writeIfProviderThreadOwner({
        providerThreadId,
        runId,
        activeAttemptId: attemptId,
        expectedLastRunOrdinal: 1,
        events: [
          providerThreadUpdatedEvent(
            "event:foundation-provider-thread-owner:superseded-attempt",
            {
              ...baseProviderThread,
              status: "active",
              pendingBackgroundTasks: [
                { taskId: "bg-superseded", description: "should not land", kind: "command" },
              ],
              updatedAt: afterReplacement,
            },
            afterReplacement,
          ),
        ],
      });
      assert.isFalse(supersededAttemptWrite.committed);
      assert.deepEqual(supersededAttemptWrite.storedEvents, []);

      yield* eventSink.write({
        events: [
          runEvent(
            "event:foundation-provider-thread-owner:replacement-completed",
            "run.updated",
            { ...run, activeAttemptId: replacementAttemptId },
            afterReplacement,
          ),
          providerThreadUpdatedEvent(
            "event:foundation-provider-thread-owner:newer-run",
            {
              ...baseProviderThread,
              lastRunOrdinal: 2,
              status: "active",
              pendingBackgroundTasks: [],
              updatedAt: afterReplacement,
            },
            afterReplacement,
          ),
        ],
      });

      const staleOrdinalWrite = yield* eventSink.writeIfProviderThreadOwner({
        providerThreadId,
        runId,
        activeAttemptId: replacementAttemptId,
        expectedLastRunOrdinal: 1,
        events: [
          providerThreadUpdatedEvent(
            "event:foundation-provider-thread-owner:stale-ordinal",
            baseProviderThread,
            afterReplacement,
          ),
        ],
      });
      assert.isFalse(staleOrdinalWrite.committed);
      assert.deepEqual(staleOrdinalWrite.storedEvents, []);

      const projection = yield* projectionStore.getThreadProjection(threadId);
      const providerThread = projection.providerThreads.find(
        (candidate) => candidate.id === providerThreadId,
      );
      assert.isDefined(providerThread);
      assert.equal(providerThread?.lastRunOrdinal, 2);
      assert.equal(providerThread?.status, "active");
      assert.deepEqual(providerThread?.pendingBackgroundTasks ?? [], []);
    }),
  );
});

describe("EventSinkV2 commit ordering and interruption consistency", () => {
  it.effect.each(["direct", "provider-batch", "cancel-provider-batch"] as const)(
    "publishes live events in commit order across concurrent writers with %s",
    (mode) =>
      Effect.gen(function* () {
        const firstCommitted = yield* Deferred.make<void>();
        const releaseFirst = yield* Deferred.make<void>();
        const layerPausingOutbox = Layer.effect(
          EffectOutbox.EffectOutboxV2,
          Effect.gen(function* () {
            const delegate = yield* EffectOutbox.EffectOutboxV2;
            return EffectOutbox.EffectOutboxV2.of({
              ...delegate,
              notifyAvailable: (count) =>
                Deferred.succeed(firstCommitted, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseFirst)),
                  Effect.andThen(delegate.notifyAvailable(count)),
                ),
            });
          }),
        ).pipe(Layer.provide(layerEffectOutbox));
        const layerEventSink = EventSink.layerFromStores.pipe(
          Layer.provideMerge(layerStores),
          Layer.provide(
            Layer.mergeAll(
              layerPausingOutbox,
              layerCommandReceiptStore,
              ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
              TurnItemPositionStore.layer.pipe(Layer.provide(layerDatabase)),
              ThreadViewers.layer,
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const eventStore = yield* EventStore.EventStoreV2;
          const now = yield* DateTime.now;
          const first = makeThread(ThreadId.make("thread:foundation-publish-order:first"), now);
          const second = makeThread(ThreadId.make("thread:foundation-publish-order:second"), now);
          const highWater = yield* eventSink.latestSequence();
          const published = yield* eventSink
            .stream({ afterSequence: highWater })
            .pipe(Stream.take(2), Stream.runCollect, Effect.forkScoped({ startImmediately: true }));

          const firstWrite = yield* eventSink
            .writeWithEffects({
              events: [threadCreatedEvent("event:foundation-publish-order:first", first)],
              effects: [
                {
                  id: "effect:foundation-publish-order:first",
                  commandId: CommandId.make("command:foundation-publish-order:first"),
                  threadId: first.id,
                  request: { type: "terminal.cleanup" },
                },
              ],
            })
            .pipe(
              (write) => (mode === "direct" ? write : eventSink.withProviderBatch(write)),
              Effect.forkScoped,
            );
          yield* Deferred.await(firstCommitted);
          const secondWrite = yield* eventSink
            .write({
              events: [threadCreatedEvent("event:foundation-publish-order:second", second)],
            })
            .pipe(
              Effect.provideService(Scheduler.MaxOpsBeforeYield, Number.POSITIVE_INFINITY),
              Effect.forkScoped,
            );
          yield* Effect.yieldNow;
          const interrupted =
            mode === "cancel-provider-batch"
              ? yield* Fiber.interrupt(firstWrite).pipe(
                  Effect.forkScoped({ startImmediately: true }),
                )
              : undefined;
          yield* Deferred.succeed(releaseFirst, undefined);
          if (interrupted !== undefined) yield* Fiber.join(interrupted);
          else yield* Fiber.join(firstWrite);
          yield* Fiber.join(secondWrite);

          const delivered = Array.from(yield* Fiber.join(published));
          const persisted = Array.from(
            yield* eventStore.read({ afterSequence: highWater }).pipe(Stream.runCollect),
          );
          assert.deepEqual(
            delivered.map((stored) => [stored.sequence, stored.event.id]),
            persisted.map((stored) => [stored.sequence, stored.event.id]),
          );
          assert.deepEqual(
            new Set(persisted.map((stored) => stored.event.id)),
            new Set([
              "event:foundation-publish-order:first",
              "event:foundation-publish-order:second",
            ]),
          );
        }).pipe(Effect.provide(layerEventSink));
      }).pipe(Effect.provide(layerDatabase)),
  );

  it.effect.each(["cancel transaction", "fail transaction", "cancel publication"] as const)(
    "preserves event consistency and allows later writes after %s",
    (scenario) =>
      Effect.gen(function* () {
        const paused = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const committed = scenario === "cancel publication";
        const pause = Deferred.succeed(paused, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        );
        const layerPausingOutbox = Layer.effect(
          EffectOutbox.EffectOutboxV2,
          Effect.gen(function* () {
            const delegate = yield* EffectOutbox.EffectOutboxV2;
            return EffectOutbox.EffectOutboxV2.of({
              ...delegate,
              enqueue: (effects) =>
                delegate
                  .enqueue(effects)
                  .pipe(
                    Effect.andThen(!committed && effects.length > 0 ? pause : Effect.void),
                    Effect.andThen(
                      scenario === "fail transaction" && effects.length > 0
                        ? Effect.die("Injected transaction failure")
                        : Effect.void,
                    ),
                  ),
              notifyAvailable: (count) =>
                (committed ? pause : Effect.void).pipe(
                  Effect.andThen(delegate.notifyAvailable(count)),
                ),
            });
          }),
        ).pipe(Layer.provide(layerEffectOutbox));
        const layerEventSink = EventSink.layerFromStores.pipe(
          Layer.provide(
            Layer.mergeAll(
              layerStores,
              layerPausingOutbox,
              layerCommandReceiptStore,
              ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
              TurnItemPositionStore.layer.pipe(Layer.provide(layerDatabase)),
              ThreadViewers.layer,
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const now = yield* DateTime.now;
          const first = makeThread(ThreadId.make("thread:interrupted-publish:first"), now);
          const marker = makeThread(ThreadId.make("thread:interrupted-publish:marker"), now);
          const published = yield* eventSink
            .stream({ afterSequence: yield* eventSink.latestSequence() })
            .pipe(
              Stream.takeUntil((stored) => stored.event.threadId === marker.id),
              Stream.runCollect,
              Effect.forkScoped({ startImmediately: true }),
            );
          const writer = yield* eventSink
            .writeWithEffects({
              events: [threadCreatedEvent("event:interrupted-publish:first", first)],
              effects: [
                {
                  id: "effect:interrupted-publish:first",
                  commandId: CommandId.make("command:interrupted-publish:first"),
                  threadId: first.id,
                  request: { type: "terminal.cleanup" },
                },
              ],
            })
            .pipe(Effect.forkScoped);
          yield* Deferred.await(paused);
          if (scenario !== "fail transaction") writer.interruptUnsafe();
          if (scenario !== "cancel transaction") yield* Deferred.succeed(release, undefined);
          assert.equal((yield* Fiber.await(writer))._tag, "Failure");
          assert.equal(
            (yield* projections.getThreadShell(first.id))?.id ?? null,
            committed ? first.id : null,
          );
          assert.equal(
            Option.isSome(yield* outbox.get("effect:interrupted-publish:first")),
            committed,
          );
          yield* eventSink.write({
            events: [threadCreatedEvent("event:interrupted-publish:marker", marker)],
          });
          assert.deepEqual(
            Array.from(yield* Fiber.join(published), (stored) => stored.event.threadId),
            committed ? [first.id, marker.id] : [marker.id],
          );
        }).pipe(Effect.provide(Layer.mergeAll(layerEventSink, layerStores, layerEffectOutbox)));
      }).pipe(Effect.provide(layerDatabase)),
  );
});
