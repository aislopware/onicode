// TypeScript types from an upstream MCP tool's JSON Schemas, for the typings scripts read and the
// host type-check. Inputs are exact, so a misspelled argument is a type error; outputs are open,
// because third-party output schemas are often incomplete and must never block a script.

export type SchemaMode = "input" | "output";

const MAX_DESCRIPTION_CHARS = 512;
/** Past this nesting a schema is `unknown`: deeper levels help no one and cost tokens. */
const MAX_DEPTH = 12;
/** Schema nodes one type may visit; a huge schema degrades to `unknown` rather than a huge file. */
const NODE_BUDGET = 4_000;
/** Characters one type may take: few nodes can still spell a huge type through shared `$ref`s. */
const MAX_TYPE_CHARS = 8_000;
const MAX_UNION_MEMBERS = 200;

// Bidi controls, zero-width marks, fillers, variation selectors and Unicode tag characters can hide
// text from a reader while the model still reads it; C0/C1 controls other than tab and newline
// break the comment.
const HIDDEN_CHARACTERS =
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\u3164\ufe00-\ufe0f\ufeff\uffa0\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/gu;

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

// The hidden set (tag characters and supplementary variation selectors as their surrogate pairs)
// plus U+2028/U+2029, which end a line inside a `//` comment.
const LITERAL_ESCAPES =
  /[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u180e\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u2069\u3164\ufe00-\ufe0f\ufeff\uffa0]|\udb40[\udc00-\udc7f\udd00-\uddef]/g;

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

const isIdentifier = (name: string): boolean => IDENTIFIER.test(name);

/** A property key as TypeScript accepts it: bare when it is an identifier, else a string literal. */
export const propertyKey = (name: string): string => (isIdentifier(name) ? name : quote(name));

/** A string literal with hidden characters and line separators escaped, so none survives raw. */
export const quote = (text: string): string =>
  JSON.stringify(text).replace(LITERAL_ESCAPES, (match) => {
    let escaped = "";
    for (let index = 0; index < match.length; index += 1) {
      escaped += `\\u${match.charCodeAt(index).toString(16).padStart(4, "0")}`;
    }
    return escaped;
  });

/** Text safe inside a `/** … *\/` comment: no hidden characters, no comment end, at most `max` characters. */
export const sanitizeDescription = (text: string, max = MAX_DESCRIPTION_CHARS): string => {
  // Lone surrogates go first: removing a character between two halves would otherwise join
  // them into a hidden one. Removal repeats until nothing changes, as it can join `*` and `/`.
  let visible = text.replace(LONE_SURROGATE, "").replace(/\r\n?|[\u2028\u2029]/g, "\n");
  for (let previous = ""; previous !== visible;) {
    previous = visible;
    visible = visible.replace(HIDDEN_CHARACTERS, "").replaceAll("*/", "* /");
  }
  visible = visible.trim();
  const characters = Array.from(visible);
  if (characters.length <= max) return visible;
  return `${characters
    .slice(0, max - 1)
    .join("")
    .trimEnd()}…`;
};

/** A doc comment indented by `indent`, or nothing when the text is empty after sanitizing. */
export const docComment = (text: unknown, indent: string, max = MAX_DESCRIPTION_CHARS): string => {
  if (typeof text !== "string") return "";
  const clean = sanitizeDescription(text, max);
  if (clean.length === 0) return "";
  const lines = clean.split("\n").map((line) => line.trimEnd());
  if (lines.length === 1) return `${indent}/** ${lines[0]} */\n`;
  return `${indent}/**\n${lines.map((line) => (line.length === 0 ? `${indent} *` : `${indent} * ${line}`)).join("\n")}\n${indent} */\n`;
};

type JsonObject = { readonly [key: string]: unknown };

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

interface Context {
  readonly mode: SchemaMode;
  readonly root: unknown;
  /** `$ref`s being expanded on the current path; meeting one again is a cycle. */
  readonly expanding: ReadonlyArray<string>;
  readonly budget: { remaining: number };
}

const decodePointerSegment = (segment: string) =>
  decodeURIComponent(segment).replaceAll("~1", "/").replaceAll("~0", "~");

/** A local `$ref` (`#`, `#/$defs/X`, `#/definitions/X`, any JSON pointer into the root). */
export const resolveRef = (root: unknown, ref: string): unknown => {
  if (ref === "#") return root;
  if (!ref.startsWith("#/")) return undefined;
  let node: unknown = root;
  for (const raw of ref.slice(2).split("/")) {
    let segment: string;
    try {
      segment = decodePointerSegment(raw);
    } catch {
      return undefined;
    }
    if (Array.isArray(node)) {
      const index = Number(segment);
      node = Number.isInteger(index) ? node[index] : undefined;
    } else if (isObject(node) && Object.hasOwn(node, segment)) {
      node = node[segment];
    } else {
      return undefined;
    }
  }
  return node;
};

const literal = (value: unknown): string | undefined => {
  if (typeof value === "string") return quote(value);
  if (typeof value === "boolean") return String(value);
  if (value === null) return "null";
  if (typeof value === "number" && Number.isFinite(value)) {
    return value < 0 ? `(${String(value)})` : String(value);
  }
  return undefined;
};

const union = (members: ReadonlyArray<string>): string => {
  const unique = [...new Set(members)];
  if (unique.includes("unknown")) return "unknown";
  if (unique.length === 0) return "never";
  if (unique.length > MAX_UNION_MEMBERS) return "unknown";
  return unique.length === 1 ? unique[0]! : unique.map(parenthesize).join(" | ");
};

const intersection = (members: ReadonlyArray<string>): string => {
  const kept = [...new Set(members.filter((member) => member !== "unknown"))];
  if (kept.length === 0) return "unknown";
  return kept.length === 1 ? kept[0]! : kept.map(parenthesize).join(" & ");
};

/** Wraps a type that has a top-level `|` or `&`, or a `readonly` prefix, so it binds as one operand. */
const parenthesize = (type: string): string =>
  type.startsWith("readonly ") || hasTopLevelOperator(type) ? `(${type})` : type;

const hasTopLevelOperator = (type: string): boolean => {
  let depth = 0;
  let quoted = false;
  for (let index = 0; index < type.length; index += 1) {
    const char = type[index];
    if (quoted) {
      if (char === "\\") index += 1;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === "/" && type[index + 1] === "*") {
      // Doc comments hold sanitized text, which has no `*/` of its own.
      const end = type.indexOf("*/", index + 2);
      if (end === -1) return true;
      index = end + 1;
    } else if (char === '"') quoted = true;
    else if (char === "{" || char === "[" || char === "(" || char === "<") depth += 1;
    else if (char === "}" || char === "]" || char === ")" || char === ">") depth -= 1;
    else if (depth === 0 && (char === "|" || char === "&")) return true;
  }
  return false;
};

export const JSON_TYPE_NAMES: ReadonlySet<unknown> = new Set([
  "string",
  "number",
  "integer",
  "boolean",
  "null",
  "array",
  "object",
]);

const typesOf = (schema: JsonObject): ReadonlyArray<string> | undefined => {
  const declared = schema.type;
  if (typeof declared === "string") return JSON_TYPE_NAMES.has(declared) ? [declared] : [];
  if (Array.isArray(declared)) {
    return declared.filter(
      (name): name is string => typeof name === "string" && JSON_TYPE_NAMES.has(name),
    );
  }
  return undefined;
};

const indentOf = (depth: number) => "  ".repeat(depth);

const emitNode = (schema: unknown, context: Context, depth: number): string => {
  const type = emitNodeUncapped(schema, context, depth);
  return type.length > MAX_TYPE_CHARS ? "unknown" : type;
};

const emitNodeUncapped = (schema: unknown, context: Context, depth: number): string => {
  if (schema === true || schema === undefined) return "unknown";
  if (schema === false) return "never";
  if (!isObject(schema)) return "unknown";
  if (depth > MAX_DEPTH || context.budget.remaining <= 0) return "unknown";
  context.budget.remaining -= 1;

  if (typeof schema.$ref === "string") {
    const ref = schema.$ref;
    if (context.expanding.includes(ref)) return "unknown";
    const target = resolveRef(context.root, ref);
    if (target === undefined) return "unknown";
    const resolved = emitNode(
      target,
      { ...context, expanding: [...context.expanding, ref] },
      depth,
    );
    const { $ref: _ref, ...siblings } = schema;
    return Object.keys(siblings).some((key) => key !== "description" && key !== "title")
      ? intersection([resolved, emitNode(siblings, context, depth)])
      : resolved;
  }

  const parts: Array<string> = [];
  const base = emitBase(schema, context, depth);
  if (base !== undefined) parts.push(base);
  for (const keyword of ["anyOf", "oneOf"] as const) {
    const members = schema[keyword];
    if (Array.isArray(members) && members.length > 0) {
      parts.push(union(members.map((member) => emitNode(member, context, depth))));
    }
  }
  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    parts.push(intersection(schema.allOf.map((member) => emitNode(member, context, depth))));
  }
  const type = intersection(parts);
  return schema.nullable === true && type !== "unknown" ? union([type, "null"]) : type;
};

/** The schema's own `const`, `enum` or `type`, without its combinators; undefined when it has none. */
const emitBase = (schema: JsonObject, context: Context, depth: number): string | undefined => {
  if (Object.hasOwn(schema, "const")) return literal(schema.const) ?? "unknown";
  if (Array.isArray(schema.enum)) {
    if (schema.enum.length > MAX_UNION_MEMBERS) return "unknown";
    const members = schema.enum.map(literal);
    if (members.some((member) => member === undefined)) return "unknown";
    const known = members as ReadonlyArray<string>;
    // Output enums stay open: a server adding a value must not turn a script's comparison into an error.
    const open =
      context.mode === "output" && schema.enum.some((member) => typeof member === "string")
        ? ["(string & {})"]
        : [];
    return union([...known, ...open]);
  }
  const types = typesOf(schema);
  if (types === undefined) {
    if (isObject(schema.properties) || schema.additionalProperties !== undefined) {
      return emitObject(schema, context, depth);
    }
    if (schema.items !== undefined || schema.prefixItems !== undefined) {
      return emitArray(schema, context, depth);
    }
    return undefined;
  }
  return union(
    types.map((name) => {
      switch (name) {
        case "string":
          return "string";
        case "number":
        case "integer":
          return "number";
        case "boolean":
          return "boolean";
        case "null":
          return "null";
        case "array":
          return emitArray(schema, context, depth);
        default:
          return emitObject(schema, context, depth);
      }
    }),
  );
};

const emitArray = (schema: JsonObject, context: Context, depth: number): string => {
  const readonly = context.mode === "input";
  const tuple = Array.isArray(schema.prefixItems)
    ? schema.prefixItems
    : Array.isArray(schema.items)
      ? schema.items
      : undefined;
  if (tuple !== undefined) {
    const rest = Array.isArray(schema.prefixItems) ? schema.items : schema.additionalItems;
    const members = tuple.map((member) => emitNode(member, context, depth + 1));
    const restType =
      rest === false ? undefined : `...${parenthesize(emitNode(rest, context, depth + 1))}[]`;
    const body = [...members, ...(restType === undefined ? [] : [restType])].join(", ");
    return `${readonly ? "readonly " : ""}[${body}]`;
  }
  const item = emitNode(schema.items, context, depth + 1);
  return readonly ? `ReadonlyArray<${item}>` : `Array<${item}>`;
};

const emitObject = (schema: JsonObject, context: Context, depth: number): string => {
  const input = context.mode === "input";
  const properties = isObject(schema.properties) ? schema.properties : {};
  const required = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((name): name is string => typeof name === "string")
      : [],
  );
  const names = Object.keys(properties);
  const extra = schema.additionalProperties;
  const prefix = input ? "readonly " : "";
  if (names.length === 0) {
    if (!input) return "{ [key: string]: any }";
    // A map (`additionalProperties: <schema>`) types its values; bare `type: "object"` is any object.
    if (isObject(extra))
      return `{ readonly [key: string]: ${emitNode(extra, context, depth + 1)} }`;
    const free = extra === true || (!isObject(schema.properties) && extra !== false);
    // `{}` would accept any argument object; `never` values make every key an error.
    return `{ readonly [key: string]: ${free ? "unknown" : "never"} }`;
  }
  const inner = indentOf(depth + 1);
  const lines: Array<string> = [];
  let size = 0;
  for (const name of names) {
    const property = properties[name];
    const optional = required.has(name) ? "" : "?";
    const doc = isObject(property) ? docComment(property.description, inner) : "";
    const type = emitNode(property, context, depth + 1);
    const line = `${doc}${inner}${prefix}${propertyKey(name)}${optional}: ${type};\n`;
    size += line.length;
    if (size > MAX_TYPE_CHARS) return "unknown";
    lines.push(line);
  }
  const body = `{\n${lines.join("")}${indentOf(depth)}}`;
  return input ? body : `${body} & { [key: string]: any }`;
};

/**
 * The TypeScript type of a JSON Schema. `input`: exact and readonly, so unknown keys and wrong types
 * are errors, even where the schema allows more keys (many generators allow them by default). `output`: every object open to more keys and every string enum open to more values.
 * Never throws: anything it cannot read is `unknown`.
 */
export const emitType = (schema: unknown, mode: SchemaMode, depth = 0): string =>
  emitNode(
    schema,
    { mode, root: schema, expanding: [], budget: { remaining: NODE_BUDGET } },
    depth,
  );

/** Whether an input schema lets the arguments be left out entirely: no required property. */
export const inputIsOptional = (schema: unknown): boolean =>
  !isObject(schema) ||
  !Array.isArray(schema.required) ||
  !schema.required.some((name) => typeof name === "string");
