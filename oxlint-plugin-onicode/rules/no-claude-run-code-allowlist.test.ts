import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const harness = createOxlintRuleHarness("onicode/no-claude-run-code-allowlist");

describe("onicode/no-claude-run-code-allowlist", () => {
  harness.valid(
    "allows read-only tools, standalone constants, and denylist structures",
    `
      export const CLAUDE_RUN_CODE_TOOL = \`mcp__onicode__\${RUN_CODE_TOOL_NAME}\`;
      export const ALLOWED = ["mcp__onicode__oni_thread_read"];
      export const DISALLOWED = ["mcp__onicode__run_code"] as const;
      export const DENIED_SET = new Set(["mcp__onicode__run_code"]);
      export const FROZEN_BLOCKLIST = Object.freeze(["mcp__onicode__*"]);
      const cfg = { disallowedTools: ["mcp__onicode__run_code"] };
      cfg.disallowedTools.push("mcp__onicode__run_code");
    `,
  );

  harness.invalid(
    "rejects wildcard mcp__onicode__* and mcp__* in an array",
    `
      export const ALLOWED = ["mcp__onicode__*"];
      export const ALL = ["mcp__*"];
    `,
  );

  harness.invalid(
    "rejects CLAUDE_RUN_CODE_TOOL, template literals, as const, and .concat/.push",
    `
      export const A = [CLAUDE_RUN_CODE_TOOL];
      export const B = [\`mcp__onicode__\${RUN_CODE_TOOL_NAME}\`];
      export const C = ["mcp__onicode__run_code" as const];
      const allowed: string[] = [];
      allowed.push("mcp__onicode__run_code");
      const more = allowed.concat("mcp__onicode__run_*");
    `,
  );
});
