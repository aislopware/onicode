import type { NotificationResponse } from "expo-notifications";
import * as Notifications from "expo-notifications";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { consumeAndroidLaunchIntent } from "../../native/androidLaunchIntent";
import { clearAndroidThreadNotification, getAndroidActiveAlertPaths } from "./androidNotifications";
import {
  dismissStalePresentedNotifications,
  installAgentNotificationNavigation,
} from "./notificationNavigation";
import { consumeLastAgentNotificationResponse } from "./notificationResponseConsumer";

import {
  extractAgentNotificationDeepLink,
  isThreadNotificationStale,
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
  getAndroidActiveAlertPaths: vi.fn(() => []),
}));

function responseWithData(data: Record<string, unknown>, identifier = "notification-1") {
  return {
    notification: {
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

  it("dismisses stale Android alert notifications resolved on another client", async () => {
    const getPaths = vi.mocked(getAndroidActiveAlertPaths);
    const clearThread = vi.mocked(clearAndroidThreadNotification);
    getPaths.mockReturnValue(["/threads/env-1/read-thread", "/threads/env-1/unread-thread"]);
    clearThread.mockReset();

    await dismissStalePresentedNotifications(({ threadId }) => threadId === "read-thread");
    expect(clearThread).toHaveBeenCalledExactlyOnceWith("/threads/env-1/read-thread");
  });
});
