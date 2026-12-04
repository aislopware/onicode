/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./onicode.ts";

test(
  "Settings closed on a directly opened thread stays closed through Back and Forward",
  WEB,
  async ({ onicode, app, browser, screen }) => {
    const project = await onicode.project("demo");
    const first = await onicode.thread({ project, title: "First work", messages: ["First start"] });
    const second = await onicode.thread({
      project,
      title: "Second work",
      messages: ["Second start"],
    });

    await onicode.open(first);
    await screen.getByText("First start", { exact: true }).waitFor({ timeout: 30_000 });
    await onicode.open(second);
    await screen.getByText("Second start", { exact: true }).waitFor({ timeout: 30_000 });
    const secondHash = await browser.evaluate(() => location.hash.split("?")[0] ?? "");

    try {
      await screen.getByRole("button", "Settings").tap();
      await browser.locator("[role=dialog]").waitFor();
      await browser.keyboard.press("Escape");
      await browser.locator("[role=dialog]").waitFor({ state: "detached" });

      await browser.evaluate(() => {
        history.back();
        return null;
      });
      await screen.getByText("First start", { exact: true }).waitFor({ timeout: 30_000 });
      await browser.evaluate(() => {
        history.forward();
        return null;
      });
      await screen.getByText("Second start", { exact: true }).waitFor({ timeout: 30_000 });
      await browser.evaluate(
        () =>
          new Promise<null>((resolve) => {
            addEventListener("popstate", () => resolve(null), { once: true });
            history.forward();
          }),
      );
      await expect
        .poll(() => browser.evaluate(() => location.hash.split("?")[0] ?? ""))
        .toBe(secondHash);
      await app.screenshot("after-forward-onto-closed-settings");
    } finally {
      await browser.evaluate(() => {
        sessionStorage.removeItem("onicode:dismissed-app-modal-entries");
        return null;
      });
    }
  },
);
