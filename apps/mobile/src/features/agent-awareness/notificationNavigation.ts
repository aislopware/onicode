import * as Notifications from "expo-notifications";
import { Platform } from "react-native";

import { subscribeAppActive } from "../../lib/appState";
import { coalescedRun } from "../../lib/coalescedRun";
import { whenRootNavigationReady } from "../../lib/rootNavigation";
import { consumeAndroidLaunchIntent } from "../../native/androidLaunchIntent";
import {
  clearAndroidThreadNotification,
  getAndroidActiveAlerts,
  setAndroidThreadOnScreen,
} from "./androidNotifications";
import { foregroundNotificationBehavior } from "./foregroundNotificationBehavior";
import {
  agentNotificationIds,
  extractAgentNotificationDeepLink,
  isThreadNotificationStale,
  notificationDateMs,
  notificationIdsForEnvironment,
  notificationIdsForThread,
  parseThreadDeepLink,
  routeAgentNotificationResponseOnce,
  threadDeepLinkOnScreen,
} from "./notificationPayload";
import {
  consumeLastAgentNotificationResponse,
  NotificationNavigationError,
} from "./notificationResponseConsumer";

export interface ThreadNotificationStatus {
  readonly stale: boolean;
}

export interface ThreadNotificationCheckRef {
  readonly environmentId: string;
  readonly threadId: string;
  readonly deliveredAtMs?: number | null;
}

export interface AgentNotificationNavigationOptions {
  /** Reads whether a thread's previously delivered OS alert is stale (visited/archived/resolved). */
  readonly isThreadStale?: (ref: ThreadNotificationCheckRef) => boolean;
  /**
   * Authoritative foreground suppression for incoming pushes (e.g. archived/deleted on a
   * confirmed-live shell). Never suppresses on non-terminal or prior-visit states that could
   * race ahead of a WebSocket delta.
   */
  readonly isForegroundAlertSuppressed?: (ref: ThreadNotificationCheckRef) => boolean;
  /** Fires when synced thread state changes so cross-client dismissals clear OS alerts. */
  readonly subscribeThreadUpdates?: (trigger: () => void) => () => void;
}

let deepLinkOnScreen: string | null = null;

/**
 * Someone looking at a thread has seen its news, so every alert it left behind goes, however they
 * got here. Android cancels its own alerts when it hears which thread is on screen.
 */
function dismissNotificationsOnScreen(): void {
  const deepLink = deepLinkOnScreen;
  setAndroidThreadOnScreen(deepLink);
  if (deepLink === null || Platform.OS !== "ios") return;
  void Notifications.getPresentedNotificationsAsync()
    .then((presented) =>
      Promise.all(
        notificationIdsForThread(presented, deepLink).map((identifier) =>
          Notifications.dismissNotificationAsync(identifier),
        ),
      ),
    )
    .catch((cause: unknown) => {
      console.error(new NotificationNavigationError({ operation: "dismiss", cause }));
    });
}

/** Dismisses delivered iOS notifications for one environment (e.g. after removing it). */
export async function dismissEnvironmentAgentNotifications(environmentId: string): Promise<void> {
  if (Platform.OS !== "ios" || environmentId.length === 0) return;
  const presented = await Notifications.getPresentedNotificationsAsync().catch(() => []);
  const ids = notificationIdsForEnvironment(presented, environmentId);
  if (ids.length === 0) return;
  await Promise.all(
    ids.map((identifier) => Notifications.dismissNotificationAsync(identifier)),
  ).catch((cause: unknown) => {
    console.error(new NotificationNavigationError({ operation: "dismiss", cause }));
  });
}

/** Dismisses all delivered Onicode agent notifications on iOS (e.g. when notifications are turned off). */
export async function dismissAllAgentNotifications(): Promise<void> {
  if (Platform.OS !== "ios") return;
  const presented = await Notifications.getPresentedNotificationsAsync().catch(() => []);
  const ids = agentNotificationIds(presented);
  if (ids.length === 0) return;
  await Promise.all(
    ids.map((identifier) => Notifications.dismissNotificationAsync(identifier)),
  ).catch((cause: unknown) => {
    console.error(new NotificationNavigationError({ operation: "dismiss", cause }));
  });
}

/** Dismisses delivered OS alerts for threads already read, archived, deleted, or resolved elsewhere. */
export async function dismissStalePresentedNotifications(
  isThreadStale: (ref: ThreadNotificationCheckRef) => boolean,
): Promise<void> {
  if (Platform.OS === "android") {
    for (const alert of getAndroidActiveAlerts()) {
      const ref = parseThreadDeepLink(alert.path);
      if (ref !== null && isThreadStale({ ...ref, deliveredAtMs: alert.deliveredAtMs })) {
        clearAndroidThreadNotification(alert.path);
      }
    }
    return;
  }
  if (Platform.OS !== "ios") return;
  const presented = await Notifications.getPresentedNotificationsAsync().catch(() => []);
  if (presented.length === 0) return;
  const staleIds: Array<string> = [];
  for (const notification of presented) {
    const deepLink = extractAgentNotificationDeepLink({ notification });
    if (deepLink === null) continue;
    const ref = parseThreadDeepLink(deepLink);
    if (
      ref === null ||
      !isThreadStale({ ...ref, deliveredAtMs: notificationDateMs({ notification }) })
    ) {
      continue;
    }
    const id = notification?.request?.identifier;
    if (typeof id === "string" && id.length > 0) staleIds.push(id);
  }
  if (staleIds.length === 0) return;
  await Promise.all(
    staleIds.map((identifier) => Notifications.dismissNotificationAsync(identifier)),
  ).catch((cause: unknown) => {
    console.error(new NotificationNavigationError({ operation: "dismiss", cause }));
  });
}

export { isThreadNotificationStale };

/** Called with the workspace pathname on every root navigation state change. */
export function setAgentNotificationPathname(pathname: string): void {
  const next = threadDeepLinkOnScreen(pathname);
  if (next === deepLinkOnScreen) return;
  deepLinkOnScreen = next;
  dismissNotificationsOnScreen();
}

/**
 * App-lifetime notification routing: foreground presentation suppresses the
 * thread already on screen, and taps (including the cold-start tap) open the
 * notification's deep link through `navigate`.
 */
export function installAgentNotificationNavigation(
  navigate: (href: string) => void,
  options?: AgentNotificationNavigationOptions,
): () => void {
  let disposed = false;
  const handledResponseIds = new Set<string>();
  const isThreadStale = options?.isThreadStale;
  const isForegroundAlertSuppressed = options?.isForegroundAlertSuppressed;
  Notifications.setNotificationHandler({
    handleNotification: (notification) =>
      Promise.resolve(
        foregroundNotificationBehavior(notification, deepLinkOnScreen, isForegroundAlertSuppressed),
      ),
  });

  const handleResponse = (response: Notifications.NotificationResponse): void => {
    routeAgentNotificationResponseOnce({ handledResponseIds, response, navigate });
  };
  const subscription = Notifications.addNotificationResponseReceivedListener(handleResponse);
  void consumeLastAgentNotificationResponse({
    getLastResponse: () => Notifications.getLastNotificationResponseAsync(),
    clearLastResponse: async () => {
      await Notifications.clearLastNotificationResponseAsync();
      if (disposed) return;
      // Wait for root navigation readiness so Android's ReactContext has an attached currentActivity.
      whenRootNavigationReady(() => {
        if (disposed) return;
        void consumeAndroidLaunchIntent("notification").catch((error: unknown) => {
          console.warn("[notifications] failed to consume launch notification intent", error);
        });
      });
    },
    handleResponse,
  });

  const runStaleDismissal = isThreadStale
    ? coalescedRun(() => dismissStalePresentedNotifications(isThreadStale))
    : undefined;
  const onActive = () => {
    dismissNotificationsOnScreen();
    if (runStaleDismissal) void runStaleDismissal();
  };
  // Alerts for the open thread still arrive while the app is in the background.
  const stopWatchingReturn = subscribeAppActive(onActive);
  const stopWatchingUpdates =
    runStaleDismissal && options?.subscribeThreadUpdates
      ? options.subscribeThreadUpdates(() => void runStaleDismissal())
      : undefined;

  return () => {
    disposed = true;
    stopWatchingUpdates?.();
    stopWatchingReturn();
    subscription.remove();
    Notifications.setNotificationHandler(null);
  };
}
