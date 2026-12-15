import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ServerProvider,
} from "@onicode/contracts";
import type { ProviderInstance } from "@onicode/provider-core/server/driver";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@onicode/provider-core/server/maintenanceResolver";
import * as ProviderLatestVersions from "@onicode/provider-core/server/ProviderLatestVersions";
import * as SecretResolver from "@onicode/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderInstanceRegistryMutator from "../provider/ProviderInstanceRegistryMutator.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as BrokerClient from "../secrets/BrokerClient.ts";
import * as DeferredSecretRequests from "../secrets/DeferredSecretRequests.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as LayoutCommandApprovals from "../workspace/LayoutCommandApprovals.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

const unused = (name: string) => () => Effect.die(`unexpected ${name} call`);

const layerUnusedMutator = Layer.succeed(
  ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
  {
    reconcile: unused("reconcile"),
    reloadSecrets: unused("reloadSecrets"),
    rebuildOnHostPathChange: () => Effect.void,
    applySecret: unused("applySecret"),
  },
);

const layerUnusedThreadLaunch = Layer.succeed(ThreadLaunchService.ThreadLaunchService, {
  launch: unused("launch"),
  checkWorktreeBase: unused("checkWorktreeBase"),
  isNonGitProject: unused("isNonGitProject"),
  resolveClientWorkspaceStrategy: unused("resolveClientWorkspaceStrategy"),
  retryPreparation: unused("retryPreparation"),
  prepareRun: unused("prepareRun"),
});

const layerUnusedRemoteDelegation = Layer.succeed(RemoteDelegation.RemoteDelegation, {
  delegate: unused("delegate"),
  followUp: unused("followUp"),
  waited: unused("waited"),
  cancel: unused("cancel"),
  runStatus: unused("runStatus"),
  start: () => Effect.void,
});

const layerWorkspacePathsNoop = Layer.succeed(WorkspacePaths.WorkspacePaths, {
  normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
  resolveRelativePathWithinRoot: ({ workspaceRoot, relativePath }) =>
    Effect.succeed({ absolutePath: `${workspaceRoot}/${relativePath}`, relativePath }),
});

const layerProjectEnrichmentNoop = Layer.succeed(
  ProjectEnrichmentService.ProjectEnrichmentService,
  {
    peek: () =>
      Effect.succeed({
        repositoryIdentity: null,
        faviconPath: null,
        repositoryIdentityResolved: false,
      }),
    request: () => Effect.void,
    readRepositoryIdentity: () => Effect.succeed(null),
    getAvailable: () =>
      Effect.succeed({
        repositoryIdentity: null,
        faviconPath: null,
        repositoryIdentityResolved: false,
      }),
    invalidate: () => Effect.void,
    refreshRepositoryIdentity: () => Effect.void,
    subscribeChanges: Effect.never,
  },
);

const layerTestHttpClient = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ version: "0.0.0" }))),
  ),
).pipe(Layer.provideMerge(ModelManifest.layerTest));

describe("OrchestratorMcpService.capabilities refresh", () => {
  it.effect.each([true, false] as const)(
    "preserves non-workspace-model provider snapshots while freshly scanning workspace-model providers (withInstanceRegistry=%s)",
    (exposeInstanceRegistry) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "oni-capabilities-refresh-",
        });
        const scanned = yield* Ref.make<ReadonlyArray<string>>([]);
        const machineRefreshes = yield* Ref.make<ReadonlyArray<string>>([]);
        const openCodeModels = yield* Ref.make<ReadonlyArray<ServerProvider["models"][number]>>([
          { slug: "opencode/v1", name: "V1", isCustom: false, capabilities: null },
        ]);
        const openCodeSecondModels = yield* Ref.make<
          ReadonlyArray<ServerProvider["models"][number]>
        >([{ slug: "opencode-2/v1", name: "V1", isCustom: false, capabilities: null }]);

        const makeInstance = (input: {
          readonly id: string;
          readonly kind: "claudeAgent" | "codex" | "opencode";
          readonly listsWorkspaceModels?: boolean;
          readonly workspaceModelsRef?: Ref.Ref<ReadonlyArray<ServerProvider["models"][number]>>;
        }): ProviderInstance => {
          const driver = ProviderDriverKind.make(input.kind);
          const instanceId = ProviderInstanceId.make(input.id);
          const provider = {
            instanceId,
            driver,
            status: "ready",
            enabled: true,
            installed: true,
            auth: { status: "authenticated" },
            checkedAt: "2026-06-10T00:00:00.000Z",
            version: "1.0.0",
            models: [
              { slug: `${input.id}/base`, name: "Base", isCustom: false, capabilities: null },
            ],
            slashCommands: [],
            skills: [],
          } as const satisfies ServerProvider;
          return {
            instanceId,
            driverKind: driver,
            continuationIdentity: { driverKind: driver, continuationKey: `${input.id}:instance` },
            displayName: undefined,
            enabled: true,
            snapshot: {
              resolveMaintenance: () =>
                Effect.succeed(
                  makeManualOnlyProviderMaintenanceCapabilities({
                    provider: driver,
                    packageName: null,
                  }),
                ),
              getSnapshot: Effect.succeed(provider),
              refresh: Ref.update(machineRefreshes, (ids) => [...ids, input.id]).pipe(
                Effect.as(provider),
              ),
              streamChanges: Stream.empty,
              applyUsageLimits: () => Effect.void,
            },
            ...(input.listsWorkspaceModels ? { listsWorkspaceModels: true } : {}),
            snapshotForCwd: () =>
              Effect.gen(function* () {
                yield* Ref.update(scanned, (ids) => [...ids, input.id]);
                const workspaceModels =
                  input.workspaceModelsRef === undefined
                    ? undefined
                    : yield* Ref.get(input.workspaceModelsRef);
                return {
                  ...provider,
                  skills: [
                    {
                      name: `${input.id}-skill`,
                      path: `${workspaceRoot}/${input.id}/SKILL.md`,
                      enabled: true,
                    },
                  ],
                  ...(workspaceModels === undefined ? {} : { workspaceModels }),
                };
              }),
            orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
            textGeneration: {} as ProviderInstance["textGeneration"],
          };
        };

        // Order a non-workspace-model provider first so refresh cannot rely on `first` dropping siblings.
        const instances = [
          makeInstance({ id: "claudeAgent", kind: "claudeAgent" }),
          makeInstance({ id: "codex", kind: "codex" }),
          makeInstance({
            id: "opencode",
            kind: "opencode",
            listsWorkspaceModels: true,
            workspaceModelsRef: openCodeModels,
          }),
          makeInstance({
            id: "opencode-2",
            kind: "opencode",
            listsWorkspaceModels: true,
            workspaceModelsRef: openCodeSecondModels,
          }),
        ];

        const layerInstanceRegistry = Layer.succeed(
          ProviderInstanceRegistry.ProviderInstanceRegistry,
          {
            getInstance: (requestedId) =>
              Effect.succeed(instances.find((instance) => instance.instanceId === requestedId)),
            listInstances: Effect.succeed(instances),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
          },
        );
        const layerPlatform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
        const layerDatabase = SqlitePersistence.layerMemory;
        const layerServerConfig = ServerConfig.layerTest(workspaceRoot, {
          prefix: "oni-capabilities-refresh-cfg-",
        }).pipe(Layer.provide(layerPlatform));
        const layerSettings = ServerSettings.layerTest();
        const layerInfra = Layer.mergeAll(
          layerDatabase,
          layerServerConfig,
          layerSettings,
          ManagedPolicy.layerTest(),
          ProcessRunner.layer,
          Layer.succeed(Scheduler.Scheduler, {
            register: () => Effect.void,
            kick: () => Effect.void,
          }),
          ProviderLatestVersions.layer,
          layerTestHttpClient,
        ).pipe(Layer.provideMerge(layerPlatform));
        const layerSecretBase = SecretResolver.layer({
          drivers: [],
          secretProviders: Effect.succeed({}),
        }).pipe(Layer.provideMerge(ServerSecretStore.layer), Layer.provide(layerInfra));
        const layerVcsProcess = VcsProcess.layer.pipe(Layer.provide(layerInfra));
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(layerVcsProcess),
          Layer.provide(layerInfra),
        );
        const layerGitWorkflow = GitWorkflow.layerGitOnly.pipe(
          Layer.provide(VcsDriverRegistry.layer),
          Layer.provide(layerGit),
          Layer.provide(layerInfra),
        );
        const layerProviderRegistry = ProviderRegistry.layer.pipe(
          Layer.provide(layerUnusedMutator),
          Layer.provide(layerInstanceRegistry),
          Layer.provide(layerInfra),
        );
        const layerAdapterRegistry = Layer.succeed(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          {
            list: () => Effect.succeed(instances.map((instance) => instance.instanceId)),
            get: unused("adapter.get"),
          },
        );
        const layerReplay = ProviderReplayHarness.layerWithRegistry(
          { name: "capabilities-refresh" },
          layerAdapterRegistry,
          { databaseLayer: layerDatabase, runEffectWorker: false },
        );
        const layerProjects = RuntimeLayer.layerProjectService.pipe(
          Layer.provide(layerProjectEnrichmentNoop),
          Layer.provide(layerWorkspacePathsNoop),
          Layer.provide(layerGit),
          Layer.provide(layerInfra),
        );
        const layerManagedFolders = ManagedProjectFolders.layer.pipe(
          Layer.provide(layerProjects),
          Layer.provide(layerInfra),
        );
        const layerTaskFolders = TaskFolders.layer.pipe(
          Layer.provide(TaskFolderStore.layer),
          Layer.provide(LayoutCommandApprovals.layer),
          Layer.provide(layerGitWorkflow),
          Layer.provide(layerProjects),
          Layer.provide(layerGit),
          Layer.provide(layerInfra),
        );
        const layerSecretRequests = SecretRequests.layer.pipe(
          Layer.provide(BrokerClient.layer),
          Layer.provide(DeferredSecretRequests.layer),
          Layer.provide(layerReplay),
          Layer.provide(layerSecretBase),
          Layer.provide(layerInfra),
        );
        const layerScheduledTasks = ScheduledTaskService.layer.pipe(
          Layer.provide(layerUnusedThreadLaunch),
          Layer.provide(layerReplay),
          Layer.provide(layerManagedFolders),
          Layer.provide(layerSecretRequests),
          Layer.provide(layerInfra),
        );
        const layerService = OrchestratorMcpService.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              exposeInstanceRegistry ? layerInstanceRegistry : Layer.empty,
              layerProviderRegistry,
              layerAdapterRegistry,
              layerProjects,
              layerManagedFolders,
              layerTaskFolders,
              layerUnusedThreadLaunch,
              layerUnusedRemoteDelegation,
              layerSecretRequests,
              layerScheduledTasks,
            ),
          ),
          Layer.provideMerge(layerReplay),
          Layer.provideMerge(layerGitWorkflow),
          Layer.provideMerge(layerGit),
          Layer.provide(ProjectStore.layer),
          Layer.provideMerge(layerInfra),
        );

        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const runtimeServices = yield* Layer.build(layerService).pipe(Scope.provide(scope));

        yield* Effect.gen(function* () {
          const projects = yield* ProjectService.ProjectService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;

          const projectId = ProjectId.make("project:capabilities-refresh");
          const threadId = ThreadId.make("thread:capabilities-refresh");
          yield* projects.create({
            commandId: CommandId.make("cmd:capabilities-refresh-project"),
            projectId,
            title: "Capabilities Refresh",
            workspaceRoot,
          });
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("cmd:capabilities-refresh-thread"),
            threadId,
            projectId,
            title: "Parent",
            createdBy: "user",
            creationSource: "web",
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: "claudeAgent/base",
            },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });

          // Warm cached workspace snapshots for every provider (as the desktop composer does).
          for (const instance of instances) {
            yield* registry.refreshWorkspaceSnapshot({
              instanceId: instance.instanceId,
              cwd: workspaceRoot,
            });
          }
          yield* Ref.set(scanned, []);
          yield* Ref.set(machineRefreshes, []);

          // Update workspace models on both workspace-model providers, then refresh capabilities.
          yield* Ref.set(openCodeModels, [
            { slug: "opencode/v2", name: "V2", isCustom: false, capabilities: null },
          ]);
          yield* Ref.set(openCodeSecondModels, [
            { slug: "opencode-2/v2", name: "V2", isCustom: false, capabilities: null },
          ]);

          const invocationScope: McpInvocationScope = {
            environmentId: EnvironmentId.make("env:capabilities-refresh"),
            requestNamespace: "provider-session:capabilities-refresh",
            thread: {
              threadId,
              providerSessionId: "provider-session:capabilities-refresh",
              providerInstanceId: ProviderInstanceId.make("claudeAgent"),
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          };

          const result = yield* mcp.capabilities(invocationScope, { refresh: true });
          const modelsOf = (id: string) =>
            result.providers
              .find((entry) => entry.providerInstanceId === ProviderInstanceId.make(id))
              ?.models.map((model) => model.id);

          assert.deepStrictEqual(modelsOf("opencode"), ["opencode/v2"]);
          assert.deepStrictEqual(modelsOf("opencode-2"), ["opencode-2/v2"]);
          assert.deepStrictEqual((yield* Ref.get(scanned)).toSorted(), ["opencode", "opencode-2"]);
          // Machine snapshots were already refreshed once by `capabilities({ refresh: true })`;
          // workspace-model scans must not trigger a redundant second machine refresh per instance.
          assert.deepStrictEqual((yield* Ref.get(machineRefreshes)).toSorted(), [
            "claudeAgent",
            "codex",
            "opencode",
            "opencode-2",
          ]);

          const providers = yield* registry.getProviders;
          const snapshotOf = (id: string) =>
            providers
              .find((provider) => provider.instanceId === ProviderInstanceId.make(id))
              ?.workspaceSnapshots?.find((snapshot) => snapshot.cwd === workspaceRoot);
          assert.deepStrictEqual(
            snapshotOf("claudeAgent")?.skills.map((skill) => skill.name),
            ["claudeAgent-skill"],
          );
          assert.deepStrictEqual(
            snapshotOf("codex")?.skills.map((skill) => skill.name),
            ["codex-skill"],
          );
        }).pipe(Effect.provide(runtimeServices));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
