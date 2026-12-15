import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderInstanceId, RUN_CODE_TOOL_NAME } from "@onicode/contracts";
import { McpProviderSessions } from "@onicode/provider-core/server/McpProviderSessions";
import { CodeModeGrants } from "@onicode/provider-core/server/CodeModeGrants";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HandoffTestkit from "../peer/handoff/ThreadHandoff.testkit.ts";
import { McpSchema, McpServer } from "effect/ai";

import { AssetSigner } from "../assets/AssetSigner.ts";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { HubExecControl } from "../codeMode/HubExecControl.ts";
import * as CodeModeDocs from "../codeMode/CodeModeDocs.ts";
import { isWithheld } from "../mcp/McpToolExposure.ts";
import { antigravityCodeModeSystemPrompt } from "../orchestration-v2/Adapters/AntigravityCodeMode.ts";
import { ServerConfig } from "../config.ts";
import { DeviceService } from "../device/DeviceService.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { GitManager } from "../git/GitManager.ts";
import { GitWorkflowService } from "../git/GitWorkflowService.ts";
import { HostResources } from "../resourceTelemetry/HostResources.ts";
import { McpSignIn } from "../mcpApps/McpSignIn.ts";
import { TaskFolders } from "../workspace/TaskFolders.ts";
import { WorkspaceFolders } from "../workspace/WorkspaceFolders.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { PreviewAutomationBroker } from "../mcp/PreviewAutomationBroker.ts";
import {
  CLAUDE_PROVIDER,
  makeClaudeQueryOptions,
} from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import {
  CLAUDE_CODE_MODE_ALLOWED_TOOLS,
  CLAUDE_CODE_MODE_READ_ONLY_ALLOWED_TOOLS,
} from "../orchestration-v2/Adapters/ClaudeCodeMode.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { ProviderAdapterRegistryV2 } from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { MemoryService } from "../memory/MemoryService.ts";
import { ThreadIssueService } from "../orchestration-v2/ThreadIssueService.ts";
import { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import { ThreadImportService } from "../orchestration-v2/ThreadImportService.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { ThreadSearch } from "../orchestration-v2/ThreadSearch.ts";
import { PeerForwarding } from "../peer/PeerForwarding.ts";
import { PeerLinkRequests } from "../peer/PeerLinkRequests.ts";
import { PeerLinks } from "../peer/PeerLinks.ts";
import { RemoteDelegation } from "../peer/RemoteDelegation.ts";
import { RepositoryMcpServers } from "../mcp/RepositoryMcpServers.ts";
import { PreviewManager } from "../preview/Manager.ts";
import { Workflows } from "../workflows/Workflows.ts";
import { PreviewBrowser } from "../preview/PreviewBrowser.ts";
import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import { ProjectCloneTracker } from "../project/ProjectCloneTracker.ts";
import { InstructionsProposals } from "../instructions/InstructionsProposals.ts";
import { InstructionsService } from "../instructions/InstructionsService.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ProjectSetupScriptRunner } from "../project/ProjectSetupScriptRunner.ts";
import { IssueService } from "../issue/IssueService.ts";
import { PullRequestReviewGuideService } from "../pullRequest/PullRequestReviewGuideService.ts";
import { PullRequestService } from "../pullRequest/PullRequestService.ts";
import { ScheduledTaskService } from "../scheduledTasks/ScheduledTaskService.ts";
import { SecretRequests } from "../secrets/SecretRequests.ts";
import { HubApprovalRegistry } from "../codeMode/HubApprovalRegistry.ts";
import { PluginService } from "../plugins/PluginService.ts";
import { ProfileSyncService } from "../profileSync/ProfileSyncService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { SourceControlRepositoryService } from "../sourceControl/SourceControlRepositoryService.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import { VcsStatusBroadcaster } from "../vcs/VcsStatusBroadcaster.ts";
import { buildCodexAdditionalContext } from "./CodexDeveloperInstructions.ts";
import { DocumentText } from "./DocumentText.ts";
import { EnvironmentThemeService } from "../environmentTheme.ts";
import { ProviderRegistry } from "./ProviderRegistry.ts";
import budget from "./agentContextBudget.json" with { type: "json" };
import { SkillFetcher } from "../skills/SkillFetcher.ts";
import { SkillStore } from "../skills/SkillStore.ts";

// Registration only stores tool definitions, so the handlers' services are never called.
const toolHandlerServices = Layer.mergeAll(
  Layer.mock(AssetSigner)({}),
  Layer.mock(DeviceService)({}),
  Layer.mock(DocumentText)({}),
  Layer.mock(EnvironmentThemeService)({}),
  Layer.mock(GitVcsDriver)({}),
  Layer.mock(GitWorkflowService)({}),
  Layer.mock(HostResources)({}),
  Layer.mock(McpSignIn)({}),
  Layer.mock(TaskFolders)({}),
  Layer.mock(WorkspaceFolders)({}),
  Layer.mock(IssueService)({}),
  Layer.mock(ManagedProjectFolders)({ namedProjectsRoot: "" }),
  Layer.mock(McpProviderSessions)({}),
  Layer.mock(CodeModeGrants)({}),
  Layer.mock(HubExecControl)({}),
  ThreadViewers.layer,
  Layer.mock(OrchestratorV2)({}),
  Layer.mock(PeerForwarding)({}),
  Layer.mock(PeerLinkRequests)({}),
  Layer.mock(PeerLinks)({}),
  Layer.mock(PreviewAutomationBroker)({}),
  Layer.mock(PreviewBrowser)({}),
  Layer.mock(PreviewManager)({}),
  Layer.mock(Workflows)({}),
  Layer.mock(ProjectCloneTracker)({}),
  Layer.mock(ProjectService)({}),
  Layer.mock(InstructionsService)({}),
  Layer.mock(InstructionsProposals)({}),
  Layer.mock(ProjectSetupScriptRunner)({}),
  Layer.mock(MemoryService)({}),
  Layer.mock(ProjectionStoreV2)({}),
  Layer.mock(ProviderAdapterRegistryV2)({}),
  Layer.mock(ProviderRegistry)({}),
  Layer.mock(PullRequestReviewGuideService)({}),
  Layer.mock(PullRequestService)({}),
  Layer.mock(GitManager)({}),
  Layer.mock(RemoteDelegation)({}),
  Layer.mock(RepositoryMcpServers)({}),
  Layer.mock(ScheduledTaskService)({}),
  Layer.mock(SecretRequests)({}),
  Layer.mock(SkillFetcher)({}),
  Layer.mock(SkillStore)({}),
  Layer.mock(HubApprovalRegistry)({}),
  Layer.mock(PluginService)({}),
  Layer.mock(ProfileSyncService)({}),
  ServerConfig.layerTest(process.cwd(), { prefix: "oni-agent-context-budget-" }),
  Layer.mock(ServerEnvironment)({}),
  Layer.mock(ServerSecretStore)({}),
  Layer.mock(ServerSettingsService)({}),
  Layer.mock(SourceControlRepositoryService)({}),
  Layer.mock(ThreadIssueService)({}),
  Layer.mock(ThreadLaunchService)({}),
  Layer.mock(ThreadImportService)({}),
  HandoffTestkit.layerUnused,
  Layer.mock(ThreadManagementService)({}),
  Layer.mock(ThreadSearch)({}),
  Layer.mock(VcsStatusBroadcaster)({}),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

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

const layerAdvertisedTools = McpHttpServer.layerTools.pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provide(toolHandlerServices),
);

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
    }).pipe(Effect.provide(layerAdvertisedTools)),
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
  }).pipe(Effect.provide(layerAdvertisedTools)),
);

// Growth costs every thread's context. Raise these values only with a reason in the PR, and
// lower them when the text shrinks.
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
  }).pipe(Effect.provide(layerAdvertisedTools)),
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
  }).pipe(Effect.provide(layerAdvertisedTools)),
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
    }).pipe(Effect.provide(layerAdvertisedTools)),
);
