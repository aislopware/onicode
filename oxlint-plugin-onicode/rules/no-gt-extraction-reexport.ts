import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, unwrapExpression } from "../utils.ts";

const GT_PACKAGES = new Set(["gt-react", "gt-react-native", "gt-i18n"]);
const EXTRACTION_EXPORTS = new Set([
  "T",
  "Var",
  "Plural",
  "msg",
  "useGT",
  "useMessages",
  "plural",
  "select",
  "part",
]);

const MESSAGE =
  "Import General Translation extraction APIs directly from `gt-react`, `gt-react-native`, or `gt-i18n` instead of re-exporting them; the GT extractor only scans direct imports.";

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Disallow re-exporting General Translation extraction APIs.",
    },
  },
  create(context) {
    const importedGtLocals = new Set<string>();
    const importedGtNamespaces = new Set<string>();
    const deferredLocalSpecifiers: Array<ESTree.ExportSpecifier> = [];
    const deferredExportedExprs: Array<ESTree.Node> = [];

    const referencesGtExtraction = (node: unknown): boolean => {
      const expr = unwrapExpression(node);
      if (Option.isNone(expr)) return false;
      if (expr.value.type === "Identifier") {
        return importedGtLocals.has(expr.value.name) || importedGtNamespaces.has(expr.value.name);
      }
      if (expr.value.type === "MemberExpression") {
        const obj = unwrapExpression(expr.value.object);
        const prop = getPropertyName(expr.value.property);
        return (
          Option.isSome(obj) &&
          obj.value.type === "Identifier" &&
          importedGtNamespaces.has(obj.value.name) &&
          Option.isSome(prop) &&
          EXTRACTION_EXPORTS.has(prop.value)
        );
      }
      return false;
    };

    return {
      ImportDeclaration(node) {
        if (
          node.importKind === "type" ||
          typeof node.source.value !== "string" ||
          !GT_PACKAGES.has(node.source.value)
        ) {
          return;
        }
        for (const spec of node.specifiers) {
          if (spec.type === "ImportNamespaceSpecifier") {
            importedGtNamespaces.add(spec.local.name);
            continue;
          }
          if (spec.type !== "ImportSpecifier" || spec.importKind === "type") continue;
          const imported =
            spec.imported.type === "Identifier" ? spec.imported.name : spec.imported.value;
          if (EXTRACTION_EXPORTS.has(imported)) {
            importedGtLocals.add(spec.local.name);
          }
        }
      },
      ExportAllDeclaration(node) {
        if (
          node.exportKind !== "type" &&
          typeof node.source.value === "string" &&
          GT_PACKAGES.has(node.source.value)
        ) {
          context.report({ node, message: MESSAGE });
        }
      },
      ExportDefaultDeclaration(node) {
        deferredExportedExprs.push(node.declaration);
      },
      ExportNamedDeclaration(node) {
        if (node.exportKind === "type") return;
        if (node.declaration?.type === "VariableDeclaration") {
          for (const decl of node.declaration.declarations) {
            if (decl.init) deferredExportedExprs.push(decl.init);
          }
          return;
        }
        if (node.source === null) {
          for (const spec of node.specifiers) {
            if (spec.exportKind !== "type") {
              deferredLocalSpecifiers.push(spec);
            }
          }
          return;
        }
        if (typeof node.source.value !== "string" || !GT_PACKAGES.has(node.source.value)) {
          return;
        }
        for (const spec of node.specifiers) {
          if (spec.exportKind === "type") continue;
          const name = spec.local.type === "Identifier" ? spec.local.name : spec.local.value;
          if (EXTRACTION_EXPORTS.has(name)) {
            context.report({ node: spec, message: MESSAGE });
          }
        }
      },
      "Program:exit"() {
        for (const spec of deferredLocalSpecifiers) {
          const localName = spec.local.type === "Identifier" ? spec.local.name : spec.local.value;
          if (importedGtLocals.has(localName) || importedGtNamespaces.has(localName)) {
            context.report({ node: spec, message: MESSAGE });
          }
        }
        for (const expr of deferredExportedExprs) {
          if (referencesGtExtraction(expr)) {
            context.report({ node: expr, message: MESSAGE });
          }
        }
      },
    };
  },
});
