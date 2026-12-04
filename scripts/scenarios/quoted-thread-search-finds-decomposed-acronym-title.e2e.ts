import { expect } from "e2e";

import { test, WEB } from "./onicode.ts";

test(
  "Quoted thread search finds an acronym before an accented title word",
  WEB,
  async ({ onicode, app, screen }) => {
    const project = await onicode.project("demo");
    const composed = "Open APIÉditeur";
    const decomposed = "Open APIE\u0301diteur";
    const shouted = "Open APIE\u0301DITEUR";
    await onicode.thread({ project, title: shouted, messages: ["Start"] });
    await onicode.thread({ project, title: decomposed, messages: ["Start"] });
    const thread = await onicode.thread({ project, title: composed, messages: ["Start"] });
    await onicode.open(thread);

    const search = screen.getByRole("combobox", "Search threads");
    try {
      await search.fill('"open api"');
      const results = screen.getByRole("listbox", "Thread search results");
      await results.getByText(composed, { exact: true }).waitFor();
      await app.screenshot("quoted-acronym-title-results");
      await expect(results.getByText(decomposed, { exact: true })).toBeVisible();
      await expect(results.getByText(shouted, { exact: true })).toBeHidden();
    } finally {
      await search.fill("");
    }
  },
);
