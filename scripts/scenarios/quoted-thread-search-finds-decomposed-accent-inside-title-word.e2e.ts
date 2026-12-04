import { expect } from "e2e";

import { test, WEB } from "./onicode.ts";

test(
  "Quoted thread search finds the same title with an accent inside a word",
  WEB,
  async ({ onicode, app, screen }) => {
    const project = await onicode.project("demo");
    await onicode.open("/");
    await screen.getByRole("button", "New thread in demo", { exact: true }).first().waitFor();
    const composed = "Open résumé";
    const decomposed = "Open re\u0301sume\u0301";
    await onicode.thread({ project, title: decomposed, messages: ["Start"] });
    const thread = await onicode.thread({ project, title: composed, messages: ["Start"] });
    await onicode.open(thread);

    const search = screen.getByRole("combobox", "Search threads");
    try {
      await search.fill(`"${decomposed}"`);
      const results = screen.getByRole("listbox", "Thread search results");
      await results.getByText(composed, { exact: true }).waitFor();
      await app.screenshot("quoted-title-results");
      await expect(results.getByText(decomposed, { exact: true })).toBeVisible();
    } finally {
      await search.fill("");
    }
  },
);
