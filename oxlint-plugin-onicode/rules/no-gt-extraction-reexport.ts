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
    return {
      ExportAllDeclaration(node) {
        if (typeof node.source.value === "string" && GT_PACKAGES.has(node.source.value)) {
          context.report({ node, message: MESSAGE });
        }
      },
      ExportNamedDeclaration(node) {
        if (
          node.source === null ||
          typeof node.source.value !== "string" ||
          !GT_PACKAGES.has(node.source.value)
        ) {
          return;
        }
        for (const spec of node.specifiers) {
          const name = spec.local.type === "Identifier" ? spec.local.name : spec.local.value;
          if (EXTRACTION_EXPORTS.has(name)) {
            context.report({ node: spec, message: MESSAGE });
          }
        }
      },
    };
  },
});
