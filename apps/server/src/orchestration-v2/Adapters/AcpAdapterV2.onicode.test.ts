// Onicode-specific AcpAdapterV2 regression tests preserved across upstream AdapterHarness migration.
import { makeAcpRegistryAdapterV2 } from "@onicode/provider-acp-registry/testing";
import { AcpRegistrySettings } from "@onicode/provider-acp-registry/settings";
import { AcpRegistryCatalog } from "@onicode/provider-acp-registry/server/AcpRegistrySupport";
import { decodeAcpReplayTranscript, makeAcpReplayRuntime } from "./AcpAdapterV2.testkit.ts";
// oxlint-disable effecttsgo/node-builtin-import -- fixture paths are joined inline
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DocumentText from "../../provider/DocumentText.ts";
import { assert, beforeAll, describe, it } from "@effect/vitest";
import {
  CheckpointId,
  EnvironmentId,
  ExecId,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2TurnItem,
  type OrchestrationV2UserInputQuestion,
  type ProviderApprovalDecision,
  type ProviderUserInputAnswers,
} from "@onicode/contracts";
import {
  compactDynamicToolOutput,
  readRunCodeEnvelope,
  toolOutputImages,
} from "@onicode/shared/toolOutput";
import { resolveSelfInvocation } from "@onicode/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpProtocol from "effect-acp/protocol";
import type * as EffectAcpSchema from "effect-acp/compat";

import * as ProviderHost from "@onicode/provider-core/server/ProviderHost";
import * as TestProviderHost from "@onicode/provider-testing/TestProviderHost";
import * as McpProviderSessions from "@onicode/provider-core/server/McpProviderSessions";
import * as AcpSessionRuntime from "@onicode/provider-acp/server/AcpSessionRuntime";
import { MAX_AGENT_TERMINAL_OUTPUT_CHARS } from "@onicode/provider-acp/server/runtimeModel";
import * as IdAllocator from "@onicode/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@onicode/provider-core/server/ProviderAdapter";
import { makeTurnInput } from "./AcpAdapterV2.testkit.ts";
import type * as ProviderContinuationRequests from "@onicode/provider-core/server/ProviderContinuationRequests";
import {
  AcpProviderCapabilitiesV2,
  acpDefaultPromptFailureClass,
  acpScopedNativeId,
  makeAcpAdapterV2,
  type AcpAdapterV2ExtensionContext,
  type AcpAdapterV2Flavor,
  type AcpAdapterV2RuntimeInput,
  type AcpAdapterV2SubagentUpdate,
} from "@onicode/provider-acp/server/adapter";

import { appendUserInputAttachmentPaths } from "../../provider/userInputAttachments.ts";

import {
  acpRegistryPromptFailure,
  registerMistralVibeAcpExtensions,
} from "@onicode/provider-acp-registry/testing";

const DROID_SETTINGS = Schema.decodeSync(AcpRegistrySettings)({ agentId: "factory-droid" });
const DEVIN_SETTINGS = Schema.decodeSync(AcpRegistrySettings)({ agentId: "devin" });
const OMP_SETTINGS = Schema.decodeSync(AcpRegistrySettings)({
  source: "local",
  commandPath: "/usr/local/bin/omp",
  commandArgs: ["acp"],
});
const DROID_LOCAL_SETTINGS = Schema.decodeSync(AcpRegistrySettings)({
  source: "local",
  commandPath: "/opt/droid/bin/droid",
});
const OPENCODE_SETTINGS = Schema.decodeSync(AcpRegistrySettings)({
  source: "local",
  commandPath: "/usr/local/bin/opencode",
  commandArgs: ["acp"],
});

const layerHost = TestProviderHost.layer().pipe(
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const layerTest = Layer.mergeAll(
  DocumentText.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  layerHost,
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
// Node spends ~0.5s loading the agent scripts' TypeScript module graph on every spawn;
// a bundle built once per file starts in ~0.15s. Tests still talk to a real subprocess.
const bundledAgents = Deferred.makeUnsafe<{
  readonly mock: string;
  readonly replay: string;
  readonly compileCache: string;
}>();
const bundledMockAgentPath = Deferred.await(bundledAgents).pipe(
  Effect.map((agents) => agents.mock),
);
const bundledReplayAgentPath = Deferred.await(bundledAgents).pipe(
  Effect.map((agents) => agents.replay),
);
const bundleAgents = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const outDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-acp-agents-" });
  const input = {
    mock: yield* path.fromFileUrl(new URL("../../../scripts/acp-mock-agent.ts", import.meta.url)),
    replay: yield* path.fromFileUrl(
      new URL("../../../scripts/acp-replay-agent.ts", import.meta.url),
    ),
  };
  const { build } = yield* Effect.promise(() => import("vite-plus"));
  yield* Effect.promise(() =>
    build({
      configFile: false,
      logLevel: "silent",
      root: path.dirname(input.mock),
      ssr: { noExternal: true },
      build: {
        ssr: true,
        outDir,
        rollupOptions: { input, output: { format: "es", entryFileNames: "[name].mjs" } },
      },
    }),
  );
  yield* Deferred.succeed(bundledAgents, {
    mock: path.join(outDir, "mock.mjs"),
    replay: path.join(outDir, "replay.mjs"),
    compileCache: path.join(outDir, "compile-cache"),
  });
}).pipe(Effect.provide(NodeServices.layer));

const ACP_TEST_DRIVER = ProviderDriverKind.make("acp-test");
const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

describe("acpDefaultPromptFailureClass", () => {
  it("classifies ACP transport and authentication failures", () => {
    assert.equal(
      acpDefaultPromptFailureClass(
        new EffectAcpErrors.AcpTransportError({ detail: "pipe closed", cause: "EOF" }),
      ),
      "transport_error",
    );
    assert.equal(
      acpDefaultPromptFailureClass(new EffectAcpErrors.AcpProcessExitedError({ code: 1 })),
      "transport_error",
    );
    assert.equal(
      acpDefaultPromptFailureClass(
        new EffectAcpErrors.AcpSpawnError({ command: "agy", cause: "ENOENT" }),
      ),
      "transport_error",
    );
    assert.equal(
      acpDefaultPromptFailureClass(new EffectAcpErrors.AcpInputStreamEndedError({})),
      "transport_error",
    );
    assert.equal(
      acpDefaultPromptFailureClass(
        new EffectAcpErrors.AcpRequestError({ code: -32000, errorMessage: "Auth required" }),
      ),
      "permission_error",
    );
    assert.equal(
      acpDefaultPromptFailureClass(
        new EffectAcpErrors.AcpRequestError({ code: -32603, errorMessage: "Internal error" }),
      ),
      "provider_error",
    );
  });
});

/** Opens a mock ACP session that records each agent launch and the startup phase it saw. */
const openRelaunchSession = Effect.fn("openRelaunchSession")(function* (
  name: string,
  mock?: Pick<Parameters<typeof makeMockRuntime>[0], "environment" | "wrapRuntime">,
  initialNativeThreadId?: string,
) {
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const runtimeInputs: AcpAdapterV2RuntimeInput[] = [];
  const phasesAtLaunch: Array<string | undefined> = [];
  let readPhase = (): string | undefined => undefined;
  const baseMakeRuntime = makeMockRuntime({
    childProcessSpawner,
    mockAgentPath: yield* bundledMockAgentPath,
    ...mock,
  });
  const instanceId = ProviderInstanceId.make(`acp-test-${name}`);
  const adapter = yield* makeAcpAdapterV2({
    instanceId,
    flavor: {
      driver: ACP_TEST_DRIVER,
      capabilities: AcpProviderCapabilitiesV2,
      makeRuntime: (runtimeInput) =>
        Effect.sync(() => {
          runtimeInputs.push(runtimeInput);
          phasesAtLaunch.push(readPhase());
        }).pipe(Effect.andThen(baseMakeRuntime(runtimeInput))),
    },
    selfInvocation: yield* resolveSelfInvocation(),
  });
  const threadId = ThreadId.make(`thread-acp-${name}`);
  const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: "full-access",
    interactionMode: "default",
    cwd: process.cwd(),
  });
  const modelSelection = { instanceId, model: "default" } as const;
  const runtime = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make(`provider-session-acp-${name}`),
    modelSelection,
    runtimePolicy,
    ...(initialNativeThreadId === undefined ? {} : { initialNativeThreadId }),
  });
  readPhase = () => runtime.providerSession.startupPhase;
  const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
  return {
    runtime,
    runtimeInputs,
    phasesAtLaunch,
    threadId,
    runtimePolicy,
    modelSelection,
    providerThread,
    terminate: (runtimeOrdinal: number) =>
      runtimeInputs[runtimeOrdinal - 1]!.onTermination!(
        new EffectAcpErrors.AcpTransportError({ detail: "Injected termination", cause: "test" }),
      ),
    turnInput: (ordinal: number) =>
      Effect.map(DateTime.now, (now) =>
        makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal }),
      ),
  };
});

function makeMockRuntime(input: {
  readonly childProcessSpawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly mockAgentPath: string;
  readonly environment?:
    | Readonly<Record<string, string>>
    | ((runtimeOrdinal: number) => Readonly<Record<string, string>>);
  readonly protocolEvents?: Queue.Queue<EffectAcpProtocol.AcpProtocolLogEvent>;
  readonly cancelBehavior?: AcpSessionRuntime.AcpSessionRuntimeOptions["cancelBehavior"];
  // Also opts into replay-idle readiness, which runtimes leave off by default.
  readonly sessionLoadReplayIdleGap?: Duration.Input;
  readonly ownDescendantProcessGroups?: boolean;
  readonly ownDetachedProcessGroup?: boolean;
  readonly processGroupPlatform?: NodeJS.Platform;
  readonly processGroupTerminationGrace?: Duration.Input;
  readonly linuxCgroupController?: AcpSessionRuntime.AcpSessionRuntimeOptions["linuxCgroupController"];
  readonly posixProcessTreeController?: AcpSessionRuntime.AcpSessionRuntimeOptions["posixProcessTreeController"];
  readonly windowsProcessTreeTerminator?: AcpSessionRuntime.AcpSessionRuntimeOptions["windowsProcessTreeTerminator"];
  readonly wrapCancel?: (
    cancel: AcpSessionRuntime.AcpSessionRuntime["Service"]["cancel"],
  ) => AcpSessionRuntime.AcpSessionRuntime["Service"]["cancel"];
  readonly wrapOutgoingResponse?: (
    onOutgoingResponse: NonNullable<AcpAdapterV2RuntimeInput["onOutgoingResponse"]>,
  ) => NonNullable<AcpAdapterV2RuntimeInput["onOutgoingResponse"]>;
  readonly wrapRuntime?: (
    runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
    runtimeOrdinal: number,
  ) => AcpSessionRuntime.AcpSessionRuntime["Service"];
}): AcpAdapterV2Flavor["makeRuntime"] {
  let runtimeOrdinal = 0;
  return (runtimeInput) =>
    Effect.gen(function* () {
      runtimeOrdinal += 1;
      const protocolEvents = input.protocolEvents;
      const protocolLogging =
        protocolEvents === undefined
          ? runtimeInput.protocolLogging
          : {
              ...runtimeInput.protocolLogging,
              logIncoming: true,
              logOutgoing: true,
              logger: (event: EffectAcpProtocol.AcpProtocolLogEvent) =>
                Queue.offer(protocolEvents, event).pipe(
                  Effect.andThen(runtimeInput.protocolLogging.logger?.(event) ?? Effect.void),
                  Effect.asVoid,
                ),
            };
      const context = yield* Layer.build(
        AcpSessionRuntime.layer({
          ...runtimeInput,
          ...(input.cancelBehavior === undefined ? {} : { cancelBehavior: input.cancelBehavior }),
          ...(input.sessionLoadReplayIdleGap === undefined
            ? {}
            : {
                sessionLoadReplayIdleGap: input.sessionLoadReplayIdleGap,
                sessionLoadReplayIdleReadiness: true,
              }),
          ...(input.ownDetachedProcessGroup === undefined
            ? {}
            : { ownDetachedProcessGroup: input.ownDetachedProcessGroup }),
          ...(input.ownDescendantProcessGroups === undefined
            ? {}
            : { ownDescendantProcessGroups: input.ownDescendantProcessGroups }),
          ...(input.ownDetachedProcessGroup === true
            ? { processGroupPlatform: input.processGroupPlatform ?? "linux" }
            : {}),
          ...(input.processGroupTerminationGrace === undefined
            ? {}
            : { processGroupTerminationGrace: input.processGroupTerminationGrace }),
          ...(input.linuxCgroupController === undefined
            ? {}
            : { linuxCgroupController: input.linuxCgroupController }),
          ...(input.posixProcessTreeController === undefined
            ? {}
            : { posixProcessTreeController: input.posixProcessTreeController }),
          ...(input.windowsProcessTreeTerminator === undefined
            ? {}
            : { windowsProcessTreeTerminator: input.windowsProcessTreeTerminator }),
          protocolLogging,
          spawn: {
            command: process.execPath,
            args: [input.mockAgentPath],
            cwd: runtimeInput.cwd,
            env: {
              ONICODE_ACP_SESSION_LIFECYCLE: "1",
              NODE_COMPILE_CACHE: (yield* Deferred.await(bundledAgents)).compileCache,
              ...(typeof input.environment === "function"
                ? input.environment(runtimeOrdinal)
                : input.environment),
            },
          },
          authMethodId: "test",
          ...(input.wrapOutgoingResponse === undefined ||
          runtimeInput.onOutgoingResponse === undefined
            ? {}
            : {
                onOutgoingResponse: input.wrapOutgoingResponse(runtimeInput.onOutgoingResponse),
              }),
        }).pipe(
          Layer.provide(
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, input.childProcessSpawner),
          ),
        ),
      );
      const runtime = yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
        Effect.provide(context),
      );
      const wrapped = {
        ...runtime,
        ...(input.wrapCancel === undefined ? {} : { cancel: input.wrapCancel(runtime.cancel) }),
      };
      return input.wrapRuntime?.(wrapped, runtimeOrdinal) ?? wrapped;
    });
}

const isProviderAdapterProtocolError = Schema.is(ProviderAdapter.ProviderAdapterProtocolError);

const makePromptInactivityHarness = Effect.fnUntraced(function* (input: {
  readonly environment: (runtimeOrdinal: number) => Readonly<Record<string, string>>;
  readonly runtimeMode?: "full-access" | "approval-required";
  readonly watchPromptOutcome?: AcpAdapterV2Flavor["watchPromptOutcome"];
  readonly readPromptBackgroundActivity?: AcpAdapterV2Flavor["readPromptBackgroundActivity"];
  /** Ends replies with `usage_update` and verifies a silent prompt this long after one. */
  readonly unsettledReplyVerifyGrace?: Duration.Input;
  readonly wrapPrompt?: (
    prompt: AcpSessionRuntime.AcpSessionRuntime["Service"]["prompt"],
  ) => AcpSessionRuntime.AcpSessionRuntime["Service"]["prompt"];
  readonly cancelled?: Deferred.Deferred<void>;
  readonly followAgentWorkState?: boolean;
  readonly sessionScope?: Scope.Scope;
}) {
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const natives: Array<AcpSessionRuntime.AcpSessionRuntime["Service"]> = [];
  const inactivityChecks = yield* Queue.unbounded<"done" | "rearm" | "retired">();
  const instanceId = ProviderInstanceId.make("acp-prompt-inactivity");
  const adapter = yield* makeAcpAdapterV2({
    instanceId,
    flavor: {
      driver: ACP_TEST_DRIVER,
      capabilities: AcpProviderCapabilitiesV2,
      promptInactivityTimeout: "15 minutes",
      ...(input.watchPromptOutcome === undefined
        ? {}
        : { watchPromptOutcome: input.watchPromptOutcome }),
      ...(input.readPromptBackgroundActivity === undefined
        ? {}
        : { readPromptBackgroundActivity: input.readPromptBackgroundActivity }),
      ...(input.unsettledReplyVerifyGrace === undefined
        ? {}
        : {
            replyEndsWithUsageUpdate: true,
            unsettledReplyVerifyGrace: input.unsettledReplyVerifyGrace,
          }),
      ...(input.followAgentWorkState === true ? { followAgentWorkState: true } : {}),
      makeRuntime: makeMockRuntime({
        childProcessSpawner,
        mockAgentPath: yield* bundledMockAgentPath,
        environment: input.environment,
        wrapRuntime: (runtime) => {
          natives.push(runtime);
          return {
            ...runtime,
            prompt: input.wrapPrompt?.(runtime.prompt) ?? runtime.prompt,
            cancel:
              input.cancelled === undefined
                ? runtime.cancel
                : Deferred.succeed(input.cancelled, undefined).pipe(Effect.andThen(runtime.cancel)),
          };
        },
      }),
    },
    selfInvocation: yield* resolveSelfInvocation(),
    ...(input.followAgentWorkState === true
      ? { continuationRequests: { offer: () => Effect.void } }
      : {}),
    testHooks: {
      onPromptInactivityCheck: (outcome) => Queue.offer(inactivityChecks, outcome),
    },
  });
  const threadId = ThreadId.make("thread-acp-prompt-inactivity");
  const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: input.runtimeMode ?? "full-access",
    interactionMode: "default",
    cwd: process.cwd(),
  });
  const modelSelection = { instanceId, model: "default" } as const;
  const opened = adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make("provider-session-acp-prompt-inactivity"),
    modelSelection,
    runtimePolicy,
  });
  const runtime = yield* input.sessionScope === undefined
    ? opened
    : opened.pipe(Effect.provideService(Scope.Scope, input.sessionScope));
  const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
  const startTurn = (ordinal: number) =>
    DateTime.now.pipe(
      Effect.flatMap((now) =>
        runtime.startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal }),
        ),
      ),
    );
  return {
    runtime,
    natives,
    inactivityChecks,
    providerThread,
    startTurn,
    /** A turn still running makes the next start fail, without waiting on time. */
    nextTurnRejected: (ordinal: number) =>
      startTurn(ordinal).pipe(
        Effect.flip,
        Effect.map(
          (error) =>
            isProviderAdapterProtocolError(error.cause) &&
            error.cause.reason === "previous_turn_active",
        ),
        Effect.catchCause(() => Effect.succeed(false)),
      ),
    emitUpdate: (notification: EffectAcpSchema.SessionNotification) =>
      natives.at(-1)!.request("_test/emit-update", notification),
    terminals: (count: number) =>
      runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.take(count),
        Stream.runCollect,
        Effect.map((events) =>
          Array.from(events, (event) => {
            if (event.type !== "turn.terminal") throw new Error("Expected a turn terminal");
            return event;
          }),
        ),
      ),
  };
});

function rawProtocolMethod(event: EffectAcpProtocol.AcpProtocolLogEvent): string | undefined {
  if (event.stage !== "raw" || typeof event.payload !== "string") return undefined;
  for (const line of event.payload.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const decoded = Option.getOrUndefined(decodeUnknownJson(trimmed));
    if (typeof decoded === "object" && decoded !== null && "method" in decoded) {
      const method = (decoded as { readonly method?: unknown }).method;
      if (typeof method === "string") return method;
    }
  }
  return undefined;
}

function rawProtocolRequest(
  event: EffectAcpProtocol.AcpProtocolLogEvent,
): { readonly method?: unknown; readonly params?: unknown } | undefined {
  if (event.stage !== "raw" || typeof event.payload !== "string") return undefined;
  for (const line of event.payload.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const decoded = Option.getOrUndefined(decodeUnknownJson(trimmed));
    if (typeof decoded === "object" && decoded !== null && "method" in decoded) {
      return decoded;
    }
  }
  return undefined;
}

function rawProtocolRequestParam(
  event: EffectAcpProtocol.AcpProtocolLogEvent,
  key: string,
): unknown {
  const params = rawProtocolRequest(event)?.params;
  return typeof params === "object" && params !== null ? Reflect.get(params, key) : undefined;
}

function rawProtocolPromptTextBlocks(
  event: EffectAcpProtocol.AcpProtocolLogEvent,
): Array<{ type: "text"; text: string }> {
  const prompt = rawProtocolRequestParam(event, "prompt");
  if (!Array.isArray(prompt)) return [];
  return prompt.flatMap((block) =>
    typeof block === "object" &&
    block !== null &&
    Reflect.get(block, "type") === "text" &&
    typeof Reflect.get(block, "text") === "string"
      ? [{ type: "text" as const, text: Reflect.get(block, "text") as string }]
      : [],
  );
}

const makeAdvertisedCompactionHarness = Effect.fnUntraced(function* (
  environment: Readonly<Record<string, string>>,
) {
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const path = yield* Path.Path;
  const selfInvocation = yield* resolveSelfInvocation();
  const mockAgentPath = yield* path.fromFileUrl(
    new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
  );
  const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
  // Resolves after the adapter records what the agent advertised, so the refusal is deterministic.
  const commandsPublished = yield* Deferred.make<void>();
  const instanceId = ProviderInstanceId.make("acp-test-advertised-compaction");
  const threadId = ThreadId.make("thread-acp-advertised-compaction");
  const adapter = yield* makeAcpAdapterV2({
    instanceId,
    flavor: {
      driver: ACP_TEST_DRIVER,
      capabilities: AcpProviderCapabilitiesV2,
      compactViaAdvertisedCommand: true,
      onAvailableCommandsUpdate: () => Deferred.succeed(commandsPublished, undefined),
      makeRuntime: makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        protocolEvents,
        environment,
      }),
    },
    selfInvocation,
  });
  const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: "full-access",
    interactionMode: "default",
    cwd: process.cwd(),
  });
  const modelSelection = { instanceId, model: "default" } as const;
  const runtime = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make("provider-session-acp-advertised-compaction"),
    modelSelection,
    runtimePolicy,
  });
  const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
  yield* Deferred.await(commandsPublished);
  const now = yield* DateTime.now;
  let ordinal = 0;
  const nextPromptTexts = () =>
    Effect.gen(function* () {
      while (true) {
        const event = yield* Queue.take(protocolEvents);
        if (event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt") {
          return rawProtocolPromptTextBlocks(event);
        }
      }
    });
  return {
    runtime,
    compact: (otherSession = false) =>
      Effect.gen(function* () {
        const compactThread = runtime.compactThread;
        assert.isDefined(compactThread, "compactThread must be wired for compactCommand");
        return yield* Effect.exit(
          compactThread!(
            makeTurnInput({
              threadId,
              providerThread: otherSession
                ? {
                    ...providerThread,
                    nativeThreadRef: {
                      driver: ACP_TEST_DRIVER,
                      nativeId: "other-session",
                      strength: "strong",
                    },
                  }
                : { ...providerThread, contextUsage: { usedTokens: 1234 } },
              instanceId,
              runtimePolicy,
              now,
              ordinal: ++ordinal,
              messageText: "Compact the conversation.",
            }),
          ),
        );
      }),
    start: (messageText: string) =>
      Effect.exit(
        runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread: { ...providerThread, contextUsage: { usedTokens: 1234 } },
            instanceId,
            runtimePolicy,
            now,
            ordinal: ++ordinal,
            messageText,
          }),
        ),
      ),
    nextPromptTexts,
  };
});

const runFormElicitation = (input: {
  readonly name: string;
  readonly requestedSchema: unknown;
  readonly answer: (
    questions: ReadonlyArray<OrchestrationV2UserInputQuestion>,
  ) => ProviderUserInputAnswers | undefined;
}) =>
  Effect.gen(function* () {
    const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const mockAgentPath = yield* bundledMockAgentPath;
    const directory = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "oni-acp-form-elicitation-",
    });
    const responseLog = path.join(directory, "responses.jsonl");
    const instanceId = ProviderInstanceId.make(`acp-test-form-${input.name}`);
    const adapter = yield* makeAcpAdapterV2({
      instanceId,
      flavor: {
        driver: ACP_TEST_DRIVER,
        capabilities: AcpProviderCapabilitiesV2,
        makeRuntime: makeMockRuntime({
          childProcessSpawner,
          mockAgentPath,
          environment: {
            ONICODE_ACP_EMIT_ELICITATION: "1",
            ONICODE_ACP_ELICITATION_SCHEMA: JSON.stringify(input.requestedSchema),
            ONICODE_ACP_ELICITATION_RESPONSE_LOG_PATH: responseLog,
          },
        }),
      },
      selfInvocation: yield* resolveSelfInvocation(),
    });
    const threadId = ThreadId.make(`thread-acp-form-${input.name}`);
    const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
      runtimeMode: "approval-required",
      interactionMode: "default",
      cwd: process.cwd(),
    });
    const modelSelection = { instanceId, model: "default" } as const;
    const runtime = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make(`provider-session-acp-form-${input.name}`),
      modelSelection,
      runtimePolicy,
    });
    const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
    yield* runtime.startTurn(
      makeTurnInput({
        threadId,
        providerThread,
        instanceId,
        runtimePolicy,
        now: yield* DateTime.now,
      }),
    );
    const first = Option.getOrThrow(
      yield* runtime.events.pipe(
        Stream.filter(
          (event) =>
            event.type === "turn.terminal" ||
            (event.type === "turn_item.updated" && event.turnItem.type === "user_input_request"),
        ),
        Stream.runHead,
      ),
    );
    let questions: ReadonlyArray<OrchestrationV2UserInputQuestion> | undefined;
    if (first.type === "turn_item.updated" && first.turnItem.type === "user_input_request") {
      questions = first.turnItem.questions;
      const answers = input.answer(questions);
      yield* runtime.respondToRuntimeRequest({
        requestId: first.turnItem.requestId,
        ...(answers === undefined ? {} : { answers }),
      });
      yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
      );
    }
    const responses = (yield* fileSystem.readFileString(responseLog))
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => Option.getOrThrow(decodeUnknownJson(line)));
    assert.lengthOf(responses, 1);
    return { questions, response: responses[0] };
  });

describe("AcpAdapterV2", () => {
  beforeAll(() => bundleAgents);

  it.live(
    "ignores unknown ACP session updates instead of emitting Unsupported ACP update tool rows and truncates terminal output surrogate-safely",
    () =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("acp-test-unknown-and-terminal-surrogate");
        const threadId = ThreadId.make("thread-acp-unknown-and-terminal-surrogate");
        let notify: Parameters<
          AcpSessionRuntime.AcpSessionRuntime["Service"]["handleSessionUpdate"]
        >[0];
        const expectedTail = "y".repeat(MAX_AGENT_TERMINAL_OUTPUT_CHARS - 1);
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: makeMockRuntime({
              childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
              mockAgentPath: yield* bundledMockAgentPath,
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    notify = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: () =>
                  Effect.gen(function* () {
                    const send = (update: EffectAcpSchema.SessionUpdate) =>
                      notify({ sessionId: "mock-session-1", update });
                    yield* send({ sessionUpdate: "state_update", state: "running" });
                    yield* send({
                      sessionUpdate: "_oni_unknown",
                      updateType: "future_feature",
                      payload: { hello: "world" },
                    } as unknown as EffectAcpSchema.SessionUpdate);
                    yield* send({
                      sessionUpdate: "terminal_update",
                      terminalId: "term-emoji",
                      command: "echo emoji",
                    });
                    yield* send({
                      sessionUpdate: "terminal_output_chunk",
                      terminalId: "term-emoji",
                      data: Buffer.from(`${"x".repeat(10)}🚀${expectedTail}`).toString("base64"),
                    });
                    yield* send({
                      sessionUpdate: "state_update",
                      state: "idle",
                      stopReason: "end_turn",
                    });
                    return { stopReason: "end_turn" as const };
                  }),
              }),
            }),
          },
        });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-unknown-surrogate"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 1,
          }),
        );
        const collected = Array.from(
          yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
          ),
        );
        const turnItems = collected.flatMap((event) =>
          event.type === "turn_item.updated" ? [event.turnItem] : [],
        );
        assert.isFalse(
          turnItems.some(
            (item) =>
              item.type === "dynamic_tool" &&
              (item.title?.includes("Unsupported ACP update") ?? false),
          ),
          "UnknownUpdate must be logged rather than projected as a dynamic_tool_call row",
        );
        const terminalItem = turnItems.findLast(
          (item) =>
            item.type === "command_execution" &&
            item.nativeItemRef?.nativeId === "acp-agent-terminal:term-emoji",
        );
        assert.equal(
          terminalItem?.type === "command_execution" ? terminalItem.output : null,
          expectedTail,
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("retries capacity outcome failures up to maxResumes with backoff before failing", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("acp-test-capacity-resume");
      const threadId = ThreadId.make("thread-acp-capacity-resume");
      const capacityError = {
        class: "provider_error",
        message: "No capacity available for model gemini-test.",
        code: "MODEL_CAPACITY_EXHAUSTED",
        retryable: true,
      } as const;
      const promptTexts: Array<string> = [];
      const promptCallbacks = yield* Queue.unbounded<void>();
      // Turn 1 fails twice then recovers on check 3; turn 2 exhausts all 5 resumes (checks 4..9);
      // the agent exits while turn 3 waits out its first retry delay.
      let checks = 0;
      let terminate: AcpAdapterV2RuntimeInput["onTermination"];
      const makeRuntime = makeMockRuntime({
        childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
        mockAgentPath: yield* bundledMockAgentPath,
        wrapRuntime: (runtime) => ({
          ...runtime,
          prompt: (payload) =>
            Effect.sync(() => {
              promptTexts.push(
                payload.prompt
                  .flatMap((block) => (block.type === "text" ? [block.text] : []))
                  .join("\n"),
              );
              return { stopReason: "end_turn" as const };
            }),
        }),
      });
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        testHooks: {
          afterPromptCallback: () => Queue.offer(promptCallbacks, undefined).pipe(Effect.asVoid),
        },
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          steersWithPrompt: () => true,
          watchPromptOutcome: () =>
            Effect.sync(() => {
              checks += 1;
              const outcome =
                checks === 3
                  ? undefined
                  : {
                      failure: capacityError,
                      threadDisposition: "reusable" as const,
                      resumeWith: "continue",
                      maxResumes: 5,
                    };
              return () => Effect.succeed(outcome);
            }),
          makeRuntime: (runtimeInput) => {
            terminate = runtimeInput.onTermination;
            return makeRuntime(runtimeInput);
          },
        },
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-capacity-resume"),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const takeUntilTerminal = Effect.gen(function* () {
        const collected: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
        while (true) {
          const event = yield* Queue.take(events);
          collected.push(event);
          if (event.type === "turn.terminal") return collected;
        }
      });

      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
          ordinal: 1,
        }),
      );
      for (const delayMs of [2_000, 4_000]) {
        yield* Queue.take(promptCallbacks);
        yield* TestClock.adjust(Duration.millis(delayMs));
      }
      yield* Queue.take(promptCallbacks);
      const recovered = yield* takeUntilTerminal;
      const completed = recovered.at(-1);
      assert.equal(completed?.type === "turn.terminal" ? completed.status : null, "completed");
      assert.deepEqual(promptTexts.slice(1), ["continue", "continue"]);
      assert.deepEqual(
        recovered.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "error" &&
          event.turnItem.retry !== undefined
            ? [
                {
                  status: event.turnItem.status,
                  attempt: event.turnItem.retry.attempt,
                  maxAttempts: event.turnItem.retry.maxAttempts,
                  retryDelayMs: event.turnItem.retry.retryDelayMs,
                },
              ]
            : [],
        ),
        [
          { status: "running", attempt: 1, maxAttempts: 5, retryDelayMs: 2_000 },
          { status: "running", attempt: 2, maxAttempts: 5, retryDelayMs: 4_000 },
          { status: "completed", attempt: 2, maxAttempts: 5, retryDelayMs: 4_000 },
        ],
      );

      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
          ordinal: 2,
        }),
      );
      for (const delayMs of [2_000, 4_000, 8_000, 16_000, 30_000]) {
        yield* Queue.take(promptCallbacks);
        yield* TestClock.adjust(Duration.millis(delayMs));
      }
      yield* Queue.take(promptCallbacks);
      const exhausted = yield* takeUntilTerminal;
      const failed = exhausted.at(-1);
      if (failed?.type !== "turn.terminal" || failed.status !== "failed") {
        return assert.fail("expected a failed terminal after exhausting capacity retries");
      }
      assert.deepEqual(failed.failure, capacityError);
      assert.deepEqual(promptTexts.slice(4), [
        "continue",
        "continue",
        "continue",
        "continue",
        "continue",
      ]);

      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
          ordinal: 3,
        }),
      );
      yield* Queue.take(promptCallbacks);
      yield* terminate!(
        new EffectAcpErrors.AcpTransportError({ detail: "agent exited", cause: "exit" }),
      );
      const exited = (yield* takeUntilTerminal).at(-1);
      assert.equal(exited?.type === "turn.terminal" ? exited.status : null, "failed");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );
  it.effect.each(["retry", "failure"] as const)(
    "orders a later provider %s after progress from the same turn",
    (tail) =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make(`acp-test-later-${tail}`);
        const threadId = ThreadId.make(`thread-acp-later-${tail}`);
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        let reportRetry: AcpAdapterV2ExtensionContext["reportProviderRetry"] | undefined;
        const promptStarted = yield* Deferred.make<void>();
        const promptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const transientFailure = {
          class: "provider_error",
          message: "The response stream disconnected.",
          code: "529",
          retryable: true,
        } as const;
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            registerExtensions: (context) =>
              Effect.sync(() => {
                reportRetry = context.reportProviderRetry;
              }),
            makeRuntime: makeMockRuntime({
              childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
              mockAgentPath: yield* bundledMockAgentPath,
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdateHandler = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: () =>
                  Deferred.succeed(promptStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(promptGate)),
                  ),
              }),
            }),
          },
        });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(`provider-session-acp-later-${tail}`),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
          }),
        );
        yield* Deferred.await(promptStarted);

        const sessionId = "mock-session-1";
        yield* reportRetry!({ sessionId, failure: transientFailure });
        yield* sessionUpdateHandler!({
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "command-between-retries",
            title: "pwd",
            kind: "execute",
            status: "completed",
            rawInput: { command: "pwd" },
            rawOutput: { output: "/workspace\n", exitCode: 0 },
          },
        });
        if (tail === "retry") {
          yield* reportRetry!({ sessionId, failure: transientFailure });
        }
        yield* Deferred.succeed(promptGate, {
          stopReason: tail === "retry" ? "end_turn" : "error",
        });

        const collected: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
        while (true) {
          const event = yield* Queue.take(events);
          collected.push(event);
          if (event.type === "turn.terminal") break;
        }
        const items = collected.flatMap((event) =>
          event.type === "turn_item.updated" ? [event.turnItem] : [],
        );
        const command = items.find((item) => item.type === "command_execution");
        assert.isDefined(command);
        const retries = items.filter((item) => item.type === "error");
        const firstRetry = retries.find((item) => item.status === "completed");
        assert.isDefined(firstRetry);
        assert.isAbove(command!.ordinal, firstRetry!.ordinal);

        if (tail === "retry") {
          const secondRetry = retries.findLast((item) => item.id !== firstRetry!.id);
          assert.isDefined(secondRetry);
          assert.isAbove(secondRetry!.ordinal, command!.ordinal);
        } else {
          const terminal = collected.at(-1);
          if (terminal?.type !== "turn.terminal" || terminal.status !== "failed") {
            return assert.fail("expected a failed terminal");
          }
          assert.isDefined(terminal.failureItemId);
          assert.notEqual(terminal.failureItemId, firstRetry!.id);
          assert.isAbove(terminal.failureItemOrdinal, command!.ordinal);
        }
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  // Droid 0.243.0 and OpenCode 2.1 pair each choice with an optional free-form companion field.
  const droidChoice = {
    type: "string",
    title: "Format",
    description: "Which reply format?",
    oneOf: [
      { const: "option_0", title: "JSON" },
      { const: "option_1", title: "Plain text" },
      { const: "other", title: "Other answer" },
    ],
  };
  const droidSchema = {
    type: "object",
    properties: {
      question_1: droidChoice,
      question_1_other: { type: "string" },
      question_2: { ...droidChoice, title: "Alternative" },
      question_2_other: { type: "string" },
    },
    required: ["question_1", "question_2"],
  };
  const droidQuestions = ["question_1", "question_2"].map((id, index) => ({
    id,
    header: index === 0 ? "Format" : "Alternative",
    question: "Which reply format?",
    options: [
      { label: "JSON", description: "JSON", value: "option_0" },
      { label: "Plain text", description: "Plain text", value: "option_1" },
    ],
  }));

  // OpenCode 2.1 pairs each qN choice with a qN_custom free-form companion.
  const openCodeSchema = {
    type: "object",
    properties: {
      q0: {
        type: "string",
        title: "Color preference",
        description: "Which color do you prefer?",
        oneOf: [
          { const: "red", title: "Red", description: "Choose the color red" },
          { const: "blue", title: "Blue" },
        ],
        default: "red",
      },
      q0_custom: {
        type: "string",
        title: "Color preference (other)",
        description: "Type your own answer",
        minLength: 1,
      },
    },
  };
  const openCodeQuestions = [
    {
      id: "q0",
      header: "Color preference",
      question: "Which color do you prefer?",
      options: [
        { label: "Red", description: "Choose the color red", value: "red" },
        { label: "Blue", description: "Blue", value: "blue" },
      ],
      allowCustomAnswer: true,
      required: false,
    },
  ];

  // regression: #20417 Droid answers were sent as a cancel; #23505 OMP header and question were swapped
  it.live.each([
    ...[
      { scenario: "OMP selected option", answers: { q0: "Approve" }, content: { q0: "Approve" } },
      {
        scenario: "OMP custom answer",
        answers: { q0: "Please wait" },
        content: { q0__other: "Please wait" },
      },
      // regression: #43335 a choice the schema leaves optional could not be skipped
      { scenario: "OMP skipped optional choice", answers: {}, content: {} },
    ].map((fixture) => ({
      ...fixture,
      settings: OMP_SETTINGS,
      schema: {
        type: "object",
        properties: {
          q0: {
            type: "string",
            title: "Approve this exact code-only commit?",
            description: "Safety-hook false positive",
            oneOf: [
              { const: "Approve", title: "Approve", description: "Commit the verified fix." },
              { const: "Hold", title: "Hold" },
            ],
            default: "Approve",
          },
          q0__other: { type: "string", title: "Other (type your own)" },
        },
      },
      questions: [
        {
          id: "q0",
          header: "Safety-hook false positive",
          question: "Approve this exact code-only commit?",
          options: [
            { label: "Approve", value: "Approve", description: "Commit the verified fix." },
            { label: "Hold", value: "Hold", description: "Hold" },
          ],
          required: false,
        },
      ],
      result: { action: "accept", content: fixture.content },
    })),
    {
      scenario: "OMP unrelated form uses generic mapping",
      settings: OMP_SETTINGS,
      schema: { type: "object", properties: { name: { type: "string" } } },
      questions: [
        {
          id: "name",
          header: "Question 1",
          question: "Your answer?",
          options: [],
          required: false,
        },
      ],
      answers: { name: "Ada" },
      result: { action: "accept", content: { name: "Ada" } },
    },
    {
      scenario: "preserves selected IDs and encodes custom answers",
      schema: droidSchema,
      questions: droidQuestions,
      answers: { question_1: "option_1", question_2: "Markdown" },
      result: {
        action: "accept",
        content: { question_1: "option_1", question_2: "other", question_2_other: "Markdown" },
      },
    },
    {
      scenario: "extracts the paired form for a local droid command",
      settings: DROID_LOCAL_SETTINGS,
      schema: droidSchema,
      questions: droidQuestions,
      answers: { question_1: "option_1", question_2: "Markdown" },
      result: {
        action: "accept",
        content: { question_1: "option_1", question_2: "other", question_2_other: "Markdown" },
      },
    },
    {
      scenario: "preserves selected labels and attachment paths in custom answers",
      schema: droidSchema,
      questions: droidQuestions,
      withAttachments: true,
      answers: {
        question_1: "option_1",
        question_2: "option_1\n\nAttached notes: keep this custom text",
      },
      result: (directory: string) => ({
        action: "accept",
        content: {
          question_1: "other",
          question_1_other: `Plain text\n\nAttached image "shot.png": ${JSON.stringify(NodePath.join(directory, "droid-shot.png"))}\nAttached file "spec.txt": ${JSON.stringify(NodePath.join(directory, "droid-spec.txt"))}`,
          question_2: "other",
          question_2_other: "option_1\n\nAttached notes: keep this custom text",
        },
      }),
    },
    {
      scenario: "cancels without accepting answers",
      schema: droidSchema,
      questions: droidQuestions,
      answers: undefined,
      result: { action: "cancel" },
    },
    {
      scenario: "falls back for an unrelated form",
      reopenRuntime: true,
      schema: { type: "object", properties: { name: { type: "string" } } },
      questions: [
        {
          id: "name",
          header: "Question 1",
          question: "Your answer?",
          options: [],
          required: false,
        },
      ],
      answers: { name: "Ada" },
      result: { action: "accept", content: { name: "Ada" } },
    },
    {
      scenario: "OpenCode keeps the selected option and hides the custom companion",
      settings: OPENCODE_SETTINGS,
      schema: openCodeSchema,
      questions: openCodeQuestions,
      answers: { q0: "blue" },
      result: { action: "accept", content: { q0: "blue" } },
    },
    {
      scenario: "OpenCode skipped optional choice",
      settings: OPENCODE_SETTINGS,
      schema: openCodeSchema,
      questions: openCodeQuestions,
      answers: {},
      result: { action: "accept", content: {} },
    },
    {
      scenario: "OpenCode required choice left unanswered is cancelled",
      settings: OPENCODE_SETTINGS,
      schema: { ...openCodeSchema, required: ["q0"] },
      questions: openCodeQuestions.map(({ required: _, ...question }) => question),
      answers: {},
      result: { action: "cancel" },
    },
    {
      scenario: "Devin allowOther choice accepts a typed answer",
      settings: DEVIN_SETTINGS,
      meta: { "cognition.ai/allowOther": true },
      schema: {
        type: "object",
        properties: {
          q0: {
            type: "string",
            title: "Fruit",
            description: "Which fruit?",
            oneOf: [
              { const: "Apple", title: "Apple" },
              { const: "Banana", title: "Banana" },
            ],
          },
        },
        required: ["q0"],
      },
      questions: [
        {
          id: "q0",
          header: "Fruit",
          question: "Which fruit?",
          options: [
            { label: "Apple", description: "Apple", value: "Apple" },
            { label: "Banana", description: "Banana", value: "Banana" },
          ],
        },
      ],
      answers: { q0: "Mango" },
      result: { action: "accept", content: { q0: "Mango" } },
    },
  ])("Registry elicitation $scenario", (fixture) => {
    const { schema, questions, answers, result } = fixture;
    const withAttachments = "withAttachments" in fixture && fixture.withAttachments;
    const settings = "settings" in fixture ? fixture.settings : DROID_SETTINGS;
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-registry-form-" });
      const expectedResult = typeof result === "function" ? result(directory) : result;
      let preparedAnswers: ProviderUserInputAnswers | undefined = answers;
      if (withAttachments && answers !== undefined) {
        yield* fileSystem.writeFileString(path.join(directory, "droid-shot.png"), "image");
        yield* fileSystem.writeFileString(path.join(directory, "droid-spec.txt"), "spec");
        preparedAnswers = yield* appendUserInputAttachmentPaths({
          answers,
          attachmentsDir: directory,
          attachmentsByQuestionId: {
            question_1: [
              {
                type: "image",
                id: "droid-shot",
                name: "shot.png",
                mimeType: "image/png",
                sizeBytes: 5,
              },
              {
                type: "file",
                id: "droid-spec",
                name: "spec.txt",
                mimeType: "text/plain",
                sizeBytes: 4,
              },
            ],
          },
        });
      }
      const driver = ProviderDriverKind.make("acpRegistry");
      const transcript = yield* decodeAcpReplayTranscript(
        {
          provider: driver,
          protocol: "acp.ndjson-jsonrpc",
          version: "1",
          scenario: "droid-form",
          entries: [
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "initialize", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "initialize",
                result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] },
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
                result: { sessionId: "droid-session" },
              },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/prompt", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: {
                kind: "request",
                method: "elicitation/create",
                params: {
                  mode: "form",
                  sessionId: "droid-session",
                  message: "Your answer?",
                  requestedSchema: schema,
                  ...("meta" in fixture ? { _meta: fixture.meta } : {}),
                },
              },
            },
            {
              type: "expect_outbound",
              frame: {
                kind: "response",
                method: "elicitation/create",
                result: expectedResult,
              },
            },
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "session/prompt",
                result: { stopReason: "end_turn" },
              },
            },
            { type: "runtime_exit", status: "success" },
          ],
        },
        driver,
      );
      const instanceId = ProviderInstanceId.make("droid-form-test");
      const runElicitation = (ordinal: number) =>
        Effect.gen(function* () {
          const adapter = yield* makeAcpRegistryAdapterV2({
            instanceId,
            selfInvocation: yield* resolveSelfInvocation(),
            settings,
            environment: {},
            makeRuntime: makeAcpReplayRuntime({
              transcript,
              statusPath: path.join(directory, `status-${ordinal}.json`),
              fileSystem,
              scriptPath: yield* bundledReplayAgentPath,
              childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            }),
          }).pipe(
            Effect.provide(
              Layer.succeed(
                AcpRegistryCatalog,
                AcpRegistryCatalog.of({
                  search: () => Effect.die("runtime is injected"),
                  prepare: () => Effect.die("runtime is injected"),
                  refreshIndex: () => Effect.die("runtime is injected"),
                  invalidateIndex: () => Effect.die("runtime is injected"),
                  inspect: () => Effect.die("runtime is injected"),
                  resolve: () => Effect.die("runtime is injected"),
                  uninstallManagedBinary: () => Effect.die("runtime is injected"),
                }),
              ),
            ),
          );
          const threadId = ThreadId.make("registry-form-thread");
          const modelSelection = { instanceId, model: "default" } as const;
          const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: directory,
          });
          const runtime = yield* adapter.openSession({
            threadId,
            modelSelection,
            runtimePolicy,
            providerSessionId: ProviderSessionId.make(`droid-form-session-${ordinal}`),
          });
          const providerThread = yield* runtime.ensureThread({
            threadId,
            modelSelection,
            runtimePolicy,
          });
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              ordinal,
              now: yield* DateTime.now,
            }),
          );
          const item = Option.getOrThrow(
            yield* runtime.events.pipe(
              Stream.filter(
                (event) =>
                  event.type === "turn_item.updated" &&
                  event.turnItem.type === "user_input_request",
              ),
              Stream.runHead,
            ),
          );
          if (item.type !== "turn_item.updated" || item.turnItem.type !== "user_input_request")
            return yield* Effect.die("Expected a user input question");
          assert.deepEqual(item.turnItem.questions, questions);
          yield* runtime.respondToRuntimeRequest({
            requestId: item.turnItem.requestId,
            ...(preparedAnswers === undefined ? {} : { answers: preparedAnswers }),
          });
          const terminal = yield* runtime.events.pipe(
            Stream.filter((event) => event.type === "turn.terminal"),
            Stream.runHead,
          );
          assert.equal(Option.getOrThrow(terminal).status, "completed");
          return {
            nativeSessionId: providerThread.nativeThreadRef?.nativeId,
            itemId: item.turnItem.id,
            nodeId: item.turnItem.nodeId,
          };
        }).pipe(Effect.scoped);
      const first = yield* runElicitation(1);
      if ("reopenRuntime" in fixture && fixture.reopenRuntime) {
        const reopened = yield* runElicitation(2);
        assert.equal(first.nativeSessionId, "droid-session");
        assert.equal(reopened.nativeSessionId, first.nativeSessionId);
        assert.notEqual(reopened.itemId, first.itemId);
        assert.notEqual(reopened.nodeId, first.nodeId);
      }
    }).pipe(Effect.provide(layerTest));
  });

  it.live.each(["failed", "recovered", "cancelled"] as const)(
    "projects Mistral retry notices and their %s outcome",
    (outcome) =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make(`vibe-retry-${outcome}`);
        const threadId = ThreadId.make(`thread-vibe-retry-${outcome}`);
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          flavor: {
            driver: ProviderDriverKind.make("acpRegistry"),
            capabilities: AcpProviderCapabilitiesV2,
            registerExtensions: registerMistralVibeAcpExtensions,
            promptFailure: (cause) => acpRegistryPromptFailure("mistral-vibe", cause),
            makeRuntime: makeMockRuntime({
              childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
              mockAgentPath: yield* bundledMockAgentPath,
              environment: { ONICODE_ACP_VIBE_RETRY_OUTCOME: outcome },
            }),
          },
        });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(`session-vibe-retry-${outcome}`),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
          }),
        );
        const events = yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        );
        const retries = events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "error"
            ? [event.turnItem]
            : [],
        );
        const running = retries.filter((item) => item.status === "running");
        assert.deepEqual(
          running.map((item) => item.retry?.attempt),
          [1, 2],
        );
        assert.equal(new Set(retries.map((item) => item.id)).size, 1);
        assert.include(running[0]!.failure.message, "Rate limit reached");
        assert.notInclude(running[0]!.failure.message, "private-key");
        const terminal = events.find((event) => event.type === "turn.terminal");
        assert.isDefined(terminal);
        if (terminal?.type !== "turn.terminal") return yield* Effect.die("Missing terminal");
        if (outcome === "failed") {
          assert.equal(terminal.status, "failed");
          assert.equal(terminal.failure?.class, "usage_limit");
          assert.include(terminal.failure?.message ?? "", "Rate limit exceeded for mistral");
          if (terminal.status === "failed") assert.equal(terminal.retry?.attempt, 2);
        } else if (outcome === "cancelled") {
          assert.equal(terminal.status, "cancelled");
          assert.equal(retries.at(-1)?.status, "cancelled");
          assert.equal(retries.at(-1)?.title, "Provider retry stopped");
        } else {
          assert.equal(terminal.status, "completed");
          assert.equal(retries.at(-1)?.status, "completed");
          assert.equal(retries.at(-1)?.title, "Provider recovered");
        }
      }).pipe(Effect.provide(layerTest)),
  );

  it.live.each([
    [false, "/compact"],
    [true, "/compact"],
    // Preservation instructions still compact, so the next turn re-sends the instructions.
    [false, "/compact keep the plan"],
  ] as const)(
    "sends a %s protocol-compaction %s prompt and records the compaction",
    ([structured, command]) =>
      Effect.gen(function* () {
        const harness = yield* makeAdvertisedCompactionHarness({
          ONICODE_ACP_AVAILABLE_COMMANDS: "compact,plan",
          ONICODE_ACP_COMPACTION_PROMPT_ORDINALS: structured ? "1" : "",
        });
        const compacted = yield* command === "/compact"
          ? harness.compact()
          : harness.start(command);
        assert.isTrue(Exit.isSuccess(compacted));
        assert.deepEqual(yield* harness.nextPromptTexts(), [{ type: "text", text: command }]);
        const events = yield* harness.runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        );
        assert.isTrue(
          events.some(
            (event) =>
              event.type === "provider_thread.updated" &&
              event.providerThread.contextUsage === null,
          ),
        );
        assert.isTrue(
          events.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "compaction" &&
              event.turnItem.status === "completed" &&
              event.turnItem.title === (structured ? "Compact context" : "Context compacted"),
          ),
        );
        assert.lengthOf(
          events.filter(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "compaction" &&
              event.turnItem.status === "completed",
          ),
          1,
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "settles in-progress compaction items with failure and stop titles when a turn ends",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        const instanceId = ProviderInstanceId.make("acp-compaction-settlement");
        const threadId = ThreadId.make("thread-acp-compaction-settlement");
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let notify: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        let turnOrdinal = 0;
        const stopCompactionStarted = yield* Deferred.make<void>();
        const stopPromptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    notify = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                cancel: Deferred.succeed(stopPromptGate, { stopReason: "cancelled" }).pipe(
                  Effect.asVoid,
                ),
                prompt: () =>
                  Effect.gen(function* () {
                    turnOrdinal += 1;
                    if (turnOrdinal === 1) {
                      yield* notify!({
                        sessionId: "mock-session-1",
                        update: {
                          sessionUpdate: "compaction_update",
                          compactionId: "c-fail",
                          status: "in_progress",
                        },
                      });
                      return yield* new EffectAcpErrors.AcpRequestError({
                        method: "session/prompt",
                        code: -32603,
                        errorMessage: "compaction failed",
                      });
                    }
                    yield* notify!({
                      sessionId: "mock-session-1",
                      update: {
                        sessionUpdate: "compaction_update",
                        compactionId: "c-stop",
                        status: "in_progress",
                      },
                    });
                    yield* Deferred.succeed(stopCompactionStarted, undefined);
                    return yield* Deferred.await(stopPromptGate);
                  }),
              }),
            }),
          },
        });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-compaction-settlement"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;

        yield* runtime.startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 1 }),
        );
        const failedEvents = Array.from(
          yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
          ),
        );
        const failedCompaction = failedEvents.findLast(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "compaction" &&
            event.turnItem.nativeItemRef?.nativeId === "acp-compaction:c-fail",
        );
        assert.equal(
          failedCompaction?.type === "turn_item.updated" ? failedCompaction.turnItem.status : null,
          "failed",
        );
        assert.equal(
          failedCompaction?.type === "turn_item.updated" ? failedCompaction.turnItem.title : null,
          "Context compaction failed",
        );
        assert.isNotNull(
          failedCompaction?.type === "turn_item.updated"
            ? failedCompaction.turnItem.completedAt
            : null,
        );

        yield* runtime.startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 2 }),
        );
        yield* Deferred.await(stopCompactionStarted);
        yield* runtime.interruptTurn({
          providerThread,
          providerTurnId: idAllocator.derive.providerTurn({
            driver: ACP_TEST_DRIVER,
            nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
          }),
        });
        const stoppedEvents = Array.from(
          yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
          ),
        );
        const stoppedCompaction = stoppedEvents.findLast(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "compaction" &&
            event.turnItem.nativeItemRef?.nativeId === "acp-compaction:c-stop",
        );
        assert.equal(
          stoppedCompaction?.type === "turn_item.updated"
            ? stoppedCompaction.turnItem.status
            : null,
          "interrupted",
        );
        assert.equal(
          stoppedCompaction?.type === "turn_item.updated" ? stoppedCompaction.turnItem.title : null,
          "Context compaction stopped",
        );
        assert.isNotNull(
          stoppedCompaction?.type === "turn_item.updated"
            ? stoppedCompaction.turnItem.completedAt
            : null,
        );
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("runs as a command only what the active session advertises", () =>
    Effect.gen(function* () {
      const { runtime } = yield* makeAdvertisedCompactionHarness({
        ONICODE_ACP_AVAILABLE_COMMANDS: "plan",
      });
      const runs = (text: string) =>
        runtime.runsAsNativeCommand!({ text, attachments: [] }, { cwd: null });
      assert.isTrue(runs("/Plan the release"));
      assert.isFalse(runs("/review the diff"));
      assert.isTrue(runs("/compact"), "the adapter compacts the session itself");
      // History met an earlier list: a past `/review` turn stays one that held its context.
      assert.isTrue(runtime.runsAsNativeCommand!({ text: "/review the diff", attachments: [] }));
    }).pipe(Effect.provide(layerTest)),
  );

  // Only refusals that leave the session usable mark a start as refused before its prompt. A setup
  // step other than the model can fail because the session is gone.

  // regression: #21499 turns blocked only on Onicode thread waits must show as waiting

  const textChunk = (
    sessionUpdate: "agent_message_chunk" | "agent_thought_chunk",
    messageId: string | undefined,
    text: string,
  ) => ({
    sessionUpdate,
    ...(messageId === undefined ? {} : { messageId }),
    content: { type: "text" as const, text },
  });
  const answer = (messageId: string | undefined, text: string) =>
    textChunk("agent_message_chunk", messageId, text);
  type ScriptedTextStep = EffectAcpSchema.SessionUpdate | { readonly advance: Duration.Input };

  const runScriptedTextTurn = Effect.fnUntraced(function* (steps: ReadonlyArray<ScriptedTextStep>) {
    type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
    let handler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
    const instanceId = ProviderInstanceId.make("acp-named-text-resume");
    const adapter = yield* makeAcpAdapterV2({
      instanceId,
      selfInvocation: yield* resolveSelfInvocation(),
      flavor: {
        driver: ACP_TEST_DRIVER,
        capabilities: AcpProviderCapabilitiesV2,
        makeRuntime: makeMockRuntime({
          childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
          mockAgentPath: yield* bundledMockAgentPath,
          wrapRuntime: (runtime) => ({
            ...runtime,
            handleSessionUpdate: (next) =>
              Effect.sync(() => {
                handler = next;
              }).pipe(Effect.andThen(runtime.handleSessionUpdate(next))),
            prompt: () =>
              Effect.gen(function* () {
                assert.isDefined(handler);
                for (const step of steps) {
                  if ("advance" in step) yield* TestClock.adjust(step.advance);
                  else yield* handler!({ sessionId: "mock-session-1", update: step });
                }
                return { stopReason: "end_turn" as const };
              }),
          }),
        }),
      },
    });
    const threadId = ThreadId.make("thread-acp-named-text-resume");
    const modelSelection = { instanceId, model: "default" };
    const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: process.cwd(),
    });
    const runtime = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make("session-acp-named-text-resume"),
      modelSelection,
      runtimePolicy,
    });
    const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
    yield* runtime.startTurn(
      makeTurnInput({
        threadId,
        providerThread,
        instanceId,
        runtimePolicy,
        now: yield* DateTime.now,
        ordinal: 1,
      }),
    );
    return yield* runtime.events.pipe(
      Stream.takeUntil((event) => event.type === "turn.terminal"),
      Stream.runCollect,
    );
  });

  it.effect.each([
    {
      label: "a brand-new interleaved tool call arrives mid-inline-code token",
      steps: [
        answer(undefined, "Check permissions (bootstrap `umask 027` app `0750` & keyring `0"),
        {
          sessionUpdate: "tool_call",
          toolCallId: "interleaved-cmd-1",
          title: "ls -la ./config",
          kind: "execute",
          status: "in_progress",
          rawInput: { command: "ls -la ./config" },
        },
        answer(undefined, "640`, OpenSSH `01-` ordering + `sshd -T`)."),
      ],
      expectedAssistants: [
        "Check permissions (bootstrap `umask 027` app `0750` & keyring `0640`, OpenSSH `01-` ordering + `sshd -T`).",
      ],
    },
    {
      label: "an already-tracked background tool reports progress and completion mid-answer",
      steps: [
        {
          sessionUpdate: "tool_call",
          toolCallId: "bg-1",
          title: "sleep 3 && echo done",
          kind: "execute",
          status: "in_progress",
          rawInput: { command: "sleep 3 && echo done" },
        },
        answer(undefined, "First sentence done."),
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "bg-1",
          status: "in_progress",
          rawOutput: { stdout: "." },
        },
        answer(undefined, " Second sentence "),
        {
          sessionUpdate: "tool_call_content_chunk",
          toolCallId: "bg-1",
          content: { type: "content", content: { type: "text", text: "more" } },
        },
        answer(undefined, "continues cleanly."),
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "bg-1",
          status: "completed",
          rawOutput: { stdout: "done" },
        },
        answer(undefined, " Final tail."),
      ],
      expectedAssistants: ["First sentence done. Second sentence continues cleanly. Final tail."],
    },
    {
      label: "a preamble with trailing whitespace precedes a sequential tool call and reply",
      steps: [
        answer(undefined, "Let me check the config file. "),
        {
          sessionUpdate: "tool_call",
          toolCallId: "seq-ws",
          title: "Read config.json",
          kind: "read",
          status: "in_progress",
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "seq-ws",
          status: "completed",
        },
        answer(undefined, "Found the issue."),
      ],
      expectedAssistants: ["Let me check the config file. ", "Found the issue."],
    },
    {
      label: "a preamble containing an unpaired ** precedes a sequential tool call and reply",
      steps: [
        answer(undefined, "I'll search **/*.ts for usages."),
        {
          sessionUpdate: "tool_call",
          toolCallId: "seq-glob",
          title: "Read **/*.ts",
          kind: "read",
          status: "in_progress",
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "seq-glob",
          status: "completed",
        },
        answer(undefined, "Found 3 usages."),
      ],
      expectedAssistants: ["I'll search **/*.ts for usages.", "Found 3 usages."],
    },
    {
      label: "a clean preamble precedes a sequential tool call and follow-up reply",
      steps: [
        answer(undefined, "Let me check the config file."),
        {
          sessionUpdate: "tool_call",
          toolCallId: "seq-1",
          title: "Read config.json",
          kind: "read",
          status: "in_progress",
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "seq-1",
          status: "completed",
        },
        answer(undefined, "The config looks good."),
      ],
      expectedAssistants: ["Let me check the config file.", "The config looks good."],
    },
    {
      label: "a terse preamble without punctuation precedes a tool call and fresh reply",
      steps: [
        answer(undefined, "Checking"),
        {
          sessionUpdate: "tool_call",
          toolCallId: "seq-2",
          title: "Read config.json",
          kind: "read",
          status: "in_progress",
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "seq-2",
          status: "completed",
        },
        answer(undefined, "Found the issue."),
      ],
      expectedAssistants: ["Checking", "Found the issue."],
    },
    {
      label: "a terse unnamed preamble precedes a tool call and an identified reply",
      steps: [
        answer(undefined, "Checking"),
        {
          sessionUpdate: "tool_call",
          toolCallId: "seq-3",
          title: "Read config.json",
          kind: "read",
          status: "in_progress",
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "seq-3",
          status: "completed",
        },
        answer("reply-1", "Found the issue."),
      ],
      expectedAssistants: ["Checking", "Found the issue."],
    },
    {
      label: "a terse preamble precedes a tool call and a lowercase reply",
      steps: [
        answer(undefined, "Checking"),
        {
          sessionUpdate: "tool_call",
          toolCallId: "seq-lower",
          title: "Read config.json",
          kind: "read",
          status: "in_progress",
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "seq-lower",
          status: "completed",
        },
        answer(undefined, "found the issue."),
      ],
      expectedAssistants: ["Checking", "found the issue."],
    },
    {
      label: "a preamble without punctuation precedes a tool call and a digit-led reply",
      steps: [
        answer(undefined, "Running the tests"),
        {
          sessionUpdate: "tool_call",
          toolCallId: "seq-digit",
          title: "Read config.json",
          kind: "read",
          status: "in_progress",
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "seq-digit",
          status: "completed",
        },
        answer(undefined, "2 tests failed."),
      ],
      expectedAssistants: ["Running the tests", "2 tests failed."],
    },
    {
      label: "a preamble without punctuation precedes a still-running tool and a reply",
      steps: [
        answer(undefined, "Let me start the dev server with `vp run dev`"),
        {
          sessionUpdate: "tool_call",
          toolCallId: "seq-running",
          title: "vp run dev",
          kind: "execute",
          status: "in_progress",
          rawInput: { command: "vp run dev" },
        },
        answer(undefined, "The server is starting in the background."),
      ],
      expectedAssistants: [
        "Let me start the dev server with `vp run dev`",
        "The server is starting in the background.",
      ],
    },
  ] satisfies ReadonlyArray<{
    readonly label: string;
    readonly steps: ReadonlyArray<ScriptedTextStep>;
    readonly expectedAssistants: ReadonlyArray<string>;
  }>)("preserves unnamed ACP assistant streams when $label", ({ steps, expectedAssistants }) =>
    Effect.gen(function* () {
      const events = yield* runScriptedTextTurn(steps);
      const latestById = new Map<string, OrchestrationV2TurnItem>();
      for (const event of events) {
        if (event.type !== "turn_item.updated") continue;
        latestById.set(String(event.turnItem.id), event.turnItem);
      }
      const ordered = [...latestById.values()].toSorted((a, b) => a.ordinal - b.ordinal);
      const assistants = ordered.flatMap((item) =>
        item.type === "assistant_message" ? [item] : [],
      );
      assert.deepEqual(
        assistants.map((item) => item.text),
        expectedAssistants,
      );
      for (const item of assistants) {
        assert.equal(item.status, "completed");
      }
      if (expectedAssistants.length === 2) {
        const tool = ordered.find(
          (item) => item.type === "dynamic_tool" || item.type === "command_execution",
        );
        assert.isDefined(tool);
        assert.isBelow(assistants[0]!.ordinal, tool!.ordinal);
        assert.isBelow(tool!.ordinal, assistants[1]!.ordinal);
      }
    }).pipe(Effect.provide(layerTest)),
  );

  // Adoption either reaches the adapter after openSession configured the
  // provisional setup, or before it, so openSession configures the adopted one.

  it.live("reports the launch step while a replacement session starts its agent", () =>
    Effect.gen(function* () {
      const opened = yield* openRelaunchSession("replacement-launch");
      yield* opened.runtime.ensureThread({
        threadId: ThreadId.make("thread-acp-replacement-launch-next"),
        modelSelection: opened.modelSelection,
        runtimePolicy: opened.runtimePolicy,
        existingProviderThread: { ...opened.providerThread, nativeThreadRef: null },
        forceNewNativeThread: true,
      });
      assert.deepEqual(opened.phasesAtLaunch, [undefined, "launch"]);
      assert.isUndefined(opened.runtime.providerSession.startupPhase);
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("relaunches the agent on the next turn after a stop interrupts its relaunch", () =>
    Effect.gen(function* () {
      const relaunchStarting = yield* Deferred.make<void>();
      const opened = yield* openRelaunchSession("interrupted-relaunch", {
        wrapRuntime: (runtime, runtimeOrdinal) =>
          runtimeOrdinal === 2
            ? {
                ...runtime,
                start: () =>
                  Deferred.succeed(relaunchStarting, undefined).pipe(Effect.andThen(Effect.never)),
              }
            : runtime,
      });
      yield* opened.terminate(1);
      const relaunch = yield* Effect.forkChild(
        opened.runtime.startTurn(yield* opened.turnInput(1)),
      );
      yield* Deferred.await(relaunchStarting);
      yield* Fiber.interrupt(relaunch);
      // The stopped agent never opened the thread, so the next send launches another.
      assert.equal(opened.runtime.providerSession.startupPhase, "launch");

      yield* opened.runtime.startTurn(yield* opened.turnInput(2));
      yield* opened.runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runDrain,
      );
      assert.lengthOf(opened.runtimeInputs, 3);
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("keeps the fallback session when its agent exits before a failed load is reported", () =>
    Effect.gen(function* () {
      const opened = yield* openRelaunchSession(
        "fallback-agent-exit",
        {
          environment: (runtimeOrdinal) =>
            runtimeOrdinal === 1 ? { ONICODE_ACP_FAIL_LOAD_SESSION: "1" } : {},
        },
        "stale-session",
      );
      const staleThread: OrchestrationV2ProviderThread = {
        ...opened.providerThread,
        nativeMetadata: null,
        nativeThreadRef: { driver: ACP_TEST_DRIVER, nativeId: "stale-session", strength: "strong" },
      };
      yield* opened.terminate(2);
      yield* opened.runtime
        .resumeThread({
          providerThread: staleThread,
          modelSelection: opened.modelSelection,
          runtimePolicy: opened.runtimePolicy,
        })
        .pipe(Effect.flip);
      assert.lengthOf(opened.runtimeInputs, 2, "a session that failed to load launches no agent");
      // Recovery keeps the fallback session, whose next send relaunches its agent.
      const recovered = yield* opened.runtime.ensureThread({
        threadId: opened.threadId,
        modelSelection: opened.modelSelection,
        runtimePolicy: opened.runtimePolicy,
      });
      assert.equal(
        recovered.nativeThreadRef?.nativeId,
        opened.providerThread.nativeThreadRef?.nativeId,
      );
      assert.equal(opened.runtime.providerSession.startupPhase, "launch");
    }).pipe(Effect.provide(layerTest)),
  );

  it.live.each([
    { operation: "snapshot read", method: "session/load" },
    { operation: "fork", method: "session/fork" },
  ] as const)("keeps the launch step when a $operation fails on a relaunched agent", ({ method }) =>
    Effect.gen(function* () {
      let session: { readonly providerSession: { readonly startupPhase?: string } } | undefined;
      const phasesAtStart: Array<string | undefined> = [];
      const failStart = () =>
        Effect.suspend(() => {
          phasesAtStart.push(session?.providerSession.startupPhase);
          return Effect.fail(
            new EffectAcpErrors.AcpRequestError({
              code: -32603,
              errorMessage: "Injected failure",
              method,
            }),
          );
        });
      const opened = yield* openRelaunchSession(`${method.replace("/", "-")}-relaunch`, {
        environment: method === "session/fork" ? { ONICODE_ACP_SESSION_LIFECYCLE: "1" } : {},
        wrapRuntime: (runtime, runtimeOrdinal) =>
          runtimeOrdinal !== 2
            ? runtime
            : method === "session/load"
              ? { ...runtime, loadSession: failStart }
              : { ...runtime, forkSession: failStart },
      });
      session = opened.runtime;
      yield* opened.terminate(1);
      if (method === "session/load") {
        yield* Effect.flip(
          opened.runtime.readThreadSnapshot({ providerThread: opened.providerThread }),
        );
      } else {
        yield* Effect.flip(
          opened.runtime.forkThread({
            sourceProviderThread: opened.providerThread,
            targetThreadId: ThreadId.make("thread-acp-fork-relaunch-target"),
          }),
        );
      }
      // The lazy start runs inside this call, so the agent is still launching there.
      assert.deepEqual(phasesAtStart, ["launch"]);
      // It opened no session, so the next send still launches one.
      assert.equal(opened.runtime.providerSession.startupPhase, "launch");
    }).pipe(Effect.provide(layerTest)),
  );

  it.live.each([
    { operation: "turn", method: "start" },
    { operation: "snapshot read", method: "loadSession" },
    { operation: "fork", method: "forkSession" },
  ] as const)(
    "relaunches again when a relaunched agent exits once its $operation answers",
    ({ operation, method }) =>
      Effect.gen(function* () {
        let exitRelaunched: Effect.Effect<void> = Effect.void;
        const opened = yield* openRelaunchSession(`exit-after-${method}`, {
          environment: method === "forkSession" ? { ONICODE_ACP_SESSION_LIFECYCLE: "1" } : {},
          wrapRuntime: (runtime, runtimeOrdinal) => {
            if (runtimeOrdinal !== 2) return runtime;
            const exitAfter = <A, E, R>(answered: Effect.Effect<A, E, R>) =>
              answered.pipe(Effect.tap(() => exitRelaunched));
            return method === "start"
              ? { ...runtime, start: () => exitAfter(runtime.start()) }
              : method === "loadSession"
                ? { ...runtime, loadSession: (...args) => exitAfter(runtime.loadSession(...args)) }
                : { ...runtime, forkSession: (...args) => exitAfter(runtime.forkSession(...args)) };
          },
        });
        exitRelaunched = Effect.suspend(() => opened.terminate(2));
        const runTurn = (ordinal: number) =>
          Effect.gen(function* () {
            yield* opened.runtime.startTurn(yield* opened.turnInput(ordinal));
            yield* opened.runtime.events.pipe(
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runDrain,
            );
          });
        yield* opened.terminate(1);
        if (operation === "turn") {
          yield* runTurn(1);
        } else if (operation === "snapshot read") {
          yield* opened.runtime.readThreadSnapshot({ providerThread: opened.providerThread });
        } else {
          yield* opened.runtime.forkThread({
            sourceProviderThread: opened.providerThread,
            targetThreadId: ThreadId.make(`thread-acp-exit-after-${method}-target`),
          });
        }
        assert.lengthOf(opened.runtimeInputs, 2);
        // The relaunched agent is gone, so the next send launches a third one.
        yield* runTurn(2);
        assert.lengthOf(opened.runtimeInputs, 3);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("ends a running Onicode MCP tool call when its session closes mid-prompt", () =>
    Effect.gen(function* () {
      const sessionScope = yield* Scope.make();
      const harness = yield* makePromptInactivityHarness({
        sessionScope,
        environment: () => ({ ONICODE_ACP_EMIT_TRACKED_TOOL_CALL_KIND_THEN_HANG: "other" }),
      });
      const trackedToolStatus = (event: ProviderAdapter.ProviderAdapterV2Event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.nativeItemRef?.nativeId === "tracked-tool-call"
          ? event.turnItem.status
          : undefined;
      yield* harness.startTurn(1);
      yield* harness.runtime.events.pipe(
        Stream.filter((event) => trackedToolStatus(event) !== undefined),
        Stream.runHead,
      );
      // oni_worktree_handoff releases the live session while its own tool call is open.
      yield* Scope.close(sessionScope, Exit.void);
      // The event queue outlives the session; only events emitted by the close remain.
      const after = yield* harness.runtime.events.pipe(
        Stream.filter((event) => trackedToolStatus(event) !== undefined),
        Stream.map(trackedToolStatus),
        Stream.takeUntil((status) => status !== "pending" && status !== "running"),
        Stream.runCollect,
        Effect.map((collected) => Array.from(collected)),
        Effect.timeoutOption("1 second"),
        Effect.forkChild,
      );
      yield* TestClock.adjust("1 second");
      const statuses = Option.getOrElse(yield* Fiber.join(after), () => []);
      // regression: #39410 the handoff's tool call stayed running after the session closed.
      assert.include(["completed", "failed", "interrupted", "cancelled"], statuses.at(-1));
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("fails and retires an ACP agent that never answers session/fork", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const makeRuntime = makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        protocolEvents,
        environment: (runtimeOrdinal) =>
          runtimeOrdinal <= 2 ? { ONICODE_ACP_HANG_FORK_SESSION: "1" } : {},
      });
      let runtimesClosed = 0;
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: (runtimeInput) =>
            Effect.addFinalizer(() =>
              Effect.sync(() => {
                runtimesClosed += 1;
              }),
            ).pipe(Effect.andThen(makeRuntime(runtimeInput))),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-unanswered-fork");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-unanswered-fork"),
        modelSelection,
        runtimePolicy,
      });
      const sourceProviderThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const forkInput = {
        sourceProviderThread,
        targetThreadId: ThreadId.make("thread-acp-unanswered-fork-target"),
      };

      const forkSent = Stream.fromQueue(protocolEvents).pipe(
        Stream.filter(
          (event) => event.direction === "outgoing" && rawProtocolMethod(event) === "session/fork",
        ),
        Stream.runHead,
      );
      const fork = yield* runtime.forkThread(forkInput).pipe(Effect.forkChild);
      yield* forkSent;
      yield* TestClock.adjust("90 seconds");
      assert.isTrue(Exit.isFailure(yield* Fiber.await(fork)));
      assert.equal(runtimesClosed, 1);

      // Stopping a fork the agent has not answered retires it too.
      const stopped = yield* runtime.forkThread(forkInput).pipe(Effect.forkChild);
      yield* forkSent;
      yield* Fiber.interrupt(stopped);
      assert.equal(runtimesClosed, 2);

      const forked = yield* runtime.forkThread(forkInput);
      assert.equal(forked.nativeThreadRef?.nativeId, "mock-session-1-fork");
    }).pipe(Effect.provide(layerTest)),
  );

  /**
   * A flavor that decides calls of one tool on Onicode's own card, as agy's push hooks and code
   * mode do; `threadAllow` adds code mode's "Allow <server> in this thread" option.
   */
  const claimingFlavor = (input: {
    readonly onicodeCalls: { count: number };
    readonly decisions: Array<string>;
    readonly threadAllow?: boolean;
  }) =>
    ({
      claimsPermission: (request: EffectAcpSchema.RequestPermissionRequest) =>
        request.toolCall.toolCallId === "tracked-tool-call",
      answerablePermissionOptions: (request: EffectAcpSchema.RequestPermissionRequest) =>
        request.toolCall.toolCallId === "tracked-tool-call"
          ? request.options.filter((option) => option.kind !== "allow_always")
          : request.options,
      approvalOptions: (request: EffectAcpSchema.RequestPermissionRequest) =>
        request.options.map((option) =>
          option.kind === "allow_once"
            ? { decision: "accept" as const, label: "Allow once" }
            : option.kind === "allow_always"
              ? { decision: "acceptForSession" as const, label: "Allow for this thread" }
              : { decision: "decline" as const, label: "Deny" },
        ),
      onicodePermission: () =>
        Effect.sync(() => {
          input.onicodeCalls.count += 1;
          return {
            _tag: "Ask" as const,
            card: {
              prompt: "Push tools and run this repository's hook file .husky/pre-push?",
              pushHooks: { branch: "tools", files: [".husky/pre-push"], commands: [] },
              ...(input.threadAllow === true
                ? {
                    extraOptions: [
                      {
                        decision: "acceptForSession" as const,
                        label: "Allow linear in this thread",
                      },
                    ],
                  }
                : {}),
            },
            onDecision: (decision: ProviderApprovalDecision) =>
              Effect.sync(() => void input.decisions.push(decision)),
          };
        }),
    }) satisfies Partial<AcpAdapterV2Flavor>;
  const claimedOptions = [
    { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
    { optionId: "allow-always", name: "Always allow", kind: "allow_always" },
    { optionId: "reject-once", name: "Reject", kind: "reject_once" },
  ] as const;

  it.effect.each([
    { case: "a stale client's", threadAllow: false },
    { case: "the card's thread allow", threadAllow: true },
  ] as const)(
    'asks a claimed request on Onicode\'s card; $case "this thread" answers allow_once',
    ({ threadAllow }) =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let requestPermission: Parameters<RuntimeService["handleRequestPermission"]>[0] | undefined;
        let createTerminal: Parameters<RuntimeService["handleCreateTerminal"]>[0] | undefined;
        let runtimeInput: AcpAdapterV2RuntimeInput | undefined;
        const makeRuntime = makeMockRuntime({
          childProcessSpawner,
          mockAgentPath,
          environment: { ONICODE_ACP_EMIT_TRACKED_TOOL_CALL_KIND_THEN_HANG: "execute" },
          wrapRuntime: (runtime) => ({
            ...runtime,
            handleRequestPermission: (handler) =>
              Effect.sync(() => {
                requestPermission = handler;
              }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
            handleCreateTerminal: (handler) =>
              Effect.sync(() => {
                createTerminal = handler;
              }).pipe(Effect.andThen(runtime.handleCreateTerminal(handler))),
          }),
        });
        const onicodeCalls = { count: 0 };
        const decisions: Array<string> = [];
        const instanceId = ProviderInstanceId.make("acp-test-claimed-permission");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            interruptPromptOnCancel: true,
            ...claimingFlavor({ onicodeCalls, decisions, threadAllow }),
            makeRuntime: (input) =>
              Effect.sync(() => {
                runtimeInput = input;
              }).pipe(Effect.andThen(makeRuntime(input))),
          },
          selfInvocation,
          clientTerminals: {},
        });
        const threadId = ThreadId.make("thread-acp-claimed-permission");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-claimed-permission"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const turnFiber = yield* runtime
          .startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
            }),
          )
          .pipe(Effect.forkScoped);
        if (requestPermission === undefined || createTerminal === undefined) {
          return yield* Effect.die("ACP runtime must register permission and terminal handlers");
        }
        yield* runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId === "tracked-tool-call",
          ),
          Stream.runHead,
        );

        const permissionFiber = yield* requestPermission(
          {
            sessionId: "mock-session-1",
            toolCall: {
              toolCallId: "tracked-tool-call",
              title: "Run pull_request_create?",
              kind: "execute",
            },
            options: claimedOptions,
          },
          { requestId: "claimed-permission-request", method: "session/request_permission" },
        ).pipe(Effect.forkScoped);
        const approvalEvent = Option.getOrThrow(
          yield* runtime.events.pipe(
            Stream.filter(
              (event) =>
                event.type === "turn_item.updated" && event.turnItem.type === "approval_request",
            ),
            Stream.runHead,
          ),
        );
        if (
          approvalEvent.type !== "turn_item.updated" ||
          approvalEvent.turnItem.type !== "approval_request" ||
          approvalEvent.turnItem.providerTurnId === null
        ) {
          return yield* Effect.die("Expected an ACP approval request");
        }
        const approval = approvalEvent.turnItem;
        const providerTurnId = approvalEvent.turnItem.providerTurnId;
        assert.deepEqual(
          {
            requestKind: approval.requestKind,
            prompt: approval.prompt,
            pushHooks: approval.pushHooks,
            decisions: approval.options?.map((option) => option.decision),
          },
          {
            requestKind: "permission",
            prompt: "Push tools and run this repository's hook file .husky/pre-push?",
            pushHooks: { branch: "tools", files: [".husky/pre-push"], commands: [] },
            decisions: threadAllow
              ? ["accept", "acceptForSession", "decline"]
              : ["accept", "decline"],
          },
        );
        // Either way agy hears allow_once; only an offered thread allow reaches the flavor as one.
        const responseFiber = yield* runtime
          .respondToRuntimeRequest({ requestId: approval.requestId, decision: "acceptForSession" })
          .pipe(Effect.forkScoped);
        assert.deepEqual((yield* Fiber.join(permissionFiber)).outcome, {
          outcome: "selected",
          optionId: "allow-once",
        });
        if (runtimeInput?.onOutgoingResponse === undefined) {
          return yield* Effect.die("ACP runtime must expose native response acknowledgements");
        }
        yield* runtimeInput.onOutgoingResponse("claimed-permission-request");
        yield* Fiber.join(responseFiber);
        assert.deepEqual(
          { onicodeCalls: onicodeCalls.count, decisions },
          {
            onicodeCalls: 1,
            decisions: [threadAllow ? "acceptForSession" : "accept"],
          },
        );
        // A card whose wait ends unanswered still reports an answer, so its metrics close.
        const abandonedFiber = yield* requestPermission(
          {
            sessionId: "mock-session-1",
            toolCall: {
              toolCallId: "tracked-tool-call",
              title: "Run pull_request_create?",
              kind: "execute",
            },
            options: claimedOptions,
          },
          { requestId: "claimed-permission-abandoned", method: "session/request_permission" },
        ).pipe(Effect.forkScoped);
        yield* runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "approval_request" &&
              event.turnItem.requestId !== approval.requestId,
          ),
          Stream.runHead,
        );
        yield* Fiber.interrupt(abandonedFiber);
        assert.deepEqual(decisions.slice(1), ["cancel"]);

        // Approving the execute-kind card did not approve commands for the turn.
        const terminalExit = yield* createTerminal(
          { sessionId: "mock-session-1", command: process.execPath, args: ["-e", ""] },
          { requestId: "claimed-permission-terminal", method: "terminal/create" },
        ).pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(terminalExit));

        yield* runtime.interruptTurn({ providerThread, providerTurnId });
        yield* Fiber.join(turnFiber);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("holds a claimed request for the agent's turn where the flavor follows its work", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let requestPermission: Parameters<RuntimeService["handleRequestPermission"]>[0] | undefined;
      let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const onicodeCalls = { count: 0 };
      const offered = yield* Deferred.make<void>();
      const instanceId = ProviderInstanceId.make("acp-test-claimed-permission-idle");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          followAgentWorkState: true,
          ...claimingFlavor({ onicodeCalls, decisions: [] }),
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleRequestPermission: (handler) =>
                Effect.sync(() => {
                  requestPermission = handler;
                }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdate = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              // The agent goes idle while its prompt RPC stays open, which ends the turn.
              prompt: () => Effect.never,
            }),
          }),
        },
        selfInvocation,
        continuationRequests: {
          offer: () => Deferred.succeed(offered, undefined).pipe(Effect.asVoid),
        },
      });
      const threadId = ThreadId.make("thread-acp-claimed-permission-idle");
      // Full access would allow the call at once; a claimed one is still Onicode's to decide.
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-claimed-idle"),
        modelSelection,
        runtimePolicy,
      });
      const terminal = yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      if (requestPermission === undefined || sessionUpdate === undefined) {
        return yield* Effect.die("ACP runtime must register its handlers");
      }
      yield* sessionUpdate({
        sessionId: "mock-session-1",
        update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "echo" } },
      });
      yield* sessionUpdate({
        sessionId: "mock-session-1",
        update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" },
      });
      yield* Fiber.join(terminal);

      yield* requestPermission(
        {
          sessionId: "mock-session-1",
          toolCall: {
            toolCallId: "tracked-tool-call",
            title: "Run pull_request_create?",
            kind: "execute",
          },
          options: claimedOptions,
        },
        { requestId: "claimed-idle-request", method: "session/request_permission" },
      ).pipe(Effect.forkScoped);
      // The request asked for a run to answer it in, and is not decided before that run starts.
      yield* Deferred.await(offered);
      assert.equal(onicodeCalls.count, 0);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("counts a running ACP agent for port discovery until its session closes", () =>
    Effect.gen(function* () {
      const host = yield* ProviderHost.ProviderHost;
      let running = 0;
      let tracked = 0;
      yield* Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        const instanceId = ProviderInstanceId.make("acp-test-port-discovery");
        const threadId = ThreadId.make("thread-acp-port-discovery");
        const replacementThreadId = ThreadId.make("thread-acp-port-discovery-next");
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        for (const id of [threadId, replacementThreadId]) {
          yield* mcpSessions.set({
            environmentId: EnvironmentId.make("environment-acp-port-discovery"),
            threadId: id,
            providerSessionId: `mcp-session-${id}`,
            providerInstanceId: instanceId,
            endpoint: "http://127.0.0.1:43125/mcp",
            authorizationHeader: "Bearer port-discovery-token",
            browserToolsAvailable: false,
          });
        }
        const runtimeInputs: Array<AcpAdapterV2RuntimeInput> = [];
        let failNextSpawn = false;
        const baseMakeRuntime = makeMockRuntime({ childProcessSpawner, mockAgentPath });
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: (runtimeInput) =>
              failNextSpawn
                ? Effect.sync(() => {
                    failNextSpawn = false;
                  }).pipe(
                    Effect.andThen(
                      Effect.fail(
                        new EffectAcpErrors.AcpTransportError({
                          detail: "Injected spawn failure",
                          cause: "test",
                        }),
                      ),
                    ),
                  )
                : Effect.sync(() => runtimeInputs.push(runtimeInput)).pipe(
                    Effect.andThen(baseMakeRuntime(runtimeInput)),
                  ),
          },
          selfInvocation,
        });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-port-discovery"),
          modelSelection,
          runtimePolicy,
        });
        const original = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
        assert.equal(running, 1);
        // A replacement runtime counts while it runs, and the one it replaced stops counting.
        const replacement = yield* runtime.ensureThread({
          threadId: replacementThreadId,
          modelSelection,
          runtimePolicy,
          existingProviderThread: { ...original, nativeThreadRef: null },
          forceNewNativeThread: true,
        });
        assert.deepEqual({ running, tracked }, { running: 1, tracked: 2 });
        // An agent that exits stops counting before anything restarts it.
        yield* runtimeInputs[1]!.onTermination!(
          new EffectAcpErrors.AcpTransportError({ detail: "Injected exit", cause: "test" }),
        );
        assert.equal(running, 0);
        // A restart that cannot spawn leaves no agent counted.
        failNextSpawn = true;
        const failedTurn = yield* runtime
          .startTurn(
            makeTurnInput({
              threadId: replacementThreadId,
              providerThread: replacement,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
            }),
          )
          .pipe(Effect.result);
        assert.equal(failedTurn._tag, "Failure");
        assert.equal(running, 0);
      }).pipe(
        Effect.scoped,
        Effect.provideService(ProviderHost.ProviderHost, {
          ...host,
          trackAgent: () => {
            running += 1;
            tracked += 1;
            return () => {
              running -= 1;
            };
          },
        }),
      );
      assert.equal(running, 0);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "resends Onicode notes after rollback when the previous session's prompt settles late",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let firstSessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        let promptCalls = 0;
        const firstPromptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const firstPromptCallbackDone = yield* Deferred.make<void>();
        const replacementPromptText = yield* Deferred.make<string>();
        const instanceId = ProviderInstanceId.make("acp-test-late-prompt-rollback");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          testHooks: {
            afterPromptCallback: () =>
              Deferred.succeed(firstPromptCallbackDone, undefined).pipe(Effect.asVoid),
          },
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            followAgentWorkState: true,
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    firstSessionUpdate = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: (payload, options) => {
                  promptCalls += 1;
                  if (promptCalls === 1) return Deferred.await(firstPromptGate);
                  return Deferred.succeed(
                    replacementPromptText,
                    payload.prompt
                      .flatMap((block) => (block.type === "text" ? [block.text] : []))
                      .join("\n"),
                  ).pipe(Effect.andThen(runtime.prompt(payload, options)));
                },
              }),
            }),
          },
          selfInvocation,
          continuationRequests: { offer: () => Effect.void },
        });
        const threadId = ThreadId.make("thread-acp-late-prompt-rollback");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-late-prompt-rollback"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
          }),
        );
        if (firstSessionUpdate === undefined) {
          return yield* Effect.die("the first runtime's session handler must be wired");
        }
        // The agent goes idle while its prompt RPC is still open, which ends the turn.
        yield* firstSessionUpdate({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "echo" } },
        });
        yield* firstSessionUpdate({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" },
        });
        while ((yield* Queue.take(events)).type !== "turn.terminal") {}

        const rolledBack = yield* runtime.rollbackThread({
          providerThread,
          providerThreadTurns: [],
          target: {
            type: "thread_start",
            checkpointId: CheckpointId.make("checkpoint-acp-late-prompt-rollback"),
            appRunOrdinal: 0,
          },
        });
        // The rolled-back session's prompt settles late. A successful result would record delivery
        // without the session generation check; a cancelled one never records it, so it proves nothing.
        // Its completion callback must finish before the next turn reads delivery state.
        yield* Deferred.succeed(firstPromptGate, { stopReason: "end_turn" });
        yield* Deferred.await(firstPromptCallbackDone);
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread: rolledBack.providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 2,
          }),
        );
        const replacementPrompt = yield* Deferred.await(replacementPromptText);
        assert.include(replacementPrompt, "Onicode interaction mode: Default");
        assert.include(replacementPrompt, "<runtime_info>");
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "replaces the ACP runtime when session/new fails on rollback without an exit callback",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        const instanceId = ProviderInstanceId.make("acp-test-rollback-new-session-fallback");
        let createdRuntimes = 0;
        let closedRuntimes = 0;
        let newSessionCalls = 0;
        let runtime3SessionId: string | undefined;
        const makeRuntime = makeMockRuntime({
          childProcessSpawner,
          mockAgentPath,
          wrapRuntime: (runtime, ordinal) => ({
            ...runtime,
            start: () =>
              ordinal === 2
                ? Effect.fail(
                    new EffectAcpErrors.AcpTransportError({
                      detail: "replacement start failed",
                      cause: "test",
                    }),
                  )
                : runtime.start().pipe(
                    Effect.tap((started) =>
                      Effect.sync(() => {
                        if (ordinal === 3) runtime3SessionId = started.sessionId;
                      }),
                    ),
                  ),
            newSession: (activationOptions) =>
              Effect.suspend(() => {
                newSessionCalls += 1;
                if (ordinal === 1) {
                  return Effect.fail(
                    new EffectAcpErrors.AcpTransportError({
                      detail: "session/new failed without onTermination",
                      cause: "test",
                    }),
                  );
                }
                return runtime.newSession(activationOptions);
              }),
          }),
        });
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: (runtimeInput) =>
              Effect.gen(function* () {
                createdRuntimes += 1;
                yield* Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    closedRuntimes += 1;
                  }),
                );
                return yield* makeRuntime(runtimeInput);
              }),
          },
          selfInvocation,
        });
        const threadId = ThreadId.make("thread-acp-rollback-new-session-fallback");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            "provider-session-acp-rollback-new-session-fallback",
          ),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });

        const rolledBack = yield* runtime.rollbackThread({
          providerThread,
          providerThreadTurns: [],
          target: {
            type: "thread_start",
            checkpointId: CheckpointId.make("checkpoint-acp-rollback-new-session-fallback"),
            appRunOrdinal: 0,
          },
        });

        assert.isDefined(runtime3SessionId);
        assert.equal(rolledBack.providerThread.nativeThreadRef?.nativeId, runtime3SessionId);
        assert.equal(newSessionCalls, 1);
        assert.equal(createdRuntimes, 3);
        assert.equal(closedRuntimes, 2);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "keeps the running agent process when session/new returns an answered AcpRequestError",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        const instanceId = ProviderInstanceId.make("acp-test-rollback-new-session-refusal");
        let createdRuntimes = 0;
        let closedRuntimes = 0;
        let newSessionCalls = 0;
        const makeRuntime = makeMockRuntime({
          childProcessSpawner,
          mockAgentPath,
          wrapRuntime: (runtime) => ({
            ...runtime,
            newSession: () =>
              Effect.suspend(() => {
                newSessionCalls += 1;
                return Effect.fail(
                  new EffectAcpErrors.AcpRequestError({
                    code: -32000,
                    errorMessage: "Authentication required",
                  }),
                );
              }),
          }),
        });
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: (runtimeInput) =>
              Effect.gen(function* () {
                createdRuntimes += 1;
                yield* Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    closedRuntimes += 1;
                  }),
                );
                return yield* makeRuntime(runtimeInput);
              }),
          },
          selfInvocation,
        });
        const threadId = ThreadId.make("thread-acp-rollback-new-session-refusal");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            "provider-session-acp-rollback-new-session-refusal",
          ),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });

        const exit = yield* Effect.exit(
          runtime.rollbackThread({
            providerThread,
            providerThreadTurns: [],
            target: {
              type: "thread_start",
              checkpointId: CheckpointId.make("checkpoint-acp-rollback-new-session-refusal"),
              appRunOrdinal: 0,
            },
          }),
        );

        assert.isTrue(Exit.isFailure(exit));
        assert.equal(newSessionCalls, 1);
        assert.equal(createdRuntimes, 1);
        assert.equal(closedRuntimes, 0);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "replaces the ACP runtime when onTermination races between session/new and commit",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        const instanceId = ProviderInstanceId.make("acp-test-rollback-termination-race");
        let createdRuntimes = 0;
        let closedRuntimes = 0;
        let runtime2SessionId: string | undefined;
        let firstOnTermination:
          | ((error: EffectAcpErrors.AcpError) => Effect.Effect<void>)
          | undefined;
        const makeRuntime = makeMockRuntime({
          childProcessSpawner,
          mockAgentPath,
          wrapRuntime: (runtime, ordinal) => ({
            ...runtime,
            start: () =>
              runtime.start().pipe(
                Effect.tap((started) =>
                  Effect.sync(() => {
                    if (ordinal === 2) runtime2SessionId = started.sessionId;
                  }),
                ),
              ),
            newSession: (activationOptions) =>
              ordinal === 1
                ? runtime.newSession(activationOptions).pipe(
                    Effect.tap(() =>
                      firstOnTermination!(
                        new EffectAcpErrors.AcpTransportError({
                          detail: "runtime exited right after session/new",
                          cause: "test",
                        }),
                      ),
                    ),
                  )
                : runtime.newSession(activationOptions),
          }),
        });
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: (runtimeInput) =>
              Effect.gen(function* () {
                createdRuntimes += 1;
                if (createdRuntimes === 1) firstOnTermination = runtimeInput.onTermination;
                yield* Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    closedRuntimes += 1;
                  }),
                );
                return yield* makeRuntime(runtimeInput);
              }),
          },
          selfInvocation,
        });
        const threadId = ThreadId.make("thread-acp-rollback-termination-race");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            "provider-session-acp-rollback-termination-race",
          ),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });

        const rolledBack = yield* runtime.rollbackThread({
          providerThread,
          providerThreadTurns: [],
          target: {
            type: "thread_start",
            checkpointId: CheckpointId.make("checkpoint-acp-rollback-termination-race"),
            appRunOrdinal: 0,
          },
        });

        assert.isDefined(runtime2SessionId);
        assert.equal(rolledBack.providerThread.nativeThreadRef?.nativeId, runtime2SessionId);
        assert.equal(createdRuntimes, 2);
        assert.equal(closedRuntimes, 1);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "closes the replacement scope instead of leaking a process when the session closes during rollback",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        const instanceId = ProviderInstanceId.make("acp-test-rollback-session-close");
        let createdRuntimes = 0;
        let closedRuntimes = 0;
        const replacementStarted = yield* Deferred.make<void>();
        const releaseReplacement = yield* Deferred.make<void>();
        const makeRuntime = makeMockRuntime({
          childProcessSpawner,
          mockAgentPath,
          wrapRuntime: (runtime, ordinal) => ({
            ...runtime,
            start: () =>
              ordinal === 2
                ? Effect.gen(function* () {
                    yield* Deferred.succeed(replacementStarted, undefined);
                    yield* Deferred.await(releaseReplacement);
                    return yield* runtime.start();
                  })
                : runtime.start(),
            newSession: (activationOptions) =>
              ordinal === 1
                ? Effect.fail(
                    new EffectAcpErrors.AcpTransportError({
                      detail: "session/new transport failure",
                      cause: "test",
                    }),
                  )
                : runtime.newSession(activationOptions),
          }),
        });
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: (runtimeInput) =>
              Effect.gen(function* () {
                createdRuntimes += 1;
                yield* Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    closedRuntimes += 1;
                  }),
                );
                return yield* makeRuntime(runtimeInput);
              }),
          },
          selfInvocation,
        });
        const threadId = ThreadId.make("thread-acp-rollback-session-close");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const sessionScope = yield* Scope.make();
        const runtime = yield* adapter
          .openSession({
            threadId,
            providerSessionId: ProviderSessionId.make(
              "provider-session-acp-rollback-session-close",
            ),
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.provideService(Scope.Scope, sessionScope));
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });

        const rollbackFiber = yield* runtime
          .rollbackThread({
            providerThread,
            providerThreadTurns: [],
            target: {
              type: "thread_start",
              checkpointId: CheckpointId.make("checkpoint-acp-rollback-session-close"),
              appRunOrdinal: 0,
            },
          })
          .pipe(Effect.forkChild);

        yield* Deferred.await(replacementStarted);
        yield* Scope.close(sessionScope, Exit.void);
        yield* Deferred.succeed(releaseReplacement, undefined);
        const exit = yield* Fiber.await(rollbackFiber);

        assert.isTrue(Exit.isFailure(exit));
        assert.equal(createdRuntimes, 2);
        assert.equal(closedRuntimes, 2);
      }).pipe(Effect.provide(layerTest)),
  );

  it.live("cancels a form whose selection counts the client cannot answer, without asking", () =>
    Effect.gen(function* () {
      const items = { type: "string", enum: ["a", "b"] };
      for (const [name, bounds] of [
        ["min-above-max", { minItems: 2, maxItems: 1 }],
        ["min-above-options", { minItems: 3 }],
        ["empty-only", { maxItems: 0 }],
      ] as const) {
        const { questions, response } = yield* runFormElicitation({
          name,
          requestedSchema: {
            type: "object",
            properties: { tags: { type: "array", items, ...bounds } },
          },
          answer: () => assert.fail("an impossible form must not reach the user"),
        });
        assert.isUndefined(questions);
        assert.deepStrictEqual(response, { action: "cancel" });
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("cancels a form with a field it cannot ask for, without asking", () =>
    Effect.gen(function* () {
      const { questions, response } = yield* runFormElicitation({
        name: "unsupported",
        requestedSchema: {
          type: "object",
          properties: {
            color: { type: "string", enum: ["red"] },
            files: { type: "array", items: { type: "_upload" } },
          },
        },
        answer: () => assert.fail("an unsupported form must not reach the user"),
      });
      assert.isUndefined(questions);
      assert.deepStrictEqual(response, { action: "cancel" });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("cancels URL and non-form elicitations without a handler", () =>
    Effect.gen(function* () {
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let elicit: Parameters<RuntimeService["handleElicitation"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("acp-test-unhandled-elicitation");
      const threadId = ThreadId.make("thread-acp-unhandled-elicitation");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            mockAgentPath: yield* bundledMockAgentPath,
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleElicitation: (handler) =>
                Effect.sync(() => {
                  elicit = handler;
                }).pipe(Effect.andThen(runtime.handleElicitation(handler))),
            }),
          }),
        },
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-unhandled-elicitation"),
        modelSelection: { instanceId, model: "default" },
        runtimePolicy,
      });
      const urlResponse = yield* elicit!(
        {
          mode: "url",
          sessionId: "mock-session-1",
          elicitationId: "elicit-url-1",
          url: "https://example.com/auth",
          message: "Sign in to continue.",
        },
        { requestId: "req-url-1", method: "elicitation/create" },
      );
      assert.deepStrictEqual(urlResponse, { action: "cancel" });

      const nonFormResponse = yield* elicit!(
        {
          mode: "url",
          sessionId: "mock-session-1",
          message: "Unsupported mode without URL.",
        } as unknown as EffectAcpSchema.CreateElicitationRequest,
        { requestId: "req-non-form-1", method: "elicitation/create" },
      );
      assert.deepStrictEqual(nonFormResponse, { action: "cancel" });
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect.each([
    { ending: "the agent exits", carriedStatus: "failed" },
    { ending: "a Stop quarantines the run", carriedStatus: "interrupted" },
  ] as const)(
    "settles carried-over work when $ending while a timer finishes its turn",
    ({ ending, carriedStatus }) =>
      Effect.gen(function* () {
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        const baseClock = yield* Clock.Clock;
        const finalizationClockRead = yield* Deferred.make<void>();
        const releaseFinalizationClockRead = yield* Deferred.make<void>();
        let blockNextClockRead = false;
        const blockingClock: Clock.Clock = {
          ...baseClock,
          currentTimeMillis: Effect.suspend(() => {
            if (!blockNextClockRead) return baseClock.currentTimeMillis;
            blockNextClockRead = false;
            return Deferred.succeed(finalizationClockRead, undefined).pipe(
              Effect.andThen(Deferred.await(releaseFinalizationClockRead)),
              Effect.andThen(baseClock.currentTimeMillis),
            );
          }),
        };
        yield* Effect.gen(function* () {
          const instanceId = ProviderInstanceId.make("acp-test");
          const firstChildSessionId = "mock-child-session-finalize-window-first";
          const secondChildSessionId = "mock-child-session-finalize-window-second";
          let firstSubagentStatus: "running" | "completed" = "running";
          type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
          let terminateAgent: AcpAdapterV2RuntimeInput["onTermination"] | undefined;
          let sessionUpdateHandler:
            | Parameters<RuntimeService["handleSessionUpdate"]>[0]
            | undefined;
          const promptSettled = yield* Deferred.make<void>();
          const stopHeld = yield* Deferred.make<void>();
          const adapter = yield* makeAcpAdapterV2({
            testHooks: {
              afterPromptSettledWithBackgroundWork: () =>
                Deferred.succeed(promptSettled, undefined).pipe(Effect.asVoid),
              onCancelHeld: () => Deferred.succeed(stopHeld, undefined).pipe(Effect.asVoid),
            },
            instanceId,
            flavor: {
              driver: ACP_TEST_DRIVER,
              capabilities: AcpProviderCapabilitiesV2,
              deferFinalizeForBackgroundWork: true,
              enablePostSettleContinuation: true,
              // Holds the Stop after it quarantined the run, until the finish settles the turn.
              cancelAfterPromptStarts: { isStart: () => false, bound: "1 hour" },
              extractSubagentUpdate: (toolCall) => {
                if (toolCall.toolCallId === "tool-call-generic-1") {
                  return {
                    nativeTaskId: "task-finalize-window-first",
                    prompt: "first background subagent",
                    title: "first background subagent",
                    model: null,
                    status: firstSubagentStatus,
                    childSessionId: firstChildSessionId,
                    result: firstSubagentStatus === "completed" ? "FIRST_DONE" : null,
                    suppressNormalTool: true,
                  };
                }
                if (toolCall.toolCallId === "tool-call-generic-2") {
                  return {
                    nativeTaskId: "task-finalize-window-second",
                    prompt: "second background subagent",
                    title: "second background subagent",
                    model: null,
                    status: "waiting" as "waiting" | "completed",
                    childSessionId: secondChildSessionId,
                    result: null,
                    suppressNormalTool: true,
                  } as AcpAdapterV2SubagentUpdate;
                }
                return undefined;
              },
              makeRuntime: (runtimeInput) => {
                terminateAgent = runtimeInput.onTermination;
                return makeMockRuntime({
                  childProcessSpawner,
                  mockAgentPath,
                  environment: { ONICODE_ACP_EMIT_GENERIC_TOOL_PLACEHOLDERS: "1" },
                  wrapRuntime: (runtime) => ({
                    ...runtime,
                    handleSessionUpdate: (handler) =>
                      Effect.sync(() => {
                        sessionUpdateHandler = handler;
                      }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                  }),
                })(runtimeInput);
              },
            },
            selfInvocation,
            continuationRequests: { offer: () => Effect.void },
          });
          const threadId = ThreadId.make("thread-acp-subagent-finalize-window-exit");
          const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: process.cwd(),
          });
          const modelSelection = { instanceId, model: "default" } as const;
          const runtime = yield* adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make(
              "provider-session-acp-subagent-finalize-window-exit",
            ),
            modelSelection,
            runtimePolicy,
          });
          if (runtime.hasPendingBackgroundWork === undefined) {
            return yield* Effect.die(
              "ACP runtime must expose hasPendingBackgroundWork when post-settle continuation is enabled.",
            );
          }
          const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
          const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
          yield* runtime.events.pipe(
            Stream.runForEach((event) => Queue.offer(events, event)),
            Effect.forkScoped,
          );
          const providerThread = yield* runtime.ensureThread({
            threadId,
            modelSelection,
            runtimePolicy,
          });
          const now = yield* DateTime.now;
          yield* runtime.startTurn(
            makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
          );
          yield* Deferred.await(promptSettled);
          yield* TestClock.adjust("1 second");
          assert.isDefined(sessionUpdateHandler, "session update handler must be wired");

          firstSubagentStatus = "completed";
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "tool-call-generic-1",
              title: "first background subagent",
              kind: "other",
              status: "completed",
              rawOutput: { content: "FIRST_DONE" },
            },
          }).pipe(Effect.provideService(Clock.Clock, blockingClock));
          for (let attempt = 0; attempt < 10; attempt += 1) {
            yield* Effect.yieldNow;
          }

          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "tool-call-generic-2",
              title: "second background subagent",
              kind: "other",
              status: "in_progress",
              rawOutput: {},
            },
          });
          assert.isTrue(yield* hasPendingBackgroundWork);

          while (Option.isSome(yield* Queue.poll(events))) {}

          blockNextClockRead = true;
          const adjustFiber = yield* TestClock.adjust("3 seconds").pipe(Effect.forkScoped);
          yield* Deferred.await(finalizationClockRead);
          // The turn is claimed but not yet handed off, so the exit or Stop finds nothing to clear.
          const stop =
            ending === "the agent exits"
              ? undefined
              : yield* runtime
                  .interruptTurn({
                    providerThread,
                    providerTurnId: idAllocator.derive.providerTurn({
                      driver: ACP_TEST_DRIVER,
                      nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
                    }),
                    requestRuntimeRestart: true,
                  })
                  .pipe(Effect.forkScoped);
          if (stop === undefined) {
            yield* terminateAgent!(
              new EffectAcpErrors.AcpTransportError({ detail: "agent exited", cause: "test" }),
            );
          } else {
            yield* Deferred.await(stopHeld);
          }
          yield* Deferred.succeed(releaseFinalizationClockRead, undefined);
          yield* Fiber.join(adjustFiber);
          if (stop !== undefined) yield* Fiber.join(stop);

          let rootTerminalStatus: string | null = null;
          let secondSubagentStatusAfterExit: string | null = null;
          let polled = yield* Queue.poll(events);
          while (Option.isSome(polled)) {
            const event = polled.value;
            if (
              event.type === "turn_item.updated" &&
              event.turnItem.type === "subagent" &&
              event.turnItem.nativeItemRef?.nativeId === "task-finalize-window-second"
            ) {
              secondSubagentStatusAfterExit = event.turnItem.status;
            }
            if (event.type === "turn.terminal") rootTerminalStatus = event.status;
            polled = yield* Queue.poll(events);
          }
          assert.equal(rootTerminalStatus, "completed");
          assert.equal(secondSubagentStatusAfterExit, carriedStatus);
          assert.isFalse(
            yield* hasPendingBackgroundWork,
            "work handed off after it ended must not pin the thread",
          );
        }).pipe(Effect.provideService(Clock.Clock, blockingClock));
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "settles carryover subagents and emits background_work.lost when the runtime exits between turns",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        const instanceId = ProviderInstanceId.make("acp-carryover-exit");
        const threadId = ThreadId.make("thread-acp-carryover-exit");
        const childSessionId = "019f44a6-4820-7402-925d-bc862ee711ee";
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        let onTermination: AcpAdapterV2RuntimeInput["onTermination"] | undefined;
        const baseMakeRuntime = makeMockRuntime({
          childProcessSpawner,
          mockAgentPath,
          wrapRuntime: (runtime) => ({
            ...runtime,
            handleSessionUpdate: (handler) =>
              Effect.sync(() => {
                sessionUpdateHandler = handler;
              }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
            prompt: () =>
              sessionUpdateHandler!({
                sessionId: "mock-session-1",
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "tool-call-carryover-1",
                  title: "spawn_subagent",
                  kind: "other",
                  status: "completed",
                  rawInput: { prompt: "background subagent" },
                },
              }).pipe(Effect.as({ stopReason: "end_turn" as const })),
          }),
        });
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation,
          continuationRequests: { offer: () => Effect.void },
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            enablePostSettleContinuation: true,
            extractSubagentUpdate: (toolCall) =>
              toolCall.toolCallId !== "tool-call-carryover-1"
                ? undefined
                : {
                    nativeTaskId: "task-carryover-1",
                    prompt: "background subagent",
                    title: "Researcher",
                    model: null,
                    status: "running",
                    childSessionId,
                    result: null,
                  },
            makeRuntime: (runtimeInput) => {
              onTermination = runtimeInput.onTermination;
              return baseMakeRuntime(runtimeInput);
            },
          },
        });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-carryover-exit"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
          }),
        );
        let firstStatus: string | undefined;
        while (firstStatus === undefined) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal") firstStatus = event.status;
        }
        assert.equal(firstStatus, "completed");
        assert.isTrue(yield* runtime.hasPendingBackgroundWork!);

        yield* onTermination!(
          new EffectAcpErrors.AcpTransportError({ detail: "agent exited", cause: "exit" }),
        );
        const exitEvents: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
        while (true) {
          const event = yield* Queue.take(events);
          exitEvents.push(event);
          if (event.type === "background_work.lost") break;
        }
        const settledSubagent = exitEvents.findLast((event) => event.type === "subagent.updated");
        const settledItem = exitEvents.findLast(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "subagent",
        );
        const lost = exitEvents.at(-1);
        assert.equal(
          settledSubagent?.type === "subagent.updated" ? settledSubagent.subagent.status : null,
          "failed",
        );
        assert.equal(
          settledItem?.type === "turn_item.updated" ? settledItem.turnItem.status : null,
          "failed",
        );
        assert.isTrue(lost?.type === "background_work.lost");
        if (lost?.type === "background_work.lost") {
          assert.equal(lost.threadId, threadId);
          assert.equal(lost.providerThreadId, providerThread.id);
          assert.deepEqual(
            lost.tasks.map((task) => ({
              taskId: task.taskId,
              kind: task.kind,
              description: task.description,
            })),
            [{ taskId: "task-carryover-1", kind: "subagent", description: "Researcher" }],
          );
        }
        assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect.each([
    { ends: "the poll returns", end: "returns", untilMarker: [true, false, true, "marker"] },
    {
      ends: "the prompt ends inside the poll",
      end: "inside",
      untilMarker: [true, false, "marker"],
    },
    {
      ends: "the poll drops its timeout",
      end: "untimed",
      untilMarker: [true, false, true, "marker"],
    },
    {
      ends: "the prompt settles inside the poll while the child keeps the turn open",
      end: "settles",
      untilMarker: [true, false, "marker"],
    },
  ] as const)(
    "marks a Grok child awaited only while a blocking poll names it, until $ends",
    ({ end, untilMarker }) =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        const promptSettled = yield* Deferred.make<void>();
        const instanceId = ProviderInstanceId.make("acp-grok-poll");
        const threadId = ThreadId.make("thread-acp-grok-poll");
        const childSessionId = "019f44a6-4820-7402-925d-bc862ee71200";
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const poll = (toolCallId: string, rawInput: Record<string, unknown>) =>
          sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call",
              toolCallId,
              title: "get_command_or_subagent_output",
              kind: "other",
              status: "pending",
              rawInput: { task_ids: [childSessionId], ...rawInput },
            },
          });
        const pollReturned = (toolCallId: string) =>
          sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId,
              status: "completed",
              rawOutput: { type: "Text", text: "Status: running" },
            },
          });
        const adapter = yield* makeAcpAdapterV2({
          testHooks: {
            afterPromptSettledWithBackgroundWork: () =>
              Deferred.succeed(promptSettled, undefined).pipe(Effect.asVoid),
          },
          instanceId,
          selfInvocation,
          continuationRequests: { offer: () => Effect.void },
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            // A deferring flavor keeps the running child open past the prompt settle.
            deferFinalizeForBackgroundWork: end === "settles",
            extractSubagentUpdate: (toolCall) =>
              toolCall.toolCallId !== "tool-call-spawn"
                ? undefined
                : {
                    nativeTaskId: toolCall.toolCallId,
                    prompt: "Research",
                    title: "Researcher",
                    model: null,
                    status: "running",
                    childSessionId,
                    result: null,
                    background: true,
                  },
            extractSubagentWait: (toolCall) => {
              if (toolCall.title !== "get_command_or_subagent_output") return [];
              const raw =
                typeof toolCall.data.rawInput === "object" && toolCall.data.rawInput !== null
                  ? (toolCall.data.rawInput as {
                      readonly task_ids?: ReadonlyArray<unknown>;
                      readonly timeout_ms?: unknown;
                    })
                  : undefined;
              if (typeof raw?.timeout_ms !== "number" || raw.timeout_ms <= 0) return [];
              return Array.isArray(raw.task_ids)
                ? raw.task_ids.filter((id): id is string => typeof id === "string")
                : [];
            },
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdateHandler = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: () =>
                  Effect.gen(function* () {
                    yield* sessionUpdateHandler!({
                      sessionId: "mock-session-1",
                      update: {
                        sessionUpdate: "tool_call",
                        toolCallId: "tool-call-spawn",
                        title: "spawn_subagent",
                        kind: "other",
                        status: "completed",
                        rawInput: { description: "Researcher", prompt: "Research" },
                        rawOutput: {
                          type: "Text",
                          text: `Subagent started in background.\nsubagent_id: ${childSessionId}`,
                        },
                      },
                    });
                    // Without a timeout the poll only reads the child's status.
                    yield* poll("tool-call-peek", {});
                    yield* pollReturned("tool-call-peek");
                    yield* poll("tool-call-wait", { timeout_ms: 15_000 });
                    if (end === "untimed") {
                      yield* sessionUpdateHandler!({
                        sessionId: "mock-session-1",
                        update: {
                          sessionUpdate: "tool_call_update",
                          toolCallId: "tool-call-wait",
                          status: "in_progress",
                          rawInput: { task_ids: [childSessionId], timeout_ms: 0 },
                        },
                      });
                    }
                    if (end === "returns") yield* pollReturned("tool-call-wait");
                    yield* sessionUpdateHandler!({
                      sessionId: "mock-session-1",
                      update: {
                        sessionUpdate: "tool_call",
                        toolCallId: "tool-call-marker",
                        title: "Read",
                        kind: "read",
                        status: "completed",
                        rawInput: { path: "README.md" },
                      },
                    });
                    return { stopReason: "end_turn" as const };
                  }),
              }),
            }),
          },
        });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-grok-poll"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const turnInput = makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        });
        yield* runtime.startTurn(turnInput);
        const seen: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
        let ended = (event: ProviderAdapter.ProviderAdapterV2Event | undefined): boolean =>
          event?.type === "turn.terminal";
        if (end === "settles") {
          yield* Deferred.await(promptSettled);
          // Emitted after the settle, so every event the settle emitted comes before it.
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "tool-call-after-settle",
              title: "Read",
              kind: "read",
              status: "completed",
              rawInput: { path: "README.md" },
            },
          });
          ended = (event) =>
            event?.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === "tool-call-after-settle";
        }
        while (!ended(seen.at(-1))) seen.push(yield* Queue.take(events));
        // Each change, in order; a status update may re-emit the same value.
        const changes = <A>(values: ReadonlyArray<A>) =>
          values.filter((value, index) => index === 0 || values[index - 1] !== value);
        assert.deepEqual(
          changes(
            seen.flatMap((event) =>
              event.type === "turn_item.updated" && event.turnItem.type === "subagent"
                ? [event.turnItem.background]
                : [],
            ),
          ),
          [true, false, true],
        );
        assert.deepEqual(
          changes(
            seen.flatMap((event) =>
              event.type === "subagent.updated" ? [event.subagent.awaitedByRunId] : [],
            ),
          ),
          [undefined, turnInput.runId, undefined],
        );
        // The marker tool comes after the poll section, before the turn ends.
        const trace = changes(
          seen.flatMap((event): Array<boolean | "marker"> => {
            if (event.type !== "turn_item.updated") return [];
            if (event.turnItem.type === "subagent") return [event.turnItem.background ?? false];
            return event.turnItem.nativeItemRef?.nativeId === "tool-call-marker" ? ["marker"] : [];
          }),
        );
        assert.deepEqual(trace.slice(0, trace.indexOf("marker") + 1), [...untilMarker]);
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("a steer the flavor declines runs as the next turn without reaching the agent", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const instanceId = ProviderInstanceId.make("acp-test");
      const sent: Array<string> = [];
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          steering: {
            send: (_runtime, _sessionId, text) => {
              sent.push(text);
              return Effect.undefined;
            },
            declines: (text) => text.startsWith("$"),
          },
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { ONICODE_ACP_HANG_PROMPT_FOREVER: "1" },
            protocolEvents,
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-declined-steer");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-declined-steer"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime
        .startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 1 }),
        )
        .pipe(Effect.forkScoped);
      yield* Stream.fromQueue(protocolEvents).pipe(
        Stream.filter(
          (event) =>
            event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt",
        ),
        Stream.runHead,
      );
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      const steer = (text: string) =>
        runtime.steerTurn({
          ...makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now,
            ordinal: 2,
            messageText: text,
          }),
          providerTurnId,
        });

      const declined = yield* steer("$deploy ship it").pipe(Effect.flip);
      assert.strictEqual(declined._tag, "ProviderAdapterSteerDeclinedError");
      yield* steer("ship it");
      assert.deepEqual(sent, ["ship it"]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("serializes non-agent-work continuation wake drain against live session updates", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const drainEntered = yield* Deferred.make<void>();
      const releaseDrain = yield* Deferred.make<void>();
      const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
        [];
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation,
        testHooks: {
          onContinuationWakeDrain: () =>
            Deferred.succeed(drainEntered, undefined).pipe(
              Effect.andThen(Deferred.await(releaseDrain)),
            ),
        },
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          deferFinalizeForBackgroundWork: true,
          enablePostSettleContinuation: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdateHandler = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
            }),
          }),
        },
        continuationRequests: {
          offer: (request) =>
            Effect.sync(() => {
              continuationRequests.push(request);
            }),
        },
      });
      const threadId = ThreadId.make("thread-acp-continuation-wake-drain-race");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make(
          "provider-session-acp-continuation-wake-drain-race",
        ),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      const firstProviderTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      let firstTerminalStatus: string | null = null;
      while (firstTerminalStatus === null) {
        const event = yield* Queue.take(events);
        if (event.type === "turn.terminal" && event.providerTurnId === firstProviderTurnId) {
          firstTerminalStatus = event.status;
        }
      }
      assert.equal(firstTerminalStatus, "completed");
      assert.isDefined(sessionUpdateHandler, "session update handler must be wired");

      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tool-race-1",
          title: "Read",
          kind: "read",
          status: "in_progress",
          rawInput: { path: "README.md" },
        },
      });
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Wake summary." },
        },
      });
      assert.lengthOf(continuationRequests, 1);

      const continuationFiber = yield* runtime
        .startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 2,
            messageCreatedBy: "agent",
            messageCreationSource: "provider",
            messageText: "Background task completed.",
          }),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(drainEntered);

      const liveUpdateFiber = yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tool-race-1",
          status: "completed",
          rawOutput: { type: "Text", text: "LIVE_RESULT" },
        },
      }).pipe(Effect.forkScoped({ startImmediately: true }));
      assert.isUndefined(
        liveUpdateFiber.pollUnsafe(),
        "live session updates must wait for continuation wake drain to release runtimeCallbackPermit",
      );

      yield* Deferred.succeed(releaseDrain, undefined);
      yield* Fiber.join(continuationFiber);
      yield* Fiber.join(liveUpdateFiber);
      yield* TestClock.adjust("3 seconds");

      const continuationProviderTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
      });
      let continuationTerminalStatus: string | null = null;
      const toolItems: Array<OrchestrationV2TurnItem> = [];
      while (continuationTerminalStatus === null) {
        const event = yield* Queue.take(events);
        if (
          event.type === "turn_item.updated" &&
          event.turnItem.providerTurnId === continuationProviderTurnId &&
          event.turnItem.nativeItemRef?.nativeId === "tool-race-1"
        ) {
          toolItems.push(event.turnItem);
        }
        if (event.type === "turn.terminal" && event.providerTurnId === continuationProviderTurnId) {
          continuationTerminalStatus = event.status;
        }
      }
      assert.equal(continuationTerminalStatus, "completed");
      assert.deepEqual(
        toolItems.map((item) => item.status),
        ["running", "completed"],
      );
      const finalTool = toolItems.at(-1);
      assert.equal(finalTool?.type, "dynamic_tool");
      if (finalTool?.type === "dynamic_tool") {
        assert.deepEqual(finalTool.output, { type: "Text", text: "LIVE_RESULT" });
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "serializes live session updates arriving between continuation activeTurn publish and wake drain",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        const turnPublished = yield* Deferred.make<void>();
        const releasePublish = yield* Deferred.make<void>();
        const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
          [];
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const instanceId = ProviderInstanceId.make("acp-test");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation,
          testHooks: {
            onContinuationTurnPublished: () =>
              Deferred.succeed(turnPublished, undefined).pipe(
                Effect.andThen(Deferred.await(releasePublish)),
              ),
          },
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            deferFinalizeForBackgroundWork: true,
            enablePostSettleContinuation: true,
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdateHandler = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              }),
            }),
          },
          continuationRequests: {
            offer: (request) =>
              Effect.sync(() => {
                continuationRequests.push(request);
              }),
          },
        });
        const threadId = ThreadId.make("thread-acp-continuation-publish-race");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            "provider-session-acp-continuation-publish-race",
          ),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
          }),
        );
        const firstProviderTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        });
        let firstTerminalStatus: string | null = null;
        while (firstTerminalStatus === null) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal" && event.providerTurnId === firstProviderTurnId) {
            firstTerminalStatus = event.status;
          }
        }
        assert.equal(firstTerminalStatus, "completed");
        assert.isDefined(sessionUpdateHandler, "session update handler must be wired");

        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tool-race-publish-1",
            title: "Read",
            kind: "read",
            status: "in_progress",
            rawInput: { path: "README.md" },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Wake summary." },
          },
        });
        assert.lengthOf(continuationRequests, 1);

        const continuationFiber = yield* runtime
          .startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 2,
              messageCreatedBy: "agent",
              messageCreationSource: "provider",
              messageText: "Background task completed.",
            }),
          )
          .pipe(Effect.forkScoped);
        yield* Deferred.await(turnPublished);

        const liveUpdateFiber = yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tool-race-publish-1",
            status: "completed",
            rawOutput: { type: "Text", text: "LIVE_RESULT" },
          },
        }).pipe(Effect.forkScoped({ startImmediately: true }));
        assert.isUndefined(
          liveUpdateFiber.pollUnsafe(),
          "live session updates must wait while continuation publishes activeTurn and drains wakeBuffer",
        );

        yield* Deferred.succeed(releasePublish, undefined);
        yield* Fiber.join(continuationFiber);
        yield* Fiber.join(liveUpdateFiber);
        yield* TestClock.adjust("3 seconds");

        const continuationProviderTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
        });
        let continuationTerminalStatus: string | null = null;
        const toolItems: Array<OrchestrationV2TurnItem> = [];
        while (continuationTerminalStatus === null) {
          const event = yield* Queue.take(events);
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.providerTurnId === continuationProviderTurnId &&
            event.turnItem.nativeItemRef?.nativeId === "tool-race-publish-1"
          ) {
            toolItems.push(event.turnItem);
          }
          if (
            event.type === "turn.terminal" &&
            event.providerTurnId === continuationProviderTurnId
          ) {
            continuationTerminalStatus = event.status;
          }
        }
        assert.equal(continuationTerminalStatus, "completed");
        assert.deepEqual(
          toolItems.map((item) => item.status),
          ["running", "completed"],
        );
        const finalTool = toolItems.at(-1);
        assert.equal(finalTool?.type, "dynamic_tool");
        if (finalTool?.type === "dynamic_tool") {
          assert.deepEqual(finalTool.output, { type: "Text", text: "LIVE_RESULT" });
        }
      }).pipe(Effect.provide(layerTest)),
  );

  it.live("restores ACP delivery after a restart and drops it after any compaction", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      let duringNextPrompt: Effect.Effect<void, EffectAcpErrors.AcpError> = Effect.void;
      let restartBeforeNextTurn = false;
      let launches = 0;
      const prompts: Array<string> = [];
      const instanceId = ProviderInstanceId.make("acp-test-delivery-record");
      const threadId = ThreadId.make("thread-acp-delivery-record");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      // Each launch is a new adapter, as after an Onicode restart; only the persisted thread stays.
      const launch = Effect.fnUntraced(function* (initialNativeThreadId?: string) {
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            reportsCompactionAsUsageDrop: true,
            shouldRestartRuntimeBeforeTurn: () =>
              Effect.sync(() => {
                const restart = restartBeforeNextTurn;
                restartBeforeNextTurn = false;
                return restart;
              }),
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdateHandler = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: (payload, promptOptions) =>
                  Effect.gen(function* () {
                    prompts.push(
                      payload.prompt
                        .flatMap((block) => (block.type === "text" ? [block.text] : []))
                        .join("\n"),
                    );
                    if (promptOptions?.dispatched) {
                      yield* Deferred.succeed(promptOptions.dispatched, undefined);
                    }
                    const during = duringNextPrompt;
                    duringNextPrompt = Effect.void;
                    yield* during;
                    return { stopReason: "end_turn" as const };
                  }),
              }),
            }),
          },
        });
        return yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            `provider-session-acp-delivery-record-${++launches}`,
          ),
          modelSelection,
          runtimePolicy,
          ...(initialNativeThreadId === undefined ? {} : { initialNativeThreadId }),
        });
      });
      type Runtime = Effect.Success<ReturnType<typeof launch>>;
      const first = yield* launch();
      const persisted = {
        thread: yield* first.ensureThread({ threadId, modelSelection, runtimePolicy }),
      };
      const providerThreadId = persisted.thread.id;
      const sessionId = persisted.thread.nativeThreadRef?.nativeId;
      if (sessionId == null) return assert.fail("expected native session id");
      let ordinal = 0;
      const noteSetAt = "2026-11-23T14:02:17.000Z";
      // What the prompt carried; the persisted thread follows provider_thread.updated.
      const runTurn = Effect.fnUntraced(function* (
        runtime: Runtime,
        note: string,
        providerThread = persisted.thread,
      ) {
        ordinal += 1;
        yield* runtime.startTurn({
          ...makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal,
            messageText: `Turn ${ordinal}`,
          }),
          appContext: [{ key: "mcp_app_item-1", text: note, updatedAt: noteSetAt }],
        });
        const events = yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        );
        for (const event of events) {
          if (
            event.type === "provider_thread.updated" &&
            event.providerThread.id === providerThreadId
          ) {
            persisted.thread = event.providerThread;
          }
        }
        const prompt = prompts.at(-1) ?? "";
        return {
          note: /<external_mcp_app_item-1 [^>]*>([^<]*)</.exec(prompt)?.[1] ?? null,
          instructions: prompt.includes("<oni_code_instructions>"),
          runtime: prompt.includes("<runtime_info>"),
        };
      });
      const restart = Effect.fnUntraced(function* () {
        const runtime = yield* launch(sessionId);
        persisted.thread = yield* runtime.resumeThread({
          providerThread: persisted.thread,
          modelSelection,
          runtimePolicy,
        });
        return runtime;
      });
      const compaction = (compactionId: string) =>
        Effect.suspend(() => {
          assert.isDefined(sessionUpdateHandler);
          return sessionUpdateHandler({
            sessionId,
            update: { sessionUpdate: "compaction_update", compactionId, status: "completed" },
          });
        });
      const usage = (used: number) =>
        Effect.suspend(() => {
          assert.isDefined(sessionUpdateHandler);
          return sessionUpdateHandler({
            sessionId,
            update: { sessionUpdate: "usage_update", used, size: 1_000_000 },
          });
        });
      const everything = (note: string) => ({ note, instructions: true, runtime: true });
      const nothing = { note: null, instructions: false, runtime: false };

      assert.deepEqual(yield* runTurn(first, "PROJ-42 created"), everything("PROJ-42 created"));
      assert.isUndefined(persisted.thread.nativeMetadata?.compactedAt);

      // The reloaded session already holds what its record lists; only a changed note goes again.
      const restarted = yield* restart();
      assert.deepEqual(yield* runTurn(restarted, "PROJ-42 created"), {
        note: null,
        instructions: false,
        runtime: false,
      });
      assert.deepEqual(yield* runTurn(restarted, "PROJ-43 updated"), {
        note: "PROJ-43 updated",
        instructions: false,
        runtime: false,
      });

      // A compaction while another session's turn runs clears the persisted record.
      duringNextPrompt = compaction("compact-while-another-session-runs");
      yield* runTurn(restarted, "PROJ-43 updated", {
        ...persisted.thread,
        id: ProviderThreadId.make("provider-thread-acp-delivery-record-other"),
        nativeThreadRef: {
          driver: ACP_TEST_DRIVER,
          nativeId: "other-session",
          strength: "strong",
        },
        nativeMetadata: null,
      });
      assert.deepEqual(
        yield* runTurn(yield* restart(), "PROJ-43 updated"),
        everything("PROJ-43 updated"),
      );

      // A compaction before the session's first turn here outlives a runtime restart.
      const idle = yield* restart();
      yield* compaction("compact-before-any-turn");
      restartBeforeNextTurn = true;
      assert.deepEqual(yield* runTurn(idle, "PROJ-43 updated"), everything("PROJ-43 updated"));

      // One there is saved at once, so an Onicode restart before the next turn cannot seed it.
      const waiting = yield* restart();
      yield* compaction("compact-before-onicode-restart");
      const saved = yield* waiting.events.pipe(
        Stream.filter(
          (event) =>
            event.type === "provider_thread.updated" &&
            event.providerThread.id === providerThreadId &&
            event.providerThread.nativeMetadata?.acpDelivered === undefined,
        ),
        Stream.runHead,
      );
      if (Option.isNone(saved) || saved.value.type !== "provider_thread.updated") {
        return assert.fail("expected the dropped record to be saved");
      }
      persisted.thread = saved.value.providerThread;
      // The server resends the user's instructions after it, which this adapter does not hold.
      const savedAt = persisted.thread.nativeMetadata?.compactedAt;
      assert.isDefined(savedAt);
      const reloaded = yield* restart();
      assert.deepEqual(yield* runTurn(reloaded, "PROJ-43 updated"), everything("PROJ-43 updated"));

      // Context use that only grows is no compaction; a sharp drop is one, also after a restart.
      duringNextPrompt = usage(80_000).pipe(Effect.andThen(usage(90_000)));
      assert.deepEqual(yield* runTurn(reloaded, "PROJ-43 updated"), nothing);
      assert.strictEqual(persisted.thread.nativeMetadata?.compactedAt, savedAt);
      duringNextPrompt = usage(900_000).pipe(Effect.andThen(usage(60_000)));
      assert.deepEqual(yield* runTurn(reloaded, "PROJ-43 updated"), nothing);
      assert.isTrue((persisted.thread.nativeMetadata?.compactedAt ?? "") > (savedAt ?? ""));
      assert.deepEqual(
        yield* runTurn(yield* restart(), "PROJ-43 updated"),
        everything("PROJ-43 updated"),
      );

      // After an Onicode restart the usage saved with the thread is the baseline, so a compaction
      // in the session's first turn there is seen too.
      duringNextPrompt = usage(900_000);
      assert.deepEqual(yield* runTurn(yield* restart(), "PROJ-43 updated"), nothing);
      const stampedBefore = persisted.thread.nativeMetadata?.compactedAt ?? "";
      const afterRestart = yield* restart();
      duringNextPrompt = usage(50_000);
      assert.deepEqual(yield* runTurn(afterRestart, "PROJ-43 updated"), nothing);
      assert.isTrue((persisted.thread.nativeMetadata?.compactedAt ?? "") > stampedBefore);
      assert.deepEqual(
        yield* runTurn(afterRestart, "PROJ-43 updated"),
        everything("PROJ-43 updated"),
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("closes a streaming reply as interrupted on steer without a promptSteerBoundary", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("acp-test-steer-interrupted-reply");
      const threadId = ThreadId.make("thread-acp-steer-interrupted-reply");
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      let sessionId = "mock-session-1";
      const prompts: Array<ReadonlyArray<EffectAcpSchema.ContentBlock>> = [];
      const steered = yield* Deferred.make<void>();
      const releaseSteer = yield* Deferred.make<void>();
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          steersWithPrompt: () => true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            mockAgentPath: yield* bundledMockAgentPath,
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdate = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              prompt: (payload, promptOptions) =>
                Effect.gen(function* () {
                  prompts.push(payload.prompt);
                  if (promptOptions?.dispatched !== undefined) {
                    yield* Deferred.succeed(promptOptions.dispatched, undefined);
                  }
                  if (prompts.length > 1) {
                    yield* Deferred.succeed(steered, undefined);
                    yield* Deferred.await(releaseSteer);
                    return { stopReason: "end_turn" as const };
                  }
                  yield* sessionUpdate!({
                    sessionId,
                    update: {
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: "I'll render once the fetch finishes." },
                    },
                  });
                  yield* Deferred.await(steered);
                  return { stopReason: "end_turn" as const };
                }),
            }),
          }),
        },
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-steer-interrupted-reply"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      sessionId = providerThread.nativeThreadRef?.nativeId ?? sessionId;
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const until = (predicate: (event: ProviderAdapter.ProviderAdapterV2Event) => boolean) =>
        Effect.gen(function* () {
          const seen: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
          while (true) {
            const event = yield* Queue.take(events);
            seen.push(event);
            if (predicate(event)) return seen;
          }
        });

      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
          ordinal: 1,
        }),
      );
      const streaming = yield* until(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "assistant_message" &&
          event.turnItem.streaming,
      );
      const providerTurnId = streaming.flatMap((event) =>
        event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
      )[0]!;
      const preSteerId = streaming.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "assistant_message"
          ? [event.turnItem.id]
          : [],
      )[0]!;

      yield* runtime.steerTurn({
        threadId,
        runId: RunId.make(`run:${threadId}:1`),
        providerThread,
        providerTurnId,
        message: {
          messageId: MessageId.make("message-acp-steer-interrupted"),
          text: "Use the screenshot instead.",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      assert.lengthOf(prompts, 2);

      yield* sessionUpdate!({
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Updated from screenshot." },
        },
      });
      yield* Deferred.succeed(releaseSteer, undefined);
      const run = [...streaming, ...(yield* until((event) => event.type === "turn.terminal"))];
      const assistantUpdates = run.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "assistant_message"
          ? [event.turnItem]
          : [],
      );
      const cutOff = assistantUpdates.findLast((item) => item.id === preSteerId);
      assert.equal(cutOff?.status, "interrupted");
      assert.isFalse(cutOff?.streaming);
      assert.equal(cutOff?.text, "I'll render once the fetch finishes.");
      const reply = assistantUpdates.findLast((item) => item.id !== preSteerId);
      assert.equal(reply?.status, "completed");
      assert.isFalse(reply?.streaming);
      assert.equal(reply?.text, "Updated from screenshot.");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect(
    "keeps an earlier reply as the answer when a non-boundary steer cuts off the last one",
    () =>
      Effect.gen(function* () {
        const answer = "Here is the rewritten prompt: build a CLI that backs up photos nightly.";
        const instanceId = ProviderInstanceId.make("acp-test-steer-keeps-earlier-answer");
        const threadId = ThreadId.make("thread-acp-steer-keeps-earlier-answer");
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        let sessionId = "mock-session-1";
        const prompts: Array<ReadonlyArray<EffectAcpSchema.ContentBlock>> = [];
        const steered = yield* Deferred.make<void>();
        const releaseSteer = yield* Deferred.make<void>();
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            steersWithPrompt: () => true,
            makeRuntime: makeMockRuntime({
              childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
              mockAgentPath: yield* bundledMockAgentPath,
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdate = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: (payload, promptOptions) =>
                  Effect.gen(function* () {
                    prompts.push(payload.prompt);
                    if (promptOptions?.dispatched !== undefined) {
                      yield* Deferred.succeed(promptOptions.dispatched, undefined);
                    }
                    if (prompts.length > 1) {
                      yield* Deferred.succeed(steered, undefined);
                      yield* Deferred.await(releaseSteer);
                      return { stopReason: "end_turn" as const };
                    }
                    yield* sessionUpdate!({
                      sessionId,
                      update: {
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: answer },
                      },
                    });
                    yield* sessionUpdate!({
                      sessionId,
                      update: {
                        sessionUpdate: "agent_thought_chunk",
                        content: { type: "text", text: "The Stop hook asks me to check X first." },
                      },
                    });
                    yield* sessionUpdate!({
                      sessionId,
                      update: {
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: "I'll render once the fetch finishes." },
                      },
                    });
                    yield* Deferred.await(steered);
                    return { stopReason: "end_turn" as const };
                  }),
              }),
            }),
          },
        });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            "provider-session-acp-steer-keeps-earlier-answer",
          ),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        sessionId = providerThread.nativeThreadRef?.nativeId ?? sessionId;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const until = (predicate: (event: ProviderAdapter.ProviderAdapterV2Event) => boolean) =>
          Effect.gen(function* () {
            const seen: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
            while (true) {
              const event = yield* Queue.take(events);
              seen.push(event);
              if (predicate(event)) return seen;
            }
          });

        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 1,
          }),
        );
        const streaming = yield* until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.streaming &&
            event.turnItem.text !== answer,
        );
        const providerTurnId = streaming.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;

        yield* runtime.steerTurn({
          threadId,
          runId: RunId.make(`run:${threadId}:1`),
          providerThread,
          providerTurnId,
          message: {
            messageId: MessageId.make("message-acp-steer-no-reply"),
            text: "Stop there.",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Deferred.succeed(releaseSteer, undefined);
        const run = [...streaming, ...(yield* until((event) => event.type === "turn.terminal"))];
        const replies = new Map<
          string,
          { readonly text: string; readonly status: unknown; readonly phase: unknown }
        >();
        for (const event of run) {
          if (event.type !== "turn_item.updated" || event.turnItem.type !== "assistant_message") {
            continue;
          }
          replies.set(event.turnItem.id, {
            text: event.turnItem.text,
            status: event.turnItem.status,
            phase: event.turnItem.phase,
          });
        }
        const [earlier, cutOff] = [...replies.values()];
        assert.equal(replies.size, 2);
        assert.equal(earlier?.text, answer);
        assert.equal(earlier?.phase, "final_answer");
        assert.equal(cutOff?.status, "interrupted");
        assert.isUndefined(cutOff?.phase);
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  describe("code mode", () => {
    const instanceId = ProviderInstanceId.make("acp-test-code-mode");
    const threadId = ThreadId.make("thread-acp-code-mode");
    const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: process.cwd(),
    });
    const modelSelection = { instanceId, model: "default" } as const;
    type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
    type UpdateHandler = Parameters<RuntimeService["handleSessionUpdate"]>[0];

    /** An adapter whose prompts emit the updates a test supplies, over the mock agent's session. */
    const openScripted = Effect.fnUntraced(function* (input: {
      readonly prompt: (
        handler: UpdateHandler,
        ordinal: number,
      ) => Effect.Effect<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>;
      readonly flavor?: Partial<AcpAdapterV2Flavor>;
      /** The mode the runtime reports, which the agent's own updates would change. */
      readonly mode?: { current: string };
    }) {
      let handler: UpdateHandler | undefined;
      let prompts = 0;
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          ...input.flavor,
          makeRuntime: makeMockRuntime({
            childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            mockAgentPath: yield* bundledMockAgentPath,
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (next) =>
                Effect.sync(() => {
                  handler = next;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(next))),
              ...(input.mode === undefined
                ? {}
                : {
                    getModeState: Effect.sync(() => ({
                      currentModeId: input.mode!.current,
                      availableModes: [],
                    })),
                  }),
              prompt: (_payload, options) =>
                (options?.dispatched === undefined
                  ? Effect.void
                  : Deferred.succeed(options.dispatched, undefined)
                ).pipe(Effect.andThen(Effect.suspend(() => input.prompt(handler!, ++prompts)))),
            }),
          }),
        },
      });
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-code-mode"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      return { adapter, runtime, providerThread, prompts: () => prompts };
    });

    const image = (execId: string) => ({
      type: "image" as const,
      mimeType: "image/png",
      attachmentId: `run-code-${execId}`,
      name: "chart.png",
      sizeBytes: 4,
    });
    const runCodeUpdates = (
      toolCallId: string,
      status: "completed" | "failed",
      text: string,
      code = "return 1;",
    ): ReadonlyArray<EffectAcpSchema.SessionUpdate> => [
      {
        sessionUpdate: "tool_call",
        toolCallId,
        title: "run_code",
        status: "in_progress",
        rawInput: { server: "onicode", tool: "run_code", arguments: { code } },
        _meta: { is_mcp_tool_call: true },
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status,
        // agy reports an inline copy of an image it kept; the item shows the store's instead.
        rawOutput: {
          content: [
            { type: "text", text },
            { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
          ],
        },
      },
    ];

    it.effect("shows a script's stored images and envelope whether it ran or failed", () =>
      Effect.gen(function* () {
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        yield* mcpSessions.recordRunCodeResult(
          threadId,
          { execId: ExecId.make("exec-ok") },
          { ok: true, execId: "exec-ok", images: [image("exec-ok")] },
        );
        yield* mcpSessions.recordRunCodeResult(
          threadId,
          { execId: ExecId.make("exec-gone") },
          { ok: false, execId: "exec-gone", images: [image("exec-gone")] },
        );
        const memory = [{ scope: "global", name: "ci", revisionId: "r-1" }];
        const saveCode = "await oni.memory.save({});";
        yield* mcpSessions.recordRunCodeResult(
          threadId,
          { execId: ExecId.make("exec-note") },
          { ok: true, execId: "exec-note", memory, images: [image("exec-note")] },
        );
        // The exec id comes from the header of the plain text agy reports, offloaded or not.
        const updates = [
          ...runCodeUpdates(
            "call-note",
            "completed",
            "[ok · 0.10 s · exec-note]\n[Resource offloaded to a file]",
            saveCode,
          ),
          ...runCodeUpdates("call-ok", "completed", "[ok · 0.10 s · exec-ok]\n1"),
          ...runCodeUpdates(
            "call-gone",
            "failed",
            "[error · 0.10 s · exec-gone]\nError: boom\n    at script.ts:1:7\n[Resource offloaded to a file]",
          ),
        ];
        const { runtime, providerThread } = yield* openScripted({
          prompt: (handler) =>
            Effect.gen(function* () {
              for (const update of updates) yield* handler({ sessionId: "mock-session-1", update });
              return { stopReason: "end_turn" as const };
            }),
        });
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 1,
          }),
        );
        const items = Array.from(
          yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
          ),
        ).flatMap((event) => (event.type === "turn_item.updated" ? [event.turnItem] : []));
        const outputs = new Map(
          items.flatMap((item) =>
            "output" in item && typeof item.nativeItemRef?.nativeId === "string"
              ? [[item.nativeItemRef.nativeId, item.output] as const]
              : [],
          ),
        );
        const imagesOf = (toolCallId: string) =>
          [...outputs].flatMap(([nativeId, output]) =>
            nativeId.endsWith(toolCallId)
              ? toolOutputImages(output).map((block) => block.attachmentId)
              : [],
          );
        assert.deepEqual(imagesOf("call-ok"), ["run-code-exec-ok"]);
        assert.deepEqual(imagesOf("call-gone"), ["run-code-exec-gone"]);
        assert.deepEqual(imagesOf("call-note"), ["run-code-exec-note"]);
        const final = (toolCallId: string) =>
          [...outputs].find(([nativeId]) => nativeId.endsWith(toolCallId))?.[1];
        assert.strictEqual(readRunCodeEnvelope(final("call-ok"))?.ok, true);
        assert.strictEqual(compactDynamicToolOutput(final("call-gone"))?.isError, true);
        assert.deepEqual(readRunCodeEnvelope(final("call-note"))?.memory, memory);
        assert.isFalse(items.some((item) => item.type === "system_notice"));
      }).pipe(Effect.provide(layerTest), Effect.scoped),
    );

    it.effect("Send now stops the script once and never sends the steer again", () =>
      Effect.gen(function* () {
        const steerNow: Array<ThreadId> = [];
        const release = yield* Deferred.make<void>();
        const steerSent = yield* Deferred.make<void>();
        const { runtime, providerThread, prompts } = yield* openScripted({
          flavor: {
            steersWithPrompt: () => true,
            // agy holds a steer until its reply reaches a boundary; Send now is for that wait.
            promptSteerBoundary: () => ({
              onSteerQueued: () => "defer",
              onSessionUpdate: () => "none",
            }),
            onSteerNow: ({ threadId }) => Effect.sync(() => void steerNow.push(threadId)),
          },
          prompt: (_handler, ordinal) =>
            Effect.gen(function* () {
              if (ordinal === 2) yield* Deferred.succeed(steerSent, undefined);
              yield* Deferred.await(release);
              return { stopReason: "end_turn" as const };
            }),
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 1,
          }),
        );
        let providerTurnId: OrchestrationV2ProviderTurn["id"] | undefined;
        while (providerTurnId === undefined) {
          const event = yield* Queue.take(events);
          if (event.type === "provider_turn.updated") providerTurnId = event.providerTurn.id;
        }
        const messageId = MessageId.make("steer-send-now");
        yield* runtime.steerTurn({
          threadId,
          runId: RunId.make(`run:${threadId}:1`),
          providerThread,
          providerTurnId,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId,
            text: "use the other file",
            attachments: [],
          },
        });
        yield* Deferred.await(steerSent);
        assert.isDefined(runtime.sendSteerNow);
        yield* runtime.sendSteerNow!({
          providerThread,
          providerTurnId,
          messageId: MessageId.make("steer-unknown"),
        });
        assert.deepEqual(steerNow, []);
        yield* runtime.sendSteerNow!({ providerThread, providerTurnId, messageId });
        assert.deepEqual(steerNow, [threadId]);
        assert.strictEqual(prompts(), 2);
        yield* Deferred.succeed(release, undefined);
        while ((yield* Queue.take(events)).type !== "turn.terminal");
        assert.strictEqual(prompts(), 2);
      }).pipe(Effect.provide(layerTest), Effect.scoped),
    );

    it.effect("records the mode the agent reports, at session start and on a mode update", () =>
      Effect.gen(function* () {
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const mode = { current: "ask" };
        const { runtime, providerThread } = yield* openScripted({
          mode,
          prompt: (handler) =>
            Effect.sync(() => {
              mode.current = "architect";
            }).pipe(
              Effect.andThen(
                handler({
                  sessionId: "mock-session-1",
                  update: { sessionUpdate: "current_mode_update", currentModeId: "architect" },
                }),
              ),
              Effect.as({ stopReason: "end_turn" as const }),
            ),
        });
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 1,
          }),
        );
        const before = yield* mcpSessions.liveSessionMode(threadId);
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runDrain,
        );
        assert.strictEqual(before, "ask");
        assert.strictEqual(yield* mcpSessions.liveSessionMode(threadId), "architect");
      }).pipe(Effect.provide(layerTest), Effect.scoped),
    );
  });

  it.effect.each([
    {
      label: "lets Onicode's own run_code through, since Onicode judges the script itself",
      ownsRunCodeApproval: false,
    },
    {
      label: "asks for run_code when the agent's own approval is the script's only one",
      ownsRunCodeApproval: true,
    },
  ] as const)("$label", ({ ownsRunCodeApproval }) =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let requestPermission: Parameters<RuntimeService["handleRequestPermission"]>[0] | undefined;
      let runtimeInput: AcpAdapterV2RuntimeInput | undefined;
      const makeRuntime = makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        environment: { ONICODE_ACP_EMIT_TRACKED_TOOL_CALL_KIND_THEN_HANG: "execute" },
        wrapRuntime: (runtime) => ({
          ...runtime,
          handleRequestPermission: (handler) =>
            Effect.sync(() => {
              requestPermission = handler;
            }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
        }),
      });
      const instanceId = ProviderInstanceId.make("acp-test-run-code-permission");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          interruptPromptOnCancel: true,
          ownsRunCodeApproval,
          makeRuntime: (input) =>
            Effect.sync(() => {
              runtimeInput = input;
            }).pipe(Effect.andThen(makeRuntime(input))),
        },
        selfInvocation,
        clientTerminals: {},
      });
      const threadId = ThreadId.make("thread-acp-run-code-permission");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-run-code-permission"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const turnFiber = yield* runtime
        .startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
          }),
        )
        .pipe(Effect.forkScoped);
      if (requestPermission === undefined) {
        return yield* Effect.die("ACP runtime must register a permission handler");
      }
      const running = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId === "tracked-tool-call",
          ),
          Stream.runHead,
        ),
      );
      const responseFiber = yield* requestPermission(
        {
          sessionId: "mock-session-1",
          toolCall: {
            toolCallId: "run-code-call",
            kind: "execute",
            title: "mcp.onicode.run_code",
            rawInput: { server: "onicode", tool: "run_code", arguments: { code: "1" } },
            _meta: { is_mcp_tool_call: true },
          },
          options: [
            { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject-once", name: "Reject", kind: "reject_once" },
          ],
        },
        { requestId: "run-code-permission-request", method: "session/request_permission" },
      ).pipe(Effect.forkScoped);
      if (ownsRunCodeApproval) {
        const approval = Option.getOrThrow(
          yield* runtime.events.pipe(
            Stream.filter(
              (event) =>
                event.type === "turn_item.updated" && event.turnItem.type === "approval_request",
            ),
            Stream.runHead,
          ),
        );
        if (
          approval.type !== "turn_item.updated" ||
          approval.turnItem.type !== "approval_request"
        ) {
          return yield* Effect.die("Expected an ACP approval request");
        }
        const answered = yield* runtime
          .respondToRuntimeRequest({ requestId: approval.turnItem.requestId, decision: "decline" })
          .pipe(Effect.forkScoped);
        assert.deepEqual((yield* Fiber.join(responseFiber)).outcome, {
          outcome: "selected",
          optionId: "reject-once",
        });
        if (runtimeInput?.onOutgoingResponse === undefined) {
          return yield* Effect.die("ACP runtime must expose native response acknowledgements");
        }
        yield* runtimeInput.onOutgoingResponse("run-code-permission-request");
        yield* Fiber.join(answered);
      } else {
        assert.deepEqual((yield* Fiber.join(responseFiber)).outcome, {
          outcome: "selected",
          optionId: "allow-once",
        });
      }

      if (running.type !== "turn_item.updated" || running.turnItem.providerTurnId === null) {
        return yield* Effect.die("Expected the tracked tool call");
      }
      yield* runtime.interruptTurn({
        providerThread,
        providerTurnId: running.turnItem.providerTurnId,
      });
      yield* Fiber.join(turnFiber);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );
});
