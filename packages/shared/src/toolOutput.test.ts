import { RUN_CODE_META_KEY } from "@onicode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  compactDynamicToolOutput,
  compactOniMcpToolOutput,
  MAX_TOOL_OUTPUT_IMAGES,
  memorySavedOfToolOutput,
  mcpToolResultOutput,
  omitToolOutputImageData,
  previewRecordingIdFromToolItem,
  readRunCodeEnvelope,
  runCodeItemOutput,
  SEND_TO_USER_MAX_LENGTH,
  sentMessageFromToolItem,
  toolOutputImages,
  toolOutputIndicatesFailure,
} from "./toolOutput.ts";

describe("compactDynamicToolOutput", () => {
  it("extracts IDs through the MCP result envelopes used by Onicode summaries", () => {
    const metadata = { threadId: "thread-1", messageId: "message-1" };
    const json = JSON.stringify({ ...metadata, response: "Private response body" });
    for (const value of [
      { ...metadata, response: "Private response body" },
      { structuredContent: JSON.parse(json), content: "Ignored alternative body" },
      [{ type: "text", text: json }],
      { content: [{ text: { text: json } }], isError: false },
      json,
    ]) {
      expect(compactDynamicToolOutput(value)).toEqual(metadata);
    }
  });

  it("keeps a send_to_user message up to its limit, even in 3-byte characters", () => {
    const longest = "界".repeat(SEND_TO_USER_MAX_LENGTH);
    for (const sentMessage of ["Draft:\n\n> Hi Sam,", longest]) {
      const json = JSON.stringify({ sentMessage, message: "Shown to the user." });
      expect(compactDynamicToolOutput([{ type: "text", text: json }])).toEqual({ sentMessage });
    }
    expect(compactDynamicToolOutput({ sentMessage: `${longest}界` })).toBeUndefined();
    // OpenCode 2 Code Mode reports a script's nested send_to_user call as one `execute` item.
    const output = JSON.stringify({ sentMessage: "Draft", message: "Shown to the user." });
    expect(sentMessageFromToolItem({ toolName: "execute", output })).toBe("Draft");
    expect(compactOniMcpToolOutput("onicode.send_to_user", output)).toEqual({
      sentMessage: "Draft",
    });
    expect(
      compactOniMcpToolOutput("onicode.preview_recording_stop", {
        structuredContent: { id: "thread-rec-1", path: "/tmp/rec.webm" },
      }),
    ).toEqual({ id: "thread-rec-1" });
    expect(
      compactOniMcpToolOutput("onicode.preview_recording_stop", { isError: true, id: "ignored" }),
    ).toEqual({ isError: true });
    expect(compactOniMcpToolOutput("other.send_to_user", output)).toBeUndefined();
  });

  it("reads a run_code script's returned result, and its ok: false as the failure", () => {
    const envelope = (fields: Record<string, unknown>) => [
      { type: "text", text: JSON.stringify({ execId: "exec-1", ...fields }) },
    ];
    const returned = envelope({
      ok: true,
      text: JSON.stringify({ sentMessage: "Draft", id: "thread-rec-1" }),
    });
    expect(sentMessageFromToolItem({ toolName: "mcp__onicode__run_code", output: returned })).toBe(
      "Draft",
    );
    expect(previewRecordingIdFromToolItem({ toolName: "onicode.run_code", output: returned })).toBe(
      "thread-rec-1",
    );
    const failed = envelope({
      ok: false,
      error: { code: "unavailable", message: "Stopped.", reason: "stopped" },
    });
    expect(compactDynamicToolOutput(failed, "run_code")).toEqual({ isError: true });
    expect(
      sentMessageFromToolItem({ toolName: "mcp__onicode__run_code", output: failed }),
    ).toBeUndefined();
    // Before Bun, console output followed the value and was not JSON: nothing is read from it.
    expect(
      compactDynamicToolOutput(envelope({ ok: true, text: '"x"\n\nConsole:\nlog' }), "run_code"),
    ).toBeUndefined();

    // A Bun script's text: its status line, its output, then its value pretty-printed.
    const value = JSON.stringify(
      { sentMessage: "Sent", id: "thread-rec-2", nested: { a: [1] } },
      null,
      2,
    );
    const ran = envelope({
      ok: true,
      text: `[ok · 1.25 s]\n[info] start\n{"sentMessage":"From the log"}\ndone\n${value}`,
    });
    expect(sentMessageFromToolItem({ toolName: "mcp__onicode__run_code", output: ran })).toBe(
      "Sent",
    );
    expect(previewRecordingIdFromToolItem({ toolName: "onicode.run_code", output: ran })).toBe(
      "thread-rec-2",
    );
    for (const text of [
      "[ok · 0.20 s]\nonly output",
      "[ok · 0.20 s]",
      '[ok · 0.20 s]\n{"sentMessage":"Logged"}\na string value',
    ]) {
      expect(compactDynamicToolOutput(envelope({ ok: true, text }), "run_code")).toBeUndefined();
    }
    expect(
      compactDynamicToolOutput(
        envelope({
          ok: false,
          text: `[exit 1 · 0.20 s]\n${value}\nError: boom\n    at script.ts:3:9`,
          error: { code: "script_threw", message: "boom" },
        }),
        "run_code",
      ),
    ).toEqual({ isError: true });
  });

  it("reads a plain run_code result by its _meta envelope, else by its header", () => {
    const value = JSON.stringify({ sentMessage: "Sent", id: "thread-rec-3" }, null, 2);
    const text = `[ok · 0.14 s · exec-1]\n[info] start\n{"sentMessage":"From the log"}\n${value}\nImages: chart.png\nMemory saved: ci (global)`;
    const memory = [{ scope: "global", name: "ci", revisionId: "r-3" }];
    // The CallToolResult, as Onicode's MCP server captures it.
    const result = {
      content: [{ type: "text", text }],
      _meta: { [RUN_CODE_META_KEY]: { ok: true, execId: "exec-1", text, memory, returned: true } },
    };
    expect(compactDynamicToolOutput(result, "run_code")).toEqual({
      sentMessage: "Sent",
      memory: [{ scope: "global", name: "ci", revisionId: "r-3" }],
    });
    // A script that returned nothing: its last printed JSON is only output.
    const logged = {
      ...result,
      _meta: { [RUN_CODE_META_KEY]: { ok: true, execId: "exec-1", text, memory } },
    };
    expect(compactDynamicToolOutput(logged, "run_code")).toEqual({
      memory: [{ scope: "global", name: "ci", revisionId: "r-3" }],
    });
    // The turn item: the envelope without its text, every image, and the failure flagged for
    // readers that do not know the tool.
    const image = {
      type: "image" as const,
      mimeType: "image/png",
      attachmentId: "thread-1-shot",
      name: "chart.png",
      sizeBytes: 4,
      data: "iVBORw0KGgo=",
    };
    const item = runCodeItemOutput(
      [
        { type: "text", text },
        { type: "image", mimeType: "image/png", data: "AAAA" },
      ],
      { ok: true, execId: "exec-1", memory, images: [image], returned: true },
    );
    expect(toolOutputImages(item)).toEqual([
      { mimeType: "image/png", data: "iVBORw0KGgo=", attachmentId: "thread-1-shot" },
    ]);
    expect(readRunCodeEnvelope(item)).toEqual({
      ok: true,
      execId: "exec-1",
      memory,
      returned: true,
      images: [
        {
          type: "image",
          mimeType: "image/png",
          attachmentId: "thread-1-shot",
          name: "chart.png",
          sizeBytes: 4,
        },
      ],
    });
    expect(sentMessageFromToolItem({ toolName: "mcp__onicode__run_code", output: item })).toBe(
      "Sent",
    );
    expect(memorySavedOfToolOutput(compactDynamicToolOutput(item, "run_code"))).toEqual(memory);
    const failedText = "[exit 1 · 0.20 s · exec-2]\nError: boom\n    at script.ts:3:9";
    const failedItem = runCodeItemOutput(failedText, { ok: false, execId: "exec-2" });
    expect(compactDynamicToolOutput(failedItem)).toEqual({ isError: true });

    // A provider that kept only the text: the header says whether it failed and which exec ran.
    expect(sentMessageFromToolItem({ toolName: "onicode.run_code", output: text })).toBe("Sent");
    expect(previewRecordingIdFromToolItem({ toolName: "onicode.run_code", output: text })).toBe(
      "thread-rec-3",
    );
    expect(compactDynamicToolOutput([{ type: "text", text: failedText }], "run_code")).toEqual({
      isError: true,
    });
    expect(readRunCodeEnvelope(failedText)).toEqual({
      ok: false,
      execId: "exec-2",
      text: failedText,
    });
    const detached = "[running · exec-3 · detached · waiting on github.create_issue]";
    expect(readRunCodeEnvelope([{ type: "text", text: detached }])).toEqual({
      ok: true,
      execId: "exec-3",
      text: detached,
      detached: true,
      waitingOn: { server: "github", tool: "create_issue" },
    });
    const awaiting =
      "[running · exec-6 · detached · waiting on approval]\nThe script has not started.";
    expect(readRunCodeEnvelope(awaiting)).toEqual({
      ok: true,
      execId: "exec-6",
      text: awaiting,
      detached: true,
      awaitingApproval: true,
    });
    expect(compactDynamicToolOutput(awaiting, "run_code")).toBeUndefined();
    expect(readRunCodeEnvelope("[queued · exec-4 · background]")).toMatchObject({
      ok: true,
      status: "queued",
    });
    // A one-line value, and an empty object, end where they open.
    expect(
      compactDynamicToolOutput(`[ok · 0.10 s · exec-5]\n{}\nImages: a.png`, "run_code"),
    ).toBeUndefined();
    expect(readRunCodeEnvelope("[ok · 0.10 s]\nan older status line")).toBeUndefined();
  });

  it("keeps the memory notes a save, an update or a script wrote, and nothing else's", () => {
    const result = (structuredContent: Record<string, unknown>, isError = false) => ({
      structuredContent,
      isError,
    });
    const created = { scope: "repo:github.com/acme/app", name: "terse", created: true };
    const save = compactDynamicToolOutput(result(created), "mcp__onicode__oni_memory_save");
    expect(save).toEqual({ created: true, memory: [{ scope: created.scope, name: "terse" }] });
    expect(
      compactDynamicToolOutput(
        result({ ...created, created: false, revisionId: "r-1" }),
        "onicode.oni_memory_update",
      )?.memory,
    ).toEqual([{ scope: created.scope, name: "terse", revisionId: "r-1" }]);
    expect(compactDynamicToolOutput(result(created, true), "oni_memory_save")?.memory).toBe(
      undefined,
    );
    // A delete and any other tool's scope and name are no save.
    expect(compactDynamicToolOutput(result(created), "oni_memory_delete")?.memory).toBe(undefined);
    expect(compactDynamicToolOutput(result(created), "oni_thread_read")?.memory).toBe(undefined);

    // A script that saved and then failed still lists what it saved.
    const script = compactDynamicToolOutput(
      [
        {
          type: "text",
          text: JSON.stringify({
            ok: false,
            execId: "exec-1",
            error: { code: "internal", message: "Boom." },
            memory: [{ scope: "global", name: "ci", revisionId: "r-2" }],
          }),
        },
      ],
      "mcp__onicode__run_code",
    );
    expect(script).toEqual({
      isError: true,
      memory: [{ scope: "global", name: "ci", revisionId: "r-2" }],
    });
    // Clients get the compacted output and read it again.
    expect(compactDynamicToolOutput(save)).toEqual(save);
    expect(memorySavedOfToolOutput(script)).toEqual(script?.memory);
    expect(memorySavedOfToolOutput({ memory: [{ scope: "global" }] })).toEqual([]);

    // A script that returns more text than the budget re-parses still lists what it saved.
    const saved = { scope: "global", name: "ci", updatedAt: "2026-12-06T10:00:00.000Z" };
    const large = compactDynamicToolOutput(
      [
        {
          type: "text",
          text: JSON.stringify({
            ok: true,
            execId: "exec-2",
            text: JSON.stringify("a".repeat(40_000)),
            memory: [saved],
          }),
        },
      ],
      "run_code",
    );
    expect(large?.memory).toEqual([saved]);
    // Text past the budget still leaves the `_meta` envelope's notes and failure.
    expect(
      compactDynamicToolOutput(
        {
          content: [{ type: "text", text: `[error · 0.10 s · exec-5]\n${"界".repeat(30_000)}` }],
          _meta: { [RUN_CODE_META_KEY]: { ok: false, execId: "exec-5", memory: [saved] } },
        },
        "run_code",
      ),
    ).toEqual({ isError: true, memory: [saved] });
    // A value near the cap is not counted twice, once in the text that holds it.
    const near = JSON.stringify({ threadId: "thread-near", body: "a".repeat(40_000) }, null, 2);
    expect(
      compactDynamicToolOutput(
        {
          content: [{ type: "text", text: `[ok · 0.10 s · exec-6]\n${near}` }],
          _meta: { [RUN_CODE_META_KEY]: { ok: true, execId: "exec-6", returned: true } },
        },
        "run_code",
      )?.threadId,
    ).toBe("thread-near");

    // A script that only read notes and returned them saved nothing.
    const readText = JSON.stringify({ memory: [saved] });
    expect(
      compactDynamicToolOutput(
        {
          content: [{ type: "text", text: readText }],
          _meta: {
            [RUN_CODE_META_KEY]: { ok: true, execId: "exec-3", text: readText, returned: true },
          },
        },
        "run_code",
      )?.memory,
    ).toBe(undefined);
  });

  it("keeps nested thread identity and scalar task IDs without result bodies", () => {
    const output = {
      thread: { threadId: "thread-1", messages: ["Private message"] },
      taskId: "task-1",
      scheduledTaskId: "scheduled-1",
      status: "failed",
      summary: "A child failed; the tool itself succeeded.",
      unlinked: [{ repository: "acme/app", state: "merged", numbers: [1] }],
      unlinkedCount: 1,
      linkedCount: 2,
    };
    expect(compactDynamicToolOutput(output)).toEqual({
      thread: { threadId: "thread-1" },
      taskId: "task-1",
      scheduledTaskId: "scheduled-1",
      linkedCount: 2,
      unlinkedCount: 1,
    });
    expect(output.thread.messages).toEqual(["Private message"]);
    // What the plugin and skill work-log summaries read.
    expect(
      compactDynamicToolOutput({ status: "declined", plugin: { id: "acme", name: "Acme" } }),
    ).toEqual({ status: "declined", plugin: { id: "acme" } });
    expect(compactDynamicToolOutput({ status: "unchanged" })).toEqual({ status: "unchanged" });
    expect(compactDynamicToolOutput({ installed: ["deploy", "review"] })).toEqual({
      installed: ["deploy", "review"],
    });
    expect(compactDynamicToolOutput({ applied: true, files: ["SKILL.md"] })).toEqual({
      applied: true,
    });
  });

  it("keeps explicit envelope failure while dropping error text and arbitrary output", () => {
    for (const failure of [
      { isError: true },
      { is_error: true },
      { _tag: "OrchestratorMcpFailure" },
      { error: { message: "Private error" } },
    ]) {
      expect(
        compactDynamicToolOutput({
          ...failure,
          structuredContent: { threadId: "thread-1", error: "Private details" },
        }),
      ).toEqual({ isError: true, threadId: "thread-1" });
    }
    expect(compactDynamicToolOutput("Private plain text")).toBeUndefined();
    expect(compactDynamicToolOutput({ result: { body: "Private result" } })).toBeUndefined();
  });

  it("uses the first result data but combines explicit failure flags across content blocks", () => {
    expect(
      compactDynamicToolOutput([
        { text: JSON.stringify({ threadId: "first" }) },
        { text: JSON.stringify({ threadId: "second", isError: true, error: "Private error" }) },
      ]),
    ).toEqual({ threadId: "first", isError: true });
    expect(
      compactDynamicToolOutput([{ text: "{}" }, { text: JSON.stringify({ threadId: "second" }) }]),
    ).toBeUndefined();
  });

  it("keeps complete thread creation batches and rollback markers without row bodies", () => {
    expect(
      compactDynamicToolOutput({
        threads: [
          { threadId: "created", status: "running", messages: ["Private message"] },
          { threadId: "reverted", status: "rolled_back", error: "Private error" },
          { status: "rolled_back" },
        ],
      }),
    ).toEqual({
      threads: [
        { threadId: "created" },
        { threadId: "reverted", status: "rolled_back" },
        { status: "rolled_back" },
      ],
    });
    expect(compactDynamicToolOutput({ threadId: "reverted", status: "rolled_back" })).toEqual({
      threadId: "reverted",
      status: "rolled_back",
    });
    expect(compactDynamicToolOutput({ threads: [] })).toEqual({ threads: [] });
  });

  it("omits incomplete or oversized creation evidence instead of returning a partial count", () => {
    for (const threads of [
      [{ threadId: "known" }, { title: "No confirmed ID" }],
      Array.from({ length: 101 }, (_, index) => ({ threadId: `thread-${index}` })),
      Array.from({ length: 100 }, (_, index) => ({ threadId: `${index}`.padEnd(256, "x") })),
      [{ threadId: "x".repeat(257) }],
    ]) {
      expect(
        compactDynamicToolOutput({
          threadId: "must-not-be-counted-as-one",
          status: "rolled_back",
          taskId: "task-1",
          threads,
        }),
      ).toEqual({ taskId: "task-1" });
    }
    const normalBatch = {
      threads: Array.from({ length: 100 }, (_, index) => ({
        threadId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      })),
    };
    expect(compactDynamicToolOutput(normalBatch)).toEqual(normalBatch);
    expect(
      new TextEncoder().encode(JSON.stringify(compactDynamicToolOutput(normalBatch))).byteLength,
    ).toBeLessThanOrEqual(8_192);
  });

  it("bounds parsing and envelope scanning while preserving an outer failure marker", () => {
    const oversizedJson = JSON.stringify({ threadId: "hidden", body: "😄".repeat(5_000) });
    for (const content of [
      "x".repeat(1_000_000),
      oversizedJson,
      Array.from({ length: 33 }, () => ({ text: JSON.stringify({ threadId: "hidden" }) })),
      { content: { content: { content: { content: { threadId: "too-deep" } } } } },
    ]) {
      expect(compactDynamicToolOutput({ isError: true, content })).toEqual({ isError: true });
    }
    expect(compactDynamicToolOutput({ threadId: "known", body: "x".repeat(1_000_000) })).toEqual({
      threadId: "known",
    });
  });

  it("keeps pull request summary outcomes without private details", () => {
    expect(
      compactDynamicToolOutput({
        number: 42,
        url: "https://github.com/acme/app/pull/42",
        created: false,
        state: "merged",
      }),
    ).toEqual({ created: false, state: "merged" });
    expect(
      compactDynamicToolOutput({
        guides: [
          { number: 1, outcome: "started", detail: null },
          { number: 2, outcome: "failed", detail: "Private error" },
        ],
        checks: [{ name: "external", rerun: false, detail: "Private refusal" }],
      }),
    ).toEqual({
      guides: [{ outcome: "started" }, { outcome: "failed" }],
      checks: [{ rerun: false }],
    });
    expect(
      compactDynamicToolOutput({
        state: "draft",
        guides: [{ outcome: "started" }, { outcome: "unknown" }],
        checks: [{ rerun: true }, { name: "missing-rerun" }],
      }),
    ).toBeUndefined();
  });
});

describe("toolOutputIndicatesFailure", () => {
  it("preserves the command failure phrases across shells without copying the output", () => {
    for (const text of [
      "FILE NOT FOUND",
      "No files found",
      "ENOENT",
      "No such file or directory",
      "CommandNotFoundException",
      "command not found",
      "Cannot find path 'a' because it does not exist",
      "The term 'example' is not recognized",
      "is not recognized as the name of a cmdlet",
      "A parameter cannot be found that matches parameter name",
      "<exited with exit code 2>",
      "Exited with exit code 1",
      "exit code: 127",
      "clean exit first, then ExIt CoDe: 3",
    ])
      expect(toolOutputIndicatesFailure(text)).toBe(true);
  });

  it("does not mark successful exit codes or incomplete failure phrases", () => {
    for (const text of [
      "Done",
      "exit code: 0",
      "Exited with exit code 0",
      "cannot find path",
      "is not recognized",
      "exit",
      "not found",
      "the path cannot be found",
    ]) {
      expect(toolOutputIndicatesFailure(text)).toBe(false);
    }
  });
});

describe("toolOutputImages", () => {
  const mcpImage = { type: "image", data: "AAAA", mimeType: "image/png" };
  const claudeImage = {
    type: "image",
    source: { type: "base64", media_type: "image/JPEG", data: "BBBB" },
  };
  const text = { type: "text", text: "{}" };

  it("finds images in each place providers store them, in order", () => {
    expect(toolOutputImages({ content: [text, claudeImage, mcpImage] })).toEqual([
      { mimeType: "image/jpeg", data: "BBBB" },
      { mimeType: "image/png", data: "AAAA" },
    ]);
    expect(toolOutputImages([mcpImage])).toEqual([{ mimeType: "image/png", data: "AAAA" }]);
    expect(toolOutputImages(mcpImage)).toEqual([{ mimeType: "image/png", data: "AAAA" }]);
    const structuredContent = { screenshot: { mimeType: "image/png", width: 728, height: 354 } };
    const content = [text, mcpImage];
    const output = mcpToolResultOutput({ content, structuredContent });
    expect(toolOutputImages(output)).toEqual([{ mimeType: "image/png", data: "AAAA" }]);
    expect(output).toEqual({ content, structuredContent });
    expect(mcpToolResultOutput({ content: [text], structuredContent })).toBe(structuredContent);
    expect(mcpToolResultOutput({ content })).toBe(content);
    expect(mcpToolResultOutput({ content: [text], structuredContent: {} })).toEqual([text]);
    expect(mcpToolResultOutput({ content: [text], structuredContent: [] })).toEqual([text]);
  });

  it("keeps a run_code image's attachment id, also when its data is dropped", () => {
    const attached = { ...mcpImage, attachmentId: "thread-a-00000000-0000-4000-8000-000000000001" };
    expect(toolOutputImages([attached, { ...attached, data: undefined }])).toEqual([
      { mimeType: "image/png", data: "AAAA", attachmentId: attached.attachmentId },
      { mimeType: "image/png", attachmentId: attached.attachmentId },
    ]);
    expect(omitToolOutputImageData({ content: [text, attached, mcpImage] })).toEqual({
      content: [
        text,
        { type: "image", mimeType: "image/png", attachmentId: attached.attachmentId },
        { type: "image", mimeType: "image/png" },
      ],
    });
  });

  it("skips types the server must not serve inline", () => {
    expect(
      toolOutputImages([
        { ...mcpImage, mimeType: "image/svg+xml" },
        { ...mcpImage, mimeType: "text/html" },
        { type: "image", source: { type: "url", url: "https://example.com/a.png" } },
      ]),
    ).toEqual([]);
  });

  it("stops after the first few images", () => {
    const images = toolOutputImages(Array.from({ length: 10_000 }, () => mcpImage));
    expect(images).toHaveLength(MAX_TOOL_OUTPUT_IMAGES);
  });
});
