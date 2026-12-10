import { defineRule } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, unwrapExpression } from "../utils.ts";

const MESSAGE =
  "Portal into `usePortalContainer()` instead of `document.body` so pop-out windows render portals into their own document.";

const GLOBAL_WINDOW_NAMES = new Set(["window", "globalThis", "self"]);

const isDocumentRef = (node: unknown): boolean => {
  const expr = unwrapExpression(node);
  if (Option.isNone(expr)) return false;
  if (expr.value.type === "Identifier") {
    return expr.value.name === "document";
  }
  if (expr.value.type === "MemberExpression") {
    const obj = unwrapExpression(expr.value.object);
    const prop = getPropertyName(expr.value.property);
    return (
      Option.isSome(obj) &&
      obj.value.type === "Identifier" &&
      GLOBAL_WINDOW_NAMES.has(obj.value.name) &&
      Option.isSome(prop) &&
      prop.value === "document"
    );
  }
  return false;
};

const isDocumentBody = (node: unknown): boolean => {
  const expr = unwrapExpression(node);
  if (Option.isNone(expr) || expr.value.type !== "MemberExpression") return false;
  const prop = getPropertyName(expr.value.property);
  return Option.isSome(prop) && prop.value === "body" && isDocumentRef(expr.value.object);
};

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
        const callee = unwrapExpression(node.callee);
        if (Option.isNone(callee)) return;
        const isCreatePortal =
          (callee.value.type === "Identifier" && callee.value.name === "createPortal") ||
          (callee.value.type === "MemberExpression" &&
            Option.getOrUndefined(getPropertyName(callee.value.property)) === "createPortal");
        if (!isCreatePortal) return;
        const container = node.arguments[1];
        if (container && isDocumentBody(container)) {
          context.report({ node: container, message: MESSAGE });
        }
      },
    };
  },
});
