import type { NavigationState } from "@react-navigation/native";
import { describe, expect, it } from "vite-plus/test";

import { sanitizeStateForPath } from "./navigationPathSanitizer";

describe("sanitizeStateForPath", () => {
  it("preserves referential identity when params already contain only primitives", () => {
    const state = {
      index: 0,
      key: "stack-1",
      routeNames: ["Home"],
      stale: false,
      type: "stack",
      routes: [
        {
          key: "r1",
          name: "Home",
          params: { id: "abc", page: 2, active: true, tags: ["bug", "urgent"] },
        },
      ],
    } as unknown as NavigationState;

    expect(sanitizeStateForPath(state)).toBe(state);
  });

  it("drops null-prototype maps, plain objects, and object arrays recursively without mutating original state", () => {
    const nullProtoMap = Object.create(null) as Record<string, string>;
    nullProtoMap.bug = "#d73a4a";
    const originalParams = {
      kind: "labels",
      labelColors: nullProtoMap,
      nestedObj: { a: 1 },
      mixedArray: ["keep", { drop: true }, null, 42],
    };
    const state = {
      index: 0,
      key: "stack-1",
      routeNames: ["Home"],
      stale: false,
      type: "stack",
      routes: [
        {
          key: "r1",
          name: "PullRequestFilterSearch",
          params: originalParams,
          state: {
            index: 0,
            key: "nested-1",
            routeNames: ["Child"],
            stale: false,
            type: "stack",
            routes: [
              {
                key: "c1",
                name: "Child",
                params: { ok: "yes", bad: Object.create(null) },
              },
            ],
          },
        },
      ],
    } as unknown as NavigationState;

    const sanitized = sanitizeStateForPath(state);
    expect(sanitized).not.toBe(state);
    expect(sanitized.routes[0]?.params).toEqual({
      kind: "labels",
      mixedArray: ["keep", 42],
    });
    expect((sanitized.routes[0]?.state as NavigationState | undefined)?.routes[0]?.params).toEqual({
      ok: "yes",
    });
    // Original state must remain untouched.
    expect(state.routes[0]?.params).toBe(originalParams);
  });
});
