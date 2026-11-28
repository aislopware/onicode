import type { HostPressureAgent } from "@onicode/contracts";
import type { useGT } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";
import { formatBytes } from "@onicode/client-runtime/byteSize";

/** Memory or cores, whichever the server ranked agents by. */
export function hostPressureAgentUsage(
  gt: ReturnType<typeof useGT>,
  agent: HostPressureAgent,
  rankedBy: "memory" | "cpu",
  locale: string,
  resolve: MessageResolver,
): string {
  return rankedBy === "memory" || agent.cpuCores === null
    ? formatBytes(agent.memoryBytes, locale, resolve)
    : gt("{count, plural, one {{count} core} other {{count} cores}}", { count: agent.cpuCores });
}
