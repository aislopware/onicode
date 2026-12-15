import type { NavigationState } from "@react-navigation/native";

function sanitizePathParamValue(value: unknown): unknown {
  if (
    value === null ||
    value === undefined ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    let arrayChanged = false;
    const next: Array<string | number | boolean> = [];
    for (const entry of value) {
      const sanitized = sanitizePathParamValue(entry);
      if (sanitized !== entry) arrayChanged = true;
      if (
        typeof sanitized === "string" ||
        typeof sanitized === "number" ||
        typeof sanitized === "boolean"
      ) {
        next.push(sanitized);
      } else {
        arrayChanged = true;
      }
    }
    return arrayChanged ? next : value;
  }
  return undefined;
}

/**
 * Strips non-primitive route params (such as null-prototype maps or rich objects on unlinked
 * sheets) before passing navigation state to `getPathFromState`, which coerces params with
 * `String(...)` and crashes on objects without `toString`.
 */
export function sanitizeStateForPath(state: NavigationState): NavigationState {
  let changed = false;
  const routes = state.routes.map((route) => {
    let routeChanged = false;
    let nextParams = route.params;
    const rawParams = route.params;
    if (rawParams !== undefined && rawParams !== null && typeof rawParams === "object") {
      let paramsChanged = false;
      const sanitizedParams: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(rawParams as Record<string, unknown>)) {
        const sanitized = sanitizePathParamValue(value);
        if (sanitized !== value) paramsChanged = true;
        if (sanitized !== undefined) sanitizedParams[key] = sanitized;
      }
      if (paramsChanged) {
        routeChanged = true;
        nextParams = sanitizedParams;
      }
    }
    const rawNested = route.state;
    const nextNested =
      rawNested !== undefined &&
      rawNested !== null &&
      typeof rawNested === "object" &&
      Array.isArray((rawNested as NavigationState).routes)
        ? sanitizeStateForPath(rawNested as NavigationState)
        : rawNested;
    if (nextNested !== rawNested) routeChanged = true;
    if (!routeChanged) return route;
    changed = true;
    return {
      ...route,
      params: nextParams,
      ...(nextNested !== rawNested ? { state: nextNested } : {}),
    };
  });
  return changed ? ({ ...state, routes } as NavigationState) : state;
}
