import type { LiveActivity } from "expo-widgets";

import type { AgentActivityProps } from "../../widgets/AgentActivity";

export function getAgentLiveActivities(): Array<LiveActivity<AgentActivityProps>> {
  return [];
}

export function startAgentLiveActivity(
  _props: AgentActivityProps,
): LiveActivity<AgentActivityProps> | null {
  return null;
}

export function observeAgentLiveActivityStartToken(_onToken: (token: string) => void): () => void {
  return () => undefined;
}

export function observeAgentLiveActivityStarts(_onStart: () => void): () => void {
  return () => undefined;
}
