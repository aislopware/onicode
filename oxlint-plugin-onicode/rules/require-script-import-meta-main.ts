import { defineRule, type ESTree } from "@oxlint/plugins";

const MESSAGE =
  "Guard `NodeRuntime.runMain` in scripts with `if (import.meta.main)` so tests can import exported helpers without executing the CLI.";

const containsImportMetaMain = (node: ESTree.Node | null | undefined): boolean => {
  if (!node) return false;
  if (
    node.type === "MemberExpression" &&
    !node.computed &&
    node.object.type === "MetaProperty" &&
    node.object.meta.name === "import" &&
    node.object.property.name === "meta" &&
    node.property.type === "Identifier" &&
    node.property.name === "main"
  ) {
    return true;
  }
  if (node.type === "LogicalExpression" && node.operator === "&&") {
    return containsImportMetaMain(node.left) || containsImportMetaMain(node.right);
  }
  return false;
};

const isGuardedByImportMetaMain = (node: ESTree.Node): boolean => {
  let prev: ESTree.Node = node;
  let current: ESTree.Node | null | undefined = node.parent;
  while (current) {
    if (
      current.type === "IfStatement" &&
      current.consequent === prev &&
      containsImportMetaMain(current.test)
    ) {
      return true;
    }
    prev = current;
    current = current.parent;
  }
  return false;
};

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Require NodeRuntime.runMain in scripts to be guarded by if (import.meta.main).",
    },
  },
  create(context) {
    return {
      MemberExpression(node) {
        if (
          !node.computed &&
          node.object.type === "Identifier" &&
          node.object.name === "NodeRuntime" &&
          node.property.type === "Identifier" &&
          node.property.name === "runMain" &&
          !isGuardedByImportMetaMain(node)
        ) {
          context.report({ node, message: MESSAGE });
        }
      },
    };
  },
});
