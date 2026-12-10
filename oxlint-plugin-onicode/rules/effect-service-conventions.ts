import { defineRule, type ESTree } from "@oxlint/plugins";

const LAYER_ALIAS_MESSAGE =
  'Import service modules as namespaces (`import * as Foo from "./Foo.ts"`) and reference `Foo.layer` instead of `import { layer as ... }`.';
const LAYER_EFFECT_SUCCEED_MESSAGE =
  "Use `Layer.succeed(Tag, value)` when constructing a service without effects instead of `Layer.effect` with `Effect.succeed`.";
const SCHEMA_IS_WRAPPER_MESSAGE =
  "Export `Schema.is(MySchema)` directly instead of wrapping it in an arrow function.";
const WS_WITH_SPAN_MESSAGE =
  "Do not wrap `ws.ts` RPC handlers in `Effect.withSpan`; `RpcInstrumentation` already spans every RPC.";

const isMember = (node: ESTree.Node | null | undefined, objectName: string, propName: string) =>
  node?.type === "MemberExpression" &&
  !node.computed &&
  node.object.type === "Identifier" &&
  node.object.name === objectName &&
  node.property.type === "Identifier" &&
  node.property.name === propName;

const isSchemaIsCall = (node: ESTree.Node | null | undefined) =>
  node?.type === "CallExpression" && isMember(node.callee, "Schema", "is");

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
    const pureMakeNames = new Set<string>();

    return {
      ImportDeclaration(node) {
        for (const specifier of node.specifiers) {
          if (
            specifier.type === "ImportSpecifier" &&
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
        const isTopLevel =
          node.parent?.type === "VariableDeclaration" &&
          (node.parent.parent?.type === "Program" ||
            (node.parent.parent?.type === "ExportNamedDeclaration" &&
              node.parent.parent.parent?.type === "Program"));
        if (
          isTopLevel &&
          node.id.type === "Identifier" &&
          node.init?.type === "CallExpression" &&
          isMember(node.init.callee, "Effect", "succeed")
        ) {
          pureMakeNames.add(node.id.name);
        }
      },
      ArrowFunctionExpression(node) {
        if (
          node.params.length === 1 &&
          node.params[0]?.type === "Identifier" &&
          node.body.type === "CallExpression" &&
          isSchemaIsCall(node.body.callee) &&
          node.body.arguments.length === 1 &&
          node.body.arguments[0]?.type === "Identifier" &&
          node.body.arguments[0].name === node.params[0].name
        ) {
          context.report({ node, message: SCHEMA_IS_WRAPPER_MESSAGE });
        }
      },
      CallExpression(node) {
        if (isWsFile && isMember(node.callee, "Effect", "withSpan")) {
          context.report({ node, message: WS_WITH_SPAN_MESSAGE });
        }
        if (isMember(node.callee, "Layer", "effect") && node.arguments.length >= 2) {
          const second = node.arguments[1];
          if (
            (second?.type === "CallExpression" && isMember(second.callee, "Effect", "succeed")) ||
            (second?.type === "Identifier" && pureMakeNames.has(second.name))
          ) {
            context.report({ node, message: LAYER_EFFECT_SUCCEED_MESSAGE });
          }
        }
      },
    };
  },
});
