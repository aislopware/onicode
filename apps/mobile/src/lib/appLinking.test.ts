import * as NodeModule from "node:module";
import { describe, expect, it, vi } from "vite-plus/test";

import type { NavigationState } from "@react-navigation/native";
import {
  consumeInitialAppURL,
  FILE_PATH_LINK_PARAM,
  fileLinkPath,
  findLinkedRoute,
  findStackRoute,
  restoreDraftLinkState,
  rootLinkResetAction,
  shouldHandleAppLink,
  updateLinkedRoute,
} from "./appLinking";

describe("shouldHandleAppLink", () => {
  it.each(["onicode://", "onicode:///", "onicode-dev://", "onicode-preview://"])(
    "ignores scheme-only URL %s",
    (url) => {
      expect(shouldHandleAppLink(url)).toBe(false);
    },
  );

  it.each([
    "onicode://threads/env-1/thread-1",
    "onicode-dev://threads/env-1/thread-1/files/packages/expo-development-client.ts",
    "onicode://pair?pairingUrl=x",
    "onicode-dev://settings/usage?tab=limits",
    "onicode://threads/env/thread?prompt=Fix%20expo-development-client%20and%20onicode://expo-sharing",
  ])("handles path-bearing URL %s", (url) => {
    expect(shouldHandleAppLink(url)).toBe(true);
  });

  it.each(["onicode://expo-development-client/?url=x", "onicode://expo-sharing/anything"])(
    "ignores lifecycle URL %s",
    (url) => {
      expect(shouldHandleAppLink(url)).toBe(false);
    },
  );
});

describe("consumeInitialAppURL", () => {
  it("clears a handled Android launch URL once consumed so a later reload does not reopen it", async () => {
    let activityUrl: string | null = "onicode://threads/env-1/settled-thread";
    const clearInitialURL = vi.fn();
    const consumeNativeLaunchIntent = vi.fn(async () => {
      if (activityUrl === null) return false;
      activityUrl = null;
      return true;
    });
    const read = () =>
      consumeInitialAppURL({
        getInitialURL: async () => activityUrl,
        clearInitialURL,
        consumeNativeLaunchIntent,
        isAndroid: true,
      });

    await expect(read()).resolves.toBe("onicode://threads/env-1/settled-thread");
    expect(clearInitialURL).toHaveBeenCalledTimes(1);
    expect(consumeNativeLaunchIntent).toHaveBeenCalledTimes(1);

    await expect(read()).resolves.toBeNull();
    expect(clearInitialURL).toHaveBeenCalledTimes(1);
    expect(consumeNativeLaunchIntent).toHaveBeenCalledTimes(1);
  });

  it("leaves non-Android, dev-client, and expo-sharing launch URLs untouched", async () => {
    const clearInitialURL = vi.fn();
    const consumeNativeLaunchIntent = vi.fn(async () => true);

    await expect(
      consumeInitialAppURL({
        getInitialURL: async () =>
          "onicode-dev://expo-development-client/?url=http%3A%2F%2F127.0.0.1",
        clearInitialURL,
        consumeNativeLaunchIntent,
        isAndroid: true,
      }),
    ).resolves.toBe("onicode-dev://expo-development-client/?url=http%3A%2F%2F127.0.0.1");

    await expect(
      consumeInitialAppURL({
        getInitialURL: async () => "onicode://expo-sharing/anything",
        clearInitialURL,
        consumeNativeLaunchIntent,
        isAndroid: true,
      }),
    ).resolves.toBe("onicode://expo-sharing/anything");

    await expect(
      consumeInitialAppURL({
        getInitialURL: async () => "onicode://threads/env-1/thread-1",
        clearInitialURL,
        consumeNativeLaunchIntent,
        isAndroid: false,
      }),
    ).resolves.toBe("onicode://threads/env-1/thread-1");

    expect(clearInitialURL).not.toHaveBeenCalled();
    expect(consumeNativeLaunchIntent).not.toHaveBeenCalled();
  });

  it("still returns a valid cold-start link when cleanup hooks throw", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const clearInitialURL = vi.fn(() => {
      throw new Error("clear failed");
    });
    const consumeNativeLaunchIntent = vi.fn(async () => {
      throw new Error("native consume failed");
    });

    try {
      await expect(
        consumeInitialAppURL({
          getInitialURL: async () => "onicode://threads/env-1/thread-1",
          clearInitialURL,
          consumeNativeLaunchIntent,
          isAndroid: true,
        }),
      ).resolves.toBe("onicode://threads/env-1/thread-1");

      expect(clearInitialURL).toHaveBeenCalledTimes(1);
      expect(consumeNativeLaunchIntent).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("file deep links", () => {
  const { getStateFromPath } = NodeModule.createRequire(
    NodeModule.createRequire(import.meta.url).resolve("@react-navigation/native/package.json"),
  )("@react-navigation/core") as {
    readonly getStateFromPath: typeof import("@react-navigation/native").getStateFromPath;
  };
  const screens = {
    ThreadFiles: "threads/:environmentId/:threadId/files",
    ThreadFile: `threads/:environmentId/:threadId/files/${FILE_PATH_LINK_PARAM}`,
    NewTaskFiles: "new/draft/files",
    NewTaskFile: `new/draft/files/${FILE_PATH_LINK_PARAM}`,
    NotFound: "*",
  };

  it.each(["package.json", "packages/expo-development-client.ts", "a%20b/c.ts"])(
    "opens the file %s",
    (path) => {
      expect(
        getStateFromPath(fileLinkPath(`threads/env-1/thread-1/files/${path}`), { screens })?.routes,
      ).toEqual([
        expect.objectContaining({
          name: "ThreadFile",
          params: {
            environmentId: "env-1",
            threadId: "thread-1",
            path: decodeURIComponent(path),
          },
        }),
      ]);
    },
  );

  it("opens nested draft file links and preserves query params and bare files routes", () => {
    expect(
      getStateFromPath(fileLinkPath("/new/draft/files/src/index.ts?line=12"), { screens })?.routes,
    ).toEqual([
      expect.objectContaining({
        name: "NewTaskFile",
        params: { path: "src/index.ts", line: "12" },
      }),
    ]);
    expect(
      getStateFromPath(fileLinkPath("threads/env-1/thread-1/files/"), { screens })?.routes,
    ).toEqual([
      expect.objectContaining({
        name: "ThreadFiles",
        params: { environmentId: "env-1", threadId: "thread-1" },
      }),
    ]);
  });
});

describe("draft deep links", () => {
  it("opens the old draft URL on the thread screen with its draft identity", () => {
    const draft = { projectId: "project-1", environmentId: "env-1", draftId: "draft-1" };
    expect(
      restoreDraftLinkState(
        { routes: [{ name: "Home" }, { name: "Thread", params: draft }] },
        "/new/draft?draftId=draft-1",
      ),
    ).toEqual({
      index: 1,
      routes: [{ name: "Home" }, { name: "Thread", params: { draft } }],
    });
  });

  it.each([
    ["environment", "NewTaskEnvironment"],
    ["branch", "NewTaskBranch"],
    ["repositories", "NewTaskRepositories"],
    ["files", "NewTaskFiles"],
    ["files/src/index.ts", "NewTaskFile"],
    ["attachments/attachment-1", "NewTaskAttachment"],
    ["settings", "NewTaskThreadSettings"],
  ])("restores a draft beneath its %s screen", (path, name) => {
    const params = { environmentId: "env-1", projectId: "project-1" };
    const target = { name, params };
    expect(
      restoreDraftLinkState({ routes: [{ name: "Home" }, target] }, `/new/draft/${path}`),
    ).toEqual({
      index: 2,
      routes: [{ name: "Home" }, { name: "Thread", params: { draft: params } }, target],
    });
  });

  it.each(["/new/draft", "/new/draft/branch"])("drops the checkout a %s link names", (path) => {
    const project = { environmentId: "env-1", projectId: "project-1" };
    const linked = { ...project, branch: "other", worktreePath: "/elsewhere" };
    const name = path === "/new/draft" ? "Thread" : "NewTaskBranch";
    expect(restoreDraftLinkState({ routes: [{ name, params: linked }] }, path)?.routes[0]).toEqual({
      name: "Thread",
      params: { draft: project },
    });
  });

  it("leaves live-thread and project-selection links unchanged", () => {
    const state = { routes: [{ name: "Thread", params: { threadId: "thread-1" } }] };
    expect(restoreDraftLinkState(state, "/threads/env-1/thread-1")).toBe(state);
    expect(restoreDraftLinkState(state, "/new")).toBe(state);
    expect(restoreDraftLinkState(undefined, "/new/draft")).toBeUndefined();
  });
});

describe("nested link routes", () => {
  const settingsLink = {
    routes: [
      { name: "Home" },
      {
        name: "SettingsSheet",
        state: {
          routes: [
            { name: "Settings" },
            { name: "SettingsEnvironmentNew", params: { pairingUrl: "x", autoConnect: "1" } },
          ],
        },
      },
    ],
  };

  it("rewrites a nested route without touching the rest of the state", () => {
    const next = updateLinkedRoute(settingsLink, ["SettingsEnvironmentNew"], (route) => ({
      ...route,
      params: { pairingUrl: "x" },
    }));
    expect(findLinkedRoute(next, ["SettingsEnvironmentNew"])?.params).toEqual({ pairingUrl: "x" });
    expect(next?.routes[0]).toBe(settingsLink.routes[0]);
    expect(updateLinkedRoute(settingsLink, ["ConnectionsNew"], (route) => route)).toBe(
      settingsLink,
    );
  });
});

describe("findStackRoute", () => {
  const stack = (key: string, routes: NavigationState["routes"]) =>
    ({
      key,
      index: routes.length - 1,
      routeNames: routes.map((route) => route.name),
      routes,
      stale: false,
      type: "stack",
    }) as NavigationState;

  it("finds a nested screen with the navigator that holds it", () => {
    const root = stack("root", [
      { key: "home", name: "Home" },
      {
        key: "settings",
        name: "Settings",
        state: stack("settings-stack", [{ key: "new-task", name: "NewTaskProject" }]),
      },
    ]);
    expect(findStackRoute(root, "NewTaskProject")).toEqual({
      navigatorKey: "settings-stack",
      routeKey: "new-task",
      focused: true,
    });
  });
});

describe("rootLinkResetAction", () => {
  const requireFromNative = NodeModule.createRequire(
    NodeModule.createRequire(import.meta.url).resolve("@react-navigation/native/package.json"),
  );
  const { getStateFromPath } = requireFromNative("@react-navigation/core") as {
    readonly getStateFromPath: typeof import("@react-navigation/native").getStateFromPath;
  };
  const { StackRouter } = NodeModule.createRequire(
    requireFromNative.resolve("@react-navigation/core/package.json"),
  )("@react-navigation/routers") as {
    readonly StackRouter: typeof import("@react-navigation/native").StackRouter;
  };

  it("opens a draft page link sent to the running app without rebuilding the root stack", () => {
    const screens = {
      Home: "",
      Settings: "settings",
      Thread: "new/draft",
      NewTaskFiles: "new/draft/files",
    };
    const router = StackRouter({});
    const options = { routeNames: Object.keys(screens), routeParamList: {}, routeGetIdList: {} };
    const open = router.getRehydratedState(
      { index: 1, routes: [{ name: "Home" }, { name: "Settings" }] },
      options,
    );
    const path = "/new/draft/files?projectId=project-1";
    const link = restoreDraftLinkState(
      getStateFromPath(path, { initialRouteName: "Home", screens }),
      path,
    )!;
    const next = router.getStateForAction(open, rootLinkResetAction(link, open)!, options)!;

    expect(next.key).toBe(open.key);
    expect(next.routes[0]?.key).toBe(open.routes[0]?.key);
    expect(next.routes.map((route) => route.name)).toEqual(["Home", "Thread", "NewTaskFiles"]);
    expect(next.index).toBe(2);
  });

  it("returns undefined without an open Home route or when the link does not start at Home", () => {
    expect(rootLinkResetAction({ routes: [{ name: "Home" }] }, undefined)).toBeUndefined();
    const current = {
      key: "root",
      index: 0,
      routeNames: ["Settings"],
      routes: [{ key: "settings-1", name: "Settings" }],
      stale: false,
      type: "stack",
    } as NavigationState;
    expect(rootLinkResetAction({ routes: [{ name: "Home" }] }, current)).toBeUndefined();
    const withHome = {
      ...current,
      routeNames: ["Home"],
      routes: [{ key: "home-1", name: "Home" }],
    } as NavigationState;
    expect(rootLinkResetAction({ routes: [{ name: "Settings" }] }, withHome)).toBeUndefined();
  });
});
