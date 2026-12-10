import { defineRule, type ESTree } from "@oxlint/plugins";

const MESSAGE =
  "Do not combine `hourCycle` / `hourCycleOption(...)` with `dateStyle` or `timeStyle` on mobile: Hermes throws a RangeError. Use explicit fields (`hour`, `minute`, ...) instead.";

const DATE_OR_TIME_STYLE = new Set(["dateStyle", "timeStyle"]);

const hasProperty = (obj: ESTree.ObjectExpression, names: ReadonlySet<string>) =>
  obj.properties.some(
    (prop) =>
      prop.type === "Property" &&
      !prop.computed &&
      ((prop.key.type === "Identifier" && names.has(prop.key.name)) ||
        (prop.key.type === "Literal" &&
          typeof prop.key.value === "string" &&
          names.has(prop.key.value))),
  );

const hasHourCycle = (obj: ESTree.ObjectExpression) =>
  obj.properties.some((prop) => {
    if (prop.type === "Property" && !prop.computed) {
      return (
        (prop.key.type === "Identifier" && prop.key.name === "hourCycle") ||
        (prop.key.type === "Literal" && prop.key.value === "hourCycle")
      );
    }
    if (
      prop.type === "SpreadElement" &&
      prop.argument.type === "CallExpression" &&
      ((prop.argument.callee.type === "Identifier" &&
        prop.argument.callee.name === "hourCycleOption") ||
        (prop.argument.callee.type === "MemberExpression" &&
          !prop.argument.callee.computed &&
          prop.argument.callee.property.type === "Identifier" &&
          prop.argument.callee.property.name === "hourCycleOption"))
    ) {
      return true;
    }
    return false;
  });

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow combining hourCycle / hourCycleOption with dateStyle or timeStyle in mobile Intl options (Hermes throws RangeError).",
    },
  },
  create(context) {
    return {
      ObjectExpression(node) {
        if (hasProperty(node, DATE_OR_TIME_STYLE) && hasHourCycle(node)) {
          context.report({ node, message: MESSAGE });
        }
      },
    };
  },
});
