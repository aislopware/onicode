import { toServerClock } from "@onicode/client-runtime/clock";
import type { EnvironmentId } from "@onicode/contracts/baseSchemas";
import { formatWholeSecondsDuration } from "@onicode/shared/orchestrationTimingCopy";
import type { M } from "gt-react";

export function formatWorkingTimerNow(
  startIso: string,
  environmentId: EnvironmentId,
  m: M,
): string {
  const startedAtMs = Date.parse(startIso);
  return formatWholeSecondsDuration(toServerClock(environmentId, Date.now()) - startedAtMs, m);
}
