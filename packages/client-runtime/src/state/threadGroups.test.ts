import { EnvironmentId, ProjectId, ProviderInstanceId } from "@onicode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  createListedThreadGroupsCache,
  listedThreadGroups,
  threadGroupPullRequestCount,
} from "./threadGroups.ts";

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

describe("threadGroupPullRequestCount", () => {
  it("counts each pull request once across forked members in the same group", () => {
    const base = {
      environmentId: EnvironmentId.make("env-1"),
      projectId: ProjectId.make("p1"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-5-5",
      },
    };
    const sharedPr = {
      host: "github.com",
      repository: "acme/app",
      number: 42,
      url: "https://github.com/acme/app/pull/42",
      source: "manual" as const,
      linkedAt: "2026-06-03T09:00:00.000Z",
      snapshot: null,
      stack: null,
    };
    expect(
      threadGroupPullRequestCount([
        { ...base, pullRequests: [sharedPr] },
        { ...base, pullRequests: [sharedPr] },
        {
          ...base,
          pullRequests: [],
          linkedPullRequest: {
            projectId: ProjectId.make("p1"),
            repository: "acme/app",
            number: 42,
            url: "https://github.com/acme/app/pull/42",
          },
        },
        {
          ...base,
          pullRequests: [
            {
              ...sharedPr,
              number: 43,
              url: "https://github.com/acme/app/pull/43",
            },
          ],
        },
      ]),
    ).toBe(2);
  });
});
