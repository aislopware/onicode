import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@onicode/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

const server = vi.hoisted(() => ({
  settings: null as unknown as import("effect/reactivity").Atom.Writable<ServerSettings>,
}));
vi.mock(import("../state/server"), async () => {
  const { Atom } = await import("effect/reactivity");
  const { DEFAULT_SERVER_SETTINGS } = await import("@onicode/contracts");
  server.settings = Atom.make<ServerSettings>(DEFAULT_SERVER_SETTINGS);
  const nightfall = {
    id: "nightfall",
    name: "Nightfall",
    appearance: "dark",
    canvas: "#1a1b26",
    accent: "#7aa2f7",
  } as const;
  return {
    themeServerSettingsAtom: server.settings,
    themeServerEnvironmentThemesAtom: Atom.make([nightfall]),
  } as never;
});
vi.mock(import("../state/primaryEnvironment"), async () => {
  const { Atom } = await import("effect/reactivity");
  return { localEnvironmentIdAtom: Atom.make("env-1") } as never;
});

import { BUILT_IN_THEME_ID } from "@onicode/shared/themePalettes";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { THEME_APPEARANCE_MODE_STORAGE_KEY } from "../themePalette";
import {
  defaultThemeGeneration,
  defaultThemeSelection,
  defaultThemeToApply,
  startDefaultThemeAdoption,
} from "./useDefaultTheme";
import { getThemeSnapshot, refreshTheme } from "./useTheme";

const BASE = {
  environmentId: "env-1",
  defaultTheme: "nightfall",
  defaultThemeSetAt: "2026-08-28T00:00:00.000Z",
  appliedGeneration: null,
  resolves: true,
} as const;

describe("default theme adoption", () => {
  it("does not replay a generation it already applied", () => {
    const generation = defaultThemeGeneration(BASE.defaultTheme, BASE.defaultThemeSetAt);
    expect(defaultThemeToApply({ ...BASE, appliedGeneration: generation })).toBe(null);
  });

  it("returns to the standard look for the built-in id and ignores a removed preset", () => {
    expect(defaultThemeSelection("onicode", "dark")).toBe("dark");
    expect(defaultThemeSelection("onicode", "system")).toBe("system");
    expect(defaultThemeSelection("sakura", "dark")).toBe(null);
  });
});

describe("adopting both defaults together", () => {
  const stubWindowStorage = (
    setItem?: (store: Map<string, string>, key: string, value: string) => void,
  ) => {
    const store = new Map<string, string>([[THEME_APPEARANCE_MODE_STORAGE_KEY, "light"]]);
    vi.stubGlobal("window", {
      addEventListener: () => {},
      removeEventListener: () => {},
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) =>
          setItem ? setItem(store, key, value) : store.set(key, value),
        removeItem: (key: string) => store.delete(key),
      },
    });
    refreshTheme();
  };

  const adopt = (
    defaults: Pick<
      ServerSettings,
      "defaultTheme" | "defaultThemeSetAt" | "defaultAppearance" | "defaultAppearanceSetAt"
    >,
  ) => {
    stubWindowStorage();
    appAtomRegistry.set(server.settings, { ...DEFAULT_SERVER_SETTINGS, ...defaults });
    const stop = startDefaultThemeAdoption();
    try {
      const { theme, appearanceMode } = getThemeSnapshot();
      return { theme, appearanceMode };
    } finally {
      stop();
      vi.unstubAllGlobals();
    }
  };

  it.each([
    {
      name: "a newer single-appearance theme keeps its mode",
      defaultTheme: "nightfall",
      defaultAppearance: "light" as const,
      defaultAppearanceSetAt: "2026-11-13T09:00:00.000Z",
      expected: { theme: "nightfall", appearanceMode: "dark" },
    },
    {
      name: "the stock theme takes the mode set with it",
      defaultTheme: BUILT_IN_THEME_ID,
      defaultAppearance: "dark" as const,
      defaultAppearanceSetAt: "2026-11-13T10:00:00.000Z",
      expected: { theme: "dark", appearanceMode: "dark" },
    },
  ])("$name", ({ expected, name: _name, ...defaults }) => {
    expect(adopt({ ...defaults, defaultThemeSetAt: "2026-11-13T10:00:00.000Z" })).toEqual(expected);
  });
});
