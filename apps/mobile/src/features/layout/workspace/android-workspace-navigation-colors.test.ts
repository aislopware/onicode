import { describe, expect, it } from "vite-plus/test";

import { getMobileThemeRuntimeVariables } from "../../../lib/mobileThemeVariables";
import { androidWorkspaceNavigationColors } from "./android-workspace-navigation-colors";

function luminance(hex: string) {
  const channels = hex
    .slice(1, 7)
    .match(/.{2}/g)!
    .map((channel) => Number.parseInt(channel, 16) / 255)
    .map((channel) => (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4));
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

function contrast(first: string, second: string) {
  const firstLuminance = luminance(first);
  const secondLuminance = luminance(second);
  return (
    (Math.max(firstLuminance, secondLuminance) + 0.05) /
    (Math.min(firstLuminance, secondLuminance) + 0.05)
  );
}

function expectVisibleSelection(colors: ReturnType<typeof androidWorkspaceNavigationColors>) {
  expect(contrast(colors.indicatorColor, colors.containerColor)).toBeGreaterThanOrEqual(1.5);
  for (const surface of [colors.containerColor, colors.indicatorColor]) {
    expect(contrast(colors.selectedColor, surface)).toBeGreaterThanOrEqual(4.5);
  }
  expect(contrast(colors.unselectedColor, colors.containerColor)).toBeGreaterThanOrEqual(4.5);
}

describe("Android workspace navigation colors", () => {
  it("keeps selection visible in every navigation layout", () => {
    for (const appearance of ["light", "dark"] as const) {
      const variables = getMobileThemeRuntimeVariables(appearance, "android");
      const snapshot = { ...variables };
      for (const [rail, floating] of [
        [false, false],
        [true, false],
        [false, true],
      ] as const) {
        expectVisibleSelection(androidWorkspaceNavigationColors(variables, rail, floating));
      }
      if (appearance === "dark") {
        const pill = androidWorkspaceNavigationColors(variables, false, true).containerColor;
        for (const surface of ["--color-screen", "--color-grouped-card"] as const) {
          expect(contrast(pill, variables[surface]), surface).toBeGreaterThanOrEqual(1.25);
        }
      }
      expect(variables).toEqual(snapshot);
    }
  });

});
