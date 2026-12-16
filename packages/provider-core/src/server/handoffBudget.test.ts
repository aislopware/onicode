import {
  MessageId,
  NodeId,
  PlanId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
  type OrchestrationV2TurnItem,
} from "@onicode/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  buildFailoverContinuationPrompt,
  DEFAULT_HANDOFF_TOKEN_CAP,
  handoffByteCap,
  historicalMessage,
  scaledHandoffByteCap,
  selectHistory,
} from "./handoffBudget.ts";

const THREAD_ID = ThreadId.make("thread:handoff-budget");
const RUN_ID = RunId.make("run:1");
const PROVIDER_THREAD_ID = ProviderThreadId.make("provider-thread:1");
const NOW = DateTime.makeUnsafe("2026-12-15T10:00:00.000Z");

function baseItem(
  id: string,
  ordinal: number,
  status: OrchestrationV2TurnItem["status"] = "completed",
) {
  return {
    id: TurnItemId.make(`turn-item:${id}`),
    threadId: THREAD_ID,
    runId: RUN_ID,
    nodeId: null,
    providerThreadId: PROVIDER_THREAD_ID,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status,
    title: null,
    startedAt: NOW,
    completedAt: status === "completed" ? NOW : null,
    updatedAt: NOW,
  };
}

describe("handoffBudget v2.2 upgrades (U0-U4 + side-effect ledger)", () => {
  it("scales handoff byte cap with target model window up to 64k tokens (256KB)", () => {
    expect(scaledHandoffByteCap(DEFAULT_HANDOFF_TOKEN_CAP)).toBe(
      handoffByteCap(DEFAULT_HANDOFF_TOKEN_CAP),
    );
    expect(scaledHandoffByteCap(DEFAULT_HANDOFF_TOKEN_CAP, 200_000)).toBe(50_000 * 4);
    expect(scaledHandoffByteCap(DEFAULT_HANDOFF_TOKEN_CAP, 1_000_000)).toBe(64_000 * 4);
    expect(scaledHandoffByteCap(16_000, 40_000)).toBe(16_000 * 4);
  });

  it("renders compaction, todo_list, dynamic_tool, subagent, and file_change with non-terminal safety warnings", () => {
    const compaction: OrchestrationV2TurnItem = {
      ...baseItem("compact", 1),
      type: "compaction",
      driver: ProviderDriverKind.make("antigravity"),
      summary: "We migrated auth and left tests in progress.",
    };
    const todo: OrchestrationV2TurnItem = {
      ...baseItem("todo", 2),
      type: "todo_list",
      planId: PlanId.make("plan:1"),
      explanation: "Remaining work",
      steps: [
        { id: "s1", text: "Fix router", status: "completed" },
        { id: "s2", text: "Run check:changed", status: "running" },
      ],
    };
    const runningTool: OrchestrationV2TurnItem = {
      ...baseItem("tool-pr", 3, "running"),
      type: "dynamic_tool",
      toolName: TrimmedNonEmptyString.make("oni.pullRequests.create"),
      input: { title: "Provider Pools v2.2", head: "feat/provider-pools-v2-engine" },
    };
    const runningSubagent: OrchestrationV2TurnItem = {
      ...baseItem("subagent-1", 4, "running"),
      type: "subagent",
      subagentId: NodeId.make("node:sub-1"),
      origin: "app_owned",
      driver: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAu"),
      childThreadId: ThreadId.make("thread:child-1"),
      prompt: "Audit ProviderPoolRouter for race conditions",
      result: null,
    };
    const interruptedEdit: OrchestrationV2TurnItem = {
      ...baseItem("edit-1", 5, "running"),
      type: "file_change",
      fileName: TrimmedNonEmptyString.make("ProviderPoolRouter.ts"),
      additions: 42,
      deletions: 7,
      changes: [
        {
          operation: TrimmedNonEmptyString.make("modify"),
          path: TrimmedNonEmptyString.make("apps/server/src/provider/ProviderPoolRouter.ts"),
        },
      ],
    };

    expect(historicalMessage(compaction)?.text).toContain("Compacted conversation summary:");
    expect(historicalMessage(compaction)?.text).toContain("migrated auth");
    expect(historicalMessage(todo)?.text).toContain("- [running] Run check:changed");
    expect(historicalMessage(runningTool)?.text).toContain(
      "outcome unknown; verify before repeating",
    );
    expect(historicalMessage(runningTool)?.text).toContain("oni.pullRequests.create");
    expect(historicalMessage(runningSubagent)?.text).toContain("childThread=thread:child-1");
    expect(historicalMessage(runningSubagent)?.text).toContain(
      "outcome unknown; verify before repeating",
    );
    expect(historicalMessage(interruptedEdit)?.text).toContain(
      "outcome unknown; verify git diff before repeating",
    );
    expect(historicalMessage(interruptedEdit)?.text).toContain("(+42/-7)");
  });

  it("property gate: preserves latest compaction, todo_list, and critical side-effect ledger under tight byte budgets", () => {
    const items: Array<OrchestrationV2TurnItem> = [
      {
        ...baseItem("compaction-latest", 1),
        type: "compaction",
        driver: ProviderDriverKind.make("antigravity"),
        summary: "COMPACTION_ANCHOR_CONTEXT",
      },
      {
        ...baseItem("todo-latest", 2),
        type: "todo_list",
        planId: PlanId.make("plan:latest"),
        steps: [{ id: "1", text: "MERGE_PR_1", status: "pending" }],
      },
      {
        ...baseItem("side-effect-pr", 3),
        type: "dynamic_tool",
        toolName: TrimmedNonEmptyString.make("oni.pullRequests.create"),
        input: { number: 999 },
      },
      {
        ...baseItem("side-effect-subagent", 4),
        type: "subagent",
        subagentId: NodeId.make("node:sub-audit"),
        origin: "app_owned",
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: ProviderInstanceId.make("claudeAu"),
        childThreadId: ThreadId.make("thread:audit-99"),
        prompt: "Review PR 999",
        result: "Approved",
      },
    ];
    // Flood with large noisy assistant/command messages after the side effects.
    for (let i = 0; i < 12; i += 1) {
      items.push({
        ...baseItem(`noise-${i}`, 10 + i),
        type: "assistant_message",
        messageId: MessageId.make(`msg:noise-${i}`),
        text: `NOISE_${i} ` + "a".repeat(1_200),
        streaming: false,
      });
    }
    const messages = items
      .map((item) => historicalMessage(item))
      .filter((msg): msg is NonNullable<typeof msg> => msg !== null);

    // Budget is far smaller than the noisy messages (~15KB), forcing omission.
    const selected = selectHistory({
      messages,
      coverage: "partial conversation",
      budget: 4_000,
    });
    const keptIds = new Set(selected.messages.map((m) => m.itemId));
    expect(keptIds.has(TurnItemId.make("turn-item:compaction-latest"))).toBe(true);
    expect(keptIds.has(TurnItemId.make("turn-item:todo-latest"))).toBe(true);
    expect(keptIds.has(TurnItemId.make("turn-item:side-effect-pr"))).toBe(true);
    expect(keptIds.has(TurnItemId.make("turn-item:side-effect-subagent"))).toBe(true);
    expect(selected.omittedItemIds.length).toBeGreaterThan(0);
    // Preserved items remain in chronological order.
    const ordinals = selected.messages.map((m) =>
      messages.findIndex((orig) => orig.itemId === m.itemId),
    );
    expect(ordinals).toEqual([...ordinals].sort((a, b) => a - b));
  });

  it("builds a deterministic working-state failover continuation packet without extra LLM calls", () => {
    const todo: Extract<OrchestrationV2TurnItem, { readonly type: "todo_list" }> = {
      ...baseItem("todo-failover", 5),
      type: "todo_list",
      planId: PlanId.make("plan:failover"),
      steps: [
        { id: "1", text: "Edit router", status: "completed" },
        { id: "2", text: "Run tests", status: "running" },
      ],
    };
    const prompt = buildFailoverContinuationPrompt({
      failedInstanceId: "antigravity-3",
      reason: "usage limit reached",
      worktreePath: "/tmp/wt/feat-pools",
      latestTodoList: todo,
      failedRunItems: [
        {
          ...baseItem("user-1", 1),
          type: "user_message",
          messageId: MessageId.make("msg:user-1"),
          createdBy: "user",
          creationSource: "web",
          inputIntent: "turn_start",
          text: "Ship Provider Pools v2.2 end to end",
          attachments: [],
        },
        {
          ...baseItem("edit-1", 2),
          type: "file_change",
          fileName: TrimmedNonEmptyString.make("ProviderPoolRouter.ts"),
        },
        {
          ...baseItem("tool-1", 3, "running"),
          type: "dynamic_tool",
          toolName: TrimmedNonEmptyString.make("oni.pullRequests.create"),
          input: { title: "PR 1" },
        },
        {
          ...baseItem("assistant-1", 4, "running"),
          type: "assistant_message",
          messageId: MessageId.make("msg:asst-1"),
          text: "I updated the router and was about to open the PR...",
          streaming: true,
        },
      ],
    });

    expect(prompt).toContain("antigravity-3");
    expect(prompt).toContain("usage limit reached");
    expect(prompt).toContain("Ship Provider Pools v2.2 end to end");
    expect(prompt).toContain("/tmp/wt/feat-pools");
    expect(prompt).toContain("ProviderPoolRouter.ts");
    expect(prompt).toContain("oni.pullRequests.create");
    expect(prompt).toContain("outcome unknown; verify before repeating");
    expect(prompt).toContain("- [running] Run tests");
    expect(prompt).toContain("I updated the router and was about to open the PR...");
  });

  it("unwraps nested failover continuation prompts on multi-hop failovers", () => {
    const hop1 = buildFailoverContinuationPrompt({
      failedInstanceId: "antigravity",
      reason: "usage limit reached",
      worktreePath: "/tmp/wt/profile-sync",
      failedRunItems: [
        {
          ...baseItem("user-1", 1),
          type: "user_message",
          messageId: MessageId.make("msg:user-1"),
          createdBy: "user",
          creationSource: "web",
          inputIntent: "turn_start",
          text: "Fix always-on toggle in ProfileSync",
          attachments: [],
        },
      ],
    });
    const hop2 = buildFailoverContinuationPrompt({
      failedInstanceId: "antigravity-2",
      reason: "account verification required",
      failedRunItems: [
        {
          ...baseItem("user-2", 1),
          type: "user_message",
          messageId: MessageId.make("msg:user-2"),
          createdBy: "agent",
          creationSource: "server",
          inputIntent: "turn_start",
          text: hop1,
          attachments: [],
        },
      ],
    });

    expect(hop2).toContain(
      "The previous account (antigravity-2) stopped mid-turn (account verification required).",
    );
    expect(hop2).toContain("Interrupted request: Fix always-on toggle in ProfileSync");
    expect(hop2.match(/Interrupted request:/gu)).toHaveLength(1);

    // Hop 1 with no original user prompt (no `Interrupted request:` line) must not be re-wrapped as user request.
    const hop1NoUser = buildFailoverContinuationPrompt({
      failedInstanceId: "antigravity",
      reason: "usage limit reached",
      worktreePath: "/tmp/wt/demo",
      failedRunItems: [],
    });
    const hop2NoUser = buildFailoverContinuationPrompt({
      failedInstanceId: "antigravity-2",
      reason: "account verification required",
      failedRunItems: [
        {
          ...baseItem("user-no-orig", 1),
          type: "user_message",
          messageId: MessageId.make("msg:user-no-orig"),
          createdBy: "agent",
          creationSource: "server",
          inputIntent: "turn_start",
          text: hop1NoUser,
          attachments: [],
        },
      ],
    });
    expect(hop2NoUser).not.toContain("Interrupted request:");
    expect(hop2NoUser).not.toContain("The previous account (antigravity) stopped mid-turn");
  });
});
