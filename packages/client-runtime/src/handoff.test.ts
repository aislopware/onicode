import {
  MessageId,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
  type ServerProvider,
} from "@onicode/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  isSameEndpointHandoff,
  resolveConversationProviderThread,
  resolveHandoffDisplayKind,
  resolveHandoffEndpoints,
  resolveModelSwitchChange,
  resolvePendingHandoff,
  type HandoffTimelineRun,
} from "./handoff.ts";

const from = ProviderInstanceId.make("codex_personal");
const to = ProviderInstanceId.make("claudeAgent");
const run = (
  id: string,
  ordinal: number,
  instanceId: ProviderInstanceId,
  model: string,
): HandoffTimelineRun => ({
  id: RunId.make(id),
  ordinal,
  providerInstanceId: instanceId,
  modelSelection: { instanceId, model },
});

const projection = {
  runs: [
    {
      ...run("source", 1, from, "source"),
      status: "completed",
      contextHandoffId: null,
      startedAt: "2026-10-11T00:00:00Z",
    },
  ],
  visibleTurnItems: [{ item: { type: "user_message" } }],
} as unknown as OrchestrationV2ThreadProjection;

describe("pending context handoff", () => {
  it("appears on selection, updates the destination, and disappears on returning", () => {
    expect(resolvePendingHandoff(projection, { instanceId: to, model: "first" }, [])).toEqual({
      from: [{ instanceId: from, model: "source" }],
      to: { instanceId: to, model: "first" },
    });
    expect(
      resolvePendingHandoff(projection, { instanceId: to, model: "second" }, [])?.to.model,
    ).toBe("second");
    expect(resolvePendingHandoff(projection, { instanceId: from, model: "source" }, [])).toBeNull();
    expect(resolvePendingHandoff(projection, { instanceId: from, model: "other" }, [])).toBeNull();
  });

  it("is none for a fresh session until its run starts", () => {
    const selection = { instanceId: to, model: "first" };
    // Armed by /clear, before the send.
    expect(resolvePendingHandoff(projection, selection, [], true)).toBeNull();
    const fresh = {
      ...run("fresh", 2, to, "first"),
      status: "starting",
      contextHandoffId: null,
      startedAt: null,
      freshContext: true,
    };
    const sent = {
      ...projection,
      runs: [...projection.runs, fresh],
    } as unknown as typeof projection;
    expect(resolvePendingHandoff(sent, selection, [])).toBeNull();
    // Cancelled before it started, it sent nothing, so the old conversation is still handed off.
    const cancelled = {
      ...projection,
      runs: [...projection.runs, { ...fresh, status: "cancelled" }],
    } as unknown as typeof projection;
    expect(resolvePendingHandoff(cancelled, selection, [])?.from).toEqual([
      { instanceId: from, model: "source" },
    ]);
    // A scheduled task's fresh run leaves the thread's conversation to hand off.
    const scheduled = {
      runs: sent.runs,
      visibleTurnItems: [
        ...projection.visibleTurnItems,
        { item: { type: "user_message", runId: fresh.id, scheduledTaskId: "task" } },
      ],
    } as unknown as typeof projection;
    expect(resolvePendingHandoff(scheduled, selection, [])?.from).toEqual([
      { instanceId: from, model: "source" },
    ]);
    // Once it starts, a switch away from it hands its conversation off as usual.
    const started = {
      ...projection,
      runs: [...projection.runs, { ...fresh, startedAt: "2026-10-11T00:01:00Z" }],
    } as unknown as typeof projection;
    expect(resolvePendingHandoff(started, { instanceId: from, model: "source" }, [])?.from).toEqual(
      [{ instanceId: to, model: "first" }],
    );
  });

  it("ignores isolated scheduled fresh runs and detects queued scheduled runs from messages", () => {
    const mainThread = ProviderThreadId.make("pt-main");
    const scheduledThread = ProviderThreadId.make("pt-scheduled");
    const queuedMessageId = MessageId.make("msg-queued");
    const scheduledProjection = {
      runs: [
        {
          ...run("main", 1, from, "source"),
          status: "completed",
          contextHandoffId: null,
          providerThreadId: mainThread,
          startedAt: "2026-10-11T00:00:00Z",
        },
        {
          ...run("cron-completed", 2, to, "cron-model"),
          status: "completed",
          contextHandoffId: null,
          providerThreadId: scheduledThread,
          startedAt: "2026-10-11T00:05:00Z",
          freshContext: true,
        },
        {
          ...run("cron-queued", 3, to, "cron-model"),
          status: "queued",
          contextHandoffId: null,
          providerThreadId: null,
          userMessageId: queuedMessageId,
          startedAt: null,
          freshContext: true,
        },
      ],
      messages: [{ id: queuedMessageId, scheduledTaskId: "task-1" }],
      providerThreads: [
        { id: mainThread, scheduledSession: undefined },
        { id: scheduledThread, scheduledSession: true },
      ],
      visibleTurnItems: [{ item: { type: "user_message" } }],
    } as unknown as OrchestrationV2ThreadProjection;
    // Next user send continues the main thread (`from`), so selecting `to` previews a handoff from `from`.
    expect(
      resolvePendingHandoff(scheduledProjection, { instanceId: to, model: "next" }, []),
    ).toEqual({
      from: [{ instanceId: from, model: "source" }],
      to: { instanceId: to, model: "next" },
    });
    expect(
      resolvePendingHandoff(scheduledProjection, { instanceId: from, model: "source" }, []),
    ).toBeNull();
  });
});

describe("handoff display, endpoints, and conversation thread", () => {
  it("classifies handoff kinds and detects same-endpoint recoveries", () => {
    expect(
      resolveHandoffDisplayKind({
        title: "Recovered context",
        strategy: "full_thread_summary",
        fromProviderInstanceIds: [to],
        toProviderInstanceId: to,
      }),
    ).toBe("recovery");
    expect(
      resolveHandoffDisplayKind({
        title: "Context handoff",
        strategy: "full_thread_summary",
        fromProviderInstanceIds: [to],
        toProviderInstanceId: to,
      }),
    ).toBe("recovery");
    expect(
      resolveHandoffDisplayKind({
        title: "Fork context",
        strategy: "full_thread_summary",
        fromProviderInstanceIds: [from],
        toProviderInstanceId: to,
      }),
    ).toBe("fork");
    expect(
      resolveHandoffDisplayKind({
        title: "Merge-back context",
        strategy: "fork_delta_summary",
        fromProviderInstanceIds: [from],
        toProviderInstanceId: to,
      }),
    ).toBe("merge_back");
    expect(
      resolveHandoffDisplayKind({
        title: "Imported context",
        strategy: "full_thread_summary",
        fromProviderInstanceIds: [from],
        toProviderInstanceId: to,
      }),
    ).toBe("import");
    expect(
      isSameEndpointHandoff({
        from: [{ instanceId: to, model: "opus" }],
        to: { instanceId: to, model: "opus" },
      }),
    ).toBe(true);
    expect(
      isSameEndpointHandoff({
        from: [{ instanceId: to, model: undefined }],
        to: { instanceId: to, model: "opus" },
      }),
    ).toBe(true);
    expect(
      isSameEndpointHandoff({
        from: [{ instanceId: to, model: "sonnet" }],
        to: { instanceId: to, model: "opus" },
      }),
    ).toBe(false);
  });

  it("excludes rolled-back runs and leaves inherited fork handoff models unset when runId is missing", () => {
    const runs: ReadonlyArray<HandoffTimelineRun> = [
      { ...run("r1", 1, from, "kept-model"), status: "completed" },
      { ...run("r2", 2, from, "rolled-back-model"), status: "rolled_back" },
      { ...run("r3", 3, to, "target-model"), status: "completed" },
    ];
    expect(
      resolveHandoffEndpoints(
        {
          runId: RunId.make("r3"),
          fromProviderInstanceIds: [from],
          toProviderInstanceId: to,
        },
        runs,
      ),
    ).toEqual({
      from: [{ instanceId: from, model: "kept-model" }],
      to: { instanceId: to, model: "target-model" },
    });
    expect(
      resolveHandoffEndpoints(
        {
          runId: RunId.make("parent-run-not-in-fork"),
          fromProviderInstanceIds: [from],
          toProviderInstanceId: to,
        },
        runs,
      ),
    ).toEqual({
      from: [{ instanceId: from, model: undefined }],
      to: { instanceId: to, model: undefined },
    });
  });

  it("skips isolated scheduled active provider threads when resolving the conversation thread", () => {
    const appThreadId = ThreadId.make("thread-1");
    const main = ProviderThreadId.make("pt-main");
    const cron = ProviderThreadId.make("pt-cron");
    expect(
      resolveConversationProviderThread({
        thread: { id: appThreadId, activeProviderThreadId: cron } as never,
        providerThreads: [
          {
            id: main,
            appThreadId,
            ownerNodeId: null,
            lastRunOrdinal: 4,
            scheduledSession: undefined,
          },
          {
            id: cron,
            appThreadId,
            ownerNodeId: null,
            lastRunOrdinal: 5,
            scheduledSession: true,
          },
        ],
      })?.id,
    ).toBe(main);
  });
});

describe("model switch change", () => {
  const selection = (model: string, options?: Record<string, string>) => ({
    instanceId: from,
    model,
    ...(options === undefined
      ? {}
      : { options: Object.entries(options).map(([id, value]) => ({ id, value })) }),
  });
  const providers = [
    {
      instanceId: from,
      models: ["gpt", "mini"].map((slug) => ({
        slug,
        capabilities: {
          optionDescriptors: [
            { id: "serviceTier", type: "select", options: [{ id: "fast", label: "Fast" }] },
            {
              id: "thought_level",
              type: "select",
              role: "reasoning",
              options: [
                { id: "medium", label: "Medium", isDefault: true },
                { id: "high", label: "High" },
              ],
            },
          ],
        },
      })),
    },
  ] as unknown as ServerProvider[];

  it("shows only what changed, reading an unset effort as the default", () => {
    expect(
      resolveModelSwitchChange(
        { from: selection("gpt"), to: selection("gpt", { thought_level: "high" }) },
        providers,
      ),
    ).toEqual({ modelChanged: false, effort: { from: "Medium", to: "High" } });
    expect(
      resolveModelSwitchChange({ from: selection("gpt"), to: selection("mini") }, providers),
    ).toEqual({ modelChanged: true, effort: null });
  });

  it("labels the default variant sentinel when the catalog lacks the model", () => {
    expect(
      resolveModelSwitchChange(
        {
          from: selection("retired", { variant: "onicode:default" }),
          to: selection("retired", { variant: "high" }),
        },
        providers,
      ),
    ).toEqual({ modelChanged: false, effort: { from: "Default", to: "high" } });
  });
});
