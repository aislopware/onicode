import { expect } from "e2e";

import { test, WEB } from "./onicode.ts";

test(
  "Escape closes settings after a padded font name saves",
  WEB,
  async ({ onicode, app, browser, screen }) => {
    await onicode.open("/settings/appearance");

    await screen.getByRole("textbox", "Interface font family").fill("  monospace  ");
    await screen.getByRole("button", "Reset interface font to default").waitFor();
    // The desktop app can read local fonts, so the focused field turns into the font picker,
    // which opens; its Escape closes only the picker. TypographySettings.browser.test covers
    // the plain field.
    const fontSearch = screen.getByPlaceholder("Search fonts…");
    await fontSearch.waitFor();
    await browser.keyboard.press("Escape");
    await fontSearch.waitFor({ state: "hidden" });
    await browser.keyboard.press("Escape");

    await app.screenshot("after-escape-from-saved-font");
    await expect(screen.getByRole("dialog", "Settings", { exact: true })).toBeHidden();
  },
);
