import { defineRule } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, unwrapExpression } from "../utils.ts";

const FORBIDDEN_SCHEMA_MEMBERS = new Set(["Defect", "ErrorInstance"]);

const MESSAGE =
  "Do not expose `Schema.Defect()` or `Schema.ErrorInstance()` on wire-crossing contract errors: raw internal causes and stacks must not serialize over RPC. Log internal causes on the server and return a structured, bounded error message.";

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow adding Schema.Defect() or Schema.ErrorInstance() fields to wire-crossing schemas in contracts.",
    },
  },
  create(context) {
    const schemaNamespaces = new Set<string>(["Schema"]);
    const forbiddenLocals = new Set<string>();

    return {
      ImportDeclaration(node) {
        if (node.importKind === "type" || node.source.value !== "effect/Schema") return;
        for (const spec of node.specifiers) {
          if (spec.type === "ImportNamespaceSpecifier") {
            schemaNamespaces.add(spec.local.name);
          } else if (spec.type === "ImportSpecifier" && spec.importKind !== "type") {
            const imported =
              spec.imported.type === "Identifier" ? spec.imported.name : spec.imported.value;
            if (FORBIDDEN_SCHEMA_MEMBERS.has(imported)) {
              forbiddenLocals.add(spec.local.name);
            }
          }
        }
      },
      CallExpression(node) {
        const callee = unwrapExpression(node.callee);
        if (Option.isNone(callee)) return;
        if (callee.value.type === "Identifier" && forbiddenLocals.has(callee.value.name)) {
          context.report({ node, message: MESSAGE });
          return;
        }
        if (callee.value.type === "MemberExpression") {
          const obj = unwrapExpression(callee.value.object);
          const prop = getPropertyName(callee.value.property);
          if (
            Option.isSome(obj) &&
            obj.value.type === "Identifier" &&
            schemaNamespaces.has(obj.value.name) &&
            Option.isSome(prop) &&
            FORBIDDEN_SCHEMA_MEMBERS.has(prop.value)
          ) {
            context.report({ node, message: MESSAGE });
          }
        }
      },
    };
  },
});
