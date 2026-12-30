import { expect } from "e2e";

import { withProposedPlan } from "./proposed-plan-fixture.ts";
import { test, WEB } from "./onicode.ts";

const PLAN = "Release plan\n============\n\nSummary\n-------\n\nRun a smoke check.";

test(
  "A proposed plan omits its underlined Summary heading",
  WEB,
  async ({ onicode, app, screen }) => {
    await withProposedPlan(onicode, app.baseUrl ?? "", PLAN, async () => {
      await screen.getByText("Run a smoke check.", { exact: true }).waitFor();
      await app.screenshot("underlined-plan-summary");
      await expect(screen.getByRole("heading", "Summary", { exact: true })).toHaveCount(0);
    });
  },
);
