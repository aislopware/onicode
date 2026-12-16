import {
  type ClientPrefBaseline,
  type ClientPrefMigrationRecord,
  type SyncedAppearancePreference,
  canonicalizePrefValue,
  canonicalizeSyncedAppearance,
  clientPrefValuesEqual,
  mergeClientPrefSnapshots,
  reconcileClientPrefs,
  resolveSyncedAppearanceHalves,
} from "@onicode/client-runtime/state/profileClientPrefs";
import { runAtomCommand } from "@onicode/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  CLIENT_SETTINGS_PREF_REGISTRY,
  clientPrefScopeForKey,
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentThemeId,
  type ClientSettings,
  type ClientSettingsPatch,
  type EnvironmentId,
  type EnvironmentThemeFile,
  type ProfileId,
  type ProfileSyncReadClientPrefsResult,
  type ProfileSyncWriteClientPrefItem,
} from "@onicode/contracts";
import { themeCssLoadsRemoteFiles } from "@onicode/shared/themeCss";
import {
  BUILT_IN_THEME_ID,
  UNPUBLISHABLE_THEME_IDS,
  type ThemeDefinition,
} from "@onicode/shared/themePalettes";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";

import { TYPOGRAPHY_ADVANCED_STORAGE_KEY } from "../appearanceFonts";
import { useComposerDraftStore } from "../composerDraftStore";
import { environmentCatalog } from "../connection/catalog";
import { useDiffPanelStore, type DiffPanelDefaultScope } from "../diffPanelStore";
import { randomUUID } from "../lib/utils";
import {
  applySyncedClientSettingsPatch,
  ensureClientSettingsHydrated,
  getClientSettings,
  isClientSettingsHydrated,
  subscribeClientSettingsHydration,
  subscribeLocalClientSettingsPatches,
} from "../hooks/useSettings";
import {
  getThemeSnapshot,
  readThemeHalvesRaw,
  readThemePreferenceRaw,
  setAppearanceMode,
  setTheme,
  setThemeHalvesRaw,
  subscribeThemeChanges,
} from "../hooks/useTheme";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { getCustomThemes, subscribeToCustomThemes } from "../themePalette";
import { useUiStateStore } from "../uiStateStore";
import { environmentPresentations } from "./presentation";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { profileSyncEnvironment } from "./profileSync";
import { environmentServerConfigsAtom, serverEnvironment } from "./server";
import { environmentSession, sessionHasScope } from "./session";

const CLIENT_INSTALL_ID_STORAGE_KEY = "onicode:client-install-id";
const BASELINE_STORAGE_KEY = "onicode:client-prefs-baseline";
const MIGRATION_STORAGE_KEY = "onicode:client-prefs-migration";
const THEME_MIGRATION_PROFILE_KEY = "onicode:themes-migrated-profiles";
const LOCAL_STORAGE_CHANGE_EVENT = "onicode:local_storage_change";
const WRITE_DEBOUNCE_MS = 350;
const SAFETY_PULL_POLL_MS = 5 * 60_000;

const isEnvironmentThemeId = Schema.is(EnvironmentThemeId);

const CLIENT_SETTINGS_SYNCED_KEYS: ReadonlyArray<keyof ClientSettings> = (
  Object.keys(CLIENT_SETTINGS_PREF_REGISTRY) as Array<keyof ClientSettings>
).filter((key) => CLIENT_SETTINGS_PREF_REGISTRY[key] !== "local");

const CLIENT_SETTINGS_SYNCED_KEY_SET = new Set<string>(CLIENT_SETTINGS_SYNCED_KEYS);

interface LocalStoragePrefBinding {
  readonly prefKey: string;
  readonly storageKey: string;
  readonly defaultValue: unknown;
}

const LOCAL_STORAGE_PREF_BINDINGS: ReadonlyArray<LocalStoragePrefBinding> = [
  {
    prefKey: "typographyAdvanced",
    storageKey: TYPOGRAPHY_ADVANCED_STORAGE_KEY,
    defaultValue: false,
  },
  {
    prefKey: "hiddenNavigationEntries",
    storageKey: "onicode:hidden-navigation-entries",
    defaultValue: [],
  },
  {
    prefKey: "preferredEditor",
    storageKey: "onicode:last-editor",
    defaultValue: null,
  },
  {
    prefKey: "pullRequestSavedViews",
    storageKey: "onicode.pullRequests.savedViews",
    defaultValue: [],
  },
  {
    prefKey: "pullRequestListPreferences",
    storageKey: "onicode.pullRequests.preferences",
    defaultValue: null,
  },
  {
    prefKey: "pullRequestCommentFilter",
    storageKey: "onicode:pull-request-comment-filter:v1",
    defaultValue: null,
  },
  {
    prefKey: "pullRequestFileTreeOpen",
    storageKey: "onicode.pullRequestFileTreeOpen",
    defaultValue: true,
  },
  {
    prefKey: "issueSavedViews",
    storageKey: "onicode.issues.savedViews",
    defaultValue: [],
  },
  {
    prefKey: "issueListPreferences",
    storageKey: "onicode.issues.preferences",
    defaultValue: null,
  },
  {
    prefKey: "usagePagePreferences",
    storageKey: "onicode:usage-page-preferences:v1",
    defaultValue: null,
  },
  {
    prefKey: "diffHideTestFiles",
    storageKey: "onicode.diffHideTestFiles",
    defaultValue: false,
  },
  {
    prefKey: "diffFileTreeOpen",
    storageKey: "onicode.diffFileTreeOpen",
    defaultValue: true,
  },
  {
    prefKey: "fileExplorerOpen",
    storageKey: "onicode.fileExplorerOpen",
    defaultValue: true,
  },
  {
    prefKey: "renderMarkdown",
    storageKey: "onicode.renderMarkdown",
    defaultValue: true,
  },
  {
    prefKey: "renderBrowserFile",
    storageKey: "onicode.renderBrowserFile",
    defaultValue: true,
  },
  {
    prefKey: "renderTable",
    storageKey: "onicode.renderTable",
    defaultValue: true,
  },
  {
    prefKey: "renderMermaid",
    storageKey: "onicode.renderMermaid",
    defaultValue: true,
  },
  {
    prefKey: "resizeImageAttachments",
    storageKey: "onicode.resizeImageAttachments",
    defaultValue: true,
  },
];

const LOCAL_STORAGE_KEY_TO_PREF_KEY = new Map<string, string>(
  LOCAL_STORAGE_PREF_BINDINGS.map((binding) => [binding.storageKey, binding.prefKey]),
);

const PREF_KEY_TO_LOCAL_STORAGE_BINDING = new Map<string, LocalStoragePrefBinding>(
  LOCAL_STORAGE_PREF_BINDINGS.map((binding) => [binding.prefKey, binding]),
);

const DEFAULT_APPEARANCE_PREF: SyncedAppearancePreference = {
  mode: "system",
  theme: BUILT_IN_THEME_ID,
  halves: {},
};

/** Keys currently overridden in `client-device` for this desktop client. */
export const clientDeviceOverridesAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
  Atom.keepAlive,
  Atom.withLabel("web-profile-sync:client-device-overrides"),
);

/** Active 24h non-destructive first-join migration banner record (or null when dismissed/expired). */
export const clientPrefMigrationBannerAtom = Atom.make<ClientPrefMigrationRecord | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("web-profile-sync:client-pref-migration-banner"),
);

function getOrCreateClientInstallId(): string {
  if (typeof window === "undefined") return "web-ssr";
  try {
    const existing = window.localStorage.getItem(CLIENT_INSTALL_ID_STORAGE_KEY);
    if (existing && /^[a-zA-Z0-9._-]{1,64}$/.test(existing)) {
      return existing;
    }
    const generated = `web-${randomUUID()}`.slice(0, 64);
    window.localStorage.setItem(CLIENT_INSTALL_ID_STORAGE_KEY, generated);
    return generated;
  } catch {
    return "web-ephemeral";
  }
}

function readAllStoredBaselines(): Record<string, ClientPrefBaseline> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(BASELINE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return { ...(parsed as Record<string, ClientPrefBaseline>) };
    }
  } catch {}
  return {};
}

function readStoredBaseline(profileId: ProfileId): ClientPrefBaseline | null {
  return readAllStoredBaselines()[profileId] ?? null;
}

function writeStoredBaseline(profileId: ProfileId, baseline: ClientPrefBaseline): void {
  if (typeof window === "undefined") return;
  try {
    const byProfile = readAllStoredBaselines();
    byProfile[profileId] = baseline;
    window.localStorage.setItem(BASELINE_STORAGE_KEY, JSON.stringify(byProfile));
  } catch {}
}

function hasMigratedThemesForProfile(profileId: ProfileId): boolean {
  if (typeof window === "undefined") return false;
  try {
    const raw = window.localStorage.getItem(THEME_MIGRATION_PROFILE_KEY);
    if (!raw) return false;
    if (raw === profileId) return true;
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) && parsed.includes(profileId);
  } catch {
    return false;
  }
}

function markThemesMigratedForProfile(profileId: ProfileId): void {
  if (typeof window === "undefined") return;
  try {
    const raw = window.localStorage.getItem(THEME_MIGRATION_PROFILE_KEY);
    const profiles = new Set<string>();
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
          for (const entry of parsed) {
            if (typeof entry === "string") profiles.add(entry);
          }
        } else {
          profiles.add(raw);
        }
      } catch {
        profiles.add(raw);
      }
    }
    profiles.add(profileId);
    window.localStorage.setItem(THEME_MIGRATION_PROFILE_KEY, JSON.stringify([...profiles]));
  } catch {}
}

function readStoredMigrationRecord(nowMs: number): ClientPrefMigrationRecord | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(MIGRATION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as ClientPrefMigrationRecord;
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      parsed.dismissed === true ||
      typeof parsed.expiresAtMs !== "number" ||
      nowMs > parsed.expiresAtMs
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function writeStoredMigrationRecord(record: ClientPrefMigrationRecord | null): void {
  if (typeof window === "undefined") return;
  try {
    if (record === null) {
      window.localStorage.removeItem(MIGRATION_STORAGE_KEY);
    } else {
      window.localStorage.setItem(MIGRATION_STORAGE_KEY, JSON.stringify(record));
    }
  } catch {}
  appAtomRegistry.set(
    clientPrefMigrationBannerAtom,
    record !== null && !record.dismissed && Date.now() <= record.expiresAtMs ? record : null,
  );
}

/** Strips non-portable local path keys so `pullRequestMergeMethodOverrides` stays repo-keyed across machines. */
export function sanitizePortableMergeMethodOverrides(
  overrides: ClientSettings["pullRequestMergeMethodOverrides"],
): ClientSettings["pullRequestMergeMethodOverrides"] {
  const result: Record<string, ClientSettings["pullRequestMergeMethodOverrides"][string]> = {};
  for (const [key, method] of Object.entries(overrides)) {
    if (key.startsWith("path:")) continue;
    result[key] = method;
  }
  return result;
}

/** Extracts portable repo-keyed entries from `projectOrder` (leaving local `path:` items untouched). */
export function extractPortableProjectOrder(order: ReadonlyArray<string>): ReadonlyArray<string> {
  return order.filter((entry) => entry.startsWith("repo:"));
}

/** Merges synced repo-keyed project ordering while preserving local-only `path:` entries. */
export function mergePortableProjectOrder(
  localOrder: ReadonlyArray<string>,
  remoteRepoOrder: ReadonlyArray<string>,
): string[] {
  const localOnly = localOrder.filter((entry) => !entry.startsWith("repo:"));
  const syncedRepos = remoteRepoOrder.filter(
    (entry): entry is string => typeof entry === "string" && entry.startsWith("repo:"),
  );
  return [...new Set([...syncedRepos, ...localOnly])];
}

function readLocalStorageJson(storageKey: string, defaultValue: unknown): unknown {
  if (typeof window === "undefined") return defaultValue;
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (raw === null) return defaultValue;
    return JSON.parse(raw);
  } catch {
    return defaultValue;
  }
}

function writeLocalStorageJson(storageKey: string, value: unknown): boolean {
  if (typeof window === "undefined") return false;
  try {
    if (value === null || value === undefined) {
      window.localStorage.removeItem(storageKey);
    } else {
      window.localStorage.setItem(storageKey, JSON.stringify(value));
    }
    window.dispatchEvent(
      new CustomEvent(LOCAL_STORAGE_CHANGE_EVENT, { detail: { key: storageKey } }),
    );
    return true;
  } catch {
    return false;
  }
}

function readLocalAppearancePreference(): SyncedAppearancePreference {
  const snapshot = getThemeSnapshot();
  const rawTheme = readThemePreferenceRaw();
  const halves = readThemeHalvesRaw();
  return canonicalizeSyncedAppearance({
    mode: snapshot.appearanceMode,
    light: halves.light ?? rawTheme,
    dark: halves.dark ?? rawTheme,
  });
}

function isDesktopSavedViewRecord(item: unknown): boolean {
  if (typeof item !== "object" || item === null) return false;
  const record = item as Record<string, unknown>;
  return (
    typeof record.id === "string" &&
    typeof record.name === "string" &&
    typeof record.preferences === "object" &&
    record.preferences !== null
  );
}

function applyLocalAppearancePreference(value: unknown): boolean {
  const resolved = resolveSyncedAppearanceHalves(value);
  const nextMode = resolved.mode ?? getThemeSnapshot().appearanceMode;
  let ok = true;
  if (resolved.mode !== null) {
    ok = setAppearanceMode(resolved.mode) && ok;
  }
  if (resolved.light !== null && resolved.dark !== null) {
    if (resolved.light === resolved.dark) {
      ok = setTheme(resolved.light === BUILT_IN_THEME_ID ? nextMode : resolved.light) && ok;
      ok = setThemeHalvesRaw(null) && ok;
    } else {
      const activeHalf = nextMode === "light" ? resolved.light : resolved.dark;
      ok = setTheme(activeHalf === BUILT_IN_THEME_ID ? nextMode : activeHalf) && ok;
      ok =
        setThemeHalvesRaw({
          light: resolved.light === BUILT_IN_THEME_ID ? "light" : resolved.light,
          dark: resolved.dark === BUILT_IN_THEME_ID ? "dark" : resolved.dark,
        }) && ok;
    }
  }
  return ok;
}

function readDesktopErrorReportingSaved(): boolean | null {
  try {
    const state = window.desktopBridge?.getErrorReporting?.();
    return state ? state.saved === true : null;
  } catch {
    return null;
  }
}

function collectLocalClientPrefState(): {
  readonly managedKeys: ReadonlyArray<string>;
  readonly localValues: Record<string, unknown>;
  readonly defaults: Record<string, unknown>;
} {
  const settings = getClientSettings();
  const managedKeys: Array<string> = [];
  const localValues: Record<string, unknown> = {};
  const defaults: Record<string, unknown> = {};

  for (const key of CLIENT_SETTINGS_SYNCED_KEYS) {
    managedKeys.push(key);
    if (key === "pullRequestMergeMethodOverrides") {
      localValues[key] = sanitizePortableMergeMethodOverrides(settings[key]);
      defaults[key] = {};
    } else {
      localValues[key] = settings[key];
      defaults[key] = DEFAULT_CLIENT_SETTINGS[key];
    }
  }

  // Unified appearance preference
  managedKeys.push("appearance");
  localValues.appearance = readLocalAppearancePreference();
  defaults.appearance = DEFAULT_APPEARANCE_PREF;

  // Standalone localStorage preferences
  for (const binding of LOCAL_STORAGE_PREF_BINDINGS) {
    managedKeys.push(binding.prefKey);
    localValues[binding.prefKey] = readLocalStorageJson(binding.storageKey, binding.defaultValue);
    defaults[binding.prefKey] = binding.defaultValue;
  }

  // Zustand UI / Diff / Composer sticky preferences
  managedKeys.push("projectOrder");
  localValues.projectOrder = extractPortableProjectOrder(useUiStateStore.getState().projectOrder);
  defaults.projectOrder = [];

  managedKeys.push("diffDefaultScope");
  localValues.diffDefaultScope = useDiffPanelStore.getState().defaultScope;
  defaults.diffDefaultScope = "branch";

  const composer = useComposerDraftStore.getState();
  managedKeys.push("stickyModelSelectionByProvider");
  localValues.stickyModelSelectionByProvider = composer.stickyModelSelectionByProvider;
  defaults.stickyModelSelectionByProvider = {};

  managedKeys.push("stickyOptionsByModelByProvider");
  localValues.stickyOptionsByModelByProvider = composer.stickyOptionsByModelByProvider;
  defaults.stickyOptionsByModelByProvider = {};

  managedKeys.push("stickyActiveProvider");
  localValues.stickyActiveProvider = composer.stickyActiveProvider;
  defaults.stickyActiveProvider = null;

  // Desktop error reporting (most-private-wins)
  const errorReporting = readDesktopErrorReportingSaved();
  if (errorReporting !== null) {
    managedKeys.push("errorReportingEnabled");
    localValues.errorReportingEnabled = errorReporting;
    defaults.errorReportingEnabled = true;
  }

  return { managedKeys, localValues, defaults };
}

function themeDefinitionToEnvironmentThemeFile(
  theme: ThemeDefinition,
  allowCss: boolean,
): EnvironmentThemeFile | null {
  if (!isEnvironmentThemeId(theme.id) || UNPUBLISHABLE_THEME_IDS.has(theme.id)) {
    return null;
  }
  const colors = { ...theme.colors };
  if (Object.keys(colors).length === 0) {
    return null;
  }
  const trimmedName = theme.label.trim().slice(0, 48).trim() || theme.id;
  const hasCss =
    allowCss &&
    typeof theme.css === "string" &&
    theme.css.length > 0 &&
    !themeCssLoadsRemoteFiles(theme.css);
  const variants: {
    light?: Record<string, string>;
    dark?: Record<string, string>;
  } = {};
  if (theme.variants?.light) {
    variants.light = { ...theme.variants.light };
  }
  if (theme.variants?.dark) {
    variants.dark = { ...theme.variants.dark };
  }
  return {
    version: 1,
    name: trimmedName,
    appearance: theme.appearance,
    colors,
    ...(Object.keys(variants).length > 0 ? { variants } : {}),
    ...(hasCss ? { css: theme.css } : {}),
  };
}

interface SyncCandidate {
  readonly environmentId: EnvironmentId;
  readonly profileId: ProfileId;
  readonly isPrimary: boolean;
  readonly generation: number;
  readonly lastReconciledAt: string | null;
  readonly feedSeq: number | null;
  readonly canWriteCss: boolean;
}

const clientPrefsSyncCandidatesAtom = Atom.make((get): ReadonlyArray<SyncCandidate> => {
  const presentations = get(environmentPresentations.presentationsAtom);
  const primaryId = get(primaryEnvironmentIdAtom);
  const candidates: SyncCandidate[] = [];
  for (const [environmentId, presentation] of presentations.entries()) {
    if (presentation.connection.phase !== "connected") continue;
    if (presentation.serverConfig === null) continue;
    const sessionResult = get(environmentSession.sessionStateAtom(environmentId));
    if (!sessionHasScope(sessionResult, AuthSettingsWriteScope)) continue;
    const statusResult = get(profileSyncEnvironment.status({ environmentId, input: {} }));
    const status = AsyncResult.isSuccess(statusResult) ? statusResult.value : null;
    const profileId =
      status !== null ? status.profileId : (presentation.serverConfig?.profileId ?? null);
    if (profileId === null) continue;
    const connectionState = get(environmentCatalog.stateAtom(environmentId));
    candidates.push({
      environmentId,
      profileId,
      isPrimary: environmentId === primaryId,
      generation: AsyncResult.isSuccess(connectionState) ? connectionState.value.generation : 0,
      lastReconciledAt: status?.lastReconciledAt ?? null,
      feedSeq: status?.feedSeq ?? null,
      canWriteCss: sessionHasScope(sessionResult, AuthProvidersManageScope),
    });
  }
  return candidates.toSorted((left, right) => {
    if (left.isPrimary !== right.isPrimary) return Number(right.isPrimary) - Number(left.isPrimary);
    return left.environmentId.localeCompare(right.environmentId);
  });
}).pipe(Atom.withLabel("web-profile-sync:client-prefs-candidates"));

interface ActiveClientPrefsController {
  readonly enqueueLocalKey: (key: string) => void;
  readonly resetDeviceOverride: (key: string) => Promise<boolean>;
  readonly resetAllDeviceOverrides: () => Promise<boolean>;
  readonly undoMigration: () => Promise<boolean>;
  readonly dismissMigration: () => void;
}

let activeController: ActiveClientPrefsController | null = null;

/** Notifies client prefs sync that Desktop app error reporting was toggled locally. */
export function notifyErrorReportingChanged(_enabled: boolean): void {
  activeController?.enqueueLocalKey("errorReportingEnabled");
}

/** Resets a single `client-device` override back to the shared profile value. */
export async function resetClientPrefToShared(key: string): Promise<boolean> {
  return (await activeController?.resetDeviceOverride(key)) ?? false;
}

/** Clears all `client-device` overrides on this device so every synced pref follows the profile. */
export async function resetAllClientDeviceOverrides(): Promise<boolean> {
  return (await activeController?.resetAllDeviceOverrides()) ?? false;
}

/** Reverts the last first-join client preference migration (within 24 hours). */
export async function undoClientPrefMigration(): Promise<boolean> {
  return (await activeController?.undoMigration()) ?? false;
}

/** Dismisses the client preference migration review banner. */
export function dismissClientPrefMigrationBanner(): void {
  activeController?.dismissMigration();
}

/**
 * Starts bidirectional Desktop client preference sync with multi-member HLC merging, live
 * `subscribeClientPrefs` stream pushes, Profile -> Device override layering, and custom theme
 * migration into `ns:"theme"`.
 */
export function startClientPrefsSync(): () => void {
  let disposed = false;
  let syncPolicyAllowed: boolean | null = null;
  let applyingRemoteDepth = 0;
  let lastReconciledKey = "";
  let reconcileInFlight = false;
  let reconcilePending = false;
  let reconcilePendingForce = false;
  let syncQueue: Promise<void> = Promise.resolve();
  let pendingWriteKeys = new Set<string>();
  let pendingWriteProfileId: ProfileId | null = null;
  let activeProfileId: ProfileId | null = null;
  let lastProfileId: ProfileId | null = null;
  let writeTimer: ReturnType<typeof setTimeout> | null = null;
  const lastCustomThemeSnapshot = new Map<string, string>();
  if (typeof window !== "undefined") {
    for (const theme of getCustomThemes()) {
      lastCustomThemeSnapshot.set(theme.id, canonicalizePrefValue(theme));
    }
  }
  let streamGatewayEnvId: EnvironmentId | null = null;
  let unsubscribeStream: (() => void) | null = null;

  const clientInstallId = getOrCreateClientInstallId();
  appAtomRegistry.set(clientPrefMigrationBannerAtom, readStoredMigrationRecord(Date.now()));

  const withRemoteApplyGuard = async (work: () => Promise<void> | void) => {
    applyingRemoteDepth += 1;
    try {
      await work();
    } finally {
      applyingRemoteDepth -= 1;
    }
  };

  const applyPrefMapLocally = async (
    values: Readonly<Record<string, unknown>>,
  ): Promise<ReadonlySet<string>> => {
    const failedKeys = new Set<string>();
    const entries = Object.entries(values);
    if (entries.length === 0) return failedKeys;

    await withRemoteApplyGuard(async () => {
      const settingsPatch: Record<string, unknown> = {};
      for (const [key, value] of entries) {
        if (CLIENT_SETTINGS_SYNCED_KEY_SET.has(key)) {
          if (
            key === "pullRequestMergeMethodOverrides" &&
            typeof value === "object" &&
            value !== null
          ) {
            const currentLocal = getClientSettings().pullRequestMergeMethodOverrides;
            const merged: Record<
              string,
              ClientSettings["pullRequestMergeMethodOverrides"][string]
            > = {};
            for (const [k, v] of Object.entries(currentLocal)) {
              if (k.startsWith("path:")) merged[k] = v;
            }
            for (const [k, v] of Object.entries(
              value as ClientSettings["pullRequestMergeMethodOverrides"],
            )) {
              if (!k.startsWith("path:")) merged[k] = v;
            }
            settingsPatch[key] = merged;
          } else {
            settingsPatch[key] = value;
          }
          continue;
        }

        if (key === "appearance") {
          if (!applyLocalAppearancePreference(value)) {
            failedKeys.add(key);
          }
          continue;
        }

        const storageBinding = PREF_KEY_TO_LOCAL_STORAGE_BINDING.get(key);
        if (storageBinding !== undefined) {
          if (
            (key === "pullRequestSavedViews" || key === "issueSavedViews") &&
            (!Array.isArray(value) || !value.every(isDesktopSavedViewRecord))
          ) {
            continue;
          }
          if (!writeLocalStorageJson(storageBinding.storageKey, value)) {
            failedKeys.add(key);
          }
          continue;
        }

        if (key === "projectOrder" && Array.isArray(value)) {
          const current = useUiStateStore.getState().projectOrder;
          const merged = mergePortableProjectOrder(current, value);
          if (!clientPrefValuesEqual(current, merged)) {
            useUiStateStore.setState({ projectOrder: merged });
          }
          continue;
        }

        if (
          key === "diffDefaultScope" &&
          (value === "branch" || value === "unstaged" || value === "latest-turn")
        ) {
          useDiffPanelStore.getState().setDefaultScope(value as DiffPanelDefaultScope);
          continue;
        }

        if (
          key === "stickyModelSelectionByProvider" &&
          typeof value === "object" &&
          value !== null
        ) {
          useComposerDraftStore.setState({
            stickyModelSelectionByProvider: value as ReturnType<
              typeof useComposerDraftStore.getState
            >["stickyModelSelectionByProvider"],
          });
          continue;
        }

        if (
          key === "stickyOptionsByModelByProvider" &&
          typeof value === "object" &&
          value !== null
        ) {
          useComposerDraftStore.setState({
            stickyOptionsByModelByProvider: value as ReturnType<
              typeof useComposerDraftStore.getState
            >["stickyOptionsByModelByProvider"],
          });
          continue;
        }

        if (key === "stickyActiveProvider" && (value === null || typeof value === "string")) {
          useComposerDraftStore.setState({
            stickyActiveProvider: value as ReturnType<
              typeof useComposerDraftStore.getState
            >["stickyActiveProvider"],
          });
          continue;
        }

        if (key === "errorReportingEnabled" && typeof value === "boolean") {
          const applied = await (window.desktopBridge?.setErrorReportingEnabled
            ? window.desktopBridge
                .setErrorReportingEnabled(value)
                .then(() => true)
                .catch(() => false)
            : Promise.resolve(false));
          if (!applied) {
            failedKeys.add(key);
          }
        }
      }

      const patchKeys = Object.keys(settingsPatch);
      if (patchKeys.length > 0) {
        try {
          await applySyncedClientSettingsPatch(settingsPatch as ClientSettingsPatch);
        } catch {
          for (const key of patchKeys) failedKeys.add(key);
        }
      }
    });
    return failedKeys;
  };

  const enqueueSyncWork = (work: () => Promise<void>): Promise<void> => {
    const next = syncQueue.then(work, work);
    syncQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const isAllowedByPolicy = async (): Promise<boolean> => {
    if (syncPolicyAllowed !== null) return syncPolicyAllowed;
    const getPolicy = window.desktopBridge?.getSyncPolicy;
    if (!getPolicy) {
      syncPolicyAllowed = true;
      return true;
    }
    try {
      const policy = await getPolicy();
      syncPolicyAllowed = policy.enabled;
      return syncPolicyAllowed;
    } catch {
      return false;
    }
  };

  const writeItems = async (
    members: ReadonlyArray<SyncCandidate>,
    items: ReadonlyArray<ProfileSyncWriteClientPrefItem>,
  ): Promise<SyncCandidate | null> => {
    if (items.length === 0) return members[0] ?? null;
    for (const writer of members) {
      const result = await runAtomCommand(
        appAtomRegistry,
        profileSyncEnvironment.writeClientPrefs,
        {
          environmentId: writer.environmentId,
          input: {
            clientInstallId,
            entries: items,
          },
        },
        { reportFailure: false },
      );
      if (AsyncResult.isSuccess(result)) {
        return writer;
      }
    }
    return null;
  };

  const migrateAndMirrorCustomThemes = async (
    targetProfileId: ProfileId,
    gateway: SyncCandidate,
  ): Promise<void> => {
    if (typeof window === "undefined") return;
    if (hasMigratedThemesForProfile(targetProfileId)) return;
    const customThemes = getCustomThemes();
    const gatewayConfig = appAtomRegistry
      .get(environmentServerConfigsAtom)
      .get(gateway.environmentId);
    if (!gatewayConfig) return;
    const publishedIds = new Set((gatewayConfig.environmentThemes ?? []).map((t) => t.id));

    let allSucceeded = true;
    for (const theme of customThemes) {
      if (publishedIds.has(theme.id)) continue;
      const file = themeDefinitionToEnvironmentThemeFile(theme, gateway.canWriteCss);
      if (file === null) continue;
      const result = await runAtomCommand(
        appAtomRegistry,
        serverEnvironment.upsertEnvironmentTheme,
        {
          environmentId: gateway.environmentId,
          input: { themeId: theme.id as EnvironmentThemeId, theme: file },
        },
        { reportFailure: false },
      );
      if (!AsyncResult.isSuccess(result)) {
        allSucceeded = false;
      } else {
        lastCustomThemeSnapshot.set(theme.id, canonicalizePrefValue(theme));
      }
    }
    if (allSucceeded) {
      markThemesMigratedForProfile(targetProfileId);
    }
  };

  const syncCustomThemeDiffToGateway = async (): Promise<void> => {
    if (disposed || applyingRemoteDepth > 0) return;
    const candidates = appAtomRegistry.get(clientPrefsSyncCandidatesAtom);
    const gateway = candidates[0];
    if (!gateway) return;
    const currentThemes = getCustomThemes();
    const currentIds = new Set<string>();
    for (const theme of currentThemes) {
      currentIds.add(theme.id);
      const digest = canonicalizePrefValue(theme);
      if (lastCustomThemeSnapshot.get(theme.id) !== digest) {
        const file = themeDefinitionToEnvironmentThemeFile(theme, gateway.canWriteCss);
        if (file !== null) {
          const result = await runAtomCommand(
            appAtomRegistry,
            serverEnvironment.upsertEnvironmentTheme,
            {
              environmentId: gateway.environmentId,
              input: { themeId: theme.id as EnvironmentThemeId, theme: file },
            },
            { reportFailure: false },
          );
          if (AsyncResult.isSuccess(result)) {
            lastCustomThemeSnapshot.set(theme.id, digest);
          }
        }
      }
    }
    for (const previousId of lastCustomThemeSnapshot.keys()) {
      if (
        !currentIds.has(previousId) &&
        isEnvironmentThemeId(previousId) &&
        !UNPUBLISHABLE_THEME_IDS.has(previousId)
      ) {
        const result = await runAtomCommand(
          appAtomRegistry,
          serverEnvironment.removeEnvironmentTheme,
          {
            environmentId: gateway.environmentId,
            input: { themeId: previousId as EnvironmentThemeId },
          },
          { reportFailure: false },
        );
        if (AsyncResult.isSuccess(result)) {
          lastCustomThemeSnapshot.delete(previousId);
        }
      }
    }
  };

  const syncStreamSubscription = (gatewayEnvId: EnvironmentId | null) => {
    if (gatewayEnvId === streamGatewayEnvId) return;
    unsubscribeStream?.();
    unsubscribeStream = null;
    streamGatewayEnvId = gatewayEnvId;
    if (gatewayEnvId === null || disposed) return;
    const streamAtom = profileSyncEnvironment.clientPrefsStream({
      environmentId: gatewayEnvId,
      input: { clientInstallId },
    });
    let lastEventSeq = -1;
    unsubscribeStream = appAtomRegistry.subscribe(
      streamAtom,
      (result) => {
        if (!AsyncResult.isSuccess(result)) return;
        const event = result.value;
        if (event.feedSeq > lastEventSeq) {
          lastEventSeq = event.feedSeq;
          reconcileNow(true);
        }
      },
      { immediate: true },
    );
  };

  const runReconcile = async (force: boolean) => {
    if (disposed || !isClientSettingsHydrated()) return;
    if (!(await isAllowedByPolicy()) || disposed) return;
    const candidates = appAtomRegistry.get(clientPrefsSyncCandidatesAtom);
    if (candidates.length === 0) {
      syncStreamSubscription(null);
      activeProfileId = null;
      appAtomRegistry.set(clientDeviceOverridesAtom, new Set<string>());
      appAtomRegistry.set(clientPrefMigrationBannerAtom, null);
      return;
    }

    const targetProfileId = candidates[0]!.profileId;
    if (
      (activeProfileId !== null && activeProfileId !== targetProfileId) ||
      (lastProfileId !== null && lastProfileId !== targetProfileId) ||
      (pendingWriteProfileId !== null && pendingWriteProfileId !== targetProfileId)
    ) {
      pendingWriteKeys = new Set();
      pendingWriteProfileId = null;
      lastReconciledKey = "";
    }
    activeProfileId = targetProfileId;
    lastProfileId = targetProfileId;
    const profileMembers = candidates.filter(
      (candidate) => candidate.profileId === targetProfileId,
    );
    syncStreamSubscription(profileMembers[0]!.environmentId);

    const reconcileKey = `${targetProfileId}:${profileMembers
      .map(
        (entry) =>
          `${entry.environmentId}@${entry.generation}:${entry.feedSeq ?? ""}:${entry.lastReconciledAt ?? ""}`,
      )
      .join(",")}`;
    if (!force && reconcileKey === lastReconciledKey) return;

    await ensureClientSettingsHydrated().catch(() => undefined);
    if (disposed) return;

    // Read from ALL connected profile members in parallel and merge by HLC.
    const readResults = await Promise.all(
      profileMembers.map((member) =>
        runAtomCommand(
          appAtomRegistry,
          profileSyncEnvironment.readClientPrefs,
          { environmentId: member.environmentId, input: { clientInstallId } },
          { reportFailure: false },
        ),
      ),
    );
    const successfulSnapshots: Array<ProfileSyncReadClientPrefsResult> = [];
    for (const res of readResults) {
      if (AsyncResult.isSuccess(res)) {
        successfulSnapshots.push(res.value);
      }
    }
    if (successfulSnapshots.length === 0 || disposed) return;

    const merged = mergeClientPrefSnapshots(successfulSnapshots);
    const localState = collectLocalClientPrefState();
    const baseline = readStoredBaseline(targetProfileId);
    const nowMs = Date.now();

    // Never allow pre-join pending writes to bypass first-join non-destructive migration.
    if (baseline === null) {
      pendingWriteKeys = new Set();
      pendingWriteProfileId = null;
    }

    // Protect keys currently queued for local flush so in-flight pulls never revert recent edits.
    const filteredManagedKeys = localState.managedKeys.filter((key) => !pendingWriteKeys.has(key));
    const plan = reconcileClientPrefs({
      profileId: targetProfileId,
      nowMs,
      managedKeys: filteredManagedKeys,
      localValues: localState.localValues,
      defaults: localState.defaults,
      baseline,
      remoteEntries: merged.entries,
      remoteDeviceOverrides: merged.deviceOverrides,
    });

    if (plan.writeItems.length > 0) {
      const accepted = await writeItems(profileMembers, plan.writeItems);
      if (accepted === null) return;
    }

    const failedApplyKeys =
      Object.keys(plan.applyToLocal).length > 0
        ? await applyPrefMapLocally(plan.applyToLocal)
        : new Set<string>();

    const nextBaseline: Record<string, ClientPrefBaseline[string]> = { ...plan.nextBaseline };
    for (const failedKey of failedApplyKeys) {
      if (baseline !== null && Object.hasOwn(baseline, failedKey)) {
        nextBaseline[failedKey] = baseline[failedKey]!;
      } else {
        delete nextBaseline[failedKey];
      }
    }

    // Preserve device-override membership for keys skipped due to pending local writes.
    const previousOverrides = appAtomRegistry.get(clientDeviceOverridesAtom);
    const nextOverrides = new Set(plan.activeDeviceOverrideKeys);
    for (const skippedKey of pendingWriteKeys) {
      if (previousOverrides.has(skippedKey)) {
        nextOverrides.add(skippedKey);
      }
    }

    appAtomRegistry.set(clientDeviceOverridesAtom, nextOverrides);
    writeStoredBaseline(targetProfileId, nextBaseline);
    if (plan.migrationRecord !== null) {
      writeStoredMigrationRecord(plan.migrationRecord);
    } else {
      const existingMigration = readStoredMigrationRecord(nowMs);
      appAtomRegistry.set(
        clientPrefMigrationBannerAtom,
        existingMigration !== null && existingMigration.profileId === targetProfileId
          ? existingMigration
          : null,
      );
    }

    await migrateAndMirrorCustomThemes(targetProfileId, profileMembers[0]!);
    await syncCustomThemeDiffToGateway();
    if (failedApplyKeys.size === 0) {
      lastReconciledKey = reconcileKey;
    }

    if (pendingWriteKeys.size > 0) {
      scheduleFlushWrites();
    }
  };

  const reconcileNow = (force = false) => {
    if (disposed) return;
    if (reconcileInFlight) {
      reconcilePending = true;
      if (force) reconcilePendingForce = true;
      return;
    }
    reconcileInFlight = true;
    void enqueueSyncWork(async () => {
      try {
        await runReconcile(force);
      } finally {
        reconcileInFlight = false;
        if (!disposed && reconcilePending) {
          const nextForce = reconcilePendingForce;
          reconcilePending = false;
          reconcilePendingForce = false;
          reconcileNow(nextForce);
        }
      }
    });
  };

  const runFlushLocalWrites = async () => {
    if (disposed || pendingWriteKeys.size === 0 || !isClientSettingsHydrated()) return;
    if (!(await isAllowedByPolicy()) || disposed) return;
    const candidates = appAtomRegistry.get(clientPrefsSyncCandidatesAtom);
    if (candidates.length === 0) return;

    const targetProfileId = candidates[0]!.profileId;
    if (pendingWriteProfileId !== null && pendingWriteProfileId !== targetProfileId) {
      pendingWriteKeys = new Set();
      pendingWriteProfileId = null;
      return;
    }

    const keysToPush = [...pendingWriteKeys];
    pendingWriteKeys = new Set();
    pendingWriteProfileId = null;

    const profileMembers = candidates.filter(
      (candidate) => candidate.profileId === targetProfileId,
    );
    const localState = collectLocalClientPrefState();
    const deviceOverrides = appAtomRegistry.get(clientDeviceOverridesAtom);

    const writeItemsBatch: Array<ProfileSyncWriteClientPrefItem> = [];
    for (const key of keysToPush) {
      if (!Object.hasOwn(localState.localValues, key)) continue;
      if (clientPrefScopeForKey(key) === "most-private-wins") continue;
      const value = localState.localValues[key];
      const scope = deviceOverrides.has(key) ? "device" : "profile";
      writeItemsBatch.push({
        key,
        value,
        scope,
      });
    }
    if (writeItemsBatch.length === 0) return;

    const accepted = await writeItems(profileMembers, writeItemsBatch);
    if (accepted === null) {
      for (const item of writeItemsBatch) pendingWriteKeys.add(item.key);
      pendingWriteProfileId = targetProfileId;
      return;
    }

    const currentBaseline = readStoredBaseline(targetProfileId) ?? {};
    const nextBaseline: Record<string, ClientPrefBaseline[string]> = { ...currentBaseline };
    for (const item of writeItemsBatch) {
      const existing = nextBaseline[item.key];
      // Preserve the server-authored HLC stamp so the next read/stream adopts the authoritative stamp.
      nextBaseline[item.key] = {
        value: item.value,
        hlcWall: existing?.hlcWall ?? 0,
        hlcCnt: existing?.hlcCnt ?? 0,
        ...(existing?.originMemberId !== undefined
          ? { originMemberId: existing.originMemberId }
          : {}),
        source: item.scope === "device" ? "device" : "profile",
      };
    }
    writeStoredBaseline(targetProfileId, nextBaseline);
  };

  const scheduleFlushWrites = () => {
    if (disposed || writeTimer !== null) return;
    writeTimer = setTimeout(() => {
      writeTimer = null;
      void enqueueSyncWork(runFlushLocalWrites);
    }, WRITE_DEBOUNCE_MS);
  };

  const enqueueLocalKey = (key: string) => {
    if (disposed || applyingRemoteDepth > 0) return;
    // Privacy opt-out (`most-private-wins`) must always reconcile against live fleet state rather
    // than blind-flushing, so an offline opt-in can never overwrite another machine's opt-out.
    if (clientPrefScopeForKey(key) === "most-private-wins") {
      reconcileNow(true);
      return;
    }
    const targetProfile = activeProfileId ?? lastProfileId;
    if (targetProfile === null) return;
    if (pendingWriteProfileId !== null && pendingWriteProfileId !== targetProfile) {
      pendingWriteKeys = new Set();
    }
    pendingWriteProfileId = targetProfile;
    pendingWriteKeys.add(key);
    scheduleFlushWrites();
  };

  const deleteDeviceOverrideAcrossMembers = async (
    members: ReadonlyArray<SyncCandidate>,
    keys: ReadonlyArray<string>,
  ): Promise<boolean> => {
    if (keys.length === 0) return true;
    const items = keys.map((key) => ({
      key,
      deleted: true as const,
      scope: "device" as const,
    }));
    const results = await Promise.all(
      members.map((member) =>
        runAtomCommand(
          appAtomRegistry,
          profileSyncEnvironment.writeClientPrefs,
          {
            environmentId: member.environmentId,
            input: { clientInstallId, entries: items },
          },
          { reportFailure: false },
        ),
      ),
    );
    let successCount = 0;
    const tombstonedKeys = new Set<string>();
    for (const res of results) {
      if (AsyncResult.isSuccess(res)) {
        successCount += 1;
        for (const writtenKey of res.value.writtenKeys) {
          tombstonedKeys.add(writtenKey);
        }
      }
    }
    if (successCount === 0) return false;
    // Succeed if every connected replica confirmed deletion/absence, or every requested key
    // received an authored tombstone on at least one replica (which replicates fleet-wide).
    return successCount === members.length || keys.every((key) => tombstonedKeys.has(key));
  };

  const resetDeviceOverride = async (key: string): Promise<boolean> => {
    let succeeded = false;
    await enqueueSyncWork(async () => {
      if (disposed) return;
      pendingWriteKeys.delete(key);
      const candidates = appAtomRegistry.get(clientPrefsSyncCandidatesAtom);
      if (candidates.length === 0) return;
      const targetProfileId = candidates[0]!.profileId;
      const profileMembers = candidates.filter((c) => c.profileId === targetProfileId);
      const deleted = await deleteDeviceOverrideAcrossMembers(profileMembers, [key]);
      if (!deleted) return;
      const nextOverrides = new Set(appAtomRegistry.get(clientDeviceOverridesAtom));
      nextOverrides.delete(key);
      appAtomRegistry.set(clientDeviceOverridesAtom, nextOverrides);
      succeeded = true;
    });
    if (succeeded) reconcileNow(true);
    return succeeded;
  };

  const resetAllDeviceOverrides = async (): Promise<boolean> => {
    let succeeded = false;
    await enqueueSyncWork(async () => {
      if (disposed) return;
      const keys = [...appAtomRegistry.get(clientDeviceOverridesAtom)];
      if (keys.length === 0) {
        succeeded = true;
        return;
      }
      for (const key of keys) pendingWriteKeys.delete(key);
      const candidates = appAtomRegistry.get(clientPrefsSyncCandidatesAtom);
      if (candidates.length === 0) return;
      const targetProfileId = candidates[0]!.profileId;
      const profileMembers = candidates.filter((c) => c.profileId === targetProfileId);
      const deleted = await deleteDeviceOverrideAcrossMembers(profileMembers, keys);
      if (!deleted) return;
      appAtomRegistry.set(clientDeviceOverridesAtom, new Set<string>());
      const migration = readStoredMigrationRecord(Date.now());
      if (migration !== null) {
        writeStoredMigrationRecord({ ...migration, dismissed: true });
      }
      succeeded = true;
    });
    if (succeeded) reconcileNow(true);
    return succeeded;
  };

  const undoMigration = async (): Promise<boolean> => {
    let succeeded = false;
    await enqueueSyncWork(async () => {
      if (disposed) return;
      const record = readStoredMigrationRecord(Date.now());
      if (record === null) return;
      const restoredKeys = Object.keys(record.previousLocalValues);
      for (const key of restoredKeys) pendingWriteKeys.delete(key);
      const candidates = appAtomRegistry.get(clientPrefsSyncCandidatesAtom);
      const profileMembers = candidates.filter((c) => c.profileId === record.profileId);

      // Isolate every reverted shared key as a `client-device` override so undoing this device's
      // migration never pushes old local defaults to the shared profile for other machines.
      const deviceOverrideKeysToWrite = new Set<string>(record.deviceOverrideKeys);
      for (const key of restoredKeys) {
        if (clientPrefScopeForKey(key) === "shared") {
          deviceOverrideKeysToWrite.add(key);
        }
      }
      const deviceItems: Array<ProfileSyncWriteClientPrefItem> = [...deviceOverrideKeysToWrite]
        .filter((key) => Object.hasOwn(record.previousLocalValues, key))
        .map((key) => ({
          key,
          value: record.previousLocalValues[key],
          scope: "device" as const,
        }));
      if (deviceItems.length > 0) {
        if (profileMembers.length === 0) return;
        const accepted = await writeItems(profileMembers, deviceItems);
        if (accepted === null) return;
      }

      await applyPrefMapLocally(record.previousLocalValues);
      const nextOverrides = new Set(appAtomRegistry.get(clientDeviceOverridesAtom));
      for (const key of deviceOverrideKeysToWrite) {
        nextOverrides.add(key);
      }
      appAtomRegistry.set(clientDeviceOverridesAtom, nextOverrides);

      const currentBaseline = readStoredBaseline(record.profileId) ?? {};
      const nextBaseline: Record<string, ClientPrefBaseline[string]> = { ...currentBaseline };
      for (const [key, value] of Object.entries(record.previousLocalValues)) {
        const existing = nextBaseline[key];
        nextBaseline[key] = {
          value,
          hlcWall: existing?.hlcWall ?? 0,
          hlcCnt: existing?.hlcCnt ?? 0,
          ...(existing?.originMemberId !== undefined
            ? { originMemberId: existing.originMemberId }
            : {}),
          source: deviceOverrideKeysToWrite.has(key) ? "device" : (existing?.source ?? "seeded"),
        };
      }
      writeStoredBaseline(record.profileId, nextBaseline);
      writeStoredMigrationRecord({ ...record, dismissed: true });
      succeeded = true;
    });
    return succeeded;
  };

  const dismissMigration = () => {
    const record = readStoredMigrationRecord(Date.now());
    if (record !== null) {
      writeStoredMigrationRecord({ ...record, dismissed: true });
    } else {
      appAtomRegistry.set(clientPrefMigrationBannerAtom, null);
    }
  };

  activeController = {
    enqueueLocalKey,
    resetDeviceOverride,
    resetAllDeviceOverrides,
    undoMigration,
    dismissMigration,
  };

  const handleLocalStorageEvent = (event: Event) => {
    if (applyingRemoteDepth > 0) return;
    const key = (event as CustomEvent<{ key?: string }>).detail?.key;
    if (typeof key !== "string") return;
    const prefKey = LOCAL_STORAGE_KEY_TO_PREF_KEY.get(key);
    if (prefKey !== undefined) {
      enqueueLocalKey(prefKey);
    }
  };

  const handleWindowFocus = () => reconcileNow(true);
  const handleVisibilityChange = () => {
    if (document.visibilityState === "visible") reconcileNow(true);
  };

  let prevAppearance = readLocalAppearancePreference();
  let prevProjectOrder = extractPortableProjectOrder(useUiStateStore.getState().projectOrder);
  let prevDiffScope = useDiffPanelStore.getState().defaultScope;
  let prevStickyModels = useComposerDraftStore.getState().stickyModelSelectionByProvider;
  let prevStickyOptions = useComposerDraftStore.getState().stickyOptionsByModelByProvider;
  let prevStickyProvider = useComposerDraftStore.getState().stickyActiveProvider;

  const unsubscribes = [
    appAtomRegistry.subscribe(clientPrefsSyncCandidatesAtom, () => {
      reconcileNow();
    }),
    subscribeClientSettingsHydration(() => {
      reconcileNow();
    }),
    subscribeLocalClientSettingsPatches((patch) => {
      if (applyingRemoteDepth > 0) return;
      for (const key of Object.keys(patch)) {
        if (
          CLIENT_SETTINGS_SYNCED_KEY_SET.has(key) &&
          CLIENT_SETTINGS_PREF_REGISTRY[key as keyof ClientSettings] === "shared"
        ) {
          enqueueLocalKey(key);
        }
      }
    }),
    subscribeThemeChanges(() => {
      const next = readLocalAppearancePreference();
      if (applyingRemoteDepth > 0) {
        prevAppearance = next;
        return;
      }
      if (!clientPrefValuesEqual(prevAppearance, next)) {
        prevAppearance = next;
        enqueueLocalKey("appearance");
      }
    }),
    subscribeToCustomThemes(() => {
      void enqueueSyncWork(syncCustomThemeDiffToGateway);
    }),
    useUiStateStore.subscribe((state) => {
      const next = extractPortableProjectOrder(state.projectOrder);
      if (applyingRemoteDepth > 0) {
        prevProjectOrder = next;
        return;
      }
      if (!clientPrefValuesEqual(prevProjectOrder, next)) {
        prevProjectOrder = next;
        enqueueLocalKey("projectOrder");
      }
    }),
    useDiffPanelStore.subscribe((state) => {
      if (applyingRemoteDepth > 0) {
        prevDiffScope = state.defaultScope;
        return;
      }
      if (state.defaultScope !== prevDiffScope) {
        prevDiffScope = state.defaultScope;
        enqueueLocalKey("diffDefaultScope");
      }
    }),
    useComposerDraftStore.subscribe((state) => {
      if (applyingRemoteDepth > 0) {
        prevStickyModels = state.stickyModelSelectionByProvider;
        prevStickyOptions = state.stickyOptionsByModelByProvider;
        prevStickyProvider = state.stickyActiveProvider;
        return;
      }
      if (!clientPrefValuesEqual(prevStickyModels, state.stickyModelSelectionByProvider)) {
        prevStickyModels = state.stickyModelSelectionByProvider;
        enqueueLocalKey("stickyModelSelectionByProvider");
      }
      if (!clientPrefValuesEqual(prevStickyOptions, state.stickyOptionsByModelByProvider)) {
        prevStickyOptions = state.stickyOptionsByModelByProvider;
        enqueueLocalKey("stickyOptionsByModelByProvider");
      }
      if (prevStickyProvider !== state.stickyActiveProvider) {
        prevStickyProvider = state.stickyActiveProvider;
        enqueueLocalKey("stickyActiveProvider");
      }
    }),
  ];

  if (typeof window !== "undefined") {
    window.addEventListener(LOCAL_STORAGE_CHANGE_EVENT, handleLocalStorageEvent);
    window.addEventListener("focus", handleWindowFocus);
    document.addEventListener("visibilitychange", handleVisibilityChange);
  }
  const pollTimer = setInterval(() => {
    reconcileNow(true);
  }, SAFETY_PULL_POLL_MS);

  reconcileNow();

  return () => {
    disposed = true;
    if (activeController?.enqueueLocalKey === enqueueLocalKey) {
      activeController = null;
    }
    unsubscribeStream?.();
    unsubscribeStream = null;
    streamGatewayEnvId = null;
    if (writeTimer !== null) {
      clearTimeout(writeTimer);
      writeTimer = null;
    }
    clearInterval(pollTimer);
    if (typeof window !== "undefined") {
      window.removeEventListener(LOCAL_STORAGE_CHANGE_EVENT, handleLocalStorageEvent);
      window.removeEventListener("focus", handleWindowFocus);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    }
    for (const unsubscribe of unsubscribes) {
      unsubscribe();
    }
  };
}
