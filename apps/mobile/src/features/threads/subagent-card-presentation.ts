import { isActiveSubagentStatus } from "@onicode/client-runtime/state/subagentRuntime";
import type { OrchestrationV2Subagent } from "@onicode/contracts";
import { formatDuration, formatLiveDuration } from "@onicode/shared/orchestrationTimingCopy";
import * as DateTime from "effect/DateTime";

import { mSource } from "gt-react-native";
import type { MessageResolver } from "../../i18n/messages";

function settledSubagentEndAt(
  agent: Pick<OrchestrationV2Subagent, "status" | "completedAt"> & {
    readonly updatedAt?: DateTime.Utc | null | undefined;
  },
): DateTime.Utc | null {
  return agent.completedAt ?? (agent.status === "idle" ? (agent.updatedAt ?? null) : null);
}

export function subagentCardElapsed(
  agents: ReadonlyArray<
    Pick<OrchestrationV2Subagent, "status" | "startedAt" | "completedAt"> & {
      readonly updatedAt?: DateTime.Utc | null | undefined;
    }
  >,
  nowMs: number,
  resolve: MessageResolver = mSource,
): string | null {
  const starts = agents.flatMap((agent) =>
    agent.startedAt ? [DateTime.toEpochMillis(agent.startedAt)] : [],
  );
  if (starts.length === 0) return null;
  const live = agents.some((agent) => isActiveSubagentStatus(agent.status));
  if (!live && agents.some((agent) => settledSubagentEndAt(agent) === null)) return null;
  const ends = agents.flatMap((agent) => {
    const endAt = settledSubagentEndAt(agent);
    return endAt ? [DateTime.toEpochMillis(endAt)] : [];
  });
  const duration = (live ? nowMs : Math.max(...ends)) - Math.min(...starts);
  if (live) return formatLiveDuration(duration, resolve);
  return duration > 0 ? formatDuration(duration, resolve) : null;
}
