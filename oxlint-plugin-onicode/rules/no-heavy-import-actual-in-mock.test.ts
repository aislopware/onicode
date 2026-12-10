import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const harness = createOxlintRuleHarness("onicode/no-heavy-import-actual-in-mock", {
  filename: "fixture.test.ts",
});

describe("onicode/no-heavy-import-actual-in-mock", () => {
  harness.valid(
    "allows direct stub mocks of shiki and importActual of lightweight modules",
    `
      vi.mock("shiki", () => ({ createHighlighter: vi.fn() }));
      vi.mock("./foo", async (importOriginal) => ({ ...(await importOriginal()) }));
    `,
  );

  harness.invalid(
    "rejects importOriginal inside vi.mock for @pierre/diffs",
    `
      vi.mock("@pierre/diffs/react", async (importOriginal) => ({
        ...(await importOriginal()),
        CodeView: () => null,
      }));
    `,
  );

  harness.invalid(
    "rejects vi.importActual for shiki including template literal",
    `
      const actual = await vi.importActual(\`shiki\`);
    `,
  );

  harness.invalid(
    "rejects 1-arg automock vi.mock('shiki')",
    `
      vi.mock("shiki");
    `,
  );

  harness.invalid(
    "rejects spy options object on vi.mock('shiki', { spy: true })",
    `
      vi.mock("shiki", { spy: true });
    `,
  );

  harness.invalid(
    "rejects vi.doMock with import() target and dynamic import inside factory",
    `
      vi.doMock(import("shiki"), async () => ({ ...(await import("shiki")) }));
    `,
  );
});
