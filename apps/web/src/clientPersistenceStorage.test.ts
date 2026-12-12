import { afterEach, describe, expect, it, vi } from "vite-plus/test";

function createLocalStorageStub(): Storage {
  const store = new Map<string, string>();
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
    removeItem: (key) => {
      store.delete(key);
    },
    clear: () => {
      store.clear();
    },
    key: (index) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  };
}

function getTestWindow(): Window & typeof globalThis {
  const localStorage = createLocalStorageStub();
  const testWindow = {
    localStorage,
  } as Window & typeof globalThis;
  vi.stubGlobal("window", testWindow);
  vi.stubGlobal("localStorage", localStorage);
  return testWindow;
}

afterEach(() => {
  vi.resetModules();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("clientPersistenceStorage", () => {
  it.each(['{"wordWrap":"invalid"}'])(
    "does not treat invalid saved settings as absent: %s",
    async (value) => {
      const testWindow = getTestWindow();
      testWindow.localStorage.setItem("onicode:client-settings:v1", value);
      const { readBrowserClientSettings } = await import("./clientPersistenceStorage");

      expect(() => readBrowserClientSettings()).toThrow(
        expect.objectContaining({
          _tag: "LocalStorageOperationError",
          operation: "decode",
          storageKey: "onicode:client-settings:v1",
        }),
      );
      expect(testWindow.localStorage.getItem("onicode:client-settings:v1")).toBe(value);
    },
  );

  it("preserves unmigrated legacy keys across browser storage reads and writes", async () => {
    const testWindow = getTestWindow();
    testWindow.localStorage.setItem(
      "onicode:client-settings:v1",
      JSON.stringify({
        wordWrap: false,
        favorites: [{ provider: "codex_work", model: "gpt-5.6" }],
        providerModelPreferences: { codex_work: { hiddenModels: ["old"], modelOrder: [] } },
        githubStarPromptDismissed: true,
      }),
    );
    const { readBrowserClientSettings, writeBrowserClientSettings } =
      await import("./clientPersistenceStorage");

    const loaded = readBrowserClientSettings();
    expect(loaded).not.toBeNull();
    expect(loaded?.favorites).toEqual([{ provider: "codex_work", model: "gpt-5.6" }]);
    expect(loaded?.providerModelPreferences).toEqual({
      codex_work: { hiddenModels: ["old"], modelOrder: [] },
    });
    expect(loaded?.githubStarPromptDismissed).toBe(true);

    writeBrowserClientSettings({ ...loaded!, wordWrap: true });
    const reloaded = readBrowserClientSettings();
    expect(reloaded?.wordWrap).toBe(true);
    expect(reloaded?.favorites).toEqual([{ provider: "codex_work", model: "gpt-5.6" }]);
    expect(reloaded?.githubStarPromptDismissed).toBe(true);
  });
});
