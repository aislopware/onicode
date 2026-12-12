import { expect } from "e2e";

import { test, WEB } from "./desktop.ts";

test(
  "With no update feed the app hides the sidebar update button and explains why in About and from the menu",
  WEB,
  async ({ onicode, desktop, app, screen }) => {
    await onicode.project("demo");
    await onicode.open("/settings/about");
    await expect(screen.getByText(/no update feed is configured/)).toBeVisible();
    await expect(screen.getByRole("button", "Check for Updates")).toBeDisabled();

    await onicode.open();
    await expect(screen.getByRole("button", /^Updates unavailable:/)).toBeHidden();
    await expect(screen.getByRole("button", /^Check for updates/i)).toBeHidden();
    await app.screenshot("sidebar");

    await desktop.chooseApplicationMenuItem("Help", "Check for Updates…");
    await expect
      .poll(() => desktop.takeMessageBoxes())
      .toEqual([
        expect.objectContaining({
          title: "Updates unavailable",
          detail: expect.stringContaining("no update feed is configured"),
        }),
      ]);
    expect((await desktop.window()).windowCount).toBe(1);
  },
);
