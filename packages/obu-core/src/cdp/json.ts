import * as Schema from "effect/Schema";

export type Json = Schema.Json;
export type JsonObject = Schema.JsonObject;

export const isJsonObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The value at `path` inside nested objects, or `undefined` when any step is missing. */
export const at = (value: unknown, ...path: ReadonlyArray<string>): unknown => {
  let current = value;
  for (const key of path) {
    if (!isJsonObject(current)) return undefined;
    current = current[key];
  }
  return current;
};

export const stringAt = (value: unknown, ...path: ReadonlyArray<string>): string | undefined => {
  const found = at(value, ...path);
  return typeof found === "string" ? found : undefined;
};

export const numberAt = (value: unknown, ...path: ReadonlyArray<string>): number | undefined => {
  const found = at(value, ...path);
  return typeof found === "number" ? found : undefined;
};

export const booleanAt = (value: unknown, ...path: ReadonlyArray<string>): boolean | undefined => {
  const found = at(value, ...path);
  return typeof found === "boolean" ? found : undefined;
};

export const jsonEqual = (a: Json | undefined, b: Json | undefined): boolean => {
  if (a === b) return true;
  if (a === undefined || b === undefined || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => jsonEqual(item, b[index]));
  }
  if (Array.isArray(b) || !isJsonObject(a) || !isJsonObject(b)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => Object.hasOwn(b, key) && jsonEqual(a[key], b[key]));
};

/** `value` with every object's keys in sorted order, as serde_json writes a map. */
export const sortKeys = (value: Json): Json => {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (!isJsonObject(value)) return value;
  const out: Record<string, Json> = {};
  for (const key of Object.keys(value).sort()) {
    const child = value[key];
    if (child !== undefined) out[key] = sortKeys(child);
  }
  return out;
};

/** JSON text with sorted keys; `space` 2 matches serde_json's pretty printer. */
export const toJsonText = (value: Json, space?: number): string =>
  JSON.stringify(sortKeys(value), null, space);

export const decodeJsonText = Schema.decodeEffect(Schema.fromJsonString(Schema.Json));
