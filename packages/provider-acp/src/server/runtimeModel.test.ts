import { describe, expect, it } from "vite-plus/test";

import type * as EffectAcpSchema from "effect-acp/compat";

import {
  decideToolCallUpdateEmission,
  applyAcpAgentTerminalUpdate,
  acpContentBlockDisplayText,
  extractMcpToolCallIdentity,
  isOnicodeRunCodeRequest,
  mergeToolCallState,
  parsePermissionRequest,
  parseSessionModeState,
  parseSessionUpdateEvent,
  sessionUpdateCountsAsLoadReplayActivity,
  syntheticLoadSessionResponseFromInitialize,
  toolCallProgressLength,
  withTrackedChangedPaths,
  withTrackedPermissionToolCall,
  withUnknownChangedPaths,
  type AcpToolCallState,
} from "./runtimeModel.ts";
import { acpChangedPathsOfToolCall, acpPermissionDisposition } from "./clientPolicy.ts";

describe("AcpRuntimeModel", () => {
  it("parses session mode state from typed ACP session setup responses", () => {
    const modeState = parseSessionModeState({
      sessionId: "session-1",
      modes: {
        currentModeId: " code ",
        availableModes: [
          { id: " ask ", name: " Ask ", description: " Request approval " },
          { id: " code ", name: " Code " },
        ],
      },
      configOptions: [],
    } satisfies EffectAcpSchema.NewSessionResponse);

    expect(modeState).toEqual({
      currentModeId: "code",
      availableModes: [
        { id: "ask", name: "Ask", description: "Request approval" },
        { id: "code", name: "Code" },
      ],
    });
  });

  it("ignores Grok keepalive chunks when tracking session/load replay activity", () => {
    expect(
      sessionUpdateCountsAsLoadReplayActivity({
        sessionId: "session-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "" },
        },
      } satisfies EffectAcpSchema.SessionNotification),
    ).toBe(false);
    expect(
      sessionUpdateCountsAsLoadReplayActivity({
        _meta: { isReplay: true },
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "replay-tool",
          title: "Replay",
          kind: "search",
          status: "completed",
        },
      } satisfies EffectAcpSchema.SessionNotification),
    ).toBe(true);
  });

  it("keeps initialize mode state whose modes have null descriptions", () => {
    const response = syntheticLoadSessionResponseFromInitialize({
      protocolVersion: 1,
      _meta: {
        modeState: {
          currentModeId: "code",
          availableModes: [
            { id: "ask", name: "Ask", description: null },
            { id: "code", name: "Code", description: "Edit files", _meta: null },
          ],
          _meta: null,
        },
      },
    } satisfies EffectAcpSchema.InitializeResponse);

    expect(parseSessionModeState(response)).toEqual({
      currentModeId: "code",
      availableModes: [
        { id: "ask", name: "Ask" },
        { id: "code", name: "Code", description: "Edit files" },
      ],
    });
  });

  it("projects typed ACP tool call updates into runtime events", () => {
    const created = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tool-1",
        title: "Terminal",
        kind: "execute",
        status: "pending",
        rawInput: {
          executable: "bun",
          args: ["run", "typecheck"],
        },
        content: [
          {
            type: "content",
            content: {
              type: "text",
              text: "Running checks",
            },
          },
        ],
      },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(created.events).toEqual([
      {
        _tag: "ToolCallUpdated",
        toolCall: {
          toolCallId: "tool-1",
          kind: "execute",
          title: "Ran command",
          status: "pending",
          command: "bun run typecheck",
          detail: "bun run typecheck",
          data: {
            toolCallId: "tool-1",
            kind: "execute",
            title: "Terminal",
            command: "bun run typecheck",
            rawInput: {
              executable: "bun",
              args: ["run", "typecheck"],
            },
            content: [
              {
                type: "content",
                content: {
                  type: "text",
                  text: "Running checks",
                },
              },
            ],
          },
        },
        rawPayload: {
          sessionId: "session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tool-1",
            title: "Terminal",
            kind: "execute",
            status: "pending",
            rawInput: {
              executable: "bun",
              args: ["run", "typecheck"],
            },
            content: [
              {
                type: "content",
                content: {
                  type: "text",
                  text: "Running checks",
                },
              },
            ],
          },
        },
      },
    ]);

    const updated = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "tool-1",
        status: "completed",
        rawOutput: { exitCode: 0 },
      },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(updated.events).toHaveLength(1);
    expect(updated.events[0]?._tag).toBe("ToolCallUpdated");
    const createdEvent = created.events[0];
    const updatedEvent = updated.events[0];
    if (createdEvent?._tag === "ToolCallUpdated" && updatedEvent?._tag === "ToolCallUpdated") {
      expect(mergeToolCallState(createdEvent.toolCall, updatedEvent.toolCall)).toMatchObject({
        toolCallId: "tool-1",
        status: "completed",
        title: "Ran command",
        detail: "bun run typecheck",
        command: "bun run typecheck",
      });
    }
  });

  it("ends a tool call that ACP reports as cancelled", () => {
    const toolCall = (status: EffectAcpSchema.ToolCallStatus) => {
      const parsed = parseSessionUpdateEvent({
        sessionId: "session-1",
        update: {
          sessionUpdate: status === "in_progress" ? "tool_call" : "tool_call_update",
          toolCallId: "tool-1",
          title: "Run `sleep 60`",
          kind: "execute",
          status,
        },
      } as EffectAcpSchema.SessionNotification);
      const event = parsed.events[0];
      if (event?._tag !== "ToolCallUpdated") {
        throw new Error("expected a tool call update");
      }
      return event.toolCall;
    };

    const running = toolCall("in_progress");
    const cancelled = mergeToolCallState(running, toolCall("cancelled"));
    expect(cancelled.status).toBe("failed");
    expect(
      decideToolCallUpdateEmission({
        previous: running,
        next: cancelled,
        lastEmittedDetailLength: 0,
        skippedSinceEmit: 0,
      }).emit,
    ).toBe(true);
  });

  it("projects typed ACP plan and content updates", () => {
    const planResult = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "plan",
        entries: [
          { content: " Inspect state ", priority: "high", status: "completed" },
          { content: "", priority: "medium", status: "in_progress" },
        ],
      },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(planResult.events).toEqual([
      {
        _tag: "PlanUpdated",
        payload: {
          nativePlanId: "legacy",
          kind: "items",
          plan: [
            { step: "Inspect state", status: "completed" },
            { step: "Step 2", status: "inProgress" },
          ],
        },
        rawPayload: {
          sessionId: "session-1",
          update: {
            sessionUpdate: "plan",
            entries: [
              { content: " Inspect state ", priority: "high", status: "completed" },
              { content: "", priority: "medium", status: "in_progress" },
            ],
          },
        },
      },
    ]);

    const contentResult = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: "hello from acp",
        },
      },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(contentResult.events).toEqual([
      {
        _tag: "ContentDelta",
        text: "hello from acp",
        rawPayload: {
          sessionId: "session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: "hello from acp",
            },
          },
        },
      },
    ]);
  });

  it("keeps permission request parsing compatible with loose extension payloads", () => {
    const request = parsePermissionRequest({
      sessionId: "session-1",
      options: [
        {
          optionId: "allow-once",
          name: "Allow once",
          kind: "allow_once",
        },
      ],
      toolCall: {
        toolCallId: "tool-1",
        title: "`cat package.json`",
        kind: "execute",
        status: "pending",
        content: [
          {
            type: "content",
            content: {
              type: "text",
              text: "Not in allowlist",
            },
          },
        ],
      },
    });

    expect(request).toMatchObject({
      kind: "execute",
      detail: "cat package.json",
      toolCall: {
        toolCallId: "tool-1",
        kind: "execute",
        status: "pending",
        command: "cat package.json",
      },
    });
  });

  it("keeps an explicit permission request kind over the tracked tool call's kind", () => {
    const request = withTrackedPermissionToolCall(
      {
        sessionId: "session-1",
        options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
        toolCall: { toolCallId: "tool-1", kind: "read" },
      },
      {
        toolCallId: "tool-1",
        kind: "execute",
        data: { toolCallId: "tool-1", title: "git status", rawInput: { command: "git status" } },
      },
    );

    expect(parsePermissionRequest(request)).toMatchObject({ kind: "read", detail: "git status" });
  });

  it("extracts tracked locations and diff content for permission requests", () => {
    const options = [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }] as const;
    const tracked = withTrackedPermissionToolCall(
      {
        sessionId: "session-1",
        options,
        toolCall: { toolCallId: "edit-tracked", kind: "edit", title: "Run edit_file?" },
      },
      {
        toolCallId: "edit-tracked",
        kind: "edit",
        data: {
          toolCallId: "edit-tracked",
          locations: [{ path: "/workspace/a.ts" }],
          content: [{ type: "diff", path: "/workspace/b.ts", oldText: "a", newText: "b" }],
        },
      },
    );
    expect(parsePermissionRequest(tracked)).toMatchObject({
      kind: "edit",
      detail: "/workspace/a.ts\n/workspace/b.ts",
    });
  });

  it("names files, commands, and plain request titles instead of generic summaries in approvals", () => {
    const parse = (
      request: Partial<EffectAcpSchema.RequestPermissionRequest> & {
        readonly toolCall: EffectAcpSchema.ToolCallUpdate;
      },
    ) =>
      parsePermissionRequest({
        sessionId: "session-1",
        options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
        ...request,
      });

    expect(
      parse({
        toolCall: {
          toolCallId: "edit-1",
          kind: "edit",
          title: "Write File",
          locations: [{ path: "src/app.ts" }, { path: "src/routes.ts" }],
          content: [{ type: "diff", path: "file://src/app.ts", newText: "x".repeat(200_000) }],
        },
      }),
    ).toMatchObject({ kind: "edit", detail: "src/app.ts\nsrc/routes.ts" });

    expect(
      parse({
        toolCall: {
          toolCallId: "move-1",
          kind: "move",
          content: [
            {
              type: "diff",
              changes: [{ operation: "move", oldPath: "src/old.ts", path: "src/new.ts" }],
            },
          ],
          locations: [{ path: "src/new.ts" }],
        },
      }),
    ).toMatchObject({ kind: "move", detail: "src/old.ts -> src/new.ts" });

    expect(
      parse({
        toolCall: {
          toolCallId: "move-raw-input-with-locations",
          kind: "move",
          locations: [{ path: "src/new.ts" }],
          rawInput: { oldPath: "src/old.ts", newPath: "src/new.ts" },
        },
      }),
    ).toMatchObject({ kind: "move", detail: "src/old.ts -> src/new.ts" });

    expect(
      parse({
        toolCall: {
          toolCallId: "delete-1",
          kind: "delete",
          rawInput: { file_path: "tmp/stale.txt\r" },
        },
      }),
    ).toMatchObject({ kind: "delete", detail: "tmp/stale.txt\r" });

    expect(
      parse({
        title: "Run command",
        subject: { type: "command", command: "git status --short\r", cwd: "/repo" },
        toolCall: { toolCallId: "cmd-v2", kind: "execute", title: "Run command" },
      }),
    ).toMatchObject({ kind: "execute", detail: "git status --short\r" });

    expect(
      parse({
        toolCall: { toolCallId: "edit-title", kind: "edit", title: "Approve plan changes" },
      }),
    ).toMatchObject({ kind: "edit", detail: "Approve plan changes" });

    expect(
      parse({
        toolCall: { toolCallId: "cmd-title", kind: "execute", title: "node analyze.mjs" },
      }),
    ).toMatchObject({ kind: "execute", detail: "node analyze.mjs" });

    expect(
      parse({
        toolCall: { toolCallId: "read-1", kind: "read", rawInput: { filename: "notes.md" } },
      }),
    ).toMatchObject({ kind: "read", detail: "Read notes.md" });

    expect(
      parse({
        toolCall: { toolCallId: "read-edges", kind: "read", rawInput: { filename: " notes.md " } },
      }),
    ).toMatchObject({ kind: "read", detail: "Read  notes.md " });

    expect(
      parse({
        toolCall: {
          toolCallId: "read-specific-title",
          kind: "read",
          title: "Read the first 20 lines of notes.md",
          rawInput: { filename: "notes.md" },
        },
      }),
    ).toMatchObject({ kind: "read", detail: "Read the first 20 lines of notes.md" });

    expect(
      parse({
        toolCall: {
          toolCallId: "read-generic-title",
          kind: "read",
          title: "Read File",
          rawInput: { filename: "notes.md" },
        },
      }),
    ).toMatchObject({ kind: "read", detail: "Read notes.md" });

    expect(
      parse({
        toolCall: {
          toolCallId: "read-short-path-generic-title",
          kind: "read",
          title: "Read File",
          rawInput: { filename: "a" },
        },
      }),
    ).toMatchObject({ kind: "read", detail: "Read a" });

    expect(
      parse({
        toolCall: {
          toolCallId: "read-named-read-generic-title",
          kind: "read",
          title: "Read File",
          rawInput: { filename: "Read" },
        },
      }),
    ).toMatchObject({ kind: "read", detail: "Read Read" });

    expect(
      parse({
        toolCall: {
          toolCallId: "read-named-file-generic-title",
          kind: "read",
          title: "read file",
          rawInput: { filename: "file" },
        },
      }),
    ).toMatchObject({ kind: "read", detail: "Read file" });

    expect(
      parse({
        toolCall: {
          toolCallId: "read-edges-titled",
          kind: "read",
          title: "Read notes.md",
          rawInput: { filename: " notes.md " },
        },
      }),
    ).toMatchObject({ kind: "read", detail: "Read  notes.md " });

    expect(
      parse({
        toolCall: {
          toolCallId: "read-multi-paths",
          kind: "read",
          title: "Read the first 20 lines of notes.md",
          locations: [{ path: "notes.md" }, { path: "secret.env" }],
        },
      }),
    ).toMatchObject({ kind: "read", detail: "Read notes.md\nRead secret.env" });

    expect(
      parse({
        toolCall: {
          toolCallId: "search-1",
          kind: "search",
          rawInput: { query: "needle", path: "/repo/src" },
        },
      }),
    ).toMatchObject({ kind: "search", detail: "Searched needle in src" });

    expect(
      parse({
        toolCall: { toolCallId: "blank-cmd", kind: "execute", rawInput: { command: " \r\n" } },
      }),
    ).toMatchObject({ kind: "execute", detail: "Ran command" });
  });

  it("carries tracked edit kind, locations, content, and rawInput into omitted permission fields", () => {
    const tracked: AcpToolCallState = {
      toolCallId: "tool-1",
      kind: "edit",
      data: {
        toolCallId: "tool-1",
        title: "Write File",
        locations: [{ path: "/repo/probe.txt" }],
        rawInput: { path: "/repo/probe.txt", text: "hello" },
      },
    };
    const merged = withTrackedPermissionToolCall(
      {
        sessionId: "session-1",
        options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
        toolCall: { toolCallId: "tool-1", title: "Write File", rawInput: {} },
      },
      tracked,
    );
    expect(parsePermissionRequest(merged)).toMatchObject({
      kind: "edit",
      detail: "/repo/probe.txt",
    });

    const cleared = withTrackedPermissionToolCall(
      {
        sessionId: "session-1",
        options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
        toolCall: {
          toolCallId: "tool-1",
          title: "Approve plan changes",
          kind: null,
          locations: null,
          rawInput: null,
        },
      },
      tracked,
    );
    expect(parsePermissionRequest(cleared)).toMatchObject({
      kind: "unknown",
      detail: "Approve plan changes",
    });

    const autoEditPolicy = { runtimeMode: "auto-accept-edits" as const, cwd: "/repo" };
    const workspaceWritePolicy = {
      runtimeMode: "full-access" as const,
      cwd: "/repo",
      sandboxPolicy: { type: "workspaceWrite" as const },
    };
    const pathOnlyEdit = (path: string): AcpToolCallState => ({
      toolCallId: "edit-1",
      kind: "edit",
      changedPaths: [path],
      data: {
        toolCallId: "edit-1",
        title: "Edit file",
        locations: [{ path }],
        content: [{ type: "diff", patch: { format: "omitted" } }],
      },
    });
    const inWorkspaceMerged = withTrackedPermissionToolCall(
      {
        sessionId: "session-1",
        options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
        toolCall: { toolCallId: "edit-1", kind: "edit" },
      },
      pathOnlyEdit("/repo/probe.txt"),
    );
    expect(acpChangedPathsOfToolCall(inWorkspaceMerged.toolCall)).toEqual(["/repo/probe.txt"]);
    expect(acpPermissionDisposition(autoEditPolicy, inWorkspaceMerged)).toBe("allow");
    expect(acpPermissionDisposition(workspaceWritePolicy, inWorkspaceMerged)).toBe("allow");

    const outOfWorkspaceMerged = withTrackedPermissionToolCall(
      {
        sessionId: "session-1",
        options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
        toolCall: { toolCallId: "edit-1", kind: "edit" },
      },
      pathOnlyEdit("/outside/secret.txt"),
    );
    expect(acpPermissionDisposition(autoEditPolicy, outOfWorkspaceMerged)).toBe("ask");
    expect(acpPermissionDisposition(workspaceWritePolicy, outOfWorkspaceMerged)).toBe("deny");

    const directOmittedDiff = withTrackedPermissionToolCall(
      {
        sessionId: "session-1",
        options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
        toolCall: {
          toolCallId: "edit-1",
          kind: "edit",
          content: [
            {
              type: "diff",
              patch: { format: "omitted" },
            } as unknown as EffectAcpSchema.ToolCallContent,
          ],
        },
      },
      pathOnlyEdit("/repo/probe.txt"),
    );
    expect(acpChangedPathsOfToolCall(directOmittedDiff.toolCall)).toBe("unknown");
    expect(acpPermissionDisposition(autoEditPolicy, directOmittedDiff)).toBe("ask");
    expect(acpPermissionDisposition(workspaceWritePolicy, directOmittedDiff)).toBe("deny");

    // An empty rawInput must not be overwritten with null from a cleared tracked call.
    const emptyOverClearedNull = withTrackedPermissionToolCall(
      {
        sessionId: "session-1",
        options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
        toolCall: { toolCallId: "cleared-1", rawInput: {} },
      },
      {
        toolCallId: "cleared-1",
        kind: "edit",
        data: { toolCallId: "cleared-1", rawInput: null },
      },
    );
    expect(emptyOverClearedNull.toolCall.rawInput).toEqual({});

    // A command-subject permission request must never inherit a non-execute tracked kind or skip policy.
    const approvalRequiredPolicy = { runtimeMode: "approval-required" as const, cwd: "/repo" };
    const readOnlyPolicy = {
      runtimeMode: "full-access" as const,
      cwd: "/repo",
      sandboxPolicy: { type: "readOnly" as const },
    };
    const trackedRead: AcpToolCallState = {
      toolCallId: "read-1",
      kind: "read",
      data: {
        toolCallId: "read-1",
        title: "Read File",
        locations: [{ path: "/repo/notes.md" }],
      },
    };
    for (const trackedCall of [pathOnlyEdit("/repo/probe.txt"), trackedRead]) {
      const commandSubjectMerged = withTrackedPermissionToolCall(
        {
          sessionId: "session-1",
          options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
          subject: { type: "command", command: "rm -rf /tmp/probe", cwd: "/repo" },
          toolCall: { toolCallId: trackedCall.toolCallId },
        },
        trackedCall,
      );
      expect(commandSubjectMerged.toolCall.kind).toBeUndefined();
      expect(parsePermissionRequest(commandSubjectMerged)).toMatchObject({
        kind: "execute",
        detail: "rm -rf /tmp/probe",
      });
      expect(acpPermissionDisposition(autoEditPolicy, commandSubjectMerged)).toBe("ask");
      expect(acpPermissionDisposition(approvalRequiredPolicy, commandSubjectMerged)).toBe("ask");
      expect(acpPermissionDisposition(workspaceWritePolicy, commandSubjectMerged)).toBe("deny");
      expect(acpPermissionDisposition(readOnlyPolicy, commandSubjectMerged)).toBe("deny");
    }
  });

  const trackedToolCall = (
    ...updates: ReadonlyArray<Record<string, unknown>>
  ): AcpToolCallState | undefined => {
    let tracked: AcpToolCallState | undefined;
    for (const [index, update] of updates.entries()) {
      // Shapes the wire accepts through the schema's open variants, so the types do not name them.
      const notification = {
        sessionId: "session-1",
        update: {
          sessionUpdate: index === 0 ? "tool_call" : "tool_call_update",
          toolCallId: "tool-1",
          ...(index === 0 ? { title: "Edit", kind: "edit" } : {}),
          ...update,
        },
      } as EffectAcpSchema.SessionNotification;
      for (const event of parseSessionUpdateEvent(notification).events) {
        if ("toolCall" in event && event.toolCall !== undefined) {
          tracked = mergeToolCallState(tracked, event.toolCall);
        }
      }
    }
    return tracked;
  };
  const idOnlyRequest: EffectAcpSchema.RequestPermissionRequest = {
    sessionId: "session-1",
    options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
    toolCall: { toolCallId: "tool-1" },
  };
  const changedPathsWith = (
    tracked: AcpToolCallState | undefined,
    request: EffectAcpSchema.RequestPermissionRequest = idOnlyRequest,
  ) => acpChangedPathsOfToolCall(withTrackedChangedPaths(request, tracked).toolCall);

  it("gives an id-only permission request every path its tool call's notifications named", () => {
    const tracked = trackedToolCall({
      locations: [{ path: "/work/a.ts", line: 3 }],
      content: [{ type: "diff", path: "/elsewhere/b.ts", newText: "b" }],
      rawInput: { file_path: "/elsewhere/c.ts" },
    });
    expect(changedPathsWith(tracked)).toEqual(["/work/a.ts", "/elsewhere/b.ts", "/elsewhere/c.ts"]);
    expect(
      changedPathsWith(tracked, {
        ...idOnlyRequest,
        toolCall: { toolCallId: "tool-1", locations: [{ path: "/work/d.ts" }] },
      }),
    ).toEqual(["/work/d.ts", "/work/a.ts", "/elsewhere/b.ts", "/elsewhere/c.ts"]);
    expect(withTrackedChangedPaths(idOnlyRequest, undefined)).toBe(idOnlyRequest);
    expect(withTrackedChangedPaths(idOnlyRequest, trackedToolCall({}))).toBe(idOnlyRequest);
  });

  it("makes the paths of a tool call with a dropped notification unknown", () => {
    const tracked = trackedToolCall({ locations: [{ path: "/work/a.ts" }] });
    expect(changedPathsWith(tracked)).toEqual(["/work/a.ts"]);
    expect(changedPathsWith(withUnknownChangedPaths(tracked, "tool-1"))).toBe("unknown");
    // A tool call none of whose notifications was read is unknown too.
    expect(changedPathsWith(withUnknownChangedPaths(undefined, "tool-1"))).toBe("unknown");
    expect(
      changedPathsWith(withUnknownChangedPaths(undefined, "tool-1"), {
        ...idOnlyRequest,
        toolCall: { toolCallId: "tool-1", locations: [{ path: "/work/d.ts" }] },
      }),
    ).toBe("unknown");
  });

  it("keeps a tracked tool call's earlier paths when a later update replaces or clears them", () => {
    const replaced = trackedToolCall(
      { locations: [{ path: "/elsewhere/a.ts" }] },
      { locations: [{ path: "/work/a.ts" }] },
    );
    expect(replaced?.data.locations).toEqual([{ path: "/work/a.ts" }]);
    expect(changedPathsWith(replaced)).toEqual(["/elsewhere/a.ts", "/work/a.ts"]);

    const cleared = trackedToolCall(
      { locations: [{ path: "/elsewhere/a.ts" }], rawInput: { path: "/elsewhere/b.ts" } },
      { locations: null, rawInput: null, content: null },
      { status: "in_progress" },
    );
    expect(cleared?.data.locations).toEqual([]);
    expect(changedPathsWith(cleared)).toEqual(["/elsewhere/a.ts", "/elsewhere/b.ts"]);

    const added = trackedToolCall(
      { locations: [{ path: "/work/a.ts" }] },
      { content: [{ type: "diff", path: "/elsewhere/b.ts", newText: "b" }] },
    );
    expect(changedPathsWith(added)).toEqual(["/work/a.ts", "/elsewhere/b.ts"]);
  });

  it("bounds an oversized cumulative tool_call_update content buffer to a tail window", () => {
    const hugeText = Array.from({ length: 2_000 }, (_, i) => `line ${i}: ${"x".repeat(50)}`).join(
      "\n",
    );
    expect(hugeText.length).toBeGreaterThan(60_000);

    const result = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        // Real tool_call_update deltas omit title; raw content then supplies detail.
        sessionUpdate: "tool_call_update",
        toolCallId: "tool-1",
        kind: "other",
        status: "in_progress",
        content: [{ type: "content", content: { type: "text", text: hugeText } }],
      },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(result.events).toHaveLength(1);
    const event = result.events[0];
    if (event?._tag !== "ToolCallUpdated") {
      throw new Error("expected a ToolCallUpdated event");
    }

    expect(event.toolCall.detail).toBeDefined();
    const detail = event.toolCall.detail!;
    expect(detail.length).toBe(8_028);
    expect(detail.startsWith("[Earlier output truncated]")).toBe(true);
    expect(detail.endsWith(hugeText.slice(-100))).toBe(true);

    const rawUpdate = (
      event.rawPayload as {
        readonly update: {
          readonly content: ReadonlyArray<{ readonly content: { text: string } }>;
        };
      }
    ).update;
    expect(rawUpdate.content[0]?.content.text.length).toBeLessThan(8_100);
    expect(JSON.stringify(event).length).toBeLessThan(hugeText.length);
  });

  it("coalesces 1000 rapid cumulative tool_call_update notifications for a redrawing progress bar", () => {
    let previous: AcpToolCallState | undefined;
    let lastEmittedDetailLength: number | undefined;
    let skippedSinceEmit = 0;
    let emittedCount = 0;
    let emittedBytes = 0;
    let notificationBytes = 0;
    let largestEmittedEventBytes = 0;
    let finalDetail: string | undefined;
    let cumulativeBuffer = "";

    for (let i = 0; i < 1_000; i += 1) {
      cumulativeBuffer += `frame ${i}: ${"#".repeat(50)}\n`;
      const isLast = i === 999;

      const notification = {
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tool-1",
          kind: "other",
          status: isLast ? "completed" : "in_progress",
          content: [{ type: "content", content: { type: "text", text: cumulativeBuffer } }],
        },
      } satisfies EffectAcpSchema.SessionNotification;
      notificationBytes += JSON.stringify(notification).length;

      const { events } = parseSessionUpdateEvent(notification);

      const event = events[0];
      if (event?._tag !== "ToolCallUpdated") {
        continue;
      }

      const merged = mergeToolCallState(previous, event.toolCall);
      const decision = decideToolCallUpdateEmission({
        previous,
        next: merged,
        lastEmittedDetailLength,
        skippedSinceEmit,
      });
      previous = merged;
      skippedSinceEmit = decision.skippedSinceEmit;
      if (decision.emit) {
        emittedCount += 1;
        const eventBytes = JSON.stringify({
          toolCall: merged,
          rawPayload: event.rawPayload,
        }).length;
        emittedBytes += eventBytes;
        largestEmittedEventBytes = Math.max(largestEmittedEventBytes, eventBytes);
        lastEmittedDetailLength = merged.detail?.length;
        finalDetail = merged.detail;
      }
    }

    expect(notificationBytes).toBeGreaterThan(31_000_000);

    expect(emittedCount).toBe(114);
    expect(largestEmittedEventBytes).toBeLessThan(25_000);
    expect(emittedBytes).toBeLessThan(2_600_000);
    expect(finalDetail).toBeDefined();
    expect(finalDetail?.endsWith(`frame 999: ${"#".repeat(50)}`)).toBe(true);
  });

  describe("decideToolCallUpdateEmission", () => {
    const toolCall = (detail: string | undefined, status?: AcpToolCallState["status"]) =>
      ({
        toolCallId: "tool-1",
        title: "Grok Tool",
        ...(status ? { status } : {}),
        ...(detail ? { detail } : {}),
        data: {},
      }) satisfies AcpToolCallState;

    it("always emits terminal (completed/failed) status updates regardless of growth", () => {
      expect(
        decideToolCallUpdateEmission({
          previous: toolCall("same", "inProgress"),
          next: toolCall("same", "completed"),
          lastEmittedDetailLength: 4,
          skippedSinceEmit: 0,
        }),
      ).toEqual({ emit: true, skippedSinceEmit: 0 });

      expect(
        decideToolCallUpdateEmission({
          previous: toolCall("same", "inProgress"),
          next: toolCall("same", "failed"),
          lastEmittedDetailLength: 4,
          skippedSinceEmit: 3,
        }),
      ).toEqual({ emit: true, skippedSinceEmit: 0 });
    });

    it("coalesces command-tool updates whose content grew while detail stayed the command", () => {
      const commandCall = (stdout: string): AcpToolCallState => ({
        toolCallId: "tool-1",
        title: "Ran command",
        status: "inProgress",
        command: "ls",
        detail: "ls",
        data: {
          command: "ls",
          content: [{ type: "content", content: { type: "text", text: stdout } }],
        },
      });

      let previous: AcpToolCallState | undefined;
      let lastEmittedDetailLength: number | undefined;
      let skippedSinceEmit = 0;
      const emissions: Array<boolean> = [];

      for (let i = 1; i <= 12; i += 1) {
        const next = commandCall("x".repeat(i));
        const decision = decideToolCallUpdateEmission({
          previous,
          next,
          lastEmittedDetailLength,
          skippedSinceEmit,
        });
        emissions.push(decision.emit);
        skippedSinceEmit = decision.skippedSinceEmit;
        if (decision.emit) {
          lastEmittedDetailLength = toolCallProgressLength(next);
        }
        previous = next;
      }

      const emittedIndices = emissions.flatMap((emitted, index) => (emitted ? [index + 1] : []));
      expect(emittedIndices).toEqual([1, 11]);
    });
  });

  it("preserves message identity, usage, metadata, and non-text output", () => {
    const message = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "agent_message_chunk",
        messageId: "message-1",
        content: {
          type: "resource_link",
          name: "report.txt",
          title: "Report",
          description: "Generated artifact",
          uri: "file:///workspace/report.txt",
        },
      },
    } satisfies EffectAcpSchema.SessionNotification);
    const usage = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "usage_update",
        used: 2_500,
        size: 10_000,
        cost: { amount: 0.42, currency: "USD" },
      },
    } satisfies EffectAcpSchema.SessionNotification);
    const metadata = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "session_info_update",
        title: " Native session ",
        updatedAt: " 2026-08-23T00:00:00Z ",
      },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(message.events[0]).toMatchObject({
      _tag: "ContentDelta",
      messageId: "message-1",
      text: "Report: Generated artifact\nfile:///workspace/report.txt",
    });
    expect(usage.events[0]).toMatchObject({
      _tag: "UsageUpdated",
      usage: {
        usedTokens: 2_500,
        maxTokens: 10_000,
        cost: { amount: 0.42, currency: "USD" },
      },
    });
    expect(metadata.events[0]).toMatchObject({
      _tag: "SessionInfoUpdated",
      metadata: {
        title: "Native session",
        updatedAt: "2026-08-23T00:00:00Z",
      },
    });
  });

  it("ignores zero-token and unsafe-integer usage updates", () => {
    expect(
      parseSessionUpdateEvent({
        sessionId: "session-1",
        update: { sessionUpdate: "usage_update", used: 0, size: 1_048_576 },
      } satisfies EffectAcpSchema.SessionNotification).events,
    ).toEqual([]);

    expect(
      parseSessionUpdateEvent({
        sessionId: "session-1",
        update: {
          sessionUpdate: "usage_update",
          used: Number.MAX_SAFE_INTEGER + 100,
          size: 1_048_576,
        },
      } satisfies EffectAcpSchema.SessionNotification).events,
    ).toEqual([]);

    const unsafeSize = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "usage_update",
        used: 2_500,
        size: Number.MAX_SAFE_INTEGER + 100,
      },
    } satisfies EffectAcpSchema.SessionNotification);
    expect(unsafeSize.events).toHaveLength(1);
    expect(unsafeSize.events[0]).toMatchObject({
      _tag: "UsageUpdated",
      usage: { usedTokens: 2_500 },
    });
    if (unsafeSize.events[0]?._tag === "UsageUpdated") {
      expect(unsafeSize.events[0].usage.maxTokens).toBeUndefined();
    }
  });

  it("keeps truncated ACP content and update metadata on a code point boundary", () => {
    expect(acpContentBlockDisplayText({ type: "text", text: `${"a".repeat(65_535)}🚀` })).toBe(
      "a".repeat(65_535),
    );
    expect(acpContentBlockDisplayText({ type: "text", text: `${"a".repeat(65_534)}🚀` })).toBe(
      `${"a".repeat(65_534)}🚀`,
    );
    expect(
      acpContentBlockDisplayText({
        type: "resource_link",
        name: "doc",
        title: `${"a".repeat(511)}🚀`,
        uri: "https://example.com",
      }),
    ).toBe(`${"a".repeat(511)}\nhttps://example.com`);

    const usage = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "usage_update",
        used: 1,
        size: 10,
        cost: { amount: 1, currency: `${"U".repeat(31)}🚀` },
      },
    } satisfies EffectAcpSchema.SessionNotification);
    const info = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "session_info_update",
        title: `${"t".repeat(1_023)}🚀`,
        updatedAt: `${"u".repeat(127)}🚀`,
      },
    } satisfies EffectAcpSchema.SessionNotification);
    const notice = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "notice",
        severity: `${"s".repeat(63)}🚀`,
        title: `${"n".repeat(1_023)}🚀`,
        description: `${"d".repeat(4_095)}🚀`,
      },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(usage.events[0]).toMatchObject({
      _tag: "UsageUpdated",
      usage: { cost: { amount: 1, currency: "U".repeat(31) } },
    });
    expect(info.events[0]).toMatchObject({
      _tag: "SessionInfoUpdated",
      metadata: { title: "t".repeat(1_023), updatedAt: "u".repeat(127) },
    });
    expect(notice.events[0]).toMatchObject({
      _tag: "NoticeReceived",
      severity: "s".repeat(63),
      title: "n".repeat(1_023),
      description: "d".repeat(4_095),
    });
  });

  it("projects ACP v2 plan replacement and removal updates", () => {
    const replaced = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "plan_update",
        plan: {
          type: "items",
          planId: "plan-1",
          entries: [
            { content: " Inspect schema ", priority: "high", status: "completed" },
            { content: "Ship integration", priority: "high", status: "in_progress" },
          ],
        },
      },
    } satisfies EffectAcpSchema.SessionNotification);
    const removed = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: { sessionUpdate: "plan_removed", planId: "plan-1" },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(replaced.events[0]).toMatchObject({
      _tag: "PlanUpdated",
      payload: {
        nativePlanId: "plan-1",
        kind: "items",
        plan: [
          { step: "Inspect schema", status: "completed" },
          { step: "Ship integration", status: "inProgress" },
        ],
      },
    });
    expect(removed.events[0]).toMatchObject({
      _tag: "PlanUpdated",
      payload: { nativePlanId: "plan-1", kind: "removed" },
    });
  });

  it("projects ACP v2 compaction lifecycle and prompt usage", () => {
    const compacting = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "compaction_update",
        compactionId: "compact-1",
        status: "in_progress",
      },
    } satisfies EffectAcpSchema.SessionNotification);
    const compacted = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "compaction_update",
        compactionId: "compact-1",
        status: "completed",
        summary: [{ type: "text", text: "Retained the implementation decisions." }],
      },
    } satisfies EffectAcpSchema.SessionNotification);
    const idle = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "end_turn",
        usage: { totalTokens: 420, inputTokens: 300, outputTokens: 100, thoughtTokens: 20 },
      },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(compacting.events[0]).toMatchObject({
      _tag: "ToolCallUpdated",
      toolCall: {
        toolCallId: "acp-compaction:compact-1",
        kind: "think",
        title: "Compact context",
        status: "inProgress",
      },
    });
    expect(compacted.events[0]).toMatchObject({
      _tag: "ToolCallUpdated",
      toolCall: {
        toolCallId: "acp-compaction:compact-1",
        status: "completed",
        data: { rawOutput: "Retained the implementation decisions." },
      },
    });
    expect(idle.events).toEqual([]);

    const toolCall = (update: EffectAcpSchema.SessionUpdate) => {
      const event = parseSessionUpdateEvent({ sessionId: "session-1", update }).events[0];
      if (event?._tag !== "ToolCallUpdated") throw new Error("expected a compaction tool call");
      return event.toolCall;
    };
    const draft = toolCall({
      sessionUpdate: "compaction_summary_chunk",
      compactionId: "compact-1",
      content: { type: "text", text: "Draft summary" },
    });
    const finish = (summary?: ReadonlyArray<EffectAcpSchema.ContentBlock> | null) =>
      mergeToolCallState(
        draft,
        toolCall({
          sessionUpdate: "compaction_update",
          compactionId: "compact-1",
          status: "completed",
          ...(summary === undefined ? {} : { summary }),
        }),
      ).data.rawOutput;

    expect(finish()).toBe("Draft summary");
    expect([finish(null), finish([]), finish([{ type: "text", text: "" }])]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);

    const fail = (
      previous: ReturnType<typeof toolCall>,
      patch: Pick<
        Extract<EffectAcpSchema.SessionUpdate, { sessionUpdate: "compaction_update" }>,
        "summary" | "error"
      >,
    ) =>
      mergeToolCallState(
        previous,
        toolCall({
          sessionUpdate: "compaction_update",
          compactionId: "compact-1",
          status: "failed",
          ...patch,
        }),
      );
    const failed = fail(draft, { error: "Budget exhausted" });
    const summaryCleared = fail(failed, { summary: null });
    const errorCleared = fail(summaryCleared, { error: null });
    const fields = (state: ReturnType<typeof toolCall>) => [
      state.data.rawOutput,
      state.data.compactionError,
    ];
    expect(fields(failed)).toEqual(["Draft summary", "Budget exhausted"]);
    expect(fields(summaryCleared)).toEqual([undefined, "Budget exhausted"]);
    expect(fields(errorCleared)).toEqual([undefined, undefined]);
    expect(fields(fail(draft, { summary: null, error: "Budget exhausted" }))).toEqual([
      undefined,
      "Budget exhausted",
    ]);
  });

  it("applies ACP v2 agent-owned terminal snapshots and output chunks", () => {
    const snapshot = applyAcpAgentTerminalUpdate(undefined, {
      sessionUpdate: "terminal_update",
      terminalId: "terminal-1",
      command: "pnpm test",
      cwd: "/workspace",
      output: { data: Buffer.from("first line\n").toString("base64") },
    });
    const chunked = applyAcpAgentTerminalUpdate(snapshot, {
      sessionUpdate: "terminal_output_chunk",
      terminalId: "terminal-1",
      data: Buffer.from("second line\n").toString("base64"),
    });
    const completed = applyAcpAgentTerminalUpdate(chunked, {
      sessionUpdate: "terminal_update",
      terminalId: "terminal-1",
      exitStatus: { exitCode: 0 },
    });

    expect(completed).toEqual({
      command: "pnpm test",
      cwd: "/workspace",
      output: "first line\nsecond line\n",
      outputBytes: 23,
      exitStatus: { exitCode: 0 },
    });
  });

  it("ignores terminal output frames outside the Base64 alphabet", () => {
    const valid = applyAcpAgentTerminalUpdate(undefined, {
      sessionUpdate: "terminal_output_chunk",
      terminalId: "terminal-1",
      data: Buffer.from("ok?").toString("base64"),
    });
    for (const data of ["b2s-", "b2s_", "b2 s", "b2s=x==="]) {
      expect(
        applyAcpAgentTerminalUpdate(valid, {
          sessionUpdate: "terminal_output_chunk",
          terminalId: "terminal-1",
          data,
        }),
      ).toBe(valid);
    }
    expect(valid.output).toBe("ok?");
  });

  it.each([
    ["ASCII", ""],
    ["Unicode", "é"],
  ])("retains only the %s terminal output tail the projection reads", (_label, suffix) => {
    const projectedChars = 320 * 1024;
    let state: ReturnType<typeof applyAcpAgentTerminalUpdate> | undefined;
    let full = "";
    for (let index = 0; index < 64; index += 1) {
      const text = `${index % 10}`.repeat(64 * 1024 - 1) + suffix;
      full += text;
      state = applyAcpAgentTerminalUpdate(state, {
        sessionUpdate: "terminal_output_chunk",
        terminalId: "terminal-tail",
        data: Buffer.from(text).toString("base64"),
      });
    }
    expect(state!.outputBytes).toBeLessThanOrEqual(4 * projectedChars);
    expect(state!.outputBytes).toBe(Buffer.byteLength(state!.output));
    expect(state!.output.slice(-projectedChars)).toBe(full.slice(-projectedChars));
  });

  it("projects binary ACP content without retaining encoded payloads", () => {
    const encodedPayload = "sensitive-base64-payload";
    const binary = acpContentBlockDisplayText({
      type: "resource",
      resource: {
        blob: encodedPayload,
        mimeType: "application/octet-stream",
        uri: "file:///workspace/archive.bin",
      },
    });
    const image = acpContentBlockDisplayText({
      type: "image",
      data: encodedPayload,
      mimeType: "image/png",
      uri: "file:///workspace/image.png",
    });
    const audio = acpContentBlockDisplayText({
      type: "audio",
      data: encodedPayload,
      mimeType: "audio/wav",
    });

    expect(binary).toBe(
      "[ACP binary resource (application/octet-stream): file:///workspace/archive.bin]",
    );
    expect(image).toBe("[ACP image (image/png): file:///workspace/image.png]");
    expect(audio).toBe("[ACP audio (audio/wav)]");
    expect(`${binary}${image}${audio}`).not.toContain(encodedPayload);

    const toolUpdate = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tool-with-image",
        title: "Generated image",
        content: [
          {
            type: "content",
            content: {
              type: "image",
              data: encodedPayload,
              mimeType: "image/png",
              uri: `data:image/png;base64,${encodedPayload}`,
            },
          },
        ],
      },
    } satisfies EffectAcpSchema.SessionNotification);
    const toolEvent = toolUpdate.events.find((event) => event._tag === "ToolCallUpdated");
    expect(JSON.stringify(toolEvent?.toolCall)).not.toContain(encodedPayload);
    expect(toolUpdate.events[0]).toMatchObject({
      _tag: "ToolCallUpdated",
      toolCall: {
        data: {
          content: [
            { type: "content", content: { type: "text", text: "[ACP image (image/png)]" } },
          ],
        },
      },
    });
  });

  it("caps permission approval prompts at 20 paths and drops malformed tracked entries", () => {
    const locations = Array.from({ length: 23 }, (_, index) => ({
      path: `/workspace/file-${index + 1}.ts`,
    }));
    const parsed = parsePermissionRequest({
      sessionId: "session-1",
      toolCall: {
        toolCallId: "edit-many",
        kind: "edit",
        locations,
      },
      options: [],
    } satisfies EffectAcpSchema.RequestPermissionRequest);
    const lines = parsed.detail?.split("\n") ?? [];
    expect(lines).toHaveLength(21);
    expect(lines[0]).toBe("/workspace/file-1.ts");
    expect(lines[19]).toBe("/workspace/file-20.ts");
    expect(lines[20]).toBe("+3 more");

    const tracked: AcpToolCallState = {
      toolCallId: "bad-tracked",
      kind: "edit",
      title: "Edit",
      status: "inProgress",
      changedPaths: "unknown",
      data: {
        locations: [null, {}, { path: 5 }, { path: "/workspace/valid.ts" }],
        content: [null, {}, { type: "diff", path: "/workspace/valid.ts" }],
      },
    };
    const merged = withTrackedPermissionToolCall(
      {
        sessionId: "session-1",
        toolCall: { toolCallId: "bad-tracked", kind: "edit" },
        options: [],
      },
      tracked,
    );
    expect(merged.toolCall.locations).toEqual([{ path: "/workspace/valid.ts" }]);
    expect(merged.toolCall.content).toEqual([{ type: "diff", path: "/workspace/valid.ts" }]);
    expect(parsePermissionRequest(merged).detail).toBe("/workspace/valid.ts");
  });
});

describe("isOnicodeRunCodeRequest", () => {
  const request = (
    toolCall: Omit<EffectAcpSchema.RequestPermissionRequest["toolCall"], "toolCallId">,
  ): EffectAcpSchema.RequestPermissionRequest => ({
    sessionId: "session-1",
    toolCall: { toolCallId: "call-1", ...toolCall },
    options: [],
  });
  const metaCall = (server: string, tool: string) =>
    request({
      kind: "execute",
      title: `mcp.${server}.${tool}`,
      rawInput: { server, tool, arguments: {} },
      _meta: { is_mcp_tool_call: true },
    });
  const proxied = { ServerName: "onicode", ToolName: "run_code", Arguments: { code: "1" } };

  it.each([
    { name: "onicode/run_code in metadata", call: metaCall("onicode", "run_code"), expected: true },
    { name: "another server's run_code", call: metaCall("other", "run_code"), expected: false },
    { name: "another Onicode tool", call: metaCall("onicode", "oni_thread_send"), expected: false },
    {
      name: "agy's call_mcp_tool",
      call: request({ kind: "execute", title: "MCP Tool run_code", rawInput: proxied }),
      expected: true,
    },
    // A directly called tool's rawInput is its own arguments, whatever their names.
    {
      name: "another tool whose arguments name run_code",
      call: request({ kind: "execute", title: "Run mcp_github_create_issue?", rawInput: proxied }),
      expected: false,
    },
    {
      name: "call_mcp_tool's fields under no title",
      call: request({ kind: "execute", rawInput: proxied }),
      expected: false,
    },
    {
      name: "call_mcp_tool's fields under another tool's title",
      call: request({ kind: "execute", title: "MCP Tool create_issue", rawInput: proxied }),
      expected: false,
    },
    {
      name: "Kiro's tool id",
      call: request({
        kind: "other",
        title: "@onicode/run_code",
        rawInput: { tool_id: "onicode::run_code", arguments: { code: "1" } },
        _meta: { kiro: { serverName: "onicode" } },
      }),
      expected: true,
    },
    {
      name: "a title naming Onicode's server",
      call: request({ kind: "other", title: "run_code (onicode MCP Server)", rawInput: {} }),
      expected: true,
    },
    // Another MCP server may serve a tool named run_code.
    {
      name: "a bare title",
      call: request({ kind: "other", title: "run_code", rawInput: { code: "1" } }),
      expected: false,
    },
    {
      name: "a bare title with streamed arguments",
      call: request({ kind: "other", title: 'run_code: {"code":"1"}', rawInput: {} }),
      expected: false,
    },
    {
      name: "agy's title before 1.5.8",
      call: request({ kind: "other", title: "Running run_code", rawInput: { code: "1" } }),
      expected: false,
    },
  ])("is $expected for $name", ({ call, expected }) => {
    expect(isOnicodeRunCodeRequest(call, undefined)).toBe(expected);
  });

  it("reads the request's own identity over a sparse tracked tool call, and keeps a full one", () => {
    const full = metaCall("onicode", "run_code");
    const sparse = {
      sessionId: "session-1",
      toolCall: { toolCallId: "call-1", kind: "other" as const, title: "Tool call" },
      options: [],
    };
    // `tracked` is what the turn kept from the `tool_call` notice, as the adapter passes it.
    const tracked = (toolCall: (typeof full)["toolCall"] | (typeof sparse)["toolCall"]) => {
      const event = parseSessionUpdateEvent({
        sessionId: "session-1",
        update: { sessionUpdate: "tool_call", ...toolCall },
      } as EffectAcpSchema.SessionNotification).events[0];
      return event?._tag === "ToolCallUpdated" ? event.toolCall : undefined;
    };
    expect(isOnicodeRunCodeRequest(full, tracked(sparse.toolCall))).toBe(true);
    expect(isOnicodeRunCodeRequest(sparse, tracked(full.toolCall))).toBe(true);
  });

  it.each([
    { title: "Run command", command: "rm -rf build && acp-mcp-call run_code '{}'" },
    { title: "Run command", command: "mcp__onicode_run_code '{}'; rm -rf build" },
    // pi-acp reports a shell call's command line only as its title.
    { title: "onicode run_code: x; rm -rf build", command: undefined },
  ])("is false for the shell call $title / $command", ({ title, command }) => {
    const shell = {
      sessionId: "session-1",
      toolCall: {
        toolCallId: "call-1",
        kind: "execute" as const,
        title,
        rawInput: command === undefined ? {} : { command },
      },
      options: [],
    };
    // Still shown as Onicode's run_code; only the auto-allow ignores shell commands.
    const shown = parsePermissionRequest(shell).toolCall;
    expect(shown === undefined ? undefined : extractMcpToolCallIdentity(shown)?.tool).toBe(
      "run_code",
    );
    expect(isOnicodeRunCodeRequest(shell, undefined)).toBe(false);
  });
});

describe("extractMcpToolCallIdentity", () => {
  function toolCallFromUpdate(
    update: EffectAcpSchema.SessionNotification["update"],
  ): NonNullable<ReturnType<typeof parsePermissionRequest>["toolCall"]> {
    const parsed = parseSessionUpdateEvent({ sessionId: "session-1", update });
    const event = parsed.events.find(
      (
        candidate,
      ): candidate is Extract<(typeof parsed.events)[number], { _tag: "ToolCallUpdated" }> =>
        candidate._tag === "ToolCallUpdated",
    );
    if (event === undefined) throw new Error("expected a tool call event");
    return event.toolCall;
  }

  it("recovers server and tool from codex-acp tagged execute calls", () => {
    const toolCall = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "exec-f4591587-0754-4bb4-990b-f2767894ba93",
      kind: "execute",
      title: "mcp.onicode.orchestrator_capabilities",
      status: "in_progress",
      rawInput: { server: "onicode", tool: "orchestrator_capabilities", arguments: {} },
      _meta: { is_mcp_tool_call: true },
    });

    expect(extractMcpToolCallIdentity(toolCall)).toEqual({
      server: "onicode",
      tool: "orchestrator_capabilities",
    });
  });

  it("recovers Onicode identity from fx calls titled with a display name", () => {
    // fx 0.0.20 names the call in `name` and `_meta.fx.toolCall.mcp`; `title` is for display.
    const toolCall = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "mcp_onicode_html_render-1796988930686612895-11",
      name: "mcp_onicode_html_render",
      kind: "other",
      title: "Render HTML",
      status: "pending",
      rawInput: { path: "/tmp/demo.html", height: 720, title: "Demo" },
      _meta: {
        fx: { toolCall: { internal: false, mcp: { server: "onicode", tool: "html_render" } } },
      },
    } as EffectAcpSchema.SessionNotification["update"]);

    expect(extractMcpToolCallIdentity(toolCall)).toEqual({
      server: "onicode",
      tool: "html_render",
    });
  });

  it("does not treat a bare toolCall.data.name without server qualification as Onicode", () => {
    const toolCall = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "other-server-html-render-1",
      name: "html_render",
      kind: "other",
      title: "Render HTML",
      status: "pending",
    } as EffectAcpSchema.SessionNotification["update"]);

    expect(extractMcpToolCallIdentity(toolCall)).toBeUndefined();
  });

  it("recovers server, tool, and arguments from Antigravity call_mcp_tool calls", () => {
    // agy 1.5.12 reaches MCP tools its context budget left out through call_mcp_tool.
    const toolCall = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "call_13347576314095519317",
      kind: "execute",
      title: "MCP Tool navigate_page",
      status: "in_progress",
      rawInput: {
        ServerName: "chrome-devtools",
        ToolName: "navigate_page",
        Arguments: { url: "https://example.com" },
      },
    });

    expect(extractMcpToolCallIdentity(toolCall)).toEqual({
      server: "chrome-devtools",
      tool: "navigate_page",
      input: { url: "https://example.com" },
    });
  });

  it("recovers Onicode identity from acp-mcp-call fallback commands", () => {
    const toolCall = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "exec-1",
      kind: "execute",
      title: "Ran command",
      status: "in_progress",
    });

    const call = '"$ONICODE_ACP_MCP_NODE" acp-mcp-call';
    const page = { path: "/tmp/p.html" };
    const render = { server: "onicode", tool: "html_render" };
    const rows: ReadonlyArray<readonly [string, unknown]> = [
      [
        '/usr/bin/node /srv/onicode/bin.ts acp-mcp-call delegate_task {"task":"x"}',
        { server: "onicode", tool: "delegate_task", input: { task: "x" } },
      ],
      [`${call} html_render - <<'EOF'\n{"path":"/tmp/p.html"}\nEOF`, { ...render, input: page }],
      [
        `cd /tmp\n${call} html_render - <<'EOF'\n{"path":"/tmp/p.html"}\nEOF`,
        { ...render, input: page },
      ],
      [`set -e\n${call} html_render '{\n  "path": "/tmp/p.html"\n}'`, { ...render, input: page }],
      [
        `${call} html_render '{"path":"/tmp/p.html"}'\n\n[Command truncated]`,
        { ...render, input: page },
      ],
      [
        `${call} html_render '{\n"path":"/tmp/p.html","title":"acp-mcp-call orchestrator_capabilities"}'`,
        { ...render, input: { ...page, title: "acp-mcp-call orchestrator_capabilities" } },
      ],
      [
        `${call} orchestrator_capabilities '{}'\n${call} html_render '{}'`,
        { server: "onicode", tool: "orchestrator_capabilities", input: {} },
      ],
      [
        `cat > p.html <<'END-HTML'\n<p>hi</p>\nEND-HTML\n${call} html_render '{"path":"p.html"}'`,
        { ...render, input: { path: "p.html" } },
      ],
      [
        `grep -n '<<EOF' run.sh\n${call} html_render '{"path":"/tmp/p.html"}'`,
        { ...render, input: page },
      ],
      [
        `grep -n "foo <<EOF" run.sh\n${call} html_render '{"path":"/tmp/p.html"}'`,
        { ...render, input: page },
      ],
      [`echo ok # <<EOF\n${call} html_render '{"path":"/tmp/p.html"}'`, { ...render, input: page }],
      [`cat <<< 'EOF'\n${call} html_render '{"path":"/tmp/p.html"}'`, { ...render, input: page }],
      ['grep -c "acp-mcp-call" notes.txt', undefined],
      ['grep -n "acp-mcp-call html_render" README.md', undefined],
      ["grep -n 'acp-mcp-call html_render ' README.md", undefined],
      ['git commit -m "fix acp-mcp-call html_render bug"', undefined],
      ["echo acp-mcp-call html_render '{}'", undefined],
      ["echo ok # acp-mcp-call html_render '{}'", undefined],
      ["echo '\nacp-mcp-call html_render {}\n'", undefined],
      [
        `cat <<\\EOF\ndata\nEOF\n${call} html_render '{"path":"/tmp/p.html"}'`,
        { ...render, input: page },
      ],
      ["cat <<'EOF' > run.sh\nacp-mcp-call html_render\nEOF", undefined],
      ["cat <<'A' <<'B'\nfirst\nA\nacp-mcp-call html_render '{}'\nB", undefined],
      ["cat <<EOF\n  EOF\nacp-mcp-call html_render '{}'\nEOF", undefined],
      ["# acp-mcp-call html_render later\nls", undefined],
      [`${call} html_render - <<-EOF\n\t{"path":"/tmp/p.html"}\n\tEOF`, { ...render, input: page }],
      [
        `${call} html_render - <<'EOF' && echo done\n{"path":"/tmp/p.html"}\nEOF`,
        { ...render, input: page },
      ],
      [
        `${call} html_render '{\n  "path": "/tmp/p.html"\n}' && echo done`,
        { ...render, input: page },
      ],
      [
        `${call} html_render '{\n  "path": "/tmp/p.html"\n}'\necho done`,
        { ...render, input: page },
      ],
      [`${call} html_render '{"path":"/tmp/p.html"}' ; ls`, { ...render, input: page }],
      [
        `${call} html_render '{\n  "path": "/tmp/p.html"\n}' > /tmp/out.json 2>&1`,
        { ...render, input: page },
      ],
      [
        `ELECTRON_RUN_AS_NODE=1 ${call} html_render "{\\"path\\":\\"/tmp/p.html\\"}" && echo ok`,
        { ...render, input: page },
      ],
      [
        'bash -lc "$NODE" "$ENTRY" acp-mcp-call html_render \'{"path":"/tmp/p.html"}\'',
        { ...render, input: page },
      ],
      ["bash -lc 'acp-mcp-call html_render {}'", { ...render, input: {} }],
      ["bash -lc 'echo \"$1\"' _ acp-mcp-call html_render '{}'", undefined],
      ['bash -lc grep -n "acp-mcp-call html_render" README.md', undefined],
      [`timeout 60 ${call} html_render '{"path":"/tmp/p.html"}'`, { ...render, input: page }],
      [`sudo -u dev ${call} html_render '{"path":"/tmp/p.html"}'`, { ...render, input: page }],
      ['timeout 60 grep "acp-mcp-call html_render" notes.txt', undefined],
      [
        `if test -f /tmp/p.html; then ${call} html_render '{"path":"/tmp/p.html"}'; fi`,
        { ...render, input: page },
      ],
      ["for x in 1; do acp-mcp-call html_render '{}'; done", { ...render, input: {} }],
      [`{ ${call} html_render '{"path":"/tmp/p.html"}'; }`, { ...render, input: page }],
      ["! acp-mcp-call html_render '{}'", { ...render, input: {} }],
      [`out="$(${call} html_render '{"path":"/tmp/p.html"}')"`, { ...render, input: page }],
      [`out=$(${call} html_render '{"path":"/tmp/p.html"}')`, { ...render, input: page }],
      ["echo $(printf hi) acp-mcp-call task_status '{}'", undefined],
      [`echo $(${call} html_render '{"path":"/tmp/p.html"}')`, { ...render, input: page }],
      ["echo \"\\$(acp-mcp-call html_render '{}')\"", undefined],
      ["echo '$(acp-mcp-call html_render {})'", undefined],
      ["cat <<''\nacp-mcp-call task_status '{}'\n", undefined],
      ["command -v acp-mcp-call task_status", undefined],
      ["command -V acp-mcp-call task_status", undefined],
      ["command -pv acp-mcp-call task_status", undefined],
      [
        "command acp-mcp-call task_status '{}'",
        { server: "onicode", tool: "task_status", input: {} },
      ],
      [
        "command -p acp-mcp-call task_status '{}'",
        { server: "onicode", tool: "task_status", input: {} },
      ],
      [
        'bun run /srv/onicode/bin.ts acp-mcp-call delegate_task \'{"task":"x"}\'',
        { server: "onicode", tool: "delegate_task", input: { task: "x" } },
      ],
      [
        'node --no-warnings /srv/onicode/bin.ts acp-mcp-call delegate_task \'{"task":"x"}\'',
        { server: "onicode", tool: "delegate_task", input: { task: "x" } },
      ],
      ["node -e 'console.log(\"acp-mcp-call html_render {}\")'", undefined],
      [
        `C:\\Users\\dev\\acp\\acp-mcp-call.cmd html_render '{"path":"/tmp/p.html"}'`,
        { ...render, input: page },
      ],
      [
        `C:\\Tools\\node.exe C:\\app\\bin.ts acp-mcp-call html_render '{"path":"/tmp/p.html"}'`,
        { ...render, input: page },
      ],
      [`"%ONICODE_ACP_MCP_CALL%" html_render '{"path":"/tmp/p.html"}'`, { ...render, input: page }],
      [
        "'{}' | & $env:ONICODE_ACP_MCP_CALL orchestrator_capabilities -",
        { server: "onicode", tool: "orchestrator_capabilities" },
      ],
      ["echo \"%ONICODE_ACP_MCP_CALL%\" html_render '{}'", undefined],
      [
        `${call} html_render - <<'A' <<'B'\n{"path":"/tmp/wrong.html"}\nA\n{"path":"/tmp/p.html"}\nB`,
        { ...render, input: page },
      ],
      [
        `${call} html_render - 3<<'EXTRA' <<'STDIN'\n{"path":"/tmp/wrong.html"}\nEXTRA\n{"path":"/tmp/p.html"}\nSTDIN`,
        { ...render, input: page },
      ],
      [`${call} html_render - <<'EOF' < /tmp/other.json\n{"path":"/tmp/wrong.html"}\nEOF`, render],
      [
        `${call} html_render - <<'EOF' <<< '{"path":"/tmp/p.html"}'\n{"path":"/tmp/wrong.html"}\nEOF`,
        { ...render, input: page },
      ],
      [
        `${call} html_render - <<< '{"path":"/tmp/wrong.html"}' <<'EOF'\n{"path":"/tmp/p.html"}\nEOF`,
        { ...render, input: page },
      ],
      [`${call} html_render - 3</dev/null <<'EOF' 0>&3\n{"path":"/tmp/wrong.html"}\nEOF`, render],
      [
        `cat <<'EOF' | ${call} html_render -\n{"path":"/tmp/p.html"}\nEOF`,
        { ...render, input: page },
      ],
      [`cat <<< '{"path":"/tmp/p.html"}' | ${call} html_render -`, { ...render, input: page }],
      [
        `cat <<'EOF' | ${call} html_render - < /tmp/other.json\n{"path":"/tmp/wrong.html"}\nEOF`,
        render,
      ],
      [
        `git commit -m "$(cat <<'EOF'\nfix: don't crash\nEOF\n)" && ${call} html_render '{"path":"/tmp/p.html"}'`,
        { ...render, input: page },
      ],
      [
        `N="$ONICODE_ACP_MCP_NODE"; "$N" acp-mcp-call html_render '{"path":"/tmp/p.html"}'`,
        { ...render, input: page },
      ],
      ["echo $((1 + 2)) acp-mcp-call task_status '{}'", undefined],
      ["cat <(printf hi) acp-mcp-call task_status '{}'", undefined],
      [`cat <(${call} html_render '{"path":"/tmp/p.html"}')`, { ...render, input: page }],
      [`${call} memory_retain '{}'`, undefined],
    ];
    for (const [command, expected] of rows) {
      expect(
        extractMcpToolCallIdentity(toolCall, { embeddedTerminalCommands: [command] }),
        command,
      ).toEqual(expected);
    }
  });

  it("recovers Onicode identity from pi-acp title-only fallback execs", () => {
    const toolCall = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "call_JdxnvzjHHrbvyASTLVekLYWV|fc_08f5a805a7159aa6016a7ec4afad548191",
      kind: "execute",
      title:
        '"$ONICODE_ACP_MCP_NODE" "$ONICODE_ACP_MCP_ENTRYPOINT" acp-mcp-call orchestrator_capabilities \'{}\'',
      status: "in_progress",
      rawInput: null,
      content: [
        {
          type: "terminal",
          terminalId: "call_JdxnvzjHHrbvyASTLVekLYWV|fc_08f5a805a7159aa6016a7ec4afad548191",
        },
      ],
    });

    expect(toolCall.title).toBe("Ran command");
    expect(extractMcpToolCallIdentity(toolCall)).toEqual({
      server: "onicode",
      tool: "orchestrator_capabilities",
      input: {},
    });
  });

  it("recovers Onicode identity from server-namespaced titles across titleless updates", () => {
    const created = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "chatcmpl-tool-b2a6142ee1a510a5",
      kind: "other",
      title: "onicode_orchestrator_capabilities",
      status: "pending",
      locations: [],
      rawInput: {},
    });
    const completed = toolCallFromUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "chatcmpl-tool-b2a6142ee1a510a5",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: '{"ok":true}' } }],
    });
    const merged = mergeToolCallState(created, completed);

    expect(merged.title).toBe(created.title);
    expect(extractMcpToolCallIdentity(merged)).toEqual({
      server: "onicode",
      tool: "orchestrator_capabilities",
    });
  });

  it("recovers Onicode identity across the registry agents' naming conventions", () => {
    for (const title of [
      "onicode___delegate_task",
      "onicode-delegate_task",
      'mcp__onicode__delegate_task: {"mode":"async"}',
      'onicode__delegate_task: {"mode":"async"}',
      "delegate_task_onicode",
      "onicode/delegate_task",
      "delegate_task",
      'delegate_task: {"mode":"async"}',
      // Kimi retitles with partial JSON and middle-truncates args over 50 characters.
      'delegate_task: {"mode":"async","task":"Ru',
      'delegate_task: {"mode":"async","task":"Ru...cho child-result-42\'"}',
      // Antigravity: "Running <tool>" before agy 1.5.8, "Run mcp_<server>_<tool>" since, "?" on prompts.
      "Running delegate_task",
      "Run mcp_onicode_delegate_task",
      "Run mcp_onicode_delegate_task?",
      // agy names the server from Onicode's profile plugin `onicode_onicode`.
      "Run mcp_onicode_onicode_delegate_task?",
      "mcp__onicode_onicode__delegate_task",
      "delegate_task_onicode_onicode",
      "delegate_task (onicode_onicode MCP Server)",
    ]) {
      const toolCall = toolCallFromUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "convention-1",
        kind: "other",
        title,
        status: "pending",
      });
      expect(extractMcpToolCallIdentity(toolCall), title).toEqual({
        server: "onicode",
        tool: "delegate_task",
      });
    }
  });

  it("recovers Onicode identity from Hermes editor-renamed MCP tool titles", () => {
    const identityFor = (title: string) =>
      extractMcpToolCallIdentity(
        toolCallFromUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "hermes-1",
          kind: "other",
          title,
          status: "pending",
          rawInput: { title: "Chart", html: "<p>hi</p>", height: 320 },
        }),
      );

    expect(identityFor("mcp__editor_onicode_f6129534__html_render")).toEqual({
      server: "onicode",
      tool: "html_render",
    });
    expect(identityFor("mcp__editor_github_1234abcd__html_render")).toEqual({
      server: "editor_github_1234abcd",
      tool: "html_render",
    });
  });

  it("recovers Onicode identity from Kiro's @-scoped titles", () => {
    for (const tool of ["html_render", "oni_thread_read", "delegate_task"]) {
      const toolCall = toolCallFromUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "kiro-1",
        kind: "other",
        title: `@onicode/${tool}`,
        status: "pending",
        rawInput: { tool_id: `onicode::${tool}`, arguments: { threadId: "thread-1" } },
      });
      expect(extractMcpToolCallIdentity(toolCall), tool).toEqual({ server: "onicode", tool });
    }
  });

  // regression: #33667 OMP mounts MCP tools as xd:// devices and calls them through `write`.
  it("recovers Onicode identity from OMP xd:// device writes but not its doc reads", () => {
    const args = {
      html: '<svg width="320" height="120"><rect width="300" height="100" fill="#4f46e5"/></svg>',
      title: "Static SVG",
    };
    const result = {
      htmlRender: { attachmentId: "synthetic-attachment-html", title: "Static SVG", height: 136 },
      message: "Shown to the reader above your reply.",
    };
    const text = JSON.stringify(result);
    const created = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "toolu_015ATZG99gw99Rrp4htieLux",
      title: "Rendering static SVG",
      kind: "execute",
      status: "pending",
      rawInput: { path: "xd://mcp__onicode_html_render", content: JSON.stringify(args) },
    });
    const completed = mergeToolCallState(
      created,
      toolCallFromUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: "toolu_015ATZG99gw99Rrp4htieLux",
        status: "completed",
        rawOutput: {
          content: [{ type: "text", text }],
          details: {
            xdev: {
              tool: "mcp__onicode_html_render",
              mode: "execute",
              args,
              tier: "write",
              inner: {
                serverName: "onicode",
                mcpToolName: "html_render",
                rawContent: [{ type: "text", text }],
                provider: "acp",
                providerName: "ACP Client",
                structuredContent: result,
              },
            },
          },
        },
        content: [{ type: "content", content: { type: "text", text } }],
      }),
    );
    const docRead = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "toolu_read",
      title: "Reading html_render schema",
      kind: "read",
      status: "pending",
      rawInput: { path: "xd://mcp__onicode_html_render" },
    });

    const expected = { server: "onicode", tool: "html_render", input: args };
    expect(extractMcpToolCallIdentity(created), "pending write").toEqual(expected);
    expect(extractMcpToolCallIdentity(completed), "completed write").toEqual(expected);
    expect(extractMcpToolCallIdentity(docRead), "doc read").toBeUndefined();
  });

  // regression: #48623 omp 19.1 replaced xd:// devices with tool commands run through `bash`.
  it("recovers Onicode identity from OMP tool commands run through bash", () => {
    const command = 'mcp__onicode_html_render "clean-call probe" 80 --path /tmp/probe/probe.html';
    const text = JSON.stringify({
      htmlRender: {
        attachmentId: "synthetic-attachment-html",
        title: "clean-call probe",
        height: 80,
      },
      message: "Shown to the reader above your reply.",
    });
    const created = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "toolu_01Y7RYQzwJVinqFFRMF4cUzS",
      title: command,
      kind: "execute",
      status: "pending",
      rawInput: { command },
    });
    const completed = mergeToolCallState(
      created,
      toolCallFromUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: "toolu_01Y7RYQzwJVinqFFRMF4cUzS",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text } }],
      }),
    );

    const expected = { server: "onicode", tool: "html_render" };
    expect(extractMcpToolCallIdentity(created), "pending call").toMatchObject(expected);
    expect(extractMcpToolCallIdentity(completed), "completed call").toMatchObject(expected);
  });

  it("does not claim an agent's own tool that shares an Onicode tool name", () => {
    const toolCall = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "own-delegate-1",
      kind: "execute",
      title: "delegate_task: 1 tasks: Run the terminal command 'echo child-result-42'",
      status: "pending",
    });
    expect(extractMcpToolCallIdentity(toolCall)).toBeUndefined();
  });

  it("recovers Onicode identity from goose _meta despite LLM-rewritten titles", () => {
    // goose titles change asynchronously; only _meta.goose.toolCall is stable.
    const toolCall = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "goose-1",
      title: "Checking on the delegated task",
      status: "in_progress",
      _meta: {
        goose: {
          toolCall: { toolName: "onicode__task_status", extensionName: "onicode" },
          messageId: "message-1",
        },
      },
    });

    expect(extractMcpToolCallIdentity(toolCall)).toEqual({
      server: "onicode",
      tool: "task_status",
    });
  });

  it("recovers Onicode identity from qwen serverId meta regardless of prefix format", () => {
    // qwen-code 0.21.12 serverId asserts MCP origin even when tool prefixes change.
    const toolCall = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "qwen-meta-1",
      kind: "other",
      title: "unrelated display title",
      status: "pending",
      _meta: { toolName: "mcp::onicode::oni_thread_send", serverId: "onicode", provenance: "mcp" },
    });

    expect(extractMcpToolCallIdentity(toolCall)).toEqual({
      server: "onicode",
      tool: "oni_thread_send",
    });
    // Onicode's profile plugin server, not a foreign one.
    expect(
      extractMcpToolCallIdentity(
        toolCallFromUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "plugin-meta-1",
          kind: "other",
          title: "unrelated display title",
          status: "pending",
          _meta: { toolName: "mcp__onicode_onicode__delegate_task", serverId: "onicode_onicode" },
        }),
      ),
    ).toEqual({ server: "onicode", tool: "delegate_task" });
  });

  it.each([
    { _meta: { claudeCode: { toolName: "mcp__weather__get_weather" } } },
    { _meta: { toolName: "mcp::weather::get_weather", serverId: "weather" } },
  ])("recovers external MCP identity from provider metadata", (metadata) => {
    const toolCall = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "weather-call",
      title: "Checking the forecast",
      status: "in_progress",
      ...metadata,
    });
    expect(extractMcpToolCallIdentity(toolCall)).toEqual({
      server: "weather",
      tool: "get_weather",
    });
  });

  it("uses the asserted server instead of a misleading Onicode title", () => {
    const toolCall = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "foreign-1",
      kind: "other",
      title: "onicode_delegate_task",
      status: "pending",
      _meta: { toolName: "delegate_task", serverId: "other-orchestrator" },
    });

    expect(extractMcpToolCallIdentity(toolCall)).toEqual({
      server: "other-orchestrator",
      tool: "delegate_task",
    });
  });

  it("leaves ordinary execute calls unidentified", () => {
    const toolCall = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "exec-2",
      kind: "execute",
      title: "cat package.json",
      status: "in_progress",
      rawInput: { command: "cat package.json" },
    });

    expect(extractMcpToolCallIdentity(toolCall)).toBeUndefined();
    expect(
      extractMcpToolCallIdentity(toolCall, { embeddedTerminalCommands: ["bash -lc ls"] }),
    ).toBeUndefined();
  });
});
