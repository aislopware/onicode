import { expect } from "e2e";

import { test, WEB } from "./onicode.ts";

test(
  "Composer control shortcut closes open popups before opening",
  WEB,
  async ({ onicode, app, browser }) => {
    await onicode.project("demo");
    await onicode.open("/");

    const branchTrigger = browser
      .locator('[data-slot="combobox-trigger"][aria-label^="Branch:"]:visible')
      .first();
    await branchTrigger.waitFor();
    await expect(branchTrigger).toBeEnabled();

    // Base UI skips focus-out dismissal when focus returns to the element focused before a popup opened.
    const modeTrigger = browser
      .locator('[data-composer-shortcut~="composer.mode"]:visible')
      .first();
    await modeTrigger.focus();

    try {
      await browser.keyboard.press("ControlOrMeta+Shift+G");
      const branchSearch = browser.locator('input[placeholder="Search refs…"]');
      await expect(branchSearch).toBeFocused();

      await browser.keyboard.press("ControlOrMeta+Shift+A");
      await browser
        .locator('[data-slot="menu-popup"], [data-slot="popover-popup"]')
        .filter({ hasText: "Allow commands and edits without prompts." })
        .waitFor();

      await app.screenshot("after-mode-shortcut");
      await expect(branchSearch).toHaveCount(0);
    } finally {
      await browser.keyboard.press("Escape");
    }
  },
);
