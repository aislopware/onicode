import { applyThreadPullRequestLinkUpdate } from "../threadPullRequests.ts";
import {
  applyOrchestrationV2ThreadVisit,
  isOrchestrationV2WorkActive,
  providerThreadUpdateActivates,
  RUN_CODE_TOOL_NAME,
} from "@onicode/contracts";
import type {
  CodeModeLiveProgress,
  MessageId,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadTextDelta,
  OrchestrationV2TurnItem,
  PlanId,
  TurnItemId,
} from "@onicode/contracts";
import { resolveOniMcpToolId } from "@onicode/shared/oniMcpToolPresentation";
import type * as DateTime from "effect/DateTime";
import {
  restoreSubagentBodies,
  restoreTurnItemBodies,
  type DedupedBodySource,
} from "@onicode/shared/orchestrationV2DedupedBodies";
import {
  createOrchestrationV2TurnItemVisibility,
  isOrchestrationV2TurnItemVisible,
  withPreviousProviderTurnUsage,
} from "@onicode/shared/orchestrationV2Timeline";
import * as Equal from "effect/Equal";

export type ApplyOrchestrationV2ProjectionEventOptions = {
  readonly partialTimeline?: boolean;
  readonly latestLocalTurnOrdinal?: number | null;
  readonly gaps?: ReadonlyArray<{ readonly afterOrdinal: number; readonly ordinal: number }>;
};

// Only this exact pair differs at one index. Both keys are weak so hints
// neither retain streaming history nor apply to replacement snapshots.
const arrayReplacements = new WeakMap<
  ReadonlyArray<unknown>,
  WeakMap<ReadonlyArray<unknown>, number>
>();

export function getProjectionArrayReplacementIndex(
  previous: ReadonlyArray<unknown>,
  next: ReadonlyArray<unknown>,
): number | undefined {
  return arrayReplacements.get(previous)?.get(next);
}

export function recordProjectionArrayReplacement(
  previous: ReadonlyArray<unknown>,
  next: ReadonlyArray<unknown>,
  index: number,
): void {
  if (previous === next) return;
  let replacements = arrayReplacements.get(previous);
  if (replacements === undefined) {
    replacements = new WeakMap();
    arrayReplacements.set(previous, replacements);
  }
  replacements.set(next, index);
}

export function replaceProjectionArrayItem<T>(
  items: ReadonlyArray<T>,
  index: number,
  item: T,
): ReadonlyArray<T> {
  const next = items.slice();
  next[index] = item;
  recordProjectionArrayReplacement(items, next, index);
  return next;
}

function upsertEntity<T extends { readonly id: unknown }>(
  items: ReadonlyArray<T>,
  item: T,
): ReadonlyArray<T> {
  const index = items.findIndex((candidate) => candidate.id === item.id);
  if (index === -1) return [...items, item];
  return replaceProjectionArrayItem(items, index, item);
}

// The server's reasoning preview is the settled text with whitespace collapsed, cut with `…`.
// A mismatch means the provider corrected the text, so prior streamed text is stale.
function reasoningPreviewMatches(preview: string, text: string): boolean {
  const collapse = (value: string) => value.replace(/\s+/gu, " ").trim();
  return collapse(text).startsWith(
    collapse(preview.endsWith("…") ? preview.slice(0, -1) : preview),
  );
}

// A deduped item repeats a record the stream just sent, so search newest first.
function latestBodies(projection: OrchestrationV2ThreadProjection): DedupedBodySource {
  return {
    messageText: (id) => projection.messages.findLast((message) => message.id === id)?.text,
    checkpointFiles: (id) =>
      projection.checkpoints.findLast((checkpoint) => checkpoint.id === id)?.files,
    subagent: (id) => projection.subagents.findLast((subagent) => subagent.id === id),
  };
}

function removeVisibleItem(
  rows: OrchestrationV2ThreadProjection["visibleTurnItems"],
  sourceItemId: OrchestrationV2TurnItem["id"],
): OrchestrationV2ThreadProjection["visibleTurnItems"] {
  const index = rows.findIndex((row) => row.sourceItemId === sourceItemId);
  if (index === -1) return rows;
  return renumberVisibleItems([...rows.slice(0, index), ...rows.slice(index + 1)]);
}

function renumberVisibleItems(
  rows: OrchestrationV2ThreadProjection["visibleTurnItems"],
): OrchestrationV2ThreadProjection["visibleTurnItems"] {
  return rows.map((row, position) => (row.position === position ? row : { ...row, position }));
}

function shouldShowLocalTurnItem(
  projection: OrchestrationV2ThreadProjection,
  item: OrchestrationV2TurnItem,
): boolean {
  return isOrchestrationV2TurnItemVisible({
    item,
    runs: projection.runs,
    attempts: projection.attempts,
    items: projection.turnItems,
  });
}

function activeVisibleTurnItems(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection["visibleTurnItems"] {
  const rows = projection.visibleTurnItems;
  const isVisible = createOrchestrationV2TurnItemVisibility({
    runs: projection.runs,
    attempts: projection.attempts,
    items: projection.turnItems,
  });
  let next: Array<(typeof rows)[number]> | null = null;
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    const keep = row.visibility !== "local" || isVisible(row.item);
    if (!keep) {
      next ??= rows.slice(0, index);
      continue;
    }
    next?.push(row);
  }
  return next === null ? rows : renumberVisibleItems(next);
}

function oldestLocalTurnOrdinal(
  rows: OrchestrationV2ThreadProjection["visibleTurnItems"],
): number | null {
  let oldest: number | null = null;
  for (const row of rows) {
    if (row.visibility !== "local") continue;
    if (oldest === null || row.item.ordinal < oldest) {
      oldest = row.item.ordinal;
    }
  }
  return oldest;
}

const UNFINISHED_RUN_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);

function shouldDropMissingPartialTurnItem(
  projection: OrchestrationV2ThreadProjection,
  item: OrchestrationV2TurnItem,
  latestLocalTurnOrdinal: number | null | undefined,
  gaps?: ReadonlyArray<{ readonly afterOrdinal: number; readonly ordinal: number }>,
): boolean {
  if (projection.visibleTurnItems.some((row) => row.sourceItemId === item.id)) {
    return false;
  }
  // Invariant I3: an unloaded item whose ordinal sits strictly inside an explicit history gap
  // stays inside that gap until the user loads it, preventing out-of-order materialization.
  // Exempt items belonging to a different unfinished run (e.g., a queued run whose prompt got an
  // ordinal below a clipped live turn's seam), while still dropping the clipped turn's own items.
  const matchingGap = gaps?.find(
    (gap) => item.ordinal > gap.afterOrdinal && item.ordinal < gap.ordinal,
  );
  if (matchingGap !== undefined) {
    if (
      item.runId !== null &&
      projection.runs.some(
        (run) => run.id === item.runId && UNFINISHED_RUN_STATUSES.has(run.status),
      )
    ) {
      const anchorRow = projection.visibleTurnItems.find(
        (row) => row.item.ordinal === matchingGap.afterOrdinal,
      );
      const seamRow = projection.visibleTurnItems.find(
        (row) => row.item.ordinal === matchingGap.ordinal,
      );
      const gapBelongsToSameRun =
        anchorRow?.item.runId === item.runId || seamRow?.item.runId === item.runId;
      const gapHasOtherRunBoundary =
        (anchorRow?.item.runId !== null && anchorRow?.item.runId !== undefined) ||
        (seamRow?.item.runId !== null && seamRow?.item.runId !== undefined);
      if (!gapBelongsToSameRun && gapHasOtherRunBoundary) {
        return false;
      }
    }
    return true;
  }
  if (item.runId === null) {
    return isBelowPartialWindow(projection, item, latestLocalTurnOrdinal);
  }
  // A queued run keeps the ordinal it got when queued, so a steer sent later
  // can raise the watermark past it. Items of a run that has not finished are
  // new, not unloaded history: the first lands while the run is still queued,
  // and a bounded window can start after the ones before it.
  if (
    projection.runs.some((run) => run.id === item.runId && UNFINISHED_RUN_STATUSES.has(run.status))
  ) {
    return false;
  }
  if (
    projection.visibleTurnItems.some(
      (row) =>
        row.visibility === "local" &&
        row.item.runId === item.runId &&
        row.item.ordinal <= item.ordinal,
    )
  ) {
    return false;
  }
  return isBelowPartialWindow(projection, item, latestLocalTurnOrdinal);
}

function isBelowPartialWindow(
  projection: OrchestrationV2ThreadProjection,
  item: OrchestrationV2TurnItem,
  latestLocalTurnOrdinal: number | null | undefined,
): boolean {
  if (
    latestLocalTurnOrdinal !== null &&
    latestLocalTurnOrdinal !== undefined &&
    item.ordinal <= latestLocalTurnOrdinal
  ) {
    return true;
  }
  const oldest = oldestLocalTurnOrdinal(projection.visibleTurnItems);
  return oldest !== null && item.ordinal < oldest;
}

function upsertVisibleTurnItem(
  projection: OrchestrationV2ThreadProjection,
  item: OrchestrationV2TurnItem,
  partialTimeline: boolean,
  latestLocalTurnOrdinal: number | null | undefined,
  gaps?: ReadonlyArray<{ readonly afterOrdinal: number; readonly ordinal: number }>,
): OrchestrationV2ThreadProjection["visibleTurnItems"] {
  const rows = projection.visibleTurnItems;
  // Streamed updates land on the newest rows. Item ids are unique, so the
  // search can start there.
  let index = rows.length - 1;
  // The same scan checks whether a new item can append without the ordering
  // pass: it is later than every local row and no position needs renumbering.
  let canAppend = true;
  while (index >= 0) {
    const row = rows[index]!;
    if (row.sourceItemId === item.id) break;
    if (
      row.position !== index ||
      (row.visibility === "local" && row.item.ordinal >= item.ordinal)
    ) {
      canAppend = false;
    }
    index -= 1;
  }
  const next = {
    position: 0,
    visibility: "local" as const,
    sourceThreadId: item.threadId,
    sourceItemId: item.id,
    item,
  };
  const previous = index === -1 ? undefined : rows[index]!;
  if (
    previous !== undefined &&
    previous.visibility === next.visibility &&
    previous.sourceThreadId === next.sourceThreadId
  ) {
    if (previous.item === item) return rows;
    if (previous.item.ordinal === item.ordinal) {
      return replaceProjectionArrayItem(rows, index, { ...next, position: previous.position });
    }
  }
  if (
    index === -1 &&
    partialTimeline &&
    shouldDropMissingPartialTurnItem(projection, item, latestLocalTurnOrdinal, gaps)
  ) {
    return rows;
  }
  if (index === -1 && canAppend) return [...rows, { ...next, position: rows.length }];
  // The item goes before the first later local row, as if its old row were
  // removed first. Inserts, reorders, and inherited-to-local changes need
  // this ordering pass; replacements above preserve every other row.
  let insertion = rows.length;
  for (let candidate = 0; candidate < rows.length; candidate += 1) {
    const row = rows[candidate]!;
    if (
      candidate !== index &&
      row.visibility === "local" &&
      (row.item.ordinal > item.ordinal ||
        (row.item.ordinal === item.ordinal &&
          String(row.item.id).localeCompare(String(item.id)) > 0))
    ) {
      insertion = candidate;
      break;
    }
  }
  const updated: Array<(typeof rows)[number]> = [];
  for (let source = 0; source < rows.length; source += 1) {
    if (source === insertion) updated.push(next);
    if (source !== index) updated.push(rows[source]!);
  }
  if (insertion === rows.length) updated.push(next);
  for (let position = 0; position < updated.length; position += 1) {
    const row = updated[position]!;
    if (row.position !== position) updated[position] = { ...row, position };
  }
  return updated;
}

// A user item retained for a queued run stays hidden until the run leaves the
// queue, and its update can arrive before or after that run update. Items in
// `turnItems` were loaded or streamed, so they skip the partial-window check;
// items never received stay absent.
function restoreQueuedUserItems(
  projection: OrchestrationV2ThreadProjection,
  runId?: OrchestrationV2Run["id"],
): OrchestrationV2ThreadProjection["visibleTurnItems"] {
  let visibleTurnItems = projection.visibleTurnItems;
  for (const item of projection.turnItems) {
    if (
      (runId !== undefined && item.runId !== runId) ||
      item.type !== "user_message" ||
      item.inputIntent !== "queued_turn"
    )
      continue;
    if (!shouldShowLocalTurnItem(projection, item)) continue;
    // A decoded snapshot holds an equal but separate copy of each visible item.
    const shown = visibleTurnItems.find((row) => row.sourceItemId === item.id);
    if (
      shown?.visibility === "local" &&
      shown.sourceThreadId === item.threadId &&
      (shown.item === item || Equal.equals(shown.item, item))
    ) {
      continue;
    }
    visibleTurnItems = upsertVisibleTurnItem(
      { ...projection, visibleTurnItems },
      item,
      false,
      null,
    );
  }
  return visibleTurnItems;
}

/**
 * Stored copies of a subagent row (events, `getTurnItem`) lack the server's wire-only model copy,
 * which may be the only model this client has for it.
 */
export function keepSubagentModelCopy(
  next: OrchestrationV2TurnItem,
  previous: OrchestrationV2TurnItem | undefined,
): OrchestrationV2TurnItem {
  if (
    next.type !== "subagent" ||
    previous?.type !== "subagent" ||
    previous.subagentId !== next.subagentId ||
    next.model !== undefined ||
    next.modelSelection !== undefined ||
    (previous.model === undefined && previous.modelSelection === undefined)
  ) {
    return next;
  }
  return {
    ...next,
    ...(previous.model === undefined ? {} : { model: previous.model }),
    ...(previous.modelSelection === undefined ? {} : { modelSelection: previous.modelSelection }),
  };
}

// Older caches can retain delivered queued input hidden by the former visibility rule.
// Request cards retained outside the window must not be pulled into the timeline.
export function restoreCachedProjectionVisibility(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection {
  const visibleTurnItems = restoreQueuedUserItems({
    ...projection,
    visibleTurnItems: activeVisibleTurnItems(projection),
  });
  return visibleTurnItems === projection.visibleTurnItems
    ? projection
    : { ...projection, visibleTurnItems };
}

export function applyOrchestrationV2ProjectionEvent(
  projection: OrchestrationV2ThreadProjection | null,
  event: OrchestrationV2DomainEvent,
  options?: ApplyOrchestrationV2ProjectionEventOptions,
): OrchestrationV2ThreadProjection | null {
  if (projection === null || event.threadId !== projection.thread.id) return projection;

  const partialTimeline = options?.partialTimeline === true;
  const latestLocalTurnOrdinal = options?.latestLocalTurnOrdinal;
  const gaps = options?.gaps;
  const base = event.cleanup === true ? projection : { ...projection, updatedAt: event.occurredAt };
  switch (event.type) {
    case "thread.pull-request-link-updated":
      return {
        ...projection,
        thread: applyThreadPullRequestLinkUpdate(projection.thread, event.payload),
      };
    case "thread.created":
    case "thread.archived":
    case "thread.unarchived":
    case "thread.deleted":
    case "thread.settled":
    case "thread.unsettled":
    case "thread.snoozed":
    case "thread.unsnoozed":
    case "thread.auto-settle-set":
    case "thread.pinned":
    case "thread.unpinned":
    case "thread.pin-reordered":
    case "thread.metadata-updated":
    case "thread.runtime-mode-updated":
    case "thread.interaction-mode-updated":
    case "thread.model-selection-updated":
    case "thread.provider-switched":
      return { ...base, thread: event.payload };
    // Reordering and PR refreshes keep the orchestrator's activity time, as the server does.
    case "thread.active-reordered":
    case "thread.pull-request-synced":
    case "thread.issue-synced":
      return { ...base, thread: event.payload, updatedAt: event.payload.updatedAt };
    // Visited tracking, tags and tool overrides are not activity: skip the updatedAt bump.
    case "thread.visited":
    case "thread.tags-updated":
    case "thread.tool-overrides-updated":
    case "thread.marked-unread":
      return { ...projection, thread: event.payload };
    case "thread.visit-recorded":
      return {
        ...projection,
        thread: applyOrchestrationV2ThreadVisit(projection.thread, event.payload),
      };
    case "run.created":
    case "run.updated": {
      // Lifecycle updates carry the run as it was when the turn started. What the run returned
      // is written by its own event, and an update without it must not take it away.
      const known = base.runs.find((run) => run.id === event.payload.id);
      const run =
        known?.output !== undefined ? { ...event.payload, output: known.output } : event.payload;
      const next = { ...base, runs: upsertEntity(base.runs, run) };
      const visible = { ...next, visibleTurnItems: activeVisibleTurnItems(next) };
      const wasQueued = known?.status === "queued";
      return wasQueued && event.payload.status !== "queued"
        ? { ...visible, visibleTurnItems: restoreQueuedUserItems(visible, event.payload.id) }
        : visible;
    }
    case "run.background-work-cancelled":
      return {
        ...base,
        runs: base.runs.map((run) =>
          run.id === event.payload.runId
            ? {
                ...run,
                restartCancelledBackgroundWork: event.payload.restartCancelledBackgroundWork,
              }
            : run,
        ),
      };
    case "run.output-submitted":
      return {
        ...base,
        runs: base.runs.map((run) =>
          run.id === event.payload.runId ? { ...run, output: event.payload.output } : run,
        ),
      };
    case "run-attempt.created":
    case "run-attempt.updated": {
      const next = { ...base, attempts: upsertEntity(base.attempts, event.payload) };
      return { ...next, visibleTurnItems: activeVisibleTurnItems(next) };
    }
    case "node.updated":
      return { ...base, nodes: upsertEntity(base.nodes, event.payload) };
    case "subagent.updated":
      return {
        ...base,
        subagents: upsertEntity(
          base.subagents,
          restoreSubagentBodies(
            event.payload,
            base.subagents.find((subagent) => subagent.id === event.payload.id),
          ),
        ),
      };
    // Session lifecycle is not activity, as on the server.
    case "provider-session.attached":
    case "provider-session.updated":
      return {
        ...projection,
        providerSessions: upsertEntity(projection.providerSessions, event.payload),
      };
    case "provider-session.detached":
      return {
        ...projection,
        providerSessions: projection.providerSessions.filter(
          (session) => session.id !== event.payload.providerSessionId,
        ),
      };
    case "provider-thread.updated":
      return {
        ...base,
        thread:
          event.payload.appThreadId === base.thread.id &&
          providerThreadUpdateActivates(
            base.thread.activeProviderThreadId,
            base.providerThreads.find((thread) => thread.id === event.payload.id),
            event.payload,
          )
            ? { ...base.thread, activeProviderThreadId: event.payload.id }
            : base.thread,
        providerThreads: upsertEntity(base.providerThreads, event.payload),
      };
    case "provider-turn.updated":
      return {
        ...base,
        providerTurns: upsertEntity(
          base.providerTurns,
          withPreviousProviderTurnUsage(base.providerTurns, event.payload),
        ),
      };
    case "runtime-request.updated":
      return { ...base, runtimeRequests: upsertEntity(base.runtimeRequests, event.payload) };
    case "message.updated":
      return { ...base, messages: upsertEntity(base.messages, event.payload) };
    case "plan.updated":
      return { ...base, plans: upsertEntity(base.plans, event.payload) };
    case "turn-item.updated": {
      let payload = restoreTurnItemBodies(event.payload, latestBodies(projection));
      // Streamed updates land on the newest items, so search from the end.
      let itemIndex = projection.turnItems.length - 1;
      while (itemIndex >= 0 && projection.turnItems[itemIndex]!.id !== payload.id) {
        itemIndex -= 1;
      }
      const previous = itemIndex === -1 ? undefined : projection.turnItems[itemIndex];
      const deferredWork = previous?.deferredWork;
      if (deferredWork !== undefined) payload = { ...payload, deferredWork };
      payload = keepSubagentModelCopy(payload, previous);
      if (payload.type === "dynamic_tool" && previous?.type === "dynamic_tool") {
        const keepSummary =
          payload.codeModeSummary === undefined && previous.codeModeSummary !== undefined
            ? previous.codeModeSummary
            : undefined;
        const keepProgress =
          isOrchestrationV2WorkActive(payload.status) &&
          payload.codeModeProgress === undefined &&
          previous.codeModeProgress !== undefined
            ? previous.codeModeProgress
            : undefined;
        if (keepSummary !== undefined || keepProgress !== undefined) {
          payload = {
            ...payload,
            ...(keepSummary === undefined ? {} : { codeModeSummary: keepSummary }),
            ...(keepProgress === undefined ? {} : { codeModeProgress: keepProgress }),
          };
        }
      }
      if (
        payload.type === "reasoning" &&
        payload.textOmitted === true &&
        previous?.type === "reasoning" &&
        previous.textOmitted !== true &&
        previous.text.length > payload.text.length &&
        reasoningPreviewMatches(payload.text, previous.text)
      ) {
        // Keep already-streamed text on screen while `textOmitted` triggers the final detail fetch.
        payload = { ...payload, text: previous.text };
      }
      if (
        partialTimeline &&
        itemIndex === -1 &&
        shouldDropMissingPartialTurnItem(projection, payload, latestLocalTurnOrdinal, gaps)
      ) {
        return projection;
      }
      const turnItems =
        itemIndex === -1
          ? [...projection.turnItems, payload]
          : replaceProjectionArrayItem(projection.turnItems, itemIndex, payload);
      const next = { ...base, turnItems };
      // Only interrupt requests can change another item's visibility. Streaming
      // text/tool updates must not recheck every row against every run.
      const visible =
        payload.type === "run_interrupt_request" || previous?.type === "run_interrupt_request"
          ? { ...next, visibleTurnItems: activeVisibleTurnItems(next) }
          : next;
      return {
        ...next,
        visibleTurnItems: shouldShowLocalTurnItem(next, payload)
          ? upsertVisibleTurnItem(visible, payload, partialTimeline, latestLocalTurnOrdinal, gaps)
          : removeVisibleItem(visible.visibleTurnItems, payload.id),
      };
    }
    case "checkpoint-scope.created":
      return { ...base, checkpointScopes: upsertEntity(base.checkpointScopes, event.payload) };
    case "checkpoint.captured":
      return { ...base, checkpoints: upsertEntity(base.checkpoints, event.payload) };
    case "checkpoint.rollback-requested":
      return base;
    case "context-handoff.updated":
      return { ...base, contextHandoffs: upsertEntity(base.contextHandoffs, event.payload) };
    case "context-transfer.created":
    case "context-transfer.updated":
      return { ...base, contextTransfers: upsertEntity(base.contextTransfers, event.payload) };
  }
}

function applyTurnItemTextDelta(
  projection: OrchestrationV2ThreadProjection,
  input: {
    readonly id: TurnItemId;
    readonly expectedType: "any" | "assistant_message" | "proposed_plan";
    readonly expectedRecordId?: MessageId | PlanId;
    readonly offset: number;
    readonly chunk: string;
    readonly occurredAt: DateTime.Utc;
    readonly updatedAt: DateTime.Utc;
    readonly done?: true;
  },
  options?: ApplyOrchestrationV2ProjectionEventOptions,
): OrchestrationV2ThreadProjection | null {
  let itemIndex = projection.turnItems.length - 1;
  while (itemIndex >= 0 && projection.turnItems[itemIndex]!.id !== input.id) {
    itemIndex -= 1;
  }
  if (itemIndex === -1) return null;
  const existing = projection.turnItems[itemIndex]!;
  if (
    existing.type !== "assistant_message" &&
    existing.type !== "reasoning" &&
    existing.type !== "proposed_plan"
  ) {
    return null;
  }
  if (input.expectedType !== "any" && existing.type !== input.expectedType) {
    return null;
  }
  if (
    input.expectedType === "assistant_message" &&
    existing.type === "assistant_message" &&
    existing.messageId !== input.expectedRecordId
  ) {
    return null;
  }
  if (
    input.expectedType === "proposed_plan" &&
    existing.type === "proposed_plan" &&
    existing.planId !== input.expectedRecordId
  ) {
    return null;
  }
  if (!existing.streaming || existing.status !== "running") return null;

  const previousText = existing.type === "proposed_plan" ? existing.markdown : existing.text;
  if (previousText.length !== input.offset) return null;

  const nextText = `${previousText}${input.chunk}`;
  const nextStatus = input.done === true ? ("completed" as const) : existing.status;
  const nextStreaming = input.done === true ? false : existing.streaming;
  const nextCompletedAt = input.done === true ? input.updatedAt : existing.completedAt;
  const nextItem: OrchestrationV2TurnItem =
    existing.type === "proposed_plan"
      ? {
          ...existing,
          status: nextStatus,
          streaming: nextStreaming,
          completedAt: nextCompletedAt,
          markdown: nextText,
          updatedAt: input.updatedAt,
        }
      : {
          ...existing,
          status: nextStatus,
          streaming: nextStreaming,
          completedAt: nextCompletedAt,
          text: nextText,
          updatedAt: input.updatedAt,
        };

  const partialTimeline = options?.partialTimeline === true;
  const latestLocalTurnOrdinal = options?.latestLocalTurnOrdinal;
  const gaps = options?.gaps;
  const turnItems = replaceProjectionArrayItem(projection.turnItems, itemIndex, nextItem);
  const next = { ...projection, updatedAt: input.occurredAt, turnItems };
  const rows = projection.visibleTurnItems;
  for (let visibleIndex = rows.length - 1; visibleIndex >= 0; visibleIndex -= 1) {
    const row = rows[visibleIndex]!;
    if (row.sourceItemId === nextItem.id) {
      if (
        row.visibility === "local" &&
        row.sourceThreadId === nextItem.threadId &&
        row.item.ordinal === nextItem.ordinal
      ) {
        return {
          ...next,
          visibleTurnItems: replaceProjectionArrayItem(rows, visibleIndex, {
            ...row,
            item: nextItem,
          }),
        };
      }
      break;
    }
  }
  return {
    ...next,
    visibleTurnItems: shouldShowLocalTurnItem(next, nextItem)
      ? upsertVisibleTurnItem(next, nextItem, partialTimeline, latestLocalTurnOrdinal, gaps)
      : removeVisibleItem(next.visibleTurnItems, nextItem.id),
  };
}

function stripDynamicToolCodeModeProgress(
  item: Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }>,
): Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }> {
  const { codeModeProgress: _removed, ...rest } = item;
  return rest;
}

/** Strips ephemeral `codeModeProgress` before persisting or across reconnect boundaries. */
export function stripOrchestrationV2CodeModeProgress(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection {
  let nextTurnItems = projection.turnItems;
  let changed = false;
  for (let index = projection.turnItems.length - 1; index >= 0; index -= 1) {
    const candidate = projection.turnItems[index]!;
    if (candidate.type === "dynamic_tool" && candidate.codeModeProgress !== undefined) {
      nextTurnItems = replaceProjectionArrayItem(
        nextTurnItems,
        index,
        stripDynamicToolCodeModeProgress(candidate),
      );
      changed = true;
    }
  }
  let nextVisible = projection.visibleTurnItems;
  for (let index = projection.visibleTurnItems.length - 1; index >= 0; index -= 1) {
    const row = projection.visibleTurnItems[index]!;
    if (row.item.type === "dynamic_tool" && row.item.codeModeProgress !== undefined) {
      nextVisible = replaceProjectionArrayItem(nextVisible, index, {
        ...row,
        item: stripDynamicToolCodeModeProgress(row.item),
      });
      changed = true;
    }
  }
  return changed
    ? { ...projection, turnItems: nextTurnItems, visibleTurnItems: nextVisible }
    : projection;
}

export function applyOrchestrationV2CodeModeProgress(
  projection: OrchestrationV2ThreadProjection | null,
  progress: CodeModeLiveProgress,
): OrchestrationV2ThreadProjection | null {
  if (projection === null) return null;

  if (progress.phase === "cleared") {
    let nextTurnItems = projection.turnItems;
    let changed = false;
    for (let index = projection.turnItems.length - 1; index >= 0; index -= 1) {
      const candidate = projection.turnItems[index]!;
      if (
        candidate.type === "dynamic_tool" &&
        candidate.codeModeProgress?.execId === progress.execId
      ) {
        nextTurnItems = replaceProjectionArrayItem(
          nextTurnItems,
          index,
          stripDynamicToolCodeModeProgress(candidate),
        );
        changed = true;
      }
    }
    let nextVisible = projection.visibleTurnItems;
    for (let index = projection.visibleTurnItems.length - 1; index >= 0; index -= 1) {
      const row = projection.visibleTurnItems[index]!;
      if (
        row.item.type === "dynamic_tool" &&
        row.item.codeModeProgress?.execId === progress.execId
      ) {
        nextVisible = replaceProjectionArrayItem(nextVisible, index, {
          ...row,
          item: stripDynamicToolCodeModeProgress(row.item),
        });
        changed = true;
      }
    }
    return changed
      ? { ...projection, turnItems: nextTurnItems, visibleTurnItems: nextVisible }
      : projection;
  }

  const isMatchingRunCode = (
    item: OrchestrationV2TurnItem,
  ): item is Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }> =>
    item.type === "dynamic_tool" &&
    isOrchestrationV2WorkActive(item.status) &&
    resolveOniMcpToolId(item.toolName) === RUN_CODE_TOOL_NAME;

  const findTargetIndex = (items: ReadonlyArray<OrchestrationV2TurnItem>): number => {
    const bgItemId = `exec-item:${progress.execId}`;
    const bgRef = `exec:${progress.execId}`;
    // 1. Exact native toolUseId or background exec item id match.
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const item = items[index]!;
      if (!isMatchingRunCode(item)) continue;
      if (
        item.id === bgItemId ||
        item.nativeItemRef?.nativeId === bgRef ||
        (progress.toolUseId !== undefined && item.nativeItemRef?.nativeId === progress.toolUseId)
      ) {
        return index;
      }
    }
    // 2. Existing item already tracking this execId (never mis-route a detach retarget back to
    // the foreground item before `exec-item:<execId>` lands, and never contradict an explicit toolUseId).
    if (progress.toolUseId !== bgRef) {
      for (let index = items.length - 1; index >= 0; index -= 1) {
        const item = items[index]!;
        if (
          isMatchingRunCode(item) &&
          item.codeModeProgress?.execId === progress.execId &&
          (progress.toolUseId === undefined ||
            item.nativeItemRef?.nativeId === undefined ||
            item.nativeItemRef.nativeId === progress.toolUseId)
        ) {
          return index;
        }
      }
    }
    // 3. Disambiguate parallel scripts on providers without toolUseId by script codeHash.
    if (progress.toolUseId === undefined && progress.codeHash !== undefined) {
      for (let index = items.length - 1; index >= 0; index -= 1) {
        const item = items[index]!;
        if (
          isMatchingRunCode(item) &&
          item.runId === progress.runId &&
          item.codeModeProgress === undefined &&
          item.codeModeSummary?.codeHash === progress.codeHash
        ) {
          return index;
        }
      }
    }
    // 4. Last-resort fallback for providers without toolUseId or codeHash.
    // Never hijack an item whose known codeHash disagrees with this progress's codeHash.
    if (progress.toolUseId === undefined) {
      for (let index = items.length - 1; index >= 0; index -= 1) {
        const item = items[index]!;
        if (
          isMatchingRunCode(item) &&
          item.runId === progress.runId &&
          item.codeModeProgress === undefined &&
          (progress.codeHash === undefined || item.codeModeSummary?.codeHash === undefined)
        ) {
          return index;
        }
      }
    }
    return -1;
  };

  let nextTurnItems = projection.turnItems;
  let nextVisible = projection.visibleTurnItems;
  let changed = false;

  const turnIdx = findTargetIndex(projection.turnItems);
  const targetId = turnIdx !== -1 ? projection.turnItems[turnIdx]!.id : undefined;
  if (turnIdx !== -1) {
    const current = projection.turnItems[turnIdx] as Extract<
      OrchestrationV2TurnItem,
      { readonly type: "dynamic_tool" }
    >;
    if (!Equal.equals(current.codeModeProgress, progress)) {
      nextTurnItems = replaceProjectionArrayItem(nextTurnItems, turnIdx, {
        ...current,
        codeModeProgress: progress,
      });
      changed = true;
    }
  }

  let visibleIdx = -1;
  if (targetId !== undefined) {
    for (let index = projection.visibleTurnItems.length - 1; index >= 0; index -= 1) {
      if (projection.visibleTurnItems[index]!.sourceItemId === targetId) {
        visibleIdx = index;
        break;
      }
    }
  } else {
    visibleIdx = findTargetIndex(projection.visibleTurnItems.map((row) => row.item));
  }
  if (visibleIdx !== -1) {
    const row = projection.visibleTurnItems[visibleIdx]!;
    if (row.item.type === "dynamic_tool" && !Equal.equals(row.item.codeModeProgress, progress)) {
      nextVisible = replaceProjectionArrayItem(nextVisible, visibleIdx, {
        ...row,
        item: { ...row.item, codeModeProgress: progress },
      });
      changed = true;
    }
  }

  return changed
    ? { ...projection, turnItems: nextTurnItems, visibleTurnItems: nextVisible }
    : projection;
}

/** Returns null when the delta's base record or offset does not match so callers can resync. */
export function applyOrchestrationV2ThreadTextDelta(
  projection: OrchestrationV2ThreadProjection | null,
  delta: OrchestrationV2ThreadTextDelta,
  options?: ApplyOrchestrationV2ProjectionEventOptions,
): OrchestrationV2ThreadProjection | null {
  if (projection === null) return null;
  switch (delta.target) {
    case "message": {
      let messageIndex = projection.messages.length - 1;
      while (messageIndex >= 0 && projection.messages[messageIndex]!.id !== delta.id) {
        messageIndex -= 1;
      }
      if (messageIndex === -1) return null;
      const existing = projection.messages[messageIndex]!;
      if (!existing.streaming || existing.text.length !== delta.offset) return null;
      const messageUpdatedAt = delta.updatedAt ?? delta.occurredAt;
      const nextMessage = {
        ...existing,
        text: `${existing.text}${delta.chunk}`,
        updatedAt: messageUpdatedAt,
        streaming: delta.done === true ? false : existing.streaming,
      };
      const messages = replaceProjectionArrayItem(projection.messages, messageIndex, nextMessage);
      const nextProjection: OrchestrationV2ThreadProjection = {
        ...projection,
        updatedAt: delta.occurredAt,
        messages,
      };
      if (delta.mirrorItemId === undefined) return nextProjection;
      return applyTurnItemTextDelta(
        nextProjection,
        {
          id: delta.mirrorItemId,
          expectedType: "assistant_message",
          expectedRecordId: delta.id,
          offset: delta.offset,
          chunk: delta.chunk,
          occurredAt: delta.occurredAt,
          updatedAt: delta.mirrorUpdatedAt ?? messageUpdatedAt,
          ...(delta.done === true ? { done: true as const } : {}),
        },
        options,
      );
    }
    case "turn-item":
      return applyTurnItemTextDelta(
        projection,
        {
          id: delta.id,
          expectedType: "any",
          offset: delta.offset,
          chunk: delta.chunk,
          occurredAt: delta.occurredAt,
          updatedAt: delta.updatedAt ?? delta.occurredAt,
          ...(delta.done === true ? { done: true as const } : {}),
        },
        options,
      );
    case "plan": {
      let planIndex = projection.plans.length - 1;
      while (planIndex >= 0 && projection.plans[planIndex]!.id !== delta.id) {
        planIndex -= 1;
      }
      if (planIndex === -1) return null;
      const existing = projection.plans[planIndex]!;
      if (
        existing.kind !== "proposed_plan" ||
        (existing.status !== "draft" && existing.status !== "active") ||
        existing.markdown.length !== delta.offset
      ) {
        return null;
      }
      const nextPlan = {
        ...existing,
        markdown: `${existing.markdown}${delta.chunk}`,
      };
      const plans = replaceProjectionArrayItem(projection.plans, planIndex, nextPlan);
      const nextProjection: OrchestrationV2ThreadProjection = {
        ...projection,
        updatedAt: delta.occurredAt,
        plans,
      };
      if (delta.mirrorItemId === undefined) return nextProjection;
      return applyTurnItemTextDelta(
        nextProjection,
        {
          id: delta.mirrorItemId,
          expectedType: "proposed_plan",
          expectedRecordId: delta.id,
          offset: delta.offset,
          chunk: delta.chunk,
          occurredAt: delta.occurredAt,
          updatedAt: delta.mirrorUpdatedAt ?? delta.occurredAt,
        },
        options,
      );
    }
  }
}
