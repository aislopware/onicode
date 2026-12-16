import { isSyncableCustomSearchUrl } from "@onicode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  allDeviceOverrideDeletesSucceeded,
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

  it("keeps credential-bearing browserCustomSearchUrl templates out of profile sync", () => {
    expect(isSyncableCustomSearchUrl("")).toBe(true);
    expect(isSyncableCustomSearchUrl("https://kagi.com/search?q=%s")).toBe(true);
    expect(isSyncableCustomSearchUrl("https://user:pass@search.internal/?q=%s")).toBe(false);
    expect(isSyncableCustomSearchUrl("https://kagi.com/search?token=secret&q=%s")).toBe(false);
    expect(isSyncableCustomSearchUrl("https://search.corp/?api_key=abc&q=%s")).toBe(false);
  });

  it("requires every connected profile replica to confirm device-override deletion", () => {
    expect(allDeviceOverrideDeletesSucceeded(0, 0)).toBe(false);
    expect(allDeviceOverrideDeletesSucceeded(2, 1)).toBe(false);
    expect(allDeviceOverrideDeletesSucceeded(2, 2)).toBe(true);
  });
});
