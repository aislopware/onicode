/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./onicode.ts";

test(
  "holding the stash shortcut keeps the prompt saved",
  WEB,
  async ({ onicode, app, screen, browser }) => {
    await onicode.project("demo");
    await onicode.open();

    try {
      const composer = screen.getByRole("textbox");
      await composer.fill("Save for later");
      const stash = screen.getByRole("button", /Stashed prompts: 1/);
      await browser.keyboard.down("ControlOrMeta");
      await browser.keyboard.down("s");
      await stash.waitFor();
      // A second keydown while S is still down represents native key repeat.
      await browser.keyboard.down("s");
      await browser.keyboard.up("s");
      await browser.keyboard.up("ControlOrMeta");

      await app.screenshot("after-holding-stash-shortcut");
      await expect(stash).toBeVisible();
    } finally {
      await browser.keyboard.up("s").catch(() => {});
      await browser.keyboard.up("ControlOrMeta").catch(() => {});
      await browser.evaluate(() => {
        const key = "onicode:prompt-stash:v2";
        localStorage.setItem(key, JSON.stringify({ version: 2, state: { entries: [] } }));
        window.dispatchEvent(new StorageEvent("storage", { key }));
        localStorage.removeItem(key);
        return null;
      });
    }
  },
);
