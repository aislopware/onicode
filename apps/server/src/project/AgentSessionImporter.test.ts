import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  type AgentSessionSource,
  type ServerSettingsError,
  CheckpointId,
  CheckpointScopeId,
  EventId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  MessageId,
  RunId,
  ThreadId,
  type ApplicationStoredEvent,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
} from "@onicode/contracts";
import * as IdAllocator from "@onicode/provider-core/server/IdAllocator";
import * as AcpRegistryRuntimeCoordinator from "@onicode/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as ProviderAdapter from "@onicode/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../config.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CheckpointRefCleanup from "../orchestration-v2/CheckpointRefCleanup.ts";
import * as CheckpointService from "../orchestration-v2/CheckpointService.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as TurnItemPositionStore from "../orchestration-v2/TurnItemPositionStore.ts";
import { CLAUDE_MODEL_SELECTION, CODEX_MODEL_SELECTION } from "../../testkit/fixtures/shared.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ProviderSessionRuntime from "../persistence/ProviderSessionRuntime.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ImportedHistory from "../orchestration-v2/importedHistory.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as AgentSessionImporter from "./AgentSessionImporter.ts";
import * as AgentSessionScanner from "./AgentSessionScanner.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as ProjectService from "./ProjectService.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";
import * as OniProjectFileLoader from "./OniProjectFileLoader.ts";

const projectId = ProjectId.make("agent-session-import-project");
const timestamp = "2026-09-01T10:00:00.000Z";
const now = DateTime.makeUnsafe(timestamp);
const stores = Layer.mergeAll(
  EventStore.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
const persistence = Layer.mergeAll(
  stores,
  EventSink.layer.pipe(Layer.provide(stores)),
  ProviderSessionRuntime.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
  IdAllocator.layer,
  ProjectionMaintenance.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
).pipe(Layer.provideMerge(NodeCrypto.layerSecureRandom));

function candidate(
  modelSelection: typeof CODEX_MODEL_SELECTION,
  providerSessionId: string,
  provider: AgentSessionSource = "codex",
) {
  const providerInstanceId = modelSelection.instanceId;
  return {
    _tag: "Importable" as const,
    source: {
      provider,
      providerInstanceId,
      providerSessionId,
      filePath: `/tmp/${providerInstanceId}/${providerSessionId}.jsonl`,
      size: 100,
      mtimeMs: 2,
      device: 3,
      inode: 4,
      birthtimeMs: 1,
    },
    thread: {
      source: provider,
      providerInstanceId,
      providerSessionId,
      title: "Imported thread",
      model: modelSelection.model,
      createdAt: timestamp,
      updatedAt: timestamp,
      omittedMessageCount: 0,
      messages: [
        { role: "user" as const, text: "Fix it", createdAt: timestamp },
        { role: "assistant" as const, text: "Fixed", createdAt: timestamp },
      ],
    },
    worktree: null as { path: string; branch: string | null } | null,
    returnSlot: Effect.void,
  } satisfies AgentSessionScanner.AgentSessionRecentThread;
}

const PI_MODEL_SELECTION = { instanceId: ProviderInstanceId.make("pi"), model: "default" };

// Pi threads are owned by their session file path, not the session UUID.
const nativeId = ({ source }: ReturnType<typeof candidate>) =>
  source.provider === "pi" ? source.filePath : source.providerSessionId;

function importId(source: ReturnType<typeof candidate>) {
  return ThreadId.make(
    `import:${source.source.providerInstanceId}:${source.source.providerSessionId}`,
  );
}

const seedOwner = Effect.fn(function* (
  source: ReturnType<typeof candidate>,
  lifecycle: "active" | "archived" | "deleted" = "active",
  owner: { readonly threadId?: ThreadId; readonly projectId?: ProjectId } = {},
) {
  const sink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const { providerInstanceId, providerSessionId, provider } = source.source;
  const nativeThreadId = nativeId(source);
  const threadId =
    owner.threadId ?? ThreadId.make(`owner:${providerInstanceId}:${providerSessionId}`);
  const driver = ProviderDriverKind.make(provider);
  const providerThread: OrchestrationV2ProviderThread = {
    id: ids.derive.providerThread({ driver, nativeThreadId }),
    driver,
    providerInstanceId,
    providerSessionId: null,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: { driver, nativeId: nativeThreadId, strength: "strong" },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: 1,
    lastRunOrdinal: 1,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  };
  const thread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: owner.projectId ?? projectId,
    title: "Native thread",
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: source.thread.model },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: providerThread.id,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: lifecycle === "archived" ? now : null,
    deletedAt: lifecycle === "deleted" ? now : null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
  };
  yield* sink.write({
    events: [
      {
        id: EventId.make(`${threadId}:created`),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: thread,
      },
      {
        id: EventId.make(`${threadId}:provider`),
        type: "provider-thread.updated",
        threadId,
        occurredAt: now,
        payload: providerThread,
      },
    ],
  });
  return threadId;
});

const makeSnapshotRuntime = (
  input: ProviderAdapter.ProviderAdapterOpenSessionInput,
  readThreadSnapshot: ProviderAdapter.ProviderAdapterSessionRuntime["readThreadSnapshot"],
): ProviderAdapter.ProviderAdapterSessionRuntime => ({
  instanceId: CODEX_MODEL_SELECTION.instanceId,
  driver: ProviderDriverKind.make("codex"),
  providerSessionId: input.providerSessionId,
  providerSession: {
    id: input.providerSessionId,
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: CODEX_MODEL_SELECTION.instanceId,
    status: "ready",
    cwd: input.runtimePolicy.cwd ?? "/workspace/project",
    model: CODEX_MODEL_SELECTION.model,
    capabilities: CodexProviderCapabilities,
    createdAt: now,
    updatedAt: now,
    lastError: null,
  },
  events: Stream.empty,
  ensureThread: () => Effect.die("unused in AgentSessionImporter tests"),
  resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
  startTurn: () => Effect.die("unused in AgentSessionImporter tests"),
  steerTurn: () => Effect.die("unused in AgentSessionImporter tests"),
  interruptTurn: () => Effect.die("unused in AgentSessionImporter tests"),
  respondToRuntimeRequest: () => Effect.die("unused in AgentSessionImporter tests"),
  readThreadSnapshot,
  rollbackThread: () => Effect.die("unused in AgentSessionImporter tests"),
  forkThread: () => Effect.die("unused in AgentSessionImporter tests"),
});

const makeSnapshotAdapter = (
  openSession: ProviderAdapter.ProviderAdapter["Service"]["openSession"],
): ProviderAdapter.ProviderAdapter["Service"] => ({
  instanceId: CODEX_MODEL_SELECTION.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession,
});

const makeImporter = Effect.fn(function* (
  candidates: ReadonlyArray<AgentSessionScanner.AgentSessionRecentThread>,
  beforeTransaction: Effect.Effect<void> = Effect.void,
  getAdapter?: ProviderAdapterRegistry.ProviderAdapterRegistryV2Shape["get"],
  threadCommands?: ThreadCommandExecutor.ThreadCommandExecutor["Service"],
  settings: Layer.Layer<
    ServerSettings.ServerSettingsService,
    ServerSettingsError
  > = ServerSettings.layerTest(),
  realScan?: {
    readonly workspaceRoot: string;
    readonly scanner: AgentSessionScanner.AgentSessionScanner["Service"];
  },
  checkpointRefs: CheckpointRefCleanup.CheckpointRefCleanup["Service"] = {
    removeDeletedThreadRefs: () => Effect.void,
    restoreThread: ({ restore }) => Effect.asSome(restore),
  },
  forgetThread: CheckpointService.CheckpointServiceV2["Service"]["forgetThread"] = () =>
    Effect.succeed([]),
) {
  const sql = yield* SqlClient.SqlClient;
  const events = yield* EventStore.EventStoreV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const published: Array<ApplicationStoredEvent> = [];
  const layerDatabase = Layer.succeed(SqlClient.SqlClient, sql);
  const layerNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const layerWorkspacePaths = WorkspacePaths.layer.pipe(Layer.provide(NodeServices.layer));
  const layerConfig = ServerConfig.layerTest("/workspace/project", {
    prefix: "oni-agent-importer-",
  }).pipe(Layer.provide(layerNode));
  const layerProjectStore = ProjectStore.layer.pipe(Layer.provide(layerDatabase));
  const layerSeedProject = Layer.effectDiscard(
    Effect.gen(function* () {
      const store = yield* ProjectStore.ProjectStoreV2;
      yield* store.apply({
        type: "project.created",
        eventId: EventId.make(`seed:project:${projectId}`),
        sequence: 1,
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: timestamp,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        payload: {
          projectId,
          title: "Project",
          workspaceRoot: "/workspace/project",
          defaultModelSelection: null,
          scripts: [],
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      });
    }),
  ).pipe(Layer.provide(layerProjectStore));
  const baseSinkLayer = Layer.fresh(EventSink.layerFromStores).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerDatabase,
        layerProjectStore,
        CommandReceiptStore.layer.pipe(
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provide(layerDatabase),
        ),
        EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
        TurnItemPositionStore.layer.pipe(Layer.provide(layerDatabase)),
        ThreadViewers.layer,
        Layer.succeed(ProjectionStore.ProjectionStoreV2, projections),
        Layer.succeed(EventStore.EventStoreV2, {
          ...events,
          publishCommitted: (batch) =>
            events.publishCommitted(batch).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  published.push(...batch);
                }),
              ),
            ),
        }),
      ),
    ),
  );
  const sinkLayer = Layer.effect(
    EventSink.EventSinkV2,
    Effect.map(EventSink.EventSinkV2, (sink) => ({
      ...sink,
      write: (input) => beforeTransaction.pipe(Effect.andThen(sink.write(input))),
    })),
  ).pipe(Layer.provide(baseSinkLayer));
  const layerProjectService = ProjectService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerProjectStore,
        layerSeedProject,
        Layer.succeed(ProjectionStore.ProjectionStoreV2, projections),
        baseSinkLayer,
        Layer.succeed(IdAllocator.IdAllocatorV2, yield* IdAllocator.IdAllocatorV2),
        LegacyV1ThreadImporter.layer.pipe(Layer.provide(baseSinkLayer)),
        layerConfig,
        settings,
        ProjectEnrichmentService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
                resolve: () => Effect.succeed(null),
              }),
              ProjectFaviconResolver.layer.pipe(
                Layer.provide(
                  Layer.mergeAll(
                    layerWorkspacePaths,
                    OniProjectFileLoader.layer.pipe(Layer.provide(NodeServices.layer)),
                    NodeServices.layer,
                  ),
                ),
              ),
            ),
          ),
        ),
      ).pipe(
        Layer.provideMerge(layerDatabase),
        Layer.provideMerge(layerWorkspacePaths),
        Layer.provideMerge(layerNode),
      ),
    ),
  );
  const layerAdapterRegistry =
    getAdapter === undefined
      ? ProviderAdapterRegistry.layerFromAdapters([])
      : Layer.succeed(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
            get: getAdapter,
            list: () => Effect.succeed([]),
          }),
        );
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "agent-session-importer" },
    layerAdapterRegistry,
    { databaseLayer: layerDatabase, runEffectWorker: false },
  );
  const context = yield* Layer.build(
    AgentSessionImporter.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerOrchestrator,
          layerProjectService,
          layerAdapterRegistry,
          sinkLayer,
          settings,
          Layer.succeed(IdAllocator.IdAllocatorV2, yield* IdAllocator.IdAllocatorV2),
          Layer.succeed(
            ProjectionMaintenance.ProjectionMaintenanceV2,
            yield* ProjectionMaintenance.ProjectionMaintenanceV2,
          ),
          Layer.succeed(CheckpointRefCleanup.CheckpointRefCleanup, checkpointRefs),
          Layer.succeed(
            CheckpointService.CheckpointServiceV2,
            CheckpointService.CheckpointServiceV2.of({
              prepareRootRunScope: () => Effect.die("unused in AgentSessionImporter tests"),
              repositoryScopes: () => Effect.succeed([]),
              repositoryScopesIfReadable: () => Effect.succeed([]),
              nestedScopePaths: () => Effect.succeed(new Map()),
              captureBaseline: () => Effect.die("unused in AgentSessionImporter tests"),
              materializeBaselineCheckpoint: () =>
                Effect.die("unused in AgentSessionImporter tests"),
              capture: () => Effect.die("unused in AgentSessionImporter tests"),
              capturesSoFar: () => Effect.succeed(0),
              captureRepository: () => Effect.die("unused in AgentSessionImporter tests"),
              restore: () => Effect.die("unused in AgentSessionImporter tests"),
              deleteStaleRefs: () => Effect.void,
              discardRepositorySnapshots: () => Effect.void,
              forgetThread,
            }),
          ),
          Layer.succeed(
            ProviderSessionRuntime.ProviderSessionRuntimeRepository,
            yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository,
          ),
          Layer.succeed(
            AgentSessionScanner.AgentSessionScanner,
            AgentSessionScanner.AgentSessionScanner.of({
              scan: Effect.die("unused in AgentSessionImporter tests"),
              recentThreads: () => Stream.fromIterable(candidates),
            }),
          ),
          Layer.succeed(
            ThreadCommandExecutor.ThreadCommandExecutor,
            threadCommands ?? (yield* ThreadCommandExecutor.make),
          ),
        ),
      ),
    ),
  );
  const importer = Context.get(context, AgentSessionImporter.AgentSessionImporter);
  return {
    run: importer.importRecentAgentThreads({ projectId }),
    importNativeHistory: importer.importNativeHistory,
    published,
  };
});

it.effect(
  "ignores owned sessions, including archived and deleted threads, but imports other instances and unowned sessions",
  () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const events = yield* EventStore.EventStoreV2;
      const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
      const active = candidate(CODEX_MODEL_SELECTION, "active");
      const archived = candidate(
        CLAUDE_MODEL_SELECTION,
        "020e7f00-dce6-406b-8ec6-ed90498945d6",
        "claudeAgent",
      );
      const deleted = candidate(CODEX_MODEL_SELECTION, "deleted");
      const ownedPi = candidate(PI_MODEL_SELECTION, "owned-pi", "pi");
      const owners = [
        yield* seedOwner(active),
        yield* seedOwner(archived, "archived"),
        yield* seedOwner(deleted, "deleted"),
        yield* seedOwner(ownedPi),
      ];
      const before = yield* Effect.forEach(owners, (id) =>
        projections.getThreadRecords(id, ["providerThreads"]),
      );
      const otherInstance = candidate(
        { ...CLAUDE_MODEL_SELECTION, instanceId: ProviderInstanceId.make("claude-other") },
        archived.source.providerSessionId,
        "claudeAgent",
      );
      const unowned = candidate(CODEX_MODEL_SELECTION, "unowned");
      unowned.thread.omittedMessageCount = 1;
      unowned.worktree = { path: "/workspace/project/.claude/worktrees/feat ", branch: "feat" };
      const unownedPi = candidate(PI_MODEL_SELECTION, "unowned-pi", "pi");
      const importer = yield* makeImporter([
        active,
        archived,
        deleted,
        ownedPi,
        otherInstance,
        unowned,
        unownedPi,
      ]);

      expect(yield* importer.run).toEqual({ importedCount: 3, skippedCount: 0 });
      for (const source of [active, archived, deleted, ownedPi]) {
        const threadId = importId(source);
        expect(yield* Effect.option(projections.getThread(threadId))).toEqual(Option.none());
        expect(yield* events.read({ threadId }).pipe(Stream.runCollect)).toEqual([]);
        expect(yield* runtimes.getByThreadId({ threadId })).toEqual(Option.none());
      }
      expect(
        yield* Effect.forEach(owners, (id) =>
          projections.getThreadRecords(id, ["providerThreads"]),
        ),
      ).toEqual(before);
      expect(
        new Set(
          importer.published.flatMap((stored) =>
            "event" in stored ? [stored.event.threadId] : [],
          ),
        ),
      ).toEqual(new Set([importId(otherInstance), importId(unowned), importId(unownedPi)]));
      for (const source of [otherInstance, unowned, unownedPi]) {
        const threadId = importId(source);
        const records = yield* projections.getThreadRecords(threadId, [
          "messages",
          "turnItems",
          "providerThreads",
        ]);
        expect(records.messages.map((message) => message.text)).toEqual(["Fix it", "Fixed"]);
        const notices = records.turnItems.filter((item) => item.type === "system_notice");
        if (source === unowned) {
          expect(records.turnItems[0]).toBe(notices[0]);
          expect(notices).toMatchObject([
            {
              ordinal: 1,
              runId: null,
              message: expect.stringContaining("1 earlier message was not imported"),
            },
          ]);
        } else {
          expect(notices).toEqual([]);
        }
        expect(records.thread.historyOrigin).toBe("v1_import");
        expect(records.thread.worktreePath).toBe(source.worktree?.path ?? null);
        expect(records.thread.branch).toBe(source.worktree?.branch ?? null);
        expect(records.thread.activeProviderThreadId).toBe(records.providerThreads[0]?.id);
        expect(records.providerThreads[0]?.nativeThreadRef?.nativeId).toBe(nativeId(source));
        expect(Option.getOrThrow(yield* runtimes.getByThreadId({ threadId }))).toMatchObject({
          providerInstanceId: source.source.providerInstanceId,
          resumeCursor:
            source.source.provider === "claudeAgent"
              ? { threadId, resume: source.source.providerSessionId }
              : { threadId: nativeId(source) },
          runtimePayload: {
            cwd: source.worktree?.path ?? "/workspace/project",
            importedTranscripts: [source.source],
          },
        });
      }
    }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect(
  "retries failed commits and runtime persistence without replaying committed history",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const events = yield* EventStore.EventStoreV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
      const source = candidate(CODEX_MODEL_SELECTION, "retry");
      const threadId = importId(source);
      const importer = yield* makeImporter([source]);
      yield* sql`CREATE TEMP TRIGGER fail_import BEFORE INSERT ON orchestration_events WHEN NEW.event_type = 'message.updated' BEGIN SELECT RAISE(ABORT, 'test publication failure'); END`;
      expect(yield* importer.run).toEqual({ importedCount: 0, skippedCount: 1 });
      expect(yield* events.read({ threadId }).pipe(Stream.runCollect)).toEqual([]);
      expect(yield* Effect.option(projections.getThread(threadId))).toEqual(Option.none());
      expect(yield* runtimes.list()).toEqual([]);
      expect(importer.published).toEqual([]);
      yield* sql`DROP TRIGGER fail_import`;

      yield* sql`CREATE TEMP TRIGGER fail_runtime BEFORE INSERT ON provider_session_runtime BEGIN SELECT RAISE(ABORT, 'test runtime failure'); END`;
      expect(yield* importer.run).toEqual({ importedCount: 0, skippedCount: 1 });
      const committed = yield* events.read({ threadId }).pipe(Stream.runCollect);
      expect(committed).toHaveLength(6);
      expect(importer.published).toHaveLength(6);
      expect(yield* runtimes.list()).toEqual([]);
      yield* sql`DROP TRIGGER fail_runtime`;

      expect(yield* importer.run).toEqual({ importedCount: 0, skippedCount: 0 });
      expect(yield* importer.run).toEqual({ importedCount: 0, skippedCount: 0 });
      expect(yield* events.read({ threadId }).pipe(Stream.runCollect)).toEqual(committed);
      expect(importer.published).toHaveLength(6);
      expect(
        (yield* projections.getThreadRecords(threadId, ["messages"])).messages.map(
          (message) => message.text,
        ),
      ).toEqual(["Fix it", "Fixed"]);
      expect(Option.getOrThrow(yield* runtimes.getByThreadId({ threadId }))).toMatchObject({
        providerInstanceId: source.source.providerInstanceId,
        resumeCursor: { threadId: source.source.providerSessionId },
        runtimePayload: { importedTranscripts: [source.source] },
      });
    }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("counts only new threads when re-importing cached and recovered transcripts", () =>
  Effect.gen(function* () {
    const events = yield* EventStore.EventStoreV2;
    const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
    const cached = candidate(
      CLAUDE_MODEL_SELECTION,
      "020e7f00-dce6-406b-8ec6-ed90498945d6",
      "claudeAgent",
    );
    const recovered = candidate(CODEX_MODEL_SELECTION, "recovered");
    const initial = yield* makeImporter([cached, recovered]);
    expect(yield* initial.run).toEqual({ importedCount: 2, skippedCount: 0 });
    const before = yield* events.read({ threadId: importId(recovered) }).pipe(Stream.runCollect);
    // The file changed on disk but still holds the imported messages.
    recovered.source.size += 100;
    recovered.source.mtimeMs += 1;
    const duplicate = { ...recovered.source, filePath: "/tmp/duplicate.jsonl" };
    const fresh = candidate(CODEX_MODEL_SELECTION, "fresh");
    const repeated = yield* makeImporter([
      { _tag: "AlreadyImported", source: cached.source },
      recovered,
      { _tag: "Duplicate", source: duplicate, returnSlot: Effect.void },
      fresh,
      { _tag: "Skipped" },
    ]);

    expect(yield* repeated.run).toEqual({ importedCount: 1, skippedCount: 1 });
    expect(yield* events.read({ threadId: importId(recovered) }).pipe(Stream.runCollect)).toEqual(
      before,
    );
    expect(
      new Set(
        repeated.published.flatMap((stored) => ("event" in stored ? [stored.event.threadId] : [])),
      ),
    ).toEqual(new Set([importId(fresh)]));
    expect(
      Option.getOrThrow(yield* runtimes.getByThreadId({ threadId: importId(recovered) })),
    ).toMatchObject({
      runtimePayload: { importedTranscripts: [recovered.source, duplicate] },
    });
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("gives back the scan slot of every session it records nothing for", () =>
  Effect.gen(function* () {
    const returned: Array<string> = [];
    const tracked = (source: ReturnType<typeof candidate>) => ({
      ...source,
      returnSlot: Effect.sync(() => {
        returned.push(source.source.providerSessionId);
      }),
    });
    const changed = candidate(CODEX_MODEL_SELECTION, "changed");
    expect(yield* (yield* makeImporter([changed])).run).toEqual({
      importedCount: 1,
      skippedCount: 0,
    });
    // A shorter transcript cannot replace the thread's history, so it stays unrecorded.
    changed.source.size = 200;
    changed.thread.messages.pop();
    const elsewhere = candidate(CODEX_MODEL_SELECTION, "elsewhere");
    yield* seedOwner(elsewhere, "active", {
      threadId: importId(elsewhere),
      projectId: ProjectId.make("another-project"),
    });
    const modified = candidate(CODEX_MODEL_SELECTION, "modified");
    yield* seedOwner(modified, "active", { threadId: importId(modified) });
    const owned = candidate(CODEX_MODEL_SELECTION, "owned");
    yield* seedOwner(owned);
    const fresh = candidate(CODEX_MODEL_SELECTION, "fresh");

    const copy = (source: ReturnType<typeof candidate>) => ({
      _tag: "Duplicate" as const,
      source: { ...source.source, filePath: `/tmp/${source.source.providerSessionId}-copy.jsonl` },
      returnSlot: Effect.sync(() => {
        returned.push(`${source.source.providerSessionId} copy`);
      }),
    });

    const importer = yield* makeImporter([
      ...[changed, elsewhere, modified, owned, fresh].map(tracked),
      copy(elsewhere),
      copy(fresh),
    ]);

    expect(yield* importer.run).toEqual({ importedCount: 1, skippedCount: 3 });
    expect(returned).toEqual(["changed", "elsewhere", "modified", "owned", "elsewhere copy"]);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("re-import brings a continued transcript into an import thread with no runs", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const first = candidate(
      CLAUDE_MODEL_SELECTION,
      "7a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
      "claudeAgent",
    );
    const threadId = importId(first);
    yield* (yield* makeImporter([first])).run;
    expect((yield* projections.getThreadRecords(threadId, ["runs"])).runs).toEqual([]);

    const continued = candidate(
      CLAUDE_MODEL_SELECTION,
      first.source.providerSessionId,
      "claudeAgent",
    );
    continued.source.size = 200;
    continued.source.mtimeMs = 3;
    continued.thread.messages.push(
      { role: "user", text: "Continue in the terminal", createdAt: timestamp },
      { role: "assistant", text: "Continued in the terminal", createdAt: timestamp },
    );

    expect(yield* (yield* makeImporter([continued])).run).toMatchObject({ skippedCount: 0 });
    expect(
      (yield* projections.getThreadRecords(threadId, ["messages"])).messages.map(
        (message) => message.text,
      ),
    ).toEqual(["Fix it", "Fixed", "Continue in the terminal", "Continued in the terminal"]);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("re-import brings back a deleted import thread with its continued transcript", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const first = candidate(
      CLAUDE_MODEL_SELECTION,
      "8b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e",
      "claudeAgent",
    );
    const threadId = importId(first);
    yield* (yield* makeImporter([first])).run;
    const { thread } = yield* projections.getThreadRecords(threadId, []);
    yield* sink.write({
      events: [
        {
          id: EventId.make(`${threadId}:deleted`),
          type: "thread.deleted",
          threadId,
          providerInstanceId: thread.providerInstanceId,
          occurredAt: now,
          payload: { ...thread, deletedAt: now, updatedAt: now },
        },
      ],
    });
    const continued = candidate(
      CLAUDE_MODEL_SELECTION,
      first.source.providerSessionId,
      "claudeAgent",
    );
    continued.source.size = 200;
    continued.source.mtimeMs = 3;
    continued.thread.messages.push(
      { role: "user", text: "Continue in the terminal", createdAt: timestamp },
      { role: "assistant", text: "Continued in the terminal", createdAt: timestamp },
    );

    yield* (yield* makeImporter([continued])).run;
    const reimported = yield* projections.getThreadRecords(threadId, ["messages"]);
    expect({
      deletedAt: reimported.thread.deletedAt,
      messages: reimported.messages.map((message) => message.text),
    }).toEqual({
      deletedAt: null,
      messages: ["Fix it", "Fixed", "Continue in the terminal", "Continued in the terminal"],
    });
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

// A session can carry the purge's placeholder title, so the title cannot mark a purged tombstone.
it.effect.each([
  { title: "Imported thread" },
  { title: ProjectionMaintenance.DELETED_THREAD_TITLE },
])(
  "re-import waits for a deleted thread's queued teardown before bringing it back ($title)",
  ({ title }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
      const session = candidate(CODEX_MODEL_SELECTION, "teardown-pending");
      session.thread.title = title;
      const threadId = importId(session);
      yield* (yield* makeImporter([session])).run;
      const { thread } = yield* projections.getThreadRecords(threadId, []);
      yield* sink.write({
        events: [
          {
            id: EventId.make(`${threadId}:deleted`),
            type: "thread.deleted",
            threadId,
            providerInstanceId: thread.providerInstanceId,
            occurredAt: now,
            payload: { ...thread, deletedAt: now, updatedAt: now },
          },
        ],
      });
      yield* sql`
        INSERT INTO orchestration_v2_effect_outbox (
          effect_id, command_id, thread_id, effect_type, payload_json, status,
          available_at, created_at, updated_at
        ) VALUES (
          'effect:teardown-pending', 'command:teardown-pending', ${threadId}, 'terminal.cleanup',
          '{"type":"terminal.cleanup"}', 'pending', ${timestamp}, ${timestamp}, ${timestamp}
        )
      `;
      yield* sql`
        UPDATE provider_session_runtime
        SET status = 'running', resume_cursor_json = '{"threadId":"deleted-run"}'
        WHERE thread_id = ${threadId}
      `;

      expect(yield* (yield* makeImporter([session])).run).toEqual({
        importedCount: 0,
        skippedCount: 1,
      });
      expect((yield* projections.getThreadRecords(threadId, [])).thread.deletedAt).toEqual(now);

      yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'succeeded'`;
      expect(yield* (yield* makeImporter([session])).run).toEqual({
        importedCount: 1,
        skippedCount: 0,
      });
      expect((yield* projections.getThreadRecords(threadId, [])).thread.deletedAt).toBeNull();
      expect(Option.getOrThrow(yield* runtimes.getByThreadId({ threadId }))).toMatchObject({
        status: "stopped",
        resumeCursor: { threadId: session.source.providerSessionId },
      });
    }).pipe(Effect.scoped, Effect.provide(persistence)),
);

const gitLayer = GitVcsDriver.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "agent-session-import-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.live("re-import of a thread whose runs left checkpoints restores it without them", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const fs = yield* FileSystem.FileSystem;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const makeRepository = Effect.fn(function* (prefix: string) {
      const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix }));
      const command = (args: string[]) => git.execute({ operation: "import-test", cwd, args });
      yield* command(["init", "-b", "main"]);
      yield* command(["config", "user.email", "import@example.test"]);
      yield* command(["config", "user.name", "Import test"]);
      yield* command(["commit", "--allow-empty", "-m", "initial"]);
      const addRef = (scopeId: string, ordinalWithinScope: number) =>
        CheckpointService.checkpointRefForScopeOrdinal({
          scopeId: CheckpointScopeId.make(scopeId),
          ordinalWithinScope,
        }).pipe(Effect.tap((ref) => command(["update-ref", ref, "HEAD"])));
      const listRefs = command(["for-each-ref", "--format=%(refname)", "refs/onicode/"]).pipe(
        Effect.map(({ stdout }) => stdout.split("\n").filter(Boolean)),
      );
      return { cwd, addRef, listRefs };
    });
    const repo = yield* makeRepository("agent-session-import-repo-");
    // Another repository the thread tracks: a folder of a multi-folder workspace or a submodule.
    const tracked = yield* makeRepository("agent-session-import-tracked-");

    const first = candidate(CODEX_MODEL_SELECTION, "ran-before-deletion");
    const threadId = importId(first);
    yield* (yield* makeImporter([first])).run;
    const { thread, providerThreads } = yield* projections.getThreadRecords(threadId, [
      "providerThreads",
    ]);
    const scopeId = CheckpointScopeId.make(`${threadId}:scope`);
    const runId = RunId.make(`${threadId}:run`);
    const nodeId = NodeId.make(`${threadId}:node`);
    yield* repo.addRef(scopeId, 0);
    const turnRef = yield* repo.addRef(scopeId, 1);
    // A turn that leaves a repository as it found it records no scope, but its baseline keeps
    // the uncommitted work it started on.
    const repositoryScopeId = CheckpointScopeId.make(`${threadId}:repository`);
    yield* tracked.addRef(repositoryScopeId, 0);
    yield* tracked.addRef(repositoryScopeId, 1);
    // A live thread's checkpoints in the same repositories.
    const siblingRefs = [yield* repo.addRef("sibling:scope", 0)];
    const siblingSnapshots = [yield* tracked.addRef("sibling:repository", 1)];
    yield* sink.write({
      events: [
        {
          id: EventId.make(`${threadId}:scope`),
          type: "checkpoint-scope.created",
          threadId,
          occurredAt: now,
          payload: {
            id: scopeId,
            threadId,
            runId,
            nodeId,
            parentScopeId: null,
            providerThreadId: null,
            kind: "root_run",
            ordinalWithinParent: 0,
            advancesAppRunCount: true,
            cwd: repo.cwd,
            createdAt: now,
          },
        },
        {
          id: EventId.make(`${threadId}:checkpoint`),
          type: "checkpoint.captured",
          threadId,
          occurredAt: now,
          payload: {
            id: CheckpointId.make(`${threadId}:checkpoint`),
            threadId,
            scopeId,
            runId,
            nodeId,
            parentCheckpointId: null,
            ordinalWithinScope: 1,
            appRunOrdinal: 1,
            ref: turnRef,
            status: "ready",
            files: [],
            capturedAt: now,
          },
        },
        // A fresh session left a provider thread that outranks the imported one by its runs.
        {
          id: EventId.make(`${threadId}:stale-provider-thread`),
          type: "provider-thread.updated",
          threadId,
          driver: providerThreads[0]!.driver,
          providerInstanceId: thread.providerInstanceId,
          occurredAt: now,
          payload: {
            ...providerThreads[0]!,
            id: ProviderThreadId.make(`${threadId}:stale`),
            providerSessionId: ProviderSessionId.make("session:stale"),
            nativeThreadRef: {
              driver: providerThreads[0]!.driver,
              nativeId: "deleted-conversation",
              strength: "strong",
            },
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
          },
        },
      ],
    });
    // Run and attempt ids derive from the thread and run ordinal, so a restored run takes them.
    yield* sql`
      INSERT INTO orchestration_v2_projection_run_attempts (
        attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider,
        provider_thread_id, status, payload_json
      ) VALUES (
        ${`${runId}:attempt`}, ${threadId}, ${runId}, 1, ${nodeId}, 'codex',
        'provider-thread', 'superseded', '{}'
      )
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_provider_turns (
        provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal,
        status, payload_json
      ) VALUES (
        ${`${threadId}:turn`}, ${threadId}, 'provider-thread', ${nodeId}, ${`${runId}:attempt`}, 1,
        'completed', '{}'
      )
    `;
    yield* sql`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (
        ${`${threadId}:run-running`}, 'thread', ${threadId},
        (SELECT MAX(stream_version) + 1 FROM orchestration_events WHERE stream_id = ${threadId}),
        'run.updated', ${timestamp}, 'server', '{"status":"running"}', '{}', 2
      )
    `;
    // The deleted thread's own session goes; one another thread shares stays with that thread.
    for (const [session, owner] of [
      ["session:stale", threadId],
      ["session:shared", "sibling-thread"],
    ] as const) {
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_sessions (
          provider_session_id, thread_id, provider, driver, provider_instance_id, status,
          updated_at, payload_json
        ) VALUES (
          ${session}, ${owner}, 'codex', 'codex', 'codex', 'stopped', ${timestamp}, '{}'
        )
      `;
    }
    for (const [session, owner] of [
      ["session:stale", threadId],
      ["session:shared", threadId],
      ["session:shared", "sibling-thread"],
    ] as const) {
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_session_bindings (
          provider_session_id, thread_id
        ) VALUES (${session}, ${owner})
      `;
    }
    yield* sink.write({
      events: [
        {
          id: EventId.make(`${threadId}:deleted`),
          type: "thread.deleted",
          threadId,
          providerInstanceId: thread.providerInstanceId,
          occurredAt: now,
          payload: { ...thread, deletedAt: now, updatedAt: now },
        },
      ],
    });
    const continued = candidate(CODEX_MODEL_SELECTION, first.source.providerSessionId);
    continued.source.size = 200;
    continued.source.mtimeMs = 3;
    continued.thread.messages.push(
      { role: "user", text: "Continue in the terminal", createdAt: timestamp },
      { role: "assistant", text: "Continued in the terminal", createdAt: timestamp },
    );
    const leftovers = Effect.gen(function* () {
      const [rows] = yield* sql<Record<string, number>>`
        SELECT
          (SELECT COUNT(*) FROM orchestration_v2_projection_threads
            WHERE thread_id = ${threadId} AND deleted_at IS NOT NULL) AS deleted,
          (SELECT COUNT(*) FROM orchestration_v2_projection_checkpoint_scopes
            WHERE thread_id = ${threadId}) AS scopes,
          (SELECT COUNT(*) FROM orchestration_v2_projection_checkpoints
            WHERE thread_id = ${threadId}) AS checkpoints,
          (SELECT COUNT(*) FROM orchestration_v2_projection_run_attempts
            WHERE thread_id = ${threadId}) AS attempts,
          (SELECT COUNT(*) FROM orchestration_v2_projection_provider_turns
            WHERE thread_id = ${threadId}) AS turns,
          (SELECT COUNT(*) FROM orchestration_events
            WHERE stream_id = ${threadId} AND event_type = 'run.updated') AS runs,
          (SELECT COUNT(*) FROM orchestration_v2_projection_provider_threads
            WHERE thread_id = ${threadId}) AS providerThreads
      `;
      return {
        ...rows,
        refs: (yield* repo.listRefs).length,
        snapshots: (yield* tracked.listRefs).length,
      };
    });
    const before = {
      deleted: 1,
      scopes: 1,
      checkpoints: 1,
      attempts: 1,
      turns: 1,
      runs: 1,
      providerThreads: 2,
      refs: 3,
      snapshots: 3,
    };
    const reimport = (
      checkpointRefs: CheckpointRefCleanup.CheckpointRefCleanup["Service"],
      repositories: ReadonlyArray<{ readonly id: CheckpointScopeId; readonly cwd: string }> | null,
    ) =>
      makeImporter(
        [continued],
        Effect.void,
        undefined,
        undefined,
        undefined,
        undefined,
        checkpointRefs,
        () => Effect.succeed(repositories),
      ).pipe(Effect.flatMap((importer) => importer.run));
    const repositories = [{ id: repositoryScopeId, cwd: tracked.cwd }];

    // A ref left behind would pass for the next turn's baseline, so the restore waits for them.
    expect(
      yield* reimport(
        {
          removeDeletedThreadRefs: () => Effect.void,
          restoreThread: () => Effect.succeedNone,
        },
        repositories,
      ),
    ).toEqual({ importedCount: 0, skippedCount: 1 });
    expect(yield* leftovers).toEqual(before);
    // Repositories that cannot be read may hold snapshots of their own.
    expect(yield* reimport(yield* CheckpointRefCleanup.make, null)).toEqual({
      importedCount: 0,
      skippedCount: 1,
    });
    expect(yield* leftovers).toEqual(before);

    expect(yield* reimport(yield* CheckpointRefCleanup.make, repositories)).toEqual({
      importedCount: 1,
      skippedCount: 0,
    });
    expect(yield* leftovers).toEqual({
      deleted: 0,
      scopes: 0,
      checkpoints: 0,
      attempts: 0,
      turns: 0,
      runs: 0,
      providerThreads: 1,
      refs: 1,
      snapshots: 1,
    });
    expect(yield* repo.listRefs).toEqual(siblingRefs);
    expect(yield* tracked.listRefs).toEqual(siblingSnapshots);
    const restored = yield* projections.getThreadRecords(threadId, ["providerThreads"]);
    expect(restored.providerThreads.map((providerThread) => providerThread.id)).toEqual([
      providerThreads[0]!.id,
    ]);
    expect(
      yield* sql`
        SELECT provider_session_id AS "providerSessionId", thread_id AS "threadId"
        FROM orchestration_v2_projection_provider_session_bindings
      `,
    ).toEqual([{ providerSessionId: "session:shared", threadId: "sibling-thread" }]);
    expect(
      yield* sql`SELECT provider_session_id AS id FROM orchestration_v2_projection_provider_sessions`,
    ).toEqual([{ id: "session:shared" }]);
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(persistence, gitLayer))),
);

it.effect("re-import leaves an import thread that has runs at its stored messages", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const first = candidate(CODEX_MODEL_SELECTION, "continued-in-onicode");
    const threadId = importId(first);
    yield* (yield* makeImporter([first])).run;
    const { thread } = yield* projections.getThreadRecords(threadId, []);
    yield* sink.write({
      events: [
        {
          id: EventId.make(`${threadId}:run`),
          type: "run.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: RunId.make(`${threadId}:run`),
            threadId,
            ordinal: 1,
            providerInstanceId: thread.providerInstanceId,
            modelSelection: thread.modelSelection,
            providerThreadId: null,
            userMessageId: MessageId.make(`${threadId}:prompt`),
            rootNodeId: null,
            activeAttemptId: null,
            status: "queued",
            requestedAt: now,
            startedAt: null,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
    const continued = candidate(CODEX_MODEL_SELECTION, first.source.providerSessionId);
    continued.source.size = 200;
    continued.source.mtimeMs = 3;
    continued.thread.messages.push(
      { role: "user", text: "Continue outside Onicode", createdAt: timestamp },
      { role: "assistant", text: "Native continuation", createdAt: timestamp },
    );

    expect(yield* (yield* makeImporter([continued])).run).toMatchObject({ skippedCount: 1 });
    expect(
      (yield* projections.getThreadRecords(threadId, ["messages"])).messages.map(
        (message) => message.text,
      ),
    ).toEqual(["Fix it", "Fixed"]);

    // A turn run here, then a transcript window that no longer reaches back to "Fixed".
    const turn = [
      { role: "user" as const, text: "Continue here", createdAt: timestamp },
      { role: "assistant" as const, text: "Continued here", createdAt: timestamp },
    ];
    yield* sink.write({
      events: turn.flatMap((message, index) =>
        ImportedHistory.importedMessageEvents({
          prefix: "turn",
          threadId,
          index: index + 2,
          message,
        }),
      ),
    });
    const windowed = candidate(CODEX_MODEL_SELECTION, first.source.providerSessionId);
    windowed.source.size = 300;
    windowed.source.mtimeMs = 4;
    windowed.thread.messages.splice(1, 1, ...turn);

    expect(yield* (yield* makeImporter([windowed])).run).toEqual({
      importedCount: 0,
      skippedCount: 0,
    });
    expect(
      (yield* projections.getThreadRecords(threadId, ["messages"])).messages.map(
        (message) => message.text,
      ),
    ).toEqual(["Fix it", "Fixed", "Continue here", "Continued here"]);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect(
  "copies native session history into the imported thread once, retrying a failed read",
  () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const source = candidate(CODEX_MODEL_SELECTION, "native-history");
      const threadId = yield* seedOwner(source);
      const resolved: Array<ProviderInstanceId> = [];
      const opened: Array<ProviderAdapter.ProviderAdapterOpenSessionInput> = [];
      let closed = false;
      let failRead = true;
      const replayed = (role: "user" | "assistant", text: string) => ({
        createdBy: role === "user" ? ("user" as const) : ("agent" as const),
        creationSource: "provider" as const,
        id: MessageId.make(`replayed:${text}`),
        threadId,
        runId: null,
        nodeId: null,
        role,
        text,
        attachments: [],
        streaming: false,
        createdAt: now,
        updatedAt: now,
      });
      const adapter = makeSnapshotAdapter((input) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            opened.push(input);
            return makeSnapshotRuntime(input, ({ providerThread }) =>
              failRead
                ? Effect.fail(
                    new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                      driver: providerThread.driver,
                      providerThreadId: providerThread.id,
                    }),
                  )
                : Effect.succeed({
                    providerThread,
                    providerTurns: [],
                    runtimeRequests: [],
                    reasoningMessageIds: [MessageId.make("replayed:Check the build log")],
                    messages: [
                      replayed("user", "Fix the build"),
                      replayed("assistant", "Check the build log"),
                      replayed("assistant", "Fixed it"),
                      replayed("assistant", " "),
                    ],
                  }),
            );
          }),
          () =>
            Effect.sync(() => {
              closed = true;
            }),
        ),
      );
      const importer = yield* makeImporter([], Effect.void, (instanceId) =>
        Effect.sync(() => {
          resolved.push(instanceId);
          return adapter;
        }),
      );

      const importHistory = importer.importNativeHistory({
        threadId,
        workspaceRoot: "/workspace/project",
      });

      expect((yield* Effect.flip(importHistory))._tag).toBe(
        "ProviderAdapterReadThreadSnapshotError",
      );
      expect(closed).toBe(true);
      expect(
        (yield* projections.getThreadRecords(threadId, [])).thread.historyOrigin,
      ).toBeUndefined();

      failRead = false;
      expect(yield* importHistory).toBe(3);
      expect(resolved).toEqual([
        CODEX_MODEL_SELECTION.instanceId,
        CODEX_MODEL_SELECTION.instanceId,
      ]);
      expect(opened[1]).toMatchObject({
        threadId,
        initialNativeThreadId: source.source.providerSessionId,
        runtimePolicy: { cwd: "/workspace/project" },
      });
      // Forks keep run-less history only for this origin.
      expect((yield* projections.getThreadRecords(threadId, [])).thread.historyOrigin).toBe(
        "v1_import",
      );
      expect(yield* importHistory).toBe(0);
      expect(opened).toHaveLength(2);
      const page = yield* projections.getTimelinePage(threadId, { view: "activity", limit: 10 });
      expect(
        page.items.map(({ item }) => [
          item.type,
          item.runId,
          "text" in item ? item.text : undefined,
        ]),
      ).toEqual([
        ["user_message", null, "Fix the build"],
        ["reasoning", null, "Check the build log"],
        ["assistant_message", null, "Fixed it"],
      ]);
    }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("releases the ACP import lock when a native session never answers", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
    const threadId = yield* seedOwner(candidate(CODEX_MODEL_SELECTION, "native-history-hang"));
    const opened = yield* Deferred.make<void>();
    let closed = false;
    // An agent that only resumes sessions and never answers its first session/resume.
    const adapter = makeSnapshotAdapter((input) =>
      Effect.suspend(() => {
        if (!closed) {
          return Effect.addFinalizer(() =>
            Effect.sync(() => {
              closed = true;
            }),
          ).pipe(Effect.andThen(Deferred.succeed(opened, undefined)), Effect.andThen(Effect.never));
        }
        return Effect.succeed(
          makeSnapshotRuntime(input, ({ providerThread }) =>
            Effect.succeed({
              providerThread,
              providerTurns: [],
              runtimeRequests: [],
              messages: [
                {
                  createdBy: "user",
                  creationSource: "provider",
                  id: MessageId.make("replayed:hang"),
                  threadId,
                  runId: null,
                  nodeId: null,
                  role: "user",
                  text: "Fix the build",
                  attachments: [],
                  streaming: false,
                  createdAt: now,
                  updatedAt: now,
                },
              ],
            }),
          ),
        );
      }),
    );
    const importer = yield* makeImporter([], Effect.void, () => Effect.succeed(adapter));
    const importHistory = coordinator.withSessionMutation(
      importer.importNativeHistory({ threadId, workspaceRoot: "/workspace/project" }),
    );

    const importing = yield* importHistory.pipe(Effect.flip, Effect.forkChild);
    yield* Deferred.await(opened);
    // Any other ACP import or delete waits for the same lock.
    const next = yield* coordinator
      .withSessionMutation(Effect.succeed("next"))
      .pipe(Effect.forkChild);
    yield* TestClock.adjust("2 minutes");

    expect((yield* Fiber.join(importing))._tag).toBe("TimeoutError");
    expect(closed).toBe(true);
    expect(yield* Fiber.join(next)).toBe("next");
    expect(
      (yield* projections.getThreadRecords(threadId, [])).thread.historyOrigin,
    ).toBeUndefined();
    expect(yield* importHistory).toBe(1);
    expect((yield* projections.getThreadRecords(threadId, [])).thread.historyOrigin).toBe(
      "v1_import",
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.merge(persistence, AcpRegistryRuntimeCoordinator.layer)),
  ),
);

/**
 * Runs a thread command that read the thread before the history load ended and
 * writes once the importer is about to commit, as an unserialized write would.
 */
const importDuringCommand = Effect.fn(function* (
  name: string,
  command: (thread: OrchestrationV2AppThread) => ReadonlyArray<OrchestrationV2DomainEvent>,
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sink = yield* EventSink.EventSinkV2;
  const threadId = yield* seedOwner(candidate(CODEX_MODEL_SELECTION, name));
  const lock = yield* ThreadCommandExecutor.make;
  const loaded = yield* Deferred.make<void>();
  const importerCommitting = yield* Deferred.make<void>();
  const commandWritten = yield* Deferred.make<void>();
  const committing = Deferred.succeed(importerCommitting, undefined);
  const adapter = makeSnapshotAdapter((input) =>
    Effect.succeed(
      makeSnapshotRuntime(input, ({ providerThread }) =>
        Deferred.await(loaded).pipe(
          Effect.as({
            providerThread,
            providerTurns: [],
            runtimeRequests: [],
            messages: [
              {
                createdBy: "user" as const,
                creationSource: "provider" as const,
                id: MessageId.make(`replayed:${name}`),
                threadId,
                runId: null,
                nodeId: null,
                role: "user" as const,
                text: "Fix the build",
                attachments: [],
                streaming: false,
                createdAt: now,
                updatedAt: now,
              },
            ],
          }),
        ),
      ),
    ),
  );
  const importer = yield* makeImporter(
    [],
    committing.pipe(Effect.andThen(Deferred.await(commandWritten))),
    () => Effect.succeed(adapter),
    {
      ...lock,
      withLock: (key, effect) => committing.pipe(Effect.andThen(lock.withLock(key, effect))),
    },
  );
  const commanding = yield* Effect.forkScoped(
    lock.withLock(
      threadId,
      Effect.gen(function* () {
        const { thread } = yield* projections.getThreadRecords(threadId, []);
        yield* Deferred.succeed(loaded, undefined);
        yield* Deferred.await(importerCommitting);
        yield* sink.write({ events: command(thread) });
        yield* Deferred.succeed(commandWritten, undefined);
      }),
    ),
  );
  const imported = yield* importer.importNativeHistory({
    threadId,
    workspaceRoot: "/workspace/project",
  });
  yield* Fiber.join(commanding);
  const records = yield* projections.getThreadRecords(threadId, ["runs"]);
  const page = yield* projections.getTimelinePage(threadId, { view: "messages", limit: 10 });
  return { imported, thread: records.thread, runs: records.runs, items: page.items };
});

it.effect("skips the native history when a run starts while it loads", () =>
  Effect.gen(function* () {
    const result = yield* importDuringCommand("run-during-load", (thread) => [
      {
        id: EventId.make(`${thread.id}:run`),
        type: "run.updated",
        threadId: thread.id,
        occurredAt: now,
        payload: {
          id: RunId.make(`${thread.id}:run`),
          threadId: thread.id,
          ordinal: 1,
          providerInstanceId: thread.providerInstanceId,
          modelSelection: thread.modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make(`${thread.id}:prompt`),
          rootNodeId: null,
          activeAttemptId: null,
          status: "queued",
          requestedAt: now,
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
    ]);
    expect(result.imported).toBe(0);
    expect(result.runs).toHaveLength(1);
    expect(result.thread.historyOrigin).toBeUndefined();
    expect(result.items).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("imports under a policy ceiling in the project's default, kept under the ceiling", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
    const source = candidate(CODEX_MODEL_SELECTION, "ceiling");
    const threadId = importId(source);
    const importer = yield* makeImporter(
      [source],
      Effect.void,
      undefined,
      undefined,
      ServerSettings.layerTest(
        { defaultRuntimeMode: "full-access" },
        {
          organization: "Example Corp",
          lockedSettings: [],
          limits: { maxRuntimeMode: "auto-accept-edits" },
        },
      ),
    );
    expect(yield* importer.run).toEqual({ importedCount: 1, skippedCount: 0 });
    expect((yield* projections.getThread(threadId)).runtimeMode).toBe("auto-accept-edits");
    expect(Option.getOrThrow(yield* runtimes.getByThreadId({ threadId })).runtimeMode).toBe(
      "auto-accept-edits",
    );
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);
