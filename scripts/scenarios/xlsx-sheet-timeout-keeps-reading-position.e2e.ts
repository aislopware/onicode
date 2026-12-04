/// <reference lib="dom" />
import { expect } from "e2e";
import { strToU8, zipSync } from "fflate";

import { test, WEB } from "./onicode.ts";

function workbook() {
  const ns = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const sheets = ["Overview", "Actuals", "Forecast"];
  const files: Record<string, Uint8Array> = {
    "xl/workbook.xml": strToU8(
      `<workbook xmlns:r="${ns}"><sheets>${sheets.map((name, i) => `<sheet name="${name}" sheetId="${i + 1}" r:id="sheet${i + 1}"/>`).join("")}</sheets></workbook>`,
    ),
    "xl/_rels/workbook.xml.rels": strToU8(
      `<Relationships>${sheets.map((_, i) => `<Relationship Id="sheet${i + 1}" Type="${ns}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}</Relationships>`,
    ),
  };
  for (const [i] of sheets.entries()) {
    files[`xl/worksheets/sheet${i + 1}.xml`] = strToU8(
      `<worksheet><sheetData><row r="1"><c r="A1"><v>${i + 1}</v></c></row>${i === 0 ? '<row r="200"><c r="D200"><v>200</v></c></row>' : ""}</sheetData></worksheet>`,
    );
  }
  return zipSync(files);
}

test(
  "A failed sheet switch keeps the original worksheet scroll position and selection",
  WEB,
  async ({ onicode, app, browser, screen }) => {
    await onicode.project("demo", { "budget.xlsx": workbook() });
    await onicode.open();
    await screen.getByRole("button", "New thread in demo", { exact: true }).tap();
    await browser.keyboard.press("ControlOrMeta+p");
    await screen.getByPlaceholder("Search files…").fill("budget.xlsx");
    await screen.getByRole("option", "budget.xlsx", { exact: false }).tap();
    const grid = screen.getByRole("grid", "Overview");
    await grid.waitFor({ timeout: 120_000 });
    await grid.tap();
    await browser.keyboard.press("ControlOrMeta+ArrowDown");
    await browser.keyboard.press("ControlOrMeta+ArrowRight");
    await browser.keyboard.press("Shift+ArrowUp");
    await browser.keyboard.press("Shift+ArrowLeft");
    await expect(grid).toHaveAttribute("aria-activedescendant", "office-cell-198-2");
    const scrollTop = () =>
      browser.evaluate(
        () => document.querySelector('[role="grid"][aria-label="Overview"]')?.scrollTop ?? 0,
      );
    const scrollLeft = () =>
      browser.evaluate(
        () => document.querySelector('[role="grid"][aria-label="Overview"]')?.scrollLeft ?? 0,
      );
    const selectedLeft = await scrollLeft();
    await grid.hover();
    await browser.mouse.wheel(300, 2500);
    await expect.poll(scrollTop).toBeGreaterThan(1000);
    await expect.poll(scrollLeft).toBeGreaterThan(selectedLeft);
    const before = { left: await scrollLeft(), top: await scrollTop() };

    await browser.evaluate(() => {
      const postMessage = Worker.prototype.postMessage;
      const restore = () => {
        if (Worker.prototype.postMessage !== postMessage) {
          Worker.prototype.postMessage = postMessage;
        }
      };
      document.addEventListener("cleanup-xlsx-scroll-hook", restore, { once: true });
      let stalledWorker: Worker | undefined;
      Worker.prototype.postMessage = function (
        this: Worker,
        request: { method?: string; input?: { sheet?: number } },
        options?: Transferable[] | StructuredSerializeOptions,
      ) {
        // Stall one switch and wait for the replacement worker to draw the recovered sheet.
        if (
          request.method === "show" &&
          request.input?.sheet === 1 &&
          stalledWorker === undefined
        ) {
          stalledWorker = this;
          return;
        }
        if (
          stalledWorker &&
          this !== stalledWorker &&
          request.method === "frame" &&
          request.input?.sheet === 0
        ) {
          restore();
          document.documentElement.dataset.recoveredOverview = "true";
        }
        Reflect.apply(postMessage, this, [request, options]);
      };
      return null;
    });

    try {
      await screen.getByRole("tab", "Actuals").tap();
      await screen.getByText("This sheet could not be opened.").waitFor({ timeout: 40_000 });
      await browser.locator('html[data-recovered-overview="true"]').waitFor({ state: "attached" });
      await app.screenshot("overview-after-sheet-timeout");
      await expect.poll(scrollTop).toBeGreaterThan(1000);
      expect({ left: await scrollLeft(), top: await scrollTop() }).toEqual(before);
      await expect(grid).toHaveAttribute("aria-activedescendant", "office-cell-198-2");

      await screen.getByRole("tab", "Forecast").tap();
      await expect(screen.getByRole("grid", "Forecast")).toHaveAttribute(
        "aria-activedescendant",
        "office-cell-0-0",
      );
    } finally {
      await browser.evaluate(() => {
        document.dispatchEvent(new Event("cleanup-xlsx-scroll-hook"));
        delete document.documentElement.dataset.recoveredOverview;
        return null;
      });
    }
  },
);
