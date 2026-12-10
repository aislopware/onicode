import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, unwrapExpression } from "../utils.ts";

const HEAVY_MODULE_RE = /^(?:shiki|@pierre\/diffs)(?:\/|$)/u;

const MESSAGE =
  "Do not call `importOriginal` / `vi.importActual`, automock, spy-mock, or dynamically import `shiki` or `@pierre/diffs` in mocks: loading them in test workers pulls in heavy highlighter/WASM bundles. Stub the specific exports directly.";

const SKIP_KEYS = new Set(["parent", "loc", "range", "start", "end", "tokens", "comments"]);

const stringValue = (node: unknown): string | null => {
  const expr = unwrapExpression(node);
  if (Option.isNone(expr)) return null;
  if (expr.value.type === "Literal" && typeof expr.value.value === "string") {
    return expr.value.value;
  }
  if (expr.value.type === "TemplateLiteral" && expr.value.expressions.length === 0) {
    return expr.value.quasis[0]?.value.cooked ?? null;
  }
  if (expr.value.type === "ImportExpression") {
    return stringValue(expr.value.source);
  }
  return null;
};

const loadsHeavyModuleInFactory = (
  node: ESTree.Node | null | undefined,
  importOriginalName: string | null,
): boolean => {
  if (!node || typeof node !== "object") return false;
  if (
    importOriginalName !== null &&
    node.type === "CallExpression" &&
    node.callee.type === "Identifier" &&
    node.callee.name === importOriginalName
  ) {
    return true;
  }
  if (node.type === "ImportExpression") {
    const target = stringValue(node.source);
    if (target && HEAVY_MODULE_RE.test(target)) return true;
  }
  for (const [key, value] of Object.entries(node)) {
    if (SKIP_KEYS.has(key) || !value) continue;
    if (Array.isArray(value)) {
      if (
        value.some(
          (item) =>
            item && typeof item === "object" && loadsHeavyModuleInFactory(item, importOriginalName),
        )
      ) {
        return true;
      }
    } else if (typeof value === "object" && "type" in value) {
      if (loadsHeavyModuleInFactory(value as ESTree.Node, importOriginalName)) return true;
    }
  }
  return false;
};

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow importOriginal / vi.importActual / automock / dynamic import on shiki or @pierre/diffs inside test mocks.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const callee = unwrapExpression(node.callee);
        if (Option.isNone(callee) || callee.value.type !== "MemberExpression") return;
        const obj = unwrapExpression(callee.value.object);
        const prop = getPropertyName(callee.value.property);
        if (
          Option.isNone(obj) ||
          obj.value.type !== "Identifier" ||
          obj.value.name !== "vi" ||
          Option.isNone(prop)
        ) {
          return;
        }
        const method = prop.value;
        if (method === "importActual") {
          const target = stringValue(node.arguments[0]);
          if (target && HEAVY_MODULE_RE.test(target)) {
            context.report({ node, message: MESSAGE });
          }
          return;
        }
        if (method === "mock" || method === "doMock") {
          const target = stringValue(node.arguments[0]);
          if (!target || !HEAVY_MODULE_RE.test(target)) return;
          if (node.arguments.length < 2) {
            context.report({ node, message: MESSAGE });
            return;
          }
          const second = unwrapExpression(node.arguments[1]);
          if (Option.isNone(second)) return;
          if (second.value.type === "ObjectExpression") {
            context.report({ node: second.value, message: MESSAGE });
            return;
          }
          if (
            second.value.type === "ArrowFunctionExpression" ||
            second.value.type === "FunctionExpression"
          ) {
            const paramName =
              second.value.params[0]?.type === "Identifier" ? second.value.params[0].name : null;
            if (loadsHeavyModuleInFactory(second.value.body, paramName)) {
              context.report({ node: second.value, message: MESSAGE });
            }
          }
        }
      },
    };
  },
});
