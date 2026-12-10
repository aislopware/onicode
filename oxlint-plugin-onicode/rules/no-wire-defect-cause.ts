import { defineRule } from "@oxlint/plugins";

const MESSAGE =
  "Do not expose `Schema.Defect()` on wire-crossing contract errors: raw internal causes and stacks must not serialize over RPC. Log internal causes on the server and return a structured, bounded error message.";

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow adding Schema.Defect() fields to wire-crossing schemas in packages/contracts.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        if (
          node.callee.type === "MemberExpression" &&
          !node.callee.computed &&
          node.callee.object.type === "Identifier" &&
          node.callee.object.name === "Schema" &&
          node.callee.property.type === "Identifier" &&
          node.callee.property.name === "Defect"
        ) {
          context.report({ node, message: MESSAGE });
        }
      },
    };
  },
});
