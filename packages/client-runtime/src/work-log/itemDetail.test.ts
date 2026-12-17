import { describe, expect, it } from "vite-plus/test";
import {
  CheckpointId,
  CheckpointScopeId,
  EnvironmentId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2TurnItem,
} from "@onicode/contracts";
import * as DateTime from "effect/DateTime";

import {
  fileReadExcerpt,
  isJsonToolText,
  threadReadTarget,
  toolArgumentLanguage,
  toolCallLines,
  turnItemHasDetail,
  turnItemNeedsDetailFetch,
  turnItemOutputImages,
  turnItemOutputText,
} from "./itemDetail.ts";

describe("isJsonToolText", () => {
  it.each([
    ['{"screenshot":{"mimeType":"image/png"}}', true],
    ['[{"threadId":"thread-1"}]', true],
    ['{\n\n  "status": "completed"\n}', true],
    ['{\n  "count": 1\n}\n\n{\n  "count": 2\n}', true],
    ['{"id":1}\n{"id":2}', true],
    ['{"id":1}\n{"id":-9007199254740993}', true],
    ["false", true],
    ["null", true],
    ["42", true],
    ['"completed"', true],
    ['{"partial":', false],
    ['{"count":1}\n\nFinished.', false],
    ['{"count":1}\nFinished.', false],
    ['{"id":1}\n{"id":', false],
    ["1\n2\n3", false],
    ["No output.", false],
    ["", false],
    ['\n{"a":1}\n{"b":2}', true],
    ['-1\n\n"done"', true],
    ["src/a.ts(1,2): error TS2304\n\nFound 1 error.", false],
  ] as const)("classifies %j as JSON: %s", (text, expected) => {
    expect(isJsonToolText(text)).toBe(expected);
  });
});

it("highlights JSON scalars inline and keeps structured JSON in blocks", () => {
  const { args } = toolCallLines({
    args: {
      limit: 100,
      includeSubagents: true,
      dryRun: false,
      cursor: null,
      query: "100",
      label: "",
      options: { dryRun: false },
      paths: ["README.md"],
    },
  });
  expect(
    args?.map((arg) => [arg.key, arg.text, arg.inlineJson, toolArgumentLanguage(arg)]),
  ).toEqual([
    ["limit", "100", true, "json"],
    ["includeSubagents", "true", true, "json"],
    ["dryRun", "false", true, "json"],
    ["cursor", "null", true, "json"],
    ["query", "100", false, null],
    ["label", '""', false, null],
    ["options", '{"dryRun":false}', false, "json"],
    ["paths", '["README.md"]', false, "json"],
  ]);
});

function toolItem(output: unknown): Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }> {
  return {
    id: TurnItemId.make("images"),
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
    updatedAt: DateTime.makeUnsafe("2026-10-01T00:00:00Z"),
    type: "dynamic_tool",
    toolName: "screenshots",
    input: {},
    output,
  };
}

describe("fileReadExcerpt", () => {
  const path = "/repo/src/main.ts";
  const excerpt = { path, startLine: 21, lines: ["  const rows = [", "", "\t];"] };

  it.each([
    {
      output: {
        type: "text",
        file: { filePath: path, startLine: 21, numLines: 3, content: "  const rows = [\n\n\t];\n" },
      },
    },
    { output: "   21\t  const rows = [\n   22\t\n   23\t\t];" },
    {
      output: [
        {
          type: "text",
          text: `Read file ${path}, lines 21-23\r\n21:   const rows = [\r\n22:\r\n23: \t];`,
        },
      ],
    },
  ])("keeps the original indentation, blank lines, and offset in %j", ({ output }) => {
    const item = { ...toolItem(output), toolName: "Read", input: { file_path: path } };
    expect(fileReadExcerpt(item)).toEqual(excerpt);
  });

  const body = "  const rows = [\n\n\t];";
  it.each([
    { name: "Cursor SDK", output: { content: body + "\n", totalLines: 4, fileSize: 22 } },
    {
      name: "Claude structured",
      output: {
        type: "text",
        file: { filePath: path, content: body, startLine: 1, numLines: 3, totalLines: 3 },
      },
    },
    {
      name: "Antigravity's child projection",
      output: "1:   const rows = [\n2:\n3: \t];",
      input: { Path: path, path },
    },
    { name: "Pi plain text", output: body },
    {
      name: "Kiro's ACP file envelope",
      output: {
        message:
          '<file name="' +
          path +
          '" language="typescript" >\n<content>\n' +
          body +
          "\n</content>\n</file>",
      },
    },
    { name: "Muse tool output", output: body, toolName: "read_file" },
    {
      name: "fx numbered ACP text",
      output: [
        {
          type: "content",
          content: {
            type: "text",
            text:
              "<path>" + path + "</path>\n<content>\n1\t  const rows = [\n2\t\n3\t\t];\n</content>",
          },
        },
      ],
    },
    { name: "generic ACP raw output", output: { content: body } },
    {
      name: "OpenCode 2",
      output: [
        {
          type: "text",
          text: "Read file " + path + ", lines 1-3\n1:   const rows = [\n2:\n3: \t];",
        },
      ],
    },
  ])("shows a whole $name read without line numbers", ({ output, input, toolName }) => {
    expect(
      fileReadExcerpt({
        ...toolItem(output),
        toolName: toolName ?? "Read",
        input: input ?? { path },
      }),
    ).toEqual({ path, startLine: null, lines: excerpt.lines });
  });

  const openCodeRef = {
    driver: ProviderDriverKind.make("opencode"),
    nativeId: "read",
    strength: "strong",
  } as const;
  it.each([
    {
      text: body,
      note: "[Showing lines 21-23 of 100. Use offset=24 to continue.]",
      input: { path, offset: 21 },
      nativeItemRef: null,
      startLine: 21,
    },
    {
      text: "1:   const rows = [\n2:\n3: \t];",
      note: "(Output capped at 50 KB. Showing lines 1-3. Use offset=4 to continue.)",
      input: { filePath: path },
      nativeItemRef: null,
      startLine: 1,
    },
    {
      text: "21:   const rows = [\n22:\n23: \t];",
      note: "(Showing lines 21-23 of 100. Use offset=24 to continue.)\n\n<system-reminder>\nProject instructions\n</system-reminder>",
      input: { filePath: path, offset: 21 },
      nativeItemRef: openCodeRef,
      startLine: 21,
    },
  ])(
    "keeps the continuation note $note separate from the file content",
    ({ text, note, input, nativeItemRef, startLine }) => {
      const item = { ...toolItem(text + "\n\n" + note), toolName: "read", input, nativeItemRef };
      expect(fileReadExcerpt(item)).toEqual({ ...excerpt, startLine, note });
    },
  );

  it("handles repeated unclosed system-reminder continuation patterns in linear time", () => {
    const repeated =
      "\n\n(Output capped at (. Showing lines 0-0 of 0. Use offset=0 to continue.)\n\n<system-reminder>".repeat(
        200,
      );
    const item = {
      ...toolItem("1: ok" + repeated),
      toolName: "read",
      input: { filePath: path },
      nativeItemRef: openCodeRef,
    };
    const result = fileReadExcerpt(item);
    expect(result?.note).toBeUndefined();
    expect(result?.path).toBe(path);
  });

  it("parses CRLF continuation notes with trailing newline and nested system-reminder text", () => {
    const note =
      "(Showing lines 21-23 of 100. Use offset=24 to continue.)\r\n\r\n<system-reminder>\r\nSee\r\n\r\n<system-reminder>nested</system-reminder>";
    const item = {
      ...toolItem("21:   const rows = [\r\n22:\r\n23: \t];\r\n\r\n" + note + "\r\n"),
      toolName: "read",
      input: { filePath: path, offset: 21 },
      nativeItemRef: openCodeRef,
    };
    expect(fileReadExcerpt(item)).toEqual({ ...excerpt, startLine: 21, note });
  });

  it("shows the available lines from an fx preview clipped before the closing tag", () => {
    const item = {
      ...toolItem("<path>" + path + "</path>\n<content>\n21\t  const rows = [\n22\t"),
      toolName: "Read",
      input: { path, start_line: 21, line_count: 3 },
    };
    expect(fileReadExcerpt(item)).toEqual({
      path,
      startLine: 21,
      lines: excerpt.lines.slice(0, 2),
    });
  });

  it("leaves tab-separated values in the source of an unnumbered read", () => {
    const item = {
      ...toolItem("1\tred\n2\tblue\n"),
      toolName: "Read",
      input: { path: "colors.tsv" },
    };
    expect(fileReadExcerpt(item)).toEqual({
      path: "colors.tsv",
      startLine: null,
      lines: ["1\tred", "2\tblue"],
    });
  });

  it("keeps an EOF marker that belongs to an unnumbered file read", () => {
    const item = {
      ...toolItem("intro\n\n(End of file - total 50 lines)\n\nmore markdown text after example"),
      toolName: "read",
      input: { path: "/repo/docs.md" },
    };
    expect(fileReadExcerpt(item)).toEqual({
      path: "/repo/docs.md",
      startLine: null,
      lines: [
        "intro",
        "",
        "(End of file - total 50 lines)",
        "",
        "more markdown text after example",
      ],
    });
  });

  it("keeps a system reminder after the EOF footer as a note", () => {
    const note = "<system-reminder>\nProject instructions\n</system-reminder>";
    const item = {
      ...toolItem("1:   const rows = [\n2:\n3: \t];\n\n(End of file - total 3 lines)\n\n" + note),
      toolName: "read",
      input: { filePath: path },
    };
    expect(fileReadExcerpt(item)).toEqual({ ...excerpt, startLine: null, note });
  });

  it("removes line prefixes from OpenCode reads without an EOF footer", () => {
    const item = {
      ...toolItem("1: hello\n2: </content> literal\n3: world"),
      toolName: "read",
      input: { filePath: path },
    };
    expect(fileReadExcerpt({ ...item, nativeItemRef: openCodeRef })).toEqual({
      path,
      startLine: null,
      lines: ["hello", "</content> literal", "world"],
    });
    expect(fileReadExcerpt(item)?.lines).toEqual(["1: hello", "2: </content> literal", "3: world"]);
  });

  it("omits startLine for an empty file read", () => {
    const output = {
      type: "text",
      file: { filePath: path, content: "", startLine: 1, numLines: 0, totalLines: 10 },
    };
    expect(
      fileReadExcerpt({ ...toolItem(output), toolName: "Read", input: { file_path: path } }),
    ).toEqual({ path, startLine: null, lines: [] });
  });

  it.each([
    `Read file ${path}, lines 21-23\n21: first\n23: third`,
    `Read file ${path}, lines 21-22\n21: first\n22: second\nOutput truncated`,
    "The file could not be read.",
  ])("keeps unrecognized output available as text: %j", (output) => {
    const item = toolItem(output);
    expect(fileReadExcerpt(item)).toBeNull();
  });
});

describe("tool image output parsing", () => {
  it.each(["image-only", "summary", "json"] as const)(
    "keeps structured fields beside %s content",
    (shape) => {
      const content = [
        { type: "image", mimeType: "image/png" },
        ...(shape === "image-only"
          ? []
          : [{ type: "text", text: shape === "summary" ? "Sunny" : '{"temp":21}' }]),
      ];
      for (const structuredContent of [
        { temp: 21 },
        { type: "text", text: "Sunny", temp: 21 },
        { content: [{ type: "text", text: "Sunny" }], temp: 21 },
      ]) {
        const item = toolItem({ structuredContent, content });
        expect(turnItemOutputText(item)).toBe(JSON.stringify(structuredContent, null, 2));
        expect(turnItemOutputImages(item)).toHaveLength(1);
      }
      for (const structuredContent of [null, {}, [], "", undefined]) {
        expect(turnItemOutputText(toolItem({ structuredContent, content }))).toBe(
          shape === "image-only" ? null : shape === "summary" ? "Sunny" : '{\n  "temp": 21\n}',
        );
        expect(
          turnItemOutputText(
            toolItem({ structuredContent, content: [{ type: "text", text: "   " }] }),
          ),
        ).toBeNull();
      }
      const unrecognized = {
        structuredContent: null,
        content: [{ type: "audio", data: "abc" }],
      };
      expect(turnItemOutputText(toolItem(unrecognized))).toBe(
        JSON.stringify(unrecognized, null, 2),
      );
      expect(
        turnItemOutputText(
          toolItem({
            content: [{ type: "text", text: "File contents" }],
            structuredContent: { path: "read.ts", ready: true },
          }),
        ),
      ).toBe("File contents");
    },
  );
});

describe("tool text output formatting", () => {
  it("shows a Claude MCP result's JSON text once when the envelope includes metadata", () => {
    const payload = { projects: [{ id: "project-1", title: "Example" }], nextCursor: 20 };
    const output = {
      content: JSON.stringify(payload),
      _meta: { "io.modelcontextprotocol/serverInfo": { name: "Onicode", version: "0.1.14" } },
      structuredContent: payload,
    };
    expect(turnItemOutputText(toolItem(output))).toBe(JSON.stringify(payload, null, 2));
  });

  it.each([
    '{"id":1234567890123456789,"name":"x"}',
    '{"id":1}\n{"id":-9007199254740993}',
    '{"id":9.007199254740993e15}',
    '{"id":1e309}',
    '{"ratio":1e-400}',
    '{"price":123456789012345.6789}',
    '{"ratio":0.1234567890123456789}',
    '{"reading":-0}',
    '{"reading":-0.0e9}',
  ])("keeps %j as returned when parsing would change a number", (text) => {
    expect(turnItemOutputText(toolItem({ content: [{ type: "text", text }] }))).toBe(text);
  });
});

describe("ACP tool call content output", () => {
  it("shows the text of ACP content entries, not their JSON", () => {
    // ACP agents report a tool's result as content entries; the adapter stores them when no rawOutput is sent.
    const output = [
      { type: "content", content: { type: "text", text: "Cloud config is up to date." } },
      { type: "content", content: { type: "text", text: "2 profiles loaded." } },
    ];
    expect(turnItemOutputText(toolItem(output))).toBe(
      "Cloud config is up to date.\n2 profiles loaded.",
    );
  });
});

describe("run_code output", () => {
  const scriptItem = (output: unknown, toolName = "mcp__onicode__run_code") => ({
    ...(toolItem(output) as Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>),
    toolName,
  });
  const envelope = (fields: Record<string, unknown>) =>
    JSON.stringify({ ok: true, execId: "exec-1", ...fields });

  it("shows a script's result text and its images, not the envelope around them", () => {
    const text = '[ok · 1.25 s]\nfetching\n{\n  "count": 2\n}';
    expect(
      turnItemOutputText(
        scriptItem([
          { type: "text", text: envelope({ text }) },
          { type: "image", mimeType: "image/png" },
        ]),
      ),
    ).toBe(text);
    // agy reports ACP content entries; a background script's item holds the envelope itself.
    expect(
      turnItemOutputText(
        scriptItem([{ type: "content", content: { type: "text", text: envelope({ text }) } }]),
      ),
    ).toBe(text);
    expect(
      turnItemOutputText(
        scriptItem({ ok: true, execId: "exec-1", text, callCount: 3 }, "run_code"),
      ),
    ).toBe(text);
    // Since results are plain text: the text a provider kept, and the item with the envelope
    // under `_meta`, which never shows.
    const plain = '[ok · 1.25 s · exec-1]\nfetching\n{\n  "count": 2\n}\nImages: chart.png';
    expect(turnItemOutputText(scriptItem(plain))).toBe(plain);
    expect(
      turnItemOutputText(
        scriptItem({
          isError: true,
          content: [
            { type: "text", text: plain },
            { type: "image", mimeType: "image/png", attachmentId: "chart" },
          ],
          _meta: { "io.onicode/runCode": { ok: false, execId: "exec-1" } },
        }),
      ),
    ).toBe(plain);
  });

  it("shows a failure's text, or its error when it has none, and an older result's JSON", () => {
    const failure = "[exit 1 · 0.20 s]\nError: boom\n    at script.ts:3:9";
    expect(
      turnItemOutputText(
        scriptItem({
          content: [
            {
              type: "text",
              text: envelope({
                ok: false,
                text: failure,
                error: { code: "script_threw", message: "boom" },
              }),
            },
          ],
        }),
      ),
    ).toBe(failure);
    expect(
      turnItemOutputText(
        scriptItem([
          {
            type: "text",
            text: envelope({ ok: false, error: { code: "unavailable", message: "Stopped." } }),
          },
        ]),
      ),
    ).toBe("unavailable: Stopped.");
    expect(
      turnItemOutputText(
        scriptItem([{ type: "text", text: envelope({ text: JSON.stringify({ count: 2 }) }) }]),
      ),
    ).toBe('{\n  "count": 2\n}');
    // Another tool's envelope-shaped text stays as it was returned.
    expect(
      turnItemOutputText(
        scriptItem([{ type: "text", text: envelope({ text: "[ok · 1.00 s]" }) }], "screenshots"),
      ),
    ).toBe(JSON.stringify({ ok: true, execId: "exec-1", text: "[ok · 1.00 s]" }, null, 2));
  });
});

describe("MCP app tool output", () => {
  it("shows the tool result, not the app wrapper", () => {
    const text = "Notice\nview\tcount\n/home\t42";
    const item = toolItem({
      oniMcpApp: {
        attachmentId: "app-html",
        server: "repro",
        tool: "aggregate_rum_events",
        resourceUri: "ui://repro/dataviz",
      },
      result: { content: [{ type: "text", text }] },
    });
    expect(turnItemOutputText(item)).toBe(text);
  });
});

describe("file search output text", () => {
  function searchItem(
    results: Extract<OrchestrationV2TurnItem, { type: "file_search" }>["results"],
    title?: string,
    status: OrchestrationV2TurnItem["status"] = "completed",
  ): OrchestrationV2TurnItem {
    const {
      toolName: _toolName,
      input: _input,
      output: _output,
      ...base
    } = toolItem(null) as Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>;
    return {
      ...base,
      type: "file_search",
      pattern: "needle",
      status,
      results,
      ...(title === undefined ? {} : { title }),
    };
  }

  it("has detail only when it holds results or a pattern the row label leaves out", () => {
    expect(turnItemHasDetail(searchItem([]))).toBe(false);
    expect(turnItemHasDetail(searchItem([], "Searched needle"))).toBe(false);
    expect(turnItemHasDetail(searchItem([], "  "))).toBe(false);
    expect(turnItemHasDetail(searchItem([], "Search the source"))).toBe(true);
    expect(turnItemHasDetail(searchItem([{ fileName: "a.ts" }], "Searched needle"))).toBe(true);
  });

  it("prints matches under one heading per file", () => {
    expect(
      turnItemOutputText(
        searchItem([
          { fileName: "src/one.ts", line: 2, preview: "  const needle = 1;" },
          { fileName: "src/two.ts", line: 7, column: 3, preview: "needle()" },
          { fileName: "src/one.ts", line: 9, preview: "return needle;" },
        ]),
      ),
    ).toBe("src/one.ts\n2:   const needle = 1;\n9: return needle;\n\nsrc/two.ts\n7:3: needle()");
  });

  it("keeps a plain file list one path per line", () => {
    expect(turnItemOutputText(searchItem([{ fileName: "a.ts" }, { fileName: "b.ts" }]))).toBe(
      "a.ts\nb.ts",
    );
  });
});

describe("compacted item detail fetch predicates", () => {
  const baseFields = {
    threadId: ThreadId.make("thread"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed" as const,
    title: null,
    startedAt: null,
    completedAt: null,
    updatedAt: DateTime.makeUnsafe("2026-06-20T00:00:00.000Z"),
  };

  it("triggers detail fetch for omitted reasoning, subagent, and checkpoint items", () => {
    const compactedReasoning: OrchestrationV2TurnItem = {
      ...baseFields,
      id: TurnItemId.make("reasoning-omitted"),
      type: "reasoning",
      text: "Preview…",
      textOmitted: true,
      streaming: false,
    };
    const fullReasoning: OrchestrationV2TurnItem = {
      ...baseFields,
      id: TurnItemId.make("reasoning-full"),
      type: "reasoning",
      text: "Full reasoning",
      streaming: false,
    };
    const omittedSubagent: OrchestrationV2TurnItem = {
      ...baseFields,
      id: TurnItemId.make("subagent-omitted"),
      type: "subagent",
      subagentId: NodeId.make("node:sub"),
      origin: "app_owned",
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      childThreadId: null,
      prompt: "",
      promptOmitted: true,
      result: "Preview…",
      resultOmitted: true,
    };
    const fullSubagent: OrchestrationV2TurnItem = {
      ...baseFields,
      id: TurnItemId.make("subagent-full"),
      type: "subagent",
      subagentId: NodeId.make("node:sub-full"),
      origin: "app_owned",
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      childThreadId: null,
      prompt: "Do the task",
      result: "Done",
    };
    const omittedCheckpoint: OrchestrationV2TurnItem = {
      ...baseFields,
      id: TurnItemId.make("checkpoint-omitted"),
      type: "checkpoint",
      checkpointId: CheckpointId.make("cp-1"),
      scopeId: CheckpointScopeId.make("scope-1"),
      files: [],
      filesTotal: { count: 40, additions: 100, deletions: 20 },
      filesOmitted: true,
    };
    const fullCheckpoint: OrchestrationV2TurnItem = {
      ...baseFields,
      id: TurnItemId.make("checkpoint-full"),
      type: "checkpoint",
      checkpointId: CheckpointId.make("cp-2"),
      scopeId: CheckpointScopeId.make("scope-1"),
      files: [{ path: "src/a.ts", kind: "modified", additions: 1, deletions: 0 }],
    };

    expect(turnItemNeedsDetailFetch(compactedReasoning)).toBe(true);
    expect(turnItemHasDetail(compactedReasoning)).toBe(true);
    expect(turnItemHasDetail({ ...compactedReasoning, text: "" })).toBe(true);
    expect(turnItemNeedsDetailFetch(fullReasoning)).toBe(false);

    expect(turnItemNeedsDetailFetch(omittedSubagent)).toBe(true);
    expect(turnItemNeedsDetailFetch(fullSubagent)).toBe(false);

    expect(turnItemNeedsDetailFetch(omittedCheckpoint)).toBe(true);
    expect(turnItemNeedsDetailFetch(fullCheckpoint)).toBe(false);
  });

  it("marks childless subagents with omitted prompt or result as expandable", () => {
    const childlessSubagent: Extract<OrchestrationV2TurnItem, { type: "subagent" }> = {
      ...baseFields,
      id: TurnItemId.make("subagent-childless"),
      type: "subagent",
      subagentId: NodeId.make("node:sub-childless"),
      origin: "app_owned",
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      childThreadId: null,
      prompt: "Do the task",
      result: "Done",
    };

    expect(turnItemHasDetail(childlessSubagent)).toBe(false);
    expect(turnItemHasDetail({ ...childlessSubagent, prompt: "", promptOmitted: true })).toBe(true);
    expect(
      turnItemHasDetail({ ...childlessSubagent, result: "Preview…", resultOmitted: true }),
    ).toBe(true);
    expect(
      turnItemHasDetail({
        ...childlessSubagent,
        prompt: "",
        promptOmitted: true,
        result: "Preview…",
        resultOmitted: true,
      }),
    ).toBe(true);
    expect(
      turnItemHasDetail({
        ...childlessSubagent,
        childThreadId: ThreadId.make("child-thread"),
      }),
    ).toBe(true);
  });
});

describe("threadReadTarget", () => {
  it("resolves a pure run_code threadRead effect without falling back to input.threadId", () => {
    const sourceEnv = EnvironmentId.make("env-local");
    const runCodeItem = {
      ...toolItem({
        ok: true,
        execId: "exec-1",
        status: "completed",
        text: "done",
        effects: {
          threadRead: {
            threadId: "thread-target",
            title: "Reviewed thread",
            link: "[Reviewed thread](oni-thread://v3/env-remote/thread-target)",
          },
        },
      }),
      toolName: "mcp__onicode__run_code",
      input: { code: "await oni.threads.read({ threadId: 'thread-target' })", threadId: "ignored" },
      codeModeSummary: {
        actions: [{ kind: "oni_op", op: "oni.threads.read", tool: "oni_thread_read" }],
        totalActions: 1,
      },
    };
    expect(threadReadTarget(runCodeItem, sourceEnv)).toEqual({
      ref: {
        environmentId: EnvironmentId.make("env-remote"),
        threadId: ThreadId.make("thread-target"),
      },
      title: "Reviewed thread",
    });

    const withoutEffect = {
      ...runCodeItem,
      output: { ok: true, execId: "exec-2", status: "completed", text: "done" },
    };
    expect(threadReadTarget(withoutEffect, sourceEnv)).toBeNull();

    // Explicit titles, mixed ops, incidental returns, and missing summaries must not be relabeled.
    expect(
      threadReadTarget(
        {
          ...runCodeItem,
          codeModeSummary: {
            ...runCodeItem.codeModeSummary,
            title: "Audit thread",
            explicitTitle: true,
          },
        },
        sourceEnv,
      ),
    ).toBeNull();
    expect(
      threadReadTarget(
        {
          ...runCodeItem,
          codeModeSummary: {
            actions: [
              { kind: "oni_op", op: "oni.threads.read", tool: "oni_thread_read" },
              { kind: "oni_op", op: "oni.pullRequests.read", tool: "pull_request_read" },
            ],
            totalActions: 2,
          },
        },
        sourceEnv,
      ),
    ).toBeNull();
    expect(
      threadReadTarget(
        {
          ...runCodeItem,
          codeModeSummary: { actions: [{ kind: "shell", op: "Bun.$" }], totalActions: 1 },
        },
        sourceEnv,
      ),
    ).toBeNull();
    expect(threadReadTarget({ ...runCodeItem, codeModeSummary: undefined }, sourceEnv)).toBeNull();
  });
});
