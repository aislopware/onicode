import { isOrchestrationV2WorkActive, type OrchestrationV2Subagent } from "@onicode/contracts";

export function deriveSubagentElapsedMs(
  agent: {
    readonly status: OrchestrationV2Subagent["status"];
    readonly startedAt: string | null;
    readonly completedAt: string | null;
    /** Fallback end timestamp for legacy idle ACP subagent rows saved without `completedAt`. */
    readonly updatedAt?: string | null | undefined;
  },
  nowMs: number,
): number | null {
  if (agent.startedAt === null) return null;
  const endIso = isOrchestrationV2WorkActive(agent.status)
    ? null
    : (agent.completedAt ?? (agent.status === "idle" ? (agent.updatedAt ?? null) : null));
  const end = isOrchestrationV2WorkActive(agent.status)
    ? nowMs
    : endIso === null
      ? null
      : Date.parse(endIso);
  if (end === null) return null;
  const start = Date.parse(agent.startedAt);
  return Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : null;
}

export function formatDuration(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) return "0ms";
  if (durationMs < 1_000) return `${Math.max(1, Math.round(durationMs))}ms`;
  if (durationMs < 10_000) return `${Math.round(durationMs / 100) / 10}s`;
  const totalSeconds = Math.round(durationMs / 1_000);
  // Choose the unit after rounding so 59.5 seconds never renders as "60s".
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (seconds > 0 || minutes > 0) parts.push(`${seconds}s`);
  return parts.join(" ");
}
