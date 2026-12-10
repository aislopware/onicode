import { defineRule } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, unwrapExpression } from "../utils.ts";

const MESSAGE =
  "Mutating `customFrontend` (`setCustomFrontend` / `DesktopCustomFrontend.choose`) is restricted to the native menu picker flow (`DesktopApplicationMenu.ts` / `DesktopFrontendPicker.ts` / `DesktopCustomFrontend.ts`) so the renderer and remote IPC cannot hijack the app origin.";

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow calling setCustomFrontend or DesktopCustomFrontend.choose outside the native menu picker flow.",
    },
  },
  create(context) {
    let importsCustomFrontend = false;

    return {
      ImportDeclaration(node) {
        if (node.importKind === "type" || typeof node.source.value !== "string") return;
        if (/(?:^|\/)DesktopCustomFrontend(?:\.[cm]?[jt]s)?$/u.test(node.source.value)) {
          importsCustomFrontend = true;
        }
      },
      MemberExpression(node) {
        const prop = getPropertyName(node.property);
        if (Option.isNone(prop)) return;
        if (prop.value === "setCustomFrontend") {
          context.report({ node, message: MESSAGE });
          return;
        }
        if (importsCustomFrontend && prop.value === "choose") {
          const obj = unwrapExpression(node.object);
          if (Option.isSome(obj)) {
            context.report({ node, message: MESSAGE });
          }
        }
      },
      ObjectPattern(node) {
        for (const prop of node.properties) {
          if (prop.type !== "Property") continue;
          const key = getPropertyName(prop.key);
          if (Option.isNone(key)) continue;
          if (
            key.value === "setCustomFrontend" ||
            (importsCustomFrontend && key.value === "choose")
          ) {
            context.report({ node: prop, message: MESSAGE });
          }
        }
      },
    };
  },
});
