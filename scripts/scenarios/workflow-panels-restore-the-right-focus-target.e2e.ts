import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { ONICODE_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./onicode.ts";

test(
  "Workflow panels restore focus to the control that can reopen them",
  WEB,
  async ({ onicode, app, browser, screen }) => {
    await onicode.project("demo");
    const definition = await runPromise(
      Effect.map(Path.Path, (path) => path.join(ONICODE_HOME, "workflows/keyboard-report.ts")),
    );
    const previousWorkflowsEnabled = await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.makeDirectory(path.dirname(definition), { recursive: true });
        yield* fs.writeFileString(
          definition,
          `export default Onicode.workflow("keyboard-report", { version: 1, payload: Schema.Struct({}) },
          Effect.fn(function* () { yield* Onicode.subject("https://example.com/report"); yield* Onicode.title("Nightly report"); }));`,
        );
        const client = yield* rpcClient(ONICODE_HOME, app.baseUrl ?? "");
        const { workflowsEnabled } = (yield* client["server.getConfig"]({})).settings;
        yield* client["server.updateSettings"]({ patch: { workflowsEnabled: true } });
        yield* makeState(ONICODE_HOME).cli([
          "workflow",
          "start",
          "keyboard-report",
          "--key",
          "one",
        ]);
        return workflowsEnabled;
      }).pipe(Effect.scoped),
    );

    try {
      await onicode.open("/workflows");
      const tab = screen.getByRole("button", "Nightly report", { exact: true });
      await tab.waitFor();
      const toggle = screen.getByRole("button", "Toggle right panel");
      await screen.getByRole("button", "Definitions", { exact: true }).focus();
      await browser.keyboard.press("F6");
      await expect(browser.locator('[data-workspace-area="panel"] :focus')).toHaveCount(1);
      await browser.keyboard.press("ControlOrMeta+W");
      await expect(toggle).toBeFocused();
      await app.screenshot("wide-toggle-focused");

      const runs = screen.getByRole("navigation", "Workflow runs");
      const row = runs.getByRole("button", /Nightly report/);
      await row.focus();
      await browser.keyboard.press("Enter");
      await tab.waitFor();
      await tab.focus();
      await browser.keyboard.press("ControlOrMeta+W");
      await expect(row).toBeFocused();
      await app.screenshot("run-row-focused");

      await row.tap();
      await tab.waitFor();
      const subject = runs.getByRole("button", "example.com", { exact: true });
      const closePane = screen.getByRole("button", "Close the pane");
      for (const width of [1280, 1024]) {
        await browser.setViewport({ width, height: 800 });
        await subject.focus();
        await browser.keyboard.press("Enter");
        if (width === 1024) await subject.waitFor({ state: "hidden" });
        await closePane.focus();
        await browser.keyboard.press("Enter");
        await closePane.waitFor({ state: "hidden" });
        await expect(subject).toBeFocused();
        await app.screenshot(`subject-focused-${width}`);
      }

      await subject.tap();
      await closePane.focus();
      await browser.keyboard.press("ControlOrMeta+W");
      await closePane.waitFor({ state: "hidden" });
      await expect(toggle).toBeFocused();

      await browser.setViewport({ width: 650, height: 800 });
      await toggle.tap();
      await tab.focus();
      await browser.keyboard.press("ControlOrMeta+W");
      await tab.waitFor({ state: "hidden" });
      await expect(toggle).toBeFocused();
      await app.screenshot("after-closing-in-narrow-layout");
    } finally {
      await runPromise(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const client = yield* rpcClient(ONICODE_HOME, app.baseUrl ?? "");
          yield* client["server.updateSettings"]({
            patch: { workflowsEnabled: previousWorkflowsEnabled },
          });
          yield* fs.remove(definition, { force: true });
        }).pipe(Effect.scoped),
      );
    }
  },
);
