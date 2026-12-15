// Free of Sentry imports so the mobile app can share it without a second Sentry SDK copy.

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isSchemeChar(code: number): boolean {
  return (
    isAsciiLetter(code) ||
    (code >= 48 && code <= 57) ||
    code === 43 || // +
    code === 45 || // -
    code === 46 // .
  );
}

function isUrlStopChar(value: string, index: number): boolean {
  const code = value.charCodeAt(index);
  if (code <= 32 || code === 34 || code === 92) return true;
  if (code < 127) return false;
  // Cover non-ASCII Unicode whitespace (e.g. NBSP, ideographic space) matching `\s`.
  return value[index]!.trim().length === 0;
}

/**
 * Drops query (`?`) and fragment (`#`) suffixes from scheme-prefixed URLs in a single O(n) pass.
 * Avoids regex backtracking on adversarial inputs and skips unrelated `#hex` colors in stylesheets.
 */
function stripUrlQueriesAndFragments(value: string): string {
  let schemeIndex = value.indexOf("://");
  if (schemeIndex === -1) return value;

  let out = "";
  let copiedUpTo = 0;
  let searchFrom = 0;

  while (schemeIndex !== -1) {
    // Verify a valid URL scheme (`[a-z][a-z0-9+.-]*`) immediately precedes `://`.
    let cursor = schemeIndex;
    let hasSchemeLetter = false;
    while (cursor > searchFrom && isSchemeChar(value.charCodeAt(cursor - 1))) {
      cursor -= 1;
      if (isAsciiLetter(value.charCodeAt(cursor))) hasSchemeLetter = true;
    }

    if (!hasSchemeLetter) {
      searchFrom = schemeIndex + 3;
      schemeIndex = value.indexOf("://", searchFrom);
      continue;
    }

    let i = schemeIndex + 3;
    let cutStart = -1;
    while (i < value.length && !isUrlStopChar(value, i)) {
      const code = value.charCodeAt(i);
      if (cutStart === -1 && (code === 63 || code === 35)) {
        cutStart = i;
      }
      i += 1;
    }

    if (cutStart !== -1) {
      out += value.slice(copiedUpTo, cutStart);
      copiedUpTo = i;
    }

    searchFrom = i;
    schemeIndex = value.indexOf("://", searchFrom);
  }

  if (copiedUpTo === 0) return value;
  return out + value.slice(copiedUpTo);
}

/**
 * Drops `?query` from schemeless navigation breadcrumb routes (e.g. `/#/new?prompt=...`) in O(n).
 */
function stripRouteQuery(value: string): string {
  const question = value.indexOf("?");
  if (question === -1) return value;
  for (let i = 0; i < question; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 34 || code === 92 || code === 10 || code === 13) return value;
  }
  let end = question + 1;
  while (end < value.length) {
    const code = value.charCodeAt(end);
    if (code === 34 || code === 92 || code === 10 || code === 13) break;
    end += 1;
  }
  return value.slice(0, question) + value.slice(end);
}

function scrubString(value: string, isRouteField: boolean, homeDirectory: string): string {
  let result = stripUrlQueriesAndFragments(value);
  if (isRouteField) {
    result = stripRouteQuery(result);
  }
  if (homeDirectory.length >= 2 && result.includes(homeDirectory)) {
    result = result.replaceAll(homeDirectory, "~");
  }
  return result;
}

function assignOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    target[key] = value;
  }
}

class CycleRef {
  readonly target: object;
  constructor(target: object) {
    this.target = target;
  }
}

function scrubNode(
  value: unknown,
  isRouteField: boolean,
  homeDirectory: string,
  active: Map<object, Array<(replacement: unknown) => void>>,
): unknown {
  if (typeof value === "string") {
    return scrubString(value, isRouteField, homeDirectory);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (value instanceof Date || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    return value;
  }
  if (active.has(value)) {
    return new CycleRef(value);
  }
  const patchers: Array<(replacement: unknown) => void> = [];
  active.set(value, patchers);
  try {
    if (Array.isArray(value)) {
      let copy: unknown[] | undefined;
      for (let i = 0; i < value.length; i += 1) {
        const item = value[i];
        const next = scrubNode(item, false, homeDirectory, active);
        if (next instanceof CycleRef) {
          if (copy === undefined) {
            copy = value.slice(0, i);
          }
          const index = i;
          const targetCopy = copy;
          targetCopy.push(next.target);
          active.get(next.target)?.push((replacement) => {
            targetCopy[index] = replacement;
          });
        } else if (copy !== undefined) {
          copy.push(next);
        } else if (next !== item) {
          copy = value.slice(0, i);
          copy.push(next);
        }
      }
      const result = copy ?? value;
      for (const patch of patchers) patch(result);
      return result;
    }

    const maybeToJson = (value as { readonly toJSON?: unknown }).toJSON;
    if (typeof maybeToJson === "function") {
      const serialized = maybeToJson.call(value);
      if (serialized !== value) {
        const next = scrubNode(serialized, isRouteField, homeDirectory, active);
        const result = next === serialized ? value : next;
        for (const patch of patchers) patch(result);
        return result;
      }
    }

    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    let copy: Record<string, unknown> | undefined;
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i]!;
      const prop = record[key];
      const nextKey = scrubString(key, false, homeDirectory);
      const nextProp = scrubNode(prop, key === "from" || key === "to", homeDirectory, active);
      if (nextProp instanceof CycleRef) {
        if (copy === undefined) {
          copy = {};
          for (let j = 0; j < i; j += 1) {
            const prevKey = keys[j]!;
            assignOwnProperty(copy, prevKey, record[prevKey]);
          }
        }
        const targetCopy = copy;
        assignOwnProperty(targetCopy, nextKey, nextProp.target);
        active.get(nextProp.target)?.push((replacement) => {
          assignOwnProperty(targetCopy, nextKey, replacement);
        });
      } else if (copy !== undefined) {
        assignOwnProperty(copy, nextKey, nextProp);
      } else if (nextKey !== key || nextProp !== prop) {
        copy = {};
        for (let j = 0; j < i; j += 1) {
          const prevKey = keys[j]!;
          assignOwnProperty(copy, prevKey, record[prevKey]);
        }
        assignOwnProperty(copy, nextKey, nextProp);
      }
    }
    const result = copy ?? value;
    for (const patch of patchers) patch(result);
    return result;
  } finally {
    active.delete(value);
  }
}

/**
 * Prepares a Sentry payload to leave the machine: drops URL queries and fragments, and replaces
 * the user's home directory with `~`. Pass an empty home directory where there is none.
 */
export function scrubSentryPayload<T>(payload: T, homeDirectory: string): T {
  return scrubNode(payload, false, homeDirectory, new Map()) as T;
}
