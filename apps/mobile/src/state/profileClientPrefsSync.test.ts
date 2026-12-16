import { describe, expect, it } from "vite-plus/test";
import {
  extractMobileSyncedPrefs,
  mobilePreferencesPatchFromSyncedMap,
  nextMobileFlushRetryDelayMs,
} from "./profileClientPrefsSync.logic";

describe("profileClientPrefsSync", () => {
  it("maps mobile preferences to canonical client-pref keys and round-trips synced themes", () => {
    const extracted = extractMobileSyncedPrefs({
      language: "vi",
      themeMode: "dark",
      themeId: "midnight-rose",
      lightThemeId: "onicode",
      darkThemeId: "midnight-rose",
      streamingHapticsEnabled: true,
      errorReportingEnabled: false,
      baseFontSize: 17,
    });

    expect(extracted.localValues.language).toBe("vi");
    expect(extracted.localValues.errorReportingEnabled).toBe(false);
    expect(extracted.localValues["mobile.hapticsEnabled"]).toBe(true);
    expect(extracted.localValues["mobile.fontScale"]).toBe(17);
    expect(extracted.localValues.appearance).toEqual({
      mode: "dark",
      theme: "midnight-rose",
      halves: { dark: "midnight-rose" },
    });

    const patch = mobilePreferencesPatchFromSyncedMap({
      appearance: {
        mode: "system",
        theme: "solarized-pro",
        halves: { light: "solarized-light", dark: "solarized-pro" },
      },
      language: "ja",
      errorReportingEnabled: false,
      wordWrap: false,
      "mobile.hapticsEnabled": true,
    });

    expect(patch).toEqual({
      themeMode: "system",
      themeId: "solarized-pro",
      lightThemeId: "solarized-light",
      darkThemeId: "solarized-pro",
      language: "ja",
      errorReportingEnabled: false,
      codeWordBreak: false,
      streamingHapticsEnabled: true,
    });
  });

  it("preserves Android Material You on built-in mode changes and validates mobile-namespaced saved views & grouping mode", () => {
    const patch = mobilePreferencesPatchFromSyncedMap(
      {
        appearance: { mode: "dark", theme: "onicode", halves: {} },
        sidebarProjectGroupingMode: "separate",
        // Desktop-shaped saved view under mobile key must be filtered out cleanly.
        "mobile.pullRequestSavedViews": [{ id: "bad", name: "Desktop", preferences: {} }],
      },
      {
        themeMode: "light",
        themeId: "material-you",
        lightThemeId: "material-you",
        darkThemeId: "material-you",
      },
    );

    expect(patch).toEqual({
      themeMode: "dark",
      themeId: "material-you",
      lightThemeId: "material-you",
      darkThemeId: "material-you",
      projectGroupingMode: "separate",
      pullRequestSavedViews: [],
    });

    // Invalid grouping mode literals are ignored and default is "repository".
    const invalidPatch = mobilePreferencesPatchFromSyncedMap({
      sidebarProjectGroupingMode: "automatic",
    });
    expect(invalidPatch.projectGroupingMode).toBeUndefined();
    expect(extractMobileSyncedPrefs({}).defaults.sidebarProjectGroupingMode).toBe("repository");
  });

  it("returns bounded exponential backoff delays for failed mobile flushes", () => {
    expect(nextMobileFlushRetryDelayMs(0)).toBe(2_000);
    expect(nextMobileFlushRetryDelayMs(1)).toBe(5_000);
    expect(nextMobileFlushRetryDelayMs(2)).toBe(15_000);
    expect(nextMobileFlushRetryDelayMs(3)).toBe(30_000);
    expect(nextMobileFlushRetryDelayMs(4)).toBeNull();
  });
});
