import * as Notifications from "expo-notifications";
import { Platform } from "react-native";

import type { AgentActivityProps } from "../../widgets/AgentActivity";
import {
  getAgentLiveActivities,
  startAgentLiveActivity,
} from "../agent-awareness/agentLiveActivity";

export async function stageShowcaseAgentActivity(
  activity: AgentActivityProps,
  _now: number,
): Promise<true | string> {
  const permission = await Notifications.requestPermissionsAsync({
    ios: { allowAlert: true, allowBadge: true, allowSound: true },
  });
  if (!permission.granted) return `notification permission ${permission.status}`;
  await Notifications.dismissAllNotificationsAsync();

  // Our Android notifications come only from a server push, so there is nothing to stage.
  if (Platform.OS === "android") return true;
  if (Platform.OS !== "ios") return `unsupported platform ${Platform.OS}`;

  await Promise.all(getAgentLiveActivities().map((existing) => existing.end("immediate")));
  // ActivityKit needs foreground startup; the runner locks only after this scene is ready.
  // oxlint-disable-next-line onicode/no-untranslated-copy -- showcase runner failure, read by the screenshot runner
  return startAgentLiveActivity(activity) !== null || "Live Activity did not start";
}
