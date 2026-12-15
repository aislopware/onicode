import { assert, it } from "@effect/vitest";
import {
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
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as ColdPayloadStore from "./ColdPayloadStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import { planProjectCommand } from "./ProjectCommands.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layer = EventSink.layer.pipe(
  Layer.provideMerge(
    Layer.merge(
      EventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ),
  ),
  Layer.provideMerge(Sqlite.layerMemory),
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
      Layer.provideMerge(Sqlite.layerMemory),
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
