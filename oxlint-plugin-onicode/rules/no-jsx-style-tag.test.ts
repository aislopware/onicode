import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const harness = createOxlintRuleHarness("onicode/no-jsx-style-tag", {
  filename: "fixture.tsx",
});

describe("onicode/no-jsx-style-tag", () => {
  harness.valid(
    "allows normal JSX elements",
    `
      export const View = () => <div className="p-2" />;
    `,
  );

  harness.invalid(
    "rejects inline <style> JSX tags",
    `
      export const View = () => <style>{".a { color: red; }"}</style>;
    `,
  );
});
