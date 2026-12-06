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
import { EXEC_READ_OPS } from "./ops/execOps.ts";
import { FETCH_READ_OP, FETCH_WRITE_OP } from "./taint.ts";
import {
  UI_SURFACES,
  type UiAnalyserMember,
  type UiSurfaceSpec,
  uiSurfaceAnalyserRules,
} from "./UiSurfaceSpec.ts";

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
  /**
   * One per distinct `(op, execId)` of the script's reads of another exec's result; `execId` when
   * a direct call's first argument folds.
   */
  readonly execReads: ReadonlyArray<ManifestExecRead>;
  /** UI ops with `sinkArgs` that some call site passes data that does not fold to a constant. */
  readonly dataSinks: ReadonlyArray<string>;
}

export interface ManifestFetch {
  readonly op: typeof FETCH_READ_OP | typeof FETCH_WRITE_OP;
  readonly origin?: string;
}

export interface ManifestExecRead {
  readonly op: string;
  readonly execId?: string;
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
const PULL_REQUEST_CREATE = "oni.pullRequests.create";
const OMITTED_HEAD: PushHead = { kind: "omitted" };
const DYNAMIC_HEAD: PushHead = { kind: "dynamic" };

/** The handle lattice of every UI surface, keyed by class name (unique across surfaces). */
interface HandleRules {
  /** Root global → the class of its one instance. */
  readonly roots: ReadonlyMap<string, string>;
  readonly classes: ReadonlyMap<
    string,
    {
      readonly expect?: string | undefined;
      readonly members: ReadonlyMap<string, UiAnalyserMember>;
    }
  >;
  /** Class → the wildcard prefixes an escaped handle of it widens to. */
  readonly covers: ReadonlyMap<string, ReadonlyArray<string>>;
  /** Op → the arguments that carry the script's data (`OpMeta.sinkArgs`). */
  readonly sinkArgs: ReadonlyMap<string, ReadonlyArray<number | string>>;
}

const handleRulesCache = new WeakMap<ReadonlyArray<UiSurfaceSpec>, HandleRules>();

/**
 * An escaped handle widens to the ops it can still reach and no more: every op of its class and
 * of each class its builders, op results and `expect` lead to, written as the fewest namespace
 * prefixes whose expansion over its surface's ops is exactly that set (a browser Locator:
 * `browser.locator` and `browser.expect`; the `browser` root: `browser`).
 */
const handleRulesOf = (surfaces: ReadonlyArray<UiSurfaceSpec>): HandleRules => {
  const cached = handleRulesCache.get(surfaces);
  if (cached !== undefined) return cached;
  const roots = new Map<string, string>();
  const classes = new Map<
    string,
    {
      readonly expect?: string | undefined;
      readonly members: ReadonlyMap<string, UiAnalyserMember>;
    }
  >();
  const surfaceOps = new Map<string, ReadonlyArray<string>>();
  for (const spec of surfaces) {
    const rules = uiSurfaceAnalyserRules(spec);
    roots.set(rules.root, rules.rootClass);
    for (const [name, handle] of rules.classes) {
      classes.set(name, handle);
      surfaceOps.set(name, rules.ops);
    }
  }
  const covers = new Map<string, ReadonlyArray<string>>();
  for (const name of classes.keys()) {
    const reached = new Set([name]);
    const queue = [name];
    const ops = new Set<string>();
    while (queue.length > 0) {
      const handle = classes.get(queue.pop()!);
      if (handle === undefined) continue;
      const next: Array<string> = handle.expect === undefined ? [] : [handle.expect];
      for (const member of handle.members.values()) {
        if (member.op !== undefined) ops.add(member.op);
        if (member.returns !== undefined) next.push(member.returns);
      }
      for (const other of next) {
        if (reached.has(other)) continue;
        reached.add(other);
        queue.push(other);
      }
    }
    const all = surfaceOps.get(name) ?? [];
    const prefixes = new Set<string>();
    for (const op of ops) {
      const segments = op.split(".");
      for (let length = 1; length <= segments.length; length++) {
        const prefix = segments.slice(0, length).join(".");
        const exact = all.every(
          (other) => (other !== prefix && !other.startsWith(`${prefix}.`)) || ops.has(other),
        );
        if (exact) {
          prefixes.add(prefix);
          break;
        }
      }
    }
    covers.set(
      name,
      [...prefixes]
        .filter((prefix) => ![...prefixes].some((other) => prefix.startsWith(`${other}.`)))
        .toSorted(),
    );
  }
  const sinkArgs = new Map(
    surfaces.flatMap((spec) =>
      spec.ops.flatMap((op) => (op.sinkArgs === undefined ? [] : [[op.op, op.sinkArgs] as const])),
    ),
  );
  const rules = { roots, classes, covers, sinkArgs };
  handleRulesCache.set(surfaces, rules);
  return rules;
};

/** Array methods a handle list keeps its element type through (R6). */
const LIST_PRESERVING = new Set([
  "slice",
  "concat",
  "filter",
  "reverse",
  "toReversed",
  "sort",
  "toSorted",
  "splice",
  "toSpliced",
  "with",
  "flat",
  "fill",
  "copyWithin",
  "values",
]);
const LIST_ELEMENT = new Set(["at", "pop", "shift", "find", "findLast"]);
/** Callbacks called with `(element, index, list)`. */
const LIST_EACH = new Set([
  "forEach",
  "map",
  "flatMap",
  "some",
  "every",
  "find",
  "findLast",
  "findIndex",
  "findLastIndex",
  "filter",
]);
const LIST_REDUCE = new Set(["reduce", "reduceRight"]);
const LIST_SORT = new Set(["sort", "toSorted"]);
const LIST_DATA = new Set([
  "length",
  "indexOf",
  "lastIndexOf",
  "includes",
  "join",
  "keys",
  "entries",
  "push",
  "unshift",
]);
/** The arguments a mutating list method stores into the list, by method. */
const LIST_STORES: Readonly<Record<string, number>> = {
  push: 0,
  unshift: 0,
  splice: 2,
  with: 1,
  fill: 0,
};
const LIST_METHODS = new Set([
  ...LIST_PRESERVING,
  ...LIST_ELEMENT,
  ...LIST_EACH,
  ...LIST_REDUCE,
  ...LIST_DATA,
]);
const STATIC_CALLS = new Set(["Promise.all", "Promise.race", "Promise.any", "Array.from"]);
const INDEX_KEY = /^(?:0|[1-9]\d*)$/u;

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
  readonly execReads: ReadonlyArray<ManifestExecRead>;
  readonly dataSinks: ReadonlyArray<string>;
}

/** `oni.x.read.call` names the same function as `oni.x.read`. */
const withoutFunctionKey = (path: string) => {
  const segments = path.split(".");
  while (segments.length > 2 && FUNCTION_KEYS.has(segments.at(-1)!)) segments.pop();
  return segments.join(".");
};

/**
 * Flow- and context-insensitive points-to over namespace refs (`r:oni.threads`), user functions
 * (`f:<id>`) and UI handles, to a fixed point; `u` is unmodelled, `c` a code constructor. Port of
 * the measured r4 analyser with the r6 rules; every syntactic call site counts.
 */
const analyseProgram = (
  program: AstNode,
  lineOfOffset: (offset: number) => number,
  rules: HandleRules,
): Analysis => {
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
  const execReads = new Map<string, ManifestExecRead>();
  const dataSinks = new Set<string>();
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
  // Handles (R1–R9): `h:` handle, `l:` list, `n:` entries iterator, `p:` [index, handle] pair, `d:`
  // dynamic list read, each `:<Class>`; `b:<Class>` builder, `m:<op>|<returns>` op, `k` local,
  // `a:<method>:<Class>` list method, `q:<then|catch|finally>`, `t:<id>` a `Promise.all` tuple, `x:*` expect.
  const isUi = (value: Value) =>
    value === "k" || (value[1] === ":" && "hlnpdbmaqtx".includes(value[0]!));
  /** A value a handle op's promise can resolve to: what `await`, `.then` and lists carry. */
  const isUiData = (value: Value) => value[1] === ":" && "hlnpt".includes(value[0]!);
  const classOf = (value: Value) =>
    value.startsWith("a:") ? value.slice(value.indexOf(":", 2) + 1) : value.slice(2);
  const tuples = new Map<number, ReadonlyArray<ValueSet>>();
  const tupleOf = (value: Value) => tuples.get(Number(value.slice(2))) ?? [];
  const methodOf = (op: string, returns: string | undefined, list: boolean): Value =>
    `m:${op}|${returns === undefined ? "" : list ? `${returns}[]` : returns}`;
  /** What calling an op method value yields. */
  const opResult = (value: Value): ValueSet => {
    const returns = value.slice(value.indexOf("|") + 1);
    if (returns === "") return new Set(["u"]);
    return new Set([returns.endsWith("[]") ? `l:${returns.slice(0, -2)}` : `h:${returns}`]);
  };
  const markDynamic = (path: string, node: AstNode | undefined, why: string) => {
    addOne(wild, path === "$g" ? "*" : path);
    if (!dynamic.some((entry) => entry.node === node && entry.path === path && entry.why === why)) {
      dynamic.push({ node, path, why, line: node === undefined ? 0 : lineOfOffset(node.start) });
    }
  };
  const escapedTuples = new Set<string>();
  const escape = (values: Iterable<Value>, node?: AstNode) => {
    for (const value of values) {
      if (value === "r:$g") markDynamic("$g", node, "the global object escapes");
      else if (isRef(value)) addOne(wild, value.slice(2));
      else if (isFunction(value)) addOne(escapedFunctions, Number(value.slice(2)));
      else if (value === "c") markDynamic("$g", node, "a code constructor escapes");
      else if (isUi(value)) escapeUi(value, node);
    }
  };
  // R2: a handle, list or builder widens to what its class reaches; an op method to its op and
  // what its result's class reaches.
  const escapeUi = (value: Value, node?: AstNode) => {
    switch (value[0]) {
      case "m": {
        addOne(wild, value.slice(2, value.indexOf("|")));
        const returns = value.slice(value.indexOf("|") + 1).replace(/\[\]$/u, "");
        for (const prefix of rules.covers.get(returns) ?? []) addOne(wild, prefix);
        return;
      }
      case "t":
        if (escapedTuples.has(value)) return;
        escapedTuples.add(value);
        for (const element of tupleOf(value)) escape(element, node);
        escapedTuples.delete(value);
        return;
      case "h":
      case "l":
      case "n":
      case "p":
      case "d":
      case "b":
      case "a":
        for (const prefix of rules.covers.get(classOf(value)) ?? []) addOne(wild, prefix);
        return;
      default:
        return;
    }
  };

  // Numbers stay numbers until a string joins them, so `1 + 2 + "x"` folds to "3x" as it runs.
  const constants = new Map<ScopeVariable, string | number | undefined>();
  const foldValue = (node: AstNode | undefined | null): string | number | undefined => {
    if (node === undefined || node === null) return undefined;
    switch (node.type) {
      case "Literal":
        return typeof node.value === "string" || typeof node.value === "number"
          ? node.value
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
          const part = foldValue(expression);
          const tail = cooked(quasis[index + 1]);
          if (part === undefined || tail === undefined) return undefined;
          result += part + tail;
        }
        return result;
      }
      case "BinaryExpression": {
        if (node.operator !== "+") return undefined;
        const left = foldValue(child(node, "left"));
        const right = foldValue(child(node, "right"));
        if (left === undefined || right === undefined) return undefined;
        return typeof left === "number" && typeof right === "number"
          ? left + right
          : `${left}${right}`;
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
        const result = foldValue(init);
        constants.set(variable, result);
        return result;
      }
      default:
        return undefined;
    }
  };
  const fold = (node: AstNode | undefined | null) => {
    const value = foldValue(node);
    return value === undefined ? undefined : String(value);
  };
  const propertyName = (property: AstNode) => {
    const keyNode = child(property, "key");
    if (property.computed === true) return fold(keyNode);
    return keyNode === undefined
      ? undefined
      : (text(keyNode, "name") ?? (typeof keyNode.value === "string" ? keyNode.value : undefined));
  };
  /** Data the script wrote into its own text: literals and `const`s of them, however nested. */
  const isConstant = (raw: AstNode | null | undefined, seen = new Set<AstNode>()): boolean => {
    if (raw === undefined || raw === null) return true;
    if (seen.has(raw)) return false;
    seen.add(raw);
    const node = unwrap(raw);
    if (node.type === "Literal" || foldValue(node) !== undefined) return true;
    switch (node.type) {
      case "Identifier": {
        const variable = variableOf.get(node);
        if (variable === undefined) return text(node, "name") === "undefined";
        const definition = variable.defs.length === 1 ? variable.defs[0]! : undefined;
        return (
          definition !== undefined &&
          definition.type === "Variable" &&
          definition.parent?.kind === "const" &&
          child(definition.node, "id")?.type === "Identifier" &&
          isConstant(child(definition.node, "init") ?? null, seen)
        );
      }
      case "UnaryExpression":
        return (
          ["-", "+", "!"].includes(String(node.operator)) &&
          isConstant(child(node, "argument"), seen)
        );
      case "TemplateLiteral":
        return children(node, "expressions").every((expression) => isConstant(expression, seen));
      case "ArrayExpression":
        return children(node, "elements").every(
          (element) =>
            element !== null && element.type !== "SpreadElement" && isConstant(element, seen),
        );
      case "ObjectExpression":
        return children(node, "properties").every((property) => {
          if (property === null || property.type !== "Property" || property.kind !== "init") {
            return false;
          }
          const name = propertyName(property);
          return (
            name !== undefined &&
            (name !== "__proto__" || property.computed === true) &&
            isConstant(child(property, "value"), seen)
          );
        });
      default:
        return false;
    }
  };
  /** Whether a call's data arguments (`OpMeta.sinkArgs`) are all constants; a spread never is. */
  const constantData = (
    sinkArgs: ReadonlyArray<number | string>,
    args: ReadonlyArray<AstNode | null>,
  ) => {
    if (args.some((arg) => arg?.type === "SpreadElement")) return false;
    const first = args[0];
    const object = first === undefined || first === null ? undefined : unwrap(first);
    return sinkArgs.every((spec) => {
      if (typeof spec === "number") return isConstant(args[spec]);
      if (object === undefined) return true;
      if (object.type !== "ObjectExpression") return isConstant(object);
      return children(object, "properties").every((property) => {
        if (property === null || property.type !== "Property" || property.kind !== "init") {
          return false;
        }
        const name = propertyName(property);
        if (name === undefined || (name === "__proto__" && property.computed !== true))
          return false;
        return name !== spec || isConstant(child(property, "value"));
      });
    });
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

  const dynamicHandle = (value: Value, node: AstNode) => {
    for (const prefix of rules.covers.get(classOf(value)) ?? []) {
      markDynamic(prefix, node, "a computed key");
    }
  };
  const uiMember = (value: Value, key: string | undefined, node: AstNode): ReadonlyArray<Value> => {
    if (key === "constructor") return [];
    const cls = value.slice(2);
    switch (value[0]) {
      case "h": {
        if (key === undefined) {
          dynamicHandle(value, node);
          return [];
        }
        const found = rules.classes.get(cls)?.members.get(key);
        if (found === undefined && PROMISE_KEYS.has(key)) return [`q:${key}`];
        // R10: a member the class does not have (an internal or a planted key) escapes the receiver.
        if (found === undefined) {
          escape([value], node);
          return ["u"];
        }
        if (found.op !== undefined) return [methodOf(found.op, found.returns, found.list)];
        if (found.returns === undefined) return ["k"];
        return [found.getter ? `h:${found.returns}` : `b:${found.returns}`];
      }
      case "l":
        // R7: a dynamic index is an element, or a list method only a call through it reaches.
        if (key === undefined) return [`h:${cls}`, `d:${cls}`];
        if (INDEX_KEY.test(key)) return [`h:${cls}`];
        if (PROMISE_KEYS.has(key)) return [`q:${key}`];
        if (key === "length") return ["u"];
        if (LIST_METHODS.has(key)) return [`a:${key}:${cls}`];
        escape([value], node);
        return ["u"];
      case "t": {
        const elements = tupleOf(value);
        if (key === undefined) return elements.flatMap((element) => [...element]);
        if (INDEX_KEY.test(key)) return [...(elements[Number(key)] ?? ["u"])];
        if (PROMISE_KEYS.has(key)) return [`q:${key}`];
        if (key === "length") return ["u"];
        escape([value], node);
        return ["u"];
      }
      case "p":
        if (key === "1") return [`h:${cls}`];
        if (key === "0" || key === "length") return ["u"];
        if (key === undefined) return ["u", `h:${cls}`];
        escape([value], node);
        return ["u"];
      case "d":
        if (key !== undefined && !FUNCTION_KEYS.has(key)) return ["u"];
        escape([value], node);
        return ["u"];
      case "n":
        escape([value], node);
        return ["u"];
      case "x":
        if (value === "x:expect" && key === "poll") return ["x:poll"];
        if (value === "x:pollm") return ["x:pollm"];
        return key !== undefined && FUNCTION_KEYS.has(key) ? [value] : ["u"];
      default:
        // A method value: `.call`, `.apply` and `.bind` name the same method.
        return key !== undefined && FUNCTION_KEYS.has(key) ? [value] : ["u"];
    }
  };

  const member = (values: ValueSet, key: string | undefined, node: AstNode): ValueSet => {
    const out: ValueSet = new Set();
    for (const value of values) {
      if (key === "constructor") out.add("c");
      if (isUi(value)) {
        for (const next of uiMember(value, key, node)) out.add(next);
        continue;
      }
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
        const rootClass = rules.roots.get(key);
        if (rootClass !== undefined) out.add(`h:${rootClass}`);
        else if (key === "expect" && rules.roots.size > 0) out.add("x:expect");
        else if (ROOTS.has(key)) out.add(`r:${key}`);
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
      out.add(`r:${path}.${key}`);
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

  const callParts = (node: AstNode) => {
    const tagged = node.type === "TaggedTemplateExpression";
    const rawCallee = child(node, tagged ? "tag" : "callee");
    const quasi = tagged ? child(node, "quasi") : undefined;
    const args = tagged
      ? quasi === undefined
        ? []
        : children(quasi, "expressions")
      : children(node, "arguments");
    return { tagged, rawCallee, args };
  };

  /** `Promise.all`/`race`/`any` and `Array.from` on the frozen intrinsics, not user bindings. */
  const staticCallOf = (callee: AstNode): string | undefined => {
    if (callee.type !== "MemberExpression") return undefined;
    const object = child(callee, "object");
    if (object === undefined) return undefined;
    const inner = unwrap(object);
    const name = text(inner, "name");
    if (
      inner.type !== "Identifier" ||
      name === undefined ||
      variableOf.has(inner) ||
      env.has(`global:${name}`) ||
      looseStatics.has(name)
    ) {
      return undefined;
    }
    const full = `${name}.${memberKey(callee)}`;
    return STATIC_CALLS.has(full) ? full : undefined;
  };
  const argumentOf = new Map<AstNode, { readonly call: AstNode; readonly index: number }>();
  /**
   * `Promise` or `Array` used other than as `new X(...)` or `X.method(...)`: it may be patched
   * (the prelude freezes both, R12), so its statics get no special treatment.
   */
  const looseStatics = new Set<string>();
  const collectArguments = (node: AstNode, parent: AstNode | null, grandparent: AstNode | null) => {
    if (node.type === "CallExpression" || node.type === "NewExpression") {
      for (const [index, arg] of children(node, "arguments").entries()) {
        if (arg !== null) argumentOf.set(unwrap(arg), { call: node, index });
      }
    }
    const name = node.type === "Identifier" ? text(node, "name") : undefined;
    if ((name === "Promise" || name === "Array") && !variableOf.has(node)) {
      const constructed = parent?.type === "NewExpression" && child(parent, "callee") === node;
      const called =
        parent?.type === "MemberExpression" &&
        child(parent, "object") === node &&
        grandparent?.type === "CallExpression" &&
        child(grandparent, "callee") === parent;
      if (!constructed && !called) looseStatics.add(name);
    }
    for (const key of KEYS[node.type as keyof typeof KEYS] ?? Object.keys(node)) {
      const value = node[key];
      if (Array.isArray(value)) {
        for (const item of value) if (isNode(item)) collectArguments(item, node, parent);
      } else if (isNode(value)) {
        collectArguments(value, node, parent);
      }
    }
  };
  collectArguments(program, null, null);
  const deferredOptions = new Map<AstNode, AstNode>();
  /** An array literal `Promise.all`/`race`/`any` takes directly (R9): its elements stay apart. */
  const isPromiseTuple = (node: AstNode) => {
    const site = argumentOf.get(node);
    if (site === undefined || site.index !== 0 || site.call.type !== "CallExpression") return false;
    if (children(node, "elements").some((e) => e === null || e.type === "SpreadElement")) {
      return false;
    }
    const callee = child(site.call, "callee");
    const name = callee === undefined ? undefined : staticCallOf(unwrap(callee));
    return name !== undefined && name !== "Array.from";
  };
  /** R8: an array literal of handles (and spreads of handle lists) is a handle list. */
  const handleList = (node: AstNode): ReadonlySet<string> | undefined => {
    const elements = children(node, "elements");
    const classes = new Set<string>();
    for (const element of elements) {
      if (element === null) return undefined;
      const spread = element.type === "SpreadElement";
      for (const value of ev(spread ? child(element, "argument") : element)) {
        if (!value.startsWith(spread ? "l:" : "h:")) return undefined;
        classes.add(value.slice(2));
      }
    }
    return classes.size === 0 ? undefined : classes;
  };
  const returnsOf = (arg: AstNode | null | undefined): ValueSet => {
    const out: ValueSet = new Set();
    if (arg === undefined || arg === null) return out;
    for (const value of ev(argument(arg))) {
      if (!isFunction(value)) continue;
      for (const returned of functionReturns.get(Number(value.slice(2))) ?? []) out.add(returned);
    }
    return out;
  };
  /** A mapped list: handle results stay a list; anything else in it (a nested list, a ref) escapes. */
  const listOfReturns = (returns: ValueSet, flat: boolean): ValueSet => {
    const out: ValueSet = new Set();
    for (const value of returns) {
      if (value.startsWith("h:") || (flat && value.startsWith("l:")))
        out.add(`l:${value.slice(2)}`);
      else escape([value]);
    }
    return out.size === 0 ? new Set(["u"]) : out;
  };
  const listResult = (
    value: Value,
    args: ReadonlyArray<AstNode | null>,
    offset: number,
  ): ValueSet => {
    const method = value.slice(2, value.indexOf(":", 2));
    const cls = classOf(value);
    if (method === "entries") return new Set([`n:${cls}`]);
    if (LIST_ELEMENT.has(method)) return new Set([`h:${cls}`]);
    if (method === "map" || method === "flatMap") {
      return listOfReturns(returnsOf(args[offset]), method === "flatMap");
    }
    if (LIST_REDUCE.has(method)) {
      const next = args[offset + 1];
      return new Set([
        ...returnsOf(args[offset]),
        ...(next === undefined || next === null ? [] : ev(argument(next))),
      ]);
    }
    if (method === "concat") {
      const out: ValueSet = new Set([`l:${cls}`]);
      for (const arg of args.slice(offset)) {
        if (arg === null) continue;
        for (const other of ev(argument(arg))) {
          if (other.startsWith("l:") || other.startsWith("h:")) out.add(`l:${other.slice(2)}`);
        }
      }
      return out;
    }
    if (LIST_PRESERVING.has(method)) return new Set([`l:${cls}`]);
    return new Set(["u"]);
  };
  const staticValue = (name: string, args: ReadonlyArray<AstNode | null>): ValueSet => {
    const raw = args[0];
    if (raw === undefined || raw === null) return new Set(["u"]);
    const first = unwrap(raw);
    if (first.type === "ArrayExpression" && isPromiseTuple(first)) {
      const elements = children(first, "elements").map((element) =>
        element === null ? new Set<Value>(["u"]) : ev(element),
      );
      if (name === "Promise.all") {
        tuples.set(first.start, elements);
        return new Set([`t:${first.start}`]);
      }
      return new Set(elements.flatMap((element) => [...element]));
    }
    const out: ValueSet = new Set();
    for (const value of ev(argument(first))) {
      if (value.startsWith("l:")) {
        if (name === "Promise.all") out.add(value);
        else if (name === "Array.from") {
          for (const next of args[1] === undefined || args[1] === null
            ? [value]
            : listOfReturns(returnsOf(args[1]), false))
            out.add(next);
        } else out.add(`h:${value.slice(2)}`);
      } else if (value.startsWith("t:") && name !== "Array.from") {
        if (name === "Promise.all") out.add(value);
        else for (const element of tupleOf(value)) for (const next of element) out.add(next);
      } else {
        out.add("u");
      }
    }
    return out.size === 0 ? new Set(["u"]) : out;
  };
  const promiseResult = (
    value: Value,
    receiver: AstNode | undefined,
    args: ReadonlyArray<AstNode | null>,
  ): ValueSet => {
    const settled = receiver === undefined ? [] : [...ev(receiver)].filter(isUiData);
    if (value === "q:finally") return new Set(settled.length === 0 ? ["u"] : settled);
    const returns = new Set([
      ...returnsOf(args[0]),
      ...(value === "q:then" ? returnsOf(args[1]) : []),
    ]);
    if (value === "q:catch") for (const next of settled) returns.add(next);
    return returns.size === 0 ? new Set(["u"]) : returns;
  };

  const callValue = (node: AstNode): ValueSet => {
    const out: ValueSet = new Set();
    const { tagged, rawCallee, args } = callParts(node);
    if (rawCallee === undefined) return new Set(["u"]);
    const target = unwrap(rawCallee);
    const staticName = tagged ? undefined : staticCallOf(target);
    if (staticName !== undefined) return staticValue(staticName, args);
    const targetObject = target.type === "MemberExpression" ? child(target, "object") : undefined;
    const key = target.type === "MemberExpression" ? memberKey(target) : undefined;
    if (key === "bind" && targetObject !== undefined) {
      for (const value of ev(targetObject)) out.add(value);
    }
    const viaFunctionKey =
      key !== undefined && FUNCTION_KEYS.has(key) && targetObject !== undefined;
    const values = viaFunctionKey ? ev(targetObject) : ev(target);
    const offset = viaFunctionKey && key === "call" ? 1 : 0;
    const passed = viaFunctionKey && key !== "call" ? [] : args;
    for (const value of values) {
      if (isFunction(value)) {
        for (const returned of functionReturns.get(Number(value.slice(2))) ?? []) out.add(returned);
      } else if (value.startsWith("b:")) {
        out.add(`h:${value.slice(2)}`);
      } else if (value.startsWith("m:")) {
        for (const next of opResult(value)) out.add(next);
      } else if (value === "x:expect") {
        const arg = passed[offset];
        const subjects = arg === undefined || arg === null ? [] : [...ev(argument(arg))];
        for (const subject of subjects) {
          const expectClass = subject.startsWith("h:")
            ? rules.classes.get(subject.slice(2))?.expect
            : undefined;
          out.add(expectClass === undefined ? "u" : `h:${expectClass}`);
        }
        if (subjects.length === 0) out.add("u");
      } else if (value === "x:poll") {
        out.add("x:pollm");
      } else if (value.startsWith("a:")) {
        for (const next of listResult(value, passed, offset)) out.add(next);
      } else if (value.startsWith("q:")) {
        for (const next of promiseResult(value, viaFunctionKey ? undefined : targetObject, args)) {
          out.add(next);
        }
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
        const rootClass = rules.roots.get(name);
        if (rootClass !== undefined) return new Set([`h:${rootClass}`]);
        if (name === "expect" && rules.roots.size > 0) return new Set(["x:expect"]);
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
      case "NewExpression":
        return callValue(node);
      case "ArrayExpression": {
        const classes = handleList(node);
        return classes === undefined
          ? new Set(["u"])
          : new Set([...classes].map((cls) => `l:${cls}`));
      }
      // R11: a tagged template is a call of its tag.
      case "TaggedTemplateExpression":
        return callValue(node);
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
      case "ArrayPattern": {
        const plain = [...values].filter((value) => !isUiData(value));
        if (plain.some(isRef)) escape(plain, pattern);
        // R5: destructuring a list, a pair or a tuple keeps its elements.
        for (const [index, element] of children(pattern, "elements").entries()) {
          if (element === null) continue;
          const rest = element.type === "RestElement";
          const out: ValueSet = new Set(plain.length > 0 ? ["u"] : []);
          for (const value of values) {
            const cls = value.slice(2);
            if (value.startsWith("l:")) out.add(rest ? value : `h:${cls}`);
            else if (value.startsWith("n:")) {
              if (rest) escape([value], element);
              else out.add(`p:${cls}`);
            } else if (value.startsWith("p:")) {
              if (rest && index <= 1) escape([`h:${cls}`], element);
              out.add(!rest && index === 1 ? `h:${cls}` : "u");
            } else if (value.startsWith("t:")) {
              const elements = tupleOf(value);
              if (rest) for (const left of elements.slice(index)) escape(left, element);
              else for (const next of elements[index] ?? []) out.add(next);
              if (rest) out.add("u");
            } else if (value.startsWith("h:")) {
              escape([value], element);
              out.add("u");
            }
          }
          bind(element, out);
        }
        return;
      }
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

  /** Binds a callback the runtime calls with known values: `params[i]` gets `values[i]`. */
  const bindCallback = (
    callback: AstNode | null | undefined,
    values: ReadonlyArray<ReadonlySet<Value>>,
  ) => {
    if (callback === undefined || callback === null) return;
    for (const target of ev(argument(callback))) {
      const functionNode = isFunction(target) ? functionNodes[Number(target.slice(2))] : undefined;
      if (functionNode === undefined) {
        // A ref, op or unknown value the runtime calls with these values.
        escape([target], callback);
        for (const passed of values) escape(passed, callback);
        continue;
      }
      if (usesArguments.has(functionNode)) for (const passed of values) escape(passed, callback);
      for (const [index, parameter] of children(functionNode, "params").entries()) {
        if (parameter === null) continue;
        if (parameter.type === "RestElement") {
          for (const passed of values.slice(index)) escape(passed, parameter);
          bind(parameter, new Set(["u"]));
          break;
        }
        bind(parameter, new Set(values[index] ?? ["u"]));
      }
    }
  };
  const onListCall = (value: Value, args: ReadonlyArray<AstNode | null>, node: AstNode) => {
    const method = value.slice(2, value.indexOf(":", 2));
    const cls = classOf(value);
    const element = new Set([`h:${cls}`]);
    const plain = new Set(["u"]);
    const self = new Set([`l:${cls}`]);
    if (LIST_REDUCE.has(method)) {
      const init = args[1];
      const accumulator = new Set([
        ...returnsOf(args[0]),
        ...(init === undefined || init === null ? [] : ev(argument(init))),
      ]);
      bindCallback(args[0], [accumulator, element, plain, self]);
      return;
    }
    if (LIST_SORT.has(method)) {
      bindCallback(args[0], [element, element]);
      return;
    }
    if (LIST_EACH.has(method)) {
      bindCallback(args[0], [element, plain, self]);
      // R11: the callback's `this` is not modelled.
      const thisArg = args[1];
      if (thisArg !== undefined && thisArg !== null) escape(ev(argument(thisArg)), thisArg);
      return;
    }
    const stores = LIST_STORES[method];
    if (stores === undefined) return;
    // Storing anything but a handle of the list's class escapes it.
    for (const arg of args.slice(stores)) {
      if (arg === null) continue;
      for (const stored of ev(argument(arg))) if (stored !== `h:${cls}`) escape([stored], node);
    }
  };
  const onPromiseCall = (
    value: Value,
    receiver: AstNode | undefined,
    args: ReadonlyArray<AstNode | null>,
  ) => {
    if (value === "q:finally") {
      bindCallback(args[0], []);
      return;
    }
    const settled = new Set(receiver === undefined ? [] : [...ev(receiver)].filter(isUiData));
    if (value === "q:then") {
      bindCallback(args[0], [settled]);
      bindCallback(args[1], [new Set(["u"])]);
    } else {
      bindCallback(args[0], [new Set(["u"])]);
    }
  };
  /** `Promise.all`/`race`/`any` over a handle list or tuple, and `Array.from(list, fn)`. */
  const onStaticCall = (name: string, args: ReadonlyArray<AstNode | null>, node: AstNode) => {
    const [raw, ...rest] = args;
    if (raw === undefined || raw === null) return;
    const first = unwrap(raw);
    if (first.type === "ArrayExpression" && isPromiseTuple(first)) return;
    const values = ev(argument(first));
    const tracked = (input: Value) =>
      input.startsWith("l:") || (name !== "Array.from" && input.startsWith("t:"));
    for (const input of values) if (!tracked(input)) escape([input], first);
    if (name !== "Array.from") return;
    const lists = [...values].filter((input) => input.startsWith("l:"));
    if (lists.length > 0 && lists.length === values.size) {
      bindCallback(rest[0], [new Set(lists.map((list) => `h:${list.slice(2)}`)), new Set(["u"])]);
      for (const arg of rest.slice(1)) if (arg !== null) escape(ev(argument(arg)), arg);
    } else {
      for (const arg of rest) if (arg !== null) escape(ev(argument(arg)), node);
    }
  };
  /** A handle builder or op, `lastDialog`-like local, or `expect`: their arguments are data to the prelude. */
  const isUiMethod = (value: Value) =>
    value === "k" || value === "x:expect" || value.startsWith("b:") || value.startsWith("m:");
  const addFetch = (op: ManifestFetch["op"], origin: string | undefined) => {
    const key = `${op} ${origin ?? ""}`;
    if (!fetches.has(key)) fetches.set(key, origin === undefined ? { op } : { op, origin });
  };
  // A read only when `init` is absent, or a literal object whose `method` is absent or folds to
  // GET/HEAD; a spread, an accessor, a computed key that does not fold, a `__proto__` (a
  // prototype `method`) or any other `init` may write.
  const readsOnly = (init: AstNode | null | undefined) => {
    if (init === undefined || init === null) return true;
    const node = unwrap(init);
    if (node.type !== "ObjectExpression") return false;
    let method: AstNode | undefined;
    for (const property of children(node, "properties")) {
      if (property === null || property.type !== "Property" || property.kind !== "init") {
        return false;
      }
      const keyNode = child(property, "key");
      const key =
        property.computed === true
          ? fold(keyNode)
          : keyNode === undefined
            ? undefined
            : (text(keyNode, "name") ??
              (typeof keyNode.value === "string" ? keyNode.value : undefined));
      if (key === undefined || (key === "__proto__" && property.computed !== true)) return false;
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
    const { tagged, rawCallee, args } = callParts(node);
    if (rawCallee === undefined) return;
    const callee = unwrap(rawCallee);
    const staticName = tagged ? undefined : staticCallOf(callee);
    if (staticName !== undefined) {
      onStaticCall(staticName, args, node);
      return;
    }
    const calleeValues = ev(callee);
    if (calleeValues.has("c")) markDynamic("$g", node, "code from a string");
    const key = callee.type === "MemberExpression" ? memberKey(callee) : undefined;
    const calleeObject = callee.type === "MemberExpression" ? child(callee, "object") : undefined;
    const functionKey =
      key !== undefined && FUNCTION_KEYS.has(key) && calleeObject !== undefined ? key : undefined;
    for (const value of calleeValues) {
      if (isRef(value) && value !== "r:$g") {
        addOne(calls, value.slice(2));
        const read = withoutFunctionKey(value.slice(2));
        if (EXEC_READ_OPS.has(read)) {
          // Only a direct call's first argument is the exec id; any other reach is unknown.
          const direct = value === `r:${read}` && !tagged && args[0]?.type !== "SpreadElement";
          const execId = direct ? fold(args[0]) : undefined;
          const key = `${read} ${execId ?? ""}`;
          if (!execReads.has(key)) {
            execReads.set(key, execId === undefined ? { op: read } : { op: read, execId });
          }
        }
      } else if (value.startsWith("m:")) {
        const op = value.slice(2, value.indexOf("|"));
        const sinkArgs = rules.sinkArgs.get(op);
        // `.call`, `.apply` and `.bind` move the arguments, so their data is not known here.
        if (
          sinkArgs !== undefined &&
          (functionKey !== undefined || tagged || !constantData(sinkArgs, args))
        ) {
          dataSinks.add(op);
        }
        // R2: calling an op method emits its op; binding one emits nothing until the bound call.
        if (functionKey !== "bind") addOne(calls, op);
      } else if (value.startsWith("d:")) escape([value], node);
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
    if (functionKey !== undefined && calleeObject !== undefined) {
      const objectValues = ev(calleeObject);
      if (functionKey !== "bind") {
        for (const value of objectValues) {
          if (isRef(value) && value !== "r:$g") addOne(calls, value.slice(2));
        }
      }
      if (objectValues.has(`r:${FETCH_PATH}`)) {
        addFetch(FETCH_READ_OP, undefined);
        addFetch(FETCH_WRITE_OP, undefined);
      }
      if (functionKey === "call") {
        functionTargets = [...objectValues].filter(isFunction);
        known = functionTargets.length > 0 && [...objectValues].every(isFunction);
        argumentOffset = 1;
        // R11: `fn.call(thisArg)` hands thisArg to the function as `this`; a handle method
        // brand-checks it instead.
        const thisArg = args[0];
        if (thisArg !== undefined && thisArg !== null && ![...objectValues].every(isUiMethod)) {
          escape(ev(argument(thisArg)), thisArg);
        }
      } else if (functionKey === "apply") {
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
    for (const value of calleeValues) {
      if (functionKey !== undefined) continue;
      if (value.startsWith("a:")) onListCall(value, args, node);
      else if (value.startsWith("q:")) onPromiseCall(value, calleeObject, args);
    }
    const handled = (value: Value) =>
      (isRef(value) && value !== "r:$g") ||
      (isUiMethod(value) &&
        !(value === "x:expect" && (functionKey === "apply" || functionKey === "bind"))) ||
      (functionKey === undefined && (value.startsWith("a:") || value.startsWith("q:")));
    const safeCallee = calleeValues.size > 0 && [...calleeValues].every(handled);
    if (!known && !safeCallee) {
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
        if (parent?.type !== "ObjectExpression") break;
        // R9: handles in an option object passed inline to a call are checked after the fixed point.
        if (node.kind === "init" && argumentOf.has(parent)) {
          const values = ev(child(node, "value"));
          deferredOptions.set(node, parent);
          escape(
            [...values].filter((value) => !isUiData(value)),
            node,
          );
        } else {
          escape(ev(child(node, "value")), node);
        }
        break;
      case "PropertyDefinition":
      // R11: class methods, getters and constructors escape like object methods.
      case "MethodDefinition":
        escape(ev(child(node, "value")), node);
        break;
      case "SpreadElement":
        if (
          parent?.type === "ObjectExpression" ||
          (parent?.type === "ArrayExpression" && handleList(parent) === undefined)
        ) {
          escape(ev(child(node, "argument")), node);
        }
        break;
      case "ArrayExpression":
        // R8 and R9: a handle list literal or a `Promise.all` tuple keeps its elements.
        if (isPromiseTuple(node) || handleList(node) !== undefined) break;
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
        const right = ev(child(node, "right"));
        const items: ValueSet = new Set();
        for (const value of right) {
          const cls = value.slice(2);
          if (node.type === "ForInStatement") {
            // Keys only: a list or handle has no enumerable members to run.
            if (!isUiData(value)) escape([value], node);
            items.add("u");
          } else if (value.startsWith("l:")) items.add(`h:${cls}`);
          // R5: iterating a list, its entries, a pair or a tuple keeps the handles.
          else if (value.startsWith("n:")) items.add(`p:${cls}`);
          else if (value.startsWith("p:")) {
            items.add("u");
            items.add(`h:${cls}`);
          } else if (value.startsWith("t:")) {
            for (const element of tupleOf(value)) for (const next of element) items.add(next);
          } else {
            escape([value], node);
            items.add("u");
          }
        }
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
          items,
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

  // R9: an inline option's handles stay put only when every callee is a handle builder or op,
  // which reads them as data; anything else (a user function, `evil.filter`) gets them escaped.
  const settleOptions = () => {
    for (const [property, object] of deferredOptions) {
      const site = argumentOf.get(object);
      const callee = site === undefined ? undefined : child(site.call, "callee");
      const values =
        site === undefined || callee === undefined ? new Set<Value>() : ev(unwrap(callee));
      const safe =
        values.size > 0 &&
        [...values].every((value) => value.startsWith("b:") || value.startsWith("m:"));
      if (!safe) escape(ev(child(property, "value")), property);
    }
  };
  let rounds = 0;
  let settled = false;
  do {
    changed = false;
    walk(program, null, []);
    for (const id of escapedFunctions) escape(functionReturns.get(id) ?? []);
    if (!changed) {
      settleOptions();
      settled = !changed;
    }
    rounds++;
  } while (!settled && rounds < 100);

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
    execReads: [...execReads.values()].toSorted((a, b) =>
      `${a.op} ${a.execId ?? ""}`.localeCompare(`${b.op} ${b.execId ?? ""}`),
    ),
    dataSinks: [...dataSinks].toSorted(),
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
    execReads: analysis.execReads,
    dataSinks: analysis.dataSinks,
  };
};

/** Pure: analyse the prepared module; a position inside a saved declaration names it instead. */
const analysePrepared = (
  prepared: PreparedAnalysis,
  surfaces: ReadonlyArray<UiSurfaceSpec>,
): Manifest | OniError => {
  const parsed = loadOxc().parseSync("script.js", prepared.analysisText, {
    sourceType: "module",
    preserveParens: false,
    range: true,
  });
  if (parsed.errors.length > 0) return compileError(parsed.errors[0]!.message, undefined);
  const analysis = analyseProgram(
    parsed.program as unknown as AstNode,
    (offset) => lineColumn(prepared.analysisText, offset).line,
    handleRulesOf(surfaces),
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

/**
 * Pure: analyse one script, or with 3b's `prepared` texts the module built around it, against the
 * UI surfaces whose roots it may use.
 */
export const analyseScript = (
  code: string,
  prepared?: PreparedAnalysis,
  surfaces: ReadonlyArray<UiSurfaceSpec> = UI_SURFACES,
): Manifest | OniError => {
  if (prepared !== undefined) return analysePrepared(prepared, surfaces);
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
  const analysis = analyseProgram(
    parsed.program as unknown as AstNode,
    (offset) => {
      const generated = lineColumn(out.code, offset).line;
      return lineMap[generated - 1] ?? 0;
    },
    handleRulesOf(surfaces),
  );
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
