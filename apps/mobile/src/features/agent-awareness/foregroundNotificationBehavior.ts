import type { Notification, NotificationBehavior } from "expo-notifications";

import {
  extractAgentNotificationDeepLink,
  notificationDateMs,
  parseThreadDeepLink,
} from "./notificationPayload";

const SHOW: NotificationBehavior = {
  shouldShowBanner: true,
  shouldShowList: true,
  shouldPlaySound: true,
  shouldSetBadge: false,
};

const SUPPRESS: NotificationBehavior = {
  shouldShowBanner: false,
  shouldShowList: false,
  shouldPlaySound: false,
  shouldSetBadge: false,
};

export interface ForegroundStaleThreadRef {
  readonly environmentId: string;
  readonly threadId: string;
  readonly deliveredAtMs?: number | null;
}

export function foregroundNotificationBehavior(
  notification: Notification,
  deepLinkOnScreen: string | null,
  isForegroundSuppressed?: (ref: ForegroundStaleThreadRef) => boolean,
): NotificationBehavior {
  const target = extractAgentNotificationDeepLink({ notification });
  if (target !== null) {
    if (target === deepLinkOnScreen) {
      return SUPPRESS;
    }
    if (isForegroundSuppressed) {
      const ref = parseThreadDeepLink(target);
      if (
        ref !== null &&
        isForegroundSuppressed({ ...ref, deliveredAtMs: notificationDateMs({ notification }) })
      ) {
        return SUPPRESS;
      }
    }
  }
  return SHOW;
}
