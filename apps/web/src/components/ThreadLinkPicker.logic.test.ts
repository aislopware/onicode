import { EnvironmentId } from "@onicode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { threadLinkCandidates, threadLinkMatcher } from "./ThreadLinkPicker.logic";

const here = EnvironmentId.make("here");

function thread(
  id: string,
  overrides: Partial<Parameters<typeof threadLinkCandidates>[0][number]>,
) {
  return {
    id,
    environmentId: here,
    archivedAt: null,
    updatedAt: "2026-11-01T00:00:00.000Z",
    lineage: { sideChat: false },
    ...overrides,
  };
}

describe("threadLinkCandidates", () => {
  it("offers the environment's unarchived threads the query matches, newest first", () => {
    const threads = [
      thread("older", { updatedAt: "2026-11-01T00:00:00.000Z" }),
      thread("newer", { updatedAt: "2026-11-02T00:00:00.000Z" }),
      thread("archived", { archivedAt: "2026-11-03T00:00:00.000Z" }),
      thread("elsewhere", { environmentId: EnvironmentId.make("elsewhere") }),
      // Linked-thread answers leave side chats out, so linking one would show nothing.
      thread("side-chat", { lineage: { sideChat: true } }),
      thread("unmatched", {}),
    ];
    const labels = new Map([["unmatched", "Release notes"]]);
    const matches = threadLinkMatcher(" FIX ");
    expect(
      threadLinkCandidates(threads, here, (candidate) =>
        matches(labels.get(candidate.id) ?? `Fix ${candidate.id}`),
      ).candidates.map((candidate) => candidate.id),
    ).toEqual(["newer", "older"]);
  });

  it("tells when the only matching active threads are on other environments", () => {
    const local = EnvironmentId.make("environment-here");
    const remote = EnvironmentId.make("environment-remote");
    const item = (environmentId: EnvironmentId, title: string, archivedAt: string | null) => ({
      environmentId,
      title,
      archivedAt,
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    const threads = [
      item(local, "Release notes", null),
      item(local, "Deploy fix", "2026-12-01T00:00:00.000Z"),
      item(remote, "Deploy fix", null),
      item(remote, "Old plan", "2026-12-01T00:00:00.000Z"),
    ];
    const search = (query: string) => {
      const matches = threadLinkMatcher(query);
      return threadLinkCandidates(threads, local, (candidate) => matches(candidate.title));
    };

    expect(search("deploy")).toEqual({ candidates: [], matchesElsewhere: true });
    expect(search("old plan")).toEqual({ candidates: [], matchesElsewhere: false });
    expect(search("release")).toEqual({ candidates: [threads[0]], matchesElsewhere: false });
  });
});

describe("threadLinkMatcher", () => {
  it.each([
    ["cafe", "Café planning", undefined, true],
    ["café", "Cafe\u0301 planning", undefined, true],
    ["ışık", "Işık planı", "tr-TR", true],
    ["ΒΑΣ", "ΒΑΣΗ", undefined, true],
    ["\u0301", "Release notes", undefined, false],
  ])("matches %s against %s", (query, text, locale, matches) => {
    expect(threadLinkMatcher(query, locale)(text)).toBe(matches);
  });
});
