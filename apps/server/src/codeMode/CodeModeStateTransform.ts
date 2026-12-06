import * as NodeModule from "node:module";

import { type ExecId, OniError, oniError } from "@onicode/contracts";
import * as Schema from "effect/Schema";
import { analyze as analyzeScope } from "eslint-scope";
import { KEYS } from "eslint-visitor-keys";
import type * as OxcParser from "oxc-parser";
import type * as OxcTransform from "oxc-transform";

import type { PreparedAnalysis } from "./CodeModeManifestAnalyser.ts";
import { CAPTURE_MODULE } from "./codeModeWorker.ts";

export const THREAD_MODULE = "oni:thread";
const MAIN = "__oniMain";
const isOniError = Schema.is(OniError);
const TOP_LEVEL_RETURN = "A 'return' statement can only be used within a function body.";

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

/** Names the VM defines: never hydrated, so a saved value cannot shadow one. */
const VM_GLOBALS: ReadonlySet<string> = new Set(
  (
    "globalThis undefined NaN Infinity Object Function Array Number Boolean String Symbol BigInt Math JSON " +
    "Date RegExp Error TypeError RangeError SyntaxError ReferenceError EvalError URIError AggregateError " +
    "Map Set WeakMap WeakSet WeakRef FinalizationRegistry Promise Proxy Reflect ArrayBuffer SharedArrayBuffer " +
    "DataView Int8Array Uint8Array Uint8ClampedArray Int16Array Uint16Array Int32Array Uint32Array Float16Array " +
    "Float32Array Float64Array BigInt64Array BigUint64Array Atomics Iterator parseInt parseFloat isNaN isFinite " +
    "encodeURI encodeURIComponent decodeURI decodeURIComponent escape unescape eval queueMicrotask " +
    "structuredClone URL URLSearchParams TextEncoder TextDecoder Headers crypto atob btoa DOMException " +
    "AbortController AbortSignal setTimeout setInterval clearTimeout clearInterval console Intl image " +
    "OniError oni browser computer device mcp arguments"
  ).split(" "),
);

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
const children = (node: AstNode, key: string): ReadonlyArray<AstNode> => {
  const value = node[key];
  return Array.isArray(value) ? value.filter(isNode) : [];
};
const nameOf = (node: AstNode | undefined): string | undefined => {
  if (node === undefined) return undefined;
  if (typeof node.name === "string") return node.name;
  return typeof node.value === "string" ? node.value : undefined;
};
const walkAst = (node: AstNode, visit: (node: AstNode) => void) => {
  visit(node);
  for (const key of Object.keys(node)) {
    const value = node[key];
    if (Array.isArray(value)) {
      for (const item of value) if (isNode(item)) walkAst(item, visit);
    } else if (isNode(value)) {
      walkAst(value, visit);
    }
  }
};

const lineStarts = (text: string) => {
  const starts = [0];
  for (let index = 0; index < text.length; index++) {
    if (text.charCodeAt(index) === 10) starts.push(index + 1);
  }
  return starts;
};
/** 1-based line and 0-based column of an offset. */
const positionOf = (starts: ReadonlyArray<number>, offset: number) => {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (starts[mid]! <= offset) low = mid;
    else high = mid - 1;
  }
  return { line: low + 1, column: offset - starts[low]! };
};

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
type Segment = readonly [generatedColumn: number, sourceLine: number, sourceColumn: number];

/** A v3 `mappings` string as per-line segments, source lines 1-based. */
const decodeMappings = (mappings: string): ReadonlyArray<ReadonlyArray<Segment>> => {
  const lines: Array<Array<Segment>> = [[]];
  let generatedColumn = 0;
  let sourceLine = 0;
  let sourceColumn = 0;
  let value = 0;
  let shift = 0;
  const fields: Array<number> = [];
  const endSegment = () => {
    if (fields.length >= 4) {
      generatedColumn += fields[0]!;
      sourceLine += fields[2]!;
      sourceColumn += fields[3]!;
      lines.at(-1)!.push([generatedColumn, sourceLine + 1, sourceColumn]);
    } else if (fields.length >= 1) {
      generatedColumn += fields[0]!;
    }
    fields.length = 0;
  };
  for (const char of mappings) {
    if (char === "," || char === ";") {
      endSegment();
      if (char === ";") {
        lines.push([]);
        generatedColumn = 0;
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
    fields.push(value & 1 ? -(value >>> 1) : value >>> 1);
    value = 0;
    shift = 0;
  }
  endSegment();
  return lines;
};

/** The source position of a generated one: the nearest segment at or before it on its line. */
const lookup = (
  segments: ReadonlyArray<ReadonlyArray<Segment>>,
  line: number,
  column: number,
): { readonly line: number; readonly column: number } | undefined => {
  const row = segments[line - 1];
  if (row === undefined || row.length === 0) return undefined;
  let found = row[0]!;
  for (const segment of row) {
    if (segment[0] > column) break;
    found = segment;
  }
  return { line: found[1], column: found[2] + Math.max(0, column - found[0]) };
};

const compileError = (message: string, line?: number, column?: number) =>
  oniError("invalid_arguments", message, {
    reason: "compile_error",
    tool: "run_code",
    ...(line === undefined ? {} : { data: column === undefined ? { line } : { line, column } }),
  });
const rejected = (why: string, data: Record<string, unknown> = {}) =>
  oniError("invalid_arguments", `The script cannot be approved: ${why}.`, {
    reason: "manifest_rejected",
    tool: "run_code",
    data: { why, ...data },
  });

export interface ThreadImport {
  readonly imported: string;
  readonly local: string;
}

export interface ScriptDeclaration {
  readonly name: string;
  readonly declKind: "function" | "class";
  /** TypeScript, sliced from the user's source. */
  readonly source: string;
  /** Names it reads from outside itself. */
  readonly uses: ReadonlyArray<string>;
}

export interface StateScan {
  /** Bare npm specifiers of the static imports, in order, deduplicated. */
  readonly packages: ReadonlyArray<string>;
  /** Free names that are not VM globals: what a saved value or declaration may fill. */
  readonly freeNames: ReadonlyArray<string>;
  readonly threadImports: ReadonlyArray<ThreadImport>;
  /** The script's own top-level function and class declarations, saved with its values. */
  readonly declarations: ReadonlyArray<ScriptDeclaration>;
  /** Declarations not saved, with why: one that reads an import would not run in a later exec. */
  readonly notPersisted: Readonly<Record<string, string>>;
}

interface ScriptImport {
  readonly start: number;
  readonly end: number;
  /** The specifier's string literal, quotes included. */
  readonly source: { readonly start: number; readonly end: number };
  readonly specifier: string;
  readonly typeOnly: boolean;
}

interface Parsed {
  readonly program: AstNode;
  readonly imports: ReadonlyArray<ScriptImport>;
  readonly threadImports: ReadonlyArray<ThreadImport>;
}

const parseScript = (code: string): Parsed | OniError => {
  const parsed = loadOxc().parseSync("script.ts", code, { lang: "ts", sourceType: "module" });
  const starts = lineStarts(code);
  const error = parsed.errors.find((candidate) => candidate.message !== TOP_LEVEL_RETURN);
  if (error !== undefined) {
    const label = error.labels[0];
    const at = label === undefined ? undefined : positionOf(starts, label.start);
    return compileError(error.message, at?.line, at === undefined ? undefined : at.column + 1);
  }
  const program = parsed.program as unknown as AstNode;
  let dynamic: AstNode | undefined;
  walkAst(program, (node) => {
    if (node.type === "ImportExpression") dynamic ??= node;
  });
  if (dynamic !== undefined) {
    return oniError(
      "invalid_arguments",
      "Scripts import packages with a static top-level `import`, not `import()`.",
      {
        reason: "dynamic_import",
        tool: "run_code",
        data: { line: positionOf(starts, dynamic.start).line },
      },
    );
  }
  const imports: Array<ScriptImport> = [];
  const threadImports: Array<ThreadImport> = [];
  for (const statement of children(program, "body")) {
    if (statement.type !== "ImportDeclaration") continue;
    const sourceNode = child(statement, "source");
    const specifier = nameOf(sourceNode) ?? "";
    const line = positionOf(starts, statement.start).line;
    if (specifier === CAPTURE_MODULE) {
      return rejected(`${CAPTURE_MODULE} is internal to Onicode`, { line });
    }
    if (specifier === THREAD_MODULE) {
      for (const part of children(statement, "specifiers")) {
        if (part.type !== "ImportSpecifier") {
          return rejected(`import saved declarations by name from ${THREAD_MODULE}`, { line });
        }
        const imported = nameOf(child(part, "imported"));
        const local = nameOf(child(part, "local"));
        if (imported !== undefined && local !== undefined) threadImports.push({ imported, local });
      }
    } else if (
      specifier.startsWith("node:") ||
      specifier.startsWith(".") ||
      specifier.startsWith("/") ||
      specifier.includes(":")
    ) {
      return oniError(
        "invalid_arguments",
        `${specifier} is not an npm package; the sandbox has no Node built-ins and no files.`,
        { reason: "package_needs_node", tool: "run_code", data: { line, specifier } },
      );
    }
    imports.push({
      start: statement.start,
      end: statement.end,
      source: {
        start: sourceNode?.start ?? statement.start,
        end: sourceNode?.end ?? statement.start,
      },
      specifier,
      typeOnly: statement.importKind === "type",
    });
  }
  return { program, imports, threadImports };
};

/**
 * `pkg@range/sub` as `pkg/sub`: the type-check finds a package's declarations under its name, while
 * the VM's loader serves the specifier as written.
 */
const versionless = (specifier: string) => {
  const parts = specifier.split("/");
  const at = specifier.startsWith("@") ? 1 : 0;
  const head = parts[at];
  const version = head === undefined ? -1 : head.indexOf("@");
  if (head === undefined || version <= 0) return specifier;
  parts[at] = head.slice(0, version);
  return parts.join("/");
};

/** Blanks `[start, end)` of `text`, keeping its newlines so lines stay where they were. */
const blank = (text: string, start: number, end: number) =>
  text.slice(0, start) + text.slice(start, end).replace(/[^\n]/g, " ") + text.slice(end);

/** Line-tracked text: each pushed line remembers the user line it came from (0: none). */
const builder = () => {
  const lines: Array<string> = [];
  const map: Array<number> = [];
  return {
    push: (text: string, firstLine: number) => {
      text.split("\n").forEach((line, index) => {
        lines.push(line);
        map.push(firstLine === 0 ? 0 : firstLine + index);
      });
    },
    done: () => ({ text: `${lines.join("\n")}\n`, map: [...map, 0] as ReadonlyArray<number> }),
  };
};

/**
 * The script as a module around 3.0's wrapper (§2.4 step 3): its imports hoisted, the generated
 * `oni:thread` imports, then `export default async function __oniMain() { … }` with 3.0's
 * trailing-expression return. TypeScript, types kept: the `check` text.
 */
const moduleText = (
  code: string,
  parsed: Parsed,
  generated: ReadonlyArray<string>,
  specifierOf: (specifier: string) => string = (specifier) => specifier,
) => {
  const starts = lineStarts(code);
  const out = builder();
  let body = code;
  for (const entry of parsed.imports) {
    const renamed = specifierOf(entry.specifier);
    const statement =
      renamed === entry.specifier
        ? code.slice(entry.start, entry.end)
        : code.slice(entry.start, entry.source.start) +
          code[entry.source.start] +
          renamed +
          code[entry.source.end - 1] +
          code.slice(entry.source.end, entry.end);
    out.push(statement, positionOf(starts, entry.start).line);
    body = blank(body, entry.start, entry.end);
  }
  if (generated.length > 0)
    out.push(`import { ${generated.join(", ")} } from "${THREAD_MODULE}";`, 0);
  const statements = children(parsed.program, "body").filter(
    (statement) => statement.type !== "ImportDeclaration",
  );
  const last = statements.at(-1);
  const expression = last?.type === "ExpressionStatement" ? child(last, "expression") : undefined;
  if (last !== undefined && expression !== undefined) {
    body = `${body.slice(0, last.start)}return (${body.slice(expression.start, expression.end)});${body.slice(last.end)}`;
  }
  out.push(`export default async function ${MAIN}() {`, 0);
  out.push(body, 1);
  out.push("}", 0);
  return out.done();
};

const strip = (fileName: string, text: string) => {
  const out = loadOxc().transformSync(fileName, text, {
    lang: "ts",
    sourceType: "module",
    target: "es2024",
    sourcemap: true,
    typescript: { onlyRemoveTypeImports: true },
  });
  return out.errors.length > 0
    ? { error: out.errors[0]!.message }
    : { code: out.code, segments: decodeMappings(out.map?.mappings ?? "") };
};

interface ScopeReference {
  readonly identifier: AstNode;
  readonly resolved: { readonly name: string; readonly scope: ScopeLike } | null;
  readonly isWrite: () => boolean;
}
interface ScopeLike {
  readonly type: string;
  readonly block: AstNode;
  readonly through: ReadonlyArray<ScopeReference>;
  readonly references: ReadonlyArray<ScopeReference>;
  readonly variables: ReadonlyArray<{
    readonly name: string;
    readonly defs: ReadonlyArray<{
      readonly type: string;
      readonly parent?: { readonly kind?: string } | null;
    }>;
  }>;
}

const scopesOf = (program: AstNode) =>
  analyzeScope(program as unknown as Parameters<typeof analyzeScope>[0], {
    ecmaVersion: 2022,
    sourceType: "module",
    childVisitorKeys: KEYS,
    fallback: "iteration",
  }).scopes as unknown as ReadonlyArray<ScopeLike>;

const parseJs = (text: string) =>
  loadOxc().parseSync("script.js", text, {
    sourceType: "module",
    preserveParens: false,
    range: true,
  }).program as unknown as AstNode;

const mainOf = (program: AstNode) => {
  for (const statement of children(program, "body")) {
    const declaration = child(statement, "declaration");
    if (statement.type === "ExportDefaultDeclaration" && declaration !== undefined) {
      return declaration;
    }
  }
  return undefined;
};

/** Pure: what the script imports, reads from outside and declares at its top level. */
export const scan = (code: string): StateScan | OniError => {
  const script = parseScript(code);
  if (isOniError(script)) return script;
  const text = moduleText(code, script, []);
  const stripped = strip("script.ts", text.text);
  if ("error" in stripped) return compileError(stripped.error ?? "The script does not compile.");
  const program = parseJs(stripped.code);
  const scopes = scopesOf(program);
  const global = scopes.find((scope) => scope.type === "global");
  const freeNames = [
    ...new Set((global?.through ?? []).map((reference) => nameOf(reference.identifier) ?? "")),
  ].filter((name) => name !== "" && !VM_GLOBALS.has(name));
  const main = mainOf(program);
  const body = main === undefined ? undefined : child(main, "body");
  const usesOf = new Map<string, ReadonlyArray<string>>();
  for (const statement of body === undefined ? [] : children(body, "body")) {
    if (statement.type !== "FunctionDeclaration" && statement.type !== "ClassDeclaration") continue;
    const name = nameOf(child(statement, "id"));
    const scope = scopes.find((candidate) => candidate.block === statement);
    if (name === undefined || scope === undefined) continue;
    usesOf.set(name, [
      ...new Set(
        scope.through
          .map((reference) => nameOf(reference.identifier) ?? "")
          .filter((used) => used !== "" && used !== name && !VM_GLOBALS.has(used)),
      ),
    ]);
  }
  // A later exec loads a saved declaration on its own: an import it reads is not there, except a
  // saved declaration imported under its own name.
  const importBindings = new Set(
    (scopes.find((scope) => scope.type === "module")?.variables ?? [])
      .filter((variable) => variable.defs[0]?.type === "ImportBinding")
      .map((variable) => variable.name)
      .filter(
        (name) =>
          !script.threadImports.some((entry) => entry.local === name && entry.imported === name),
      ),
  );
  const notPersisted: Record<string, string> = {};
  for (let changed = true; changed;) {
    changed = false;
    for (const [name, uses] of usesOf) {
      if (notPersisted[name] !== undefined) continue;
      if (uses.some((used) => importBindings.has(used) || notPersisted[used] !== undefined)) {
        notPersisted[name] = "uses_import";
        changed = true;
      }
    }
  }
  const declarations: Array<ScriptDeclaration> = [];
  for (const statement of children(script.program, "body")) {
    if (statement.type !== "FunctionDeclaration" && statement.type !== "ClassDeclaration") continue;
    const name = nameOf(child(statement, "id"));
    if (name === undefined || notPersisted[name] !== undefined) continue;
    declarations.push({
      name,
      declKind: statement.type === "ClassDeclaration" ? "class" : "function",
      source: code.slice(statement.start, statement.end),
      uses: usesOf.get(name) ?? [],
    });
  }
  return {
    packages: [
      ...new Set(
        script.imports
          .filter((entry) => entry.specifier !== THREAD_MODULE)
          .map((entry) => entry.specifier),
      ),
    ],
    freeNames,
    threadImports: script.threadImports,
    declarations,
    notPersisted,
  };
};

export interface SavedDeclaration {
  readonly name: string;
  readonly execId: ExecId;
  readonly source: string;
}

export interface BuildInput {
  readonly code: string;
  /** Saved values set on `globalThis` before the module runs. */
  readonly hydratedNames: ReadonlyArray<string>;
  /** Saved declarations the script needs, dependencies first. */
  readonly declarations: ReadonlyArray<SavedDeclaration>;
}

export interface StateBuild {
  /** TypeScript, hoisted and wrapped, no capture hooks: what `CodeModeTypeCheck` checks. */
  readonly check: string;
  readonly checkLineMap: ReadonlyArray<number>;
  /** `decls(used) + code`, JavaScript, never run: what the analyser reads. */
  readonly analysis: string;
  readonly analysisLineMap: ReadonlyArray<number>;
  /** The analysis lines each saved declaration occupies, 1-based and inclusive. */
  readonly analysisDeclarations: ReadonlyArray<{
    readonly name: string;
    readonly execId: ExecId;
    readonly startLine: number;
    readonly endLine: number;
  }>;
  /** JavaScript with capture hooks: `Manifest.source`, what the VM runs. */
  readonly vm: string;
  readonly vmLineMap: ReadonlyArray<number>;
  /** The `oni:thread` module, types stripped (canon 40); absent when nothing is imported. */
  readonly threadModule?: string | undefined;
}

const uniqueName = (code: string, base: string) => {
  let name = base;
  for (let index = 1; code.includes(name); index++) name = `${base}${index}`;
  return name;
};

/** Identifier leaves an assignment target writes, skipping member expressions. */
const targetIdentifiers = (node: AstNode | undefined): ReadonlyArray<AstNode> => {
  if (node === undefined) return [];
  switch (node.type) {
    case "Identifier":
      return [node];
    case "ObjectPattern":
      return children(node, "properties").flatMap((property) =>
        property.type === "RestElement"
          ? targetIdentifiers(child(property, "argument"))
          : targetIdentifiers(child(property, "value")),
      );
    case "ArrayPattern":
      return children(node, "elements").flatMap((element) => targetIdentifiers(element));
    case "AssignmentPattern":
      return targetIdentifiers(child(node, "left"));
    case "RestElement":
      return targetIdentifiers(child(node, "argument"));
    default:
      return [];
  }
};

const boundNames = (pattern: AstNode | undefined): ReadonlyArray<string> =>
  targetIdentifiers(pattern).flatMap((identifier) => nameOf(identifier) ?? []);

interface Insertion {
  readonly at: number;
  readonly text: string;
  /** Order among insertions at one offset: closers, then statements, then openers. */
  readonly rank: number;
  readonly size: number;
}

const applyInsertions = (text: string, insertions: ReadonlyArray<Insertion>) => {
  const sorted = insertions.toSorted(
    (a, b) => a.at - b.at || a.rank - b.rank || (a.rank === 2 ? b.size - a.size : a.size - b.size),
  );
  let out = "";
  let cursor = 0;
  for (const insertion of sorted) {
    out += text.slice(cursor, insertion.at) + insertion.text;
    cursor = insertion.at;
  }
  return out + text.slice(cursor);
};

/** Pure: the three texts and the `oni:thread` module for one exec (§2.4 steps 3–4). */
export const build = (input: BuildInput): StateBuild | OniError => {
  const script = parseScript(input.code);
  if (isOniError(script)) return script;
  const savedNames = new Set(input.declarations.map((declaration) => declaration.name));
  const imported = new Set(script.threadImports.map((entry) => entry.local));
  for (const entry of script.threadImports) {
    if (!savedNames.has(entry.imported)) {
      return oniError("not_found", `No saved declaration is named ${entry.imported}.`, {
        reason: "state_evicted",
        tool: "run_code",
        data: { names: [entry.imported] },
      });
    }
  }
  const scanned = scan(input.code);
  if (isOniError(scanned)) return scanned;
  const generated = scanned.freeNames.filter((name) => savedNames.has(name) && !imported.has(name));

  // check: TypeScript, types kept, no hooks.
  const check = moduleText(input.code, script, generated);
  const stripped = strip("script.ts", check.text);
  if ("error" in stripped) return compileError(stripped.error ?? "The script does not compile.");
  const js = stripped.code;
  const jsStarts = lineStarts(js);
  const userAt = (offset: number) => {
    const at = positionOf(jsStarts, offset);
    const source = lookup(stripped.segments, at.line, at.column);
    const line = source === undefined ? 0 : (check.map[source.line - 1] ?? 0);
    return { line, column: source === undefined ? 0 : source.column + 1 };
  };
  const jsLineMap = jsStarts.map((start) => userAt(start).line);

  // vm: capture hooks inside the wrapper.
  const program = parseJs(js);
  const scopes = scopesOf(program);
  const main = mainOf(program);
  const mainScope = scopes.find((scope) => scope.block === main);
  const mainBody = main === undefined ? undefined : child(main, "body");
  if (main === undefined || mainScope === undefined || mainBody === undefined) {
    return compileError("The script does not compile.");
  }
  const bind = uniqueName(js, "__oniBind");
  const was = uniqueName(js, "__oniWas");
  const hydrated = new Set(input.hydratedNames);
  const references = new Map<AstNode, ScopeReference>();
  for (const scope of scopes) {
    for (const reference of scope.references) references.set(reference.identifier, reference);
  }
  const tracked = (identifier: AstNode) => {
    const reference = references.get(identifier);
    if (reference === undefined) return false;
    if (reference.resolved === null) return hydrated.has(nameOf(identifier) ?? "");
    return reference.resolved.scope === mainScope;
  };
  const insertions: Array<Insertion> = [];
  const topLevel = new Set<string>();
  for (const statement of children(mainBody, "body")) {
    if (statement.type !== "VariableDeclaration") continue;
    for (const declarator of children(statement, "declarations")) {
      for (const name of boundNames(child(declarator, "id"))) topLevel.add(name);
    }
  }
  // A `var` inside a block belongs to the wrapper too; it is hoisted, so its binder goes first.
  const nestedVars = mainScope.variables
    .filter(
      (variable) =>
        variable.defs[0]?.type === "Variable" &&
        variable.defs[0].parent?.kind === "var" &&
        !topLevel.has(variable.name),
    )
    .map((variable) => variable.name);
  if (nestedVars.length > 0) {
    insertions.push({
      at: mainBody.start + 1,
      text: nestedVars.map((name) => `${bind}(${JSON.stringify(name)}, () => ${name});`).join(" "),
      rank: 1,
      size: 0,
    });
  }
  for (const statement of children(mainBody, "body")) {
    if (statement.type !== "VariableDeclaration") continue;
    const names = children(statement, "declarations").flatMap((declarator) =>
      boundNames(child(declarator, "id")),
    );
    if (names.length === 0) continue;
    insertions.push({
      at: statement.end,
      text: `;${names.map((name) => `${bind}(${JSON.stringify(name)}, () => ${name});`).join(" ")}`,
      rank: 1,
      size: 0,
    });
  }
  walkAst(mainBody, (node) => {
    const targets =
      node.type === "AssignmentExpression"
        ? targetIdentifiers(child(node, "left"))
        : node.type === "UpdateExpression"
          ? targetIdentifiers(child(node, "argument"))
          : [];
    const names = [...new Set(targets.filter(tracked).flatMap((target) => nameOf(target) ?? []))];
    if (names.length === 0) return;
    const at = userAt(node.start);
    const records = names
      .map((name) => `${was}(${JSON.stringify(name)}, () => ${name}, ${at.line}, ${at.column})`)
      .join(", ");
    const size = node.end - node.start;
    insertions.push({ at: node.start, text: `(${records}, `, rank: 2, size });
    insertions.push({ at: node.end, text: ")", rank: 0, size });
  });
  const hooked = applyInsertions(js, insertions);
  const vm = `import { bind as ${bind}, was as ${was} } from "${CAPTURE_MODULE}";\n${hooked}`;
  const vmLineMap = [0, ...jsLineMap];

  // analysis: decls(used) at module top, `oni:thread` imports removed, aliases as consts.
  let body = js;
  for (const statement of children(program, "body")) {
    if (
      statement.type === "ImportDeclaration" &&
      nameOf(child(statement, "source")) === THREAD_MODULE
    ) {
      body = blank(body, statement.start, statement.end);
    }
  }
  const moduleBindings = new Map<string, string>();
  for (const statement of children(program, "body")) {
    if (statement.type !== "ImportDeclaration") continue;
    const specifier = nameOf(child(statement, "source")) ?? "";
    if (specifier === THREAD_MODULE) continue;
    for (const part of children(statement, "specifiers")) {
      const local = nameOf(child(part, "local"));
      if (local !== undefined) moduleBindings.set(local, specifier);
    }
  }
  for (const declaration of input.declarations) {
    const npm = moduleBindings.get(declaration.name);
    if (npm !== undefined) {
      return rejected(
        `${declaration.name} is both imported from ${npm} and a saved declaration (exec ${declaration.execId}); alias the import, as in import { ${declaration.name} as ${declaration.name}2 } from "${npm}"`,
        { declaration: { name: declaration.name, execId: declaration.execId } },
      );
    }
  }
  const aliases = script.threadImports.filter((entry) => entry.local !== entry.imported);
  for (const alias of aliases) {
    if (savedNames.has(alias.local)) {
      return rejected(
        `the import alias ${alias.local} is also a saved declaration's name; rename the import`,
      );
    }
  }
  const analysis = builder();
  const analysisDeclarations: Array<StateBuild["analysisDeclarations"][number]> = [];
  let threadModule: string | undefined;
  if (input.declarations.length > 0) {
    const thread = strip(
      "thread.ts",
      input.declarations.map((declaration) => `export ${declaration.source}`).join("\n"),
    );
    if ("error" in thread)
      return compileError(thread.error ?? "A saved declaration does not compile.");
    threadModule = thread.code;
    let line = 1;
    for (const declaration of input.declarations) {
      const one = strip("declaration.ts", declaration.source);
      if ("error" in one) return compileError(one.error ?? "A saved declaration does not compile.");
      const text = one.code.replace(/\n+$/, "");
      const count = text.split("\n").length;
      analysis.push(text, 0);
      analysisDeclarations.push({
        name: declaration.name,
        execId: declaration.execId,
        startLine: line,
        endLine: line + count - 1,
      });
      line += count;
    }
  }
  for (const alias of aliases) analysis.push(`const ${alias.local} = ${alias.imported};`, 0);
  const analysisHead = analysis.done();
  const headLines = analysisHead.map.length - 1;
  return {
    // The same lines, so the check keeps the line map.
    check: moduleText(input.code, script, generated, versionless).text,
    checkLineMap: check.map,
    analysis: `${headLines === 0 ? "" : analysisHead.text}${body}`,
    analysisLineMap: [...analysisHead.map.slice(0, headLines), ...jsLineMap],
    analysisDeclarations,
    vm,
    vmLineMap,
    threadModule,
  };
};

/** What the analyser reads of a build (§2.4 step 4). */
export const preparedAnalysis = (out: StateBuild): PreparedAnalysis => ({
  analysisText: out.analysis,
  analysisMap: out.analysisLineMap,
  declarations: out.analysisDeclarations,
  source: out.vm,
  sourceMap: out.vmLineMap,
});

/**
 * The type-check's extra files for a build (§2.1 `CodeModeTypeCheck.ts` row): `state.d.ts` types
 * hydrated values and `oni:thread` as `any`, packages with types bring their own tree under
 * `node_modules/`, and `untyped.d.ts` makes the rest `any`. Never a `declare module` around a
 * package's own `.d.ts` (canon 28).
 */
export const stateTypings = (input: {
  readonly hydratedNames: ReadonlyArray<string>;
  readonly declarationNames: ReadonlyArray<string>;
  readonly dtsFiles?: ReadonlyArray<{ readonly path: string; readonly text: string }> | undefined;
  readonly untyped?: ReadonlyArray<string> | undefined;
}): ReadonlyArray<{ readonly path: string; readonly text: string }> => {
  const state = [
    ...input.hydratedNames.map((name) => `declare var ${name}: any;`),
    ...(input.declarationNames.length === 0
      ? []
      : [
          `declare module "${THREAD_MODULE}" {`,
          ...input.declarationNames.map((name) => `  export const ${name}: any;`),
          "}",
        ]),
  ];
  const untyped = (input.untyped ?? []).flatMap((name) => [
    `declare module "${name}";`,
    `declare module "${name}/*";`,
  ]);
  return [
    ...(state.length === 0 ? [] : [{ path: "state.d.ts", text: `${state.join("\n")}\n` }]),
    ...(input.dtsFiles ?? []),
    ...(untyped.length === 0 ? [] : [{ path: "untyped.d.ts", text: `${untyped.join("\n")}\n` }]),
  ];
};
