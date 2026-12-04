/// <reference lib="dom" />
import { expect } from "e2e";

import { ONICODE_HOME } from "../e2e.config.ts";
import { startSecondEnvironment } from "./second-environment.ts";
import { run } from "./shell.ts";
import { runPromise, test, WEB } from "./onicode.ts";
import { ENVIRONMENT_LABEL } from "./start-app.ts";

test(
  "Opening the branch picker offline keeps branches available after reload",
  WEB,
  async ({ onicode, app, browser, screen }) => {
    await onicode.project("local-demo");
    // Read in a readwrite transaction so earlier app writes to the store have committed.
    const topicSaved = () =>
      browser.evaluate(async () => {
        const open = indexedDB.open("onicode:connection-runtime");
        await new Promise((resolve) => (open.onsuccess = resolve));
        const tx = open.result.transaction("vcs-refs", "readwrite");
        const all = tx.objectStore("vcs-refs").getAll();
        await new Promise((resolve) => (tx.oncomplete = resolve));
        open.result.close();
        return all.result.some((value) => String(value).includes('"name":"topic"'));
      });
    // Track online picker refresh RPCs so we never kill the remote server mid-revalidation
    // (the first picker open records the ref digest and briefly clears+re-saves `vcs-refs`).
    await browser.addInitScript(() => {
      const state = { refreshReplies: 0, inFlight: new Set<string>() };
      (window as unknown as { __vcsPickerSync?: typeof state }).__vcsPickerSync = state;
      const NativeWebSocket = window.WebSocket;
      window.WebSocket = class extends NativeWebSocket {
        constructor(...args: ConstructorParameters<typeof WebSocket>) {
          super(...args);
          this.addEventListener("message", (event) => {
            if (typeof event.data !== "string") return;
            for (const frame of [JSON.parse(event.data)].flat()) {
              if (frame?._tag !== "Exit") continue;
              const id = String(frame.requestId);
              if (state.inFlight.delete(`refresh:${id}`)) {
                state.refreshReplies += 1;
              } else {
                state.inFlight.delete(id);
              }
            }
          });
        }
        override send(data: Parameters<WebSocket["send"]>[0]) {
          if (typeof data === "string") {
            for (const frame of [JSON.parse(data)].flat()) {
              if (frame?.tag === "vcs.refreshStatus") {
                state.inFlight.add(`refresh:${frame.id}`);
              } else if (frame?.tag === "vcs.listRefs") {
                state.inFlight.add(String(frame.id));
              }
            }
          }
          super.send(data);
        }
      };
    });
    const secondHome = `${ONICODE_HOME}-second-environment`;
    const second = await startSecondEnvironment(secondHome);
    const moreActions = screen.getByRole("button", `More actions for ${ENVIRONMENT_LABEL}`);
    let paired = false;
    try {
      const { host, token } = second;
      const project = await second.state.project("remote-demo");
      await runPromise(run("git", ["branch", "topic"], { cwd: project }));

      await onicode.open("/settings/connections");
      await screen.getByRole("button", "Add environment").tap();
      const dialog = screen.getByRole("dialog");
      await dialog.getByPlaceholder("backend.example.com").fill(host);
      await dialog.getByPlaceholder("PAIRCODE").fill(token);
      await dialog.getByRole("button", "Add environment").tap();
      // The map is the default view; its rows carry no actions menu.
      await screen.getByRole("button", "List", { exact: true }).tap();
      await expect(moreActions).toBeVisible({ timeout: 60_000 });
      paired = true;

      await app.open("/");
      await browser.locator("[data-draft-project-trigger]").tap();
      await screen.getByRole("option", /^remote-demo\b/).tap();
      const picker = screen.getByRole("combobox", /^Branch: (From )?main/).first();
      await browser.locator('[aria-label="Branch: main"]:enabled:visible').first().waitFor();
      // Fresh refs render only after they are saved, so `topic` listed online means it is persisted.
      await picker.tap();
      await screen.getByRole("option", "topic", { exact: true }).waitFor();
      await browser.keyboard.press("Escape");
      // Wait for the picker's first local status refresh + any triggered ref reload to commit
      // before taking the remote server offline.
      await expect
        .poll(async () => {
          const settled = await browser.evaluate(() => {
            const sync = (
              window as unknown as {
                __vcsPickerSync?: { refreshReplies: number; inFlight: Set<string> };
              }
            ).__vcsPickerSync;
            return sync !== undefined && sync.refreshReplies > 0 && sync.inFlight.size === 0;
          });
          return settled && (await topicSaved());
        })
        .toBe(true);

      await second.stop();
      await screen
        .getByText(new RegExp(`^${ENVIRONMENT_LABEL} is (reconnecting|offline)$`))
        .waitFor();
      await browser.reload();
      await picker.tap();
      await screen.getByRole("option", "topic", { exact: true }).waitFor();
      await browser.keyboard.press("Escape");
      await topicSaved();
      await browser.reload();
      const branchControl = screen.getByRole("combobox", /^Branch:/).first();
      await branchControl.waitFor();

      await app.screenshot("branch-picker-after-reload-with-host-offline");
      await expect(branchControl).toBeEnabled();
      await branchControl.tap();
      await screen.getByRole("option", "topic", { exact: true }).waitFor();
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
  },
);
