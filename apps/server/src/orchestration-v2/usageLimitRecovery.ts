import { CommandId, MessageId, type OrchestrationV2Command } from "@onicode/contracts";
import * as DateTime from "effect/DateTime";
import type * as ProjectionStore from "./ProjectionStore.ts";

export const MAX_OVERDUE_ARM_MS = 24 * 60 * 60 * 1000;

export function limitRecoveryCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  autoResume: boolean,
  nowMs: number,
  snooze = false,
): OrchestrationV2Command | null {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.latestRunId ||
    !thread.usageLimitResetAt ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null
  )
    return null;
  const parsedResetMs = Date.parse(thread.usageLimitResetAt);
  const completedAtMs = DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt);
  if (!Number.isFinite(parsedResetMs)) return null;
  // Handle modest clock skew where a freshly failed provider reports a reset timestamp slightly
  // behind our local wall clock (<=15m): schedule a bounded 60s retry instead of stranding forever.
  // Reject genuinely stale resets (>15m older than the failure) to avoid retry loops.
  const MAX_CLOCK_SKEW_MS = 15 * 60_000;
  const CLOCK_SKEW_BACKOFF_MS = 60_000;
  let resetMs = parsedResetMs;
  let effectiveResetIso = thread.usageLimitResetAt;
  if (parsedResetMs <= completedAtMs) {
    if (completedAtMs - parsedResetMs > MAX_CLOCK_SKEW_MS) return null;
    resetMs = completedAtMs + CLOCK_SKEW_BACKOFF_MS;
    effectiveResetIso = DateTime.formatIso(DateTime.makeUnsafe(resetMs));
  }
  const identity = `${thread.id}:${thread.latestRunId}:${resetMs}`;
  const recovery = thread.limitRecovery;
  if (recovery?.runId !== thread.latestRunId || recovery.resetAt !== effectiveResetIso) {
    if (nowMs - resetMs > MAX_OVERDUE_ARM_MS) return null;
    if (!autoResume && (!snooze || resetMs <= nowMs)) return null;
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`limit-arm:${identity}`),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt: effectiveResetIso,
        autoResume,
        snooze: snooze && resetMs > nowMs,
      },
    };
  }
  if (
    !recovery.autoResume ||
    resetMs > nowMs ||
    (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
  )
    return null;
  const deliveryIdentity = `${identity}:${recovery.requestId ?? "legacy"}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`limit-resume:${deliveryIdentity}`),
    messageId: MessageId.make(`limit-resume:${deliveryIdentity}`),
    threadId: thread.id,
    usageLimitContinuationOfRunId: thread.latestRunId,
    ...(recovery.requestId === undefined
      ? {}
      : { usageLimitRecoveryRequestId: recovery.requestId }),
    text: "Continue where you left off.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}
