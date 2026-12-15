import * as DocumentText from "../provider/DocumentText.ts";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CALM_HOST_PRESSURE,
  type AuthMcpClientAccess,
  EnvironmentId,
  EventId,
  managedPolicyDeniedMessage,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  PluginError,
  PluginId,
  type PluginInspection,
  PluginStagingId,
  type PluginSummary,
  ProjectId,
  OrchestratorMcpFailure,
  ProviderInstanceId,
  ProviderTurnId,
  RunId,
  type SourceControlCloneRepositoryInput,
  ThreadId,
  TurnItemId,
} from "@onicode/contracts";
import * as ProviderContinuationRequests from "@onicode/provider-core/server/ProviderContinuationRequests";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/ai";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as HubApprovalRegistry from "../codeMode/HubApprovalRegistry.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as InstructionsProposals from "../instructions/InstructionsProposals.ts";
import * as InstructionsService from "../instructions/InstructionsService.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as RepositoryMcpServers from "../mcp/RepositoryMcpServers.ts";
import * as McpSignIn from "../mcpApps/McpSignIn.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type { ProjectionTimelinePageOptions } from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as AgentInstructions from "../persistence/AgentInstructions.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PluginService from "../plugins/PluginService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box");
const boxProject = ProjectId.make("project:box");
const boxThread = ThreadId.make("thread:box-auto");
const boxRun = RunId.make("run:box-auto");

/** What B's thread service was asked to do. */
interface Seen {
  readonly sends: ReadonlyArray<ThreadManagement.ThreadManagementSendInput>;
  readonly waits: ReadonlyArray<ThreadManagement.ThreadManagementWaitInput>;
  readonly reads: ReadonlyArray<ProjectionTimelinePageOptions>;
  readonly launches: ReadonlyArray<ThreadLaunch.ThreadLaunchInput>;
  readonly projects: ReadonlyArray<ProjectService.ProjectCreateInput>;
  readonly clones: ReadonlyArray<SourceControlCloneRepositoryInput>;
  /** Commands dispatched and delegated-task stops, as `<type> <threadId>`. */
  readonly stops: ReadonlyArray<string>;
}
const nothingSeen: Seen = {
  sends: [],
  waits: [],
  reads: [],
  launches: [],
  projects: [],
  clones: [],
  stops: [],
};

const makeRun = (threadId: ThreadId, status: OrchestrationV2Run["status"]): OrchestrationV2Run => ({
  id: boxRun,
  threadId,
  ordinal: 1,
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  providerThreadId: null,
  userMessageId: MessageId.make(`msg:${threadId}:1`),
  rootNodeId: null,
  activeAttemptId: null,
  status,
  requestedAt: DateTime.makeUnsafe(0),
  startedAt: null,
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
});

/** Real OrchestrationV2 + SQLite core for either the box or the laptop. */
const layerOrchestrationCore = (name: string) => {
  const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
  const layerStores = Layer.mergeAll(
    layerDatabase,
    EventStore.layer.pipe(Layer.provide(layerDatabase)),
    ProjectionStore.layer.pipe(Layer.provide(layerDatabase), Layer.provide(NodeCrypto.layer)),
  );
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name },
    ProviderAdapterRegistry.layerFromAdapters([]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      continuationRequests: Layer.succeed(
        ProviderContinuationRequests.ProviderContinuationRequests,
        { offer: () => Effect.void, take: Effect.never },
      ),
    },
  );
  return ThreadManagement.layer.pipe(
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
    Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
    Layer.provideMerge(layerStores),
  );
};

/**
 * B's threads on real ThreadManagement + SQLite: one `auto` thread in `boxProject` that the
 * laptop's link started, and the box user's own. Every send, wait, read, and stop is recorded.
 */
const wrapBoxThreads = (seen: Ref.Ref<Seen>, linkSession: Ref.Ref<string>) =>
  Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.gen(function* () {
      const real = yield* ThreadManagement.ThreadManagementService;
      const attachLinkOrigin = <T extends { readonly id: ThreadId }>(thread: T): Effect.Effect<T> =>
        thread.id !== boxThread
          ? Effect.succeed(thread)
          : Ref.get(linkSession).pipe(
              Effect.map((sessionId) => ({
                ...thread,
                linkOrigin: { sessionId, label: "Onicode · Laptop" },
              })),
            );
      return ThreadManagement.ThreadManagementService.of({
        ...real,
        getThreadShell: (threadId) =>
          real
            .getThreadShell(threadId)
            .pipe(
              Effect.flatMap((shell) =>
                shell === null ? Effect.succeed(null) : attachLinkOrigin(shell),
              ),
            ),
        getProjectThreadRecords: (input, kinds, options) =>
          real
            .getProjectThreadRecords(input, kinds, options)
            .pipe(
              Effect.flatMap((records) =>
                attachLinkOrigin(records.thread).pipe(
                  Effect.map((thread) => ({ ...records, thread })),
                ),
              ),
            ),
        getThreadRecords: (threadId, kinds, options) =>
          real
            .getThreadRecords(threadId, kinds, options)
            .pipe(
              Effect.flatMap((records) =>
                attachLinkOrigin(records.thread).pipe(
                  Effect.map((thread) => ({ ...records, thread })),
                ),
              ),
            ),
        listProjectThreads: (input) =>
          real
            .listProjectThreads(input)
            .pipe(Effect.flatMap((threads) => Effect.forEach(threads, attachLinkOrigin))),
        getShellSnapshot: () =>
          real
            .getShellSnapshot()
            .pipe(
              Effect.flatMap((snapshot) =>
                Effect.forEach(snapshot.threads, attachLinkOrigin).pipe(
                  Effect.map((threads) => ({ ...snapshot, threads })),
                ),
              ),
            ),
        getTimelinePage: (threadId, options) =>
          Ref.update(seen, (current) => ({ ...current, reads: [...current.reads, options] })).pipe(
            Effect.andThen(real.getTimelinePage(threadId, options)),
          ),
        sendToThread: (input) =>
          Ref.update(seen, (current) => ({ ...current, sends: [...current.sends, input] })).pipe(
            Effect.as({
              dispatch: { sequence: 1, storedEvents: [] },
              message: {
                id: input.messageId,
                threadId: input.threadId,
                runId: boxRun,
                nodeId: null,
                createdBy: "agent" as const,
                creationSource: "mcp" as const,
                role: "user" as const,
                text: input.text,
                attachments: [],
                turnId: null,
                streaming: false,
                createdAt: DateTime.makeUnsafe(0),
                updatedAt: DateTime.makeUnsafe(0),
              },
              run: makeRun(input.threadId, "running"),
              turnItem: null,
              delivery: "started" as const,
            }),
          ),
        dispatch: (command) =>
          Ref.update(seen, (current) => ({
            ...current,
            stops: [
              ...current.stops,
              `${command.type} ${"threadId" in command ? command.threadId : ""}`,
            ],
          })).pipe(
            Effect.andThen(
              command.type === "thread.stop"
                ? Effect.succeed({
                    sequence: 1,
                    storedEvents: [
                      {
                        sequence: 1,
                        commandId: command.commandId,
                        event: {
                          id: EventId.make(`event:interrupt:${command.commandId}`),
                          type: "turn-item.updated" as const,
                          threadId: command.threadId,
                          runId: boxRun,
                          occurredAt: DateTime.makeUnsafe(0),
                          payload: {
                            id: TurnItemId.make(`item:interrupt:${command.commandId}`),
                            threadId: command.threadId,
                            runId: boxRun,
                            nodeId: null,
                            providerThreadId: null,
                            providerTurnId: ProviderTurnId.make("provider-turn:box-auto"),
                            nativeItemRef: null,
                            parentItemId: null,
                            ordinal: 1,
                            type: "run_interrupt_request" as const,
                            message: "Interrupt requested",
                            status: "completed" as const,
                            title: null,
                            startedAt: DateTime.makeUnsafe(0),
                            completedAt: DateTime.makeUnsafe(0),
                            updatedAt: DateTime.makeUnsafe(0),
                          },
                        },
                      },
                    ],
                  })
                : real.dispatch(command),
            ),
          ),
        stopDelegatedTasks: (input) =>
          Ref.update(seen, (current) => ({
            ...current,
            stops: [...current.stops, `delegated-tasks.stop ${input.threadId}`],
          })),
        waitForThread: (input) =>
          Ref.update(seen, (current) => ({ ...current, waits: [...current.waits, input] })).pipe(
            Effect.as({
              threadId: input.threadId,
              run: makeRun(input.threadId, "completed"),
              timedOut: false,
            }),
          ),
      });
    }),
  );

/** B launches whatever it is asked to, and records it. */
const wrapBoxLaunches = (seen: Ref.Ref<Seen>) =>
  Layer.effect(
    ThreadLaunch.ThreadLaunchService,
    Effect.map(ThreadLaunch.ThreadLaunchService, (real) =>
      ThreadLaunch.ThreadLaunchService.of({
        ...real,
        launch: (input) =>
          Ref.update(seen, (current) => ({
            ...current,
            launches: [...current.launches, input],
          })).pipe(
            Effect.as({
              threadId: input.threadId!,
              projection: idleThreadProjection({
                ...liveThreadShell(input.threadId!, {
                  runtimeMode: input.runtimeMode,
                  interactionMode: input.interactionMode,
                }),
                projectId: input.projectId,
                title: input.title,
                modelSelection: input.modelSelection ?? {
                  instanceId: ProviderInstanceId.make("codex"),
                  model: "gpt-5.4",
                },
              }),
              resumed: false,
            }),
          ),
      }),
    ),
  );

/** B clones and registers whatever it is asked to, and records it. */
const wrapBoxProjects = (seen: Ref.Ref<Seen>) =>
  Layer.merge(
    Layer.effect(
      ProjectService.ProjectService,
      Effect.map(ProjectService.ProjectService, (real) =>
        ProjectService.ProjectService.of({
          ...real,
          create: (input) =>
            Ref.update(seen, (current) => ({
              ...current,
              projects: [...current.projects, input],
            })).pipe(
              Effect.as({
                id: input.projectId,
                title: input.title,
                workspaceRoot: input.workspaceRoot,
                defaultModelSelection: null,
                scripts: [],
                createdAt: "2026-10-18T00:00:00.000Z",
                updatedAt: "2026-10-18T00:00:00.000Z",
                deletedAt: null,
              }),
            ),
        }),
      ),
    ),
    Layer.effect(
      SourceControlRepositoryService.SourceControlRepositoryService,
      Effect.map(SourceControlRepositoryService.SourceControlRepositoryService, (real) =>
        SourceControlRepositoryService.SourceControlRepositoryService.of({
          ...real,
          cloneRepository: (input) =>
            Ref.update(seen, (current) => ({
              ...current,
              clones: [...current.clones, input],
            })).pipe(
              Effect.as({
                cwd: input.destinationPath,
                remoteUrl: "https://github.com/aislopware/onicode.git",
                repository: null,
              }),
            ),
        }),
      ),
    ),
  );

const seedBoxState = Layer.effectDiscard(
  Effect.gen(function* () {
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    yield* projectStore.apply({
      sequence: 1,
      eventId: EventId.make("seed:project:box"),
      aggregateKind: "project",
      aggregateId: boxProject,
      occurredAt: "2026-10-18T00:00:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: boxProject,
        title: "onicode",
        workspaceRoot: "/box/onicode",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-10-18T00:00:00.000Z",
        updatedAt: "2026-10-18T00:00:00.000Z",
      },
    });
    const eventSink = yield* EventSink.EventSinkV2;
    const boxShell = {
      ...liveThreadShell(boxThread, { runtimeMode: "auto" }),
      projectId: boxProject,
    };
    const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
      {
        id: EventId.make("seed:thread:box"),
        type: "thread.created",
        threadId: boxThread,
        occurredAt: DateTime.makeUnsafe(0),
        payload: idleThreadProjection(boxShell).thread,
      },
      {
        id: EventId.make("seed:run:box"),
        type: "run.created",
        threadId: boxThread,
        runId: boxRun,
        occurredAt: DateTime.makeUnsafe(0),
        payload: makeRun(boxThread, "running"),
      },
    ];
    yield* eventSink.write({ events });
  }),
).pipe(Layer.provide(ProjectStore.layer));

const layerNamedProjectsRoot = Layer.effect(
  ManagedProjectFolders.ManagedProjectFolders,
  Effect.map(ManagedProjectFolders.ManagedProjectFolders, (real) =>
    ManagedProjectFolders.ManagedProjectFolders.of({
      ...real,
      namedProjectsRoot: "/projects",
    }),
  ),
);

/**
 * The orchestrator and project toolkits on B's real `/mcp`, behind its real
 * OAuth. `linkSession` is filled in once A links, so B's fixture thread reads
 * as one that link started.
 */
const serveBox = (seen: Ref.Ref<Seen>, linkSession: Ref.Ref<string>) =>
  Effect.gen(function* () {
    const layerConfig = ServerConfig.layerTest(process.cwd(), {
      prefix: "oni-peer-forwarding-box-",
    }).pipe(Layer.provide(NodeServices.layer));
    const layerBoxSecrets = ServerSecretStore.layer.pipe(
      Layer.provideMerge(layerConfig),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const layerBoxCore = layerOrchestrationCore("peer-forwarding-box").pipe(
      Layer.provideMerge(layerBoxSecrets),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const layerBoxEnv = Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(box.environmentId),
      getDescriptor: Effect.succeed(box),
    });
    const layerBoxPeerLinks = PeerMcpClient.layer.pipe(
      Layer.provideMerge(PeerLinks.layer),
      Layer.provide(FetchHttpClient.layer),
    );
    const layerBoxSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
      Layer.provideMerge(seedBoxState),
      Layer.provide(layerBoxPeerLinks),
      Layer.provide(layerBoxEnv),
      Layer.provide(FetchHttpClient.layer),
    );
    const tools = Layer.mergeAll(
      McpHttpServer.layerOrchestratorToolkit,
      McpHttpServer.layerProjectRegistration,
      McpHttpServer.layerThreadToolkit,
    ).pipe(
      Layer.provide(DocumentText.layer),
      Layer.provide(wrapBoxThreads(seen, linkSession)),
      Layer.provide(wrapBoxLaunches(seen)),
      Layer.provide(wrapBoxProjects(seen)),
      Layer.provide(layerNamedProjectsRoot),
      Layer.provide(layerBoxSupport),
      Layer.provide(layerBoxCore),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    return yield* servePeer(box, tools);
  });

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "peer-forwarding-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "peer-forwarding-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

/** A client caller here with no thread, as the CLI is. */
const CLI = "cli";

const seedLaptopThreads = Layer.effectDiscard(
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const shells = [
      liveThreadShell(ThreadId.make("thread:laptop-full"), { runtimeMode: "full-access" }),
      liveThreadShell(ThreadId.make("thread:laptop-other"), { runtimeMode: "full-access" }),
      liveThreadShell(ThreadId.make("thread:laptop-plan"), {
        runtimeMode: "full-access",
        interactionMode: "plan",
      }),
      {
        ...liveThreadShell(ThreadId.make("thread:laptop-from-desk"), {
          runtimeMode: "full-access",
        }),
        // Work another environment's link started on this laptop.
        linkOrigin: { sessionId: "session:desk", label: "Onicode · Desk" },
      },
    ];
    yield* eventSink.write({
      events: shells.flatMap((shell, index): ReadonlyArray<OrchestrationV2DomainEvent> => {
        const runId = RunId.make(`run:laptop:${index}`);
        return [
          {
            id: EventId.make(`seed:laptop:thread:${index}`),
            type: "thread.created",
            threadId: shell.id,
            occurredAt: DateTime.makeUnsafe(0),
            payload: idleThreadProjection(shell).thread,
          },
          {
            id: EventId.make(`seed:laptop:run:${index}`),
            type: "run.created",
            threadId: shell.id,
            runId,
            occurredAt: DateTime.makeUnsafe(0),
            payload: { ...makeRun(shell.id, "running"), id: runId },
          },
        ];
      }),
    });
  }),
);

/**
 * Environment A: its own orchestrator toolkit with forwarding, and a thread
 * caller whose modes the test picks. Its local threads never matter here.
 */
const makeLaptop = Effect.gen(function* () {
  const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
  const layerLaptopCore = layerOrchestrationCore("peer-forwarding-laptop").pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerHere = Layer.mergeAll(
    McpHttpServer.layerOrchestratorToolkit,
    McpHttpServer.layerProjectRegistration,
    McpHttpServer.layerThreadToolkit,
  ).pipe(
    Layer.provide(DocumentText.layer),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(layerNamedProjectsRoot),
    Layer.provide(McpToolkitSupport.layerMcpToolkitSupport),
    Layer.provide(seedLaptopThreads),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeedContext(linking)),
    Layer.provide(layerLaptopCore),
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "oni-peer-forwarding-laptop-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.fresh,
  );
  const here = yield* Layer.build(layerHere);
  const server = Context.get(here, McpServer.McpServer);
  const scopeOf = (
    caller: string,
    capabilities: ReadonlySet<McpInvocationContext.McpCapability> = new Set(["orchestration"]),
  ): McpInvocationContext.McpInvocationScope => ({
    environmentId: laptop.environmentId,
    requestNamespace: `provider-session:${caller}`,
    ...(caller === CLI
      ? {
          thread: undefined,
          client: {
            sessionId: "session-cli",
            label: "Onicode CLI",
            access: "full-access" as const,
          },
        }
      : {
          thread: {
            threadId: ThreadId.make(caller),
            providerSessionId: `provider-session:${caller}`,
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
        }),
    capabilities,
    issuedAt: 1,
  });
  const call = (
    caller: string,
    name: string,
    args: Record<string, unknown>,
    capabilities?: ReadonlySet<McpInvocationContext.McpCapability>,
  ) =>
    server
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          scopeOf(caller, capabilities),
        ),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
      );
  const callAsClient = (name: string, args: Record<string, unknown>) =>
    server.callTool({ name, arguments: args }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        ...scopeOf("outside-client"),
        requestNamespace: "client:session-1",
        thread: undefined,
        client: { sessionId: "session-1", label: "claude.ai", access: "read-only" },
      }),
      Effect.provideService(McpSchema.McpServerClient, mcpClient),
    );
  return { links: Context.get(linking, PeerLinks.PeerLinks), call, callAsClient };
});

const setupLinked = (access: AuthMcpClientAccess = "auto") =>
  Effect.gen(function* () {
    const seen = yield* Ref.make<Seen>(nothingSeen);
    const linkSession = yield* Ref.make("");
    const b = yield* serveBox(seen, linkSession);
    const a = yield* makeLaptop;
    yield* linkTo(a.links, b, access);
    yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);
    return { a, b, seen };
  });

const failureOf = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? JSON.parse(text.text) : undefined;
};

it.effect("an agent here works on a linked environment's threads within its own modes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, seen } = yield* setupLinked("auto");

      const listed = yield* a.call("thread:laptop-full", "oni_environment_links", {});
      expect(listed.structuredContent).toMatchObject({
        environmentId: laptop.environmentId,
        links: [
          { environmentId: box.environmentId, label: "Box", status: "reachable", access: "auto" },
        ],
      });

      const threads = yield* a.call("thread:laptop-full", "oni_thread_list", {
        environmentId: box.environmentId,
        projectId: boxProject,
      });
      expect(threads.isError).toBe(false);
      expect(threads.structuredContent).toMatchObject({
        projectId: boxProject,
        threads: [{ threadId: boxThread, runtimeMode: "auto" }],
      });

      // A full-access agent here is held to the link's `auto` there, which
      // the box's `auto` thread is within.
      const sent = yield* a.call("thread:laptop-full", "oni_thread_send", {
        environmentId: box.environmentId,
        threadId: boxThread,
        message: "Carry on there.",
        clientRequestId: "send-1",
      });
      expect(sent.isError).toBe(false);
      expect(sent.structuredContent).toMatchObject({ threadId: boxThread, delivery: "started" });
      // The box records which thread here sent it.
      expect((yield* Ref.get(seen)).sends[0]?.linkedSender).toEqual({
        environmentId: laptop.environmentId,
        threadId: "thread:laptop-full",
        title: "thread:laptop-full",
      });

      // A plan-mode agent here may not steer that thread there: the box
      // refuses it, because the call carries the agent's own modes.
      const planned = yield* a.call("thread:laptop-plan", "oni_thread_send", {
        environmentId: box.environmentId,
        threadId: boxThread,
        message: "Change course.",
      });
      expect(failureOf(planned)).toMatchObject({ code: "interaction_mode_escalation_denied" });
      expect((yield* Ref.get(seen)).sends).toHaveLength(1);

      // stop=true stops the thread there as its Stop button does: the whole
      // thread and the tasks it delegated, not just the running turn.
      const stopped = yield* a.call("thread:laptop-full", "oni_thread_interrupt", {
        environmentId: box.environmentId,
        threadId: boxThread,
        stop: true,
        clientRequestId: "stop-1",
      });
      expect(stopped.structuredContent).toMatchObject({
        threadId: boxThread,
        runId: boxRun,
        status: "interrupt_requested",
      });
      expect((yield* Ref.get(seen)).stops).toEqual([
        `thread.stop ${boxThread}`,
        `delegated-tasks.stop ${boxThread}`,
      ]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "a policy turning links off stops existing ones from reading threads or probing peers",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const seen = yield* Ref.make<Seen>(nothingSeen);
        const linkSession = yield* Ref.make("");
        const b = yield* serveBox(seen, linkSession);
        const linking = yield* Layer.build(layerLinkingEnvironment(laptop));
        yield* linkTo(Context.get(linking, PeerLinks.PeerLinks), b);
        yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);

        const readThread = Effect.gen(function* () {
          const forwarding = yield* PeerForwarding.PeerForwarding;
          return yield* forwarding.readThread(
            {
              environmentId: laptop.environmentId,
              requestNamespace: "client:test",
              thread: undefined,
              client: { sessionId: "test", label: "Test", access: "full-access" },
              capabilities: new Set(["orchestration"]),
              issuedAt: 1,
            },
            box.environmentId,
            { threadId: boxThread },
          );
        }).pipe(
          Effect.provide(
            PeerForwarding.layer.pipe(
              Layer.provide(
                layerOrchestrationCore("peer-forwarding-policy").pipe(
                  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
                ),
              ),
            ),
          ),
        );
        yield* readThread.pipe(Effect.provideContext(linking));

        const policy = {
          organization: "Example Corp",
          lockedSettings: [],
          limits: { linkedEnvironments: false },
        };
        const locked = yield* Layer.build(
          layerLinkingEnvironment(
            laptop,
            Layer.succeed(
              ServerSecretStore.ServerSecretStore,
              Context.get(linking, ServerSecretStore.ServerSecretStore),
            ),
            Layer.succeed(SqlClient.SqlClient, Context.get(linking, SqlClient.SqlClient)),
            ServerSettings.layerTest({}, policy),
          ),
        );
        yield* Ref.set(b.probes, 0);
        yield* Ref.set(b.bearers, []);
        const read = yield* readThread.pipe(Effect.provideContext(locked), Effect.result);
        const links = yield* Context.get(locked, PeerLinks.PeerLinks).list;
        const message = managedPolicyDeniedMessage(policy.organization, "linked environments");
        expect.soft(read).toMatchObject({ _tag: "Failure", failure: { message } });
        expect
          .soft(links)
          .toMatchObject([
            { environmentId: box.environmentId, status: "unreachable", lastError: message },
          ]);
        expect.soft(yield* Ref.get(b.probes)).toBe(0);
        expect(yield* Ref.get(b.bearers)).toHaveLength(0);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("keeps a forwarded wait short and its retries scoped to the caller", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, seen } = yield* setupLinked("auto");

      const overCap = yield* a.call("thread:laptop-full", "oni_thread_wait", {
        environmentId: box.environmentId,
        threadId: boxThread,
        timeoutMs: 600_000,
      });
      expect(overCap.structuredContent).toEqual({
        threadId: boxThread,
        runId: boxRun,
        status: "completed",
        timedOut: false,
        clampedTimeoutMs: 45_000,
      });

      const waited = yield* a.call("thread:laptop-full", "oni_thread_wait", {
        environmentId: box.environmentId,
        threadId: boxThread,
        timeoutMs: 45_000,
      });
      expect(waited.structuredContent).toEqual({
        threadId: boxThread,
        runId: boxRun,
        status: "completed",
        timedOut: false,
      });
      expect((yield* Ref.get(seen)).waits.map(({ timeoutMs }) => timeoutMs)).toEqual([
        45_000, 45_000,
      ]);

      const send = (caller: string, clientRequestId: string) =>
        a.call(caller, "oni_thread_send", {
          environmentId: box.environmentId,
          threadId: boxThread,
          message: "Once.",
          clientRequestId,
        });
      yield* send("thread:laptop-full", "same-key");
      yield* send("thread:laptop-full", "same-key");
      yield* send("thread:laptop-other", "same-key");
      const [first, retried, other] = (yield* Ref.get(seen)).sends.map((input) => input.commandId);
      // The box sees every caller here as the one link, so the key is scoped
      // to its caller before it leaves: a retry matches, another agent's same
      // key does not.
      expect(retried).toBe(first);
      expect(other).not.toBe(first);
      expect(first).not.toContain("same-key");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("launches in a linked environment with the caller's modes, retry-safe", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b, seen } = yield* setupLinked("full-access");
      const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
      const launch = (caller: string, args: Record<string, unknown> = {}) =>
        a.call(caller, "oni_thread_launch", {
          environmentId: box.environmentId,
          projectId: boxProject,
          title: "Run the suite there",
          modelSelection: codex,
          message: "Run the suite.",
          clientRequestId: "launch-1",
          ...args,
        });

      const first = yield* launch("thread:laptop-plan");
      expect(first.isError).toBe(false);
      expect(first.structuredContent).toMatchObject({
        projectId: boxProject,
        modelSelection: codex,
      });
      const retried = yield* launch("thread:laptop-plan");
      const [launched, relaunched] = (yield* Ref.get(seen)).launches;
      // The thread there runs with the caller's own modes here, below the
      // link's full access, and a retry asks for the same thread.
      expect(launched).toMatchObject({ runtimeMode: "full-access", interactionMode: "plan" });
      expect(relaunched?.threadId).toBe(launched?.threadId);
      expect(retried.structuredContent).toEqual(first.structuredContent);

      // An escalation past the caller's own modes is refused here.
      const escalated = yield* launch("thread:laptop-plan", { interactionMode: "default" });
      expect(failureOf(escalated)).toMatchObject({ code: "interaction_mode_escalation_denied" });
      // A pending upload lives here, so it cannot go along.
      yield* Ref.set(b.bearers, []);
      const withUpload = yield* launch("thread:laptop-full", {
        clientRequestId: "launch-2",
        attachments: [
          { type: "image", id: "upload-1", name: "a.png", mimeType: "image/png", sizeBytes: 1 },
        ],
      });
      expect(failureOf(withUpload)).toMatchObject({ code: "invalid_request" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);
      expect((yield* Ref.get(seen)).launches).toHaveLength(2);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("brings a repository to a linked environment, only through full access", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b, seen } = yield* setupLinked("full-access");
      const clone = { repository: "aislopware/onicode", destinationPath: "/home/box/onicode" };
      const register = { title: "onicode", workspaceRoot: "/home/box/onicode" };

      const cloned = yield* a.call("thread:laptop-full", "oni_project_clone", {
        environmentId: box.environmentId,
        ...clone,
      });
      expect(cloned.structuredContent).toMatchObject({ cwd: clone.destinationPath });
      const created = yield* a.call("thread:laptop-full", "oni_project_create", {
        environmentId: box.environmentId,
        ...register,
      });
      expect(created.structuredContent).toMatchObject(register);
      expect((yield* Ref.get(seen)).clones).toEqual([clone]);
      expect((yield* Ref.get(seen)).projects).toMatchObject([register]);

      // A plan-mode agent here may not, and nothing leaves.
      yield* Ref.set(b.bearers, []);
      const planned = yield* a.call("thread:laptop-plan", "oni_project_create", {
        environmentId: box.environmentId,
        ...register,
      });
      expect(failureOf(planned)).toMatchObject({ code: "capability_denied" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);

      // Nor may a full-access agent through a link with less: the box holds it.
      yield* linkTo(a.links, b, "auto");
      for (const [name, args] of [
        ["oni_project_clone", clone],
        ["oni_project_create", register],
      ] as const) {
        const refused = yield* a.call("thread:laptop-full", name, {
          environmentId: box.environmentId,
          ...args,
        });
        const failure = failureOf(refused);
        expect(failure, name).toMatchObject({ code: "capability_denied" });
        // The agent's thread is full access; what holds it is the link's access.
        expect(failure.message, name).toContain("linked environment");
        expect(failure.message, name).not.toContain("calling thread");
      }
      expect((yield* Ref.get(seen)).clones).toHaveLength(1);
      expect((yield* Ref.get(seen)).projects).toHaveLength(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("runs any tool that takes a linked environment there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, seen } = yield* setupLinked("auto");

      const there = yield* a.call("thread:laptop-full", "oni_thread_configure", {
        environmentId: box.environmentId,
        threadId: boxThread,
      });
      expect(there.structuredContent).toMatchObject({ threadId: boxThread, runtimeMode: "auto" });
      const archived = yield* a.call("thread:laptop-full", "oni_thread_organize", {
        environmentId: box.environmentId,
        threadId: boxThread,
        action: "archive",
      });
      expect(archived.isError).toBe(false);
      expect((yield* Ref.get(seen)).stops).toEqual([`thread.archive ${boxThread}`]);
      // A cursorless read from here gets the newest page there, as it does locally.
      const read = yield* a.call("thread:laptop-full", "oni_thread_read", {
        environmentId: box.environmentId,
        threadId: boxThread,
      });
      expect(read.isError).toBe(false);
      // An outside client's cursorless read gets the newest page there too.
      const clientRead = yield* a.callAsClient("oni_thread_read", {
        environmentId: box.environmentId,
        threadId: boxThread,
      });
      expect(clientRead.isError).toBe(false);
      // The CLI asks for the start and pages forward.
      const cliRead = yield* a.call(CLI, "oni_thread_read", {
        environmentId: box.environmentId,
        threadId: boxThread,
        afterPosition: -1,
      });
      expect(cliRead.isError).toBe(false);
      expect((yield* Ref.get(seen)).reads).toEqual([
        { beforePosition: Number.MAX_SAFE_INTEGER, limit: 10, view: "messages" },
        { beforePosition: Number.MAX_SAFE_INTEGER, limit: 10, view: "messages" },
        { afterPosition: -1, limit: 10, view: "messages" },
      ]);

      // This environment's own id keeps the call here.
      const own = yield* a.call("thread:laptop-full", "oni_thread_configure", {
        environmentId: laptop.environmentId,
      });
      expect(own.structuredContent).toMatchObject({
        threadId: "thread:laptop-full",
        runtimeMode: "full-access",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("refuses what a linked environment cannot take before anything leaves", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b } = yield* setupLinked("auto");
      yield* Ref.set(b.bearers, []);

      const unknown = yield* a.call("thread:laptop-full", "oni_thread_read", {
        environmentId: EnvironmentId.make("environment-elsewhere"),
        threadId: boxThread,
      });
      expect(failureOf(unknown)).toMatchObject({ code: "invalid_request" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);

      // The box sees only the link's credential, so one that may not control
      // threads here may not reach them there either.
      const previewOnly = new Set<McpInvocationContext.McpCapability>(["preview"]);
      for (const [name, args] of [
        ["oni_environment_links", {}],
        ["oni_project_list", { environmentId: box.environmentId }],
        ["oni_thread_list", { environmentId: box.environmentId, projectId: boxProject }],
        ["oni_thread_read", { environmentId: box.environmentId, threadId: boxThread }],
        ["oni_thread_wait", { environmentId: box.environmentId, threadId: boxThread }],
        [
          "oni_thread_send",
          { environmentId: box.environmentId, threadId: boxThread, message: "Carry on there." },
        ],
        [
          "oni_thread_organize",
          { environmentId: box.environmentId, threadId: boxThread, action: "archive" },
        ],
        [
          "oni_thread_launch",
          {
            environmentId: box.environmentId,
            projectId: boxProject,
            title: "Start there",
            modelSelection: { instanceId: "codex", model: "gpt-5" },
            message: "Start there.",
          },
        ],
      ] as const) {
        const refused = yield* a.call("thread:laptop-full", name, args, previewOnly);
        expect(failureOf(refused), name).toMatchObject({ code: "capability_denied" });
      }
      expect(yield* Ref.get(b.bearers)).toEqual([]);

      // Work a desk's link started here never uses this laptop's links: the
      // box would see the laptop, not the desk, so its fence could not hold.
      for (const [name, args] of [
        ["oni_thread_read", { environmentId: box.environmentId, threadId: boxThread }],
        [
          "oni_thread_send",
          { environmentId: box.environmentId, threadId: boxThread, message: "From the desk." },
        ],
        [
          "oni_thread_launch",
          { environmentId: box.environmentId, projectId: boxProject, title: "x" },
        ],
      ] as const) {
        const relayed = yield* a.call("thread:laptop-from-desk", name, args);
        expect(failureOf(relayed), name).toMatchObject({ code: "capability_denied" });
      }
      expect(yield* Ref.get(b.bearers)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

const refusedRead = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

it.effect.each([
  {
    tool: "oni_thread_launch",
    argument: "generateTitle",
    retry: PeerForwarding.launchOrRetryWithoutGeneratedTitle,
    without: { message: "Fix the build", title: "Fix build" },
  },
  {
    tool: "oni_thread_interrupt",
    argument: "cancelQueued",
    retry: PeerForwarding.interruptOrRetryWithoutCancelQueued,
    without: { threadId: "thread:box", stop: true },
  },
  {
    tool: "oni_thread_read",
    argument: "acknowledge",
    retry: PeerForwarding.readOrRetryWithoutAcknowledge,
    without: { threadId: "thread:box", limit: 20 },
  },
  {
    tool: "oni_thread_import",
    argument: "toolOverrides",
    retry: PeerForwarding.importOrRetryWithoutToolOverrides,
    without: { projectId: "project:box", title: "Flaky login test", messages: [] },
  },
])("$tool goes without $argument when the peer refuses it", ({ tool, argument, retry, without }) =>
  Effect.gen(function* () {
    const sent: Array<unknown> = [];
    const olderPeer = (args: unknown): Effect.Effect<string, OrchestratorMcpFailure> => {
      sent.push(args);
      return argument in (args as object)
        ? Effect.fail(
            new OrchestratorMcpFailure({
              code: "invalid_request",
              message: `Invalid parameters for tool '${tool}': Unknown argument "${argument}". Accepted arguments: message, title.`,
            }),
          )
        : Effect.succeed("sent");
    };
    const params = { ...without, [argument]: true };

    expect(yield* retry(olderPeer, params)).toBe("sent");
    expect(sent).toEqual([params, without]);
  }),
);

it.effect("strips caller-local notifyOnCompletion before forwarding oni_thread_launch", () =>
  Effect.gen(function* () {
    const sent: Array<unknown> = [];
    const olderPeer = (args: unknown): Effect.Effect<string, OrchestratorMcpFailure> => {
      sent.push(args);
      if ("notifyOnCompletion" in (args as object)) {
        return Effect.fail(
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "Invalid parameters for tool 'oni_thread_launch': Unknown argument \"notifyOnCompletion\". Accepted arguments: message, title.",
          }),
        );
      }
      if ("generateTitle" in (args as object)) {
        return Effect.fail(
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "Invalid parameters for tool 'oni_thread_launch': Unknown argument \"generateTitle\". Accepted arguments: message, title.",
          }),
        );
      }
      return Effect.succeed("sent");
    };

    const plainInput = {
      message: "Run tests",
      title: "Run tests",
      notifyOnCompletion: true,
    };
    expect(yield* PeerForwarding.launchOrRetryWithoutGeneratedTitle(olderPeer, plainInput)).toBe(
      "sent",
    );
    // Caller's input object stays untouched so afterForwarding still sees notifyOnCompletion.
    expect(plainInput.notifyOnCompletion).toBe(true);
    expect(sent).toEqual([{ message: "Run tests", title: "Run tests" }]);

    sent.length = 0;
    const withTitleInput = {
      message: "Fix build",
      title: "Fix build",
      generateTitle: true,
      notifyOnCompletion: true,
    };
    expect(
      yield* PeerForwarding.launchOrRetryWithoutGeneratedTitle(olderPeer, withTitleInput),
    ).toBe("sent");
    expect(withTitleInput.notifyOnCompletion).toBe(true);
    expect(sent).toEqual([
      { message: "Fix build", title: "Fix build", generateTitle: true },
      { message: "Fix build", title: "Fix build" },
    ]);
  }),
);

it.effect("fails a read that must not acknowledge on a peer without acknowledge", () =>
  Effect.gen(function* () {
    const sent: Array<unknown> = [];
    const olderPeer = (args: unknown): Effect.Effect<string, OrchestratorMcpFailure> => {
      sent.push(args);
      return Effect.fail(
        refusedRead(
          `Invalid parameters for tool 'oni_thread_read': Unknown arguments "beforePosition", "acknowledge". Accepted arguments: threadId, limit.`,
        ),
      );
    };
    const params = { threadId: "thread:box", limit: 20, acknowledge: false };

    const failure = yield* PeerForwarding.readOrRetryWithoutAcknowledge(olderPeer, params).pipe(
      Effect.flip,
    );

    expect(failure.code).toBe("peer_too_old");
    expect(sent).toEqual([params]);
  }),
);

it("asks a peer for the newest page only on a cursorless timeline read", () => {
  const read = { threadId: "thread:box-auto", limit: 35 };
  expect(
    [
      {},
      { afterPosition: -1 },
      { beforePosition: 3 },
      { itemId: "item-1", textOffset: 20_000 },
    ].map((cursor) => PeerForwarding.newestPage("oni_thread_read", { ...read, ...cursor })),
  ).toEqual([
    { ...read, beforePosition: Number.MAX_SAFE_INTEGER },
    undefined,
    undefined,
    undefined,
  ]);
});

const remotePluginSurfaces = {
  skills: [],
  commands: [],
  agents: [],
  hooks: { format: "claude" as const, events: ["Stop"] },
  mcpServers: [],
  rules: [],
  lspServers: [],
  outputStyles: [],
  monitors: [],
  bin: [],
};

const makeBoxPluginMock = () =>
  Effect.gen(function* () {
    const installed = yield* Ref.make<PluginSummary | null>(null);
    const staged = yield* Ref.make<ReadonlyMap<string, "install" | "update">>(new Map());
    const discarded = yield* Ref.make<ReadonlyArray<string>>([]);
    const summaryOf = (version: string, enabled = true): PluginSummary => ({
      id: PluginId.make("kit"),
      name: "kit",
      version,
      format: "claude",
      source: { type: "git", url: "https://example.com/kit.git" },
      enabled,
      surfaces: remotePluginSurfaces,
      mcpServerNames: [],
      executables: ["hook Stop: notify.sh"],
      userConfigFields: [],
      userConfig: {},
      missingConfig: [],
      warnings: [],
      installedAt: "2026-12-08T00:00:00.000Z",
      updatedAt: "2026-12-08T00:00:00.000Z",
    });
    let seq = 0;
    const layer = Layer.succeed(
      PluginService.PluginService,
      PluginService.PluginService.of({
        list: Ref.get(installed).pipe(
          Effect.map((current) => ({ plugins: current === null ? [] : [current], native: [] })),
        ),
        get: (id) =>
          Ref.get(installed).pipe(
            Effect.filterOrFail(
              (current): current is PluginSummary => current !== null && current.id === id,
              () => new PluginError({ reason: "not_found", detail: `Plugin '${id}' not found.` }),
            ),
          ),
        changes: Stream.empty,
        revision: Effect.succeed(0),
        inspect: (source) =>
          Effect.gen(function* () {
            const stagingId = PluginStagingId.make(`staging:box:${++seq}`);
            yield* Ref.update(staged, (m) => new Map(m).set(stagingId, "install"));
            return {
              stagingId,
              id: PluginId.make("kit"),
              name: "kit",
              version: "1.0.0",
              format: "claude",
              source,
              surfaces: remotePluginSurfaces,
              executables: ["hook Stop: notify.sh"],
              files: [{ path: "hooks/hooks.json", size: 10, executable: false }],
              fileCount: 1,
              totalBytes: 10,
              warnings: [],
              userConfigFields: [],
            } satisfies PluginInspection;
          }),
        install: ({ stagingId }) =>
          Effect.gen(function* () {
            const current = yield* Ref.get(staged);
            if (!current.has(stagingId)) return yield* Effect.die(`missing staging ${stagingId}`);
            yield* Ref.update(staged, (m) => {
              const next = new Map(m);
              next.delete(stagingId);
              return next;
            });
            const summary = summaryOf("1.0.0");
            yield* Ref.set(installed, summary);
            return summary;
          }),
        checkUpdate: (id) =>
          Effect.gen(function* () {
            const current = yield* Ref.get(installed);
            if (current === null || current.id !== id) return yield* Effect.die("not installed");
            const stagingId = PluginStagingId.make(`staging:box:${++seq}`);
            yield* Ref.update(staged, (m) => new Map(m).set(stagingId, "update"));
            return {
              stagingId,
              id,
              name: current.name,
              version: "2.0.0",
              format: "claude",
              source: current.source,
              surfaces: remotePluginSurfaces,
              executables: ["hook Stop: notify.sh", "hook Stop: audit.sh"],
              files: [{ path: "hooks/hooks.json", size: 20, executable: false }],
              fileCount: 1,
              totalBytes: 20,
              warnings: [],
              userConfigFields: [],
              update: {
                ...(current.version !== undefined ? { fromVersion: current.version } : {}),
                added: ["hooks/audit.sh"],
                removed: [],
                modified: ["hooks/hooks.json"],
                executablesAdded: ["hook Stop: audit.sh"],
                surfacesChanged: [],
                changed: true,
              },
            } satisfies PluginInspection;
          }),
        applyUpdate: ({ stagingId }) =>
          Effect.gen(function* () {
            const current = yield* Ref.get(staged);
            if (!current.has(stagingId)) return yield* Effect.die(`missing staging ${stagingId}`);
            yield* Ref.update(staged, (m) => {
              const next = new Map(m);
              next.delete(stagingId);
              return next;
            });
            const existing = yield* Ref.get(installed);
            const summary = summaryOf("2.0.0", existing?.enabled ?? true);
            yield* Ref.set(installed, summary);
            return summary;
          }),
        setEnabled: ({ enabled }) =>
          Effect.gen(function* () {
            const existing = (yield* Ref.get(installed))!;
            const summary = { ...existing, enabled };
            yield* Ref.set(installed, summary);
            return summary;
          }),
        setConfig: () => Effect.die("unused setConfig"),
        uninstall: () => Ref.set(installed, null),
        discardStaging: (stagingId, outcome) =>
          Effect.gen(function* () {
            yield* Ref.update(staged, (m) => {
              const next = new Map(m);
              next.delete(stagingId);
              return next;
            });
            yield* Ref.update(discarded, (all) => [
              ...all,
              `${stagingId}:${outcome ?? "declined"}`,
            ]);
          }),
        rescanNative: Effect.succeed({ plugins: [], native: [] }),
        importNative: () => Effect.die("unused importNative"),
        setShareWithMachines: () => Effect.die("unused setShareWithMachines"),
        clearRemovedSecretProviderReferences: () => Effect.succeed(0),
        exportSyncablePlugin: () => Effect.die("unused exportSyncablePlugin"),
        applyApprovedSyncedPlugin: () => Effect.die("unused applyApprovedSyncedPlugin"),
        removeSyncedPlugin: () => Effect.die("unused removeSyncedPlugin"),
        sessionTools: Effect.succeed({
          servers: {},
          plugins: [],
          nativePluginsOff: { claude: [], codex: [] },
          mcpServers: [],
          skillRoots: [],
          claudePluginDirs: [],
          antigravityPluginDirs: [],
          codexPluginDirs: [],
          viewRoots: [],
          hooks: [],
          rules: [],
        }),
        rules: Effect.succeed([]),
      }),
    );
    return { installed, staged, discarded, layer };
  });

const layerUnusedMcpSignIn = Layer.succeed(
  McpSignIn.McpSignIn,
  McpSignIn.McpSignIn.of({
    start: () => Effect.die("unused McpSignIn.start"),
    complete: () => Effect.die("unused McpSignIn.complete"),
    gatewayServers: Effect.succeed({ enabled: false, servers: [] }),
    serverIcons: Effect.succeed({ icons: {} }),
    gatewaySignInStart: () => Effect.die("unused McpSignIn.gatewaySignInStart"),
    gatewaySignInComplete: () => Effect.die("unused McpSignIn.gatewaySignInComplete"),
    gatewaySignOut: () => Effect.die("unused McpSignIn.gatewaySignOut"),
    saveServer: () => Effect.die("unused McpSignIn.saveServer"),
  }),
);

const layerUnusedPluginService = Layer.succeed(
  PluginService.PluginService,
  PluginService.PluginService.of({
    list: Effect.succeed({ plugins: [], native: [] }),
    get: () => Effect.die("unused PluginService.get"),
    changes: Stream.empty,
    revision: Effect.succeed(0),
    inspect: () => Effect.die("unused PluginService.inspect"),
    install: () => Effect.die("unused PluginService.install"),
    checkUpdate: () => Effect.die("unused PluginService.checkUpdate"),
    applyUpdate: () => Effect.die("unused PluginService.applyUpdate"),
    setEnabled: () => Effect.die("unused PluginService.setEnabled"),
    setConfig: () => Effect.die("unused PluginService.setConfig"),
    uninstall: () => Effect.die("unused PluginService.uninstall"),
    discardStaging: () => Effect.void,
    rescanNative: Effect.succeed({ plugins: [], native: [] }),
    importNative: () => Effect.die("unused PluginService.importNative"),
    setShareWithMachines: () => Effect.die("unused PluginService.setShareWithMachines"),
    clearRemovedSecretProviderReferences: () => Effect.succeed(0),
    exportSyncablePlugin: () => Effect.die("unused PluginService.exportSyncablePlugin"),
    applyApprovedSyncedPlugin: () => Effect.die("unused PluginService.applyApprovedSyncedPlugin"),
    removeSyncedPlugin: () => Effect.die("unused PluginService.removeSyncedPlugin"),
    sessionTools: Effect.succeed({
      servers: {},
      plugins: [],
      nativePluginsOff: { claude: [], codex: [] },
      mcpServers: [],
      skillRoots: [],
      claudePluginDirs: [],
      antigravityPluginDirs: [],
      codexPluginDirs: [],
      viewRoots: [],
      hooks: [],
      rules: [],
    }),
    rules: Effect.succeed([]),
  }),
);

const layerCalmHostResources = Layer.succeed(
  HostResources.HostResources,
  HostResources.HostResources.of({
    read: Effect.succeed({
      sampledAt: 0,
      cpuCount: 4,
      cpuUtilization: null,
      totalMemoryBytes: 16e9,
      availableMemoryBytes: 8e9,
      diskFreeBytes: 100e9,
    }),
    pressure: Stream.empty,
    readPressure: Effect.succeed(CALM_HOST_PRESSURE),
  }),
);

const serveEnvPeer = (
  peerDescriptor: ReturnType<typeof descriptorOf>,
  pluginsLayer: Layer.Layer<PluginService.PluginService>,
) =>
  Effect.gen(function* () {
    const linking = yield* layerLinkingEnvironment(peerDescriptor).pipe(Layer.build);
    const layerConfig = ServerConfig.layerTest(process.cwd(), {
      prefix: "oni-peer-forwarding-env-box-",
    }).pipe(Layer.provide(NodeServices.layer));
    const layerSecrets = ServerSecretStore.layer.pipe(
      Layer.provideMerge(layerConfig),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const layerCore = layerOrchestrationCore("peer-forwarding-env-box").pipe(
      Layer.provideMerge(layerSecrets),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const layerSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(Layer.succeedContext(linking)),
      Layer.provide(layerCore),
      Layer.provide(layerConfig),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const layerInstructions = InstructionsService.layer.pipe(
      Layer.provideMerge(Layer.merge(AgentInstructions.layer, ProjectStore.layer)),
      Layer.provideMerge(SqlitePersistence.layerMemory),
    );
    const layerCards = Layer.fresh(HubApprovalRegistry.layer).pipe(
      Layer.provide(layerSupport),
      Layer.provide(layerCore),
    );
    const tools = McpHttpServer.layerEnvironmentToolkit.pipe(
      Layer.provide(
        Layer.mergeAll(
          pluginsLayer,
          layerInstructions,
          Layer.fresh(InstructionsProposals.layer).pipe(
            Layer.provide(layerInstructions),
            Layer.provide(layerCards),
          ),
          layerUnusedMcpSignIn,
          RepositoryMcpServers.layer.pipe(
            Layer.provide(ServerSettings.layerTest()),
            Layer.provide(NodeServices.layer),
          ),
          layerCalmHostResources,
          layerCards,
        ),
      ),
      Layer.provide(layerSupport),
      Layer.provide(layerCore),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    return yield* servePeer(peerDescriptor, tools);
  });

const makeLaptopEnvHost = (
  peer: Effect.Success<ReturnType<typeof servePeer>>,
  access: "full-access" | "auto",
  initialDecisions: ReadonlyArray<"accept" | "decline"> = [],
) =>
  Effect.gen(function* () {
    const cards = yield* Ref.make<ReadonlyArray<HubApprovalRegistry.HubConfirmation>>([]);
    const withdrawn = yield* Ref.make<ReadonlyArray<string>>([]);
    const decisions = yield* Ref.make<ReadonlyArray<"accept" | "decline">>(initialDecisions);
    const runtimeMode = yield* Ref.make<"full-access" | "auto">("full-access");
    const onConfirm = yield* Ref.make<() => Effect.Effect<void>>(() => Effect.void);

    const laptopLinking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
    yield* linkTo(Context.get(laptopLinking, PeerLinks.PeerLinks), peer, access);

    const cardsLayer = Layer.succeed(
      HubApprovalRegistry.HubApprovalRegistry,
      HubApprovalRegistry.HubApprovalRegistry.of({
        ask: () => Effect.die("unused ask"),
        askScript: () => Effect.die("unused askScript"),
        respond: () => Effect.succeed(false),
        cancelExec: () => Effect.void,
        confirm: (card) =>
          Effect.gen(function* () {
            yield* Ref.update(cards, (all) => [...all, card]);
            yield* (yield* Ref.get(onConfirm))();
            const [next, ...rest] = yield* Ref.get(decisions);
            yield* Ref.set(decisions, rest);
            return next ?? ("decline" as const);
          }),
        withdrawApproval: (card) => Ref.update(withdrawn, (all) => [...all, card.key]),
      }),
    );
    const laptopInstructions = Layer.fresh(InstructionsProposals.layer).pipe(
      Layer.provideMerge(cardsLayer),
      Layer.provideMerge(
        Layer.fresh(InstructionsService.layer).pipe(
          Layer.provideMerge(Layer.merge(AgentInstructions.layer, ProjectStore.layer)),
          Layer.provideMerge(SqlitePersistence.layerMemory),
        ),
      ),
    );
    const laptopThreadId = ThreadId.make("thread:laptop-full");
    const laptopRun = {
      id: RunId.make("run:laptop-full"),
      ordinal: 1,
      status: "running" as const,
      rootNodeId: "node:laptop-1",
    };
    const layerLaptopConfig = ServerConfig.layerTest(process.cwd(), {
      prefix: "oni-peer-forwarding-env-laptop-",
    }).pipe(Layer.provide(NodeServices.layer));
    const layerLaptopSecrets = ServerSecretStore.layer.pipe(
      Layer.provideMerge(layerLaptopConfig),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const layerLaptopEnvCore = layerOrchestrationCore("peer-forwarding-env-laptop").pipe(
      Layer.provideMerge(layerLaptopSecrets),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const layerLaptopSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(Layer.succeedContext(laptopLinking)),
      Layer.provide(layerLaptopEnvCore),
      Layer.provide(layerLaptopConfig),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const layerDynamicThreadManagement = Layer.effect(
      ThreadManagement.ThreadManagementService,
      Effect.map(ThreadManagement.ThreadManagementService, (real) =>
        ThreadManagement.ThreadManagementService.of({
          ...real,
          getThreadShell: (id) =>
            Ref.get(runtimeMode).pipe(
              Effect.map((mode) =>
                liveThreadShell(id, { runtimeMode: mode, activeRunId: laptopRun.id }),
              ),
            ),
          getLiveThreadRecords: () => Effect.succeed({ runs: [laptopRun] } as never),
        }),
      ),
    ).pipe(Layer.provide(layerLaptopEnvCore));
    const laptopMcp = yield* Layer.build(
      McpHttpServer.layerEnvironmentToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(PeerForwarding.layer),
        Layer.provide(Layer.succeedContext(laptopLinking)),
        Layer.provide(laptopInstructions),
        Layer.provide(cardsLayer),
        Layer.provide(layerUnusedPluginService),
        Layer.provide(layerUnusedMcpSignIn),
        Layer.provide(
          RepositoryMcpServers.layer.pipe(
            Layer.provide(ServerSettings.layerTest()),
            Layer.provide(NodeServices.layer),
          ),
        ),
        Layer.provide(layerCalmHostResources),
        Layer.provide(layerDynamicThreadManagement),
        Layer.provide(layerLaptopSupport),
        Layer.provide(layerLaptopEnvCore),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(NodeServices.layer),
      ),
    );
    const call = (name: string, args: Record<string, unknown>) =>
      Context.get(laptopMcp, McpServer.McpServer)
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            environmentId: laptop.environmentId,
            requestNamespace: `provider:${laptopThreadId}`,
            thread: {
              threadId: laptopThreadId,
              providerSessionId: `provider:${laptopThreadId}`,
              providerInstanceId: ProviderInstanceId.make("codex"),
            },
            client: undefined,
            capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
            issuedAt: 1,
            linkedEnvironments: true,
          }),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
        );
    const callError = (name: string, args: Record<string, unknown>) =>
      call(name, args).pipe(
        Effect.map((res) =>
          JSON.parse(res.content.map((c) => (c.type === "text" ? c.text : "")).join("")),
        ),
      );
    return { call, callError, cards, withdrawn, runtimeMode, onConfirm };
  });

it.effect(
  "proposes instructions and installs, updates, and uninstalls plugins across a full-access peer link",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const boxPlugins = yield* makeBoxPluginMock();
        const boxServer = yield* serveEnvPeer(box, boxPlugins.layer);
        const host = yield* makeLaptopEnvHost(boxServer, "full-access", [
          "decline",
          "accept",
          "decline",
          "accept",
          "accept",
          "decline",
          "accept",
          "accept",
        ]);

        // 1. Instructions propose: decline leaves Box unchanged; accept saves on Box.
        const instrDeclined = yield* host.call("oni_instructions_propose", {
          environmentId: box.environmentId,
          scope: "environment",
          text: "Use bun on Box.",
          reason: "Sync laptop rules.",
        });
        expect(instrDeclined.structuredContent).toEqual({
          status: "declined",
          bytes: 0,
          oversized: false,
        });
        const instrApproved = yield* host.call("oni_instructions_propose", {
          environmentId: box.environmentId,
          scope: "environment",
          text: "Use bun on Box.",
          reason: "Sync laptop rules.",
        });
        expect(instrApproved.structuredContent).toEqual({
          status: "approved",
          bytes: 15,
          oversized: false,
        });
        const instrRead = yield* host.call("oni_instructions_read", {
          environmentId: box.environmentId,
        });
        expect(instrRead.structuredContent).toMatchObject({
          environment: { text: "Use bun on Box." },
        });

        // 2. Plugin install: decline discards staging; accept installs on Box.
        const pluginDeclined = yield* host.call("oni_plugin_install", {
          environmentId: box.environmentId,
          source: { url: "https://example.com/kit.git" },
        });
        expect(pluginDeclined.structuredContent).toEqual({ status: "declined" });
        expect(yield* Ref.get(boxPlugins.installed)).toBeNull();
        expect(yield* Ref.get(boxPlugins.discarded)).toEqual(["staging:box:1:declined"]);

        const pluginInstalled = yield* host.call("oni_plugin_install", {
          environmentId: box.environmentId,
          source: { url: "https://example.com/kit.git" },
        });
        expect(pluginInstalled.structuredContent).toMatchObject({
          status: "installed",
          plugin: { id: "kit", version: "1.0.0" },
        });

        // 3. Plugin update (update: true + enabled: false): applies upgrade then settings on Box.
        const pluginUpdated = yield* host.call("oni_plugin_update", {
          environmentId: box.environmentId,
          id: "kit",
          update: true,
          enabled: false,
        });
        expect(pluginUpdated.structuredContent).toMatchObject({
          status: "updated",
          plugin: { id: "kit", version: "2.0.0", enabled: false },
        });

        // 4. Plugin uninstall: decline keeps it; accept removes it on Box.
        const uninstallDeclined = yield* host.call("oni_plugin_uninstall", {
          environmentId: box.environmentId,
          id: "kit",
        });
        expect(uninstallDeclined.structuredContent).toEqual({ status: "declined" });
        expect(yield* Ref.get(boxPlugins.installed)).not.toBeNull();

        const uninstallAccepted = yield* host.call("oni_plugin_uninstall", {
          environmentId: box.environmentId,
          id: "kit",
        });
        expect(uninstallAccepted.structuredContent).toEqual({ status: "uninstalled" });
        expect(yield* Ref.get(boxPlugins.installed)).toBeNull();

        // 5. Downgrading thread mode during approval wait refuses commit, withdraws card, and still cleans up staging on Box.
        yield* Ref.set(host.onConfirm, () => Ref.set(host.runtimeMode, "auto"));
        expect(
          yield* host.callError("oni_plugin_install", {
            environmentId: box.environmentId,
            source: { url: "https://example.com/kit.git" },
          }),
        ).toMatchObject({ code: "capability_denied" });
        expect(yield* Ref.get(boxPlugins.installed)).toBeNull();
        expect(yield* Ref.get(boxPlugins.staged)).toEqual(new Map());
        expect(yield* Ref.get(boxPlugins.discarded)).toEqual([
          "staging:box:1:declined",
          "staging:box:4:abandoned",
        ]);
        expect(yield* Ref.get(host.withdrawn)).toEqual([
          `plugin:${box.environmentId}:staging:box:4`,
        ]);

        // Every approval card used Laptop's trusted link label ("Box") and environment-scoped keys.
        const shown = yield* Ref.get(host.cards);
        expect(shown).toHaveLength(8);
        expect(shown[0]?.instructionsProposal?.environmentLabel).toBe("Box");
        expect(shown[0]?.prompt).toContain("on Box");
        expect(shown[2]?.key).toBe(`plugin:${box.environmentId}:staging:box:1`);
        expect(shown[2]?.prompt).toContain("on Box");
        expect(shown[2]?.prompt).toContain("It runs these on Box:");
        expect(shown[4]?.prompt).toContain("on Box");
        expect(shown[5]?.key).toContain(`plugin:${box.environmentId}:uninstall:kit:`);
        expect(shown[5]?.prompt).toContain("on Box");
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "refuses remote instructions/plugins before showing a card when the link is below full-access",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const boxPlugins = yield* makeBoxPluginMock();
        const autoBox = yield* serveEnvPeer(box, boxPlugins.layer);
        const host = yield* makeLaptopEnvHost(autoBox, "auto");

        expect(
          yield* host.callError("oni_instructions_propose", {
            environmentId: box.environmentId,
            scope: "environment",
            text: "Nope",
          }),
        ).toMatchObject({ code: "capability_denied" });
        expect(
          yield* host.callError("oni_plugin_install", {
            environmentId: box.environmentId,
            source: { url: "https://example.com/kit.git" },
          }),
        ).toMatchObject({ code: "capability_denied" });
        expect(
          yield* host.callError("oni_plugin_update", {
            environmentId: box.environmentId,
            id: "kit",
            update: true,
          }),
        ).toMatchObject({ code: "capability_denied" });
        expect(
          yield* host.callError("oni_plugin_uninstall", {
            environmentId: box.environmentId,
            id: "kit",
          }),
        ).toMatchObject({ code: "capability_denied" });
        expect(yield* Ref.get(host.cards)).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "fails with peer_too_old before showing a card on older peers while settings-only plugin updates still work",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const oldBoxPlugins = yield* makeBoxPluginMock();
        // Pre-install one plugin so settings-only oni_plugin_update can toggle it on an older peer.
        yield* Ref.set(oldBoxPlugins.installed, {
          id: PluginId.make("kit"),
          name: "kit",
          version: "1.0.0",
          format: "claude",
          source: { type: "git", url: "https://example.com/kit.git" },
          enabled: true,
          surfaces: remotePluginSurfaces,
          mcpServerNames: [],
          executables: [],
          userConfigFields: [],
          userConfig: {},
          missingConfig: [],
          warnings: [],
          installedAt: "2026-12-08T00:00:00.000Z",
          updatedAt: "2026-12-08T00:00:00.000Z",
        });
        const oldBoxDescriptor = descriptorOf("environment-old-box", "Old Box", {
          linkInstructionsWrite: false,
          linkPluginManage: false,
        });
        const oldBox = yield* serveEnvPeer(oldBoxDescriptor, oldBoxPlugins.layer);
        const host = yield* makeLaptopEnvHost(oldBox, "full-access");

        expect(
          yield* host.callError("oni_instructions_propose", {
            environmentId: oldBoxDescriptor.environmentId,
            scope: "environment",
            text: "Nope",
          }),
        ).toMatchObject({ code: "peer_too_old" });
        expect(
          yield* host.callError("oni_plugin_install", {
            environmentId: oldBoxDescriptor.environmentId,
            source: { url: "https://example.com/kit.git" },
          }),
        ).toMatchObject({ code: "peer_too_old" });
        expect(
          yield* host.callError("oni_plugin_update", {
            environmentId: oldBoxDescriptor.environmentId,
            id: "kit",
            update: true,
          }),
        ).toMatchObject({ code: "peer_too_old" });
        expect(
          yield* host.callError("oni_plugin_uninstall", {
            environmentId: oldBoxDescriptor.environmentId,
            id: "kit",
          }),
        ).toMatchObject({ code: "peer_too_old" });
        // Settings-only update still forwards to oni_plugin_update and succeeds on older peers.
        const toggled = yield* host.call("oni_plugin_update", {
          environmentId: oldBoxDescriptor.environmentId,
          id: "kit",
          enabled: false,
        });
        expect(toggled.structuredContent).toMatchObject({
          status: "updated",
          plugin: { id: "kit", enabled: false },
        });
        expect(yield* Ref.get(host.cards)).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
