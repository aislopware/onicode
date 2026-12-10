import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, unwrapExpression } from "../utils.ts";

const FORBIDDEN_PATTERN_RE = /^mcp__(?:\*|onicode(?:__\*|__run_code(?:\(|$)|__run_\*))$/u;
const DENYLIST_NAME_RE = /disallow|den(?:y|ied)|block|forbid|exclude|reject|withheld/i;
const MUTATION_METHODS = new Set(["push", "add", "concat", "unshift"]);

const MESSAGE =
  "Never allow-list `mcp__onicode__*`, `mcp__*`, or `mcp__onicode__run_code` for Claude: `run_code` scripts require explicit approval and must never bypass the permission gate.";

const unwrapUpward = (start: ESTree.Node | null | undefined): ESTree.Node | null | undefined => {
  let current = start;
  while (
    current &&
    (current.type === "TSAsExpression" ||
      current.type === "TSSatisfiesExpression" ||
      current.type === "TSTypeAssertion" ||
      current.type === "ParenthesizedExpression" ||
      current.type === "ConditionalExpression" ||
      current.type === "LogicalExpression")
  ) {
    current = current.parent;
  }
  return current;
};

const isFreezeOrSetWrapper = (node: ESTree.Node): boolean => {
  if (node.type === "NewExpression") {
    const callee = unwrapExpression(node.callee);
    return (
      Option.isSome(callee) && callee.value.type === "Identifier" && callee.value.name === "Set"
    );
  }
  if (node.type === "CallExpression") {
    const callee = unwrapExpression(node.callee);
    if (Option.isSome(callee) && callee.value.type === "MemberExpression") {
      const obj = unwrapExpression(callee.value.object);
      const prop = getPropertyName(callee.value.property);
      return (
        Option.isSome(obj) &&
        obj.value.type === "Identifier" &&
        obj.value.name === "Object" &&
        Option.isSome(prop) &&
        prop.value === "freeze"
      );
    }
  }
  return false;
};

const isInDenylistContext = (container: ESTree.Node): boolean => {
  let parent = container.parent;
  while (
    parent &&
    (parent.type === "TSAsExpression" ||
      parent.type === "TSSatisfiesExpression" ||
      parent.type === "TSTypeAssertion" ||
      parent.type === "ParenthesizedExpression" ||
      isFreezeOrSetWrapper(parent))
  ) {
    parent = parent.parent;
  }
  if (!parent) return false;
  if (parent.type === "VariableDeclarator" && parent.id.type === "Identifier") {
    return DENYLIST_NAME_RE.test(parent.id.name);
  }
  if (parent.type === "Property") {
    const name = getPropertyName(parent.key);
    return Option.isSome(name) && DENYLIST_NAME_RE.test(name.value);
  }
  if (parent.type === "AssignmentExpression") {
    const left = unwrapExpression(parent.left);
    if (Option.isSome(left)) {
      if (left.value.type === "Identifier") return DENYLIST_NAME_RE.test(left.value.name);
      if (left.value.type === "MemberExpression") {
        const prop = getPropertyName(left.value.property);
        return Option.isSome(prop) && DENYLIST_NAME_RE.test(prop.value);
      }
    }
  }
  return false;
};

const isDenylistReceiver = (node: ESTree.Node): boolean => {
  const unwrapped = unwrapExpression(node);
  if (Option.isNone(unwrapped)) return false;
  if (unwrapped.value.type === "Identifier") return DENYLIST_NAME_RE.test(unwrapped.value.name);
  if (unwrapped.value.type === "MemberExpression") {
    const prop = getPropertyName(unwrapped.value.property);
    return Option.isSome(prop) && DENYLIST_NAME_RE.test(prop.value);
  }
  return false;
};

const checkContainer = (node: ESTree.Node, report: (node: ESTree.Node) => void) => {
  const container = unwrapUpward(node.parent);
  if (!container) return;
  if (container.type === "ArrayExpression") {
    if (!isInDenylistContext(container)) report(node);
    return;
  }
  if (container.type === "CallExpression" && container.callee.type === "MemberExpression") {
    const prop = getPropertyName(container.callee.property);
    if (Option.isSome(prop) && MUTATION_METHODS.has(prop.value)) {
      if (!isDenylistReceiver(container.callee.object)) report(node);
    }
  }
};

const isForbiddenTemplate = (node: ESTree.TemplateLiteral): boolean => {
  if (node.expressions.length === 0 && node.quasis.length === 1) {
    const cooked = node.quasis[0]?.value.cooked;
    return typeof cooked === "string" && FORBIDDEN_PATTERN_RE.test(cooked);
  }
  const head = node.quasis[0]?.value.cooked ?? "";
  if (head === "mcp__onicode__" && node.expressions.length === 1) {
    const expr = unwrapExpression(node.expressions[0]);
    if (
      Option.isSome(expr) &&
      expr.value.type === "Identifier" &&
      expr.value.name === "RUN_CODE_TOOL_NAME"
    ) {
      return true;
    }
  }
  return false;
};

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow adding mcp__onicode__*, mcp__*, or mcp__onicode__run_code to Claude tool allow-lists.",
    },
  },
  create(context) {
    const forbiddenAliases = new Set<string>(["CLAUDE_RUN_CODE_TOOL"]);
    const report = (node: ESTree.Node) => context.report({ node, message: MESSAGE });

    return {
      VariableDeclarator(node) {
        if (node.id.type !== "Identifier" || !node.init) return;
        const init = unwrapExpression(node.init);
        if (Option.isNone(init)) return;
        if (
          (init.value.type === "Literal" &&
            typeof init.value.value === "string" &&
            FORBIDDEN_PATTERN_RE.test(init.value.value)) ||
          (init.value.type === "TemplateLiteral" && isForbiddenTemplate(init.value))
        ) {
          forbiddenAliases.add(node.id.name);
        }
      },
      Literal(node) {
        if (typeof node.value === "string" && FORBIDDEN_PATTERN_RE.test(node.value)) {
          checkContainer(node, report);
        }
      },
      TemplateLiteral(node) {
        if (isForbiddenTemplate(node)) {
          checkContainer(node, report);
        }
      },
      Identifier(node) {
        if (forbiddenAliases.has(node.name)) {
          checkContainer(node, report);
        }
      },
    };
  },
});
