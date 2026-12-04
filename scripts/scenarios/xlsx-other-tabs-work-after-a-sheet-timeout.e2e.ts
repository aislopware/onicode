/// <reference lib="dom" />
import { expect } from "e2e";
import { strToU8, zipSync } from "fflate";

import { test, WEB } from "./onicode.ts";

function workbook() {
  const ns = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const sheets = ["Overview", "Actuals", "Forecast"];
  return zipSync({
    "xl/workbook.xml": strToU8(
      `<workbook xmlns:r="${ns}"><sheets>${sheets.map((name, i) => `<sheet name="${name}" sheetId="${i + 1}" r:id="sheet${i + 1}"/>`).join("")}</sheets></workbook>`,
    ),
    "xl/_rels/workbook.xml.rels": strToU8(
      `<Relationships>${sheets.map((_, i) => `<Relationship Id="sheet${i + 1}" Type="${ns}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}</Relationships>`,
    ),
    ...Object.fromEntries(
      sheets.map((_, i) => [
        `xl/worksheets/sheet${i + 1}.xml`,
        strToU8(
          `<worksheet><sheetData><row r="1"><c r="A1"><v>${i + 1}</v></c></row></sheetData></worksheet>`,
        ),
      ]),
    ),
  });
}

test(
  "Another sheet opens after a sheet switch times out",
  WEB,
  async ({ onicode, app, browser, screen }) => {
    await onicode.project("demo", { "budget.xlsx": workbook() });
    await onicode.open();
    await screen.getByRole("button", "New thread in demo", { exact: true }).tap();
    await browser.keyboard.press("ControlOrMeta+p");
    await screen.getByPlaceholder("Search files…").fill("budget.xlsx");
    await screen.getByRole("option", "budget.xlsx", { exact: false }).tap();
    await screen.getByRole("grid", "Overview").waitFor({ timeout: 120_000 });

    await browser.evaluate(() => {
      const postMessage = Worker.prototype.postMessage;
      const restore = () => {
        if (Worker.prototype.postMessage !== postMessage) {
          Worker.prototype.postMessage = postMessage;
        }
      };
      (
        window as Window & { __restoreSpreadsheetWorkerPostMessage?: () => void }
      ).__restoreSpreadsheetWorkerPostMessage = restore;
      Worker.prototype.postMessage = function (
        this: Worker,
        request: { method?: string; input?: { sheet?: number } },
        options?: Transferable[] | StructuredSerializeOptions,
      ) {
        // Simulate one blocked sheet load, with every other worker call allowed.
        if (request.method === "show" && request.input?.sheet === 1) {
          restore();
          return;
        }
        Reflect.apply(postMessage, this, [request, options]);
      };
      return null;
    });

    try {
      await screen.getByRole("tab", "Actuals").tap();
      await screen.getByText("This sheet could not be opened.").waitFor({ timeout: 40_000 });
      await screen.getByRole("tab", "Forecast").tap();
      try {
        await expect(screen.getByRole("grid", "Forecast")).toBeVisible();
        await expect(screen.getByRole("gridcell", "A1", { exact: true })).toHaveText("3");
      } finally {
        await app.screenshot("forecast-after-timeout");
      }
    } finally {
      await browser.evaluate(() => {
        const win = window as Window & { __restoreSpreadsheetWorkerPostMessage?: () => void };
        win.__restoreSpreadsheetWorkerPostMessage?.();
        delete win.__restoreSpreadsheetWorkerPostMessage;
        return null;
      });
    }
  },
);
