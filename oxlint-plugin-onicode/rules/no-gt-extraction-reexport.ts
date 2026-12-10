import { defineRule } from "@oxlint/plugins";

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
      ExportNamedDeclaration(node) {
        if (node.exportKind === "type") return;
        if (node.source === null) {
          for (const spec of node.specifiers) {
            if (spec.exportKind === "type") continue;
            const localName = spec.local.type === "Identifier" ? spec.local.name : spec.local.value;
            if (importedGtLocals.has(localName)) {
              context.report({ node: spec, message: MESSAGE });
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
    };
  },
});
