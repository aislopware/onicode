/// <reference lib="dom" />
// @effect-diagnostics-next-line nodeBuiltinImport:off - one fixture page for the server's browser to load
import * as NodeHttp from "node:http";

import { expect } from "e2e";

import { ONICODE_HOME } from "../e2e.config.ts";
import { environmentId, runPromise, test, WEB } from "./onicode.ts";
import { startSecondEnvironment } from "./second-environment.ts";
import { ENVIRONMENT_LABEL } from "./start-app.ts";

// A click opens an alert whose 4,000-character cap falls between the halves of the emoji.
const PAGE = `<!doctype html>
<title>Dialog page</title>
<body style="margin:0;height:100vh"
  onpointerdown="setTimeout(function () { alert('Delete row?' + ' '.repeat(3988) + '😀'); })">
  Click for a dialog
</body>`;

test(
  "A long Browser dialog message does not end in a broken character",
  WEB,
  async ({ onicode, app, browser, screen }) => {
    const server = NodeHttp.createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(PAGE);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    // Desktop renders local browser tabs in Electron <webview>; pairing a headless second
    // environment exercises the server browser surface (`ServerBrowser.ts`) end-to-end.
    const secondHome = `${ONICODE_HOME}-second-environment`;
    const second = await startSecondEnvironment(secondHome);
    const moreActions = screen.getByRole("button", `More actions for ${ENVIRONMENT_LABEL}`);
    let paired = false;
    try {
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("No page port.");
      const { host, token } = second;
      const remoteProject = await second.state.project("demo");
      const remoteThread = await second.state.thread({
        project: remoteProject,
        title: "Dialog check",
        messages: ["first"],
      });
      const remoteEnvId = await runPromise(environmentId(host));

      await onicode.open();
      await app.open("/settings/connections");
      await screen.getByRole("button", "Add environment").tap();
      const pairDialog = screen.getByRole("dialog");
      await pairDialog.getByPlaceholder("backend.example.com").fill(host);
      await pairDialog.getByPlaceholder("PAIRCODE").fill(token);
      await pairDialog.getByRole("button", "Add environment").tap();
      await screen.getByRole("button", "List", { exact: true }).tap();
      await expect(moreActions).toBeVisible({ timeout: 60_000 });
      paired = true;

      await app.open(`/${remoteEnvId}/${remoteThread}`);
      await screen.getByRole("button", "Toggle right panel").tap();
      await screen.getByRole("button", "Browser B").tap();
      await screen
        .getByRole("textbox", "Search or enter URL")
        .fill(`http://127.0.0.1:${address.port}/`);
      await browser.keyboard.press("Enter");
      await expect(screen.getByText("Dialog page")).toBeVisible({ timeout: 30_000 });

      // The page draws on the canvas beside its input proxy.
      await browser.locator('canvas:has(~ textarea[aria-label="Browser page"])').tap();
      const browserDialog = screen.getByRole("dialog", "Browser dialog");
      await browserDialog.getByText(/^Delete row\?/).waitFor({ timeout: 15_000 });
      try {
        // Half an emoji stays a lone surrogate in the DOM, which a text match reads past.
        const message = await browser.evaluate(
          () => document.querySelector('[aria-label="Browser dialog"] p')?.textContent ?? "",
        );
        expect(message.startsWith("Delete row?") && message.isWellFormed()).toBe(true);
      } finally {
        await app.screenshot("browser-dialog");
        await browserDialog
          .getByRole("button", "OK", { exact: true })
          .tap()
          .catch(() => {});
      }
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
        await new Promise((resolve) => server.close(resolve));
      }
    }
  },
);
