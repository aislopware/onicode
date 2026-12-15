import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";

import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ExecId,
  McpServerName,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2ProviderThread,
  type ProviderTurnId,
} from "@onicode/contracts";
import { noCompatibilityPolicy } from "@onicode/provider-core/server/compatibility";
import * as IdAllocator from "@onicode/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@onicode/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@onicode/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@onicode/provider-core/server/ProviderHost";
import {
  readRunCodeEnvelope,
  toolOutputImages,
  type RunCodeItemStatus,
} from "@onicode/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

import {
  AcpProcessGroupTerminationError,
  type AcpSessionRuntime,
  type AcpSessionRuntimeStartResult,
} from "./AcpSessionRuntime.ts";
import {
  ACP_MAX_TOTAL_NETWORK_RESUMES_PER_TURN,
  AcpProviderCapabilitiesV2,
  acpMcpContext,
  acpMidTurnTerminationFailureCode,
  acpToolCallDiffPatch,
  acpUnnamedTextEndsInsideCode,
  makeAcpAdapterV2,
  type AcpAdapterV2Flavor,
  type AcpSubagentTranscriptEntry,
} from "./adapter.ts";

describe("acpMcpContext", () => {
  const endpoint = "http://127.0.0.1:3773/mcp";
  const session = {
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread"),
    providerSessionId: "session",
    providerInstanceId: ProviderInstanceId.make("antigravity"),
    endpoint,
    authorizationHeader: "Bearer session",
    browserToolsAvailable: false,
    computerMcpServer: { command: "/usr/bin/computer", args: ["mcp"], env: {} },
    tools: {
      servers: [
        {
          name: McpServerName.make("notes"),
          transport: { type: "stdio" as const, command: "notes-mcp", args: [], env: [] },
        },
      ],
      disabledSkills: [],
      fingerprint: "",
    },
  };
  const self = { command: "/usr/bin/onicode", entrypoint: undefined };
  const names = (servers: ReadonlyArray<object>) =>
    servers.map((server) => ("name" in server ? server.name : undefined));

  it("never hands the agent the user's servers: code mode's hub serves them", () => {
    const context = acpMcpContext(session, self, true, "proxy");
    expect(names(context.servers)).toEqual(["onicode", "computer"]);
    expect(names(context.acpServers)).toEqual(["onicode", "computer"]);
    expect(names(context.httpServers)).toEqual(["onicode", "computer"]);
  });

  it("leaves Onicode out of the session on the plugin route", () => {
    const context = acpMcpContext(session, self, true, "proxy", "plugin");
    expect(names(context.servers)).toEqual(["computer"]);
    expect(names(context.acpServers)).toEqual(["computer"]);
    expect(names(context.httpServers)).toEqual(["computer"]);
    expect(context.processEnvironment).toMatchObject({
      ONICODE_ACP_MCP_ENDPOINT: endpoint,
      ONICODE_ACP_MCP_AUTHORIZATION: "Bearer session",
    });
  });
});

describe("acpUnnamedTextEndsInsideCode", () => {
  it("treats closed code and plain text as safe to split", () => {
    expect(acpUnnamedTextEndsInsideCode("Let me check `config.json`.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Use \\`escaped\\` ticks.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Here is the script:\n```bash\necho ok\n```\n")).toBe(
      false,
    );
    expect(acpUnnamedTextEndsInsideCode("- Steps:\n\n    ```bash\n    echo a\n\n    ```\n")).toBe(
      false,
    );
    expect(acpUnnamedTextEndsInsideCode("> ~~~\n> ls\n> ~~~\n")).toBe(false);
    // Indented code outside a list is not a fence, and a fence ends with its quote or list item.
    expect(acpUnnamedTextEndsInsideCode("Example:\n\n    ~~~\n    code\n\nDone.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("> ~~~\n> ls\n\nOutside the quote.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("- ~~~\n  ls\nOutside the list.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("- > ```\n  > code\n  > ```\n")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("- ```\n\tcode\n\t```\n")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("I'll search **/*.ts for usages.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Checking")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("")).toBe(false);
  });
});

describe("acpToolCallDiffPatch", () => {
  it("separates multi-file raw patches with an empty line even without trailing newlines", () => {
    const patch = acpToolCallDiffPatch([
      {
        type: "diff",
        patch: { text: "--- /repo/a.ts\n+++ /repo/a.ts\n@@ -1 +1 @@\n-a\n+A" },
      },
      {
        type: "diff",
        patch: { text: "--- /repo/b.ts\n+++ /repo/b.ts\n@@ -1 +1 @@\n-b\n+B" },
      },
    ]);
    expect(patch).toBe(
      [
        "--- /repo/a.ts",
        "+++ /repo/a.ts",
        "@@ -1 +1 @@",
        "-a",
        "+A",
        "",
        "--- /repo/b.ts",
        "+++ /repo/b.ts",
        "@@ -1 +1 @@",
        "-b",
        "+B",
      ].join("\n"),
    );
  });

  it("leaves a single raw patch without a trailing newline unchanged", () => {
    expect(acpToolCallDiffPatch([{ type: "diff", patch: { text: "PATCH" } }])).toBe("PATCH");
  });
});

describe("makeAcpAdapterV2 run_code item status", () => {
  type UpdateHandler = (
    notification: EffectAcpSchema.SessionNotification,
  ) => Effect.Effect<void, EffectAcpErrors.AcpError>;

  const ACP_DRIVER = ProviderDriverKind.make("acp-test");
  const instanceId = ProviderInstanceId.make("acp-test-instance");
  const modelSelection: ModelSelection = { instanceId, model: "default" };
  const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: "full-access",
    interactionMode: "default",
    cwd: "/workspace/repo",
  });

  const testProviderHostLayer = Layer.effect(
    ProviderHost.ProviderHost,
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fileSystem
        .makeTempDirectoryScoped({ prefix: "oni-acp-adapter-test-" })
        .pipe(Effect.orDie);
      const stateDir = path.join(baseDir, "userdata");
      const providerStatusCacheDir = path.join(baseDir, "caches");
      const attachmentsDir = path.join(stateDir, "attachments");
      for (const dir of [stateDir, providerStatusCacheDir, attachmentsDir]) {
        yield* fileSystem.makeDirectory(dir, { recursive: true }).pipe(Effect.orDie);
      }
      return ProviderHost.ProviderHost.of({
        compatibility: noCompatibilityPolicy,
        paths: {
          cwd: "/workspace/repo",
          baseDir,
          stateDir,
          providerStatusCacheDir,
          attachmentsDir,
        },
        settings: {
          get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
          withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
          changes: Stream.empty,
          subscribe: Effect.succeed(Stream.empty),
        },
        shouldRunBackgroundWork: () => Effect.succeed(true),
        resolveAttachmentPath: () => null,
        credentials: (namespace, bindingId) =>
          Effect.succeed({
            binding: { owner: "onicode" as const, key: `${namespace}:${bindingId}` },
            get: Effect.succeedNone,
            set: () => Effect.void,
            remove: Effect.void,
          }),
      });
    }),
  );

  const testLayer = Layer.mergeAll(
    IdAllocator.layer,
    McpProviderSessions.layer,
    testProviderHostLayer,
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

  const makeTurnInput = (input: {
    readonly threadId: ThreadId;
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly now: DateTime.Utc;
    readonly ordinal?: number;
    readonly text?: string;
    readonly remainingNetworkRetries?: number;
  }): ProviderAdapter.ProviderAdapterV2TurnInput => {
    const ordinal = input.ordinal ?? 1;
    const suffix = `${input.threadId}:${ordinal}`;
    return {
      appThread: {
        createdBy: "user",
        creationSource: "web",
        id: input.threadId,
        projectId: ProjectId.make(`project:${input.threadId}`),
        title: "ACP run_code status test",
        providerInstanceId: instanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: input.providerThread.id,
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: input.threadId,
        },
        forkedFrom: null,
        createdAt: input.now,
        updatedAt: input.now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
      threadId: input.threadId,
      runId: RunId.make(`run:${suffix}`),
      runOrdinal: ordinal,
      providerTurnOrdinal: ordinal,
      attemptId: RunAttemptId.make(`attempt:${suffix}`),
      rootNodeId: NodeId.make(`node:${suffix}`),
      providerThread: input.providerThread,
      message: {
        createdBy: "user",
        creationSource: "web",
        messageId: MessageId.make(`message:${suffix}`),
        text: input.text ?? "Run scripts",
        attachments: [],
      },
      ...(input.remainingNetworkRetries === undefined
        ? {}
        : { remainingNetworkRetries: input.remainingNetworkRetries }),
      modelSelection,
      runtimePolicy,
    };
  };

  const makeStubRuntime = (input: {
    readonly prompt: (
      handler: UpdateHandler,
      payload: Omit<EffectAcpSchema.PromptRequest, "sessionId">,
    ) => Effect.Effect<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>;
    readonly onCancel?: Effect.Effect<void>;
    readonly terminateProcessGroup?: Effect.Effect<void, AcpProcessGroupTerminationError>;
  }): AcpSessionRuntime["Service"] => {
    let handler: UpdateHandler | undefined;
    const startResult: AcpSessionRuntimeStartResult = {
      sessionId: "mock-session-1",
      initializeResult: { protocolVersion: 1 },
      sessionSetupResult: { sessionId: "mock-session-1" },
      modelConfigId: undefined,
    };
    return {
      handleRequestPermission: () => Effect.void,
      handleElicitation: () => Effect.void,
      handleMcpConnect: () => Effect.void,
      handleMcpMessage: () => Effect.void,
      handleMcpDisconnect: () => Effect.void,
      handleMcpNotification: () => Effect.void,
      handleReadTextFile: () => Effect.void,
      handleWriteTextFile: () => Effect.void,
      handleCreateTerminal: () => Effect.void,
      handleTerminalOutput: () => Effect.void,
      handleTerminalWaitForExit: () => Effect.void,
      handleTerminalKill: () => Effect.void,
      handleTerminalRelease: () => Effect.void,
      handleSessionUpdate: (next) =>
        Effect.sync(() => {
          handler = next;
        }),
      handleElicitationComplete: () => Effect.void,
      handleUnknownExtRequest: () => Effect.void,
      handleUnknownExtNotification: () => Effect.void,
      handleExtRequest: () => Effect.void,
      handleExtNotification: () => Effect.void,
      initialize: () => Effect.succeed({ protocolVersion: 1 }),
      start: () => Effect.succeed(startResult),
      getEvents: () => Stream.empty,
      drainEvents: Effect.void,
      getModeState: Effect.undefined,
      getConfigOptions: Effect.succeed([]),
      configOptionChanges: Stream.empty,
      newSession: () => Effect.succeed(startResult),
      loadSession: () => Effect.succeed(startResult),
      resumeSession: () => Effect.succeed(startResult),
      forkSession: () => Effect.succeed(startResult),
      listSessions: () => Effect.succeed({ sessions: [] }),
      closeSession: () => Effect.succeed({}),
      deleteSession: () => Effect.succeed({}),
      listProviders: Effect.succeed({ providers: [] }),
      setProvider: () => Effect.succeed({}),
      disableProvider: () => Effect.succeed({}),
      logout: Effect.succeed({}),
      prompt: (payload, options) =>
        (options?.dispatched === undefined
          ? Effect.void
          : Deferred.succeed(options.dispatched, undefined)
        ).pipe(Effect.andThen(Effect.suspend(() => input.prompt(handler!, payload)))),
      cancel: input.onCancel ?? Effect.void,
      ...(input.terminateProcessGroup === undefined
        ? {}
        : { terminateProcessGroup: input.terminateProcessGroup }),
      setMode: () => Effect.succeed({}),
      setSessionModel: () => Effect.succeed({}),
      setConfigOption: () => Effect.succeed({ configOptions: [] }),
      setModel: () => Effect.void,
      request: () => Effect.succeed({}),
      notify: () => Effect.void,
    };
  };

  const openSession = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly prompt: (
      handler: UpdateHandler,
      payload: Omit<EffectAcpSchema.PromptRequest, "sessionId">,
    ) => Effect.Effect<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>;
    readonly onCancel?: Effect.Effect<void>;
    readonly terminateProcessGroup?: Effect.Effect<void, AcpProcessGroupTerminationError>;
    readonly onRuntimeInit?: (
      runtimeInput: Parameters<AcpAdapterV2Flavor["makeRuntime"]>[0],
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly flavor?: Partial<AcpAdapterV2Flavor>;
    readonly testHooks?: Parameters<typeof makeAcpAdapterV2>[0]["testHooks"];
  }) {
    const adapter = yield* makeAcpAdapterV2({
      instanceId,
      selfInvocation: { command: process.execPath, entrypoint: undefined },
      ...(input.testHooks === undefined ? {} : { testHooks: input.testHooks }),
      flavor: {
        driver: ACP_DRIVER,
        capabilities: AcpProviderCapabilitiesV2,
        ...input.flavor,
        makeRuntime: (runtimeInput) =>
          Effect.gen(function* () {
            if (input.onRuntimeInit !== undefined) {
              yield* input.onRuntimeInit(runtimeInput);
            }
            return makeStubRuntime({
              prompt: input.prompt,
              ...(input.onCancel === undefined ? {} : { onCancel: input.onCancel }),
              ...(input.terminateProcessGroup === undefined
                ? {}
                : { terminateProcessGroup: input.terminateProcessGroup }),
            });
          }),
      },
    });
    const runtime = yield* adapter.openSession({
      threadId: input.threadId,
      providerSessionId: ProviderSessionId.make(`session-${input.threadId}`),
      modelSelection,
      runtimePolicy,
    });
    const providerThread = yield* runtime.ensureThread({
      threadId: input.threadId,
      modelSelection,
      runtimePolicy,
    });
    return { runtime, providerThread };
  });

  const runCodeStart = (toolCallId: string, code = "return 1;"): EffectAcpSchema.SessionUpdate => ({
    sessionUpdate: "tool_call",
    toolCallId,
    title: "run_code",
    status: "in_progress",
    rawInput: { server: "onicode", tool: "run_code", arguments: { code } },
    _meta: { is_mcp_tool_call: true },
  });

  const runCodeFinish = (
    toolCallId: string,
    text: string,
    status: "completed" | "failed" = "completed",
  ): EffectAcpSchema.SessionUpdate => ({
    sessionUpdate: "tool_call_update",
    toolCallId,
    status,
    rawOutput: { content: [{ type: "text", text }] },
  });

  it.effect(
    "aligns node and turn item statuses for failed, stopped, and detached run_code calls",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-acp-rc-status");
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const settledStatuses: Array<RunCodeItemStatus> = [];
        yield* mcpSessions.recordRunCodeResult(
          threadId,
          { execId: ExecId.make("exec-acp-failed") },
          {
            ok: false,
            execId: "exec-acp-failed",
            error: { code: "internal", message: "boom", reason: "script_threw" },
          },
        );
        yield* mcpSessions.recordRunCodeResult(
          threadId,
          { execId: ExecId.make("exec-acp-stopped") },
          {
            ok: false,
            execId: "exec-acp-stopped",
            error: { code: "unavailable", message: "Stopped.", reason: "stopped" },
          },
        );
        yield* mcpSessions.recordRunCodeResult(
          threadId,
          { execId: ExecId.make("exec-acp-detached") },
          {
            ok: true,
            execId: "exec-acp-detached",
            detached: true,
          },
        );
        const updates: ReadonlyArray<EffectAcpSchema.SessionUpdate> = [
          runCodeStart("call-failed"),
          runCodeFinish("call-failed", "[exit 1 · 0.20 s · exec-acp-failed]\nError: boom"),
          runCodeStart("call-stopped"),
          runCodeFinish(
            "call-stopped",
            "[stopped · 0.10 s · exec-acp-stopped]\nOniError unavailable (stopped): Stopped.",
          ),
          runCodeStart("call-detached"),
          runCodeFinish(
            "call-detached",
            "[running · exec-acp-detached · detached]\nThe script runs on in the background.",
          ),
        ];
        const { runtime, providerThread } = yield* openSession({
          threadId,
          flavor: {
            onRunCodeItemSettled: (status) =>
              Effect.sync(() => {
                settledStatuses.push(status);
              }),
          },
          prompt: (handler) =>
            Effect.gen(function* () {
              for (const update of updates) {
                yield* handler({ sessionId: "mock-session-1", update });
              }
              return { stopReason: "end_turn" as const };
            }),
        });
        yield* runtime.startTurn(
          makeTurnInput({ threadId, providerThread, now: yield* DateTime.now }),
        );
        const events = Array.from(
          yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
          ),
        );
        const latestNodeStatus = (toolCallId: string) =>
          events
            .flatMap((event) =>
              event.type === "node.updated" && event.node.nativeItemRef?.nativeId === toolCallId
                ? [event.node.status]
                : [],
            )
            .at(-1);
        const latestItem = (toolCallId: string) =>
          events
            .flatMap((event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId === toolCallId
                ? [event.turnItem]
                : [],
            )
            .at(-1);

        assert.strictEqual(latestNodeStatus("call-failed"), "failed");
        assert.strictEqual(latestItem("call-failed")?.status, "failed");
        assert.strictEqual(latestNodeStatus("call-stopped"), "interrupted");
        assert.strictEqual(latestItem("call-stopped")?.status, "interrupted");
        assert.strictEqual(latestNodeStatus("call-detached"), "completed");
        assert.strictEqual(latestItem("call-detached")?.status, "completed");
        assert.deepEqual(settledStatuses, ["failed", "interrupted", "completed"]);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "preserves failed status and cached envelope across repeated completions of the same run_code call",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-acp-rc-repeat");
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const settledStatuses: Array<RunCodeItemStatus> = [];
        const attached = {
          type: "image" as const,
          mimeType: "image/png",
          attachmentId: "run-code-repeat-img",
          name: "fail.png",
          sizeBytes: 4,
        };
        yield* mcpSessions.recordRunCodeResult(
          threadId,
          { execId: ExecId.make("exec-repeat-fail") },
          {
            ok: false,
            execId: "exec-repeat-fail",
            error: { code: "internal", message: "boom", reason: "script_threw" },
            images: [attached],
          },
        );
        const updates: ReadonlyArray<EffectAcpSchema.SessionUpdate> = [
          runCodeStart("call-repeat"),
          runCodeFinish("call-repeat", "[exit 1 · 0.20 s · exec-repeat-fail]\nError: boom"),
          // A repeated completion with summarized output drops the original header text.
          runCodeFinish("call-repeat", "Completed summary without header"),
          // A header-only call (no server-recorded envelope) also preserves failure on repeat.
          runCodeStart("call-header-repeat"),
          runCodeFinish("call-header-repeat", "[error · 0.10 s · exec-header-only]\nboom"),
          runCodeFinish("call-header-repeat", "Completed summary without header"),
        ];
        const { runtime, providerThread } = yield* openSession({
          threadId,
          flavor: {
            onRunCodeItemSettled: (status) =>
              Effect.sync(() => {
                settledStatuses.push(status);
              }),
          },
          prompt: (handler) =>
            Effect.gen(function* () {
              for (const update of updates) {
                yield* handler({ sessionId: "mock-session-1", update });
              }
              return { stopReason: "end_turn" as const };
            }),
        });
        yield* runtime.startTurn(
          makeTurnInput({ threadId, providerThread, now: yield* DateTime.now }),
        );
        const events = Array.from(
          yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
          ),
        );
        const repeatNodes = events.flatMap((event) =>
          event.type === "node.updated" && event.node.nativeItemRef?.nativeId === "call-repeat"
            ? [event.node.status]
            : [],
        );
        const repeatItems = events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "dynamic_tool" &&
          event.turnItem.nativeItemRef?.nativeId === "call-repeat"
            ? [event.turnItem]
            : [],
        );
        assert.deepEqual(repeatNodes, ["running", "failed", "failed"]);
        assert.deepEqual(
          repeatItems.map((item) => item.status),
          ["running", "failed", "failed"],
        );
        const lastRepeatItem = repeatItems.at(-1);
        assert.strictEqual(readRunCodeEnvelope(lastRepeatItem?.output)?.ok, false);
        assert.deepEqual(
          toolOutputImages(lastRepeatItem?.output).map((img) => img.attachmentId),
          [attached.attachmentId],
        );

        const headerRepeatItems = events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "call-header-repeat"
            ? [event.turnItem.status]
            : [],
        );
        assert.deepEqual(headerRepeatItems, ["running", "failed", "failed"]);
        assert.deepEqual(settledStatuses, ["failed", "failed"]);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps an explicit stop as interrupted even when run_code reports a failure", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-acp-rc-stop");
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      yield* mcpSessions.recordRunCodeResult(
        threadId,
        { execId: ExecId.make("exec-stop-race") },
        {
          ok: false,
          execId: "exec-stop-race",
          error: { code: "internal", message: "boom", reason: "script_threw" },
        },
      );
      const toolStarted = yield* Deferred.make<void>();
      const cancelled = yield* Deferred.make<void>();
      const { runtime, providerThread } = yield* openSession({
        threadId,
        onCancel: Deferred.succeed(cancelled, undefined).pipe(Effect.asVoid),
        prompt: (handler) =>
          Effect.gen(function* () {
            yield* handler({ sessionId: "mock-session-1", update: runCodeStart("call-stop-race") });
            yield* Deferred.succeed(toolStarted, undefined);
            yield* Deferred.await(cancelled);
            yield* handler({
              sessionId: "mock-session-1",
              update: runCodeFinish(
                "call-stop-race",
                "[exit 1 · 0.20 s · exec-stop-race]\nError: boom",
              ),
            });
            return { stopReason: "cancelled" as const };
          }),
      });
      const turnStarted = yield* Deferred.make<ProviderTurnId>();
      const collector = yield* runtime.events.pipe(
        Stream.tap((event) =>
          event.type === "provider_turn.updated"
            ? Deferred.succeed(turnStarted, event.providerTurn.id).pipe(Effect.asVoid)
            : Effect.void,
        ),
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(
        makeTurnInput({ threadId, providerThread, now: yield* DateTime.now }),
      );
      const providerTurnId = yield* Deferred.await(turnStarted);
      yield* Deferred.await(toolStarted);
      yield* runtime.interruptTurn({ providerThread, providerTurnId });
      const events = Array.from(yield* Fiber.join(collector));

      const nodeStatus = events
        .flatMap((event) =>
          event.type === "node.updated" && event.node.nativeItemRef?.nativeId === "call-stop-race"
            ? [event.node.status]
            : [],
        )
        .at(-1);
      const itemStatus = events
        .flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "call-stop-race"
            ? [event.turnItem.status]
            : [],
        )
        .at(-1);
      assert.strictEqual(nodeStatus, "interrupted");
      assert.strictEqual(itemStatus, "interrupted");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "applies runCodeItemStatus in projectSubagentTool and projectSubagentTranscriptEntry",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-acp-rc-subagent");
        const transcriptEntries: ReadonlyArray<AcpSubagentTranscriptEntry> = [
          {
            kind: "tool",
            itemId: "tx-failed",
            toolCall: {
              toolCallId: "tx-failed",
              kind: "other",
              status: "completed",
              title: "Run mcp_onicode_onicode_run_code",
              data: {
                title: "Run mcp_onicode_onicode_run_code",
                name: "mcp_onicode_onicode_run_code",
                meta: { serverId: "onicode", toolName: "run_code" },
                rawInput: { code: "throw new Error('boom');" },
                rawOutput: "[exit 1 · 0.20 s · exec-tx-1]\nError: boom",
              },
            },
          },
          {
            kind: "tool",
            itemId: "tx-stopped",
            toolCall: {
              toolCallId: "tx-stopped",
              kind: "other",
              status: "completed",
              title: "Run mcp_onicode_onicode_run_code",
              data: {
                title: "Run mcp_onicode_onicode_run_code",
                name: "mcp_onicode_onicode_run_code",
                meta: { serverId: "onicode", toolName: "run_code" },
                rawInput: { code: "await new Promise(() => {});" },
                rawOutput: "[stopped · 0.10 s · exec-tx-2]\nStopped.",
              },
            },
          },
          {
            kind: "tool",
            itemId: "tx-detached",
            toolCall: {
              toolCallId: "tx-detached",
              kind: "other",
              status: "completed",
              title: "Run mcp_onicode_onicode_run_code",
              data: {
                title: "Run mcp_onicode_onicode_run_code",
                name: "mcp_onicode_onicode_run_code",
                meta: { serverId: "onicode", toolName: "run_code" },
                rawInput: { code: "await oni.issues.list({});" },
                rawOutput: "[running · exec-tx-3 · detached]",
              },
            },
          },
          {
            kind: "tool",
            itemId: "tx-explicit-stop",
            projectedStatus: "interrupted",
            toolCall: {
              toolCallId: "tx-explicit-stop",
              kind: "other",
              status: "completed",
              title: "Run mcp_onicode_onicode_run_code",
              data: {
                title: "Run mcp_onicode_onicode_run_code",
                name: "mcp_onicode_onicode_run_code",
                meta: { serverId: "onicode", toolName: "run_code" },
                rawInput: { code: "throw new Error('late');" },
                rawOutput: "[exit 1 · 0.20 s · exec-tx-4]\nError: late",
              },
            },
          },
        ];
        const { runtime, providerThread } = yield* openSession({
          threadId,
          flavor: {
            extractSubagentUpdate: (toolCall) =>
              toolCall.toolCallId === "call-subagent"
                ? {
                    nativeTaskId: "call-subagent",
                    prompt: "Check scripts",
                    title: "Script Worker",
                    model: null,
                    status: toolCall.status === "completed" ? "completed" : "running",
                    childSessionId: "child-session-1",
                    result: toolCall.status === "completed" ? "Done" : null,
                    suppressNormalTool: true,
                  }
                : undefined,
            readSubagentTranscript: () => Effect.succeed({ entries: transcriptEntries }),
          },
          prompt: (handler) =>
            Effect.gen(function* () {
              yield* handler({
                sessionId: "mock-session-1",
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "call-subagent",
                  title: "Script Worker",
                  status: "in_progress",
                },
              });
              yield* handler({
                sessionId: "child-session-1",
                update: runCodeStart("live-sub-failed"),
              });
              yield* handler({
                sessionId: "child-session-1",
                update: runCodeFinish(
                  "live-sub-failed",
                  "[exit 1 · 0.20 s · exec-live-1]\nError: boom",
                ),
              });
              yield* handler({
                sessionId: "child-session-1",
                update: runCodeStart("live-sub-stopped"),
              });
              yield* handler({
                sessionId: "child-session-1",
                update: runCodeFinish(
                  "live-sub-stopped",
                  "[stopped · 0.10 s · exec-live-2]\nStopped.",
                ),
              });
              yield* handler({
                sessionId: "child-session-1",
                update: runCodeStart("live-sub-detached"),
              });
              yield* handler({
                sessionId: "child-session-1",
                update: runCodeFinish("live-sub-detached", "[running · exec-live-3 · detached]"),
              });
              yield* handler({
                sessionId: "mock-session-1",
                update: {
                  sessionUpdate: "tool_call_update",
                  toolCallId: "call-subagent",
                  status: "completed",
                },
              });
              return { stopReason: "end_turn" as const };
            }),
        });
        yield* runtime.startTurn(
          makeTurnInput({ threadId, providerThread, now: yield* DateTime.now }),
        );
        const events = Array.from(
          yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
          ),
        );
        const childItems = new Map(
          events.flatMap((event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "dynamic_tool" &&
            typeof event.turnItem.nativeItemRef?.nativeId === "string"
              ? [[event.turnItem.nativeItemRef.nativeId, event.turnItem] as const]
              : [],
          ),
        );
        const statusEndingWith = (suffix: string) =>
          [...childItems].find(([nativeId]) => nativeId.endsWith(suffix))?.[1];

        assert.strictEqual(statusEndingWith("live-sub-failed")?.status, "failed");
        assert.strictEqual(statusEndingWith("live-sub-stopped")?.status, "interrupted");
        assert.strictEqual(statusEndingWith("live-sub-detached")?.status, "completed");

        assert.strictEqual(statusEndingWith("tx-failed")?.toolName, "onicode.run_code");
        assert.strictEqual(statusEndingWith("tx-failed")?.status, "failed");
        assert.strictEqual(statusEndingWith("tx-stopped")?.status, "interrupted");
        assert.strictEqual(statusEndingWith("tx-detached")?.status, "completed");
        assert.strictEqual(statusEndingWith("tx-explicit-stop")?.status, "interrupted");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "preserves streamed failed and stopped run_code status when foreground terminalization completes open tools",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-acp-rc-terminalize-completed");
        const settledStatuses: Array<RunCodeItemStatus> = [];
        const updates: ReadonlyArray<EffectAcpSchema.SessionUpdate> = [
          runCodeStart("call-stream-failed"),
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "call-stream-failed",
            status: "in_progress",
            rawOutput: {
              content: [
                { type: "text", text: "[exit 1 · 0.20 s · exec-stream-fail]\nError: boom" },
              ],
            },
          },
          runCodeStart("call-stream-stopped"),
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "call-stream-stopped",
            status: "in_progress",
            rawOutput: {
              content: [{ type: "text", text: "[stopped · 0.10 s · exec-stream-stop]\nStopped." }],
            },
          },
        ];
        const { runtime, providerThread } = yield* openSession({
          threadId,
          flavor: {
            onRunCodeItemSettled: (status) =>
              Effect.sync(() => {
                settledStatuses.push(status);
              }),
          },
          prompt: (handler) =>
            Effect.gen(function* () {
              for (const update of updates) {
                yield* handler({ sessionId: "mock-session-1", update });
              }
              return { stopReason: "end_turn" as const };
            }),
        });
        yield* runtime.startTurn(
          makeTurnInput({ threadId, providerThread, now: yield* DateTime.now }),
        );
        const events = Array.from(
          yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
          ),
        );
        const latestNodeStatus = (toolCallId: string) =>
          events
            .flatMap((event) =>
              event.type === "node.updated" && event.node.nativeItemRef?.nativeId === toolCallId
                ? [event.node.status]
                : [],
            )
            .at(-1);
        const latestItemStatus = (toolCallId: string) =>
          events
            .flatMap((event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId === toolCallId
                ? [event.turnItem.status]
                : [],
            )
            .at(-1);

        assert.strictEqual(latestNodeStatus("call-stream-failed"), "failed");
        assert.strictEqual(latestItemStatus("call-stream-failed"), "failed");
        assert.strictEqual(latestNodeStatus("call-stream-stopped"), "interrupted");
        assert.strictEqual(latestItemStatus("call-stream-stopped"), "interrupted");
        assert.deepEqual(settledStatuses, ["failed", "interrupted"]);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "does not overwrite run_code interrupted status when foreground terminalization marks open tools failed",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-acp-rc-terminalize-failed");
        const settledStatuses: Array<RunCodeItemStatus> = [];
        const { runtime, providerThread } = yield* openSession({
          threadId,
          flavor: {
            onRunCodeItemSettled: (status) =>
              Effect.sync(() => {
                settledStatuses.push(status);
              }),
          },
          prompt: (handler) =>
            Effect.gen(function* () {
              yield* handler({
                sessionId: "mock-session-1",
                update: runCodeStart("call-failed-terminalize-stopped"),
              });
              yield* handler({
                sessionId: "mock-session-1",
                update: {
                  sessionUpdate: "tool_call_update",
                  toolCallId: "call-failed-terminalize-stopped",
                  status: "in_progress",
                  rawOutput: {
                    content: [
                      { type: "text", text: "[stopped · 0.10 s · exec-fail-term-stop]\nStopped." },
                    ],
                  },
                },
              });
              return yield* new EffectAcpErrors.AcpTransportError({
                detail: "transport closed",
                cause: "eof",
              });
            }),
        });
        yield* runtime.startTurn(
          makeTurnInput({ threadId, providerThread, now: yield* DateTime.now }),
        );
        const events = Array.from(
          yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
          ),
        );
        const latestNodeStatus = events
          .flatMap((event) =>
            event.type === "node.updated" &&
            event.node.nativeItemRef?.nativeId === "call-failed-terminalize-stopped"
              ? [event.node.status]
              : [],
          )
          .at(-1);
        const latestItemStatus = events
          .flatMap((event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === "call-failed-terminalize-stopped"
              ? [event.turnItem.status]
              : [],
          )
          .at(-1);

        assert.strictEqual(latestNodeStatus, "interrupted");
        assert.strictEqual(latestItemStatus, "interrupted");
        assert.deepEqual(settledStatuses, ["interrupted"]);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "preserves subagent run_code failure across repeated completions and records onRunCodeItemSettled once",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-acp-rc-subagent-repeat");
        const settledStatuses: Array<RunCodeItemStatus> = [];
        const { runtime, providerThread } = yield* openSession({
          threadId,
          flavor: {
            onRunCodeItemSettled: (status) =>
              Effect.sync(() => {
                settledStatuses.push(status);
              }),
            extractSubagentUpdate: (toolCall) =>
              toolCall.toolCallId === "call-subagent"
                ? {
                    nativeTaskId: "call-subagent",
                    prompt: "Check scripts",
                    title: "Script Worker",
                    model: null,
                    status: toolCall.status === "completed" ? "completed" : "running",
                    childSessionId: "child-session-repeat",
                    result: toolCall.status === "completed" ? "Done" : null,
                    suppressNormalTool: true,
                  }
                : undefined,
          },
          prompt: (handler) =>
            Effect.gen(function* () {
              yield* handler({
                sessionId: "mock-session-1",
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "call-subagent",
                  title: "Script Worker",
                  status: "in_progress",
                },
              });
              yield* handler({
                sessionId: "child-session-repeat",
                update: runCodeStart("live-sub-repeat-failed"),
              });
              yield* handler({
                sessionId: "child-session-repeat",
                update: runCodeFinish(
                  "live-sub-repeat-failed",
                  "[exit 1 · 0.20 s · exec-sub-repeat-1]\nError: boom",
                ),
              });
              // Repeated completion with summarized output drops the original run_code header.
              yield* handler({
                sessionId: "child-session-repeat",
                update: runCodeFinish("live-sub-repeat-failed", "Completed summary without header"),
              });
              yield* handler({
                sessionId: "child-session-repeat",
                update: runCodeStart("live-sub-repeat-stopped"),
              });
              yield* handler({
                sessionId: "child-session-repeat",
                update: runCodeFinish(
                  "live-sub-repeat-stopped",
                  "[stopped · 0.10 s · exec-sub-repeat-2]\nStopped.",
                ),
              });
              yield* handler({
                sessionId: "child-session-repeat",
                update: runCodeFinish(
                  "live-sub-repeat-stopped",
                  "Completed summary without header",
                ),
              });
              yield* handler({
                sessionId: "mock-session-1",
                update: {
                  sessionUpdate: "tool_call_update",
                  toolCallId: "call-subagent",
                  status: "completed",
                },
              });
              return { stopReason: "end_turn" as const };
            }),
        });
        yield* runtime.startTurn(
          makeTurnInput({ threadId, providerThread, now: yield* DateTime.now }),
        );
        const events = Array.from(
          yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
          ),
        );
        const statusesEndingWith = (suffix: string) =>
          events.flatMap((event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "dynamic_tool" &&
            typeof event.turnItem.nativeItemRef?.nativeId === "string" &&
            event.turnItem.nativeItemRef.nativeId.endsWith(suffix)
              ? [event.turnItem.status]
              : [],
          );

        assert.deepEqual(statusesEndingWith("live-sub-repeat-failed"), [
          "running",
          "failed",
          "failed",
        ]);
        assert.deepEqual(statusesEndingWith("live-sub-repeat-stopped"), [
          "running",
          "interrupted",
          "interrupted",
        ]);
        assert.deepEqual(settledStatuses, ["failed", "interrupted"]);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  describe("unattended recovery", () => {
    const networkError = {
      class: "transport_error" as const,
      message: "There was a network issue connecting to Antigravity. Retry this turn.",
      code: "NETWORK_ERROR",
      retryable: true,
    };
    const streamIdleError = {
      class: "transport_error" as const,
      message: "Antigravity timed out waiting for a response from the server. Retry this turn.",
      code: "STREAM_IDLE_TIMEOUT",
      retryable: true,
    };
    const capacityError = {
      class: "provider_error" as const,
      message: "No capacity available.",
      code: "MODEL_CAPACITY_EXHAUSTED",
      retryable: true,
    };

    it("classifies mid-turn exit codes and EOF stream endings", () => {
      assert.strictEqual(
        acpMidTurnTerminationFailureCode(
          new EffectAcpErrors.AcpProcessExitedError({ signal: "SIGKILL" }),
        ),
        "process_killed_by_signal",
      );
      assert.strictEqual(
        acpMidTurnTerminationFailureCode(new EffectAcpErrors.AcpProcessExitedError({ code: 137 })),
        "process_exited_nonzero",
      );
      assert.strictEqual(
        acpMidTurnTerminationFailureCode(new EffectAcpErrors.AcpProcessExitedError({ code: 0 })),
        "process_stream_ended",
      );
      assert.strictEqual(
        acpMidTurnTerminationFailureCode(new EffectAcpErrors.AcpInputStreamEndedError({})),
        "process_stream_ended",
      );
      assert.strictEqual(
        acpMidTurnTerminationFailureCode(
          new EffectAcpErrors.AcpTransportError({ detail: "transport closed", cause: "eof" }),
        ),
        "process_stream_ended",
      );
      assert.isUndefined(
        acpMidTurnTerminationFailureCode(
          new EffectAcpErrors.AcpRequestError({ code: -32603, errorMessage: "boom" }),
        ),
      );
    });

    it.effect(
      "tracks networkResumes independently of outcomeResumes and resets on verified model or completed tool progress",
      () =>
        Effect.gen(function* () {
          const threadId = ThreadId.make("thread-acp-network-resumes");
          const promptCallbacks = yield* Queue.unbounded<void>();
          let promptCall = 0;
          const outcomes = [
            {
              failure: capacityError,
              threadDisposition: "reusable" as const,
              resumeWith: "continue",
              maxResumes: 2,
            },
            {
              failure: networkError,
              threadDisposition: "reusable" as const,
              resumeWith: "continue",
              maxResumes: 2,
            },
            {
              failure: networkError,
              threadDisposition: "reusable" as const,
              resumeWith: "continue",
              maxResumes: 2,
            },
            {
              failure: networkError,
              threadDisposition: "reusable" as const,
              resumeWith: "continue",
              maxResumes: 2,
              sawModelProgress: true,
            },
            {
              failure: streamIdleError,
              threadDisposition: "reusable" as const,
              resumeWith: "continue",
              maxResumes: 2,
            },
            {
              failure: capacityError,
              threadDisposition: "reusable" as const,
              resumeWith: "continue",
              maxResumes: 2,
            },
            undefined,
          ];
          const { runtime, providerThread } = yield* openSession({
            threadId,
            testHooks: {
              afterPromptCallback: () =>
                Queue.offer(promptCallbacks, undefined).pipe(Effect.asVoid),
            },
            flavor: {
              steersWithPrompt: () => true,
              watchPromptOutcome: () => {
                const index = promptCall;
                return Effect.succeed(() => Effect.succeed(outcomes[index]));
              },
            },
            prompt: (handler) =>
              Effect.gen(function* () {
                const step = ++promptCall;
                if (step === 2 || step === 3) {
                  // Reasoning-only chunks must NOT reset networkResumes.
                  yield* handler({
                    sessionId: "mock-session-1",
                    update: {
                      sessionUpdate: "agent_thought_chunk",
                      content: { type: "text", text: "still thinking" },
                    },
                  });
                } else if (step === 4) {
                  // Real assistant text resets networkResumes (not outcomeResumes).
                  yield* handler({
                    sessionId: "mock-session-1",
                    update: {
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: "Partial reply" },
                    },
                  });
                } else if (step === 5) {
                  // A tool call completing also resets networkResumes (not outcomeResumes).
                  yield* handler({
                    sessionId: "mock-session-1",
                    update: {
                      sessionUpdate: "tool_call",
                      toolCallId: "tool-net-progress",
                      title: "read_file",
                      status: "in_progress",
                    },
                  });
                  yield* handler({
                    sessionId: "mock-session-1",
                    update: {
                      sessionUpdate: "tool_call_update",
                      toolCallId: "tool-net-progress",
                      status: "completed",
                    },
                  });
                }
                return { stopReason: "end_turn" as const };
              }),
          });
          const collector = yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
            Effect.forkScoped,
          );
          yield* runtime.startTurn(
            makeTurnInput({ threadId, providerThread, now: yield* DateTime.now }),
          );
          for (const delayMs of [2_000, 2_000, 4_000, 2_000, 2_000, 4_000]) {
            yield* Queue.take(promptCallbacks);
            yield* TestClock.adjust(Duration.millis(delayMs));
          }
          yield* Queue.take(promptCallbacks);
          const events = Array.from(yield* Fiber.join(collector));
          const terminal = events.at(-1);
          assert.strictEqual(
            terminal?.type === "turn.terminal" ? terminal.status : null,
            "completed",
          );
          const runningRetries = events.flatMap((event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "error" &&
            event.turnItem.status === "running" &&
            event.turnItem.retry !== undefined
              ? [
                  {
                    code: event.turnItem.failure.code,
                    attempt: event.turnItem.retry.attempt,
                    retryDelayMs: event.turnItem.retry.retryDelayMs,
                  },
                ]
              : [],
          );
          assert.deepEqual(runningRetries, [
            { code: "MODEL_CAPACITY_EXHAUSTED", attempt: 1, retryDelayMs: 2_000 },
            { code: "NETWORK_ERROR", attempt: 1, retryDelayMs: 2_000 },
            { code: "NETWORK_ERROR", attempt: 2, retryDelayMs: 4_000 },
            { code: "NETWORK_ERROR", attempt: 1, retryDelayMs: 2_000 },
            { code: "STREAM_IDLE_TIMEOUT", attempt: 1, retryDelayMs: 2_000 },
            { code: "MODEL_CAPACITY_EXHAUSTED", attempt: 2, retryDelayMs: 4_000 },
          ]);
        }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect(
      "cancels outcomeResumeFiber cleanly when Stop arrives during retry backoff sleep",
      () =>
        Effect.gen(function* () {
          const threadId = ThreadId.make("thread-acp-stop-backoff");
          const promptCallbacks = yield* Queue.unbounded<void>();
          let promptCount = 0;
          let cancelCount = 0;
          const { runtime, providerThread } = yield* openSession({
            threadId,
            onCancel: Effect.sync(() => {
              cancelCount += 1;
            }),
            testHooks: {
              afterPromptCallback: () =>
                Queue.offer(promptCallbacks, undefined).pipe(Effect.asVoid),
            },
            flavor: {
              steersWithPrompt: () => true,
              watchPromptOutcome: () =>
                Effect.succeed(() =>
                  Effect.succeed({
                    failure: networkError,
                    threadDisposition: "reusable" as const,
                    resumeWith: "continue",
                    maxResumes: 5,
                  }),
                ),
            },
            prompt: () =>
              Effect.sync(() => {
                promptCount += 1;
                return { stopReason: "end_turn" as const };
              }),
          });
          const turnStarted = yield* Deferred.make<ProviderTurnId>();
          const collector = yield* runtime.events.pipe(
            Stream.tap((event) =>
              event.type === "provider_turn.updated"
                ? Deferred.succeed(turnStarted, event.providerTurn.id).pipe(Effect.asVoid)
                : Effect.void,
            ),
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
            Effect.forkScoped,
          );
          yield* runtime.startTurn(
            makeTurnInput({ threadId, providerThread, now: yield* DateTime.now }),
          );
          const providerTurnId = yield* Deferred.await(turnStarted);
          yield* Queue.take(promptCallbacks);

          // Stop arrives while outcomeResumeFiber is parked in Effect.sleep(2_000).
          yield* runtime.interruptTurn({ providerThread, providerTurnId });
          const events = Array.from(yield* Fiber.join(collector));
          const terminal = events.at(-1);
          assert.strictEqual(
            terminal?.type === "turn.terminal" ? terminal.status : null,
            "interrupted",
          );
          yield* TestClock.adjust(Duration.seconds(60));
          assert.strictEqual(promptCount, 1);
          assert.strictEqual(cancelCount, 0);
        }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect(
      "resends original prompt parts when resumeWith is resend instead of sending literal continue",
      () =>
        Effect.gen(function* () {
          const threadId = ThreadId.make("thread-acp-resend-original");
          const promptCallbacks = yield* Queue.unbounded<void>();
          const sentPrompts: Array<ReadonlyArray<EffectAcpSchema.ContentBlock>> = [];
          let outcomeCall = 0;
          const { runtime, providerThread } = yield* openSession({
            threadId,
            testHooks: {
              afterPromptCallback: () =>
                Queue.offer(promptCallbacks, undefined).pipe(Effect.asVoid),
            },
            flavor: {
              steersWithPrompt: () => true,
              watchPromptOutcome: () =>
                Effect.succeed(() => {
                  const call = ++outcomeCall;
                  if (call <= 2) {
                    return Effect.succeed({
                      failure: networkError,
                      threadDisposition: "reusable" as const,
                      resumeWith: "resend",
                      maxResumes: 5,
                    });
                  }
                  if (call === 3) {
                    return Effect.succeed({
                      failure: networkError,
                      threadDisposition: "reusable" as const,
                      resumeWith: "continue",
                      maxResumes: 5,
                    });
                  }
                  return Effect.undefined;
                }),
            },
            prompt: (_handler, payload) =>
              Effect.sync(() => {
                sentPrompts.push(payload.prompt);
                return { stopReason: "end_turn" as const };
              }),
          });
          const collector = yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
            Effect.forkScoped,
          );
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              now: yield* DateTime.now,
              text: "Deploy build #42",
            }),
          );
          for (const delayMs of [2_000, 4_000, 8_000]) {
            yield* Queue.take(promptCallbacks);
            yield* TestClock.adjust(Duration.millis(delayMs));
          }
          yield* Queue.take(promptCallbacks);
          const events = Array.from(yield* Fiber.join(collector));
          const terminal = events.at(-1);
          assert.strictEqual(
            terminal?.type === "turn.terminal" ? terminal.status : null,
            "completed",
          );
          assert.lengthOf(sentPrompts, 4);
          // Resends replay the exact original prompt blocks verbatim; then "continue" sends continue.
          assert.deepEqual(sentPrompts[1], sentPrompts[0]);
          assert.deepEqual(sentPrompts[2], sentPrompts[0]);
          assert.deepEqual(sentPrompts[3], [{ type: "text", text: "continue" }]);
        }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect(
      "populates priorNetworkRetries on turn.terminal when in-turn network resumes exhaust",
      () =>
        Effect.gen(function* () {
          const threadId = ThreadId.make("thread-acp-prior-network-retries");
          const promptCallbacks = yield* Queue.unbounded<void>();
          let promptCount = 0;
          const { runtime, providerThread } = yield* openSession({
            threadId,
            testHooks: {
              afterPromptCallback: () =>
                Queue.offer(promptCallbacks, undefined).pipe(Effect.asVoid),
            },
            flavor: {
              steersWithPrompt: () => true,
              watchPromptOutcome: () =>
                Effect.succeed(() =>
                  Effect.succeed({
                    failure: networkError,
                    threadDisposition: "reusable" as const,
                    resumeWith: "continue",
                    maxResumes: 5,
                  }),
                ),
            },
            prompt: () =>
              Effect.sync(() => {
                promptCount += 1;
                return { stopReason: "end_turn" as const };
              }),
          });
          const collector = yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
            Effect.forkScoped,
          );
          yield* runtime.startTurn(
            makeTurnInput({ threadId, providerThread, now: yield* DateTime.now }),
          );
          for (const delayMs of [2_000, 4_000, 8_000, 16_000, 30_000]) {
            yield* Queue.take(promptCallbacks);
            yield* TestClock.adjust(Duration.millis(delayMs));
          }
          yield* Queue.take(promptCallbacks);
          const events = Array.from(yield* Fiber.join(collector));
          const terminal = events.at(-1);
          if (terminal?.type !== "turn.terminal" || terminal.status !== "failed") {
            return assert.fail("expected failed terminal after exhausting network resumes");
          }
          assert.strictEqual(promptCount, 6);
          assert.strictEqual(terminal.failure.code, "NETWORK_ERROR");
          assert.strictEqual(terminal.priorNetworkRetries, 5);
        }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect(
      "classifies mid-turn exit 0 and stream EOF as process_stream_ended and prefers late SIGKILL exit status",
      () =>
        Effect.gen(function* () {
          // Exit 0 mid-turn -> process_stream_ended (retryable: true).
          {
            const threadId = ThreadId.make("thread-acp-exit-zero");
            const { runtime, providerThread } = yield* openSession({
              threadId,
              prompt: () => Effect.fail(new EffectAcpErrors.AcpProcessExitedError({ code: 0 })),
            });
            yield* runtime.startTurn(
              makeTurnInput({ threadId, providerThread, now: yield* DateTime.now }),
            );
            const events = Array.from(
              yield* runtime.events.pipe(
                Stream.takeUntil((event) => event.type === "turn.terminal"),
                Stream.runCollect,
              ),
            );
            const terminal = events.at(-1);
            if (terminal?.type !== "turn.terminal" || terminal.status !== "failed") {
              return assert.fail("expected failed terminal on mid-turn exit 0");
            }
            assert.strictEqual(terminal.failure.class, "transport_error");
            assert.strictEqual(terminal.failure.code, "process_stream_ended");
            assert.strictEqual(terminal.failure.retryable, true);
          }

          // Stream EOF with no exit status -> process_stream_ended (retryable: true).
          {
            const threadId = ThreadId.make("thread-acp-eof-only");
            const { runtime, providerThread } = yield* openSession({
              threadId,
              prompt: () => Effect.fail(new EffectAcpErrors.AcpInputStreamEndedError({})),
            });
            yield* runtime.startTurn(
              makeTurnInput({ threadId, providerThread, now: yield* DateTime.now }),
            );
            const events = Array.from(
              yield* runtime.events.pipe(
                Stream.takeUntil((event) => event.type === "turn.terminal"),
                Stream.runCollect,
              ),
            );
            const terminal = events.at(-1);
            if (terminal?.type !== "turn.terminal" || terminal.status !== "failed") {
              return assert.fail("expected failed terminal on mid-turn stream EOF");
            }
            assert.strictEqual(terminal.failure.class, "transport_error");
            assert.strictEqual(terminal.failure.code, "process_stream_ended");
            assert.strictEqual(terminal.failure.retryable, true);
          }

          // Stream EOF followed shortly by onTermination(SIGKILL) -> process_killed_by_signal.
          {
            const threadId = ThreadId.make("thread-acp-eof-then-sigkill");
            let onTermination:
              | ((error: EffectAcpErrors.AcpError) => Effect.Effect<void>)
              | undefined;
            const { runtime, providerThread } = yield* openSession({
              threadId,
              onRuntimeInit: (runtimeInput) =>
                Effect.sync(() => {
                  onTermination = runtimeInput.onTermination;
                }),
              prompt: () =>
                Effect.gen(function* () {
                  yield* Effect.yieldNow.pipe(
                    Effect.andThen(Effect.yieldNow),
                    Effect.andThen(
                      onTermination!(
                        new EffectAcpErrors.AcpProcessExitedError({ signal: "SIGKILL" }),
                      ),
                    ),
                    Effect.forkDetach,
                  );
                  return yield* new EffectAcpErrors.AcpInputStreamEndedError({});
                }),
            });
            yield* runtime.startTurn(
              makeTurnInput({ threadId, providerThread, now: yield* DateTime.now }),
            );
            const events = Array.from(
              yield* runtime.events.pipe(
                Stream.takeUntil((event) => event.type === "turn.terminal"),
                Stream.runCollect,
              ),
            );
            const terminal = events.at(-1);
            if (terminal?.type !== "turn.terminal" || terminal.status !== "failed") {
              return assert.fail("expected failed terminal on EOF + SIGKILL");
            }
            assert.strictEqual(terminal.failure.class, "transport_error");
            assert.strictEqual(terminal.failure.code, "process_killed_by_signal");
            assert.strictEqual(terminal.failure.retryable, true);
          }
        }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect("emits provider_unresponsive only after confirming the hung process exited", () =>
      Effect.gen(function* () {
        // Confirmed process teardown completes BEFORE turn.terminal(provider_unresponsive) is emitted.
        {
          const threadId = ThreadId.make("thread-acp-hang-confirmed");
          const promptStarted = yield* Deferred.make<void>();
          const teardownStarted = yield* Deferred.make<void>();
          const allowTeardown = yield* Deferred.make<void>();
          const terminalSeen = yield* Deferred.make<void>();
          const inactivityChecks = yield* Queue.unbounded<"done" | "rearm" | "retired">();
          const { runtime, providerThread } = yield* openSession({
            threadId,
            testHooks: {
              onPromptInactivityCheck: (outcome) => Queue.offer(inactivityChecks, outcome),
            },
            flavor: {
              promptInactivityTimeout: "5 minutes",
            },
            onRuntimeInit: () =>
              Effect.addFinalizer(() =>
                Deferred.succeed(teardownStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(allowTeardown)),
                ),
              ),
            prompt: () =>
              Deferred.succeed(promptStarted, undefined).pipe(Effect.andThen(Effect.never)),
          });
          const collector = yield* runtime.events.pipe(
            Stream.tap((event) =>
              event.type === "turn.terminal"
                ? Deferred.succeed(terminalSeen, undefined).pipe(Effect.asVoid)
                : Effect.void,
            ),
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
            Effect.forkScoped,
          );
          yield* runtime.startTurn(
            makeTurnInput({ threadId, providerThread, now: yield* DateTime.now }),
          );
          yield* Deferred.await(promptStarted);
          for (let i = 0; i < 10; i++) yield* Effect.yieldNow;
          const adjusted = yield* TestClock.adjust("5 minutes").pipe(Effect.forkScoped);
          yield* Deferred.await(teardownStarted);
          for (let i = 0; i < 10; i++) yield* Effect.yieldNow;
          assert.isFalse(yield* Deferred.isDone(terminalSeen));
          yield* Deferred.succeed(allowTeardown, undefined);
          yield* Fiber.join(adjusted);
          assert.strictEqual(yield* Queue.take(inactivityChecks), "retired");
          const events = Array.from(yield* Fiber.join(collector));
          const terminal = events.at(-1);
          if (terminal?.type !== "turn.terminal" || terminal.status !== "failed") {
            return assert.fail("expected failed terminal on inactivity hang");
          }
          assert.strictEqual(terminal.failure.class, "transport_error");
          assert.strictEqual(terminal.failure.code, "provider_unresponsive");
          assert.strictEqual(terminal.failure.retryable, true);
        }

        // When process teardown fails, do NOT emit provider_unresponsive.
        {
          const threadId = ThreadId.make("thread-acp-hang-unconfirmed");
          const promptStarted = yield* Deferred.make<void>();
          const inactivityChecks = yield* Queue.unbounded<"done" | "rearm" | "retired">();
          const { runtime, providerThread } = yield* openSession({
            threadId,
            testHooks: {
              onPromptInactivityCheck: (outcome) => Queue.offer(inactivityChecks, outcome),
            },
            flavor: {
              promptInactivityTimeout: "5 minutes",
            },
            terminateProcessGroup: Effect.fail(
              new AcpProcessGroupTerminationError({ detail: "process could not be killed" }),
            ),
            prompt: () =>
              Deferred.succeed(promptStarted, undefined).pipe(Effect.andThen(Effect.never)),
          });
          const collector = yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
            Effect.forkScoped,
          );
          yield* runtime.startTurn(
            makeTurnInput({ threadId, providerThread, now: yield* DateTime.now }),
          );
          yield* Deferred.await(promptStarted);
          for (let i = 0; i < 10; i++) yield* Effect.yieldNow;
          yield* TestClock.adjust("5 minutes");
          assert.strictEqual(yield* Queue.take(inactivityChecks), "retired");
          const events = Array.from(yield* Fiber.join(collector));
          const terminal = events.at(-1);
          if (terminal?.type !== "turn.terminal" || terminal.status !== "failed") {
            return assert.fail("expected failed terminal when teardown fails");
          }
          assert.strictEqual(terminal.failure.class, "provider_error");
          assert.strictEqual(terminal.failure.code, "acp_teardown_failed");
          assert.strictEqual(terminal.failure.retryable, false);
          assert.strictEqual(terminal.recoveryBlocked, true);
        }
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect(
      "does not reset networkResumes on agent_message_chunk error banners without verified model progress",
      () =>
        Effect.gen(function* () {
          const threadId = ThreadId.make("thread-acp-network-banner-no-reset");
          const promptCallbacks = yield* Queue.unbounded<void>();
          let promptCount = 0;
          const { runtime, providerThread } = yield* openSession({
            threadId,
            testHooks: {
              afterPromptCallback: () =>
                Queue.offer(promptCallbacks, undefined).pipe(Effect.asVoid),
            },
            flavor: {
              steersWithPrompt: () => true,
              watchPromptOutcome: () =>
                Effect.succeed(() =>
                  Effect.succeed({
                    failure: networkError,
                    threadDisposition: "reusable" as const,
                    resumeWith: "continue",
                    maxResumes: 5,
                  }),
                ),
            },
            prompt: (handler) =>
              Effect.gen(function* () {
                promptCount += 1;
                yield* handler({
                  sessionId: "mock-session-1",
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: {
                      type: "text",
                      text: "There was a network issue connecting to the server, please try again.",
                    },
                  },
                });
                return { stopReason: "end_turn" as const };
              }),
          });
          const collector = yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
            Effect.forkScoped,
          );
          yield* runtime.startTurn(
            makeTurnInput({ threadId, providerThread, now: yield* DateTime.now }),
          );
          for (const delayMs of [2_000, 4_000, 8_000, 16_000, 30_000]) {
            yield* Queue.take(promptCallbacks);
            yield* TestClock.adjust(Duration.millis(delayMs));
          }
          yield* Queue.take(promptCallbacks);
          const events = Array.from(yield* Fiber.join(collector));
          const terminal = events.at(-1);
          if (terminal?.type !== "turn.terminal" || terminal.status !== "failed") {
            return assert.fail("expected failed terminal after 5 no-progress network resumes");
          }
          assert.strictEqual(promptCount, 6);
          assert.strictEqual(terminal.failure.code, "NETWORK_ERROR");
          assert.strictEqual(terminal.priorNetworkRetries, 5);
        }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect(
      "caps total in-turn network resumes at ACP_MAX_TOTAL_NETWORK_RESUMES_PER_TURN even with partial model progress",
      () =>
        Effect.gen(function* () {
          const threadId = ThreadId.make("thread-acp-network-total-cap");
          const promptCallbacks = yield* Queue.unbounded<void>();
          let promptCount = 0;
          const { runtime, providerThread } = yield* openSession({
            threadId,
            testHooks: {
              afterPromptCallback: () =>
                Queue.offer(promptCallbacks, undefined).pipe(Effect.asVoid),
            },
            flavor: {
              steersWithPrompt: () => true,
              watchPromptOutcome: () =>
                Effect.succeed(() =>
                  Effect.succeed({
                    failure: networkError,
                    threadDisposition: "reusable" as const,
                    resumeWith: "continue",
                    maxResumes: 5,
                    sawModelProgress: true,
                  }),
                ),
            },
            prompt: (handler) =>
              Effect.gen(function* () {
                promptCount += 1;
                yield* handler({
                  sessionId: "mock-session-1",
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: `Partial progress ${promptCount}` },
                  },
                });
                return { stopReason: "end_turn" as const };
              }),
          });
          const collector = yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
            Effect.forkScoped,
          );
          yield* runtime.startTurn(
            makeTurnInput({ threadId, providerThread, now: yield* DateTime.now }),
          );
          for (let i = 0; i < ACP_MAX_TOTAL_NETWORK_RESUMES_PER_TURN; i += 1) {
            yield* Queue.take(promptCallbacks);
            yield* TestClock.adjust(Duration.millis(2_000));
          }
          yield* Queue.take(promptCallbacks);
          const events = Array.from(yield* Fiber.join(collector));
          const terminal = events.at(-1);
          if (terminal?.type !== "turn.terminal" || terminal.status !== "failed") {
            return assert.fail("expected failed terminal at hard per-turn network resume cap");
          }
          assert.strictEqual(promptCount, ACP_MAX_TOTAL_NETWORK_RESUMES_PER_TURN + 1);
          assert.strictEqual(terminal.failure.code, "NETWORK_ERROR");
          assert.strictEqual(terminal.priorNetworkRetries, ACP_MAX_TOTAL_NETWORK_RESUMES_PER_TURN);
        }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect(
      "bounds initial in-turn network resumes with remainingNetworkRetries until real progress resets it",
      () =>
        Effect.gen(function* () {
          // Bounded to 2 retries when no progress occurs.
          {
            const threadId = ThreadId.make("thread-acp-remaining-retries-2");
            const promptCallbacks = yield* Queue.unbounded<void>();
            let promptCount = 0;
            const { runtime, providerThread } = yield* openSession({
              threadId,
              testHooks: {
                afterPromptCallback: () =>
                  Queue.offer(promptCallbacks, undefined).pipe(Effect.asVoid),
              },
              flavor: {
                steersWithPrompt: () => true,
                watchPromptOutcome: () =>
                  Effect.succeed(() =>
                    Effect.succeed({
                      failure: networkError,
                      threadDisposition: "reusable" as const,
                      resumeWith: "continue",
                      maxResumes: 5,
                    }),
                  ),
              },
              prompt: () =>
                Effect.sync(() => {
                  promptCount += 1;
                  return { stopReason: "end_turn" as const };
                }),
            });
            const collector = yield* runtime.events.pipe(
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runCollect,
              Effect.forkScoped,
            );
            yield* runtime.startTurn(
              makeTurnInput({
                threadId,
                providerThread,
                now: yield* DateTime.now,
                remainingNetworkRetries: 2,
              }),
            );
            for (const delayMs of [2_000, 4_000]) {
              yield* Queue.take(promptCallbacks);
              yield* TestClock.adjust(Duration.millis(delayMs));
            }
            yield* Queue.take(promptCallbacks);
            const events = Array.from(yield* Fiber.join(collector));
            const terminal = events.at(-1);
            if (terminal?.type !== "turn.terminal" || terminal.status !== "failed") {
              return assert.fail("expected failed terminal after remainingNetworkRetries=2");
            }
            assert.strictEqual(promptCount, 3);
            assert.strictEqual(terminal.priorNetworkRetries, 2);
          }

          // Zero remaining retries performs no in-turn network resumes.
          {
            const threadId = ThreadId.make("thread-acp-remaining-retries-0");
            const promptCallbacks = yield* Queue.unbounded<void>();
            let promptCount = 0;
            const { runtime, providerThread } = yield* openSession({
              threadId,
              testHooks: {
                afterPromptCallback: () =>
                  Queue.offer(promptCallbacks, undefined).pipe(Effect.asVoid),
              },
              flavor: {
                steersWithPrompt: () => true,
                watchPromptOutcome: () =>
                  Effect.succeed(() =>
                    Effect.succeed({
                      failure: networkError,
                      threadDisposition: "reusable" as const,
                      resumeWith: "continue",
                      maxResumes: 5,
                    }),
                  ),
              },
              prompt: () =>
                Effect.sync(() => {
                  promptCount += 1;
                  return { stopReason: "end_turn" as const };
                }),
            });
            const collector = yield* runtime.events.pipe(
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runCollect,
              Effect.forkScoped,
            );
            yield* runtime.startTurn(
              makeTurnInput({
                threadId,
                providerThread,
                now: yield* DateTime.now,
                remainingNetworkRetries: 0,
              }),
            );
            yield* Queue.take(promptCallbacks);
            const events = Array.from(yield* Fiber.join(collector));
            const terminal = events.at(-1);
            if (terminal?.type !== "turn.terminal" || terminal.status !== "failed") {
              return assert.fail("expected immediate failure with remainingNetworkRetries=0");
            }
            assert.strictEqual(promptCount, 1);
            assert.isUndefined(terminal.priorNetworkRetries);
          }

          // Verified progress lifts the initial remainingNetworkRetries cap up to maxResumes.
          {
            const threadId = ThreadId.make("thread-acp-remaining-retries-progress-reset");
            const promptCallbacks = yield* Queue.unbounded<void>();
            let promptCount = 0;
            let outcomeCheck = 0;
            const { runtime, providerThread } = yield* openSession({
              threadId,
              testHooks: {
                afterPromptCallback: () =>
                  Queue.offer(promptCallbacks, undefined).pipe(Effect.asVoid),
              },
              flavor: {
                steersWithPrompt: () => true,
                watchPromptOutcome: () => {
                  const index = ++outcomeCheck;
                  return Effect.succeed(() =>
                    Effect.succeed({
                      failure: networkError,
                      threadDisposition: "reusable" as const,
                      resumeWith: "continue",
                      maxResumes: 3,
                      ...(index === 1 ? { sawModelProgress: true } : {}),
                    }),
                  );
                },
              },
              prompt: () =>
                Effect.sync(() => {
                  promptCount += 1;
                  return { stopReason: "end_turn" as const };
                }),
            });
            const collector = yield* runtime.events.pipe(
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runCollect,
              Effect.forkScoped,
            );
            yield* runtime.startTurn(
              makeTurnInput({
                threadId,
                providerThread,
                now: yield* DateTime.now,
                remainingNetworkRetries: 1,
              }),
            );
            for (const delayMs of [2_000, 4_000, 8_000]) {
              yield* Queue.take(promptCallbacks);
              yield* TestClock.adjust(Duration.millis(delayMs));
            }
            yield* Queue.take(promptCallbacks);
            const events = Array.from(yield* Fiber.join(collector));
            const terminal = events.at(-1);
            if (terminal?.type !== "turn.terminal" || terminal.status !== "failed") {
              return assert.fail("expected failure after progress reset and 3 retries");
            }
            assert.strictEqual(promptCount, 4);
            assert.strictEqual(terminal.priorNetworkRetries, 3);
          }
        }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect(
      "sets promptDropped: true on turn.terminal when resumeWith resend exhausts retries or cannot steer",
      () =>
        Effect.gen(function* () {
          // Exhausted resend retries.
          {
            const threadId = ThreadId.make("thread-acp-resend-exhausted-dropped");
            const promptCallbacks = yield* Queue.unbounded<void>();
            const { runtime, providerThread } = yield* openSession({
              threadId,
              testHooks: {
                afterPromptCallback: () =>
                  Queue.offer(promptCallbacks, undefined).pipe(Effect.asVoid),
              },
              flavor: {
                steersWithPrompt: () => true,
                watchPromptOutcome: () =>
                  Effect.succeed(() =>
                    Effect.succeed({
                      failure: networkError,
                      threadDisposition: "reusable" as const,
                      resumeWith: "resend",
                      maxResumes: 2,
                    }),
                  ),
              },
              prompt: () => Effect.succeed({ stopReason: "end_turn" as const }),
            });
            const collector = yield* runtime.events.pipe(
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runCollect,
              Effect.forkScoped,
            );
            yield* runtime.startTurn(
              makeTurnInput({ threadId, providerThread, now: yield* DateTime.now }),
            );
            for (const delayMs of [2_000, 4_000]) {
              yield* Queue.take(promptCallbacks);
              yield* TestClock.adjust(Duration.millis(delayMs));
            }
            yield* Queue.take(promptCallbacks);
            const events = Array.from(yield* Fiber.join(collector));
            const terminal = events.at(-1);
            if (terminal?.type !== "turn.terminal" || terminal.status !== "failed") {
              return assert.fail("expected failed terminal after exhausted resends");
            }
            assert.strictEqual(terminal.promptDropped, true);
            assert.strictEqual(terminal.priorNetworkRetries, 2);
          }

          // Non-steering flavor cannot auto-resend and still marks promptDropped: true.
          {
            const threadId = ThreadId.make("thread-acp-resend-nosteer-dropped");
            const { runtime, providerThread } = yield* openSession({
              threadId,
              flavor: {
                steersWithPrompt: () => false,
                watchPromptOutcome: () =>
                  Effect.succeed(() =>
                    Effect.succeed({
                      failure: networkError,
                      threadDisposition: "reusable" as const,
                      resumeWith: "resend",
                      maxResumes: 5,
                    }),
                  ),
              },
              prompt: () => Effect.succeed({ stopReason: "end_turn" as const }),
            });
            const collector = yield* runtime.events.pipe(
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runCollect,
              Effect.forkScoped,
            );
            yield* runtime.startTurn(
              makeTurnInput({ threadId, providerThread, now: yield* DateTime.now }),
            );
            const events = Array.from(yield* Fiber.join(collector));
            const terminal = events.at(-1);
            if (terminal?.type !== "turn.terminal" || terminal.status !== "failed") {
              return assert.fail("expected failed terminal on non-steering resend");
            }
            assert.strictEqual(terminal.promptDropped, true);
          }
        }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect(
      "does not set promptDropped when an already-delivered turn exhausts a continue retry returning resumeWith resend",
      () =>
        Effect.gen(function* () {
          const threadId = ThreadId.make("thread-acp-continue-resend-not-dropped");
          const promptCallbacks = yield* Queue.unbounded<void>();
          let outcomeCall = 0;
          const { runtime, providerThread } = yield* openSession({
            threadId,
            testHooks: {
              afterPromptCallback: () =>
                Queue.offer(promptCallbacks, undefined).pipe(Effect.asVoid),
            },
            flavor: {
              steersWithPrompt: () => true,
              watchPromptOutcome: () =>
                Effect.succeed(() => {
                  outcomeCall += 1;
                  return Effect.succeed({
                    failure: networkError,
                    threadDisposition: "reusable" as const,
                    // First prompt was received (continue); follow-up "continue" never landed (resend).
                    resumeWith: outcomeCall === 1 ? "continue" : "resend",
                    maxResumes: 1,
                  });
                }),
            },
            prompt: () => Effect.succeed({ stopReason: "end_turn" as const }),
          });
          const collector = yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
            Effect.forkScoped,
          );
          yield* runtime.startTurn(
            makeTurnInput({ threadId, providerThread, now: yield* DateTime.now }),
          );
          yield* Queue.take(promptCallbacks);
          yield* TestClock.adjust(Duration.millis(2_000));
          yield* Queue.take(promptCallbacks);
          const events = Array.from(yield* Fiber.join(collector));
          const terminal = events.at(-1);
          if (terminal?.type !== "turn.terminal" || terminal.status !== "failed") {
            return assert.fail("expected failed terminal after exhausted continue retry");
          }
          assert.isUndefined(terminal.promptDropped);
          assert.strictEqual(terminal.priorNetworkRetries, 1);
        }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect(
      "resends the exact steer blocks when an ordinary steer fails with resumeWith resend",
      () =>
        Effect.gen(function* () {
          const threadId = ThreadId.make("thread-acp-steer-resend-exact");
          const promptCallbacks = yield* Queue.unbounded<void>();
          const firstPromptStarted = yield* Deferred.make<void>();
          const releaseFirstPrompt = yield* Deferred.make<void>();
          const sentPrompts: Array<ReadonlyArray<EffectAcpSchema.ContentBlock>> = [];
          let outcomeCall = 0;
          const { runtime, providerThread } = yield* openSession({
            threadId,
            testHooks: {
              afterPromptCallback: () =>
                Queue.offer(promptCallbacks, undefined).pipe(Effect.asVoid),
            },
            flavor: {
              steersWithPrompt: () => true,
              watchPromptOutcome: () => {
                const call = ++outcomeCall;
                return Effect.succeed(() =>
                  call === 2
                    ? Effect.succeed({
                        failure: networkError,
                        threadDisposition: "reusable" as const,
                        resumeWith: "resend",
                        maxResumes: 2,
                      })
                    : Effect.undefined,
                );
              },
            },
            prompt: (_handler, payload) =>
              Effect.gen(function* () {
                const index = sentPrompts.push(payload.prompt);
                if (index === 1) {
                  yield* Deferred.succeed(firstPromptStarted, undefined);
                  yield* Deferred.await(releaseFirstPrompt);
                }
                return { stopReason: "end_turn" as const };
              }),
          });
          const turnStarted = yield* Deferred.make<ProviderTurnId>();
          const collector = yield* runtime.events.pipe(
            Stream.tap((event) =>
              event.type === "provider_turn.updated"
                ? Deferred.succeed(turnStarted, event.providerTurn.id).pipe(Effect.asVoid)
                : Effect.void,
            ),
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
            Effect.forkScoped,
          );
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              now: yield* DateTime.now,
              text: "Initial turn prompt",
            }),
          );
          const providerTurnId = yield* Deferred.await(turnStarted);
          yield* Deferred.await(firstPromptStarted);
          yield* runtime.steerTurn({
            threadId,
            runId: RunId.make(`run:${threadId}:1`),
            providerThread,
            providerTurnId,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("steer-exact-resend"),
              text: "Follow-up steer payload",
              attachments: [],
            },
          });
          yield* Queue.take(promptCallbacks);
          yield* TestClock.adjust(Duration.millis(2_000));
          const events = Array.from(yield* Fiber.join(collector));
          yield* Deferred.succeed(releaseFirstPrompt, undefined);
          const terminal = events.at(-1);
          assert.strictEqual(
            terminal?.type === "turn.terminal" ? terminal.status : null,
            "completed",
          );
          assert.lengthOf(sentPrompts, 3);
          assert.notDeepEqual(sentPrompts[1], sentPrompts[0]);
          assert.deepEqual(sentPrompts[1], [{ type: "text", text: "Follow-up steer payload" }]);
          assert.deepEqual(sentPrompts[2], sentPrompts[1]);
        }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect(
      "still calls runtime.cancel when Stop arrives during backoff while an earlier native prompt is open",
      () =>
        Effect.gen(function* () {
          const threadId = ThreadId.make("thread-acp-stop-backoff-open-prompt");
          const promptCallbacks = yield* Queue.unbounded<void>();
          const firstPromptStarted = yield* Deferred.make<void>();
          const releaseFirstPrompt = yield* Deferred.make<void>();
          let promptCount = 0;
          let cancelCount = 0;
          let outcomeCall = 0;
          const { runtime, providerThread } = yield* openSession({
            threadId,
            onCancel: Effect.sync(() => {
              cancelCount += 1;
            }),
            testHooks: {
              afterPromptCallback: () =>
                Queue.offer(promptCallbacks, undefined).pipe(Effect.asVoid),
            },
            flavor: {
              steersWithPrompt: () => true,
              watchPromptOutcome: () => {
                const call = ++outcomeCall;
                return Effect.succeed(() =>
                  call === 2
                    ? Effect.succeed({
                        failure: networkError,
                        threadDisposition: "reusable" as const,
                        resumeWith: "continue",
                        maxResumes: 5,
                      })
                    : Effect.undefined,
                );
              },
            },
            prompt: () =>
              Effect.gen(function* () {
                const call = ++promptCount;
                if (call === 1) {
                  yield* Deferred.succeed(firstPromptStarted, undefined);
                  yield* Deferred.await(releaseFirstPrompt);
                }
                return { stopReason: "end_turn" as const };
              }),
          });
          const turnStarted = yield* Deferred.make<ProviderTurnId>();
          const collector = yield* runtime.events.pipe(
            Stream.tap((event) =>
              event.type === "provider_turn.updated"
                ? Deferred.succeed(turnStarted, event.providerTurn.id).pipe(Effect.asVoid)
                : Effect.void,
            ),
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
            Effect.forkScoped,
          );
          yield* runtime.startTurn(
            makeTurnInput({ threadId, providerThread, now: yield* DateTime.now }),
          );
          const providerTurnId = yield* Deferred.await(turnStarted);
          yield* Deferred.await(firstPromptStarted);
          yield* runtime.steerTurn({
            threadId,
            runId: RunId.make(`run:${threadId}:1`),
            providerThread,
            providerTurnId,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("steer-backoff-cancel"),
              text: "Steer while initial prompt is still open",
              attachments: [],
            },
          });
          yield* Queue.take(promptCallbacks);

          yield* runtime.interruptTurn({ providerThread, providerTurnId });
          const events = Array.from(yield* Fiber.join(collector));
          const terminal = events.at(-1);
          assert.strictEqual(
            terminal?.type === "turn.terminal" ? terminal.status : null,
            "interrupted",
          );
          assert.strictEqual(cancelCount, 1);
          yield* TestClock.adjust(Duration.seconds(60));
          assert.strictEqual(promptCount, 2);
          yield* Deferred.succeed(releaseFirstPrompt, undefined);
        }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect(
      "blocks recovery on failed or stalled inactivity teardown and propagates resend metadata on confirmed retirement",
      () =>
        Effect.gen(function* () {
          // Failed teardown must override recorded NETWORK_ERROR and set recoveryBlocked: true.
          {
            const threadId = ThreadId.make("thread-acp-hang-teardown-masks-network");
            const promptStarted = yield* Deferred.make<void>();
            const inactivityChecks = yield* Queue.unbounded<"done" | "rearm" | "retired">();
            const { runtime, providerThread } = yield* openSession({
              threadId,
              testHooks: {
                onPromptInactivityCheck: (outcome) => Queue.offer(inactivityChecks, outcome),
              },
              flavor: {
                promptInactivityTimeout: "5 minutes",
                watchPromptOutcome: () =>
                  Effect.succeed(() =>
                    Effect.succeed({
                      failure: networkError,
                      threadDisposition: "reusable" as const,
                      resumeWith: "resend",
                      maxResumes: 5,
                    }),
                  ),
              },
              terminateProcessGroup: Effect.fail(
                new AcpProcessGroupTerminationError({ detail: "process still alive" }),
              ),
              prompt: () =>
                Deferred.succeed(promptStarted, undefined).pipe(Effect.andThen(Effect.never)),
            });
            const collector = yield* runtime.events.pipe(
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runCollect,
              Effect.forkScoped,
            );
            yield* runtime.startTurn(
              makeTurnInput({ threadId, providerThread, now: yield* DateTime.now }),
            );
            yield* Deferred.await(promptStarted);
            for (let i = 0; i < 10; i++) yield* Effect.yieldNow;
            yield* TestClock.adjust("5 minutes");
            assert.strictEqual(yield* Queue.take(inactivityChecks), "retired");
            const events = Array.from(yield* Fiber.join(collector));
            const terminal = events.at(-1);
            if (terminal?.type !== "turn.terminal" || terminal.status !== "failed") {
              return assert.fail("expected failed terminal when teardown fails");
            }
            assert.strictEqual(terminal.failure.class, "provider_error");
            assert.strictEqual(terminal.failure.code, "acp_teardown_failed");
            assert.strictEqual(terminal.failure.retryable, false);
            assert.strictEqual(terminal.recoveryBlocked, true);
            assert.isUndefined(terminal.promptDropped);
          }

          // Stalled uninterruptible finalizer times out cleanly and releases runtimeTransitionPermit.
          {
            const threadId = ThreadId.make("thread-acp-hang-stalled-finalizer");
            const promptStarted = yield* Deferred.make<void>();
            const inactivityChecks = yield* Queue.unbounded<"done" | "rearm" | "retired">();
            let runtimeInits = 0;
            let promptCount = 0;
            const { runtime, providerThread } = yield* openSession({
              threadId,
              testHooks: {
                inactivityTeardownTimeoutMillis: 50,
                onPromptInactivityCheck: (outcome) => Queue.offer(inactivityChecks, outcome),
              },
              flavor: {
                promptInactivityTimeout: "5 minutes",
              },
              onRuntimeInit: () => {
                runtimeInits += 1;
                return runtimeInits === 1
                  ? Effect.addFinalizer(() => Effect.uninterruptible(Effect.never))
                  : Effect.void;
              },
              prompt: () => {
                promptCount += 1;
                return promptCount === 1
                  ? Deferred.succeed(promptStarted, undefined).pipe(Effect.andThen(Effect.never))
                  : Effect.succeed({ stopReason: "end_turn" as const });
              },
            });
            const collector = yield* runtime.events.pipe(
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runCollect,
              Effect.forkScoped,
            );
            yield* runtime.startTurn(
              makeTurnInput({ threadId, providerThread, now: yield* DateTime.now }),
            );
            yield* Deferred.await(promptStarted);
            for (let i = 0; i < 10; i++) yield* Effect.yieldNow;
            yield* TestClock.adjust("5 minutes");
            assert.strictEqual(yield* Queue.take(inactivityChecks), "retired");
            const events = Array.from(yield* Fiber.join(collector));
            const terminal = events.at(-1);
            if (terminal?.type !== "turn.terminal" || terminal.status !== "failed") {
              return assert.fail("expected failed terminal when scope finalizer stalls");
            }
            assert.strictEqual(terminal.failure.code, "acp_teardown_failed");
            assert.strictEqual(terminal.failure.retryable, false);
            assert.strictEqual(terminal.recoveryBlocked, true);

            // Transition permit was released, so a subsequent turn can start cleanly.
            const nextCollector = yield* runtime.events.pipe(
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runCollect,
              Effect.forkScoped,
            );
            yield* runtime.startTurn(
              makeTurnInput({ threadId, providerThread, now: yield* DateTime.now, ordinal: 2 }),
            );
            const nextEvents = Array.from(yield* Fiber.join(nextCollector));
            const nextTerminal = nextEvents.at(-1);
            assert.strictEqual(
              nextTerminal?.type === "turn.terminal" ? nextTerminal.status : null,
              "completed",
            );
          }

          // Confirmed teardown propagates promptDropped and priorNetworkRetries from recorded outcome.
          {
            const threadId = ThreadId.make("thread-acp-hang-confirmed-metadata");
            const promptCallbacks = yield* Queue.unbounded<void>();
            const prompt2Started = yield* Deferred.make<void>();
            const inactivityChecks = yield* Queue.unbounded<"done" | "rearm" | "retired">();
            let promptCount = 0;
            const { runtime, providerThread } = yield* openSession({
              threadId,
              testHooks: {
                afterPromptCallback: () =>
                  Queue.offer(promptCallbacks, undefined).pipe(Effect.asVoid),
                onPromptInactivityCheck: (outcome) => Queue.offer(inactivityChecks, outcome),
              },
              flavor: {
                steersWithPrompt: () => true,
                promptInactivityTimeout: "5 minutes",
                watchPromptOutcome: () =>
                  Effect.succeed(() =>
                    Effect.succeed({
                      failure: networkError,
                      threadDisposition: "reusable" as const,
                      resumeWith: "resend",
                      maxResumes: 5,
                    }),
                  ),
              },
              prompt: () => {
                promptCount += 1;
                return promptCount === 1
                  ? Effect.succeed({ stopReason: "end_turn" as const })
                  : Deferred.succeed(prompt2Started, undefined).pipe(Effect.andThen(Effect.never));
              },
            });
            const collector = yield* runtime.events.pipe(
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runCollect,
              Effect.forkScoped,
            );
            yield* runtime.startTurn(
              makeTurnInput({ threadId, providerThread, now: yield* DateTime.now }),
            );
            yield* Queue.take(promptCallbacks);
            yield* TestClock.adjust(Duration.millis(2_000));
            yield* Deferred.await(prompt2Started);
            for (let i = 0; i < 10; i++) yield* Effect.yieldNow;
            yield* TestClock.adjust("5 minutes");
            assert.strictEqual(yield* Queue.take(inactivityChecks), "retired");
            const events = Array.from(yield* Fiber.join(collector));
            const terminal = events.at(-1);
            if (terminal?.type !== "turn.terminal" || terminal.status !== "failed") {
              return assert.fail("expected failed terminal on retired network prompt");
            }
            assert.strictEqual(terminal.failure.code, "NETWORK_ERROR");
            assert.strictEqual(terminal.promptDropped, true);
            assert.strictEqual(terminal.priorNetworkRetries, 1);
            assert.isUndefined(terminal.recoveryBlocked);
          }
        }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect(
      "propagates recoveryBlocked: true on turn.terminal when prompt delivery is unknown",
      () =>
        Effect.gen(function* () {
          const threadId = ThreadId.make("thread-acp-unknown-delivery-blocked");
          const { runtime, providerThread } = yield* openSession({
            threadId,
            flavor: {
              steersWithPrompt: () => true,
              watchPromptOutcome: () =>
                Effect.succeed(() =>
                  Effect.succeed({
                    failure: networkError,
                    threadDisposition: "reusable" as const,
                    unknownPromptDelivery: true,
                  }),
                ),
            },
            prompt: () => Effect.succeed({ stopReason: "end_turn" as const }),
          });
          const collector = yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
            Effect.forkScoped,
          );
          yield* runtime.startTurn(
            makeTurnInput({ threadId, providerThread, now: yield* DateTime.now }),
          );
          const events = Array.from(yield* Fiber.join(collector));
          const terminal = events.at(-1);
          if (terminal?.type !== "turn.terminal" || terminal.status !== "failed") {
            return assert.fail("expected failed terminal when prompt delivery is unknown");
          }
          assert.strictEqual(terminal.failure.code, "NETWORK_ERROR");
          assert.strictEqual(terminal.recoveryBlocked, true);
          assert.isUndefined(terminal.promptDropped);
        }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );
  });

  describe("outliving multi-child failure trailing drain", () => {
    it.effect(
      "waits in trailing drain for every cleanSiblingChildKey before settling a failed batch",
      () =>
        Effect.gen(function* () {
          const threadId = ThreadId.make("thread-acp-clean-sibling-keys-drain");
          let transcriptEntries: ReadonlyArray<AcpSubagentTranscriptEntry> = [
            {
              kind: "assistant_message",
              itemId: "child-b:reply",
              text: "Child B finished early.",
              childKey: "child-b",
            },
          ];
          let finalizeReadCount = 0;
          const drainPollStarted = yield* Deferred.make<void>();
          const { runtime, providerThread } = yield* openSession({
            threadId,
            flavor: {
              steersWithPrompt: () => true,
              deferFinalizeForBackgroundWork: () => true,
              extractSubagentUpdate: (toolCall) =>
                toolCall.toolCallId === "call-batch"
                  ? {
                      nativeTaskId: "call-batch",
                      prompt: "Run 3 siblings",
                      title: "Batch Workers",
                      model: null,
                      status: "running",
                      childSessionId: null,
                      result: null,
                      suppressNormalTool: true,
                      background: true,
                    }
                  : undefined,
              subagentsOutlivingPrompt: () =>
                Effect.succeed({
                  atWork: [],
                  failed: new Map([
                    [
                      "call-batch",
                      {
                        failures: [
                          {
                            childKey: "child-a",
                            itemId: "child-a:error:1",
                            message: "NOT_FOUND (code 404)",
                          },
                        ],
                        cleanSiblingChildKeys: ["child-b", "child-c"],
                      },
                    ],
                  ]),
                }),
              readSubagentTranscript: (input) =>
                Effect.suspend(() => {
                  if (input.finalize === true) {
                    finalizeReadCount += 1;
                    // Finalize read #1 is the immediate settle drain; #2 is the trailing drain poll.
                    if (finalizeReadCount >= 2) {
                      transcriptEntries = [
                        ...transcriptEntries,
                        {
                          kind: "assistant_message",
                          itemId: "child-c:reply",
                          text: "Child C late closing reply.",
                          childKey: "child-c",
                        },
                      ];
                      return Deferred.succeed(drainPollStarted, undefined).pipe(
                        Effect.as({ entries: transcriptEntries }),
                      );
                    }
                  }
                  return Effect.succeed({ entries: transcriptEntries });
                }),
            },
            prompt: (handler) =>
              Effect.gen(function* () {
                yield* handler({
                  sessionId: "mock-session-1",
                  update: {
                    sessionUpdate: "tool_call",
                    toolCallId: "call-batch",
                    title: "Batch Workers",
                    status: "in_progress",
                  },
                });
                yield* handler({
                  sessionId: "mock-session-1",
                  update: {
                    sessionUpdate: "tool_call_update",
                    toolCallId: "call-batch",
                    status: "completed",
                  },
                });
                return { stopReason: "end_turn" as const };
              }),
          });
          const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
          yield* runtime.events.pipe(
            Stream.runForEach((event) => Queue.offer(events, event)),
            Effect.forkScoped,
          );
          yield* runtime.startTurn(
            makeTurnInput({ threadId, providerThread, now: yield* DateTime.now }),
          );
          for (let i = 0; i < 15; i++) yield* Effect.yieldNow;
          // Child B already replied, but Child C is still listed in cleanSiblingChildKeys so
          // the trailing drain must stay pending until Child C's reply arrives.
          assert.strictEqual(finalizeReadCount, 1);
          assert.isTrue(yield* runtime.hasPendingBackgroundWorkForThread!(providerThread));
          yield* TestClock.adjust("500 millis");
          yield* Deferred.await(drainPollStarted);
          for (let i = 0; i < 15; i++) yield* Effect.yieldNow;
          assert.strictEqual(finalizeReadCount, 2);
          assert.isFalse(yield* runtime.hasPendingBackgroundWorkForThread!(providerThread));
          const collected = Array.from(yield* Queue.takeAll(events));
          const childCReply = collected.find(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "assistant_message" &&
              event.turnItem.text.includes("Child C late closing reply."),
          );
          assert.isDefined(childCReply, "trailing drain must capture Child C's late reply");
          assert.isTrue(
            collected.some((event) => event.type === "turn.terminal"),
            "turn should finalize cleanly once all clean siblings reply",
          );
        }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect(
      "skips trailing drain when cleanSiblingChildKeys is empty even if a canceled sibling emitted a tool",
      () =>
        Effect.gen(function* () {
          const threadId = ThreadId.make("thread-acp-canceled-sibling-no-drain");
          let finalizeReads = 0;
          const { runtime, providerThread } = yield* openSession({
            threadId,
            flavor: {
              steersWithPrompt: () => true,
              deferFinalizeForBackgroundWork: () => true,
              extractSubagentUpdate: (toolCall) =>
                toolCall.toolCallId === "call-batch"
                  ? {
                      nativeTaskId: "call-batch",
                      prompt: "Run 2 siblings",
                      title: "Batch Workers",
                      model: null,
                      status: "running",
                      childSessionId: null,
                      result: null,
                      suppressNormalTool: true,
                      background: true,
                    }
                  : undefined,
              subagentsOutlivingPrompt: () =>
                Effect.succeed({
                  atWork: [],
                  failed: new Map([
                    [
                      "call-batch",
                      {
                        failures: [
                          {
                            childKey: "child-a",
                            itemId: "child-a:error:1",
                            message: "NOT_FOUND (code 404)",
                          },
                        ],
                        cleanSiblingChildKeys: [],
                      },
                    ],
                  ]),
                }),
              readSubagentTranscript: (input) => {
                if (input.finalize === true) finalizeReads += 1;
                return Effect.succeed({
                  entries: [
                    {
                      kind: "tool",
                      itemId: "child-b:tool:1",
                      childKey: "child-b",
                      toolCall: {
                        toolCallId: "child-b:tool:1",
                        kind: "read",
                        status: "completed",
                        title: "Read file",
                        data: { title: "Read file", name: "read_file" },
                      },
                    },
                  ],
                });
              },
            },
            prompt: (handler) =>
              Effect.gen(function* () {
                yield* handler({
                  sessionId: "mock-session-1",
                  update: {
                    sessionUpdate: "tool_call",
                    toolCallId: "call-batch",
                    title: "Batch Workers",
                    status: "in_progress",
                  },
                });
                yield* handler({
                  sessionId: "mock-session-1",
                  update: {
                    sessionUpdate: "tool_call_update",
                    toolCallId: "call-batch",
                    status: "completed",
                  },
                });
                return { stopReason: "end_turn" as const };
              }),
          });
          const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
          yield* runtime.events.pipe(
            Stream.runForEach((event) => Queue.offer(events, event)),
            Effect.forkScoped,
          );
          yield* runtime.startTurn(
            makeTurnInput({ threadId, providerThread, now: yield* DateTime.now }),
          );
          for (let i = 0; i < 15; i++) yield* Effect.yieldNow;
          assert.strictEqual(finalizeReads, 1);
          assert.isFalse(yield* runtime.hasPendingBackgroundWorkForThread!(providerThread));
          yield* TestClock.adjust("5 seconds");
          for (let i = 0; i < 15; i++) yield* Effect.yieldNow;
          assert.strictEqual(
            finalizeReads,
            1,
            "canceled sibling excluded from cleanSiblingChildKeys must not trigger trailing drain polls",
          );
          const collected = Array.from(yield* Queue.takeAll(events));
          assert.isTrue(collected.some((event) => event.type === "turn.terminal"));
        }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect(
      "projects a retry inbox error even when the previous attempt ended in a native transcript error",
      () =>
        Effect.gen(function* () {
          const threadId = ThreadId.make("thread-acp-retry-inbox-error-after-native");
          let attempt = 1;
          const nativeErrorEntries: ReadonlyArray<AcpSubagentTranscriptEntry> = [
            {
              kind: "error",
              itemId: "child-a:native-error:1",
              message: "Attempt 1 native transcript error",
              childKey: "child-a",
            },
          ];
          const { runtime, providerThread } = yield* openSession({
            threadId,
            flavor: {
              steersWithPrompt: () => true,
              deferFinalizeForBackgroundWork: () => true,
              extractSubagentUpdate: (toolCall) =>
                toolCall.toolCallId === "call-retry-err"
                  ? {
                      nativeTaskId: "call-retry-err",
                      prompt: "Run child",
                      title: "Retry Worker",
                      model: null,
                      status: "running",
                      childSessionId: null,
                      result: null,
                      suppressNormalTool: true,
                      background: true,
                    }
                  : undefined,
              subagentsOutlivingPrompt: () =>
                Effect.succeed({
                  atWork: [],
                  failed: new Map([
                    [
                      "call-retry-err",
                      {
                        failures: [
                          attempt === 1
                            ? {
                                childKey: "child-a",
                                itemId: "child-a:error:attempt-1",
                                message: "Attempt 1 inbox error",
                              }
                            : {
                                childKey: "child-a",
                                itemId: "child-a:error:attempt-2",
                                message: "UNAVAILABLE (code 503): Retry failed to start",
                              },
                        ],
                        cleanSiblingChildKeys: [],
                      },
                    ],
                  ]),
                }),
              readSubagentTranscript: () => Effect.succeed({ entries: nativeErrorEntries }),
            },
            prompt: (handler) =>
              Effect.gen(function* () {
                if (attempt === 1) {
                  yield* handler({
                    sessionId: "mock-session-1",
                    update: {
                      sessionUpdate: "tool_call",
                      toolCallId: "call-retry-err",
                      title: "Retry Worker",
                      status: "in_progress",
                    },
                  });
                  yield* handler({
                    sessionId: "mock-session-1",
                    update: {
                      sessionUpdate: "tool_call_update",
                      toolCallId: "call-retry-err",
                      status: "completed",
                    },
                  });
                }
                return { stopReason: "end_turn" as const };
              }),
          });
          const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
          yield* runtime.events.pipe(
            Stream.runForEach((event) => Queue.offer(events, event)),
            Effect.forkScoped,
          );
          yield* runtime.startTurn(
            makeTurnInput({ threadId, providerThread, now: yield* DateTime.now }),
          );
          for (let i = 0; i < 15; i++) yield* Effect.yieldNow;
          const turn1Events = Array.from(yield* Queue.takeAll(events));
          const turn1Errors = turn1Events.filter(
            (event) => event.type === "turn_item.updated" && event.turnItem.type === "error",
          );
          // Attempt 1's native transcript error suppresses the duplicate Attempt 1 inbox notice.
          assert.lengthOf(turn1Errors, 1);
          assert.strictEqual(
            turn1Errors[0]?.type === "turn_item.updated" && turn1Errors[0].turnItem.type === "error"
              ? turn1Errors[0].turnItem.failure.message
              : null,
            "Attempt 1 native transcript error",
          );

          // Turn 2: Attempt 2 fails with a new inbox notice without writing a new transcript step.
          attempt = 2;
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              now: yield* DateTime.now,
              ordinal: 2,
            }),
          );
          for (let i = 0; i < 15; i++) yield* Effect.yieldNow;
          const turn2Events = Array.from(yield* Queue.takeAll(events));
          const turn2Errors = turn2Events.filter(
            (event) => event.type === "turn_item.updated" && event.turnItem.type === "error",
          );
          assert.lengthOf(turn2Errors, 1);
          assert.strictEqual(
            turn2Errors[0]?.type === "turn_item.updated" && turn2Errors[0].turnItem.type === "error"
              ? turn2Errors[0].turnItem.failure.message
              : null,
            "UNAVAILABLE (code 503): Retry failed to start",
          );
        }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );
  });

  it.effect(
    "renders trustedAppContextKeys verbatim without external fencing or escaping while fencing untrusted entries",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-acp-trusted-app-context");
        const sentBlocks: Array<string> = [];
        const { runtime, providerThread } = yield* openSession({
          threadId,
          flavor: {
            trustedAppContextKeys: new Set(["code_mode_surfaces"]),
            dynamicAppContext: ({ appContext }) => [
              ...(appContext ?? []),
              { key: "code_mode_surfaces", text: "browser: newPage(): Promise<Page>" },
            ],
          },
          prompt: (_handler, payload) =>
            Effect.sync(() => {
              for (const block of payload.prompt) {
                if (block.type === "text") sentBlocks.push(block.text);
              }
              return { stopReason: "end_turn" as const };
            }),
        });
        yield* runtime.startTurn({
          ...makeTurnInput({ threadId, providerThread, now: yield* DateTime.now }),
          appContext: [{ key: "onicode_memory", text: "remember <tag> & detail" }],
        });
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runDrain,
        );
        const surfaceBlock = sentBlocks.find((b) => b.includes("Promise<Page>"));
        assert.isDefined(surfaceBlock);
        assert.strictEqual(surfaceBlock, "browser: newPage(): Promise<Page>");
        assert.notInclude(surfaceBlock!, "external_code_mode_surfaces");
        assert.notInclude(surfaceBlock!, "&lt;");

        const memoryBlock = sentBlocks.find((b) => b.includes("external_onicode_memory"));
        assert.isDefined(memoryBlock);
        assert.include(memoryBlock!, "&lt;tag&gt; &amp; detail");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});
