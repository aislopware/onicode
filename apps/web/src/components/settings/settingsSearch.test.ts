import { describe, expect, it } from "vite-plus/test";
import { mFallback, type Msg } from "gt-react";

import {
  filterAvailableSettingsSearchItems,
  getSettingsSearchTargetScope,
  isSettingsSearchScopeAvailable,
  searchSettings,
  settingsNavGroups,
  SETTINGS_NAV_LABELS,
  SETTINGS_SECTION_LABELS,
  type SettingsSearchItem,
} from "./settingsSearch";

const ITEMS: ReadonlyArray<SettingsSearchItem> = [
  {
    id: "word-wrap",
    title: "Word wrap",
    to: "/settings/general",
    searchTerms: ["long lines in code previews"],
  },
  {
    id: "network-access",
    title: "Network access",
    to: "/settings/access",
    searchTerms: ["remote pairing backend"],
  },
  {
    id: "providers",
    title: "Providers",
    to: "/settings/providers",
    searchTerms: ["claude codex agents"],
  },
  {
    id: "provider-updates",
    title: "Update checks",
    to: "/settings/general",
  },
  {
    id: "automatic-updates",
    title: "Automatic updates",
    to: "/settings/general",
  },
];

describe("searchSettings", () => {
  it("matches titles, sections, and remembered setting details", () => {
    expect(searchSettings("word", ITEMS).map((item) => item.id)).toEqual(["word-wrap"]);
    expect(searchSettings("network", ITEMS).map((item) => item.id)).toEqual(["network-access"]);
    expect(searchSettings("sharing", ITEMS).map((item) => item.id)).toEqual(["network-access"]);
    expect(searchSettings("claude", ITEMS).map((item) => item.id)).toEqual(["providers"]);
    expect(searchSettings("long lines", ITEMS).map((item) => item.id)).toEqual(["word-wrap"]);
    const spanish = (message: string | Msg) =>
      message === "Word wrap" ? "Ajuste de línea" : mFallback(message);
    expect(searchSettings("ajuste", ITEMS, spanish).map((item) => item.id)).toEqual(["word-wrap"]);
    const sourceControlItems: ReadonlyArray<SettingsSearchItem> = [
      { id: "commit-style", title: "Commit style", to: "/settings/source-control" },
    ];
    for (const [section, nav] of [
      ["Versionshantering och ärenden", "Versioner och ärenden"],
      ["Page title", "Navigation: localized suffix"],
    ] as const) {
      const translate = (message: string | Msg) =>
        message === SETTINGS_NAV_LABELS["/settings/source-control"]
          ? nav
          : message === SETTINGS_SECTION_LABELS["/settings/source-control"]
            ? section
            : mFallback(message);
      for (const query of [section, nav]) {
        expect(
          searchSettings(query, sourceControlItems, translate).map((item) => item.id),
          query,
        ).toEqual(["commit-style"]);
      }
    }
    for (const query of ["fallback", "fallback agent", "fallback model"]) {
      expect(searchSettings(query)[0]).toMatchObject({
        id: "fallback-model",
        to: "/settings/threads",
        scope: "environment-defaults",
      });
    }
  });

  it("finds Public access only while a server offers it", () => {
    for (const enabled of [false, true]) {
      const ids = filterAvailableSettingsSearchItems({
        hasEnvironment: true,
        hasProviderSettingsEnvironment: true,
        canManageLocalBackend: false,
        isWslSettingsRowVisible: false,
        hasThreadAutoSettlement: false,
        hasPublicAccessEnvironment: enabled,
      }).map((item) => item.id);
      expect(ids.includes("public-access")).toBe(enabled);
    }
  });

  it("always shows the MCP page in nav and search", () => {
    const navPaths = settingsNavGroups(false).flatMap((group) => group.paths);
    const searchPaths = searchSettings(
      "mcp",
      filterAvailableSettingsSearchItems({
        hasEnvironment: true,
        hasProviderSettingsEnvironment: true,
        canManageLocalBackend: false,
        isWslSettingsRowVisible: false,
        hasThreadAutoSettlement: false,
      }),
    ).map((item) => item.to);
    expect(navPaths).toContain("/settings/tools");
    expect(searchPaths).toContain("/settings/tools");
  });

  it("routes hidden sidebar weather search items to their visible prerequisite controls", () => {
    const baseAvailability = {
      hasEnvironment: true,
      hasProviderSettingsEnvironment: true,
      canManageLocalBackend: false,
      isWslSettingsRowVisible: false,
      hasThreadAutoSettlement: false,
    };

    const allVisible = filterAvailableSettingsSearchItems({
      ...baseAvailability,
      showsSidebarScenery: true,
      sidebarSkyWeatherEnabled: true,
    });
    expect(allVisible.find((item) => item.id === "sidebar-sky-weather")?.targetId).toBeUndefined();
    expect(
      allVisible.find((item) => item.id === "sidebar-sky-weather-location")?.targetId,
    ).toBeUndefined();

    const weatherOff = filterAvailableSettingsSearchItems({
      ...baseAvailability,
      showsSidebarScenery: true,
      sidebarSkyWeatherEnabled: false,
    });
    expect(weatherOff.find((item) => item.id === "sidebar-sky-weather")?.targetId).toBeUndefined();
    expect(weatherOff.find((item) => item.id === "sidebar-sky-weather-location")?.targetId).toBe(
      "sidebar-sky-weather",
    );

    const sceneryOff = filterAvailableSettingsSearchItems({
      ...baseAvailability,
      showsSidebarScenery: false,
      sidebarSkyWeatherEnabled: false,
    });
    expect(sceneryOff.find((item) => item.id === "sidebar-sky-weather")?.targetId).toBe(
      "environment-identification",
    );
    expect(sceneryOff.find((item) => item.id === "sidebar-sky-weather-location")?.targetId).toBe(
      "environment-identification",
    );
  });

  it("finds settings by the section heading they sit under", () => {
    const ids = (query: string) => searchSettings(query).map((item) => item.id);
    expect(ids("creation")).toEqual(
      expect.arrayContaining([
        "storage-worktrees-location",
        "worktree-submodules",
        "start-from-origin",
      ]),
    );
    expect(ids("confirmations")).toEqual(
      expect.arrayContaining(["unpin-confirmation", "terminal-close-confirmation"]),
    );
  });

  it("matches query words across fields and ranks the strongest result first", () => {
    expect(searchSettings("pairing remote", ITEMS).map((item) => item.id)).toEqual([
      "network-access",
    ]);
    expect(
      searchSettings("remote pairing")
        .slice(0, 2)
        .map((item) => item.id),
    ).toEqual(["network-access", "connections-environment"]);
  });

  it("hides settings whose controls are unavailable", () => {
    const available = filterAvailableSettingsSearchItems({
      hasEnvironment: false,
      hasProviderSettingsEnvironment: false,
      canManageLocalBackend: false,
      isWslSettingsRowVisible: false,
      hasThreadAutoSettlement: false,
    });

    const gatedIds = new Set<string>([
      "follow-change-request-templates",
      "git-fetch-interval",
      "network-access",
      "provider-health-check-interval",
      "source-control-writer-model",
      "review-guide-model",
      "review-guide-instructions",
      "source-control-writing-style",
      "tailscale-https",
      "wsl-backend",
      "auto-settle-inactive-threads",
      "auto-settle-merged-threads",
      "days-before-auto-settle",
      "linked-environments",
    ]);
    expect(available.map((item) => item.id).filter((id) => gatedIds.has(id))).toEqual([]);
  });

  it("finds keybinding commands by label, command id, and default key", () => {
    expect(searchSettings("toggle sidebar")[0]?.id).toBe("keybinding-sidebar.toggle");
    expect(searchSettings("sidebar.toggle")[0]?.id).toBe("keybinding-sidebar.toggle");
    expect(searchSettings("mod+b")[0]?.id).toBe("keybinding-sidebar.toggle");
    expect(searchSettings("copy link")[0]).toMatchObject({
      id: "keybinding-thread.copyReference",
      to: "/settings/keybindings",
    });
  });

  it("opens Labs search results under All environments", () => {
    const labsItems = filterAvailableSettingsSearchItems({
      hasEnvironment: true,
      hasProviderSettingsEnvironment: true,
      canManageLocalBackend: true,
      isWslSettingsRowVisible: true,
      hasThreadAutoSettlement: true,
      hasPrimaryEnvironment: true,
      hasPublicAccessEnvironment: true,
      hasPeerLinkHost: true,
      hasFastWorktreeCheckoutEnvironment: true,
      hasTextGeneratorsEnvironment: true,
      hasSecretProvidersEnvironment: true,
    }).filter((item) => item.to === "/settings/labs");

    const blockedInAllScope = labsItems
      .filter(
        (item) =>
          !isSettingsSearchScopeAvailable(getSettingsSearchTargetScope(item.id)!.scope, "all"),
      )
      .map((item) => item.id);

    expect(blockedInAllScope).toEqual(["worktree-fast-checkout"]);
  });

  it("opens commit and pull request writing targets from project and checkout scopes", () => {
    for (const id of ["source-control-writing-style", "follow-change-request-templates"]) {
      const scope = getSettingsSearchTargetScope(id)!.scope;
      expect(isSettingsSearchScopeAvailable(scope, "project")).toBe(true);
      expect(isSettingsSearchScopeAvailable(scope, "checkout")).toBe(true);
    }
  });
});
