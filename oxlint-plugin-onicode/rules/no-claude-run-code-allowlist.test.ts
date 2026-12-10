import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const harness = createOxlintRuleHarness("onicode/no-claude-run-code-allowlist");

describe("onicode/no-claude-run-code-allowlist", () => {
  harness.valid(
    "allows read-only onicode tools in allow-lists and standalone tool-name constants",
    `
      export const RUN_CODE = "mcp__onicode__run_code";
      export const ALLOWED = ["mcp__onicode__oni_thread_read"];
    `,
  );

  harness.invalid(
    "rejects wildcard mcp__onicode__* in an array",
    `
      export const ALLOWED = ["mcp__onicode__*"];
    `,
  );

  harness.invalid(
    "rejects mcp__onicode__run_code in an array",
    `
      export const ALLOWED = ["mcp__onicode__run_code"];
    `,
  );
});
