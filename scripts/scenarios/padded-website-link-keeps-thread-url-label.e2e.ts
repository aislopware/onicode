/// <reference lib="dom" />
import { expect } from "e2e";

import { environmentId, runPromise, test, WEB } from "./onicode.ts";

test(
  "Pasting a padded website link keeps its thread URL label",
  WEB,
  async ({ onicode, app, browser, screen }) => {
    const project = await onicode.project("demo");
    const linked = await onicode.thread({
      project,
      title: "Release checklist",
      messages: ["Draft the checklist"],
    });
    const target = await onicode.thread({ project, title: "Release notes", messages: ["Start"] });
    await onicode.open(target);
    const composer = screen.getByRole("textbox");
    await composer.tap();
    // The desktop renderer routes by hash, so the path carries no environment id.
    const environment = await runPromise(environmentId(app.baseUrl ?? ""));

    await browser.evaluate(
      ({ environmentId, threadId }: { environmentId: string; threadId: string }) => {
        const href = `<oni-thread://v2/${environmentId}/${encodeURIComponent(threadId)}>`;
        const clipboardData = new DataTransfer();
        clipboardData.setData(
          "text/plain",
          `See [${href}]( https://example.com "Example") and ${href}`,
        );
        const editor = document.activeElement;
        if (!editor?.matches('[contenteditable="true"]'))
          throw new Error("Composer is not focused");
        return editor.dispatchEvent(
          new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
        );
      },
      { environmentId: environment, threadId: linked.threadId },
    );

    const chip = composer.getByText("Release checklist", { exact: true });
    await chip.first().waitFor();
    await app.screenshot("pasted-website-link");
    await expect(chip).toHaveCount(1);
    await expect(composer.getByText(/\[<oni-thread:\/\/v2\//)).toBeVisible();
  },
);
