/// <reference lib="dom" />
import { expect } from "e2e";

import { ONICODE_HOME } from "../e2e.config.ts";
import { test, WEB } from "./onicode.ts";
import { startSecondEnvironment } from "./second-environment.ts";
import { ENVIRONMENT_LABEL } from "./start-app.ts";

declare global {
  interface Window {
    __cleanupDisconnectCatalogHook?: () => void;
  }
}

test(
  "Disconnecting an offline server keeps a thread opened on another server",
  WEB,
  async ({ onicode, app, browser, screen }) => {
    const localProject = await onicode.project("Local project");
    const local = await onicode.thread({
      project: localProject,
      title: "Local work",
      messages: ["Resume my notes"],
    });
    const second = await startSecondEnvironment(`${ONICODE_HOME}-second-environment`);
    const moreActions = screen.getByRole("button", `More actions for ${ENVIRONMENT_LABEL}`);
    let paired = false;
    try {
      const { host, token } = second;
      const project = await second.state.project("Remote project");
      const remote = await second.state.thread({
        project,
        title: "Remote work",
        messages: ["First remote note"],
      });

      await onicode.open("/settings/connections");
      await screen.getByRole("button", "Add environment").tap();
      const dialog = screen.getByRole("dialog", "Add Environment", { exact: true });
      await dialog.getByPlaceholder("backend.example.com").fill(host);
      await dialog.getByPlaceholder("PAIRCODE").fill(token);
      await dialog.getByRole("button", "Add environment").tap();
      await dialog.waitFor({ state: "hidden" });
      paired = true;
      await screen
        .getByRole("dialog", "Settings", { exact: true })
        .getByRole("button", "Close", { exact: true })
        .tap();
      const row = (thread: { threadId: string }) =>
        browser.locator(`[data-sidebar-row$=":${thread.threadId}"]`);
      await row(remote).tap();
      await screen.getByRole("button", "Thread actions for Remote work").waitFor();
      await screen.getByText("first fixture turn complete", { exact: false }).waitFor();
      await second.stop();

      const disconnect = screen.getByRole("button", "Disconnect server", { exact: true });
      await disconnect.waitFor({ timeout: 45_000 });
      await browser.evaluate(() => {
        const transaction = IDBDatabase.prototype.transaction;
        const restore = () => {
          if (IDBDatabase.prototype.transaction !== transaction) {
            IDBDatabase.prototype.transaction = transaction;
          }
        };
        window.__cleanupDisconnectCatalogHook = () => {
          restore();
          document.dispatchEvent(new Event("release-catalog"));
          document.documentElement.removeAttribute("data-hold-catalog");
          document.documentElement.removeAttribute("data-catalog-committed");
          delete window.__cleanupDisconnectCatalogHook;
        };
        IDBDatabase.prototype.transaction = function (...args) {
          const result = transaction.apply(this, args);
          if (
            args[0] === "catalog" &&
            args[1] === "readwrite" &&
            document.documentElement.hasAttribute("data-hold-catalog")
          ) {
            document.documentElement.removeAttribute("data-hold-catalog");
            restore();
            result.addEventListener("complete", (event) => {
              if (!event.isTrusted) return;
              event.stopImmediatePropagation();
              document.documentElement.setAttribute("data-catalog-committed", "");
              document.addEventListener(
                "release-catalog",
                () => result.dispatchEvent(new Event("complete")),
                { once: true },
              );
            });
          }
          return result;
        };
        document.documentElement.setAttribute("data-hold-catalog", "");
        return null;
      });
      await disconnect.tap();
      await browser.locator("html[data-catalog-committed]").waitFor({ state: "attached" });
      await row(local).tap();
      const current = screen.getByRole("button", "Thread actions for Local work");
      await current.waitFor();
      await browser.evaluate(() => {
        document.dispatchEvent(new Event("release-catalog"));
        return null;
      });
      await row(remote).waitFor({ state: "hidden" });
      await app.screenshot("local-thread-after-disconnection");
      expect(await current.isVisible()).toBe(true);
    } finally {
      try {
        await browser.evaluate(() => {
          window.__cleanupDisconnectCatalogHook?.();
          return null;
        });
      } finally {
        try {
          if (paired) {
            await app.open("/settings/connections");
            await screen.getByRole("button", "List", { exact: true }).tap();
            await moreActions.tap();
            await screen.getByRole("menuitem", "Remove from this device…").tap();
            await screen.getByRole("button", "Confirm").tap();
            await expect(moreActions).toBeHidden({ timeout: 30_000 });
          }
        } finally {
          await second.stop();
        }
      }
    }
  },
);
