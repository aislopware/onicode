import {
  type ClientPrefBaseline,
  type ClientPrefMigrationRecord,
  clientPrefValuesEqual,
  mergeClientPrefSnapshots,
  reconcileClientPrefsV2,
} from "@onicode/client-runtime/state/profileClientPrefs";
import { runAtomCommand } from "@onicode/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  CLIENT_SETTINGS_PREF_REGISTRY,
  CLIENT_SETTINGS_SYNC,
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentThemeId,
  type ClientSettings,
  type ClientSettingsPatch,
  type EnvironmentId,
  type EnvironmentThemeFile,
  type ProfileId,
  type ProfileSyncClientPrefEntry,
  type ProfileSyncReadClientPrefsV2Result,
  type ProfileSyncWriteClientPrefItem,
  type ProfileSyncWriteClientPrefV2Item,
} from "@onicode/contracts";
import { themeCssLoadsRemoteFiles } from "@onicode/shared/themeCss";
import { UNPUBLISHABLE_THEME_IDS, type ThemeDefinition } from "@onicode/shared/themePalettes";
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
  setAppearanceMode,
  setTheme,
  setThemeHalvesRaw,
  subscribeThemeChanges,
} from "../hooks/useTheme";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  getCustomThemes,
  subscribeToCustomThemes,
  type ThemePreferenceMode,
} from "../themePalette";
import { useUiStateStore } from "../uiStateStore";
import type { DesktopClientSyncShadow, DesktopClientSyncShadowEntry } from "../vite-env";
import { environmentPresentations } from "./presentation";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { profileSyncEnvironment } from "./profileSync";
import { serverEnvironment, themeServerEnvironmentThemesAtom } from "./server";
import { environmentSession, sessionHasScope } from "./session";

const CLIENT_INSTALL_ID_STORAGE_KEY = "onicode:client-install-id:v1";
const BASELINE_STORAGE_KEY = "onicode:client-prefs-v2-baseline:v1";
const MIGRATION_STORAGE_KEY = "onicode:client-prefs-v2-migration:v1";
const THEME_MIGRATION_PROFILE_KEY = "onicode:themes-migrated-profile:v1";
const LOCAL_STORAGE_CHANGE_EVENT = "onicode:local_storage_change";
const WRITE_DEBOUNCE_MS = 350;
const SAFETY_PULL_POLL_MS = 5 * 60_000;

const isEnvironmentThemeId = Schema.is(EnvironmentThemeId);

const CLIENT_SETTINGS_SYNCED_KEYS: ReadonlyArray<keyof ClientSettings> = (
  Object.keys(CLIENT_SETTINGS_PREF_REGISTRY) as Array<keyof ClientSettings>
).filter((key) => CLIENT_SETTINGS_PREF_REGISTRY[key] !== "local");

const CLIENT_SETTINGS_SYNCED_KEY_SET = new Set<string>(CLIENT_SETTINGS_SYNCED_KEYS);

const SHARED_CLIENT_SETTING_KEYS: ReadonlyArray<keyof ClientSettings> = (
  Object.keys(CLIENT_SETTINGS_SYNC) as Array<keyof ClientSettings>
).filter((key) => CLIENT_SETTINGS_SYNC[key] === "shared");
const SHARED_CLIENT_SETTING_KEY_SET = new Set<string>(SHARED_CLIENT_SETTING_KEYS);

function isSharedClientSettingKey(key: string): key is keyof ClientSettings {
  return SHARED_CLIENT_SETTING_KEY_SET.has(key);
}

interface LocalStoragePrefBinding {
  readonly prefKey: string;
  readonly storageKey: string;
  readonly defaultValue: unknown;
}

const LOCAL_STORAGE_PREF_BINDINGS: ReadonlyArray<LocalStoragePrefBinding> = [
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
  {
    prefKey: "voiceRawAudio",
    storageKey: "onicode:voice-raw-audio:v1",
    defaultValue: null,
  },
];

const LOCAL_STORAGE_KEY_TO_PREF_KEY = new Map<string, string>(
  LOCAL_STORAGE_PREF_BINDINGS.map((binding) => [binding.storageKey, binding.prefKey]),
);

const PREF_KEY_TO_LOCAL_STORAGE_BINDING = new Map<string, LocalStoragePrefBinding>(
  LOCAL_STORAGE_PREF_BINDINGS.map((binding) => [binding.prefKey, binding]),
);

export interface SyncedAppearancePreference {
  readonly mode: ThemePreferenceMode;
  readonly theme: string;
  readonly halves: { readonly light?: string; readonly dark?: string };
  readonly typographyAdvanced: boolean;
}

const DEFAULT_APPEARANCE_PREF: SyncedAppearancePreference = {
  mode: "system",
  theme: "system",
  halves: {},
  typographyAdvanced: false,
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

/** Stable deterministic fingerprint for comparing local client setting values against shadow state. */
function hashClientPrefValue(value: unknown): string {
  const canonical = canonicalJson(value);
  let hash = 2166136261;
  for (let index = 0; index < canonical.length; index += 1) {
    hash ^= canonical.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `${(hash >>> 0).toString(16).padStart(8, "0")}:${canonical.length}`;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "undefined";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

export function sameClientSyncShadow(
  left: DesktopClientSyncShadow | null,
  right: DesktopClientSyncShadow,
): boolean {
  if (left === null) return false;
  if (left.version !== right.version || left.profileId !== right.profileId) return false;
  const leftKeys = Object.keys(left.keys);
  const rightKeys = Object.keys(right.keys);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    const leftEntry = left.keys[key];
    const rightEntry = right.keys[key];
    if (
      leftEntry === undefined ||
      rightEntry === undefined ||
      leftEntry.hlcWall !== rightEntry.hlcWall ||
      leftEntry.hlcCnt !== rightEntry.hlcCnt ||
      leftEntry.valueHash !== rightEntry.valueHash
    ) {
      return false;
    }
  }
  return true;
}

function reconcilePostWriteReadback(input: {
  readonly pushed: ReadonlyArray<ProfileSyncWriteClientPrefItem>;
  readonly remoteEntries: Readonly<Record<string, ProfileSyncClientPrefEntry>> | null;
  readonly baseKeys: Readonly<Record<string, DesktopClientSyncShadowEntry>>;
  readonly pendingKeys: ReadonlySet<keyof ClientSettings>;
  readonly fallbackWall: number;
}): {
  readonly nextKeys: Record<string, DesktopClientSyncShadowEntry>;
  readonly concurrentRemotePatch: ClientSettingsPatch;
} {
  const nextKeys: Record<string, DesktopClientSyncShadowEntry> = { ...input.baseKeys };
  const concurrentRemotePatch: Record<string, unknown> = {};

  for (const item of input.pushed) {
    const pushedHash = hashClientPrefValue(item.value);
    const remote = input.remoteEntries?.[item.key];
    if (remote !== undefined) {
      const remoteHash = hashClientPrefValue(remote.value);
      if (
        remoteHash !== pushedHash &&
        isSharedClientSettingKey(item.key) &&
        !input.pendingKeys.has(item.key)
      ) {
        concurrentRemotePatch[item.key] = remote.value;
      }
      nextKeys[item.key] = {
        hlcWall: remote.hlcWall,
        hlcCnt: remote.hlcCnt,
        valueHash: remoteHash,
      };
    } else {
      const previousEntry = nextKeys[item.key];
      nextKeys[item.key] = {
        hlcWall: Math.max(previousEntry?.hlcWall ?? 0, input.fallbackWall),
        hlcCnt: 0,
        valueHash: pushedHash,
      };
    }
  }

  return {
    nextKeys,
    concurrentRemotePatch: concurrentRemotePatch as ClientSettingsPatch,
  };
}

export function reconcileMultiWriterReadback(input: {
  readonly batches: ReadonlyArray<{
    readonly pushed: ReadonlyArray<ProfileSyncWriteClientPrefItem>;
    readonly remoteEntries: Readonly<Record<string, ProfileSyncClientPrefEntry>> | null;
  }>;
  readonly baseKeys: Readonly<Record<string, DesktopClientSyncShadowEntry>>;
  readonly pendingKeys: ReadonlySet<keyof ClientSettings>;
  readonly fallbackWall: number;
}): {
  readonly nextKeys: Record<string, DesktopClientSyncShadowEntry>;
  readonly concurrentRemotePatch: ClientSettingsPatch;
} {
  let nextKeys: Record<string, DesktopClientSyncShadowEntry> = { ...input.baseKeys };
  const concurrentRemotePatch: Record<string, unknown> = {};
  for (const batch of input.batches) {
    if (batch.pushed.length === 0) continue;
    const step = reconcilePostWriteReadback({
      pushed: batch.pushed,
      remoteEntries: batch.remoteEntries,
      baseKeys: nextKeys,
      pendingKeys: input.pendingKeys,
      fallbackWall: input.fallbackWall,
    });
    nextKeys = step.nextKeys;
    Object.assign(concurrentRemotePatch, step.concurrentRemotePatch);
  }
  return {
    nextKeys,
    concurrentRemotePatch: concurrentRemotePatch as ClientSettingsPatch,
  };
}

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

interface StoredBaselineEnvelope {
  readonly version: 2;
  readonly profileId: ProfileId;
  readonly baseline: ClientPrefBaseline;
}

function readStoredBaseline(profileId: ProfileId): ClientPrefBaseline | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(BASELINE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredBaselineEnvelope>;
    if (
      parsed.version === 2 &&
      parsed.profileId === profileId &&
      typeof parsed.baseline === "object" &&
      parsed.baseline !== null
    ) {
      return parsed.baseline;
    }
  } catch {}
  return null;
}

function writeStoredBaseline(profileId: ProfileId, baseline: ClientPrefBaseline): void {
  if (typeof window === "undefined") return;
  try {
    const payload: StoredBaselineEnvelope = { version: 2, profileId, baseline };
    window.localStorage.setItem(BASELINE_STORAGE_KEY, JSON.stringify(payload));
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

function writeLocalStorageJson(storageKey: string, value: unknown): void {
  if (typeof window === "undefined") return;
  try {
    if (value === null || value === undefined) {
      window.localStorage.removeItem(storageKey);
    } else {
      window.localStorage.setItem(storageKey, JSON.stringify(value));
    }
    window.dispatchEvent(
      new CustomEvent(LOCAL_STORAGE_CHANGE_EVENT, { detail: { key: storageKey } }),
    );
  } catch {}
}

function readLocalAppearancePreference(): SyncedAppearancePreference {
  const snapshot = getThemeSnapshot();
  const halves = readThemeHalvesRaw();
  const typographyAdvanced = readLocalStorageJson(TYPOGRAPHY_ADVANCED_STORAGE_KEY, false) === true;
  return {
    mode: snapshot.appearanceMode,
    theme: snapshot.theme,
    halves,
    typographyAdvanced,
  };
}

function applyLocalAppearancePreference(value: unknown): void {
  if (typeof value !== "object" || value === null) return;
  const record = value as Partial<SyncedAppearancePreference>;
  if (record.mode === "system" || record.mode === "light" || record.mode === "dark") {
    setAppearanceMode(record.mode);
  }
  if (typeof record.theme === "string" && record.theme.length > 0) {
    setTheme(record.theme);
  }
  if (typeof record.halves === "object" && record.halves !== null) {
    const halves: { light?: string; dark?: string } = {};
    if (typeof record.halves.light === "string") halves.light = record.halves.light;
    if (typeof record.halves.dark === "string") halves.dark = record.halves.dark;
    setThemeHalvesRaw(halves);
  }
  if (typeof record.typographyAdvanced === "boolean") {
    writeLocalStorageJson(TYPOGRAPHY_ADVANCED_STORAGE_KEY, record.typographyAdvanced);
  }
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
    name: theme.label.slice(0, 48),
    appearance: theme.appearance,
    colors: { ...theme.colors },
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
 * Starts bidirectional Desktop V2 client preference sync with multi-member HLC merging, live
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
  let writeTimer: ReturnType<typeof setTimeout> | null = null;
  let lastCustomThemeSnapshot = new Map<string, string>();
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

  const applyPrefMapLocally = async (values: Readonly<Record<string, unknown>>): Promise<void> => {
    const entries = Object.entries(values);
    if (entries.length === 0) return;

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
          applyLocalAppearancePreference(value);
          continue;
        }

        const storageBinding = PREF_KEY_TO_LOCAL_STORAGE_BINDING.get(key);
        if (storageBinding !== undefined) {
          writeLocalStorageJson(storageBinding.storageKey, value);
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
          await window.desktopBridge?.setErrorReportingEnabled?.(value).catch(() => undefined);
        }
      }

      if (Object.keys(settingsPatch).length > 0) {
        await applySyncedClientSettingsPatch(settingsPatch as ClientSettingsPatch);
      }
    });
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

  const writeItemsV2 = async (
    members: ReadonlyArray<SyncCandidate>,
    items: ReadonlyArray<ProfileSyncWriteClientPrefV2Item>,
  ): Promise<SyncCandidate | null> => {
    if (items.length === 0) return members[0] ?? null;
    for (const writer of members) {
      const result = await runAtomCommand(
        appAtomRegistry,
        profileSyncEnvironment.writeClientPrefsV2,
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
    const customThemes = getCustomThemes();
    const publishedThemes = appAtomRegistry.get(themeServerEnvironmentThemesAtom) ?? [];
    const publishedIds = new Set(publishedThemes.map((t) => t.id));

    const migratedProfile = window.localStorage.getItem(THEME_MIGRATION_PROFILE_KEY);
    if (migratedProfile !== targetProfileId) {
      for (const theme of customThemes) {
        if (publishedIds.has(theme.id)) continue;
        const file = themeDefinitionToEnvironmentThemeFile(theme, gateway.canWriteCss);
        if (file === null) continue;
        await runAtomCommand(
          appAtomRegistry,
          serverEnvironment.upsertEnvironmentTheme,
          {
            environmentId: gateway.environmentId,
            input: { themeId: theme.id as EnvironmentThemeId, theme: file },
          },
          { reportFailure: false },
        );
      }
      try {
        window.localStorage.setItem(THEME_MIGRATION_PROFILE_KEY, targetProfileId);
      } catch {}
    }

    const nextSnapshot = new Map<string, string>();
    for (const theme of customThemes) {
      nextSnapshot.set(theme.id, canonicalJson(theme));
    }
    lastCustomThemeSnapshot = nextSnapshot;
  };

  const syncCustomThemeDiffToGateway = async (): Promise<void> => {
    if (disposed || applyingRemoteDepth > 0) return;
    const candidates = appAtomRegistry.get(clientPrefsSyncCandidatesAtom);
    const gateway = candidates[0];
    if (!gateway) return;
    const currentThemes = getCustomThemes();
    const nextSnapshot = new Map<string, string>();
    for (const theme of currentThemes) {
      const digest = canonicalJson(theme);
      nextSnapshot.set(theme.id, digest);
      if (lastCustomThemeSnapshot.get(theme.id) !== digest) {
        const file = themeDefinitionToEnvironmentThemeFile(theme, gateway.canWriteCss);
        if (file !== null) {
          await runAtomCommand(
            appAtomRegistry,
            serverEnvironment.upsertEnvironmentTheme,
            {
              environmentId: gateway.environmentId,
              input: { themeId: theme.id as EnvironmentThemeId, theme: file },
            },
            { reportFailure: false },
          );
        }
      }
    }
    for (const previousId of lastCustomThemeSnapshot.keys()) {
      if (
        !nextSnapshot.has(previousId) &&
        isEnvironmentThemeId(previousId) &&
        !UNPUBLISHABLE_THEME_IDS.has(previousId)
      ) {
        await runAtomCommand(
          appAtomRegistry,
          serverEnvironment.removeEnvironmentTheme,
          {
            environmentId: gateway.environmentId,
            input: { themeId: previousId as EnvironmentThemeId },
          },
          { reportFailure: false },
        );
      }
    }
    lastCustomThemeSnapshot = nextSnapshot;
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
      return;
    }

    const targetProfileId = candidates[0]!.profileId;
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
          profileSyncEnvironment.readClientPrefsV2,
          { environmentId: member.environmentId, input: { clientInstallId } },
          { reportFailure: false },
        ),
      ),
    );
    const successfulSnapshots: Array<ProfileSyncReadClientPrefsV2Result> = [];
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

    // Protect keys currently queued for local flush so in-flight pulls never revert recent edits.
    const filteredManagedKeys = localState.managedKeys.filter((key) => !pendingWriteKeys.has(key));
    const plan = reconcileClientPrefsV2({
      profileId: targetProfileId,
      nowMs,
      managedKeys: filteredManagedKeys,
      localValues: localState.localValues,
      defaults: localState.defaults,
      baseline,
      remoteEntries: merged.entries,
      remoteDeviceOverrides: merged.deviceOverrides,
    });

    if (Object.keys(plan.applyToLocal).length > 0) {
      await applyPrefMapLocally(plan.applyToLocal);
    }

    if (plan.writeItems.length > 0) {
      const accepted = await writeItemsV2(profileMembers, plan.writeItems);
      if (accepted === null) return;
    }

    appAtomRegistry.set(clientDeviceOverridesAtom, plan.activeDeviceOverrideKeys);
    writeStoredBaseline(targetProfileId, plan.nextBaseline);
    if (plan.migrationRecord !== null) {
      writeStoredMigrationRecord(plan.migrationRecord);
    } else {
      appAtomRegistry.set(clientPrefMigrationBannerAtom, readStoredMigrationRecord(nowMs));
    }

    await migrateAndMirrorCustomThemes(targetProfileId, profileMembers[0]!);
    lastReconciledKey = reconcileKey;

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

    const keysToPush = [...pendingWriteKeys];
    pendingWriteKeys = new Set();

    const targetProfileId = candidates[0]!.profileId;
    const profileMembers = candidates.filter(
      (candidate) => candidate.profileId === targetProfileId,
    );
    const localState = collectLocalClientPrefState();
    const deviceOverrides = appAtomRegistry.get(clientDeviceOverridesAtom);

    const writeItems: Array<ProfileSyncWriteClientPrefV2Item> = [];
    for (const key of keysToPush) {
      if (!Object.hasOwn(localState.localValues, key)) continue;
      const scope = deviceOverrides.has(key) ? "device" : "profile";
      writeItems.push({
        key,
        value: localState.localValues[key],
        scope,
      });
    }
    if (writeItems.length === 0) return;

    const accepted = await writeItemsV2(profileMembers, writeItems);
    if (accepted === null) {
      for (const item of writeItems) pendingWriteKeys.add(item.key);
      return;
    }

    const currentBaseline = readStoredBaseline(targetProfileId) ?? {};
    const nextBaseline: Record<string, ClientPrefBaseline[string]> = { ...currentBaseline };
    const nowWall = Date.now();
    for (const item of writeItems) {
      const existing = nextBaseline[item.key];
      nextBaseline[item.key] = {
        value: item.value,
        hlcWall: Math.max(existing?.hlcWall ?? 0, nowWall),
        hlcCnt: (existing?.hlcCnt ?? 0) + 1,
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
    pendingWriteKeys.add(key);
    scheduleFlushWrites();
  };

  const resetDeviceOverride = async (key: string): Promise<boolean> => {
    const candidates = appAtomRegistry.get(clientPrefsSyncCandidatesAtom);
    if (candidates.length === 0) return false;
    const targetProfileId = candidates[0]!.profileId;
    const profileMembers = candidates.filter((c) => c.profileId === targetProfileId);
    const accepted = await writeItemsV2(profileMembers, [{ key, deleted: true, scope: "device" }]);
    if (accepted === null) return false;
    const nextOverrides = new Set(appAtomRegistry.get(clientDeviceOverridesAtom));
    nextOverrides.delete(key);
    appAtomRegistry.set(clientDeviceOverridesAtom, nextOverrides);
    reconcileNow(true);
    return true;
  };

  const resetAllDeviceOverrides = async (): Promise<boolean> => {
    const keys = [...appAtomRegistry.get(clientDeviceOverridesAtom)];
    if (keys.length === 0) return true;
    const candidates = appAtomRegistry.get(clientPrefsSyncCandidatesAtom);
    if (candidates.length === 0) return false;
    const targetProfileId = candidates[0]!.profileId;
    const profileMembers = candidates.filter((c) => c.profileId === targetProfileId);
    const accepted = await writeItemsV2(
      profileMembers,
      keys.map((key) => ({ key, deleted: true as const, scope: "device" as const })),
    );
    if (accepted === null) return false;
    appAtomRegistry.set(clientDeviceOverridesAtom, new Set<string>());
    const migration = readStoredMigrationRecord(Date.now());
    if (migration !== null) {
      writeStoredMigrationRecord({ ...migration, dismissed: true });
    }
    reconcileNow(true);
    return true;
  };

  const undoMigration = async (): Promise<boolean> => {
    const record = readStoredMigrationRecord(Date.now());
    if (record === null) return false;
    const candidates = appAtomRegistry.get(clientPrefsSyncCandidatesAtom);
    const profileMembers = candidates.filter((c) => c.profileId === record.profileId);
    await applyPrefMapLocally(record.previousLocalValues);
    if (profileMembers.length > 0 && record.deviceOverrideKeys.length > 0) {
      await writeItemsV2(
        profileMembers,
        record.deviceOverrideKeys.map((key) => ({
          key,
          value: record.previousLocalValues[key],
          scope: "device" as const,
        })),
      );
    }
    writeStoredMigrationRecord({ ...record, dismissed: true });
    return true;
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
    if (key === TYPOGRAPHY_ADVANCED_STORAGE_KEY) {
      enqueueLocalKey("appearance");
      return;
    }
    const prefKey = LOCAL_STORAGE_KEY_TO_PREF_KEY.get(key);
    if (prefKey !== undefined) {
      enqueueLocalKey(prefKey);
    }
  };

  const handleWindowFocus = () => reconcileNow(true);
  const handleVisibilityChange = () => {
    if (document.visibilityState === "visible") reconcileNow(true);
  };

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
      if (applyingRemoteDepth > 0) return;
      enqueueLocalKey("appearance");
    }),
    subscribeToCustomThemes(() => {
      void enqueueSyncWork(syncCustomThemeDiffToGateway);
    }),
    useUiStateStore.subscribe((state) => {
      if (applyingRemoteDepth > 0) return;
      const next = extractPortableProjectOrder(state.projectOrder);
      if (!clientPrefValuesEqual(prevProjectOrder, next)) {
        prevProjectOrder = next;
        enqueueLocalKey("projectOrder");
      }
    }),
    useDiffPanelStore.subscribe((state) => {
      if (applyingRemoteDepth > 0) return;
      if (state.defaultScope !== prevDiffScope) {
        prevDiffScope = state.defaultScope;
        enqueueLocalKey("diffDefaultScope");
      }
    }),
    useComposerDraftStore.subscribe((state) => {
      if (applyingRemoteDepth > 0) return;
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
