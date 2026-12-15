/**
 * `.d.ts` text for the code-mode surface, from each op's JSON Schema (tagged unions kept, never
 * merged): namespace interfaces, `readonly` inputs, docs and limits hoisted onto fields, MCP tool
 * names in docs rewritten to code paths. A port of the emitter the typings evals measured.
 */

import { JSON_TYPE_NAMES, propertyKey, quote, resolveRef } from "./upstream/jsonSchemaEmitter.ts";

type Json = unknown;
type JsonObject = { readonly [key: string]: Json };

export interface TypingOp {
  /** Code path, e.g. `oni.threads.organize.pin`. */
  readonly op: string;
  readonly description?: string | undefined;
  /** The input's JSON Schema, with its `$defs`. */
  readonly input: JsonObject;
  /** The result's JSON Schema with its `$defs`, or a TypeScript type written by hand. */
  readonly output?: JsonObject | { readonly ts: string } | undefined;
  /** Written by hand for an op the prelude shims: replaces the generated function. */
  readonly declaration?: string | undefined;
}

const isObject = (value: Json): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const pascal = (text: string) =>
  text
    .replace(/(^|[_\-\s.:/])+(\w)/g, (_, __, char: string) => char.toUpperCase())
    .replace(/^\w/, (char) => char.toUpperCase())
    .replace(/\W/g, "");
const singular = (text: string) =>
  text.replace(/ies$/, "y").replace(/(ss)$/, "$1").replace(/s$/, "");
// Names a script's lib or core.d.ts already declares; a generated type must not shadow them.
const RESERVED: ReadonlySet<string> = new Set([
  "Error",
  "URL",
  "Headers",
  "Request",
  "Response",
  "Event",
  "Record",
  "Array",
  "Object",
  "Map",
  "Set",
  "Date",
  "Promise",
  "Symbol",
  "String",
  "Number",
  "Boolean",
  "Function",
  "Iterator",
  "File",
  "Blob",
  "Image",
  "OniError",
  "OniErrorCode",
  "CallOptions",
  "ImageRef",
]);
const SAFE_BOUNDS: ReadonlySet<unknown> = new Set([
  Number.MAX_SAFE_INTEGER,
  Number.MIN_SAFE_INTEGER,
]);
const TRIMMED_PATTERN = "^\\S[\\s\\S]*\\S$|^\\S$|^$";

const range = (low: unknown, high: unknown, unit: string) =>
  low !== undefined && high !== undefined
    ? low === high
      ? `exactly ${String(low)}${unit}`
      : `${String(low)}–${String(high)}${unit}`
    : low !== undefined
      ? `at least ${String(low)}${unit}`
      : `at most ${String(high)}${unit}`;

/** The limits a schema node carries, one clause each. */
const limitsOf = (schema: Json): ReadonlyArray<string> => {
  if (!isObject(schema)) return [];
  const out: Array<string> = [];
  if (schema.minLength !== undefined || schema.maxLength !== undefined) {
    out.push(range(schema.minLength, schema.maxLength, " characters"));
  }
  const low = SAFE_BOUNDS.has(schema.minimum) ? undefined : schema.minimum;
  const high = SAFE_BOUNDS.has(schema.maximum) ? undefined : schema.maximum;
  if (low !== undefined || high !== undefined) out.push(range(low, high, ""));
  if (schema.exclusiveMinimum !== undefined) out.push(`> ${String(schema.exclusiveMinimum)}`);
  if (schema.exclusiveMaximum !== undefined) out.push(`< ${String(schema.exclusiveMaximum)}`);
  if (schema.type === "integer") out.push("integer");
  if (schema.minItems !== undefined || schema.maxItems !== undefined) {
    out.push(
      range(
        schema.minItems,
        schema.maxItems,
        schema.minItems === 1 && schema.maxItems === undefined ? " item" : " items",
      ),
    );
  }
  if (typeof schema.pattern === "string") {
    out.push(
      schema.pattern === TRIMMED_PATTERN
        ? "no leading or trailing whitespace"
        : `matches /${schema.pattern}/`,
    );
  }
  if (schema.type === "array")
    for (const limit of limitsOf(schema.items)) out.push(`each ${limit}`);
  return out;
};

const shapeKey = (schema: Json) =>
  JSON.stringify(schema, (key, value: unknown) => (key === "description" ? undefined : value));
const hasProperties = (schema: Json): schema is JsonObject & { readonly properties: JsonObject } =>
  isObject(schema) &&
  schema.type === "object" &&
  isObject(schema.properties) &&
  Object.keys(schema.properties).length > 0;
/** As `hasProperties`, also without `type`: MCP servers often leave it off an object's schema. */
const listsKeys = (schema: Json): schema is JsonObject & { readonly properties: JsonObject } =>
  isObject(schema) &&
  (schema.type === undefined || schema.type === "object") &&
  isObject(schema.properties) &&
  Object.keys(schema.properties).length > 0;

const jsdoc = (lines: ReadonlyArray<string | undefined>, pad: string) => {
  const kept = lines.filter((line): line is string => line !== undefined && line.length > 0);
  if (kept.length === 0) return "";
  const flat = kept.join(" ");
  if (kept.length === 1 && flat.length < 100 && !flat.includes("\n"))
    return `${pad}/** ${flat} */\n`;
  const body = kept
    .flatMap((line) => line.split("\n"))
    .map((line) => `${pad} * ${line}`.trimEnd())
    .join("\n");
  return `${pad}/**\n${body}\n${pad} */\n`;
};

/** One namespace block's declarations: names are unique within it, shared shapes declared once. */
class Block {
  readonly decls = new Map<string, string>();
  readonly byKey = new Map<string, string>();
  readonly escapeDoc: (text: string) => string;
  readonly defs: () => JsonObject;

  constructor(escapeDoc: (text: string) => string, defs: () => JsonObject) {
    this.escapeDoc = escapeDoc;
    this.defs = defs;
  }

  claim(want: string) {
    const base = RESERVED.has(want) ? `${want}Info` : want.length === 0 ? "Value" : want;
    let name = base;
    for (let index = 2; this.decls.has(name); index += 1) name = `${base}${index}`;
    this.decls.set(name, "");
    return name;
  }

  ty(schema: Json, name: string, input: boolean): string {
    if (schema === true || schema === undefined || !isObject(schema)) return "unknown";
    if (typeof schema.ts === "string") return schema.ts;
    if (typeof schema.$ref === "string") {
      const defName = schema.$ref.split("/").pop() ?? name;
      const target = this.defs()[defName];
      return target === undefined ? "unknown" : this.ty(target, pascal(defName), input);
    }
    if (schema.not !== undefined) return "unknown";
    const variants = Array.isArray(schema.anyOf)
      ? schema.anyOf
      : Array.isArray(schema.oneOf)
        ? schema.oneOf
        : undefined;
    if (variants !== undefined) return this.union(schema, variants, name, input);
    if (Array.isArray(schema.allOf) && schema.allOf.length === 1) {
      return this.ty(schema.allOf[0], name, input);
    }
    if (Array.isArray(schema.enum))
      return schema.enum.map((value) => JSON.stringify(value)).join(" | ");
    if (schema.const !== undefined) return JSON.stringify(schema.const);
    if (Array.isArray(schema.type)) {
      return [
        ...new Set(schema.type.map((type) => this.ty({ ...schema, type }, name, input))),
      ].join(" | ");
    }
    switch (schema.type) {
      case "string":
        return "string";
      case "number":
      case "integer":
        return "number";
      case "boolean":
        return "boolean";
      case "null":
        return "null";
      case "array": {
        if (Array.isArray(schema.prefixItems)) {
          const head = schema.prefixItems.map((item, index) =>
            this.ty(item, `${name}${index}`, input),
          );
          const rest =
            schema.items !== undefined && schema.items !== false
              ? [`...${this.ty(schema.items, singular(name), input)}[]`]
              : [];
          return `${input ? "readonly " : ""}[${[...head, ...rest].join(", ")}]`;
        }
        const item = this.ty(schema.items, singular(name), input);
        const complex = /[|&\s]/.test(item);
        // Inputs take readonly arrays, so `as const` literals type-check; outputs stay mutable.
        if (input) return complex ? `ReadonlyArray<${item}>` : `readonly ${item}[]`;
        return complex ? `Array<${item}>` : `${item}[]`;
      }
      case "object": {
        if (hasProperties(schema)) return this.object(schema, name, input);
        const extra = schema.additionalProperties;
        if (extra === false) return "Record<string, never>";
        return `Record<string, ${isObject(extra) ? this.ty(extra, singular(name), input) : "unknown"}>`;
      }
      default:
        return "unknown";
    }
  }

  private union(schema: JsonObject, variants: ReadonlyArray<Json>, name: string, input: boolean) {
    const objects = variants.filter(hasProperties);
    const key = `${input ? "in" : "out"}:U:${shapeKey(schema)}`;
    const known = this.byKey.get(key);
    if (objects.length > 1 && known !== undefined) return known;
    const nonNull = variants.filter((variant) => !(isObject(variant) && variant.type === "null"));
    const tag =
      objects.length > 1 && objects.length === nonNull.length ? tagOf(objects) : undefined;
    const parts = variants.map((variant, index) => {
      const tagValue =
        tag !== undefined && hasProperties(variant) ? constOf(variant.properties[tag]) : undefined;
      const branchName =
        objects.length > 1
          ? `${name}${tagValue === undefined ? index + 1 : pascal(String(tagValue))}`
          : name;
      return this.ty(variant, branchName, input);
    });
    const union = [...new Set(parts)].join(" | ");
    if (objects.length < 2) return union;
    // A named union of objects, so a typo on it names a declared type in the diagnostic.
    const declared = this.claim(name);
    this.byKey.set(key, declared);
    const doc =
      typeof schema.description === "string" ? this.escapeDoc(schema.description) : undefined;
    this.decls.set(declared, `${jsdoc([doc], "")}type ${declared} = ${union};`);
    return declared;
  }

  private object(
    schema: JsonObject & { readonly properties: JsonObject },
    name: string,
    input: boolean,
  ) {
    const key = `${input ? "in" : "out"}:${shapeKey(schema)}`;
    const known = this.byKey.get(key);
    if (known !== undefined) return known;
    const declared = this.claim(name);
    this.byKey.set(key, declared);
    const required = new Set(Array.isArray(schema.required) ? schema.required : []);
    const fields = Object.entries(schema.properties).map(([field, property]) => {
      const variants = isObject(property) && Array.isArray(property.anyOf) ? property.anyOf : [];
      const doc =
        isObject(property) && typeof property.description === "string"
          ? property.description
          : variants
              .map((variant) => (isObject(variant) ? variant.description : undefined))
              .find((value): value is string => typeof value === "string");
      // A limit the description already states (each of its numbers appears there) is not repeated.
      const limits = [...limitsOf(property), ...variants.flatMap(limitsOf)].filter(
        (limit) =>
          limit === "integer" ||
          doc === undefined ||
          !(limit.match(/\d+/g) ?? []).every((digits) => doc.includes(digits)),
      );
      const lines = [
        doc === undefined ? undefined : this.escapeDoc(doc),
        limits.length > 0
          ? `${limits.join("; ").replace(/^\w/, (char) => char.toUpperCase())}.`
          : undefined,
      ];
      const type = this.ty(property, `${declared}${pascal(field)}`, input);
      return `${jsdoc(lines, "  ")}  ${input ? "" : "readonly "}${propertyKey(field)}${required.has(field) ? "" : "?"}: ${type};`;
    });
    const doc =
      typeof schema.description === "string" ? this.escapeDoc(schema.description) : undefined;
    this.decls.set(declared, `${jsdoc([doc], "")}interface ${declared} {\n${fields.join("\n")}\n}`);
    return declared;
  }
}

const constOf = (schema: Json) =>
  isObject(schema)
    ? schema.const !== undefined
      ? schema.const
      : Array.isArray(schema.enum) && schema.enum.length === 1
        ? schema.enum[0]
        : undefined
    : undefined;

const tagOf = (objects: ReadonlyArray<JsonObject & { readonly properties: JsonObject }>) =>
  Object.keys(objects[0]!.properties).find((key) => {
    const values = objects.map((object) => constOf(object.properties[key]));
    return values.every((value) => value !== undefined) && new Set(values).size === values.length;
  });

const indent = (text: string, pad: string) =>
  text
    .split("\n")
    .map((line) => (line.length > 0 ? `${pad}${line}` : line))
    .join("\n");

/** Rewrites flat MCP tool names (`oni_thread_wait`) to code-mode op paths without escaping JSDoc. */
export const toolNameRewriter = (paths: ReadonlyMap<string, string>) => {
  const names = [...paths.keys()].toSorted((a, b) => b.length - a.length);
  const pattern = names.length === 0 ? undefined : new RegExp(`\\b(${names.join("|")})\\b`, "g");
  return (text: string) =>
    pattern === undefined ? text : text.replace(pattern, (match) => paths.get(match) ?? match);
};

/** Rewrites MCP tool names in `.d.ts` JSDoc comments and escapes `*\/` comment closers. */
export const docRewriter = (paths: ReadonlyMap<string, string>) => {
  const rewriteNames = toolNameRewriter(paths);
  return (text: string) => rewriteNames(text.replace(/\*\//g, "*\\/"));
};

const RESERVED_WORDS: ReadonlySet<string> = new Set(
  (
    "break case catch class const continue debugger default delete do else enum export extends false " +
    "finally for function if import in instanceof new null return super switch this throw true try " +
    "typeof var void while with yield let static implements interface package private protected public await"
  ).split(" "),
);

/**
 * Declarations for JSON Schemas outside a namespace, such as a tool's arguments: `type` gives one
 * schema's TypeScript and declares the named shapes it needs, which `declarations` lists.
 */
export const schemaDeclarations = (escapeDoc: (text: string) => string) => {
  let defs: JsonObject = {};
  const block = new Block(escapeDoc, () => defs);
  return {
    type: (schema: JsonObject, name: string, input: boolean) => {
      defs = isObject(schema.$defs) ? schema.$defs : {};
      return block.ty(schema, name, input);
    },
    declarations: () => [...block.decls.values()],
  };
};

const namespaceOf = (op: string) => op.slice(0, op.lastIndexOf("."));
const methodOf = (op: string) => op.slice(op.lastIndexOf(".") + 1);

interface NamespaceTypes {
  readonly namespace: string;
  /** Named shapes, each declared once for the namespace. */
  readonly decls: ReadonlyMap<string, string>;
  readonly functions: ReadonlyArray<{ readonly op: string; readonly text: string }>;
}

/** Each namespace among `ops`, its shapes declared once and one declaration per function. */
const namespaceTypes = (
  ops: ReadonlyArray<TypingOp>,
  escapeDoc: (text: string) => string,
): ReadonlyArray<NamespaceTypes> => {
  const namespaces = new Map<string, Array<TypingOp>>();
  for (const op of ops) {
    const namespace = namespaceOf(op.op);
    namespaces.set(namespace, [...(namespaces.get(namespace) ?? []), op]);
  }
  return [...namespaces].map(([namespace, members]) => {
    let defs: JsonObject = {};
    const block = new Block(escapeDoc, () => defs);
    const functions = members.map((member) => {
      if (member.declaration !== undefined) return { op: member.op, text: member.declaration };
      const method = methodOf(member.op);
      defs = isObject(member.input.$defs) ? member.input.$defs : {};
      const inputName = hasProperties(member.input)
        ? block.ty(member.input, `${pascal(method)}Input`, true)
        : undefined;
      const output = member.output;
      // Every op declares what it returns; a missing one is a catalogue bug, not `void`.
      if (output === undefined) throw new Error(`Code mode op ${member.op} has no result type.`);
      let outputName: string;
      if (typeof output.ts === "string") outputName = output.ts;
      else {
        const schema: JsonObject = output;
        defs = isObject(schema.$defs) ? schema.$defs : {};
        outputName = block.ty(schema, `${pascal(method)}Result`, false);
      }
      // An op with no required field is callable with no argument, as models write it.
      const required = Array.isArray(member.input.required) && member.input.required.length > 0;
      const args =
        inputName === undefined ? "args?: {}" : `args${required ? "" : "?"}: ${inputName}`;
      const doc = member.description === undefined ? undefined : escapeDoc(member.description);
      // `function delete()` does not parse; an aliased export gives the same `oni.x.delete`.
      const declared = RESERVED_WORDS.has(method) ? `_${method}` : method;
      const alias = declared === method ? "" : `\nexport { ${declared} as ${method} };`;
      return {
        op: member.op,
        text: `${jsdoc([doc], "")}function ${declared}(${args}, opts?: CallOptions): Promise<${outputName}>;${alias}`,
      };
    });
    return { namespace, decls: block.decls, functions };
  });
};

/** A `declare namespace` block over `declarations`. */
const namespaceBlock = (namespace: string, declarations: ReadonlyArray<string>) => {
  // An `export { … }` in an ambient namespace makes every other member private unless exported.
  const exported = declarations.some((text) => text.includes("\nexport { "));
  const body = declarations
    .map((text) => (exported ? text.replace(/^(interface|type|function) /m, "export $1 ") : text))
    .join("\n");
  return `declare namespace ${namespace} {\n${indent(body, "  ")}\n}`;
};

const GENERATED_NOTE =
  "// Generated from the tool schemas. OniError, CallOptions, ImageRef and image() are in core.d.ts.";

/**
 * One file's text: a `declare namespace` block per namespace among `ops`, its types inside it.
 * `title` heads the file.
 */
export const emitNamespaceFile = (
  title: string,
  ops: ReadonlyArray<TypingOp>,
  escapeDoc: (text: string) => string,
) => {
  const blocks = namespaceTypes(ops, escapeDoc).map(({ namespace, decls, functions }) =>
    namespaceBlock(namespace, [...decls.values(), ...functions.map((fn) => fn.text)]),
  );
  return `// ${title}\n${GENERATED_NOTE}\n${blocks.join("\n\n")}\n`;
};

/** Models read a typings file whole; past this size most of it is other functions' types. */
export const SPLIT_TYPINGS_CHARS = 6_000;

const declName = /^(?:interface|type) (\w+)/m;
const FIRST_SENTENCE = /^[^\n]*?[.!?](?=\s|$)|^[^\n]*/;

/**
 * The same typings as `emitNamespaceFile`, one file per function: `<title>/<method>.d.ts` holds
 * the function, its doc and the shapes it is the first to use, and names the file of each other
 * shape it uses. `<title>.d.ts` lists the functions, so a model reads the list, then one file.
 */
export const emitSplitNamespaceFiles = (
  title: string,
  ops: ReadonlyArray<TypingOp>,
  escapeDoc: (text: string) => string,
): Readonly<Record<string, string>> => {
  const files: Record<string, string> = {};
  const listed: Array<string> = [];
  const fileOf = (op: string) => `${title}/${op.slice(title.length + 1)}.d.ts`;
  for (const { namespace, decls, functions } of namespaceTypes(ops, escapeDoc)) {
    const names = [...decls.keys()];
    const refsOf = (text: string) =>
      names.filter((name) => new RegExp(`\\b${name}\\b`).test(text.replace(declName, "")));
    const uses = functions.map((fn) => {
      const seen = new Set<string>();
      const visit = (text: string) => {
        for (const name of refsOf(text)) {
          if (seen.has(name)) continue;
          seen.add(name);
          visit(decls.get(name) ?? "");
        }
      };
      visit(fn.text);
      return seen;
    });
    // A shape lives with the first function that uses it; later ones name that file.
    const owner = new Map<string, string>();
    functions.forEach((fn, at) => {
      for (const name of names) if (uses[at]!.has(name) && !owner.has(name)) owner.set(name, fn.op);
    });
    functions.forEach((fn, at) => {
      const own = names.filter((name) => owner.get(name) === fn.op);
      const elsewhere = new Map<string, Array<string>>();
      for (const name of names) {
        const from = owner.get(name);
        if (!uses[at]!.has(name) || from === fn.op || from === undefined) continue;
        elsewhere.set(fileOf(from), [...(elsewhere.get(fileOf(from)) ?? []), name]);
      }
      const seeAlso = [...elsewhere].map(([file, shapes]) => `// ${shapes.join(", ")}: ${file}\n`);
      files[fileOf(fn.op)] =
        `// ${fn.op}\n${GENERATED_NOTE}\n${seeAlso.join("")}${namespaceBlock(namespace, [...own.map((name) => decls.get(name)!), fn.text])}\n`;
      const signature = /function \w+\(([^)]*?)(?:, opts\?: CallOptions)?\): Promise<(.*)>;/.exec(
        fn.text,
      );
      const doc = /\/\*\*\s*\*?\s*([^\n]*)/.exec(fn.text)?.[1]?.replace(/\s*\*\/$/, "") ?? "";
      const summary = FIRST_SENTENCE.exec(doc)?.[0] ?? "";
      const method = fn.op.slice(title.length + 1);
      const call =
        signature === null ? `${method}(…)` : `${method}(${signature[1]}): ${signature[2]}`;
      listed.push(`// ${call} → ${fileOf(fn.op)}${summary.length > 0 ? ` ${summary}` : ""}`);
    });
  }
  files[`${title}.d.ts`] = [
    `// ${title}: one file per function below, with its doc and types.`,
    ...listed,
    "",
  ].join("\n");
  return files;
};

/** `Schema.Number`'s encoding of the non-finite numbers, which no caller means to pass. */
const nonFinite = (schema: Json) =>
  isObject(schema) &&
  Array.isArray(schema.enum) &&
  schema.enum.every((value) => value === "Infinity" || value === "-Infinity" || value === "NaN");

/** A literal as the typings write it: a string with hidden characters escaped. */
const literal = (value: Json) => (typeof value === "string" ? quote(value) : JSON.stringify(value));

/** A node's own scalar or container type, only when it is one JSON Schema names. */
const typeName = (node: JsonObject) =>
  node.type === "integer"
    ? "number"
    : typeof node.type === "string" && JSON_TYPE_NAMES.has(node.type)
      ? node.type
      : undefined;

type Resolved = { readonly node: Json; readonly refs: ReadonlyArray<string> };

/**
 * The node a schema value stands for, for the one-line forms: a local `$ref` (any JSON pointer,
 * siblings kept), a single-member `allOf`, and a `type` array as a union; with the refs followed.
 */
const resolver = (schema: JsonObject) => {
  const resolve = (value: Json, refs: ReadonlyArray<string> = []): Resolved => {
    if (!isObject(value) || refs.length >= MAX_REF_HOPS) return { node: value, refs };
    if (typeof value.$ref === "string") {
      const { $ref, ...siblings } = value;
      if (refs.includes($ref)) return { node: undefined, refs };
      const target = resolveRef(schema, $ref);
      return resolve(isObject(target) ? { ...target, ...siblings } : siblings, [...refs, $ref]);
    }
    if (Array.isArray(value.allOf) && value.allOf.length === 1) {
      const { allOf, ...rest } = value;
      const inner = resolve(allOf[0], refs);
      return { node: isObject(inner.node) ? { ...inner.node, ...rest } : rest, refs: inner.refs };
    }
    if (Array.isArray(value.type)) {
      const { type, ...rest } = value;
      return { node: { anyOf: type.map((each: Json) => ({ ...rest, type: each })) }, refs };
    }
    return { node: value, refs };
  };
  return resolve;
};

const MAX_REF_HOPS = 8;
/** Schema nodes one line may visit; a huge schema degrades to `unknown` rather than a huge line. */
const NODE_BUDGET = 2_000;

/**
 * Walks a schema for a one-line form: `visit` sees each node once resolved, with `next` to walk
 * its children. A `$ref` already open on the path reads as `{…}` for an object, else `unknown`;
 * anything past the node budget reads as `unknown`.
 */
const walker = (schema: JsonObject) => {
  const resolve = resolver(schema);
  let budget = NODE_BUDGET;
  return <A extends ReadonlyArray<unknown>>(
    visit: (node: JsonObject, next: (value: Json, ...args: A) => string, ...args: A) => string,
  ) => {
    const walk = (value: Json, seen: ReadonlySet<string>, ...args: A): string => {
      const { node, refs } = resolve(value);
      budget -= 1;
      if (!isObject(node) || budget < 0) return "unknown";
      if (refs.some((ref) => seen.has(ref))) return listsKeys(node) ? "{…}" : "unknown";
      const inner = refs.length === 0 ? seen : new Set([...seen, ...refs]);
      return visit(node, (child, ...rest) => walk(child, inner, ...rest), ...args);
    };
    return (value: Json, ...args: A) => walk(value, new Set(), ...args);
  };
};

/**
 * An input schema's top-level keys and their types on one line. Nested objects collapse to `{…}`
 * once past `expandDepth` (default `0`, so signatures stay single-level while decode hints can
 * expand one nested level).
 */
export const inputShapeLine = (
  schema: JsonObject,
  options?: { readonly expandDepth?: number },
): string => {
  const expandDepth = options?.expandDepth ?? 0;
  const brief = walker(schema)<[depth: number]>((node, next, depth) => {
    const constant = constOf(node);
    if (constant !== undefined) return literal(constant);
    if (Array.isArray(node.enum)) return node.enum.map(literal).join(" | ");
    const variants = Array.isArray(node.anyOf) ? node.anyOf : node.oneOf;
    if (Array.isArray(variants))
      return [
        ...new Set(
          variants.filter((variant) => !nonFinite(variant)).map((variant) => next(variant, depth)),
        ),
      ].join(" | ");
    if (node.type === "array") {
      const item = next(node.items, depth + 1);
      return item.includes(" ") && !item.startsWith("{") ? `(${item})[]` : `${item}[]`;
    }
    if (listsKeys(node)) {
      if (depth > expandDepth) return "{…}";
      const required = new Set(Array.isArray(node.required) ? node.required : []);
      const fields = Object.entries(node.properties).map(
        ([key, value]) =>
          `${propertyKey(key)}${required.has(key) ? "" : "?"}: ${next(value, depth + 1)}`,
      );
      return `{ ${fields.join("; ")} }`;
    }
    return typeName(node) ?? "unknown";
  });
  return brief(schema, 0);
};

/** A key's type is left out when it is a string, or anything at all; the section's header says so. */
const BARE = /^(?:string|any)$/;
/** A nested input object is spelled out to this depth and length, else shown as `{…}`. */
const NESTED_DEPTH = 1;
const NESTED_MAX_CHARS = 160;
const ENUM_VALUES_SHOWN = 16;

/**
 * An input as its top-level keys, `?` on optional ones, with a type unless it is a string.
 * `null` and optional `omit` keys are left out. A root that lists no keys but takes some reads as
 * `args`.
 */
export const compactInput = (schema: JsonObject, omit: ReadonlySet<string>): string => {
  type Args = [depth: number, skip: ReadonlySet<string>];
  const brief = walker(schema)<Args>((node, next, depth, skip) => {
    const constant = constOf(node);
    if (constant !== undefined) return literal(constant);
    if (Array.isArray(node.enum)) {
      if (node.enum.length === 0) return "never";
      const values = node.enum.slice(0, ENUM_VALUES_SHOWN).map(literal);
      return node.enum.length <= ENUM_VALUES_SHOWN
        ? values.join(" | ")
        : [...values, "…"].join(" | ");
    }
    const variants = Array.isArray(node.anyOf) ? node.anyOf : node.oneOf;
    if (Array.isArray(variants)) {
      const kept = variants.filter(
        (variant) => !nonFinite(variant) && !(isObject(variant) && variant.type === "null"),
      );
      if (kept.length === 0) {
        return variants.some((variant) => isObject(variant) && variant.type === "null")
          ? "null"
          : "unknown";
      }
      return [...new Set(kept.map((variant) => next(variant, depth, NO_KEYS)))].join(" | ");
    }
    if (node.type === "array") {
      const item = next(node.items, depth, NO_KEYS);
      return item.includes(" | ") || (item.includes(" ") && !item.startsWith("{"))
        ? `(${item})[]`
        : `${item}[]`;
    }
    if (listsKeys(node)) {
      if (depth > NESTED_DEPTH) return "{…}";
      const required = new Set(Array.isArray(node.required) ? node.required : []);
      const list = Object.entries(node.properties)
        .filter(([key]) => required.has(key) || !skip.has(key))
        .map(([key, value]) => {
          const type = next(value, depth + 1, NO_KEYS);
          const name = `${propertyKey(key)}${required.has(key) ? "" : "?"}`;
          return BARE.test(type) ? name : `${name}: ${type}`;
        });
      const text = list.length === 0 ? "{}" : `{ ${list.join(", ")} }`;
      return depth > 0 && text.length > NESTED_MAX_CHARS ? "{…}" : text;
    }
    const type = typeName(node);
    if (type !== undefined) return type;
    return Object.keys(node).every((key) => key === "description" || key === "title")
      ? "any"
      : "unknown";
  });
  const root = resolver(schema)(schema).node;
  if (!isObject(root)) return "args";
  if (listsKeys(root)) return brief(root, 0, omit);
  // MCP servers write a tool without arguments as a bare `{ type: "object" }`, zod as a closed one.
  const open =
    (root.additionalProperties !== undefined && root.additionalProperties !== false) ||
    Array.isArray(root.anyOf) ||
    Array.isArray(root.oneOf);
  return open ? "args" : "";
};

const NO_KEYS: ReadonlySet<string> = new Set();
const ITEM_KEYS_SHOWN = 12;
const NESTED_RESULT_KEYS_SHOWN = 6;

/**
 * A result as its top-level keys, `?` on optional ones, and a list's items by their first keys,
 * which a script needs to read one: `{ threads: {id, title, …}[], nextCursor }`.
 */
export const compactResult = (schema: JsonObject): string => {
  const resolve = resolver(schema);
  // Shared by every flattening, as the walker's is: a DAG of unions can't grow it exponentially.
  let branchBudget = NODE_BUDGET;
  let shapeBudget = NODE_BUDGET;
  const keyList = (node: JsonObject & { readonly properties: JsonObject }, shown: number) => {
    const required = new Set(Array.isArray(node.required) ? node.required : []);
    const fields = Object.keys(node.properties).map(
      (key) => `${propertyKey(key)}${required.has(key) ? "" : "?"}`,
    );
    return fields.length <= shown ? fields : [...fields.slice(0, shown), "…"];
  };
  const branches = (
    value: Json,
    seen: ReadonlySet<string> = new Set(),
    visited: Set<Json> = new Set(),
  ): ReadonlyArray<{ readonly node: JsonObject; readonly refs: ReadonlyArray<string> }> => {
    const { node, refs } = resolve(value);
    branchBudget -= 1;
    if (!isObject(node) || branchBudget < 0 || refs.some((ref) => seen.has(ref))) return [];
    if (visited.has(node)) return [];
    visited.add(node);
    const variants = Array.isArray(node.anyOf) ? node.anyOf : node.oneOf;
    if (!Array.isArray(variants)) return [{ node, refs }];
    const inner = refs.length === 0 ? seen : new Set([...seen, ...refs]);
    return variants
      .filter((variant) => !nonFinite(variant))
      .flatMap((variant) =>
        branches(variant, inner, visited).map((branch) => ({
          node: branch.node,
          refs: refs.length === 0 ? branch.refs : [...refs, ...branch.refs],
        })),
      )
      .filter((branch) => branch.node.type !== "null");
  };
  const field = (key: string, value: Json, required: boolean, seen: ReadonlySet<string>) => {
    const name = `${propertyKey(key)}${required ? "" : "?"}`;
    const resolved = branches(value, seen);
    const array = resolved.find((branch) => branch.node.type === "array");
    // Fresh seen set: keyList is shallow (never descends), so recursive item refs keep their keys.
    const items = array !== undefined ? branches(array.node.items)[0]?.node : undefined;
    if (listsKeys(items)) return `${name}: {${keyList(items, ITEM_KEYS_SHOWN).join(", ")}}[]`;
    if (resolved.length === 1) {
      const only = resolved[0]!.node;
      if (listsKeys(only)) {
        return `${name}: {${keyList(only, NESTED_RESULT_KEYS_SHOWN).join(", ")}}`;
      }
      if (only.type === "number" || only.type === "integer") {
        return `${name}: number`;
      }
    }
    return name;
  };
  const shape = (value: Json, seen: ReadonlySet<string>): string => {
    const { node, refs } = resolve(value);
    shapeBudget -= 1;
    if (!isObject(node) || shapeBudget < 0) return "unknown";
    if (refs.some((ref) => seen.has(ref))) return listsKeys(node) ? "{…}" : "unknown";
    const inner = refs.length === 0 ? seen : new Set([...seen, ...refs]);
    const variants = Array.isArray(node.anyOf) ? node.anyOf : node.oneOf;
    if (Array.isArray(variants)) {
      const shown = [
        ...new Set(
          branches(node, inner).map((branch) =>
            shape(
              branch.node,
              branch.refs.length === 0 ? inner : new Set([...inner, ...branch.refs]),
            ),
          ),
        ),
      ];
      return shown.length === 0 ? "unknown" : shown.join(" | ");
    }
    if (node.type === "array") return `${shape(node.items, inner)}[]`;
    if (!listsKeys(node)) return typeName(node) ?? "unknown";
    const required = new Set(Array.isArray(node.required) ? node.required : []);
    const keys = Object.keys(node.properties);
    return `{${keys.map((key) => field(key, node.properties[key], required.has(key), inner)).join(", ")}}`;
  };
  return shape(schema, new Set());
};
