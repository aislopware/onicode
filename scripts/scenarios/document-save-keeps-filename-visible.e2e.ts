/// <reference lib="dom" />
import { expect } from "e2e";
import { strToU8, zipSync } from "fflate";

import { test, WEB } from "./onicode.ts";

test(
  "Save appearing in the document toolbar keeps the filename visible",
  WEB,
  async ({ onicode, app, browser, screen }) => {
    const filename = "december-backup.zip";
    const path =
      "finance-and-operations/quarterly-reports/approved-for-publication/archived-deliverables/" +
      filename;
    const archive = zipSync({ "notes.txt": strToU8("Backup notes") });
    await onicode.project("demo", { [path]: archive });
    await onicode.open();
    await screen.getByRole("button", "New thread in demo", { exact: true }).tap();

    await browser.keyboard.press("ControlOrMeta+p");
    await screen.getByPlaceholder("Search files…").fill(filename);
    await screen.getByRole("option", filename, { exact: false }).tap();
    await screen.getByRole("button", "Save file", { exact: true }).waitFor();
    await screen.getByRole("table", "Archive entries").waitFor();

    const filenameInView = () =>
      browser.evaluate((filename) => {
        const crumb = document.querySelector('[data-current-file-crumb="true"]');
        const viewport = crumb?.closest('[data-slot="scroll-area-viewport"]');
        if (!crumb || !viewport || crumb.textContent !== filename) return false;
        const name = crumb.getBoundingClientRect();
        const bounds = viewport.getBoundingClientRect();
        return name.left >= bounds.left - 1 && name.right <= bounds.right + 1;
      }, filename);

    await app.screenshot("filename-beside-save");
    expect(await filenameInView()).toBe(true);
  },
);
