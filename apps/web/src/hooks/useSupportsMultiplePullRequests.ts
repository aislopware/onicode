import type { EnvironmentId } from "@onicode/contracts";
import { useServerConfig } from "~/state/entities";

export function useSupportsMultiplePullRequests(environmentId: EnvironmentId | null): boolean {
  return useServerConfig(environmentId, (config) => config !== undefined);
}
