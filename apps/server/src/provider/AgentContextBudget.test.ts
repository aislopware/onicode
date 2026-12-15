import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderInstanceId, RUN_CODE_TOOL_NAME } from "@onicode/contracts";
import * as McpProviderSessions from "@onicode/provider-core/server/McpProviderSessions";
import * as CodeModeGrants from "@onicode/provider-core/server/CodeModeGrants";
import * as SecretResolverCore from "@onicode/secret-provider-core/server/SecretResolver";
import * as FeatureFlags from "@onicode/shared/FeatureFlags";
import * as SourceControlRateLimit from "@onicode/source-control-core/server/SourceControlRateLimit";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/ai";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as AssetSigner from "../assets/AssetSigner.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as CodeModeDocs from "../codeMode/CodeModeDocs.ts";
import * as HubExecControl from "../codeMode/HubExecControl.ts";
import * as ServerConfig from "../config.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EnvironmentThemeService from "../environmentTheme.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as SharedCheckoutGuard from "../git/sharedCheckoutGuard.ts";
import * as IssueService from "../issue/IssueService.ts";
import * as IssueTrackerConnections from "../issue/IssueTrackerConnections.ts";
import * as IssueTrackerRegistry from "../issue/IssueTrackerRegistry.ts";
import { isWithheld } from "../mcp/McpToolExposure.ts";
import { antigravityCodeModeSystemPrompt } from "../orchestration-v2/Adapters/AntigravityCodeMode.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as PreviewAutomationBroker from "../mcp/PreviewAutomationBroker.ts";
import * as RepositoryMcpServers from "../mcp/RepositoryMcpServers.ts";
import * as MemoryProjects from "../memory/MemoryProjects.ts";
import * as MemoryServiceLive from "../memory/MemoryServiceLive.ts";
import * as MemoryStore from "../memory/MemoryStore.ts";
import * as MilestoneHub from "../milestones/MilestoneHub.ts";
import {
  CLAUDE_PROVIDER,
  makeClaudeQueryOptions,
} from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import {
  CLAUDE_CODE_MODE_ALLOWED_TOOLS,
  CLAUDE_CODE_MODE_READ_ONLY_ALLOWED_TOOLS,
} from "../orchestration-v2/Adapters/ClaudeCodeMode.ts";
import * as PendingSettleScripts from "../orchestration-v2/PendingSettleScripts.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStoreV2 from "../orchestration-v2/ProjectionStore.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as HandoffGit from "../peer/handoff/HandoffGit.ts";
import * as HandoffImport from "../peer/handoff/HandoffImport.ts";
import * as ThreadHandoff from "../peer/handoff/ThreadHandoff.ts";
import * as AgentInstructions from "../persistence/AgentInstructions.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as PluginRepository from "../persistence/Plugins.ts";
import * as PullRequestFilesViewed from "../persistence/PullRequestFilesViewed.ts";
import * as PullRequestReviewGuides from "../persistence/PullRequestReviewGuides.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PluginService from "../plugins/PluginService.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProfileCrypto from "../profileSync/ProfileCrypto.ts";
import * as ProfileLedger from "../profileSync/ProfileLedger.ts";
import * as ProfileSyncService from "../profileSync/ProfileSyncService.ts";
import * as DesktopBrowserChannel from "../preview/DesktopBrowserChannel.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as PreviewAgentActivity from "../preview/PreviewAgentActivity.ts";
import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import * as ServerBrowser from "../preview/ServerBrowser.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as OniProjectFileLoader from "../project/OniProjectFileLoader.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as PullRequestProviderRegistry from "../pullRequest/PullRequestProviderRegistry.ts";
import * as PullRequestReadCache from "../pullRequest/PullRequestReadCache.ts";
import * as PullRequestReviewGuideService from "../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as NativeTelemetryClient from "../resourceTelemetry/NativeTelemetryClient.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlBuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import * as ServerSourceControlHost from "../sourceControl/ServerSourceControlHost.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VcsProjectConfig from "../vcs/VcsProjectConfig.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as WorkflowForge from "../workflows/WorkflowForge.ts";
import * as LayoutCommandApprovals from "../workspace/LayoutCommandApprovals.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { buildCodexAdditionalContext } from "./CodexDeveloperInstructions.ts";
import * as DocumentText from "./DocumentText.ts";
import * as ModelManifest from "./ModelManifest.ts";
import * as ProviderInstallationGate from "./ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import budget from "./agentContextBudget.json" with { type: "json" };
import * as SkillFetcher from "../skills/SkillFetcher.ts";
import * as SkillStore from "../skills/SkillStore.ts";

const layerOfflineHttpClient = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }))),
  ),
);

const layerEmptyProviderInstanceRegistry = Layer.succeed(
  ProviderInstanceRegistry.ProviderInstanceRegistry,
  {
    getInstance: () => Effect.undefined,
    listInstances: Effect.succeed([]),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
  },
);

const layerHostPowerMonitor = Layer.succeed(
  HostPowerMonitor.HostPowerMonitor,
  HostPowerMonitor.HostPowerMonitor.of({
    snapshot: Effect.succeed({
      source: "unknown",
      idle: "unknown",
      idleSeconds: null,
      locked: "unknown",
      suspended: false,
      onBattery: "unknown",
      lowPowerMode: "unknown",
      thermalState: "unknown",
      stale: true,
      updatedAt: DateTime.makeUnsafe("1970-01-01T00:00:00.000Z"),
    }),
    report: () => Effect.void,
    streamChanges: Stream.empty,
  }),
);

const layerRoot = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  layerOfflineHttpClient,
  FeatureFlags.layer,
  ManagedPolicy.layerTest(),
  ServerSettings.layerTest(),
  ModelManifest.layerTest,
  ProviderRegistry.layerEmpty,
  layerEmptyProviderInstanceRegistry,
  ProviderInstallationGate.layer,
  ThreadViewers.layer,
  MilestoneHub.layer,
  PortScanner.layerTest,
  McpProviderSessions.layer,
  McpSessionRegistryTestkit.layer,
  CodeModeGrants.layer,
  HubExecControl.layer,
  NativeTelemetryClient.layerTest(),
  SharedCheckoutGuard.layerAllowAll,
  Layer.succeed(WorkflowForge.WorkflowForge, WorkflowForge.unavailable),
);

const layerBase = Layer.mergeAll(
  ProcessRunner.layer,
  SqlitePersistence.layerMemory,
  BackgroundPolicy.layer.pipe(Layer.provide(layerHostPowerMonitor)),
  SecretResolverCore.layer({ drivers: [], secretProviders: Effect.succeed({}) }),
  ServerConfig.layerTest(process.cwd(), { prefix: "oni-agent-context-budget-" }),
).pipe(Layer.provideMerge(layerRoot));

const layerSecrets = Layer.mergeAll(
  ServerSecretStore.layer,
  WorktreeSetupTracker.layer,
  VcsProcess.layer,
  WorkspacePaths.layer,
  OniProjectFileLoader.layer,
  ProjectStore.layer,
  RepositoryMcpServers.layer,
  SkillFetcher.layer,
  AgentInstructions.layer,
  PluginRepository.layer,
).pipe(Layer.provideMerge(layerBase));

const layerIdentityAndStores = Layer.mergeAll(
  ServerEnvironment.layer,
  AssetSigner.layer,
  DocumentText.layer,
  EnvironmentThemeService.layer,
  HostResources.layer,
  ProjectionStoreV2.layer,
  PendingSettleScripts.layer,
  ThreadSearch.layer,
  PreviewManager.layer,
  PreviewBrowser.layer,
  PreviewAutomationBroker.layer,
  DesktopBrowserChannel.layer,
  PreviewAgentActivity.layer,
  VcsProjectConfig.layer,
  TaskFolderStore.layer,
  LayoutCommandApprovals.layer,
  SourceControlRateLimit.layer,
  PullRequestFilesViewed.layer,
  PullRequestReadCache.layer,
  PullRequestReviewGuides.layer,
  IssueTrackerBindings.layer,
  ProjectFaviconResolver.layer,
  RepositoryIdentityResolver.layer,
  PluginService.layer,
  SkillStore.layer,
  ProfileCrypto.layer,
  ProfileLedger.layer,
).pipe(Layer.provideMerge(layerSecrets));

const layerVcs = Layer.mergeAll(
  ServerBrowser.layer,
  GitVcsDriver.layer,
  VcsDriverRegistry.layer,
  Layer.effect(DeviceService.DeviceService, DeviceService.makeWithHosts(new Map())),
  Layer.effect(
    TerminalManager.TerminalManager,
    Effect.flatMap(ServerConfig.ServerConfig, (config) =>
      TerminalManager.makeWithOptions({
        logsDir: config.terminalLogsDir,
        ptyAdapter: { spawn: () => Effect.die("unused pty") },
      }),
    ),
  ),
).pipe(Layer.provideMerge(layerIdentityAndStores));

const layerSourceControlDrivers = Layer.mergeAll(
  SourceControlBuiltInDrivers.layer,
  ServerSourceControlHost.layer,
  CheckpointStore.layer,
  WorkspaceFolders.layer,
).pipe(Layer.provideMerge(layerVcs));

const layerSourceControl = Layer.mergeAll(
  SourceControlProviderRegistry.layer,
  PullRequestProviderRegistry.layer,
  IssueTrackerRegistry.layer,
  ProjectEnrichmentService.layer,
).pipe(Layer.provideMerge(layerSourceControlDrivers));

const layerRepos = Layer.mergeAll(
  SourceControlRepositoryService.layer,
  IssueTrackerConnections.layer,
  TextGeneration.layer,
).pipe(Layer.provideMerge(layerSourceControl));

const layerProjectsAndGit = Layer.mergeAll(
  ProjectCloneTracker.layer,
  RuntimeLayer.layerProjectSetupScriptRunner,
).pipe(Layer.provideMerge(layerRepos));

const layerGitAndProjectService = RuntimeLayer.layerProjectService.pipe(
  Layer.provideMerge(layerProjectsAndGit),
);

const layerPullRequestsAndIssues = Layer.mergeAll(
  PullRequestService.layer,
  IssueService.layer,
).pipe(Layer.provideMerge(layerGitAndProjectService));

const layerGit = Layer.mergeAll(GitManager.layer, PullRequestReviewGuideService.layer).pipe(
  Layer.provideMerge(layerPullRequestsAndIssues),
);

const layerGitWorkflow = GitWorkflowService.layer.pipe(Layer.provideMerge(layerGit));

const layerVcsStatusAndTasks = Layer.mergeAll(
  VcsStatusBroadcaster.layer.pipe(Layer.provide(VcsStatusBroadcaster.layerAutoPullPolicy)),
  TaskFolders.layer,
).pipe(Layer.provideMerge(layerGitWorkflow));

const layerRuntime = RuntimeLayer.layerProduction.pipe(Layer.provideMerge(layerVcsStatusAndTasks));

const layerPeerCore = Layer.mergeAll(PeerLinks.layer, HandoffGit.layer).pipe(
  Layer.provideMerge(layerRuntime),
);

const layerPeerClients = PeerMcpClient.layer.pipe(Layer.provideMerge(layerPeerCore));

const layerPeerForwarding = PeerForwarding.layer.pipe(Layer.provideMerge(layerPeerClients));

const layerPeersAndHandoff = Layer.mergeAll(
  PeerLinkRequests.layer,
  RemoteDelegation.layer,
  ThreadHandoff.layer,
  HandoffImport.layer,
  ThreadIssueService.layer,
  MemoryServiceLive.layer.pipe(
    Layer.provideMerge(MemoryStore.layer),
    Layer.provide(MemoryProjects.layer),
  ),
  ProfileSyncService.layer,
).pipe(Layer.provideMerge(layerPeerForwarding));

const layerAdvertisedTools = McpHttpServer.layerTools.pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provide(layerPeersAndHandoff),
);

const utf8Bytes = (text: string) => Buffer.byteLength(text, "utf8");

const FIXED_CODE_MODE_DOCS_DIR = "/state/code-mode-docs/0123456789abcdef";

const claudeSystemAppend = (overrides?: {
  readonly cwd?: string | null;
  readonly workspace?: {
    readonly folders: ReadonlyArray<{
      readonly name: string;
      readonly path: string;
      readonly isGitRepository: boolean;
    }>;
    readonly extraRoots: ReadonlyArray<string>;
  };
  readonly codeMode?: {
    readonly hooks: Record<string, never>;
    readonly directories: ReadonlyArray<string>;
    readonly systemAppend?: string;
  };
}) => {
  const { systemPrompt } = makeClaudeQueryOptions({
    modelSelection: {
      instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER),
      model: "claude-opus-5-5",
    },
    nativeThreadId: "context-budget",
    resume: false,
    cwd: overrides?.cwd ?? null,
    ...(overrides?.workspace === undefined ? {} : { workspace: overrides.workspace }),
    ...(overrides?.codeMode === undefined ? {} : { codeMode: overrides.codeMode }),
    mcpServers: { onicode: { type: "http", url: "http://127.0.0.1/mcp" } },
  });
  return typeof systemPrompt === "object" && "append" in systemPrompt ? systemPrompt.append : "";
};

const codexAdditionalContext = () =>
  Object.values(
    buildCodexAdditionalContext({
      model: "gpt-6.1-sol",
      modelName: "GPT-6.1 Sol",
      reasoningEffort: "high",
    }),
  )
    .map((entry) => entry.value)
    .join("");

it.layer(layerAdvertisedTools)("AgentContextBudget", (it) => {
  // Claude Code loads these tools up front instead of behind ToolSearch, outside this budget.
  it.effect(
    "only oni_background_wait, request_secret, and send_to_user ask Claude Code to load them up front",
    () =>
      Effect.gen(function* () {
        const mcp = yield* McpServer.McpServer;
        const alwaysLoad = mcp.tools
          .filter(({ tool }) => tool._meta?.["anthropic/alwaysLoad"] !== undefined)
          .map(({ tool }) => [tool.name, tool._meta]);
        const both = { "anthropic/alwaysLoad": true, "antigravity/alwaysLoad": true };
        expect(alwaysLoad).toEqual([
          ["oni_background_wait", both],
          ["request_secret", both],
          ["send_to_user", both],
        ]);
      }),
  );

  // agy loads these from Onicode's plugin server up front; the rest wait behind its lazy schemas.
  it.effect("agy's eager tools are the delegation and messaging core, under 10 KB of schema", () =>
    Effect.gen(function* () {
      const mcp = yield* McpServer.McpServer;
      const eager = mcp.tools.filter(
        ({ tool }) => tool._meta?.["antigravity/alwaysLoad"] !== undefined,
      );
      expect(eager.map(({ tool }) => tool.name).toSorted()).toEqual([
        "delegate_task",
        "oni_background_wait",
        "orchestrator_capabilities",
        "request_secret",
        "send_to_user",
        "task_status",
      ]);
      const schemaText = JSON.stringify(
        eager.map(({ tool }) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        })),
      );
      expect(utf8Bytes(schemaText)).toBeLessThan(10_000);
    }),
  );

  // CI rejects a PR that raises any value above main's agentContextBudget.json, so growth
  // needs the agent-context-increase label. Lower the values when the text shrinks.
  it.effect("agent context matches the committed budget", () =>
    Effect.gen(function* () {
      const mcp = yield* McpServer.McpServer;
      const { files } = CodeModeDocs.buildDocFiles();
      const coreSignatures = CodeModeDocs.buildCoreSignatureSection(FIXED_CODE_MODE_DOCS_DIR);
      const measured = {
        claudeSystemAppendBytes: utf8Bytes(claudeSystemAppend()),
        codeModeSignaturesBytes: utf8Bytes(coreSignatures),
        runCodeIndexBytes: utf8Bytes(CodeModeDocs.buildIndex(FIXED_CODE_MODE_DOCS_DIR, files)),
        antigravitySystemAppendBytes: utf8Bytes(antigravityCodeModeSystemPrompt(coreSignatures)),
        codexAdditionalContextBytes: utf8Bytes(codexAdditionalContext()),
        // The model sees these fields. outputSchema and annotations are protocol metadata.
        mcpToolListJsonBytes: utf8Bytes(
          JSON.stringify(
            mcp.tools
              // No agent in a thread is offered these, so they cost no agent any context.
              .filter(({ annotations }) => {
                const enabledWhen = Context.getOrUndefined(annotations, McpSchema.EnabledWhen);
                return (
                  enabledWhen !== McpInvocationContext.hiddenFromThreads &&
                  enabledWhen !== McpInvocationContext.linkedCallersOnly
                );
              })
              .map(({ tool }) => ({
                name: tool.name,
                description: tool.description,
                inputSchema: tool.inputSchema,
              })),
          ),
        ),
      };

      expect(
        measured,
        "Set agentContextBudget.json to the measured values. Before you cut text to fit, run the evals that cover it (evals/README.md).",
      ).toEqual(budget);
    }),
  );

  it.effect(
    "keeps Claude systemPrompt.append byte-identical across cwd, workspace folders, and capability sets",
    () =>
      Effect.gen(function* () {
        const docs = yield* CodeModeDocs.CodeModeDocs;
        const minimal = yield* docs.ensure(new Set(["code-mode"]));
        const full = yield* docs.ensure(
          new Set(["code-mode", "preview-driver", "browser-use", "device", "computer"]),
        );
        expect(full.coreSignatures).toBe(minimal.coreSignatures);
        const baseline = claudeSystemAppend({
          cwd: "/work/repo-a",
          codeMode: { hooks: {}, directories: [], systemAppend: minimal.coreSignatures },
        });
        const multiFolderWithSurfaces = claudeSystemAppend({
          cwd: "/work/repo-b",
          workspace: {
            folders: [
              { name: "web", path: "/work/repo-b", isGitRepository: true },
              { name: "api", path: "/work/api", isGitRepository: true },
            ],
            extraRoots: ["/work/api"],
          },
          codeMode: { hooks: {}, directories: [], systemAppend: full.coreSignatures },
        });
        expect(multiFolderWithSurfaces).toBe(baseline);
        expect(antigravityCodeModeSystemPrompt(full.coreSignatures)).toBe(
          antigravityCodeModeSystemPrompt(minimal.coreSignatures),
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          CodeModeDocs.layer.pipe(
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), { prefix: "oni-budget-docs-" }).pipe(
                Layer.provideMerge(NodeServices.layer),
              ),
            ),
          ),
        ),
      ),
  );

  it.effect("keeps code-mode advertised direct tool list identical across capability toggles", () =>
    Effect.gen(function* () {
      const mcp = yield* McpServer.McpServer;
      const serializeFor = (capabilities: ReadonlySet<string>) =>
        JSON.stringify(
          mcp.tools
            .filter(({ tool, annotations }) => {
              const enabledWhen = Context.getOrUndefined(annotations, McpSchema.EnabledWhen);
              if (
                enabledWhen === McpInvocationContext.hiddenFromThreads ||
                enabledWhen === McpInvocationContext.linkedCallersOnly
              ) {
                return false;
              }
              return !isWithheld(capabilities, tool.name);
            })
            .map(({ tool }) => ({
              name: tool.name,
              description: tool.description,
              inputSchema: tool.inputSchema,
            })),
        );
      const minimal = serializeFor(new Set(["code-mode"]));
      const full = serializeFor(
        new Set(["code-mode", "preview-driver", "browser-use", "device", "computer"]),
      );
      expect(full).toBe(minimal);
    }),
  );

  it.effect(
    "keeps CLAUDE_CODE_MODE_ALLOWED_TOOLS equal to registered, thread-visible, non-withheld Onicode MCP tools minus run_code",
    () =>
      Effect.gen(function* () {
        const mcp = yield* McpServer.McpServer;
        const codeMode = new Set(["code-mode"]);
        const directTools = mcp.tools.filter(({ tool, annotations }) => {
          const enabledWhen = Context.getOrUndefined(annotations, McpSchema.EnabledWhen);
          if (
            enabledWhen === McpInvocationContext.hiddenFromThreads ||
            enabledWhen === McpInvocationContext.linkedCallersOnly
          ) {
            return false;
          }
          return tool.name !== RUN_CODE_TOOL_NAME && !isWithheld(codeMode, tool.name);
        });
        expect([...CLAUDE_CODE_MODE_ALLOWED_TOOLS].toSorted()).toEqual(
          directTools.map(({ tool }) => `mcp__onicode__${tool.name}`).toSorted(),
        );
        expect([...CLAUDE_CODE_MODE_READ_ONLY_ALLOWED_TOOLS].toSorted()).toEqual(
          directTools
            .filter(({ tool }) => tool.annotations?.readOnlyHint === true)
            .map(({ tool }) => `mcp__onicode__${tool.name}`)
            .toSorted(),
        );
      }),
  );
});
