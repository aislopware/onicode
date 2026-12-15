import { describe, expect, it } from "vite-plus/test";

import { ThreadId, TurnItemId, type OrchestrationV2TurnItem } from "@onicode/contracts";
import * as DateTime from "effect/DateTime";
import { mFallback, type M } from "gt-i18n";
import {
  ONICODE_MCP_TOOL_NAMES,
  resolveOniMcpToolDefinition,
} from "@onicode/shared/oniMcpToolPresentation";
import { compactDynamicToolOutput, runCodeItemOutput } from "@onicode/shared/toolOutput";

import {
  contextCompactionTokenCounts,
  liveThoughtLine,
  liveThoughtSteps,
  resolveWorkEntryToolPresentation,
  summarizeToolGroup,
  threadReadSentence,
  threadReadStatus,
  toolItemForDisplay,
  type WorkLogPresentationEntry,
  workEntryIndicatesToolFailure,
  workEntryDisplayIndicatesToolFailure,
  workEntriesViewedImages,
  workEntryViewedImagePath,
} from "./presentation.js";
import { oniToolSentence } from "./oniToolSentences.ts";

describe("contextCompactionTokenCounts", () => {
  it("formats both counts in the given locale", () => {
    expect(
      contextCompactionTokenCounts(
        { status: "completed", beforeTokenCount: 45_600, afterTokenCount: 12_500 },
        "de",
      ),
    ).toEqual({ before: "45,6K", after: "12,5K" });
  });
});

describe("liveThoughtLine", () => {
  it.each([
    [
      "Use **bold**, ***both***, 这是**重点**内容 and **Read**/**Write**.",
      "Use bold, both, 这是重点内容 and Read/Write.",
    ],
    ["Use foo**bar**baz now.", "Use foobarbaz now."],
    [
      "Use **API**s, (**a note**) and **npm test**(ci) now.",
      "Use APIs, (a note) and npm test(ci) now.",
    ],
    ["Check **/usr/bin/** now.", "Check /usr/bin/ now."],
    ["Check **/usr/bin** now.", "Check /usr/bin now."],
    [
      "Check **/path with spaces/** now, then **/my dir/**.",
      "Check /path with spaces/ now, then /my dir/.",
    ],
    ["**Exploring apps/web/**\n\nI need to look at the rows.", "Exploring apps/web/"],
    ["Use **multiple\nlines** now.", "Use multiple lines now."],
    ["**Inspecting the repo\n\nCheck packages/**", "Inspecting the repo Check packages/**"],
    [
      "Compare **/*.ts, packages/**/src/**/*.ts, and dist/**.",
      "Compare **/*.ts, packages/**/src/**/*.ts, and dist/**.",
    ],
    [
      "Compare **/*.ts, **/foo/**, and dist/**, then verify **bold**/path and (a+b)**2 = 4.",
      "Compare **/*.ts, **/foo/**, and dist/**, then verify bold/path and (a+b)**2 = 4.",
    ],
    ["Ignore **\\node_modules and build\\** here.", "Ignore **\\node_modules and build\\** here."],
    [
      "Compute 2**3 = 8, (a+b)**(n-1), arr[i]**2, and 2 ** 3.",
      "Compute 2**3 = 8, (a+b)**(n-1), arr[i]**2, and 2 ** 3.",
    ],
    [
      "Square (a+b)**2 and (c)**(d), then f(**opts).",
      "Square (a+b)**2 and (c)**(d), then f(**opts).",
    ],
    ["Redacted ****1234 here.", "Redacted ****1234 here."],
    ["Search `**/foo/**` and `2**3` next.", "Search **/foo/** and 2**3 next."],
    ["Check **the `**/*.ts` glob** in dist/** now.", "Check the **/*.ts glob in dist/** now."],
  ])("strips bold markers and keeps literal double asterisks in %j", (thought, expected) => {
    expect(liveThoughtLine(thought)).toBe(expected);
  });

  it.each([
    ["See [Foo](https://en.wikipedia.org/wiki/Foo_(bar)) now.", "See Foo now."],
    ["See [Foo](https://example.com/a\\)b) now.", "See Foo now."],
    ["See ![diagram](img_(1).png) and [docs](https://x.dev).", "See diagram and docs."],
  ])("keeps only the label of a markdown link in %j", (thought, expected) => {
    expect(liveThoughtLine(thought)).toBe(expected);
  });
});

function commandItem(
  fields: Partial<Extract<OrchestrationV2TurnItem, { type: "command_execution" }>> = {},
): Extract<OrchestrationV2TurnItem, { type: "command_execution" }> {
  return {
    id: TurnItemId.make("command"),
    threadId: ThreadId.make("thread"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: null,
    completedAt: null,
    updatedAt: DateTime.makeUnsafe("2026-09-08T00:00:00.000Z"),
    type: "command_execution",
    input: 'rg "command not found"',
    ...fields,
  };
}

describe("workEntryIndicatesToolFailure", () => {
  const base = {
    id: "w1",
    createdAt: "2026-01-01T00:00:00.000Z",
    label: "Read",
  };

  it.each([
    [{ exitCode: 2 }, true],
    [{ output: "sh: missing-command: command not found" }, true],
    [{ output: `${"x".repeat(32_768)} command not found` }, false],
  ] as const)(
    "preserves command failure state after removing displayed output: %j",
    (fields, failed) => {
      const structuredPayload = commandItem(fields);
      const entry: WorkLogPresentationEntry = {
        ...base,
        tone: "tool",
        itemType: "command_execution",
        toolLifecycleStatus: "completed",
        structuredPayload,
      };
      expect(workEntryDisplayIndicatesToolFailure(entry)).toBe(failed);
      expect(JSON.stringify(toolItemForDisplay(structuredPayload))).not.toContain('"output":');
    },
  );

  it.each([
    "logs/app.log:12: Error: ENOENT: no such file or directory",
    "fixtures/ci.txt:3: Process exited with exit code 2",
  ])("trusts a zero exit code over failure text in the output and command: %s", (output) => {
    const entry: WorkLogPresentationEntry = {
      ...base,
      tone: "tool",
      itemType: "command_execution",
      toolLifecycleStatus: "completed",
      command: 'rg -n "ENOENT|exit code" logs fixtures',
      structuredPayload: commandItem({ output, exitCode: 0, outputIndicatesFailure: true }),
    };
    expect(workEntryIndicatesToolFailure(entry)).toBe(false);
    expect(workEntryDisplayIndicatesToolFailure(entry)).toBe(false);
  });
});

describe("resolveWorkEntryToolPresentation", () => {
  it("shows returned MCP errors as failures even in the live activity row", () => {
    const entry: WorkLogPresentationEntry = {
      id: "clone",
      createdAt: "2026-09-19T00:00:00.000Z",
      tone: "tool",
      label: "onicode.oni_project_clone",
      toolLifecycleStatus: "inProgress",
      itemType: "dynamic_tool",
      toolData: { output: { isError: true } },
    };
    expect(resolveWorkEntryToolPresentation(entry)?.displayName).toBe(
      "Failed to clone a repository",
    );
    expect(workEntryDisplayIndicatesToolFailure(entry)).toBe(true);
    const childFailure = {
      ...entry,
      label: "onicode.task_status",
      toolLifecycleStatus: "completed" as const,
      toolData: { output: { taskId: "child", status: "failed", summary: "command not found" } },
    };
    expect(workEntryDisplayIndicatesToolFailure(childFailure)).toBe(false);
  });

  it("displays both legacy completed+error and new failed run_code rows as failed", () => {
    const runCodeEntry = (
      toolLifecycleStatus: WorkLogPresentationEntry["toolLifecycleStatus"],
      output?: unknown,
    ): WorkLogPresentationEntry => ({
      id: "rc-1",
      createdAt: "2026-12-12T00:00:00.000Z",
      tone: "tool",
      label: "mcp__onicode__run_code",
      itemType: "dynamic_tool",
      ...(toolLifecycleStatus === undefined ? {} : { toolLifecycleStatus }),
      toolData: {
        input: { code: "throw new Error('boom');", toolSummary: "Check CI" },
        ...(output === undefined ? {} : { output }),
      },
    });

    // New row settled with status: "failed" (even with output omitted on the wire).
    const newFailed = runCodeEntry("failed");
    expect(resolveWorkEntryToolPresentation(newFailed)?.displayName).toBe("Failed: Check CI");
    expect(workEntryIndicatesToolFailure(newFailed)).toBe(true);
    expect(workEntryDisplayIndicatesToolFailure(newFailed)).toBe(true);

    // Old rows stored as "completed" with compacted isError, ok: false _meta, or header-only text.
    for (const legacyOutput of [
      { isError: true },
      {
        isError: false,
        content: [{ type: "text", text: "[exit 1 · 0.20 s · exec-1]\nError: boom" }],
        _meta: { "io.onicode/runCode": { ok: false, execId: "exec-1" } },
      },
      "[exit 1 · 0.20 s · exec-2]\nError: boom",
      "[exit 1 · 0.20 s]\nError: legacy without exec id",
      { ok: false, execId: "exec-3" },
    ]) {
      const legacy = runCodeEntry("completed", legacyOutput);
      expect(resolveWorkEntryToolPresentation(legacy)?.displayName).toBe("Failed: Check CI");
      expect(workEntryIndicatesToolFailure(legacy)).toBe(true);
      expect(workEntryDisplayIndicatesToolFailure(legacy)).toBe(true);
    }

    // Stopped run_code rows (header text, real runCodeItemOutput, compacted wire shape,
    // and legacy compacted `{ isError: true }`) always display as stopped rather than failed.
    const stoppedItemOutput = runCodeItemOutput("[stopped · 0.10 s · exec-4]\nStopped.", {
      ok: false,
      execId: "exec-4",
      error: { code: "unavailable", message: "Stopped.", reason: "stopped" },
    });
    const compactedStoppedOutput = compactDynamicToolOutput(
      stoppedItemOutput,
      "mcp__onicode__run_code",
    );
    expect(compactedStoppedOutput).toBeUndefined();
    for (const stoppedOutput of [
      "[stopped · 0.10 s · exec-4]\nStopped.",
      stoppedItemOutput,
      compactedStoppedOutput,
      { isError: true },
    ]) {
      const stopped = runCodeEntry("stopped", stoppedOutput);
      expect(resolveWorkEntryToolPresentation(stopped)?.displayName).toBe("Stopped: Check CI");
      expect(workEntryIndicatesToolFailure(stopped)).toBe(false);
      expect(workEntryDisplayIndicatesToolFailure(stopped)).toBe(false);
    }
    // Even if a stopped runCodeItemOutput lands on a completed lifecycle row, it is not failed.
    const stoppedEnvelopeOnCompleted = runCodeEntry("completed", stoppedItemOutput);
    expect(workEntryIndicatesToolFailure(stoppedEnvelopeOnCompleted)).toBe(false);
    expect(workEntryDisplayIndicatesToolFailure(stoppedEnvelopeOnCompleted)).toBe(false);

    // Detached run_code row stays completed.
    const detached = runCodeEntry("completed", "[running · exec-5 · detached]");
    expect(resolveWorkEntryToolPresentation(detached)?.displayName).toBe("Check CI");
    expect(workEntryIndicatesToolFailure(detached)).toBe(false);
  });

  it.each([
    "mcp__onicode__preview_click",
    "mcp__oni_code__preview_click",
    "mcp__onicode__preview_click",
    "onicode.preview_click",
    "onicode · preview_click completed",
    "oni_code/preview_click",
    "preview_click",
  ])("recognizes browser tool names across providers: %s", (label) => {
    expect(resolveWorkEntryToolPresentation({ label })).toEqual({
      displayName: "Clicking in the preview browser",
      icon: "browser",
    });
  });
});

describe("threadReadStatus", () => {
  const read = (
    status: "inProgress" | "completed",
    output?: unknown,
  ): WorkLogPresentationEntry => ({
    id: "thread-read",
    createdAt: "2026-11-30T00:00:00.000Z",
    label: "onicode.oni_thread_read",
    tone: "tool",
    itemType: "dynamic_tool",
    toolLifecycleStatus: status,
    structuredPayload: {
      id: TurnItemId.make("thread-read"),
      threadId: ThreadId.make("thread"),
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: status === "inProgress" ? "running" : status,
      title: null,
      startedAt: null,
      completedAt: null,
      updatedAt: DateTime.makeUnsafe("2026-11-30T00:00:00.000Z"),
      type: "dynamic_tool",
      toolName: "mcp__onicode__oni_thread_read",
      input: { threadId: "target" },
      ...(output === undefined ? {} : { output }),
    },
  });
  const sentence = (entry: WorkLogPresentationEntry) => {
    const label = resolveWorkEntryToolPresentation(entry, undefined, mFallback)?.displayName ?? "";
    const status = threadReadStatus(label, entry, mFallback);
    return status && threadReadSentence(status, "T", mFallback);
  };

  it("words the row by the read's state", () => {
    expect(sentence(read("inProgress"))).toBe("Reading thread “T”");
    expect(sentence(read("completed", { isError: true }))).toBe("Failed to read thread “T”");
  });
});

describe("oniToolSentence", () => {
  it.each([...ONICODE_MCP_TOOL_NAMES])("words %s as a whole sentence", (toolName) => {
    expect(oniToolSentence(resolveOniMcpToolDefinition(toolName)!.labels)).toBeDefined();
  });
});

describe("workEntryViewedImagePath", () => {
  const base: WorkLogPresentationEntry = {
    id: "read-image",
    createdAt: "2026-01-01T00:00:00.000Z",
    label: "Read",
    tone: "tool",
    requestKind: "file-read",
    viewedImagePath: "/repo/shot.png",
    detail: "/repo/shot.png",
  };

  it.each([
    ["completed", "/repo/shot.png"],
    ["failed", null],
    ["declined", null],
    ["stopped", null],
    ["inProgress", null],
    ["idle", null],
  ] as const)("returns a preview path only for completed reads (%s)", (status, expected) => {
    expect(workEntryViewedImagePath({ ...base, toolLifecycleStatus: status })).toBe(expected);
    const { viewedImagePath: _omit, ...detailOnly } = base;
    expect(workEntryViewedImagePath({ ...detailOnly, toolLifecycleStatus: status })).toBe(expected);
  });

  it("omits error-tone entries even when completed", () => {
    expect(
      workEntryViewedImagePath({ ...base, tone: "error", toolLifecycleStatus: "completed" }),
    ).toBeNull();
  });
});

describe("workEntriesViewedImages", () => {
  const read = (
    id: string,
    path: string,
    toolLifecycleStatus: NonNullable<WorkLogPresentationEntry["toolLifecycleStatus"]>,
  ): WorkLogPresentationEntry => ({
    id,
    createdAt: "2026-01-01T00:00:00.000Z",
    label: "Read",
    tone: "tool",
    itemType: "dynamic_tool",
    viewedImagePath: path,
    toolLifecycleStatus,
  });

  it("marks an image pending until a Read of it finishes", () => {
    expect(
      workEntriesViewedImages([
        read("done", "/repo/a.png", "completed"),
        read("running", "/repo/b.png", "inProgress"),
        read("missing", "/repo/c.png", "failed"),
        read("again", "/repo/a.png", "inProgress"),
      ]),
    ).toEqual([
      { path: "/repo/a.png", pending: false },
      { path: "/repo/b.png", pending: true },
    ]);
    expect(
      workEntriesViewedImages([
        read("running", "/repo/b.png", "inProgress"),
        read("done", "/repo/b.png", "completed"),
      ]),
    ).toEqual([{ path: "/repo/b.png", pending: false }]);
  });
});

describe("summarizeToolGroup read counts", () => {
  const read = (id: string, filePath: string, offset?: number): WorkLogPresentationEntry => ({
    id,
    createdAt: "2026-11-27T00:00:00.000Z",
    label: "Read",
    tone: "tool",
    itemType: "dynamic_tool",
    toolTitle: "Read",
    toolLifecycleStatus: "completed",
    structuredPayload: {
      id: TurnItemId.make(id),
      threadId: ThreadId.make("thread"),
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "completed",
      title: null,
      startedAt: null,
      completedAt: null,
      updatedAt: DateTime.makeUnsafe("2026-11-27T00:00:00.000Z"),
      type: "dynamic_tool",
      toolName: "Read",
      input: offset === undefined ? { file_path: filePath } : { file_path: filePath, offset },
    },
  });

  it("counts a file read in several chunks once, as edits do", () => {
    expect(
      summarizeToolGroup([
        read("a1", "/repo/src/a.ts"),
        read("a2", "/repo/src/a.ts", 200),
        read("b", "/repo/src/b.ts"),
      ]).summary,
    ).toBe("Read 2 files");
  });
});

describe("liveThoughtLine", () => {
  it.each([
    [
      "Checked the cache first[^1] and it was stale.\n\n[^1]: Redis TTL is 60s.",
      "Checked the cache first and it was stale.",
    ],
    ["Checking the cache[^1]\n\n[^1]: Redis TTL is 60s", "Checking the cache"],
    ["Read [the docs][1] next\n\n[1]: https://example.com", "Read the docs next"],
    ["Match [^a-z] first. More.", "Match [^a-z] first."],
    ["[Note]: Checking the cache first. Then more.", "[Note]: Checking the cache first."],
    ['Read [the guide][g] now.\n\n[g]: <https://example.com> "Guide"', "Read the guide now."],
    ['Reading [the guide][g]\n\n[g]: https://example.com\n  "Guide"', "Reading the guide"],
    ["Read [the guide][g] now.\n\n[g]:\n  https://example.com", "Read the guide now."],
    ['Read [the guide][g] now.\n\n[g]: https://example.com "Say \\"hi\\""', "Read the guide now."],
  ])("keeps only the prose of %j", (markdown, expected) => {
    expect(liveThoughtLine(markdown)).toBe(expected);
  });
});

describe("summarizeToolGroup priority", () => {
  const oni = (id: string, tool: string): WorkLogPresentationEntry => ({
    id,
    createdAt: "2026-12-01T00:00:00.000Z",
    label: `onicode.${tool}`,
    tone: "tool",
    itemType: "dynamic_tool",
    toolLifecycleStatus: "completed",
    structuredPayload: {
      id: TurnItemId.make(id),
      threadId: ThreadId.make("thread"),
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "completed",
      title: null,
      startedAt: null,
      completedAt: null,
      updatedAt: DateTime.makeUnsafe("2026-12-01T00:00:00.000Z"),
      type: "dynamic_tool",
      toolName: `mcp__onicode__${tool}`,
      input: {},
    },
  });

  it.each([
    ["oni_memory_save", "memory note"],
    ["oni_memory_update", "memory note"],
    ["oni_memory_delete", "memory note"],
    ["oni_instructions_propose", "instructions change"],
  ])("headlines %s over reads", (tool, words) => {
    const { summary } = summarizeToolGroup([
      oni("read", "oni_memory_read"),
      oni("instructions", "oni_instructions_read"),
      oni("write", tool),
    ]);
    expect(summary).toContain(words);
  });
});

describe("summarizeToolGroup approvals", () => {
  const command: WorkLogPresentationEntry = {
    id: "command",
    createdAt: "2026-11-27T00:00:00.000Z",
    label: "pwd",
    tone: "tool",
    itemType: "command_execution",
    command: "pwd",
    toolLifecycleStatus: "completed",
  };
  const approval: WorkLogPresentationEntry = {
    id: "approval",
    createdAt: "2026-11-27T00:00:00.000Z",
    label: "Approval requested",
    tone: "tool",
    itemType: "approval_request",
    requestKind: "command",
    toolLifecycleStatus: "completed",
  };

  it("still fails the group when the approval was declined", () => {
    const declined: WorkLogPresentationEntry = { ...approval, toolLifecycleStatus: "declined" };
    expect(summarizeToolGroup([command, approval]).hasFailure).toBe(false);
    expect(summarizeToolGroup([command, declined])).toEqual({
      summary: "Ran 1 command",
      hasFailure: true,
    });
  });
});

describe("summarizeToolGroup follow-on clauses", () => {
  const entry = (id: string, itemType: "command_execution" | "file_search", title: string) =>
    ({
      id,
      createdAt: "2026-11-27T00:00:00.000Z",
      label: title,
      tone: "tool",
      itemType,
      toolTitle: title,
      toolLifecycleStatus: "completed",
    }) satisfies WorkLogPresentationEntry;
  const german: Record<string, string> = {
    "Ran 1 command": "1 Befehl ausgeführt",
    "Searched code 1 time": "Code 1-mal durchsucht",
  };
  const resolveWith =
    (catalog: Record<string, string>): M =>
    (message, options) => {
      const english = mFallback(message, options);
      return (catalog[String(english)] ?? english) as typeof english;
    };
  const resolve = resolveWith(german);
  const entries = [
    entry("cmd", "command_execution", "ls"),
    entry("find", "file_search", "Searched files"),
  ];

  it("keeps German nouns capitalized after the first clause", () => {
    expect(summarizeToolGroup(entries, resolve, "de-DE").summary).toBe(
      "1 Befehl ausgeführt and Code 1-mal durchsucht",
    );
    expect(
      summarizeToolGroup(
        entries,
        resolveWith({
          "Ran 1 command": "1 Befehl ausgeführt",
          "Searched code 1 time": "Deine Anweisungen 1-mal gelesen",
        }),
        "de-DE",
      ).summary,
    ).toBe("1 Befehl ausgeführt and deine Anweisungen 1-mal gelesen");
    expect(summarizeToolGroup(entries, resolve).summary).toBe(
      "1 Befehl ausgeführt and code 1-mal durchsucht",
    );
  });
});

describe("liveThoughtSteps", () => {
  it("tracks rolling document-order beats across a long Antigravity-style thought trace", () => {
    const markdown = [
      "**Inspecting timeline architecture**",
      "Let me inspect how active work groups render in the timeline.",
      "",
      "**Auditing liveThoughtLine**",
      "It locks onto the first heading and never updates afterward.",
      "",
      "**Checking WireProjection streaming**",
      "Streaming reasoning items keep their full text on the wire.",
      "",
      "**Designing recent-steps rail**",
      "Keep the last 3 steps visible and fold earlier ones.",
      "",
      "**Verifying dark mode contrast**",
      "Use native Onicode semantic tokens so both themes stay balanced.",
    ].join("\n");

    expect(liveThoughtSteps(markdown, 3)).toEqual({
      steps: [
        "Keep the last 3 steps visible and fold earlier ones.",
        "Verifying dark mode contrast",
        "Use native Onicode semantic tokens so both themes stay balanced.",
      ],
      hiddenCount: 7,
      startIndex: 7,
    });
  });

  it("extracts recent sentences across multi-paragraph reasoning without mode switches", () => {
    const markdown = [
      "First I will check the component structure. There are several rows.",
      "",
      "Next I noticed that active tool entries are collapsed into one row. That hides earlier progress.",
      "",
      "Finally I will build a 3-step live rail so users see continuous motion.",
    ].join("\n");

    expect(liveThoughtSteps(markdown, 2)).toEqual({
      steps: [
        "That hides earlier progress.",
        "Finally I will build a 3-step live rail so users see continuous motion.",
      ],
      hiddenCount: 3,
      startIndex: 3,
    });
  });

  it("splits a single long unheaded paragraph into recent sentences", () => {
    const markdown =
      "Checking the sidebar layout. Comparing light and dark contrast. Updating the thinking rail now.";
    expect(liveThoughtSteps(markdown, 2)).toEqual({
      steps: ["Comparing light and dark contrast.", "Updating the thinking rail now."],
      hiddenCount: 1,
      startIndex: 1,
    });
  });

  it("advances monotonically across sentences, paragraphs, and headings without dropping hiddenCount", () => {
    const stages = [
      "First idea. Second idea. Third idea. Fourth idea. Fifth idea.",
      "First idea. Second idea. Third idea. Fourth idea. Fifth idea.\n\nNew paragraph arrives.",
      "First idea. Second idea. Third idea. Fourth idea. Fifth idea.\n\nNew paragraph arrives.\n\n**Plan**\nStep A.",
      "First idea. Second idea. Third idea. Fourth idea. Fifth idea.\n\nNew paragraph arrives.\n\n**Plan**\nStep A.\n\n**Next**\nStep B.",
    ];
    let prevStart = -1;
    let prevHidden = -1;
    let prevMap = new Map<number, string>();
    for (const stage of stages) {
      const res = liveThoughtSteps(stage, 3);
      expect(res.startIndex).toBeGreaterThanOrEqual(prevStart);
      expect(res.hiddenCount).toBeGreaterThanOrEqual(prevHidden);
      const nextMap = new Map<number, string>();
      for (let i = 0; i < res.steps.length; i += 1) {
        const idx = res.startIndex + i;
        const text = res.steps[i]!;
        nextMap.set(idx, text);
        // Any surviving beat from the prior stage keeps its exact text under the same index.
        if (prevMap.has(idx)) {
          expect(text).toBe(prevMap.get(idx));
        }
      }
      prevStart = res.startIndex;
      prevHidden = res.hiddenCount;
      prevMap = nextMap;
    }
    expect(prevStart).toBe(7);
    expect(prevHidden).toBe(7);
  });

  it("ignores fenced code blocks (including unclosed streaming fences) without tripping on inline code or strikethrough", () => {
    const markdown = [
      "**Reading presentation.ts**",
      "Mentioning ```inline``` and ~~~strikethrough~~~ in prose.",
      "```ts",
      "**Not a heading inside code**",
      "const x = 1;",
      "```",
      "",
      "**Checking a*b bold heading**",
      "```ts",
      "**Still streaming inside unclosed fence**",
    ].join("\n");

    expect(liveThoughtSteps(markdown, 3)).toEqual({
      steps: [
        "Reading presentation.ts",
        "Mentioning inline and ~strikethrough~ in prose.",
        "Checking a*b bold heading",
      ],
      hiddenCount: 0,
      startIndex: 0,
    });
  });

  it("handles empty input and CJK punctuation", () => {
    expect(liveThoughtSteps("   \n\t  ")).toEqual({
      steps: [],
      hiddenCount: 0,
      startIndex: 0,
    });
    expect(liveThoughtSteps("先检查布局。再优化思考展示。最后运行测试。")).toEqual({
      steps: ["先检查布局。", "再优化思考展示。", "最后运行测试。"],
      hiddenCount: 0,
      startIndex: 0,
    });
  });

  it("does not leak fenced code through fallback when only thematic breaks precede a code block", () => {
    expect(liveThoughtSteps("---\n```ts\nconst x = 1;\n```", 3)).toEqual({
      steps: [],
      hiddenCount: 0,
      startIndex: 0,
    });
  });

  it("deduplicates consecutive identical beats before assigning indices", () => {
    const before = liveThoughtSteps("**A**\n**B**\n**B**\n**C**", 3);
    const after = liveThoughtSteps("**A**\n**B**\n**B**\n**C**\n**D**", 3);
    expect(before).toEqual({
      steps: ["A", "B", "C"],
      hiddenCount: 0,
      startIndex: 0,
    });
    expect(after).toEqual({
      steps: ["B", "C", "D"],
      hiddenCount: 1,
      startIndex: 1,
    });
  });

  it("keeps monotonic indices across >128KB traces with reference definitions", () => {
    const sections = Array.from(
      { length: 2_500 },
      (_, idx) => `**Checking [module ${idx}][ref]**\nInspecting details ${idx}.\n`,
    );
    const large = `${sections.join("\n")}\n[ref]: https://example.com\n`;
    expect(large.length).toBeGreaterThan(128_000);
    const before = liveThoughtSteps(large, 3);
    const after = liveThoughtSteps(`${large}\n**Final verification**\n`, 3);
    expect(before).toEqual({
      steps: ["Inspecting details 2498.", "Checking module 2499", "Inspecting details 2499."],
      hiddenCount: 4_997,
      startIndex: 4_997,
    });
    expect(after).toEqual({
      steps: ["Checking module 2499", "Inspecting details 2499.", "Final verification"],
      hiddenCount: 4_998,
      startIndex: 4_998,
    });
  });

  it("splits numbered lists cleanly and keeps abbreviations like e.g. intact", () => {
    const numbered = [
      "1. Inspect the projection store (e.g. threadHistoryPaging.ts).",
      "2. Compare i.e. upstream vs. downstream behavior.",
      "3) Update the client gap controls.",
    ].join("\n");
    expect(liveThoughtSteps(numbered, 3)).toEqual({
      steps: [
        "Inspect the projection store (e.g. threadHistoryPaging.ts).",
        "Compare i.e. upstream vs. downstream behavior.",
        "Update the client gap controls.",
      ],
      hiddenCount: 0,
      startIndex: 0,
    });
    expect(
      liveThoughtLine("```ts\nconst ignored = 1;\n```\nCheck e.g. **presentation.ts** next. Done."),
    ).toBe("Check e.g. presentation.ts next.");
    expect(liveThoughtLine("The count went to 12. Next step.")).toBe("The count went to 12.");
    expect(liveThoughtLine("Found issue 123. Check the fix.")).toBe("Found issue 123.");
    expect(liveThoughtLine("No. Let me check again.")).toBe("No.");
    expect(liveThoughtLine("See No. 42 in the table. Then update.")).toBe(
      "See No. 42 in the table.",
    );
    expect(liveThoughtLine("1. First step. Next.")).toBe("First step.");
  });
});

describe("resolveWorkEntryToolPresentation for run_code PR outcomes", () => {
  const makeRunCodeEntry = (input: {
    actions: ReadonlyArray<{ readonly kind: "oni_op"; readonly op: string; readonly tool: string }>;
    output: unknown;
    explicitTitle?: boolean;
  }): WorkLogPresentationEntry => {
    const item: Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }> = {
      id: TurnItemId.make("rc-pr"),
      threadId: ThreadId.make("thread"),
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: null,
      startedAt: null,
      completedAt: null,
      updatedAt: DateTime.makeUnsafe("2026-12-15T00:00:00.000Z"),
      type: "dynamic_tool",
      toolName: "mcp__onicode__run_code",
      input: { code: "// pr op" },
      output: input.output,
      codeModeSummary: {
        actions: input.actions,
        totalActions: input.actions.length,
        ...(input.explicitTitle ? { explicitTitle: true } : {}),
      },
    };
    return {
      id: "rc-pr",
      createdAt: "2026-12-15T00:00:00.000Z",
      label: "Ran script",
      tone: "tool",
      toolLifecycleStatus: "completed",
      structuredPayload: item,
    };
  };

  const resolve: M = (value) => mFallback(value);

  it("applies PR create, close, reopen, and auto-merge outcomes from recorded effects", () => {
    const existingPr = makeRunCodeEntry({
      actions: [{ kind: "oni_op", op: "oni.pullRequests.create", tool: "pull_request_create" }],
      output: {
        ok: true,
        execId: "exec-1",
        status: "completed",
        text: "{}",
        effects: { prOutcome: { op: "oni.pullRequests.create", created: false } },
      },
    });
    expect(resolveWorkEntryToolPresentation(existingPr, "completed", resolve)?.displayName).toBe(
      "Found 1 open pull request",
    );

    const closedPr = makeRunCodeEntry({
      actions: [{ kind: "oni_op", op: "oni.pullRequests.update", tool: "pull_request_update" }],
      output: {
        ok: true,
        execId: "exec-2",
        status: "completed",
        text: "{}",
        effects: { prOutcome: { op: "oni.pullRequests.update", state: "closed" } },
      },
    });
    expect(resolveWorkEntryToolPresentation(closedPr, "completed", resolve)?.displayName).toBe(
      "Closed a pull request",
    );

    const reopenedPr = makeRunCodeEntry({
      actions: [{ kind: "oni_op", op: "oni.pullRequests.update", tool: "pull_request_update" }],
      output: {
        ok: true,
        execId: "exec-3",
        status: "completed",
        text: "{}",
        effects: { prOutcome: { op: "oni.pullRequests.update", state: "open" } },
      },
    });
    expect(resolveWorkEntryToolPresentation(reopenedPr, "completed", resolve)?.displayName).toBe(
      "Reopened a pull request",
    );

    // Editing title then reading an open PR must not be mislabeled as reopening.
    const editedThenRead = makeRunCodeEntry({
      actions: [
        { kind: "oni_op", op: "oni.pullRequests.update", tool: "pull_request_update" },
        { kind: "oni_op", op: "oni.pullRequests.read", tool: "pull_request_read" },
      ],
      output: {
        ok: true,
        execId: "exec-4",
        status: "completed",
        text: JSON.stringify({ state: "open" }),
        effects: { prOutcome: { op: "oni.pullRequests.update" } },
      },
    });
    expect(
      resolveWorkEntryToolPresentation(editedThenRead, "completed", resolve)?.displayName,
    ).not.toBe("Reopened a pull request");

    // Closing a PR and then reading a thread keeps the multi-action label rather than hiding the second action.
    const closedThenRead = makeRunCodeEntry({
      actions: [
        { kind: "oni_op", op: "oni.pullRequests.update", tool: "pull_request_update" },
        { kind: "oni_op", op: "oni.threads.read", tool: "oni_thread_read" },
      ],
      output: {
        ok: true,
        execId: "exec-5",
        status: "completed",
        text: "{}",
        effects: { prOutcome: { op: "oni.pullRequests.update", state: "closed" } },
      },
    });
    expect(
      resolveWorkEntryToolPresentation(closedThenRead, "completed", resolve)?.displayName,
    ).not.toBe("Closed a pull request");
  });
});
