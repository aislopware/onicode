import type { SDKMessage, SDKResultMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ClaudeSettings,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@onicode/contracts";
import * as IdAllocator from "@onicode/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@onicode/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@onicode/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Stream from "effect/Stream";

import * as CodeModeTestkit from "../../codeMode/codeModeTestkit.ts";
import * as ClaudeAdapterV2 from "./ClaudeAdapterV2.ts";

const DEFAULT_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});
const MODEL_SELECTION = {
  instanceId: ProviderInstanceId.make(ClaudeAdapterV2.CLAUDE_PROVIDER),
  model: "claude-sonnet-4-6",
  options: [{ id: "effort", value: "high" }],
} satisfies ModelSelection;

const makeResultFrame = (uuid: string, sessionId: string, result = "done"): SDKResultMessage => ({
  type: "result",
  subtype: "success",
  is_error: false,
  duration_ms: 10,
  duration_api_ms: 8,
  num_turns: 1,
  result,
  stop_reason: "end_turn",
  session_id: sessionId,
  total_cost_usd: 0.001,
  usage: {
    input_tokens: 10,
    output_tokens: 5,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
    service_tier: "standard",
    cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
    inference_geo: "",
    iterations: [],
    speed: "standard",
  } as unknown as SDKResultMessage["usage"],
  modelUsage: {},
  permission_denials: [],
  uuid: uuid as SDKResultMessage["uuid"],
});

const makeAppThread = (
  threadId: ThreadId,
  providerThread: OrchestrationV2ProviderThread,
  now: DateTime.Utc,
  cwd: string,
): OrchestrationV2AppThread => ({
  createdBy: "user",
  creationSource: "web",
  id: threadId,
  projectId: ProjectId.make(`project-${threadId}`),
  title: "Claude settings cache test",
  providerInstanceId: ProviderInstanceId.make(ClaudeAdapterV2.CLAUDE_PROVIDER),
  modelSelection: MODEL_SELECTION,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: cwd,
  activeProviderThreadId: providerThread.id,
  lineage: {
    parentThreadId: null,
    relationshipToParent: null,
    rootThreadId: threadId,
  },
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
});

const makeTurnInput = (input: {
  readonly appThread: OrchestrationV2AppThread;
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
  readonly attemptId: RunAttemptId;
  readonly text: string;
  readonly providerTurnOrdinal: number;
}): ProviderAdapter.ProviderAdapterV2TurnInput => ({
  appThread: input.appThread,
  threadId: input.threadId,
  runId: RunId.make(`run-${input.attemptId}`),
  runOrdinal: input.providerTurnOrdinal,
  providerTurnOrdinal: input.providerTurnOrdinal,
  nativeThreadHasTurns: true,
  attemptId: input.attemptId,
  rootNodeId: NodeId.make(`node-${input.attemptId}`),
  providerThread: input.providerThread,
  message: {
    createdBy: "user",
    creationSource: "web",
    messageId: MessageId.make(`message-${input.attemptId}`),
    text: input.text,
    attachments: [],
  },
  modelSelection: MODEL_SELECTION,
  runtimePolicy: input.runtimePolicy,
});

const testLayer = Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

describe("ClaudeAdapterV2 warm settings cache and viewed idle policy", () => {
  it.effect(
    "exposes a 10-minute viewedIdlePolicy and caches settings.json reads by stat (mtime, size)",
    () =>
      Effect.gen(function* () {
        let settingsReadCount = 0;
        let trackedSettingsPath = "";
        const realFs = yield* FileSystem.FileSystem;
        const fs: FileSystem.FileSystem = {
          ...realFs,
          readFileString: (filePath, encoding) => {
            if (trackedSettingsPath !== "" && filePath === trackedSettingsPath) {
              settingsReadCount += 1;
            }
            return realFs.readFileString(filePath, encoding);
          },
        };
        const path = yield* Path.Path;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const rootDir = yield* realFs.makeTempDirectoryScoped({ prefix: "oni-claude-settings-" });
        const cwd = path.join(rootDir, "workspace");
        const configDir = path.join(rootDir, "claude-config");
        const attachmentsDir = path.join(rootDir, "attachments");
        const nativeSessionId = "native-session-settings-1";

        yield* realFs.makeDirectory(cwd, { recursive: true });
        yield* realFs.makeDirectory(path.join(configDir, "projects", "test-project"), {
          recursive: true,
        });
        yield* realFs.makeDirectory(attachmentsDir, { recursive: true });
        yield* realFs.writeFileString(
          path.join(configDir, "projects", "test-project", `${nativeSessionId}.jsonl`),
          `${JSON.stringify({ type: "user", message: { role: "user", content: "earlier turn" } })}\n`,
        );

        const sdkMessages = yield* Queue.unbounded<SDKMessage>();
        const terminalReceipts =
          yield* Queue.unbounded<
            Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn.terminal" }>
          >();

        const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
          instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
          settings: DEFAULT_CLAUDE_SETTINGS,
          environment: { CLAUDE_CONFIG_DIR: configDir },
          attachmentsDir,
          fileSystem: fs,
          path,
          random: yield* SecureRandom.SecureRandom,
          idAllocator,
          codeMode: yield* CodeModeTestkit.inertClaudeCodeMode,
          queryRunner: {
            allocateSessionId: Effect.succeed(nativeSessionId),
            open: () =>
              Effect.succeed({
                messages: Stream.fromQueue(sdkMessages),
                offer: (_message: SDKUserMessage) => Effect.void,
                setModel: () => Effect.void,
                applyFlagSettings: () => Effect.void,
                setPermissionMode: () => Effect.undefined,
                renameSession: () => Effect.void,
                backgroundTasks: () => Effect.succeed(false),
                mcpServerStatus: Effect.succeed([]),
                getContextUsage: Effect.die("unused"),
                sessionDialog: () => Effect.die("unused"),
                initializationResult: Effect.die("unused"),
                reloadOutputStyles: Effect.die("unused"),
                reconnectMcpServer: () => Effect.die("unused"),
                toggleMcpServer: () => Effect.die("unused"),
                mcpAuthenticate: () => Effect.die("unused"),
                clearMcpServerAuth: () => Effect.die("unused"),
                mcpSubmitOAuthCallbackUrl: () => Effect.die("unused"),
                stopTask: () => Effect.void,
                interrupt: Effect.void,
                close: Effect.void,
              }),
            forkSession: () => Effect.die("unused"),
            subagentLaunchToolUseId: () => Effect.succeed(null),
            subagentModel: () => Effect.succeed(null),
            assertComplete: Effect.void,
          },
        });

        assert.equal(adapter.viewedIdlePolicy?.().timeoutMs, 10 * 60 * 1000);

        const threadId = ThreadId.make("thread-claude-settings");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd,
        });
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-claude-settings"),
          modelSelection: MODEL_SELECTION,
          runtimePolicy,
          promptSuggestions: Effect.succeed(false),
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection: MODEL_SELECTION,
          runtimePolicy,
        });
        const resumedProviderThread: OrchestrationV2ProviderThread = {
          ...providerThread,
          nativeThreadRef: {
            driver: ClaudeAdapterV2.CLAUDE_PROVIDER,
            nativeId: nativeSessionId,
            strength: "strong",
          },
        };
        const now = yield* DateTime.now;
        const appThread = makeAppThread(threadId, resumedProviderThread, now, cwd);

        yield* runtime.events.pipe(
          Stream.runForEach((event) =>
            event.type === "turn.terminal" ? Queue.offer(terminalReceipts, event) : Effect.void,
          ),
          Effect.forkScoped,
        );

        const claudeDir = path.join(cwd, ".claude");
        trackedSettingsPath = path.join(claudeDir, "settings.json");
        yield* realFs.makeDirectory(claudeDir, { recursive: true });
        yield* realFs.writeFileString(
          trackedSettingsPath,
          JSON.stringify({ autoCompactWindow: 120000 }),
        );

        const runTurn = (attempt: string, ordinal: number) =>
          Effect.gen(function* () {
            yield* runtime.startTurn(
              makeTurnInput({
                appThread,
                threadId,
                providerThread: resumedProviderThread,
                runtimePolicy,
                attemptId: RunAttemptId.make(attempt),
                text: `turn ${ordinal}`,
                providerTurnOrdinal: ordinal,
              }),
            );
            yield* Queue.offer(sdkMessages, makeResultFrame(`res-${attempt}`, nativeSessionId));
            const terminal = yield* Queue.take(terminalReceipts);
            assert.equal(terminal.status, "completed");
          });

        // Turn 1: resolveToolSearchOverride populates the cache, resolveAutoCompactWindow hits it
        // (1 read in ClaudeAdapterV2 + 1 read in ClaudeSkills = 2 total, not 3).
        yield* runTurn("attempt-settings-1", 2);
        const afterTurn1 = settingsReadCount;
        assert.equal(afterTurn1, 2);

        // Turn 2: settings.json unchanged — ClaudeAdapterV2 hits cache (+1 from ClaudeSkills only).
        yield* runTurn("attempt-settings-2", 3);
        const afterTurn2 = settingsReadCount;
        assert.equal(afterTurn2 - afterTurn1, 1);

        // Edit settings.json (different size) — cache invalidates immediately on turn 3 (+1 adapter + 1 ClaudeSkills = +2).
        yield* realFs.writeFileString(
          trackedSettingsPath,
          JSON.stringify({ autoCompactWindow: 150000, env: { ENABLE_TOOL_SEARCH: "true" } }),
        );
        yield* runTurn("attempt-settings-3", 4);
        const afterTurn3 = settingsReadCount;
        assert.equal(afterTurn3 - afterTurn2, 2);

        // Turn 4: unchanged again — cache is warm again (+1 from ClaudeSkills only).
        yield* runTurn("attempt-settings-4", 5);
        assert.equal(settingsReadCount - afterTurn3, 1);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});
