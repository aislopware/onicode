import { expect } from "e2e";

import { test, WEB } from "./onicode.ts";

test(
  "Escape closes settings after a padded font name saves",
  WEB,
  async ({ onicode, app, browser, screen }) => {
    await onicode.open("/settings/appearance");

    // The desktop app reads local fonts, so the font field is a font picker: at once when an
    // earlier scenario read them, otherwise once the field is focused. The padded name typed
    // into the plain field is covered by TypographySettings.browser.test.
    await browser.locator('[aria-label="Interface font family"]').first().click();
    const fontSearch = screen.getByPlaceholder("Search fonts…");
    await fontSearch.waitFor();
    await browser.keyboard.press("Enter");
    await fontSearch.waitFor({ state: "hidden" });
    await browser.keyboard.press("Escape");

    await app.screenshot("after-escape-from-saved-font");
    await expect(screen.getByRole("dialog", "Settings", { exact: true })).toBeHidden();
  },
);
