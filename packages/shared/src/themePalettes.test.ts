import { describe, expect, it } from "vite-plus/test";
import {
  ONICODE_CODE_DARK_THEME_COLORS,
  ONICODE_CODE_LIGHT_THEME_COLORS,
  resolveEnvironmentThemeColors,
} from "./themePalettes.ts";

describe("resolveEnvironmentThemeColors", () => {
  it("applies explicit role overrides onto the matching appearance defaults", () => {
    const colors = resolveEnvironmentThemeColors(
      {
        appearance: "dark",
        colors: {
          canvas: "#14161a",
          accent: "#e06c75",
          unknownRole: "#123456",
          border: "not-a-hex",
        },
      },
      "dark",
    );
    expect(colors.canvas).toBe("#14161a");
    expect(colors.accent).toBe("#e06c75");
    expect(colors.border).toBe(ONICODE_CODE_DARK_THEME_COLORS.border);
    expect(colors.text).toBe(ONICODE_CODE_DARK_THEME_COLORS.text);
  });

  it("derives surface and foreground roles from canvas and accent seeds", () => {
    const colors = resolveEnvironmentThemeColors(
      {
        appearance: "dark",
        canvas: "#101820",
        accent: "#ff6600",
      },
      "dark",
    );
    expect(colors.canvas).toBe("#101820");
    expect(colors.accent).toBe("#ff6600");
    expect(colors.surface).not.toBe(ONICODE_CODE_DARK_THEME_COLORS.surface);
    expect(colors.text).toBe("#f5f5f5");
  });

  it("resolves alternate-appearance variants and falls back cleanly when missing", () => {
    const withVariant = resolveEnvironmentThemeColors(
      {
        appearance: "dark",
        canvas: "#111111",
        accent: "#346bf1",
        variants: {
          light: {
            canvas: "#f7f4ef",
            accent: "#8c4a27",
          },
        },
      },
      "light",
    );
    expect(withVariant.canvas).toBe("#f7f4ef");
    expect(withVariant.accent).toBe("#8c4a27");

    const withoutVariant = resolveEnvironmentThemeColors(
      {
        appearance: "dark",
        canvas: "#111111",
        accent: "#346bf1",
      },
      "light",
    );
    expect(withoutVariant).toEqual(ONICODE_CODE_LIGHT_THEME_COLORS);
  });

  it("converts desktop oklch, rgba, and 8-digit hex tokens into native-safe sRGB colors", () => {
    const colors = resolveEnvironmentThemeColors(
      {
        appearance: "dark",
        colors: {
          canvas: "oklch(0 0 0)",
          text: "oklch(1 0 0)",
          accent: "oklch(0.6 0.2 260 / 0.5)",
          border: "#11223380",
          surface: "rgba(16, 32, 48, 0.75)",
        },
      },
      "dark",
    );
    expect(colors.canvas).toBe("#000000");
    expect(colors.text).toBe("#ffffff");
    expect(colors.accent).toMatch(/^rgba\(\d+, \d+, \d+, 0\.5\)$/);
    expect(colors.border).toBe("rgba(17, 34, 51, 0.502)");
    expect(colors.surface).toBe("rgba(16, 32, 48, 0.75)");
  });
});
