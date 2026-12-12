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
  it("renders single oni.* op scripts with their native localized label and icon", () => {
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
    const running = resolveWorkEntryToolPresentation(makeWorkEntry(item, "inProgress"));
    expect(running).toEqual({
      displayName: "Reading PR #42",
      icon: "pull-request",
    });

    const completed = resolveWorkEntryToolPresentation(makeWorkEntry(item, "completed"));
    expect(completed).toEqual({
      displayName: "Read PR #42",
      icon: "pull-request",
    });
  });

  it("layers live runtime gate progress over static AST while running", () => {
    const item = makeRunCodeTurnItem({
      codeModeSummary: {
        title: "Verify checkout flow",
        explicitTitle: true,
        actions: [
          { kind: "browser", op: "browser.goto", verb: "navigate", target: "localhost:3000" },
          { kind: "browser", op: "browser.click", verb: "click", target: "Submit" },
        ],
        totalActions: 2,
      },
      codeModeProgress: {
        execId: ExecId.make("exec-1"),
        runId: RunId.make("run-1"),
        seq: 2,
        action: { kind: "browser", op: "browser.click", verb: "click", target: "Submit" },
        phase: "running",
      },
    });

    const live = resolveWorkEntryToolPresentation(makeWorkEntry(item, "inProgress"));
    expect(live).toEqual({
      displayName: "Verify checkout flow · Clicking “Submit”",
      icon: "browser",
    });

    // Once completed, live progress no longer applies and explicit title + domain icon win.
    const done = resolveWorkEntryToolPresentation(makeWorkEntry(item, "completed"));
    expect(done).toEqual({
      displayName: "Verify checkout flow",
      icon: "browser",
    });
  });

  it("formats waiting live progress, MCP server icon keys, shell, fetch, and multi-op summaries", () => {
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

  it("summarizes single-op and titled run_code entries meaningfully in collapsed tool groups", () => {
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

    const browserEntry = makeWorkEntry(
      makeRunCodeTurnItem({
        status: "completed",
        codeModeSummary: {
          actions: [
            { kind: "browser", op: "browser.goto", verb: "navigate", target: "localhost:3000" },
          ],
          totalActions: 1,
        },
      }),
      "completed",
    );
    expect(summarizeToolGroup([browserEntry]).summary).toBe("Opened localhost:3000");
  });

  it("applies, preserves, and clears live codeModeProgress on thread projections", () => {
    const runningItem = makeRunCodeTurnItem({ nativeId: "toolu_abc", status: "running" });
    const projection = {
      turnItems: [runningItem],
      visibleTurnItems: [
        {
          position: 0,
          visibility: "local",
          sourceThreadId: runningItem.threadId,
          sourceItemId: runningItem.id,
          item: runningItem,
        },
      ],
    } as unknown as OrchestrationV2ThreadProjection;

    const progress: CodeModeLiveProgress = {
      execId: ExecId.make("exec-9"),
      runId: RunId.make("run-1"),
      toolUseId: "toolu_abc",
      seq: 1,
      action: { kind: "oni_op", op: "oni.memory.read", tool: "oni_memory_read" },
      phase: "running",
    };

    const withProgress = applyOrchestrationV2CodeModeProgress(projection, progress)!;
    const updatedItem = withProgress.turnItems[0]!;
    expect(updatedItem.type === "dynamic_tool" && updatedItem.codeModeProgress?.seq).toBe(1);
    expect(
      withProgress.visibleTurnItems[0]!.item.type === "dynamic_tool" &&
        withProgress.visibleTurnItems[0]!.item.codeModeProgress?.seq,
    ).toBe(1);

    // Running turn-item.updated preserves ephemeral codeModeProgress; completed clears it.
    const preserved = applyOrchestrationV2ProjectionEvent(
      {
        ...withProgress,
        thread: { id: runningItem.threadId } as never,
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
        threadId: runningItem.threadId,
        runId: RunId.make("run-1"),
        nodeId: NodeId.make("node-1"),
        providerInstanceId: "inst-1" as never,
        occurredAt: NOW,
        type: "turn-item.updated",
        payload: { ...runningItem, status: "running" },
      },
    )!;
    expect(
      preserved.turnItems[0]!.type === "dynamic_tool" &&
        preserved.turnItems[0]!.codeModeProgress?.seq,
    ).toBe(1);

    const cleared = applyOrchestrationV2CodeModeProgress(withProgress, {
      ...progress,
      phase: "cleared",
    })!;
    expect(
      cleared.turnItems[0]!.type === "dynamic_tool" && cleared.turnItems[0]!.codeModeProgress,
    ).toBeUndefined();
  });
});
