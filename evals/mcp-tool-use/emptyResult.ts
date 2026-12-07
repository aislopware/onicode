import { Tool } from "effect/ai";

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The least value a JSON schema describes: required keys only, empty arrays and strings, the
 * lowest number, false, the first literal, and null wherever null is allowed.
 */
export const emptyValueOf = (
  schema: unknown,
  defs: Readonly<Record<string, unknown>> = {},
  seen: ReadonlySet<string> = new Set(),
): unknown => {
  if (!isObject(schema)) return null;
  const scope = isObject(schema.$defs) ? { ...defs, ...schema.$defs } : defs;
  const next = (part: unknown) => emptyValueOf(part, scope, seen);
  if (typeof schema.$ref === "string") {
    const name = schema.$ref.replace(/^#\/\$defs\//, "");
    return seen.has(name) ? null : emptyValueOf(scope[name], scope, new Set([...seen, name]));
  }
  if ("const" in schema) return schema.const;
  if (Array.isArray(schema.enum)) return schema.enum[0] ?? null;
  const options = Array.isArray(schema.anyOf)
    ? schema.anyOf
    : Array.isArray(schema.oneOf)
      ? schema.oneOf
      : undefined;
  if (options !== undefined) {
    return options.some((option) => isObject(option) && option.type === "null")
      ? null
      : next(options[0]);
  }
  if (Array.isArray(schema.allOf)) {
    const { allOf, ...rest } = schema;
    return next(Object.assign({}, rest, ...allOf.filter(isObject)));
  }
  const type = Array.isArray(schema.type)
    ? schema.type.includes("null")
      ? "null"
      : schema.type[0]
    : schema.type;
  switch (type) {
    case "null":
      return null;
    case "boolean":
      return false;
    case "integer":
    case "number":
      return typeof schema.minimum === "number"
        ? schema.minimum
        : typeof schema.exclusiveMinimum === "number"
          ? schema.exclusiveMinimum + 1
          : 0;
    case "string":
      return "";
    case "array":
      return Array.isArray(schema.prefixItems) ? schema.prefixItems.map(next) : [];
    case "object": {
      const properties = isObject(schema.properties) ? schema.properties : {};
      const required = Array.isArray(schema.required) ? schema.required : [];
      return Object.fromEntries(
        required
          .filter((key): key is string => typeof key === "string" && key in properties)
          .map((key) => [key, next(properties[key])]),
      );
    }
  }
  // `Schema.Struct({})` is "not null": the `{}` the tool answers. `Schema.Unknown` is anything.
  return isObject(schema.not) ? {} : null;
};

/** What a tool answers when the world holds nothing for it, shaped by its success schema. */
export const emptyResultOf = (tool: Tool.Any) =>
  emptyValueOf(Tool.getJsonSchemaFromSchema(tool.successSchema));
