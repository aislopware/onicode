import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CALM_HOST_PRESSURE,
  EnvironmentId,
  type HostPressure,
  type HostResourcesSnapshot,
  type ModelSelection,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
} from "@onicode/contracts";
import * as IdAllocator from "@onicode/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@onicode/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@onicode/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { HttpServer } from "effect/http";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { ClaudeProviderCapabilitiesV2 } from "./Adapters/ClaudeAdapterV2.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadViewers from "./ThreadViewers.ts";

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const CLAUDE_INSTANCE = ProviderInstanceId.make("claudeAgent");

const defaultModelSelection: ModelSelection = {
  instanceId: CLAUDE_INSTANCE,
  model: "claude-opus-4-6",
};

const defaultRuntimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy = {
  cwd: process.cwd(),
  runtimeMode: "full-access",
  interactionMode: "default",
};

const fakeHttpServer = HttpServer.HttpServer.of({
  address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43123),
  serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
});

const fakeEnvironment = ServerEnvironment.ServerEnvironment.of({
  getEnvironmentId: Effect.succeed(EnvironmentId.make("env-idle-pool")),
  getDescriptor: Effect.die("unused"),
});

interface PoolTestHarnessOptions {
  readonly idlePoolCap?: number;
  readonly focusedIdleTimeoutMs?: number;
  readonly prewarmIdleTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly memoryAvailableBytes?: number;
  readonly holdsIdleReleaseBySession?: ReadonlyMap<ProviderSessionId, boolean>;
  readonly prewarmCalls?: Array<ThreadId>;
  readonly prewarmHandler?: (threadId: ThreadId) => Effect.Effect<boolean>;
  readonly currentPressureRef?: Ref.Ref<HostPressure>;
  readonly openedSessions?: Array<ProviderSessionId>;
  readonly closedSessions?: Array<ProviderSessionId>;
  readonly revokedCredentials?: Array<string>;
}

const makePoolHarness = (opts: PoolTestHarnessOptions = {}) =>
  Effect.gen(function* () {
    const pressurePubSub = yield* PubSub.unbounded<HostPressure>();
    const pressureSubscribers = yield* Ref.make(0);
    const metrics: Array<{ readonly name: string; readonly attributes: Record<string, string> }> =
      [];

    const metricSink: FeatureMetrics.SentryMetricsApi = {
      count: (name, _value, options) => {
        metrics.push({ name, attributes: options.attributes });
      },
      distribution: (name, _value, options) => {
        metrics.push({ name, attributes: options.attributes });
      },
    };

    const hostResourcesLayer = Layer.succeed(
      HostResources.HostResources,
      HostResources.HostResources.of({
        read: Effect.succeed({
          availableMemoryBytes: opts.memoryAvailableBytes ?? 16 * 1024 ** 3,
        } as unknown as HostResourcesSnapshot),
        readPressure:
          opts.currentPressureRef === undefined
            ? Effect.succeed(CALM_HOST_PRESSURE)
            : Ref.get(opts.currentPressureRef),
        pressure: Stream.unwrap(
          Effect.acquireRelease(
            Effect.gen(function* () {
              yield* Ref.update(pressureSubscribers, (count) => count + 1);
              return yield* PubSub.subscribe(pressurePubSub);
            }),
            () => Ref.update(pressureSubscribers, (count) => Math.max(0, count - 1)),
          ).pipe(Effect.map((subscription) => Stream.fromSubscription(subscription))),
        ),
      }),
    );

    const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
      instanceId: CLAUDE_INSTANCE,
      driver: CLAUDE_DRIVER,
      getCapabilities: () => Effect.succeed(ClaudeProviderCapabilitiesV2),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: (sessionInput) =>
        Effect.gen(function* () {
          opts.openedSessions?.push(sessionInput.providerSessionId);
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              opts.closedSessions?.push(sessionInput.providerSessionId);
            }),
          );
          const now = yield* DateTime.now;
          const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
          const providerSession: OrchestrationV2ProviderSession = {
            id: sessionInput.providerSessionId,
            driver: CLAUDE_DRIVER,
            providerInstanceId: CLAUDE_INSTANCE,
            status: "ready",
            cwd: sessionInput.runtimePolicy.cwd ?? "/tmp/idle-pool-test",
            model: sessionInput.modelSelection.model,
            capabilities: ClaudeProviderCapabilitiesV2,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          };
          return {
            instanceId: CLAUDE_INSTANCE,
            driver: CLAUDE_DRIVER,
            providerSessionId: sessionInput.providerSessionId,
            providerSession,
            events: Stream.fromQueue(events),
            canResumeAfterRestart: true,
            holdsIdleRelease: Effect.sync(
              () => opts.holdsIdleReleaseBySession?.get(sessionInput.providerSessionId) === true,
            ),
            ensureThread: ({ threadId }) =>
              Effect.succeed({
                id: ProviderThreadId.make(`provider-thread:${threadId}`),
                driver: CLAUDE_DRIVER,
                providerInstanceId: CLAUDE_INSTANCE,
                providerSessionId: sessionInput.providerSessionId,
                appThreadId: threadId,
                ownerNodeId: null,
                nativeThreadRef: {
                  driver: CLAUDE_DRIVER,
                  nativeId: `native:${threadId}`,
                  strength: "strong",
                },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
              }),
            resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
            startTurn: () => Effect.void,
            steerTurn: () => Effect.void,
            interruptTurn: () => Effect.void,
            respondToRuntimeRequest: () => Effect.void,
            readThreadSnapshot: ({ providerThread }) =>
              Effect.succeed({
                providerThread,
                providerTurns: [],
                turnItems: [],
                messages: [],
                runtimeRequests: [],
              }),
            rollbackThread: ({ providerThread }) =>
              Effect.succeed({
                providerThread,
                providerTurns: [],
                turnItems: [],
                messages: [],
                runtimeRequests: [],
              }),
            forkThread: () => Effect.die("unused forkThread"),
            prewarm: ({ threadId }) =>
              Effect.sync(() => {
                opts.prewarmCalls?.push(threadId);
              }).pipe(
                Effect.andThen(
                  opts.prewarmHandler ? opts.prewarmHandler(threadId) : Effect.succeed(true),
                ),
              ),
          };
        }),
    };

    const layerDb = SqlitePersistence.layerMemory;
    const layerOutbox = EffectOutbox.layer.pipe(Layer.provide(layerDb));
    const layerStores = Layer.mergeAll(EventStore.layer, ProjectionStore.layer, layerOutbox).pipe(
      Layer.provideMerge(layerDb),
    );
    const layerEventSink = EventSink.layer.pipe(
      Layer.provide(Layer.mergeAll(layerStores, layerDb)),
    );
    const layerMcpRegistry = McpSessionRegistry.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(HttpServer.HttpServer, fakeHttpServer),
          Layer.succeed(ServerEnvironment.ServerEnvironment, fakeEnvironment),
        ),
      ),
    );
    const layerTrackingMcpRegistry = Layer.effect(
      McpSessionRegistry.McpSessionRegistry,
      Effect.gen(function* () {
        const inner = yield* McpSessionRegistry.McpSessionRegistry;
        return McpSessionRegistry.McpSessionRegistry.of({
          ...inner,
          revokeProviderSession: (id) =>
            Effect.sync(() => {
              opts.revokedCredentials?.push(id);
            }).pipe(Effect.andThen(inner.revokeProviderSession(id))),
        });
      }),
    ).pipe(Layer.provide(layerMcpRegistry));

    const layerIngestor = ProviderEventIngestor.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(
            ProviderInstanceRegistry.ProviderInstanceRegistry,
            ProviderInstanceRegistry.ProviderInstanceRegistry.of({
              listInstances: Effect.succeed([]),
              getInstance: () => Effect.undefined,
              getDriverKind: () => Effect.undefined,
              getCapabilities: () => Effect.die("unused"),
              upsert: () => Effect.die("unused"),
              remove: () => Effect.die("unused"),
              changes: Stream.empty,
            } as unknown as ProviderInstanceRegistry.ProviderInstanceRegistry["Service"]),
          ),
          layerEventSink,
          IdAllocator.layer,
          layerStores,
          ThreadCommandExecutor.layer,
          Layer.succeed(
            GitVcsDriver.GitVcsDriver,
            GitVcsDriver.GitVcsDriver.of({
              resolveBranchName: () => Effect.succeed(null),
            } as unknown as GitVcsDriver.GitVcsDriver["Service"]),
          ),
          ServerConfig.layerTest(process.cwd(), { prefix: "psm-idle-pool-" }).pipe(
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      ),
    );

    const layerRuntimePolicy = Layer.succeed(
      RuntimePolicy.RuntimePolicyV2,
      RuntimePolicy.RuntimePolicyV2.of({
        resolve: ({ thread }) =>
          Effect.succeed({
            cwd: thread.worktreePath ?? process.cwd(),
            runtimeMode: thread.runtimeMode,
            interactionMode: thread.interactionMode,
          }),
      }),
    );

    const layerManager = ProviderSessionManager.layerWithOptions({
      ...(opts.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: opts.idleTimeoutMs }),
      ...(opts.focusedIdleTimeoutMs === undefined
        ? {}
        : { focusedIdleTimeoutMs: opts.focusedIdleTimeoutMs }),
      ...(opts.prewarmIdleTimeoutMs === undefined
        ? {}
        : { prewarmIdleTimeoutMs: opts.prewarmIdleTimeoutMs }),
      ...(opts.idlePoolCap === undefined ? {} : { idlePoolCap: opts.idlePoolCap }),
    }).pipe(
      Layer.provide(
        Layer.mergeAll(
          ProviderAdapterRegistry.layerSingle(adapter),
          CommandOutputHub.layer.pipe(Layer.provide(Layer.merge(layerEventSink, layerStores))),
          layerEventSink,
          IdAllocator.layer,
          layerIngestor,
          layerTrackingMcpRegistry,
          McpProviderSessions.layer,
          layerStores,
          ProviderInstallationGate.layer,
          ThreadCommandExecutor.layer,
          ThreadViewers.layer,
          hostResourcesLayer,
          layerRuntimePolicy,
        ),
      ),
    );

    const layer = Layer.mergeAll(
      layerStores,
      layerEventSink,
      IdAllocator.layer,
      ThreadViewers.layer,
      layerManager,
    ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

    return { layer, pressurePubSub, pressureSubscribers, metrics, metricSink };
  });

const seedReleasedClaudeThread = (input: {
  readonly threadId: ThreadId;
  readonly providerSessionId: ProviderSessionId;
  readonly modelSelection?: ModelSelection;
}) =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const now = yield* DateTime.now;
    const modelSelection = input.modelSelection ?? defaultModelSelection;
    const providerThreadId = ProviderThreadId.make(`provider-thread:${input.threadId}`);
    const providerThread: OrchestrationV2ProviderThread = {
      id: providerThreadId,
      driver: CLAUDE_DRIVER,
      providerInstanceId: CLAUDE_INSTANCE,
      providerSessionId: input.providerSessionId,
      appThreadId: input.threadId,
      ownerNodeId: null,
      nativeThreadRef: {
        driver: CLAUDE_DRIVER,
        nativeId: `native:${input.threadId}`,
        strength: "strong",
      },
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
    };
    yield* eventSink.write({
      events: [
        {
          id: yield* idAllocator.allocate.event({ threadId: input.threadId }),
          type: "thread.created",
          threadId: input.threadId,
          providerInstanceId: CLAUDE_INSTANCE,
          occurredAt: now,
          payload: {
            id: input.threadId,
            projectId: ProjectId.make("project:idle-pool"),
            title: "Test thread",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: process.cwd(),
            providerInstanceId: CLAUDE_INSTANCE,
            activeProviderThreadId: providerThreadId,
            lineage: {
              relationshipToParent: null,
              parentThreadId: null,
              rootThreadId: input.threadId,
            },
            forkedFrom: null,
            createdBy: "user",
            creationSource: "web",
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        },
        {
          id: yield* idAllocator.allocate.event({ threadId: input.threadId }),
          type: "provider-thread.updated",
          threadId: input.threadId,
          providerInstanceId: CLAUDE_INSTANCE,
          occurredAt: now,
          payload: providerThread,
        },
      ],
    });
    return { providerThreadId, providerThread };
  });

it("computes global idle pool cap clamped to [1, 6] from available memory", () => {
  const GiB = 1024 ** 3;
  assert.equal(ProviderSessionManager.computeIdlePoolCap(0), 1);
  assert.equal(ProviderSessionManager.computeIdlePoolCap(Number.NaN), 1);
  assert.equal(ProviderSessionManager.computeIdlePoolCap(1 * GiB), 1);
  assert.equal(ProviderSessionManager.computeIdlePoolCap(4 * GiB), 2);
  assert.equal(ProviderSessionManager.computeIdlePoolCap(10 * GiB), 5);
  assert.equal(ProviderSessionManager.computeIdlePoolCap(16 * GiB), 6);
  assert.equal(ProviderSessionManager.computeIdlePoolCap(48 * GiB), 6);
});

it("canonicalPrewarmOptionsHash ignores option array order and detects option/mode changes", () => {
  const sessionId = ProviderSessionId.make("session:hash");
  const hashA = ProviderSessionManager.canonicalPrewarmOptionsHash({
    providerSessionId: sessionId,
    modelSelection: {
      instanceId: CLAUDE_INSTANCE,
      model: "claude-opus-4-6",
      options: [
        { id: "effort", value: "high" },
        { id: "fastMode", value: "off" },
      ],
    },
    runtimePolicy: defaultRuntimePolicy,
    nativeThreadId: "native-1",
  });
  const hashB = ProviderSessionManager.canonicalPrewarmOptionsHash({
    providerSessionId: sessionId,
    modelSelection: {
      instanceId: CLAUDE_INSTANCE,
      model: "claude-opus-4-6",
      options: [
        { id: "fastMode", value: "off" },
        { id: "effort", value: "high" },
      ],
    },
    runtimePolicy: defaultRuntimePolicy,
    nativeThreadId: "native-1",
  });
  const hashDifferentMode = ProviderSessionManager.canonicalPrewarmOptionsHash({
    providerSessionId: sessionId,
    modelSelection: {
      instanceId: CLAUDE_INSTANCE,
      model: "claude-opus-4-6",
      options: [
        { id: "effort", value: "high" },
        { id: "fastMode", value: "off" },
      ],
    },
    runtimePolicy: { ...defaultRuntimePolicy, runtimeMode: "approval-required" },
    nativeThreadId: "native-1",
  });
  assert.equal(hashA, hashB);
  assert.notEqual(hashA, hashDifferentMode);
});

it.effect(
  "keeps focused threads alive for 10 min while releasing unfocused threads after 2 min",
  () =>
    Effect.gen(function* () {
      const harness = yield* makePoolHarness();
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const viewers = yield* ThreadViewers.ThreadViewers;
        const focusedThread = ThreadId.make("thread:focused");
        const unfocusedThread = ThreadId.make("thread:unfocused");
        const focusedSession = ProviderSessionId.make("session:focused");
        const unfocusedSession = ProviderSessionId.make("session:unfocused");
        yield* seedReleasedClaudeThread({
          threadId: focusedThread,
          providerSessionId: focusedSession,
        });
        yield* seedReleasedClaudeThread({
          threadId: unfocusedThread,
          providerSessionId: unfocusedSession,
        });

        const viewScope = yield* Scope.make();
        yield* viewers.view(focusedThread).pipe(Effect.provideService(Scope.Scope, viewScope));

        yield* manager.open({
          threadId: focusedThread,
          providerSessionId: focusedSession,
          modelSelection: defaultModelSelection,
          runtimePolicy: defaultRuntimePolicy,
        });
        yield* manager.open({
          threadId: unfocusedThread,
          providerSessionId: unfocusedSession,
          modelSelection: defaultModelSelection,
          runtimePolicy: defaultRuntimePolicy,
        });

        // After 3 min: unfocused thread released (2 min TTL), focused thread stays alive (10 min TTL).
        yield* TestClock.adjust(Duration.minutes(3));
        assert.isFalse(yield* manager.isLive(unfocusedSession));
        assert.isTrue(yield* manager.isLive(focusedSession));

        // After 11 min total: focused thread also releases.
        yield* TestClock.adjust(Duration.minutes(8));
        assert.isFalse(yield* manager.isLive(focusedSession));
        yield* Scope.close(viewScope, Exit.void);

        assert.equal(
          harness.metrics.filter(
            (m) => m.name === "provider.idle_pool" && m.attributes.event === "evict_ttl",
          ).length,
          2,
        );
      }).pipe(
        Effect.provide(harness.layer),
        Effect.provideService(FeatureMetrics.FeatureMetricSink, harness.metricSink),
      );
    }),
);

it.effect(
  "enforces global idle pool cap preferring unfocused LRU eviction and protecting pinned sessions",
  () =>
    Effect.gen(function* () {
      const pinnedSession = ProviderSessionId.make("session:pinned");
      const harness = yield* makePoolHarness({
        idlePoolCap: 2,
        holdsIdleReleaseBySession: new Map([[pinnedSession, true]]),
      });
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const viewers = yield* ThreadViewers.ThreadViewers;
        const tFocused = ThreadId.make("thread:cap-focused");
        const tOld = ThreadId.make("thread:cap-old");
        const tPinned = ThreadId.make("thread:cap-pinned");
        const sFocused = ProviderSessionId.make("session:cap-focused");
        const sOld = ProviderSessionId.make("session:cap-old");

        for (const [threadId, providerSessionId] of [
          [tFocused, sFocused],
          [tOld, sOld],
          [tPinned, pinnedSession],
        ] as const) {
          yield* seedReleasedClaudeThread({ threadId, providerSessionId });
        }
        const viewScope = yield* Scope.make();
        yield* viewers.view(tFocused).pipe(Effect.provideService(Scope.Scope, viewScope));

        yield* manager.open({
          threadId: tFocused,
          providerSessionId: sFocused,
          modelSelection: defaultModelSelection,
          runtimePolicy: defaultRuntimePolicy,
        });
        yield* TestClock.adjust(Duration.seconds(1));
        yield* manager.open({
          threadId: tOld,
          providerSessionId: sOld,
          modelSelection: defaultModelSelection,
          runtimePolicy: defaultRuntimePolicy,
        });
        yield* TestClock.adjust(Duration.seconds(1));
        yield* manager.open({
          threadId: tPinned,
          providerSessionId: pinnedSession,
          modelSelection: defaultModelSelection,
          runtimePolicy: defaultRuntimePolicy,
        });
        yield* Effect.yieldNow;
        yield* TestClock.adjust(Duration.millis(50));

        // Cap is 2: unfocused oldest (sOld) is evicted; focused (sFocused) and pinned stay alive.
        assert.isFalse(yield* manager.isLive(sOld));
        assert.isTrue(yield* manager.isLive(sFocused));
        assert.isTrue(yield* manager.isLive(pinnedSession));
        assert.equal(
          harness.metrics.filter(
            (m) => m.name === "provider.idle_pool" && m.attributes.event === "evict_cap",
          ).length,
          1,
        );
        yield* Scope.close(viewScope, Exit.void);
      }).pipe(
        Effect.provide(harness.layer),
        Effect.provideService(FeatureMetrics.FeatureMetricSink, harness.metricSink),
      );
    }),
);

it.effect(
  "ref-counts HostResources.pressure subscription and responds to elevated and severe memory pressure",
  () =>
    Effect.gen(function* () {
      const prewarmCalls: Array<ThreadId> = [];
      const harness = yield* makePoolHarness({ prewarmCalls });
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const viewers = yield* ThreadViewers.ThreadViewers;

        // 0 sessions -> 0 pressure subscribers.
        assert.equal(yield* Ref.get(harness.pressureSubscribers), 0);

        const tFocused = ThreadId.make("thread:p-focused");
        const tUnfocused = ThreadId.make("thread:p-unfocused");
        const tPrewarm = ThreadId.make("thread:p-prewarm");
        const sFocused = ProviderSessionId.make("session:p-focused");
        const sUnfocused = ProviderSessionId.make("session:p-unfocused");
        const sPrewarm = ProviderSessionId.make("session:p-prewarm");

        for (const [threadId, providerSessionId] of [
          [tFocused, sFocused],
          [tUnfocused, sUnfocused],
          [tPrewarm, sPrewarm],
        ] as const) {
          yield* seedReleasedClaudeThread({ threadId, providerSessionId });
        }
        const viewScope = yield* Scope.make();
        yield* viewers.view(tFocused).pipe(Effect.provideService(Scope.Scope, viewScope));

        yield* manager.open({
          threadId: tFocused,
          providerSessionId: sFocused,
          modelSelection: defaultModelSelection,
          runtimePolicy: defaultRuntimePolicy,
        });
        yield* manager.open({
          threadId: tUnfocused,
          providerSessionId: sUnfocused,
          modelSelection: defaultModelSelection,
          runtimePolicy: defaultRuntimePolicy,
        });
        yield* manager.prewarmThread({ threadId: tPrewarm });

        // Active idle + prewarm -> exactly 1 pressure subscriber.
        assert.equal(yield* Ref.get(harness.pressureSubscribers), 1);

        // Advance past the freshly-opened setup grace window so both sessions are genuinely idle.
        yield* TestClock.adjust(Duration.millis(600));

        // Elevated memory pressure cancels prewarm and evicts unfocused idle, keeping focused idle.
        yield* PubSub.publish(harness.pressurePubSub, {
          ...CALM_HOST_PRESSURE,
          memory: "elevated" as const,
        });
        yield* TestClock.adjust(Duration.millis(50));
        assert.isFalse(yield* manager.isLive(sPrewarm));
        assert.isFalse(yield* manager.isLive(sUnfocused));
        assert.isTrue(yield* manager.isLive(sFocused));
        assert.equal(yield* Ref.get(harness.pressureSubscribers), 1);

        // Severe memory pressure evicts focused idle too, dropping pressure subscribers back to 0.
        yield* PubSub.publish(harness.pressurePubSub, {
          ...CALM_HOST_PRESSURE,
          memory: "severe" as const,
        });
        yield* TestClock.adjust(Duration.millis(50));
        assert.isFalse(yield* manager.isLive(sFocused));
        assert.equal(yield* Ref.get(harness.pressureSubscribers), 0);

        assert.equal(
          harness.metrics.filter(
            (m) => m.name === "provider.prewarm" && m.attributes.outcome === "cancelled_pressure",
          ).length,
          1,
        );
        assert.equal(
          harness.metrics.filter(
            (m) =>
              m.name === "provider.idle_pool" && m.attributes.event === "evict_pressure_elevated",
          ).length,
          1,
        );
        assert.equal(
          harness.metrics.filter(
            (m) =>
              m.name === "provider.idle_pool" && m.attributes.event === "evict_pressure_severe",
          ).length,
          1,
        );
        yield* Scope.close(viewScope, Exit.void);
      }).pipe(
        Effect.provide(harness.layer),
        Effect.provideService(FeatureMetrics.FeatureMetricSink, harness.metricSink),
      );
    }),
);

it.effect(
  "handles 1-slot Claude prewarm hit, miss_options, superseded, and 60s expiry with MCP credential cleanup",
  () =>
    Effect.gen(function* () {
      const prewarmCalls: Array<ThreadId> = [];
      const openedSessions: Array<ProviderSessionId> = [];
      const revokedCredentials: Array<string> = [];
      const harness = yield* makePoolHarness({
        prewarmCalls,
        openedSessions,
        revokedCredentials,
      });
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const t1 = ThreadId.make("thread:pw-1");
        const t2 = ThreadId.make("thread:pw-2");
        const t3 = ThreadId.make("thread:pw-3");
        const s1 = ProviderSessionId.make("session:pw-1");
        const s2 = ProviderSessionId.make("session:pw-2");
        const s3 = ProviderSessionId.make("session:pw-3");
        for (const [threadId, providerSessionId] of [
          [t1, s1],
          [t2, s2],
          [t3, s3],
        ] as const) {
          yield* seedReleasedClaudeThread({ threadId, providerSessionId });
        }

        // 1) Prewarm t1 (hidden from isLive until adopted), then open t1 with matching options -> HIT.
        yield* manager.prewarmThread({ threadId: t1 });
        assert.deepEqual(prewarmCalls, [t1]);
        assert.equal(openedSessions.length, 1);
        assert.isFalse(yield* manager.isLive(s1));
        yield* manager.open({
          threadId: t1,
          providerSessionId: s1,
          modelSelection: defaultModelSelection,
          runtimePolicy: defaultRuntimePolicy,
          initialNativeThreadId: `native:${t1}`,
        });
        assert.isTrue(yield* manager.isLive(s1));
        assert.equal(openedSessions.length, 1);
        yield* manager.close(s1);

        // 2) Prewarm t2, then prewarm t3 -> t2 SUPERSEDED and its MCP credential revoked.
        const revokedBeforeSupersede = revokedCredentials.length;
        yield* manager.prewarmThread({ threadId: t2 });
        yield* manager.prewarmThread({ threadId: t3 });
        assert.isFalse(yield* manager.isLive(s2));
        assert.isFalse(yield* manager.isLive(s3));
        assert.isAbove(revokedCredentials.length, revokedBeforeSupersede);

        // 3) Open t3 with DIFFERENT runtimeMode -> MISS_OPTIONS, revokes old MCP credential and opens fresh.
        const opensBeforeMiss = openedSessions.length;
        const revokedBeforeMiss = revokedCredentials.length;
        yield* manager.open({
          threadId: t3,
          providerSessionId: s3,
          modelSelection: defaultModelSelection,
          runtimePolicy: { ...defaultRuntimePolicy, runtimeMode: "approval-required" },
          initialNativeThreadId: `native:${t3}`,
        });
        assert.equal(openedSessions.length, opensBeforeMiss + 1);
        assert.isAbove(revokedCredentials.length, revokedBeforeMiss);
        yield* manager.close(s3);

        // 4) Prewarm t2 and leave unused for 60s -> EXPIRED_TTL and MCP credential revoked.
        const revokedBeforeExpiry = revokedCredentials.length;
        yield* manager.prewarmThread({ threadId: t2 });
        assert.isFalse(yield* manager.isLive(s2));
        yield* TestClock.adjust(Duration.seconds(61));
        assert.isFalse(yield* manager.isLive(s2));
        assert.isAbove(revokedCredentials.length, revokedBeforeExpiry);

        const prewarmOutcomes = harness.metrics
          .filter((m) => m.name === "provider.prewarm")
          .map((m) => m.attributes.outcome);
        assert.includeMembers(prewarmOutcomes, [
          "started",
          "hit",
          "superseded",
          "miss_options",
          "expired_ttl",
        ]);
      }).pipe(
        Effect.provide(harness.layer),
        Effect.provideService(FeatureMetrics.FeatureMetricSink, harness.metricSink),
      );
    }),
);

it.effect(
  "protects an adopted live session if an in-flight prewarm fails, releases skipped prewarms, and respects live readPressure with 0 idle sessions",
  () =>
    Effect.gen(function* () {
      const hookStarted = yield* Deferred.make<void>();
      const releaseHook = yield* Deferred.make<boolean>();
      const closedSessions: Array<ProviderSessionId> = [];
      const openedSessions: Array<ProviderSessionId> = [];
      const currentPressureRef = yield* Ref.make<HostPressure>(CALM_HOST_PRESSURE);
      let mode: "block-then-fail" | "skip" = "block-then-fail";

      const harness = yield* makePoolHarness({
        openedSessions,
        closedSessions,
        currentPressureRef,
        prewarmHandler: () =>
          mode === "skip"
            ? Effect.succeed(false)
            : Deferred.succeed(hookStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseHook)),
              ),
      });

      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const t1 = ThreadId.make("thread:pw-race-1");
        const s1 = ProviderSessionId.make("session:pw-race-1");
        const t2 = ThreadId.make("thread:pw-skip-2");
        const s2 = ProviderSessionId.make("session:pw-skip-2");
        yield* seedReleasedClaudeThread({ threadId: t1, providerSessionId: s1 });
        yield* seedReleasedClaudeThread({ threadId: t2, providerSessionId: s2 });

        // 1) Start prewarm in background, wait until prewarmHook is running, adopt via open(), then fail hook.
        const prewarmFiber = yield* manager.prewarmThread({ threadId: t1 }).pipe(Effect.forkChild);
        yield* Deferred.await(hookStarted);
        yield* manager.open({
          threadId: t1,
          providerSessionId: s1,
          modelSelection: defaultModelSelection,
          runtimePolicy: defaultRuntimePolicy,
          initialNativeThreadId: `native:${t1}`,
        });
        assert.isTrue(yield* manager.isLive(s1));

        // Failing the in-flight prewarm hook MUST NOT kill the already-adopted live session.
        yield* Deferred.succeed(releaseHook, false);
        yield* Fiber.join(prewarmFiber);
        assert.isTrue(yield* manager.isLive(s1));
        assert.isFalse(closedSessions.includes(s1));
        yield* manager.close(s1);

        // 2) Prewarm returning false (e.g. no transcript) closes shell immediately and does not record "started".
        mode = "skip";
        const startedBeforeSkip = harness.metrics.filter(
          (m) => m.name === "provider.prewarm" && m.attributes.outcome === "started",
        ).length;
        yield* manager.prewarmThread({ threadId: t2 });
        assert.isTrue(closedSessions.includes(s2));
        assert.equal(
          harness.metrics.filter(
            (m) => m.name === "provider.prewarm" && m.attributes.outcome === "started",
          ).length,
          startedBeforeSkip,
        );

        // 3) Under elevated live pressure with 0 idle sessions, prewarm is skipped without opening a session.
        yield* Ref.set(currentPressureRef, {
          ...CALM_HOST_PRESSURE,
          memory: "elevated" as const,
        });
        const opensBeforePressure = openedSessions.length;
        yield* manager.prewarmThread({ threadId: t2 });
        assert.equal(openedSessions.length, opensBeforePressure);
      }).pipe(
        Effect.provide(harness.layer),
        Effect.provideService(FeatureMetrics.FeatureMetricSink, harness.metricSink),
      );
    }),
);

it.effect("protects a freshly opened foreground session from immediate cap eviction at cap=1", () =>
  Effect.gen(function* () {
    const harness = yield* makePoolHarness({ idlePoolCap: 1 });
    yield* Effect.gen(function* () {
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const viewers = yield* ThreadViewers.ThreadViewers;
      const tViewed = ThreadId.make("thread:cap1-viewed");
      const tForeground = ThreadId.make("thread:cap1-fg");
      const sViewed = ProviderSessionId.make("session:cap1-viewed");
      const sForeground = ProviderSessionId.make("session:cap1-fg");
      yield* seedReleasedClaudeThread({ threadId: tViewed, providerSessionId: sViewed });
      yield* seedReleasedClaudeThread({ threadId: tForeground, providerSessionId: sForeground });

      const viewScope = yield* Scope.make();
      yield* viewers.view(tViewed).pipe(Effect.provideService(Scope.Scope, viewScope));

      yield* manager.open({
        threadId: tViewed,
        providerSessionId: sViewed,
        modelSelection: defaultModelSelection,
        runtimePolicy: defaultRuntimePolicy,
      });
      yield* TestClock.adjust(Duration.seconds(1));

      // Opening an unviewed foreground session at cap=1 must NOT evict the freshly opened session itself.
      yield* manager.open({
        threadId: tForeground,
        providerSessionId: sForeground,
        modelSelection: defaultModelSelection,
        runtimePolicy: defaultRuntimePolicy,
      });
      yield* Effect.yieldNow;
      yield* TestClock.adjust(Duration.millis(50));

      assert.isTrue(yield* manager.isLive(sForeground));
      assert.isFalse(yield* manager.isLive(sViewed));
      yield* Scope.close(viewScope, Exit.void);
    }).pipe(
      Effect.provide(harness.layer),
      Effect.provideService(FeatureMetrics.FeatureMetricSink, harness.metricSink),
    );
  }),
);

it.effect(
  "protects a turn-start held session from both idle pool cap and severe memory pressure",
  () =>
    Effect.gen(function* () {
      const harness = yield* makePoolHarness({ idlePoolCap: 1 });
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const tHeld = ThreadId.make("thread:hold-protected");
        const tOther = ThreadId.make("thread:hold-other");
        const sHeld = ProviderSessionId.make("session:hold-protected");
        const sOther = ProviderSessionId.make("session:hold-other");
        yield* seedReleasedClaudeThread({ threadId: tHeld, providerSessionId: sHeld });
        yield* seedReleasedClaudeThread({ threadId: tOther, providerSessionId: sOther });

        yield* manager.open({
          threadId: tHeld,
          providerSessionId: sHeld,
          modelSelection: defaultModelSelection,
          runtimePolicy: defaultRuntimePolicy,
        });
        // Age past foreground setup grace so only turnStartHolds protects sHeld.
        yield* TestClock.adjust(Duration.seconds(2));

        const holdScope = yield* Scope.make();
        yield* manager
          .acquireTurnStartHold({
            providerSessionId: sHeld,
            providerThreadId: ProviderThreadId.make(`provider-thread:${tHeld}`),
            runOrdinal: 1,
          })
          .pipe(Scope.provide(holdScope));

        // Opening sOther at cap=1 and broadcasting severe memory pressure must NOT evict sHeld.
        yield* manager.open({
          threadId: tOther,
          providerSessionId: sOther,
          modelSelection: defaultModelSelection,
          runtimePolicy: defaultRuntimePolicy,
        });
        yield* TestClock.adjust(Duration.seconds(1));
        yield* PubSub.publish(harness.pressurePubSub, {
          ...CALM_HOST_PRESSURE,
          memory: "severe" as const,
        });
        yield* TestClock.adjust(Duration.millis(50));
        assert.isTrue(yield* manager.isLive(sHeld));
        assert.isFalse(yield* manager.isLive(sOther));

        // Once the hold closes without busyTurns, severe pressure evicts sHeld normally.
        yield* Scope.close(holdScope, Exit.void);
        yield* PubSub.publish(harness.pressurePubSub, {
          ...CALM_HOST_PRESSURE,
          memory: "severe" as const,
        });
        yield* TestClock.adjust(Duration.millis(50));
        assert.isFalse(yield* manager.isLive(sHeld));
      }).pipe(
        Effect.provide(harness.layer),
        Effect.provideService(FeatureMetrics.FeatureMetricSink, harness.metricSink),
      );
    }),
);
