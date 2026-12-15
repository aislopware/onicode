import {
  isDeliveredProviderTurn,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type ProviderThreadId,
  type RunId,
} from "@onicode/contracts";
import * as DateTime from "effect/DateTime";

import {
  contextBoundaryOrdinal,
  indexPromptTurnItems,
  scheduledConversationStart,
  scheduledConversationStarts,
  scheduledFreshRunOrdinals,
  type PromptTurnItemIndex,
} from "./contextBoundary.ts";

export type WakeMessage = Pick<
  OrchestrationV2ConversationMessage,
  "notification" | "delegatedCompletion"
>;

export function shouldPrepareLegacyImportHandoff(input: {
  readonly hasNativeHistory?: boolean;
  readonly hasCompletedRun: boolean;
  readonly historyOrigin: OrchestrationV2AppThread["historyOrigin"];
  readonly legacyImportItemCount: number;
}): boolean {
  return (
    input.historyOrigin === "v1_import" &&
    !input.hasNativeHistory &&
    !input.hasCompletedRun &&
    input.legacyImportItemCount > 0
  );
}

export function appendContextHandoffId(
  handoffIds: OrchestrationV2ProviderThread["handoffIds"],
  handoffId: OrchestrationV2ContextHandoff["id"] | null,
): OrchestrationV2ProviderThread["handoffIds"] {
  return handoffId === null ? handoffIds : Array.from(new Set([...handoffIds, handoffId]));
}

/**
 * The provider thread a message continues: the active one, unless an isolated fresh-session
 * schedule run started it or it predates the latest fresh start.
 */
export function conversationProviderThread(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "providerThreads" | "runs" | "turnItems"
  >,
  boundary: number,
  promptIndex?: PromptTurnItemIndex,
): OrchestrationV2ProviderThread | undefined {
  const active = projection.providerThreads.find(
    (candidate) => candidate.id === projection.thread.activeProviderThreadId,
  );
  if (active === undefined) return active;
  const indexed = promptIndex ?? indexPromptTurnItems(projection.turnItems);
  const scheduledFreshOrdinals = scheduledFreshRunOrdinals(projection, indexed);
  const freshScheduleIds = new Set(
    projection.runs
      .filter((run) => run.status !== "queued" && scheduledFreshOrdinals.has(run.ordinal))
      .map((run) => indexed.firstPromptByRunId.get(run.id)?.scheduledTaskId)
      .filter((taskId): taskId is NonNullable<typeof taskId> => taskId !== undefined),
  );
  const firstRun = projection.runs.find((run) => run.ordinal === 1);
  const firstRunScheduledTaskId =
    firstRun === undefined
      ? undefined
      : indexed.firstPromptByRunId.get(firstRun.id)?.scheduledTaskId;
  // A fresh-session schedule that launched the thread sent its first run without freshContext;
  // once another run continued that session, it is the thread's conversation.
  const startedByScheduledFreshRun = (providerThread: OrchestrationV2ProviderThread) =>
    providerThread.firstRunOrdinal !== null &&
    (scheduledFreshOrdinals.has(providerThread.firstRunOrdinal) ||
      (providerThread.firstRunOrdinal === 1 &&
        providerThread.lastRunOrdinal === 1 &&
        firstRunScheduledTaskId !== undefined &&
        freshScheduleIds.has(firstRunScheduledTaskId)));
  if (!startedByScheduledFreshRun(active) && !providerThreadPredatesBoundary(active, boundary)) {
    return active;
  }
  return (
    projection.providerThreads
      .filter(
        (candidate) =>
          candidate.appThreadId === projection.thread.id &&
          candidate.ownerNodeId === null &&
          candidate.lastRunOrdinal !== null &&
          !providerThreadPredatesBoundary(candidate, boundary) &&
          !startedByScheduledFreshRun(candidate),
      )
      .toSorted((left, right) => (right.lastRunOrdinal ?? 0) - (left.lastRunOrdinal ?? 0))[0] ??
    active
  );
}

/** Runs of scheduled fresh sessions, apart from the one `anchor` belongs to. */
export function sideConversationRunIds(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "turnItems" | "providerThreads">,
  anchor: Pick<OrchestrationV2Run, "providerThreadId"> | null,
): ReadonlySet<RunId> {
  const starts = scheduledConversationStarts(projection);
  if (starts.size === 0) return new Set();
  const anchorRun =
    anchor === null || anchor.providerThreadId === null
      ? undefined
      : projection.runs.find((run) => run.providerThreadId === anchor.providerThreadId);
  const anchorStart =
    anchor === null || anchor.providerThreadId === null
      ? undefined
      : anchorRun !== undefined
        ? starts.get(anchorRun.id)
        : scheduledConversationStart(projection, anchor);
  return new Set(
    Array.from(starts).flatMap(([runId, start]) => (start === anchorStart ? [] : [runId])),
  );
}

/** Handoff sources of `providerThread`'s conversation: its fresh session's, or the main one's. */
export function handoffRuns(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "turnItems" | "providerThreads">,
  providerThread: OrchestrationV2ProviderThread | undefined,
): ReadonlyArray<OrchestrationV2Run> {
  const starts = scheduledConversationStarts(projection);
  const anchorStart =
    providerThread === undefined || starts.size === 0
      ? undefined
      : (() => {
          const first = providerThread.firstRunOrdinal;
          if (first === null) return undefined;
          for (const start of starts.values()) {
            if (start === first) return first;
          }
          return undefined;
        })();
  return projection.runs.filter(
    (run) => isHandoffSourceRun(run) && starts.get(run.id) === anchorStart,
  );
}

/** The run that dispatched the delegated task a completion or question notice is about. */
export function wakeParentRunId(
  projection: Pick<OrchestrationV2ThreadProjection, "subagents">,
  message: WakeMessage,
): RunId | undefined {
  if (message.delegatedCompletion !== undefined) return message.delegatedCompletion.parentRunId;
  const source = message.notification?.source;
  return source?.kind === "delegated_task"
    ? (projection.subagents.find((task) => task.id === source.taskIds[0])?.runId ?? undefined)
    : undefined;
}

/** The provider thread the scheduled fresh session at `sessionStart` last ran on. */
function latestSessionProviderThread(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "providerThreads">,
  sessionStart: number,
): OrchestrationV2ProviderThread | undefined {
  return projection.providerThreads
    .filter(
      (candidate) =>
        candidate.appThreadId === projection.thread.id &&
        candidate.ownerNodeId === null &&
        candidate.firstRunOrdinal === sessionStart,
    )
    .toSorted((left, right) => (right.lastRunOrdinal ?? 0) - (left.lastRunOrdinal ?? 0))[0];
}

/**
 * Wakes and fresh starts act on the active session; a message continues the conversation. A
 * delegated task's completion or question goes back to the conversation its dispatching run
 * belongs to.
 */
export function dispatchProviderThread(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "providerThreads" | "runs" | "turnItems" | "subagents"
  >,
  message: WakeMessage,
  freshContext: boolean,
  contextBoundary: number,
): OrchestrationV2ProviderThread | undefined {
  const parentRunId = freshContext ? undefined : wakeParentRunId(projection, message);
  if (freshContext || (message.notification !== undefined && parentRunId === undefined)) {
    return projection.providerThreads.find(
      (candidate) => candidate.id === projection.thread.activeProviderThreadId,
    );
  }
  const parentRun =
    parentRunId === undefined ? undefined : projection.runs.find((run) => run.id === parentRunId);
  const sessionStart =
    parentRun === undefined ? undefined : scheduledConversationStart(projection, parentRun);
  // A scheduled fresh session goes on where it last ran, past any /clear of the main conversation.
  return (
    (sessionStart === undefined
      ? undefined
      : latestSessionProviderThread(projection, sessionStart)) ??
    conversationProviderThread(projection, contextBoundary)
  );
}

/** Whether `run` belongs to the conversation a delegated task's completion or question wakes. */
export function runInWokenConversation(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "providerThreads" | "runs" | "turnItems" | "subagents"
  >,
  message: WakeMessage,
  run: Pick<OrchestrationV2Run, "providerThreadId">,
): boolean {
  if (wakeParentRunId(projection, message) === undefined) return true;
  const indexed = projection.runs.some((candidate) => candidate.freshContext === true)
    ? indexPromptTurnItems(projection.turnItems)
    : undefined;
  const boundary = contextBoundaryOrdinal(projection, indexed);
  const woken = dispatchProviderThread(projection, message, false, boundary);
  if (woken === undefined) return true;
  const scheduled = scheduledFreshRunOrdinals(projection, indexed);
  if (scheduled.size === 0) return true;
  const firstByThread = new Map(
    projection.providerThreads.map((candidate) => [candidate.id, candidate.firstRunOrdinal]),
  );
  const sessionOf = (providerThreadId: ProviderThreadId | null) => {
    if (providerThreadId === null) return undefined;
    const first = firstByThread.get(providerThreadId);
    return first != null && scheduled.has(first) ? first : undefined;
  };
  return sessionOf(run.providerThreadId) === sessionOf(woken.id);
}

export function isCompatibleContinuationKey(
  candidateKey: string | undefined,
  targetKey: string | undefined,
): boolean {
  return candidateKey === undefined || targetKey === undefined || candidateKey === targetKey;
}

/** `providerInstanceId`'s root thread of the fresh session at `sessionStart`, or the main one. */
export function sessionProviderThreadForProvider(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "providerThreads" | "thread" | "runs" | "turnItems"
  >,
  providerInstanceId: ModelSelection["instanceId"],
  sessionStart: number | undefined,
  contextBoundary?: number,
  continuationKey?: string,
): OrchestrationV2ProviderThread | undefined {
  return sessionStart === undefined
    ? rootProviderThreadsForProvider(
        projection,
        providerInstanceId,
        contextBoundary,
        continuationKey,
      )[0]
    : projection.providerThreads.findLast(
        (candidate) =>
          candidate.appThreadId === projection.thread.id &&
          candidate.providerInstanceId === providerInstanceId &&
          candidate.ownerNodeId === null &&
          candidate.firstRunOrdinal === sessionStart &&
          isCompatibleContinuationKey(candidate.continuationKey, continuationKey),
      );
}

/** The scheduled fresh session a delegated task's completion or question continues. */
export function wokenSessionStart(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "runs" | "turnItems" | "providerThreads" | "subagents"
  >,
  message: WakeMessage,
  providerThread: OrchestrationV2ProviderThread | undefined,
): number | undefined {
  return wakeParentRunId(projection, message) === undefined || providerThread === undefined
    ? undefined
    : scheduledConversationStart(projection, { providerThreadId: providerThread.id });
}

/** Threads with no started run (imported, or reserved by another queued run) never cross it. */
export function providerThreadPredatesBoundary(
  providerThread: Pick<OrchestrationV2ProviderThread, "firstRunOrdinal">,
  boundary: number,
): boolean {
  return (
    boundary > 0 &&
    (providerThread.firstRunOrdinal === null || providerThread.firstRunOrdinal < boundary)
  );
}

/** A provider that hosts one native thread per session keeps the old conversation alive otherwise. */
export function sessionsReleasedByFreshContext(
  projection: Pick<OrchestrationV2ThreadProjection, "providerSessions">,
  activeProviderThread: OrchestrationV2ProviderThread | undefined,
): ReadonlyArray<OrchestrationV2ProviderSession> {
  const sessionId = activeProviderThread?.providerSessionId ?? null;
  return projection.providerSessions.filter(
    (session) =>
      session.id === sessionId &&
      session.status !== "stopped" &&
      session.status !== "error" &&
      !session.capabilities.sessions.supportsMultipleProviderThreadsPerSession,
  );
}

export const FRESH_CONTEXT_DETACH_REASON = "Started a fresh session.";

export function uniqueSessions(
  sessions: ReadonlyArray<OrchestrationV2ProviderSession>,
): ReadonlyArray<OrchestrationV2ProviderSession> {
  return Array.from(new Map(sessions.map((session) => [session.id, session])).values());
}

export function rootProviderThreadsForProvider(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "providerThreads" | "thread" | "runs" | "turnItems"
  >,
  providerInstanceId: ModelSelection["instanceId"],
  precomputedBoundary?: number,
  continuationKey?: string,
): ReadonlyArray<OrchestrationV2ProviderThread> {
  const indexed = projection.runs.some((run) => run.freshContext === true)
    ? indexPromptTurnItems(projection.turnItems)
    : undefined;
  const boundary = precomputedBoundary ?? contextBoundaryOrdinal(projection, indexed);
  const scheduledFreshOrdinals =
    indexed === undefined ? new Set<number>() : scheduledFreshRunOrdinals(projection, indexed);
  // A scheduled fresh session's thread never saw the conversation a message continues.
  return projection.providerThreads
    .filter(
      (providerThread) =>
        providerThread.providerInstanceId === providerInstanceId &&
        providerThread.appThreadId === projection.thread.id &&
        providerThread.ownerNodeId === null &&
        !providerThreadPredatesBoundary(providerThread, boundary) &&
        isCompatibleContinuationKey(providerThread.continuationKey, continuationKey) &&
        (providerThread.firstRunOrdinal === null ||
          !scheduledFreshOrdinals.has(providerThread.firstRunOrdinal)),
    )
    .toSorted(
      (left, right) =>
        (right.lastRunOrdinal ?? 0) - (left.lastRunOrdinal ?? 0) ||
        DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
    );
}

/** The stored provider thread a queued run's start continues; none when the start makes a new one. */
export function queuedRunTargetProviderThread(input: {
  readonly projection: Pick<
    OrchestrationV2ThreadProjection,
    "providerThreads" | "thread" | "runs" | "turnItems"
  >;
  readonly providerInstanceId: ModelSelection["instanceId"];
  readonly followsCurrent: boolean;
  readonly freshContext: boolean;
  readonly contextBoundary: number;
  readonly activeProviderThread: OrchestrationV2ProviderThread | undefined;
  readonly sessionStart: number | undefined;
  readonly storedProviderThread: OrchestrationV2ProviderThread;
  readonly continuationKey?: string | undefined;
}): OrchestrationV2ProviderThread | undefined {
  const { activeProviderThread, contextBoundary, storedProviderThread, continuationKey } = input;
  // A run queued before a fresh run started is bound to the conversation that run left behind.
  const followsLatestContext =
    !input.freshContext &&
    (input.followsCurrent ||
      storedProviderThread.providerInstanceId !== input.providerInstanceId ||
      providerThreadPredatesBoundary(storedProviderThread, contextBoundary));
  return followsLatestContext
    ? activeProviderThread?.providerInstanceId === input.providerInstanceId &&
      !providerThreadPredatesBoundary(activeProviderThread, contextBoundary) &&
      isCompatibleContinuationKey(activeProviderThread.continuationKey, continuationKey)
      ? activeProviderThread
      : sessionProviderThreadForProvider(
          input.projection,
          input.providerInstanceId,
          input.sessionStart,
          contextBoundary,
          continuationKey,
        )
    : input.freshContext &&
        // The reserved row belongs to the instance the run queued on, which may have changed.
        (storedProviderThread.providerInstanceId !== input.providerInstanceId ||
          storedProviderThread.firstRunOrdinal !== null ||
          storedProviderThread.nativeThreadRef !== null)
      ? undefined
      : isCompatibleContinuationKey(storedProviderThread.continuationKey, continuationKey)
        ? storedProviderThread
        : undefined;
}

export function isHandoffSourceRun(run: OrchestrationV2Run): boolean {
  return (
    run.status === "completed" ||
    run.status === "failed" ||
    run.status === "interrupted" ||
    // A queued request cancelled before it started never reached any provider.
    (run.status === "cancelled" && run.startedAt !== null)
  );
}

export function lastDeliveredRunForProviderThread(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "providerTurns">,
  providerThreadId: OrchestrationV2ProviderThread["id"],
): OrchestrationV2Run | undefined {
  let deliveredAttemptIds: Set<string | null> | undefined;
  return projection.runs.findLast((run) => {
    if (!isHandoffSourceRun(run) || run.providerThreadId !== providerThreadId) return false;
    if (run.status === "completed") return true;
    deliveredAttemptIds ??= new Set(
      projection.providerTurns.filter(isDeliveredProviderTurn).map((turn) => turn.runAttemptId),
    );
    return run.activeAttemptId !== null && deliveredAttemptIds.has(run.activeAttemptId);
  });
}

/**
 * Distinct source model selections and instance IDs for a handoff divider. When switching providers
 * with a full summary (e.g. switch + merge-back or steering restart), prefers source runs from
 * other providers so the destination provider does not appear on both sides of the arrow.
 */
export function handoffSourceEndpoints(
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "providerInstanceId" | "modelSelection">>,
  targetProviderInstanceId?: ModelSelection["instanceId"],
): {
  readonly fromProviderInstanceIds: ReadonlyArray<ModelSelection["instanceId"]>;
  readonly fromModelSelections: ReadonlyArray<ModelSelection>;
} {
  const otherProviderRuns =
    targetProviderInstanceId === undefined
      ? runs
      : runs.filter((run) => run.providerInstanceId !== targetProviderInstanceId);
  const effectiveRuns = otherProviderRuns.length > 0 ? otherProviderRuns : runs;
  const fromProviderInstanceIds = Array.from(
    new Set(effectiveRuns.map((run) => run.providerInstanceId)),
  );
  const fromModelSelections = Array.from(
    new Map(
      effectiveRuns.map((run) => [
        `${run.modelSelection.instanceId}\0${run.modelSelection.model}`,
        run.modelSelection,
      ]),
    ).values(),
  );
  return { fromProviderInstanceIds, fromModelSelections };
}

export function buildHandoffTurnItem(input: {
  readonly id: OrchestrationV2TurnItem["id"];
  readonly threadId: OrchestrationV2AppThread["id"];
  readonly runId: RunId;
  readonly nodeId: OrchestrationV2TurnItem["nodeId"];
  readonly providerThreadId: ProviderThreadId;
  readonly ordinal: number;
  readonly title: string;
  readonly now: DateTime.Utc;
  readonly handoff: OrchestrationV2ContextHandoff;
  readonly fromProviderInstanceIds: ReadonlyArray<ModelSelection["instanceId"]>;
  readonly toProviderInstanceId: ModelSelection["instanceId"];
  readonly fromModelSelections: ReadonlyArray<ModelSelection>;
  readonly toModel: string;
}): Extract<OrchestrationV2TurnItem, { readonly type: "handoff" }> {
  return {
    id: input.id,
    threadId: input.threadId,
    runId: input.runId,
    nodeId: input.nodeId,
    providerThreadId: input.providerThreadId,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.ordinal,
    status: "completed",
    title: input.title,
    startedAt: input.now,
    completedAt: input.now,
    updatedAt: input.now,
    type: "handoff",
    contextHandoffId: input.handoff.id,
    fromProviderThreadIds: input.handoff.fromProviderThreadIds,
    toProviderThreadId: input.handoff.toProviderThreadId,
    fromProviderInstanceIds: Array.from(input.fromProviderInstanceIds),
    toProviderInstanceId: input.toProviderInstanceId,
    fromModelSelections: Array.from(input.fromModelSelections),
    toModel: input.toModel,
    strategy: input.handoff.strategy,
    summary: input.handoff.summaryText,
  };
}
