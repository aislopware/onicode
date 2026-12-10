import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const harness = createOxlintRuleHarness("onicode/scenario-conventions", {
  filename: "scripts/scenarios/demo.e2e.ts",
});

describe("onicode/scenario-conventions", () => {
  harness.valid(
    "allows a single deterministic test() with no retries",
    `
      test("opens thread", async ({ page }) => {
        await expect(page.getByRole("main")).toBeVisible();
      });
    `,
  );

  harness.invalid(
    "rejects multiple test() blocks in one scenario file",
    `
      test("first", async () => {});
      test("second", async () => {});
    `,
  );

  harness.invalid(
    "rejects agent.act and agent.assert",
    `
      test("ai step", async ({ agent }) => {
        await agent.act("click send");
      });
    `,
  );

  harness.invalid(
    "rejects positive retries",
    `
      test("flaky", { retries: 2 }, async () => {});
    `,
  );
});
