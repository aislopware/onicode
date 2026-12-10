import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const harness = createOxlintRuleHarness("onicode/no-bare-body-portal", {
  filename: "fixture.tsx",
});

describe("onicode/no-bare-body-portal", () => {
  harness.valid(
    "allows createPortal with usePortalContainer or fallback to document.body",
    `
      import { createPortal } from "react-dom";
      export function Overlay() {
        const container = usePortalContainer();
        return createPortal(<div />, container ?? document.body);
      }
    `,
  );

  harness.invalid(
    "rejects createPortal into bare document.body",
    `
      import { createPortal } from "react-dom";
      export function Overlay() {
        return createPortal(<div />, document.body);
      }
    `,
  );

  harness.invalid(
    "rejects createPortal into asserted window.document.body",
    `
      import ReactDOM from "react-dom";
      export function Overlay() {
        return ReactDOM.createPortal(<div />, window.document.body as HTMLElement);
      }
    `,
  );
});
