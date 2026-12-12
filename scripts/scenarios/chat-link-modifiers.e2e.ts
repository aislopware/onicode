/// <reference lib="dom" />
import { expect } from "e2e";

import { readDesktopStack } from "../e2e.config.ts";
import { evaluateInMain } from "./desktop-main.ts";
import { runPromise, test, WEB } from "./onicode.ts";

const MESSAGE = "See [the docs](https://example.com/) for details.";

test(
  "Shift-click and Alt-click on a chat link stay with the system browser when links open in Onicode",
  WEB,
  async ({ onicode, app, browser, screen }) => {
    const { inspectPort } = await runPromise(readDesktopStack);
    // Capture shell.openExternal in the Electron main process so modified clicks never spawn a
    // real OS browser window while still proving they route externally instead of the in-app panel.
    await evaluateInMain<true>(
      inspectPort,
      `(() => {
        const { shell } = process.mainModule.require("electron");
        globalThis.__e2eOrigOpenExternal = shell.openExternal.bind(shell);
        globalThis.__e2eExternalUrls = [];
        shell.openExternal = async (url) => {
          globalThis.__e2eExternalUrls.push(String(url));
        };
        return true;
      })()`,
    );
    const readExternalUrls = () =>
      evaluateInMain<ReadonlyArray<string>>(
        inspectPort,
        `(() => [...(globalThis.__e2eExternalUrls ?? [])])()`,
      );

    try {
      const project = await onicode.project("demo");
      const thread = await onicode.thread({ project, title: "Docs", messages: [MESSAGE] });

      // Configure browserLinkTarget="app" through Electron's desktop settings bridge before opening
      // the thread so hydration loads the preference cleanly without leaking an init script.
      await onicode.open("/");
      await browser.evaluate(async () => {
        const bridge = (
          window as unknown as {
            desktopBridge?: {
              readonly setClientSettings: (
                settings: Readonly<Record<string, unknown>>,
              ) => Promise<unknown>;
            };
          }
        ).desktopBridge;
        if (bridge) {
          await bridge.setClientSettings({ browserLinkTarget: "app" });
        } else {
          localStorage.setItem(
            "onicode:client-settings:v1",
            JSON.stringify({ browserLinkTarget: "app" }),
          );
        }
        return null;
      });

      await onicode.open(thread);
      // A message sent through the CLI shows collapsed under its sender.
      await screen.getByRole("button", /^Agent See/).tap();
      const link = browser.locator('a[href="https://example.com/"]').last();
      const panel = browser.locator('[data-workspace-area="panel"]');

      // Records whether the app canceled each click. The app stops a click it takes, so listen in
      // the capture phase and read the result once its handler has run.
      await browser.evaluate(() => {
        document.documentElement.dataset.prevented = "";
        window.addEventListener(
          "click",
          (event) => {
            // oxlint-disable-next-line effecttsgo/global-timers -- This callback runs inside the browser.
            setTimeout(() => {
              document.documentElement.dataset.prevented += event.defaultPrevented ? "1" : "0";
            });
          },
          true,
        );
        return null;
      });

      for (const [index, key] of (["Shift", "Alt"] as const).entries()) {
        await browser.keyboard.down(key);
        try {
          await link.tap();
        } finally {
          await browser.keyboard.up(key);
        }
        await expect.poll(readExternalUrls).toHaveLength(index + 1);
        await expect(panel).toBeHidden();
        await app.screenshot(`${key.toLowerCase()}-click`);
      }

      await link.tap();
      await panel.waitFor({ state: "visible" });
      await app.screenshot("plain-click");

      const externalUrls = await readExternalUrls();
      expect(
        externalUrls,
        "Shift-click and Alt-click open externally; plain click opens the in-app preview",
      ).toEqual(["https://example.com/", "https://example.com/"]);

      // On Electron, Shift-click leaves default anchor navigation to setWindowOpenHandler (0),
      // while Alt-click calls preventDefault + IPC openExternal (1) to stop Chromium downloading
      // the page, and plain click calls preventDefault to open the in-app preview (1).
      const prevented = await browser.evaluate(
        () => document.documentElement.dataset.prevented ?? "",
      );
      expect(prevented).toBe("011");
    } finally {
      await browser
        .evaluate(async () => {
          const bridge = (
            window as unknown as {
              desktopBridge?: {
                readonly setClientSettings: (
                  settings: Readonly<Record<string, unknown>>,
                ) => Promise<unknown>;
              };
            }
          ).desktopBridge;
          await bridge?.setClientSettings({});
          return null;
        })
        .catch(() => undefined);
      await evaluateInMain<true>(
        inspectPort,
        `(() => {
          const { shell } = process.mainModule.require("electron");
          if (typeof globalThis.__e2eOrigOpenExternal === "function") {
            shell.openExternal = globalThis.__e2eOrigOpenExternal;
            delete globalThis.__e2eOrigOpenExternal;
          }
          delete globalThis.__e2eExternalUrls;
          return true;
        })()`,
      ).catch(() => undefined);
    }
  },
);
