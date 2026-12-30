import type { RunId } from "@onicode/contracts/baseSchemas";
import type { OrchestrationV2ProviderFailure } from "@onicode/contracts/orchestrationV2";
import type { RunRecovery, SettledRunRecovery } from "@onicode/contracts/providerPool";
import * as DateTime from "effect/DateTime";

import { classifyPoolFailureSignal } from "../provider/poolFailureClassifier.ts";

/** An interrupted turn is continued soon or not at all: hours later the user may have moved on. */
export const CONTINUE_WITHIN_MS = 10 * 60_000;

/**
 * Whether the server continues a thread's failed latest run by itself, as its shell says it.
 *
 * A failure the server can act on counts as pending from the write that ends the run, so nobody
 * sees it as a failure first. `UsageLimitRecoveryWorker` then settles it on the thread, and one it
 * never gets to settle expires.
 */
export function shellRunRecovery(input: {
  readonly runId: RunId | null;
  readonly status: string;
  readonly completedAt: DateTime.Utc | null;
  readonly stopRequested: boolean;
  readonly failure: OrchestrationV2ProviderFailure | null;
  readonly settled: SettledRunRecovery | null | undefined;
  readonly nowMs: number;
}): RunRecovery | null {
  const { runId, settled, completedAt } = input;
  if (input.status !== "failed" || runId === null || input.stopRequested) return null;
  if (settled?.runId === runId) {
    return settled.waitingUntil === null ? null : { state: "waiting", until: settled.waitingUntil };
  }
  if (completedAt === null) return null;
  const untilMs = DateTime.toEpochMillis(completedAt) + CONTINUE_WITHIN_MS;
  if (untilMs <= input.nowMs || classifyPoolFailureSignal(input.failure) === null) return null;
  return { state: "pending", until: DateTime.formatIso(DateTime.makeUnsafe(untilMs)) };
}
