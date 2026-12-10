import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const harness = createOxlintRuleHarness("onicode/require-script-import-meta-main", {
  filename: "scripts/sample.ts",
});

describe("onicode/require-script-import-meta-main", () => {
  harness.valid(
    "allows NodeRuntime.runMain guarded by if (import.meta.main)",
    `
      if (import.meta.main) {
        Command.run(cmd, { version: "0.0.0" }).pipe(NodeRuntime.runMain);
      }
    `,
  );

  harness.invalid(
    "rejects unguarded top-level NodeRuntime.runMain",
    `
      Command.run(cmd, { version: "0.0.0" }).pipe(NodeRuntime.runMain);
    `,
  );
});
