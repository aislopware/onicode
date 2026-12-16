import { RUN_CODE_META_KEY } from "@onicode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  commandIndicatesFailure,
  compactDynamicToolOutput,
  compactOniMcpToolOutput,
  htmlRendersFromToolItem,
  memorySavedOfToolOutput,
  mcpToolResultOutput,
  omitToolOutputImageData,
  previewRecordingIdFromToolItem,
  readRunCodeEnvelope,
  runCodeItemOutput,
  runCodeItemStatus,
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
      ` \t\n${json}`,
      JSON.stringify(json),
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
      error: { code: "internal", message: "Boom.", reason: "script_threw" },
    });
    expect(compactDynamicToolOutput(failed, "run_code")).toEqual({ isError: true });
    expect(
      sentMessageFromToolItem({ toolName: "mcp__onicode__run_code", output: failed }),
    ).toBeUndefined();
    // A stopped script is interrupted rather than failed, so wire compaction omits isError
    // and never reads a returned value from its text.
    const stopped = envelope({
      ok: false,
      text: JSON.stringify({ sentMessage: "Draft", id: "thread-rec-1" }),
      error: { code: "unavailable", message: "Stopped.", reason: "stopped" },
    });
    expect(compactDynamicToolOutput(stopped, "run_code")).toBeUndefined();
    expect(
      sentMessageFromToolItem({ toolName: "mcp__onicode__run_code", output: stopped }),
    ).toBeUndefined();
    expect(
      previewRecordingIdFromToolItem({ toolName: "onicode.run_code", output: stopped }),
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

    // A stopped script never sets isError: true on its item output or compacted wire output.
    const stoppedText = "[stopped · 0.10 s · exec-stop-1]\nStopped.";
    const stoppedItem = runCodeItemOutput(stoppedText, {
      ok: false,
      execId: "exec-stop-1",
      error: { code: "unavailable", message: "Stopped.", reason: "stopped" },
    });
    expect(stoppedItem).not.toHaveProperty("isError");
    expect(compactDynamicToolOutput(stoppedItem)).toBeUndefined();
    expect(compactDynamicToolOutput(stoppedItem, "run_code")).toBeUndefined();
    // Even if provider output carried isError: true or only a stopped header, stopped stays non-error.
    const stoppedHeaderItem = runCodeItemOutput(
      { isError: true, content: [{ type: "text", text: stoppedText }] },
      { ok: false, execId: "exec-stop-1" },
    );
    expect(stoppedHeaderItem).not.toHaveProperty("isError");
    expect(compactDynamicToolOutput(stoppedHeaderItem, "run_code")).toBeUndefined();
    const stoppedWithMemory = runCodeItemOutput(stoppedText, {
      ok: false,
      execId: "exec-stop-2",
      memory,
      error: { code: "unavailable", message: "Stopped.", reason: "stopped" },
    });
    expect(compactDynamicToolOutput(stoppedWithMemory, "run_code")).toEqual({ memory });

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

  it("bounds parsing and envelope scanning while preserving an outer failure marker", () => {
    const oversizedJson = JSON.stringify({ threadId: "hidden", body: "😄".repeat(5_000) });
    for (const content of [
      "x".repeat(1_000_000),
      oversizedJson,
      [{ text: "a".repeat(16_370) }, { text: JSON.stringify({ threadId: "hidden" }) }],
      Array.from({ length: 33 }, () => ({ text: JSON.stringify({ threadId: "hidden" }) })),
      { content: { content: { content: { content: { threadId: "too-deep" } } } } },
    ]) {
      expect(compactDynamicToolOutput({ isError: true, content })).toEqual({ isError: true });
    }
    expect(compactDynamicToolOutput({ threadId: "known", body: "x".repeat(1_000_000) })).toEqual({
      threadId: "known",
    });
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
      "Command exited with code 1.",
      "exit with code 2",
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
      "Command exited with code 0.",
      "exit with code\n2\n",
      "243:  // A backend started while another server holds this home's lock can only exit with code 78.",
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

describe("commandIndicatesFailure", () => {
  it("reads a failure at the end of long output without an exit code", () => {
    const log = "compiling module\n".repeat(4_000);
    expect(commandIndicatesFailure({ output: `${log}<exited with exit code 1>` })).toBe(true);
    expect(commandIndicatesFailure({ output: `${log}<exited with exit code 0>` })).toBe(false);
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
});

describe("runCodeItemStatus", () => {
  it.each([
    ["ok envelope", { ok: true, execId: "exec-1" }, "completed"],
    ["detached envelope", { ok: true, execId: "exec-2", detached: true }, "completed"],
    [
      "detached awaiting approval envelope",
      { ok: true, execId: "exec-3", detached: true, awaitingApproval: true },
      "completed",
    ],
    [
      "detached waitingOn envelope",
      {
        ok: true,
        execId: "exec-4",
        detached: true,
        waitingOn: { server: "github", tool: "create_issue" },
      },
      "completed",
    ],
    ["background running envelope", { ok: true, execId: "exec-5", status: "running" }, "completed"],
    ["background queued envelope", { ok: true, execId: "exec-6", status: "queued" }, "completed"],
    [
      "stopped error envelope",
      {
        ok: false,
        execId: "exec-7",
        error: { code: "unavailable", message: "Stopped.", reason: "stopped" },
      },
      "interrupted",
    ],
    [
      "script_threw error envelope",
      {
        ok: false,
        execId: "exec-8",
        error: { code: "internal", message: "boom", reason: "script_threw" },
      },
      "failed",
    ],
    [
      "compile_error envelope",
      {
        ok: false,
        execId: "exec-9",
        error: { code: "invalid_arguments", message: "syntax", reason: "compile_error" },
      },
      "failed",
    ],
    [
      "exec_deadline timeout envelope",
      {
        ok: false,
        execId: "exec-10",
        error: { code: "unavailable", message: "Timed out.", reason: "exec_deadline" },
      },
      "failed",
    ],
    [
      "declined envelope",
      {
        ok: false,
        execId: "exec-11",
        error: { code: "permission_denied", message: "Declined.", reason: "declined" },
      },
      "failed",
    ],
    ["bare ok: false envelope without error field", { ok: false, execId: "exec-12" }, "failed"],
    [
      "wire CallToolResult with isError: false and failed _meta envelope",
      {
        isError: false,
        content: [{ type: "text", text: "[exit 1 · 0.20 s · exec-13]\nError: boom" }],
        _meta: {
          [RUN_CODE_META_KEY]: {
            ok: false,
            execId: "exec-13",
            error: { code: "internal", message: "boom", reason: "script_threw" },
          },
        },
      },
      "failed",
    ],
    [
      "minimal ok: false _meta envelope paired with stopped header text",
      {
        isError: false,
        content: [{ type: "text", text: "[stopped · 0.12 s · exec-14]\nStopped." }],
        _meta: { [RUN_CODE_META_KEY]: { ok: false, execId: "exec-14" } },
      },
      "interrupted",
    ],
    [
      "legacy JSON envelope inside text block (failed)",
      [
        {
          type: "text",
          text: JSON.stringify({
            ok: false,
            execId: "exec-15",
            error: { code: "internal", message: "boom", reason: "script_threw" },
          }),
        },
      ],
      "failed",
    ],
    [
      "legacy JSON envelope inside text block (stopped)",
      [
        {
          type: "text",
          text: JSON.stringify({
            ok: false,
            execId: "exec-16",
            error: { code: "unavailable", message: "Stopped.", reason: "stopped" },
          }),
        },
      ],
      "interrupted",
    ],
    ["header-only ok text", "[ok · 0.14 s · exec-17]\n42", "completed"],
    [
      "header-only detached text",
      "[running · exec-18 · detached]\nThe script runs on in the background.",
      "completed",
    ],
    [
      "header-only detached waiting on approval text",
      "[running · exec-19 · detached · waiting on approval]\nThe script has not started.",
      "completed",
    ],
    ["header-only background running text", "[running · exec-20 · background]", "completed"],
    ["header-only background queued text", "[queued · exec-21 · background]", "completed"],
    ["header-only literal detached status", "[detached · 0.10 s · exec-22]", "completed"],
    [
      "header-only stopped text with duration",
      "[stopped · 0.10 s · exec-23]\nOniError unavailable (stopped): Stopped.",
      "interrupted",
    ],
    ["header-only stopped text without duration", "[stopped · exec-24]\nStopped.", "interrupted"],
    [
      "header-only error text with duration",
      "[error · 0.10 s · exec-25]\nOniError internal: boom",
      "failed",
    ],
    ["header-only error text without duration", "[error · exec-26]\nOniError denied", "failed"],
    [
      "header-only timed out text",
      "[timed out · 30.00 s · exec-27]\nOniError timeout (exec_deadline): Timed out.",
      "failed",
    ],
    ["header-only timeout text", "[timeout · 30.00 s · exec-28]\nTimed out.", "failed"],
    ["header-only non-zero exit text", "[exit 1 · 0.20 s · exec-29]\nError: boom", "failed"],
    ["header-only signal text", "[SIGTERM · 0.20 s · exec-30]\nKilled", "failed"],
    [
      "header-only text inside content array",
      [{ type: "text", text: "[exit 2 · 0.05 s · exec-31]\nError: nope" }],
      "failed",
    ],
    [
      "header-only text inside ACP content block",
      {
        type: "content",
        content: { type: "text", text: "[stopped · 0.05 s · exec-32]\nStopped." },
      },
      "interrupted",
    ],
    [
      "header-only text inside nested text block",
      { content: [{ text: { text: "[error · 0.05 s · exec-33]\nboom" } }] },
      "failed",
    ],
    [
      "header-only text inside result fallback",
      { result: { content: [{ type: "text", text: "[exit 1 · 0.05 s · exec-34]\nError: boom" }] } },
      "failed",
    ],
    [
      "header-only stopped text inside result string fallback",
      { error: "Stopped.", result: "[stopped · 0.05 s · exec-35]\nStopped." },
      "interrupted",
    ],
    [
      "header-only text inside structuredContent when content has only images",
      {
        content: [{ type: "image", mimeType: "image/png", data: "AAAA" }],
        structuredContent: { text: "[exit 1 · 0.05 s · exec-36]\nError: boom" },
      },
      "failed",
    ],
    [
      "header-only stopped text inside structuredContent fallback when content is empty",
      { content: [], structuredContent: "[stopped · 0.05 s · exec-37]\nStopped." },
      "interrupted",
    ],
    [
      "ACP uppercase Text wrapper around serialized CallToolResult with _meta",
      {
        type: "Text",
        text: JSON.stringify({
          content: [{ type: "text", text: "[exit 1 · 0.10 s · exec-38]\nError: boom" }],
          _meta: {
            "io.onicode/runCode": {
              ok: false,
              execId: "exec-38",
              error: { code: "script_error" },
            },
          },
          isError: false,
        }),
      },
      "failed",
    ],
    [
      "ACP uppercase Text wrapper around serialized CallToolResult with stopped header only",
      {
        type: "Text",
        text: JSON.stringify({
          content: [{ type: "text", text: "[stopped · 0.10 s · exec-39]\nStopped." }],
          isError: false,
        }),
      },
      "interrupted",
    ],
    ["legacy header without execId (ok)", "[ok · 0.20 s]\n1", "completed"],
    ["legacy header without execId (stopped)", "[stopped · 0.20 s]\nStopped.", "interrupted"],
    ["legacy header without execId (exit 1)", "[exit 1 · 0.20 s]\nError: boom", "failed"],
    ["legacy header without execId (error)", "[error · 0.20 s]\nboom", "failed"],
    ["undefined output", undefined, undefined],
    ["null output", null, undefined],
    ["empty string", "", undefined],
    ["plain non-header text", "User rejected tool use", undefined],
    ["compacted isError without envelope", { isError: true }, undefined],
    ["non-envelope object with ok: false", { ok: false }, undefined],
    ["malformed JSON string", "{not valid json", undefined],
  ] as const)("maps %s to %s", (_label, input, expected) => {
    expect(runCodeItemStatus(input)).toBe(expected);
  });
});

describe("RunCodeEffects projection", () => {
  it("projects envelope effects into compactDynamicToolOutput and htmlRendersFromToolItem", () => {
    const htmlPage = {
      attachmentId: "thread-1-page-1",
      title: "Latency chart",
      height: 360,
    };
    const item = runCodeItemOutput('[ok · 0.30 s · exec-effects-1]\n"done"', {
      ok: true,
      execId: "exec-effects-1",
      returned: true,
      effects: {
        delegated: [
          { taskId: "task-1", childThreadId: "child-1", mode: "async" },
          { taskId: "task-2", childThreadId: "child-2", mode: "wait" },
        ],
        onlyDelegation: false,
        htmlRenders: [htmlPage],
        threadRead: { threadId: "thread-42", title: "Release prep" },
        prOutcome: { created: false, state: "open" },
      },
    });

    const compact = compactDynamicToolOutput(item, "mcp__onicode__run_code");
    expect(compact).toMatchObject({
      delegatedTaskIds: ["task-1", "task-2"],
      htmlRender: htmlPage,
      htmlRenders: [htmlPage],
      thread: { threadId: "thread-42", title: "Release prep" },
      created: false,
      state: "open",
    });
    expect(compact?.onlyDelegation).toBeUndefined();
    expect(compactDynamicToolOutput(compact, "mcp__onicode__run_code")).toEqual(compact);
    expect(htmlRendersFromToolItem({ toolName: "run_code", output: item })).toEqual([htmlPage]);
    expect(htmlRendersFromToolItem({ toolName: "run_code", output: compact })).toEqual([htmlPage]);
  });

  it("retains multiple htmlRenders even when the script returns a different value", () => {
    const page1 = { attachmentId: "att-1", title: "Before", height: 240 };
    const page2 = { attachmentId: "att-2", title: "After", height: 320 };
    const item = runCodeItemOutput('[ok · 0.40 s · exec-effects-2]\n{"summary":"rendered 2"}', {
      ok: true,
      execId: "exec-effects-2",
      returned: true,
      effects: {
        htmlRenders: [page1, page2],
      },
    });
    const compact = compactDynamicToolOutput(item, "run_code");
    expect(htmlRendersFromToolItem({ toolName: "run_code", output: compact })).toEqual([
      page1,
      page2,
    ]);
  });

  it("preserves prOutcomeOp idempotently across re-compaction while suppressing stray return state", () => {
    const updateThenRead = runCodeItemOutput(
      '[ok · 0.25 s · exec-pr-1]\n{"state":"open","created":false}',
      {
        ok: true,
        execId: "exec-pr-1",
        returned: true,
        effects: { prOutcome: { op: "oni.pullRequests.update" } },
      },
    );
    const compactedUpdate = compactDynamicToolOutput(updateThenRead, "mcp__onicode__run_code");
    expect(compactedUpdate).toEqual({ prOutcomeOp: "oni.pullRequests.update" });
    expect(compactDynamicToolOutput(compactedUpdate, "mcp__onicode__run_code")).toEqual(
      compactedUpdate,
    );

    const closed = runCodeItemOutput('[ok · 0.25 s · exec-pr-2]\n{"state":"closed"}', {
      ok: true,
      execId: "exec-pr-2",
      returned: true,
      effects: { prOutcome: { op: "oni.pullRequests.update", state: "closed" } },
    });
    const compactedClosed = compactDynamicToolOutput(closed, "mcp__onicode__run_code");
    expect(compactedClosed).toEqual({ prOutcomeOp: "oni.pullRequests.update", state: "closed" });
    expect(compactDynamicToolOutput(compactedClosed, "mcp__onicode__run_code")).toEqual(
      compactedClosed,
    );
  });
});
