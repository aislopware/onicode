import {
  newestAgentSidebarRowLayout,
  sidebarRowLayoutEditedAt,
} from "@onicode/client-runtime/thread-row-layout";
import { BUILT_IN_THEME_ID } from "@onicode/shared/themePalettes";

import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  environmentServerConfigsAtom,
  profileGatewayEnvironmentIdAtom,
  themeServerSettingsAtom,
} from "../state/server";
import {
  getThemeDefinition,
  singleAppearanceOf,
  subscribeToCustomThemes,
  type ThemePreferenceMode,
} from "../themePalette";
import { getClientSettings, persistClientSettingsUpdate } from "./useSettings";
import { getThemeSnapshot, setAppearanceMode, setTheme } from "./useTheme";

const APPLIED_DEFAULT_THEME_STORAGE_PREFIX = "onicode:default-theme-applied:v2:";
const APPLIED_DEFAULT_APPEARANCE_STORAGE_PREFIX = "onicode:default-appearance-applied:v1:";

/** Include set time so reasserting the same theme still applies. */
export function defaultThemeGeneration(theme: string, setAt: string): string {
  return setAt.length > 0 ? `${theme}@${setAt}` : theme;
}

export function defaultThemeToApply(input: {
  readonly environmentId: string | null;
  readonly defaultTheme: string;
  readonly defaultThemeSetAt: string;
  readonly appliedGeneration: string | null;
  readonly resolves: boolean;
}): string | null {
  if (input.environmentId === null || input.defaultTheme.length === 0) return null;
  const generation = defaultThemeGeneration(input.defaultTheme, input.defaultThemeSetAt);
  if (input.appliedGeneration === generation) return null;
  // The setting and the palette it names arrive independently, so an id that
  // does not resolve yet is not a failure -- adoption re-checks when the
  // published set changes.
  if (!input.resolves) return null;
  return generation;
}

/**
 * The preference to store for the environment's theme, or null while its palette has not
 * arrived. The built-in id has no palette: the standard look is stored as its mode.
 */
export function defaultThemeSelection(
  defaultTheme: string,
  appearanceMode: ThemePreferenceMode,
): string | null {
  if (defaultTheme === BUILT_IN_THEME_ID) return appearanceMode;
  return getThemeDefinition(defaultTheme) === null ? null : defaultTheme;
}

/** A single-appearance theme sets its own mode unless a mode was set with it or after it. */
function themeSetsOwnMode(input: {
  readonly defaultThemeSetAt: string;
  readonly defaultAppearance: string;
  readonly defaultAppearanceSetAt: string;
}): boolean {
  // ISO timestamps from one server compare correctly as strings.
  return input.defaultAppearance === "" || input.defaultAppearanceSetAt < input.defaultThemeSetAt;
}

function readAppliedGeneration(storageKey: string): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(storageKey);
  } catch {
    return null;
  }
}

function writeAppliedGeneration(storageKey: string, generation: string): boolean {
  try {
    window.localStorage.setItem(storageKey, generation);
    return true;
  } catch {
    return false;
  }
}

function resolveDefaultThemeScopeKey(environmentId: string): string {
  const config = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId as never);
  const profileId = config?.profileId ?? null;
  return profileId !== null ? `profile:${profileId}` : environmentId;
}

function adoptDefaultTheme(): void {
  if (typeof window === "undefined") return;
  const environmentId = appAtomRegistry.get(profileGatewayEnvironmentIdAtom);
  if (environmentId === null) return;
  const settings = appAtomRegistry.get(themeServerSettingsAtom);
  const { defaultTheme, defaultThemeSetAt } = settings;
  const selection = defaultThemeSelection(defaultTheme, getThemeSnapshot().appearanceMode);
  const scopeKey = resolveDefaultThemeScopeKey(environmentId);
  const storageKey = `${APPLIED_DEFAULT_THEME_STORAGE_PREFIX}${scopeKey}`;
  const legacyEnvKey = `${APPLIED_DEFAULT_THEME_STORAGE_PREFIX}${environmentId}`;
  const appliedGeneration =
    readAppliedGeneration(storageKey) ??
    (scopeKey !== environmentId ? readAppliedGeneration(legacyEnvKey) : null);
  const generation = defaultThemeToApply({
    environmentId,
    defaultTheme,
    defaultThemeSetAt,
    appliedGeneration,
    resolves: selection !== null,
  });
  if (generation === null || selection === null) return;

  // A single-appearance theme needs both preference and appearance writes to take effect.
  if (!setTheme(selection)) return;
  const definition = getThemeDefinition(selection);
  const half = definition === null ? null : singleAppearanceOf(definition);
  // Only record adoption after both writes succeed, so an appearance failure remains retryable.
  if (half !== null && themeSetsOwnMode(settings) && !setAppearanceMode(half)) return;
  writeAppliedGeneration(storageKey, generation);
}

/** Like the theme, the environment's mode applies once per set, then local choices win. */
function adoptDefaultAppearance(): boolean {
  if (typeof window === "undefined") return true;
  const environmentId = appAtomRegistry.get(profileGatewayEnvironmentIdAtom);
  if (environmentId === null) return true;
  const { defaultAppearance, defaultAppearanceSetAt } =
    appAtomRegistry.get(themeServerSettingsAtom);
  const scopeKey = resolveDefaultThemeScopeKey(environmentId);
  const storageKey = `${APPLIED_DEFAULT_APPEARANCE_STORAGE_PREFIX}${scopeKey}`;
  const legacyEnvKey = `${APPLIED_DEFAULT_APPEARANCE_STORAGE_PREFIX}${environmentId}`;
  const appliedGeneration =
    readAppliedGeneration(storageKey) ??
    (scopeKey !== environmentId ? readAppliedGeneration(legacyEnvKey) : null);
  const generation = defaultThemeToApply({
    environmentId,
    defaultTheme: defaultAppearance,
    defaultThemeSetAt: defaultAppearanceSetAt,
    appliedGeneration,
    resolves: true,
  });
  if (generation === null || defaultAppearance === "") return true;
  return setAppearanceMode(defaultAppearance) && writeAppliedGeneration(storageKey, generation);
}

// The newest set queued, so repeated config pushes do not queue it again while it saves.
let pendingSidebarRowLayoutSetAt = "";

/**
 * Like the theme, an agent's sidebar row layout applies once per set, then local edits win. Read
 * from every connected server, so hosted web, which has no local environment, adopts it too.
 */
function adoptAgentSidebarRowLayout(): void {
  const newest = newestAgentSidebarRowLayout(
    appAtomRegistry.get(environmentServerConfigsAtom).values(),
    getClientSettings().sidebarRowLayoutSetAt,
  );
  if (newest === null || newest.setAt <= pendingSidebarRowLayoutSetAt) return;
  pendingSidebarRowLayoutSetAt = newest.setAt;
  // Compared again once queued, so a local edit saved meanwhile still wins.
  void persistClientSettingsUpdate((settings) =>
    settings.sidebarRowLayoutSetAt >= newest.setAt
      ? settings
      : { ...settings, sidebarRowLayout: newest.layout, sidebarRowLayoutSetAt: newest.setAt },
  ).catch(() => {
    // Retried on the next config change or launch.
    if (pendingSidebarRowLayoutSetAt === newest.setAt) pendingSidebarRowLayoutSetAt = "";
  });
}

/** The time to store with a layout edited or reset in this client's Settings. */
export function localSidebarRowLayoutSetAt(): string {
  return sidebarRowLayoutEditedAt(
    getClientSettings().sidebarRowLayoutSetAt,
    new Date().toISOString(),
  );
}

function adoptDefaults(): void {
  // Mode first, so a newer single-appearance theme can still set its own mode
  // and the stock theme keeps the adopted mode rather than the one before it.
  if (!adoptDefaultAppearance()) return;
  adoptDefaultTheme();
}

/**
 * Applies the theme environment's default theme once per generation. Start it after the
 * environment theme sync so a first-run client adopting the environment's own theme finds it
 * already in the library; it re-checks when published or custom palettes change, so a theme
 * that resolves late still applies.
 */
export function startDefaultThemeAdoption(): () => void {
  const unsubscribes = [
    appAtomRegistry.subscribe(profileGatewayEnvironmentIdAtom, adoptDefaults),
    appAtomRegistry.subscribe(themeServerSettingsAtom, adoptDefaults),
    subscribeToCustomThemes(adoptDefaults),
    appAtomRegistry.subscribe(environmentServerConfigsAtom, adoptAgentSidebarRowLayout),
  ];
  adoptDefaults();
  adoptAgentSidebarRowLayout();
  return () => {
    for (const unsubscribe of unsubscribes) unsubscribe();
  };
}
