/// <reference lib="dom" />
import { expect } from "e2e";

import { ONICODE_HOME, readDesktopStack } from "../e2e.config.ts";
import { evaluateInMain } from "./desktop-main.ts";
import { runPromise, test, WEB } from "./onicode.ts";
import { startSecondEnvironment } from "./second-environment.ts";
import { ENVIRONMENT_LABEL } from "./start-app.ts";

const SET_CATALOG_CHANNEL = "desktop:set-connection-catalog";

test(
  "Disconnecting an offline server keeps a thread opened on another server",
  WEB,
  async ({ onicode, app, browser, screen }) => {
    const { inspectPort } = await runPromise(readDesktopStack);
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
      // Desktop persists the connection catalog over Electron IPC rather than IndexedDB.
      // Hold the single disconnect save reply after commit so we can switch threads mid-disconnect.
      await evaluateInMain<true>(
        inspectPort,
        `(() => {
          const { ipcMain } = process.mainModule.require("electron");
          const channel = ${JSON.stringify(SET_CATALOG_CHANNEL)};
          const orig = ipcMain._invokeHandlers.get(channel);
          if (typeof orig !== "function") throw new Error("Missing set-connection-catalog handler.");
          globalThis.__e2eOrigSetCatalog = orig;
          globalThis.__e2eCatalogCommitted = false;
          globalThis.__e2eReleaseCatalog = undefined;
          ipcMain.removeHandler(channel);
          ipcMain.handle(channel, async (event, ...args) => {
            ipcMain.removeHandler(channel);
            ipcMain.handle(channel, orig);
            delete globalThis.__e2eOrigSetCatalog;
            const result = await orig(event, ...args);
            await new Promise((resolve) => {
              globalThis.__e2eReleaseCatalog = resolve;
              globalThis.__e2eCatalogCommitted = true;
            });
            return result;
          });
          return true;
        })()`,
      );
      await disconnect.tap();
      await expect
        .poll(() =>
          evaluateInMain<boolean>(inspectPort, `Boolean(globalThis.__e2eCatalogCommitted)`),
        )
        .toBe(true);
      await row(local).tap();
      const current = screen.getByRole("button", "Thread actions for Local work");
      await current.waitFor();
      await evaluateInMain<true>(
        inspectPort,
        `(() => {
          globalThis.__e2eReleaseCatalog?.();
          delete globalThis.__e2eReleaseCatalog;
          return true;
        })()`,
      );
      await row(remote).waitFor({ state: "hidden" });
      await app.screenshot("local-thread-after-disconnection");
      expect(await current.isVisible()).toBe(true);
    } finally {
      try {
        await evaluateInMain<true>(
          inspectPort,
          `(() => {
            const { ipcMain } = process.mainModule.require("electron");
            const channel = ${JSON.stringify(SET_CATALOG_CHANNEL)};
            if (typeof globalThis.__e2eOrigSetCatalog === "function") {
              ipcMain.removeHandler(channel);
              ipcMain.handle(channel, globalThis.__e2eOrigSetCatalog);
              delete globalThis.__e2eOrigSetCatalog;
            }
            globalThis.__e2eReleaseCatalog?.();
            delete globalThis.__e2eReleaseCatalog;
            delete globalThis.__e2eCatalogCommitted;
            return true;
          })()`,
        ).catch(() => undefined);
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
