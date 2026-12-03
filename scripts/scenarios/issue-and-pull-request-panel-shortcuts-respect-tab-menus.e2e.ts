/// <reference lib="dom" />
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { ONICODE_HOME } from "../e2e.config.ts";
import { test, WEB } from "./desktop.ts";
import { rpcClient, runPromise } from "./onicode.ts";

test(
  "The right-panel shortcuts leave issues and pull requests open behind their tab menus",
  WEB,
  async ({ onicode, desktop, app, browser }) => {
    const workspaceRoot = await onicode.project("demo");
    const projectId = await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(ONICODE_HOME, app.baseUrl ?? "");
        yield* client["server.upsertKeybinding"]({ key: "alt+w", command: "rightPanel.close" });
        const item = yield* client["orchestration.subscribeShell"]({}).pipe(Stream.runHead);
        if (item._tag !== "Some" || item.value.kind !== "snapshot") throw new Error("No snapshot");
        const project = item.value.snapshot.projects.find(
          (entry) => entry.workspaceRoot === workspaceRoot,
        );
        if (!project) throw new Error("The scenario project is missing");
        return project.id;
      }).pipe(Effect.scoped),
    );

    try {
      for (const [page, route] of [
        [
          "issue",
          `/issues?selectedProjectId=${projectId}&tracker=github&scope=example/demo&key=42`,
        ],
        [
          "pull-request",
          `/pull-requests?selectedProjectId=${projectId}&repository=example/demo&number=42`,
        ],
      ] as const) {
        await onicode.open(route);
        const tab = browser.locator('[data-active-tab="true"]');
        await tab.waitFor();
        await browser.evaluate(() => {
          const tab = document.querySelector('[data-active-tab="true"]');
          if (!tab) throw new Error("The right panel tab is missing");
          tab.dispatchEvent(
            new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }),
          );
          return null;
        });
        // Desktop context menus are native; wait on the main-process recorder instead of DOM menuitem.
        await expect
          .poll(() => desktop.contextMenu())
          .toEqual(expect.arrayContaining([expect.objectContaining({ label: "Close" })]));

        for (const [shortcut, command] of [
          ["Alt+w", "close"],
          ["ControlOrMeta+Alt+b", "toggle"],
        ] as const) {
          await browser.keyboard.press(shortcut);
          await app.screenshot(`${page}-tab-menu-after-${command}`);
          await expect(tab).toBeVisible();
        }
        await desktop.dismissContextMenus();
      }
    } finally {
      await desktop.dismissContextMenus();
      await runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(ONICODE_HOME, app.baseUrl ?? "");
          yield* client["server.removeKeybinding"]({ key: "alt+w", command: "rightPanel.close" });
        }).pipe(Effect.scoped),
      );
    }
  },
);
