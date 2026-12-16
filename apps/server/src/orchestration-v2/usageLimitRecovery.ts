import { CommandId, MessageId, type OrchestrationV2Command } from "@onicode/contracts";
import * as DateTime from "effect/DateTime";
import type * as ProjectionStore from "./ProjectionStore.ts";

export const MAX_OVERDUE_ARM_MS = 24 * 60 * 60 * 1000;
const MAX_LIMIT_RECOVERY_CLOCK_SKEW_MS = 15 * 60_000;
const CLOCK_SKEW_BACKOFF_MS = 60_000;

/**
 * Shared clock-skew normalization for usage-limit recovery across `ProjectionStore`,
 * `usageLimitRecovery`, and `Orchestrator`: when a freshly failed provider reports `resetAt`
 * slightly behind local wall clock (<=15m), arm a bounded 60s retry instead of stranding forever.
 */
export function normalizeLimitRecoveryReset(
  resetAtIso: string | null | undefined,
  completedAtMs: number,
): { readonly resetMs: number; readonly resetIso: string } | null {
  if (!resetAtIso) return null;
  const parsedResetMs = Date.parse(resetAtIso);
  if (!Number.isFinite(parsedResetMs)) return null;
  if (parsedResetMs > completedAtMs) {
    return { resetMs: parsedResetMs, resetIso: resetAtIso };
  }
  if (completedAtMs - parsedResetMs > MAX_LIMIT_RECOVERY_CLOCK_SKEW_MS) {
    return null;
  }
  const resetMs = completedAtMs + CLOCK_SKEW_BACKOFF_MS;
  return { resetMs, resetIso: DateTime.formatIso(DateTime.makeUnsafe(resetMs)) };
}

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
  const completedAtMs = DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt);
  const normalized = normalizeLimitRecoveryReset(thread.usageLimitResetAt, completedAtMs);
  if (normalized === null) return null;
  const { resetMs, resetIso: effectiveResetIso } = normalized;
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
