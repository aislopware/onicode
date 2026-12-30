// oxlint-disable effecttsgo/global-date -- clients read a thread against the wall clock while rendering; the server passes its own.
import type { RunRecovery } from "@onicode/contracts/providerPool";

/** The server is about to continue the thread's failed run, so the thread is still at work. */
export function isRunRecovering(
  recovery: RunRecovery | null | undefined,
  nowMs = Date.now(),
): boolean {
  // A server that died before it settled this must not hide the failure for ever.
  return recovery?.state === "pending" && Date.parse(recovery.until) > nowMs;
}

/** When a run held by an account that is out continues, as an ISO time. */
export function runResumesAt(
  recovery: RunRecovery | null | undefined,
  nowMs = Date.now(),
): string | null {
  return recovery?.state === "waiting" && Date.parse(recovery.until) > nowMs
    ? recovery.until
    : null;
}
