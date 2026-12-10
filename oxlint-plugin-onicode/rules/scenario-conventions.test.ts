import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const harness = createOxlintRuleHarness("onicode/scenario-conventions", {
  filename: "scripts/scenarios/demo.e2e.ts",
});

describe("onicode/scenario-conventions", () => {
  harness.valid(
    "allows a single deterministic test(), runtime test.skip(cond), retries: 0, and non-Playwright retries",
    `
      test("opens thread", async ({ page }) => {
        test.skip(process.platform !== "linux", "linux only");
        const cfg = { retries: 3 };
        await expect(page.getByRole("main")).toBeVisible();
      });
    `,
  );

  harness.invalid(
    "rejects multiple test() or test.skip(title, fn) blocks",
    `
      test("first", async () => {});
      test.skip(\`second\`, async () => {});
    `,
  );

  harness.invalid(
    "rejects agent.act and ctx.agent.assert",
    `
      test("ai step", async (ctx) => {
        await ctx.agent.assert("visible");
      });
    `,
  );

  harness.invalid(
    "rejects test.describe.configure({ retries }) and conditional retries",
    `
      test.describe.configure({ retries: process.env.CI ? 2 : 0 });
      test("flaky", async () => {});
    `,
  );
});
