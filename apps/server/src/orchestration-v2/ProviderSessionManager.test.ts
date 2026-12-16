import * as NetAddress from "effect/net/NetAddress";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@onicode/shared/HostProcess";
import {
  type AgentBrowserUseTarget,
  CALM_HOST_PRESSURE,
  EnvironmentId,
  EventId,
  type HostPressure,
  MessageId,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderSessionId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  ServerSettingsError,
  type ThreadToolOverrides,
  type McpServerProjectOverrides,
  missingWorkspaceMessage,
  type ServerSettings as ServerSettingsType,
} from "@onicode/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scheduler from "effect/Scheduler";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { TestClock } from "effect/testing";
import { HttpServer } from "effect/http";

import { ProviderWorkspaceMissingError } from "../provider/Errors.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as OniProjectFileLoader from "../project/OniProjectFileLoader.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as McpProviderSession from "@onicode/provider-core/server/mcpSession";
import * as McpProviderSessions from "@onicode/provider-core/server/McpProviderSessions";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BrowserUseService from "../browserUse/BrowserUseService.ts";
import * as ComputerService from "../computer/ComputerService.ts";
import * as UpstreamMcpPool from "../codeMode/upstream/UpstreamMcpPool.ts";
import * as SkillStore from "../skills/SkillStore.ts";
import * as PluginService from "../plugins/PluginService.ts";
import { EMPTY_PLUGIN_TOOLS, type PluginToolsSnapshot } from "../plugins/PluginMcpServers.ts";
import { antigravityViewedIdlePolicy } from "./Adapters/AntigravityAdapter.ts";
import { ClaudeProviderCapabilities, claudeViewedIdlePolicy } from "./Adapters/ClaudeAdapter.ts";
import {
  codexViewedIdlePolicy,
  CodexProviderCapabilities,
} from "./Adapters/CodexAdapterSupport.ts";
import { normalizeCodexThreadLoadModelSelection } from "./Adapters/CodexAdapter.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as IdAllocator from "@onicode/provider-core/server/IdAllocator";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { layerRealGit } from "../../testkit/ProviderTurnStartFixtures.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as ProviderAdapter from "@onicode/provider-core/server/ProviderAdapter";

const layerTestDatabase = SqlitePersistence.layerMemory;
const layerTestStores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
  Layer.provide(layerTestDatabase),
);
const layerTestEventSink = EventSink.layer.pipe(
  Layer.provide(Layer.mergeAll(layerTestStores, layerTestDatabase)),
);
const layerFailingReleaseEventSink = Layer.effect(
  EventSink.EventSinkV2,
  Effect.gen(function* () {
    const delegate = yield* EventSink.EventSinkV2;
    return EventSink.EventSinkV2.of({
      ...delegate,
      write: (input) =>
        input.events.some(
          (event) =>
            event.type === "provider-session.updated" &&
            (event.payload.status === "stopped" || event.payload.status === "error"),
        )
          ? Effect.fail(new EventSink.EventSinkWriteError({ eventCount: input.events.length }))
          : delegate.write(input),
    });
  }),
).pipe(Layer.provide(layerTestEventSink));

interface FlakyReleaseWrites {
  readonly failing: Ref.Ref<"none" | "session" | "session-and-requests">;
  readonly failures: Queue.Queue<void>;
  readonly pauseRequestWrites?: {
    readonly paused: Deferred.Deferred<void>;
    readonly resume: Deferred.Deferred<void>;
  };
}

const layerFlakyReleaseEventSink = (flaky: FlakyReleaseWrites) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...delegate,
        write: (input) =>
          Effect.gen(function* () {
            const failing = yield* Ref.get(flaky.failing);
            const fails = input.events.some(
              (event) =>
                (failing !== "none" &&
                  event.type === "provider-session.updated" &&
                  (event.payload.status === "stopped" || event.payload.status === "error")) ||
                (failing === "session-and-requests" && event.type === "runtime-request.updated"),
            );
            const pause = flaky.pauseRequestWrites;
            if (
              pause !== undefined &&
              input.events.some((event) => event.type === "runtime-request.updated")
            ) {
              yield* Deferred.succeed(pause.paused, undefined);
              yield* Deferred.await(pause.resume);
            }
            if (!fails) return yield* delegate.write(input);
            yield* Queue.offer(flaky.failures, undefined);
            return yield* Effect.die(new Error("simulated commit failure"));
          }),
      });
    }),
  ).pipe(Layer.provide(layerTestEventSink));

const layerPausingAttachEventSink = (pause: {
  readonly armed: Ref.Ref<boolean>;
  readonly paused: Deferred.Deferred<void>;
}) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...delegate,
        write: (input) =>
          Effect.gen(function* () {
            const attach = input.events.some((event) => event.type === "provider-session.attached");
            if (attach && (yield* Ref.getAndSet(pause.armed, false))) {
              yield* Deferred.succeed(pause.paused, undefined);
              return yield* Effect.never;
            }
            return yield* delegate.write(input);
          }),
      });
    }),
  ).pipe(Layer.provide(layerTestEventSink));

const layerReleaseRecordedEventSink = (recorded: Deferred.Deferred<void>) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...delegate,
        write: (input) =>
          delegate
            .write(input)
            .pipe(
              Effect.tap(() =>
                input.events.some(
                  (event) =>
                    event.type === "provider-session.updated" &&
                    (event.payload.status === "stopped" || event.payload.status === "error"),
                )
                  ? Deferred.succeed(recorded, undefined)
                  : Effect.void,
              ),
            ),
      });
    }),
  ).pipe(Layer.provide(layerTestEventSink));

// Holds the first stopped/error session write before it persists.
const layerPausingReleaseStatusEventSink = (pause: {
  readonly paused: Deferred.Deferred<void>;
  readonly resume: Deferred.Deferred<void>;
}) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...delegate,
        write: (input) =>
          Effect.gen(function* () {
            const releaseStatus = input.events.some(
              (event) =>
                event.type === "provider-session.updated" &&
                (event.payload.status === "stopped" || event.payload.status === "error"),
            );
            if (releaseStatus && (yield* Deferred.succeed(pause.paused, undefined))) {
              yield* Deferred.await(pause.resume);
            }
            return yield* delegate.write(input);
          }),
      });
    }),
  ).pipe(Layer.provide(layerTestEventSink));

const layerBeforeUnchangedWriteEventSink = (
  before: Ref.Ref<Effect.Effect<void>>,
  // One effect runs before each turn-item write, in order.
  beforeTurnItems: Ref.Ref<ReadonlyArray<Effect.Effect<void>>> | undefined,
) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...delegate,
        writeIfProviderThreadUnchanged: (input) =>
          Ref.getAndSet(before, Effect.void).pipe(
            Effect.flatten,
            Effect.andThen(delegate.writeIfProviderThreadUnchanged(input)),
          ),
        writeIfTurnItemUnchanged: (input) =>
          (beforeTurnItems === undefined
            ? Effect.void
            : Ref.modify(beforeTurnItems, ([next, ...rest]) => [next ?? Effect.void, rest]).pipe(
                Effect.flatten,
              )
          ).pipe(Effect.andThen(delegate.writeIfTurnItemUnchanged(input))),
      });
    }),
  ).pipe(Layer.provide(layerTestEventSink));

interface ToolCallSweepGate {
  readonly arrivals: Queue.Queue<ThreadId>;
  readonly gate: Deferred.Deferred<void>;
}

// Holds every released-tool-call sweep at its first read so a test can count concurrent sweeps.
const layerGatedToolCallSweepProjectionStore = (sweeps: ToolCallSweepGate) =>
  Layer.effect(
    ProjectionStore.ProjectionStoreV2,
    Effect.gen(function* () {
      const delegate = yield* ProjectionStore.ProjectionStoreV2;
      return ProjectionStore.ProjectionStoreV2.of({
        ...delegate,
        getThreadRecords: (threadId, fields, filter) =>
          filter?.turnItemTypes?.includes("dynamic_tool") === true &&
          !filter.turnItemTypes.includes("subagent")
            ? Queue.offer(sweeps.arrivals, threadId).pipe(
                Effect.andThen(Deferred.await(sweeps.gate)),
                Effect.andThen(delegate.getThreadRecords(threadId, fields, filter)),
              )
            : delegate.getThreadRecords(threadId, fields, filter),
      });
    }),
  ).pipe(Layer.provide(layerTestStores));

const CodexCapabilities: OrchestrationV2ProviderCapabilities = CodexProviderCapabilities;
const ExclusiveCapabilities: OrchestrationV2ProviderCapabilities = {
  ...CodexCapabilities,
  sessions: {
    ...CodexCapabilities.sessions,
    supportsMultipleProviderThreadsPerSession: false,
  },
};

interface TestProviderRuntimeState {
  readonly openCount: number;
  readonly closeCount: number;
  readonly interruptCount: number;
  readonly resumeCount: number;
  readonly unloadedNativeThreadIds: ReadonlyArray<string>;
  readonly eventQueues: ReadonlyMap<
    string,
    Queue.Queue<ProviderAdapter.ProviderAdapterEvent, Cause.Done>
  >;
}

const emptyState: TestProviderRuntimeState = {
  openCount: 0,
  closeCount: 0,
  interruptCount: 0,
  resumeCount: 0,
  unloadedNativeThreadIds: [],
  eventQueues: new Map(),
};

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const CODEX_DRIVER = ProviderDriverKind.make("codex");

const runtimePolicy = {
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: process.cwd(),
} satisfies ProviderAdapter.ProviderAdapterRuntimePolicy;

function makeProviderSession(input: {
  readonly providerSessionId: ProviderSessionId;
  readonly now: DateTime.Utc;
  readonly capabilities?: OrchestrationV2ProviderCapabilities;
}): OrchestrationV2ProviderSession {
  return {
    id: input.providerSessionId,
    driver: CODEX_DRIVER,
    providerInstanceId: modelSelection.instanceId,
    status: "ready",
    cwd: process.cwd(),
    model: "gpt-5.4",
    capabilities: input.capabilities ?? CodexCapabilities,
    createdAt: input.now,
    updatedAt: input.now,
    lastError: null,
  };
}

function makeThreadCreatedEvent(input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly threadId: ThreadId;
  readonly now: DateTime.Utc;
  readonly projectId?: ProjectId;
  readonly delegatedBy?: ThreadId;
  readonly origin?: Pick<OrchestrationV2AppThread, "createdBy" | "creationSource"> & {
    readonly lineage?: OrchestrationV2AppThread["lineage"];
  };
  readonly toolOverrides?: ThreadToolOverrides;
}) {
  return Effect.gen(function* () {
    const projectId =
      input.projectId ??
      (yield* input.idAllocator.allocate.project({
        fixtureName: "provider-session-manager",
      }));
    const providerThreadId = input.idAllocator.derive.providerThread({
      driver: CODEX_DRIVER,
      nativeThreadId: "native-thread",
    });
    const thread: OrchestrationV2AppThread = {
      createdBy: input.origin?.createdBy ?? "user",
      creationSource: input.origin?.creationSource ?? "web",
      id: input.threadId,
      projectId,
      title: "Provider session manager",
      providerInstanceId: modelSelection.instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: providerThreadId,
      lineage:
        input.origin?.lineage ??
        (input.delegatedBy === undefined
          ? { parentThreadId: null, relationshipToParent: null, rootThreadId: input.threadId }
          : {
              parentThreadId: input.delegatedBy,
              relationshipToParent: "subagent",
              rootThreadId: input.delegatedBy,
            }),
      forkedFrom: null,
      createdAt: input.now,
      updatedAt: input.now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
      ...(input.toolOverrides === undefined ? {} : { toolOverrides: input.toolOverrides }),
    };
    return {
      id: yield* input.idAllocator.allocate.event({ threadId: input.threadId }),
      type: "thread.created" as const,
      threadId: input.threadId,
      occurredAt: input.now,
      payload: thread,
    };
  });
}

function makeProviderThread(input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly threadId: ThreadId;
  readonly providerSessionId: ProviderSessionId;
  readonly now: DateTime.Utc;
  readonly nativeThreadId?: string;
}): OrchestrationV2ProviderThread {
  const nativeThreadId = input.nativeThreadId ?? "native-thread";
  return {
    id: input.idAllocator.derive.providerThread({
      driver: CODEX_DRIVER,
      nativeThreadId,
    }),
    driver: CODEX_DRIVER,
    providerInstanceId: modelSelection.instanceId,
    providerSessionId: input.providerSessionId,
    appThreadId: input.threadId,
    ownerNodeId: null,
    nativeThreadRef: {
      driver: CODEX_DRIVER,
      nativeId: nativeThreadId,
      strength: "strong",
    },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: null,
    createdAt: input.now,
    updatedAt: input.now,
  };
}

function unimplemented(detail: string) {
  return Effect.fail(
    new ProviderAdapter.ProviderAdapterProtocolError({
      driver: CODEX_DRIVER,
      detail,
    }),
  );
}

const makeProviderAdapter = Effect.fnUntraced(function* (
  state: Ref.Ref<TestProviderRuntimeState>,
  options: {
    /** While true, `getCapabilities` fails. */
    readonly capabilityReadFails?: Ref.Ref<boolean>;
    readonly failEventStream?: boolean;
    readonly normalizeThreadLoadModelSelection?: (selection: ModelSelection) => ModelSelection;
    readonly capabilities?: OrchestrationV2ProviderCapabilities;
    readonly extensionStatuses?: OrchestrationV2ProviderSession["extensionStatuses"];
    readonly startupPhase?: string;
    readonly mcpConfigs?: Ref.Ref<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >;
    readonly beforeOpen?: (input: {
      readonly providerSessionId: ProviderSessionId;
      readonly initialProviderItemIdentityVersion?: 2;
    }) => Effect.Effect<void>;
    readonly hasPendingBackgroundWork?: Effect.Effect<boolean>;
    readonly hasPendingBackgroundWorkForThread?: Effect.Effect<boolean>;
    readonly holdsIdleRelease?: Effect.Effect<boolean>;
    readonly backgroundTasksEndWithProcess?: boolean;
    readonly canResumeAfterRestart?: boolean;
    readonly runtimeIdleTimeoutMs?: number;
    readonly hangSessionScopeClose?: boolean;
    readonly startTurn?: Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
    readonly prepareCompaction?: ProviderAdapter.ProviderAdapterSessionRuntime["prepareCompaction"];
    readonly interruptTurn?: Effect.Effect<void>;
    readonly beforeUnload?: Effect.Effect<void>;
    readonly unloads?: Queue.Queue<string>;
    readonly archive?: Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
    readonly spawnBeforeOpen?: boolean;
    readonly scopeCloseReached?: Deferred.Deferred<void>;
    readonly scopeCloseGate?: Deferred.Deferred<void>;
    readonly eventStreamsEnded?: Queue.Queue<ProviderSessionId>;
    readonly viewedIdlePolicy?: () => ProviderAdapter.ViewedIdlePolicy;
    readonly requiresInstallationWhileRunning?: boolean;
  } = {},
) {
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const countClose = Effect.addFinalizer(() =>
    Ref.update(state, (current) => ({
      ...current,
      closeCount: current.closeCount + 1,
    })).pipe(
      Effect.andThen(
        options.unloads === undefined ? Effect.void : Queue.offer(options.unloads, "close"),
      ),
    ),
  );
  // Register after countClose to wedge teardown before its finalizer, matching a provider stream that never yields.
  // A gate holds only the first scope close; later sessions close normally.
  const hangClose = Effect.addFinalizer(() =>
    (options.scopeCloseReached === undefined
      ? Effect.succeed(true)
      : Deferred.succeed(options.scopeCloseReached, undefined)
    ).pipe(
      Effect.flatMap((first) =>
        options.scopeCloseGate === undefined
          ? Effect.never
          : first
            ? Deferred.await(options.scopeCloseGate)
            : Effect.void,
      ),
    ),
  );
  return ProviderAdapter.ProviderAdapter.of({
    instanceId: ProviderInstanceId.make("codex"),
    driver: CODEX_DRIVER,
    viewedIdlePolicy: options.viewedIdlePolicy ?? codexViewedIdlePolicy,
    requiresInstallationWhileRunning: options.requiresInstallationWhileRunning ?? true,
    getCapabilities: () =>
      (options.capabilityReadFails === undefined
        ? Effect.succeed(false)
        : Ref.get(options.capabilityReadFails)
      ).pipe(
        Effect.flatMap((fails) =>
          fails
            ? unimplemented("capabilities unreadable")
            : Effect.succeed(options.capabilities ?? CodexCapabilities),
        ),
      ),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
        if (options.spawnBeforeOpen === true) {
          yield* countClose;
          if (options.hangSessionScopeClose === true) yield* hangClose;
        }
        if (options.mcpConfigs !== undefined && options.spawnBeforeOpen === true) {
          const mcpConfig = yield* mcpSessions.read(input.threadId);
          yield* Ref.update(options.mcpConfigs, (configs) => [...configs, mcpConfig]);
        }
        if (options.beforeOpen !== undefined) {
          yield* options.beforeOpen(input);
        }
        if (options.mcpConfigs !== undefined && options.spawnBeforeOpen !== true) {
          const mcpConfig = yield* mcpSessions.read(input.threadId);
          yield* Ref.update(options.mcpConfigs, (configs) => [...configs, mcpConfig]);
        }
        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent, Cause.Done>();
        let session: OrchestrationV2ProviderSession = {
          ...makeProviderSession({
            providerSessionId: input.providerSessionId,
            now,
            ...(options.capabilities === undefined ? {} : { capabilities: options.capabilities }),
          }),
          ...(options.extensionStatuses === undefined
            ? {}
            : { extensionStatuses: options.extensionStatuses }),
          ...(options.startupPhase === undefined ? {} : { startupPhase: options.startupPhase }),
        };
        yield* Ref.update(state, (current) => {
          const eventQueues = new Map(current.eventQueues);
          eventQueues.set(String(input.providerSessionId), events);
          return {
            ...current,
            openCount: current.openCount + 1,
            eventQueues,
          };
        });
        if (options.spawnBeforeOpen !== true) {
          yield* countClose;
          if (options.hangSessionScopeClose === true) yield* hangClose;
        }

        const archivedNativeThreadIds = new Set<string | null | undefined>();
        return {
          instanceId: ProviderInstanceId.make("codex"),
          driver: CODEX_DRIVER,
          providerSessionId: input.providerSessionId,
          ...(options.normalizeThreadLoadModelSelection === undefined
            ? {}
            : { normalizeThreadLoadModelSelection: options.normalizeThreadLoadModelSelection }),
          get providerSession() {
            return session;
          },
          events: options.failEventStream
            ? Stream.fail(
                new ProviderAdapter.ProviderAdapterEventStreamError({
                  driver: CODEX_DRIVER,
                  providerSessionId: input.providerSessionId,
                  cause: "process exited",
                }),
              )
            : Stream.fromQueue(events).pipe(
                // A map keeps the queue's batches, as adapters' queue-backed streams do.
                Stream.map((event) => {
                  if (event.type === "provider_session.updated") session = event.providerSession;
                  return event;
                }),
                Stream.ensuring(
                  options.eventStreamsEnded === undefined
                    ? Effect.void
                    : Queue.offer(options.eventStreamsEnded, input.providerSessionId),
                ),
              ),
          ...(options.backgroundTasksEndWithProcess === false
            ? {}
            : { backgroundTasksEndWithProcess: true as const }),
          ...(options.canResumeAfterRestart === undefined
            ? {}
            : { canResumeAfterRestart: options.canResumeAfterRestart }),
          ...(options.runtimeIdleTimeoutMs === undefined
            ? {}
            : { idleTimeoutMs: options.runtimeIdleTimeoutMs }),
          ...(options.hasPendingBackgroundWork === undefined
            ? {}
            : { hasPendingBackgroundWork: options.hasPendingBackgroundWork }),
          ...(options.hasPendingBackgroundWorkForThread === undefined
            ? {}
            : {
                hasPendingBackgroundWorkForThread: () => options.hasPendingBackgroundWorkForThread!,
              }),
          ...(options.holdsIdleRelease === undefined
            ? {}
            : { holdsIdleRelease: options.holdsIdleRelease }),
          ensureThread: () => unimplemented("ensureThread unused in test"),
          resumeThread: (threadInput) =>
            Ref.update(state, (current) => ({
              ...current,
              resumeCount: current.resumeCount + 1,
            })).pipe(
              Effect.tap(() =>
                Effect.sync(() =>
                  archivedNativeThreadIds.delete(
                    threadInput.providerThread.nativeThreadRef?.nativeId,
                  ),
                ),
              ),
              Effect.as(threadInput.providerThread),
            ),
          startTurn: () => options.startTurn ?? Effect.void,
          resumeTurn: () => options.startTurn ?? Effect.void,
          compactThread: () => options.startTurn ?? Effect.void,
          ...(options.prepareCompaction === undefined
            ? {}
            : {
                prepareCompaction: options.prepareCompaction,
                applyPreparedCompaction: () => Effect.succeed(null),
                discardPreparedCompaction: () => Effect.void,
              }),
          steerTurn: () => Effect.void,
          interruptTurn: () =>
            Ref.update(state, (current) => ({
              ...current,
              interruptCount: current.interruptCount + 1,
            })).pipe(Effect.andThen(options.interruptTurn ?? Effect.void)),
          unloadThread: ({ providerThread, archive }) =>
            (options.beforeUnload ?? Effect.void).pipe(
              Effect.andThen(
                Ref.update(state, (current) => ({
                  ...current,
                  unloadedNativeThreadIds: [
                    ...current.unloadedNativeThreadIds,
                    providerThread.nativeThreadRef?.nativeId ?? "",
                  ],
                })),
              ),
              Effect.andThen(
                options.unloads === undefined
                  ? Effect.void
                  : Queue.offer(
                      options.unloads,
                      `${archive === true ? "archive" : "unload"}:${providerThread.nativeThreadRef?.nativeId}`,
                    ),
              ),
              Effect.andThen(archive === true ? (options.archive ?? Effect.void) : Effect.void),
              Effect.tap(() =>
                Effect.sync(() => {
                  if (archive === true) {
                    archivedNativeThreadIds.add(providerThread.nativeThreadRef?.nativeId);
                  }
                }),
              ),
            ),
          isThreadArchived: (providerThread) =>
            archivedNativeThreadIds.has(providerThread.nativeThreadRef?.nativeId),
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => unimplemented("readThreadSnapshot unused in test"),
          rollbackThread: () => unimplemented("rollbackThread unused in test"),
          // Like Codex, forking an archived source unarchives it.
          forkThread: ({ sourceProviderThread, targetThreadId }) =>
            Effect.sync(() => {
              archivedNativeThreadIds.delete(sourceProviderThread.nativeThreadRef?.nativeId);
              return {
                ...sourceProviderThread,
                appThreadId: targetThreadId,
                nativeThreadRef: null,
              };
            }),
        } satisfies ProviderAdapter.ProviderAdapterSessionRuntime;
      }),
  });
});

function layerTest(input: {
  readonly state: Ref.Ref<TestProviderRuntimeState>;
  readonly capabilityReadFails?: Ref.Ref<boolean>;
  readonly idleTimeoutMs?: number;
  readonly maxIdlePinMs?: number;
  readonly failEventStream?: boolean;
  readonly normalizeThreadLoadModelSelection?: (selection: ModelSelection) => ModelSelection;
  readonly capabilities?: OrchestrationV2ProviderCapabilities;
  readonly extensionStatuses?: OrchestrationV2ProviderSession["extensionStatuses"];
  readonly startupPhase?: string;
  readonly mcpConfigs?: Ref.Ref<
    ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
  >;
  readonly beforeOpen?: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly initialProviderItemIdentityVersion?: 2;
  }) => Effect.Effect<void>;
  readonly failReleaseEventWrites?: boolean;
  readonly flakyReleaseWrites?: FlakyReleaseWrites;
  readonly pauseAttachWrite?: Parameters<typeof layerPausingAttachEventSink>[0];
  readonly beforeUnchangedWrite?: Ref.Ref<Effect.Effect<void>>;
  readonly beforeTurnItemsWrite?: Ref.Ref<ReadonlyArray<Effect.Effect<void>>>;
  readonly pauseResolve?: {
    readonly armed: Ref.Ref<boolean>;
    readonly paused: Deferred.Deferred<void>;
  };
  readonly hasPendingBackgroundWork?: Effect.Effect<boolean>;
  readonly hasPendingBackgroundWorkForThread?: Effect.Effect<boolean>;
  readonly holdsIdleRelease?: Effect.Effect<boolean>;
  readonly backgroundTasksEndWithProcess?: boolean;
  readonly canResumeAfterRestart?: boolean;
  readonly runtimeIdleTimeoutMs?: number;
  readonly hangSessionScopeClose?: boolean;
  readonly startTurn?: Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
  readonly prepareCompaction?: ProviderAdapter.ProviderAdapterSessionRuntime["prepareCompaction"];
  readonly interruptTurn?: Effect.Effect<void>;
  readonly beforeUnload?: Effect.Effect<void>;
  readonly unloads?: Queue.Queue<string>;
  readonly archive?: Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
  readonly spawnBeforeOpen?: boolean;
  readonly scopeCloseReached?: Deferred.Deferred<void>;
  readonly scopeCloseGate?: Deferred.Deferred<void>;
  readonly eventStreamsEnded?: Queue.Queue<ProviderSessionId>;
  readonly retired?: Deferred.Deferred<void>;
  readonly releaseRecorded?: Deferred.Deferred<void>;
  readonly pauseReleaseStatusWrite?: {
    readonly paused: Deferred.Deferred<void>;
    readonly resume: Deferred.Deferred<void>;
  };
  readonly serverSettingsLayer?: Layer.Layer<
    ServerSettings.ServerSettingsService,
    ServerSettingsError
  >;
  readonly installationGateLayer?: Layer.Layer<ProviderInstallationGate.ProviderInstallationGate>;
  readonly hostResourcesLayer?: Layer.Layer<HostResources.HostResources>;
  readonly viewedIdlePolicy?: () => ProviderAdapter.ViewedIdlePolicy;
  readonly requiresInstallationWhileRunning?: boolean;
  readonly portDiscoveryLayer?: Layer.Layer<PortScanner.PortDiscovery>;
  readonly computerServiceLayer?: Layer.Layer<ComputerService.ComputerService>;
  readonly browserUseServiceLayer?: Layer.Layer<BrowserUseService.BrowserUseService>;
  readonly upstreamMcpPoolLayer?: Layer.Layer<UpstreamMcpPool.UpstreamMcpPool>;
  readonly pluginServiceLayer?: Layer.Layer<PluginService.PluginService>;
  readonly skillStoreLayer?: Layer.Layer<SkillStore.SkillStore>;
  readonly commandOutputLayer?: Layer.Layer<CommandOutputHub.CommandOutputHub>;
  readonly commandOutputAppend?: (input: {
    readonly threadId: ThreadId;
    readonly itemId: TurnItemId;
    readonly chunk: string;
  }) => Effect.Effect<void>;
  readonly toolCallSweepGate?: ToolCallSweepGate;
}) {
  const layerConfiguredEventSink =
    input.flakyReleaseWrites !== undefined
      ? layerFlakyReleaseEventSink(input.flakyReleaseWrites)
      : input.pauseAttachWrite !== undefined
        ? layerPausingAttachEventSink(input.pauseAttachWrite)
        : input.beforeUnchangedWrite !== undefined
          ? layerBeforeUnchangedWriteEventSink(
              input.beforeUnchangedWrite,
              input.beforeTurnItemsWrite,
            )
          : input.failReleaseEventWrites
            ? layerFailingReleaseEventSink
            : input.releaseRecorded !== undefined
              ? layerReleaseRecordedEventSink(input.releaseRecorded)
              : input.pauseReleaseStatusWrite !== undefined
                ? layerPausingReleaseStatusEventSink(input.pauseReleaseStatusWrite)
                : layerTestEventSink;
  const layerRegistry = Layer.unwrap(
    makeProviderAdapter(input.state, {
      ...(input.capabilityReadFails === undefined
        ? {}
        : { capabilityReadFails: input.capabilityReadFails }),
      failEventStream: input.failEventStream ?? false,
      ...(input.normalizeThreadLoadModelSelection === undefined
        ? {}
        : { normalizeThreadLoadModelSelection: input.normalizeThreadLoadModelSelection }),
      ...(input.capabilities === undefined ? {} : { capabilities: input.capabilities }),
      ...(input.extensionStatuses === undefined
        ? {}
        : { extensionStatuses: input.extensionStatuses }),
      ...(input.startupPhase === undefined ? {} : { startupPhase: input.startupPhase }),
      ...(input.mcpConfigs === undefined ? {} : { mcpConfigs: input.mcpConfigs }),
      ...(input.beforeOpen === undefined ? {} : { beforeOpen: input.beforeOpen }),
      ...(input.hasPendingBackgroundWork === undefined
        ? {}
        : { hasPendingBackgroundWork: input.hasPendingBackgroundWork }),
      ...(input.hasPendingBackgroundWorkForThread === undefined
        ? {}
        : { hasPendingBackgroundWorkForThread: input.hasPendingBackgroundWorkForThread }),
      ...(input.holdsIdleRelease === undefined ? {} : { holdsIdleRelease: input.holdsIdleRelease }),
      ...(input.backgroundTasksEndWithProcess === undefined
        ? {}
        : { backgroundTasksEndWithProcess: input.backgroundTasksEndWithProcess }),
      ...(input.canResumeAfterRestart === undefined
        ? {}
        : { canResumeAfterRestart: input.canResumeAfterRestart }),
      ...(input.runtimeIdleTimeoutMs === undefined
        ? {}
        : { runtimeIdleTimeoutMs: input.runtimeIdleTimeoutMs }),
      ...(input.hangSessionScopeClose === undefined
        ? {}
        : { hangSessionScopeClose: input.hangSessionScopeClose }),
      ...(input.startTurn === undefined ? {} : { startTurn: input.startTurn }),
      ...(input.prepareCompaction === undefined
        ? {}
        : { prepareCompaction: input.prepareCompaction }),
      ...(input.interruptTurn === undefined ? {} : { interruptTurn: input.interruptTurn }),
      ...(input.beforeUnload === undefined ? {} : { beforeUnload: input.beforeUnload }),
      ...(input.unloads === undefined ? {} : { unloads: input.unloads }),
      ...(input.archive === undefined ? {} : { archive: input.archive }),
      ...(input.spawnBeforeOpen === undefined ? {} : { spawnBeforeOpen: input.spawnBeforeOpen }),
      ...(input.scopeCloseReached === undefined
        ? {}
        : { scopeCloseReached: input.scopeCloseReached }),
      ...(input.scopeCloseGate === undefined ? {} : { scopeCloseGate: input.scopeCloseGate }),
      ...(input.eventStreamsEnded === undefined
        ? {}
        : { eventStreamsEnded: input.eventStreamsEnded }),
      ...(input.viewedIdlePolicy === undefined ? {} : { viewedIdlePolicy: input.viewedIdlePolicy }),
      ...(input.requiresInstallationWhileRunning === undefined
        ? {}
        : { requiresInstallationWhileRunning: input.requiresInstallationWhileRunning }),
    }).pipe(
      Effect.map((adapter) =>
        ProviderAdapterRegistry.layerSingle(
          input.retired === undefined
            ? adapter
            : { ...adapter, retired: Deferred.await(input.retired) },
        ),
      ),
    ),
  );
  const layerConfiguredMcpRegistry =
    input.pauseResolve === undefined
      ? layerTestMcpRegistry
      : layerPausingMcpRegistry(input.pauseResolve);
  const layerProjectMetadata = ProjectEnrichmentService.layer.pipe(
    Layer.provide(RepositoryIdentityResolver.layer),
    Layer.provide(ProjectFaviconResolver.layer.pipe(Layer.provide(OniProjectFileLoader.layer))),
    Layer.provideMerge(WorkspacePaths.layer),
  );
  const layerTestProjectService = RuntimeLayer.layerProjectService.pipe(
    Layer.provide(layerProjectMetadata),
    Layer.provide(layerRealGit),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provideMerge(ProjectStore.layer),
    Layer.provide(layerTestDatabase),
  );
  const layerProviderEventIngestorTest = ProviderEventIngestor.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ProviderInstanceRegistry.layerEmpty,
        layerConfiguredEventSink,
        IdAllocator.layer,
        layerTestStores,
        ThreadCommandExecutor.layer,
      ).pipe(Layer.provideMerge(layerRealGit)),
    ),
  );
  const layerCommandOutputHub =
    input.commandOutputLayer ??
    CommandOutputHub.layer.pipe(
      Layer.provide(Layer.merge(layerConfiguredEventSink, layerTestStores)),
    );
  return Layer.mergeAll(
    layerTestStores,
    layerConfiguredEventSink,
    layerTestProjectService,
    EffectOutbox.layer.pipe(Layer.provide(layerTestDatabase)),
    IdAllocator.layer,
    layerConfiguredMcpRegistry,
    McpProviderSessions.layer,
    ThreadCommandExecutor.layer,
    layerProviderEventIngestorTest,
    ...(input.pluginServiceLayer === undefined ? [] : [input.pluginServiceLayer]),
    ProviderSessionManager.layerWithOptions({
      ...(input.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: input.idleTimeoutMs }),
      ...(input.maxIdlePinMs === undefined ? {} : { maxIdlePinMs: input.maxIdlePinMs }),
    }).pipe(
      Layer.provide(
        Layer.mergeAll(
          layerRegistry.pipe(Layer.provideMerge(McpProviderSessions.layer)),
          input.commandOutputAppend === undefined
            ? layerCommandOutputHub
            : Layer.succeed(
                CommandOutputHub.CommandOutputHub,
                CommandOutputHub.CommandOutputHub.of({
                  append: input.commandOutputAppend,
                  finish: () => Effect.void,
                  subscribe: () => Stream.empty,
                  withLiveOutput: Effect.succeed,
                }),
              ),
          layerConfiguredEventSink,
          IdAllocator.layer,
          layerProviderEventIngestorTest,
          layerConfiguredMcpRegistry,
          layerTestStores,
          input.installationGateLayer ?? ProviderInstallationGate.layer,
          ThreadCommandExecutor.layer,
          ...(input.serverSettingsLayer === undefined ? [] : [input.serverSettingsLayer]),
          layerTestProjectService,
          ...(input.portDiscoveryLayer === undefined ? [] : [input.portDiscoveryLayer]),
          ...(input.computerServiceLayer === undefined ? [] : [input.computerServiceLayer]),
          ...(input.browserUseServiceLayer === undefined ? [] : [input.browserUseServiceLayer]),
          ...(input.upstreamMcpPoolLayer === undefined ? [] : [input.upstreamMcpPoolLayer]),
          ...(input.pluginServiceLayer === undefined ? [] : [input.pluginServiceLayer]),
          ...(input.skillStoreLayer === undefined ? [] : [input.skillStoreLayer]),
          ...(input.toolCallSweepGate === undefined
            ? []
            : [layerGatedToolCallSweepProjectionStore(input.toolCallSweepGate)]),
          ...(input.hostResourcesLayer === undefined ? [] : [input.hostResourcesLayer]),
        ),
      ),
    ),
  ).pipe(
    Layer.provideMerge(ThreadViewers.layer),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
}

const fakeHttpServer = HttpServer.HttpServer.of({
  address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43123),
  serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
});

const fakeEnvironment = ServerEnvironment.ServerEnvironment.of({
  getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-provider-session-manager")),
  getDescriptor: Effect.die("unused"),
});

const layerTestMcpRegistry = Layer.effect(
  McpSessionRegistry.McpSessionRegistry,
  McpSessionRegistry.__testing.make(),
).pipe(
  Layer.provide(Layer.succeed(HttpServer.HttpServer, fakeHttpServer)),
  Layer.provide(Layer.succeed(ServerEnvironment.ServerEnvironment, fakeEnvironment)),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const layerPausingMcpRegistry = (pause: {
  readonly armed: Ref.Ref<boolean>;
  readonly paused: Deferred.Deferred<void>;
}) =>
  Layer.effect(
    McpSessionRegistry.McpSessionRegistry,
    Effect.gen(function* () {
      const delegate = yield* McpSessionRegistry.McpSessionRegistry;
      return McpSessionRegistry.McpSessionRegistry.of({
        ...delegate,
        resolve: (rawToken) =>
          Ref.getAndSet(pause.armed, false).pipe(
            Effect.flatMap((armed) =>
              armed
                ? Deferred.succeed(pause.paused, undefined).pipe(Effect.andThen(Effect.never))
                : delegate.resolve(rawToken),
            ),
          ),
      });
    }),
  ).pipe(Layer.provide(layerTestMcpRegistry));

const seedBrowserAccessProject = (projectId: ProjectId) =>
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    const at = "2026-01-01T00:00:00.000Z";
    yield* projects.apply({
      aggregateKind: "project",
      aggregateId: projectId,
      sequence: 1,
      occurredAt: at,
      eventId: EventId.make(`project:${projectId}`),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "Browser access project",
        workspaceRoot: process.cwd(),
        defaultModelSelection: null,
        scripts: [],
        createdAt: at,
        updatedAt: at,
      },
    });
  });

// Settings reads fail after the first `readsBeforeFailure`, as when the secret store can't be read.
const unreadableSettings =
  (readsBeforeFailure: number) => (layer: ReturnType<typeof ServerSettings.layerTest>) =>
    Layer.effect(
      ServerSettings.ServerSettingsService,
      Effect.gen(function* () {
        const service = yield* ServerSettings.ServerSettingsService;
        let reads = 0;
        return ServerSettings.ServerSettingsService.of({
          ...service,
          getSettings: Effect.suspend(() =>
            reads++ < readsBeforeFailure
              ? service.getSettings
              : Effect.fail(
                  new ServerSettingsError({
                    settingsPath: "settings.json",
                    operation: "read-secret",
                  }),
                ),
          ),
        });
      }),
    ).pipe(Layer.provide(layer));

const TEST_COMPUTER_MCP_SERVER = {
  command: "/usr/local/bin/cua-driver",
  args: ["mcp"],
  env: {},
} as const;

const layerTestComputerServiceReady = Layer.succeed(
  ComputerService.ComputerService,
  ComputerService.ComputerService.of({
    mcpServer: Effect.succeedSome(TEST_COMPUTER_MCP_SERVER),
    status: Effect.succeed({
      state: "ready",
      installed: true,
      supported: true,
      running: true,
      permissionMode: "agent",
      permissions: { accessibility: true, screenRecording: true },
    } as never),
    daemonEndpoint: Effect.die("unused in test"),
    changes: Stream.empty,
  }),
);

const layerTestBrowserUseServiceReady = Layer.succeed(
  BrowserUseService.BrowserUseService,
  BrowserUseService.BrowserUseService.of({
    ready: Effect.succeed(true),
    session: () => Effect.die("unused in test"),
    endSession: () => Effect.void,
    status: Effect.succeed({ state: "ready", installed: true, supported: true } as never),
  }),
);

function makeTestUpstreamMcpPoolLayer(
  overrides: Partial<UpstreamMcpPool.UpstreamMcpPool["Service"]> = {},
) {
  return Layer.succeed(
    UpstreamMcpPool.UpstreamMcpPool,
    UpstreamMcpPool.UpstreamMcpPool.of({
      prime: () => Effect.void,
      tools: () => Effect.succeed([]),
      serversForThread: () => Effect.succeed([]),
      fingerprint: () => Effect.undefined,
      listed: () => new Map(),
      call: () => Effect.die("unused in test"),
      listResources: () => Effect.succeed([]),
      readResource: () => Effect.die("unused in test"),
      forgetThread: () => Effect.void,
      sessionEnded: () => Effect.void,
      execEnded: () => Effect.void,
      serverChanged: () => Effect.void,
      policyChanged: Effect.void,
      threadChanged: () => Effect.succeed(false),
      signInTarget: () => Effect.undefined,
      statusForThread: () => Effect.succeed([]),
      ...overrides,
    }),
  );
}

function makeTestPluginServiceLayer(sessionTools: PluginToolsSnapshot) {
  return Layer.succeed(
    PluginService.PluginService,
    PluginService.PluginService.of({
      list: Effect.die("unused in test"),
      get: () => Effect.die("unused in test"),
      changes: Stream.empty,
      revision: Effect.succeed(0),
      inspect: () => Effect.die("unused in test"),
      install: () => Effect.die("unused in test"),
      checkUpdate: () => Effect.die("unused in test"),
      applyUpdate: () => Effect.die("unused in test"),
      setEnabled: () => Effect.die("unused in test"),
      setConfig: () => Effect.die("unused in test"),
      uninstall: () => Effect.die("unused in test"),
      discardStaging: () => Effect.void,
      rescanNative: Effect.die("unused in test"),
      importNative: () => Effect.die("unused in test"),
      setShareWithMachines: () => Effect.die("unused in test"),
      exportSyncablePlugin: () => Effect.die("unused in test"),
      applyApprovedSyncedPlugin: () => Effect.die("unused in test"),
      removeSyncedPlugin: () => Effect.die("unused in test"),
      sessionTools: Effect.succeed(sessionTools),
      rules: Effect.succeed([]),
    }),
  );
}

function makeTestSkillStoreLayer(skills: ReadonlyArray<SkillStore.StoredSkill>, revision = 1) {
  return Layer.succeed(
    SkillStore.SkillStore,
    SkillStore.SkillStore.of({
      list: Effect.succeed(skills),
      get: (slug) =>
        Effect.succeed(Option.fromNullishOr(skills.find((skill) => skill.slug === slug))),
      read: () => Effect.die("unused in test"),
      preview: () => Effect.die("unused in test"),
      install: () => Effect.die("unused in test"),
      checkUpdate: () => Effect.die("unused in test"),
      applyUpdate: () => Effect.die("unused in test"),
      remove: () => Effect.die("unused in test"),
      importNative: () => Effect.die("unused in test"),
      registerPluginSkills: () => Effect.die("unused in test"),
      unregisterPluginSkills: () => Effect.void,
      linkNative: () => Effect.void,
      reloadFromDisk: () => Effect.succeed(false),
      applySyncedSkill: () => Effect.die("unused in test"),
      removeSyncedSkill: () => Effect.die("unused in test"),
      exportSyncableSkills: () => Effect.succeed([]),
      subscribeSyncChanges: Effect.succeed(Stream.empty),
      revision: Effect.succeed(revision),
      changes: Stream.empty,
    }),
  );
}

function runBrowserAccessScenario(input: {
  readonly enableAgentBrowserAccess: boolean;
  readonly projectOverride: boolean;
  readonly deviceOverride?: boolean;
  readonly computer?: {
    readonly enabled: boolean;
    readonly projectOverride?: boolean;
    readonly providers?: Readonly<Record<string, boolean>>;
  };
  readonly browserUse?: {
    readonly enabled: boolean;
    readonly target?: AgentBrowserUseTarget;
    readonly projectOverride?: boolean;
  };
  readonly enableAgentDeviceAccess?: boolean;
  readonly enableDeviceSupport?: boolean;
  readonly createThread?: boolean;
  readonly projectExists?: boolean;
  readonly delegatedBy?: ThreadId;
  readonly toolOverrides?: ThreadToolOverrides;
  readonly settingsUnreadable?: boolean;
  readonly settingsReadsBeforeFailure?: number;
  readonly mcpServers?: ServerSettingsType["mcpServers"];
  readonly projectMcpServers?: McpServerProjectOverrides;
  readonly disabledAgentMcpServers?: ReadonlyArray<string>;
  readonly upstreamMcpPoolLayer?: Layer.Layer<UpstreamMcpPool.UpstreamMcpPool>;
  readonly skillStoreLayer?: Layer.Layer<SkillStore.SkillStore>;
  readonly requireOpenSuccess?: boolean;
}) {
  return Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >([]);
    const projectId = ProjectId.make("project-provider-session-manager-browser-access");
    const threadId = ThreadId.make("thread-provider-session-manager-browser-access");

    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      if (input.projectExists !== false) {
        yield* seedBrowserAccessProject(projectId);
      }
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      if (input.createThread !== false) {
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({
              idAllocator,
              threadId,
              now,
              projectId,
              ...(input.delegatedBy === undefined ? {} : { delegatedBy: input.delegatedBy }),
              ...(input.toolOverrides === undefined ? {} : { toolOverrides: input.toolOverrides }),
            }),
          ],
        });
      }
      const open = manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
      yield* input.requireOpenSuccess === true ? open : open.pipe(Effect.ignore);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 1_000,
          mcpConfigs,
          ...(input.computer === undefined
            ? {}
            : { computerServiceLayer: layerTestComputerServiceReady }),
          ...(input.browserUse === undefined
            ? {}
            : { browserUseServiceLayer: layerTestBrowserUseServiceReady }),
          ...(input.upstreamMcpPoolLayer === undefined
            ? {}
            : { upstreamMcpPoolLayer: input.upstreamMcpPoolLayer }),
          ...(input.skillStoreLayer === undefined
            ? {}
            : { skillStoreLayer: input.skillStoreLayer }),
          serverSettingsLayer: (input.settingsUnreadable === true ||
            input.settingsReadsBeforeFailure !== undefined
            ? unreadableSettings(input.settingsReadsBeforeFailure ?? 0)
            : (layer: ReturnType<typeof ServerSettings.layerTest>) => layer)(
            ServerSettings.layerTest({
              enableAgentBrowserAccess: input.enableAgentBrowserAccess,
              enableAgentBrowserUse: input.browserUse?.enabled ?? false,
              ...(input.browserUse?.target === undefined
                ? {}
                : { agentBrowserUseTarget: input.browserUse.target }),
              enableAgentComputerAccess: input.computer?.enabled ?? false,
              agentComputerAccessProviders: input.computer?.providers ?? {},
              ...(input.mcpServers === undefined ? {} : { mcpServers: input.mcpServers }),
              ...(input.disabledAgentMcpServers === undefined
                ? {}
                : { disabledAgentMcpServers: input.disabledAgentMcpServers }),
              ...(input.enableAgentDeviceAccess === undefined
                ? {}
                : { enableAgentDeviceAccess: input.enableAgentDeviceAccess }),
              ...(input.enableDeviceSupport === undefined
                ? {}
                : { enableDeviceSupport: input.enableDeviceSupport }),
              projectSettingsOverrides: {
                [projectId]: {
                  enableAgentBrowserAccess: input.projectOverride,
                  ...(input.deviceOverride === undefined
                    ? {}
                    : { enableAgentDeviceAccess: input.deviceOverride }),
                  ...(input.computer?.projectOverride === undefined
                    ? {}
                    : { enableAgentComputerAccess: input.computer.projectOverride }),
                  ...(input.browserUse?.projectOverride === undefined
                    ? {}
                    : { enableAgentBrowserUse: input.browserUse.projectOverride }),
                  ...(input.projectMcpServers === undefined
                    ? {}
                    : { mcpServers: input.projectMcpServers }),
                },
              },
            }),
          ),
        }),
      ),
    );

    return (yield* Ref.get(mcpConfigs))[0];
  });
}

it.effect("ProviderSessionManagerV2 opens independent sessions concurrently", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const openStartedCount = yield* Ref.make(0);
    const firstOpenStarted = yield* Deferred.make<void>();
    const secondOpenStarted = yield* Deferred.make<void>();
    const releaseOpens = yield* Deferred.make<void>();
    const beforeOpen = () =>
      Effect.gen(function* () {
        const openNumber = yield* Ref.modify(openStartedCount, (count) => [count + 1, count + 1]);
        yield* Deferred.succeed(openNumber === 1 ? firstOpenStarted : secondOpenStarted, undefined);
        yield* Deferred.await(releaseOpens);
      });

    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const firstThreadId = ThreadId.make("thread-provider-session-manager-concurrent-a");
      const secondThreadId = ThreadId.make("thread-provider-session-manager-concurrent-b");
      const firstProviderSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: firstThreadId,
      });
      const secondProviderSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: secondThreadId,
      });

      yield* eventSink.write({
        events: [
          yield* makeThreadCreatedEvent({ idAllocator, threadId: firstThreadId, now }),
          yield* makeThreadCreatedEvent({ idAllocator, threadId: secondThreadId, now }),
        ],
      });
      const firstFiber = yield* manager
        .open({
          threadId: firstThreadId,
          providerSessionId: firstProviderSessionId,
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(firstOpenStarted);
      const secondFiber = yield* manager
        .open({
          threadId: secondThreadId,
          providerSessionId: secondProviderSessionId,
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.forkScoped);

      yield* Deferred.await(secondOpenStarted);
      assert.equal(yield* Ref.get(openStartedCount), 2);
      yield* Deferred.succeed(releaseOpens, undefined);
      const [firstRuntime, secondRuntime] = yield* Effect.all([
        Fiber.join(firstFiber),
        Fiber.join(secondFiber),
      ]);
      assert.notStrictEqual(firstRuntime, secondRuntime);
      assert.equal((yield* Ref.get(state)).openCount, 2);
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          beforeOpen,
        }),
      ),
    );
  }),
);

it.effect("ProviderSessionManagerV2 closes every live session for a provider instance", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const eventStreamsEnded = yield* Queue.unbounded<ProviderSessionId>();
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const firstThreadId = ThreadId.make("thread-provider-session-manager-logout-a");
      const secondThreadId = ThreadId.make("thread-provider-session-manager-logout-b");
      const firstProviderSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: firstThreadId,
      });
      const secondProviderSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: secondThreadId,
      });

      yield* eventSink.write({
        events: [
          yield* makeThreadCreatedEvent({ idAllocator, threadId: firstThreadId, now }),
          yield* makeThreadCreatedEvent({ idAllocator, threadId: secondThreadId, now }),
        ],
      });
      yield* manager.open({
        threadId: firstThreadId,
        providerSessionId: firstProviderSessionId,
        modelSelection,
        runtimePolicy,
      });
      yield* manager.open({
        threadId: secondThreadId,
        providerSessionId: secondProviderSessionId,
        modelSelection,
        runtimePolicy,
      });

      yield* manager.closeInstance(modelSelection.instanceId);

      assert.isTrue(Option.isNone(yield* manager.get(firstProviderSessionId)));
      assert.isTrue(Option.isNone(yield* manager.get(secondProviderSessionId)));
      assert.equal((yield* Ref.get(state)).closeCount, 2);
      // Like Codex and Claude, the fake adapter never ends its event queue; release must still stop the pump.
      const ended = [yield* Queue.take(eventStreamsEnded), yield* Queue.take(eventStreamsEnded)];
      assert.sameMembers(ended, [firstProviderSessionId, secondProviderSessionId]);
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          eventStreamsEnded,
        }),
      ),
    );
  }),
);

it.effect("an update waits for a busy shared runtime to close before replacing its tools", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const backgroundWork = yield* Ref.make(false);
    const gate = yield* ProviderInstallationGate.ProviderInstallationGate;
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-update");
      const providerSessionId = idAllocator.derive.providerSession({
        providerInstanceId: modelSelection.instanceId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const input = { threadId, providerSessionId, modelSelection, runtimePolicy };
      const runtime = yield* manager.open(input);
      const providerThread = makeProviderThread({ idAllocator, threadId, providerSessionId, now });
      yield* runtime.resumeThread({ providerThread });
      const updated = yield* Deferred.make<number>();
      const update = yield* manager.holdForTurnStart(
        {
          providerSessionId,
          providerThreadId: providerThread.id,
          runOrdinal: 1,
        },
        Effect.gen(function* () {
          const fiber = yield* gate
            .update(
              [modelSelection.instanceId],
              Effect.gen(function* () {
                yield* Deferred.succeed(updated, (yield* Ref.get(state)).closeCount);
              }),
            )
            .pipe(Effect.forkScoped({ startImmediately: true }));
          assert.isFalse(yield* Deferred.isDone(updated));
          assert.isTrue(yield* manager.isLive(providerSessionId));
          return fiber;
        }),
      );
      yield* Fiber.join(update);
      assert.equal(yield* Deferred.await(updated), 1);
      const replacement = yield* manager.open(input);
      assert.notStrictEqual(replacement, runtime);
      yield* replacement.resumeThread({ providerThread });
      assert.equal((yield* Ref.get(state)).resumeCount, 2);
      assert.equal((yield* Ref.get(state)).openCount, 2);

      // A timer that found background work must still wake for a later update.
      yield* Ref.set(backgroundWork, true);
      yield* TestClock.adjust("1 minute");
      assert.isTrue(yield* manager.isLive(providerSessionId));
      yield* Ref.set(backgroundWork, false);
      yield* gate.update([modelSelection.instanceId], Effect.void);
      assert.equal((yield* Ref.get(state)).closeCount, 2);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          hasPendingBackgroundWork: Ref.get(backgroundWork),
          installationGateLayer: Layer.succeed(
            ProviderInstallationGate.ProviderInstallationGate,
            gate,
          ),
        }),
      ),
    );
  }).pipe(Effect.provide(ProviderInstallationGate.layer)),
);

it.effect(
  "an update waiting on background work closes a viewed runtime at the next idle check",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const backgroundWork = yield* Ref.make(true);
      const gate = yield* ProviderInstallationGate.ProviderInstallationGate;
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-update-after-background-work");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const runtime = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* (yield* ThreadViewers.ThreadViewers).view(threadId);
        yield* runtime.resumeThread({
          providerThread: makeProviderThread({ idAllocator, threadId, providerSessionId, now }),
        });
        const updated = yield* Deferred.make<void>();
        yield* gate
          .update([modelSelection.instanceId], Deferred.succeed(updated, undefined))
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* TestClock.adjust("1 second");
        assert.isTrue(yield* manager.isLive(providerSessionId));

        // Work that ends without a provider event leaves the next idle check to notice.
        yield* Ref.set(backgroundWork, false);
        yield* TestClock.adjust("2 minutes");
        assert.isFalse(yield* manager.isLive(providerSessionId));
        assert.isTrue(yield* Deferred.isDone(updated));
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            hasPendingBackgroundWork: Ref.get(backgroundWork),
            installationGateLayer: Layer.succeed(
              ProviderInstallationGate.ProviderInstallationGate,
              gate,
            ),
          }),
        ),
      );
    }).pipe(Effect.provide(ProviderInstallationGate.layer)),
);

it.effect("ProviderSessionManagerV2 releases sessions when their provider instance retires", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const eventStreamsEnded = yield* Queue.unbounded<ProviderSessionId>();
    const retired = yield* Deferred.make<void>();
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-retired");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
      assert.isTrue(yield* manager.isLive(providerSessionId));

      yield* Deferred.succeed(retired, undefined);

      assert.equal(yield* Queue.take(eventStreamsEnded), providerSessionId);
      assert.isFalse(yield* manager.isLive(providerSessionId));
      assert.equal((yield* Ref.get(state)).closeCount, 1);
    });

    yield* effect.pipe(
      Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, eventStreamsEnded, retired })),
    );
  }),
);

it.effect("ProviderSessionManagerV2 opens a duplicate session only once", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const openStartedCount = yield* Ref.make(0);
    const firstOpenStarted = yield* Deferred.make<void>();
    const releaseOpen = yield* Deferred.make<void>();
    const beforeOpen = () =>
      Ref.updateAndGet(openStartedCount, (count) => count + 1).pipe(
        Effect.tap(() => Deferred.succeed(firstOpenStarted, undefined)),
        Effect.andThen(Deferred.await(releaseOpen)),
      );

    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-single-flight");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      const open = manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });

      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const firstFiber = yield* open.pipe(Effect.forkScoped);
      yield* Deferred.await(firstOpenStarted);
      const secondFiber = yield* open.pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      assert.equal(yield* Ref.get(openStartedCount), 1);

      yield* Deferred.succeed(releaseOpen, undefined);
      const [firstRuntime, secondRuntime] = yield* Effect.all([
        Fiber.join(firstFiber),
        Fiber.join(secondFiber),
      ]);
      assert.strictEqual(firstRuntime, secondRuntime);
      assert.equal((yield* Ref.get(state)).openCount, 1);
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          beforeOpen,
        }),
      ),
    );
  }),
);

it.effect("ProviderSessionManagerV2 cleans up an open interrupted mid-handshake", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >([]);
    const handshakeStarted = yield* Deferred.make<void>();
    const holdHandshake = yield* Ref.make(true);
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-interrupted-open");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });

      const opening = yield* manager
        .open({ threadId, providerSessionId, modelSelection, runtimePolicy })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(handshakeStarted);
      const issued = (yield* Ref.get(mcpConfigs)).at(-1);
      const token = issued?.authorizationHeader.replace(/^Bearer\s+/, "");
      assert.isDefined(token);
      assert.isDefined(yield* registry.resolve(token!));

      yield* Fiber.interrupt(opening);

      assert.equal((yield* Ref.get(state)).closeCount, 1);
      assert.isUndefined(yield* registry.resolve(token!));
      assert.isUndefined(yield* mcpSessions.read(threadId));
      assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));

      yield* Ref.set(holdHandshake, false);
      yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
      const replacement = (yield* Ref.get(mcpConfigs)).at(-1);
      const replacementToken = replacement?.authorizationHeader.replace(/^Bearer\s+/, "");
      assert.isDefined(replacementToken);
      assert.notEqual(replacementToken, token);
      const projection = yield* projectionStore.getThreadProjection(threadId);
      assert.equal(projection.providerSessions.at(-1)?.status, "ready");

      yield* manager.close(providerSessionId);
      assert.isUndefined(yield* registry.resolve(replacementToken!));
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          mcpConfigs,
          beforeOpen: () =>
            Ref.get(holdHandshake).pipe(
              Effect.flatMap((hold) =>
                hold
                  ? Deferred.succeed(handshakeStarted, undefined).pipe(Effect.andThen(Effect.never))
                  : Effect.void,
              ),
            ),
          spawnBeforeOpen: true,
        }),
      ),
    );
  }),
);

it.effect.each([
  { resume: "native resume", supportsNativeResume: true, minutes: 2 },
  { resume: "native resume and a viewer", supportsNativeResume: true, viewed: true, minutes: 8 },
  { resume: "no native resume", supportsNativeResume: false, minutes: 30 },
  {
    resume: "turn resume but no restart resume",
    supportsNativeResume: true,
    canResumeAfterRestart: false,
    minutes: 30,
  },
  {
    resume: "restart resume and its own idle timeout",
    supportsNativeResume: true,
    canResumeAfterRestart: true,
    runtimeIdleTimeoutMs: 30 * 60_000,
    minutes: 30,
  },
])(
  "ProviderSessionManagerV2 releases an idle session with $resume after $minutes minutes",
  ({ supportsNativeResume, canResumeAfterRestart, runtimeIdleTimeoutMs, viewed, minutes }) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const capabilities = {
        ...CodexCapabilities,
        turns: { ...CodexCapabilities.turns, supportsNativeResume },
      };
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const threadId = ThreadId.make("thread-default-idle-timeout");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId, now: yield* DateTime.now }),
          ],
        });
        const runtime = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        if (viewed) {
          yield* (yield* ThreadViewers.ThreadViewers).view(threadId);
          const thread = { idAllocator, threadId, providerSessionId, now: yield* DateTime.now };
          const previous = makeProviderThread({ ...thread, nativeThreadId: "before-clear" });
          yield* runtime.resumeThread({ providerThread: previous });
          yield* manager.holdForTurnStart(
            { providerSessionId, providerThreadId: previous.id, runOrdinal: 1 },
            Effect.void,
          );
          yield* runtime.resumeThread({ providerThread: makeProviderThread(thread) });
        }
        yield* TestClock.adjust(minutes * 60_000 - 1_000);
        assert.isTrue(yield* manager.isLive(providerSessionId));
        if (viewed) {
          assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, ["before-clear"]);
        }
        yield* TestClock.adjust("1 second");
        assert.isFalse(yield* manager.isLive(providerSessionId));
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            capabilities,
            ...(canResumeAfterRestart === undefined ? {} : { canResumeAfterRestart }),
            ...(runtimeIdleTimeoutMs === undefined ? {} : { runtimeIdleTimeoutMs }),
          }),
        ),
      );
    }),
);

it.effect.each(["completed", "stalled"] as const)(
  "ProviderSessionManagerV2 defers idle release for a background compaction up to the pin limit (%s)",
  (outcome) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const started = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-background-compaction");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const runtime = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
        });
        const preparing = yield* runtime.prepareCompaction!({
          providerThread,
          modelSelection,
        }).pipe(Effect.scoped, Effect.forkChild);

        yield* Deferred.await(started);
        yield* TestClock.adjust("2 minutes");
        assert.isTrue(yield* manager.isLive(providerSessionId));
        if (outcome === "completed") {
          yield* Deferred.succeed(finish, undefined);
          const prepared = yield* Fiber.join(preparing);
          // A ready copy is lost with its session, so the pin holds until the copy is discarded.
          yield* TestClock.adjust("2 minutes");
          assert.isTrue(yield* manager.isLive(providerSessionId));
          yield* runtime.discardPreparedCompaction!(prepared!);
        }
        yield* TestClock.adjust(outcome === "stalled" ? "4 minutes" : "2 minutes");
        assert.isFalse(yield* manager.isLive(providerSessionId));
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            capabilities: ExclusiveCapabilities,
            maxIdlePinMs: 4 * 60_000,
            prepareCompaction: () =>
              Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(finish)),
                Effect.as({
                  nativeThreadId: "copy",
                  sourceNativeThreadId: "native-thread",
                  cutPoint: "cut",
                }),
              ),
          }),
        ),
      );
    }),
);

it.effect.each([
  { label: "Claude", policy: claudeViewedIdlePolicy },
  { label: "Antigravity", policy: antigravityViewedIdlePolicy },
])(
  "ProviderSessionManagerV2 keeps viewed exclusive $label sessions warm up to 10 minutes",
  ({ policy }) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const viewers = yield* ThreadViewers.ThreadViewers;
        const now = yield* DateTime.now;
        const viewedThreadId = ThreadId.make("thread-exclusive-viewed");
        const unviewedThreadId = ThreadId.make("thread-exclusive-unviewed");
        const viewedSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId: viewedThreadId,
        });
        const unviewedSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId: unviewedThreadId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: viewedThreadId, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: unviewedThreadId, now }),
          ],
        });
        yield* viewers.view(viewedThreadId);
        yield* manager.open({
          threadId: viewedThreadId,
          providerSessionId: viewedSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* manager.open({
          threadId: unviewedThreadId,
          providerSessionId: unviewedSessionId,
          modelSelection,
          runtimePolicy,
        });

        yield* TestClock.adjust("2 minutes");
        assert.isFalse(yield* manager.isLive(unviewedSessionId));
        assert.isTrue(yield* manager.isLive(viewedSessionId));

        yield* TestClock.adjust(8 * 60_000 - 1_000);
        assert.isTrue(yield* manager.isLive(viewedSessionId));
        yield* TestClock.adjust("1 second");
        assert.isFalse(yield* manager.isLive(viewedSessionId));
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            capabilities: ClaudeProviderCapabilities,
            viewedIdlePolicy: policy,
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 releases idle sessions under HostResources memory pressure",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const eventStreamsEnded = yield* Queue.unbounded<ProviderSessionId>();
      const pressureRef = yield* SubscriptionRef.make<HostPressure>(CALM_HOST_PRESSURE);
      const hostResourcesLayer = Layer.succeed(
        HostResources.HostResources,
        HostResources.HostResources.of({
          read: Effect.die("unused"),
          pressure: SubscriptionRef.changes(pressureRef),
          readPressure: SubscriptionRef.get(pressureRef),
        }),
      );
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const viewers = yield* ThreadViewers.ThreadViewers;
        const now = yield* DateTime.now;
        const viewedThreadId = ThreadId.make("thread-pressure-viewed");
        const unviewedThreadId = ThreadId.make("thread-pressure-unviewed");
        const busyThreadId = ThreadId.make("thread-pressure-busy");
        const viewedSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId: viewedThreadId,
        });
        const unviewedSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId: unviewedThreadId,
        });
        const busySessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId: busyThreadId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: viewedThreadId, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: unviewedThreadId, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: busyThreadId, now }),
          ],
        });
        yield* viewers.view(viewedThreadId);
        yield* manager.open({
          threadId: viewedThreadId,
          providerSessionId: viewedSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* manager.open({
          threadId: unviewedThreadId,
          providerSessionId: unviewedSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* manager.open({
          threadId: busyThreadId,
          providerSessionId: busySessionId,
          modelSelection,
          runtimePolicy,
        });
        const busyProviderThread = makeProviderThread({
          idAllocator,
          threadId: busyThreadId,
          providerSessionId: busySessionId,
          now,
        });

        // Move past the initial open-pressure grace window.
        yield* TestClock.adjust("3 seconds");

        const holdStarted = yield* Deferred.make<void>();
        const releaseHold = yield* Deferred.make<void>();
        const holdFiber = yield* manager
          .holdForTurnStart(
            {
              providerSessionId: busySessionId,
              providerThreadId: busyProviderThread.id,
              runOrdinal: 1,
            },
            Deferred.succeed(holdStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseHold)),
            ),
          )
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.await(holdStarted);

        // Elevated pressure releases unviewed resumable idle sessions while keeping viewed and held ones.
        yield* SubscriptionRef.set(pressureRef, {
          ...CALM_HOST_PRESSURE,
          memory: "elevated",
        } satisfies HostPressure);
        assert.equal(yield* Queue.take(eventStreamsEnded), unviewedSessionId);
        assert.isFalse(yield* manager.isLive(unviewedSessionId));
        assert.isTrue(yield* manager.isLive(viewedSessionId));
        assert.isTrue(yield* manager.isLive(busySessionId));

        // Severe pressure releases viewed idle sessions too, but never a held turn.
        yield* SubscriptionRef.set(pressureRef, {
          ...CALM_HOST_PRESSURE,
          memory: "severe",
        } satisfies HostPressure);
        assert.equal(yield* Queue.take(eventStreamsEnded), viewedSessionId);
        assert.isFalse(yield* manager.isLive(viewedSessionId));
        assert.isTrue(yield* manager.isLive(busySessionId));

        // A freshly opened session under already-severe pressure survives the short handoff grace
        // so turn startup can acquire its hold before pressure reclaims it.
        const freshThreadId = ThreadId.make("thread-pressure-fresh");
        const freshSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId: freshThreadId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId: freshThreadId, now })],
        });
        yield* manager.open({
          threadId: freshThreadId,
          providerSessionId: freshSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* TestClock.adjust("1 second");
        assert.isTrue(yield* manager.isLive(freshSessionId));
        yield* TestClock.adjust("2 seconds");
        assert.equal(yield* Queue.take(eventStreamsEnded), freshSessionId);
        assert.isFalse(yield* manager.isLive(freshSessionId));

        // Releasing the hold under ongoing severe pressure releases the idle session right away.
        yield* Deferred.succeed(releaseHold, undefined);
        yield* Fiber.join(holdFiber);
        assert.equal(yield* Queue.take(eventStreamsEnded), busySessionId);
        assert.isFalse(yield* manager.isLive(busySessionId));
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            capabilities: ClaudeProviderCapabilities,
            viewedIdlePolicy: claudeViewedIdlePolicy,
            eventStreamsEnded,
            hostResourcesLayer,
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 does not spin under severe pressure while pinned, then closes once unpinned",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const backgroundWork = yield* Ref.make(true);
      const probeCount = yield* Ref.make(0);
      const pressureRef = yield* SubscriptionRef.make<HostPressure>({
        ...CALM_HOST_PRESSURE,
        memory: "elevated",
      });
      const hostResourcesLayer = Layer.succeed(
        HostResources.HostResources,
        HostResources.HostResources.of({
          read: Effect.die("unused"),
          pressure: SubscriptionRef.changes(pressureRef),
          readPressure: SubscriptionRef.get(pressureRef),
        }),
      );
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const viewers = yield* ThreadViewers.ThreadViewers;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-pressure-pinned");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* viewers.view(threadId);
        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });

        // Escalate to severe pressure while pinned by background work.
        yield* TestClock.adjust("3 seconds");
        yield* SubscriptionRef.set(pressureRef, {
          ...CALM_HOST_PRESSURE,
          memory: "severe",
        } satisfies HostPressure);
        yield* TestClock.adjust("10 seconds");
        assert.isTrue(yield* manager.isLive(providerSessionId));
        // Pinned check must fire once for the severe wake, not spin.
        assert.equal(yield* Ref.get(probeCount), 1);

        // Once background work finishes, ongoing severe pressure prevents viewed extension at the next 2m check.
        yield* Ref.set(backgroundWork, false);
        yield* TestClock.adjust("2 minutes");
        assert.isFalse(yield* manager.isLive(providerSessionId));
        // 1 pinned probe + 1 unpinned decision probe + 1 pre-removal keepIf recheck under requestEventPermit.
        assert.equal(yield* Ref.get(probeCount), 3);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            capabilities: ClaudeProviderCapabilities,
            viewedIdlePolicy: claudeViewedIdlePolicy,
            hasPendingBackgroundWork: Ref.updateAndGet(probeCount, (n) => n + 1).pipe(
              Effect.andThen(Ref.get(backgroundWork)),
            ),
            hostResourcesLayer,
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 spares non-resumable and custom-timeout sessions on elevated pressure, releases them on severe, and re-arms after recovery",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const eventStreamsEnded = yield* Queue.unbounded<ProviderSessionId>();
      const backgroundWork = yield* Ref.make(true);
      const pressureRef = yield* SubscriptionRef.make<HostPressure>(CALM_HOST_PRESSURE);
      const hostResourcesLayer = Layer.succeed(
        HostResources.HostResources,
        HostResources.HostResources.of({
          read: Effect.die("unused"),
          pressure: SubscriptionRef.changes(pressureRef),
          readPressure: SubscriptionRef.get(pressureRef),
        }),
      );
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-pressure-non-resumable");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });

        yield* TestClock.adjust("3 seconds");
        // Elevated pressure spares a non-resumable session even when unviewed.
        yield* SubscriptionRef.set(pressureRef, {
          ...CALM_HOST_PRESSURE,
          memory: "elevated",
        } satisfies HostPressure);
        yield* TestClock.adjust("1 second");
        assert.isTrue(yield* manager.isLive(providerSessionId));

        // Severe pressure wakes while pinned, then pressure calms down across a full timeout retry.
        yield* SubscriptionRef.set(pressureRef, {
          ...CALM_HOST_PRESSURE,
          memory: "severe",
        } satisfies HostPressure);
        yield* TestClock.adjust("1 second");
        assert.isTrue(yield* manager.isLive(providerSessionId));
        yield* SubscriptionRef.set(pressureRef, CALM_HOST_PRESSURE);
        yield* TestClock.adjust("30 minutes");
        assert.isTrue(yield* manager.isLive(providerSessionId));

        // After recovery and unpinning, a subsequent severe spike wakes and releases immediately.
        yield* Ref.set(backgroundWork, false);
        yield* SubscriptionRef.set(pressureRef, {
          ...CALM_HOST_PRESSURE,
          memory: "severe",
        } satisfies HostPressure);
        assert.equal(yield* Queue.take(eventStreamsEnded), providerSessionId);
        assert.isFalse(yield* manager.isLive(providerSessionId));
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            canResumeAfterRestart: false,
            hasPendingBackgroundWork: Ref.get(backgroundWork),
            eventStreamsEnded,
            hostResourcesLayer,
          }),
        ),
      );
    }),
);

it.effect("ProviderSessionManagerV2 ends viewed idle retention early when policy invalidates", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const invalidated = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const viewers = yield* ThreadViewers.ThreadViewers;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-viewed-invalidated");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      yield* viewers.view(threadId);
      yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });

      yield* TestClock.adjust("3 minutes");
      assert.isTrue(yield* manager.isLive(providerSessionId));

      yield* Deferred.succeed(invalidated, undefined);
      yield* TestClock.adjust("1 second");
      assert.isFalse(yield* manager.isLive(providerSessionId));
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          capabilities: ClaudeProviderCapabilities,
          viewedIdlePolicy: () => ({
            timeoutMs: 10 * 60_000,
            invalidated: Deferred.await(invalidated),
          }),
        }),
      ),
    );
  }),
);

it.effect(
  "ProviderSessionManagerV2 releases a session when maxIdlePinMs expires even with a pending runtime request",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-pin-expiry-runtime-request");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
        const requestId = RuntimeRequestId.make("req-pin-expiry");
        const requestNodeId = idAllocator.derive.nodeFromProviderItem({
          driver: CODEX_DRIVER,
          nativeItemId: "req-pin-expiry",
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId, now }),
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "runtime-request.updated",
              threadId,
              nodeId: requestNodeId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: {
                id: requestId,
                nodeId: requestNodeId,
                providerTurnId: null,
                nativeRequestRef: null,
                kind: "command",
                status: "pending",
                responseCapability: { type: "live", providerSessionId },
                createdAt: now,
                resolvedAt: null,
              },
            },
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "node.updated",
              threadId,
              runId,
              nodeId: requestNodeId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: {
                id: requestNodeId,
                threadId,
                runId,
                parentNodeId: null,
                rootNodeId: idAllocator.derive.rootNode({ runId }),
                kind: "approval_request",
                status: "running",
                countsForRun: false,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                runtimeRequestId: requestId,
                checkpointScopeId: null,
                startedAt: now,
                completedAt: null,
              },
            },
          ],
        });
        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });

        yield* TestClock.adjust("1 second");
        assert.isTrue(yield* manager.isLive(providerSessionId));

        yield* TestClock.adjust("3 seconds");
        assert.isFalse(yield* manager.isLive(providerSessionId));
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1_000,
            maxIdlePinMs: 2_000,
            backgroundTasksEndWithProcess: false,
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 preserves open/get pressure grace across respondToRuntimeRequest and interruptTurn and unloads idle threads under pressure",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const unloads = yield* Queue.unbounded<string>();
      const pressureRef = yield* SubscriptionRef.make<HostPressure>({
        ...CALM_HOST_PRESSURE,
        memory: "severe",
      });
      const hostResourcesLayer = Layer.succeed(
        HostResources.HostResources,
        HostResources.HostResources.of({
          read: Effect.die("unused"),
          pressure: SubscriptionRef.changes(pressureRef),
          readPressure: SubscriptionRef.get(pressureRef),
        }),
      );
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-pressure-grace-rpc");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const runtime = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
          nativeThreadId: "native-pressure-unload",
        });

        // Under ongoing severe pressure, calling get() then respondToRuntimeRequest() or
        // interruptTurn() keeps the 2s pressure grace instead of tearing down mid-call.
        const lookedUp = yield* manager.get(providerSessionId);
        assert.isTrue(Option.isSome(lookedUp));
        yield* runtime.respondToRuntimeRequest({
          requestId: RuntimeRequestId.make("req-grace"),
          decision: "accept",
        });
        yield* runtime.interruptTurn({
          providerThread,
          providerTurnId: idAllocator.derive.providerTurn({
            driver: CODEX_DRIVER,
            nativeTurnId: "turn-grace",
          }),
        });
        assert.isTrue(yield* manager.isLive(providerSessionId));

        // After a thread's turn-start hold ends under ongoing severe pressure, scheduleThreadUnload
        // registers its generation before checkWhenIdle wakes and unloads cleanly without stranding.
        const siblingThreadId = ThreadId.make("thread-pressure-unload-sibling");
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId: siblingThreadId, now })],
        });
        yield* manager.open({
          threadId: siblingThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const siblingProviderThread = makeProviderThread({
          idAllocator,
          threadId: siblingThreadId,
          providerSessionId,
          now,
          nativeThreadId: "native-pressure-sibling",
        });
        yield* runtime.resumeThread({ providerThread, threadId });
        yield* manager.holdForTurnStart(
          { providerSessionId, providerThreadId: siblingProviderThread.id, runOrdinal: 1 },
          Effect.gen(function* () {
            yield* manager.holdForTurnStart(
              { providerSessionId, providerThreadId: providerThread.id, runOrdinal: 1 },
              Effect.void,
            );
            assert.equal(yield* Queue.take(unloads), "unload:native-pressure-unload");
          }),
        );
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            unloads,
            hostResourcesLayer,
          }),
        ),
      );
    }),
);

it.effect.each(["completed", "interrupted"] as const)(
  "ProviderSessionManagerV2 keeps a session while its baseline waits, then releases it (%s)",
  (outcome) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-turn-start-waits-on-baseline");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
          nativeThreadId: `native-${threadId}`,
        });
        const baselineDone = yield* Deferred.make<void>();
        const baselineStarted = yield* Deferred.make<void>();
        const waiting = yield* manager
          .holdForTurnStart(
            { providerSessionId, providerThreadId: providerThread.id, runOrdinal: 1 },
            Deferred.succeed(baselineStarted, undefined).pipe(
              Effect.andThen(Deferred.await(baselineDone)),
            ),
          )
          .pipe(Effect.forkChild);

        yield* Deferred.await(baselineStarted);
        yield* TestClock.adjust("5 seconds");
        assert.isTrue(yield* manager.isLive(providerSessionId));

        if (outcome === "interrupted") yield* Fiber.interrupt(waiting);
        else {
          yield* Deferred.succeed(baselineDone, undefined);
          yield* Fiber.join(waiting);
        }
        yield* TestClock.adjust("2 seconds");
        assert.isFalse(yield* manager.isLive(providerSessionId));
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1_000 })));
    }),
);

it.effect(
  "ProviderSessionManagerV2 holdForTurnStart does not clear a busyTurn acquired during the hold",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      return yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadA = ThreadId.make("thread-hold-turn-start-busy-a");
        const sessionA = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId: threadA,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId: threadA, now })],
        });
        const runtimeA = yield* manager.open({
          threadId: threadA,
          providerSessionId: sessionA,
          modelSelection,
          runtimePolicy,
        });
        const providerThreadA = makeProviderThread({
          idAllocator,
          threadId: threadA,
          providerSessionId: sessionA,
          now,
          nativeThreadId: `native-${threadA}`,
        });

        const holdAcquired = yield* Deferred.make<void>();
        const releaseHold = yield* Deferred.make<void>();
        const holding = yield* manager
          .holdForTurnStart(
            { providerSessionId: sessionA, providerThreadId: providerThreadA.id, runOrdinal: 1 },
            Deferred.succeed(holdAcquired, undefined).pipe(
              Effect.andThen(Deferred.await(releaseHold)),
            ),
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(holdAcquired);
        yield* TestClock.adjust("5 seconds");
        assert.isTrue(yield* manager.isLive(sessionA));

        // Simulate startTurn marking sessionA busy before holdForTurnStart finishes.
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const appThread = (yield* projectionStore.getThreadProjection(threadA)).thread;
        const runId = idAllocator.derive.run({ threadId: threadA, ordinal: 1 });
        yield* runtimeA.startTurn({
          appThread,
          threadId: threadA,
          runId,
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
          rootNodeId: idAllocator.derive.rootNode({ runId }),
          providerThread: providerThreadA,
          message: {
            messageId: yield* idAllocator.allocate.message({ threadId: threadA, ordinal: 1 }),
            text: "hello",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
          modelSelection,
          runtimePolicy,
        });
        yield* Deferred.succeed(releaseHold, undefined);
        yield* Fiber.join(holding);

        // Releasing holdForTurnStart must NOT clear the busyTurn acquired by startTurn.
        yield* TestClock.adjust("5 seconds");
        assert.isTrue(yield* manager.isLive(sessionA));
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1_000 })));
    }),
);
it.effect(
  "ProviderSessionManagerV2 tracks turnStartHolds per provider thread so sibling idle unloads still fire on shared sessions",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      return yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadA = ThreadId.make("thread-shared-hold-a");
        const threadB = ThreadId.make("thread-shared-hold-b");
        const sharedSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId: threadA,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: threadA, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: threadB, now }),
          ],
        });
        const runtimeA = yield* manager.open({
          threadId: threadA,
          providerSessionId: sharedSessionId,
          modelSelection,
          runtimePolicy,
        });
        const runtimeB = yield* manager.open({
          threadId: threadB,
          providerSessionId: sharedSessionId,
          modelSelection,
          runtimePolicy,
        });
        const providerThreadA = makeProviderThread({
          idAllocator,
          threadId: threadA,
          providerSessionId: sharedSessionId,
          now,
          nativeThreadId: "native-shared-a",
        });
        const providerThreadB = makeProviderThread({
          idAllocator,
          threadId: threadB,
          providerSessionId: sharedSessionId,
          now,
          nativeThreadId: "native-shared-b",
        });

        // Resume both threads on the shared session so both have pending idle unloads.
        yield* runtimeA.resumeThread({
          providerThread: providerThreadA,
          threadId: threadA,
          modelSelection,
          runtimePolicy,
        });
        yield* runtimeB.resumeThread({
          providerThread: providerThreadB,
          threadId: threadB,
          modelSelection,
          runtimePolicy,
        });

        // Hold only threadB; threadA completes a turn and must still unload after idleTimeoutMs.
        const holdScopeB = yield* Scope.make();
        yield* manager
          .acquireTurnStartHold({
            providerSessionId: sharedSessionId,
            providerThreadId: providerThreadB.id,
            runOrdinal: 1,
          })
          .pipe(Scope.provide(holdScopeB));

        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const appThreadA = (yield* projectionStore.getThreadProjection(threadA)).thread;
        const runIdA = idAllocator.derive.run({ threadId: threadA, ordinal: 1 });
        yield* runtimeA.startTurn({
          appThread: appThreadA,
          threadId: threadA,
          runId: runIdA,
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: idAllocator.derive.runAttempt({ runId: runIdA, attemptOrdinal: 1 }),
          rootNodeId: idAllocator.derive.rootNode({ runId: runIdA }),
          providerThread: providerThreadA,
          message: {
            messageId: yield* idAllocator.allocate.message({ threadId: threadA, ordinal: 1 }),
            text: "hello A",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
          modelSelection,
          runtimePolicy,
        });
        const eventsQueue = (yield* Ref.get(state)).eventQueues.get(String(sharedSessionId));
        assert.isDefined(eventsQueue);
        yield* Queue.offer(eventsQueue!, {
          type: "turn.terminal",
          driver: CODEX_DRIVER,
          providerThreadId: providerThreadA.id,
          providerTurnId: idAllocator.derive.providerTurn({
            driver: CODEX_DRIVER,
            nativeTurnId: "turn-a-1",
          }),
          runOrdinal: 1,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });

        yield* TestClock.adjust("2 seconds");
        // Thread A unloaded even though thread B is holding a turn-start hold; thread B did NOT unload.
        assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, ["native-shared-a"]);

        // Now start a busy turn on thread A, and release thread B's hold without starting B's turn:
        // thread B must still schedule and execute its own idle unload while thread A is busy.
        const runIdA2 = idAllocator.derive.run({ threadId: threadA, ordinal: 2 });
        yield* runtimeA.startTurn({
          appThread: appThreadA,
          threadId: threadA,
          runId: runIdA2,
          runOrdinal: 2,
          providerTurnOrdinal: 2,
          attemptId: idAllocator.derive.runAttempt({ runId: runIdA2, attemptOrdinal: 1 }),
          rootNodeId: idAllocator.derive.rootNode({ runId: runIdA2 }),
          providerThread: providerThreadA,
          message: {
            messageId: yield* idAllocator.allocate.message({ threadId: threadA, ordinal: 2 }),
            text: "hello A2",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
          modelSelection,
          runtimePolicy,
        });
        yield* Scope.close(holdScopeB, Exit.void);
        yield* TestClock.adjust("2 seconds");
        assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, [
          "native-shared-a",
          "native-shared-b",
        ]);
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1_000 })));
    }),
);
it.effect("ProviderSessionManagerV2 interrupts event subscriptions on server shutdown", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-shutdown-subscription");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const runtime = yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      const bufferedSubscription = yield* runtime.subscribeEvents!();
      const activeSubscription = yield* runtime.subscribeEvents!();
      const adapterQueue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
      assert.isDefined(adapterQueue);
      yield* Queue.offer(adapterQueue!, {
        type: "provider_session.updated",
        driver: CODEX_DRIVER,
        providerSession: runtime.providerSession,
      });
      assert.isTrue(Option.isSome(yield* activeSubscription.events.pipe(Stream.runHead)));

      yield* manager.shutdown;

      const exit = yield* bufferedSubscription.events.pipe(Stream.runCollect, Effect.exit);
      assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
    });

    yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
  }),
);

it.effect("ProviderSessionManagerV2 drains subscribers when the provider stops", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const unloads = yield* Queue.unbounded<string>();
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-provider-stop");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const runtime = yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      const subscription = yield* runtime.subscribeEvents!();
      const collected = yield* subscription.events.pipe(Stream.runCollect, Effect.forkScoped);
      const adapterQueue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
      assert.isDefined(adapterQueue);
      const providerThreadId = idAllocator.derive.providerThread({
        driver: CODEX_DRIVER,
        nativeThreadId: "provider-stop-thread",
      });
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: CODEX_DRIVER,
        nativeTurnId: "provider-stop-turn",
      });
      yield* Queue.offer(adapterQueue!, {
        type: "turn.terminal",
        driver: CODEX_DRIVER,
        providerThreadId,
        providerTurnId,
        runOrdinal: 1,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Queue.offer(adapterQueue!, {
        type: "provider_session.updated",
        driver: CODEX_DRIVER,
        providerSession: {
          ...runtime.providerSession,
          status: "stopped",
          updatedAt: now,
        },
      });
      yield* Queue.end(adapterQueue!);

      const events = Array.from(yield* Fiber.join(collected));
      assert.deepEqual(
        events.map((event) => event.type),
        ["turn.terminal", "provider_session.updated"],
      );
      assert.equal(yield* Queue.take(unloads), "close");
      assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
      assert.equal((yield* Ref.get(state)).closeCount, 1);
    });

    yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, unloads })));
  }),
);

it.effect(
  "ProviderSessionManagerV2 sweeps a released thread's cut-off tool calls once, not once per subscriber",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const sweeps: ToolCallSweepGate = {
        arrivals: yield* Queue.unbounded<ThreadId>(),
        gate: yield* Deferred.make<void>(),
      };
      const subscriberCount = 4;
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-release-sweep");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "provider-thread.updated",
              threadId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: makeProviderThread({ idAllocator, threadId, providerSessionId, now }),
            },
          ],
        });
        const runtime = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const consumers = yield* Effect.forEach(Array.from({ length: subscriberCount }), () =>
          runtime.subscribeEvents!().pipe(
            Effect.flatMap((subscription) =>
              subscription.events.pipe(Stream.runDrain, Effect.exit, Effect.forkScoped),
            ),
          ),
        );
        const adapterQueue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
        assert.isDefined(adapterQueue);
        yield* Queue.offer(adapterQueue!, {
          type: "provider_session.updated",
          driver: CODEX_DRIVER,
          providerSession: { ...runtime.providerSession, status: "stopped", updatedAt: now },
        });
        yield* Queue.end(adapterQueue!);
        yield* Effect.forEach(consumers, Fiber.join, { discard: true });
        // Every subscriber has closed, so each post-drain sweep has been started.
        yield* Effect.yieldNow;
        yield* Deferred.succeed(sweeps.gate, undefined);
        yield* manager.shutdown;

        // One sweep for the release records and one post-drain sweep for the single thread.
        const sweepsStarted = yield* Queue.size(sweeps.arrivals);
        assert.equal(sweepsStarted, 2);
      });

      yield* effect.pipe(
        Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, toolCallSweepGate: sweeps })),
      );
    }),
);

it.effect.each(["end", "fail"] as const)(
  "ProviderSessionManagerV2 runs post-drain cleanup even when a sibling subscriber closes concurrently during %s",
  (mode) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const sweeps: ToolCallSweepGate = {
        arrivals: yield* Queue.unbounded<ThreadId>(),
        gate: yield* Deferred.make<void>(),
      };
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make(`thread-provider-session-manager-concurrent-close-${mode}`);
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "provider-thread.updated",
              threadId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: makeProviderThread({ idAllocator, threadId, providerSessionId, now }),
            },
          ],
        });
        // Yield between subscriber delivery steps so sub1's close handler runs sub2.close
        // before endSubscribers / failSubscribers finishes iterating later subscribers.
        const runtime = yield* manager
          .open({
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1));
        const sub1 = yield* runtime.subscribeEvents!();
        const sub2 = yield* runtime.subscribeEvents!();
        const consumer1 = yield* sub1.events.pipe(
          Stream.runDrain,
          Effect.exit,
          Effect.andThen(sub2.close),
          Effect.forkScoped,
        );
        yield* Deferred.succeed(sweeps.gate, undefined);
        if (mode === "end") {
          const adapterQueue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
          assert.isDefined(adapterQueue);
          yield* Queue.offer(adapterQueue!, {
            type: "provider_session.updated",
            driver: CODEX_DRIVER,
            providerSession: { ...runtime.providerSession, status: "stopped", updatedAt: now },
          });
          yield* Queue.end(adapterQueue!);
        } else {
          yield* manager
            .release({ providerSessionId, reason: "manual_shutdown" })
            .pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1));
        }
        yield* Fiber.join(consumer1);
        yield* manager.shutdown;

        // One sweep for the release records and one post-drain sweep after both subscribers close.
        const sweepsStarted = yield* Queue.size(sweeps.arrivals);
        assert.equal(sweepsStarted, 2);
      });

      yield* effect.pipe(
        Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, toolCallSweepGate: sweeps })),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 issues MCP credentials before opening and revokes them on close",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const mcpConfigs = yield* Ref.make<
        ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
      >([]);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-mcp");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });

        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });

        const captured = (yield* Ref.get(mcpConfigs))[0];
        assert.isDefined(captured);
        assert.equal(captured?.threadId, threadId);
        assert.equal(captured?.providerInstanceId, modelSelection.instanceId);
        assert.equal(captured?.endpoint, "http://127.0.0.1:43123/mcp");
        const token = captured?.authorizationHeader.replace(/^Bearer\s+/, "");
        assert.isDefined(token);
        const resolved = yield* registry.resolve(token!);
        assert.equal(resolved?.thread.threadId, threadId);
        assert.deepEqual(
          resolved?.capabilities,
          new Set(["preview", "orchestration", "worktree", "pull-requests", "issues", "code-mode"]),
        );

        assert.isFalse(yield* captured!.hasPendingWake!);

        yield* manager.close(providerSessionId);
        assert.isUndefined(yield* mcpSessions.read(threadId));
        assert.isUndefined(yield* registry.resolve(token!));
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1_000,
            mcpConfigs,
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 withholds the preview capability when agent browser access is off",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const mcpConfigs = yield* Ref.make<
        ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
      >([]);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-no-browser");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });

        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });

        const captured = (yield* Ref.get(mcpConfigs))[0];
        assert.isDefined(captured);
        assert.equal(captured?.browserToolsAvailable, false);
        const token = captured?.authorizationHeader.replace(/^Bearer\s+/, "");
        const resolved = yield* registry.resolve(token!);
        assert.deepEqual(
          resolved?.capabilities,
          new Set(["orchestration", "worktree", "pull-requests", "issues", "code-mode"]),
        );

        yield* manager.close(providerSessionId);
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1_000,
            mcpConfigs,
            serverSettingsLayer: ServerSettings.layerTest({
              enableAgentBrowserAccess: false,
            }).pipe(Layer.orDie),
          }),
        ),
      );
    }),
);

it.effect("ProviderSessionManagerV2 honors a project browser-access opt-out", () =>
  Effect.gen(function* () {
    const captured = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: true,
      projectOverride: false,
    });
    assert.isDefined(captured);
    assert.equal(captured?.browserToolsAvailable, false);
  }),
);

it.effect("ProviderSessionManagerV2 terminal detach revokes the thread's MCP credential", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >([]);
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-terminal-detach");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });

      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
      const issued = (yield* Ref.get(mcpConfigs)).at(-1);
      const token = issued?.authorizationHeader.replace(/^Bearer\s+/, "");
      assert.isDefined(yield* registry.resolve(token!));

      yield* manager.detach({
        providerSessionId,
        threadId,
        detail: "Thread deleted.",
        revokeMcpCredential: true,
      });
      assert.isUndefined(yield* registry.resolve(token!));
      assert.isUndefined(yield* mcpSessions.read(threadId));
    });

    yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1_000, mcpConfigs })));
  }),
);

it.effect.each([
  { name: "default load key", normalizeThreadLoadModelSelection: undefined },
  {
    name: "Codex load key",
    normalizeThreadLoadModelSelection: normalizeCodexThreadLoadModelSelection,
  },
])(
  "ProviderSessionManagerV2 opens one shared runtime, broadcasts events, and detaches threads independently ($name)",
  ({ normalizeThreadLoadModelSelection }) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const listening = yield* Ref.make(true);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const projectId = yield* idAllocator.allocate.project({
          fixtureName: "provider-session-manager-shared-runtime",
        });
        const firstThreadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-shared-runtime-a",
          projectId,
        });
        const secondThreadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-shared-runtime-b",
          projectId,
        });
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });

        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: firstThreadId, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: secondThreadId, now }),
          ],
        });
        const firstProviderThread = makeProviderThread({
          idAllocator,
          threadId: firstThreadId,
          providerSessionId,
          now,
        });
        const secondProviderThread = makeProviderThread({
          idAllocator,
          threadId: secondThreadId,
          providerSessionId,
          now,
          nativeThreadId: "native-thread-second",
        });
        const firstRunId = idAllocator.derive.run({ threadId: firstThreadId, ordinal: 1 });
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId: firstThreadId }),
              type: "provider-thread.updated",
              threadId: firstThreadId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: firstProviderThread,
            },
            {
              id: yield* idAllocator.allocate.event({ threadId: firstThreadId }),
              type: "provider-turn.updated",
              threadId: firstThreadId,
              runId: firstRunId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: {
                id: idAllocator.derive.providerTurn({
                  driver: CODEX_DRIVER,
                  nativeTurnId: "native-turn-shared-runtime-a",
                }),
                providerThreadId: firstProviderThread.id,
                nodeId: idAllocator.derive.rootNode({ runId: firstRunId }),
                runAttemptId: null,
                nativeTurnRef: null,
                ordinal: 1,
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            },
          ],
        });
        const firstRuntime = yield* manager.open({
          threadId: firstThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const secondRuntime = yield* manager.open({
          threadId: secondThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });

        assert.strictEqual(firstRuntime, secondRuntime);
        assert.equal((yield* Ref.get(state)).openCount, 1);
        const resumeSecondThread = secondRuntime.resumeThread({
          providerThread: secondProviderThread,
          threadId: secondThreadId,
          modelSelection: {
            ...modelSelection,
            options: [{ id: "reasoningEffort", value: "medium" }],
          },
          runtimePolicy,
        });
        yield* resumeSecondThread;
        yield* resumeSecondThread;
        assert.equal((yield* Ref.get(state)).resumeCount, 1);
        let resumeCount = 1;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const appThread = (yield* projectionStore.getThreadProjection(secondThreadId)).thread;
        const turnEvents = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
        assert.isDefined(turnEvents);
        for (const [index, effort] of ["medium", "high", "medium"].entries()) {
          const selection = {
            ...modelSelection,
            options: [{ id: "reasoningEffort", value: effort }],
          } satisfies ModelSelection;
          yield* secondRuntime.resumeThread({
            providerThread: secondProviderThread,
            threadId: secondThreadId,
            modelSelection: selection,
            runtimePolicy,
          });
          const ordinal = index + 1;
          const runId = idAllocator.derive.run({ threadId: secondThreadId, ordinal });
          yield* secondRuntime.startTurn({
            appThread,
            threadId: secondThreadId,
            runId,
            runOrdinal: ordinal,
            providerTurnOrdinal: ordinal,
            attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
            rootNodeId: idAllocator.derive.rootNode({ runId }),
            providerThread: secondProviderThread,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: yield* idAllocator.allocate.message({
                threadId: secondThreadId,
                ordinal,
              }),
              text: "turn",
              attachments: [],
            },
            modelSelection: selection,
            runtimePolicy,
          });
          const subscription = yield* secondRuntime.subscribeEvents!();
          const terminal = yield* subscription.events.pipe(
            Stream.filter((event) => event.type === "turn.terminal"),
            Stream.runHead,
            Effect.forkScoped,
          );
          yield* Queue.offer(turnEvents!, {
            type: "turn.terminal",
            driver: CODEX_DRIVER,
            providerThreadId: secondProviderThread.id,
            providerTurnId: idAllocator.derive.providerTurn({
              driver: CODEX_DRIVER,
              nativeTurnId: `native-effort-turn-${ordinal}`,
            }),
            runOrdinal: ordinal,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          });
          yield* Fiber.join(terminal);
          if (normalizeThreadLoadModelSelection === undefined && index > 0) resumeCount++;
          assert.equal((yield* Ref.get(state)).resumeCount, resumeCount, `${effort} effort reload`);
        }
        // The viewer returns while a dev server is still keeping both idle timers alive.
        yield* TestClock.adjust("3 minutes");
        yield* (yield* ThreadViewers.ThreadViewers).view(secondThreadId);
        yield* Ref.set(listening, false);
        yield* TestClock.adjust("3 minutes");
        assert.isTrue(yield* manager.isLive(providerSessionId));
        yield* resumeSecondThread;
        assert.equal((yield* Ref.get(state)).resumeCount, resumeCount);
        yield* secondRuntime.resumeThread({
          providerThread: secondProviderThread,
          threadId: secondThreadId,
          modelSelection: { ...modelSelection, model: "gpt-5.4-mini" },
          runtimePolicy,
        });
        assert.equal((yield* Ref.get(state)).resumeCount, ++resumeCount);
        yield* resumeSecondThread;
        assert.equal((yield* Ref.get(state)).resumeCount, ++resumeCount);
        const subscribe = firstRuntime.subscribeEvents;
        assert.isDefined(subscribe);
        if (subscribe === undefined) return;
        const firstSubscription = yield* subscribe();
        const secondSubscription = yield* subscribe();
        const queue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
        assert.isDefined(queue);
        yield* Queue.offer(queue!, {
          type: "provider_session.updated",
          driver: CODEX_DRIVER,
          providerSession: firstRuntime.providerSession,
        });
        const received = yield* Effect.all([
          firstSubscription.events.pipe(Stream.runHead),
          secondSubscription.events.pipe(Stream.runHead),
        ]);
        assert.isTrue(received.every(Option.isSome));
        assert.isTrue(
          received.every(
            (event) => Option.isSome(event) && event.value.type === "provider_session.updated",
          ),
        );

        yield* manager.detach({ providerSessionId, threadId: secondThreadId });
        yield* manager.open({
          threadId: secondThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* resumeSecondThread;
        assert.equal((yield* Ref.get(state)).resumeCount, ++resumeCount);

        assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, []);

        const reloadCases = [
          {
            name: "other model options",
            providerThread: secondProviderThread,
            selection: {
              ...modelSelection,
              options: [{ id: "serviceTier", value: "priority" }],
            },
            policy: runtimePolicy,
          },
          {
            name: "runtime policy",
            providerThread: secondProviderThread,
            selection: modelSelection,
            policy: { ...runtimePolicy, interactionMode: "plan" },
          },
        ] satisfies ReadonlyArray<{
          name: string;
          providerThread: OrchestrationV2ProviderThread;
          selection: ModelSelection;
          policy: ProviderAdapter.ProviderAdapterRuntimePolicy;
        }>;
        for (const { name, providerThread, selection, policy } of reloadCases) {
          const before = (yield* Ref.get(state)).resumeCount;
          yield* secondRuntime.resumeThread({
            providerThread,
            threadId: secondThreadId,
            modelSelection: selection,
            runtimePolicy: policy,
          });
          assert.equal((yield* Ref.get(state)).resumeCount, before + 1, `${name} did not reload`);
        }

        yield* manager.detach({ providerSessionId, threadId: firstThreadId });
        assert.isTrue(Option.isSome(yield* manager.get(providerSessionId)));
        assert.equal((yield* Ref.get(state)).closeCount, 0);
        assert.equal((yield* Ref.get(state)).interruptCount, 1);
        assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, ["native-thread"]);

        yield* manager.detach({ providerSessionId, threadId: secondThreadId });
        yield* TestClock.adjust("2 minutes");
        assert.equal((yield* Ref.get(state)).closeCount, 1);
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            ...(normalizeThreadLoadModelSelection === undefined
              ? {}
              : { normalizeThreadLoadModelSelection }),
            portDiscoveryLayer: PortScanner.layerTestWith({
              hasAgentServerForThreads: () => Ref.get(listening),
            }),
            serverSettingsLayer: ServerSettings.layerTest(),
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 rejects a second thread when the provider runtime is exclusive",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const projectId = yield* idAllocator.allocate.project({
          fixtureName: "provider-session-manager-exclusive-runtime",
        });
        const firstThreadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-exclusive-runtime-a",
          projectId,
        });
        const secondThreadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-exclusive-runtime-b",
          projectId,
        });
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId: firstThreadId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: firstThreadId, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: secondThreadId, now }),
          ],
        });

        yield* manager.open({
          threadId: firstThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const error = yield* manager
          .open({
            threadId: secondThreadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.flip);

        assert.equal(error._tag, "ProviderSessionOpenError");
        assert.equal((yield* Ref.get(state)).openCount, 1);
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1000,
            capabilities: ExclusiveCapabilities,
            serverSettingsLayer: ServerSettings.layerTest(),
          }),
        ),
      );
    }),
);

it.effect.each(["missing", "file"] as const)(
  "rejects a %s workspace before opening a provider session",
  (workspaceState) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.makeTempDirectoryScoped();
      const cwd = `${root}/workspace`;
      if (workspaceState === "file") yield* fileSystem.writeFileString(cwd, "not a directory");
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const threadId = ThreadId.make(`thread-${workspaceState}-workspace`);
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({
              idAllocator,
              threadId,
              now: yield* DateTime.now,
            }),
          ],
        });
        const error = yield* manager
          .open({
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy: { ...runtimePolicy, cwd },
          })
          .pipe(Effect.flip);
        assert.instanceOf(error, ProviderWorkspaceMissingError);
        assert.equal(error.message, missingWorkspaceMessage(cwd));
        assert.equal((yield* Ref.get(state)).openCount, 0);
        assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
        assert.deepEqual(
          (yield* projectionStore.getThreadProjection(threadId)).providerSessions,
          [],
        );
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("ProviderSessionManagerV2 withholds device tools while device support is off", () =>
  Effect.gen(function* () {
    const global = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: false,
      projectOverride: false,
      enableAgentDeviceAccess: true,
      enableDeviceSupport: false,
    });
    assert.isFalse(
      global?.capabilities?.has("device"),
      "global agent device access granted device tools with device support off",
    );
    const project = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: false,
      projectOverride: false,
      deviceOverride: true,
      enableDeviceSupport: false,
    });
    assert.isFalse(
      project?.capabilities?.has("device"),
      "project agent device access granted device tools with device support off",
    );
    const missingProject = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: false,
      projectOverride: false,
      enableAgentDeviceAccess: true,
      enableDeviceSupport: false,
      projectExists: false,
    });
    assert.isFalse(
      missingProject?.capabilities?.has("device"),
      "agent device access granted device tools with device support off for a missing project",
    );
  }),
);

// regression: #49432 the four-hour idle pin cap killed background work that dies with its process
it.effect(
  "ProviderSessionManagerV2 defers idle release while an attached thread has a listening agent server, and releases on stop or detach",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const listeningThreads = yield* Ref.make<ReadonlySet<ThreadId>>(new Set());
      const probes = yield* Queue.unbounded<boolean>();
      const eventStreamsEnded = yield* Queue.unbounded<ProviderSessionId>();
      const portDiscoveryLayer = PortScanner.layerTestWith({
        hasAgentServerForThreads: (threadIds) =>
          Ref.get(listeningThreads).pipe(
            Effect.map((active) => [...threadIds].some((id) => active.has(id))),
            Effect.tap((found) => Queue.offer(probes, found)),
          ),
      });

      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const projectId = yield* idAllocator.allocate.project({
          fixtureName: "provider-session-manager-dev-server-pin",
        });
        const threadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-dev-server-pin",
          projectId,
        });
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* Ref.set(listeningThreads, new Set([threadId]));
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });

        const nextIdleCheck = TestClock.adjust("1 minute").pipe(
          Effect.andThen(
            Effect.raceFirst(
              Queue.take(probes).pipe(Effect.as("probed" as const)),
              Queue.take(eventStreamsEnded).pipe(Effect.as("released" as const)),
            ),
          ),
        );

        // Stays alive across idle checks even past maxIdlePinMs while the dev server listens.
        for (let minute = 0; minute < 5; minute += 1) {
          assert.equal(yield* nextIdleCheck, "probed");
        }
        assert.isTrue(yield* manager.isLive(providerSessionId));
        assert.equal((yield* Ref.get(state)).closeCount, 0);

        // Once the dev server stops, the next idle check releases the session.
        yield* Ref.set(listeningThreads, new Set());
        assert.equal(yield* nextIdleCheck, "probed");
        assert.equal(yield* Queue.take(eventStreamsEnded), providerSessionId);
        assert.isFalse(yield* manager.isLive(providerSessionId));
        assert.equal((yield* Ref.get(state)).closeCount, 1);

        // Explicit detach (settle/archive) still releases immediately even while a server listens.
        yield* Ref.set(listeningThreads, new Set([threadId]));
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
        assert.isTrue(yield* manager.isLive(providerSessionId));
        yield* manager.detach({ providerSessionId, threadId, detail: "Thread settled." });
        assert.isFalse(yield* manager.isLive(providerSessionId));
        assert.equal((yield* Ref.get(state)).closeCount, 2);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            capabilities: ExclusiveCapabilities,
            idleTimeoutMs: 60_000,
            maxIdlePinMs: 2 * 60_000,
            backgroundTasksEndWithProcess: false,
            eventStreamsEnded,
            portDiscoveryLayer,
          }),
        ),
        Effect.scoped,
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 keeps a pinned credential through a re-issue until its 65 min grace or the release",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const settingsLayer = ServerSettings.layerTest({ enableAgentBrowserAccess: true }).pipe(
        Layer.orDie,
      );
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const settings = yield* ServerSettings.ServerSettingsService;
        const threadId = ThreadId.make("thread-provider-session-manager-pinned-credential");
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId, now: yield* DateTime.now }),
          ],
        });
        const open = Effect.gen(function* () {
          const providerSessionId = yield* idAllocator.allocate.providerSession({
            providerInstanceId: modelSelection.instanceId,
            threadId,
          });
          yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
          const config = (yield* mcpSessions.read(threadId))!;
          return { providerSessionId, config };
        });
        const resolves = (config: McpProviderSession.McpProviderSessionConfig) =>
          registry
            .resolve(config.authorizationHeader.replace(/^Bearer\s+/, ""))
            .pipe(Effect.map((scope) => scope !== undefined));

        const first = yield* open;
        const pinned = first.config;
        yield* mcpSessions.pinCredentialToProcess(threadId, pinned.providerSessionId);
        // Turning browser access off re-issues the credential.
        yield* settings.updateSettings({ enableAgentBrowserAccess: false });
        const second = yield* open;
        const intermediate = second.config;
        assert.notEqual(intermediate.providerSessionId, pinned.providerSessionId);
        assert.equal(yield* mcpSessions.rotationState(threadId), "rotate");
        assert.isTrue(yield* resolves(pinned));

        // A second re-issue before the restart ends the credential no process was spawned with.
        yield* settings.updateSettings({ enableAgentBrowserAccess: true });
        const latest = yield* open;
        assert.isFalse(yield* resolves(intermediate));
        assert.isTrue(yield* resolves(pinned));
        assert.isTrue(yield* resolves(latest.config));

        yield* TestClock.adjust("64 minutes");
        assert.isTrue(yield* resolves(pinned));
        yield* TestClock.adjust("1 minute");
        assert.isFalse(yield* resolves(pinned));
        assert.equal(yield* mcpSessions.rotationState(threadId), "expired");
        assert.isTrue(yield* resolves(latest.config));

        // A re-issue before the restarted process lists puts that process's credential on a deadline.
        yield* mcpSessions.pinCredentialToProcess(threadId, latest.config.providerSessionId);
        yield* settings.updateSettings({ enableAgentBrowserAccess: false });
        const restarted = yield* open;
        assert.equal(yield* mcpSessions.rotationState(threadId), "rotate");
        assert.isTrue(yield* resolves(latest.config));
        yield* TestClock.adjust("65 minutes");
        assert.isFalse(yield* resolves(latest.config));
        assert.isTrue(yield* resolves(restarted.config));

        yield* mcpSessions.pinCredentialToProcess(threadId, restarted.config.providerSessionId);
        yield* settings.updateSettings({ enableAgentBrowserAccess: true });
        const last = yield* open;
        assert.isTrue(yield* resolves(restarted.config));

        // The thread's last session ends with every credential, pin and rotation record at once.
        for (const opened of [first, second, latest, restarted, last]) {
          yield* manager.close(opened.providerSessionId);
        }
        assert.isFalse(yield* resolves(restarted.config));
        assert.isFalse(yield* resolves(last.config));
        assert.equal(yield* mcpSessions.rotationState(threadId), "none");
        assert.isUndefined(yield* mcpSessions.pinnedCredential(threadId));
      });

      yield* effect.pipe(
        Effect.provide(
          Layer.mergeAll(
            layerTest({
              state,
              idleTimeoutMs: 24 * 60 * 60 * 1_000,
              serverSettingsLayer: settingsLayer,
            }),
            settingsLayer,
          ),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 keeps an idle session open while its runtime holds the release",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const holds = yield* Ref.make(true);
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const threadId = ThreadId.make("thread-held-idle-release");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId, now: yield* DateTime.now }),
          ],
        });
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
        yield* TestClock.adjust("5 minutes");
        assert.isTrue(yield* manager.isLive(providerSessionId));
        yield* Ref.set(holds, false);
        yield* TestClock.adjust("2 minutes");
        assert.isFalse(yield* manager.isLive(providerSessionId));
      }).pipe(Effect.provide(layerTest({ state, holdsIdleRelease: Ref.get(holds) })));
    }),
);

it.effect(
  "ProviderSessionManagerV2 re-checks hasPendingBackgroundWork before evicting a session under severe pressure",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const pendingWork = yield* Ref.make(false);
      const pressureRef = yield* SubscriptionRef.make<HostPressure>(CALM_HOST_PRESSURE);
      const hostResourcesLayer = Layer.succeed(
        HostResources.HostResources,
        HostResources.HostResources.of({
          read: Effect.die("unused"),
          pressure: SubscriptionRef.changes(pressureRef),
          readPressure: SubscriptionRef.get(pressureRef),
        }),
      );
      const enteredProbe = yield* Deferred.make<void>();
      const releaseProbe = yield* Deferred.make<void>();
      let firstProbe = true;
      const holdsIdleRelease = Effect.suspend(() => {
        if (!firstProbe) return Effect.succeed(false);
        firstProbe = false;
        return Deferred.succeed(enteredProbe, undefined).pipe(
          Effect.andThen(Deferred.await(releaseProbe)),
          Effect.as(false),
        );
      });
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-silent-wake-pressure-race");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
        yield* TestClock.adjust("3 seconds");
        // Escalate pressure; releaseIfStillIdle sees pendingWork=false on initial probe, then yields in holdsIdleRelease.
        yield* SubscriptionRef.set(pressureRef, {
          ...CALM_HOST_PRESSURE,
          memory: "severe",
        } satisfies HostPressure);
        yield* Deferred.await(enteredProbe);
        // A silent post-settle wake arrives before removeLiveEntry runs, without emitting a runtime event.
        yield* Ref.set(pendingWork, true);
        yield* Deferred.succeed(releaseProbe, undefined);
        yield* TestClock.adjust("5 seconds");
        assert.isTrue(yield* manager.isLive(providerSessionId));

        // Once the pending work clears, the next idle timeout releases the session cleanly.
        yield* Ref.set(pendingWork, false);
        yield* TestClock.adjust("2 minutes");
        assert.isFalse(yield* manager.isLive(providerSessionId));
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerTest({
              state,
              hasPendingBackgroundWork: Ref.get(pendingWork),
              holdsIdleRelease,
              hostResourcesLayer,
            }),
            hostResourcesLayer,
          ),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 revalidates hasPendingBackgroundWork after the second holdsIdleRelease probe at removal",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const pendingWork = yield* Ref.make(false);
      const enteredSecondHold = yield* Deferred.make<void>();
      const releaseSecondHold = yield* Deferred.make<void>();
      let holdCalls = 0;
      const holdsIdleRelease = Effect.suspend(() => {
        holdCalls += 1;
        if (holdCalls !== 2) return Effect.succeed(false);
        return Deferred.succeed(enteredSecondHold, undefined).pipe(
          Effect.andThen(Deferred.await(releaseSecondHold)),
          Effect.as(false),
        );
      });
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-second-hold-race");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
        // Trigger idle release: 1st holdsIdleRelease returns false, 2nd pauses inside keepIf.
        const adjustFiber = yield* TestClock.adjust("2 minutes").pipe(Effect.forkChild);
        yield* Deferred.await(enteredSecondHold);
        // Background work starts while the 2nd holdsIdleRelease probe is in flight.
        yield* Ref.set(pendingWork, true);
        yield* Deferred.succeed(releaseSecondHold, undefined);
        yield* Fiber.join(adjustFiber);
        assert.isTrue(yield* manager.isLive(providerSessionId));
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            hasPendingBackgroundWork: Ref.get(pendingWork),
            holdsIdleRelease,
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 caps holdsIdleRelease at maxIdlePinMs even when backgroundTasksEndWithProcess is true",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const threadId = ThreadId.make("thread-held-idle-cap");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId, now: yield* DateTime.now }),
          ],
        });
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
        yield* TestClock.adjust("5 minutes");
        assert.isTrue(yield* manager.isLive(providerSessionId));
        yield* TestClock.adjust("10 minutes");
        assert.isFalse(yield* manager.isLive(providerSessionId));
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            holdsIdleRelease: Effect.succeed(true),
            backgroundTasksEndWithProcess: true,
            maxIdlePinMs: 10 * 60_000,
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 preserves newly arrived process-bound work when a holdsIdleRelease pin expires",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const pendingWork = yield* Ref.make(false);
      const enteredExpiredHold = yield* Deferred.make<void>();
      const releaseExpiredHold = yield* Deferred.make<void>();
      let holdProbeCount = 0;
      // After maxIdlePinMs elapses (2nd probe at t=12m), pause inside holdsIdleRelease while
      // genuine process-bound work appears before removeLiveEntry runs.
      const holdsIdleRelease = Effect.suspend(() => {
        holdProbeCount += 1;
        if (holdProbeCount !== 2) return Effect.succeed(true);
        return Deferred.succeed(enteredExpiredHold, undefined).pipe(
          Effect.andThen(Deferred.await(releaseExpiredHold)),
          Effect.as(true),
        );
      });
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const threadId = ThreadId.make("thread-expired-hold-process-bound");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId, now: yield* DateTime.now }),
          ],
        });
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
        // 1st probe at 2m pins via holdsIdleRelease (pinnedSinceMs = 2m).
        yield* TestClock.adjust("2 minutes");
        assert.isTrue(yield* manager.isLive(providerSessionId));
        // 2nd probe at 4m (> maxIdlePinMs = 90s) hits pinExpired; pause and inject process-bound work.
        const advanceFiber = yield* TestClock.adjust("2 minutes").pipe(
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* Deferred.await(enteredExpiredHold);
        yield* Ref.set(pendingWork, true);
        yield* Deferred.succeed(releaseExpiredHold, undefined);
        yield* Fiber.join(advanceFiber);
        assert.isTrue(
          yield* manager.isLive(providerSessionId),
          "process-bound work arriving during pin expiry must not be killed",
        );

        // Once process-bound work finishes, the next idle cycle releases the session.
        yield* Ref.set(pendingWork, false);
        yield* TestClock.adjust("2 minutes");
        assert.isFalse(yield* manager.isLive(providerSessionId));
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            hasPendingBackgroundWork: Ref.get(pendingWork),
            holdsIdleRelease,
            backgroundTasksEndWithProcess: true,
            maxIdlePinMs: 90_000,
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 still reopens an exclusive runtime on skill refresh when only holdsIdleRelease is true",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const makeSkill = (slug: string): SkillStore.StoredSkill => ({
        slug,
        name: slug,
        directory: `/state/skills/${slug}`,
        source: { _tag: "git", url: `https://example.com/acme/${slug}.git` },
        installedAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
        contentHash: `hash-${slug}`,
      });
      const skillsRef = yield* Ref.make<ReadonlyArray<SkillStore.StoredSkill>>([
        makeSkill("alpha-skill"),
      ]);
      const revisionRef = yield* Ref.make(1);
      const skillStoreLayer = Layer.succeed(
        SkillStore.SkillStore,
        SkillStore.SkillStore.of({
          list: Ref.get(skillsRef),
          get: (slug) =>
            Ref.get(skillsRef).pipe(
              Effect.map((skills) => Option.fromNullishOr(skills.find((s) => s.slug === slug))),
            ),
          read: () => Effect.die("unused in test"),
          preview: () => Effect.die("unused in test"),
          install: () => Effect.die("unused in test"),
          checkUpdate: () => Effect.die("unused in test"),
          applyUpdate: () => Effect.die("unused in test"),
          remove: () => Effect.die("unused in test"),
          importNative: () => Effect.die("unused in test"),
          registerPluginSkills: () => Effect.die("unused in test"),
          unregisterPluginSkills: () => Effect.void,
          linkNative: () => Effect.void,
          reloadFromDisk: () => Effect.succeed(false),
          applySyncedSkill: () => Effect.die("unused in test"),
          removeSyncedSkill: () => Effect.die("unused in test"),
          exportSyncableSkills: () => Effect.succeed([]),
          subscribeSyncChanges: Effect.succeed(Stream.empty),
          revision: Ref.get(revisionRef),
          changes: Stream.empty,
        }),
      );
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const threadId = ThreadId.make("thread-exclusive-skill-refresh");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId, now: yield* DateTime.now }),
          ],
        });
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
        assert.equal((yield* Ref.get(state)).openCount, 1);

        // Skills change while holdsIdleRelease is true (e.g. Claude warm cache on old CLI build).
        yield* Ref.set(skillsRef, [makeSkill("alpha-skill"), makeSkill("beta-skill")]);
        yield* Ref.set(revisionRef, 2);
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
        assert.equal(
          (yield* Ref.get(state)).openCount,
          2,
          "holdsIdleRelease must not block exclusive runtime reopen on skill refresh",
        );
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            capabilities: ClaudeProviderCapabilities,
            holdsIdleRelease: Effect.succeed(true),
            hasPendingBackgroundWork: Effect.succeed(false),
            canResumeAfterRestart: true,
            serverSettingsLayer: ServerSettings.layerTest(),
            skillStoreLayer,
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 keeps a reused credential the running process holds when re-attaching fails",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const mcpConfigs = yield* Ref.make<
        ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
      >([]);
      const armed = yield* Ref.make(false);
      const paused = yield* Deferred.make<void>();
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-reattach-fails");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
        const original = (yield* Ref.get(mcpConfigs)).at(-1);
        const originalToken = original?.authorizationHeader.replace(/^Bearer\s+/, "");
        assert.isDefined(originalToken);
        yield* manager.detach({ providerSessionId, threadId });

        // The re-attach reuses the credential, then fails to publish.
        yield* Ref.set(armed, true);
        const reattach = yield* manager
          .open({ threadId, providerSessionId, modelSelection, runtimePolicy })
          .pipe(Effect.forkChild);
        yield* Deferred.await(paused);
        yield* Fiber.interrupt(reattach);

        // The still-running process keeps the credential it holds.
        assert.equal((yield* registry.resolve(originalToken!))?.thread.threadId, threadId);
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1_000,
            mcpConfigs,
            pauseAttachWrite: { armed, paused },
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 lets the events in flight finish when their session closes",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const eventStreamsEnded = yield* Queue.unbounded<ProviderSessionId>();
      const appendStarted = yield* Deferred.make<void>();
      const appendGate = yield* Deferred.make<void>();
      const appendFinished = yield* Deferred.make<void>();
      const releaseRecorded = yield* Deferred.make<void>();
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-in-flight-close");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
        const events = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
        assert.isDefined(events);
        // One batch: the second event is already pulled when the close lands.
        yield* Queue.offerAll(
          events,
          ["first", "second"].map((chunk) => ({
            type: "command_output.delta" as const,
            driver: CODEX_DRIVER,
            threadId,
            itemId: TurnItemId.make(`turn-item:in-flight-output-${chunk}`),
            chunk,
          })),
        );
        yield* Deferred.await(appendStarted);

        // Wake from another fiber so the close reaches the pump before the handler resumes.
        yield* manager.closeInstance(modelSelection.instanceId).pipe(Effect.forkChild);
        yield* Deferred.await(releaseRecorded);
        yield* Deferred.succeed(appendGate, undefined);

        yield* Deferred.await(appendFinished);
        assert.equal(yield* Queue.take(eventStreamsEnded), providerSessionId);
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            eventStreamsEnded,
            releaseRecorded,
            commandOutputAppend: (appendInput) =>
              appendInput.chunk === "first"
                ? Deferred.succeed(appendStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(appendGate)),
                    Effect.asVoid,
                  )
                : Deferred.succeed(appendFinished, undefined).pipe(Effect.asVoid),
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 gives Claude code mode on every kind of thread, whatever the old Labs switch says",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const primed = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
      const settingsLayer = ServerSettings.layerTest({
        mcpServers: {
          docs: {
            enabled: true,
            transport: { type: "stdio", command: "docs-mcp", args: [], env: [] },
          },
        },
      }).pipe(Layer.orDie);
      const parentThreadId = ThreadId.make("thread-code-mode-kinds-parent");
      const kinds = [
        ["normal", {}],
        ["delegated child", { delegatedBy: parentThreadId }],
        ["scheduled task", { origin: { createdBy: "system", creationSource: "server" } }],
        [
          "workflow step",
          {
            origin: {
              createdBy: "system",
              creationSource: "server",
              lineage: {
                parentThreadId: null,
                relationshipToParent: null,
                rootThreadId: ThreadId.make("thread-code-mode-kinds-workflow step"),
                workflowStep: true,
              },
            },
          },
        ],
        ["webhook", { origin: { createdBy: "system", creationSource: "mcp" } }],
      ] as const;
      const opened = yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        return yield* Effect.forEach(kinds, ([kind, thread]) =>
          Effect.gen(function* () {
            const threadId = ThreadId.make(`thread-code-mode-kinds-${kind}`);
            yield* eventSink.write({
              events: [
                yield* makeThreadCreatedEvent({
                  idAllocator,
                  threadId,
                  now: yield* DateTime.now,
                  ...thread,
                }),
              ],
            });
            const providerSessionId = yield* idAllocator.allocate.providerSession({
              providerInstanceId: modelSelection.instanceId,
              threadId,
            });
            yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
            const config = (yield* mcpSessions.read(threadId))!;
            const scope = yield* registry.resolve(
              config.authorizationHeader.replace(/^Bearer\s+/, ""),
            );
            return {
              kind,
              codeMode: scope?.capabilities.has("code-mode") === true,
              servers: (config.tools?.servers ?? []).map((server) => server.name),
            };
          }),
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerTest({
              state,
              idleTimeoutMs: 24 * 60 * 60 * 1_000,
              capabilities: ClaudeProviderCapabilities,
              serverSettingsLayer: settingsLayer,
              upstreamMcpPoolLayer: makeTestUpstreamMcpPoolLayer({
                prime: (threadId) => Ref.update(primed, (all) => [...all, threadId]),
              }),
            }),
            settingsLayer,
          ),
        ),
        Effect.orDie,
      );
      // The user's servers reach every kind through the hub, never the provider.
      assert.deepEqual(
        Array.from(opened),
        kinds.map(([kind]) => ({ kind, codeMode: true, servers: [] })),
      );
      assert.deepEqual(
        yield* Ref.get(primed),
        kinds.map(([kind]) => ThreadId.make(`thread-code-mode-kinds-${kind}`)),
      );
    }),
);

it.effect("ProviderSessionManagerV2 gives computer tools per project and per provider", () =>
  Effect.gen(function* () {
    const scenario = (
      computer: NonNullable<Parameters<typeof runBrowserAccessScenario>[0]["computer"]>,
    ) =>
      runBrowserAccessScenario({
        enableAgentBrowserAccess: true,
        projectOverride: true,
        computer,
      }).pipe(
        // Scripts' `computer.*` where the OS's role table is final, the stdio server elsewhere.
        Effect.map(
          (config) =>
            config?.capabilities?.has("computer") === true ||
            config?.computerMcpServer !== undefined,
        ),
      );
    assert.isTrue(yield* scenario({ enabled: true }));
    assert.isTrue(yield* scenario({ enabled: false, projectOverride: true }));
    assert.isFalse(yield* scenario({ enabled: false }));
    assert.isFalse(yield* scenario({ enabled: true, projectOverride: false }));
    assert.isFalse(yield* scenario({ enabled: true, providers: { codex: false } }));
    assert.isTrue(yield* scenario({ enabled: true, providers: { claudeAgent: false } }));
  }),
);

it.effect(
  "ProviderSessionManagerV2 gives a browser driver per project, and the panel's only with the panel",
  () =>
    Effect.gen(function* () {
      const scenario = (
        browser: boolean,
        browserUse: NonNullable<Parameters<typeof runBrowserAccessScenario>[0]["browserUse"]>,
      ) =>
        runBrowserAccessScenario({
          enableAgentBrowserAccess: browser,
          projectOverride: browser,
          browserUse,
        }).pipe(
          Effect.map((config) => ({
            // Scripts' `browser.*` drive it.
            driver: config?.browserUse?.target,
            drivesPanel: config?.capabilities?.has("preview-driver"),
          })),
        );
      assert.deepEqual(yield* scenario(true, { enabled: true }), {
        driver: "panel",
        drivesPanel: true,
      });
      assert.deepEqual(yield* scenario(false, { enabled: true }), {
        driver: undefined,
        drivesPanel: false,
      });
      // A Chrome of the agent's own needs no panel, and leaves the panel's page tools listed.
      assert.deepEqual(yield* scenario(false, { enabled: true, target: "isolated" }), {
        driver: "isolated",
        drivesPanel: false,
      });
      assert.deepEqual(yield* scenario(true, { enabled: true, target: "personal" }), {
        driver: "personal",
        drivesPanel: false,
      });
      assert.deepEqual(yield* scenario(true, { enabled: false, projectOverride: true }), {
        driver: "panel",
        drivesPanel: true,
      });
      assert.deepEqual(yield* scenario(true, { enabled: true, projectOverride: false }), {
        driver: undefined,
        drivesPanel: false,
      });
      assert.deepEqual(yield* scenario(true, { enabled: false }), {
        driver: undefined,
        drivesPanel: false,
      });
    }),
);

it.effect(
  "ProviderSessionManagerV2 issues code-mode from adapter support, through flaky reads, and routes the user's servers through its hub",
  () =>
    Effect.gen(function* () {
      const docs = {
        enabled: true,
        transport: { type: "stdio", command: "docs-mcp", args: [], env: [] },
      } as const;
      const notes = {
        enabled: true,
        transport: { type: "http", url: "https://notes.example/mcp", headers: [] },
      } as const;
      const tracker = {
        enabled: true,
        transport: {
          type: "stdio",
          command: "tracker-mcp",
          args: [],
          env: [{ name: "TOKEN", value: "${TRACKER_TOKEN}", sensitive: false }],
        },
      } as const;
      interface Primed {
        readonly threadId: ThreadId;
        readonly servers: ReadonlyArray<string>;
        readonly cwd: string;
        readonly current:
          | Effect.Effect<ReadonlyArray<{ readonly name: string }>, Cause.YieldableError>
          | undefined;
      }
      const pluginLayer = makeTestPluginServiceLayer({
        ...EMPTY_PLUGIN_TOOLS,
        servers: { plugin_kit_files: docs },
        plugins: [
          {
            id: "kit",
            name: "kit",
            format: "claude",
            root: "/plugins/kit",
            viewsRoot: "/plugins/views",
            dataDir: "/plugins/data/kit",
            contentHash: "0".repeat(64),
            files: [],
            mcpFiles: [],
            ruleFiles: [],
            mcpServerNames: ["plugin_kit_files"],
            manifestHasMcp: false,
            skills: [],
            commands: [],
            hookFormat: null,
            claudeHooks: {},
          },
        ],
      });
      const scenario = (options: {
        /** An installed plugin with one server. */
        readonly plugin?: boolean;
        readonly steps: (helpers: {
          readonly open: (threadId: ThreadId) => Effect.Effect<{
            readonly providerSessionId: ProviderSessionId;
            readonly credential: string;
            readonly codeMode: boolean;
            readonly backgroundWait: boolean;
            /** The user's servers the provider was given. */
            readonly servers: ReadonlyArray<string>;
          }>;
          readonly readFails: Ref.Ref<boolean>;
          readonly settingsFail: Ref.Ref<boolean>;
          readonly settings: ServerSettings.ServerSettingsService["Service"];
          readonly primed: Ref.Ref<ReadonlyArray<Primed>>;
          readonly forgotten: Ref.Ref<ReadonlyArray<ThreadId>>;
          readonly release: (providerSessionId: ProviderSessionId) => Effect.Effect<void>;
          /** Each thread whose session the pool was told ended, with that session's credential. */
          readonly ended: Ref.Ref<ReadonlyArray<readonly [ThreadId, string | undefined]>>;
          readonly mcpSessions: McpProviderSessions.McpProviderSessions["Service"];
        }) => Effect.Effect<void>;
      }) =>
        Effect.gen(function* () {
          const state = yield* Ref.make(emptyState);
          const readFails = yield* Ref.make(false);
          const settingsFail = yield* Ref.make(false);
          const primed = yield* Ref.make<ReadonlyArray<Primed>>([]);
          const forgotten = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
          const ended = yield* Ref.make<ReadonlyArray<readonly [ThreadId, string | undefined]>>([]);
          const settingsLayer = Layer.effect(
            ServerSettings.ServerSettingsService,
            Effect.map(ServerSettings.ServerSettingsService, (real) =>
              ServerSettings.ServerSettingsService.of({
                ...real,
                getSettings: Effect.flatMap(Ref.get(settingsFail), (fails) =>
                  fails
                    ? Effect.fail(
                        new ServerSettingsError({
                          settingsPath: "settings.json",
                          operation: "read-secret",
                        }),
                      )
                    : real.getSettings,
                ),
              }),
            ),
          ).pipe(
            Layer.provide(
              ServerSettings.layerTest({
                enableAgentBrowserAccess: true,
                mcpServers: { docs },
              }).pipe(Layer.orDie),
            ),
          );
          const poolLayer = makeTestUpstreamMcpPoolLayer({
            prime: (threadId, servers, cwd, primeOptions) =>
              Ref.update(primed, (all) => [
                ...all,
                {
                  threadId,
                  servers: servers.map((server) => server.name),
                  cwd,
                  current: primeOptions?.current,
                },
              ]),
            forgetThread: (threadId) => Ref.update(forgotten, (all) => [...all, threadId]),
            sessionEnded: (threadId, session) =>
              Ref.update(ended, (all) => [...all, [threadId, session] as const]),
          });
          const effect = Effect.gen(function* () {
            const eventSink = yield* EventSink.EventSinkV2;
            const idAllocator = yield* IdAllocator.IdAllocatorV2;
            const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
            const registry = yield* McpSessionRegistry.McpSessionRegistry;
            const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
            const settings = yield* ServerSettings.ServerSettingsService;
            const created = new Set<ThreadId>();
            const open = (threadId: ThreadId) =>
              Effect.gen(function* () {
                if (!created.has(threadId)) {
                  created.add(threadId);
                  yield* eventSink.write({
                    events: [
                      yield* makeThreadCreatedEvent({
                        idAllocator,
                        threadId,
                        now: yield* DateTime.now,
                      }),
                    ],
                  });
                }
                const providerSessionId = yield* idAllocator.allocate.providerSession({
                  providerInstanceId: modelSelection.instanceId,
                  threadId,
                });
                yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
                const config = (yield* mcpSessions.read(threadId))!;
                const scope = yield* registry.resolve(
                  config.authorizationHeader.replace(/^Bearer\s+/, ""),
                );
                return {
                  providerSessionId,
                  credential: config.providerSessionId,
                  codeMode: scope?.capabilities.has("code-mode") === true,
                  backgroundWait: scope?.capabilities.has("background-wait") === true,
                  servers: (config.tools?.servers ?? []).map((server) => server.name),
                };
              }).pipe(Effect.orDie);
            const release = (providerSessionId: ProviderSessionId) =>
              manager.release({ providerSessionId, reason: "idle_timeout" }).pipe(Effect.orDie);
            yield* options.steps({
              open,
              readFails,
              settingsFail,
              settings,
              primed,
              forgotten,
              release,
              ended,
              mcpSessions,
            });
          });
          yield* effect.pipe(
            Effect.provide(
              Layer.mergeAll(
                layerTest({
                  state,
                  idleTimeoutMs: 24 * 60 * 60 * 1_000,
                  capabilityReadFails: readFails,
                  capabilities: {
                    ...CodexCapabilities,
                    tools: { ...CodexCapabilities.tools, supportsBackgroundWait: true },
                  },
                  serverSettingsLayer: settingsLayer,
                  upstreamMcpPoolLayer: poolLayer,
                  ...(options.plugin === true ? { pluginServiceLayer: pluginLayer } : {}),
                }),
                settingsLayer,
              ),
            ),
          );
        });

      yield* scenario({
        steps: ({
          open,
          readFails,
          settingsFail,
          settings,
          primed,
          forgotten,
          release,
          ended,
          mcpSessions,
        }) =>
          Effect.gen(function* () {
            const threadId = ThreadId.make("thread-provider-session-manager-code-mode");
            const first = yield* open(threadId);
            assert.isTrue(first.codeMode);
            assert.isTrue(first.backgroundWait);
            // One route per server: the hub gets the user's servers, the provider none.
            assert.deepEqual(first.servers, []);
            const [hub] = yield* Ref.get(primed);
            assert.deepEqual(
              { threadId: hub?.threadId, servers: hub?.servers, cwd: hub?.cwd },
              { threadId, servers: ["docs"], cwd: runtimePolicy.cwd },
            );
            // A settings change re-reads the thread's servers the same way.
            yield* settings.updateSettings({ mcpServers: { docs: null, notes } });
            assert.deepEqual(
              (yield* hub!.current!).map((server) => server.name),
              ["notes"],
            );
            // A settings read that fails fails the re-read, so the pool keeps the live set rather
            // than taking the withheld one a session being opened gets.
            yield* Ref.set(settingsFail, true);
            assert.instanceOf(yield* Effect.flip(hub!.current!), ServerSettingsError);
            yield* Ref.set(settingsFail, false);
            // The re-read also moves the session's left-out servers, which `/mcp` lists.
            yield* settings.updateSettings({ mcpServers: { tracker } });
            yield* hub!.current!.pipe(
              Effect.provideService(HostProcess.Environment, {}),
              // No login shell to read on Windows, so only the environment counts.
              Effect.provideService(HostProcess.Platform, "win32"),
            );
            assert.deepEqual(
              (yield* mcpSessions.read(threadId))?.tools?.leftOut?.map((left) => left.name),
              ["tracker"],
            );
            yield* settings.updateSettings({ mcpServers: { tracker: null } });
            // A failed capability read cannot tell that the live credential is wrong: no re-issue,
            // and the existing background-wait grant stays on the reused credential.
            yield* Ref.set(readFails, true);
            const reused = yield* open(threadId);
            assert.equal(reused.credential, first.credential);
            assert.isTrue(reused.backgroundWait);
            assert.deepEqual(reused.servers, []);
            assert.deepEqual((yield* Ref.get(primed)).at(-1)?.servers, ["notes"]);
            // A re-issue for another reason keeps code mode, while omitting background-wait until
            // capabilities are readable again.
            yield* settings.updateSettings({ enableAgentBrowserAccess: false });
            const carried = yield* open(threadId);
            assert.notEqual(carried.credential, first.credential);
            assert.isTrue(carried.codeMode);
            assert.isFalse(carried.backgroundWait);
            assert.deepEqual(carried.servers, []);
            // So does a new thread whose read fails: its servers go to the hub too.
            const freshThreadId = ThreadId.make("thread-provider-session-manager-code-mode-new");
            const fresh = yield* open(freshThreadId);
            assert.isTrue(fresh.codeMode);
            assert.isFalse(fresh.backgroundWait);
            assert.deepEqual(fresh.servers, []);
            // Once capability reads recover, background-wait is restored.
            yield* Ref.set(readFails, false);
            const recovered = yield* open(threadId);
            assert.notEqual(recovered.credential, carried.credential);
            assert.isTrue(recovered.codeMode);
            assert.isTrue(recovered.backgroundWait);
            const still = yield* open(threadId);
            assert.equal(still.credential, recovered.credential);
            assert.isTrue(still.codeMode);
            assert.isTrue(still.backgroundWait);
            assert.deepEqual(still.servers, []);
            assert.deepEqual(yield* Ref.get(forgotten), []);
            const hubs = yield* Ref.get(primed);
            assert.deepEqual(hubs.at(-1)?.servers, ["notes"]);
            assert.deepEqual(hubs.find((entry) => entry.threadId === freshThreadId)?.servers, [
              "notes",
            ]);
            // A released session lets the pool drop its thread, under the credential it primed.
            const loneThreadId = ThreadId.make("thread-provider-session-manager-code-mode-release");
            const lone = yield* open(loneThreadId);
            yield* release(lone.providerSessionId);
            assert.deepEqual(
              (yield* Ref.get(ended)).filter(([endedThreadId]) => endedThreadId === loneThreadId),
              [[loneThreadId, lone.credential]],
            );
          }).pipe(Effect.orDie),
      });

      // A plugin's servers reach agents through the hub beside the user's.
      yield* scenario({
        plugin: true,
        steps: ({ open, primed }) =>
          Effect.gen(function* () {
            const threadId = ThreadId.make("thread-provider-session-manager-plugin");
            const opened = yield* open(threadId);
            assert.isTrue(opened.codeMode);
            assert.deepEqual(opened.servers, []);
            const [hub] = yield* Ref.get(primed);
            assert.deepEqual(
              [hub?.threadId, hub?.servers],
              [threadId, ["docs", "plugin_kit_files"]],
            );
            assert.deepEqual(
              (yield* hub!.current!).map((server) => server.name),
              ["docs", "plugin_kit_files"],
            );
          }).pipe(Effect.orDie),
      });
    }),
);

it.effect(
  "ProviderSessionManagerV2 puts browser use in the credential and re-issues when it changes",
  () =>
    Effect.gen(function* () {
      // An agent-owned Chrome by default, so turning browser use off leaves preview-driver as is.
      const run = (target: AgentBrowserUseTarget = "isolated") =>
        Effect.gen(function* () {
          const state = yield* Ref.make(emptyState);
          const threadId = ThreadId.make("thread-provider-session-manager-code-mode-browser");
          const settingsLayer = ServerSettings.layerTest({
            enableAgentBrowserAccess: true,
            enableAgentBrowserUse: true,
            agentBrowserUseTarget: target,
          }).pipe(Layer.orDie);
          return yield* Effect.gen(function* () {
            const eventSink = yield* EventSink.EventSinkV2;
            const idAllocator = yield* IdAllocator.IdAllocatorV2;
            const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
            const registry = yield* McpSessionRegistry.McpSessionRegistry;
            const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
            const settings = yield* ServerSettings.ServerSettingsService;
            yield* eventSink.write({
              events: [
                yield* makeThreadCreatedEvent({ idAllocator, threadId, now: yield* DateTime.now }),
              ],
            });
            const open = Effect.gen(function* () {
              const providerSessionId = yield* idAllocator.allocate.providerSession({
                providerInstanceId: modelSelection.instanceId,
                threadId,
              });
              yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
              const config = (yield* mcpSessions.read(threadId))!;
              const scope = yield* registry.resolve(
                config.authorizationHeader.replace(/^Bearer\s+/, ""),
              );
              return {
                credential: config.providerSessionId,
                browserUse: scope?.capabilities.has("browser-use") === true,
                previewDriver: scope?.capabilities.has("preview-driver") === true,
                target: config.browserUse?.target,
              };
            });
            const on = yield* open;
            yield* settings.updateSettings({ enableAgentBrowserUse: false });
            const off = yield* open;
            yield* settings.updateSettings({ enableAgentBrowserUse: true });
            const back = yield* open;
            return { on, off, back };
          }).pipe(
            Effect.provide(
              Layer.mergeAll(
                layerTest({
                  state,
                  idleTimeoutMs: 24 * 60 * 60 * 1_000,
                  capabilities: CodexCapabilities,
                  browserUseServiceLayer: layerTestBrowserUseServiceReady,
                  serverSettingsLayer: settingsLayer,
                }),
                settingsLayer,
              ),
            ),
            Effect.orDie,
          );
        });

      const code = yield* run();
      const { credential: _on, ...onFields } = code.on;
      assert.deepEqual(onFields, {
        browserUse: true,
        previewDriver: false,
        target: "isolated",
      });
      // Off re-issues, so run_code's browser ops leave with the credential; on brings them back.
      const { credential: offCredential, ...offFields } = code.off;
      assert.notEqual(offCredential, code.on.credential);
      assert.deepEqual(offFields, {
        browserUse: false,
        previewDriver: false,
        target: undefined,
      });
      assert.notEqual(code.back.credential, offCredential);
      assert.isTrue(code.back.browserUse);
      // On the panel target the page tools stay withheld: the panel is still driven.
      const { credential: _panel, ...panelFields } = (yield* run("panel")).on;
      assert.deepEqual(panelFields, {
        browserUse: true,
        previewDriver: true,
        target: "panel",
      });
    }),
);

it.effect(
  "ProviderSessionManagerV2 drives desktops through computer.* in code mode only where roles are final",
  () =>
    Effect.gen(function* () {
      const run = (platform: NodeJS.Platform) =>
        Effect.gen(function* () {
          const state = yield* Ref.make(emptyState);
          const threadId = ThreadId.make("thread-provider-session-manager-code-mode-computer");
          const settingsLayer = ServerSettings.layerTest({
            enableAgentComputerAccess: true,
          }).pipe(Layer.orDie);
          return yield* Effect.gen(function* () {
            const eventSink = yield* EventSink.EventSinkV2;
            const idAllocator = yield* IdAllocator.IdAllocatorV2;
            const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
            const registry = yield* McpSessionRegistry.McpSessionRegistry;
            const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
            const settings = yield* ServerSettings.ServerSettingsService;
            yield* eventSink.write({
              events: [
                yield* makeThreadCreatedEvent({ idAllocator, threadId, now: yield* DateTime.now }),
              ],
            });
            const open = Effect.gen(function* () {
              const providerSessionId = yield* idAllocator.allocate.providerSession({
                providerInstanceId: modelSelection.instanceId,
                threadId,
              });
              yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
              const config = (yield* mcpSessions.read(threadId))!;
              const scope = yield* registry.resolve(
                config.authorizationHeader.replace(/^Bearer\s+/, ""),
              );
              return {
                credential: config.providerSessionId,
                computer: scope?.capabilities.has("computer") === true,
                server: config.computerMcpServer?.command,
              };
            });
            const on = yield* open;
            yield* settings.updateSettings({ enableAgentComputerAccess: false });
            const off = yield* open;
            return { on, off };
          }).pipe(
            Effect.provide(
              Layer.mergeAll(
                layerTest({
                  state,
                  idleTimeoutMs: 24 * 60 * 60 * 1_000,
                  capabilities: CodexCapabilities,
                  computerServiceLayer: layerTestComputerServiceReady,
                  serverSettingsLayer: settingsLayer,
                }).pipe(Layer.provide(Layer.succeed(HostProcess.Platform, platform))),
                settingsLayer,
              ),
            ),
            Effect.orDie,
          );
        });
      const fields = ({ credential: _, ...rest }: { readonly credential: string }) => rest;

      // macOS's table is final: the grant replaces the direct server.
      const mac = yield* run("darwin");
      assert.deepEqual(fields(mac.on), {
        computer: true,
        server: undefined,
      });
      // Off re-issues, so run_code's computer ops leave with the credential.
      assert.notEqual(mac.off.credential, mac.on.credential);
      assert.deepEqual(fields(mac.off), {
        computer: false,
        server: undefined,
      });

      // Provisional tables keep the direct server, and the server swaps in place as before.
      for (const platform of ["linux", "win32"] as const) {
        const { on, off } = yield* run(platform);
        assert.strictEqual(off.credential, on.credential, platform);
        assert.deepEqual(
          [fields(on), fields(off)],
          [
            { computer: false, server: TEST_COMPUTER_MCP_SERVER.command },
            { computer: false, server: undefined },
          ],
          platform,
        );
      }
    }),
);

it.effect(
  "ProviderSessionManagerV2 fills MCP servers' environment variables, sends them to the hub, and keeps left-out servers and store skills in the session's tools",
  () =>
    Effect.gen(function* () {
      const hub = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const captured = yield* runBrowserAccessScenario({
        enableAgentBrowserAccess: true,
        projectOverride: true,
        requireOpenSuccess: true,
        mcpServers: {
          linear: {
            enabled: true,
            transport: {
              type: "http",
              url: "https://mcp.linear.app/${LINEAR_PATH:-mcp}",
              headers: [
                { name: "Authorization", value: "Bearer ${LINEAR_TOKEN}", sensitive: false },
              ],
            },
          },
          tracker: {
            enabled: true,
            transport: {
              type: "stdio",
              command: "tracker-mcp",
              args: [],
              env: [{ name: "TOKEN", value: "${env:TRACKER_TOKEN}", sensitive: false }],
            },
          },
        },
        // The user's servers reach the agent only through code mode's hub.
        upstreamMcpPoolLayer: makeTestUpstreamMcpPoolLayer({
          prime: (_threadId, servers) => Ref.set(hub, servers),
        }),
        skillStoreLayer: makeTestSkillStoreLayer([
          {
            slug: "deploy",
            name: "deploy",
            directory: "/state/skills/deploy",
            source: { _tag: "git", url: "https://example.com/acme/skills.git" },
            installedAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
            contentHash: "abc",
          },
        ]),
      }).pipe(
        Effect.provideService(HostProcess.Environment, { LINEAR_TOKEN: "lin-123" }),
        // No login shell to read on Windows, so only the environment counts.
        Effect.provideService(HostProcess.Platform, "win32"),
      );
      assert.deepEqual(captured?.tools?.servers, []);
      // Skill delivery and the session's MCP list read these, so splitting the servers off keeps them.
      assert.deepEqual(
        captured?.tools?.onicodeSkills?.map((skill) => skill.slug),
        ["deploy"],
      );
      assert.deepEqual(yield* Ref.get(hub), [
        {
          name: "linear",
          transport: {
            type: "http",
            url: "https://mcp.linear.app/mcp",
            headers: [{ name: "Authorization", value: "Bearer lin-123", sensitive: false }],
          },
        },
      ]);
      // Kept for the session's MCP server list, which says why it's missing.
      assert.deepEqual(captured?.tools?.leftOut, [
        { name: "tracker", missingVariables: ["TRACKER_TOKEN"] },
      ]);
    }),
);

it.effect(
  "ProviderSessionManagerV2 preserves a late session-scoped command result when queued earlier updates drain afterward",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
        const now = yield* DateTime.now;
        const projectId = yield* idAllocator.allocate.project({
          fixtureName: "provider-session-manager-late-order",
        });
        const threadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-late-order",
          projectId,
        });
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now, projectId })],
        });
        const runtime = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const subscription = yield* runtime.subscribeEvents!();
        const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
        const rootNodeId = idAllocator.derive.rootNode({ runId });
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "run.created",
              threadId,
              runId,
              nodeId: rootNodeId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: {
                id: runId,
                threadId,
                ordinal: 1,
                providerInstanceId: modelSelection.instanceId,
                modelSelection,
                providerThreadId: providerThread.id,
                userMessageId: MessageId.make("message:provider-session-manager-late-order"),
                rootNodeId,
                activeAttemptId: null,
                status: "running",
                requestedAt: now,
                startedAt: now,
                completedAt: null,
                checkpointId: null,
                contextHandoffId: null,
              },
            },
          ],
        });
        const nodeId = idAllocator.derive.nodeFromProviderItem({
          driver: CODEX_DRIVER,
          nativeItemId: "cmd-race",
        });
        const turnItemId = idAllocator.derive.turnItemFromProviderItem({
          driver: CODEX_DRIVER,
          nativeItemId: "cmd-race",
        });
        const makeNode = (
          status: OrchestrationV2ExecutionNode["status"],
        ): OrchestrationV2ExecutionNode => ({
          id: nodeId,
          threadId,
          runId,
          parentNodeId: rootNodeId,
          rootNodeId,
          kind: "tool_call",
          status,
          countsForRun: false,
          providerThreadId: providerThread.id,
          providerTurnId: null,
          nativeItemRef: { driver: CODEX_DRIVER, nativeId: "cmd-race", strength: "strong" },
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: now,
          completedAt: status === "running" ? null : now,
        });
        const makeItem = (
          status: "running" | "cancelled" | "completed",
          extra?: { readonly exitCode: number; readonly output: string },
        ): OrchestrationV2TurnItem => ({
          id: turnItemId,
          threadId,
          runId,
          nodeId,
          providerThreadId: providerThread.id,
          providerTurnId: null,
          nativeItemRef: { driver: CODEX_DRIVER, nativeId: "cmd-race", strength: "strong" },
          parentItemId: null,
          ordinal: 1,
          status,
          title: null,
          startedAt: now,
          completedAt: status === "running" ? null : now,
          updatedAt: now,
          type: "command_execution",
          input: "echo race",
          ...extra,
        });
        const afterSequence = yield* eventSink.latestSequence({ threadId });
        const completedPersisted = yield* eventSink.stream({ threadId, afterSequence }).pipe(
          Stream.filter(
            (stored) =>
              (stored.event.type === "node.updated" &&
                stored.event.payload.id === nodeId &&
                stored.event.payload.status === "completed") ||
              (stored.event.type === "turn-item.updated" &&
                stored.event.payload.id === turnItemId &&
                stored.event.payload.status === "completed"),
          ),
          Stream.take(2),
          Stream.runCollect,
          Effect.forkScoped,
        );
        const adapterEvents = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
        assert.isDefined(adapterEvents);
        const runningNodeEvent = {
          type: "node.updated" as const,
          driver: CODEX_DRIVER,
          node: makeNode("running"),
        };
        const runningItemEvent = {
          type: "turn_item.updated" as const,
          driver: CODEX_DRIVER,
          turnItem: makeItem("running"),
        };
        // Reported before the raced command, so it must stay ahead of it.
        const earlierItemEvent = {
          type: "turn_item.updated" as const,
          driver: CODEX_DRIVER,
          turnItem: {
            ...makeItem("running"),
            id: idAllocator.derive.turnItemFromProviderItem({
              driver: CODEX_DRIVER,
              nativeItemId: "cmd-earlier",
            }),
            nodeId: null,
            nativeItemRef: { driver: CODEX_DRIVER, nativeId: "cmd-earlier", strength: "strong" },
          } satisfies OrchestrationV2TurnItem,
        };
        yield* Queue.offerAll(adapterEvents!, [
          earlierItemEvent,
          runningNodeEvent,
          runningItemEvent,
          {
            type: "node.updated",
            driver: CODEX_DRIVER,
            node: makeNode("cancelled"),
            sessionScoped: true,
          },
          {
            type: "turn_item.updated",
            driver: CODEX_DRIVER,
            turnItem: makeItem("cancelled"),
            sessionScoped: true,
          },
          {
            type: "node.updated",
            driver: CODEX_DRIVER,
            node: makeNode("completed"),
            sessionScoped: true,
          },
          {
            type: "turn_item.updated",
            driver: CODEX_DRIVER,
            turnItem: makeItem("completed", { exitCode: 0, output: "done\n" }),
            sessionScoped: true,
          },
        ]);
        yield* Fiber.join(completedPersisted);
        // Drain the run subscription after the session-scoped result already committed.
        const received = Array.from(
          yield* subscription.events.pipe(Stream.take(7), Stream.runCollect),
        );
        assert.deepEqual(
          received.map((event) =>
            event.type === "node.updated"
              ? ["node", event.node.id, event.node.status, event.sessionScoped === true]
              : event.type === "turn_item.updated"
                ? ["item", event.turnItem.id, event.turnItem.status, event.sessionScoped === true]
                : [event.type],
          ),
          [
            ["item", earlierItemEvent.turnItem.id, "running", false],
            ["node", nodeId, "running", false],
            ["item", turnItemId, "running", false],
            ["node", nodeId, "cancelled", true],
            ["item", turnItemId, "cancelled", true],
            ["node", nodeId, "completed", true],
            ["item", turnItemId, "completed", true],
          ],
        );
        // Simulate a lagging subscriber flushing the unscoped events it actually received after
        // completed, plus synthetic unscoped cancellations that must not overwrite completed state.
        const receivedUnscoped = received.filter(
          (event) => !("sessionScoped" in event && event.sessionScoped === true),
        );
        for (const staleEvent of [
          ...receivedUnscoped,
          { type: "node.updated" as const, driver: CODEX_DRIVER, node: makeNode("cancelled") },
          {
            type: "turn_item.updated" as const,
            driver: CODEX_DRIVER,
            turnItem: makeItem("cancelled"),
          },
        ]) {
          yield* ingestor.ingestNormalized({
            providerSessionId,
            providerInstanceId: modelSelection.instanceId,
            threadId,
            runId,
            event: staleEvent,
          });
        }
        // A session-scoped running update for a recovered shell must still overwrite recovery-cancelled state.
        const recoveredNodeId = idAllocator.derive.nodeFromProviderItem({
          driver: CODEX_DRIVER,
          nativeItemId: "cmd-recovered",
        });
        const recoveredItemId = idAllocator.derive.turnItemFromProviderItem({
          driver: CODEX_DRIVER,
          nativeItemId: "cmd-recovered",
        });
        const makeRecoveredNode = (
          status: OrchestrationV2ExecutionNode["status"],
        ): OrchestrationV2ExecutionNode => ({
          ...makeNode(status),
          id: recoveredNodeId,
          runId: null,
          parentNodeId: null,
          rootNodeId: recoveredNodeId,
          nativeItemRef: { driver: CODEX_DRIVER, nativeId: "cmd-recovered", strength: "strong" },
        });
        const makeRecoveredItem = (
          status: "running" | "cancelled",
          extra?: { readonly output: string },
        ): OrchestrationV2TurnItem => ({
          id: recoveredItemId,
          threadId,
          runId: null,
          nodeId: null,
          providerThreadId: providerThread.id,
          providerTurnId: null,
          nativeItemRef: { driver: CODEX_DRIVER, nativeId: "cmd-recovered", strength: "strong" },
          parentItemId: null,
          ordinal: 2,
          status,
          title: null,
          startedAt: now,
          completedAt: status === "running" ? null : now,
          updatedAt: now,
          type: "command_execution",
          input: "sleep 60",
          ...extra,
        });
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
              type: "node.updated",
              threadId,
              nodeId: recoveredNodeId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: makeRecoveredNode("cancelled"),
            },
            {
              id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
              type: "turn-item.updated",
              threadId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: makeRecoveredItem("cancelled"),
            },
          ],
        });
        const recoveredSubscription = yield* runtime.subscribeEvents!();
        yield* Queue.offerAll(adapterEvents!, [
          {
            type: "node.updated",
            driver: CODEX_DRIVER,
            node: makeRecoveredNode("running"),
            sessionScoped: true,
          },
          {
            type: "turn_item.updated",
            driver: CODEX_DRIVER,
            turnItem: makeRecoveredItem("running", { output: "still live\n" }),
            sessionScoped: true,
          },
        ]);
        const recoveredReceived = Array.from(
          yield* recoveredSubscription.events.pipe(Stream.take(2), Stream.runCollect),
        );
        assert.equal(recoveredReceived.length, 2);
        yield* recoveredSubscription.close;
        const projection = yield* projectionStore.getThreadProjection(threadId);
        assert.deepInclude(
          projection.turnItems.find((item) => item.id === turnItemId),
          { status: "completed", exitCode: 0, output: "done\n" },
        );
        // The session-scoped result committed first, yet each item keeps the place it was reported at.
        assert.deepStrictEqual(
          [earlierItemEvent.turnItem.id, turnItemId].map(
            (id) => projection.turnItems.find((item) => item.id === id)?.ordinal,
          ),
          [1_000_001, 1_000_002],
        );
        assert.equal(
          projection.nodes.find((candidate) => candidate.id === nodeId)?.status,
          "completed",
        );
        assert.deepInclude(
          projection.turnItems.find((item) => item.id === recoveredItemId),
          { status: "running", output: "still live\n" },
        );
        assert.equal(
          projection.nodes.find((candidate) => candidate.id === recoveredNodeId)?.status,
          "running",
        );
      });

      yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
    }),
);

it.effect("ProviderSessionManagerV2 refreshes a pinned idle session on command_output.delta", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const probes = yield* Queue.unbounded<boolean>();
    const appended = yield* Queue.unbounded<string>();
    const eventStreamsEnded = yield* Queue.unbounded<ProviderSessionId>();
    const hasPendingBackgroundWork = Queue.offer(probes, true).pipe(Effect.as(true));
    const commandOutputLayer = Layer.succeed(CommandOutputHub.CommandOutputHub, {
      append: ({ chunk }) => Queue.offer(appended, chunk).pipe(Effect.asVoid),
      finish: () => Effect.void,
      subscribe: () => Stream.empty,
      withLiveOutput: Effect.succeed,
    });

    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const projectId = yield* idAllocator.allocate.project({
        fixtureName: "provider-session-manager-delta-pin",
      });
      const threadId = yield* idAllocator.allocate.thread({
        fixtureName: "provider-session-manager-delta-pin",
        projectId,
      });
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      const itemId = idAllocator.derive.turnItemFromProviderItem({
        driver: CODEX_DRIVER,
        nativeItemId: "sh_long",
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
      const events = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId))!;
      const emitDelta = (chunk: string) =>
        Queue.offer(events, {
          type: "command_output.delta",
          driver: CODEX_DRIVER,
          threadId,
          itemId,
          chunk,
        }).pipe(Effect.andThen(Queue.take(appended)));
      const nextIdleCheck = TestClock.adjust("1 minute").pipe(
        Effect.andThen(
          Effect.raceFirst(
            Queue.take(probes).pipe(Effect.as("probed" as const)),
            Queue.take(eventStreamsEnded).pipe(Effect.as("released" as const)),
          ),
        ),
      );

      // Delta output refreshes a pinned idle session so active background shells stay live past maxIdlePinMs.
      for (const chunk of ["step 1\n", "step 2\n", "step 3\n"]) {
        assert.equal(yield* nextIdleCheck, "probed");
        assert.equal(yield* emitDelta(chunk), chunk);
      }
      assert.isTrue(yield* manager.isLive(providerSessionId));

      // Once silent for maxIdlePinMs, the pin expires and releases the session.
      assert.equal(yield* nextIdleCheck, "probed");
      assert.equal(yield* nextIdleCheck, "probed");
      assert.equal(yield* nextIdleCheck, "probed");
      assert.equal(yield* Queue.take(eventStreamsEnded), providerSessionId);
      assert.isFalse(yield* manager.isLive(providerSessionId));
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          capabilities: ExclusiveCapabilities,
          idleTimeoutMs: 60_000,
          maxIdlePinMs: 2 * 60_000,
          backgroundTasksEndWithProcess: false,
          hasPendingBackgroundWork,
          eventStreamsEnded,
          commandOutputLayer,
        }),
      ),
      Effect.scoped,
    );
  }),
);

it.effect(
  "ProviderSessionManagerV2 archives a delivered delegated child only once across parent detaches",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const unloads = yield* Queue.unbounded<string>();
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const parentThreadId = ThreadId.make("thread-provider-session-manager-archive-once-parent");
        const parentRunId = idAllocator.derive.run({ threadId: parentThreadId, ordinal: 1 });
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        const childThreadId = ThreadId.make("thread-provider-session-manager-archive-once-child");
        const childRunId = idAllocator.derive.run({ threadId: childThreadId, ordinal: 1 });
        const taskId = idAllocator.derive.rootNode({ runId: childRunId });
        const forkThreadId = ThreadId.make("thread-provider-session-manager-archive-once-fork");
        const childProviderThread = makeProviderThread({
          idAllocator,
          threadId: childThreadId,
          providerSessionId,
          now,
          nativeThreadId: "native-archive-once-child",
        });
        const childCreated = yield* makeThreadCreatedEvent({
          idAllocator,
          threadId: childThreadId,
          now,
          delegatedBy: parentThreadId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: parentThreadId, now }),
            {
              ...childCreated,
              payload: { ...childCreated.payload, forkedFrom: { type: "node", nodeId: taskId } },
            },
            yield* makeThreadCreatedEvent({ idAllocator, threadId: forkThreadId, now }),
            {
              id: yield* idAllocator.allocate.event({ threadId: childThreadId }),
              type: "provider-thread.updated",
              threadId: childThreadId,
              occurredAt: now,
              payload: childProviderThread,
            },
            {
              id: yield* idAllocator.allocate.event({ threadId: parentThreadId }),
              type: "subagent.updated",
              threadId: parentThreadId,
              nodeId: taskId,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                id: taskId,
                threadId: parentThreadId,
                runId: parentRunId,
                parentNodeId: idAllocator.derive.rootNode({ runId: parentRunId }),
                origin: "app_owned",
                createdBy: "agent",
                driver: CODEX_DRIVER,
                providerInstanceId: modelSelection.instanceId,
                providerThreadId: childProviderThread.id,
                childThreadId,
                nativeTaskRef: null,
                prompt: "Delegated work",
                title: null,
                model: null,
                completionDelivery: { state: "delivered", observedByRunId: null },
                status: "completed",
                result: "Done.",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            },
          ],
        });

        // Each parent detach (settle, release, handoff) walks the parent's delegated children.
        const archivesOfChild = Effect.gen(function* () {
          yield* manager.open({
            threadId: parentThreadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          yield* manager.detach({ providerSessionId, threadId: parentThreadId });
          return (yield* Queue.clear(unloads)).filter(
            (unload) => unload === "archive:native-archive-once-child",
          ).length;
        });
        assert.equal(yield* archivesOfChild, 1);
        // Codex already moved the rollout to archived_sessions; a second
        // thread/archive fails with "no rollout found for thread id".
        assert.equal(yield* archivesOfChild, 0);

        // A native fork of the archived child unarchives it; the next detach archives it again.
        const session = yield* manager.open({
          threadId: forkThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* session.forkThread({
          sourceProviderThread: childProviderThread,
          targetThreadId: forkThreadId,
        });
        assert.equal(yield* archivesOfChild, 1);
        assert.equal(yield* archivesOfChild, 0);
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1000, unloads })), Effect.scoped);
    }),
);
