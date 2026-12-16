import { describe, expect, it } from "vite-plus/test";

import {
  extractPortableProjectOrder,
  mergePortableProjectOrder,
  sanitizePortableMergeMethodOverrides,
} from "./clientPrefsSync";

describe("portable client pref sanitizers", () => {
  it("strips local path: entries from merge overrides and preserves them when merging projectOrder", () => {
    expect(
      sanitizePortableMergeMethodOverrides({
        "repo:github.com/aislopware/onicode": "squash",
        "path:/Users/alice/scratch": "rebase",
      }),
    ).toEqual({
      "repo:github.com/aislopware/onicode": "squash",
    });

    expect(extractPortableProjectOrder(["path:/tmp/local", "repo:a/b", "repo:c/d"])).toEqual([
      "repo:a/b",
      "repo:c/d",
    ]);

    expect(
      mergePortableProjectOrder(["path:/tmp/local", "repo:old/repo"], ["repo:c/d", "repo:a/b"]),
    ).toEqual(["repo:c/d", "repo:a/b", "path:/tmp/local"]);
  });
});
