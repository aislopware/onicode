import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { unwrapExpression } from "../utils.ts";

const MESSAGE =
  "Guard `NodeRuntime.runMain` in scripts with `if (import.meta.main)` so tests can import exported helpers without executing the CLI.";

const containsImportMetaMain = (node: unknown): boolean => {
  const expr = unwrapExpression(node);
  if (Option.isNone(expr)) return false;
  if (
    expr.value.type === "MemberExpression" &&
    !expr.value.computed &&
    expr.value.object.type === "MetaProperty" &&
    expr.value.object.meta.name === "import" &&
    expr.value.object.property.name === "meta" &&
    expr.value.property.type === "Identifier" &&
    expr.value.property.name === "main"
  ) {
    return true;
  }
  if (expr.value.type === "LogicalExpression" && expr.value.operator === "&&") {
    return containsImportMetaMain(expr.value.left) || containsImportMetaMain(expr.value.right);
  }
  return false;
};

const isIifeFunction = (fn: ESTree.Function | ESTree.ArrowFunctionExpression): boolean => {
  let curr: ESTree.Node = fn;
  let parent = fn.parent;
  while (parent?.type === "ParenthesizedExpression") {
    curr = parent;
    parent = parent.parent;
  }
  return parent?.type === "CallExpression" && parent.callee === curr;
};

const isDeferredOrGuarded = (node: ESTree.Node): boolean => {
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
    if (
      current.type === "LogicalExpression" &&
      current.operator === "&&" &&
      current.right === prev &&
      containsImportMetaMain(current.left)
    ) {
      return true;
    }
    if (current.type === "FunctionDeclaration") {
      return true;
    }
    if (
      (current.type === "FunctionExpression" || current.type === "ArrowFunctionExpression") &&
      !isIifeFunction(current)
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
          !isDeferredOrGuarded(node)
        ) {
          context.report({ node, message: MESSAGE });
        }
      },
    };
  },
});
