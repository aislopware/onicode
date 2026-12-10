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
    "rejects vi.importActual for shiki",
    `
      const actual = await vi.importActual("shiki");
    `,
  );
});
