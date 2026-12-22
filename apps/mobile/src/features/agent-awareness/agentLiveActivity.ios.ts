import { addLiveActivityStartedListener, addPushToStartTokenListener } from "expo-widgets";

import AgentActivity, { type AgentActivityProps } from "../../widgets/AgentActivity";

export function getAgentLiveActivities() {
  AgentActivity.dismissEnded();
  return AgentActivity.getInstances();
}

export function startAgentLiveActivity(props: AgentActivityProps) {
  return AgentActivity.start(props);
}

export function observeAgentLiveActivityStartToken(onToken: (token: string) => void): () => void {
  const subscription = addPushToStartTokenListener((event) =>
    onToken(event.activityPushToStartToken),
  );
  return () => subscription.remove();
}

export function observeAgentLiveActivityStarts(onStart: () => void): () => void {
  const subscription = addLiveActivityStartedListener(() => onStart());
  return () => subscription.remove();
}
