import { defineRule, type ESTree } from "@oxlint/plugins";

const HEAVY_MODULE_RE = /^(?:shiki|@pierre\/diffs)(?:\/|$)/u;

const MESSAGE =
  "Do not call `importOriginal` / `vi.importActual` on `shiki` or `@pierre/diffs` in mocks: loading them in test workers pulls in heavy highlighter/WASM bundles. Stub the specific exports directly.";

const stringValue = (node: ESTree.Node | null | undefined): string | null => {
  if (!node) return null;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "ImportExpression") return stringValue(node.source);
  return null;
};

const containsCallTo = (node: ESTree.Node | null | undefined, fnName: string): boolean => {
  if (!node || typeof node !== "object") return false;
  if (
    node.type === "CallExpression" &&
    node.callee.type === "Identifier" &&
    node.callee.name === fnName
  ) {
    return true;
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent" || !value) continue;
    if (Array.isArray(value)) {
      if (value.some((item) => item && typeof item === "object" && containsCallTo(item, fnName))) {
        return true;
      }
    } else if (typeof value === "object" && "type" in value) {
      if (containsCallTo(value as ESTree.Node, fnName)) return true;
    }
  }
  return false;
};

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow importOriginal / vi.importActual on shiki or @pierre/diffs inside test mocks.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        if (
          node.callee.type === "MemberExpression" &&
          !node.callee.computed &&
          node.callee.object.type === "Identifier" &&
          node.callee.object.name === "vi" &&
          node.callee.property.type === "Identifier"
        ) {
          const method = node.callee.property.name;
          if (method === "importActual") {
            const target = stringValue(node.arguments[0]);
            if (target && HEAVY_MODULE_RE.test(target)) {
              context.report({ node, message: MESSAGE });
            }
            return;
          }
          if ((method === "mock" || method === "doMock") && node.arguments.length >= 2) {
            const target = stringValue(node.arguments[0]);
            const factory = node.arguments[1];
            if (
              target &&
              HEAVY_MODULE_RE.test(target) &&
              factory &&
              (factory.type === "ArrowFunctionExpression" ||
                factory.type === "FunctionExpression") &&
              factory.params[0]?.type === "Identifier" &&
              containsCallTo(factory.body, factory.params[0].name)
            ) {
              context.report({ node: factory, message: MESSAGE });
            }
          }
        }
      },
    };
  },
});
