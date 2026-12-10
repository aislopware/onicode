import { isListedThreadLineage, type OrchestrationV2ThreadProjection } from "@onicode/contracts";
import { compactionSinceUsage } from "@onicode/provider-core/server/handoffBudget";
import { COMPACTION_SUGGESTION_MIN_TOKENS } from "@onicode/shared/claudeCompaction";
import { modelSelectionsEqual } from "@onicode/shared/model";
import { derivePendingBackgroundWork } from "@onicode/shared/orchestrationV2PendingBackgroundWork";
import { latestExecutedRun } from "@onicode/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";

// Claude Code's idleCompaction defaults to 200K and won't go below 100K. Below
// that a cold re-read is cheap, so compacting mostly loses context for little
// saving.
const MIN_CONTEXT_TOKENS = COMPACTION_SUGGESTION_MIN_TOKENS;
// Start this long before the cache expires: enough for the session to resume
// and send the compaction while the cache is still warm.
const LEAD_MS = 2 * 60_000;

export type IdleCompactionRecords = Pick<
  OrchestrationV2ThreadProjection,
  | "thread"
  | "runs"
  | "messages"
  | "providerThreads"
  | "providerTurns"
  | "runtimeRequests"
  | "turnItems"
  | "contextTransfers"
>;

/**
 * When an idle Claude thread should compact, or null when it should not. The
 * window ends when the prompt cache of Claude's last request expires (1h on
 * subscriptions, 5m on API keys); compacting after that pays a full uncached
 * read.
 */
export function idleCompactionWindow(
  {
    thread,
    runs,
    messages,
    providerThreads,
    providerTurns,
    runtimeRequests,
    turnItems,
    contextTransfers,
  }: IdleCompactionRecords,
  nowMs: number,
): {
  readonly runId: (typeof runs)[number]["id"];
  readonly startMs: number;
  readonly endMs: number;
} | null {
  if (thread.deletedAt !== null || thread.archivedAt !== null) return null;
  if (thread.settledAt !== null || thread.settledOverride === "settled") return null;
  if (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
    return null;
  if (!isListedThreadLineage(thread.lineage)) return null;
  // A queued message is the user's next turn; compacting first would delay it.
  if (runs.some((run) => run.status === "queued")) return null;
  const latestRun = latestExecutedRun(runs);
  if (latestRun?.status !== "completed" || latestRun.completedAt === null) return null;
  const message = messages.find((candidate) => candidate.id === latestRun.userMessageId);
  // Never compact a compaction (including `/compact <instructions>`), so one idle spell compacts at most once.
  const trimmedPrompt = message?.text.trim().toLowerCase();
  if (
    trimmedPrompt === undefined ||
    trimmedPrompt === "/compact" ||
    /^\/compact\s/.test(trimmedPrompt)
  )
    return null;
  if (
    runtimeRequests.some((request) => request.status === "pending") ||
    // A pending merge-back belongs to the user's next message.
    contextTransfers.some(
      (transfer) =>
        transfer.type === "merge_back" &&
        transfer.targetThreadId === thread.id &&
        transfer.status === "pending",
    ) ||
    // Background work reports into the next turn; compaction would swallow it. A delegated
    // child's result arrives later as its own message, so it does not count.
    derivePendingBackgroundWork({
      latestRun,
      runs,
      providerThreads,
      turnItems: turnItems.filter(
        (item) => item.type !== "subagent" || item.origin !== "app_owned",
      ),
      activeProviderThreadId: thread.activeProviderThreadId,
    }).length > 0
  )
    return null;
  const providerThread = providerThreads.find(
    (candidate) => candidate.id === thread.activeProviderThreadId,
  );
  // The thread's current selection receives the /compact, so it must still match this Claude
  // session's model/selection (switching Opus -> Sonnet while idle would miss Opus's prompt cache).
  if (
    providerThread?.driver !== "claudeAgent" ||
    providerThread.id !== latestRun.providerThreadId ||
    providerThread.providerInstanceId !== thread.providerInstanceId ||
    latestRun.providerInstanceId !== thread.providerInstanceId ||
    !modelSelectionsEqual(latestRun.modelSelection, thread.modelSelection)
  )
    return null;
  const usages = providerTurns
    .filter((turn) => turn.providerThreadId === providerThread.id && turn.tokenUsage !== undefined)
    .map((turn) => turn.tokenUsage!)
    .toSorted((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
  const compaction =
    usages[0] === undefined
      ? undefined
      : compactionSinceUsage(turnItems, providerThread.id, usages[0].updatedAt);
  const usedTokens = compaction === undefined ? usages[0]?.usedTokens : compaction.afterTokenCount;
  if ((usedTokens ?? 0) < MIN_CONTEXT_TOKENS) return null;
  // A request served fully from cache reports no TTL of its own. The adapter dates it with the TTL
  // it saw the cache written with; one it never saw written stays unknown, and is skipped.
  const expiresAt = usages[0]?.promptCacheExpiresAt;
  const endMs = expiresAt === undefined ? Number.NaN : Date.parse(expiresAt);
  if (!Number.isFinite(endMs) || nowMs >= endMs) return null;
  return { runId: latestRun.id, startMs: endMs - LEAD_MS, endMs };
}
