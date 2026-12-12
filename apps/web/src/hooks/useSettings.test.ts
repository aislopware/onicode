import { DEFAULT_SERVER_SETTINGS, ProjectId, ProviderInstanceId } from "@onicode/contracts";
import {
  DEFAULT_CLIENT_SETTINGS,
  type ClientSettings,
  type LegacyClientSettings,
  type StoredClientSettings,
} from "@onicode/contracts/settings";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const persistenceMocks = vi.hoisted(() => ({
  getClientSettings: vi.fn<() => Promise<StoredClientSettings | null>>(),
  setClientSettings: vi.fn<(settings: StoredClientSettings) => Promise<void>>(),
}));

vi.mock("~/localApi", () => ({
  ensureLocalApi: () => ({ persistence: persistenceMocks }),
}));

import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
  __setLegacyClientSettingsForTests,
  clearLegacyClientSettingsKeys,
  ensureClientSettingsHydrated,
  getClientSettings,
  getLegacyClientSettings,
  mergeEnvironmentSettings,
  persistClientSettingsPatch,
  persistClientSettingsUpdate,
  prepareModelPreferencesPatch,
  splitPatch,
} from "./useSettings";
import { applyServerSettingsPatch } from "@onicode/shared/serverSettings";

beforeEach(() => {
  persistenceMocks.getClientSettings.mockReset().mockResolvedValue(null);
  persistenceMocks.setClientSettings.mockReset().mockResolvedValue(undefined);
  __resetClientSettingsPersistenceForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("client settings hydration", () => {
  const savedLegacyFavorites = [
    { provider: ProviderInstanceId.make("codex_work"), model: "gpt-5.6" },
  ];
  const savedClientSettings: ClientSettings = {
    ...DEFAULT_CLIENT_SETTINGS,
    timestampFormat: "12-hour",
  };
  const savedSettings: StoredClientSettings = {
    ...savedClientSettings,
    favorites: savedLegacyFavorites,
  };
  const onboardingCompletedAt = "2026-09-05T12:00:00.000Z";
  const complete = (current: ClientSettings) => ({ ...current, onboardingCompletedAt });

  it("waits for saved model preferences before applying the first server edit", async () => {
    const provider = ProviderInstanceId.make("codex_work");
    let finishRead!: (settings: StoredClientSettings) => void;
    persistenceMocks.getClientSettings.mockReturnValueOnce(
      new Promise((resolve) => {
        finishRead = resolve;
      }),
    );
    const patch = prepareModelPreferencesPatch(DEFAULT_SERVER_SETTINGS, {
      setModelFavorites: [{ provider, model: "new", favorite: true }],
      setModelsHidden: [{ provider, model: "new", hidden: true }],
    });
    expect(getClientSettings()).toBe(DEFAULT_CLIENT_SETTINGS);
    finishRead({
      ...savedSettings,
      providerModelPreferences: {
        [provider]: { hiddenModels: ["saved-hidden"], modelOrder: ["saved-order"] },
      },
    });
    const edited = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, await patch);
    expect(edited.favorites).toEqual([...savedLegacyFavorites, { provider, model: "new" }]);
    expect(edited.providerModelPreferences?.[provider]).toEqual({
      hiddenModels: ["saved-hidden", "new"],
      modelOrder: ["saved-order"],
    });
    expect(Object.hasOwn(getClientSettings(), "favorites")).toBe(false);
    expect(getLegacyClientSettings().favorites).toEqual(savedLegacyFavorites);
  });

  // regression: #16816 a failed read could overwrite synced model favorites with defaults

  it("rejects completion after a failed read and preserves saved preferences on retry", async () => {
    const failure = new Error("storage unavailable");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    persistenceMocks.getClientSettings
      .mockRejectedValueOnce(failure)
      .mockResolvedValue(savedSettings);

    await expect(persistClientSettingsUpdate(complete)).rejects.toBe(failure);
    expect(persistenceMocks.setClientSettings).not.toHaveBeenCalled();
    expect(getClientSettings()).toBe(DEFAULT_CLIENT_SETTINGS);

    const completedClientSettings = { ...savedClientSettings, onboardingCompletedAt };
    await expect(persistClientSettingsUpdate(complete)).resolves.toEqual(completedClientSettings);
    expect(persistenceMocks.setClientSettings).toHaveBeenCalledExactlyOnceWith({
      ...savedSettings,
      onboardingCompletedAt,
    });
    expect(persistenceMocks.getClientSettings).toHaveBeenCalledTimes(2);
  });

  it("holds patches until a pending read supplies the saved preferences", async () => {
    let finishRead!: (settings: StoredClientSettings) => void;
    persistenceMocks.getClientSettings.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishRead = resolve;
        }),
    );
    const persisted = new Promise<StoredClientSettings>((resolve) => {
      persistenceMocks.setClientSettings.mockImplementationOnce(async (settings) => {
        resolve(settings);
      });
    });

    const hydration = ensureClientSettingsHydrated();
    persistClientSettingsPatch({ wordWrap: false });
    expect(getClientSettings()).toBe(DEFAULT_CLIENT_SETTINGS);
    expect(persistenceMocks.setClientSettings).not.toHaveBeenCalled();

    finishRead(savedSettings);
    await hydration;
    await expect(persisted).resolves.toEqual({ ...savedSettings, wordWrap: false });
    expect(persistenceMocks.getClientSettings).toHaveBeenCalledOnce();
  });

  it("passes unmigrated legacy keys through saves and drops them once cleared", async () => {
    const provider = ProviderInstanceId.make("codex_work");
    const legacy: LegacyClientSettings = {
      favorites: savedLegacyFavorites,
      providerModelPreferences: { [provider]: { hiddenModels: ["old"], modelOrder: [] } },
      githubStarPromptDismissed: true,
    };
    persistenceMocks.getClientSettings.mockResolvedValueOnce({
      ...savedClientSettings,
      ...legacy,
    });

    await ensureClientSettingsHydrated();
    expect(getLegacyClientSettings()).toEqual(legacy);

    await persistClientSettingsPatch({ wordWrap: false });
    expect(persistenceMocks.setClientSettings).toHaveBeenLastCalledWith({
      ...savedClientSettings,
      wordWrap: false,
      ...legacy,
    });

    await clearLegacyClientSettingsKeys([
      "favorites",
      "providerModelPreferences",
      "githubStarPromptDismissed",
    ]);
    expect(getLegacyClientSettings()).toEqual({});
    expect(persistenceMocks.setClientSettings).toHaveBeenLastCalledWith({
      ...savedClientSettings,
      wordWrap: false,
    });
  });
});

describe("persistClientSettingsPatch", () => {
  it("waits for settings writes in request order", async () => {
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    let finishFirst!: () => void;
    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });
    persistenceMocks.setClientSettings.mockImplementationOnce(() => {
      markFirstStarted();
      return new Promise<void>((resolve) => {
        finishFirst = resolve;
      });
    });

    const firstSettings = { ...DEFAULT_CLIENT_SETTINGS, snapShotFlash: false };
    const secondSettings = { ...firstSettings, snapShotPlaySound: false };
    const first = persistClientSettingsPatch({ snapShotFlash: false });
    await firstStarted;
    const second = persistClientSettingsPatch({ snapShotPlaySound: false });

    expect(persistenceMocks.setClientSettings).toHaveBeenCalledTimes(1);
    expect(getClientSettings()).toEqual(secondSettings);
    finishFirst();
    await Promise.all([first, second]);

    expect(persistenceMocks.setClientSettings).toHaveBeenNthCalledWith(1, firstSettings);
    expect(persistenceMocks.setClientSettings).toHaveBeenNthCalledWith(2, secondSettings);
  });

  // regression: #35010 a save in one tab reverted settings another tab saved after it loaded
  it("keeps a setting another tab saved after this tab loaded", async () => {
    vi.stubGlobal("window", new EventTarget());
    try {
      await ensureClientSettingsHydrated();
      const otherTabSettings = { ...DEFAULT_CLIENT_SETTINGS, timestampFormat: "12-hour" as const };
      persistenceMocks.getClientSettings.mockResolvedValue(otherTabSettings);
      window.dispatchEvent(
        Object.assign(new Event("storage"), { key: "onicode:client-settings:v1" }),
      );

      await persistClientSettingsPatch({ wordWrap: false });

      expect(persistenceMocks.setClientSettings).toHaveBeenLastCalledWith({
        ...otherTabSettings,
        wordWrap: false,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

it("sends patch-only server keys to the server, not to this device's settings", () => {
  const { serverPatch, clientPatch } = splitPatch({
    projectSettingsOverrideKeys: { [ProjectId.make("project")]: { unset: ["defaultAutoPull"] } },
    diffIgnoreWhitespace: true,
  });
  expect(Object.keys(serverPatch)).toEqual(["projectSettingsOverrideKeys"]);
  expect(clientPatch).toEqual({ diffIgnoreWhitespace: true });
});

describe("mergeEnvironmentSettings", () => {
  it("keeps server settlement settings when legacy client data contains retired keys", () => {
    const serverSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      sidebarAutoSettleAfterDays: 14,
      sidebarAutoSettleOnMerge: false,
    };
    const legacyClientSettings = {
      ...DEFAULT_CLIENT_SETTINGS,
      sidebarAutoSettleAfterDays: 1,
      sidebarAutoSettleOnMerge: true,
    };

    const settings = mergeEnvironmentSettings(serverSettings, legacyClientSettings);

    expect(settings.sidebarAutoSettleAfterDays).toBe(14);
    expect(settings.sidebarAutoSettleOnMerge).toBe(false);
  });
});

describe("onboarding completion persistence", () => {
  it("keeps onboarding incomplete after a failed save and preserves preferences on retry", async () => {
    const failure = new Error("disk full");
    const persist = vi
      .fn<(settings: StoredClientSettings) => Promise<void>>()
      .mockRejectedValueOnce(failure)
      .mockResolvedValue(undefined);
    const existingSettings: ClientSettings = {
      ...DEFAULT_CLIENT_SETTINGS,
      timestampFormat: "12-hour",
    };
    const legacyFavorites = [
      {
        provider: ProviderInstanceId.make("codex_work"),
        model: "gpt-5.6",
      },
    ];
    __setClientSettingsForTests(existingSettings);
    __setLegacyClientSettingsForTests({ favorites: legacyFavorites });
    const onboardingCompletedAt = "2026-09-01T12:00:00.000Z";
    const complete = (current: ClientSettings) => ({
      ...current,
      onboardingCompletedAt,
    });

    await expect(persistClientSettingsUpdate(complete, persist)).rejects.toBe(failure);
    expect(getClientSettings()).toBe(existingSettings);
    expect(getClientSettings().onboardingCompletedAt).toBeNull();

    const completedSettings = { ...existingSettings, onboardingCompletedAt };
    await expect(persistClientSettingsUpdate(complete, persist)).resolves.toEqual(
      completedSettings,
    );
    expect(getClientSettings()).toEqual(completedSettings);
    expect(persist).toHaveBeenLastCalledWith({
      ...completedSettings,
      favorites: legacyFavorites,
    });
  });
});

it("uses the environment's model preferences after migration, including empty lists", () => {
  const provider = ProviderInstanceId.make("codex_work");
  const legacy: LegacyClientSettings = {
    favorites: [{ provider, model: "old" }],
    providerModelPreferences: { [provider]: { hiddenModels: ["old"], modelOrder: [] } },
  };
  expect(
    mergeEnvironmentSettings(DEFAULT_SERVER_SETTINGS, DEFAULT_CLIENT_SETTINGS, legacy).favorites,
  ).toEqual(legacy.favorites);
  const merged = mergeEnvironmentSettings(
    { ...DEFAULT_SERVER_SETTINGS, favorites: [], providerModelPreferences: {} },
    DEFAULT_CLIENT_SETTINGS,
    legacy,
  );
  expect(merged.favorites).toEqual([]);
  expect(merged.providerModelPreferences).toEqual({});
});
