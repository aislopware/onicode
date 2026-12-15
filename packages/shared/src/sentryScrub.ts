// Free of Sentry imports so the mobile app can share it without a second Sentry SDK copy.

// The query and fragment of a URL inside a string. They can carry tickets, tokens and, in
// the app's own hash routes, a linked prompt.
const URL_QUERY = /([a-z][a-z0-9+.-]*:\/\/[^"\s?#\\]*)[?#][^"\s\\]*/giu;
// Navigation breadcrumbs hold app routes without a scheme, such as `/#/new?prompt=...`.
const ROUTE_VALUE_QUERY = /^([^"?\\\r\n]*)\?[^"\\\r\n]*/u;

function hasUrlQueryOrFragment(value: string): boolean {
  let schemeIndex = value.indexOf("://");
  while (schemeIndex !== -1) {
    let i = schemeIndex + 3;
    while (i < value.length) {
      const code = value.charCodeAt(i);
      // URL_QUERY stops at whitespace, quotes, or backslashes; only run the regex when a `?` or `#`
      // actually occurs inside the same URL token (avoids scanning 550 KB stylesheets that contain
      // `http://www.w3.org/2000/svg` and unrelated `#hex` colors elsewhere).
      if (code <= 32 || code === 34 || code === 92) break;
      if (code === 63 || code === 35) return true;
      i += 1;
    }
    schemeIndex = value.indexOf("://", i);
  }
  return false;
}

function scrubString(value: string, isRouteField: boolean, homeDirectory: string): string {
  let result = value;
  if (hasUrlQueryOrFragment(result)) {
    result = result.replace(URL_QUERY, "$1");
  }
  if (isRouteField && result.includes("?")) {
    result = result.replace(ROUTE_VALUE_QUERY, "$1");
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

function scrubNode(
  value: unknown,
  isRouteField: boolean,
  homeDirectory: string,
  seen: WeakSet<object>,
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
  if (seen.has(value)) {
    return value;
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      let copy: unknown[] | undefined;
      for (let i = 0; i < value.length; i += 1) {
        const item = value[i];
        const next = scrubNode(item, false, homeDirectory, seen);
        if (copy !== undefined) {
          copy.push(next);
        } else if (next !== item) {
          copy = value.slice(0, i);
          copy.push(next);
        }
      }
      return copy ?? value;
    }

    const maybeToJson = (value as { readonly toJSON?: unknown }).toJSON;
    if (typeof maybeToJson === "function") {
      const serialized = maybeToJson.call(value);
      const next = scrubNode(serialized, isRouteField, homeDirectory, seen);
      return next === serialized ? value : next;
    }

    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    let copy: Record<string, unknown> | undefined;
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i]!;
      const prop = record[key];
      const nextKey = scrubString(key, false, homeDirectory);
      const nextProp = scrubNode(prop, key === "from" || key === "to", homeDirectory, seen);
      if (copy !== undefined) {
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
    return copy ?? value;
  } finally {
    seen.delete(value);
  }
}

/**
 * Prepares a Sentry payload to leave the machine: drops URL queries and fragments, and replaces
 * the user's home directory with `~`. Pass an empty home directory where there is none.
 */
export function scrubSentryPayload<T>(payload: T, homeDirectory: string): T {
  return scrubNode(payload, false, homeDirectory, new WeakSet()) as T;
}
