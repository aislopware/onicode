import { EnvironmentId, ProjectId, ThreadId } from "@onicode/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "./models.ts";
import { partitionThreadList, threadTitleActions } from "./threadList.ts";

function shell(id: string, snoozedUntil: string | null): EnvironmentThreadShell {
  const lineage = {
    parentThreadId: null,
    relationshipToParent: null,
    rootThreadId: ThreadId.make(id),
  } as const;
  const thread: Partial<EnvironmentThreadShell> = {
    id: ThreadId.make(id),
    environmentId: EnvironmentId.make("env-a"),
    projectId: ProjectId.make("project-a"),
    title: id,
    updatedAt: "2026-04-10T00:00:00.000Z",
    archivedAt: null,
    lineage,
    source: {
      lineage,
      creationSource: "web",
    } as EnvironmentThreadShell["source"],
    handoff: null,
    snoozedUntil,
  };
  return thread as EnvironmentThreadShell;
}

describe("partitionThreadList", () => {
  it("orders snoozed threads by wake time, missing or invalid wakes first, ties in input order", () => {
    const partition = partitionThreadList({
      threads: [
        shell("late", "2026-04-12T09:00:00.000Z"),
        shell("tie-a", "2026-04-11T09:00:00.000Z"),
        shell("invalid", "not a date"),
        shell("early", "2026-04-10T13:00:00.000Z"),
        shell("tie-b", "2026-04-11T09:00:00.000Z"),
        shell("missing", null),
      ],
      now: "2026-04-10T12:00:00.000Z",
      overrideThread: (thread) => ({ section: "snoozed", thread }),
    });

    expect(partition.snoozedThreads.map((thread) => thread.id)).toEqual([
      "invalid",
      "missing",
      "early",
      "tie-a",
      "tie-b",
      "late",
    ]);
  });
});

describe("threadTitleActions", () => {
  it("offers the matching pin action in the title menu only for eligible threads", () => {
    const now = "2026-06-02T00:00:00.000Z";
    const thread = { ...shell("active", null), pinnedAt: null, settledOverride: null };
    expect(threadTitleActions(thread, now)?.pin).toBe("pinThread");
    expect(threadTitleActions({ ...thread, pinnedAt: now }, now)?.pin).toBe("unpinThread");
    expect(threadTitleActions({ ...thread, archivedAt: now }, now)).toBeNull();
  });
});
