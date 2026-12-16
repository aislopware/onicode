import {
  DEFAULT_MOBILE_THEME_ID,
  isValidMobileThemeId,
  normalizeMobileThemeMode,
  type MobileThemeId,
  type MobileThemeMode,
} from "../lib/mobileTheme";
import type { Preferences } from "../persistence/mobile-preferences";

export interface SyncedMobileAppearance {
  readonly mode: MobileThemeMode;
  readonly theme: string;
  readonly halves: { readonly light?: string; readonly dark?: string };
}

function resolveStoredMobileThemeIds(preferences: Preferences): {
  readonly light: MobileThemeId;
  readonly dark: MobileThemeId;
} {
  const legacyThemeId = isValidMobileThemeId(preferences.themeId)
    ? preferences.themeId
    : DEFAULT_MOBILE_THEME_ID;
  return {
    light:
      preferences.lightThemeId === undefined
        ? legacyThemeId
        : isValidMobileThemeId(preferences.lightThemeId)
          ? preferences.lightThemeId
          : DEFAULT_MOBILE_THEME_ID,
    dark:
      preferences.darkThemeId === undefined
        ? legacyThemeId
        : isValidMobileThemeId(preferences.darkThemeId)
          ? preferences.darkThemeId
          : DEFAULT_MOBILE_THEME_ID,
  };
}

/**
 * Maps Mobile `Preferences` to canonical `CLIENT_PREF_REGISTRY` keys & defaults for bidirectional
 * V2 reconciliation across Desktop and Mobile.
 */
export function extractMobileSyncedPrefs(preferences: Preferences): {
  readonly managedKeys: ReadonlyArray<string>;
  readonly localValues: Record<string, unknown>;
  readonly defaults: Record<string, unknown>;
} {
  const themeIds = resolveStoredMobileThemeIds(preferences);
  const themeMode = normalizeMobileThemeMode(preferences.themeMode);
  const activeTheme =
    themeIds.light === themeIds.dark
      ? themeIds.dark
      : themeMode === "light"
        ? themeIds.light
        : themeIds.dark;
  const appearance: SyncedMobileAppearance = {
    mode: themeMode,
    theme: activeTheme,
    halves: {
      ...(themeIds.light !== DEFAULT_MOBILE_THEME_ID ? { light: themeIds.light } : {}),
      ...(themeIds.dark !== DEFAULT_MOBILE_THEME_ID ? { dark: themeIds.dark } : {}),
    },
  };

  const localValues: Record<string, unknown> = {
    appearance,
    language: preferences.language ?? "en",
    usageLimitsShowUsed: preferences.usageLimitsShowUsed ?? false,
    mathRenderingEnabled: preferences.mathRenderingEnabled ?? false,
    wordWrap: preferences.codeWordBreak ?? true,
    followUpBehavior: preferences.followUpBehavior ?? "steer",
    resizeImageAttachments: preferences.resizeImageAttachments ?? true,
    toolCallVisibility: preferences.toolCallVisibility ?? "showAll",
    openThreadsAtLastUserMessage: preferences.openThreadsAtLastUserMessage ?? false,
    sidebarWorkingShelfEnabled: preferences.workingShelfEnabled ?? true,
    boringSidebarEnabled: preferences.boringSidebarEnabled ?? false,
    labsWarningAccepted: preferences.labsWarningAccepted ?? false,
    confirmThreadDelete: preferences.confirmThreadDelete ?? true,
    sidebarProjectGroupingMode: preferences.projectGroupingMode ?? "automatic",
    sidebarRowLayout: preferences.threadRowLayout ?? {},
    sidebarRowLayoutSetAt: preferences.threadRowLayoutSetAt ?? "",
    voiceRawAudio: preferences.rawAudioEnabled ?? false,
    diffHideTestFiles: preferences.pullRequestHideTestFiles ?? false,
    pullRequestSavedViews: preferences.pullRequestSavedViews ?? [],
    issueSavedViews: preferences.issueSavedViews ?? [],
    errorReportingEnabled: preferences.errorReportingEnabled ?? true,
    "mobile.hapticsEnabled": preferences.streamingHapticsEnabled ?? false,
    "mobile.fontScale": preferences.baseFontSize ?? 16,
    "mobile.composerFontSize": preferences.codeFontSize ?? null,
  };

  const defaults: Record<string, unknown> = {
    appearance: { mode: "system", theme: DEFAULT_MOBILE_THEME_ID, halves: {} },
    language: "en",
    usageLimitsShowUsed: false,
    mathRenderingEnabled: false,
    wordWrap: true,
    followUpBehavior: "steer",
    resizeImageAttachments: true,
    toolCallVisibility: "showAll",
    openThreadsAtLastUserMessage: false,
    sidebarWorkingShelfEnabled: true,
    boringSidebarEnabled: false,
    labsWarningAccepted: false,
    confirmThreadDelete: true,
    sidebarProjectGroupingMode: "automatic",
    sidebarRowLayout: {},
    sidebarRowLayoutSetAt: "",
    voiceRawAudio: false,
    diffHideTestFiles: false,
    pullRequestSavedViews: [],
    issueSavedViews: [],
    errorReportingEnabled: true,
    "mobile.hapticsEnabled": false,
    "mobile.fontScale": 16,
    "mobile.composerFontSize": null,
  };

  return {
    managedKeys: Object.keys(localValues),
    localValues,
    defaults,
  };
}

function resolveSyncedMobileThemeId(raw: unknown): MobileThemeId | null {
  if (typeof raw !== "string") return null;
  if (raw === "system" || raw === "light" || raw === "dark") return DEFAULT_MOBILE_THEME_ID;
  return isValidMobileThemeId(raw) ? raw : null;
}

/** Translates reconciled V2 client-pref entries back into a `Partial<Preferences>` patch. */
export function mobilePreferencesPatchFromSyncedMap(
  values: Readonly<Record<string, unknown>>,
): Partial<Preferences> {
  const patch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) {
    switch (key) {
      case "appearance": {
        if (typeof value !== "object" || value === null) break;
        const record = value as Partial<SyncedMobileAppearance>;
        if (record.mode === "system" || record.mode === "light" || record.mode === "dark") {
          patch.themeMode = record.mode;
        }
        const resolvedBase = resolveSyncedMobileThemeId(record.theme);
        const resolvedLight = resolveSyncedMobileThemeId(record.halves?.light) ?? resolvedBase;
        const resolvedDark = resolveSyncedMobileThemeId(record.halves?.dark) ?? resolvedBase;
        if (resolvedLight !== null) patch.lightThemeId = resolvedLight;
        if (resolvedDark !== null) patch.darkThemeId = resolvedDark;
        if (resolvedBase !== null) patch.themeId = resolvedBase;
        break;
      }
      case "language":
        if (typeof value === "string") patch.language = value;
        break;
      case "usageLimitsShowUsed":
        if (typeof value === "boolean") patch.usageLimitsShowUsed = value;
        break;
      case "mathRenderingEnabled":
        if (typeof value === "boolean") patch.mathRenderingEnabled = value;
        break;
      case "wordWrap":
        if (typeof value === "boolean") patch.codeWordBreak = value;
        break;
      case "followUpBehavior":
        if (value === "queue" || value === "steer") patch.followUpBehavior = value;
        break;
      case "resizeImageAttachments":
        if (typeof value === "boolean") patch.resizeImageAttachments = value;
        break;
      case "toolCallVisibility":
        if (typeof value === "string") patch.toolCallVisibility = value;
        break;
      case "openThreadsAtLastUserMessage":
        if (typeof value === "boolean") patch.openThreadsAtLastUserMessage = value;
        break;
      case "sidebarWorkingShelfEnabled":
        if (typeof value === "boolean") patch.workingShelfEnabled = value;
        break;
      case "boringSidebarEnabled":
        if (typeof value === "boolean") patch.boringSidebarEnabled = value;
        break;
      case "labsWarningAccepted":
        if (typeof value === "boolean") patch.labsWarningAccepted = value;
        break;
      case "confirmThreadDelete":
        if (typeof value === "boolean") patch.confirmThreadDelete = value;
        break;
      case "sidebarProjectGroupingMode":
        if (typeof value === "string") patch.projectGroupingMode = value;
        break;
      case "sidebarRowLayout":
        if (typeof value === "object" && value !== null) patch.threadRowLayout = value;
        break;
      case "sidebarRowLayoutSetAt":
        if (typeof value === "string") patch.threadRowLayoutSetAt = value;
        break;
      case "voiceRawAudio":
        if (typeof value === "boolean") patch.rawAudioEnabled = value;
        break;
      case "diffHideTestFiles":
        if (typeof value === "boolean") patch.pullRequestHideTestFiles = value;
        break;
      case "pullRequestSavedViews":
        if (Array.isArray(value)) patch.pullRequestSavedViews = value;
        break;
      case "issueSavedViews":
        if (Array.isArray(value)) patch.issueSavedViews = value;
        break;
      case "errorReportingEnabled":
        if (typeof value === "boolean") patch.errorReportingEnabled = value;
        break;
      case "mobile.hapticsEnabled":
        if (typeof value === "boolean") patch.streamingHapticsEnabled = value;
        break;
      case "mobile.fontScale":
        if (typeof value === "number") patch.baseFontSize = value;
        break;
      case "mobile.composerFontSize":
        if (typeof value === "number" || value === null) patch.codeFontSize = value;
        break;
      default:
        break;
    }
  }
  return patch as Partial<Preferences>;
}
