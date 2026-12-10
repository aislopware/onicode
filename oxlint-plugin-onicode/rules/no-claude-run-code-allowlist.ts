import { defineRule, type ESTree } from "@oxlint/plugins";

const FORBIDDEN_PATTERNS = new Set(["mcp__onicode__*", "mcp__onicode__run_code"]);
const DENYLIST_NAME_RE = /disallow|deny|block|forbid|exclude|reject|withheld/i;

const MESSAGE =
  "Never allow-list `mcp__onicode__*` or `mcp__onicode__run_code` for Claude: `run_code` scripts require explicit approval and must never bypass the permission gate.";

const unwrapAssertions = (node: ESTree.Node): ESTree.Node | null | undefined => {
  let current: ESTree.Node | null | undefined = node.parent;
  while (
    current &&
    (current.type === "TSAsExpression" ||
      current.type === "TSSatisfiesExpression" ||
      current.type === "TSTypeAssertion" ||
      current.type === "ParenthesizedExpression")
  ) {
    current = current.parent;
  }
  return current;
};

const isInDenylistContext = (container: ESTree.Node): boolean => {
  const parent = container.parent;
  if (parent?.type === "VariableDeclarator" && parent.id.type === "Identifier") {
    return DENYLIST_NAME_RE.test(parent.id.name);
  }
  if (parent?.type === "Property" && parent.key.type === "Identifier") {
    return DENYLIST_NAME_RE.test(parent.key.name);
  }
  return false;
};

const checkForbiddenString = (
  node: ESTree.Node,
  value: string,
  report: (node: ESTree.Node) => void,
) => {
  if (!FORBIDDEN_PATTERNS.has(value)) return;
  const container = unwrapAssertions(node);
  if (!container) return;
  if (container.type === "ArrayExpression") {
    if (!isInDenylistContext(container)) report(node);
    return;
  }
  if (
    container.type === "CallExpression" &&
    container.callee.type === "MemberExpression" &&
    !container.callee.computed &&
    container.callee.property.type === "Identifier" &&
    (container.callee.property.name === "push" || container.callee.property.name === "add")
  ) {
    const obj = container.callee.object;
    if (!(obj.type === "Identifier" && DENYLIST_NAME_RE.test(obj.name))) {
      report(node);
    }
  }
};

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow adding mcp__onicode__* or mcp__onicode__run_code to Claude tool allow-lists.",
    },
  },
  create(context) {
    const report = (node: ESTree.Node) => context.report({ node, message: MESSAGE });
    return {
      Literal(node) {
        if (typeof node.value === "string") checkForbiddenString(node, node.value, report);
      },
      TemplateLiteral(node) {
        if (node.expressions.length === 0 && node.quasis.length === 1) {
          const cooked = node.quasis[0]?.value.cooked;
          if (typeof cooked === "string") checkForbiddenString(node, cooked, report);
        }
      },
    };
  },
});
