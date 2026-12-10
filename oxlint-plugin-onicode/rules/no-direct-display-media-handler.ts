import { defineRule } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, unwrapExpression } from "../utils.ts";

const MESSAGE =
  "Register display media capture through `displayMediaClaims.ts` instead of calling `setDisplayMediaRequestHandler` directly, so one handler owns every desktop capture claim.";

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow direct setDisplayMediaRequestHandler calls outside displayMediaClaims.ts.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const callee = unwrapExpression(node.callee);
        if (
          Option.isSome(callee) &&
          callee.value.type === "MemberExpression" &&
          Option.getOrUndefined(getPropertyName(callee.value.property)) ===
            "setDisplayMediaRequestHandler"
        ) {
          context.report({ node, message: MESSAGE });
        }
      },
    };
  },
});
