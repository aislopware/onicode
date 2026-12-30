import type { EnvironmentId } from "@onicode/contracts/baseSchemas";

/**
 * Upstream starts a placeholder Live Activity until its relay takes over. Our push gateway starts
 * the activity itself (see `agentAwareness.ts`), so local work has nothing to arm.
 */
export function armAgentAwarenessLiveActivityForLocalWork(_input: {
  readonly environmentId: EnvironmentId;
  readonly threadTitle: string;
  readonly projectTitle: string;
}): void {}
