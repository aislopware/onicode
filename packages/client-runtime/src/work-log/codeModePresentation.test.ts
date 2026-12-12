import { describe, expect, it } from "vite-plus/test";
import {
  ExecId,
  NodeId,
  RunId,
  ThreadId,
  TurnItemId,
  type CodeModeLiveProgress,
  type CodeModeScriptSummary,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@onicode/contracts";
import * as DateTime from "effect/DateTime";

import {
  applyOrchestrationV2CodeModeProgress,
  applyOrchestrationV2ProjectionEvent,
  stripOrchestrationV2CodeModeProgress,
} from "../state/orchestrationV2Projection.ts";
import {
  resolveWorkEntryToolPresentation,
  summarizeToolGroup,
  type WorkLogPresentationEntry,
} from "./presentation.ts";

const NOW = DateTime.makeUnsafe("2026-12-12T00:00:00.000Z");

function makeRunCodeTurnItem(options?: {
  readonly id?: string;
  readonly status?: OrchestrationV2TurnItem["status"];
  readonly nativeId?: string | null;
  readonly input?: unknown;
  readonly codeModeSummary?: CodeModeScriptSummary;
  readonly codeModeProgress?: CodeModeLiveProgress;
}): Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }> {
  return {
    id: TurnItemId.make(options?.id ?? "item-run-code"),
    threadId: ThreadId.make("thread-1"),
    runId: RunId.make("run-1"),
    nodeId: NodeId.make("node-1"),
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef:
      options?.nativeId === undefined
        ? null
        : {
            driver: "claudeAgent" as never,
            nativeId: options.nativeId,
            strength: "strong",
          },
    parentItemId: null,
    ordinal: 1,
    status: options?.status ?? "running",
    title: null,
    startedAt: NOW,
    completedAt: options?.status === "completed" ? NOW : null,
    updatedAt: NOW,
    type: "dynamic_tool",
    toolName: "mcp__onicode__run_code",
    input: options?.input ?? { code: "return 1;" },
    ...(options?.codeModeSummary === undefined ? {} : { codeModeSummary: options.codeModeSummary }),
    ...(options?.codeModeProgress === undefined
      ? {}
      : { codeModeProgress: options.codeModeProgress }),
  };
}

function makeWorkEntry(
  item: Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }>,
  lifecycle: WorkLogPresentationEntry["toolLifecycleStatus"] = "inProgress",
): WorkLogPresentationEntry {
  return {
    id: item.id,
    createdAt: "2026-12-12T00:00:00.000Z",
    label: "run_code",
    tone: "tool",
    itemType: "dynamic_tool",
    toolLifecycleStatus: lifecycle,
    structuredPayload: item,
    toolData: { input: item.input, output: item.output },
  };
}

describe("codeModePresentation", () => {
  it("renders single oni.* op scripts with localized PR/MR labels and domain icon", () => {
    const item = makeRunCodeTurnItem({
      codeModeSummary: {
        actions: [
          {
            kind: "oni_op",
            op: "oni.pullRequests.read",
            tool: "pull_request_read",
            pullRequestNumber: 42,
          },
        ],
        totalActions: 1,
      },
    });
    expect(resolveWorkEntryToolPresentation(makeWorkEntry(item, "inProgress"))).toEqual({
      displayName: "Reading PR #42",
      icon: "pull-request",
    });
    expect(resolveWorkEntryToolPresentation(makeWorkEntry(item, "completed"))).toEqual({
      displayName: "Read PR #42",
      icon: "pull-request",
    });

    const gitlabMr = makeRunCodeTurnItem({
      codeModeSummary: {
        actions: [
          {
            kind: "oni_op",
            op: "oni.pullRequests.read",
            tool: "pull_request_read",
            pullRequestNumber: 77,
            changeRequestKind: "MR",
          },
        ],
        totalActions: 1,
      },
    });
    expect(
      resolveWorkEntryToolPresentation(makeWorkEntry(gitlabMr, "inProgress"))?.displayName,
    ).toBe("Reading MR #77");
  });

  it("layers live runtime gate progress over static AST while running and yields when idle", () => {
    const summary: CodeModeScriptSummary = {
      title: "Verify checkout flow",
      explicitTitle: true,
      actions: [
        { kind: "browser", op: "browser.page.goto", verb: "navigate", target: "localhost:3000" },
        { kind: "browser", op: "browser.locator.click", verb: "click", target: "Submit" },
      ],
      totalActions: 2,
    };
    const item = makeRunCodeTurnItem({
      codeModeSummary: summary,
      codeModeProgress: {
        execId: ExecId.make("exec-1"),
        runId: RunId.make("run-1"),
        seq: 2,
        action: { kind: "browser", op: "browser.locator.click", verb: "click", target: "Submit" },
        phase: "running",
      },
    });
    expect(resolveWorkEntryToolPresentation(makeWorkEntry(item, "inProgress"))).toEqual({
      displayName: "Verify checkout flow · Clicking “Submit”",
      icon: "browser",
    });

    // When gate goes idle between ops (e.g. during a long Bun.$ step), fall back cleanly to explicit title.
    const idleItem = makeRunCodeTurnItem({
      codeModeSummary: summary,
      codeModeProgress: {
        execId: ExecId.make("exec-1"),
        runId: RunId.make("run-1"),
        seq: 2,
        action: { kind: "browser", op: "browser.locator.click", verb: "click", target: "Submit" },
        phase: "idle",
      },
    });
    expect(resolveWorkEntryToolPresentation(makeWorkEntry(idleItem, "inProgress"))).toEqual({
      displayName: "Verify checkout flow",
      icon: "browser",
    });

    const done = resolveWorkEntryToolPresentation(makeWorkEntry(item, "completed"));
    expect(done).toEqual({
      displayName: "Verify checkout flow",
      icon: "browser",
    });
  });

  it("formats waiting live progress without doubling, MCP server icon keys, and accurate (+N) counts", () => {
    const mcpItem = makeRunCodeTurnItem({
      codeModeSummary: {
        actions: [
          {
            kind: "mcp",
            op: "mcp.JM360-MCP.sandbox_run",
            server: "JM360-MCP",
            target: "sandbox_run",
          },
        ],
        totalActions: 1,
      },
    });
    expect(resolveWorkEntryToolPresentation(makeWorkEntry(mcpItem, "inProgress"))).toEqual({
      displayName: "Calling JM360-MCP · sandbox_run",
      icon: "onicode",
      mcpServerKey: "mcp:jm360-mcp",
    });

    const waitingItem = makeRunCodeTurnItem({
      codeModeProgress: {
        execId: ExecId.make("exec-2"),
        runId: RunId.make("run-1"),
        seq: 1,
        action: { kind: "oni_op", op: "oni.ci.logs", tool: "ci_logs" },
        waiting: true,
        phase: "running",
      },
    });
    expect(
      resolveWorkEntryToolPresentation(makeWorkEntry(waitingItem, "inProgress"))?.displayName,
    ).toBe("Waiting · Reading CI logs");

    // Already-waiting ops must not get a doubled "Waiting · " prefix in any locale.
    const threadWaitItem = makeRunCodeTurnItem({
      codeModeProgress: {
        execId: ExecId.make("exec-3"),
        runId: RunId.make("run-1"),
        seq: 1,
        action: { kind: "oni_op", op: "oni.threads.wait", tool: "oni_thread_wait" },
        waiting: true,
        phase: "running",
      },
    });
    expect(
      resolveWorkEntryToolPresentation(makeWorkEntry(threadWaitItem, "inProgress"))?.displayName,
    ).toBe("Waiting for an Onicode thread");

    // Duplicate formatted displayNames (pin + archive both format identically) must not produce phantom (+1).
    const dedupedMulti = makeRunCodeTurnItem({
      codeModeSummary: {
        actions: [
          { kind: "oni_op", op: "oni.threads.organize.pin", tool: "oni_thread_organize" },
          { kind: "oni_op", op: "oni.threads.organize.archive", tool: "oni_thread_organize" },
          { kind: "oni_op", op: "oni.ci.logs", tool: "ci_logs" },
        ],
        totalActions: 3,
      },
    });
    expect(
      resolveWorkEntryToolPresentation(makeWorkEntry(dedupedMulti, "inProgress"))?.displayName,
    ).toBe("Organizing a thread · Reading CI logs");

    const multiItem = makeRunCodeTurnItem({
      codeModeSummary: {
        actions: [
          { kind: "shell", op: "Bun.$", verb: "run", target: "git" },
          { kind: "fetch", op: "fetch", verb: "fetch", target: "api.github.com" },
          { kind: "fs", op: "Bun.file", verb: "read", target: "package.json" },
        ],
        totalActions: 3,
      },
    });
    expect(
      resolveWorkEntryToolPresentation(makeWorkEntry(multiItem, "inProgress"))?.displayName,
    ).toBe("Running git · Fetching api.github.com (+1)");
  });

  it("falls back to Running a script when no title, AST action, or comment exists", () => {
    const plain = makeRunCodeTurnItem();
    expect(resolveWorkEntryToolPresentation(makeWorkEntry(plain, "inProgress"))?.displayName).toBe(
      "Running a script",
    );
  });

  it("summarizes single-op and explicitly titled run_code entries meaningfully in collapsed tool groups", () => {
    const prEntry = makeWorkEntry(
      makeRunCodeTurnItem({
        status: "completed",
        codeModeSummary: {
          actions: [
            {
              kind: "oni_op",
              op: "oni.pullRequests.read",
              tool: "pull_request_read",
              pullRequestNumber: 12,
            },
          ],
          totalActions: 1,
        },
      }),
      "completed",
    );
    expect(summarizeToolGroup([prEntry]).summary).toBe("Read 1 pull request");

    const titledSingleOp = makeWorkEntry(
      makeRunCodeTurnItem({
        status: "completed",
        codeModeSummary: {
          title: "Inspect PR #12 checks",
          explicitTitle: true,
          actions: [
            {
              kind: "oni_op",
              op: "oni.pullRequests.read",
              tool: "pull_request_read",
              pullRequestNumber: 12,
            },
          ],
          totalActions: 1,
        },
      }),
      "completed",
    );
    expect(summarizeToolGroup([titledSingleOp]).summary).toBe("Inspect PR #12 checks");

    const browserEntry = makeWorkEntry(
      makeRunCodeTurnItem({
        status: "completed",
        codeModeSummary: {
          actions: [
            {
              kind: "browser",
              op: "browser.page.goto",
              verb: "navigate",
              target: "localhost:3000",
            },
          ],
          totalActions: 1,
        },
      }),
      "completed",
    );
    expect(summarizeToolGroup([browserEntry]).summary).toBe("Opened localhost:3000");
  });

  it("supports waiting background items, parallel codeHash disambiguation, and persistence stripping", () => {
    const bgWaiting = makeRunCodeTurnItem({
      id: "exec-item:exec-bg-1",
      status: "waiting",
      nativeId: "exec:exec-bg-1",
    });
    const parallelA = makeRunCodeTurnItem({
      id: "item-a",
      status: "running",
      codeModeSummary: { codeHash: "aaaaaaaaaaaa", actions: [], totalActions: 0 },
    });
    const parallelB = makeRunCodeTurnItem({
      id: "item-b",
      status: "running",
      codeModeSummary: { codeHash: "bbbbbbbbbbbb", actions: [], totalActions: 0 },
    });
    const projection = {
      turnItems: [bgWaiting, parallelA, parallelB],
      visibleTurnItems: [bgWaiting, parallelA, parallelB].map((item, position) => ({
        position,
        visibility: "local" as const,
        sourceThreadId: item.threadId,
        sourceItemId: item.id,
        item,
      })),
    } as unknown as OrchestrationV2ThreadProjection;

    // Background item in "waiting" status matches and preserves live progress.
    const bgProgress: CodeModeLiveProgress = {
      execId: ExecId.make("exec-bg-1"),
      runId: RunId.make("run-1"),
      toolUseId: "exec:exec-bg-1",
      seq: 1,
      action: { kind: "oni_op", op: "oni.threads.wait", tool: "oni_thread_wait" },
      waiting: true,
      phase: "running",
    };
    const withBg = applyOrchestrationV2CodeModeProgress(projection, bgProgress)!;
    expect(
      withBg.turnItems[0]!.type === "dynamic_tool" &&
        withBg.turnItems[0]!.codeModeProgress?.waiting,
    ).toBe(true);

    // Parallel non-Claude script without toolUseId matches item-a by codeHash (not newest item-b).
    const parallelProgress: CodeModeLiveProgress = {
      execId: ExecId.make("exec-par-a"),
      runId: RunId.make("run-1"),
      codeHash: "aaaaaaaaaaaa",
      seq: 1,
      action: { kind: "oni_op", op: "oni.memory.read", tool: "oni_memory_read" },
      phase: "running",
    };
    const withParallel = applyOrchestrationV2CodeModeProgress(withBg, parallelProgress)!;
    expect(
      withParallel.turnItems[1]!.type === "dynamic_tool" &&
        withParallel.turnItems[1]!.codeModeProgress?.execId,
    ).toBe("exec-par-a");
    expect(
      withParallel.turnItems[2]!.type === "dynamic_tool" &&
        withParallel.turnItems[2]!.codeModeProgress,
    ).toBeUndefined();

    // Waiting turn-item.updated preserves ephemeral codeModeProgress.
    const preserved = applyOrchestrationV2ProjectionEvent(
      {
        ...withParallel,
        thread: { id: bgWaiting.threadId } as never,
        runs: [],
        nodes: [],
        messages: [],
        subagents: [],
        approvals: [],
        userInputRequests: [],
        checkpoints: [],
        checkpointScopes: [],
        plans: [],
        contextHandoffs: [],
        secretRequests: [],
        linkRequests: [],
        handoffRequests: [],
      } as unknown as OrchestrationV2ThreadProjection,
      {
        id: "evt-1" as never,
        threadId: bgWaiting.threadId,
        runId: RunId.make("run-1"),
        nodeId: NodeId.make("node-1"),
        providerInstanceId: "inst-1" as never,
        occurredAt: NOW,
        type: "turn-item.updated",
        payload: { ...bgWaiting, status: "waiting" },
      },
    )!;
    expect(
      preserved.turnItems[0]!.type === "dynamic_tool" &&
        preserved.turnItems[0]!.codeModeProgress?.waiting,
    ).toBe(true);

    // Persistence stripping removes ephemeral codeModeProgress from all items.
    const stripped = stripOrchestrationV2CodeModeProgress(withParallel);
    for (const item of stripped.turnItems) {
      expect(item.type === "dynamic_tool" && item.codeModeProgress).toBeUndefined();
    }
    expect(stripOrchestrationV2CodeModeProgress(stripped)).toBe(stripped);

    // Outcome-dependent ops like merge-pr must not delegate to native oniToolSummary
    // because run_code wraps native output in plain text.
    const mergePrItem = makeRunCodeTurnItem({
      codeModeSummary: {
        actions: [
          {
            kind: "oni_op",
            op: "oni.pullRequests.merge",
            tool: "pull_request_merge",
            pullRequestNumber: 42,
          },
        ],
        totalActions: 1,
      },
    });
    expect(
      summarizeToolGroup([
        makeWorkEntry(mergePrItem, "completed"),
        makeWorkEntry(mergePrItem, "completed"),
      ]).summary,
    ).toBe("Ran 2 scripts");
  });
});
