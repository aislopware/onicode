import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { ONICODE_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./onicode.ts";

test(
  "Going back from an unsent draft reveals the reopened thread in the sidebar",
  WEB,
  async ({ onicode, app, browser, screen }) => {
    const project = await onicode.project("first-project");
    await onicode.project("other-project");
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(ONICODE_HOME, app.baseUrl);
        yield* client.subscribeServerConfig({}).pipe(
          Stream.filter((event) => {
            const providers =
              event.type === "snapshot"
                ? event.config.providers
                : event.type === "providerStatuses"
                  ? event.payload.providers
                  : [];
            return providers.some(
              (provider) =>
                provider.instanceId === "devReplay" &&
                provider.models.some((model) => model.slug === "multi-turn"),
            );
          }),
          Stream.runHead,
        );
      }).pipe(Effect.scoped, Effect.timeout("30 seconds")),
    );
    const thread = await onicode.thread({
      project,
      title: "First project conversation",
      messages: ["Resume earlier work"],
    });
    await onicode.open(thread);

    const threadRow = browser.locator(`[data-sidebar-row$=":${thread.threadId}"]`);
    await threadRow.waitFor({ timeout: 120_000 });
    // Onicode has no sidebar home brand link; Shift+click on New thread opens an unsent draft directly.
    await browser.keyboard.down("Shift");
    try {
      await screen.getByRole("button", "New thread", { exact: true }).click();
    } finally {
      await browser.keyboard.up("Shift");
    }
    await browser.locator("[data-draft-project-trigger]").waitFor();

    const scopedCombobox = screen.getByRole("combobox", "Projects: other-project");
    try {
      await screen.getByRole("combobox", "Projects", { exact: true }).click();
      await screen.getByRole("option", "other-project", { exact: true }).click();
      await scopedCombobox.waitFor();
      await threadRow.waitFor({ state: "hidden" });

      await browser.back();
      await screen.getByText("Resume earlier work", { exact: true }).waitFor();
      await app.screenshot("thread-reopened-from-history");
      await expect(threadRow).toBeVisible();
    } finally {
      if (await scopedCombobox.isVisible().catch(() => false)) {
        await scopedCombobox.click();
        await screen.getByRole("option", "other-project", { exact: true }).click();
      }
    }
  },
);
