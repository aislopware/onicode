import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const harness = createOxlintRuleHarness("onicode/require-script-import-meta-main", {
  filename: "scripts/sample.ts",
});

describe("onicode/require-script-import-meta-main", () => {
  harness.valid(
    "allows NodeRuntime.runMain guarded by if (import.meta.main), short-circuit &&, parenthesized condition, or deferred inside helper functions",
    `
      if (import.meta.main) {
        Command.run(cmd, { version: "0.0.0" }).pipe(NodeRuntime.runMain);
      }
      if ((import.meta.main) && process.env.RUN !== "0") {
        Command.run(cmd, { version: "0.0.0" }).pipe(NodeRuntime.runMain);
      }
      import.meta.main && Command.run(cmd, { version: "0.0.0" }).pipe(NodeRuntime.runMain);
      export function runCli() {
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

  harness.invalid(
    "rejects NodeRuntime.runMain in else branch of import.meta.main",
    `
      if (import.meta.main) {
        // noop
      } else {
        Command.run(cmd, { version: "0.0.0" }).pipe(NodeRuntime.runMain);
      }
    `,
  );

  harness.invalid(
    "rejects NodeRuntime.runMain in top-level IIFE",
    `
      (() => {
        Command.run(cmd, { version: "0.0.0" }).pipe(NodeRuntime.runMain);
      })();
    `,
  );
});
