import {
  type OrchestrationV2AppThread,
  OrchestrationV2ContextHandoff,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2TurnItem,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@onicode/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as HistoryReads from "../diagnostics/HistoryReads.ts";

import {
  DEFAULT_HANDOFF_TOKEN_CAP,
  handoffTokenCapConfig,
  handoffByteCap,
  handoffCoverage,
  historicalMessage,
  limitCommandOutput,
  renderHistory,
  scaledHandoffByteCap,
  selectHistory,
} from "@onicode/provider-core/server/handoffBudget";
import * as IdAllocator from "@onicode/provider-core/server/IdAllocator";
import { collectComposerContextReferences } from "@onicode/shared/composerContextReferences";
import { createOrchestrationV2TurnItemVisibility } from "@onicode/shared/orchestrationV2Timeline";
import { graphemeCeil, graphemeFloor } from "@onicode/shared/String";
import {
  conversationRuns,
  forkContextSuperseded,
  readFreshRunUserMessages,
  scheduledConversationStarts,
} from "./contextBoundary.ts";
import type { ProjectionStoreV2Shape, ProviderSwitchHistoryItem } from "./ProjectionStore.ts";

export class ContextHandoffPrepareError extends Schema.TaggedError<ContextHandoffPrepareError>()(
  "ContextHandoffPrepareError",
  {
    threadId: ThreadId,
    targetRunId: RunId,
    fromProviderThreadIds: Schema.Array(ProviderThreadId),
    toProviderThreadId: ProviderThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to prepare context handoff for run ${this.targetRunId} in thread ${this.threadId}.`;
  }
}

export const ContextHandoffServiceV2Error = Schema.Union([ContextHandoffPrepareError]);
export type ContextHandoffServiceV2Error = typeof ContextHandoffServiceV2Error.Type;

export interface ContextHandoffServiceV2Shape {
  readonly prepareLegacyImport: (input: {
    readonly threadId: ThreadId;
    readonly targetRunId: RunId;
    /** The provider thread that held the imported session, when the history leaves it. */
    readonly fromProviderThreadIds?: ReadonlyArray<ProviderThreadId>;
    readonly toProviderThreadId: ProviderThreadId;
    readonly toProviderInstanceId: ProviderInstanceId;
    readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
    readonly createdAt: DateTime.Utc;
  }) => Effect.Effect<OrchestrationV2ContextHandoff, ContextHandoffServiceV2Error>;
  readonly prepareForkDelta: (input: {
    readonly sourceThreadId: ThreadId;
    readonly targetThreadId: ThreadId;
    readonly targetRunId: RunId;
    readonly transferId: OrchestrationV2ContextHandoff["transferId"];
    readonly fromProviderThreadIds: ReadonlyArray<ProviderThreadId>;
    readonly toProviderThreadId: ProviderThreadId;
    readonly fromProviderInstanceId: ProviderInstanceId;
    readonly toProviderInstanceId: ProviderInstanceId;
    readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
    readonly deltaItems: ReadonlyArray<OrchestrationV2TurnItem>;
    readonly createdAt: DateTime.Utc;
  }) => Effect.Effect<OrchestrationV2ContextHandoff, ContextHandoffServiceV2Error>;
  readonly prepareProviderHandoff: (input: {
    readonly threadId: ThreadId;
    /** Thread the items came from, when it is not `threadId` (a fork's source). */
    readonly sourceThreadId?: ThreadId;
    readonly targetRunId: RunId;
    readonly transferId: OrchestrationV2ContextHandoff["transferId"];
    readonly fromProviderThreadIds: ReadonlyArray<ProviderThreadId>;
    readonly toProviderThreadId: ProviderThreadId;
    readonly fromProviderInstanceId: ProviderInstanceId;
    readonly toProviderInstanceId: ProviderInstanceId;
    readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
    readonly runs?: ReadonlyArray<OrchestrationV2Run>;
    readonly strategy: Extract<
      OrchestrationV2ContextHandoff["strategy"],
      "delta_since_target_last_seen" | "full_thread_summary"
    >;
    readonly items: ReadonlyArray<ProviderSwitchHistoryItem>;
    readonly targetModelWindowTokens?: number | undefined;
    readonly createdAt: DateTime.Utc;
  }) => Effect.Effect<OrchestrationV2ContextHandoff, ContextHandoffServiceV2Error>;
  /** Parent activity after the fork point, prepended to a side chat's first provider turn. */
  readonly prepareSideChatContext: (input: {
    readonly threadId: ThreadId;
    readonly parentThreadId: ThreadId;
    readonly targetRunId: RunId;
    readonly transferId: NonNullable<OrchestrationV2ContextHandoff["transferId"]>;
    readonly toProviderThreadId: ProviderThreadId;
    readonly fromProviderInstanceId: ProviderInstanceId;
    readonly toProviderInstanceId: ProviderInstanceId;
    readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
    readonly parentItems: ReadonlyArray<string | SideChatDigestLine | OrchestrationV2TurnItem>;
    /** Scheduled fresh sessions beside the parent's conversation: they get what it leaves. */
    readonly sideConversationRunIds?: ReadonlySet<RunId>;
    readonly createdAt: DateTime.Utc;
  }) => Effect.Effect<OrchestrationV2ContextHandoff, ContextHandoffServiceV2Error>;
}

export class ContextHandoffServiceV2 extends Context.Service<
  ContextHandoffServiceV2,
  ContextHandoffServiceV2Shape
>()("onicode/orchestration-v2/ContextHandoffService/ContextHandoffServiceV2") {}

function compactText(text: string, maxLength = 240): string {
  const compacted = text.replace(/\s+/g, " ").trim();
  if (compacted.length <= maxLength) {
    return compacted;
  }
  return `${compacted.slice(0, graphemeFloor(compacted, maxLength - 3))}...`;
}

export function visibleDeltaRunOrdinals(
  projection: { readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "ordinal">> },
  items: ReadonlyArray<Pick<OrchestrationV2TurnItem, "runId">>,
): OrchestrationV2ContextHandoff["coveredRunOrdinals"] {
  const ordinalByRunId = new Map(projection.runs.map((run) => [run.id, run.ordinal]));
  let from = Infinity;
  let to = -Infinity;
  for (const item of items) {
    const ordinal = item.runId === null ? undefined : ordinalByRunId.get(item.runId);
    if (ordinal === undefined) continue;
    from = Math.min(from, ordinal);
    to = Math.max(to, ordinal);
  }
  return from === Infinity ? { from: 1, to: 1 } : { from, to };
}

/** Drops rolled-back runs and cancelled queued messages, which are not part of the conversation. */
export function visibleConversationItems(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "attempts">,
  items: ReadonlyArray<OrchestrationV2TurnItem>,
): ReadonlyArray<OrchestrationV2TurnItem> {
  const visible = createOrchestrationV2TurnItemVisibility({
    runs: projection.runs,
    attempts: projection.attempts,
    items,
  });
  return items.filter(visible);
}

type ForkHistorySource = Pick<
  OrchestrationV2ThreadProjection,
  "thread" | "runs" | "attempts" | "providerThreads"
>;

/**
 * Visible rows of the conversation `throughRun` continues in `source`, plus its v1 imported rows
 * when no fresh session dropped them. `boundary` is 0 without one. `sideRunIds` are the kept runs
 * of scheduled fresh sessions beside that conversation, kept only `withScheduledRuns`.
 */
const readOwnHistoryItems = Effect.fn("orchestrationV2.contextHandoff.readOwnHistoryItems")(
  function* (
    projectionStore: Pick<ProjectionStoreV2Shape, "getThreadRecords" | "getForkSourceRunIds">,
    source: ForkHistorySource,
    throughRun: Pick<OrchestrationV2Run, "ordinal">,
    withScheduledRuns: boolean,
    fork: OrchestrationV2AppThread,
  ) {
    const inheritedRunIds = new Set(yield* projectionStore.getForkSourceRunIds(fork.id));
    const runs = source.runs
      .filter((run) => run.ordinal <= throughRun.ordinal && inheritedRunIds.has(run.id))
      .map((run) =>
        run.status === "rolled_back"
          ? {
              ...run,
              status: run.startedAt === null ? ("cancelled" as const) : ("completed" as const),
            }
          : run,
      );
    // Fresh runs' prompts alone place the boundary, so rows a fresh session dropped are never read.
    const projection = {
      runs,
      turnItems: yield* readFreshRunUserMessages(projectionStore, source.thread.id, runs),
      providerThreads: source.providerThreads,
    };
    const conversation = conversationRuns(
      projection,
      runs.find((run) => run.ordinal === throughRun.ordinal),
      { withScheduledRuns },
    );
    const { turnItems } = yield* projectionStore.getThreadRecords(source.thread.id, ["turnItems"], {
      turnItemRunIds: [
        ...runs.flatMap((run) => (conversation.runIds.has(run.id) ? [run.id] : [])),
        ...(source.thread.historyOrigin === "v1_import" && conversation.boundary === 0
          ? [null]
          : []),
      ],
    });
    const kept = turnItems.filter((item) =>
      item.runId === null ? conversation.boundary === 0 : conversation.runIds.has(item.runId),
    );
    const sideRunIds = new Set(
      Array.from(scheduledConversationStarts(projection)).flatMap(([runId, start]) =>
        start !== conversation.boundary && conversation.runIds.has(runId) ? [runId] : [],
      ),
    );
    return {
      items: visibleConversationItems({ runs, attempts: source.attempts }, kept),
      boundary: conversation.boundary,
      sideRunIds,
    };
  },
);

/**
 * History `thread` inherited from its fork ancestors, oldest first, with the ancestor runs of
 * scheduled fresh sessions among it only `withScheduledRuns`.
 */
export const readInheritedHandoffItems = Effect.fn(
  "orchestrationV2.contextHandoff.readInheritedHandoffItems",
)(function* (
  projectionStore: Pick<ProjectionStoreV2Shape, "getThreadRecords" | "getForkSourceRunIds">,
  thread: OrchestrationV2AppThread,
  withScheduledRuns = false,
) {
  const readRecords = <K extends "runs" | "attempts" | "contextTransfers" | "providerThreads">(
    threadId: ThreadId,
    fields: ReadonlyArray<K>,
  ) =>
    projectionStore
      .getThreadRecords(threadId, fields)
      .pipe(Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }));
  const segments: Array<ReadonlyArray<OrchestrationV2TurnItem>> = [];
  const sideRunIds = new Set<RunId>();
  const seen = new Set([thread.id]);
  let current = thread;
  let contextTransfers =
    thread.forkedFrom?.type === "run"
      ? ((yield* readRecords(thread.id, ["contextTransfers"]))?.contextTransfers ?? [])
      : [];
  while (
    current.forkedFrom?.type === "run" &&
    !seen.has(current.forkedFrom.threadId) &&
    !forkContextSuperseded(current.id, contextTransfers)
  ) {
    const { threadId, runId } = current.forkedFrom;
    seen.add(threadId);
    const source = yield* readRecords(threadId, [
      "runs",
      "attempts",
      "contextTransfers",
      "providerThreads",
    ]);
    const forkRun = source?.runs.find((run) => run.id === runId);
    if (source === null || forkRun === undefined) break;
    const own = yield* readOwnHistoryItems(
      projectionStore,
      source,
      forkRun,
      withScheduledRuns,
      current,
    );
    segments.unshift(own.items);
    for (const runId of own.sideRunIds) sideRunIds.add(runId);
    // A fresh session at or before the fork run left the older context behind.
    if (own.boundary > 0) break;
    current = source.thread;
    contextTransfers = source.contextTransfers;
  }
  return { items: segments.flat(), sideRunIds };
});

/** What a portable fork from `throughRun` of `source` carries: inherited rows, then its own. */
export const readForkHistoryItems = Effect.fn(
  "orchestrationV2.contextHandoff.readForkHistoryItems",
)(function* (
  projectionStore: Pick<ProjectionStoreV2Shape, "getThreadRecords" | "getForkSourceRunIds">,
  source: ForkHistorySource,
  throughRun: Pick<OrchestrationV2Run, "ordinal">,
  fork: OrchestrationV2AppThread,
) {
  const own = yield* readOwnHistoryItems(projectionStore, source, throughRun, false, fork);
  return own.boundary > 0
    ? own.items
    : [...(yield* readInheritedHandoffItems(projectionStore, source.thread)).items, ...own.items];
});

function summarizeDeltaItem(item: OrchestrationV2TurnItem): string | null {
  switch (item.type) {
    case "user_message":
      return `- User: ${compactText(item.text)}`;
    case "assistant_message":
      return `- Assistant: ${compactText(item.text)}`;
    case "command_execution":
      return `- Command: ${compactText(item.input)}`;
    case "file_change":
      return `- File change: ${compactText(item.changes?.length ? item.changes.map((change) => change.path).join(", ") : item.fileName)}`;
    case "checkpoint":
      return `- Checkpoint: ${item.files.length} files`;
    case "handoff":
      return `- Handoff: ${compactText(item.summary ?? item.strategy)}`;
    default:
      return null;
  }
}

function makeForkDeltaSummary(input: {
  readonly sourceThreadId: ThreadId;
  readonly targetThreadId: ThreadId;
  readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
  readonly deltaItems: ReadonlyArray<OrchestrationV2TurnItem>;
}): string {
  const itemLines = input.deltaItems.flatMap((item) => {
    const line = summarizeDeltaItem(item);
    return line === null ? [] : [line];
  });
  return [
    "Merge-back context from forked conversation.",
    `Source thread: ${input.sourceThreadId}`,
    `Target thread: ${input.targetThreadId}`,
    `Covered fork runs: ${input.coveredRunOrdinals.from}-${input.coveredRunOrdinals.to}`,
    "",
    "Fork delta:",
    ...(itemLines.length === 0 ? ["- No user-visible delta items."] : itemLines),
  ].join("\n");
}

const SIDE_CHAT_CONTEXT_MAX_CHARS = 8_000;

const SIDE_CHAT_DIGEST_PAGE_SIZE = 32;

/** The item types `summarizeDeltaItem` renders. */
const SIDE_CHAT_DIGEST_TYPES = [
  "user_message",
  "assistant_message",
  "command_execution",
  "file_change",
  "checkpoint",
  "handoff",
] as const satisfies ReadonlyArray<OrchestrationV2TurnItem["type"]>;

export interface SideChatDigestLine {
  readonly runId: RunId | null;
  readonly line: string;
}

/**
 * Digest lines for the visible parent items of `runIds`, oldest first. Reads newest first and
 * stops once the lines fill the context cap, so parent history past the cap is never loaded.
 * When `sideConversationRunIds` is given, main-conversation runs fill the cap first.
 */
export const readSideChatDigest = Effect.fn("orchestrationV2.contextHandoff.readSideChatDigest")(
  function* (
    projectionStore: Pick<ProjectionStoreV2Shape, "getTurnItemTail">,
    source: ForkHistorySource,
    runIds: ReadonlyArray<RunId | null>,
    sideConversationRunIds?: ReadonlySet<RunId>,
  ) {
    const readGroup = Effect.fnUntraced(function* (
      groupRunIds: ReadonlyArray<RunId | null>,
      budget: number,
    ) {
      const collected: Array<{
        readonly runId: RunId | null;
        readonly line: string;
        readonly ordinal: number;
        readonly id: string;
      }> = [];
      let size = 0;
      if (groupRunIds.length === 0 || budget <= 0) return { collected, size };
      let before: Pick<OrchestrationV2TurnItem, "ordinal" | "id"> | undefined;
      while (true) {
        const page = yield* projectionStore.getTurnItemTail(source.thread.id, {
          runIds: groupRunIds,
          types: SIDE_CHAT_DIGEST_TYPES,
          limit: SIDE_CHAT_DIGEST_PAGE_SIZE,
          before,
        });
        for (const item of visibleConversationItems(source, page)) {
          const line = summarizeDeltaItem(item);
          if (line === null) continue;
          // A truncated line is a V8 slice that keeps the item's whole text alive. The copy lets the
          // page go, so large messages do not pile up across pages.
          collected.push({
            runId: item.runId,
            line: Buffer.from(line, "utf16le").toString("utf16le"),
            ordinal: item.ordinal,
            id: item.id,
          });
          size += line.length + 1;
          // The line that crosses the cap stays in, so the formatter still reports the truncation.
          if (size >= budget) return { collected: collected.reverse(), size };
        }
        const oldest = page.at(-1);
        if (oldest === undefined || page.length < SIDE_CHAT_DIGEST_PAGE_SIZE) {
          return { collected: collected.reverse(), size };
        }
        before = { ordinal: oldest.ordinal, id: oldest.id };
      }
    });

    const sideRunIds =
      sideConversationRunIds === undefined || sideConversationRunIds.size === 0
        ? []
        : runIds.filter((id): id is RunId => id !== null && sideConversationRunIds.has(id));
    if (sideRunIds.length === 0) {
      const { collected } = yield* readGroup(runIds, SIDE_CHAT_CONTEXT_MAX_CHARS);
      return collected.map(({ runId, line }): SideChatDigestLine => ({ runId, line }));
    }
    const mainRunIds = runIds.filter((id) => id === null || !sideConversationRunIds!.has(id));
    const main = yield* readGroup(mainRunIds, SIDE_CHAT_CONTEXT_MAX_CHARS);
    const remaining = SIDE_CHAT_CONTEXT_MAX_CHARS - main.size;
    const side =
      remaining > 0 ? yield* readGroup(sideRunIds, remaining) : { collected: [], size: 0 };
    return [...main.collected, ...side.collected]
      .toSorted((left, right) =>
        left.ordinal !== right.ordinal
          ? left.ordinal - right.ordinal
          : left.id.localeCompare(right.id),
      )
      .map(({ runId, line }): SideChatDigestLine => ({ runId, line }));
  },
);

/**
 * Oldest first; raw parent items are summarized only until the context cap is reached. The newest
 * items of the parent's own conversation come first, then those of `sideConversationRunIds`.
 */
export function makeSideChatContext(input: {
  readonly parentThreadId: ThreadId;
  readonly digest: ReadonlyArray<string | SideChatDigestLine | OrchestrationV2TurnItem>;
  readonly sideConversationRunIds?: ReadonlySet<RunId>;
}): string {
  const framing =
    "You are in a side chat beside the main thread. The main thread may still be running in the same worktree. Answer the user's questions; do not continue or redo the main thread's task.";
  const header = "Main thread activity since this side chat's starting point:";
  const truncated = "- Earlier items truncated.";
  const footer = `Use oni.threads.read on thread ${input.parentThreadId} to see the main thread's live state.`;
  const lines = new Map<number, string>();
  let omitted = false;
  // The cap covers the whole block, so the fixed lines are reserved before any digest line.
  let remaining =
    SIDE_CHAT_CONTEXT_MAX_CHARS - [framing, "", header, truncated, "", footer].join("\n").length;
  const isSide = (item: string | SideChatDigestLine | OrchestrationV2TurnItem) =>
    typeof item !== "string" &&
    item.runId !== null &&
    input.sideConversationRunIds?.has(item.runId) === true;
  for (const side of [false, true]) {
    if (side && input.sideConversationRunIds === undefined) break;
    for (let index = input.digest.length - 1; index >= 0; index--) {
      const item = input.digest[index]!;
      if (isSide(item) !== side) continue;
      const line =
        typeof item === "string" ? item : "line" in item ? item.line : summarizeDeltaItem(item);
      if (line === null) continue;
      if (line.length + 1 > remaining) {
        omitted = true;
        break;
      }
      lines.set(index, line);
      remaining -= line.length + 1;
    }
  }
  const kept = Array.from(lines)
    .toSorted(([left], [right]) => left - right)
    .map(([, line]) => line);
  return [
    framing,
    ...(kept.length === 0 ? [] : ["", header, ...(omitted ? [truncated] : []), ...kept]),
    "",
    footer,
  ].join("\n");
}

/** Side chat context is prepended to the provider prompt, never replayed as budgeted history. */
export const isSideChatContextHandoff = (handoff: OrchestrationV2ContextHandoff): boolean =>
  handoff.strategy === "manual_context" && handoff.transferId != null;

/** Whether a provider thread's native session holds the thread's run-less imported history. */
export const nativeSessionHoldsImportedHistory = (
  projection: Pick<OrchestrationV2ThreadProjection, "contextHandoffs" | "runs">,
  providerThread: OrchestrationV2ProviderThread,
): boolean => {
  if (providerThread.nativeThreadRef === null) return false;
  // Without such a handoff the history came with the imported native session.
  const handoffs = projection.contextHandoffs.filter(
    (handoff) =>
      (handoff.toProviderThreadId === providerThread.id ||
        providerThread.handoffIds.includes(handoff.id)) &&
      ((handoff.strategy === "manual_context" && !isSideChatContextHandoff(handoff)) ||
        (handoff.strategy === "full_thread_summary" &&
          handoff.history?.messages.some((message) => message.runId === null) === true)),
  );
  // Rolling back a handoff's run (Edit from here) empties or truncates the session it reached.
  // A handoff whose target run terminated without delivering history never populated the session.
  const nativeId = providerThread.nativeThreadRef.nativeId;
  return (
    handoffs.length === 0 ||
    handoffs.some((handoff) => {
      if (handoff.status !== "ready") return false;
      const run = projection.runs.find((candidate) => candidate.id === handoff.targetRunId);
      if (run === undefined || run.status === "rolled_back") return false;
      if (run.status === "failed" || run.status === "cancelled" || run.status === "interrupted") {
        const delivery = handoff.delivery;
        if (delivery === undefined) return false;
        if (delivery.status !== "injected" && delivery.status !== "inline") return false;
        if (delivery.nativeThreadId !== undefined && delivery.nativeThreadId !== nativeId) {
          return false;
        }
      }
      return true;
    })
  );
};

function makeLegacyImportSummary(items: ReadonlyArray<OrchestrationV2TurnItem>): string {
  const sections = items.flatMap((item) => {
    switch (item.type) {
      case "user_message":
        return [{ label: "User", body: item.text }];
      case "assistant_message":
        return [{ label: "Assistant", body: item.text }];
      default:
        return [];
    }
  });
  const header =
    "Imported conversation history from before this thread ran here. Use it as context; do not repeat it unless the user asks.";
  const maxChars = 32_000;
  const selected: Array<string> = [];
  let remaining = maxChars - header.length - 2;
  for (const section of sections.toReversed()) {
    if (remaining <= 0) break;
    const fullSection = `${section.label}:\n${section.body}`;
    if (fullSection.length <= remaining) {
      selected.unshift(fullSection);
      remaining -= fullSection.length + 2;
      continue;
    }

    const prefix = `${section.label}:\n... `;
    const bodyBudget = remaining - prefix.length;
    if (bodyBudget <= 0) break;

    const initialStart = section.body.length - bodyBudget;
    let bodyStart = Math.max(0, initialStart);
    if (
      bodyStart > 0 &&
      !/\s/.test(section.body[bodyStart - 1] ?? "") &&
      !/\s/.test(section.body[bodyStart] ?? "")
    ) {
      const nextWhitespace = section.body.slice(bodyStart).search(/\s/);
      if (nextWhitespace !== -1) {
        bodyStart += nextWhitespace;
      }
    }
    const bodySuffix = section.body.slice(graphemeCeil(section.body, bodyStart)).trimStart();
    if (bodySuffix.length > 0) selected.unshift(`${prefix}${bodySuffix}`);
    break;
  }
  return [header, ...selected].join("\n\n");
}

function escapeHandoffJson(value: Record<string, string>): string {
  return JSON.stringify(value)
    .replaceAll("&", "\\u0026")
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e");
}

function withContextSources(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  if (
    item.type !== "user_message" ||
    !item.context?.records.some((record) => record.kind === "response" || record.kind === "thread")
  )
    return item;

  const referenced = new Set(
    collectComposerContextReferences(item.text)
      .filter((ref) => ref.kind === "response" || ref.kind === "thread")
      .map((ref) => `${ref.kind}:${ref.contextId}`),
  );
  if (referenced.size === 0) return item;

  const emitted = new Set<string>();
  let text = item.text;
  for (const record of item.context.records) {
    const key = `${record.kind}:${record.contextId}`;
    if (!referenced.has(key) || emitted.has(key)) continue;
    if (record.kind === "response" && "citation" in record) {
      const { threadId, environmentId } = record.citation;
      const source = escapeHandoffJson({ threadId, environmentId, itemId: record.itemId });
      text += `\n[Reply ${record.contextId}: oni.threads.read(${source})]`;
      emitted.add(key);
    } else if (record.kind === "thread" && "threadId" in record) {
      const { threadId, environmentId } = record;
      const source = escapeHandoffJson({ threadId, environmentId });
      text += `\n[Thread ${record.contextId}: oni.threads.read(${source})]`;
      emitted.add(key);
    }
  }
  return text === item.text ? item : { ...item, text };
}
const makeContextHandoffService = Effect.fn("orchestrationV2.ContextHandoffService.layer")(
  function* () {
    const observe = yield* HistoryReads.HistoryReads;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const configuredTokenCap = yield* handoffTokenCapConfig.pipe(
      Effect.orElseSucceed(() => DEFAULT_HANDOFF_TOKEN_CAP),
    );
    const historyBudget = handoffByteCap(configuredTokenCap);

    const prepareLegacyImport = Effect.fn("orchestrationV2.contextHandoff.prepareLegacyImport")(
      function* (input: {
        readonly threadId: ThreadId;
        readonly targetRunId: RunId;
        readonly fromProviderThreadIds?: ReadonlyArray<ProviderThreadId>;
        readonly toProviderThreadId: ProviderThreadId;
        readonly toProviderInstanceId: ProviderInstanceId;
        readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
        readonly createdAt: DateTime.Utc;
      }) {
        const handoffId = yield* idAllocator.allocate
          .contextHandoff({
            threadId: input.threadId,
            fromProviderInstanceId: ProviderInstanceId.make("legacy"),
            toProviderInstanceId: input.toProviderInstanceId,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ContextHandoffPrepareError({
                  threadId: input.threadId,
                  targetRunId: input.targetRunId,
                  fromProviderThreadIds: Array.from(input.fromProviderThreadIds ?? []),
                  toProviderThreadId: input.toProviderThreadId,
                  cause,
                }),
            ),
          );
        const coverage = handoffCoverage({ ...input, coveredRunOrdinals: { from: 1, to: 1 } });
        const selected = selectHistory({
          messages: input.items.flatMap((item) => {
            const message = historicalMessage(limitCommandOutput(item));
            return message === null ? [] : [message];
          }),
          coverage,
          budget: historyBudget,
        });
        observe?.("handoff", input.items, selected.messages);
        return {
          id: handoffId,
          transferId: null,
          threadId: input.threadId,
          targetRunId: input.targetRunId,
          fromProviderThreadIds: Array.from(input.fromProviderThreadIds ?? []),
          toProviderThreadId: input.toProviderThreadId,
          coveredRunOrdinals: { from: 1, to: 1 },
          strategy: "manual_context",
          status: "ready",
          summaryMessageId: null,
          summaryText: makeLegacyImportSummary(input.items),
          history: {
            messages: selected.messages,
            coverage,
            omittedItems: selected.omittedItems,
            omittedItemIds: selected.omittedItemIds,
          },
          createdByProviderInstanceId: null,
          createdAt: input.createdAt,
          updatedAt: input.createdAt,
        } satisfies OrchestrationV2ContextHandoff;
      },
    );

    const prepareForkDelta = Effect.fn("orchestrationV2.contextHandoff.prepareForkDelta")(
      function* (input: {
        readonly sourceThreadId: ThreadId;
        readonly targetThreadId: ThreadId;
        readonly targetRunId: RunId;
        readonly transferId: OrchestrationV2ContextHandoff["transferId"];
        readonly fromProviderThreadIds: ReadonlyArray<ProviderThreadId>;
        readonly toProviderThreadId: ProviderThreadId;
        readonly fromProviderInstanceId: ProviderInstanceId;
        readonly toProviderInstanceId: ProviderInstanceId;
        readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
        readonly deltaItems: ReadonlyArray<OrchestrationV2TurnItem>;
        readonly createdAt: DateTime.Utc;
      }) {
        const handoffId = yield* idAllocator.allocate
          .contextHandoff({
            threadId: input.targetThreadId,
            fromProviderInstanceId: input.fromProviderInstanceId,
            toProviderInstanceId: input.toProviderInstanceId,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ContextHandoffPrepareError({
                  threadId: input.targetThreadId,
                  targetRunId: input.targetRunId,
                  fromProviderThreadIds: Array.from(input.fromProviderThreadIds),
                  toProviderThreadId: input.toProviderThreadId,
                  cause,
                }),
            ),
          );
        const coverage = handoffCoverage({
          threadId: input.sourceThreadId,
          coveredRunOrdinals: input.coveredRunOrdinals,
          items: input.deltaItems,
        });
        const selected = selectHistory({
          messages: input.deltaItems.flatMap((item) => {
            const message = historicalMessage(limitCommandOutput(withContextSources(item)));
            return message === null ? [] : [message];
          }),
          coverage,
          budget: historyBudget,
        });
        observe?.("handoff", input.deltaItems, selected.messages);
        return {
          id: handoffId,
          transferId: input.transferId,
          threadId: input.targetThreadId,
          targetRunId: input.targetRunId,
          fromProviderThreadIds: Array.from(input.fromProviderThreadIds),
          toProviderThreadId: input.toProviderThreadId,
          coveredRunOrdinals: input.coveredRunOrdinals,
          strategy: "fork_delta_summary",
          status: "ready",
          summaryMessageId: null,
          summaryText: makeForkDeltaSummary(input),
          history: {
            messages: selected.messages,
            coverage,
            omittedItems: selected.omittedItems,
            omittedItemIds: selected.omittedItemIds,
          },
          createdByProviderInstanceId: null,
          createdAt: input.createdAt,
          updatedAt: input.createdAt,
        } satisfies OrchestrationV2ContextHandoff;
      },
    );

    const prepareProviderHandoff = Effect.fn(
      "orchestrationV2.contextHandoff.prepareProviderHandoff",
    )(function* (input: {
      readonly threadId: ThreadId;
      readonly sourceThreadId?: ThreadId;
      readonly targetRunId: RunId;
      readonly transferId: OrchestrationV2ContextHandoff["transferId"];
      readonly fromProviderThreadIds: ReadonlyArray<ProviderThreadId>;
      readonly toProviderThreadId: ProviderThreadId;
      readonly fromProviderInstanceId: ProviderInstanceId;
      readonly toProviderInstanceId: ProviderInstanceId;
      readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
      readonly runs?: ReadonlyArray<OrchestrationV2Run>;
      readonly strategy: Extract<
        OrchestrationV2ContextHandoff["strategy"],
        "delta_since_target_last_seen" | "full_thread_summary"
      >;
      readonly items: ReadonlyArray<ProviderSwitchHistoryItem>;
      readonly targetModelWindowTokens?: number | undefined;
      readonly createdAt: DateTime.Utc;
    }) {
      const handoffId = yield* idAllocator.allocate
        .contextHandoff({
          threadId: input.threadId,
          fromProviderInstanceId: input.fromProviderInstanceId,
          toProviderInstanceId: input.toProviderInstanceId,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ContextHandoffPrepareError({
                threadId: input.threadId,
                targetRunId: input.targetRunId,
                fromProviderThreadIds: Array.from(input.fromProviderThreadIds),
                toProviderThreadId: input.toProviderThreadId,
                cause,
              }),
          ),
        );
      const runsById = new Map(input.runs?.map((run) => [run.id, run]));
      const coverage = handoffCoverage({
        ...input,
        threadId: input.sourceThreadId ?? input.threadId,
      });
      // U2: When a completed compaction summary exists in `full_thread_summary`, start verbatim
      // selection from that compaction summary onward so pre-compaction turns do not crowd out
      // recent work, while keeping the original user request for goal context.
      let effectiveItems = input.items;
      let preCompactionOmittedCount = 0;
      if (input.strategy === "full_thread_summary") {
        const lastCompactionIdx = input.items.findLastIndex(
          (item) =>
            !("skipped" in item) &&
            item.type === "compaction" &&
            item.status === "completed" &&
            typeof item.summary === "string" &&
            item.summary.trim().length > 0,
        );
        if (lastCompactionIdx > 0) {
          const firstUserIdx = input.items.findIndex(
            (item) => !("skipped" in item) && item.type === "user_message",
          );
          const leadingUser =
            firstUserIdx >= 0 && firstUserIdx < lastCompactionIdx
              ? [input.items[firstUserIdx]!]
              : [];
          effectiveItems = [...leadingUser, ...input.items.slice(lastCompactionIdx)];
          preCompactionOmittedCount = lastCompactionIdx - leadingUser.length;
        }
      }
      const skippedCount =
        preCompactionOmittedCount + effectiveItems.filter((item) => "skipped" in item).length;
      const effectiveBudget = scaledHandoffByteCap(
        configuredTokenCap,
        input.targetModelWindowTokens,
      );
      const selected = selectHistory({
        messages: effectiveItems.flatMap((item) => {
          if ("skipped" in item) return [];
          const message = historicalMessage(limitCommandOutput(withContextSources(item)));
          if (message === null) return [];
          const run = item.runId === null ? undefined : runsById.get(item.runId);
          if (!run) return [message];
          const usageLimitResume =
            run.usageLimitContinuationOfRunId !== undefined &&
            item.type === "user_message" &&
            item.messageId === run.userMessageId;
          return [
            {
              ...message,
              runStatus: run.status,
              ...(usageLimitResume ? { usageLimitResume: true } : {}),
            },
          ];
        }),
        coverage,
        ...(skippedCount > 0 ? { omittedItems: skippedCount } : {}),
        budget: effectiveBudget,
      });
      observe?.("handoff", input.items, selected.messages);
      return {
        id: handoffId,
        transferId: input.transferId,
        threadId: input.threadId,
        targetRunId: input.targetRunId,
        fromProviderThreadIds: Array.from(input.fromProviderThreadIds),
        toProviderThreadId: input.toProviderThreadId,
        coveredRunOrdinals: input.coveredRunOrdinals,
        strategy: input.strategy,
        status: "ready",
        summaryMessageId: null,
        summaryText: renderHistory(selected.messages, selected.context),
        history: {
          messages: selected.messages,
          coverage,
          omittedItems: selected.omittedItems,
          omittedItemIds: selected.omittedItemIds,
        },
        createdByProviderInstanceId: null,
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
      } satisfies OrchestrationV2ContextHandoff;
    });

    const prepareSideChatContext = Effect.fn(
      "orchestrationV2.contextHandoff.prepareSideChatContext",
    )(function* (input: Parameters<ContextHandoffServiceV2Shape["prepareSideChatContext"]>[0]) {
      const handoffId = yield* idAllocator.allocate
        .contextHandoff({
          threadId: input.threadId,
          fromProviderInstanceId: input.fromProviderInstanceId,
          toProviderInstanceId: input.toProviderInstanceId,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ContextHandoffPrepareError({
                threadId: input.threadId,
                targetRunId: input.targetRunId,
                fromProviderThreadIds: [],
                toProviderThreadId: input.toProviderThreadId,
                cause,
              }),
          ),
        );
      return {
        id: handoffId,
        transferId: input.transferId,
        threadId: input.threadId,
        targetRunId: input.targetRunId,
        fromProviderThreadIds: [],
        toProviderThreadId: input.toProviderThreadId,
        coveredRunOrdinals: input.coveredRunOrdinals,
        strategy: "manual_context",
        status: "ready",
        summaryMessageId: null,
        summaryText: makeSideChatContext({
          parentThreadId: input.parentThreadId,
          digest: input.parentItems,
          ...(input.sideConversationRunIds === undefined
            ? {}
            : { sideConversationRunIds: input.sideConversationRunIds }),
        }),
        createdByProviderInstanceId: null,
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
      } satisfies OrchestrationV2ContextHandoff;
    });

    return ContextHandoffServiceV2.of({
      prepareLegacyImport,
      prepareForkDelta,
      prepareProviderHandoff,
      prepareSideChatContext,
    });
  },
);

export const layer: Layer.Layer<ContextHandoffServiceV2, never, IdAllocator.IdAllocatorV2> =
  Layer.effect(ContextHandoffServiceV2, makeContextHandoffService());
