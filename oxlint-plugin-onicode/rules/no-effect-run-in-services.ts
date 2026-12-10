import { defineRule, type ESTree } from "@oxlint/plugins";

const RUN_METHODS = new Set([
  "runPromise",
  "runPromiseExit",
  "runSync",
  "runSyncExit",
  "runFork",
  "runCallback",
]);

const MESSAGE =
  "Do not construct a ManagedRuntime or call Effect.run* inside server domain services. Return an Effect and let the process boundary run it.";

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow ManagedRuntime.make and Effect.run* calls inside server domain services.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        if (node.callee.type !== "MemberExpression" || node.callee.computed) return;
        const obj = node.callee.object as ESTree.Expression;
        const prop = node.callee.property;
        if (obj.type !== "Identifier" || prop.type !== "Identifier") return;

        if (
          (obj.name === "ManagedRuntime" && prop.name === "make") ||
          (obj.name === "Effect" && RUN_METHODS.has(prop.name))
        ) {
          context.report({ node, message: MESSAGE });
        }
      },
    };
  },
});
