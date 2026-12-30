import { describe, expect, it } from "@effect/vitest";

import {
  type EnvironmentId,
  type ThreadId,
  RuntimeRequestId,
} from "@onicode/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@onicode/contracts/orchestrationV2";
import type { Project } from "@onicode/contracts/project";
import { ProviderInstanceId } from "@onicode/contracts/providerInstance";
import * as DateTime from "effect/DateTime";

import {
  childThreadRequest,
  childThreadRequestDetail,
  formatUsageLimitFailureDetail,
  formatUsageLimitFailureHeadline,
  projectThreadAwarenessV2,
} from "./agentAwareness.ts";

const NOW = "2026-05-22T12:00:00.000Z";

const project = {
  title: "onicode",
} satisfies Pick<Project, "title">;

describe("projectThreadAwarenessV2", () => {
  const updatedAt = DateTime.makeUnsafe(NOW);
  const v2Thread = (
    overrides: Partial<
      Pick<
        OrchestrationV2ThreadShell,
        | "activityRunStatus"
        | "latestRunBackgroundWake"
        | "latestRunStopRequested"
        | "status"
        | "pendingBackgroundTasks"
        | "pendingRuntimeRequest"
        | "lineage"
        | "settledOverride"
        | "lastVisitedAt"
        | "latestRunCompletedAt"
        | "runRecovery"
      >
    > = {},
  ) => ({
    id: "thread-2" as ThreadId,
    lineage: {
      rootThreadId: "thread-2" as ThreadId,
      parentThreadId: null,
      relationshipToParent: null,
    },
    title: "Integrate orchestration",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    status: "running" as const,
    pendingRuntimeRequest: null,
    settledOverride: null,
    updatedAt,
    ...overrides,
  });

  it("keeps a failed run at work while the server is about to continue it", () => {
    const until = "2026-12-16T10:10:00.000Z";
    const phaseAt = (now: string, runRecovery?: OrchestrationV2ThreadShell["runRecovery"]) =>
      projectThreadAwarenessV2({
        environmentId: "env-1" as EnvironmentId,
        project,
        nowMs: Date.parse(now),
        thread: v2Thread({
          status: "failed",
          ...(runRecovery === undefined ? {} : { runRecovery }),
        }),
      })?.phase;
    expect(phaseAt("2026-12-16T10:00:00.000Z", { state: "pending", until })).toBe("running");
    expect(phaseAt("2026-12-16T10:10:00.000Z", { state: "pending", until })).toBe("failed");
    expect(phaseAt("2026-12-16T10:00:00.000Z", { state: "waiting", until })).toBe("failed");
    expect(phaseAt("2026-12-16T10:00:00.000Z")).toBe("failed");
  });

  it.each([
    ["holds a wake run", true, [{ taskId: "watch", kind: "monitor" as const }], "running"],
    [
      "completes a run the user started",
      false,
      [{ taskId: "watch", kind: "monitor" as const }],
      "completed",
    ],
  ] as const)("%s while a monitor wakes the thread", (_, latestRunBackgroundWake, tasks, phase) => {
    expect(
      projectThreadAwarenessV2({
        environmentId: "env-1" as EnvironmentId,
        project,
        thread: v2Thread({
          status: "completed",
          latestRunBackgroundWake,
          pendingBackgroundTasks: [...tasks],
        }),
      })?.phase,
    ).toBe(phase);
  });

  it.each([
    ["running", "subagent"],
    ["running", "side chat"],
  ] as const)("does not publish %s %s activity", (status, kind) => {
    expect(
      projectThreadAwarenessV2({
        environmentId: "env-1" as EnvironmentId,
        project,
        thread: v2Thread({
          status,
          lineage: {
            rootThreadId: "parent" as ThreadId,
            parentThreadId: "parent" as ThreadId,
            ...(kind === "subagent"
              ? { relationshipToParent: "subagent" }
              : { relationshipToParent: "fork", sideChat: true }),
          },
        }),
      }),
    ).toBeNull();
  });

  it("lets a side chat or completed subagent wait on the user reach its parent", () => {
    expect(
      childThreadRequest({
        creationSource: "web",
        ...v2Thread({
          status: "completed",
          activityRunStatus: null,
          lineage: {
            rootThreadId: "parent" as ThreadId,
            parentThreadId: "parent" as ThreadId,
            relationshipToParent: "fork",
            sideChat: true,
          },
          pendingBackgroundTasks: [
            { taskId: "login", kind: "command", awaited: true, needsUserAction: true },
          ],
        }),
      }),
    ).toBe("user_input");
    expect(
      childThreadRequest({
        creationSource: "server",
        ...v2Thread({
          status: "completed",
          activityRunStatus: null,
          lineage: {
            rootThreadId: "parent" as ThreadId,
            parentThreadId: "parent" as ThreadId,
            relationshipToParent: "subagent",
          },
          pendingBackgroundTasks: [
            { taskId: "login", kind: "command", awaited: true, needsUserAction: true },
          ],
        }),
      }),
    ).toBe("user_input");
  });

  it("keeps what outlives a subagent's run waiting on the user after that run ends", () => {
    const finishedChild = (userOnly: boolean, runningSubagentCount?: number) =>
      childThreadRequestDetail({
        creationSource: "mcp",
        ...v2Thread({
          status: "completed",
          activityRunStatus: null,
          lineage: {
            rootThreadId: "parent" as ThreadId,
            parentThreadId: "parent" as ThreadId,
            relationshipToParent: "subagent",
          },
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("request-link-card"),
            kind: runningSubagentCount === undefined ? "user_input" : "command",
            createdAt: updatedAt,
            userOnly,
          },
        }),
        ...(runningSubagentCount === undefined ? {} : { runningSubagentCount }),
      });
    expect(finishedChild(true)).toEqual({ id: "request-link-card", request: "user_input" });
    // An ordinary question from a finished subagent still does not reach the user.
    expect(finishedChild(false)).toBeNull();
    // Its background agent can still wait for an approval.
    expect(finishedChild(false, 1)).toEqual({ id: "request-link-card", request: "approval" });
    expect(finishedChild(false, 0)).toBeNull();
  });

  it("still reports outcomes for threads stored with a null delegatedFrom", () => {
    expect(
      projectThreadAwarenessV2({
        environmentId: "env-1" as EnvironmentId,
        project,
        // MCP-launched threads store `delegatedFrom: null` at runtime.
        thread: { ...v2Thread({ status: "completed" }), delegatedFrom: null as never },
      })?.phase,
    ).toBe("completed");
  });

  it.each([
    ["completed", "completed", false, []],
    ["monitor-held", "completed", true, [{ taskId: "watch", kind: "monitor" as const }]],
    ["subagent-held", "completed", false, [{ taskId: "sub-1", kind: "subagent" as const }]],
    [
      "PR-watch-held",
      "completed",
      false,
      [
        {
          taskId: "pull-request-watch:github.com/org/repo#1",
          kind: "monitor" as const,
          awaited: true,
        },
      ],
    ],
    [
      "awaited-command-held",
      "completed",
      false,
      [{ taskId: "cmd-1", kind: "command" as const, awaited: true }],
    ],
    [
      "background-task-held",
      "completed",
      false,
      [{ taskId: "bg-1", kind: "background_task" as const }],
    ],
  ] as const)(
    "removes settled %s work",
    (_, status, latestRunBackgroundWake, pendingBackgroundTasks) => {
      expect(
        projectThreadAwarenessV2({
          environmentId: "env-1" as EnvironmentId,
          project,
          thread: v2Thread({
            status,
            settledOverride: "settled",
            latestRunBackgroundWake,
            pendingBackgroundTasks: [...pendingBackgroundTasks],
          }),
        }),
      ).toBeNull();
    },
  );

  it("keeps a settled completed thread when background work needs user action", () => {
    expect(
      projectThreadAwarenessV2({
        environmentId: "env-1" as EnvironmentId,
        project,
        thread: v2Thread({
          status: "completed",
          settledOverride: "settled",
          pendingBackgroundTasks: [
            { taskId: "login", kind: "command", awaited: true, needsUserAction: true },
          ],
        }),
      }),
    ).toMatchObject({ phase: "waiting_for_input" });
  });

  it("never reports a settled thread without an active run or user wait as working or terminal", () => {
    const statuses = [
      "idle",
      "queued",
      "completed",
      "failed",
      "interrupted",
      "cancelled",
      "rolled_back",
    ] as const;
    const taskSets = [
      [],
      [{ taskId: "sub", kind: "subagent" as const }],
      [{ taskId: "cmd", kind: "command" as const, awaited: true as const }],
      [{ taskId: "mon", kind: "monitor" as const }],
      [{ taskId: "pr", kind: "monitor" as const, awaited: true as const }],
      [{ taskId: "bg", kind: "background_task" as const }],
    ];
    for (const status of statuses) {
      for (const pendingBackgroundTasks of taskSets) {
        for (const latestRunBackgroundWake of [false, true]) {
          expect(
            projectThreadAwarenessV2({
              environmentId: "env-1" as EnvironmentId,
              project,
              thread: v2Thread({
                status,
                activityRunStatus: null,
                settledOverride: "settled",
                latestRunBackgroundWake,
                pendingBackgroundTasks,
              }),
            }),
          ).toBeNull();
        }
      }
    }
  });

  it.each(["completed", "failed"] as const)("marks %s work someone has opened since", (status) => {
    const seenWhenVisited = (lastVisitedAt: DateTime.Utc | null) =>
      projectThreadAwarenessV2({
        environmentId: "env-1" as EnvironmentId,
        project,
        thread: v2Thread({ status, latestRunCompletedAt: updatedAt, lastVisitedAt }),
      })?.seen;
    expect(seenWhenVisited(null)).toBeUndefined();
    expect(seenWhenVisited(DateTime.subtract(updatedAt, { milliseconds: 1 }))).toBeUndefined();
    expect(seenWhenVisited(updatedAt)).toBe(true);
  });

  it.each(["starting", "running", "waiting"] as const)(
    "keeps settled %s work visible",
    (status) => {
      expect(
        projectThreadAwarenessV2({
          environmentId: "env-1" as EnvironmentId,
          project,
          thread: v2Thread({ status, settledOverride: "settled" }),
        }),
      ).toMatchObject({ phase: status === "starting" ? "starting" : "running" });
    },
  );

  it.each(["user_input", "command"] as const)(
    "keeps a settled terminal thread with a pending %s request",
    (kind) => {
      expect(
        projectThreadAwarenessV2({
          environmentId: "env-1" as EnvironmentId,
          project,
          thread: v2Thread({
            status: "completed",
            settledOverride: "settled",
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("request-settled"),
              kind,
              createdAt: updatedAt,
            },
          }),
        }),
      ).toMatchObject({
        phase: kind === "user_input" ? "waiting_for_input" : "waiting_for_approval",
      });
    },
  );

  it.each([
    ["only a dev server", "completed", [{ taskId: "dev", kind: "command" }]],
    [
      "a command the agent waits on",
      "running",
      [{ taskId: "tests", kind: "command", awaited: true }],
    ],
    [
      "a sign-in only the user can approve",
      "waiting_for_input",
      [{ taskId: "login", kind: "command", awaited: true, needsUserAction: true }],
    ],
    [
      "a dev server and a subagent",
      "running",
      [
        { taskId: "dev", kind: "command" },
        { taskId: "review", kind: "subagent" },
      ],
    ],
  ] as const)("reports a completed run waiting on %s as %s", (_case, phase, tasks) => {
    expect(
      projectThreadAwarenessV2({
        environmentId: "env-1" as EnvironmentId,
        project,
        thread: v2Thread({ status: "completed", pendingBackgroundTasks: tasks }),
      }),
    ).toMatchObject({ phase });
  });

  it("reports an async question as input while the run keeps working", () => {
    const input = {
      environmentId: "env-1" as EnvironmentId,
      project,
      thread: v2Thread({
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("request-async"),
          kind: "user_input",
          createdAt: updatedAt,
          blocking: false,
        },
      }),
    };
    expect(projectThreadAwarenessV2(input)).toMatchObject({
      phase: "waiting_for_input",
      headline: "Waiting for input",
    });
  });

  it("shows what a thread under it asks of the person, an approval first", () => {
    const phase = (
      childRequest: "approval" | "user_input",
      pendingRuntimeRequest: OrchestrationV2ThreadShell["pendingRuntimeRequest"] = null,
    ) =>
      projectThreadAwarenessV2({
        environmentId: "env-1" as EnvironmentId,
        project,
        thread: v2Thread({ pendingRuntimeRequest }),
        childRequest,
      })?.phase;
    const own = (kind: "user_input" | "command") => ({
      id: RuntimeRequestId.make("request-own"),
      kind,
      createdAt: updatedAt,
    });

    expect(phase("user_input")).toBe("waiting_for_input");
    expect(phase("approval")).toBe("waiting_for_approval");
    expect(phase("approval", own("user_input"))).toBe("waiting_for_approval");
    expect(phase("user_input", own("command"))).toBe("waiting_for_approval");
  });

  it("does not present authentication refreshes as user approvals", () => {
    expect(
      projectThreadAwarenessV2({
        environmentId: "env-1" as EnvironmentId,
        project,
        thread: v2Thread({
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("request-auth-refresh"),
            kind: "auth_refresh",
            createdAt: updatedAt,
          },
        }),
      }),
    ).toMatchObject({ phase: "running", headline: "Agent is working" });
  });

  it.each(["completed", "failed"] as const)(
    "preserves thread.updatedAt and propagates latestRunId for %s threads",
    (status) => {
      const completedAt = DateTime.subtract(updatedAt, { minutes: 5 });
      const projected = projectThreadAwarenessV2({
        environmentId: "env-1" as EnvironmentId,
        project,
        thread: {
          ...v2Thread({ status, latestRunCompletedAt: completedAt }),
          latestRunId: "run-42" as never,
        },
      });
      // Held background work releases completion at thread.updatedAt, after latestRunCompletedAt.
      expect(projected?.updatedAt).toBe(DateTime.formatIso(updatedAt));
      expect(projected?.latestRunId).toBe("run-42");
    },
  );
});

describe("childThreadRequest", () => {
  const createdAt = DateTime.makeUnsafe(NOW);
  const parent = "thread-1" as ThreadId;
  const request = (kind: "user_input" | "command" | "auth_refresh", userOnly?: true) => ({
    id: RuntimeRequestId.make("request-1"),
    kind,
    createdAt,
    ...(userOnly ? { userOnly } : {}),
  });
  const child = (
    overrides: Partial<Parameters<typeof childThreadRequest>[0]> & {
      readonly sideChat?: true;
    } = {},
  ) => {
    const { sideChat, ...rest } = overrides;
    return childThreadRequest({
      lineage: {
        rootThreadId: parent,
        parentThreadId: parent,
        relationshipToParent: sideChat ? null : "subagent",
        ...(sideChat ? { sideChat } : {}),
      },
      creationSource: "server",
      status: "running",
      activityRunStatus: "running",
      pendingRuntimeRequest: request("command"),
      ...rest,
    });
  };

  it("is a live subagent's approval or the card only a person can answer", () => {
    expect(child()).toBe("approval");
    expect(child({ pendingRuntimeRequest: request("user_input", true) })).toBe("user_input");
    // The agent above answers its subagent's questions itself.
    expect(child({ pendingRuntimeRequest: request("user_input") })).toBeNull();
    expect(child({ pendingRuntimeRequest: request("auth_refresh") })).toBeNull();
    expect(child({ pendingRuntimeRequest: null })).toBeNull();
    // Once its run ends, nothing waits on the answer.
    expect(child({ status: "completed", activityRunStatus: null })).toBeNull();
    // A provider's own subagent asks on its parent.
    expect(child({ creationSource: "provider" })).toBeNull();
  });

  it("is anything a side chat asks, and nothing a listed thread does", () => {
    expect(child({ sideChat: true, pendingRuntimeRequest: request("user_input") })).toBe(
      "user_input",
    );
    expect(child({ sideChat: true })).toBe("approval");
    expect(
      child({
        lineage: { rootThreadId: parent, parentThreadId: null, relationshipToParent: null },
      }),
    ).toBeNull();
  });
});

describe("formatUsageLimitFailureHeadline and formatUsageLimitFailureDetail", () => {
  const baseMs = Date.parse("2026-12-16T10:00:00.000Z");

  it("keeps headline static for Live Activity and formats account-free reset details separately", () => {
    expect(formatUsageLimitFailureHeadline()).toBe("Usage limit reached");
    expect(formatUsageLimitFailureDetail(null, baseMs)).toBe(
      "Open Onicode to switch accounts or retry.",
    );
    expect(formatUsageLimitFailureDetail("2026-12-16T09:59:00.000Z", baseMs)).toBe(
      "Open Onicode to switch accounts or retry.",
    );
    expect(formatUsageLimitFailureDetail("2026-12-16T10:00:45.000Z", baseMs)).toBe(
      "Resets in 45s.",
    );
    expect(formatUsageLimitFailureDetail("2026-12-16T10:42:00.000Z", baseMs)).toBe(
      "Resets in 42m.",
    );
    expect(formatUsageLimitFailureDetail("2026-12-16T13:15:00.000Z", baseMs)).toBe(
      "Resets in 3h 15m.",
    );
    expect(formatUsageLimitFailureDetail("2026-12-18T12:00:00.000Z", baseMs)).toBe(
      "Resets in 2d 2h.",
    );
  });

  it("says when a run held by a limit resumes", () => {
    expect(formatUsageLimitFailureHeadline("2026-12-21T13:00:00.000Z", baseMs)).toBe(
      "Usage limit reached, resumes in 5d 3h",
    );
    expect(formatUsageLimitFailureHeadline("2026-12-16T09:00:00.000Z", baseMs)).toBe(
      "Usage limit reached",
    );
  });

  it("applies distinct sanitized failureHeadline and failureDetail on failed threads without leaking account names", () => {
    const state = projectThreadAwarenessV2({
      environmentId: "env-1" as EnvironmentId,
      project,
      failureHeadline: formatUsageLimitFailureHeadline(),
      failureDetail: formatUsageLimitFailureDetail("2026-12-16T10:42:00.000Z", baseMs),
      thread: {
        id: "thread-limit" as ThreadId,
        title: "Investigate pools",
        lineage: {
          rootThreadId: "thread-limit" as ThreadId,
          parentThreadId: null,
          relationshipToParent: null,
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("antigravity-3"),
          model: "gemini-4-neon",
        },
        status: "failed",
        activityRunStatus: null,
        lastVisitedAt: null,
        latestRunCompletedAt: DateTime.makeUnsafe(NOW),
        latestRunStopRequested: false,
        latestRunBackgroundWake: false,
        latestRunQuiet: false,
        pendingRuntimeRequest: null,
        pendingBackgroundTasks: [],
        settledOverride: null,
        updatedAt: DateTime.makeUnsafe(NOW),
      },
    });
    expect(state?.phase).toBe("failed");
    expect(state?.headline).toBe("Usage limit reached");
    expect(state?.detail).toBe("Resets in 42m.");
    expect(state?.detail).not.toBe(state?.headline);
    expect(state?.headline).not.toContain("antigravity");
    expect(state?.detail).not.toContain("antigravity");
  });
});
