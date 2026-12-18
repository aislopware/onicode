// oxlint-disable effecttsgo/node-builtin-import -- The scenario waits as long as a person typing.
import * as NodeTimersPromises from "node:timers/promises";

import { expect } from "e2e";

import { test, WEB } from "./onicode.ts";

// Longer than the thread state's cold 404 retries, which take about four seconds.
const TYPING_MS = 10_000;

test(
  "A new thread shows its first run when the message is sent long after the draft opened",
  WEB,
  async ({ onicode, app, screen }) => {
    await onicode.project("demo", { "src/math.ts": "export const sum = 1 + 1;\n" });
    await onicode.open();

    const composer = screen.getByRole("textbox");
    await composer.fill("Give me a short tour");
    await NodeTimersPromises.setTimeout(TYPING_MS);
    await composer.press("Enter");

    await NodeTimersPromises.setTimeout(3_000);
    await app.screenshot("first-run");
    await expect(
      screen.getByText("The project has a single math module", { exact: false }),
    ).toBeVisible();
  },
);
