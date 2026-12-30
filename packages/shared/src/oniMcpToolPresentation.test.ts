import { describe, expect, it } from "vite-plus/test";

import {
  ONICODE_MCP_TOOL_NAMES,
  resolveOniMcpSummaryAction,
  resolveOniMcpToolPresentation,
} from "./oniMcpToolPresentation.ts";

describe("resolveOniMcpToolPresentation", () => {
  it("recognizes every Onicode tool across provider prefixes and completion suffixes", () => {
    for (const tool of ONICODE_MCP_TOOL_NAMES) {
      const presentation = resolveOniMcpToolPresentation(tool);
      for (const prefix of [
        "mcp__onicode__",
        "onicode.",
        "onicode-direct.",
        "mcp__onicode_direct__",
        "onicode/",
        "onicode:",
        "mcp_onicode_",
        "Onicode ",
        "onicode · ",
      ]) {
        expect(resolveOniMcpToolPresentation(`${prefix}${tool} completed`), tool).toEqual(
          presentation,
        );
      }
      expect(resolveOniMcpToolPresentation(`mcp__another-server__${tool}`), tool).toBeNull();
    }
  });
});

describe("resolveOniMcpSummaryAction", () => {
  it("summarizes an action tool by the action each call ran", () => {
    expect(resolveOniMcpSummaryAction("mcp__onicode__oni_queue", { action: "list" })).toBe(
      "queue-list",
    );
    expect(resolveOniMcpSummaryAction("oni_queue", { action: "edit" })).toBe("queue-edit");
    expect(resolveOniMcpSummaryAction("oni_thread_transfer", { action: "status" })).toBe(
      "thread-transfers",
    );
    expect(resolveOniMcpSummaryAction("oni_thread_configure", {})).toBe("thread-configuration");
    expect(
      resolveOniMcpSummaryAction("oni_thread_configure", {
        toolName: "oni_thread_configure",
        args: { modelSelection: { provider: "codex", model: "gpt-5" } },
      }),
    ).toBe("thread-configure");
    expect(resolveOniMcpSummaryAction("schedule_task", { scheduledTaskId: "task-1" })).toBe(
      "schedule-update",
    );
    expect(resolveOniMcpSummaryAction("delegate_task", { task: "x" })).toBe("delegate");
  });
});
