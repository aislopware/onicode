import { describe, expect, it } from "@effect/vitest";
import {
  CheckpointId,
  DEFAULT_SERVER_SETTINGS,
  EventId,
  MessageId,
  type OrchestrationV2ThreadProjection,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@onicode/contracts";
import { latestExecutedRun } from "@onicode/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";

import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as IdleCompactionService from "./IdleCompactionService.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

import { idleCompactionWindow, type IdleCompactionRecords } from "./IdleCompaction.ts";

const NOW_MS = Date.parse("2026-10-19T12:00:00.000Z");
const MINUTE_MS = 60_000;
const at = (offset = 0) => DateTime.makeUnsafe(NOW_MS + offset);
const threadId = ThreadId.make("idle-thread");
const runId = RunId.make("run-1");
const instanceId = ProviderInstanceId.make("claudeAgent");
const providerThreadId = ProviderThreadId.make("provider-thread");
const modelSelection = { instanceId, model: "claude-opus-5-5" };
const noScheduledTasks = Layer.mock(ScheduledTaskService.ScheduledTaskService)({
  findSettled: () => Effect.succeed(null),
});

function records(
  usage: { readonly usedTokens?: number; readonly cacheExpiresInMs?: number } = {},
): { -readonly [Key in keyof IdleCompactionRecords]: IdleCompactionRecords[Key] } {
  const messageId = MessageId.make("message-1");
  const nodeId = NodeId.make("root-node");
  return {
    thread: {
      id: threadId,
      projectId: ProjectId.make("project"),
      title: "Idle thread",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId: instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: providerThreadId,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: at(-MINUTE_MS),
      updatedAt: at(),
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: at(),
      deletedAt: null,
    },
    runs: [
      {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection,
        providerThreadId,
        userMessageId: messageId,
        rootNodeId: nodeId,
        activeAttemptId: null,
        status: "completed",
        requestedAt: at(-MINUTE_MS),
        startedAt: at(-MINUTE_MS),
        completedAt: at(),
        checkpointId: null,
        contextHandoffId: null,
      },
    ],
    messages: [
      {
        id: messageId,
        threadId,
        runId,
        nodeId,
        role: "user",
        text: "Explain this code",
        attachments: [],
        streaming: false,
        createdBy: "user",
        creationSource: "web",
        createdAt: at(-MINUTE_MS),
        updatedAt: at(-MINUTE_MS),
      },
    ],
    providerThreads: [
      {
        id: providerThreadId,
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: instanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: nodeId,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [],
        createdAt: at(-MINUTE_MS),
        updatedAt: at(),
      },
    ],
    providerTurns: [
      {
        id: ProviderTurnId.make("provider-turn-1"),
        providerThreadId,
        nodeId,
        runAttemptId: null,
        nativeTurnRef: null,
        ordinal: 1,
        status: "completed",
        startedAt: at(-MINUTE_MS),
        completedAt: at(),
        tokenUsage: {
          usedTokens: usage.usedTokens ?? 250_000,
          ...(usage.cacheExpiresInMs === undefined
            ? {}
            : { promptCacheExpiresAt: DateTime.formatIso(at(usage.cacheExpiresInMs)) }),
          updatedAt: DateTime.formatIso(at()),
        },
      },
    ],
    runtimeRequests: [],
    turnItems: [],
    contextTransfers: [],
  };
}

describe("idleCompactionWindow", () => {
  it("skips small contexts, unknown expiry, other providers, switched threads, compactions, and side chats", () => {
    const cache = { cacheExpiresInMs: 60 * MINUTE_MS };
    expect(idleCompactionWindow(records({ ...cache, usedTokens: 199_999 }), NOW_MS)).toBeNull();
    expect(idleCompactionWindow(records(), NOW_MS)).toBeNull();
    const codex = records(cache);
    codex.providerThreads = [
      { ...codex.providerThreads[0]!, driver: ProviderDriverKind.make("codex") },
    ];
    expect(idleCompactionWindow(codex, NOW_MS)).toBeNull();
    const switched = records(cache);
    switched.thread = { ...switched.thread, providerInstanceId: ProviderInstanceId.make("codex") };
    expect(idleCompactionWindow(switched, NOW_MS)).toBeNull();
    const modelSwitched = records(cache);
    modelSwitched.thread = {
      ...modelSwitched.thread,
      modelSelection: { instanceId, model: "claude-sonnet-4-6" },
    };
    expect(idleCompactionWindow(modelSwitched, NOW_MS)).toBeNull();
    const compacted = records(cache);
    compacted.messages = [{ ...compacted.messages[0]!, text: "/compact" }];
    expect(idleCompactionWindow(compacted, NOW_MS)).toBeNull();
    const compactedWithArgs = records(cache);
    compactedWithArgs.messages = [
      { ...compactedWithArgs.messages[0]!, text: "/compact keep the API schema" },
    ];
    expect(idleCompactionWindow(compactedWithArgs, NOW_MS)).toBeNull();
    // Claude compacted on its own after the last usage report, and reported no new count.
    const autoCompacted = records(cache);
    const compaction = {
      id: TurnItemId.make("compaction"),
      threadId,
      runId,
      nodeId: NodeId.make("root-node"),
      providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 5,
      status: "completed",
      title: "Context compacted",
      startedAt: at(1),
      completedAt: at(1),
      updatedAt: at(1),
      type: "compaction",
      driver: ProviderDriverKind.make("claudeAgent"),
    } as const;
    autoCompacted.turnItems = [compaction];
    expect(idleCompactionWindow(autoCompacted, NOW_MS)).toBeNull();
    const steered = records(cache);
    steered.runs = [
      ...steered.runs,
      {
        ...steered.runs[0]!,
        id: RunId.make("run-2"),
        ordinal: 2,
        userMessageId: MessageId.make("message-2"),
        status: "cancelled",
        startedAt: null,
      },
    ];
    expect(idleCompactionWindow(steered, NOW_MS)?.runId).toBe(runId);
    // A turn Claude itself reported as cancelled did run, so it stays the latest.
    steered.runs = steered.runs.map((run) => ({ ...run, startedAt: at(-MINUTE_MS) }));
    expect(idleCompactionWindow(steered, NOW_MS)).toBeNull();
    // A held message resumed after a later run ended: the run that ended last is the latest.
    const resumed = records(cache);
    resumed.runs = [
      ...resumed.runs,
      {
        ...resumed.runs[0]!,
        id: RunId.make("run-2"),
        ordinal: 2,
        userMessageId: MessageId.make("message-2"),
        status: "interrupted",
        startedAt: at(-2 * MINUTE_MS),
        completedAt: at(-MINUTE_MS),
      },
    ];
    expect(idleCompactionWindow(resumed, NOW_MS)?.runId).toBe(runId);
    resumed.runs = [
      ...resumed.runs,
      {
        ...resumed.runs[0]!,
        id: RunId.make("run-3"),
        ordinal: 3,
        userMessageId: MessageId.make("message-3"),
        status: "queued",
        startedAt: null,
        completedAt: null,
      },
    ];
    expect(idleCompactionWindow(resumed, NOW_MS)).toBeNull();
    const archived = records(cache);
    archived.thread = { ...archived.thread, archivedAt: at() };
    expect(idleCompactionWindow(archived, NOW_MS)).toBeNull();
    const sideChat = records(cache);
    expect(idleCompactionWindow(sideChat, NOW_MS)).not.toBeNull();
    sideChat.thread = {
      ...sideChat.thread,
      lineage: { ...sideChat.thread.lineage, relationshipToParent: "fork", sideChat: true },
    };
    expect(idleCompactionWindow(sideChat, NOW_MS)).toBeNull();
  });
});

describe("IdleCompactionService", () => {
  it.effect.each([
    { mode: "onReturn", reads: 0 },
    { mode: "beforeCacheExpires", reads: 1 },
    { mode: "beforeCacheExpires", override: "off", reads: 0 },
    { mode: "beforeCacheExpires", projectDisabled: true, reads: 0 },
    { mode: "beforeCacheExpires", driver: "codex", instance: "codex", reads: 0 },
    { mode: "beforeCacheExpires", unconfigured: true, reads: 1 },
  ] as const)(
    "loads history only for eligible idle compaction: $mode/$override/$enabled/$projectDisabled/$instance/$unconfigured",
    (scenario) => {
      const test = {
        override: "default",
        enabled: true,
        projectDisabled: false,
        ...scenario,
      } as const;
      return Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const selectedInstance = ProviderInstanceId.make(
          "instance" in test ? test.instance : "claudeAgent",
        );
        const driver = ProviderDriverKind.make("driver" in test ? test.driver : "claudeAgent");
        const base = records({ cacheExpiresInMs: 2 * MINUTE_MS });
        const data: OrchestrationV2ThreadProjection = {
          ...base,
          thread: {
            ...base.thread,
            providerInstanceId: selectedInstance,
            modelSelection: { ...base.thread.modelSelection, instanceId: selectedInstance },
          },
          runs: base.runs.map((run) => ({
            ...run,
            providerInstanceId: selectedInstance,
            modelSelection: { ...run.modelSelection, instanceId: selectedInstance },
          })),
          providerThreads: base.providerThreads.map((thread) => ({
            ...thread,
            driver,
            providerInstanceId: selectedInstance,
          })),
          attempts: [],
          nodes: [],
          subagents: [],
          providerSessions: [],
          plans: [],
          checkpointScopes: [],
          checkpoints: [],
          contextHandoffs: [],
          visibleTurnItems: [],
          updatedAt: at(),
        };
        let historyReads = 0;
        let dispatches = 0;
        const done = yield* Deferred.make<void>();
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (...args) => {
              end(...args);
              if (span.name === "IdleCompactionService.compactWhenDue")
                Deferred.doneUnsafe(done, Effect.void);
            };
            return span;
          },
        });
        const dependencies = Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.make({
              id: EventId.make("idle-completed"),
              type: "run.updated",
              threadId,
              runId,
              occurredAt: at(),
              payload: data.runs[0]!,
            }),
            dispatch: () =>
              Effect.sync(() => {
                dispatches++;
                return { sequence: 1, storedEvents: [] };
              }),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThread: () => Effect.succeed(data.thread),
            getThreadRecords: (_threadId, keys) =>
              Effect.sync(() => {
                if ((keys as ReadonlyArray<string>).includes("runs")) historyReads++;
                return data;
              }),
            getMessagesById: () => Effect.succeed(new Map()),
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              ...DEFAULT_SERVER_SETTINGS,
              idleCompaction: test.mode,
              providerInstances:
                "unconfigured" in test
                  ? {}
                  : {
                      [selectedInstance]: {
                        driver,
                        enabled: test.enabled,
                        config: { idleCompaction: test.override },
                      },
                    },
              projectSettingsOverrides: test.projectDisabled
                ? {
                    [data.thread.projectId]: {
                      providerInstances: { [selectedInstance]: { enabled: false } },
                    },
                  }
                : {},
            }),
          }),
          noScheduledTasks,
        );
        yield* Effect.gen(function* () {
          const service = yield* IdleCompactionService.make;
          yield* service.start();
          yield* Deferred.await(done);
        }).pipe(Effect.provide(dependencies), Effect.withTracer(tracer));
        expect(historyReads).toBe(test.reads);
        expect(dispatches).toBe(test.reads);
      });
    },
  );

  it.effect.each([
    { case: "keeps the latest run's compaction when an earlier run reports completed again" },
    { case: "compacts an earlier run resumed after a later one was interrupted", resumed: true },
  ])("$case", ({ resumed }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const base = records({ cacheExpiresInMs: 10 * MINUTE_MS });
      const laterRunId = RunId.make("run-2");
      const laterMessageId = MessageId.make("message-2");
      const earlierRun = base.runs[0]!;
      const laterRun = {
        ...earlierRun,
        id: laterRunId,
        ordinal: 2,
        userMessageId: laterMessageId,
        ...(resumed ? { status: "interrupted" as const, completedAt: at(-MINUTE_MS) } : {}),
      };
      const cancelledRun = {
        ...earlierRun,
        id: RunId.make("run-3"),
        ordinal: 3,
        userMessageId: MessageId.make("message-3"),
        status: "cancelled" as const,
        startedAt: null,
      };
      const data: OrchestrationV2ThreadProjection = {
        ...base,
        runs: [earlierRun, laterRun, cancelledRun],
        messages: [
          ...base.messages,
          { ...base.messages[0]!, id: laterMessageId, runId: laterRunId, text: "Keep going" },
        ],
        providerThreads: [{ ...base.providerThreads[0]!, lastRunOrdinal: 2 }],
        attempts: [],
        nodes: [],
        subagents: [],
        providerSessions: [],
        plans: [],
        checkpointScopes: [],
        checkpoints: [],
        contextHandoffs: [],
        visibleTurnItems: [],
        updatedAt: at(),
      };
      const completed = (run: typeof earlierRun) => ({
        id: EventId.make(`completed-${run.id}`),
        type: "run.updated" as const,
        threadId,
        runId: run.id,
        occurredAt: at(),
        payload: run,
      });
      const dispatched: Array<string> = [];
      const streamDone = yield* Deferred.make<void>();
      const dependencies = Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          // A delegated completion on the earlier run lands after the later run completed.
          streamDomainEvents: Stream.make(completed(laterRun), completed(earlierRun)).pipe(
            Stream.ensuring(Deferred.succeed(streamDone, undefined)),
          ),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command.commandId);
              return { sequence: 1, storedEvents: [] };
            }),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThread: () => Effect.succeed(data.thread),
          getThreadRecords: (_threadId, _keys, options) =>
            Effect.succeed({
              ...data,
              // As the store reads them: the asked statuses, plus the run that ran last or the
              // highest one started.
              runs: data.runs.filter(
                (run) =>
                  options?.runStatuses === undefined ||
                  options.runStatuses.includes(run.status) ||
                  (options.includeLatestExecutedRun === true &&
                    run === latestExecutedRun(data.runs)) ||
                  (options.includeLatestRun === true &&
                    run ===
                      data.runs
                        .filter(
                          (candidate) =>
                            candidate.status !== "cancelled" || candidate.startedAt !== null,
                        )
                        .at(-1)),
              ),
              messages: data.messages.filter(
                (message) =>
                  options?.messageRunIds === undefined ||
                  (message.runId !== null && options.messageRunIds.includes(message.runId)),
              ),
            }),
          getMessagesById: () => Effect.succeed(new Map()),
        }),
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.succeed({
            ...DEFAULT_SERVER_SETTINGS,
            idleCompaction: "beforeCacheExpires",
          }),
        }),
        noScheduledTasks,
      );
      yield* Effect.gen(function* () {
        const service = yield* IdleCompactionService.make;
        yield* service.start();
        yield* Deferred.await(streamDone);
        yield* TestClock.adjust(9 * MINUTE_MS);
      }).pipe(Effect.provide(dependencies));
      expect(dispatched).toEqual([`server:idle-compact:idle-thread:run-${resumed ? 1 : 2}`]);
    }),
  );

  it.effect.each([
    { label: "after the cache expires", nextRunInMs: 2 * 60 * MINUTE_MS, dispatches: 1 },
    { label: "while the cache is warm", nextRunInMs: 30 * MINUTE_MS, dispatches: 0 },
    {
      label: "after expiry, but its checkpoint is still capturing",
      nextRunInMs: 2 * 60 * MINUTE_MS,
      capturing: true,
      dispatches: 0,
    },
    {
      label: "after expiry, and its capture committed before the effect settled",
      nextRunInMs: 2 * 60 * MINUTE_MS,
      capturing: true,
      captured: true,
      dispatches: 1,
    },
    {
      label: "in a fresh session",
      nextRunInMs: 2 * 60 * MINUTE_MS,
      threadMode: "fresh_session",
      dispatches: 0,
    },
  ] as const)("compacts a scheduled run at once when its next run is $label", (test) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const taskId = ScheduledTaskId.make("task-1");
      const base = records({ cacheExpiresInMs: 60 * MINUTE_MS });
      const data: OrchestrationV2ThreadProjection = {
        ...base,
        runs: base.runs.map((run) =>
          "captured" in test ? { ...run, checkpointId: CheckpointId.make("checkpoint-1") } : run,
        ),
        messages: [{ ...base.messages[0]!, scheduledTaskId: taskId }],
        attempts: [],
        nodes: [],
        subagents: [],
        providerSessions: [],
        plans: [],
        checkpointScopes: [],
        checkpoints: [],
        contextHandoffs: [],
        visibleTurnItems: [],
        updatedAt: at(),
      };
      let dispatches = 0;
      const done = yield* Deferred.make<void>();
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (...args) => {
            end(...args);
            if (span.name === "IdleCompactionService.compactWhenDue")
              Deferred.doneUnsafe(done, Effect.void);
          };
          return span;
        },
      });
      const dependencies = Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          streamDomainEvents: Stream.make({
            id: EventId.make("scheduled-completed"),
            type: "run.updated",
            threadId,
            runId,
            occurredAt: at(),
            payload: data.runs[0]!,
          }),
          dispatch: () =>
            Effect.sync(() => {
              dispatches++;
              return { sequence: 1, storedEvents: [] };
            }),
          hasUnsettledCheckpointCapture: () => Effect.succeed("capturing" in test),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThread: () => Effect.succeed(data.thread),
          getThreadRecords: () => Effect.succeed(data),
          getMessagesById: () =>
            Effect.succeed(new Map(data.messages.map((message) => [message.id, message]))),
        }),
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.succeed({ ...DEFAULT_SERVER_SETTINGS, idleCompaction: "onReturn" }),
        }),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({
          findSettled: () =>
            Effect.succeed({
              id: taskId,
              title: "Daily check",
              prompt: "Check the build",
              enabled: true,
              schedule: { type: "interval", everyMs: test.nextRunInMs },
              projectId: data.thread.projectId,
              threadId,
              threadMode: "threadMode" in test ? test.threadMode : "continue",
              workspaceStrategy: { type: "root" },
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              createdBy: "user",
              creationSource: "web",
              createdAt: DateTime.formatIso(at(-MINUTE_MS)),
              updatedAt: DateTime.formatIso(at()),
              lastRunAt: DateTime.formatIso(at(-MINUTE_MS)),
              nextRunAt: DateTime.formatIso(at(test.nextRunInMs)),
              lastRunStatus: "succeeded",
              lastRunError: null,
              runCount: 1,
            }),
        }),
      );
      yield* Effect.gen(function* () {
        const service = yield* IdleCompactionService.make;
        yield* service.start();
        yield* Deferred.await(done);
      }).pipe(Effect.provide(dependencies), Effect.withTracer(tracer));
      expect(dispatches).toBe(test.dispatches);
    }),
  );

  it.effect(
    "keeps a scheduled run's compaction under onReturn when an older run completes during findSettled and honors Never changes during that wait",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const taskId = ScheduledTaskId.make("task-1");
        const base = records({ cacheExpiresInMs: 60 * MINUTE_MS });
        const earlierRun = base.runs[0]!;
        const scheduledRunId = RunId.make("run-2");
        const scheduledMessageId = MessageId.make("message-2");
        const scheduledRun = {
          ...earlierRun,
          id: scheduledRunId,
          ordinal: 2,
          userMessageId: scheduledMessageId,
        };
        const data: OrchestrationV2ThreadProjection = {
          ...base,
          runs: [earlierRun, scheduledRun],
          messages: [
            base.messages[0]!,
            {
              ...base.messages[0]!,
              id: scheduledMessageId,
              runId: scheduledRunId,
              scheduledTaskId: taskId,
            },
          ],
          providerThreads: [{ ...base.providerThreads[0]!, lastRunOrdinal: 2 }],
          attempts: [],
          nodes: [],
          subagents: [],
          providerSessions: [],
          plans: [],
          checkpointScopes: [],
          checkpoints: [],
          contextHandoffs: [],
          visibleTurnItems: [],
          updatedAt: at(),
        };
        const task = {
          id: taskId,
          title: "Daily check",
          prompt: "Check the build",
          enabled: true,
          schedule: { type: "interval" as const, everyMs: 2 * 60 * MINUTE_MS },
          projectId: data.thread.projectId,
          threadId,
          threadMode: "continue" as const,
          workspaceStrategy: { type: "root" as const },
          modelSelection,
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          createdBy: "user" as const,
          creationSource: "web" as const,
          createdAt: DateTime.formatIso(at(-MINUTE_MS)),
          updatedAt: DateTime.formatIso(at()),
          lastRunAt: DateTime.formatIso(at(-MINUTE_MS)),
          nextRunAt: DateTime.formatIso(at(2 * 60 * MINUTE_MS)),
          lastRunStatus: "succeeded" as const,
          lastRunError: null,
          runCount: 1,
        };

        const runScenario = (changeToOffDuringWait: boolean) =>
          Effect.gen(function* () {
            let idleMode: "onReturn" | "off" = "onReturn";
            const dispatched: Array<string> = [];
            const waitingInFindSettled = yield* Deferred.make<void>();
            const releaseFindSettled = yield* Deferred.make<void>();
            const done = yield* Deferred.make<void>();
            const events = yield* Queue.unbounded<{
              readonly id: EventId;
              readonly type: "run.updated";
              readonly threadId: ThreadId;
              readonly runId: RunId;
              readonly occurredAt: DateTime.Utc;
              readonly payload: typeof earlierRun;
            }>();
            const tracer = Tracer.make({
              span(options) {
                const span = new Tracer.NativeSpan(options);
                const end = span.end.bind(span);
                span.end = (...args) => {
                  end(...args);
                  if (span.name === "IdleCompactionService.compactWhenDue") {
                    Deferred.doneUnsafe(done, Effect.void);
                  }
                };
                return span;
              },
            });
            const dependencies = Layer.mergeAll(
              Layer.mock(Orchestrator.OrchestratorV2)({
                streamDomainEvents: Stream.fromQueue(events),
                dispatch: (command) =>
                  Effect.sync(() => {
                    dispatched.push(command.commandId);
                    return { sequence: 1, storedEvents: [] };
                  }),
                hasUnsettledCheckpointCapture: () => Effect.succeed(false),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThread: () => Effect.succeed(data.thread),
                getThreadRecords: () => Effect.succeed(data),
                getMessagesById: () =>
                  Effect.succeed(new Map(data.messages.map((message) => [message.id, message]))),
              }),
              Layer.mock(ServerSettings.ServerSettingsService)({
                getSettings: Effect.sync(() => ({
                  ...DEFAULT_SERVER_SETTINGS,
                  idleCompaction: idleMode,
                })),
              }),
              Layer.mock(ScheduledTaskService.ScheduledTaskService)({
                findSettled: () =>
                  Effect.gen(function* () {
                    yield* Deferred.succeed(waitingInFindSettled, undefined);
                    yield* Deferred.await(releaseFindSettled);
                    return task;
                  }),
              }),
            );
            yield* Effect.gen(function* () {
              const service = yield* IdleCompactionService.make;
              yield* service.start();
              yield* Queue.offer(events, {
                id: EventId.make("scheduled-completed"),
                type: "run.updated",
                threadId,
                runId: scheduledRunId,
                occurredAt: at(),
                payload: scheduledRun,
              });
              yield* Deferred.await(waitingInFindSettled);
              // An older non-scheduled run updates late while the scheduled run waits.
              yield* Queue.offer(events, {
                id: EventId.make("earlier-completed"),
                type: "run.updated",
                threadId,
                runId: earlierRun.id,
                occurredAt: at(),
                payload: earlierRun,
              });
              if (changeToOffDuringWait) {
                idleMode = "off";
              }
              yield* Deferred.succeed(releaseFindSettled, undefined);
              yield* Deferred.await(done);
            }).pipe(Effect.provide(dependencies), Effect.withTracer(tracer));
            return dispatched;
          });

        expect(yield* runScenario(false)).toEqual([
          `server:idle-compact:${threadId}:${scheduledRunId}`,
        ]);
        expect(yield* runScenario(true)).toEqual([]);
      }),
  );
});
