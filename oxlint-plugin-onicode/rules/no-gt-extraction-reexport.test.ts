import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const harness = createOxlintRuleHarness("onicode/no-gt-extraction-reexport");

describe("onicode/no-gt-extraction-reexport", () => {
  harness.valid(
    "allows direct imports, calling useGT in a component, type-only re-exports, and non-extraction re-exports",
    `
      import { useGT } from "gt-react";
      export { useLocale } from "gt-react";
      export type { T } from "gt-react";
      export function Greeting() {
        const t = useGT();
        return t("Hello");
      }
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

  harness.invalid(
    "rejects two-step local re-export including hoisted export",
    `
      export { useGT };
      import { useGT } from "gt-react";
    `,
  );

  harness.invalid(
    "rejects export const alias of GT extraction API",
    `
      import { useGT } from "gt-react";
      export const t = useGT;
    `,
  );

  harness.invalid(
    "rejects export default of GT extraction API",
    `
      import { msg } from "gt-i18n";
      export default msg;
    `,
  );

  harness.invalid(
    "rejects namespace import re-export from gt-react",
    `
      import * as GT from "gt-react";
      export { GT };
    `,
  );
});
