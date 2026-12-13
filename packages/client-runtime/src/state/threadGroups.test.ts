import { describe, expect, it } from "vite-plus/test";

import { createListedThreadGroupsCache, listedThreadGroups } from "./threadGroups.ts";

describe("listedThreadGroups", () => {
  it("excludes groups whose members are all settled unless an override marks a member active", () => {
    const groupA = { id: "g-a", name: "Alpha" };
    const groupB = { id: "g-b", name: "Beta" };
    const threads = [
      {
        id: "t1",
        environmentId: "env-1",
        group: groupA,
        archivedAt: null,
        settledOverride: "settled" as const,
      },
      { id: "t2", environmentId: "env-1", group: groupB, archivedAt: null, settledOverride: null },
    ];

    expect(listedThreadGroups(threads)).toEqual([groupB]);

    const queuedKeys = new Set(["env-1:t1"]);
    const isSettled = (thread: (typeof threads)[number]) =>
      thread.settledOverride === "settled" &&
      !queuedKeys.has(`${thread.environmentId}:${thread.id}`);

    expect(listedThreadGroups(threads, isSettled)).toEqual([groupA, groupB]);

    const cached = createListedThreadGroupsCache();
    const first = cached(threads, isSettled);
    expect(first).toEqual([groupA, groupB]);
    expect(cached(threads, isSettled)).toBe(first);
    expect(cached(threads)).toEqual([groupB]);
  });
});
