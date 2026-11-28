import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
} from "@onicode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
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

it.effect("rejects a planned fork whose source was deleted before it committed", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const sourceId = ThreadId.make("fork-source");
    const targetId = ThreadId.make("fork-target");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const source: OrchestrationV2AppThread = {
      id: sourceId,
      projectId: ProjectId.make("project"),
      title: "Source",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: sourceId, parentThreadId: null, relationshipToParent: null },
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
    const providerInstanceId = ProviderInstanceId.make("codex");
    const modelSelection = { instanceId: providerInstanceId, model: "gpt-5" };
    const driver = ProviderDriverKind.make("codex");
    const mainThreadId = ProviderThreadId.make("provider-thread:main");
    const sideThreadId = ProviderThreadId.make("provider-thread:scheduled");
    const runId = (ordinal: number) => RunId.make(`run:${ordinal}`);
    const nodeId = (ordinal: number) => NodeId.make(`node:${ordinal}`);
    const runCreated = (
      ordinal: number,
      providerThreadId: ProviderThreadId,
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
        ...(ordinal === 2 ? { freshContext: true } : {}),
      },
    });
    // Writers rebuild the record without the mark, as a provider adapter does on a wake.
    const providerThreadUpdated = (
      id: ProviderThreadId,
      firstRunOrdinal: number,
      lastRunOrdinal: number,
    ): OrchestrationV2DomainEvent => ({
      id: EventId.make(`provider-thread:${id}:${lastRunOrdinal}`),
      type: "provider-thread.updated",
      threadId,
      driver,
      occurredAt: now,
      payload: {
        id,
        driver,
        providerInstanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "active",
        firstRunOrdinal,
        lastRunOrdinal,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      },
    });
    const marks = (events: ReadonlyArray<{ readonly event: OrchestrationV2DomainEvent }>) =>
      events.flatMap(({ event }) =>
        event.type === "provider-thread.updated" ? [event.payload.scheduledSession] : [],
      );

    yield* sink.write({
      events: [
        {
          id: EventId.make("thread-created"),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: {
            id: threadId,
            projectId: ProjectId.make("project"),
            title: "Scheduled session",
            createdBy: "user",
            creationSource: "web",
            providerInstanceId,
            modelSelection,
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
          },
        },
      ],
    });
    const main = yield* sink.write({
      events: [runCreated(1, mainThreadId), providerThreadUpdated(mainThreadId, 1, 1)],
    });
    // The schedule's prompt comes after the provider thread in the same batch.
    const scheduled = yield* sink.write({
      events: [
        runCreated(2, sideThreadId),
        providerThreadUpdated(sideThreadId, 2, 2),
        {
          id: EventId.make("prompt:2"),
          type: "turn-item.updated",
          threadId,
          runId: runId(2),
          nodeId: nodeId(2),
          occurredAt: now,
          payload: {
            id: TurnItemId.make("prompt:2"),
            threadId,
            runId: runId(2),
            nodeId: nodeId(2),
            providerThreadId: sideThreadId,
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
            scheduledTaskId: ScheduledTaskId.make("hourly"),
            messageId: MessageId.make("message:2"),
            inputIntent: "turn_start",
            text: "Check the build",
            attachments: [],
          },
        },
      ],
    });
    // A live wake long after: clients may hold neither run 2 nor its prompt.
    const wake = yield* sink.write({
      events: [runCreated(3, sideThreadId), providerThreadUpdated(sideThreadId, 2, 3)],
    });

    assert.deepEqual([marks(main), marks(scheduled), marks(wake)], [[undefined], [true], [true]]);
    const sql = yield* SqlClient.SqlClient;
    const runs = yield* sql<{ readonly ordinal: number; readonly scheduled_session: number }>`
      SELECT ordinal, scheduled_session FROM orchestration_v2_projection_runs
      WHERE thread_id = ${threadId} ORDER BY ordinal
    `;
    // Run 2 was projected before its provider thread was marked.
    assert.deepEqual(
      runs.map((run) => [run.ordinal, run.scheduled_session]),
      [
        [1, 0],
        [2, 1],
        [3, 1],
      ],
    );
  }).pipe(Effect.provide(layer)),
);
