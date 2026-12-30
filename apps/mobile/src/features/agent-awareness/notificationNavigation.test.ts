import type { Notification, NotificationResponse } from "expo-notifications";
import * as Notifications from "expo-notifications";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { consumeAndroidLaunchIntent } from "../../native/androidLaunchIntent";
import {
  clearAndroidThreadNotification,
  getAndroidActiveAlerts,
  setAndroidThreadOnScreen,
} from "./androidNotifications";
import { foregroundNotificationBehavior } from "./foregroundNotificationBehavior";
import {
  dismissStalePresentedNotifications,
  installAgentNotificationNavigation,
  setAgentNotificationPathname,
} from "./notificationNavigation";
import { consumeLastAgentNotificationResponse } from "./notificationResponseConsumer";

import {
  agentNotificationIds,
  extractAgentNotificationDeepLink,
  isThreadNotificationStale,
  notificationDateMs,
  notificationIdsForEnvironment,
  notificationIdsForThread,
  routeAgentNotificationResponseOnce,
  threadDeepLinkOnScreen,
} from "./notificationPayload";

const readyQueue = vi.hoisted(() => [] as Array<() => void>);

vi.mock("react-native", () => ({
  Platform: { OS: "android" },
}));
vi.mock("../../lib/appState", () => ({
  subscribeAppActive: () => () => {},
}));
vi.mock("expo-notifications", () => ({
  setNotificationHandler: vi.fn(),
  addNotificationResponseReceivedListener: vi.fn(() => ({ remove: vi.fn() })),
  getLastNotificationResponseAsync: vi.fn(),
  clearLastNotificationResponseAsync: vi.fn(),
}));
vi.mock("../../lib/rootNavigation", () => ({
  whenRootNavigationReady: (callback: () => void) => {
    readyQueue.push(callback);
  },
}));
vi.mock("../../native/androidLaunchIntent", () => ({
  consumeAndroidLaunchIntent: vi.fn(),
}));
vi.mock("./androidNotifications", () => ({
  setAndroidThreadOnScreen: vi.fn(),
  clearAndroidThreadNotification: vi.fn(),
  getAndroidActiveAlerts: vi.fn(() => []),
}));

function responseWithData(
  data: Record<string, unknown>,
  identifier = "notification-1",
  date?: number,
) {
  return {
    notification: {
      ...(date === undefined ? {} : { date }),
      request: {
        identifier,
        content: {
          data,
        },
      },
    },
  };
}

afterEach(() => {
  readyQueue.length = 0;
  vi.restoreAllMocks();
});

describe("extractAgentNotificationDeepLink", () => {
  it("uses explicit deep links from APNs payload data", () => {
    expect(
      extractAgentNotificationDeepLink(
        responseWithData({
          deepLink: "/threads/env/thread",
          environmentId: "ignored",
          threadId: "ignored",
        }),
      ),
    ).toBe("/threads/env/thread");
  });

  it("falls back to the thread route from environment and thread ids", () => {
    expect(
      extractAgentNotificationDeepLink(
        responseWithData({
          environmentId: "env 1",
          threadId: "thread/2",
        }),
      ),
    ).toBe("/threads/env%201/thread%2F2");
  });

  it("ignores malformed or external links", () => {
    expect(
      extractAgentNotificationDeepLink(responseWithData({ deepLink: "https://example.com" })),
    ).toBeNull();
    expect(
      extractAgentNotificationDeepLink(responseWithData({ deepLink: "/settings" })),
    ).toBeNull();
    expect(
      extractAgentNotificationDeepLink(responseWithData({ deepLink: "//example.com" })),
    ).toBeNull();
    expect(
      extractAgentNotificationDeepLink(responseWithData({ deepLink: "/threads/env/thread?x=1" })),
    ).toBeNull();
    expect(extractAgentNotificationDeepLink({})).toBeNull();
  });
});

describe("notificationIdsForThread", () => {
  it("picks every delivered notification of the open thread and leaves the rest", () => {
    const delivered = [
      responseWithData({ deepLink: "/threads/env/thread" }, "tapped").notification,
      responseWithData({ environmentId: "env", threadId: "thread" }, "earlier").notification,
      responseWithData({ deepLink: "/threads/env/other" }, "other-thread").notification,
      responseWithData({}, "not-a-thread").notification,
    ];

    expect(notificationIdsForThread(delivered, "/threads/env/thread")).toEqual([
      "tapped",
      "earlier",
    ]);
  });

  it("matches a thread whose id the navigator and the server write differently", () => {
    const delivered = [
      responseWithData({ deepLink: "/threads/env/mcp%3Athread" }, "from-server").notification,
      responseWithData({ environmentId: "env", threadId: "mcp:thread" }, "from-ids").notification,
      responseWithData({ deepLink: "/threads/env/mcp%3Aother" }, "other-thread").notification,
    ];

    for (const pathname of ["/threads/env/mcp:thread", "/threads/env/mcp%3Athread/files"]) {
      const onScreen = threadDeepLinkOnScreen(pathname);
      expect(onScreen).not.toBeNull();
      expect(notificationIdsForThread(delivered, onScreen ?? "")).toEqual([
        "from-server",
        "from-ids",
      ]);
    }
    expect(threadDeepLinkOnScreen("/settings/notifications")).toBeNull();
  });
});

describe("isThreadNotificationStale", () => {
  const baseShell = {
    status: "completed" as const,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    pendingRuntimeRequest: null,
    lastVisitedAt: null,
    latestRunCompletedAt: "2026-11-12T12:00:00.000Z",
  };

  it("marks visited, archived, deleted, settled, and stopped threads stale while keeping unread or pending ones", () => {
    // Unread finished thread stays.
    expect(isThreadNotificationStale(baseShell)).toBe(false);
    // Visited on another client after completion -> stale.
    expect(
      isThreadNotificationStale({ ...baseShell, lastVisitedAt: "2026-11-12T12:00:01.000Z" }),
    ).toBe(true);
    // Visited before completion -> still unread -> stays.
    expect(
      isThreadNotificationStale({ ...baseShell, lastVisitedAt: "2026-11-12T11:59:59.000Z" }),
    ).toBe(false);
    // Archived, deleted, settled, or stopped -> stale.
    expect(
      isThreadNotificationStale({ ...baseShell, archivedAt: "2026-11-12T12:01:00.000Z" }),
    ).toBe(true);
    expect(isThreadNotificationStale({ ...baseShell, deletedAt: "2026-11-12T12:01:00.000Z" })).toBe(
      true,
    );
    expect(isThreadNotificationStale({ ...baseShell, settledOverride: "settled" })).toBe(true);
    expect(isThreadNotificationStale({ ...baseShell, status: "interrupted" })).toBe(true);
    // Resumed in-flight thread with no pending approval/input means prior attention/completion alerts are stale.
    for (const status of ["preparing", "starting", "queued", "running", "waiting"]) {
      expect(
        isThreadNotificationStale({
          ...baseShell,
          status,
          pendingRuntimeRequest: null,
          pendingSubagentRequest: null,
        }),
      ).toBe(true);
    }
    // Active pending approval/input or rolled-up subagent request keeps the alert even if settled or visited earlier.
    expect(
      isThreadNotificationStale({
        ...baseShell,
        status: "running",
        pendingRuntimeRequest: { kind: "command" },
      }),
    ).toBe(false);
    expect(
      isThreadNotificationStale({
        ...baseShell,
        settledOverride: "settled",
        pendingSubagentRequest: { kind: "approval" },
      }),
    ).toBe(false);
    expect(
      isThreadNotificationStale({
        ...baseShell,
        status: "running",
        pendingBackgroundTasks: [{ needsUserAction: true }],
      }),
    ).toBe(false);
    expect(
      isThreadNotificationStale({
        ...baseShell,
        archivedAt: "2026-11-12T12:01:00.000Z",
        pendingSubagentRequest: { kind: "approval" },
      }),
    ).toBe(true);
    // Snoozed future completion is stale, expired snooze (woke) stays unread, and stopped/resumed runs are stale.
    const nowMs = Date.parse("2026-11-12T12:05:00.000Z");
    expect(
      isThreadNotificationStale({ ...baseShell, snoozedUntil: "2026-11-12T13:00:00.000Z" }, nowMs),
    ).toBe(true);
    expect(
      isThreadNotificationStale(
        {
          ...baseShell,
          snoozedUntil: "2026-11-12T13:00:00.000Z",
          pendingRuntimeRequest: { kind: "command" },
        },
        nowMs,
      ),
    ).toBe(false);
    expect(
      isThreadNotificationStale({ ...baseShell, snoozedUntil: "2026-11-12T12:04:00.000Z" }, nowMs),
    ).toBe(false);
    // A fresh failure after snoozing wakes a snoozed thread early and stays active; snoozing after failure is stale.
    expect(
      isThreadNotificationStale(
        {
          ...baseShell,
          status: "failed",
          snoozedAt: "2026-11-12T11:55:00.000Z",
          snoozedUntil: "2026-11-12T13:00:00.000Z",
        },
        nowMs,
      ),
    ).toBe(false);
    expect(
      isThreadNotificationStale(
        {
          ...baseShell,
          status: "failed",
          snoozedAt: "2026-11-12T12:01:00.000Z",
          snoozedUntil: "2026-11-12T13:00:00.000Z",
        },
        nowMs,
      ),
    ).toBe(true);
    expect(isThreadNotificationStale({ ...baseShell, latestRunStopRequested: true })).toBe(true);
    expect(isThreadNotificationStale({ ...baseShell, activityRunStatus: "running" })).toBe(true);
    // A freshly delivered alert within the 15s race grace is not swept while the live WS still says running
    // (including when the running thread is snoozed and just failed or requested approval).
    expect(
      isThreadNotificationStale({ ...baseShell, status: "running" }, nowMs, nowMs - 5_000),
    ).toBe(false);
    expect(
      isThreadNotificationStale(
        { ...baseShell, status: "running", snoozedUntil: "2026-11-12T13:00:00.000Z" },
        nowMs,
        nowMs - 5_000,
      ),
    ).toBe(false);
    expect(
      isThreadNotificationStale(
        { ...baseShell, status: "running", snoozedUntil: "2026-11-12T13:00:00.000Z" },
        nowMs,
        nowMs - 20_000,
      ),
    ).toBe(true);
    expect(
      isThreadNotificationStale({ ...baseShell, status: "running" }, nowMs, nowMs - 20_000),
    ).toBe(true);
  });
});

describe("notificationIdsForEnvironment & agentNotificationIds", () => {
  it("selects thread, grouped, and test alerts by environment while leaving non-Onicode alerts alone", () => {
    const delivered = [
      responseWithData({ deepLink: "/threads/env-a/t1" }, "a-thread").notification,
      responseWithData({ environmentId: "env-a", threadId: "", deepLink: "/" }, "a-test")
        .notification,
      responseWithData({ deepLink: "/threads/env-b/t2" }, "b-thread").notification,
      responseWithData({ foo: "bar" }, "unrelated").notification,
    ];
    expect(notificationIdsForEnvironment(delivered, "env-a")).toEqual(["a-thread", "a-test"]);
    expect(agentNotificationIds(delivered)).toEqual(["a-thread", "a-test", "b-thread"]);
  });
});

describe("foregroundNotificationBehavior", () => {
  it("suppresses alerts for the thread on screen or threads already stale on another device", () => {
    const onScreenAlert = responseWithData(
      { deepLink: "/threads/env-1/open" },
      "open-alert",
      1_700_000_000,
    ).notification as Notification;
    expect(
      foregroundNotificationBehavior(onScreenAlert, "/threads/env-1/open").shouldShowBanner,
    ).toBe(false);

    const staleAlert = responseWithData(
      { deepLink: "/threads/env-1/read" },
      "read-alert",
      1_700_000_000,
    ).notification as Notification;
    const isThreadStale = vi.fn(({ threadId }) => threadId === "read");
    expect(
      foregroundNotificationBehavior(staleAlert, "/threads/env-1/open", isThreadStale)
        .shouldShowBanner,
    ).toBe(false);
    expect(isThreadStale).toHaveBeenCalledWith({
      environmentId: "env-1",
      threadId: "read",
      deliveredAtMs: 1_700_000_000_000,
    });

    const freshAlert = responseWithData(
      { deepLink: "/threads/env-1/fresh" },
      "fresh-alert",
      1_700_000_000_000,
    ).notification as Notification;
    expect(
      foregroundNotificationBehavior(freshAlert, "/threads/env-1/open", isThreadStale)
        .shouldShowBanner,
    ).toBe(true);
    expect(notificationDateMs({ notification: freshAlert })).toBe(1_700_000_000_000);
  });
});

describe("routeAgentNotificationResponseOnce", () => {
  it("retries a failed initial response and deduplicates it after navigation succeeds", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const response = responseWithData({ deepLink: "/threads/env/thread" }) as NotificationResponse;
    const handledResponseIds = new Set<string>();
    const navigate = vi.fn().mockImplementationOnce(() => {
      throw new Error("navigation not ready");
    });
    const clearLastResponse = vi.fn(() => Promise.resolve());
    const consume = () =>
      consumeLastAgentNotificationResponse({
        getLastResponse: () => Promise.resolve(response),
        clearLastResponse,
        handleResponse: (response) =>
          routeAgentNotificationResponseOnce({ handledResponseIds, response, navigate }),
      });

    await consume();
    expect(handledResponseIds.size).toBe(0);
    expect(clearLastResponse).not.toHaveBeenCalled();

    await consume();
    expect(navigate).toHaveBeenCalledTimes(2);
    expect(navigate).toHaveBeenLastCalledWith("/threads/env/thread");
    expect(clearLastResponse).toHaveBeenCalledOnce();

    routeAgentNotificationResponseOnce({ handledResponseIds, response, navigate });
    expect(navigate).toHaveBeenCalledTimes(2);
  });

  it("distinguishes later alerts sharing a collapse id by delivery date and bounds dedupe memory", () => {
    const handledResponseIds = new Set<string>();
    const navigate = vi.fn();
    const first = responseWithData({ deepLink: "/threads/env/thread" }, "collapse-thread", 1_000);
    const second = responseWithData({ deepLink: "/threads/env/thread" }, "collapse-thread", 2_000);

    routeAgentNotificationResponseOnce({ handledResponseIds, response: first, navigate });
    routeAgentNotificationResponseOnce({ handledResponseIds, response: first, navigate });
    routeAgentNotificationResponseOnce({ handledResponseIds, response: second, navigate });
    expect(navigate).toHaveBeenCalledTimes(2);

    for (let i = 0; i < 150; i += 1) {
      routeAgentNotificationResponseOnce({
        handledResponseIds,
        response: responseWithData({ id: `alert-${i}`, deepLink: "/threads/env/thread" }),
        navigate,
      });
    }
    expect(handledResponseIds.size).toBe(128);
  });
});

describe("installAgentNotificationNavigation", () => {
  const flushReady = () => {
    for (const callback of readyQueue.splice(0)) callback();
  };

  it.each([false, true])(
    "waits for root navigation readiness to consume the cold-start notification intent and keeps routing when cleanup rejects: %s",
    async (cleanupRejects) => {
      const response = responseWithData({ deepLink: "/threads/env/cold" }) as NotificationResponse;
      const getLastResponse = vi.mocked(Notifications.getLastNotificationResponseAsync);
      const clearLastResponse = vi.mocked(Notifications.clearLastNotificationResponseAsync);
      const consumeLaunchIntent = vi.mocked(consumeAndroidLaunchIntent);
      getLastResponse.mockReset().mockResolvedValue(response);
      clearLastResponse.mockReset().mockResolvedValue();
      consumeLaunchIntent.mockReset().mockImplementation(async () => {
        if (cleanupRejects) throw new Error("native bridge failed");
        return true;
      });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const navigate = vi.fn();
      const dispose = installAgentNotificationNavigation(navigate);

      try {
        await getLastResponse.mock.results[0]!.value;
        expect(navigate).toHaveBeenCalledExactlyOnceWith("/threads/env/cold");
        expect(clearLastResponse).toHaveBeenCalledOnce();
        expect(consumeLaunchIntent).not.toHaveBeenCalled();

        await clearLastResponse.mock.results[0]!.value;
        await Promise.resolve();
        expect(consumeLaunchIntent).not.toHaveBeenCalled();

        flushReady();
        expect(consumeLaunchIntent).toHaveBeenCalledExactlyOnceWith("notification");
        await consumeLaunchIntent.mock.results[0]!.value.catch(() => {});
        expect(warn).toHaveBeenCalledTimes(cleanupRejects ? 1 : 0);

        const handleResponse = vi
          .mocked(Notifications.addNotificationResponseReceivedListener)
          .mock.calls.at(-1)![0];
        handleResponse(response);
        expect(navigate).toHaveBeenCalledTimes(1);
        handleResponse(
          responseWithData(
            { deepLink: "/threads/env/warm" },
            "notification-2",
          ) as NotificationResponse,
        );
        expect(navigate).toHaveBeenCalledTimes(2);
        expect(navigate).toHaveBeenLastCalledWith("/threads/env/warm");
      } finally {
        dispose();
      }
    },
  );

  it("keeps only the open thread's alerts quiet when its id has a colon", async () => {
    vi.mocked(Notifications.getLastNotificationResponseAsync).mockReset().mockResolvedValue(null);
    const dispose = installAgentNotificationNavigation(vi.fn());
    const { handleNotification } = vi
      .mocked(Notifications.setNotificationHandler)
      .mock.calls.at(-1)![0]!;
    const showsBanner = async (threadId: string) => {
      const deepLink = `/threads/env/${encodeURIComponent(threadId)}`;
      const { notification } = responseWithData({ deepLink }) as NotificationResponse;
      return (await handleNotification(notification)).shouldShowBanner;
    };

    try {
      setAgentNotificationPathname("/threads/env/mcp:launch:1/files");
      expect(setAndroidThreadOnScreen).toHaveBeenLastCalledWith("/threads/env/mcp%3Alaunch%3A1");
      expect(await showsBanner("mcp:launch:1")).toBe(false);
      expect(await showsBanner("mcp:launch:2")).toBe(true);

      // React Navigation's path while the side inspector is open on a wide layout.
      setAgentNotificationPathname("/threads/env/mcp:launch:1?inspector=%5Bobject%20Object%5D");
      expect(await showsBanner("mcp:launch:1")).toBe(false);
      expect(await showsBanner("mcp:launch:2")).toBe(true);

      setAgentNotificationPathname("/");
      expect(await showsBanner("mcp:launch:1")).toBe(true);
    } finally {
      setAgentNotificationPathname("/");
      dispose();
    }
  });

  it("skips consuming the cold-start notification intent if disposed before root navigation is ready", async () => {
    const response = responseWithData({
      deepLink: "/threads/env/disposed",
    }) as NotificationResponse;
    const getLastResponse = vi.mocked(Notifications.getLastNotificationResponseAsync);
    const clearLastResponse = vi.mocked(Notifications.clearLastNotificationResponseAsync);
    const consumeLaunchIntent = vi.mocked(consumeAndroidLaunchIntent);
    getLastResponse.mockReset().mockResolvedValue(response);
    clearLastResponse.mockReset().mockResolvedValue();
    consumeLaunchIntent.mockReset().mockResolvedValue(true);

    const navigate = vi.fn();
    const disposeAfterClear = installAgentNotificationNavigation(navigate);
    await getLastResponse.mock.results[0]!.value;
    await clearLastResponse.mock.results[0]!.value;
    await Promise.resolve();
    expect(consumeLaunchIntent).not.toHaveBeenCalled();

    disposeAfterClear();
    flushReady();
    expect(consumeLaunchIntent).not.toHaveBeenCalled();

    let resolveClear!: () => void;
    getLastResponse.mockReset().mockResolvedValue(response);
    clearLastResponse.mockReset().mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveClear = resolve;
        }),
    );
    consumeLaunchIntent.mockReset().mockResolvedValue(true);

    const disposeDuringClear = installAgentNotificationNavigation(navigate);
    await getLastResponse.mock.results[0]!.value;
    disposeDuringClear();
    resolveClear();
    await clearLastResponse.mock.results[0]!.value;
    await Promise.resolve();
    expect(readyQueue).toHaveLength(0);
    flushReady();
    expect(consumeLaunchIntent).not.toHaveBeenCalled();
  });

  it("dismisses stale Android alert notifications resolved on another client and passes postTime", async () => {
    const getAlerts = vi.mocked(getAndroidActiveAlerts);
    const clearThread = vi.mocked(clearAndroidThreadNotification);
    getAlerts.mockReturnValue([
      { path: "/threads/env-1/read-thread", deliveredAtMs: 1_700_000_000_000 },
      { path: "/threads/env-1/unread-thread", deliveredAtMs: 1_700_000_005_000 },
    ]);
    clearThread.mockReset();

    const isStale = vi.fn(({ threadId }) => threadId === "read-thread");
    await dismissStalePresentedNotifications(isStale);
    expect(isStale).toHaveBeenCalledWith({
      environmentId: "env-1",
      threadId: "read-thread",
      deliveredAtMs: 1_700_000_000_000,
    });
    expect(clearThread).toHaveBeenCalledExactlyOnceWith("/threads/env-1/read-thread");
  });
});
