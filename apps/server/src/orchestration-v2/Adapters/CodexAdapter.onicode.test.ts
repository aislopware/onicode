// Onicode-specific CodexAdapter regression tests preserved across upstream AdapterHarness migration.
import { historyResponseItems } from "@onicode/provider-core/server/handoffBudget";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  CodexSettings,
  EnvironmentId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Subagent,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@onicode/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as CodexClient from "effect-codex-app-server/client";
import * as CodexReplay from "effect-codex-app-server/replay";
import * as CodexError from "effect-codex-app-server/errors";
import type * as CodexSchema from "effect-codex-app-server/schema";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Exit from "effect/Exit";
import * as Cause from "effect/Cause";
import { TestClock } from "effect/testing";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import packageJson from "../../../package.json" with { type: "json" };
import * as McpProviderSessions from "@onicode/provider-core/server/McpProviderSessions";
import * as IdAllocator from "@onicode/provider-core/server/IdAllocator";
import * as EffectWorker from "../EffectWorker.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as ProviderAdapter from "@onicode/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@onicode/provider-core/server/ProviderContinuationRequests";
import * as PortScanner from "../../preview/PortScanner.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as CodexAdapter from "./CodexAdapter.ts";
import { withCodexReplayChildMetadata } from "./CodexAdapter.testkit.ts";
import * as CodexAdapterTestkit from "./CodexAdapter.testkit.ts";

const replayTranscriptJson = Schema.fromJsonString(CodexReplay.CodexAppServerReplayTranscript);
const encodeReplayTranscriptJson = Schema.encodeEffect(replayTranscriptJson);
const decodeReplayTranscriptJson = Schema.decodeUnknownEffect(replayTranscriptJson);
const encodeStringJson = Schema.encodeEffect(Schema.fromJsonString(Schema.String));

const layerAdapterTest = Layer.mergeAll(
  IdAllocator.layer,
  McpProviderSessions.layer,
  ServerSettings.ServerSettingsService.layerTest(),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const DEFAULT_CODEX_SETTINGS = Schema.decodeSync(CodexSettings)({});
const CODEX_TEST_MODEL_SELECTION = {
  instanceId: CodexAdapter.CODEX_DEFAULT_INSTANCE_ID,
  model: "gpt-5.4",
} satisfies ModelSelection;
const CODEX_TEST_RUNTIME_POLICY = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
});
const CODEX_TEST_THREAD_TITLE = "Codex continuation test";

function makeCodexTestAppThread(input: {
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly now: DateTime.Utc;
}): OrchestrationV2AppThread {
  return {
    createdBy: "user",
    creationSource: "web",
    id: input.threadId,
    projectId: ProjectId.make(`project-${input.threadId}`),
    title: CODEX_TEST_THREAD_TITLE,
    providerInstanceId: CodexAdapter.CODEX_DEFAULT_INSTANCE_ID,
    modelSelection: CODEX_TEST_MODEL_SELECTION,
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
  };
}

function makeCodexTestTurnInput(input: {
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly now: DateTime.Utc;
  readonly attemptId: RunAttemptId;
  readonly text: string;
}): ProviderAdapter.ProviderAdapterTurnInput {
  return {
    appThread: makeCodexTestAppThread(input),
    threadId: input.threadId,
    runId: RunId.make(`run-${input.attemptId}`),
    runOrdinal: 1,
    providerTurnOrdinal: 1,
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
    modelSelection: CODEX_TEST_MODEL_SELECTION,
    runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
  };
}

function makeCodexReplayTurn(input: {
  readonly id: string;
  readonly status: "inProgress" | "completed" | "interrupted" | "failed";
}): Record<string, unknown> {
  const terminal =
    input.status === "completed" || input.status === "interrupted" || input.status === "failed";
  return {
    id: input.id,
    items: [],
    itemsView: "notLoaded",
    status: input.status,
    error: null,
    startedAt: 1782622440,
    completedAt: terminal ? 1782622450 : null,
    durationMs: null,
  };
}

function codexReplayPreamble(input: {
  readonly backgroundCompaction?: boolean;
  readonly nativeThreadId: string;
  readonly nativeTurnId: string;
  readonly prompt: string;
  readonly sentPrompt?: string;
  readonly attachments?: CodexSchema.V2TurnStartParams["input"];
  readonly effort?: string;
  readonly interactionMode?: "plan" | "default";
  readonly turnPolicy?: Pick<
    typeof CodexClient.V2TurnStartParams.Type,
    "approvalPolicy" | "sandboxPolicy"
  >;
  readonly additionalContext?: typeof CodexClient.V2TurnStartParams.Type.additionalContext;
}): Array<CodexReplay.CodexAppServerReplayEntry> {
  return [
    {
      type: "expect_outbound",
      label: "initialize",
      frame: {
        id: 1,
        method: "initialize",
        params: {
          clientInfo: { name: "Onicode", title: "Onicode", version: packageJson.version },
          capabilities: {
            experimentalApi: true,
            optOutNotificationMethods: ["turn/diff/updated"],
          },
        },
      },
    },
    {
      type: "emit_inbound",
      label: "initialize",
      frame: {
        id: 1,
        result: {
          userAgent: "Onicode/0.156.1",
          codexHome: "/tmp/codex-home",
          platformFamily: "unix",
          platformOs: "macos",
        },
      },
    },
    { type: "expect_outbound", label: "initialized", frame: { method: "initialized" } },
    {
      type: "expect_outbound",
      label: "thread/start",
      frame: {
        id: 2,
        method: "thread/start",
        params: {
          config: input.backgroundCompaction
            ? {
                ...CodexAdapter.CODEX_THREAD_CONFIG,
                "features.async_compaction": true,
                suppress_unstable_features_warning: true,
              }
            : CodexAdapter.CODEX_THREAD_CONFIG,
        },
      },
    },
    {
      type: "emit_inbound",
      label: "thread/start",
      frame: {
        id: 2,
        result: {
          thread: {
            id: input.nativeThreadId,
            sessionId: input.nativeThreadId,
            projectId: null,
            forkedFromId: null,
            preview: "",
            ephemeral: false,
            modelProvider: "openai",
            createdAt: 1782622440,
            updatedAt: 1782622440,
            status: { type: "idle" },
            path: `/tmp/${input.nativeThreadId}.jsonl`,
            cwd: "/workspace",
            cliVersion: "0.144.0",
            source: "vscode",
            threadSource: null,
            agentNickname: null,
            agentRole: null,
            gitInfo: null,
            name: null,
            turns: [],
          },
          model: "gpt-5.4",
          modelProvider: "openai",
          serviceTier: null,
          cwd: "/workspace",
          instructionSources: [],
          approvalPolicy: "on-request",
          approvalsReviewer: "user",
          sandbox: { type: "workspaceWrite", writableRoots: [], networkAccess: false },
          reasoningEffort: "medium",
        },
      },
    },
    {
      type: "expect_outbound",
      label: "turn/start",
      frame: {
        id: 3,
        method: "turn/start",
        params: {
          threadId: input.nativeThreadId,
          input: [
            { type: "text", text: input.sentPrompt ?? input.prompt },
            ...(input.attachments ?? []),
          ],
          cwd: "/workspace",
          model: "gpt-5.4",
          approvalPolicy: "never",
          approvalsReviewer: "user",
          sandboxPolicy: { type: "dangerFullAccess" },
          ...input.turnPolicy,
          ...(input.additionalContext === undefined
            ? {}
            : { additionalContext: input.additionalContext }),
          summary: "auto",
          ...(input.effort === undefined ? {} : { effort: input.effort }),
          collaborationMode: {
            mode: input.interactionMode ?? "default",
            settings: {
              model: "gpt-5.4",
              ...(input.effort === undefined ? {} : { reasoning_effort: input.effort }),
            },
          },
        },
      },
    },
    {
      type: "emit_inbound",
      label: "turn/start",
      frame: {
        id: 3,
        result: { turn: makeCodexReplayTurn({ id: input.nativeTurnId, status: "inProgress" }) },
      },
    },
    {
      type: "emit_inbound",
      label: "turn/started",
      frame: {
        method: "turn/started",
        params: {
          threadId: input.nativeThreadId,
          turn: makeCodexReplayTurn({ id: input.nativeTurnId, status: "inProgress" }),
        },
      },
    },
  ];
}

/**
 * Every turn/start follows a config/read, and a thread's first turn on a connection names it
 * unless the transcript names it itself. A thread start, resume or fork follows a config/read
 * unless it retries a failed request or the transcript reads config itself. Inserts those
 * exchanges and shifts later client ids.
 */
function withConfigReadBeforeTurnStart(
  entries: ReadonlyArray<CodexReplay.CodexAppServerReplayEntry>,
  threadName = CODEX_TEST_THREAD_TITLE,
): Array<CodexReplay.CodexAppServerReplayEntry> {
  const result: Array<CodexReplay.CodexAppServerReplayEntry> = [];
  let offset = 0;
  let clientIds = new Map<number, number>();
  let namedThreads = new Set<unknown>();
  let transcriptReads = 0;
  let previousOutbound: { readonly method: string; readonly id: number } | undefined;
  let failedMethod: string | undefined;
  for (const entry of entries) {
    const frame = entry.type === "runtime_exit" ? undefined : entry.frame;
    if (!Predicate.isObject(frame) || typeof frame.id !== "number") {
      result.push(entry);
      continue;
    }
    if (entry.type === "expect_outbound" && typeof frame.method === "string") {
      const params = Predicate.isObject(frame.params) ? frame.params : {};
      if (frame.method === "initialize") {
        offset = 0;
        clientIds = new Map();
        namedThreads = new Set();
      }
      if (frame.method === "thread/name/set") namedThreads.add(params.threadId);
      const exchanges: Array<readonly [string, unknown, unknown]> = [];
      const isThreadRequest =
        frame.method === "thread/start" ||
        frame.method === "thread/resume" ||
        frame.method === "thread/fork";
      if (frame.method === "config/read") transcriptReads += 1;
      else if (isThreadRequest && transcriptReads > 0) transcriptReads -= 1;
      else if (
        isThreadRequest &&
        failedMethod !== frame.method &&
        previousOutbound?.method !== "thread/unarchive"
      ) {
        exchanges.push([
          "config/read",
          { ...(params.cwd === undefined ? {} : { cwd: params.cwd }), includeLayers: false },
          { config: {}, origins: {} },
        ]);
      }
      if (frame.method === "turn/start") {
        if (!namedThreads.has(params.threadId)) {
          namedThreads.add(params.threadId);
          exchanges.push(["thread/name/set", { threadId: params.threadId, name: threadName }, {}]);
        }
        exchanges.push([
          "config/read",
          { cwd: params.cwd, includeLayers: false },
          { config: {}, origins: {} },
        ]);
      }
      for (const [method, requestParams, response] of exchanges) {
        const id = frame.id + offset;
        result.push(
          {
            type: "expect_outbound",
            label: method,
            frame: { id, method, params: requestParams },
          },
          { type: "emit_inbound", label: method, frame: { id, result: response } },
        );
        offset += 1;
      }
      previousOutbound = { method: frame.method, id: frame.id };
      failedMethod = undefined;
      clientIds.set(frame.id, frame.id + offset);
      result.push(withReplayRequestId(entry, frame.id + offset));
      continue;
    }
    if (entry.type === "emit_inbound" && frame.id === previousOutbound?.id && "error" in frame) {
      failedMethod = previousOutbound.method;
    }
    const mapped = clientIds.get(frame.id);
    result.push(
      entry.type === "emit_inbound" && frame.method === undefined && mapped !== undefined
        ? withReplayRequestId(entry, mapped)
        : entry,
    );
  }
  return result;
}

function withConfigReads(
  transcript: CodexReplay.CodexAppServerReplayTranscript,
  threadName?: string,
): CodexReplay.CodexAppServerReplayTranscript {
  return { ...transcript, entries: withConfigReadBeforeTurnStart(transcript.entries, threadName) };
}

function makeCodexReplayTranscript(input: {
  readonly scenario: string;
  readonly entries: ReadonlyArray<CodexReplay.CodexAppServerReplayEntry>;
}): CodexReplay.CodexAppServerReplayTranscript {
  return {
    provider: "codex",
    protocol: "codex.app-server",
    version: "0.144.0",
    scenario: input.scenario,
    entries: input.entries,
  };
}

function withReplayRequestId(
  entry: CodexReplay.CodexAppServerReplayEntry,
  id: number,
): CodexReplay.CodexAppServerReplayEntry {
  return entry.type !== "runtime_exit" && Predicate.isObject(entry.frame)
    ? { ...entry, frame: { ...entry.frame, id } }
    : entry;
}

describe("CodexAdapter Onicode thread load key", () => {
  it("changes with the native servers turned off, skill rules and plugins, not other config", () => {
    const base = {
      model_reasoning_effort: "high",
      "mcp_servers.docs.enabled": false,
      "mcp_servers.onicode": { url: "http://127.0.0.1/mcp" },
    };
    const key = CodexAdapter.codexThreadLoadKey(base);
    assert.equal(CodexAdapter.codexThreadLoadKey({ ...base, model_reasoning_effort: "low" }), key);
    for (const changed of [
      { ...base, "mcp_servers.docs.enabled": true },
      { ...base, skills: { config: [{ name: "review", enabled: false }] } },
      { ...base, plugins: { "lint@acme": { enabled: false } } },
      { ...base, hooks: { Stop: [{ hooks: [{ type: "command", command: "true" }] }] } },
    ]) {
      assert.notEqual(CodexAdapter.codexThreadLoadKey(changed), key);
    }
  });
});

describe("CodexAdapter Onicode runtime policy", () => {
  it.effect("routes subscription-sharing subagents through Onicode delegation", () =>
    Effect.gen(function* () {
      const build = (subscriptionSharing: boolean) =>
        CodexAdapter.buildCodexTurnStartParams({
          nativeThreadId: "native-delegation",
          codexInput: [{ type: "text", text: "Ask a subagent to review this change." }],
          runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          hasOniMcp: true,
          subscriptionSharing,
        });

      const sharing = yield* build(true);
      const sharingInstructions = sharing.additionalContext?.["oni_code_orchestration_01"]?.value;
      assert.include(
        sharingInstructions,
        "Subagents: `oni.tasks.delegate`, also for your own provider",
      );
      assert.notInclude(sharingInstructions, "native subagent tool");

      const local = yield* build(false);
      assert.include(
        local.additionalContext?.["oni_code_orchestration_01"]?.value,
        "native subagent tool",
      );
      // The device line goes only to a session that may drive simulators and emulators.
      assert.notInclude(local.additionalContext?.["oni_code_orchestration_01"]?.value, "device.*");
      const withDevices = yield* CodexAdapter.buildCodexTurnStartParams({
        nativeThreadId: "native-devices",
        codexInput: [{ type: "text", text: "Open the app on the simulator." }],
        runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        hasOniMcp: true,
        hasDeviceTools: true,
      });
      assert.include(
        withDevices.additionalContext?.["oni_code_orchestration_01"]?.value,
        "- Simulators and emulators: `device.*`",
      );
    }),
  );

  it.effect("keeps the user's sandbox network access, which each turn's policy replaces", () =>
    Effect.gen(function* () {
      const build = (
        runtimeMode: "approval-required" | "auto",
        configuredNetworkAccess: boolean | undefined,
        sandboxPolicy?: { readonly type: "workspaceWrite"; readonly networkAccess: boolean },
      ) =>
        CodexAdapter.buildCodexTurnStartParams({
          nativeThreadId: `native-network-${runtimeMode}`,
          codexInput: [{ type: "text", text: "test" }],
          runtimePolicy: {
            runtimeMode,
            interactionMode: "default",
            cwd: null,
            ...(sandboxPolicy === undefined ? {} : { sandboxPolicy }),
          },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          ...(configuredNetworkAccess === undefined ? {} : { configuredNetworkAccess }),
        }).pipe(Effect.map((params) => params.sandboxPolicy));

      assert.deepEqual(yield* build("auto", true), { type: "workspaceWrite", networkAccess: true });
      assert.deepEqual(yield* build("auto", undefined), { type: "workspaceWrite" });
      assert.deepEqual(yield* build("approval-required", true), { type: "readOnly" });
      assert.deepEqual(
        yield* build("auto", true, { type: "workspaceWrite", networkAccess: false }),
        { type: "workspaceWrite", networkAccess: false },
      );
    }),
  );
});

describe("CodexAdapter Onicode session initialize", () => {
  const openReplaySession = (
    transcript: CodexReplay.CodexAppServerReplayTranscript,
    beforeEmitInbound?: CodexReplay.CodexAppServerReplayDriver["beforeEmitInbound"],
    compatibility?: CodexAdapter.CodexAdapterOptions["compatibility"],
  ) =>
    Effect.gen(function* () {
      const driver = yield* CodexReplay.makeReplayDriver(
        withConfigReads(transcript),
        beforeEmitInbound === undefined ? {} : { beforeEmitInbound },
      );
      let initializeRequests = 0;
      const adapter = yield* CodexAdapter.makeCodexAdapter({
        instanceId: CodexAdapter.CODEX_DEFAULT_INSTANCE_ID,
        settings: DEFAULT_CODEX_SETTINGS,
        environment: {},
        sampleUsage: { record: () => Effect.void },
        ...(compatibility === undefined ? {} : { compatibility }),
        clientFactory: {
          open: (openInput) =>
            Layer.build(CodexReplay.layerReplayWithDriver(driver)).pipe(
              Effect.flatMap((context) =>
                Effect.service(CodexClient.CodexAppServerClient).pipe(Effect.provide(context)),
              ),
              Effect.map(
                (client) =>
                  ({
                    ...client,
                    request: (method, params) =>
                      Effect.sync(() => {
                        if (method === "initialize") initializeRequests++;
                      }).pipe(Effect.andThen(client.request(method, params))),
                  }) satisfies CodexClient.CodexAppServerClient["Service"],
              ),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterOpenSessionError({
                    driver: CodexAdapter.CODEX_DRIVER_KIND,
                    providerSessionId: openInput.providerSessionId,
                    cause,
                  }),
              ),
            ),
        },
        digest: yield* Digest.Digest,
        fileSystem: yield* FileSystem.FileSystem,
        idAllocator: yield* IdAllocator.IdAllocatorV2,
        serverConfig: yield* ProviderReplayHarness.makeReplayServerConfig(transcript.scenario).pipe(
          Effect.orDie,
        ),
      });
      const runtime = yield* adapter.openSession({
        threadId: ThreadId.make(`thread-${transcript.scenario}`),
        providerSessionId: ProviderSessionId.make(`provider-session-${transcript.scenario}`),
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
      });
      return {
        ensureThread: (threadId: string) =>
          runtime.ensureThread({
            threadId: ThreadId.make(threadId),
            modelSelection: CODEX_TEST_MODEL_SELECTION,
            runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
          }),
        initializeRequests: () => initializeRequests,
        runtime,
        events: runtime.events,
      };
    });

  const replayPreamble = (nativeThreadId: string) =>
    codexReplayPreamble({ nativeThreadId, nativeTurnId: "unused", prompt: "unused" });

  const requestWritten: CodexReplay.CodexAppServerReplayEntry = {
    type: "emit_inbound",
    label: "request-written",
    frame: { method: "onicode/test/requestWritten", params: {} },
  };
  const awaitRequestWritten =
    (written: Deferred.Deferred<void>) =>
    (
      entry: Parameters<
        NonNullable<CodexReplay.CodexAppServerReplayDriver["beforeEmitInbound"]>
      >[0],
    ) =>
      entry.label === "request-written" ? Deferred.succeed(written, undefined) : Effect.void;
  const UNANSWERED_REQUEST_BUDGET = "5 minutes";
  // ProviderTurnStartService skips retries and fresh-thread fallback on this tag.
  const failedOnDeadline = (exit: Exit.Exit<unknown, unknown>, method: string): boolean => {
    if (!Exit.isFailure(exit)) return false;
    let error: unknown = Cause.squash(exit.cause);
    while (
      !Predicate.isTagged(error, "CodexAppServerUnresponsiveError") &&
      Predicate.hasProperty(error, "cause")
    ) {
      error = error.cause;
    }
    return (
      Predicate.isTagged(error, "CodexAppServerUnresponsiveError") &&
      Predicate.hasProperty(error, "method") &&
      error.method === method
    );
  };

  // regression: #24300 a wedged shared app-server left thread/start pending and stayed ready

  // regression: #24300 a wedged shared app-server left thread/start pending and stayed ready
  it.effect.each([
    { method: "thread/start", entries: replayPreamble("thread-start-unanswered").slice(0, 4) },
    // The read before thread/start has its own deadline, so its stall is not a thread/start one.
    {
      method: "config/read",
      entries: [
        ...replayPreamble("thread-start-unanswered").slice(0, 3),
        {
          type: "expect_outbound",
          label: "config/read",
          frame: {
            id: 2,
            method: "config/read",
            params: { cwd: "/workspace", includeLayers: false },
          },
        } satisfies CodexReplay.CodexAppServerReplayEntry,
      ],
    },
  ])("fails and retires a shared app-server that never answers $method", ({ method, entries }) =>
    Effect.gen(function* () {
      const written = yield* Deferred.make<void>();
      const session = yield* openReplaySession(
        makeCodexReplayTranscript({
          scenario: "thread-start-unanswered",
          entries: [...entries, requestWritten],
        }),
        awaitRequestWritten(written),
      );
      const events = yield* session.runtime.events.pipe(
        Stream.runDrain,
        Effect.exit,
        Effect.timeoutOption(UNANSWERED_REQUEST_BUDGET),
        Effect.forkChild({ startImmediately: true }),
      );
      const ensured = yield* session
        .ensureThread("thread-start-unanswered")
        .pipe(
          Effect.exit,
          Effect.timeoutOption(UNANSWERED_REQUEST_BUDGET),
          Effect.forkChild({ startImmediately: true }),
        );
      yield* Deferred.await(written);
      yield* TestClock.adjust(UNANSWERED_REQUEST_BUDGET);

      const settled = yield* Fiber.join(ensured);
      assert.isTrue(
        Option.isSome(settled) && failedOnDeadline(settled.value, method),
        `ensureThread did not fail on the ${method} deadline within ${UNANSWERED_REQUEST_BUDGET}`,
      );
      const retired = yield* Fiber.join(events);
      assert.isTrue(
        Option.isSome(retired) && Exit.isFailure(retired.value),
        `session events did not fail after ${method} passed its deadline`,
      );
      const refused = yield* Effect.exit(session.ensureThread("thread-start-after-retire"));
      const refusal = Exit.isFailure(refused) ? Cause.squash(refused.cause) : undefined;
      assert.isTrue(
        Predicate.hasProperty(refusal, "cause") &&
          Predicate.isTagged(refusal.cause, "CodexAppServerRetiredError"),
        "a retired app-server accepted a new thread",
      );
    }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  // regression: #24300 a stopped shared app-server left a loaded thread's next turn pending forever

  // A deadline retires the app-server with its pipes still open, so only the retirement check
  // keeps a turn from writing to it.
  it.effect.each(["turn/start", "turn/steer"] as const)(
    "refuses %s once another thread retired the shared app-server",
    (method) =>
      Effect.gen(function* () {
        const scenario = method === "turn/start" ? "retired-before-start" : "retired-before-steer";
        const preamble = codexReplayPreamble({
          nativeThreadId: scenario,
          nativeTurnId: `turn-${scenario}`,
          prompt: "Hello",
        });
        const configRead = (id: number) =>
          ({
            type: "expect_outbound",
            label: "config/read",
            frame: {
              id,
              method: "config/read",
              params: { cwd: "/workspace", includeLayers: false },
            },
          }) satisfies CodexReplay.CodexAppServerReplayEntry;
        const entries: ReadonlyArray<CodexReplay.CodexAppServerReplayEntry> =
          method === "turn/start"
            ? [
                ...preamble.slice(0, 5),
                configRead(3),
                requestWritten,
                {
                  type: "expect_outbound",
                  label: "thread/name/set",
                  frame: {
                    id: 4,
                    method: "thread/name/set",
                    params: { threadId: scenario, name: CODEX_TEST_THREAD_TITLE },
                  },
                },
                { type: "emit_inbound", label: "thread/name/set", frame: { id: 4, result: {} } },
                configRead(5),
                {
                  type: "emit_inbound",
                  label: "config/read-before-turn",
                  frame: { id: 5, result: { config: {}, origins: {} } },
                },
              ]
            : [...preamble, configRead(4), requestWritten];
        const written = yield* Deferred.make<void>();
        const turnReadAnswering = yield* Deferred.make<void>();
        const answerTurnRead = yield* Deferred.make<void>();
        const session = yield* openReplaySession(
          makeCodexReplayTranscript({ scenario, entries }),
          (entry) =>
            entry.label === "config/read-before-turn"
              ? Deferred.succeed(turnReadAnswering, undefined).pipe(
                  Effect.andThen(Deferred.await(answerTurnRead)),
                )
              : awaitRequestWritten(written)(entry),
        );
        const threadId = ThreadId.make(`thread-${scenario}`);
        const turnInput = makeCodexTestTurnInput({
          threadId,
          providerThread: yield* session.ensureThread(threadId),
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make(`${scenario}-attempt`),
          text: "Hello",
        });
        // The other thread's config/read never answers, and its deadline retires the app-server.
        const retireFromOtherThread = Effect.gen(function* () {
          const other = yield* session
            .ensureThread(`thread-${scenario}-other`)
            .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
          yield* Deferred.await(written);
          return other;
        });

        let refused: Exit.Exit<unknown, unknown>;
        if (method === "turn/start") {
          const other = yield* retireFromOtherThread;
          // Its deadline then passes while this turn waits on its own config/read.
          yield* TestClock.adjust("1 minute");
          const outcome = yield* session.runtime
            .startTurn(turnInput)
            .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
          yield* Deferred.await(turnReadAnswering);
          yield* TestClock.adjust("1 minute");
          assert.isTrue(failedOnDeadline(yield* Fiber.join(other), "config/read"));
          yield* Deferred.succeed(answerTurnRead, undefined);
          refused = yield* Fiber.join(outcome);
        } else {
          yield* session.runtime.startTurn(turnInput);
          const started = yield* session.events.pipe(
            Stream.filter((event) => event.type === "provider_turn.updated"),
            Stream.runHead,
          );
          const providerTurnId =
            Option.isSome(started) && started.value.type === "provider_turn.updated"
              ? started.value.providerTurn.id
              : undefined;
          assert.isDefined(providerTurnId);
          if (providerTurnId === undefined) return;
          const other = yield* retireFromOtherThread;
          yield* TestClock.adjust("2 minutes");
          assert.isTrue(failedOnDeadline(yield* Fiber.join(other), "config/read"));
          refused = yield* Effect.exit(
            session.runtime.steerTurn({
              ...turnInput,
              providerTurnId,
              message: { ...turnInput.message, text: "Hurry up." },
            }),
          );
        }

        let error: unknown = Exit.isFailure(refused) ? Cause.squash(refused.cause) : undefined;
        while (!Predicate.isTagged(error, "CodexAppServerRetiredError")) {
          if (!Predicate.hasProperty(error, "cause")) {
            return assert.fail(`${method} was not refused as retired: ${String(error)}`);
          }
          error = error.cause;
        }
      }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );
});

describe("CodexAdapter Onicode replay regressions", () => {
  const makeChangeSignal = Effect.gen(function* () {
    const changes = yield* PubSub.unbounded<void>();
    const until = (predicate: () => boolean): Effect.Effect<void> =>
      Effect.scoped(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(changes);
          while (!predicate()) yield* PubSub.take(subscription);
        }),
      );
    return { notify: PubSub.publish(changes, undefined), until };
  });

  const makeCodexReplayHarness = (
    transcript: CodexReplay.CodexAppServerReplayTranscript,
    onEvent: (event: ProviderAdapter.ProviderAdapterEvent) => Effect.Effect<unknown> = () =>
      Effect.void,
    onRequest: (method: string, params: unknown) => Effect.Effect<void> = () => Effect.void,
    readChildMetadata?: Parameters<typeof withCodexReplayChildMetadata>[2],
    beforeEmitInbound?: CodexReplay.CodexAppServerReplayDriver["beforeEmitInbound"],
    onUsageLimits?: CodexAdapter.CodexAdapterOptions["onUsageLimits"],
    promptSuggestions: Effect.Effect<boolean> = Effect.succeed(false),
    onNotification: (method: string) => Effect.Effect<void> = () => Effect.void,
    models?: CodexAdapter.CodexAdapterOptions["models"],
    backgroundCompaction: Effect.Effect<boolean> = Effect.succeed(false),
    attachmentsDir?: string,
  ) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const serverConfig = yield* ProviderReplayHarness.makeReplayServerConfig(
        transcript.scenario,
      ).pipe(Effect.orDie);
      const changes = yield* makeChangeSignal;
      const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
        [];
      const commandStopWatchers: Array<PortScanner.AgentCommandStopWatcher> = [];
      const driver = yield* CodexReplay.makeReplayDriver(
        withConfigReads(transcript),
        beforeEmitInbound === undefined ? {} : { beforeEmitInbound },
      );
      const clientFactory: CodexAdapter.CodexAppServerClientFactoryShape = {
        open: (openInput) =>
          Layer.build(CodexReplay.layerReplayWithDriver(driver)).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterOpenSessionError({
                  driver: CodexAdapter.CODEX_DRIVER_KIND,
                  providerSessionId: openInput.providerSessionId,
                  cause,
                }),
            ),
            Effect.flatMap((context) =>
              Effect.service(CodexClient.CodexAppServerClient).pipe(
                Effect.map((client) =>
                  withCodexReplayChildMetadata(client, transcript, readChildMetadata),
                ),
                Effect.map(
                  (client) =>
                    ({
                      ...client,
                      request: (method, params) =>
                        onRequest(method, params).pipe(
                          Effect.andThen(client.request(method, params)),
                        ),
                      handleServerNotification: (method, handler) =>
                        client.handleServerNotification(method, (payload) =>
                          onNotification(method).pipe(Effect.andThen(handler(payload))),
                        ),
                      raw: {
                        ...client.raw,
                        request: (method, params) =>
                          onRequest(method, params).pipe(
                            Effect.andThen(client.raw.request(method, params)),
                          ),
                      },
                    }) satisfies CodexClient.CodexAppServerClient["Service"],
                ),
                Effect.provide(context),
              ),
            ),
          ),
      };
      const adapter = yield* CodexAdapter.makeCodexAdapter({
        instanceId: CodexAdapter.CODEX_DEFAULT_INSTANCE_ID,
        settings: DEFAULT_CODEX_SETTINGS,
        environment: {},
        sampleUsage: { record: () => Effect.void },
        clientFactory,
        ...(onUsageLimits ? { onUsageLimits } : {}),
        ...(models ? { models } : {}),
        digest: yield* Digest.Digest,
        fileSystem,
        idAllocator,
        serverConfig: attachmentsDir ? { ...serverConfig, attachmentsDir } : serverConfig,
        continuationRequests: {
          offer: (request) =>
            Effect.sync(() => {
              continuationRequests.push(request);
            }).pipe(Effect.andThen(changes.notify)),
        },
        watchCommandStops: (watcher) =>
          Effect.sync(() => {
            commandStopWatchers.push(watcher);
          }),
      });
      const threadId = ThreadId.make(`thread-${transcript.scenario}`);
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make(`provider-session-${transcript.scenario}`),
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
        promptSuggestions,
        backgroundCompaction,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection: CODEX_TEST_MODEL_SELECTION,
        runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
      });
      const events: Array<ProviderAdapter.ProviderAdapterEvent> = [];
      const firstTerminal = yield* Deferred.make<void>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            events.push(event);
            if (event.type === "turn_item.updated") runtime.onTurnItemDelivered?.(event.turnItem);
          }).pipe(
            Effect.andThen(
              event.type === "turn.terminal"
                ? Deferred.succeed(firstTerminal, undefined)
                : Effect.void,
            ),
            Effect.andThen(changes.notify),
            Effect.andThen(onEvent(event)),
          ),
        ),
        Effect.forkScoped,
      );
      if (runtime.hasPendingBackgroundWork === undefined) {
        return yield* Effect.die("Codex adapter runtime must expose hasPendingBackgroundWork.");
      }
      const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
      const terminalEvents = () =>
        events.filter(
          (
            event,
          ): event is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn.terminal" }> =>
            event.type === "turn.terminal",
        );
      const subagentUpdates = () =>
        events.filter(
          (
            event,
          ): event is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "subagent.updated" }> =>
            event.type === "subagent.updated",
        );
      return {
        runtime,
        providerThread,
        threadId,
        serverConfig,
        events,
        continuationRequests,
        commandStopWatchers,
        terminalEvents,
        subagentUpdates,
        hasPendingBackgroundWork,
        firstTerminal: Deferred.await(firstTerminal),
        until: changes.until,
        awaitTerminal: (count: number) => changes.until(() => terminalEvents().length >= count),
      };
    });

  // regression: #38541 an MCP app note that changes mid-turn reaches the next steer.
  // Codex replaces its keyed context with each steer's, so the context Onicode restores after
  // compaction, or after an interrupt drops an unread steer, holds what Codex holds.
  it.effect.each(["compacted", "interrupted", "rejected", "undecodable"] as const)(
    "steers carry MCP app notes as Codex's keyed context when the turn ends %s",
    (ending) =>
      Effect.gen(function* () {
        const nativeThreadId = "steer-app-context-thread";
        const nativeTurnId = "steer-app-context-turn";
        const startParams = yield* CodexAdapter.buildCodexTurnStartParams({
          nativeThreadId,
          codexInput: [{ type: "text", text: "Work." }],
          runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
          modelSelection: CODEX_TEST_MODEL_SELECTION,
          hasOniMcp: true,
        });
        const oniContext = startParams.additionalContext ?? {};
        assert.isDefined(oniContext.oni_code_runtime);
        const note = (key: string, value: string) => ({
          [`mcp_app_${key}`]: { kind: "untrusted" as const, value },
        });
        const steerFrame = (
          id: number,
          text: string,
          additionalContext: NonNullable<typeof startParams.additionalContext>,
        ) =>
          ({
            type: "expect_outbound",
            label: "turn/steer",
            frame: {
              id,
              method: "turn/steer",
              params: {
                threadId: nativeThreadId,
                clientUserMessageId: "message-steer-app-context-attempt",
                expectedTurnId: nativeTurnId,
                input: [{ type: "text", text }],
                additionalContext,
              },
            },
          }) as const;
        const steerReply = (id: number) =>
          ({ type: "emit_inbound", frame: { id, result: { turnId: nativeTurnId } } }) as const;
        // Codex rejects the second steer in one case, so it keeps the first steer's notes. A reply
        // Onicode cannot decode still means Codex took the steer.
        const heldNotes = {
          ...(ending === "rejected" ? note("item-1", "Pressed: blue") : {}),
          ...note("item-2", "Draft saved"),
        };
        const restored = {
          threadId: nativeThreadId,
          // An interrupt dropped only the steers, so only their notes come back.
          items: Object.entries({
            ...(ending === "compacted" ? oniContext : {}),
            ...heldNotes,
          }).map(([key, entry]) =>
            entry.kind === "untrusted"
              ? {
                  type: "message",
                  role: "user",
                  content: [
                    {
                      type: "input_text",
                      text: `<external_${key}>${entry.value}</external_${key}>`,
                    },
                  ],
                }
              : {
                  type: "message",
                  role: "developer",
                  content: [{ type: "input_text", text: `<${key}>${entry.value}</${key}>` }],
                },
          ),
        };
        const entries = codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "Work." });
        const restoreRequested = yield* Deferred.make<unknown>();
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: "steer-app-context",
            entries: [
              ...entries.slice(0, 5),
              {
                type: "expect_outbound",
                label: "turn/start",
                frame: { id: 3, method: "turn/start", params: startParams },
              },
              ...entries.slice(6),
              steerFrame(4, "What did the app report?", {
                ...oniContext,
                ...note("item-1", "Pressed: blue"),
                ...note("item-2", "Draft saved"),
              }),
              steerReply(4),
              steerFrame(5, "And now?", { ...oniContext, ...note("item-2", "Draft saved") }),
              ...(ending === "rejected"
                ? [
                    {
                      type: "emit_inbound",
                      frame: { id: 5, error: { code: -32600, message: "Turn is not steerable" } },
                    } as const,
                  ]
                : ending === "undecodable"
                  ? [{ type: "emit_inbound", frame: { id: 5, result: {} } } as const]
                  : []),
              ...(ending === "compacted"
                ? [
                    {
                      type: "emit_inbound",
                      frame: {
                        method: "item/completed",
                        params: {
                          threadId: nativeThreadId,
                          turnId: nativeTurnId,
                          item: { type: "contextCompaction", id: "steer-app-context-compact" },
                        },
                      },
                    } as const,
                  ]
                : []),
              {
                type: "emit_inbound",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: nativeThreadId,
                    turn: makeCodexReplayTurn({
                      id: nativeTurnId,
                      status: ending === "compacted" ? "completed" : "interrupted",
                    }),
                  },
                },
              },
              // Codex can finish the turn before the steer's reply reaches Onicode.
              ...(ending === "rejected" || ending === "undecodable" ? [] : [steerReply(5)]),
              {
                type: "expect_outbound",
                label: "restore context",
                frame: { id: 6, method: "thread/inject_items", params: restored },
              },
              { type: "emit_inbound", frame: { id: 6, result: {} } },
            ],
          }),
          undefined,
          (method, params) =>
            method === "thread/inject_items"
              ? Deferred.succeed(restoreRequested, params).pipe(Effect.asVoid)
              : Effect.void,
        );
        yield* (yield* McpProviderSessions.McpProviderSessions).set({
          environmentId: EnvironmentId.make("test"),
          threadId: harness.threadId,
          providerSessionId: "steer-app-context-session",
          providerInstanceId: ProviderInstanceId.make("codex"),
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer test",
          browserToolsAvailable: true,
        });
        const turnInput = makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("steer-app-context-attempt"),
          text: "Work.",
        });
        yield* harness.runtime.startTurn(turnInput);
        yield* harness.until(() =>
          harness.events.some(
            (event) =>
              event.type === "provider_turn.updated" &&
              event.providerTurn.nativeTurnRef?.nativeId === nativeTurnId,
          ),
        );
        const providerTurnId = harness.events.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0];
        assert.isDefined(providerTurnId);
        if (providerTurnId === undefined) return;
        yield* harness.runtime.steerTurn({
          ...turnInput,
          providerTurnId,
          appContext: [
            { key: "mcp_app_item-1", text: "Pressed: blue" },
            { key: "mcp_app_item-2", text: "Draft saved" },
          ],
          message: { ...turnInput.message, text: "What did the app report?" },
        });
        // The app cleared item-1's note.
        const steered = yield* Effect.exit(
          harness.runtime.steerTurn({
            ...turnInput,
            providerTurnId,
            appContext: [{ key: "mcp_app_item-2", text: "Draft saved" }],
            message: { ...turnInput.message, text: "And now?" },
          }),
        );
        assert.equal(Exit.isFailure(steered), ending === "rejected" || ending === "undecodable");
        yield* harness.firstTerminal;
        assert.equal(
          harness.terminalEvents()[0]?.status,
          ending === "compacted" ? "completed" : "interrupted",
        );
        assert.deepEqual(yield* Deferred.await(restoreRequested), restored);
      }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  // regression: #40756 removing a stdio MCP server from a loaded chat must not break its next turn
  it.effect(
    "keeps a loaded thread usable after a stdio MCP server is removed and turns native servers off",
    () =>
      Effect.gen(function* () {
        const scenario = "removed-stdio-mcp";
        const nativeThreadId = `native-${scenario}`;
        const threadId = ThreadId.make(`thread-${scenario}`);
        const input = yield* Queue.unbounded<Uint8Array, Cause.Done>();
        const emit = (frame: unknown) =>
          Queue.offer(input, new TextEncoder().encode(JSON.stringify(frame) + "\n"));

        let configuredMcpServers: Record<string, unknown> = {
          alpha: { command: "python3" },
          beta: { command: "node" },
        };
        let loaded = false;
        let loadedConfig: Record<string, unknown> = {};
        let turnSeq = 0;
        const preamble = codexReplayPreamble({
          nativeThreadId,
          nativeTurnId: "unused",
          prompt: "unused",
        });
        const threadPayload =
          preamble[4]?.type === "emit_inbound" &&
          Predicate.isObject(preamble[4].frame) &&
          Predicate.isObject(preamble[4].frame["result"])
            ? preamble[4].frame["result"]
            : {};
        const loadConfig = (params: Record<string, unknown>) => {
          loaded = true;
          loadedConfig = Predicate.isObject(params["config"]) ? { ...params["config"] } : {};
        };

        const client = yield* CodexClient.make(
          Stdio.make({
            args: Effect.succeed([]),
            stdin: Stream.fromQueue(input),
            stdout: () =>
              Sink.forEach((chunk: string | Uint8Array) =>
                Effect.gen(function* () {
                  const frame = JSON.parse(
                    typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk),
                  ) as {
                    readonly id?: number;
                    readonly method: string;
                    readonly params?: Record<string, unknown>;
                  };
                  if (frame.id === undefined) return;
                  const params = frame.params ?? {};
                  switch (frame.method) {
                    case "initialize":
                      return yield* emit({
                        id: frame.id,
                        result: {
                          userAgent: "Onicode/0.172.0",
                          codexHome: "/tmp/codex-home",
                          platformFamily: "unix",
                          platformOs: "linux",
                        },
                      });
                    case "config/read":
                      return yield* emit({
                        id: frame.id,
                        result: { config: { mcp_servers: configuredMcpServers }, origins: {} },
                      });
                    case "thread/start":
                      loadConfig(params);
                      return yield* emit({ id: frame.id, result: threadPayload });
                    case "thread/unsubscribe":
                      loaded = false;
                      loadedConfig = {};
                      return yield* emit({ id: frame.id, result: { status: "unsubscribed" } });
                    case "thread/resume":
                      // Codex keeps a loaded thread's config overrides on an in-place resume.
                      if (!loaded) loadConfig(params);
                      return yield* emit({
                        id: frame.id,
                        result: { thread: { id: nativeThreadId, updatedAt: 1782622441 } },
                      });
                    case "turn/start": {
                      // Codex rejects an env override for a server the config no longer defines.
                      const orphan = Object.keys(loadedConfig).some((key) => {
                        const name = /^mcp_servers\.([^.]+)\.env\./.exec(key)?.[1];
                        return name !== undefined && !(name in configuredMcpServers);
                      });
                      if (orphan) {
                        return yield* emit({
                          id: frame.id,
                          error: {
                            code: -32603,
                            message: "failed to load workspace requirements: invalid data",
                          },
                        });
                      }
                      turnSeq += 1;
                      const turnId = `turn-${turnSeq}`;
                      yield* emit({
                        id: frame.id,
                        result: { turn: makeCodexReplayTurn({ id: turnId, status: "inProgress" }) },
                      });
                      return yield* emit({
                        method: "turn/completed",
                        params: {
                          threadId: nativeThreadId,
                          turn: makeCodexReplayTurn({ id: turnId, status: "completed" }),
                        },
                      });
                    }
                    default:
                      return yield* emit({ id: frame.id, result: {} });
                  }
                }),
              ),
            stderr: () => Sink.drain,
          }),
          {},
          Effect.never,
        );

        const adapter = yield* CodexAdapter.makeCodexAdapter({
          instanceId: CodexAdapter.CODEX_DEFAULT_INSTANCE_ID,
          settings: DEFAULT_CODEX_SETTINGS,
          environment: {},
          sampleUsage: { record: () => Effect.void },
          clientFactory: { open: () => Effect.succeed(client) },
          digest: yield* Digest.Digest,
          fileSystem: yield* FileSystem.FileSystem,
          idAllocator: yield* IdAllocator.IdAllocatorV2,
          serverConfig: yield* ProviderReplayHarness.makeReplayServerConfig(scenario).pipe(
            Effect.orDie,
          ),
        });
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(`session-${scenario}`),
          modelSelection: CODEX_TEST_MODEL_SELECTION,
          runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection: CODEX_TEST_MODEL_SELECTION,
          runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
        });
        const turn = (attempt: string) =>
          Effect.gen(function* () {
            return yield* runtime.startTurn({
              ...makeCodexTestTurnInput({
                threadId,
                providerThread,
                now: yield* DateTime.now,
                attemptId: RunAttemptId.make(attempt),
                text: attempt,
              }),
              modelSelection: {
                ...CODEX_TEST_MODEL_SELECTION,
                options: [{ id: "reasoningEffort", value: "high" }],
              },
            });
          });

        yield* turn("attempt-1");
        configuredMcpServers = { alpha: { command: "python3" } };
        yield* turn("attempt-2");

        assert.equal(turnSeq, 2);
        assert.equal(loadedConfig["mcp_servers.alpha.env.ONICODE_THREAD_ID"], threadId);
        assert.equal(loadedConfig["model_reasoning_effort"], "high");

        // With Onicode's session, config.toml's servers are off; the thread loads again to read it.
        configuredMcpServers = {
          alpha: { command: "python3" },
          docs: { url: "https://docs.example.com/mcp" },
          "dotted.name": { command: "node" },
        };
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        yield* sessions.set({
          environmentId: EnvironmentId.make(`environment-${scenario}`),
          threadId,
          providerSessionId: `provider-session-${scenario}`,
          providerInstanceId: ProviderInstanceId.make("codex"),
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer secret-codex-token",
          browserToolsAvailable: true,
          tools: { servers: [], disabledSkills: [], fingerprint: "a" },
        });
        yield* turn("attempt-3");
        assert.equal(turnSeq, 3);
        assert.equal(loadedConfig["mcp_servers.alpha.enabled"], false);
        assert.equal(loadedConfig["mcp_servers.docs.enabled"], false);
        assert.isUndefined(loadedConfig["mcp_servers.onicode.enabled"]);
        assert.isDefined(loadedConfig["mcp_servers.onicode"]);
        // Codex splits override keys on dots, so that one can't be named and stays on.
        assert.isFalse(Object.keys(loadedConfig).some((key) => key.includes("dotted")));
      }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "keeps a thread's plugin skill roots until it unloads, past a turn with no session",
    () =>
      Effect.gen(function* () {
        const scenario = "plugin-skill-roots";
        const nativeThreadId = `native-${scenario}`;
        const threadId = ThreadId.make(`thread-${scenario}`);
        const fs = yield* FileSystem.FileSystem;
        const base = yield* fs.makeTempDirectoryScoped({ prefix: "oni-codex-plugin-roots-" });
        const root = `${base}/installed`;
        yield* fs.makeDirectory(`${root}/skills/lint`, { recursive: true });
        yield* fs.writeFileString(`${root}/skills/lint/SKILL.md`, "---\nname: lint\n---\n");
        const input = yield* Queue.unbounded<Uint8Array, Cause.Done>();
        const emit = (frame: unknown) =>
          Queue.offer(input, new TextEncoder().encode(JSON.stringify(frame) + "\n"));
        const sentRoots: Array<ReadonlyArray<string>> = [];
        let turnSeq = 0;
        const preamble = codexReplayPreamble({
          nativeThreadId,
          nativeTurnId: "unused",
          prompt: "",
        });
        const threadPayload =
          preamble[4]?.type === "emit_inbound" &&
          Predicate.isObject(preamble[4].frame) &&
          Predicate.isObject(preamble[4].frame["result"])
            ? preamble[4].frame["result"]
            : {};
        const client = yield* CodexClient.make(
          Stdio.make({
            args: Effect.succeed([]),
            stdin: Stream.fromQueue(input),
            stdout: () =>
              Sink.forEach((chunk: string | Uint8Array) =>
                Effect.gen(function* () {
                  const frame = JSON.parse(
                    typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk),
                  ) as {
                    readonly id?: number;
                    readonly method: string;
                    readonly params?: Record<string, unknown>;
                  };
                  if (frame.id === undefined) return;
                  switch (frame.method) {
                    case "initialize":
                      return yield* emit({
                        id: frame.id,
                        result: {
                          userAgent: "Onicode/0.172.0",
                          codexHome: "/tmp/codex-home",
                          platformFamily: "unix",
                          platformOs: "linux",
                        },
                      });
                    case "config/read":
                      return yield* emit({ id: frame.id, result: { config: {}, origins: {} } });
                    case "skills/extraRoots/set":
                      sentRoots.push(frame.params?.["extraRoots"] as ReadonlyArray<string>);
                      return yield* emit({ id: frame.id, result: {} });
                    case "thread/start":
                      return yield* emit({ id: frame.id, result: threadPayload });
                    case "thread/unsubscribe":
                      return yield* emit({ id: frame.id, result: { status: "unsubscribed" } });
                    case "thread/resume":
                      return yield* emit({
                        id: frame.id,
                        result: { thread: { id: nativeThreadId, updatedAt: 1782622441 } },
                      });
                    case "turn/start": {
                      turnSeq += 1;
                      const turnId = `turn-${turnSeq}`;
                      yield* emit({
                        id: frame.id,
                        result: { turn: makeCodexReplayTurn({ id: turnId, status: "inProgress" }) },
                      });
                      return yield* emit({
                        method: "turn/completed",
                        params: {
                          threadId: nativeThreadId,
                          turn: makeCodexReplayTurn({ id: turnId, status: "completed" }),
                        },
                      });
                    }
                    default:
                      return yield* emit({ id: frame.id, result: {} });
                  }
                }),
              ),
            stderr: () => Sink.drain,
          }),
          {},
          Effect.never,
        );
        const adapter = yield* CodexAdapter.makeCodexAdapter({
          instanceId: CodexAdapter.CODEX_DEFAULT_INSTANCE_ID,
          settings: DEFAULT_CODEX_SETTINGS,
          environment: {},
          sampleUsage: { record: () => Effect.void },
          clientFactory: { open: () => Effect.succeed(client) },
          digest: yield* Digest.Digest,
          fileSystem: yield* FileSystem.FileSystem,
          idAllocator: yield* IdAllocator.IdAllocatorV2,
          serverConfig: yield* ProviderReplayHarness.makeReplayServerConfig(scenario).pipe(
            Effect.orDie,
          ),
        });
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(`session-${scenario}`),
          modelSelection: CODEX_TEST_MODEL_SELECTION,
          runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection: CODEX_TEST_MODEL_SELECTION,
          runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
        });
        const turn = (attempt: string) =>
          Effect.gen(function* () {
            return yield* runtime.startTurn(
              makeCodexTestTurnInput({
                threadId,
                providerThread,
                now: yield* DateTime.now,
                attemptId: RunAttemptId.make(attempt),
                text: attempt,
              }),
            );
          });
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        yield* sessions.set({
          environmentId: EnvironmentId.make(`environment-${scenario}`),
          threadId,
          providerSessionId: `provider-session-${scenario}`,
          providerInstanceId: ProviderInstanceId.make("codex"),
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer secret-codex-token",
          browserToolsAvailable: true,
          tools: {
            servers: [],
            disabledSkills: [],
            fingerprint: "a",
            plugins: [
              {
                id: "kit",
                name: "kit",
                format: "claude",
                root,
                viewsRoot: `${base}/views`,
                dataDir: `${base}/data`,
                contentHash: "0123456789abcdef0123456789abcdef",
                files: ["skills/lint/SKILL.md"],
                mcpFiles: [],
                ruleFiles: [],
                mcpServerNames: [],
                manifestHasMcp: false,
                skills: [{ name: "lint", dir: "skills/lint" }],
                commands: [],
                hookFormat: null,
                claudeHooks: {},
              },
            ],
          },
        });
        const pluginRoot = (roots: ReadonlyArray<string> | undefined) =>
          roots?.some((entry) => entry.startsWith(`${base}/views/`) && entry.endsWith("skills"));

        yield* turn("attempt-1");
        assert.isTrue(pluginRoot(sentRoots.at(-1)));
        // A turn without a session read says nothing about the thread's plugins.
        yield* sessions.clear(threadId);
        yield* turn("attempt-2");
        assert.equal(turnSeq, 2);
        assert.isTrue(pluginRoot(sentRoots.at(-1)));
        yield* runtime.unloadThread!({ providerThread });
        assert.deepEqual(sentRoots.at(-1), []);
      }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    { failure: "a transient error", code: -32603, retried: true },
    { failure: "an unknown method", code: -32601, retried: false },
  ] as const)(
    "names the native thread after the Onicode title when the first rename fails with $failure",
    ({ code, retried }) =>
      Effect.gen(function* () {
        const nativeThreadId = "thread-name-thread";
        const nameSet = (
          id: number,
          name: string,
          response: "result" | "error",
        ): Array<CodexReplay.CodexAppServerReplayEntry> => [
          {
            type: "expect_outbound",
            label: "thread/name/set",
            frame: { id, method: "thread/name/set", params: { threadId: nativeThreadId, name } },
          },
          {
            type: "emit_inbound",
            label: "thread/name/set",
            frame:
              response === "result"
                ? { id, result: {} }
                : { id, error: { code, message: "rename failed" } },
          },
        ];
        const turn = (
          id: number,
          nativeTurnId: string,
        ): Array<CodexReplay.CodexAppServerReplayEntry> => {
          const entries = codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "work" });
          return [
            withReplayRequestId(entries[5]!, id),
            withReplayRequestId(entries[6]!, id),
            {
              type: "emit_inbound",
              label: "turn/completed",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                },
              },
            },
          ];
        };
        const names: Array<unknown> = [];
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: `codex-thread-name-${code}`,
            entries: [
              ...codexReplayPreamble({
                nativeThreadId,
                nativeTurnId: "unused",
                prompt: "work",
              }).slice(0, 5),
              ...nameSet(3, CODEX_TEST_THREAD_TITLE, "error"),
              ...turn(4, "thread-name-turn-1"),
              ...(retried
                ? [
                    ...nameSet(5, CODEX_TEST_THREAD_TITLE, "result"),
                    ...turn(6, "thread-name-turn-2"),
                    ...turn(7, "thread-name-turn-3"),
                    ...nameSet(8, "Renamed", "result"),
                  ]
                : [...turn(5, "thread-name-turn-2"), ...turn(6, "thread-name-turn-3")]),
            ],
          }),
          () => Effect.void,
          (method, params) =>
            Effect.sync(() => {
              if (method === "thread/name/set") names.push(params);
            }),
        );
        const now = yield* DateTime.now;
        for (const ordinal of [1, 2, 3]) {
          yield* harness.runtime.startTurn({
            ...makeCodexTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now,
              attemptId: RunAttemptId.make(`thread-name-${ordinal}`),
              text: "work",
            }),
            runOrdinal: ordinal,
            providerTurnOrdinal: ordinal,
          });
          yield* harness.awaitTerminal(ordinal);
        }
        const applyThreadTitle = harness.runtime.applyThreadTitle;
        assert.isDefined(applyThreadTitle);
        for (const title of ["Renamed", "Renamed"]) {
          yield* applyThreadTitle({ providerThread: harness.providerThread, title });
        }

        assert.deepEqual(
          names,
          retried
            ? [
                { threadId: nativeThreadId, name: CODEX_TEST_THREAD_TITLE },
                { threadId: nativeThreadId, name: CODEX_TEST_THREAD_TITLE },
                { threadId: nativeThreadId, name: "Renamed" },
              ]
            : [{ threadId: nativeThreadId, name: CODEX_TEST_THREAD_TITLE }],
        );
        assert.deepEqual(
          harness.terminalEvents().map((event) => event.status),
          ["completed", "completed", "completed"],
        );
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("stops reporting MCP servers starting when the thread's turn fails to start", () =>
    Effect.gen(function* () {
      const nativeThreadId = "mcp-startup-failed-start-thread";
      const preamble = codexReplayPreamble({
        nativeThreadId,
        nativeTurnId: "mcp-startup-failed-start-turn",
        prompt: "use the tools",
      });
      const turnStart =
        preamble.findIndex(
          (entry) => entry.type === "expect_outbound" && entry.label === "turn/start",
        ) + 1;
      const transcript = makeCodexReplayTranscript({
        scenario: "codex-mcp-startup-failed-start",
        entries: [
          ...preamble.slice(0, turnStart),
          {
            type: "emit_inbound",
            label: "mcp-docs-starting",
            frame: {
              method: "mcpServer/startupStatus/updated",
              params: {
                threadId: nativeThreadId,
                name: "docs",
                status: "starting",
                error: null,
                failureReason: null,
              },
            },
          },
          {
            type: "emit_inbound",
            label: "turn/start",
            frame: { id: 3, error: { code: -32603, message: "Start failed" } },
          },
        ],
      });
      const reported = yield* Deferred.make<void>();
      const harness = yield* makeCodexReplayHarness(
        transcript,
        (event) =>
          event.type === "provider_session.updated" &&
          event.providerSession.startupPhase !== undefined
            ? Deferred.succeed(reported, undefined)
            : Effect.void,
        undefined,
        undefined,
        (entry) => (entry.label === "turn/start" ? Deferred.await(reported) : Effect.void),
      );
      const started = yield* harness.runtime
        .startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("mcp-startup-failed-start-attempt"),
            text: "use the tools",
          }),
        )
        .pipe(Effect.result);
      assert.equal(started._tag, "Failure");
      // The next turn start republishes this record; it must not name the failed start's servers.
      assert.isUndefined(harness.runtime.providerSession.startupPhase);
      assert.isUndefined(harness.runtime.providerSession.startupPhaseThreadId);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  // Codex sends the whole item on its start and completion; either shows it once.
  it.effect.each([
    { frames: "start and completion", methods: ["item/started", "item/completed"] },
    { frames: "completion alone", methods: ["item/completed"] },
  ] as const)(
    "shows a stop hook continuation from its $frames after the answer it reopened",
    ({ methods }) =>
      Effect.gen(function* () {
        const nativeThreadId = "hook-prompt-thread";
        const nativeTurnId = "hook-prompt-turn";
        const hookPrompt = (method: "item/started" | "item/completed") => ({
          type: "emit_inbound" as const,
          label: `${method} hookPrompt`,
          frame: {
            method,
            params: {
              threadId: nativeThreadId,
              turnId: nativeTurnId,
              ...(method === "item/started"
                ? { startedAtMs: 1782622441000 }
                : { completedAtMs: 1782622441000 }),
              item: {
                type: "hookPrompt",
                id: "hook-prompt-1",
                fragments: [
                  { hookRunId: "stop-hook", text: "Tests are still failing." },
                  { hookRunId: "stop-hook", text: "Fix them before finishing." },
                ],
              },
            },
          },
        });
        const transcript = makeCodexReplayTranscript({
          scenario: "hook-prompt-continuation",
          entries: [
            ...codexReplayPreamble({ nativeThreadId, nativeTurnId, prompt: "work" }),
            {
              type: "emit_inbound",
              label: "item/completed final answer",
              frame: {
                method: "item/completed",
                params: {
                  threadId: nativeThreadId,
                  turnId: nativeTurnId,
                  completedAtMs: 1782622440500,
                  item: {
                    type: "agentMessage",
                    id: "msg_final",
                    text: "Done.",
                    phase: "final_answer",
                    delivery: null,
                    questions: null,
                  },
                },
              },
            },
            ...methods.map(hookPrompt),
            {
              type: "emit_inbound",
              label: "turn/completed",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: nativeThreadId,
                  turn: makeCodexReplayTurn({ id: nativeTurnId, status: "completed" }),
                },
              },
            },
          ],
        });
        const harness = yield* makeCodexReplayHarness(transcript);
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("hook-prompt-attempt"),
            text: "work",
          }),
        );
        yield* harness.firstTerminal;
        const answer = harness.events.findLast(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
        );
        const notices = harness.events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "system_notice"
            ? [event.turnItem]
            : [],
        );
        assert.deepEqual(
          [
            ...new Map(
              notices.map((notice) => [notice.id, [notice.title, notice.message]]),
            ).values(),
          ],
          [
            [
              "A stop hook continued the turn",
              "Tests are still failing.\nFix them before finishing.",
            ],
          ],
        );
        assert.isAbove(
          notices[0]?.ordinal ?? 0,
          answer?.type === "turn_item.updated" ? answer.turnItem.ordinal : Infinity,
        );
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  const BG_SCENARIO = "codex-bg-exec-wake";
  const BG_NATIVE_THREAD = "native-codex-bg-thread";
  const BG_NATIVE_TURN = "native-codex-bg-turn";
  const BG_COMMAND_ITEM = "call-codex-bg-command";
  const BG_COMMAND = "sleep 20 && echo CODEX_BG_WAKE_DONE";
  const BG_PROMPT = "Start the sleep in the background and reply STARTED.";

  const backgroundCommandItem = (status: "inProgress" | "completed"): Record<string, unknown> => ({
    type: "commandExecution",
    id: BG_COMMAND_ITEM,
    command: BG_COMMAND,
    cwd: "/workspace",
    processId: "4242",
    source: "unifiedExecStartup",
    status,
    commandActions: [{ type: "unknown", command: BG_COMMAND }],
    aggregatedOutput: status === "completed" ? "CODEX_BG_WAKE_DONE\n" : null,
    exitCode: status === "completed" ? 0 : null,
    durationMs: status === "completed" ? 25_000 : null,
  });

  const backgroundExecTranscript = makeCodexReplayTranscript({
    scenario: BG_SCENARIO,
    entries: [
      ...codexReplayPreamble({
        nativeThreadId: BG_NATIVE_THREAD,
        nativeTurnId: BG_NATIVE_TURN,
        prompt: BG_PROMPT,
      }),
      {
        type: "emit_inbound",
        label: "item/started/command",
        frame: {
          method: "item/started",
          params: {
            item: backgroundCommandItem("inProgress"),
            threadId: BG_NATIVE_THREAD,
            turnId: BG_NATIVE_TURN,
            startedAtMs: 1782622440500,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "item/completed/root-answer",
        frame: {
          method: "item/completed",
          params: {
            item: {
              type: "agentMessage",
              id: "root-answer-bg",
              text: "STARTED",
              phase: "final_answer",
              memoryCitation: null,
            },
            threadId: BG_NATIVE_THREAD,
            turnId: BG_NATIVE_TURN,
            completedAtMs: 1782622441000,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/completed",
        frame: {
          method: "turn/completed",
          params: {
            threadId: BG_NATIVE_THREAD,
            turn: makeCodexReplayTurn({ id: BG_NATIVE_TURN, status: "completed" }),
          },
        },
      },
      {
        type: "emit_inbound",
        label: "item/completed/command-late",
        afterMs: 30_000,
        frame: {
          method: "item/completed",
          params: {
            item: backgroundCommandItem("completed"),
            threadId: BG_NATIVE_THREAD,
            turnId: BG_NATIVE_TURN,
            completedAtMs: 1782622465500,
          },
        },
      },
    ],
  });

  // A completed turn asks Codex which retained commands still have a live terminal.

  it.effect.each([
    "thread/closed",
    "thread/closed (subagent)",
    "unload",
    "archive",
    "interrupt",
    "interrupt (subagent)",
  ] as const)("releases settled turns pinned by unknown-outcome commands on %s", (cleanup) =>
    Effect.gen(function* () {
      const subagent = cleanup.endsWith("(subagent)");
      const closedThread = cleanup.startsWith("thread/closed");
      const interrupt = cleanup.startsWith("interrupt");
      const commandThreadId = subagent ? "native-codex-bg-child-thread" : BG_NATIVE_THREAD;
      const commandTurnId = subagent ? "native-codex-bg-child-turn" : BG_NATIVE_TURN;
      const scenarioSuffix = subagent
        ? `${closedThread ? "thread-closed" : "interrupt"}-subagent`
        : cleanup;
      const probeItemId = "call-codex-bg-settled-probe";
      const fence = (
        id: number,
        name: string,
        notifications: ReadonlyArray<{
          readonly type: "emit_inbound";
          readonly label: string;
          readonly frame: Record<string, unknown>;
        }> = [],
      ) => [
        {
          type: "expect_outbound" as const,
          label: `fence-${name}`,
          frame: {
            id,
            method: "thread/name/set",
            params: { threadId: BG_NATIVE_THREAD, name },
          },
        },
        ...notifications,
        {
          type: "emit_inbound" as const,
          label: `fence-${name}`,
          frame: { id, result: {} },
        },
      ];
      const openingEntries = subagent
        ? [
            ...codexReplayPreamble({
              nativeThreadId: BG_NATIVE_THREAD,
              nativeTurnId: BG_NATIVE_TURN,
              prompt: BG_PROMPT,
            }),
            {
              type: "emit_inbound" as const,
              label: "item/completed/subAgentActivity-started",
              frame: {
                method: "item/completed",
                params: {
                  item: {
                    type: "subAgentActivity",
                    id: "call-codex-bg-subagent",
                    kind: "started",
                    agentThreadId: commandThreadId,
                    agentPath: "/root/bg_subagent",
                  },
                  threadId: BG_NATIVE_THREAD,
                  turnId: BG_NATIVE_TURN,
                  completedAtMs: 1782622440200,
                },
              },
            },
            {
              type: "emit_inbound" as const,
              label: "turn/started/child",
              frame: {
                method: "turn/started",
                params: {
                  threadId: commandThreadId,
                  turn: makeCodexReplayTurn({ id: commandTurnId, status: "inProgress" }),
                },
              },
            },
            {
              type: "emit_inbound" as const,
              label: "item/started/child-command",
              frame: {
                method: "item/started",
                params: {
                  item: backgroundCommandItem("inProgress"),
                  threadId: commandThreadId,
                  turnId: commandTurnId,
                  startedAtMs: 1782622440500,
                },
              },
            },
            {
              type: "emit_inbound" as const,
              label: "turn/completed/child",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: commandThreadId,
                  turn: makeCodexReplayTurn({ id: commandTurnId, status: "completed" }),
                },
              },
            },
            ...backgroundExecTranscript.entries.slice(-3, -1),
          ]
        : backgroundExecTranscript.entries.slice(0, -1);
      const cleanupEntries = closedThread
        ? fence(5, "close-fence", [
            {
              type: "emit_inbound",
              label: "thread/closed",
              frame: { method: "thread/closed", params: { threadId: BG_NATIVE_THREAD } },
            },
          ])
        : cleanup === "unload"
          ? [
              {
                type: "expect_outbound" as const,
                label: "unload",
                frame: {
                  id: 5,
                  method: "thread/unsubscribe",
                  params: { threadId: BG_NATIVE_THREAD },
                },
              },
              {
                type: "emit_inbound" as const,
                label: "unload",
                frame: { id: 5, result: { status: "notSubscribed" } },
              },
            ]
          : cleanup === "archive"
            ? [
                {
                  type: "expect_outbound" as const,
                  label: "archive",
                  frame: {
                    id: 5,
                    method: "thread/archive",
                    params: { threadId: BG_NATIVE_THREAD },
                  },
                },
                {
                  type: "emit_inbound" as const,
                  label: "archive",
                  frame: { id: 5, result: {} },
                },
              ]
            : [];
      const probeFenceId = interrupt ? 5 : 6;
      const cancelled = yield* Deferred.make<void>();
      const pendingWhileChecked: Array<boolean> = [];
      let pendingAfterRoot: Effect.Effect<boolean> = Effect.succeed(false);
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: `codex-bg-unknown-cleanup-${scenarioSuffix}`,
          entries: [
            ...openingEntries,
            {
              type: "expect_outbound",
              label: "list-background-terminals",
              frame: {
                id: 4,
                method: "thread/backgroundTerminals/list",
                params: { threadId: commandThreadId },
              },
            },
            {
              type: "emit_inbound",
              label: "list-background-terminals",
              frame: { id: 4, result: { data: [], nextCursor: null } },
            },
            ...cleanupEntries,
            ...fence(probeFenceId, "probe-fence", [
              {
                type: "emit_inbound",
                label: "item/completed/command-late",
                frame: {
                  method: "item/completed",
                  params: {
                    item: backgroundCommandItem("completed"),
                    threadId: commandThreadId,
                    turnId: commandTurnId,
                  },
                },
              },
              {
                type: "emit_inbound",
                label: "item/completed/probe",
                frame: {
                  method: "item/completed",
                  params: {
                    item: { ...backgroundCommandItem("completed"), id: probeItemId },
                    threadId: commandThreadId,
                    turnId: commandTurnId,
                  },
                },
              },
            ]),
          ],
        }),
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === BG_COMMAND_ITEM &&
          event.turnItem.status === "cancelled"
            ? Deferred.succeed(cancelled, undefined)
            : Effect.void,
        undefined,
        undefined,
        // After the root turn settles, the command still runs until its terminal is found gone.
        (entry) =>
          entry.label === "list-background-terminals" && entry.type === "emit_inbound"
            ? Effect.suspend(() => pendingAfterRoot).pipe(
                Effect.tap((pending) => Effect.sync(() => pendingWhileChecked.push(pending))),
              )
            : Effect.void,
      );
      pendingAfterRoot = harness.firstTerminal.pipe(
        Effect.andThen(harness.runtime.hasPendingBackgroundWorkForThread!(harness.providerThread)),
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make(`attempt-codex-bg-unknown-cleanup-${scenarioSuffix}`),
          text: BG_PROMPT,
        }),
      );
      yield* harness.firstTerminal;
      yield* Deferred.await(cancelled);
      assert.deepEqual(pendingWhileChecked, [true]);
      const terminal = harness.terminalEvents()[0]!;
      if (closedThread) {
        yield* harness.runtime.applyThreadTitle!({
          providerThread: harness.providerThread,
          title: "close-fence",
        });
      } else if (cleanup === "unload") {
        yield* harness.runtime.unloadThread!({ providerThread: harness.providerThread });
      } else if (cleanup === "archive") {
        yield* harness.runtime.unloadThread!({
          providerThread: harness.providerThread,
          archive: true,
        });
      } else {
        yield* harness.runtime.interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: terminal.providerTurnId,
          requestRuntimeRestart: true,
        });
      }
      yield* harness.runtime.applyThreadTitle!({
        providerThread: harness.providerThread,
        title: "probe-fence",
      });
      assert.deepEqual(
        harness.events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === BG_COMMAND_ITEM
            ? [event.turnItem.status]
            : [],
        ),
        ["running", "cancelled"],
      );
      assert.isEmpty(
        harness.events.filter(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === probeItemId,
        ),
      );
      assert.lengthOf(harness.continuationRequests, 0);
      assert.isFalse(yield* harness.hasPendingBackgroundWork);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each(["after_stop", "immediate"] as const)(
    "records a command's late result after its run stopped listening (%s)",
    (arrival) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({
          prefix: `oni-bg-late-result-${arrival}-workspace-`,
        });
        const transcript = makeCodexReplayTranscript({
          scenario: `codex-bg-late-result-${arrival}`,
          entries: [
            ...backgroundExecTranscript.entries.slice(0, -1),
            {
              type: "expect_outbound",
              label: "list-background-terminals",
              frame: {
                id: 4,
                method: "thread/backgroundTerminals/list",
                params: { threadId: BG_NATIVE_THREAD },
              },
            },
            {
              type: "emit_inbound",
              label: "list-background-terminals",
              frame: { id: 4, result: { data: [], nextCursor: null } },
            },
            {
              type: "emit_inbound",
              label: "item/completed/command-late",
              frame: {
                method: "item/completed",
                params: {
                  item: backgroundCommandItem("completed"),
                  threadId: BG_NATIVE_THREAD,
                  turnId: BG_NATIVE_TURN,
                },
              },
            },
          ],
        });
        const localTranscript = withConfigReads(
          yield* decodeReplayTranscriptJson(
            (yield* encodeReplayTranscriptJson(transcript)).replaceAll(
              yield* encodeStringJson("/workspace"),
              yield* encodeStringJson(cwd),
            ),
          ),
          "Background late result",
        );
        const released = yield* Deferred.make<void>();
        const replayDriver = yield* CodexReplay.makeReplayDriver(localTranscript, {
          beforeEmitInbound: (entry) =>
            arrival === "after_stop" && entry.label === "item/completed/command-late"
              ? Deferred.await(released)
              : Effect.void,
        });
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        for (const args of [
          ["init", "--quiet"],
          [
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "--allow-empty",
            "--quiet",
            "-m",
            "Initial commit",
          ],
        ]) {
          assert.equal(Number(yield* spawner.exitCode(ChildProcess.make("git", args, { cwd }))), 0);
        }
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const threadId = ThreadId.make(`thread:background-late-result-${arrival}`);
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`create-background-late-result-${arrival}`),
            threadId,
            projectId: ProjectId.make(`project:background-late-result-${arrival}`),
            title: "Background late result",
            modelSelection: CODEX_TEST_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const commandStatus = (status: string) =>
            orchestrator.streamDomainEvents.pipe(
              Stream.filter(
                (event) =>
                  event.type === "turn-item.updated" &&
                  event.payload.type === "command_execution" &&
                  event.payload.status === status,
              ),
              Stream.runHead,
              Effect.forkChild({ startImmediately: true }),
            );
          const runCompleted = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) => event.type === "run.updated" && event.payload.status === "completed",
            ),
            Stream.runHead,
            Effect.forkChild({ startImmediately: true }),
          );
          const cancelled = arrival === "after_stop" ? yield* commandStatus("cancelled") : null;
          const immediateCompleted =
            arrival === "immediate" ? yield* commandStatus("completed") : null;
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`start-background-late-result-${arrival}`),
            threadId,
            messageId: MessageId.make(`message:background-late-result-${arrival}`),
            text: BG_PROMPT,
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            dispatchMode: { type: "start_immediately" },
          });
          yield* worker.drain();
          if (cancelled !== null) {
            yield* Fiber.join(cancelled);
            yield* Fiber.join(runCompleted);
            yield* worker.drain();
            assert.equal(
              (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status,
              "completed",
            );
            assert.deepEqual(
              (yield* orchestrator.getThreadShell(threadId))?.pendingBackgroundTasks,
              [],
            );
            const completed = yield* commandStatus("completed");
            yield* Deferred.succeed(released, undefined);
            yield* Fiber.join(completed);
          } else if (immediateCompleted !== null) {
            yield* Fiber.join(immediateCompleted);
            yield* Fiber.join(runCompleted);
          }
          yield* worker.drain();
          assert.isNull((yield* Ref.get(replayDriver.state)).failure);
          const projection = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(projection.runs.at(-1)?.status, "completed");
          assert.deepEqual(
            (yield* orchestrator.getThreadShell(threadId))?.pendingBackgroundTasks,
            [],
          );
          assert.deepEqual(
            projection.turnItems.flatMap((item) =>
              item.type === "command_execution" ? [[item.status, item.exitCode, item.output]] : [],
            ),
            [["completed", 0, "CODEX_BG_WAKE_DONE\n"]],
          );
          assert.deepEqual(
            projection.nodes.flatMap((node) => (node.kind === "tool_call" ? [node.status] : [])),
            ["completed"],
          );
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              { name: `codex-background-late-result-${arrival}`, runtimePolicyOverride: { cwd } },
              CodexAdapterTestkit.layer({ transcript: localTranscript, driver: replayDriver }),
              {
                runEffectWorker: false,
                continuationRequests: Layer.succeed(
                  ProviderContinuationRequests.ProviderContinuationRequests,
                  { offer: () => Effect.void, take: Effect.never },
                ),
              },
            ),
          ),
        );
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  const RESUME_SCENARIO = "codex-resume-subagent";
  const RESUME_NATIVE_THREAD = "native-codex-resume-thread";
  const RESUME_NATIVE_TURN = "native-codex-resume-root-turn";
  const RESUME_CHILD_THREAD = "native-codex-resume-child-thread";
  const RESUME_CHILD_TURN_1 = "native-codex-resume-child-turn-1";
  const RESUME_CHILD_TURN_2 = "native-codex-resume-child-turn-2";
  const RESUME_PROMPT = "Spawn a sub-agent, nudge it, and reply NUDGED.";

  const childAgentMessage = (input: {
    readonly id: string;
    readonly text: string;
    readonly turnId: string;
    readonly completedAtMs: number;
    readonly afterMs?: number;
    readonly omitPhase?: boolean;
  }): CodexReplay.CodexAppServerReplayEntry => ({
    type: "emit_inbound",
    label: `item/completed/${input.id}`,
    ...(input.afterMs === undefined ? {} : { afterMs: input.afterMs }),
    frame: {
      method: "item/completed",
      params: {
        item: {
          type: "agentMessage",
          id: input.id,
          text: input.text,
          ...(input.omitPhase ? {} : { phase: "final_answer" as const }),
          memoryCitation: null,
        },
        threadId: RESUME_CHILD_THREAD,
        turnId: input.turnId,
        completedAtMs: input.completedAtMs,
      },
    },
  });

  const childTurnStarted = (
    turnId: string,
    afterMs?: number,
  ): CodexReplay.CodexAppServerReplayEntry => ({
    type: "emit_inbound",
    label: `turn/started/${turnId}`,
    ...(afterMs === undefined ? {} : { afterMs }),
    frame: {
      method: "turn/started",
      params: {
        threadId: RESUME_CHILD_THREAD,
        turn: {
          ...makeCodexReplayTurn({ id: turnId, status: "inProgress" }),
          startedAt: turnId === RESUME_CHILD_TURN_2 ? 1782622470 : 1782622440,
        },
      },
    },
  });

  const childTurnCompleted = (
    turnId: string,
    afterMs?: number,
  ): CodexReplay.CodexAppServerReplayEntry => ({
    type: "emit_inbound",
    label: `turn/completed/${turnId}`,
    ...(afterMs === undefined ? {} : { afterMs }),
    frame: {
      method: "turn/completed",
      params: {
        threadId: RESUME_CHILD_THREAD,
        turn: makeCodexReplayTurn({ id: turnId, status: "completed" }),
      },
    },
  });

  const resumeSubagentTranscript = makeCodexReplayTranscript({
    scenario: RESUME_SCENARIO,
    entries: [
      ...codexReplayPreamble({
        nativeThreadId: RESUME_NATIVE_THREAD,
        nativeTurnId: RESUME_NATIVE_TURN,
        prompt: RESUME_PROMPT,
      }),
      {
        type: "emit_inbound",
        label: "item/completed/subAgentActivity-started",
        frame: {
          method: "item/completed",
          params: {
            item: {
              type: "subAgentActivity",
              id: "call-codex-resume-spawn",
              kind: "started",
              agentThreadId: RESUME_CHILD_THREAD,
              agentPath: "/root/resume_agent",
            },
            threadId: RESUME_NATIVE_THREAD,
            turnId: RESUME_NATIVE_TURN,
            completedAtMs: 1782622441000,
          },
        },
      },
      childTurnStarted(RESUME_CHILD_TURN_1),
      childAgentMessage({
        id: "child-first-answer",
        text: "CODEX_FIRST_DONE",
        turnId: RESUME_CHILD_TURN_1,
        completedAtMs: 1782622442000,
      }),
      childAgentMessage({
        id: "child-first-answer-empty",
        text: "",
        turnId: RESUME_CHILD_TURN_1,
        completedAtMs: 1782622442001,
        omitPhase: true,
      }),
      childAgentMessage({
        id: "child-first-answer-duplicate",
        text: "CODEX_FIRST_DONE",
        turnId: RESUME_CHILD_TURN_1,
        completedAtMs: 1782622442002,
      }),
      childTurnCompleted(RESUME_CHILD_TURN_1, 100),
      {
        type: "emit_inbound",
        label: "item/completed/root-answer",
        frame: {
          method: "item/completed",
          params: {
            item: {
              type: "agentMessage",
              id: "root-answer-resume",
              text: "NUDGED",
              phase: "final_answer",
              memoryCitation: null,
            },
            threadId: RESUME_NATIVE_THREAD,
            turnId: RESUME_NATIVE_TURN,
            completedAtMs: 1782622443000,
          },
        },
      },
      {
        type: "emit_inbound",
        label: "turn/completed/root",
        frame: {
          method: "turn/completed",
          params: {
            threadId: RESUME_NATIVE_THREAD,
            turn: makeCodexReplayTurn({ id: RESUME_NATIVE_TURN, status: "completed" }),
          },
        },
      },
      childTurnStarted(RESUME_CHILD_TURN_2, 30_000),
      childAgentMessage({
        id: "child-resume-answer",
        text: "CODEX_RESUME_DONE",
        turnId: RESUME_CHILD_TURN_2,
        completedAtMs: 1782622480000,
        afterMs: 30_000,
      }),
      childTurnCompleted(RESUME_CHILD_TURN_2),
    ],
  });

  const lateChildPrefix = () => {
    const entries = resumeSubagentTranscript.entries;
    const labelIndex = (label: string) =>
      entries.findIndex((entry) => entry.type === "emit_inbound" && entry.label === label);
    const rootCompleted = labelIndex("turn/completed/root");
    return {
      spawned: entries.slice(0, labelIndex(`turn/started/${RESUME_CHILD_TURN_1}`) + 1),
      rootFinished: entries.slice(rootCompleted - 1, rootCompleted + 1),
    };
  };

  // Reuse the preamble's turn/start exchange under the session's next request id.
  const rootTurnStart = (nativeTurnId: string, prompt: string) =>
    codexReplayPreamble({ nativeThreadId: RESUME_NATIVE_THREAD, nativeTurnId, prompt })
      .slice(-3)
      .map((entry) =>
        entry.type !== "runtime_exit" &&
        typeof entry.frame === "object" &&
        entry.frame !== null &&
        "id" in entry.frame
          ? { ...entry, frame: { ...entry.frame, id: 4 } }
          : entry,
      );

  const rootTurnEnded = (
    status: "completed" | "failed",
  ): CodexReplay.CodexAppServerReplayEntry => ({
    type: "emit_inbound",
    label: "turn/completed/root",
    frame: {
      method: "turn/completed",
      params: {
        threadId: RESUME_NATIVE_THREAD,
        turn: makeCodexReplayTurn({ id: RESUME_NATIVE_TURN, status }),
      },
    },
  });

  // The child's nodes as of its latest subagent.updated, which can end the parent run's ingestion.
  const childNodeStatuses = (
    events: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
    matches: (subagent: OrchestrationV2Subagent) => boolean = () => true,
  ) => {
    const latest = events.findLastIndex(
      (event) => event.type === "subagent.updated" && matches(event.subagent),
    );
    const update = events[latest];
    const subagent = update?.type === "subagent.updated" ? update.subagent : undefined;
    return Object.fromEntries(
      events
        .slice(0, latest)
        .flatMap((event): ReadonlyArray<readonly [string, string]> =>
          event.type !== "node.updated"
            ? []
            : event.node.id === subagent?.id
              ? [["card", event.node.status] as const]
              : event.node.kind === "root_turn" && event.node.threadId === subagent?.childThreadId
                ? [["child", event.node.status] as const]
                : [],
        ),
    );
  };

  it.effect.each([
    { parent: "completed", pending: true, status: "running" },
    { parent: "failed", pending: false, status: "interrupted" },
  ] as const)(
    "counts a spawned native child as pending before its first turn only while its parent turn $parent",
    ({ parent, pending, status }) =>
      Effect.gen(function* () {
        const prefix = lateChildPrefix();
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: RESUME_SCENARIO,
            entries: [...prefix.spawned.slice(0, -1), rootTurnEnded(parent)],
          }),
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`attempt-codex-unstarted-child-${parent}`),
            text: RESUME_PROMPT,
          }),
        );
        yield* harness.awaitTerminal(1);
        assert.equal(harness.subagentUpdates().at(-1)?.subagent.status, status);
        assert.deepEqual(childNodeStatuses(harness.events), { card: status, child: status });
        assert.deepEqual(
          yield* Effect.all([
            harness.hasPendingBackgroundWork,
            harness.runtime.hasPendingBackgroundWorkForThread!(harness.providerThread),
          ]),
          [pending, pending],
        );
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    { stop: "interrupt", start: "before" },
    { stop: "interrupt", start: "late" },
    { stop: "unload", start: "late" },
    { stop: "unload", start: "during" },
  ] as const)(
    "stops a native child after its parent's turn settled ($stop, child turn starts $start)",
    ({ stop, start }) =>
      Effect.gen(function* () {
        const interrupted = yield* Deferred.make<void>();
        const prefix = lateChildPrefix();
        const interruptId = stop === "unload" ? 5 : 4;
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: RESUME_SCENARIO,
            entries: [
              ...(start === "before" ? prefix.spawned : prefix.spawned.slice(0, -1)),
              ...prefix.rootFinished,
              ...(stop === "unload"
                ? [
                    {
                      type: "expect_outbound" as const,
                      frame: {
                        id: 4,
                        method: "thread/unsubscribe",
                        params: { threadId: RESUME_NATIVE_THREAD },
                      },
                    },
                    // Codex starts the child's first turn while the unload is in flight.
                    ...(start === "during" ? [childTurnStarted(RESUME_CHILD_TURN_1)] : []),
                    {
                      type: "emit_inbound" as const,
                      frame: { id: 4, result: { status: "unsubscribed" } },
                    },
                  ]
                : []),
              ...(start === "late" ? [childTurnStarted(RESUME_CHILD_TURN_1, 30_000)] : []),
              {
                type: "expect_outbound",
                frame: {
                  id: interruptId,
                  method: "turn/interrupt",
                  params: { threadId: RESUME_CHILD_THREAD, turnId: RESUME_CHILD_TURN_1 },
                },
              },
              { type: "emit_inbound", frame: { id: interruptId, result: {} } },
              {
                type: "emit_inbound",
                frame: {
                  method: "turn/completed",
                  params: {
                    threadId: RESUME_CHILD_THREAD,
                    turn: makeCodexReplayTurn({ id: RESUME_CHILD_TURN_1, status: "interrupted" }),
                  },
                },
              },
            ],
          }),
          undefined,
          (method) =>
            method === "turn/interrupt" ? Deferred.succeed(interrupted, undefined) : Effect.void,
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`attempt-codex-stop-late-child-${stop}-${start}`),
            text: RESUME_PROMPT,
          }),
        );
        yield* harness.awaitTerminal(1);
        if (stop === "unload") {
          yield* harness.runtime.unloadThread!({ providerThread: harness.providerThread });
        } else {
          yield* harness.runtime.interruptTurn({
            providerThread: harness.providerThread,
            providerTurnId: harness.terminalEvents()[0]!.providerTurnId,
            requestRuntimeRestart: true,
          });
        }
        assert.isFalse(
          yield* harness.runtime.hasPendingBackgroundWorkForThread!(harness.providerThread),
        );
        yield* harness.until(
          () => harness.subagentUpdates().at(-1)?.subagent.status === "interrupted",
        );
        assert.deepEqual(childNodeStatuses(harness.events), {
          card: "interrupted",
          child: "interrupted",
        });
        // A first turn that starts after the stop is interrupted as it starts.
        if (start === "late") yield* TestClock.adjust("30 seconds");
        yield* Deferred.await(interrupted);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("interrupts the late first turn of a child stopped with its parent's failed turn", () =>
    Effect.gen(function* () {
      const interrupted = yield* Deferred.make<void>();
      const secondPrompt = "Try again.";
      const secondTurn = "native-codex-resume-root-turn-2";
      const secondTurnStart = rootTurnStart(secondTurn, secondPrompt);
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: RESUME_SCENARIO,
          entries: [
            ...lateChildPrefix().spawned.slice(0, -1),
            rootTurnEnded("failed"),
            ...secondTurnStart,
            // The child spawned by the failed turn starts while the next turn runs.
            childTurnStarted(RESUME_CHILD_TURN_1),
            childTurnCompleted(RESUME_CHILD_TURN_1),
            {
              type: "emit_inbound",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: RESUME_NATIVE_THREAD,
                  turn: makeCodexReplayTurn({ id: secondTurn, status: "completed" }),
                },
              },
            },
            {
              type: "expect_outbound",
              frame: {
                id: 5,
                method: "turn/interrupt",
                params: { threadId: RESUME_CHILD_THREAD, turnId: RESUME_CHILD_TURN_1 },
              },
            },
            { type: "emit_inbound", frame: { id: 5, result: {} } },
          ],
        }),
        undefined,
        (method) =>
          method === "turn/interrupt" ? Deferred.succeed(interrupted, undefined) : Effect.void,
      );
      const turnInput = (index: number, text: string) =>
        Effect.gen(function* () {
          return {
            ...makeCodexTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now: yield* DateTime.now,
              attemptId: RunAttemptId.make(`attempt-codex-stopped-child-${index}`),
              text,
            }),
            runOrdinal: index,
            providerTurnOrdinal: index,
          };
        });
      yield* harness.runtime.startTurn(yield* turnInput(1, RESUME_PROMPT));
      yield* harness.awaitTerminal(1);
      assert.equal(harness.subagentUpdates().at(-1)?.subagent.status, "interrupted");
      yield* harness.runtime.startTurn(yield* turnInput(2, secondPrompt));
      yield* harness.awaitTerminal(2);
      assert.isFalse(
        harness.events.some(
          (event) => event.type === "provider_turn.updated" && event.threadId !== harness.threadId,
        ),
        "the stopped child's turn must not run under the next parent turn",
      );
      yield* Deferred.await(interrupted);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  const spawnActivity = (input: {
    readonly id: string;
    readonly agentThreadId: string;
    readonly agentPath: string;
    readonly threadId: string;
    readonly turnId: string;
  }): CodexReplay.CodexAppServerReplayEntry => ({
    type: "emit_inbound",
    frame: {
      method: "item/completed",
      params: {
        item: {
          type: "subAgentActivity",
          id: input.id,
          kind: "started",
          agentThreadId: input.agentThreadId,
          agentPath: input.agentPath,
        },
        threadId: input.threadId,
        turnId: input.turnId,
        completedAtMs: 1782622445000,
      },
    },
  });

  const wakeChild = (
    turnId: string,
    receiverThreadId: string,
  ): CodexReplay.CodexAppServerReplayEntry => ({
    type: "emit_inbound",
    frame: {
      method: "item/started",
      params: {
        item: {
          type: "collabAgentToolCall",
          id: `call-codex-send-input-${turnId}`,
          tool: "sendInput",
          status: "inProgress",
          senderThreadId: RESUME_NATIVE_THREAD,
          receiverThreadIds: [receiverThreadId],
          agentsStates: {},
        },
        threadId: RESUME_NATIVE_THREAD,
        turnId,
        startedAtMs: 1782622450000,
      },
    },
  });

  const childTurnInterrupt = (
    id: number,
    threadId: string,
    turnId: string,
  ): ReadonlyArray<CodexReplay.CodexAppServerReplayEntry> => [
    {
      type: "expect_outbound",
      frame: { id, method: "turn/interrupt", params: { threadId, turnId } },
    },
    { type: "emit_inbound", frame: { id, result: {} } },
  ];

  const rootMarker = (text: string, threadId: string, turnId: string) =>
    ({
      type: "emit_inbound",
      frame: {
        method: "item/completed",
        params: {
          item: {
            type: "agentMessage",
            id: `marker-${text}`,
            text,
            phase: "commentary",
            memoryCitation: null,
          },
          threadId,
          turnId,
          completedAtMs: 1782622446000,
        },
      },
    }) satisfies CodexReplay.CodexAppServerReplayEntry;

  it.effect("settles a grandchild whose first turn is interrupted under a failed root", () =>
    Effect.gen(function* () {
      const GRANDCHILD_THREAD = "native-codex-resume-grandchild-thread";
      const GRANDCHILD_TURN = "native-codex-resume-grandchild-turn";
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: RESUME_SCENARIO,
          entries: [
            ...lateChildPrefix().spawned,
            rootTurnEnded("failed"),
            // The child keeps running and spawns a grandchild after its root failed.
            spawnActivity({
              id: "call-codex-grandchild-spawn",
              agentThreadId: GRANDCHILD_THREAD,
              agentPath: "/root/resume_agent/grandchild",
              threadId: RESUME_CHILD_THREAD,
              turnId: RESUME_CHILD_TURN_1,
            }),
            {
              type: "emit_inbound",
              frame: {
                method: "turn/started",
                params: {
                  threadId: GRANDCHILD_THREAD,
                  turn: makeCodexReplayTurn({ id: GRANDCHILD_TURN, status: "inProgress" }),
                },
              },
            },
            {
              type: "expect_outbound",
              frame: {
                id: 4,
                method: "turn/interrupt",
                params: { threadId: GRANDCHILD_THREAD, turnId: GRANDCHILD_TURN },
              },
            },
            { type: "emit_inbound", frame: { id: 4, result: {} } },
            rootMarker("GRANDCHILD_MARKER", RESUME_CHILD_THREAD, RESUME_CHILD_TURN_1),
          ],
        }),
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-codex-grandchild-failed-root"),
          text: RESUME_PROMPT,
        }),
      );
      yield* harness.until(() =>
        harness.events.some(
          (event) => event.type === "message.updated" && event.message.text === "GRANDCHILD_MARKER",
        ),
      );
      const isGrandchild = (subagent: OrchestrationV2Subagent) =>
        subagent.title === "/root/resume_agent/grandchild";
      assert.equal(
        harness.subagentUpdates().findLast((update) => isGrandchild(update.subagent))?.subagent
          .status,
        "interrupted",
      );
      assert.deepEqual(childNodeStatuses(harness.events, isGrandchild), {
        card: "interrupted",
        child: "interrupted",
      });
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("runs a stopped child's turn once a live parent turn sends it input", () =>
    Effect.gen(function* () {
      const secondPrompt = "Ask the sub-agent again.";
      const secondTurn = "native-codex-resume-root-turn-2";
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: RESUME_SCENARIO,
          entries: [
            ...lateChildPrefix().spawned.slice(0, -1),
            rootTurnEnded("failed"),
            ...rootTurnStart(secondTurn, secondPrompt),
            wakeChild(secondTurn, RESUME_CHILD_THREAD),
            childTurnStarted(RESUME_CHILD_TURN_1),
            childTurnCompleted(RESUME_CHILD_TURN_1),
            {
              type: "emit_inbound",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: RESUME_NATIVE_THREAD,
                  turn: makeCodexReplayTurn({ id: secondTurn, status: "completed" }),
                },
              },
            },
          ],
        }),
      );
      const turnInput = (index: number, text: string) =>
        Effect.gen(function* () {
          return {
            ...makeCodexTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now: yield* DateTime.now,
              attemptId: RunAttemptId.make(`attempt-codex-woken-child-${index}`),
              text,
            }),
            runOrdinal: index,
            providerTurnOrdinal: index,
          };
        });
      yield* harness.runtime.startTurn(yield* turnInput(1, RESUME_PROMPT));
      yield* harness.awaitTerminal(1);
      assert.equal(harness.subagentUpdates().at(-1)?.subagent.status, "interrupted");
      yield* harness.runtime.startTurn(yield* turnInput(2, secondPrompt));
      yield* harness.awaitTerminal(2);
      assert.isTrue(
        harness.events.some(
          (event) => event.type === "provider_turn.updated" && event.threadId !== harness.threadId,
        ),
        "the child's turn runs once the parent's live turn wakes it",
      );
      assert.equal(harness.subagentUpdates().at(-1)?.subagent.status, "completed");
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  const childTurnRan = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>) =>
    events.some(
      (event) =>
        event.type === "provider_turn.updated" &&
        event.providerTurn.nativeTurnRef?.nativeId === RESUME_CHILD_TURN_1,
    );

  const twoTurnInput = (
    harness: {
      readonly threadId: ThreadId;
      readonly providerThread: OrchestrationV2ProviderThread;
    },
    index: number,
    text: string,
  ) =>
    Effect.gen(function* () {
      return {
        ...makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make(`attempt-codex-wake-${index}`),
          text,
        }),
        runOrdinal: index,
        providerTurnOrdinal: index,
      };
    });

  it.effect("interrupts a woken child whose waking turn failed before the child started", () =>
    Effect.gen(function* () {
      const interrupted = yield* Deferred.make<void>();
      const secondPrompt = "Ask the sub-agent again.";
      const secondTurn = "native-codex-resume-root-turn-2";
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: RESUME_SCENARIO,
          entries: [
            ...lateChildPrefix().spawned.slice(0, -1),
            {
              type: "emit_inbound",
              frame: {
                method: "item/completed",
                params: {
                  threadId: RESUME_NATIVE_THREAD,
                  turnId: RESUME_NATIVE_TURN,
                  item: {
                    type: "subAgentActivity",
                    id: "activity-done",
                    kind: "completed",
                    agentThreadId: RESUME_CHILD_THREAD,
                    agentPath: "/root/resume_agent",
                  },
                },
              },
            },
            rootTurnEnded("completed"),
            ...rootTurnStart(secondTurn, secondPrompt),
            wakeChild(secondTurn, RESUME_CHILD_THREAD),
            {
              type: "emit_inbound",
              frame: {
                method: "turn/completed",
                params: {
                  threadId: RESUME_NATIVE_THREAD,
                  turn: makeCodexReplayTurn({ id: secondTurn, status: "failed" }),
                },
              },
            },
            // The woken child starts only after the turn that woke it failed.
            childTurnStarted(RESUME_CHILD_TURN_1),
            ...childTurnInterrupt(5, RESUME_CHILD_THREAD, RESUME_CHILD_TURN_1),
          ],
        }),
        undefined,
        (method) =>
          method === "turn/interrupt" ? Deferred.succeed(interrupted, undefined) : Effect.void,
      );
      yield* harness.runtime.startTurn(yield* twoTurnInput(harness, 1, RESUME_PROMPT));
      yield* harness.awaitTerminal(1);
      assert.equal(harness.subagentUpdates().at(-1)?.subagent.status, "completed");
      yield* harness.runtime.startTurn(yield* twoTurnInput(harness, 2, secondPrompt));
      yield* Effect.race(
        Deferred.await(interrupted),
        harness.until(() => childTurnRan(harness.events)),
      );
      assert.isFalse(childTurnRan(harness.events));
      assert.equal(harness.subagentUpdates().at(-1)?.subagent.status, "completed");
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "keeps a child stopped when the stopping turn sends it input before Codex confirms",
    () =>
      Effect.gen(function* () {
        const childInterrupted = yield* Deferred.make<void>();
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: RESUME_SCENARIO,
            entries: [
              ...lateChildPrefix().spawned.slice(0, -1),
              {
                type: "expect_outbound",
                frame: {
                  id: 4,
                  method: "turn/interrupt",
                  params: { threadId: RESUME_NATIVE_THREAD, turnId: RESUME_NATIVE_TURN },
                },
              },
              { type: "emit_inbound", frame: { id: 4, result: {} } },
              // The root has not stopped yet and nudges the child the Stop just settled.
              wakeChild(RESUME_NATIVE_TURN, RESUME_CHILD_THREAD),
              childTurnStarted(RESUME_CHILD_TURN_1),
              ...childTurnInterrupt(5, RESUME_CHILD_THREAD, RESUME_CHILD_TURN_1),
            ],
          }),
          undefined,
          (method, params) =>
            method === "turn/interrupt" &&
            typeof params === "object" &&
            params !== null &&
            "threadId" in params &&
            params.threadId === RESUME_CHILD_THREAD
              ? Deferred.succeed(childInterrupted, undefined)
              : Effect.void,
        );
        yield* harness.runtime.startTurn(
          makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-codex-stop-then-nudge"),
            text: RESUME_PROMPT,
          }),
        );
        yield* harness.until(() => harness.subagentUpdates().length > 0);
        const rootTurn = harness.events.find(
          (event) => event.type === "provider_turn.updated" && event.threadId === harness.threadId,
        );
        assert.equal(rootTurn?.type, "provider_turn.updated");
        if (rootTurn?.type !== "provider_turn.updated") return;
        const stopping = yield* harness.runtime
          .interruptTurn({
            providerThread: harness.providerThread,
            providerTurnId: rootTurn.providerTurn.id,
            requestRuntimeRestart: true,
          })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Effect.race(
          Deferred.await(childInterrupted),
          harness.until(() => childTurnRan(harness.events)),
        );
        assert.isFalse(childTurnRan(harness.events));
        assert.equal(harness.subagentUpdates().at(-1)?.subagent.status, "interrupted");
        yield* Fiber.interrupt(stopping);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("runs a grandchild a live root turn wakes after its own parent's root failed", () =>
    Effect.gen(function* () {
      const GRANDCHILD_THREAD = "native-codex-resume-grandchild-thread";
      const GRANDCHILD_TURN = "native-codex-resume-grandchild-turn";
      const secondPrompt = "Ask the grandchild again.";
      const secondTurn = "native-codex-resume-root-turn-2";
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: RESUME_SCENARIO,
          entries: [
            ...lateChildPrefix().spawned,
            spawnActivity({
              id: "call-codex-grandchild-spawn",
              agentThreadId: GRANDCHILD_THREAD,
              agentPath: "/root/resume_agent/grandchild",
              threadId: RESUME_CHILD_THREAD,
              turnId: RESUME_CHILD_TURN_1,
            }),
            rootTurnEnded("failed"),
            ...rootTurnStart(secondTurn, secondPrompt),
            wakeChild(secondTurn, GRANDCHILD_THREAD),
            {
              type: "emit_inbound",
              frame: {
                method: "turn/started",
                params: {
                  threadId: GRANDCHILD_THREAD,
                  turn: makeCodexReplayTurn({ id: GRANDCHILD_TURN, status: "inProgress" }),
                },
              },
            },
            rootMarker("GRANDCHILD_WOKEN", RESUME_NATIVE_THREAD, secondTurn),
          ],
        }),
      );
      yield* harness.runtime.startTurn(yield* twoTurnInput(harness, 1, RESUME_PROMPT));
      yield* harness.awaitTerminal(1);
      const isGrandchild = (subagent: OrchestrationV2Subagent) =>
        subagent.title === "/root/resume_agent/grandchild";
      assert.equal(
        harness.subagentUpdates().findLast((update) => isGrandchild(update.subagent))?.subagent
          .status,
        "interrupted",
      );
      yield* harness.runtime.startTurn(yield* twoTurnInput(harness, 2, secondPrompt));
      yield* harness.until(() =>
        harness.events.some(
          (event) => event.type === "message.updated" && event.message.text === "GRANDCHILD_WOKEN",
        ),
      );
      assert.isTrue(
        harness.events.some(
          (event) =>
            event.type === "provider_turn.updated" &&
            event.providerTurn.nativeTurnRef?.nativeId === GRANDCHILD_TURN,
        ),
        "the grandchild's turn runs under the turn that woke it",
      );
      assert.equal(
        harness.subagentUpdates().findLast((update) => isGrandchild(update.subagent))?.subagent
          .status,
        "running",
      );
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("keeps a running root's child activity when its Stop is not yet confirmed", () =>
    Effect.gen(function* () {
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: RESUME_SCENARIO,
          entries: [
            ...lateChildPrefix().spawned.slice(0, -1),
            {
              type: "expect_outbound",
              frame: {
                id: 4,
                method: "turn/interrupt",
                params: { threadId: RESUME_NATIVE_THREAD, turnId: RESUME_NATIVE_TURN },
              },
            },
            // Codex acknowledges the Stop but the root keeps working.
            { type: "emit_inbound", frame: { id: 4, result: {} } },
            spawnActivity({
              id: "call-codex-second-spawn",
              agentThreadId: "native-codex-second-child-thread",
              agentPath: "/root/second_agent",
              threadId: RESUME_NATIVE_THREAD,
              turnId: RESUME_NATIVE_TURN,
            }),
            rootMarker("ROOT_STILL_RUNNING", RESUME_NATIVE_THREAD, RESUME_NATIVE_TURN),
          ],
        }),
      );
      yield* harness.runtime.startTurn(
        makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-codex-unconfirmed-root-stop"),
          text: RESUME_PROMPT,
        }),
      );
      yield* harness.until(() => harness.subagentUpdates().length > 0);
      const rootTurn = harness.events.find(
        (event) => event.type === "provider_turn.updated" && event.threadId === harness.threadId,
      );
      assert.equal(rootTurn?.type, "provider_turn.updated");
      if (rootTurn?.type !== "provider_turn.updated") return;
      const stopping = yield* harness.runtime
        .interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: rootTurn.providerTurn.id,
          requestRuntimeRestart: true,
        })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* harness.until(() =>
        harness.events.some(
          (event) =>
            event.type === "message.updated" && event.message.text === "ROOT_STILL_RUNNING",
        ),
      );
      assert.isTrue(
        harness.subagentUpdates().some((update) => update.subagent.title === "/root/second_agent"),
        "a child the still-running root spawns after Stop is tracked",
      );
      yield* Fiber.interrupt(stopping);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    { ends: "the wait returns", turnEnds: false, otherThreadTurn: false },
    { ends: "the turn ends inside the wait", turnEnds: true, otherThreadTurn: false },
    // One app-server serves several threads; another thread's turn end frees nothing here.
    {
      ends: "the wait returns after another thread's turn",
      turnEnds: false,
      otherThreadTurn: true,
    },
  ])(
    "marks a Codex child awaited only while a wait call names it, until $ends",
    ({ turnEnds, otherThreadTurn }) =>
      Effect.gen(function* () {
        const OTHER_NATIVE_THREAD = "native-codex-other-thread";
        const OTHER_NATIVE_TURN = "native-codex-other-turn";
        const otherPreamble = codexReplayPreamble({
          nativeThreadId: OTHER_NATIVE_THREAD,
          nativeTurnId: OTHER_NATIVE_TURN,
          prompt: "Other work",
        });
        const otherThreadEntries: Array<CodexReplay.CodexAppServerReplayEntry> = [
          ...otherPreamble.slice(3, 5).map((entry) => withReplayRequestId(entry, 4)),
          ...otherPreamble.slice(5, 7).map((entry) => withReplayRequestId(entry, 5)),
          otherPreamble[7]!,
          {
            type: "emit_inbound",
            label: "other-turn-completed",
            frame: {
              method: "turn/completed",
              params: {
                threadId: OTHER_NATIVE_THREAD,
                turn: makeCodexReplayTurn({ id: OTHER_NATIVE_TURN, status: "completed" }),
              },
            },
          },
        ];
        const waitReleased = yield* Deferred.make<void>();
        const collab = (tool: "spawnAgent" | "wait", status: "inProgress" | "completed") => ({
          type: "collabAgentToolCall",
          id: `call-codex-${tool}`,
          tool,
          status,
          senderThreadId: RESUME_NATIVE_THREAD,
          receiverThreadIds: [RESUME_CHILD_THREAD],
          agentsStates:
            status === "completed"
              ? { [RESUME_CHILD_THREAD]: { status: "running", message: `${tool} returned` } }
              : {},
        });
        const frame = (
          method: "item/started" | "item/completed",
          item: ReturnType<typeof collab>,
        ) => ({
          type: "emit_inbound" as const,
          frame: {
            method,
            params: {
              item,
              threadId: RESUME_NATIVE_THREAD,
              turnId: RESUME_NATIVE_TURN,
              ...(method === "item/started"
                ? { startedAtMs: 1782622441000 }
                : { completedAtMs: 1782622442000 }),
            },
          },
        });
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario: RESUME_SCENARIO,
            entries: [
              ...codexReplayPreamble({
                nativeThreadId: RESUME_NATIVE_THREAD,
                nativeTurnId: RESUME_NATIVE_TURN,
                prompt: RESUME_PROMPT,
              }),
              frame("item/completed", collab("spawnAgent", "completed")),
              frame("item/started", collab("wait", "inProgress")),
              ...(otherThreadTurn ? otherThreadEntries : []),
              turnEnds
                ? {
                    type: "emit_inbound" as const,
                    frame: {
                      method: "turn/completed",
                      params: {
                        threadId: RESUME_NATIVE_THREAD,
                        turn: makeCodexReplayTurn({ id: RESUME_NATIVE_TURN, status: "completed" }),
                      },
                    },
                  }
                : // The wait timed out with the child still running.
                  {
                    ...frame("item/completed", collab("wait", "completed")),
                    label: "wait-completed",
                  },
            ],
          }),
          undefined,
          undefined,
          undefined,
          (entry) =>
            otherThreadTurn && entry.label === "wait-completed"
              ? Deferred.await(waitReleased)
              : Effect.void,
        );
        const turnInput = makeCodexTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-codex-wait"),
          text: RESUME_PROMPT,
        });
        yield* harness.runtime.startTurn(turnInput);
        // Each change of the flag, in order; a state update may re-emit the same value.
        const transitions = () =>
          harness.events
            .flatMap((event) =>
              event.type === "turn_item.updated" && event.turnItem.type === "subagent"
                ? [event.turnItem.background]
                : [],
            )
            .filter((background, index, all) => index === 0 || all[index - 1] !== background);
        // The run whose wait holds the parent, which clients count even when it launched no row.
        const awaitedByRuns = () =>
          harness
            .subagentUpdates()
            .map((event) => event.subagent.awaitedByRunId)
            .filter((runId, index, all) => index === 0 || all[index - 1] !== runId);
        if (otherThreadTurn) {
          const otherThreadId = ThreadId.make("thread-codex-other");
          const otherProviderThread = yield* harness.runtime.ensureThread({
            threadId: otherThreadId,
            modelSelection: CODEX_TEST_MODEL_SELECTION,
            runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
          });
          // Forked: the replay holds the wait's end until this thread's turn is checked.
          const otherTurn = yield* harness.runtime
            .startTurn(
              makeCodexTestTurnInput({
                threadId: otherThreadId,
                providerThread: otherProviderThread,
                now: yield* DateTime.now,
                attemptId: RunAttemptId.make("attempt-codex-other"),
                text: "Other work",
              }),
            )
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* harness.until(() =>
            harness.events.some((event) => event.type === "turn.terminal"),
          );
          assert.deepEqual(transitions(), [true, false]);
          assert.deepEqual(awaitedByRuns(), [undefined, turnInput.runId]);
          yield* Deferred.succeed(waitReleased, undefined);
          yield* Fiber.join(otherTurn);
        }
        yield* harness.until(() =>
          turnEnds
            ? harness.events.some((event) => event.type === "turn.terminal")
            : harness.events.some(
                (event) =>
                  event.type === "turn_item.updated" &&
                  event.turnItem.type === "subagent" &&
                  event.turnItem.result === "wait returned",
              ),
        );
        assert.deepEqual(transitions(), [true, false, true]);
        assert.deepEqual(awaitedByRuns(), [undefined, turnInput.runId, undefined]);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("skips resumed child registration when reading stored turn ordinals fails", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const scenario = "codex-existing-child-ordinal-read-failed";
        const rootEnd = resumeSubagentTranscript.entries.findIndex(
          (entry) => entry.type === "emit_inbound" && entry.label === "turn/completed/root",
        );
        const harness = yield* makeCodexReplayHarness(
          makeCodexReplayTranscript({
            scenario,
            entries: [
              ...codexReplayPreamble({
                nativeThreadId: RESUME_NATIVE_THREAD,
                nativeTurnId: RESUME_NATIVE_TURN,
                prompt: RESUME_PROMPT,
              }),
              {
                type: "emit_inbound",
                frame: {
                  method: "item/completed",
                  params: {
                    item: {
                      type: "subAgentActivity",
                      id: "call-codex-followup-after-restart",
                      kind: "interacted",
                      agentThreadId: RESUME_CHILD_THREAD,
                      agentPath: "/root/resume_agent",
                    },
                    threadId: RESUME_NATIVE_THREAD,
                    turnId: RESUME_NATIVE_TURN,
                    completedAtMs: 1782622460000,
                  },
                },
              },
              childTurnStarted(RESUME_CHILD_TURN_2),
              childTurnCompleted(RESUME_CHILD_TURN_2),
              resumeSubagentTranscript.entries[rootEnd]!,
            ],
          }),
        );
        yield* harness.runtime.startTurn({
          ...makeCodexTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-ordinal-read-failed"),
            text: RESUME_PROMPT,
          }),
          readLatestProviderTurnOrdinal: () => Effect.undefined,
        });
        yield* TestClock.adjust("100 millis");
        yield* harness.awaitTerminal(1);

        assert.isFalse(harness.events.some((event) => event.type === "app_thread.created"));
        assert.isFalse(
          harness.events.some(
            (event) =>
              event.type === "provider_turn.updated" && event.threadId !== harness.threadId,
          ),
        );
      }).pipe(Effect.provide(layerAdapterTest)),
    ),
  );

  const errorCauseChainText = (error: unknown): string =>
    error instanceof Error ? `${error.message} ${errorCauseChainText(error.cause)}` : String(error);

  const codexReplaySourceTurn = (input: {
    readonly id: string;
    readonly ordinal: number;
    readonly nativeId: string | null;
    readonly providerThreadId: ProviderThreadId;
    readonly now: DateTime.Utc;
  }): OrchestrationV2ProviderTurn => ({
    id: ProviderTurnId.make(input.id),
    providerThreadId: input.providerThreadId,
    nodeId: NodeId.make(`node-${input.id}`),
    runAttemptId: RunAttemptId.make(`run-attempt-${input.id}`),
    nativeTurnRef:
      input.nativeId === null
        ? { driver: CodexAdapter.CODEX_DRIVER_KIND, nativeId: null, strength: "none" }
        : {
            driver: CodexAdapter.CODEX_DRIVER_KIND,
            nativeId: input.nativeId,
            strength: "strong",
          },
    ordinal: input.ordinal,
    status: "completed",
    startedAt: input.now,
    completedAt: input.now,
  });

  it.effect.each([
    { method: "thread/compact/start", params: { threadId: "unanswered-turn-rpc" } },
    {
      method: "thread/inject_items",
      params: { threadId: "unanswered-turn-rpc", items: historyResponseItems([], "") },
    },
  ])("fails a $method the shared app-server never answers", ({ method, params }) =>
    Effect.gen(function* () {
      const written = yield* Deferred.make<void>();
      const harness = yield* makeCodexReplayHarness(
        makeCodexReplayTranscript({
          scenario: "codex-unanswered-turn-rpc",
          entries: [
            ...codexReplayPreamble({
              nativeThreadId: "unanswered-turn-rpc",
              nativeTurnId: "unanswered-turn",
              prompt: "unused",
            }).slice(0, 5),
            { type: "expect_outbound", label: method, frame: { id: 3, method, params } },
            {
              type: "emit_inbound",
              label: "request-written",
              frame: { method: "onicode/test/requestWritten", params: {} },
            },
          ],
        }),
        undefined,
        undefined,
        undefined,
        (entry) =>
          entry.label === "request-written" ? Deferred.succeed(written, undefined) : Effect.void,
      );
      const request =
        method === "thread/compact/start"
          ? harness.runtime.compactThread!(
              makeCodexTestTurnInput({
                threadId: harness.threadId,
                providerThread: harness.providerThread,
                now: yield* DateTime.now,
                attemptId: RunAttemptId.make("unanswered-turn-rpc-attempt"),
                text: "/compact",
              }),
            )
          : harness.runtime.injectHistory!({
              providerThread: harness.providerThread,
              messages: [],
              context: "",
            });
      const settled = yield* request.pipe(
        Effect.exit,
        Effect.timeoutOption("5 minutes"),
        Effect.forkChild,
      );
      yield* Deferred.await(written);
      yield* TestClock.adjust("5 minutes");

      const exit = yield* Fiber.join(settled);
      assert.isTrue(Option.isSome(exit), `${method} was still waiting after 5 minutes`);
      let failure: unknown =
        Option.isSome(exit) && Exit.isFailure(exit.value)
          ? Cause.squash(exit.value.cause)
          : undefined;
      while (
        !Predicate.isTagged(failure, "CodexAppServerUnresponsiveError") &&
        Predicate.hasProperty(failure, "cause")
      ) {
        failure = failure.cause;
      }
      assert.deepInclude(failure, { _tag: "CodexAppServerUnresponsiveError", method });
    }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  it.effect("fails a fork the shared app-server never answers", () =>
    Effect.gen(function* () {
      const nativeThreadId = "unanswered-fork-source";
      const written = yield* Deferred.make<void>();
      const transcript = makeCodexReplayTranscript({
        scenario: "codex-unanswered-fork",
        entries: [
          ...codexReplayPreamble({
            nativeThreadId,
            nativeTurnId: "unanswered-fork-turn",
            prompt: "unused",
          }).slice(0, 5),
          {
            type: "expect_outbound",
            label: "thread/fork",
            frame: {
              id: 3,
              method: "thread/fork",
              params: {
                threadId: nativeThreadId,
                lastTurnId: "native-turn-first",
                excludeTurns: true,
                config: CodexAdapter.CODEX_THREAD_CONFIG,
              },
            },
          },
          {
            type: "emit_inbound",
            label: "request-written",
            frame: { method: "onicode/test/requestWritten", params: {} },
          },
        ],
      });
      const harness = yield* makeCodexReplayHarness(
        transcript,
        undefined,
        undefined,
        undefined,
        (entry) =>
          entry.label === "request-written" ? Deferred.succeed(written, undefined) : Effect.void,
      );
      const now = yield* DateTime.now;
      const firstTurn = codexReplaySourceTurn({
        id: "provider-turn-first",
        ordinal: 1,
        nativeId: "native-turn-first",
        providerThreadId: harness.providerThread.id,
        now,
      });

      const forked = yield* harness.runtime
        .forkThread({
          sourceProviderThread: harness.providerThread,
          sourceProviderTurns: [firstTurn],
          providerTurnId: firstTurn.id,
          targetThreadId: ThreadId.make("thread-unanswered-fork-target"),
        })
        .pipe(Effect.exit, Effect.timeoutOption("5 minutes"), Effect.forkChild);
      yield* Deferred.await(written);
      yield* TestClock.adjust("5 minutes");

      const settled = yield* Fiber.join(forked);
      assert.isTrue(Option.isSome(settled), "forkThread was still waiting after 5 minutes");
      let failure: unknown =
        Option.isSome(settled) && Exit.isFailure(settled.value)
          ? Cause.squash(settled.value.cause)
          : undefined;
      while (
        !Predicate.isTagged(failure, "CodexAppServerUnresponsiveError") &&
        Predicate.hasProperty(failure, "cause")
      ) {
        failure = failure.cause;
      }
      assert.deepInclude(failure, {
        _tag: "CodexAppServerUnresponsiveError",
        method: "thread/fork",
      });
    }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  it.effect("reports a goal request refused after the accepted prompt by its closure", () =>
    Effect.gen(function* () {
      // Turn start treats an unsent error as a refused prompt and would resend its context.
      const exited = new CodexError.CodexAppServerProcessExitedError({ code: 1 });
      const notSent = new CodexError.CodexAppServerRequestNotSentError({
        method: "thread/goal/set",
        cause: exited,
      });
      assert.strictEqual(
        yield* CodexAdapter.afterAcceptedPrompt(Effect.fail(notSent)).pipe(Effect.flip),
        exited,
      );
    }),
  );
});
