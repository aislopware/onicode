import { ProfileId } from "@onicode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  extractPortableProjectOrder,
  mergePortableProjectOrder,
  reconcileMultiWriterReadback,
  sameClientSyncShadow,
  sanitizePortableMergeMethodOverrides,
} from "./clientPrefsSync";

describe("sameClientSyncShadow", () => {
  const profileId = ProfileId.make("profile-1");
  const base = {
    version: 1 as const,
    profileId,
    keys: {
      glassOpacity: { hlcWall: 100, hlcCnt: 0, valueHash: "abcd:2" },
      theme: { hlcWall: 200, hlcCnt: 1, valueHash: "ef01:6" },
    },
  };

  it("returns true for structurally identical shadows", () => {
    expect(
      sameClientSyncShadow(base, {
        version: 1,
        profileId,
        keys: {
          theme: { hlcWall: 200, hlcCnt: 1, valueHash: "ef01:6" },
          glassOpacity: { hlcWall: 100, hlcCnt: 0, valueHash: "abcd:2" },
        },
      }),
    ).toBe(true);
  });

  it("returns false when null or when profile, keys, HLC, or hash differ", () => {
    expect(sameClientSyncShadow(null, base)).toBe(false);
    expect(sameClientSyncShadow(base, { ...base, profileId: ProfileId.make("profile-2") })).toBe(
      false,
    );
    expect(
      sameClientSyncShadow(base, {
        ...base,
        keys: { glassOpacity: base.keys.glassOpacity },
      }),
    ).toBe(false);
    expect(
      sameClientSyncShadow(base, {
        ...base,
        keys: {
          ...base.keys,
          glassOpacity: { ...base.keys.glassOpacity, hlcCnt: 1 },
        },
      }),
    ).toBe(false);
    expect(
      sameClientSyncShadow(base, {
        ...base,
        keys: {
          ...base.keys,
          glassOpacity: { ...base.keys.glassOpacity, valueHash: "9999:2" },
        },
      }),
    ).toBe(false);
  });
});

describe("reconcileMultiWriterReadback", () => {
  it("reads each pushed key back from its own writer so delayed replication never reverts an earlier writer's key", () => {
    const result = reconcileMultiWriterReadback({
      batches: [
        {
          // Older writer accepted wordWrap and rejected sendShortcut.
          pushed: [{ key: "wordWrap", value: true }],
          remoteEntries: {
            wordWrap: { value: true, hlcWall: 1_000, hlcCnt: 1 },
          },
        },
        {
          // Newer writer accepted sendShortcut before wordWrap replicated from the older writer.
          pushed: [{ key: "sendShortcut", value: "cmd-enter" }],
          remoteEntries: {
            wordWrap: { value: false, hlcWall: 500, hlcCnt: 0 },
            sendShortcut: { value: "cmd-enter", hlcWall: 1_005, hlcCnt: 0 },
          },
        },
      ],
      baseKeys: {},
      pendingKeys: new Set(),
      fallbackWall: 2_000,
    });

    expect(result.concurrentRemotePatch).toEqual({});
    expect(result.nextKeys.wordWrap).toMatchObject({ hlcWall: 1_000, hlcCnt: 1 });
    expect(result.nextKeys.sendShortcut).toMatchObject({ hlcWall: 1_005, hlcCnt: 0 });
  });
});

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
