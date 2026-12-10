import type { Json } from "./json.ts";
import { isJsonObject } from "./json.ts";
import { truncateUtf8, utf8ByteLength } from "./utf8.ts";

/** Largest event frame kept as sent; a bigger one is shrunk before it reaches the bus. */
export const MAX_EVENT_BYTES = 16 * 1024;

/**
 * (deepest container level kept, per-string byte cap), each harsher than the last; `params` is
 * level 0. Identity fields are short and shallow, so they survive every step.
 */
const STEPS: ReadonlyArray<readonly [maxDepth: number, cap: number]> = [
  [Number.POSITIVE_INFINITY, 4096],
  [1, 4096],
  [1, 512],
  [0, 512],
];

const isContainer = (value: Json): boolean => Array.isArray(value) || isJsonObject(value);

const clip = (value: Json, depth: number, maxDepth: number, cap: number): Json => {
  if (typeof value === "string") return truncateUtf8(value, cap);
  const tooDeep = (child: Json) => depth >= maxDepth && isContainer(child);
  if (Array.isArray(value)) {
    const items: Array<Json> = [];
    for (const child of value) {
      if (!tooDeep(child)) items.push(clip(child, depth + 1, maxDepth, cap));
    }
    return items;
  }
  if (isJsonObject(value)) {
    const out: Record<string, Json> = {};
    for (const [key, child] of Object.entries(value)) {
      if (!tooDeep(child)) out[key] = clip(child, depth + 1, maxDepth, cap);
    }
    return out;
  }
  return value;
};

export const encodesWithin = (value: Json, limit: number): boolean =>
  utf8ByteLength(JSON.stringify(value)) <= limit;

/**
 * `params` of an oversized event, under `MAX_EVENT_BYTES` with the identity fields consumers key
 * on (`sessionId`, `guid`, `requestId`, `frame.parentId`, …); `{}` when nothing smaller fits.
 */
export const shrinkEvent = (params: Json): Json => {
  let current = params;
  for (const [maxDepth, cap] of STEPS) {
    current = clip(current, 0, maxDepth, cap);
    if (encodesWithin(current, MAX_EVENT_BYTES)) return current;
  }
  return {};
};
