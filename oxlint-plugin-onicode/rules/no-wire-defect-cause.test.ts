import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const harness = createOxlintRuleHarness("onicode/no-wire-defect-cause", {
  filename: "packages/contracts/src/environment.ts",
});

describe("onicode/no-wire-defect-cause", () => {
  harness.valid(
    "allows structured bounded error fields without Schema.Defect()",
    `
      import * as Schema from "effect/Schema";
      export class DiagnosticsError extends Schema.TaggedError<DiagnosticsError>()(
        "DiagnosticsError",
        { message: Schema.String },
      ) {}
    `,
  );

  harness.invalid(
    "rejects Schema.Defect() inside a wire contract error",
    `
      import * as Schema from "effect/Schema";
      export class DiagnosticsError extends Schema.TaggedError<DiagnosticsError>()(
        "DiagnosticsError",
        { message: Schema.String, cause: Schema.optionalKey(Schema.Defect()) },
      ) {}
    `,
  );
});
