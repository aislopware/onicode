import { defineRule } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, isIdentifier, unwrapExpression } from "../utils.ts";

const RUN_METHODS = new Set([
  "runPromise",
  "runPromiseExit",
  "runSync",
  "runSyncExit",
  "runFork",
  "runCallback",
]);

const MESSAGE =
  "Do not construct a ManagedRuntime or call Effect.run* inside server domain services. Return an Effect and let the process boundary run it.";

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow ManagedRuntime.make and Effect.run* references (direct or piped) inside server domain services.",
    },
  },
  create(context) {
    return {
      MemberExpression(node) {
        const obj = unwrapExpression(node.object);
        const prop = getPropertyName(node.property);
        if (Option.isNone(prop)) return;
        if (
          (isIdentifier(obj, "ManagedRuntime") && prop.value === "make") ||
          (isIdentifier(obj, "Effect") && RUN_METHODS.has(prop.value))
        ) {
          context.report({ node, message: MESSAGE });
        }
      },
    };
  },
});
