import { defineRule } from "@oxlint/plugins";

const FORBIDDEN_PATTERNS = new Set(["mcp__onicode__*", "mcp__onicode__run_code"]);

const MESSAGE =
  "Never allow-list `mcp__onicode__*` or `mcp__onicode__run_code` for Claude: `run_code` scripts require explicit approval and must never bypass the permission gate.";

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow adding mcp__onicode__* or mcp__onicode__run_code to Claude tool allow-lists.",
    },
  },
  create(context) {
    return {
      Literal(node) {
        if (typeof node.value !== "string" || !FORBIDDEN_PATTERNS.has(node.value)) return;
        const parent = node.parent;
        if (parent?.type === "ArrayExpression") {
          context.report({ node, message: MESSAGE });
        }
      },
    };
  },
});
