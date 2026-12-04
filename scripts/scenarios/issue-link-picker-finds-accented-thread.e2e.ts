import { expect } from "e2e";

import { stubIssueDetail } from "./issue-link-picker-fixture.ts";
import { test, WEB } from "./onicode.ts";

test(
  "The issue link picker finds a thread title without its accent",
  WEB,
  async ({ onicode, app, browser, screen }) => {
    const project = await onicode.project("demo");
    await onicode.thread({ project, title: "Café planning", messages: ["first"] });
    const restoreIssueDetail = await stubIssueDetail(browser);
    try {
      await onicode.open("/issues?selectedProjectId=demo&tracker=github&scope=example/demo&key=42");
      await screen.getByText("Publish the release notes", { exact: true }).waitFor();
      await screen.getByRole("button", "Link to thread", { exact: true }).tap();
      const dialog = screen.getByRole("dialog", "Link issue to a thread");
      const thread = dialog.getByText("Café planning", { exact: true });
      await thread.waitFor();
      await dialog.getByPlaceholder("Search threads or projects…").fill("cafe");
      await app.screenshot("issue-link-thread-search");
      expect(await thread.isVisible(), "Searching for cafe keeps Café planning available").toBe(
        true,
      );
    } finally {
      await restoreIssueDetail();
    }
  },
);
