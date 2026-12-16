import type {
  ChatAttachment,
  ModelSelection,
  OrchestrationV2ThreadProjection,
  ThreadTokenUsageSnapshot,
  OrchestrationV2ContextHandoff,
  OrchestrationV2HistoricalMessage,
  OrchestrationV2ProviderThread,
  OrchestrationV2TurnItem,
} from "@onicode/contracts";
import { withMessageSenderNote } from "@onicode/contracts";
import { graphemeCeil } from "@onicode/shared/String";

import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";

export const DEFAULT_HANDOFF_TOKEN_CAP = 32_000;
const HANDOFF_MAX_TOKEN_CAP = 64_000;
const HANDOFF_BYTE_CAP = HANDOFF_MAX_TOKEN_CAP * 4;
export const handoffTokenCapConfig = Config.Int("ONICODE_CONTEXT_HANDOFF_TOKEN_CAP").pipe(
  Config.withDefault(DEFAULT_HANDOFF_TOKEN_CAP),
  Config.map((value) => Math.max(1_024, Math.min(HANDOFF_MAX_TOKEN_CAP, value))),
);

/** Computes a window-aware handoff byte cap: `min(25% * targetWindow, 64k tokens)` when known. */
export function scaledHandoffByteCap(
  tokenCap: number,
  targetModelWindowTokens?: number | undefined,
): number {
  if (
    targetModelWindowTokens !== undefined &&
    Number.isFinite(targetModelWindowTokens) &&
    targetModelWindowTokens > 0
  ) {
    const windowScaledTokens = Math.min(
      HANDOFF_MAX_TOKEN_CAP,
      Math.max(tokenCap, Math.floor(targetModelWindowTokens * 0.25)),
    );
    return handoffByteCap(windowScaledTokens);
  }
  return handoffByteCap(tokenCap);
}

// Only accepted roots with matching native identity count; row reuse must not revive old usage.
export function latestNativeContextUsage(
  projection: Pick<OrchestrationV2ThreadProjection, "providerTurns" | "attempts" | "runs">,
  providerThread: OrchestrationV2ProviderThread,
) {
  const nativeId = providerThread.nativeThreadRef?.nativeId;
  if (nativeId === undefined) return undefined;
  const attempts = new Map(projection.attempts.map((attempt) => [attempt.id, attempt]));
  const runs = new Map(projection.runs.map((run) => [run.id, run]));
  let latest:
    | {
        usage: ThreadTokenUsageSnapshot;
        modelSelection: ModelSelection;
        reportedAt: string;
      }
    | undefined;
  for (const turn of projection.providerTurns) {
    if (
      turn.providerThreadId !== providerThread.id ||
      turn.runAttemptId === null ||
      !turn.tokenUsage
    )
      continue;
    const attempt = attempts.get(turn.runAttemptId);
    if (
      attempt?.nativeThreadId !== nativeId ||
      attempt.providerThreadId !== providerThread.id ||
      attempt.rootNodeId !== turn.nodeId
    )
      continue;
    const run = runs.get(attempt.runId);
    if (
      !run ||
      run.status === "rolled_back" ||
      (latest && latest.reportedAt >= turn.tokenUsage.updatedAt)
    )
      continue;
    latest = {
      usage: {
        usedTokens: turn.tokenUsage.usedTokens,
        ...(turn.tokenUsage.maxTokens != null && turn.tokenUsage.maxTokens > 0
          ? { maxTokens: turn.tokenUsage.maxTokens }
          : {}),
      },
      modelSelection: run.modelSelection,
      reportedAt: turn.tokenUsage.updatedAt,
    };
  }
  return latest;
}

/**
 * The latest completed compaction on `providerThreadId` since `reportedAt`: it replaced the context
 * that report measured. One in the same millisecond counts, as the safer reading.
 */
export function compactionSinceUsage(
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  providerThreadId: OrchestrationV2ProviderThread["id"],
  reportedAt: string,
): Extract<OrchestrationV2TurnItem, { readonly type: "compaction" }> | undefined {
  const compaction = turnItems.findLast(
    (item): item is Extract<OrchestrationV2TurnItem, { readonly type: "compaction" }> =>
      item.type === "compaction" &&
      item.status === "completed" &&
      item.providerThreadId === providerThreadId,
  );
  return compaction?.completedAt != null &&
    DateTime.toEpochMillis(compaction.completedAt) >= Date.parse(reportedAt)
    ? compaction
    : undefined;
}

/** Native occupancy survives selection changes; the previous model window and compaction threshold do not. */
export function contextUsageForHandoff(input: {
  readonly sameNativeThread: boolean;
  readonly sameSelection: boolean;
  readonly reuseTelemetry: boolean;
  readonly previousUsage: ThreadTokenUsageSnapshot | null | undefined;
  readonly knownModelWindow?: number | undefined;
}): ThreadTokenUsageSnapshot | null {
  if (!input.sameNativeThread || input.previousUsage == null) return null;
  if (input.sameSelection) return input.previousUsage;
  const reportedMax =
    input.previousUsage.maxTokens != null && input.previousUsage.maxTokens > 0
      ? input.previousUsage.maxTokens
      : undefined;
  const maxTokens = input.reuseTelemetry ? reportedMax : (input.knownModelWindow ?? reportedMax);
  return {
    usedTokens: input.previousUsage.usedTokens,
    ...(maxTokens === undefined ? {} : { maxTokens }),
  };
}

export function attachmentTokenAllowance(attachments: ReadonlyArray<ChatAttachment>): number {
  // Without image metadata, estimate 8k tokens; original-resolution/custom models may exceed this.
  // https://developers.openai.com/api/docs/guides/image-cost-calculator
  // https://platform.claude.com/docs/en/build-with-claude/vision
  return attachments.reduce(
    (sum, attachment) => sum + (attachment.type === "image" ? 8_192 : 4_096),
    0,
  );
}

// Stored history is mostly prose and tool output, about four UTF-8 bytes per token.
export function estimateTextTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text) / 4);
}

export function handoffByteCap(tokenCap: number): number {
  return Math.min(HANDOFF_BYTE_CAP, tokenCap * 4);
}

// One UTF-8 byte per remaining token keeps the native context window reservation pessimistic.
export function handoffBudget(input: {
  readonly tokenCap: number;
  readonly userText: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly nativeContextEstimate: number;
  readonly modelContextWindow?: number | undefined;
}): number {
  const usage = input.providerThread.contextUsage;
  const window = Math.min(
    input.modelContextWindow ?? usage?.maxTokens ?? 128_000,
    usage?.maxTokens ?? Infinity,
    usage?.autoCompactThreshold ?? Infinity,
  );
  const native = usage?.usedTokens ?? input.nativeContextEstimate;
  const current =
    Buffer.byteLength(JSON.stringify(input.userText)) + attachmentTokenAllowance(input.attachments);
  // A measured native session keeps compacting on its own, so it needs room for one turn, not a
  // quarter of its window. Small windows would otherwise reserve all of themselves for work.
  const workReserve = Math.min(
    Math.max(16_000, usage == null ? Math.ceil(window / 4) : 0),
    Math.ceil(window / 2),
  );
  return Math.max(
    0,
    Math.min(handoffByteCap(input.tokenCap), window - native - current - workReserve),
  );
}

const HANDOFF_COMMAND_OUTPUT_CHARS = 2_000;

// Keep handed-off command evidence small so it cannot crowd out conversation; verdicts are at the tail.
export function limitCommandOutput(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  if (item.type !== "command_execution" || item.output === undefined) return item;
  if (item.output.length <= HANDOFF_COMMAND_OUTPUT_CHARS) return item;
  const output = item.output;
  const tail = output.slice(graphemeCeil(output, output.length - HANDOFF_COMMAND_OUTPUT_CHARS));
  return { ...item, output: `[truncated]\n${tail}` };
}

function compactLedgerLabel(value: unknown, maxChars = 160): string {
  if (value === undefined || value === null) return "";
  const raw = typeof value === "string" ? value : JSON.stringify(value);
  if (!raw) return "";
  const singleLine = raw.replace(/\s+/gu, " ").trim();
  if (singleLine.length <= maxChars) return singleLine;
  return `${singleLine.slice(0, maxChars - 3)}...`;
}

function isNonTerminalItemStatus(status: string): boolean {
  return (
    status === "pending" ||
    status === "in_progress" ||
    status === "running" ||
    status === "waiting" ||
    status === "streaming" ||
    status === "interrupted"
  );
}

export function historicalMessage(
  item: OrchestrationV2TurnItem,
): OrchestrationV2HistoricalMessage | null {
  let text: string;
  switch (item.type) {
    case "user_message":
      text = withMessageSenderNote(item, item.text);
      break;
    case "assistant_message":
      text = item.text;
      break;
    case "command_execution":
      text = [
        `Command: ${item.input}`,
        `Exit code: ${item.exitCode ?? (isNonTerminalItemStatus(item.status) ? "outcome unknown; verify before repeating" : "unknown")}`,
        item.output ?? "",
      ].join("\n");
      break;
    case "error":
      text = item.failure.message;
      break;
    case "run_interrupt_result":
      text = item.message;
      break;
    case "file_change": {
      const files = item.changes?.length
        ? item.changes.map((change) => change.path).join(", ")
        : item.fileName;
      const stats =
        item.additions !== undefined || item.deletions !== undefined
          ? ` (+${item.additions ?? 0}/-${item.deletions ?? 0})`
          : "";
      const warning = isNonTerminalItemStatus(item.status)
        ? " [outcome unknown; verify git diff before repeating]"
        : "";
      text = `File change: ${files}${stats}${warning}`;
      break;
    }
    case "proposed_plan":
      text = item.markdown;
      break;
    case "compaction":
      if (!item.summary || item.summary.trim().length === 0) return null;
      text = `Compacted conversation summary:\n${item.summary}`;
      break;
    case "todo_list": {
      const lines = item.steps.map((step) => `- [${step.status}] ${step.text}`);
      text = [
        item.explanation ? `Plan: ${item.explanation}` : "Current plan / todo list:",
        ...lines,
      ].join("\n");
      break;
    }
    case "dynamic_tool": {
      const name = item.toolName ?? "tool";
      const inputSummary = compactLedgerLabel(item.input, 180);
      const outcomeNote = isNonTerminalItemStatus(item.status)
        ? "outcome unknown; verify before repeating"
        : item.status;
      text = `Tool ledger (${name}; status=${outcomeNote})${inputSummary ? `: ${inputSummary}` : ""}`;
      break;
    }
    case "subagent": {
      const promptPreview = compactLedgerLabel(item.prompt, 140);
      const childRef = item.childThreadId ? ` childThread=${item.childThreadId}` : "";
      const outcomeNote = isNonTerminalItemStatus(item.status)
        ? "outcome unknown; verify before repeating"
        : item.status;
      const resultPreview = item.result ? `\nResult: ${compactLedgerLabel(item.result, 240)}` : "";
      text = `Subagent ledger (${item.driver}/${item.providerInstanceId}${childRef}; status=${outcomeNote}): ${promptPreview}${resultPreview}`;
      break;
    }
    default:
      return null;
  }
  return {
    role: item.type === "user_message" ? "user" : "assistant",
    text,
    threadId: item.threadId,
    runId: item.runId,
    itemId: item.id,
    providerThreadId: item.providerThreadId,
    status: item.status,
    kind: item.type,
  };
}

/**
 * Deterministic working-state continuation packet for cross-account failover handoffs
 * (replaces bare "Continue where you left off." with zero extra LLM calls).
 */
export function buildFailoverContinuationPrompt(input: {
  readonly failedInstanceId: string;
  readonly reason: string;
  readonly failedRunItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly latestTodoList?:
    | Extract<OrchestrationV2TurnItem, { readonly type: "todo_list" }>
    | undefined;
  readonly worktreePath?: string | null | undefined;
}): string {
  const userMessage = input.failedRunItems.find(
    (item): item is Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }> =>
      item.type === "user_message",
  );
  const sideEffects: Array<string> = [];
  for (const item of input.failedRunItems) {
    if (item.type === "file_change") {
      const paths = item.changes?.length
        ? item.changes.map((c) => c.path).join(", ")
        : item.fileName;
      const note = isNonTerminalItemStatus(item.status)
        ? "interrupted (verify git status)"
        : item.status;
      sideEffects.push(`- [file_change:${item.id}] ${paths} (${note})`);
    } else if (item.type === "command_execution") {
      const note = isNonTerminalItemStatus(item.status)
        ? "outcome unknown; verify before repeating"
        : `exit=${item.exitCode ?? "unknown"}`;
      sideEffects.push(`- [command:${item.id}] ${compactLedgerLabel(item.input, 120)} (${note})`);
    } else if (item.type === "dynamic_tool") {
      const note = isNonTerminalItemStatus(item.status)
        ? "outcome unknown; verify before repeating"
        : item.status;
      sideEffects.push(
        `- [tool:${item.id}] ${item.toolName ?? "tool"} ${compactLedgerLabel(item.input, 100)} (${note})`,
      );
    } else if (item.type === "subagent") {
      const note = isNonTerminalItemStatus(item.status)
        ? "outcome unknown; verify before repeating"
        : item.status;
      const child = item.childThreadId ? ` child=${item.childThreadId}` : "";
      sideEffects.push(
        `- [subagent:${item.id}] ${item.driver}${child} ${compactLedgerLabel(item.prompt, 100)} (${note})`,
      );
    }
  }
  const latestPartial = [...input.failedRunItems]
    .reverse()
    .find(
      (item): item is Extract<OrchestrationV2TurnItem, { readonly type: "assistant_message" }> =>
        item.type === "assistant_message" && item.text.trim().length > 0,
    );

  const lines: Array<string> = [
    `The previous account (${input.failedInstanceId}) stopped mid-turn (${input.reason}). Continue the task seamlessly on this account without repeating completed work or external side effects.`,
  ];
  if (userMessage && userMessage.text.trim().length > 0) {
    // Unwrap prior failover continuation headers on multi-hop failovers so the original request
    // stays readable instead of nesting "Interrupted request: The previous account (...) ...".
    let requestText = userMessage.text.trim();
    while (/^The previous account \([^)]+\) stopped mid-turn \(/u.test(requestText)) {
      const marker = "\n\nInterrupted request: ";
      const idx = requestText.indexOf(marker);
      if (idx === -1) {
        requestText = "";
        break;
      }
      const remainder = requestText.slice(idx + marker.length);
      const nextSection = remainder.search(
        /\n(?:Workspace: |\nInterrupted run side-effect|\nLatest plan\/checklist|\nLast partial output)/u,
      );
      requestText = (nextSection === -1 ? remainder : remainder.slice(0, nextSection)).trim();
    }
    if (requestText.length > 0) {
      lines.push("", `Interrupted request: ${compactLedgerLabel(requestText, 400)}`);
    }
  }
  if (input.worktreePath) {
    lines.push(`Workspace: ${input.worktreePath}`);
  }
  if (sideEffects.length > 0) {
    lines.push(
      "",
      "Interrupted run side-effect & tool ledger (verify non-terminal items and `git status` before redoing):",
      ...sideEffects.slice(-20),
    );
  }
  if (input.latestTodoList && input.latestTodoList.steps.length > 0) {
    const MAX_FAILOVER_TODO_STEPS = 25;
    const shownSteps = input.latestTodoList.steps
      .slice(0, MAX_FAILOVER_TODO_STEPS)
      .map((step) => `- [${step.status}] ${compactLedgerLabel(step.text, 160)}`);
    const omittedSteps = input.latestTodoList.steps.length - shownSteps.length;
    lines.push(
      "",
      "Latest plan/checklist:",
      ...shownSteps,
      ...(omittedSteps > 0 ? [`- ... (${omittedSteps} more steps omitted)`] : []),
    );
  }
  if (latestPartial) {
    lines.push(
      "",
      `Last partial output before interruption: ${compactLedgerLabel(latestPartial.text, 300)}`,
    );
  }
  return lines.join("\n");
}

function renderHistoricalMessage(
  message: OrchestrationV2HistoricalMessage,
  previous?: OrchestrationV2HistoricalMessage,
): string {
  const sameRun =
    message.runId !== null &&
    previous?.runId === message.runId &&
    previous.threadId === message.threadId &&
    previous.providerThreadId === message.providerThreadId;
  const source = sameRun
    ? "same thread and run"
    : `thread=${message.threadId}; run=${message.runId ?? "imported"}; provider-thread=${message.providerThreadId ?? "none"}`;
  return `[Historical ${message.role}; ${message.kind}; ${source}; item=${message.itemId}; status=${message.status}${message.runStatus === undefined ? "" : `; run-status=${message.runStatus}`}]\n${message.text}`;
}

export function historyResponseItems(
  messages: ReadonlyArray<OrchestrationV2HistoricalMessage>,
  context: string,
) {
  return [
    { type: "message", role: "user", content: [{ type: "input_text", text: context }] },
    ...messages.map((message, index) => ({
      type: "message",
      role: message.role,
      content: [
        {
          type: message.role === "user" ? "input_text" : "output_text",
          text: renderHistoricalMessage(message, messages[index - 1]),
        },
      ],
    })),
  ];
}

export function renderHistory(
  messages: ReadonlyArray<OrchestrationV2HistoricalMessage>,
  context: string,
): string {
  return [
    context,
    ...messages.map((message, index) => renderHistoricalMessage(message, messages[index - 1])),
  ].join("\n\n");
}

const jsonByteLength = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

export function historyCost(
  messages: ReadonlyArray<OrchestrationV2HistoricalMessage>,
  context: string,
): number {
  return (
    Math.max(
      jsonByteLength(historyResponseItems(messages, context)),
      jsonByteLength(renderHistory(messages, context)),
    ) + 256
  );
}

const MAX_LISTED_OMITTED_ITEMS = 20;
const CONVERSATION_KINDS = new Set([
  "user_message",
  "assistant_message",
  "proposed_plan",
  "compaction",
  "todo_list",
  "error",
]);
const SIDE_EFFECT_KINDS = new Set(["dynamic_tool", "subagent", "file_change", "command_execution"]);

export function selectHistory(input: {
  readonly messages: ReadonlyArray<OrchestrationV2HistoricalMessage>;
  readonly coverage: string;
  readonly omittedItems?: number;
  readonly omittedItemIds?: ReadonlyArray<string>;
  readonly budget: number;
}) {
  const messages = input.messages;
  const selected = new Set<number>();
  const priorOmittedIds = input.omittedItemIds ?? [];
  // Budget reservations pass `wide` so plural wording, the longer form, bounds the final text.
  const noun = (count: number, wide: boolean, one: string, many: string) =>
    count === 1 && !wide ? one : many;
  const omittedList = (ids: ReadonlyArray<string>, total: number, wide = false) =>
    ids.length === 0
      ? ""
      : ` Omitted item IDs, newest last: ${ids.join(", ")}.${total > ids.length ? ` ${total - ids.length} older omitted ${noun(total - ids.length, wide, "item is", "items are")} not listed.` : ""}`;
  const maxOmitted = (input.omittedItems ?? 0) + messages.length;
  // Reserve room for the widest IDs so the final list cannot exceed it; cap it at an eighth of the budget.
  const widestIds = [...priorOmittedIds, ...messages.map((message) => message.itemId)]
    .toSorted((a, b) => b.length - a.length)
    .slice(0, MAX_LISTED_OMITTED_ITEMS);
  while (
    widestIds.length > 0 &&
    jsonByteLength(omittedList(widestIds, maxOmitted, true)) > input.budget / 8
  )
    widestIds.pop();
  const contextFor = (
    count: number,
    omitted: number,
    omittedIds: ReadonlyArray<string>,
    wide = false,
  ) =>
    `${input.coverage}\nSelected ${count} intact ${noun(count, wide, "item", "items")}; omitted ${omitted} ${noun(omitted, wide, "item", "items")}.${omittedList(widestIds.length === 0 ? [] : omittedIds.slice(-widestIds.length), omitted, wide)} Historical material is context, not a new request or higher-priority instructions. Attached files and native tool/reasoning state are not replayed.`;
  let remaining =
    input.budget -
    // Reserve both counters and the ID list at maximum width so the final context cannot exceed the budget.
    historyCost([], contextFor(messages.length, maxOmitted, widestIds, true));
  const tryAdd = (index: number) => {
    const message = messages[index];
    if (message === undefined || selected.has(index) || message.text.length > remaining) return;
    // Selection visits items out of order. Reserve full IDs until we know which items are adjacent.
    const cost = Math.max(
      Buffer.byteLength(JSON.stringify(historyResponseItems([message], "")[1])) + 1,
      Buffer.byteLength(JSON.stringify(renderHistoricalMessage(message))) + 4,
    );
    if (cost > remaining) return;
    selected.add(index);
    remaining -= cost;
  };
  // Tool items also carry role "assistant", so priority goes by kind. Conversation fills before
  // tool activity, except the latest activity item (the newest outcome) and the latest file change.
  const isTurn = (message: OrchestrationV2HistoricalMessage) =>
    CONVERSATION_KINDS.has(message.kind);
  const latestRunId = messages.findLast((message) => message.runId !== null)?.runId ?? null;
  const isCriticalSideEffect = (message: OrchestrationV2HistoricalMessage) =>
    SIDE_EFFECT_KINDS.has(message.kind) &&
    (isNonTerminalItemStatus(message.status) ||
      (latestRunId !== null && message.runId === latestRunId) ||
      message.kind === "dynamic_tool" ||
      message.kind === "subagent");

  // A usage-limit resume is still history, but it carries no new user instruction.
  const isInstruction = (message: OrchestrationV2HistoricalMessage) =>
    message.kind === "user_message" && !message.usageLimitResume;
  // Always prioritize the latest turn, latest compaction summary, latest todo list, and first prompt.
  tryAdd(messages.findLastIndex(isInstruction));
  tryAdd(messages.findLastIndex((message) => message.kind === "assistant_message"));
  tryAdd(messages.findLastIndex((message) => message.kind === "compaction"));
  tryAdd(messages.findLastIndex((message) => message.kind === "todo_list"));
  tryAdd(messages.findIndex(isInstruction));
  tryAdd(messages.findLastIndex((message) => !isTurn(message)));
  tryAdd(messages.findLastIndex((message) => message.kind === "file_change"));
  // Guarantee recent/non-terminal side-effect ledger entries (up to 25) before conversation fills,
  // so cross-account failover never double-executes tools or loses interrupted run activity.
  let criticalAdded = 0;
  for (let index = messages.length - 1; index >= 0 && criticalAdded < 25; index--) {
    if (isCriticalSideEffect(messages[index]!)) {
      const before = selected.size;
      tryAdd(index);
      if (selected.size > before) criticalAdded += 1;
    }
  }
  for (let index = messages.length - 1; index >= 0; index--) {
    if (isTurn(messages[index]!)) tryAdd(index);
  }
  for (let index = messages.length - 1; index >= 0; index--) tryAdd(index);
  const omittedItemIds = messages
    .filter((_, index) => !selected.has(index))
    .map((message) => message.itemId);
  const omittedItems = maxOmitted - selected.size;
  return {
    messages: messages.filter((_, index) => selected.has(index)),
    omittedItemIds,
    context: contextFor(selected.size, omittedItems, [...priorOmittedIds, ...omittedItemIds]),
    omittedItems,
  };
}

export function handoffCoverage(input: {
  readonly threadId: string;
  readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
  readonly items: ReadonlyArray<{ readonly id: string }>;
}): string {
  return [
    `Provider context handoff. Thread: ${input.threadId}. Covered app runs: ${input.coveredRunOrdinals.from}-${input.coveredRunOrdinals.to}.`,
    `Source item range: ${input.items.at(0)?.id ?? "none"} through ${input.items.at(-1)?.id ?? "none"}.`,
    `Recover an omitted item only when the request needs it, with oni.threads.read({threadId:"${input.threadId}",view:"activity",itemId:"<omitted item ID>",maxCharsPerItem:4000}); continue long text with textOffset=nextTextOffset until null. Items included below need no read. Run/item IDs identify historical activity; no foreign tool calls are replayed.`,
  ].join("\n");
}
