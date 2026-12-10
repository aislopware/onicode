import { defineRule, type ESTree } from "@oxlint/plugins";

const ONE_TEST_MESSAGE =
  "Keep exactly one `test(...)` per `*.e2e.ts` scenario file so shard balancing and failure triage map 1:1 to files.";
const NO_AGENT_CALL_MESSAGE =
  "Do not call `agent.act` or `agent.assert` in scenarios: use deterministic locators and `expect` assertions instead.";
const NO_RETRIES_MESSAGE =
  "Do not configure `retries` in scenarios: fix flakes rather than masking them.";

const isTestDeclaration = (node: ESTree.CallExpression): boolean => {
  const callee = node.callee as ESTree.Expression;
  if (callee.type === "Identifier") return callee.name === "test";
  if (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.object.type === "Identifier" &&
    callee.object.name === "test" &&
    callee.property.type === "Identifier"
  ) {
    const name = callee.property.name;
    if (name === "only") return true;
    if (name === "skip" || name === "fixme" || name === "fail") {
      // Runtime conditional `test.skip(condition, reason)` takes a non-string first arg or <=2 args without callback.
      const firstArg = node.arguments[0];
      const lastArg = node.arguments[node.arguments.length - 1];
      return (
        firstArg?.type === "Literal" &&
        typeof firstArg.value === "string" &&
        (lastArg?.type === "ArrowFunctionExpression" || lastArg?.type === "FunctionExpression")
      );
    }
  }
  return false;
};

const isPlaywrightConfigObject = (prop: ESTree.Node): boolean => {
  const obj = prop.parent;
  if (obj?.type !== "ObjectExpression") return false;
  const call = obj.parent;
  if (call?.type !== "CallExpression") return false;
  const callee = call.callee as ESTree.Expression;
  if (callee.type === "Identifier") return callee.name === "test";
  return (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.object.type === "Identifier" &&
    callee.object.name === "test"
  );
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
        if (
          node.callee.type === "MemberExpression" &&
          !node.callee.computed &&
          node.callee.object.type === "Identifier" &&
          node.callee.object.name === "agent" &&
          node.callee.property.type === "Identifier" &&
          (node.callee.property.name === "act" || node.callee.property.name === "assert")
        ) {
          context.report({ node, message: NO_AGENT_CALL_MESSAGE });
        }
      },
      Property(node) {
        if (
          !node.computed &&
          node.key.type === "Identifier" &&
          node.key.name === "retries" &&
          node.value.type === "Literal" &&
          typeof node.value.value === "number" &&
          node.value.value > 0 &&
          isPlaywrightConfigObject(node)
        ) {
          context.report({ node, message: NO_RETRIES_MESSAGE });
        }
      },
    };
  },
});
