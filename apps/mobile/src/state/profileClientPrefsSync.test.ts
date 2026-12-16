import { describe, expect, it } from "vite-plus/test";
import {
  extractMobileSyncedPrefs,
  mobilePreferencesPatchFromSyncedMap,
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
});
