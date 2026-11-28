import { defineRule, type ESTree } from "@oxlint/plugins";

const LOCALE_METHODS = new Set(["toLocaleString", "toLocaleDateString", "toLocaleTimeString"]);
const INTL_FORMATTERS = new Set([
  "NumberFormat",
  "DateTimeFormat",
  "RelativeTimeFormat",
  "ListFormat",
  "PluralRules",
]);

const MESSAGE =
  "Format with the app's UI language, not the system locale: pass `useFormattingLocale()` in components and `getFormattingLocale()` or a locale parameter elsewhere. On mobile, a time of day also spreads `hourCycleOption(useSystem24HourClock())`, since Intl never sees the system 24-hour setting.";

function propertyName(node: ESTree.Node): string | null {
  if (node.type !== "MemberExpression" || node.computed) return null;
  return node.property.type === "Identifier" ? node.property.name : null;
}

function isIntlFormatter(callee: ESTree.Node): boolean {
  if (callee.type !== "MemberExpression" || callee.object.type !== "Identifier") return false;
  if (callee.object.name !== "Intl") return false;
  const name = propertyName(callee);
  return name !== null && INTL_FORMATTERS.has(name);
}

function usesSystemLocale(args: ReadonlyArray<ESTree.Node>): boolean {
  const [first] = args;
  if (first === undefined) return true;
  if (first.type === "Identifier") return first.name === "undefined";
  return first.type === "ArrayExpression" && first.elements.length === 0;
}

// Reading the system zone or locale through `resolvedOptions()` formats nothing.
function readsResolvedOptions(node: ESTree.CallExpression | ESTree.NewExpression): boolean {
  const { parent } = node;
  return (
    parent?.type === "MemberExpression" &&
    parent.object === node &&
    propertyName(parent) === "resolvedOptions"
  );
}

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Disallow formatting numbers and dates in the system locale.",
    },
  },
  create(context) {
    const check = (node: ESTree.CallExpression | ESTree.NewExpression) => {
      if (!isIntlFormatter(node.callee) || !usesSystemLocale(node.arguments)) return;
      if (readsResolvedOptions(node)) return;
      context.report({ node, message: MESSAGE });
    };
    return {
      CallExpression(node) {
        const method = propertyName(node.callee);
        if (method !== null && LOCALE_METHODS.has(method)) {
          if (usesSystemLocale(node.arguments)) context.report({ node, message: MESSAGE });
          return;
        }
        check(node);
      },
      NewExpression: check,
    };
  },
});
