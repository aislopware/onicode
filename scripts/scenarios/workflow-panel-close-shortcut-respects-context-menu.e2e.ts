/// <reference lib="dom" />
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { ONICODE_HOME } from "../e2e.config.ts";
import { test, WEB } from "./desktop.ts";
import { makeState, rpcClient, runPromise } from "./onicode.ts";

const DEFINITION = `export default Onicode.workflow("panel-demo", {
  version: 1, payload: Schema.Struct({}),
}, Effect.fn(function* () {
  yield* Onicode.title("Nightly check");
}));`;

test(
  "The right-panel shortcuts leave the run open while its tab menu has focus",
  WEB,
  async ({ onicode, desktop, app, browser, screen }) => {
    await onicode.project("demo");
    const definition = await runPromise(
      Effect.map(Path.Path, (path) => path.join(ONICODE_HOME, "workflows/panel-demo.ts")),
    );
    const previousWorkflowsEnabled = await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.makeDirectory(path.dirname(definition), { recursive: true });
        yield* fs.writeFileString(definition, DEFINITION);
        const client = yield* rpcClient(ONICODE_HOME, app.baseUrl ?? "");
        const { workflowsEnabled } = (yield* client["server.getConfig"]({})).settings;
        yield* client["server.updateSettings"]({ patch: { workflowsEnabled: true } });
        yield* client["server.upsertKeybinding"]({ key: "alt+w", command: "rightPanel.close" });
        return workflowsEnabled;
      }).pipe(Effect.scoped),
    );
    try {
      await runPromise(
        makeState(ONICODE_HOME).cli(["workflow", "start", "panel-demo", "--key", "nightly"]),
      );
      await onicode.open("/workflows");

      const run = screen.getByRole("heading", "Nightly check");
      await run.waitFor({ timeout: 30_000 });
      await screen.getByRole("button", "Nightly check", { exact: true }).waitFor();
      await browser.evaluate(() => {
        const tab = document.querySelector('[data-active-tab="true"]');
        if (!tab) throw new Error("The workflow tab is missing");
        const box = tab.getBoundingClientRect();
        tab.dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            button: 2,
            clientX: box.x + box.width / 2,
            clientY: box.y + box.height / 2,
          }),
        );
        return null;
      });
      // Desktop context menus are native; wait on the main-process recorder instead of DOM menuitem.
      await expect
        .poll(() => desktop.contextMenu())
        .toEqual(expect.arrayContaining([expect.objectContaining({ label: "Close" })]));
      for (const [shortcut, screenshot] of [
        ["Alt+w", "close-shortcut-with-run-menu-open"],
        ["ControlOrMeta+Alt+b", "toggle-shortcut-with-run-menu-open"],
      ] as const) {
        await browser.keyboard.press(shortcut);
        await app.screenshot(screenshot);
        await expect(run).toBeVisible();
      }
    } finally {
      await desktop.dismissContextMenus();
      await runPromise(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const client = yield* rpcClient(ONICODE_HOME, app.baseUrl ?? "");
          yield* client["server.removeKeybinding"]({ key: "alt+w", command: "rightPanel.close" });
          yield* client["server.updateSettings"]({
            patch: { workflowsEnabled: previousWorkflowsEnabled },
          });
          yield* fs.remove(definition, { force: true });
        }).pipe(Effect.scoped),
      );
    }
  },
);
