import { expect } from "e2e";
import { strToU8, zipSync } from "fflate";

import { test, WEB } from "./onicode.ts";

test(
  "An archive member size uses the German decimal separator",
  WEB,
  async ({ onicode, app, browser, screen }) => {
    const zip = zipSync({
      "report.txt": [strToU8("a".repeat(1.5 * 1024 * 1024)), { level: 0 }],
    });
    await onicode.project("demo", { "reports.zip": zip });
    await onicode.open("/settings/general");
    await screen.getByLabel("Language", { exact: true }).tap();
    await screen.getByText("Deutsch", { exact: true }).tap();
    await screen.getByLabel("Sprache", { exact: true }).waitFor();

    try {
      await onicode.open();
      await screen.getByRole("button", "Neuer Thread in demo", { exact: true }).tap();
      await screen.getByTestId("composer-editor").waitFor();
      await browser.keyboard.press("ControlOrMeta+p");
      await screen.getByPlaceholder("Dateien durchsuchen…").fill("reports.zip");
      await screen.getByRole("option", "reports.zip", { exact: false }).tap();
      const member = screen.getByRole("row").filter({ hasText: "report.txt" });
      await member.waitFor({ timeout: 60_000 });
      await app.screenshot("german-archive-member");
      expect(await member.getByRole("cell").nth(1).textContent()).toBe("1,5 MB");
    } finally {
      await onicode.open("/settings/general");
      await screen.getByLabel("Sprache", { exact: true }).tap();
      await screen.getByText("English", { exact: true }).tap();
      await screen.getByLabel("Language", { exact: true }).waitFor();
    }
  },
);
