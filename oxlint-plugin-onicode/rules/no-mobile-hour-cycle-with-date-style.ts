import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, unwrapExpression } from "../utils.ts";

const MESSAGE =
  "Do not combine `hourCycle` / `hourCycleOption(...)` with `dateStyle` or `timeStyle`: Hermes on iOS ignores `hourCycle` beside `dateStyle` or `timeStyle` (and some engines throw RangeError). Use explicit fields (`hour`, `minute`, ...) instead.";

const DATE_OR_TIME_STYLE = new Set(["dateStyle", "timeStyle"]);

const hasProperty = (obj: ESTree.ObjectExpression, names: ReadonlySet<string>) =>
  obj.properties.some((prop) => {
    if (prop.type !== "Property") return false;
    const key = getPropertyName(prop.key);
    return Option.isSome(key) && names.has(key.value);
  });

const exprSuppliesHourCycle = (node: unknown): boolean => {
  const expr = unwrapExpression(node);
  if (Option.isNone(expr)) return false;
  switch (expr.value.type) {
    case "CallExpression": {
      const callee = unwrapExpression(expr.value.callee);
      if (Option.isNone(callee)) return false;
      if (callee.value.type === "Identifier" && callee.value.name === "hourCycleOption") {
        return true;
      }
      if (callee.value.type === "MemberExpression") {
        const prop = getPropertyName(callee.value.property);
        return Option.isSome(prop) && prop.value === "hourCycleOption";
      }
      return false;
    }
    case "ObjectExpression":
      return hasHourCycle(expr.value);
    case "ConditionalExpression":
      return (
        exprSuppliesHourCycle(expr.value.consequent) || exprSuppliesHourCycle(expr.value.alternate)
      );
    case "LogicalExpression":
      return exprSuppliesHourCycle(expr.value.left) || exprSuppliesHourCycle(expr.value.right);
    default:
      return false;
  }
};

const hasHourCycle = (obj: ESTree.ObjectExpression): boolean =>
  obj.properties.some((prop) => {
    if (prop.type === "Property") {
      const key = getPropertyName(prop.key);
      return Option.isSome(key) && key.value === "hourCycle";
    }
    if (prop.type === "SpreadElement") {
      return exprSuppliesHourCycle(prop.argument);
    }
    return false;
  });

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow combining hourCycle / hourCycleOption with dateStyle or timeStyle in Intl options (Hermes on iOS ignores hourCycle beside dateStyle/timeStyle).",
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
