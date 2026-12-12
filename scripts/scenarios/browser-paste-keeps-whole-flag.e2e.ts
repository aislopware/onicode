/// <reference lib="dom" />
// The DOM lib types the function this scenario runs in the page.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- one fixture page for the server's browser to load
import * as NodeHttp from "node:http";

import { expect } from "e2e";

import { ONICODE_HOME } from "../e2e.config.ts";
import { test, WEB } from "./onicode.ts";
import { startSecondEnvironment } from "./second-environment.ts";
import { ENVIRONMENT_LABEL } from "./start-app.ts";

// A page-wide field that shows, and titles the tab with, how its text ends.
const PAGE = `<!doctype html>
<title>Paste page</title>
<body style="margin:0;height:100vh;font:48px sans-serif">
  <p id="end" style="margin:24px">Paste here</p>
  <textarea autofocus style="position:fixed;inset:0;opacity:0"
    oninput="document.title = document.getElementById('end').textContent = 'Ends in ' + this.value.slice(-2)"></textarea>
</body>`;

test(
  "A long paste into the Browser does not end in half a flag",
  WEB,
  async ({ onicode, app, browser, screen }) => {
    const server = NodeHttp.createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(PAGE);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    // Desktop renders local browser tabs in Electron <webview>; pairing a headless second
    // environment exercises the server browser surface (`ServerBrowser.ts`) end-to-end.
    await onicode.project("local");
    const secondHome = `${ONICODE_HOME}-second-environment`;
    const second = await startSecondEnvironment(secondHome);
    const moreActions = screen.getByRole("button", `More actions for ${ENVIRONMENT_LABEL}`);
    let paired = false;
    try {
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("No page port.");
      const remoteProject = await second.state.project("demo");
      await second.state.thread({
        project: remoteProject,
        title: "Paste check",
        messages: ["first"],
      });

      await onicode.open("/settings/connections");
      await screen.getByRole("button", "Add environment").tap();
      const pairDialog = screen.getByRole("dialog", "Add Environment");
      await pairDialog.getByRole("textbox", "Host").fill(second.host);
      await pairDialog.getByRole("textbox", "Pairing code").fill(second.token);
      await pairDialog.getByRole("button", "Add environment").tap();
      await screen.getByRole("button", "List", { exact: true }).tap();
      await expect(moreActions).toBeVisible({ timeout: 60_000 });
      paired = true;
      await screen.getByRole("region", "Settings content").getByRole("button", "Close").tap();

      const sidebar = screen.getByRole("navigation", "Threads");
      const remoteRow = sidebar.getByRole("button", /^Paste check, /);
      await expect(remoteRow).toBeVisible({ timeout: 60_000 });
      await remoteRow.tap();
      await expect(
        screen.getByRole("region", "Conversation").getByText("first fixture turn complete"),
      ).toBeVisible();

      await screen.getByRole("button", "Toggle right panel").tap();
      await screen.getByRole("button", "Browser B").tap();
      await screen
        .getByRole("textbox", "Search or enter URL")
        .fill(`http://127.0.0.1:${address.port}/`);
      await browser.keyboard.press("Enter");
      await expect(screen.getByText("Paste page")).toBeVisible({ timeout: 30_000 });

      // Desktop opens remote tabs in Electron's webview via the tunnel by default; move it
      // to the remote environment's server browser so `ServerBrowser.ts` handles the paste.
      await screen.getByRole("button", "Preview menu").tap();
      await screen.getByRole("menuitem", `Open in ${ENVIRONMENT_LABEL}'s browser`).tap();

      // The page draws on the canvas beside its input proxy once the first frame is painted.
      const serverCanvas = browser.locator(
        'canvas:has(~ textarea[aria-label="Browser page"]:enabled)',
      );
      await serverCanvas.waitFor({ timeout: 30_000 });
      await expect(screen.getByText("Paste page")).toBeVisible({ timeout: 30_000 });
      await serverCanvas.tap();
      // The paste's 10,000-unit cap falls between the flag's two regional indicators.
      await browser.evaluate(() => {
        const clipboardData = new DataTransfer();
        clipboardData.setData("text/plain", `${"a".repeat(9_998)}🇺🇸`);
        document
          .querySelector('textarea[aria-label="Browser page"]')
          ?.dispatchEvent(
            new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
          );
        return null;
      });
      try {
        await expect(screen.getByText("Ends in aa")).toBeVisible({ timeout: 15_000 });
      } finally {
        await app.screenshot("browser-paste-flag");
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
