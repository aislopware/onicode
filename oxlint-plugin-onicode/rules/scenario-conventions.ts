import { defineRule, type ESTree } from "@oxlint/plugins";

const ONE_TEST_MESSAGE =
  "Keep exactly one `test(...)` per `*.e2e.ts` scenario file so shard balancing and failure triage map 1:1 to files.";
const NO_AGENT_CALL_MESSAGE =
  "Do not call `agent.act` or `agent.assert` in scenarios: use deterministic locators and `expect` assertions instead.";
const NO_RETRIES_MESSAGE =
  "Do not configure `retries` in scenarios: fix flakes rather than masking them.";

const isTestCall = (callee: ESTree.Expression): boolean => {
  if (callee.type === "Identifier") return callee.name === "test";
  if (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.object.type === "Identifier" &&
    callee.object.name === "test" &&
    callee.property.type === "Identifier" &&
    (callee.property.name === "only" || callee.property.name === "skip")
  ) {
    return true;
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
        if (
          isTestCall(node.callee as ESTree.Expression) &&
          node.parent?.type === "ExpressionStatement" &&
          node.parent.parent?.type === "Program"
        ) {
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
          node.value.value > 0
        ) {
          context.report({ node, message: NO_RETRIES_MESSAGE });
        }
      },
    };
  },
});
