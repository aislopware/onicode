import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const harness = createOxlintRuleHarness("onicode/no-bare-body-portal", {
  filename: "fixture.tsx",
});

describe("onicode/no-bare-body-portal", () => {
  harness.valid(
    "allows createPortal with usePortalContainer",
    `
      import { createPortal } from "react-dom";
      export function Overlay() {
        const container = usePortalContainer();
        return createPortal(<div />, container);
      }
    `,
  );

  harness.invalid(
    "rejects createPortal into document.body",
    `
      import { createPortal } from "react-dom";
      export function Overlay() {
        return createPortal(<div />, document.body);
      }
    `,
  );
});
