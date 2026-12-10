import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, unwrapExpression } from "../utils.ts";

const LAYER_ALIAS_MESSAGE =
  'Import service modules as namespaces (`import * as Foo from "./Foo.ts"`) and reference `Foo.layer` instead of `import { layer as ... }`.';
const LAYER_EFFECT_SUCCEED_MESSAGE =
  "Use `Layer.succeed(Tag, value)` when constructing a service without effects instead of `Layer.effect` with `Effect.succeed`.";
const SCHEMA_IS_WRAPPER_MESSAGE =
  "Export `Schema.is(MySchema)` directly instead of wrapping it in an arrow function.";
const WS_WITH_SPAN_MESSAGE =
  "Do not wrap `ws.ts` RPC handlers in `Effect.withSpan`; `RpcInstrumentation` already spans every RPC.";

const isMember = (node: unknown, objectName: string, propName: string): boolean => {
  const unwrapped = unwrapExpression(node);
  if (Option.isNone(unwrapped) || unwrapped.value.type !== "MemberExpression") return false;
  const obj = unwrapExpression(unwrapped.value.object);
  const prop = getPropertyName(unwrapped.value.property);
  return (
    Option.isSome(obj) &&
    obj.value.type === "Identifier" &&
    obj.value.name === objectName &&
    Option.isSome(prop) &&
    prop.value === propName
  );
};

const isEffectSucceedCall = (node: unknown): boolean => {
  const unwrapped = unwrapExpression(node);
  return (
    Option.isSome(unwrapped) &&
    unwrapped.value.type === "CallExpression" &&
    isMember(unwrapped.value.callee, "Effect", "succeed")
  );
};

const isSchemaIsInvocation = (node: unknown, paramName: string): boolean => {
  const unwrapped = unwrapExpression(node);
  if (Option.isNone(unwrapped) || unwrapped.value.type !== "CallExpression") return false;
  const callee = unwrapExpression(unwrapped.value.callee);
  if (
    Option.isNone(callee) ||
    callee.value.type !== "CallExpression" ||
    !isMember(callee.value.callee, "Schema", "is")
  ) {
    return false;
  }
  if (unwrapped.value.arguments.length !== 1) return false;
  const arg = unwrapExpression(unwrapped.value.arguments[0]);
  return Option.isSome(arg) && arg.value.type === "Identifier" && arg.value.name === paramName;
};

const isSchemaIsArrowWrapper = (node: unknown): boolean => {
  const unwrapped = unwrapExpression(node);
  if (Option.isNone(unwrapped) || unwrapped.value.type !== "ArrowFunctionExpression") return false;
  const fn = unwrapped.value;
  if (fn.params.length !== 1 || fn.params[0]?.type !== "Identifier") return false;
  const paramName = fn.params[0].name;
  if (fn.body.type === "BlockStatement") {
    if (fn.body.body.length !== 1) return false;
    const stmt = fn.body.body[0];
    return stmt?.type === "ReturnStatement" && isSchemaIsInvocation(stmt.argument, paramName);
  }
  return isSchemaIsInvocation(fn.body, paramName);
};

const isModuleScopeInitializer = (node: ESTree.VariableDeclarator): boolean =>
  node.parent?.type === "VariableDeclaration" &&
  (node.parent.parent?.type === "Program" ||
    (node.parent.parent?.type === "ExportNamedDeclaration" &&
      node.parent.parent.parent?.type === "Program"));

export default defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Enforce mechanical Effect service conventions: namespace layer imports, Layer.succeed for pure layers, direct Schema.is predicates, and no manual withSpan in ws.ts.",
    },
  },
  create(context) {
    const filename = context.filename.replaceAll("\\", "/");
    const isWsFile =
      filename === "apps/server/src/ws.ts" || filename.endsWith("/apps/server/src/ws.ts");
    const pureMakeDeclarators = new Map<string, ESTree.VariableDeclarator>();

    const resolvesToPureMake = (identifier: ESTree.Node & { readonly name: string }): boolean => {
      const target = pureMakeDeclarators.get(identifier.name);
      if (!target) return false;
      let scope = context.sourceCode.getScope(identifier);
      while (true) {
        const variable = scope.set.get(identifier.name);
        if (variable !== undefined) {
          return variable.defs.some((def) => def.node === target);
        }
        if (scope.upper === null) return false;
        scope = scope.upper;
      }
    };

    return {
      ImportDeclaration(node) {
        if (node.importKind === "type") return;
        for (const specifier of node.specifiers) {
          if (
            specifier.type === "ImportSpecifier" &&
            specifier.importKind !== "type" &&
            (specifier.imported.type === "Identifier"
              ? specifier.imported.name
              : specifier.imported.value) === "layer" &&
            specifier.local.name !== "layer"
          ) {
            context.report({ node: specifier, message: LAYER_ALIAS_MESSAGE });
          }
        }
      },
      VariableDeclarator(node) {
        if (!isModuleScopeInitializer(node)) return;
        if (node.id.type === "Identifier" && isEffectSucceedCall(node.init)) {
          pureMakeDeclarators.set(node.id.name, node);
        }
        if (node.init && isSchemaIsArrowWrapper(node.init)) {
          context.report({ node: node.init, message: SCHEMA_IS_WRAPPER_MESSAGE });
        }
      },
      ExportDefaultDeclaration(node) {
        if (isSchemaIsArrowWrapper(node.declaration)) {
          context.report({ node: node.declaration, message: SCHEMA_IS_WRAPPER_MESSAGE });
        }
      },
      CallExpression(node) {
        if (isWsFile && isMember(node.callee, "Effect", "withSpan")) {
          context.report({ node, message: WS_WITH_SPAN_MESSAGE });
        }
        if (isMember(node.callee, "Layer", "effect") && node.arguments.length >= 2) {
          const second = unwrapExpression(node.arguments[1]);
          if (
            Option.isSome(second) &&
            (isEffectSucceedCall(second.value) ||
              (second.value.type === "Identifier" && resolvesToPureMake(second.value)))
          ) {
            context.report({ node, message: LAYER_EFFECT_SUCCEED_MESSAGE });
          }
        }
      },
    };
  },
});
