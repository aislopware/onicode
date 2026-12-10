import type { GhosttyTheme } from "~/terminal/ghostty/core";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { applyThemeCss } from "../../themeCss";
import { TerminalFontPreview } from "./SettingsFontPreviews";

const fixture = vi.hoisted(() => ({
  appliedThemes: [] as GhosttyTheme[],
}));

vi.mock("~/terminal/ghostty/surface", () => ({
  GhosttyTerminalSurface: {
    create: () =>
      Promise.resolve({
        setFont: () => Promise.resolve(),
        setTheme: (theme: GhosttyTheme) => {
          fixture.appliedThemes.push(theme);
        },
        heightForRows: () => 120,
        fit: () => {},
        write: () => {},
        dispose: () => {},
      }),
  },
}));

it("updates TerminalFontPreview on live custom-theme CSS edits and data-theme-id changes", async () => {
  fixture.appliedThemes.length = 0;
  using _cleanup = {
    [Symbol.dispose]: () => {
      applyThemeCss(undefined);
      delete document.documentElement.dataset.themeId;
    },
  };
  await using screen = await render(<TerminalFontPreview family="JetBrains Mono" size={13} />);
  await vi.waitFor(() => {
    expect(fixture.appliedThemes.length).toBeGreaterThanOrEqual(1);
  });
  fixture.appliedThemes.length = 0;

  applyThemeCss(
    ":root { --terminal-background: rgb(18, 52, 86); --terminal-foreground: rgb(238, 240, 242); }",
  );
  await vi.waitFor(() => {
    expect(fixture.appliedThemes).toHaveLength(1);
  });
  expect(fixture.appliedThemes[0]?.background).toEqual({ r: 18, g: 52, b: 86 });
  expect(fixture.appliedThemes[0]?.foreground).toEqual({ r: 238, g: 240, b: 242 });

  fixture.appliedThemes.length = 0;
  applyThemeCss(":root { --terminal-background: rgb(10, 20, 30); }");
  document.documentElement.dataset.themeId = "custom-preview";
  await vi.waitFor(() => {
    expect(fixture.appliedThemes).toHaveLength(1);
  });
  await Promise.resolve();
  await Promise.resolve();
  expect(fixture.appliedThemes).toHaveLength(1);
  expect(fixture.appliedThemes[0]?.background).toEqual({ r: 10, g: 20, b: 30 });

  await screen.unmount();
  fixture.appliedThemes.length = 0;
  applyThemeCss(":root { --terminal-background: rgb(4, 5, 6); }");
  await Promise.resolve();
  await Promise.resolve();
  expect(fixture.appliedThemes).toEqual([]);
});
