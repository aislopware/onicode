import * as NodeModule from "node:module";

import { OniError, oniError } from "@onicode/contracts";
import { analyze as analyzeScope } from "eslint-scope";
import { KEYS } from "eslint-visitor-keys";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as OxcParser from "oxc-parser";
import type * as OxcTransform from "oxc-transform";

import { canonicalJson, sha256Hex } from "./codeModeHash.ts";
import { FETCH_READ_OP, FETCH_WRITE_OP } from "./taint.ts";
import { UI_SURFACES, uiSurfaceAnalyserRules } from "./UiSurfaceSpec.ts";

/** The `head` one `oni.pullRequests.create` call site pushes: the thread's branch when omitted. */
export type PushHead =
  | { readonly kind: "omitted" }
  | { readonly kind: "literal"; readonly head: string }
  | { readonly kind: "dynamic" };

export interface Manifest {
  /** Every op path a call site reaches, exactly. */
  readonly calls: ReadonlyArray<string>;
  /** Namespaces a ref escaped from: every op under each may be called. */
  readonly wild: ReadonlyArray<string>;
  /** What the VM compiles: the wrapped script with types stripped. */
  readonly source: string;
  /** sha256 of the canonical JSON of the sorted `calls` and `wild`. */
  readonly digest: string;
  /** `source` line (index + 1) → the user's line, 0 where none maps. */
  readonly lineMap: ReadonlyArray<number>;
  /** One per call site of `oni.pullRequests.create`, plus one `dynamic` when a wildcard covers it. */
  readonly pushHeads: ReadonlyArray<PushHead>;
  /** One per distinct `(op, origin)` of the script's `oni.fetch` calls; `origin` when the URL folds. */
  readonly fetches: ReadonlyArray<ManifestFetch>;
}

export interface ManifestFetch {
  readonly op: typeof FETCH_READ_OP | typeof FETCH_WRITE_OP;
  readonly origin?: string;
}

/** One line, so script positions map back by a fixed offset. */
export const CODE_MODE_WRAP_HEADER = "async function __oniMain() {";
const ROOTS = new Set(["oni", "browser", "computer", "device", "mcp"]);
const GLOBAL_OBJECT = new Set(["globalThis", "self", "window", "global"]);
const PROMISE_KEYS = new Set(["then", "catch", "finally"]);
const FUNCTION_KEYS = new Set(["call", "apply", "bind"]);
const INTERNAL_KEYS = new Set(["__proto__", "prototype"]);
const FETCH_PATH = "oni.fetch";
const READ_METHODS = new Set(["GET", "HEAD"]);
const HANDLE_RULES = UI_SURFACES.map(uiSurfaceAnalyserRules);
const PULL_REQUEST_CREATE = "oni.pullRequests.create";
const OMITTED_HEAD: PushHead = { kind: "omitted" };
const DYNAMIC_HEAD: PushHead = { kind: "dynamic" };

// oxc is a native CLI runtime external; a single executable loads it from disk only with require.
const requireOxc = NodeModule.createRequire(import.meta.url);
let oxc:
  | { parseSync: typeof OxcParser.parseSync; transformSync: typeof OxcTransform.transformSync }
  | undefined;
const loadOxc = () =>
  (oxc ??= {
    parseSync: (requireOxc("oxc-parser") as typeof OxcParser).parseSync,
    transformSync: (requireOxc("oxc-transform") as typeof OxcTransform).transformSync,
  });

interface AstNode {
  readonly type: string;
  readonly start: number;
  readonly end: number;
  readonly [key: string]: unknown;
}

const isNode = (value: unknown): value is AstNode =>
  value !== null && typeof value === "object" && typeof (value as AstNode).type === "string";
const child = (node: AstNode, key: string): AstNode | undefined => {
  const value = node[key];
  return isNode(value) ? value : undefined;
};
const children = (node: AstNode, key: string): ReadonlyArray<AstNode | null> => {
  const value = node[key];
  return Array.isArray(value) ? value.map((item) => (isNode(item) ? item : null)) : [];
};
const text = (node: AstNode, key: string) => {
  const value = node[key];
  return typeof value === "string" ? value : undefined;
};

const lineColumn = (source: string, offset: number) => {
  let line = 1;
  let lineStart = 0;
  for (let index = 0; index < offset && index < source.length; index++) {
    if (source.charCodeAt(index) === 10) {
      line++;
      lineStart = index + 1;
    }
  }
  return { line, column: offset - lineStart + 1 };
};

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Generated line → original line (1-based, of the wrapped text), from a v3 `mappings` string. */
const decodeLines = (mappings: string): ReadonlyArray<number> => {
  const lines: Array<number> = [];
  let sourceLine = 0;
  let value = 0;
  let shift = 0;
  let field = 0;
  let firstOfLine: number | undefined;
  const fields: Array<number> = [];
  const endSegment = () => {
    if (fields.length >= 3) {
      sourceLine += fields[2]!;
      firstOfLine ??= sourceLine + 1;
    }
    fields.length = 0;
    field = 0;
  };
  for (const char of mappings) {
    if (char === ";" || char === ",") {
      endSegment();
      if (char === ";") {
        lines.push(firstOfLine ?? 0);
        firstOfLine = undefined;
      }
      continue;
    }
    const digit = BASE64.indexOf(char);
    if (digit < 0) continue;
    value += (digit & 31) << shift;
    if (digit & 32) {
      shift += 5;
      continue;
    }
    fields[field++] = value & 1 ? -(value >>> 1) : value >>> 1;
    value = 0;
    shift = 0;
  }
  endSegment();
  lines.push(firstOfLine ?? 0);
  return lines;
};

const compileError = (message: string, position: { line: number; column: number } | undefined) =>
  oniError("invalid_arguments", message, {
    reason: "compile_error",
    tool: "run_code",
    ...(position === undefined ? {} : { data: position }),
  });

/** The user's line for a line of the wrapped text. */
const userLine = (wrappedLine: number, userLines: number) =>
  Math.min(Math.max(wrappedLine - 1, 1), Math.max(userLines, 1));

/**
 * Wraps a script as the VM runs it (canon 20): one header line, the body, and the trailing
 * expression statement rewritten to `return (<expr>);`. Positions in `errors` are the user's.
 */
export const wrapScript = (
  code: string,
): { readonly wrapped: string } | { readonly error: OniError } => {
  const source = `${CODE_MODE_WRAP_HEADER}\n${code}\n}\n`;
  const parsed = loadOxc().parseSync("script.ts", source, { lang: "ts", sourceType: "module" });
  const first = parsed.errors[0];
  if (first !== undefined) {
    const label = first.labels[0];
    const position = label === undefined ? undefined : lineColumn(source, label.start);
    const userLines = code.split("\n").length;
    return {
      error: compileError(
        first.message,
        position === undefined
          ? undefined
          : { line: userLine(position.line, userLines), column: position.column },
      ),
    };
  }
  const program = parsed.program as unknown as AstNode;
  const main = children(program, "body").find(
    (statement) => statement?.type === "FunctionDeclaration",
  );
  const body = main === undefined || main === null ? undefined : child(main, "body");
  const last = body === undefined ? undefined : children(body, "body").at(-1);
  const expression = last?.type === "ExpressionStatement" ? child(last, "expression") : undefined;
  if (last === undefined || last === null || expression === undefined) return { wrapped: source };
  return {
    wrapped: `${source.slice(0, last.start)}return (${source.slice(expression.start, expression.end)});${source.slice(last.end)}`,
  };
};

type Value = string;
type ValueSet = Set<Value>;
interface ScopeVariable {
  readonly name: string;
  readonly identifiers: ReadonlyArray<object>;
  readonly references: ReadonlyArray<unknown>;
  readonly defs: ReadonlyArray<{
    readonly type: string;
    readonly node: AstNode;
    readonly parent: AstNode | null;
  }>;
}

interface Analysis {
  readonly calls: ReadonlyArray<string>;
  readonly wild: ReadonlyArray<string>;
  readonly pushHeads: ReadonlyArray<PushHead>;
  readonly dynamic: ReadonlyArray<{
    readonly path: string;
    readonly why: string;
    readonly line: number;
  }>;
  readonly fetches: ReadonlyArray<ManifestFetch>;
}

/** `oni.x.read.call` names the same function as `oni.x.read`. */
const withoutFunctionKey = (path: string) => {
  const segments = path.split(".");
  while (segments.length > 2 && FUNCTION_KEYS.has(segments.at(-1)!)) segments.pop();
  return segments.join(".");
};

/**
 * Flow- and context-insensitive points-to over namespace refs (`r:oni.threads`) and user functions
 * (`f:<id>`), to a fixed point. `u` is a value not modelled, `c` a code constructor. Port of the
 * measured r4 analyser with the r6 R10/R11 fixes; every syntactic call site counts.
 */
const analyseProgram = (program: AstNode, lineOfOffset: (offset: number) => number): Analysis => {
  const scopeManager = analyzeScope(program as unknown as Parameters<typeof analyzeScope>[0], {
    ecmaVersion: 2022,
    sourceType: "module",
    childVisitorKeys: KEYS,
    fallback: "iteration",
  });
  const variableOf = new Map<object, ScopeVariable>();
  const usesArguments = new Set<object>();
  for (const scope of scopeManager.scopes) {
    for (const variable of scope.variables as unknown as ReadonlyArray<ScopeVariable>) {
      for (const identifier of variable.identifiers) variableOf.set(identifier, variable);
      if (variable.name === "arguments" && scope.block && variable.references.length > 0) {
        usesArguments.add(scope.block);
      }
    }
    for (const reference of scope.references) {
      if (reference.resolved) {
        variableOf.set(reference.identifier, reference.resolved as unknown as ScopeVariable);
      }
    }
  }

  const functionIds = new Map<AstNode, number>();
  const functionNodes: Array<AstNode> = [];
  const functionId = (node: AstNode) => {
    let id = functionIds.get(node);
    if (id === undefined) {
      id = functionNodes.length;
      functionIds.set(node, id);
      functionNodes.push(node);
    }
    return id;
  };
  type EnvKey = ScopeVariable | string;
  const env = new Map<EnvKey, ValueSet>();
  const functionReturns = new Map<number, ValueSet>();
  const escapedFunctions = new Set<number>();
  const calls = new Set<string>();
  const wild = new Set<string>();
  const pushHeads = new Map<AstNode, PushHead>();
  const fetches = new Map<string, ManifestFetch>();
  const dynamic: Array<{ node: AstNode | undefined; path: string; why: string; line: number }> = [];
  let changed = false;

  const addTo = <K>(map: Map<K, ValueSet>, key: K, values: Iterable<Value>) => {
    let set = map.get(key);
    if (set === undefined) map.set(key, (set = new Set()));
    for (const value of values) {
      if (!set.has(value)) {
        set.add(value);
        changed = true;
      }
    }
  };
  const addOne = (set: Set<string | number>, value: string | number) => {
    if (!set.has(value)) {
      set.add(value);
      changed = true;
    }
  };
  const keyFor = (identifier: AstNode): EnvKey =>
    variableOf.get(identifier) ?? `global:${text(identifier, "name")}`;
  const isRef = (value: Value) => value.startsWith("r:");
  const isFunction = (value: Value) => value.startsWith("f:");
  const markDynamic = (path: string, node: AstNode | undefined, why: string) => {
    addOne(wild, path === "$g" ? "*" : path);
    if (!dynamic.some((entry) => entry.node === node && entry.path === path && entry.why === why)) {
      dynamic.push({ node, path, why, line: node === undefined ? 0 : lineOfOffset(node.start) });
    }
  };
  const escape = (values: Iterable<Value>, node?: AstNode) => {
    for (const value of values) {
      if (value === "r:$g") markDynamic("$g", node, "the global object escapes");
      else if (isRef(value)) addOne(wild, value.slice(2));
      else if (isFunction(value)) addOne(escapedFunctions, Number(value.slice(2)));
      else if (value === "c") markDynamic("$g", node, "a code constructor escapes");
    }
  };

  const constants = new Map<ScopeVariable, string | undefined>();
  const fold = (node: AstNode | undefined | null): string | undefined => {
    if (node === undefined || node === null) return undefined;
    switch (node.type) {
      case "Literal":
        return typeof node.value === "string" || typeof node.value === "number"
          ? String(node.value)
          : undefined;
      case "TemplateLiteral": {
        const quasis = children(node, "quasis");
        const expressions = children(node, "expressions");
        const cooked = (quasi: AstNode | null | undefined) => {
          const value = quasi?.value;
          return value !== null && typeof value === "object" && "cooked" in value
            ? String((value as { cooked: unknown }).cooked)
            : undefined;
        };
        let result = cooked(quasis[0]);
        if (result === undefined) return undefined;
        for (const [index, expression] of expressions.entries()) {
          const part = fold(expression);
          const tail = cooked(quasis[index + 1]);
          if (part === undefined || tail === undefined) return undefined;
          result += part + tail;
        }
        return result;
      }
      case "BinaryExpression": {
        if (node.operator !== "+") return undefined;
        const left = fold(child(node, "left"));
        const right = fold(child(node, "right"));
        return left === undefined || right === undefined ? undefined : left + right;
      }
      case "Identifier": {
        const variable = variableOf.get(node);
        if (variable === undefined || variable.defs.length !== 1) return undefined;
        const definition = variable.defs[0]!;
        const id = child(definition.node, "id");
        const init = child(definition.node, "init");
        if (
          definition.type !== "Variable" ||
          definition.parent?.kind !== "const" ||
          id?.type !== "Identifier" ||
          init === undefined
        ) {
          return undefined;
        }
        if (constants.has(variable)) return constants.get(variable);
        constants.set(variable, undefined);
        const result = fold(init);
        constants.set(variable, result);
        return result;
      }
      default:
        return undefined;
    }
  };
  const memberKey = (member: AstNode) => {
    const property = child(member, "property");
    if (property === undefined) return undefined;
    if (member.computed !== true) {
      return property.type === "PrivateIdentifier" ? undefined : text(property, "name");
    }
    return fold(property);
  };

  /** `{ head: <constant> }` folds; anything else that could set `head` is `dynamic`. */
  const pushHeadOf = (first: AstNode | null | undefined): PushHead => {
    if (first === undefined) return OMITTED_HEAD;
    if (first === null || first.type !== "ObjectExpression") return DYNAMIC_HEAD;
    let head: PushHead = OMITTED_HEAD;
    for (const property of children(first, "properties")) {
      if (property === null || property.type !== "Property") return DYNAMIC_HEAD;
      const keyNode = child(property, "key");
      const key =
        property.computed === true
          ? fold(keyNode)
          : keyNode === undefined
            ? undefined
            : (text(keyNode, "name") ?? fold(keyNode));
      if (key === undefined) return DYNAMIC_HEAD;
      if (key !== "head") continue;
      if (property.kind !== "init" || property.method === true) return DYNAMIC_HEAD;
      const value = fold(child(property, "value"));
      head = value === undefined ? DYNAMIC_HEAD : { kind: "literal", head: value };
    }
    return head;
  };

  const member = (values: ValueSet, key: string | undefined, node: AstNode): ValueSet => {
    const out: ValueSet = new Set();
    for (const value of values) {
      if (key === "constructor") out.add("c");
      if (!isRef(value)) {
        out.add("u");
        continue;
      }
      const path = value.slice(2);
      if (key === undefined) {
        markDynamic(path, node, "a computed key");
        continue;
      }
      if (path === "$g") {
        if (ROOTS.has(key)) out.add(`r:${key}`);
        else if (GLOBAL_OBJECT.has(key)) out.add("r:$g");
        else if (key === "eval" || key === "Function") out.add("c");
        else for (const known of env.get(`global:${key}`) ?? []) out.add(known);
        continue;
      }
      if (PROMISE_KEYS.has(key)) {
        escape([value], node);
        continue;
      }
      // R10: an internal key reads past the namespace object.
      if (INTERNAL_KEYS.has(key)) {
        escape([value], node);
        out.add("u");
        continue;
      }
      const handle = HANDLE_RULES.find(
        (rule) => path === rule.root || path.startsWith(`${rule.root}.`),
      );
      if (handle?.builders.has(key) === true) out.add(value);
      else out.add(`r:${handle?.ops.get(key) ?? `${path}.${key}`}`);
    }
    return out;
  };

  const unwrap = (node: AstNode): AstNode => {
    const inner = child(node, "expression");
    return (node.type === "ChainExpression" ||
      node.type === "ParenthesizedExpression" ||
      node.type.startsWith("TS")) &&
      inner !== undefined
      ? unwrap(inner)
      : node;
  };

  const callValue = (callee: AstNode): ValueSet => {
    const out: ValueSet = new Set();
    const target = unwrap(callee);
    const targetObject = target.type === "MemberExpression" ? child(target, "object") : undefined;
    const key = target.type === "MemberExpression" ? memberKey(target) : undefined;
    if (key === "bind" && targetObject !== undefined) {
      for (const value of ev(targetObject)) out.add(value);
    }
    const values =
      key !== undefined && FUNCTION_KEYS.has(key) && targetObject !== undefined
        ? ev(targetObject)
        : ev(target);
    for (const value of values) {
      if (isFunction(value)) {
        for (const returned of functionReturns.get(Number(value.slice(2))) ?? []) out.add(returned);
      } else {
        out.add("u");
      }
    }
    return out;
  };

  const ev = (node: AstNode | undefined | null): ValueSet => {
    if (node === undefined || node === null) return new Set();
    switch (node.type) {
      case "Identifier": {
        const variable = variableOf.get(node);
        const name = text(node, "name") ?? "";
        if (variable !== undefined) return new Set(env.get(variable) ?? []);
        if (ROOTS.has(name)) return new Set([`r:${name}`]);
        if (GLOBAL_OBJECT.has(name)) return new Set(["r:$g"]);
        if (name === "Function" || name === "eval") return new Set(["c"]);
        const global = env.get(`global:${name}`);
        return global === undefined ? new Set(["u"]) : new Set([...global, "u"]);
      }
      case "MemberExpression":
        return member(ev(child(node, "object")), memberKey(node), node);
      case "ChainExpression":
      case "ParenthesizedExpression":
      case "TSAsExpression":
      case "TSNonNullExpression":
      case "TSSatisfiesExpression":
      case "TSTypeAssertion":
        return ev(child(node, "expression"));
      case "ConditionalExpression":
        return new Set([...ev(child(node, "consequent")), ...ev(child(node, "alternate"))]);
      case "LogicalExpression":
        return new Set([...ev(child(node, "left")), ...ev(child(node, "right"))]);
      case "SequenceExpression":
        return ev(children(node, "expressions").at(-1));
      case "AssignmentExpression":
        return node.operator === "="
          ? ev(child(node, "right"))
          : new Set([...ev(child(node, "left")), ...ev(child(node, "right"))]);
      case "AwaitExpression":
        return ev(child(node, "argument"));
      case "YieldExpression":
        return node.delegate === true ? ev(child(node, "argument")) : new Set(["u"]);
      case "FunctionExpression":
      case "ArrowFunctionExpression":
        return new Set([`f:${functionId(node)}`]);
      case "CallExpression":
      case "NewExpression": {
        const callee = child(node, "callee");
        return callee === undefined ? new Set(["u"]) : callValue(callee);
      }
      // R11: a tagged template is a call of its tag.
      case "TaggedTemplateExpression": {
        const tag = child(node, "tag");
        return tag === undefined ? new Set(["u"]) : callValue(tag);
      }
      default:
        return new Set(["u"]);
    }
  };

  const bind = (pattern: AstNode | undefined | null, values: ValueSet) => {
    if (pattern === undefined || pattern === null) return;
    switch (pattern.type) {
      case "Identifier":
        addTo(env, keyFor(pattern), values);
        return;
      case "MemberExpression":
        escape(values, pattern);
        // R10: a store through a destructuring target writes on its object.
        escape(ev(child(pattern, "object")), pattern);
        return;
      case "AssignmentPattern":
        bind(child(pattern, "left"), new Set([...values, ...ev(child(pattern, "right"))]));
        return;
      case "RestElement":
        bind(child(pattern, "argument"), values);
        return;
      case "ObjectPattern":
        for (const property of children(pattern, "properties")) {
          if (property === null) continue;
          if (property.type === "RestElement") {
            bind(child(property, "argument"), values);
            continue;
          }
          const keyNode = child(property, "key");
          const key =
            property.computed === true
              ? fold(keyNode)
              : keyNode === undefined
                ? undefined
                : (text(keyNode, "name") ?? String(keyNode.value));
          bind(child(property, "value"), member(values, key, property));
        }
        return;
      case "ArrayPattern":
        if ([...values].some(isRef)) escape(values, pattern);
        for (const element of children(pattern, "elements")) bind(element, new Set(["u"]));
        return;
      default:
        return;
    }
  };

  const isFunctionNode = (node: AstNode) =>
    node.type === "FunctionDeclaration" ||
    node.type === "FunctionExpression" ||
    node.type === "ArrowFunctionExpression";
  const topFunctions = new Set<AstNode>();
  for (const top of children(program, "body")) {
    // 3b runs the wrapper as a module's default export.
    const statement =
      top?.type === "ExportDefaultDeclaration" ? (child(top, "declaration") ?? null) : top;
    if (
      statement?.type === "FunctionDeclaration" &&
      text(child(statement, "id") ?? statement, "name") === "__oniMain"
    ) {
      topFunctions.add(statement);
    }
  }

  const argument = (node: AstNode) =>
    node.type === "SpreadElement" ? child(node, "argument") : node;
  const bindArguments = (
    functionNode: AstNode,
    args: ReadonlyArray<AstNode | null>,
    argumentOffset: number,
    parameterOffset: number,
  ) => {
    const parameters = children(functionNode, "params");
    const passed = args.slice(argumentOffset);
    if (usesArguments.has(functionNode)) {
      for (const arg of passed) if (arg !== null) escape(ev(argument(arg)), arg);
    }
    let spread = false;
    for (const [index, arg] of passed.entries()) {
      if (arg === null) continue;
      if (arg.type === "SpreadElement") {
        spread = true;
        escape(ev(child(arg, "argument")), arg);
        continue;
      }
      if (spread) {
        escape(ev(arg), arg);
        continue;
      }
      const parameter = parameters[index + parameterOffset];
      if (parameter === undefined || parameter === null) continue;
      if (parameter.type === "RestElement") {
        for (const rest of passed.slice(index)) if (rest !== null) escape(ev(argument(rest)), rest);
        break;
      }
      bind(parameter, ev(arg));
    }
  };

  const addFetch = (op: ManifestFetch["op"], origin: string | undefined) => {
    const key = `${op} ${origin ?? ""}`;
    if (!fetches.has(key)) fetches.set(key, origin === undefined ? { op } : { op, origin });
  };
  // A read only when `init` is absent, or a literal object whose `method` is absent or folds to
  // GET/HEAD; a spread, a computed key that does not fold or any other `init` may write.
  const readsOnly = (init: AstNode | null | undefined) => {
    if (init === undefined || init === null) return true;
    const node = unwrap(init);
    if (node.type !== "ObjectExpression") return false;
    let method: AstNode | undefined;
    for (const property of children(node, "properties")) {
      if (property === null || property.type !== "Property") return false;
      const keyNode = child(property, "key");
      const key =
        property.computed === true
          ? fold(keyNode)
          : keyNode === undefined
            ? undefined
            : (text(keyNode, "name") ??
              (typeof keyNode.value === "string" ? keyNode.value : undefined));
      if (key === undefined) return false;
      if (key === "method") method = child(property, "value");
    }
    if (method === undefined) return true;
    const folded = fold(method);
    return folded !== undefined && READ_METHODS.has(folded.toUpperCase());
  };
  const classifyFetch = (args: ReadonlyArray<AstNode | null>) => {
    const urlNode = args[0];
    const url =
      urlNode === undefined || urlNode === null || urlNode.type === "SpreadElement"
        ? undefined
        : fold(urlNode);
    const origin = url !== undefined && URL.canParse(url) ? new URL(url).origin : undefined;
    const spread = args.some((arg) => arg?.type === "SpreadElement");
    addFetch(!spread && readsOnly(args[1]) ? FETCH_READ_OP : FETCH_WRITE_OP, origin);
  };

  const onCall = (node: AstNode) => {
    const tagged = node.type === "TaggedTemplateExpression";
    const rawCallee = child(node, tagged ? "tag" : "callee");
    if (rawCallee === undefined) return;
    const callee = unwrap(rawCallee);
    const quasi = tagged ? child(node, "quasi") : undefined;
    const args = tagged
      ? quasi === undefined
        ? []
        : children(quasi, "expressions")
      : children(node, "arguments");
    const calleeValues = ev(callee);
    if (calleeValues.has("c")) markDynamic("$g", node, "code from a string");
    for (const value of calleeValues) {
      if (isRef(value) && value !== "r:$g") addOne(calls, value.slice(2));
    }
    // A direct call folds its `head`; `.call`, `.apply`, `.bind` or a tag does not.
    const reachesCreate = [...calleeValues].some(
      (value) => isRef(value) && withoutFunctionKey(value.slice(2)) === PULL_REQUEST_CREATE,
    );
    if (reachesCreate) {
      pushHeads.set(
        node,
        !tagged && calleeValues.has(`r:${PULL_REQUEST_CREATE}`)
          ? pushHeadOf(args[0])
          : DYNAMIC_HEAD,
      );
    }
    if (calleeValues.has(`r:${FETCH_PATH}`)) {
      if (tagged) {
        addFetch(FETCH_READ_OP, undefined);
        addFetch(FETCH_WRITE_OP, undefined);
      } else {
        classifyFetch(args);
      }
    }
    let functionTargets = [...calleeValues].filter(isFunction);
    let known = calleeValues.size > 0 && [...calleeValues].every(isFunction);
    let argumentOffset = 0;
    const key = callee.type === "MemberExpression" ? memberKey(callee) : undefined;
    const calleeObject = callee.type === "MemberExpression" ? child(callee, "object") : undefined;
    if (key !== undefined && FUNCTION_KEYS.has(key) && calleeObject !== undefined) {
      const objectValues = ev(calleeObject);
      if (key !== "bind") {
        for (const value of objectValues) {
          if (isRef(value) && value !== "r:$g") addOne(calls, value.slice(2));
        }
      }
      if (objectValues.has(`r:${FETCH_PATH}`)) {
        addFetch(FETCH_READ_OP, undefined);
        addFetch(FETCH_WRITE_OP, undefined);
      }
      if (key === "call") {
        functionTargets = [...objectValues].filter(isFunction);
        known = functionTargets.length > 0 && [...objectValues].every(isFunction);
        argumentOffset = 1;
        // R11: `fn.call(thisArg)` hands thisArg to the function as `this`.
        const thisArg = args[0];
        if (thisArg !== undefined && thisArg !== null) escape(ev(argument(thisArg)), thisArg);
      } else if (key === "apply") {
        functionTargets = [...objectValues].filter(isFunction);
        known = false;
      } else {
        known = false;
        for (const value of objectValues) if (isFunction(value)) functionTargets.push(value);
      }
    }
    for (const target of functionTargets) {
      const functionNode = functionNodes[Number(target.slice(2))];
      if (functionNode === undefined) continue;
      // A tag receives the strings array first, then the substitutions.
      if (tagged) bind(children(functionNode, "params")[0], new Set(["u"]));
      bindArguments(functionNode, args, argumentOffset, tagged ? 1 : 0);
    }
    const refCallee = calleeValues.size > 0 && [...calleeValues].every(isRef);
    if (!known && !refCallee) {
      for (const arg of args) if (arg !== null) escape(ev(argument(arg)), arg);
    }
  };

  const walk = (node: AstNode, parent: AstNode | null, functionStack: ReadonlyArray<AstNode>) => {
    switch (node.type) {
      case "FunctionDeclaration": {
        const id = child(node, "id");
        if (id !== undefined) addTo(env, keyFor(id), [`f:${functionId(node)}`]);
        break;
      }
      case "VariableDeclarator": {
        const init = child(node, "init");
        if (init !== undefined) bind(child(node, "id"), ev(init));
        break;
      }
      case "AssignmentExpression": {
        const left = child(node, "left");
        const right = child(node, "right");
        if (left?.type === "MemberExpression") {
          escape(ev(right), node);
          // R10: writing any property escapes the receiver.
          escape(ev(child(left, "object")), node);
        } else {
          bind(left, node.operator === "=" ? ev(right) : new Set([...ev(left), ...ev(right)]));
        }
        break;
      }
      case "UpdateExpression":
      case "UnaryExpression": {
        const target = child(node, "argument");
        if (
          target?.type === "MemberExpression" &&
          (node.type === "UpdateExpression" || node.operator === "delete")
        ) {
          escape(ev(child(target, "object")), node);
        }
        break;
      }
      case "CallExpression":
      case "NewExpression":
      case "TaggedTemplateExpression":
        onCall(node);
        break;
      case "Property":
        if (parent?.type === "ObjectExpression") escape(ev(child(node, "value")), node);
        break;
      case "PropertyDefinition":
      // R11: class methods, getters and constructors escape like object methods.
      case "MethodDefinition":
        escape(ev(child(node, "value")), node);
        break;
      case "SpreadElement":
        if (parent?.type === "ObjectExpression" || parent?.type === "ArrayExpression") {
          escape(ev(child(node, "argument")), node);
        }
        break;
      case "ArrayExpression":
        for (const element of children(node, "elements")) {
          if (element !== null && element.type !== "SpreadElement") escape(ev(element), node);
        }
        break;
      case "ReturnStatement": {
        const owner = functionStack.at(-1);
        const returned = child(node, "argument");
        if (owner !== undefined && !topFunctions.has(owner) && returned !== undefined) {
          // R11: a generator's return value leaves through `.next()`, which is not modelled.
          if (owner.generator === true) escape(ev(returned), node);
          else addTo(functionReturns, functionId(owner), ev(returned));
        }
        break;
      }
      case "YieldExpression":
        escape(ev(child(node, "argument")), node);
        break;
      case "ThrowStatement":
        escape(ev(child(node, "argument")), node);
        break;
      case "ForOfStatement":
      case "ForInStatement": {
        escape(ev(child(node, "right")), node);
        const left = child(node, "left");
        bind(
          left?.type === "VariableDeclaration"
            ? (() => {
                const declarator = children(left, "declarations")[0];
                return declarator === null || declarator === undefined
                  ? undefined
                  : child(declarator, "id");
              })()
            : left,
          new Set(["u"]),
        );
        break;
      }
      case "CatchClause": {
        const parameter = child(node, "param");
        if (parameter !== undefined) bind(parameter, new Set(["u"]));
        break;
      }
      case "WithStatement":
        markDynamic("$g", node, "with");
        break;
      case "ImportExpression":
        markDynamic("$g", node, "import()");
        break;
      default:
        break;
    }
    if (node.type === "ArrowFunctionExpression" && node.expression === true) {
      addTo(functionReturns, functionId(node), ev(child(node, "body")));
    }
    if (isFunctionNode(node)) {
      const unknownCallers = escapedFunctions.has(functionId(node)) || topFunctions.has(node);
      for (const parameter of children(node, "params")) {
        bind(parameter, unknownCallers ? new Set(["u"]) : new Set());
      }
    }
    const inner = isFunctionNode(node) ? [...functionStack, node] : functionStack;
    for (const key of KEYS[node.type as keyof typeof KEYS] ?? Object.keys(node)) {
      const value = node[key];
      if (Array.isArray(value)) {
        for (const item of value) if (isNode(item)) walk(item, node, inner);
      } else if (isNode(value)) {
        walk(value, node, inner);
      }
    }
  };

  let rounds = 0;
  do {
    changed = false;
    walk(program, null, []);
    for (const id of escapedFunctions) escape(functionReturns.get(id) ?? []);
    rounds++;
  } while (changed && rounds < 100);

  return {
    calls: [...calls].toSorted(),
    wild: [...wild].toSorted(),
    pushHeads: [...pushHeads.entries()]
      .toSorted(([left], [right]) => left.start - right.start)
      .map(([, head]) => head),
    dynamic: dynamic.map(({ path, why, line }) => ({ path, why, line })),
    fetches: [...fetches.values()].toSorted((a, b) =>
      `${a.op} ${a.origin ?? ""}`.localeCompare(`${b.op} ${b.origin ?? ""}`),
    ),
  };
};

export const manifestDigest = (calls: ReadonlyArray<string>, wild: ReadonlyArray<string>) =>
  sha256Hex(canonicalJson({ calls: [...calls].toSorted(), wild: [...wild].toSorted() }));

/** 3b: `CodeModeStateTransform.build`'s texts, so the analyser neither wraps nor strips. */
export interface PreparedAnalysis {
  /** `decls(used) + code` as a JavaScript module, never run. */
  readonly analysisText: string;
  /** `analysisText` line (index + 1) → the user's line, 0 where none maps. */
  readonly analysisMap: ReadonlyArray<number>;
  /** The `analysisText` lines each saved declaration occupies, 1-based and inclusive. */
  readonly declarations: ReadonlyArray<{
    readonly name: string;
    readonly execId: string;
    readonly startLine: number;
    readonly endLine: number;
  }>;
  /** What the VM runs: `Manifest.source`. */
  readonly source: string;
  readonly sourceMap: ReadonlyArray<number>;
}

const rejectedGlobal = (analysis: Analysis, position: (line: number) => object) => {
  const global = analysis.dynamic.find((entry) => entry.path === "$g");
  return oniError(
    "invalid_arguments",
    `The script cannot be approved: ${global?.why ?? "it reaches the global object"}.`,
    {
      reason: "manifest_rejected",
      tool: "run_code",
      data: {
        ...position(global?.line ?? 0),
        why: global?.why ?? "the global object escapes",
      },
    },
  );
};

const manifestOf = (
  analysis: Analysis,
  source: string,
  lineMap: ReadonlyArray<number>,
): Manifest => {
  const calls = [...new Set(analysis.calls.map(withoutFunctionKey))].toSorted();
  const wild = [...new Set(analysis.wild.map(withoutFunctionKey))].toSorted();
  const createIsWild = wild.some(
    (path) => path === PULL_REQUEST_CREATE || PULL_REQUEST_CREATE.startsWith(`${path}.`),
  );
  return {
    calls,
    wild,
    source,
    digest: manifestDigest(calls, wild),
    lineMap,
    pushHeads: createIsWild ? [...analysis.pushHeads, DYNAMIC_HEAD] : analysis.pushHeads,
    fetches: analysis.fetches,
  };
};

/** Pure: analyse the prepared module; a position inside a saved declaration names it instead. */
const analysePrepared = (prepared: PreparedAnalysis): Manifest | OniError => {
  const parsed = loadOxc().parseSync("script.js", prepared.analysisText, {
    sourceType: "module",
    preserveParens: false,
    range: true,
  });
  if (parsed.errors.length > 0) return compileError(parsed.errors[0]!.message, undefined);
  const analysis = analyseProgram(
    parsed.program as unknown as AstNode,
    (offset) => lineColumn(prepared.analysisText, offset).line,
  );
  if (analysis.wild.includes("*")) {
    return rejectedGlobal(analysis, (line) => {
      const declaration = prepared.declarations.find(
        (entry) => line >= entry.startLine && line <= entry.endLine,
      );
      if (declaration !== undefined) {
        return { declaration: { name: declaration.name, execId: declaration.execId } };
      }
      return { line: prepared.analysisMap[line - 1] ?? 0 };
    });
  }
  return manifestOf(analysis, prepared.source, prepared.sourceMap);
};

/** Pure: analyse one script, or with 3b's `prepared` texts the module built around it. */
export const analyseScript = (code: string, prepared?: PreparedAnalysis): Manifest | OniError => {
  if (prepared !== undefined) return analysePrepared(prepared);
  const wrapped = wrapScript(code);
  if ("error" in wrapped) return wrapped.error;
  const { parseSync, transformSync } = loadOxc();
  const out = transformSync("script.ts", wrapped.wrapped, {
    lang: "ts",
    sourceType: "module",
    target: "es2024",
    sourcemap: true,
  });
  const userLines = code.split("\n").length;
  if (out.errors.length > 0) return compileError(out.errors[0]!.message, undefined);
  const lineMap = decodeLines(out.map?.mappings ?? "").map((line) =>
    line === 0 ? 0 : userLine(line, userLines),
  );
  const parsed = parseSync("script.js", out.code, {
    sourceType: "module",
    preserveParens: false,
    range: true,
  });
  if (parsed.errors.length > 0) return compileError(parsed.errors[0]!.message, undefined);
  const analysis = analyseProgram(parsed.program as unknown as AstNode, (offset) => {
    const generated = lineColumn(out.code, offset).line;
    return lineMap[generated - 1] ?? 0;
  });
  if (analysis.wild.includes("*")) return rejectedGlobal(analysis, (line) => ({ line }));
  return manifestOf(analysis, out.code, lineMap);
};

const isOniError = Schema.is(OniError);

export class CodeModeManifestAnalyser extends Context.Service<
  CodeModeManifestAnalyser,
  {
    readonly analyse: (
      code: string,
      prepared?: PreparedAnalysis,
    ) => Effect.Effect<Manifest, OniError>;
  }
>()("onicode/codeMode/CodeModeManifestAnalyser") {}

export const layer = Layer.succeed(
  CodeModeManifestAnalyser,
  CodeModeManifestAnalyser.of({
    analyse: Effect.fn("CodeMode.analyse")(function* (code: string, prepared?: PreparedAnalysis) {
      const result = analyseScript(code, prepared);
      if (isOniError(result)) return yield* result;
      return result;
    }),
  }),
);
