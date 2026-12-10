import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, unwrapExpression } from "../utils.ts";

const ONE_TEST_MESSAGE =
  "Keep exactly one `test(...)` per `*.e2e.ts` scenario file so shard balancing and failure triage map 1:1 to files.";
const NO_AGENT_CALL_MESSAGE =
  "Do not call `agent.act` or `agent.assert` in scenarios: use deterministic locators and `expect` assertions instead.";
const NO_RETRIES_MESSAGE =
  "Do not configure `retries` in scenarios: fix flakes rather than masking them.";

const TEST_DECLARATION_MEMBERS = new Set(["only", "concurrent"]);
const CONDITIONAL_OR_DECL_MEMBERS = new Set(["skip", "fixme", "fail"]);

const isFunctionNode = (node: ESTree.Node | null | undefined): boolean =>
  node?.type === "ArrowFunctionExpression" || node?.type === "FunctionExpression";

const isTestDeclaration = (node: ESTree.CallExpression): boolean => {
  const callee = unwrapExpression(node.callee);
  if (Option.isNone(callee)) return false;
  if (callee.value.type === "Identifier") return callee.value.name === "test";
  if (callee.value.type === "MemberExpression") {
    const obj = unwrapExpression(callee.value.object);
    const prop = getPropertyName(callee.value.property);
    if (Option.isNone(obj) || obj.value.type !== "Identifier" || obj.value.name !== "test") {
      return false;
    }
    if (Option.isNone(prop)) return false;
    if (TEST_DECLARATION_MEMBERS.has(prop.value)) return true;
    if (CONDITIONAL_OR_DECL_MEMBERS.has(prop.value)) {
      const lastArg = node.arguments[node.arguments.length - 1];
      return node.arguments.length >= 2 && isFunctionNode(lastArg);
    }
  }
  return false;
};

const rootCalleeName = (node: ESTree.Node): string | null => {
  let current = unwrapExpression(node);
  while (Option.isSome(current) && current.value.type === "MemberExpression") {
    current = unwrapExpression(current.value.object);
  }
  return Option.isSome(current) && current.value.type === "Identifier" ? current.value.name : null;
};

const isPlaywrightConfigObject = (prop: ESTree.Node): boolean => {
  const obj = prop.parent;
  if (obj?.type !== "ObjectExpression") return false;
  const call = obj.parent;
  if (call?.type !== "CallExpression") return false;
  return rootCalleeName(call.callee) === "test";
};

const isZeroOrUndefined = (node: ESTree.Node): boolean => {
  const unwrapped = unwrapExpression(node);
  if (Option.isNone(unwrapped)) return false;
  if (unwrapped.value.type === "Literal" && unwrapped.value.value === 0) return true;
  if (unwrapped.value.type === "Identifier" && unwrapped.value.name === "undefined") return true;
  return false;
};

const isAgentObject = (node: ESTree.Node): boolean => {
  const unwrapped = unwrapExpression(node);
  if (Option.isNone(unwrapped)) return false;
  if (unwrapped.value.type === "Identifier") return unwrapped.value.name === "agent";
  if (unwrapped.value.type === "MemberExpression") {
    const prop = getPropertyName(unwrapped.value.property);
    return Option.isSome(prop) && prop.value === "agent";
  }
  return false;
};

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Enforce scenario authoring invariants: at most one test() per *.e2e.ts file, no agent.act/agent.assert, and no retries.",
    },
  },
  create(context) {
    let testCallCount = 0;

    return {
      CallExpression(node) {
        if (isTestDeclaration(node)) {
          testCallCount += 1;
          if (testCallCount > 1) {
            context.report({ node, message: ONE_TEST_MESSAGE });
          }
          return;
        }
        const callee = unwrapExpression(node.callee);
        if (Option.isSome(callee) && callee.value.type === "MemberExpression") {
          const prop = getPropertyName(callee.value.property);
          if (
            Option.isSome(prop) &&
            (prop.value === "act" || prop.value === "assert") &&
            isAgentObject(callee.value.object)
          ) {
            context.report({ node, message: NO_AGENT_CALL_MESSAGE });
          }
        }
      },
      Property(node) {
        const key = getPropertyName(node.key);
        if (
          Option.isSome(key) &&
          key.value === "retries" &&
          isPlaywrightConfigObject(node) &&
          !isZeroOrUndefined(node.value)
        ) {
          context.report({ node, message: NO_RETRIES_MESSAGE });
        }
      },
    };
  },
});
