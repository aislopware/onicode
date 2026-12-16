import {
  canonicalizeSyncedAppearance,
  resolveSyncedAppearanceHalves,
} from "@onicode/client-runtime/state/profileClientPrefs";
import { BUILT_IN_THEME_ID } from "@onicode/shared/themePalettes";
import {
  DEFAULT_MOBILE_THEME_ID,
  isValidMobileThemeId,
  normalizeMobileThemeMode,
  type MobileThemeId,
} from "../lib/mobileTheme";
import type {
  IssueSavedView,
  Preferences,
  PullRequestSavedView,
} from "../persistence/mobile-preferences";

function isMobilePullRequestSavedView(item: unknown): item is PullRequestSavedView {
  if (typeof item !== "object" || item === null) return false;
  const rec = item as Record<string, unknown>;
  return (
    typeof rec.id === "string" &&
    rec.id.length > 0 &&
    typeof rec.name === "string" &&
    rec.name.length > 0 &&
    (rec.environmentId === null || typeof rec.environmentId === "string") &&
    typeof rec.controls === "object" &&
    rec.controls !== null &&
    typeof rec.query === "string"
  );
}

function isMobileIssueSavedView(item: unknown): item is IssueSavedView {
  if (typeof item !== "object" || item === null) return false;
  const rec = item as Record<string, unknown>;
  const assignee = rec.assignee;
  const validAssignee =
    assignee === null ||
    (typeof assignee === "object" &&
      assignee !== null &&
      typeof (assignee as Record<string, unknown>).login === "string");
  return (
    typeof rec.id === "string" &&
    rec.id.length > 0 &&
    typeof rec.name === "string" &&
    rec.name.length > 0 &&
    typeof rec.query === "string" &&
    typeof rec.state === "string" &&
    typeof rec.involvement === "string" &&
    typeof rec.sort === "string" &&
    Array.isArray(rec.labels) &&
    rec.labels.every((label) => typeof label === "string") &&
    validAssignee
  );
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
 * reconciliation across Desktop and Mobile.
 */
export function extractMobileSyncedPrefs(preferences: Preferences): {
  readonly managedKeys: ReadonlyArray<string>;
  readonly localValues: Record<string, unknown>;
  readonly defaults: Record<string, unknown>;
} {
  const themeIds = resolveStoredMobileThemeIds(preferences);
  const themeMode = normalizeMobileThemeMode(preferences.themeMode);
  const appearance = canonicalizeSyncedAppearance({
    mode: themeMode,
    light: themeIds.light,
    dark: themeIds.dark,
  });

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
    sidebarProjectGroupingMode: preferences.projectGroupingMode ?? "repository",
    sidebarRowLayout: preferences.threadRowLayout ?? {},
    sidebarRowLayoutSetAt: preferences.threadRowLayoutSetAt ?? "",
    diffHideTestFiles: preferences.pullRequestHideTestFiles ?? false,
    errorReportingEnabled: preferences.errorReportingEnabled ?? true,
    "mobile.pullRequestSavedViews": preferences.pullRequestSavedViews ?? [],
    "mobile.issueSavedViews": preferences.issueSavedViews ?? [],
    "mobile.hapticsEnabled": preferences.streamingHapticsEnabled ?? false,
    "mobile.fontScale": preferences.baseFontSize ?? 16,
    "mobile.composerFontSize": preferences.codeFontSize ?? null,
  };

  const defaults: Record<string, unknown> = {
    appearance: { mode: "system", theme: BUILT_IN_THEME_ID, halves: {} },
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
    sidebarProjectGroupingMode: "repository",
    sidebarRowLayout: {},
    sidebarRowLayoutSetAt: "",
    diffHideTestFiles: false,
    errorReportingEnabled: true,
    "mobile.pullRequestSavedViews": [],
    "mobile.issueSavedViews": [],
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

/** Translates reconciled client-pref entries back into a `Partial<Preferences>` patch. */
export function mobilePreferencesPatchFromSyncedMap(
  values: Readonly<Record<string, unknown>>,
  currentPreferences?: Preferences,
): Partial<Preferences> {
  const patch: Record<string, unknown> = {};
  const currentThemeIds = currentPreferences
    ? resolveStoredMobileThemeIds(currentPreferences)
    : null;
  for (const [key, value] of Object.entries(values)) {
    switch (key) {
      case "appearance": {
        const resolved = resolveSyncedAppearanceHalves(value);
        if (resolved.mode !== null) {
          patch.themeMode = resolved.mode;
        }
        if (resolved.light !== null && resolved.dark !== null) {
          // Preserve Android's local Material You variant when the synced profile selects built-in.
          const nextLight =
            resolved.light === BUILT_IN_THEME_ID && currentThemeIds?.light === "material-you"
              ? "material-you"
              : resolved.light;
          const nextDark =
            resolved.dark === BUILT_IN_THEME_ID && currentThemeIds?.dark === "material-you"
              ? "material-you"
              : resolved.dark;
          const effectiveMode =
            resolved.mode ??
            (currentPreferences ? normalizeMobileThemeMode(currentPreferences.themeMode) : "dark");
          patch.lightThemeId = nextLight;
          patch.darkThemeId = nextDark;
          patch.themeId = effectiveMode === "light" ? nextLight : nextDark;
        }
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
        if (value === "repository" || value === "repository_path" || value === "separate") {
          patch.projectGroupingMode = value;
        }
        break;
      case "sidebarRowLayout":
        if (typeof value === "object" && value !== null) patch.threadRowLayout = value;
        break;
      case "sidebarRowLayoutSetAt":
        if (typeof value === "string") patch.threadRowLayoutSetAt = value;
        break;
      case "diffHideTestFiles":
        if (typeof value === "boolean") patch.pullRequestHideTestFiles = value;
        break;
      case "mobile.pullRequestSavedViews":
        if (Array.isArray(value)) {
          patch.pullRequestSavedViews = value.filter(isMobilePullRequestSavedView);
        }
        break;
      case "mobile.issueSavedViews":
        if (Array.isArray(value)) {
          patch.issueSavedViews = value.filter(isMobileIssueSavedView);
        }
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

const MOBILE_FLUSH_RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000] as const;

/**
 * Returns the bounded exponential backoff delay (ms) for retrying a failed mobile client-pref
 * flush, or `null` once the retry budget for the current failure streak is exhausted.
 */
export function nextMobileFlushRetryDelayMs(failureCount: number): number | null {
  if (failureCount < 0 || failureCount >= MOBILE_FLUSH_RETRY_DELAYS_MS.length) {
    return null;
  }
  return MOBILE_FLUSH_RETRY_DELAYS_MS[failureCount] ?? null;
}
