import { expect } from "e2e";

import { test, WEB } from "./onicode.ts";

test("Thread search starts snippets with a whole emoji", WEB, async ({ onicode, app, screen }) => {
  const project = await onicode.project("demo");
  const thread = await onicode.thread({ project, title: "Weekly notes", messages: ["Start"] });
  await onicode.open(thread);

  const composer = screen.getByRole("textbox");
  await composer.fill(`x${"👩‍💻".repeat(6)}--needlesample`);
  await composer.press("Enter");
  await screen.getByText("second fixture turn complete", { exact: false }).waitFor();

  const search = screen.getByRole("combobox", "Search threads");
  try {
    await search.fill("needlesample");
    const results = screen.getByRole("listbox", "Thread search results");
    await results.getByText("needlesample", { exact: true }).waitFor();
    await app.screenshot("thread-search-snippet");
    await expect(results).toContainText(`…${"👩‍💻".repeat(4)}--needlesample`);
  } finally {
    await search.fill("").catch(() => {});
  }
});
