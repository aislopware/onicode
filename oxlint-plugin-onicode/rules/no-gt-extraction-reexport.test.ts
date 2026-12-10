import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const harness = createOxlintRuleHarness("onicode/no-gt-extraction-reexport");

describe("onicode/no-gt-extraction-reexport", () => {
  harness.valid(
    "allows direct imports and non-extraction re-exports",
    `
      import { useGT } from "gt-react";
      export { useLocale } from "gt-react";
      export const x = useGT;
    `,
  );

  harness.invalid(
    "rejects named re-export of GT extraction APIs",
    `
      export { msg, T } from "gt-react";
    `,
  );

  harness.invalid(
    "rejects star re-export from gt-i18n",
    `
      export * from "gt-i18n";
    `,
  );
});
