import { defineRule, type ESTree } from "@oxlint/plugins";

const MESSAGE =
  "Portal into `usePortalContainer()` instead of `document.body` so pop-out windows render portals into their own document.";

const isDocumentBody = (node: ESTree.Node | null | undefined) =>
  node?.type === "MemberExpression" &&
  !node.computed &&
  node.object.type === "Identifier" &&
  node.object.name === "document" &&
  node.property.type === "Identifier" &&
  node.property.name === "body";

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Disallow bare createPortal(..., document.body) in web source.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const isCreatePortal =
          (node.callee.type === "Identifier" && node.callee.name === "createPortal") ||
          (node.callee.type === "MemberExpression" &&
            !node.callee.computed &&
            node.callee.property.type === "Identifier" &&
            node.callee.property.name === "createPortal");
        if (!isCreatePortal) return;
        const container = node.arguments[1];
        if (container && isDocumentBody(container)) {
          context.report({ node: container, message: MESSAGE });
        }
      },
    };
  },
});
