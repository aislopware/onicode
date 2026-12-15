import {
  NodeId,
  PlanId,
  ProviderThreadId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@onicode/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  findLatestTaskList,
  isTaskListLive,
  resolveTaskStepDisplayState,
  type TaskListPlan,
  type TaskListSource,
} from "./orchestrationV2TaskList.ts";

const threadId = ThreadId.make("thread");
const now = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");

const run = (ordinal: number, providerThread = "main"): TaskListSource["runs"][number] => ({
  id: RunId.make(`run-${ordinal}`),
  ordinal,
  providerThreadId: ProviderThreadId.make(`provider-thread-${providerThread}`),
  startedAt: now,
});

const plan = (
  id: string,
  runOrdinal: number,
  text: string,
  status: TaskListPlan["status"] = "active",
): TaskListPlan => ({
  id: PlanId.make(`plan-${id}`),
  threadId,
  runId: RunId.make(`run-${runOrdinal}`),
  nodeId: NodeId.make(`node-${id}`),
  kind: "todo_list",
  status,
  steps: text === "" ? [] : [{ id: `step-${id}`, text, status: "pending" }],
});

const item = (planId: string, ordinal: number): TaskListSource["turnItems"][number] => ({
  type: "todo_list",
  ordinal,
  planId: PlanId.make(`plan-${planId}`),
});

const scheduledPrompt = (runOrdinal: number): TaskListSource["turnItems"][number] => ({
  type: "user_message",
  runId: RunId.make(`run-${runOrdinal}`),
  ordinal: runOrdinal * 10,
  scheduledTaskId: ScheduledTaskId.make("scheduled-task"),
});

const providerThread = (
  name: string,
  firstRunOrdinal: number,
): TaskListSource["providerThreads"][number] => ({
  id: ProviderThreadId.make(`provider-thread-${name}`),
  firstRunOrdinal,
});

const latestText = (input: Partial<TaskListSource> & Pick<TaskListSource, "runs" | "plans">) =>
  findLatestTaskList({ turnItems: [], providerThreads: [], ...input })?.steps[0]?.text ?? null;

describe("findLatestTaskList", () => {
  it("finds the newest task list by run order, not snapshot order", () => {
    const runs = [run(1), run(2), run(3)];
    expect(
      latestText({
        runs,
        plans: [
          plan("2", 2, "Newest"),
          plan("1", 1, "Older"),
          plan("3", 3, "Replaced", "superseded"),
        ],
      }),
    ).toBe("Newest");
    expect(latestText({ runs, plans: [plan("1", 1, "Older"), plan("2", 2, "")] })).toBeNull();
    // Threads from before runs were bound to a provider thread.
    const unbound = runs.map((candidate) => ({ ...candidate, providerThreadId: null }));
    expect(
      latestText({ runs: unbound, plans: [plan("2", 2, "Newest"), plan("1", 1, "Older")] }),
    ).toBe("Newest");
  });

  it("orders the lists of one run by their turn items, as plan ids are random", () => {
    const runs = [run(1)];
    const plans = [plan("b", 1, "Newer"), plan("a", 1, "Older")];
    expect(latestText({ runs, plans, turnItems: [item("b", 4), item("a", 2)] })).toBe("Newer");
    // Without both items, the snapshot's order decides: a windowed one ends with the server's pick.
    expect(latestText({ runs, plans, turnItems: [item("a", 2)] })).toBe("Older");
  });

  it("keeps lists of an earlier or side conversation out of the current one", () => {
    const plans = [plan("1", 1, "Before clear")];
    expect(latestText({ runs: [run(1), run(2, "cleared")], plans })).toBeNull();
    // A fresh-session schedule runs on the side; the thread's own conversation stays current.
    const sideRun = [run(1), { ...run(2, "scheduled"), freshContext: true }];
    const turnItems = [scheduledPrompt(2)];
    expect(latestText({ runs: sideRun, plans, turnItems })).toBe("Before clear");
    const withSideList = [...plans, plan("2", 2, "Scheduled")];
    expect(latestText({ runs: sideRun, plans: withSideList, turnItems })).toBe("Before clear");
    expect(latestText({ runs: [...sideRun, run(3)], plans: withSideList, turnItems })).toBe(
      "Before clear",
    );
    // A later run of that session, such as a wake, is in its provider thread.
    expect(
      latestText({
        runs: [...sideRun, run(3, "scheduled")],
        plans: [...withSideList, plan("3", 3, "Scheduled wake")],
        turnItems,
        providerThreads: [providerThread("main", 1), providerThread("scheduled", 2)],
      }),
    ).toBe("Before clear");
    // A live wake into a session the window left out: only its provider thread tells.
    expect(
      latestText({
        runs: [run(1), run(3, "scheduled")],
        plans: [...plans, plan("3", 3, "Scheduled wake")],
        providerThreads: [
          providerThread("main", 1),
          { ...providerThread("scheduled", 2), scheduledSession: true },
        ],
      }),
    ).toBe("Before clear");
    // A queued run has not started a conversation yet.
    expect(latestText({ runs: [run(1), { ...run(2, "queued"), startedAt: null }], plans })).toBe(
      "Before clear",
    );
  });

  const stepStatuses = (runs: TaskListSource["runs"], reportedByRunId?: RunId) =>
    findLatestTaskList({
      runs,
      plans: [
        {
          id: PlanId.make("todo-plan"),
          threadId,
          runId: RunId.make("run-1"),
          nodeId: NodeId.make("todo-node"),
          kind: "todo_list",
          status: "active",
          ...(reportedByRunId === undefined ? {} : { reportedByRunId }),
          steps: [
            { id: "1", text: "Say hello", status: "completed" },
            { id: "2", text: "Count to three", status: "running" },
            { id: "3", text: "Name a color", status: "pending" },
          ],
        },
      ],
      turnItems: [],
      providerThreads: [],
    })?.steps.map((step) => step.status);

  it("keeps the running step while its run is active and resets it once the run has ended", () => {
    expect(stepStatuses([{ ...run(1), status: "running" }])).toEqual([
      "completed",
      "running",
      "pending",
    ]);
    expect(stepStatuses([{ ...run(1), status: "completed" }])).toEqual([
      "completed",
      "pending",
      "pending",
    ]);
    expect(stepStatuses([{ ...run(1), status: "interrupted" }])).toEqual([
      "completed",
      "pending",
      "pending",
    ]);
  });

  it("follows reportedByRunId when a later run updates an earlier list, with legacy fallback", () => {
    const runs = [
      { ...run(1), status: "completed" as const },
      { ...run(2), status: "running" as const },
    ];
    expect(stepStatuses(runs, RunId.make("run-2"))).toEqual(["completed", "running", "pending"]);
    expect(stepStatuses(runs, RunId.make("run-1"))).toEqual(["completed", "pending", "pending"]);
    // Lists from older servers omit reportedByRunId and stay live while any run is active.
    expect(stepStatuses(runs, undefined)).toEqual(["completed", "running", "pending"]);
  });

  it("reports task list liveness and resolves skipped/failed outcomes", () => {
    const p = plan("live", 1, "Run checks");
    expect(
      isTaskListLive(
        {
          runs: [{ ...run(1), status: "running" }],
          plans: [p],
          turnItems: [],
          providerThreads: [],
        },
        p,
      ),
    ).toBe(true);
    expect(
      isTaskListLive(
        {
          runs: [{ ...run(1), status: "completed" }],
          plans: [p],
          turnItems: [],
          providerThreads: [],
        },
        p,
      ),
    ).toBe(false);

    expect(resolveTaskStepDisplayState({ status: "pending" })).toBe("pending");
    expect(resolveTaskStepDisplayState({ status: "running" })).toBe("running");
    expect(resolveTaskStepDisplayState({ status: "completed" })).toBe("completed");
    expect(resolveTaskStepDisplayState({ status: "completed", outcome: "skipped" })).toBe(
      "skipped",
    );
    expect(resolveTaskStepDisplayState({ status: "completed", outcome: "failed" })).toBe("failed");
  });
});
