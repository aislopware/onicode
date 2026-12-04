import { expect } from "e2e";

import { MOBILE, MOBILE_ONI_HOME } from "../e2e.config.ts";
import { makeState, runPromise } from "./onicode.ts";
import { IOS, test } from "./oni-mobile.ts";

test(
  "Opening a thread on iOS soon after its checkout failed shows the worktree setup failure",
  IOS,
  async ({ onicode, app, screen }) => {
    const project = await onicode.project("failed-checkout", {
      "onicode.json": JSON.stringify({ worktreeSparsePatternsPath: "missing-patterns.txt" }),
    });
    // A local simulator keeps the last run's pairing.
    await app.clearState().catch(() => {});
    // Load the app before the checkout fails: the server keeps a failed setup for 30 seconds.
    await onicode.open();
    // On an empty server HomeScreen shows "No threads yet" once the shell snapshot includes the
    // project; project filter pills only mount once at least one thread exists.
    await screen
      .getByText("No threads yet", { exact: false })
      .or(screen.getByText("failed-checkout", { exact: false }))
      .first()
      .waitFor({ timeout: 240_000 });
    const primary = makeState(MOBILE_ONI_HOME, { ONICODE_PORT: String(MOBILE.serverPort) });
    await runPromise(
      primary.cli(
        [
          "thread",
          "start",
          project,
          "Review the demo",
          "--worktree",
          "main",
          "--provider",
          "devReplay",
          "--model",
          "showcase",
          "--wait",
          "--json",
        ],
        [1],
      ),
    );
    const thread = screen.getByText("Review the demo", { exact: false }).first();
    const retry = screen.getByRole("button", "Retry workspace preparation");
    await thread.tap({ timeout: 10_000 });
    await retry.waitFor({ timeout: 10_000 }).catch(async () => {
      if (!(await screen.getByTestId("BackButton").isVisible())) {
        await thread.tap({ timeout: 5_000 }).catch(() => {});
      }
      await retry.waitFor({ timeout: 20_000 });
    });
    await app.screenshot("checkout-failure-on-open");
    await expect(screen.getByText("Worktree setup failed", { exact: false }).first()).toBeVisible();
  },
);
