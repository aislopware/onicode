// Onicode-specific AcpRegistryAdapterV2 regression tests preserved across upstream AdapterHarness migration.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  RunAttemptId,
  RunId,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
} from "@onicode/contracts";
import { resolveSelfInvocation, selfInvocationArgs } from "@onicode/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";

import * as McpProviderSessions from "@onicode/provider-core/server/McpProviderSessions";
import * as TestProviderHost from "@onicode/provider-testing/TestProviderHost";
import {
  makeProviderReplayGate,
  type ProviderReplayGate,
} from "@onicode/provider-testing/replayGate";
import type { ProviderContinuationRequest } from "@onicode/provider-core/server/ProviderContinuationRequests";
import * as ServerSettings from "../../serverSettings.ts";
import * as AcpRegistrySupport from "@onicode/provider-acp-registry/server/AcpRegistrySupport";
import * as AcpSessionRuntime from "@onicode/provider-acp/server/AcpSessionRuntime";
import * as IdAllocator from "@onicode/provider-core/server/IdAllocator";
import { decodeAcpReplayTranscript, makeAcpReplayRuntime } from "./AcpAdapterV2.testkit.ts";
import * as ProviderAdapter from "@onicode/provider-core/server/ProviderAdapter";
import { AcpRegistryDriver } from "@onicode/provider-acp-registry/server";
import {
  ACP_REGISTRY_PROVIDER,
  makeAcpRegistryAdapterV2,
} from "@onicode/provider-acp-registry/testing";

const decodeAcpRegistryAdapterSettings = Schema.decodeUnknownEffect(AcpRegistryDriver.configSchema);

const layerHost = TestProviderHost.layer().pipe(
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const layerRegistry = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        Response.json({
          version: "1.0.0",
          agents: [
            {
              id: "fixture-agent",
              name: "Fixture Agent",
              version: "1.0.0",
              description: "ACP V2 adapter fixture",
              distribution: {
                binary: {
                  "darwin-aarch64": {
                    archive: "https://registry.test/unused",
                    cmd: "fixture-agent",
                    args: [],
                  },
                  "linux-x86_64": {
                    archive: "https://registry.test/unused",
                    cmd: "fixture-agent",
                    args: [],
                  },
                },
              },
            },
          ],
        }),
      ),
    ),
  ),
);

const makeTestAcpRegistryCatalog = (
  resolve: AcpRegistrySupport.AcpRegistryCatalog["Service"]["resolve"],
): Layer.Layer<AcpRegistrySupport.AcpRegistryCatalog> =>
  Layer.succeed(
    AcpRegistrySupport.AcpRegistryCatalog,
    AcpRegistrySupport.AcpRegistryCatalog.of({
      search: () => Effect.die("unexpected catalog.search"),
      prepare: () => Effect.die("unexpected catalog.prepare"),
      refreshIndex: () => Effect.die("unexpected catalog.refreshIndex"),
      invalidateIndex: () => Effect.die("unexpected catalog.invalidateIndex"),
      inspect: () => Effect.die("unexpected catalog.inspect"),
      resolve,
      uninstallManagedBinary: () => Effect.die("unexpected catalog.uninstallManagedBinary"),
    }),
  );

const layerInjectedRuntimeCatalog = makeTestAcpRegistryCatalog(() =>
  Effect.die("the runtime is injected"),
);

const layerTest = Layer.mergeAll(
  IdAllocator.layer,
  McpProviderSessions.layer,
  layerHost,
  layerRegistry,
  ServerSettings.layerTest(),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const CLAUDE_ROOT_SESSION = "claude-session";

/** Replay frames of Claude Agent (claude-agent-acp 0.90.0) on ACP v2. */
const claudeFrames = {
  open: [
    { type: "expect_outbound", frame: { kind: "request", method: "initialize", params: "<any>" } },
    {
      type: "emit_inbound",
      frame: {
        kind: "response",
        method: "initialize",
        result: {
          protocolVersion: 2,
          info: { name: "@agentclientprotocol/claude-agent-acp", version: "0.90.0" },
          capabilities: { session: {} },
          authMethods: [],
        },
      },
    },
    { type: "expect_outbound", frame: { kind: "request", method: "session/new", params: "<any>" } },
    {
      type: "emit_inbound",
      frame: {
        kind: "response",
        method: "session/new",
        result: { sessionId: CLAUDE_ROOT_SESSION },
      },
    },
  ],
  update: (sessionId: string, sessionUpdate: Record<string, unknown>) => ({
    type: "emit_inbound",
    frame: {
      kind: "notification",
      method: "session/update",
      params: { sessionId, update: sessionUpdate },
    },
  }),
  childState: (parent: string, child: string, state: string) =>
    claudeFrames.update(parent, {
      sessionUpdate: "subagent_update",
      sessionId: child,
      state: { state },
    }),
  /** A prompt Claude takes in and works on. */
  prompt: (ordinal: number) => [
    {
      type: "expect_outbound",
      frame: { kind: "request", method: "session/prompt", params: "<any>" },
    },
    claudeFrames.update(CLAUDE_ROOT_SESSION, {
      sessionUpdate: "user_message",
      messageId: `user-${ordinal}`,
      content: [{ type: "text", text: "test prompt" }],
    }),
    {
      type: "emit_inbound",
      frame: {
        kind: "response",
        method: "session/prompt",
        result: { messageId: `user-${ordinal}` },
      },
    },
    claudeFrames.update(CLAUDE_ROOT_SESSION, { sessionUpdate: "state_update", state: "running" }),
  ],
  idle: (stopReason: string) =>
    claudeFrames.update(CLAUDE_ROOT_SESSION, {
      sessionUpdate: "state_update",
      state: "idle",
      stopReason,
    }),
  closeRequest: {
    type: "expect_outbound",
    frame: {
      kind: "request",
      method: "session/close",
      params: { sessionId: CLAUDE_ROOT_SESSION },
    },
  },
  closed: {
    type: "emit_inbound",
    frame: { kind: "response", method: "session/close", result: {} },
  },
};

const openClaudeReplaySession = Effect.fn("openClaudeReplaySession")(function* (
  entries: ReadonlyArray<unknown>,
  replayGate?: ProviderReplayGate,
  continuationEnabled = true,
  agentId: string | Record<string, unknown> = "claude-acp",
  replacementEntries?: ReadonlyArray<unknown>,
  runtimeMode: "approval-required" | "full-access" = "approval-required",
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const replayDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-claude-lifecycle-" });
  const scriptPath = yield* path.fromFileUrl(
    new URL("../../../scripts/acp-replay-agent.ts", import.meta.url),
  );
  const makeReplay = Effect.fn("openClaudeReplaySession.makeReplay")(function* (
    entries: ReadonlyArray<unknown>,
    name: string,
  ) {
    const transcript = yield* decodeAcpReplayTranscript(
      {
        provider: ACP_REGISTRY_PROVIDER,
        protocol: "acp.ndjson-jsonrpc",
        version: "1",
        scenario: name,
        entries: entries as never,
      },
      ACP_REGISTRY_PROVIDER,
    );
    return makeAcpReplayRuntime({
      transcript,
      statusPath: path.join(replayDir, `${name}.json`),
      scriptPath,
      childProcessSpawner,
      fileSystem,
      ...(replayGate === undefined ? {} : { replayGate }),
    });
  });
  const offers: Array<ProviderContinuationRequest> = [];
  const offered = yield* Queue.unbounded<void>();
  const continuationRequests = {
    offer: (request: ProviderContinuationRequest) =>
      Effect.sync(() => {
        offers.push(request);
      }).pipe(Effect.andThen(Queue.offer(offered, undefined)), Effect.asVoid),
  };
  const instanceId = ProviderInstanceId.make("claude-lifecycle");
  const outgoing = yield* Queue.unbounded<unknown>();
  let onTermination: NonNullable<
    AcpSessionRuntime.AcpSessionRuntimeOptions["onTermination"]
  > = () => Effect.die("Runtime has not started");
  const replayRuntime = yield* makeReplay(entries, "claude-lifecycle");
  const replacementRuntime =
    replacementEntries === undefined
      ? replayRuntime
      : yield* makeReplay(replacementEntries, "replacement");
  let started = false;
  let retiredRuntimes = 0;
  const adapterOptions = {
    selfInvocation: yield* resolveSelfInvocation(),
    instanceId,
    settings: yield* decodeAcpRegistryAdapterSettings(
      typeof agentId === "string" ? { agentId } : agentId,
    ),
    environment: {},
    ...(continuationEnabled ? { continuationRequests } : {}),
    makeRuntime: (runtimeInput: Parameters<typeof replayRuntime>[0]) => {
      onTermination = runtimeInput.onTermination;
      const replay = started ? replacementRuntime : replayRuntime;
      started = true;
      return replay({
        ...runtimeInput,
        protocolLogging: {
          logIncoming: false,
          logOutgoing: true,
          logger: (event) =>
            event.stage === "raw" && typeof event.payload === "string"
              ? Queue.offer(outgoing, JSON.parse(event.payload)).pipe(Effect.asVoid)
              : Effect.void,
        },
      }).pipe(
        Effect.tap(() =>
          Effect.addFinalizer(() =>
            Effect.sync(() => {
              retiredRuntimes += 1;
            }),
          ),
        ),
      );
    },
  };
  const adapter = yield* makeAcpRegistryAdapterV2(adapterOptions).pipe(
    Effect.provide(layerInjectedRuntimeCatalog),
  );
  const threadId = ThreadId.make("thread-claude-lifecycle");
  const modelSelection = { instanceId, model: "default" } as const;
  const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode,
    interactionMode: "default",
    cwd: replayDir,
  });
  const runtime = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make("session-claude-lifecycle"),
    modelSelection,
    runtimePolicy,
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => replayGate?.releaseAll()));
  if (continuationEnabled && agentId === "claude-acp") {
    assert.isDefined(
      runtime.hasPendingBackgroundWork,
      "Claude ACP v2 must report background work after foreground idle",
    );
  }
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  yield* runtime.events.pipe(
    Stream.runForEach((event) => Queue.offer(events, event)),
    Effect.forkScoped,
  );
  const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
  const now = yield* DateTime.now;
  const turnInput = (
    ordinal: number,
    options: { readonly continuation?: boolean } = {},
  ): ProviderAdapter.ProviderAdapterV2TurnInput => ({
    appThread: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make(`project-claude-lifecycle`),
      title: "Claude Agent",
      providerInstanceId: instanceId,
      modelSelection,
      runtimeMode,
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: providerThread.id,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
    threadId,
    runId: RunId.make(`run-claude-lifecycle-${ordinal}`),
    runOrdinal: ordinal,
    providerTurnOrdinal: ordinal,
    attemptId: RunAttemptId.make(`attempt-claude-lifecycle-${ordinal}`),
    rootNodeId: NodeId.make(`node-claude-lifecycle-${ordinal}`),
    providerThread,
    message: {
      ...(options.continuation === true
        ? { createdBy: "agent" as const, creationSource: "provider" as const }
        : { createdBy: "user" as const, creationSource: "web" as const }),
      messageId: MessageId.make(`message-claude-lifecycle-${ordinal}`),
      text: "test prompt",
      attachments: [],
    },
    modelSelection,
    runtimePolicy,
  });
  const until = (predicate: (event: ProviderAdapter.ProviderAdapterV2Event) => boolean) =>
    Effect.gen(function* () {
      const seen: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      while (true) {
        const event = yield* Queue.take(events);
        seen.push(event);
        if (predicate(event)) return seen;
      }
    });
  const throughMarker = (title: string) =>
    until(
      (event) =>
        event.type === "provider_thread.updated" &&
        event.providerThread.nativeMetadata?.title === title,
    );
  const terminal = until((event) => event.type === "turn.terminal").pipe(
    Effect.map((seen) => {
      const event = seen.at(-1)!;
      if (event.type !== "turn.terminal") throw new Error("Missing terminal");
      return event;
    }),
  );
  return {
    runtime,
    providerThread,
    turnInput,
    until,
    throughMarker,
    terminal,
    offers,
    offered,
    outgoing,
    retiredRuntimes: () => retiredRuntimes,
    terminate: () =>
      onTermination(
        new EffectAcpErrors.AcpTransportError({
          detail: "Injected fixture process exit",
          cause: "test",
        }),
      ),
  };
});

describe("AcpRegistryAdapterV2", () => {
  it.effect("gives HTTP-capable agents Onicode's MCP server over HTTP", () =>
    Effect.gen(function* () {
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* (yield* Path.Path).fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const endpoint = "http://127.0.0.1:43123/mcp";
      const sessionMcpServers = Effect.fn("sessionMcpServers")(function* (
        config: Record<string, unknown>,
        agentEnvironment: Record<string, string> = {},
      ) {
        const requests: Array<AcpSessionRuntime.AcpSessionRequestLogEvent> = [];
        const instanceId = ProviderInstanceId.make("acp-registry-mcp-transport");
        const threadId = ThreadId.make("thread-acp-registry-mcp-transport");
        const mcpSession = {
          environmentId: EnvironmentId.make("environment-acp-registry-mcp-transport"),
          threadId,
          providerSessionId: "mcp-session-acp-registry-mcp-transport",
          providerInstanceId: instanceId,
          endpoint,
          browserToolsAvailable: false,
          computerMcpServer: { command: "cua-driver", args: ["mcp"], env: { CUA: "1" } },
          // The user's servers reach scripts through code mode's hub, never the agent.
          tools: {
            servers: ["linear", "browser"].map((name) => ({
              name,
              transport: {
                type: "stdio" as const,
                command: `${name}-mcp-not-installed`,
                args: [],
                env: [],
              },
            })),
            disabledSkills: [],
            fingerprint: "linear,browser",
          },
        };
        yield* mcpSessions.set({ ...mcpSession, authorizationHeader: "Bearer opened-token" });
        const adapter = yield* makeAcpRegistryAdapterV2({
          selfInvocation,
          instanceId,
          settings: yield* decodeAcpRegistryAdapterSettings(config),
          environment: {},
          nativeLogging: () => ({
            requestLogger: (event) =>
              Effect.sync(() => {
                if (event.status === "started") requests.push(event);
              }),
          }),
        }).pipe(
          Effect.provide(
            makeTestAcpRegistryCatalog(() =>
              Effect.succeed({
                distribution: "local" as const,
                spawn: {
                  command: process.execPath,
                  args: [mockAgentPath],
                  env: { ONICODE_ACP_SESSION_LIFECYCLE: "1", ...agentEnvironment },
                },
              }),
            ),
          ),
        );
        const modelSelection = { instanceId, model: "default" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-registry-mcp-transport"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        yield* mcpSessions.set({ ...mcpSession, authorizationHeader: "Bearer rotated-token" });
        yield* runtime.resumeThread({
          providerThread: {
            ...providerThread,
            nativeThreadRef: {
              driver: ACP_REGISTRY_PROVIDER,
              nativeId: "mock-session-2",
              strength: "strong",
            },
          },
        });
        const sent = (method: string) => {
          const payload = requests.find((event) => event.method === method)?.payload;
          return typeof payload === "object" && payload !== null
            ? Reflect.get(payload, "mcpServers")
            : undefined;
        };
        return { new: sent("session/new"), load: sent("session/load") };
      });
      const computer = {
        name: "computer",
        command: "cua-driver",
        args: ["mcp"],
        env: [{ name: "CUA", value: "1" }],
      };
      const http = (authorization: string) => [
        {
          type: "http",
          name: "onicode",
          url: endpoint,
          headers: [{ name: "Authorization", value: authorization }],
        },
        computer,
      ];
      const stdio = (authorization: string) => [
        {
          name: "onicode",
          command: selfInvocation.command,
          args: [...selfInvocationArgs(selfInvocation, ["acp-mcp-bridge"])],
          env: [
            { name: "ELECTRON_RUN_AS_NODE", value: "1" },
            { name: "ONICODE_ACP_MCP_ENDPOINT", value: endpoint },
            { name: "ONICODE_ACP_MCP_AUTHORIZATION", value: authorization },
          ],
        },
        computer,
      ];

      assert.deepEqual(
        yield* sessionMcpServers({ agentId: "github-copilot-cli" }, { ONICODE_ACP_MCP_HTTP: "1" }),
        { new: http("Bearer opened-token"), load: http("Bearer rotated-token") },
      );
      const acp = [{ type: "acp", name: "onicode", serverId: "onicode" }, computer];
      assert.deepEqual(
        yield* sessionMcpServers(
          { agentId: "github-copilot-cli" },
          { ONICODE_ACP_MCP_HTTP: "1", ONICODE_ACP_MCP_ACP: "1" },
        ),
        { new: acp, load: acp },
      );
      assert.deepEqual(yield* sessionMcpServers({ agentId: "github-copilot-cli" }), {
        new: stdio("Bearer opened-token"),
        load: stdio("Bearer rotated-token"),
      });
      assert.deepEqual(
        yield* sessionMcpServers({ agentId: "gemini" }, { ONICODE_ACP_MCP_HTTP: "1" }),
        {
          new: stdio("Bearer opened-token"),
          load: stdio("Bearer rotated-token"),
        },
      );
      // Local agy / antigravity commands list every tool too: nothing is deferred behind tool_call.
      const expectedAgyStdio = stdio("Bearer opened-token");
      assert.deepEqual(
        (yield* sessionMcpServers({ source: "local", commandPath: "agy", commandArgs: ["acp"] }))
          .new,
        expectedAgyStdio,
      );
      assert.deepEqual(
        (yield* sessionMcpServers({
          source: "local",
          commandPath: "antigravity",
          commandArgs: ["acp"],
        })).new,
        expectedAgyStdio,
      );
      // Command Code cannot start the stdio bridge on Windows: it spawns MCP commands through
      // cmd.exe, which splits the unquoted Onicode executable path at the space.
      const commandCode = {
        source: "local",
        commandPath: "C:\\tools\\cmdc.exe",
        commandArgs: ["acp"],
      };
      assert.deepEqual(yield* sessionMcpServers(commandCode, { ONICODE_ACP_MCP_HTTP: "1" }), {
        new: http("Bearer opened-token"),
        load: http("Bearer rotated-token"),
      });
      assert.deepEqual(yield* sessionMcpServers(commandCode), {
        new: stdio("Bearer opened-token"),
        load: stdio("Bearer rotated-token"),
      });
      // Any other local agent keeps the stdio bridge.
      assert.deepEqual(
        yield* sessionMcpServers(
          { source: "local", commandPath: "C:\\tools\\node.exe", commandArgs: ["agent.mjs"] },
          { ONICODE_ACP_MCP_HTTP: "1" },
        ),
        { new: stdio("Bearer opened-token"), load: stdio("Bearer rotated-token") },
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("reports lost background terminals when an idle ACP v2 agent exits", () =>
    Effect.gen(function* () {
      const { update } = claudeFrames;
      const session = yield* openClaudeReplaySession(
        [
          ...claudeFrames.open,
          ...claudeFrames.prompt(1),
          update(CLAUDE_ROOT_SESSION, {
            sessionUpdate: "terminal_update",
            terminalId: "term-idle-1",
            command: "sleep 60",
          }),
          update(CLAUDE_ROOT_SESSION, {
            sessionUpdate: "state_update",
            state: "idle",
            stopReason: "end_turn",
            background: [{ type: "terminal", terminalId: "term-idle-1" }],
          }),
        ],
        undefined,
        true,
        { source: "local", commandPath: "/opt/bin/local-acp" },
      );
      yield* session.runtime.startTurn(session.turnInput(1));
      const events = yield* session.until((event) => event.type === "turn.terminal");
      const terminal = events.at(-1);
      if (terminal?.type !== "turn.terminal") throw new Error("Missing root terminal");
      assert.equal(terminal.status, "completed");
      assert.isTrue(yield* session.runtime.hasPendingBackgroundWork!);

      yield* session.terminate();
      const afterExit = yield* session.until(
        (event) =>
          event.type === "provider_thread.updated" &&
          event.providerThread.pendingBackgroundTasks?.length === 0,
      );
      const lostEvents = afterExit.filter((event) => event.type === "background_work.lost");
      assert.lengthOf(lostEvents, 1);
      assert.deepEqual(lostEvents[0]?.tasks, [
        { taskId: "term-idle-1", kind: "command", description: "sleep 60" },
      ]);
      assert.isFalse(yield* session.runtime.hasPendingBackgroundWork!);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("settles a legacy v1 initialize response with protocolVersion 2 on end_turn", () =>
    Effect.gen(function* () {
      const session = yield* openClaudeReplaySession(
        [
          {
            type: "expect_outbound",
            frame: { kind: "request", method: "initialize", params: "<any>" },
          },
          {
            type: "emit_inbound",
            frame: {
              kind: "response",
              method: "initialize",
              result: {
                protocolVersion: 2,
                agentInfo: { name: "agy", version: "1.5.27" },
                agentCapabilities: {},
              },
            },
          },
          {
            type: "expect_outbound",
            frame: { kind: "request", method: "session/new", params: "<any>" },
          },
          {
            type: "emit_inbound",
            frame: {
              kind: "response",
              method: "session/new",
              result: { sessionId: CLAUDE_ROOT_SESSION },
            },
          },
          {
            type: "expect_outbound",
            frame: { kind: "request", method: "session/prompt", params: "<any>" },
          },
          {
            type: "emit_inbound",
            frame: {
              kind: "response",
              method: "session/prompt",
              result: { stopReason: "end_turn" },
            },
          },
          {
            type: "expect_outbound",
            frame: { kind: "request", method: "session/prompt", params: "<any>" },
          },
          {
            type: "emit_inbound",
            frame: {
              kind: "response",
              method: "session/prompt",
              result: { stopReason: "end_turn" },
            },
          },
        ],
        undefined,
        true,
        { source: "local", commandPath: "/opt/bin/agy" },
      );
      yield* session.runtime.startTurn(session.turnInput(1));
      const first = yield* session.until((event) => event.type === "turn.terminal");
      const firstTerminal = first.at(-1);
      assert.equal(
        firstTerminal?.type === "turn.terminal" ? firstTerminal.status : null,
        "completed",
      );
      yield* session.runtime.startTurn(session.turnInput(2));
      const second = yield* session.until((event) => event.type === "turn.terminal");
      const secondTerminal = second.at(-1);
      assert.equal(
        secondTerminal?.type === "turn.terminal" ? secondTerminal.status : null,
        "completed",
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("settles an ACP v2 agent that reaches idle without echoing user_message", () =>
    Effect.gen(function* () {
      const { update } = claudeFrames;
      const session = yield* openClaudeReplaySession(
        [
          {
            type: "expect_outbound",
            frame: { kind: "request", method: "initialize", params: "<any>" },
          },
          {
            type: "emit_inbound",
            frame: {
              kind: "response",
              method: "initialize",
              result: {
                protocolVersion: 2,
                info: { name: "compaction-agent", version: "1.0.0" },
              },
            },
          },
          {
            type: "expect_outbound",
            frame: { kind: "request", method: "session/new", params: "<any>" },
          },
          {
            type: "emit_inbound",
            frame: {
              kind: "response",
              method: "session/new",
              result: { sessionId: CLAUDE_ROOT_SESSION },
            },
          },
          {
            type: "expect_outbound",
            frame: { kind: "request", method: "session/prompt", params: "<any>" },
          },
          update(CLAUDE_ROOT_SESSION, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Compaction did not finish." },
          }),
          claudeFrames.idle("end_turn"),
          {
            type: "emit_inbound",
            frame: {
              kind: "response",
              method: "session/prompt",
              result: {},
            },
          },
        ],
        undefined,
        true,
        { source: "local", commandPath: "/opt/bin/compaction-agent" },
      );
      yield* session.runtime.startTurn(session.turnInput(1));
      const events = yield* session.until((event) => event.type === "turn.terminal");
      const terminal = events.at(-1);
      assert.equal(terminal?.type === "turn.terminal" ? terminal.status : null, "completed");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("propagates later subagent_update title changes and clears to an attached card", () =>
    Effect.gen(function* () {
      const { update } = claudeFrames;
      const session = yield* openClaudeReplaySession(
        [
          ...claudeFrames.open,
          ...claudeFrames.prompt(1),
          update(CLAUDE_ROOT_SESSION, {
            sessionUpdate: "subagent_update",
            sessionId: "child-1",
            title: "Review",
            state: { state: "running" },
          }),
          update("child-1", {
            sessionUpdate: "session_message",
            messageId: "agent-1",
            senderSessionId: CLAUDE_ROOT_SESSION,
            recipientSessionId: "child-1",
            content: [{ type: "text", text: "Review the code" }],
          }),
          update(CLAUDE_ROOT_SESSION, {
            sessionUpdate: "subagent_update",
            sessionId: "child-1",
            title: "Verify",
          }),
          update(CLAUDE_ROOT_SESSION, {
            sessionUpdate: "subagent_update",
            sessionId: "child-1",
            title: "Done reviewing",
            state: { state: "idle", stopReason: "end_turn" },
          }),
          update(CLAUDE_ROOT_SESSION, {
            sessionUpdate: "subagent_update",
            sessionId: "child-1",
            title: null,
          }),
          claudeFrames.idle("end_turn"),
        ],
        undefined,
        true,
        { source: "local", commandPath: "/opt/bin/qoder-acp" },
      );
      yield* session.runtime.startTurn(session.turnInput(1));
      const events = yield* session.until((event) => event.type === "turn.terminal");
      const subagentUpdates = events.flatMap((event) =>
        event.type === "subagent.updated" ? [event.subagent] : [],
      );
      assert.deepEqual(
        subagentUpdates.map((subagent) => [subagent.title, subagent.status]),
        [
          ["Review", "running"],
          ["Verify", "running"],
          ["Done reviewing", "completed"],
          [null, "completed"],
        ],
      );
      assert.isNotNull(subagentUpdates[2]?.completedAt);
      assert.deepEqual(subagentUpdates[3]?.completedAt, subagentUpdates[2]?.completedAt);
    }).pipe(Effect.provide(layerTest)),
  );

  // regression: OpenCode 2.3.1 streams the turn a finished background shell wakes (opencode#64262)
  it.effect("continues OpenCode's reply after a background shell finishes", () =>
    Effect.gen(function* () {
      const gate = makeProviderReplayGate(["shell-exit", "command-exit"]);
      const sessionId = "ses_opencode_root";
      const update = (sessionUpdate: Record<string, unknown>) =>
        claudeFrames.update(sessionId, sessionUpdate);
      const marker = (title: string) => update({ sessionUpdate: "session_info_update", title });
      const command = (toolCallId: string, input: Record<string, unknown>) => ({
        toolCallId,
        kind: "execute",
        title: input.command,
        rawInput: { ...input, cwd: "/repo" },
      });
      const background = command("call-background", {
        command: "sleep 10; echo done",
        background: true,
      });
      const foreground = command("call-foreground", { command: "echo second; sleep 4" });
      const session = yield* openClaudeReplaySession(
        [
          {
            type: "expect_outbound",
            frame: { kind: "request", method: "initialize", params: "<any>" },
          },
          {
            type: "emit_inbound",
            frame: {
              kind: "response",
              method: "initialize",
              result: {
                protocolVersion: 1,
                agentInfo: { name: "OpenCode", version: "2.3.2" },
                agentCapabilities: { loadSession: true },
                authMethods: [],
              },
            },
          },
          {
            type: "expect_outbound",
            frame: { kind: "request", method: "session/new", params: "<any>" },
          },
          {
            type: "emit_inbound",
            frame: { kind: "response", method: "session/new", result: { sessionId } },
          },
          {
            type: "expect_outbound",
            frame: { kind: "request", method: "session/prompt", params: "<any>" },
          },
          update({ sessionUpdate: "tool_call", ...background, status: "pending" }),
          update({ sessionUpdate: "tool_call_update", ...background, status: "in_progress" }),
          update({
            sessionUpdate: "tool_call_update",
            toolCallId: background.toolCallId,
            status: "completed",
            content: [
              {
                type: "content",
                content: {
                  type: "text",
                  text: "Command moved to the background (shell ID: sh_1).",
                },
              },
            ],
            rawOutput: { metadata: { status: "running", shellID: "sh_1", truncated: false } },
          }),
          update({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "started" },
          }),
          update({ sessionUpdate: "usage_update", used: 6290, size: 200000 }),
          {
            type: "emit_inbound",
            frame: {
              kind: "response",
              method: "session/prompt",
              result: { stopReason: "end_turn" },
            },
          },
          // OpenCode wakes the session: no prompt is open and none of this ends with usage_update.
          {
            ...update({ sessionUpdate: "tool_call", ...foreground, status: "pending" }),
            label: "shell-exit",
          },
          update({ sessionUpdate: "tool_call_update", ...foreground, status: "in_progress" }),
          {
            type: "emit_inbound",
            frame: {
              kind: "request",
              method: "session/request_permission",
              params: {
                sessionId,
                toolCall: { ...foreground, status: "pending" },
                options: [
                  { optionId: "once", kind: "allow_once", name: "Allow once" },
                  { optionId: "always", kind: "allow_always", name: "Always allow" },
                  { optionId: "reject", kind: "reject_once", name: "Reject" },
                ],
              },
            },
          },
          marker("woken permission received"),
          {
            type: "expect_outbound",
            frame: {
              kind: "response",
              method: "session/request_permission",
              result: { outcome: { outcome: "selected", optionId: "once" } },
            },
          },
          update({ sessionUpdate: "tool_call_update", ...foreground, status: "in_progress" }),
          marker("command running"),
          {
            ...update({
              sessionUpdate: "tool_call_update",
              toolCallId: foreground.toolCallId,
              status: "completed",
              content: [{ type: "content", content: { type: "text", text: "second\n" } }],
              rawOutput: { metadata: { status: "completed", exit: 0, truncated: false } },
            }),
            label: "command-exit",
          },
          update({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "finished" },
          }),
          marker("woken reply ended"),
        ],
        gate,
        true,
        "opencode-v2",
      );
      yield* session.runtime.startTurn(session.turnInput(1));
      // The shell's tool call says completed, so the prompt settles at end_turn as before.
      assert.equal((yield* session.terminal).status, "completed");
      gate.release("shell-exit");
      yield* session.throughMarker("woken permission received");
      assert.lengthOf(session.offers, 1, "the woken turn must offer a continuation");
      yield* session.offers[0]!.dispatchIfCurrent!(Effect.void);
      yield* session.runtime.startTurn(session.turnInput(2, { continuation: true }));
      const pending = yield* session.until(
        (event) =>
          event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
      );
      const request = pending.at(-1)!;
      if (request.type !== "runtime_request.updated") throw new Error("Missing approval");
      yield* session.runtime.respondToRuntimeRequest({
        requestId: request.runtimeRequest.id,
        decision: "accept",
      });
      yield* session.throughMarker("command running");
      // The command runs longer than the finalize debounce; the reply stays open until it ends.
      yield* TestClock.adjust("10 seconds");
      gate.release("command-exit");
      const reply = yield* session.throughMarker("woken reply ended");
      assert.isFalse(reply.some((event) => event.type === "turn.terminal"));
      assert.isTrue(
        reply.some(
          (event) => event.type === "message.updated" && event.message.text === "finished",
        ),
      );
      yield* TestClock.adjust("3 seconds");
      assert.equal((yield* session.terminal).status, "completed");
    }).pipe(Effect.provide(layerTest)),
  );
});
