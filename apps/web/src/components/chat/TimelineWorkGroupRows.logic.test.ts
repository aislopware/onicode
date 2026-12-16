import { mSource } from "gt-react";
import { RunId, ThreadId, TurnItemId, type OrchestrationV2TurnItem } from "@onicode/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import type { TimelineWorkEntry } from "./timelineRowContext";
import {
  computeReasoningDurationMs,
  deriveLiveRecentSteps,
  formatThoughtDurationLabel,
} from "./TimelineWorkGroupRows.logic";

function makeReasoningEntry(
  id: string,
  detail: string,
  options?: {
    inProgress?: boolean;
    startedAt?: string;
    completedAt?: string;
  },
): TimelineWorkEntry {
  const startedAt = options?.startedAt ? DateTime.makeUnsafe(options.startedAt) : null;
  const completedAt = options?.completedAt ? DateTime.makeUnsafe(options.completedAt) : null;
  const item: Extract<OrchestrationV2TurnItem, { type: "reasoning" }> = {
    id: TurnItemId.make(id),
    threadId: ThreadId.make("thread-1"),
    runId: RunId.make("run-1"),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: options?.inProgress ? "running" : "completed",
    title: null,
    startedAt,
    completedAt,
    updatedAt: completedAt ?? startedAt ?? DateTime.makeUnsafe("2026-12-12T00:00:00.000Z"),
    type: "reasoning",
    text: detail,
    streaming: Boolean(options?.inProgress),
  };
  return {
    id,
    createdAt: options?.startedAt ?? "2026-12-12T00:00:00.000Z",
    runId: RunId.make("run-1"),
    label: "Thinking",
    detail,
    tone: "thinking",
    itemType: "reasoning",
    toolLifecycleStatus: options?.inProgress ? "inProgress" : "completed",
    structuredPayload: item,
  };
}

function makeToolEntry(id: string, command: string, inProgress = false): TimelineWorkEntry {
  return {
    id,
    createdAt: "2026-12-12T00:00:01.000Z",
    runId: RunId.make("run-1"),
    label: command,
    command,
    tone: "tool",
    itemType: "command_execution",
    toolLifecycleStatus: inProgress ? "inProgress" : "completed",
  };
}

describe("deriveLiveRecentSteps", () => {
  it("shows the latest 3 headings and counts hidden steps for long Antigravity thinking", () => {
    const entry = makeReasoningEntry(
      "reason-1",
      [
        "**Step one**",
        "Checking initial files.",
        "",
        "**Step two**",
        "Inspecting hooks.",
        "",
        "**Step three**",
        "Designing live rail.",
        "",
        "**Step four**",
        "Checking dark mode tokens.",
        "",
        "**Step five**",
        "Writing unit tests.",
      ].join("\n"),
      { inProgress: true },
    );

    const result = deriveLiveRecentSteps({
      groupedEntries: [entry],
      activeEntry: entry,
      active: true,
      workspaceRoot: undefined,
      resolve: mSource,
      windowsHost: false,
    });

    expect(result.hiddenCount).toBe(7);
    expect(result.steps.map((s) => ({ kind: s.kind, text: s.text, active: s.active }))).toEqual([
      { kind: "thought", text: "Checking dark mode tokens.", active: false },
      { kind: "thought", text: "Step five", active: false },
      { kind: "thought", text: "Writing unit tests.", active: true },
    ]);
  });

  it("interleaves recent completed tool calls with live thinking steps", () => {
    const tool1 = makeToolEntry("cmd-1", "git status");
    const tool2 = makeToolEntry("cmd-2", "rg liveThoughtLine");
    const reasoning = makeReasoningEntry("reason-2", "**Analyzing results**\n**Preparing fix**", {
      inProgress: true,
    });

    const result = deriveLiveRecentSteps({
      groupedEntries: [tool1, tool2, reasoning],
      activeEntry: reasoning,
      active: true,
      workspaceRoot: undefined,
      resolve: mSource,
      windowsHost: false,
    });

    expect(result.hiddenCount).toBe(1);
    expect(result.steps.map((s) => ({ kind: s.kind, text: s.text, active: s.active }))).toEqual([
      { kind: "tool", text: "Ran rg", active: false },
      { kind: "thought", text: "Analyzing results", active: false },
      { kind: "thought", text: "Preparing fix", active: true },
    ]);
  });

  it("keeps step keys monotonically stable across token growth and sliding-window eviction", () => {
    const base = {
      active: true,
      workspaceRoot: undefined,
      resolve: mSource,
      windowsHost: false,
    } as const;

    const threeSteps = makeReasoningEntry(
      "reason-stable",
      [
        "First paragraph summary.",
        "",
        "Second paragraph summary.",
        "",
        "Third paragraph still strea",
      ].join("\n"),
      { inProgress: true },
    );
    const threeStepsGrown = makeReasoningEntry(
      "reason-stable",
      [
        "First paragraph summary.",
        "",
        "Second paragraph summary.",
        "",
        "Third paragraph still streaming smoothly.",
      ].join("\n"),
      { inProgress: true },
    );
    const fourSteps = makeReasoningEntry(
      "reason-stable",
      [
        "First paragraph summary.",
        "",
        "Second paragraph summary.",
        "",
        "Third paragraph still streaming smoothly.",
        "",
        "Fourth paragraph evicts the first.",
      ].join("\n"),
      { inProgress: true },
    );

    const w1 = deriveLiveRecentSteps({
      ...base,
      groupedEntries: [threeSteps],
      activeEntry: threeSteps,
    });
    const w2 = deriveLiveRecentSteps({
      ...base,
      groupedEntries: [threeStepsGrown],
      activeEntry: threeStepsGrown,
    });
    const w3 = deriveLiveRecentSteps({
      ...base,
      groupedEntries: [fourSteps],
      activeEntry: fourSteps,
    });

    // Token growth inside step 3 preserves all keys.
    expect(w2.steps.map((s) => s.key)).toEqual(w1.steps.map((s) => s.key));
    // Evicting step 1 preserves keys for surviving steps 2 and 3 for FLIP glide-up.
    expect(w3.steps[0]?.key).toBe(w2.steps[1]?.key);
    expect(w3.steps[1]?.key).toBe(w2.steps[2]?.key);
    expect(w3.steps[2]?.key).not.toBe(w2.steps[2]?.key);
    expect(w3.hiddenCount).toBe(1);
  });

  it("does not duplicate an active tool call and avoids splitting earlier compacted reasoning", () => {
    const earlierReasoning = makeReasoningEntry(
      "reason-old",
      "Checking pipeline order. Then I'll check the ingestion path from Provide…",
      { inProgress: false },
    );
    const activeTool = makeToolEntry("cmd-active", "rg WireProjection", true);

    const result = deriveLiveRecentSteps({
      groupedEntries: [earlierReasoning, activeTool],
      activeEntry: activeTool,
      active: true,
      workspaceRoot: undefined,
      resolve: mSource,
      windowsHost: false,
    });

    expect(result.steps.map((s) => ({ kind: s.kind, text: s.text }))).toEqual([
      { kind: "thought", text: "Checking pipeline order." },
    ]);
  });

  it("preserves surviving keys monotonically when a second heading arrives", () => {
    const oneHeading = makeReasoningEntry("reason-mode", "**Plan**\nChecking layout.", {
      inProgress: true,
    });
    const twoHeadings = makeReasoningEntry(
      "reason-mode",
      "**Plan**\nChecking layout.\n\n**Implement**\nWriting code.",
      { inProgress: true },
    );

    const before = deriveLiveRecentSteps({
      groupedEntries: [oneHeading],
      activeEntry: oneHeading,
      active: true,
      workspaceRoot: undefined,
      resolve: mSource,
      windowsHost: false,
    });
    const after = deriveLiveRecentSteps({
      groupedEntries: [twoHeadings],
      activeEntry: twoHeadings,
      active: true,
      workspaceRoot: undefined,
      resolve: mSource,
      windowsHost: false,
    });

    // "Checking layout." survives as the first visible step under its exact original key.
    expect(after.steps[0]?.key).toBe(before.steps[1]?.key);
    expect(after.steps[0]?.text).toBe("Checking layout.");
    expect(after.hiddenCount).toBe(1);
  });
});

describe("computeReasoningDurationMs", () => {
  it("sums durations across reasoning items and formats labels when >= 1s", () => {
    const r1 = makeReasoningEntry("r1", "a", {
      startedAt: "2026-12-12T00:00:00.000Z",
      completedAt: "2026-12-12T00:00:07.000Z",
    });
    const r2 = makeReasoningEntry("r2", "b", {
      startedAt: "2026-12-12T00:00:10.000Z",
      completedAt: "2026-12-12T00:00:18.000Z",
    });
    const durationMs = computeReasoningDurationMs([r1, r2]);
    expect(durationMs).toBe(15_000);
    expect(formatThoughtDurationLabel(durationMs!, mSource)).toBe("Thought for 15s");
  });

  it("returns null when duration is under 1s or timestamps are absent", () => {
    const short = makeReasoningEntry("r-short", "quick", {
      startedAt: "2026-12-12T00:00:00.000Z",
      completedAt: "2026-12-12T00:00:00.400Z",
    });
    expect(computeReasoningDurationMs([short])).toBeNull();
    expect(computeReasoningDurationMs([makeReasoningEntry("r-none", "x")])).toBeNull();
  });
});
