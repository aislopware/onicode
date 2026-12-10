import { defineRule } from "@oxlint/plugins";

const MESSAGE =
  "Register display media capture through `displayMediaClaims.ts` instead of calling `setDisplayMediaRequestHandler` directly, so one handler owns every desktop capture claim.";

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow direct setDisplayMediaRequestHandler calls outside displayMediaClaims.ts.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        if (
          node.callee.type === "MemberExpression" &&
          !node.callee.computed &&
          node.callee.property.type === "Identifier" &&
          node.callee.property.name === "setDisplayMediaRequestHandler"
        ) {
          context.report({ node, message: MESSAGE });
        }
      },
    };
  },
});
