import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@onicode/contracts";
import {
  DEFAULT_CLIENT_SETTINGS,
  type ClientSettings,
  type LegacyClientSettings,
  type StoredClientSettings,
} from "@onicode/contracts/settings";
import { AsyncResult, Atom } from "effect/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const persistenceMocks = vi.hoisted(() => ({
  getClientSettings: vi.fn<() => Promise<StoredClientSettings | null>>(),
  setClientSettings: vi.fn<(settings: StoredClientSettings) => Promise<void>>(),
}));

const migrationMocks = vi.hoisted(() => ({
  catalogAtom: null as Atom.Writable<{
    readonly entries: ReadonlyMap<EnvironmentId, { readonly environmentId: EnvironmentId }>;
  }> | null,
  connectionAtoms: new Map<
    EnvironmentId,
    Atom.Writable<AsyncResult.AsyncResult<{ readonly phase: string; readonly generation: number }>>
  >(),
  settingsAtoms: new Map<EnvironmentId, Atom.Writable<ServerSettings | null>>(),
  runAtomCommand: null as
    | ((
        registry: unknown,
        command: unknown,
        request: {
          readonly environmentId: EnvironmentId;
          readonly input: { readonly patch?: ServerSettingsPatch };
        },
      ) => Promise<
        { readonly _tag: "Success"; readonly value: ServerSettings } | { readonly _tag: "Failure" }
      >)
    | null,
}));

vi.mock("~/localApi", () => ({
  ensureLocalApi: () => ({ persistence: persistenceMocks }),
}));

vi.mock("~/connection/catalog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/connection/catalog")>();
  const { AsyncResult: EffectAsyncResult, Atom: EffectAtom } = await import("effect/reactivity");
  const catalogAtom = EffectAtom.make<{
    readonly entries: ReadonlyMap<EnvironmentId, { readonly environmentId: EnvironmentId }>;
  }>({ entries: new Map() }).pipe(EffectAtom.keepAlive);
  migrationMocks.catalogAtom = catalogAtom;
  const stateAtom = (environmentId: EnvironmentId) => {
    let atom = migrationMocks.connectionAtoms.get(environmentId);
    if (!atom) {
      atom = EffectAtom.make<
        AsyncResult.AsyncResult<{ readonly phase: string; readonly generation: number }>
      >(EffectAsyncResult.initial()).pipe(EffectAtom.keepAlive);
      migrationMocks.connectionAtoms.set(environmentId, atom);
    }
    return atom;
  };
  return {
    ...actual,
    environmentCatalog: {
      ...actual.environmentCatalog,
      catalogValueAtom: catalogAtom as unknown as typeof actual.environmentCatalog.catalogValueAtom,
      stateAtom: stateAtom as unknown as typeof actual.environmentCatalog.stateAtom,
    },
  };
});

vi.mock("~/state/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/state/server")>();
  const { Atom: EffectAtom } = await import("effect/reactivity");
  const settingsValueAtom = (environmentId: EnvironmentId) => {
    let atom = migrationMocks.settingsAtoms.get(environmentId);
    if (!atom) {
      atom = EffectAtom.make<ServerSettings | null>(null).pipe(EffectAtom.keepAlive);
      migrationMocks.settingsAtoms.set(environmentId, atom);
    }
    return atom;
  };
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      settingsValueAtom:
        settingsValueAtom as unknown as typeof actual.serverEnvironment.settingsValueAtom,
    },
  };
});

vi.mock("@onicode/client-runtime/state/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@onicode/client-runtime/state/runtime")>();
  return {
    ...actual,
    runAtomCommand: (
      registry: unknown,
      command: unknown,
      input: unknown,
      options?: unknown,
      reporter?: unknown,
    ) => {
      if (migrationMocks.runAtomCommand) {
        return migrationMocks.runAtomCommand(
          registry,
          command,
          input as {
            readonly environmentId: EnvironmentId;
            readonly input: { readonly patch?: ServerSettingsPatch };
          },
        );
      }
      return (actual.runAtomCommand as (...args: ReadonlyArray<unknown>) => unknown)(
        registry,
        command,
        input,
        options,
        reporter,
      );
    },
  };
});

import { appAtomRegistry } from "~/rpc/atomRegistry";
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
  startModelPreferencesMigration,
  subscribeClientSettings,
} from "./useSettings";
import { applyServerSettingsPatch } from "@onicode/shared/serverSettings";

function resetMigrationCatalog() {
  migrationMocks.runAtomCommand = null;
  if (migrationMocks.catalogAtom) {
    appAtomRegistry.set(migrationMocks.catalogAtom, { entries: new Map() });
  }
  for (const atom of migrationMocks.connectionAtoms.values()) {
    appAtomRegistry.set(atom, AsyncResult.initial());
  }
  for (const atom of migrationMocks.settingsAtoms.values()) {
    appAtomRegistry.set(atom, null);
  }
}

function setMigrationEnvironments(
  envs: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly phase: "connected" | "disconnected";
    readonly generation: number;
    readonly settings: ServerSettings | null;
  }>,
) {
  for (const env of envs) {
    let connAtom = migrationMocks.connectionAtoms.get(env.environmentId);
    if (!connAtom) {
      connAtom = Atom.make<
        AsyncResult.AsyncResult<{ readonly phase: string; readonly generation: number }>
      >(AsyncResult.initial()).pipe(Atom.keepAlive);
      migrationMocks.connectionAtoms.set(env.environmentId, connAtom);
    }
    appAtomRegistry.set(
      connAtom,
      AsyncResult.success({ phase: env.phase, generation: env.generation }),
    );
    let settingsAtom = migrationMocks.settingsAtoms.get(env.environmentId);
    if (!settingsAtom) {
      settingsAtom = Atom.make<ServerSettings | null>(null).pipe(Atom.keepAlive);
      migrationMocks.settingsAtoms.set(env.environmentId, settingsAtom);
    }
    appAtomRegistry.set(settingsAtom, env.settings);
  }
  appAtomRegistry.set(migrationMocks.catalogAtom!, {
    entries: new Map(envs.map((env) => [env.environmentId, { environmentId: env.environmentId }])),
  });
}

beforeEach(() => {
  persistenceMocks.getClientSettings.mockReset().mockResolvedValue(null);
  persistenceMocks.setClientSettings.mockReset().mockResolvedValue(undefined);
  resetMigrationCatalog();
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

describe("mixed-version unknown keys, explicit legacy clears, and queued persistence", () => {
  it("preserves unknown top-level keys across hydrate, patch, update, and legacy key clears", async () => {
    const provider = ProviderInstanceId.make("codex_work");
    const persisted = {
      ...DEFAULT_CLIENT_SETTINGS,
      timestampFormat: "12-hour" as const,
      favorites: [{ provider, model: "gpt-5.6" }],
      futureClientFeature: { enabled: true, mode: "compact" },
    } as StoredClientSettings;
    persistenceMocks.getClientSettings.mockResolvedValueOnce(persisted);

    await ensureClientSettingsHydrated();
    expect(Object.hasOwn(getClientSettings(), "futureClientFeature")).toBe(false);

    await persistClientSettingsPatch({ wordWrap: false });
    expect(persistenceMocks.setClientSettings).toHaveBeenLastCalledWith({
      ...DEFAULT_CLIENT_SETTINGS,
      timestampFormat: "12-hour",
      wordWrap: false,
      favorites: [{ provider, model: "gpt-5.6" }],
      futureClientFeature: { enabled: true, mode: "compact" },
    });

    await persistClientSettingsUpdate((current) => ({ ...current, fontSmoothing: false }));
    expect(persistenceMocks.setClientSettings).toHaveBeenLastCalledWith({
      ...DEFAULT_CLIENT_SETTINGS,
      timestampFormat: "12-hour",
      wordWrap: false,
      fontSmoothing: false,
      favorites: [{ provider, model: "gpt-5.6" }],
      futureClientFeature: { enabled: true, mode: "compact" },
    });

    await clearLegacyClientSettingsKeys(["favorites"]);
    expect(persistenceMocks.setClientSettings).toHaveBeenLastCalledWith({
      ...DEFAULT_CLIENT_SETTINGS,
      timestampFormat: "12-hour",
      wordWrap: false,
      fontSmoothing: false,
      futureClientFeature: { enabled: true, mode: "compact" },
    });
  });

  it("keeps explicitly cleared empty legacy collections distinct from undefined until cleared", async () => {
    persistenceMocks.getClientSettings.mockResolvedValueOnce({
      ...DEFAULT_CLIENT_SETTINGS,
      favorites: [],
      providerModelPreferences: {},
      githubStarPromptDismissed: false,
    });

    await ensureClientSettingsHydrated();
    expect(getLegacyClientSettings()).toEqual({
      favorites: [],
      providerModelPreferences: {},
      githubStarPromptDismissed: false,
    });

    await persistClientSettingsPatch({ wordWrap: false });
    expect(persistenceMocks.setClientSettings).toHaveBeenLastCalledWith({
      ...DEFAULT_CLIENT_SETTINGS,
      wordWrap: false,
      favorites: [],
      providerModelPreferences: {},
      githubStarPromptDismissed: false,
    });

    await clearLegacyClientSettingsKeys(["favorites", "providerModelPreferences"]);
    expect(getLegacyClientSettings()).toEqual({ githubStarPromptDismissed: false });
    expect(persistenceMocks.setClientSettings).toHaveBeenLastCalledWith({
      ...DEFAULT_CLIENT_SETTINGS,
      wordWrap: false,
      githubStarPromptDismissed: false,
    });
  });

  it("queues clearLegacyClientSettingsKeys through pending hydration without dropping the disk clear", async () => {
    const provider = ProviderInstanceId.make("codex_work");
    let finishRead!: (settings: StoredClientSettings) => void;
    persistenceMocks.getClientSettings.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishRead = resolve;
        }),
    );

    const hydration = ensureClientSettingsHydrated();
    const clearPromise = clearLegacyClientSettingsKeys(["favorites"]);
    expect(persistenceMocks.setClientSettings).not.toHaveBeenCalled();

    finishRead({
      ...DEFAULT_CLIENT_SETTINGS,
      timestampFormat: "12-hour",
      favorites: [{ provider, model: "gpt-5.6" }],
      githubStarPromptDismissed: true,
    });
    await Promise.all([hydration, clearPromise]);

    expect(getLegacyClientSettings()).toEqual({ githubStarPromptDismissed: true });
    expect(persistenceMocks.setClientSettings).toHaveBeenCalledExactlyOnceWith({
      ...DEFAULT_CLIENT_SETTINGS,
      timestampFormat: "12-hour",
      githubStarPromptDismissed: true,
    });
  });

  it("uses structural equality for queued patches with array and object values", async () => {
    let finishRead!: (settings: StoredClientSettings) => void;
    persistenceMocks.getClientSettings.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishRead = resolve;
        }),
    );

    const listener = vi.fn();
    const unsubscribe = subscribeClientSettings(listener);
    try {
      const patchPromise = persistClientSettingsPatch({
        threadDetailsOrder: ["git", "usage"],
        threadDetailsItems: { git: true },
      });
      finishRead({
        ...DEFAULT_CLIENT_SETTINGS,
        threadDetailsOrder: ["git", "usage"],
        threadDetailsItems: { git: true },
      });
      await patchPromise;
      // Hydration emitted once; the queued patch had structurally equal values so it did not emit again.
      expect(listener).toHaveBeenCalledTimes(1);
      expect(getClientSettings().threadDetailsOrder).toEqual(["git", "usage"]);
      expect(getClientSettings().threadDetailsItems).toEqual({ git: true });
    } finally {
      unsubscribe();
    }
  });

  it("clears legacy model preferences cleanly after concurrent migrations across environments", async () => {
    const provider = ProviderInstanceId.make("codex_work");
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    const legacyFavorites = [{ provider, model: "gpt-5.6" }];

    persistenceMocks.getClientSettings.mockResolvedValueOnce({
      ...DEFAULT_CLIENT_SETTINGS,
      favorites: legacyFavorites,
    });
    await ensureClientSettingsHydrated();

    const resolvers = new Map<
      EnvironmentId,
      (result: { readonly _tag: "Success"; readonly value: ServerSettings }) => void
    >();
    migrationMocks.runAtomCommand = (_registry, _command, request) =>
      new Promise((resolve) => {
        resolvers.set(request.environmentId, resolve);
      });

    setMigrationEnvironments([
      { environmentId: envA, phase: "connected", generation: 1, settings: DEFAULT_SERVER_SETTINGS },
      { environmentId: envB, phase: "connected", generation: 1, settings: DEFAULT_SERVER_SETTINGS },
    ]);

    const stop = startModelPreferencesMigration();
    try {
      expect(resolvers.size).toBe(2);

      // Resolve envA before either settings atom updates: envB is still unconfirmed, so legacy stays.
      resolvers.get(envA)!({
        _tag: "Success",
        value: { ...DEFAULT_SERVER_SETTINGS, favorites: legacyFavorites },
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(getLegacyClientSettings().favorites).toEqual(legacyFavorites);

      // Resolve envB before envA's settings atom catches up: both RPCs confirmed, so legacy clears.
      resolvers.get(envB)!({
        _tag: "Success",
        value: { ...DEFAULT_SERVER_SETTINGS, favorites: legacyFavorites },
      });
      await vi.waitFor(() => {
        expect(getLegacyClientSettings()).toEqual({});
        expect(persistenceMocks.setClientSettings).toHaveBeenLastCalledWith(
          DEFAULT_CLIENT_SETTINGS,
        );
      });
    } finally {
      stop();
    }
  });

  it("clears explicit empty legacy model preferences once all catalog environments confirm non-null settings", async () => {
    const envA = EnvironmentId.make("env-a");
    persistenceMocks.getClientSettings.mockResolvedValueOnce({
      ...DEFAULT_CLIENT_SETTINGS,
      favorites: [],
      providerModelPreferences: {},
    });
    await ensureClientSettingsHydrated();
    expect(getLegacyClientSettings()).toEqual({
      favorites: [],
      providerModelPreferences: {},
    });

    // Empty catalog must never clear legacy keys prematurely.
    const stop = startModelPreferencesMigration();
    try {
      expect(getLegacyClientSettings()).toEqual({
        favorites: [],
        providerModelPreferences: {},
      });

      // Once every catalog environment reports non-null server settings, empty legacy keys clear.
      setMigrationEnvironments([
        {
          environmentId: envA,
          phase: "connected",
          generation: 1,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            favorites: [],
            providerModelPreferences: {},
          },
        },
      ]);
      await vi.waitFor(() => {
        expect(getLegacyClientSettings()).toEqual({});
        expect(persistenceMocks.setClientSettings).toHaveBeenLastCalledWith(
          DEFAULT_CLIENT_SETTINGS,
        );
      });
    } finally {
      stop();
    }
  });
});
