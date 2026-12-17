// Onicode-specific ClaudeAdapter regression tests preserved across upstream AdapterHarness migration.
// oxlint-disable effecttsgo/node-builtin-import -- workflow fixtures use files and the fake Claude CLI uses Node streams
import * as HubExecControl from "../../codeMode/HubExecControl.ts";
import * as ClaudeCodeMode from "./ClaudeCodeMode.ts";
import * as CodeModeTestkit from "../../codeMode/codeModeTestkit.ts";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";

import type {
  HookInput,
  SDKMessage,
  SDKResultMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { readRunCodeEnvelope, toolOutputImages } from "@onicode/shared/toolOutput";
import {
  ChatAttachmentId,
  ChatFileAttachment,
  ChatImageAttachment,
  ClaudeSettings,
  EnvironmentId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2AppThread,
  OrchestrationV2ProviderThread,
  McpServerName,
  OrchestrationV2ProviderTurnTokenUsage,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@onicode/contracts";
import { mcpAppFromToolItem } from "@onicode/shared/toolOutput";
import { assert, describe, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as PlatformError from "effect/PlatformError";
import * as Exit from "effect/Exit";
import * as Predicate from "effect/Predicate";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { Tool } from "effect/ai";
import * as HostProcess from "@onicode/shared/HostProcess";
import { SpawnExecutableResolution } from "@onicode/shared/shell";

import * as PortScanner from "../../preview/PortScanner.ts";
import { attachmentRelativePath } from "../../attachmentStore.ts";
import * as McpProviderSession from "@onicode/provider-core/server/mcpSession";
import * as McpProviderSessions from "@onicode/provider-core/server/McpProviderSessions";
import { PreviewControlsToolkit } from "../../mcp/toolkits/previewControls/tools.ts";
import { HtmlToolkit } from "../../mcp/toolkits/html/tools.ts";
import { MemoryToolkit } from "../../mcp/toolkits/memory/tools.ts";
import { SkillsToolkit } from "../../mcp/toolkits/skills/tools.ts";
import { MessageToolkit } from "../../mcp/toolkits/message/tools.ts";
import { EnvironmentToolkit } from "../../mcp/toolkits/environment/tools.ts";
import { SyncToolkit } from "../../mcp/toolkits/sync/tools.ts";
import { ThemeToolkit } from "../../mcp/toolkits/theme/tools.ts";
import { ProjectToolkit } from "../../mcp/toolkits/project/tools.ts";
import { WorktreeToolkit } from "../../mcp/toolkits/worktree/tools.ts";
import { ThreadToolkit } from "../../mcp/toolkits/thread/tools.ts";
import { OrchestratorToolkit } from "../../mcp/toolkits/orchestrator/tools.ts";
import {
  type ClaudeModelCatalog,
  withClaudeCodeModelRoutes,
} from "../../provider/ClaudeModelCatalog.ts";
import * as ProviderEventLoggers from "@onicode/provider-core/server/ProviderEventLoggers";
import * as ProviderAdapter from "@onicode/provider-core/server/ProviderAdapter";
import type * as ProviderContinuationRequests from "@onicode/provider-core/server/ProviderContinuationRequests";
import { APP_CONTEXT_DELTA_HEADER } from "@onicode/provider-core/server/appContextPrefix";
import * as ClaudeAdapter from "./ClaudeAdapter.ts";
import * as IdAllocator from "@onicode/provider-core/server/IdAllocator";

const isClaudeCodeTooOld = Schema.is(ClaudeAdapter.ClaudeCodeTooOldError);

const NOOP_RESOLVE_SETTINGS: typeof ClaudeSdk.resolveSettings = async () => ({
  effective: {},
  provenance: {},
  sources: [],
});
const DEFAULT_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});
const AUTO_COMPACT_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({
  autoCompactWindow: "300000",
});
/** Onicode is the only MCP path, so every session keeps Claude's own servers out. */
const ONICODE_ONLY_MCP = {
  strictMcpConfig: true,
  sdkSettings: { env: { ENABLE_CLAUDEAI_MCP_SERVERS: "false" } },
} as const;
const CLAUDE_TEST_MODEL_SELECTION = {
  instanceId: ProviderInstanceId.make(ClaudeAdapter.CLAUDE_PROVIDER),
  model: "claude-sonnet-4-6",
  options: [{ id: "effort", value: "ultrathink" }],
} satisfies ModelSelection;
const CLAUDE_TEST_RESTART_MODEL_SELECTION = {
  ...CLAUDE_TEST_MODEL_SELECTION,
  model: "claude-haiku-4-5-20251001",
  options: [{ id: "thinking", value: false }],
} satisfies ModelSelection;
const CLAUDE_TEST_RUNTIME_POLICY = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
});

function makeClaudeTestAppThread(input: {
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly now: DateTime.Utc;
  readonly title?: string;
}): OrchestrationV2AppThread {
  return {
    createdBy: "user",
    creationSource: "web",
    id: input.threadId,
    projectId: ProjectId.make(`project-${input.threadId}`),
    title: input.title ?? "Claude attachment test",
    providerInstanceId: ProviderInstanceId.make(ClaudeAdapter.CLAUDE_PROVIDER),
    modelSelection: CLAUDE_TEST_MODEL_SELECTION,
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

function makeClaudeTestTurnInput(input: {
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly now: DateTime.Utc;
  readonly attemptId: RunAttemptId;
  readonly text: string;
  readonly attachments: ProviderAdapter.ProviderAdapterTurnInput["message"]["attachments"];
  readonly providerTurnOrdinal?: number;
  readonly nativeThreadHasTurns?: boolean;
  readonly title?: string;
  readonly messageCreatedBy?: ProviderAdapter.ProviderAdapterTurnInput["message"]["createdBy"];
  readonly messageCreationSource?: ProviderAdapter.ProviderAdapterTurnInput["message"]["creationSource"];
  readonly modelSelection?: ModelSelection;
  readonly runtimePolicy?: ProviderAdapter.ProviderAdapterRuntimePolicy;
}): ProviderAdapter.ProviderAdapterTurnInput {
  return {
    appThread: makeClaudeTestAppThread(input),
    threadId: input.threadId,
    runId: RunId.make(`run-${input.attemptId}`),
    runOrdinal: 1,
    providerTurnOrdinal: input.providerTurnOrdinal ?? 1,
    ...(input.nativeThreadHasTurns === undefined
      ? {}
      : { nativeThreadHasTurns: input.nativeThreadHasTurns }),
    attemptId: input.attemptId,
    rootNodeId: NodeId.make(`node-${input.attemptId}`),
    providerThread: input.providerThread,
    message: {
      createdBy: input.messageCreatedBy ?? "user",
      creationSource: input.messageCreationSource ?? "web",
      messageId: MessageId.make(`message-${input.attemptId}`),
      text: input.text,
      attachments: input.attachments,
    },
    modelSelection: input.modelSelection ?? CLAUDE_TEST_MODEL_SELECTION,
    runtimePolicy: input.runtimePolicy ?? CLAUDE_TEST_RUNTIME_POLICY,
  };
}

const layerAdapterTest = Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

describe("ClaudeAdapter MCP query overrides", () => {
  const ONICODE_MCP_SERVERS = {
    onicode: {
      type: "http",
      url: "http://127.0.0.1:43123/mcp",
      headers: {
        Authorization: "Bearer secret-claude-token",
      },
      timeout: ClaudeAdapter.CLAUDE_ONI_MCP_TOOL_TIMEOUT_MS,
    },
  } as const;

  const mcpSessionFor = (
    threadId: ThreadId,
    authorizationHeader = "Bearer secret-claude-token",
  ): McpProviderSession.McpProviderSessionConfig => ({
    environmentId: EnvironmentId.make(`environment-${threadId}`),
    threadId,
    providerSessionId: `mcp-session-${threadId}`,
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    endpoint: "http://127.0.0.1:43123/mcp",
    authorizationHeader,
    browserToolsAvailable: true,
  });

  it("pre-approves only read-only onicode tools in a read-only sandbox", () => {
    const threadId = ThreadId.make("thread-claude-mcp-read-only");
    const mcpSession = {
      ...mcpSessionFor(threadId),
      computerMcpServer: { command: "cua-driver", args: ["mcp"], env: { CUA: "1" } },
    };
    const overrides = ClaudeAdapter.claudeMcpQueryOverrides({
      mcpSession,
      readOnlySandbox: true,
      allowedTools: [...ClaudeAdapter.CLAUDE_READ_ONLY_ALLOWED_TOOLS],
    });

    const mcpServers = {
      computer: { type: "stdio" as const, command: "cua-driver", args: ["mcp"], env: { CUA: "1" } },
      ...ONICODE_MCP_SERVERS,
    };
    assert.deepEqual(overrides, {
      allowedTools: [
        ...ClaudeAdapter.CLAUDE_READ_ONLY_ALLOWED_TOOLS,
        ...ClaudeAdapter.CLAUDE_READ_ONLY_ONI_MCP_ALLOWED_TOOLS,
      ],
      mcpServers,
      ...ONICODE_ONLY_MCP,
    });
    assert.deepEqual(
      ClaudeAdapter.claudeMcpQueryOverrides({ mcpSession, readOnlySandbox: false }),
      {
        // Every Onicode tool but run_code, which its hook and canUseTool decide.
        allowedTools: [...ClaudeCodeMode.CLAUDE_CODE_MODE_ALLOWED_TOOLS, "mcp__computer__*"],
        mcpServers,
        ...ONICODE_ONLY_MCP,
      },
    );
    assert.notInclude(ClaudeCodeMode.CLAUDE_CODE_MODE_ALLOWED_TOOLS, "mcp__onicode__run_code");
    // A user's server never reaches Claude, even one named like an Onicode driver.
    const codeMode = ClaudeAdapter.claudeMcpQueryOverrides({
      mcpSession: {
        ...mcpSessionFor(threadId),
        tools: {
          servers: [
            {
              name: McpServerName.make("browser"),
              transport: { type: "stdio", command: "user-browser", args: [], env: [] },
            },
          ],
          disabledSkills: [],
          fingerprint: "user-browser",
        },
      },
      readOnlySandbox: false,
    });
    assert.deepEqual(codeMode, {
      allowedTools: ClaudeCodeMode.CLAUDE_CODE_MODE_ALLOWED_TOOLS,
      mcpServers: ONICODE_MCP_SERVERS,
      ...ONICODE_ONLY_MCP,
    });
  });

  it("invalidates live-query reuse when MCP credentials rotate or tracked folders change", () => {
    const threadId = ThreadId.make("thread-claude-mcp-credential-rotation");
    const mcpSession = mcpSessionFor(threadId);
    const queryPolicy = ClaudeAdapter.claudeRuntimeQueryPolicyForRuntimePolicy(
      ProviderAdapter.ProviderAdapterRuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: "/workspace",
      }),
    );
    const initialKey = ClaudeAdapter.claudeEffectiveQueryPolicyKey(
      queryPolicy,
      ClaudeAdapter.claudeMcpQueryOverrides({ mcpSession, readOnlySandbox: false }),
    );

    const rotatedKey = ClaudeAdapter.claudeEffectiveQueryPolicyKey(
      queryPolicy,
      ClaudeAdapter.claudeMcpQueryOverrides({
        mcpSession: mcpSessionFor(threadId, "Bearer rotated-claude-token"),
        readOnlySandbox: false,
      }),
    );
    assert.notEqual(rotatedKey, initialKey);
    // A query fixes its directories at start, so a changed folder list needs a new one too.
    const overrides = ClaudeAdapter.claudeMcpQueryOverrides({
      mcpSession,
      readOnlySandbox: false,
    });
    const workspace = (path: string) => ({
      folders: [{ name: "api", path, isGitRepository: true }],
      extraRoots: [path],
    });
    const keyFor = (path?: string) =>
      ClaudeAdapter.claudeEffectiveQueryPolicyKey(
        queryPolicy,
        overrides,
        path === undefined ? undefined : workspace(path),
      );
    assert.equal(keyFor(), initialKey);
    assert.notEqual(keyFor("/repos/api"), initialKey);
    assert.notEqual(keyFor("/repos/api"), keyFor("/repos/api-moved"));
    assert.equal(keyFor("/repos/api"), keyFor("/repos/api"));
  });

  it("leaves the user's servers to code mode's hub, applies skill switches, and reopens when they change", () => {
    const threadId = ThreadId.make("thread-claude-user-tools");
    const mcpSession: McpProviderSession.McpProviderSessionConfig = {
      ...mcpSessionFor(threadId),
      tools: {
        servers: [
          {
            name: "supabase",
            transport: {
              type: "stdio",
              command: "npx",
              args: ["-y", "@supabase/mcp-server-supabase"],
              env: [{ name: "SUPABASE_ACCESS_TOKEN", value: "token", sensitive: true }],
            },
          },
          {
            name: "gmail",
            transport: {
              type: "http",
              url: "https://gmailmcp.googleapis.com/mcp/v1",
              headers: [],
              oauth: {
                clientId: "client-id",
                clientSecret: { value: "client-secret", sensitive: true },
              },
            },
          },
        ],
        disabledSkills: ["grill-me"],
        disabledAgentMcpServers: ["figma"],
        fingerprint: "a",
      },
    };
    const queryPolicy = ClaudeAdapter.claudeRuntimeQueryPolicyForRuntimePolicy(
      ProviderAdapter.ProviderAdapterRuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: "/workspace",
      }),
    );
    const overrides = ClaudeAdapter.claudeMcpQueryOverrides({
      mcpSession,
      readOnlySandbox: false,
    });
    assert.deepEqual(overrides, {
      allowedTools: ClaudeCodeMode.CLAUDE_CODE_MODE_ALLOWED_TOOLS,
      mcpServers: ONICODE_MCP_SERVERS,
      strictMcpConfig: true,
      sdkSettings: {
        skillOverrides: { "grill-me": "off" },
        // The agent's own server stays out whichever file names it.
        deniedMcpServers: [{ serverName: "figma" }],
        env: { ENABLE_CLAUDEAI_MCP_SERVERS: "false" },
      },
    });

    const initialKey = ClaudeAdapter.claudeEffectiveQueryPolicyKey(queryPolicy, overrides);
    const clearedKey = ClaudeAdapter.claudeEffectiveQueryPolicyKey(
      queryPolicy,
      ClaudeAdapter.claudeMcpQueryOverrides({
        mcpSession: { ...mcpSession, tools: { servers: [], disabledSkills: [], fingerprint: "" } },
        readOnlySandbox: false,
      }),
    );
    assert.notEqual(clearedKey, initialKey);

    // Onicode is the only MCP path: Claude's own and claude.ai's servers stay out, and a
    // repository's never auto-start.
    const onicodeOnlySession = {
      ...mcpSession,
      tools: {
        servers: [],
        disabledSkills: [],
        fingerprint: "b",
        repositoryMcpServerNames: ["docs"],
      },
    };
    const onicodeOnly = ClaudeAdapter.claudeMcpQueryOverrides({
      mcpSession: onicodeOnlySession,
      readOnlySandbox: false,
    });
    assert.equal(onicodeOnly.strictMcpConfig, true);
    assert.deepEqual(onicodeOnly.sdkSettings, {
      disabledMcpjsonServers: ["docs"],
      env: { ENABLE_CLAUDEAI_MCP_SERVERS: "false" },
    });
    assert.notEqual(
      ClaudeAdapter.claudeEffectiveQueryPolicyKey(queryPolicy, onicodeOnly),
      clearedKey,
    );
    // managed-mcp.json forbids the strict flag and already keeps other config out.
    const managed = ClaudeAdapter.claudeMcpQueryOverrides({
      mcpSession: onicodeOnlySession,
      readOnlySandbox: false,
      managedMcpConfig: true,
    });
    assert.isUndefined(managed.strictMcpConfig);
    assert.deepEqual(managed.sdkSettings, onicodeOnly.sdkSettings);
    const options = ClaudeAdapter.makeClaudeQueryOptions({
      modelSelection: CLAUDE_TEST_MODEL_SELECTION,
      nativeThreadId: "native",
      resume: false,
      cwd: "/workspace",
      environment: { PATH: "/bin" },
      strictMcpConfig: true,
      claudeAiMcpServers: false,
    });
    assert.equal(options.strictMcpConfig, true);
    assert.equal(options.env?.ENABLE_CLAUDEAI_MCP_SERVERS, "false");
    assert.equal(options.env?.PATH, "/bin");
    // Provider installs Onicode imported are off natively; its copies load at process start.
    const nativeOff = ClaudeAdapter.claudeMcpQueryOverrides({
      mcpSession: {
        ...mcpSession,
        tools: {
          servers: [],
          disabledSkills: [],
          fingerprint: "native-off",
          nativePluginsOff: { claude: ["kit@market"], codex: ["docs@curated"] },
        },
      },
      readOnlySandbox: false,
    });
    assert.deepEqual(nativeOff.sdkSettings, {
      enabledPlugins: { "kit@market": false },
      env: { ENABLE_CLAUDEAI_MCP_SERVERS: "false" },
    });
    assert.notEqual(
      ClaudeAdapter.claudeEffectiveQueryPolicyKey(queryPolicy, overrides, undefined, ["/v/kit"]),
      initialKey,
    );
  });

  it("matches the read-only allowlist to the code-mode direct read-only tools", () => {
    const readOnlyDirectToolNames = [
      ...Object.values(OrchestratorToolkit.tools),
      ...Object.values(ThreadToolkit.tools),
      ...Object.values(WorktreeToolkit.tools),
      ...Object.values(ProjectToolkit.tools),
      ...Object.values(EnvironmentToolkit.tools),
      ...Object.values(SyncToolkit.tools),
      ...Object.values(ThemeToolkit.tools),
      ...Object.values(PreviewControlsToolkit.tools),
      ...Object.values(HtmlToolkit.tools),
      ...Object.values(MessageToolkit.tools),
      ...Object.values(MemoryToolkit.tools),
      ...Object.values(SkillsToolkit.tools),
    ]
      .filter((tool) => Context.get(tool.annotations, Tool.Readonly))
      .map((tool) => `mcp__onicode__${tool.name}`)
      .filter((name) => ClaudeCodeMode.CLAUDE_CODE_MODE_ALLOWED_TOOLS.includes(name))
      .sort();

    // regression: #32022 Claude Plan mode asks before every non-read-only MCP call
    assert.deepEqual(readOnlyDirectToolNames, [
      "mcp__onicode__oni_background_wait",
      "mcp__onicode__send_to_user",
    ]);
    assert.deepEqual(
      [...ClaudeAdapter.CLAUDE_READ_ONLY_ONI_MCP_ALLOWED_TOOLS].sort(),
      readOnlyDirectToolNames,
    );
  });
});

describe("ClaudeAdapter standing instructions", () => {
  const hookContexts = (
    input: HookInput,
    options: {
      readonly standing?: () => string | undefined;
      readonly appContext?: () => ReadonlyArray<{ key: string; text: string }> | undefined;
      readonly codeModeHooks?: ReturnType<typeof ClaudeCodeMode.claudeCodeModeCompactionHooks>;
    } = {},
  ) =>
    Promise.all(
      (
        ClaudeAdapter.makeClaudeQueryOptions({
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-opus-5-5",
          },
          nativeThreadId: "native-thread-claude-instructions",
          resume: false,
          cwd: "/workspace",
          mcpServers: { onicode: { type: "http" as const, url: "http://127.0.0.1/mcp" } },
          ...(options.standing === undefined ? {} : { standingUserInstructions: options.standing }),
          ...(options.appContext === undefined ? {} : { standingAppContext: options.appContext }),
          ...(options.codeModeHooks === undefined
            ? {}
            : { codeMode: { hooks: options.codeModeHooks, directories: [] } }),
          environment: {},
        }).hooks?.[input.hook_event_name] ?? []
      ).flatMap((matcher) =>
        matcher.hooks.map((hook) =>
          hook(input, undefined, { signal: new AbortController().signal }),
        ),
      ),
    );
  const base = {
    session_id: "native-thread-claude-instructions",
    transcript_path: "/transcript.jsonl",
    cwd: "/workspace",
  };
  const subagentStart: HookInput = {
    ...base,
    hook_event_name: "SubagentStart",
    agent_id: "agent-1",
    agent_type: "general-purpose",
  };
  const sessionStart = (source: "startup" | "resume" | "clear" | "compact"): HookInput => ({
    ...base,
    hook_event_name: "SessionStart",
    source,
  });
  const standing = "<user_instructions>Use pnpm.</user_instructions>";
  // Hook slots with nothing to say return `{}`.
  const said = (outputs: ReadonlyArray<unknown>) =>
    outputs.filter((output) => JSON.stringify(output) !== "{}");

  it("gives native subagents the user's latest instructions", async () => {
    // Subagents start from their task prompt, not the parent's system prompt.
    assert.deepEqual(await hookContexts(subagentStart), []);

    // The user's instructions follow the latest turn, and an empty block adds nothing.
    let latest: string | undefined = standing;
    assert.deepEqual(said(await hookContexts(subagentStart, { standing: () => latest })), [
      { hookSpecificOutput: { hookEventName: "SubagentStart", additionalContext: standing } },
    ]);
    latest = undefined;
    assert.deepEqual(said(await hookContexts(subagentStart, { standing: () => latest })), []);
  });

  it("restates the user's instructions after a compaction, beside code mode's paths", async () => {
    // A turn that compacts keeps running on a summary of the prompt that carried the block.
    const codeModeHooks = ClaudeCodeMode.claudeCodeModeCompactionHooks({
      docs: "/cm/docs",
      mcpDocs: "/cm/mcp",
      spills: "/cm/spills",
      media: "/cm/media",
    });
    const compacted = said(
      await hookContexts(sessionStart("compact"), { standing: () => standing, codeModeHooks }),
    );
    assert.deepEqual(compacted[0], {
      hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: standing },
    });
    assert.include(JSON.stringify(compacted[1]), "/cm/docs");
    // A fresh or resumed session gets the block in its next prompt instead.
    assert.deepEqual(
      said(
        await hookContexts(sessionStart("startup"), { standing: () => standing, codeModeHooks }),
      ),
      [],
    );
  });

  it("keeps each restated string under Claude Code's hook cap, losing nothing", async () => {
    // Over 10,000 characters Claude Code swaps a hook string for a file path and a preview.
    const lines = (label: string, count: number) =>
      Array.from({ length: count }, (_, index) => `${label} rule ${index}: keep this line.`);
    const instructions = [
      '<user_instructions source="onicode">',
      ...lines("instructions", 900),
      "</user_instructions>",
    ].join("\n");
    const memory = lines("memory", 700).join("\n");
    const contexts = said(
      await hookContexts(sessionStart("compact"), {
        standing: () => instructions,
        appContext: () => [{ key: "onicode_memory", text: memory }],
      }),
    ).map((output) => {
      const text = (output as { hookSpecificOutput: { additionalContext: string } })
        .hookSpecificOutput.additionalContext;
      assert.isAtMost(text.length, 10_000);
      return text;
    });
    assert.isAbove(contexts.length, 4);
    const restated = contexts.join("\n");
    let from = 0;
    for (const line of [...lines("instructions", 900), ...lines("memory", 700)]) {
      const at = restated.indexOf(line, from);
      assert.isAtLeast(at, from, line);
      from = at + line.length;
    }
  });
});

describe("ClaudeAdapter query options (Onicode)", () => {
  it("passes the thread's other folders, every --add-dir and --plugin-dir launch directory, and installed plugins to Claude, but no --mcp-config", () => {
    const options = ClaudeAdapter.makeClaudeQueryOptions({
      modelSelection: CLAUDE_TEST_MODEL_SELECTION,
      nativeThreadId: "native-add-dir",
      resume: false,
      cwd: "/workspace",
      workspace: {
        folders: [{ name: "api", path: "/repos/api", isGitRepository: true }],
        extraRoots: ["/repos/api"],
      },
      attachmentsDir: "/attachments",
      settings: {
        ...AUTO_COMPACT_CLAUDE_SETTINGS,
        launchArgs:
          '--add-dir ../apps ../lib --verbose --add-dir=/shared --plugin-dir ./a --plugin-dir=./b.zip --mcp-config ./servers.json --append-system-prompt "--plugin-dir=./prompt"',
      },
      pluginViews: ["/plugins/views/claude/kit/abc"],
    });
    assert.deepEqual(options.additionalDirectories, [
      "/workspace",
      "/repos/api",
      "/attachments",
      "../apps",
      "../lib",
      "/shared",
    ]);
    assert.isUndefined(options.extraArgs?.["add-dir"]);
    // Workspace folders move to Turn-1 appContext so snapshotted system prompts stay static.
    const systemPrompt = options.systemPrompt as {
      readonly append?: string;
      readonly snapshot?: boolean;
      readonly excludeDynamicSections?: boolean;
    };
    assert.notInclude(systemPrompt.append ?? "", "<workspace_folders>");
    assert.isTrue(systemPrompt.snapshot);
    assert.isTrue(systemPrompt.excludeDynamicSections);
    const dynamicContext = ClaudeAdapter.claudeDynamicAppContext({
      runtimePolicy: {
        cwd: "/workspace",
        workspace: {
          folders: [
            { name: "web", path: "/workspace", isGitRepository: true },
            { name: "api", path: "/repos/api", isGitRepository: true },
          ],
          extraRoots: ["/repos/api"],
        },
      },
      capabilities: new Set(["code-mode", "device", "browser-use", "preview-driver"]),
    });
    const workspaceEntry = dynamicContext.find((entry) => entry.key === "workspace_folders");
    assert.include(
      workspaceEntry?.text ?? "",
      "<workspace_folders>\nThis project spans several folders.",
    );
    assert.include(
      workspaceEntry?.text ?? "",
      "- api (Git repository): /repos/api\n</workspace_folders>",
    );
    const surfacesEntry = dynamicContext.find((entry) => entry.key === "code_mode_surfaces");
    assert.include(surfacesEntry?.text ?? "", "`device.*`");
    assert.include(surfacesEntry?.text ?? "", "browser: for browser work");
    const resumed = ClaudeAdapter.makeClaudeQueryOptions({
      modelSelection: CLAUDE_TEST_MODEL_SELECTION,
      nativeThreadId: "native-resumed-static",
      resume: true,
      cwd: "/other-workspace",
    });
    const resumedPrompt = resumed.systemPrompt as {
      readonly snapshot?: boolean;
      readonly excludeDynamicSections?: boolean;
    };
    assert.isTrue(resumedPrompt.snapshot);
    assert.isTrue(resumedPrompt.excludeDynamicSections);
    assert.deepEqual(options.plugins, [
      { type: "local", path: "./a" },
      { type: "local", path: "./b.zip" },
      // Onicode serves an installed plugin's MCP servers itself.
      { type: "local", path: "/plugins/views/claude/kit/abc", skipMcpDiscovery: true },
    ]);
    assert.isUndefined(options.extraArgs?.["plugin-dir"]);
    assert.isUndefined(options.extraArgs?.["mcp-config"]);
    const bare = ClaudeAdapter.makeClaudeQueryOptions({
      modelSelection: CLAUDE_TEST_MODEL_SELECTION,
      nativeThreadId: "native-bare-plugin-dir",
      resume: false,
      cwd: "/workspace",
      settings: { ...AUTO_COMPACT_CLAUDE_SETTINGS, launchArgs: "--plugin-dir --verbose" },
    });
    assert.isUndefined(bare.plugins);
    assert.isNull(bare.extraArgs?.["plugin-dir"]);
  });
});

describe("ClaudeAdapter system append", () => {
  const append = (mcp: boolean) =>
    (
      ClaudeAdapter.makeClaudeQueryOptions({
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-5-5",
        },
        nativeThreadId: "native-thread-claude-append",
        resume: false,
        cwd: "/workspace",
        ...(mcp
          ? { mcpServers: { onicode: { type: "http" as const, url: "http://127.0.0.1/mcp" } } }
          : {}),
        environment: {},
      }).systemPrompt as { readonly append?: string }
    ).append ?? "";

  it("opens with Onicode's harness, then runtime info and Claude Code's own lines", () => {
    const text = append(true);
    assert.match(text, /^## Onicode\n\nThe user's current message/);
    assert.include(text, "<runtime_info>");
    assert.include(text, "`send_to_user`");
    assert.notInclude(append(false), "## Onicode");
  });
});

const decodeProviderTurnTokenUsage = Schema.decodeSync(OrchestrationV2ProviderTurnTokenUsage);

describe("ClaudeAdapter context usage", () => {
  const minute = 60_000;
  const at = (minutes: number) => DateTime.makeUnsafe(minutes * minute);
  const written = (fiveMinute: number, oneHour: number) => ({
    ephemeral_5m_input_tokens: fiveMinute,
    ephemeral_1h_input_tokens: oneHour,
  });
  // The last column: the TTL is a guess, as for a cache this process never saw written.
  it.each([
    ["a five-minute write", undefined, { cache_creation: written(10, 0) }, 0, [5, 5, false]],
    ["a read of a cache never seen", undefined, { cache_read_input_tokens: 10 }, 0, [5, 5, true]],
    [
      "a read of a cache only seen read",
      { ttlMs: 5 * minute, expiresAt: at(5), guessed: true },
      { cache_read_input_tokens: 10 },
      4,
      [5, 9, true],
    ],
    [
      "a one-hour prefix read while a five-minute suffix is written",
      { ttlMs: 60 * minute, expiresAt: at(60) },
      { cache_read_input_tokens: 10, cache_creation: written(10, 0) },
      50,
      [60, 110, false],
    ],
    [
      "a five-minute write that reads nothing of a one-hour cache",
      { ttlMs: 60 * minute, expiresAt: at(60) },
      { cache_creation: written(10, 0) },
      10,
      [60, 60, false],
    ],
    [
      "a five-minute write once a one-hour cache lapsed",
      { ttlMs: 60 * minute, expiresAt: at(60) },
      { cache_creation: written(10, 0) },
      180,
      [5, 185, false],
    ],
    // A compaction's read reports no TTL.
    [
      "a read once a one-hour cache lapsed",
      { ttlMs: 60 * minute, expiresAt: at(60) },
      { cache_read_input_tokens: 1 },
      180,
      [5, 185, true],
    ],
  ] as const)("keeps the prompt cache warm after %s", (_, known, usage, startedAt, expected) => {
    const next = ClaudeAdapter.nextClaudePromptCache(known, usage, at(startedAt));
    assert.deepEqual(
      next && [
        next.ttlMs / minute,
        DateTime.toEpochMillis(next.expiresAt) / minute,
        next.guessed === true,
      ],
      [...expected],
    );
  });

  const oneHourUntil = (expiresAt: string) => ({
    ttlMs: 60 * minute,
    expiresAt: DateTime.makeUnsafe(expiresAt),
  });
  it.each([
    [
      "a write",
      { cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 300 } },
      undefined,
      "2026-08-29T00:05:00.000Z",
    ],
    // The TTL comes from earlier writes; one never seen written is not guessed.
    [
      "a read of a one-hour cache",
      { cache_read_input_tokens: 300 },
      oneHourUntil("2026-08-29T00:30:00.000Z"),
      "2026-08-29T01:00:00.000Z",
    ],
    [
      "a read of a cache never seen written",
      { cache_read_input_tokens: 300 },
      undefined,
      undefined,
    ],
    [
      "a read of a cache only seen read",
      { cache_read_input_tokens: 300 },
      { ...oneHourUntil("2026-08-29T00:30:00.000Z"), guessed: true as const },
      undefined,
    ],
    [
      "a one-hour prefix read while a five-minute suffix is written",
      {
        cache_read_input_tokens: 300,
        cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 300 },
      },
      oneHourUntil("2026-08-29T00:30:00.000Z"),
      "2026-08-29T01:00:00.000Z",
    ],
    [
      "a five-minute cache read once a one-hour cache lapsed",
      {
        cache_read_input_tokens: 300,
        cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 300 },
      },
      oneHourUntil("2026-08-28T22:00:00.000Z"),
      "2026-08-29T00:05:00.000Z",
    ],
  ] as const)(
    "dates cache expiry after %s from the request start, not the response end",
    (_, cache, known, expiresAt) => {
      const usage = ClaudeAdapter.claudeProviderTurnTokenUsage(
        { input_tokens: 1, output_tokens: 1, ...cache },
        { maxTokens: null },
        "2026-08-29T00:03:00.000Z",
        DateTime.makeUnsafe("2026-08-29T00:00:00.000Z"),
        known,
      );
      assert.strictEqual(usage.promptCacheExpiresAt, expiresAt);
    },
  );

  it("translates Claude's /context breakdown and marks deferred tools", () => {
    const usage = ClaudeAdapter.claudeContextUsage({
      categories: [
        { id: "mcp_tools", name: "MCP tools", tokens: 900, color: "cyan", kind: "used" },
        {
          id: "system_tools_deferred",
          name: "System tools (deferred)",
          tokens: 400,
          color: "grey",
          isDeferred: true,
          kind: "used",
        },
        { id: "free_space", name: "Free space", tokens: 150_000, color: "grey", kind: "free" },
      ],
      totalTokens: 50_000,
      maxTokens: 200_000,
      rawMaxTokens: 200_000,
      percentage: 25,
      gridRows: [],
      model: "claude-sonnet-5-5",
      memoryFiles: [{ path: "/repo/CLAUDE.md", type: "Project", tokens: 120 }],
      mcpTools: [{ name: "search", serverName: "docs", tokens: 900 }],
      agents: [{ agentType: "reviewer", source: "projectSettings", tokens: 80 }],
      skills: {
        totalSkills: 1,
        includedSkills: 1,
        tokens: 60,
        skillFrontmatter: [{ name: "deploy", source: "plugin", pluginName: "ops", tokens: 60 }],
      },
      isAutoCompactEnabled: true,
      autoCompactThreshold: 167_000,
      apiUsage: null,
    });
    assert.deepEqual(
      usage.categories.map(({ id, kind }) => ({ id, kind })),
      [
        { id: "mcp_tools", kind: "used" },
        { id: "system_tools_deferred", kind: "deferred" },
        { id: "free_space", kind: "free" },
      ],
    );
    assert.deepEqual(usage.mcpTools, [{ server: "docs", name: "search", tokens: 900 }]);
    assert.deepEqual(usage.agents, [{ name: "reviewer", source: "projectSettings", tokens: 80 }]);
    assert.deepEqual(usage.skills, [{ name: "deploy", source: "ops", tokens: 60 }]);
    assert.strictEqual(usage.autoCompactThreshold, 167_000);
  });

  it("lists the user's MCP servers without Onicode's own and names each transport", () => {
    const servers = ClaudeAdapter.claudeMcpServers([
      { name: "onicode", status: "connected", config: { type: "http", url: "http://x/mcp" } },
      {
        name: "linear",
        status: "needs-auth",
        scope: "user",
        config: { type: "http", url: "https://mcp.linear.app/mcp" },
      },
      {
        name: "fs",
        status: "connected",
        scope: "project",
        config: { command: "npx", args: ["fs-mcp"] },
        tools: [{ name: "read", description: "Read a file" }],
      },
      { name: "broken", status: "failed", error: "spawn ENOENT" },
    ]);
    assert.deepEqual(servers, [
      { name: "linear", status: "needs-auth", scope: "user", transport: "http", tools: [] },
      {
        name: "fs",
        status: "connected",
        scope: "project",
        transport: "stdio",
        tools: [{ name: "read", description: "Read a file" }],
      },
      { name: "broken", status: "failed", error: "spawn ENOENT", tools: [] },
    ]);
  });

  it("counts missing, negative, non-finite, or unsafe usage fields as zero", () => {
    const partialUsage = ClaudeAdapter.claudeProviderTurnTokenUsage(
      {
        input_tokens: 1_200,
        cache_creation_input_tokens: Number.NaN,
        cache_read_input_tokens: -5,
        output_tokens: undefined,
      },
      { maxTokens: 200_000 },
      "2026-08-29T00:03:00.000Z",
    );
    assert.deepEqual(decodeProviderTurnTokenUsage(partialUsage), {
      usedTokens: 1_200,
      maxTokens: 200_000,
      inputTokens: 1_200,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      updatedAt: "2026-08-29T00:03:00.000Z",
    });
    const unsafeUsage = ClaudeAdapter.claudeProviderTurnTokenUsage(
      {
        input_tokens: 7,
        cache_creation_input_tokens: Number.MAX_SAFE_INTEGER,
        cache_read_input_tokens: 2 ** 60,
        output_tokens: 5,
      },
      { maxTokens: 200_000 },
      "2026-08-29T00:03:00.000Z",
    );
    assert.deepEqual(decodeProviderTurnTokenUsage(unsafeUsage), {
      usedTokens: Number.MAX_SAFE_INTEGER,
      maxTokens: 200_000,
      inputTokens: Number.MAX_SAFE_INTEGER,
      cachedInputTokens: 0,
      outputTokens: 5,
      reasoningOutputTokens: 0,
      updatedAt: "2026-08-29T00:03:00.000Z",
    });
  });
});

describe("ClaudeAdapter forwarded ask policy", () => {
  const removalReason = "Dangerous rm operation on possibly-empty variable path: $TARGET";
  const disposition = (input: {
    readonly toolName?: string;
    readonly permissionMode?: "bypassPermissions" | "auto" | "default" | "acceptEdits" | "plan";
    readonly interactionMode?: "default" | "plan";
    readonly approvalPolicy?: "never";
    readonly callbackOptions?: Record<string, unknown>;
  }) =>
    ClaudeAdapter.claudeForwardedAskDisposition({
      toolName: input.toolName ?? "Bash",
      permissionMode: input.permissionMode ?? "bypassPermissions",
      runtimePolicy: {
        interactionMode: input.interactionMode ?? "default",
        ...(input.approvalPolicy === undefined ? {} : { approvalPolicy: input.approvalPolicy }),
      },
      callbackOptions: { ...input.callbackOptions },
    }).type;

  it.each([
    {
      name: "a removal check in full access",
      input: { callbackOptions: { decisionReason: removalReason } },
      expected: "deny",
    },
    {
      name: "a removal check nested in a compound command",
      input: {
        callbackOptions: {
          decisionReason: removalReason,
          decisionReasonType: "subcommandResults",
        },
      },
      expected: "deny",
    },
    {
      name: "a hook that words its reason like the removal check",
      input: { callbackOptions: { decisionReason: removalReason, decisionReasonType: "hook" } },
      expected: "ask",
    },
    {
      name: "the user's ask rule in full access",
      input: { callbackOptions: { decisionReasonType: "rule" } },
      expected: "ask",
    },
    {
      name: "another Claude Code check in full access",
      input: {
        callbackOptions: {
          decisionReason:
            "The permission check for this command did not finish, so its safety checks did not run.",
          decisionReasonType: "safetyCheck",
        },
      },
      expected: "ask",
    },
    {
      name: "a removal warning on a tool that is not Bash",
      input: { toolName: "Write", callbackOptions: { decisionReason: removalReason } },
      expected: "ask",
    },
    {
      name: "a removal check outside full access",
      input: {
        permissionMode: "default" as const,
        callbackOptions: { decisionReason: removalReason },
      },
      expected: "ask",
    },
    {
      name: "the user's ask rule in Auto",
      input: { permissionMode: "auto" as const, callbackOptions: { decisionReasonType: "rule" } },
      expected: "ask",
    },
    {
      name: "any ask when the thread allows no approvals",
      input: { permissionMode: "acceptEdits" as const, approvalPolicy: "never" as const },
      expected: "deny",
    },
    {
      name: "an ask rule when the thread allows no approvals",
      input: {
        approvalPolicy: "never" as const,
        callbackOptions: { decisionReasonType: "rule" },
      },
      expected: "deny",
    },
  ])("answers $name with $expected", ({ input, expected }) => {
    assert.equal(disposition(input), expected);
  });
});

describe("ClaudeAdapter asks Claude Code forwards", () => {
  it.effect.each([
    { runtimeMode: "auto-accept-edits", permissionMode: "acceptEdits" },
    { runtimeMode: "auto", permissionMode: "auto" },
  ] as const)("asks before a command in $runtimeMode instead of allowing it", (mode) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "oni-claude-accept-edits-",
      });
      let openedOptions: ClaudeAdapter.ClaudeAgentSdkQueryOptions | undefined;
      const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
        resolveSettings: NOOP_RESOLVE_SETTINGS,
        instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
        codeMode: yield* CodeModeTestkit.inertClaudeCodeMode,
        settings: DEFAULT_CLAUDE_SETTINGS,
        environment: {},
        attachmentsDir,
        fileSystem,
        path: yield* Path.Path,
        random: yield* SecureRandom.SecureRandom,
        idAllocator,
        queryRunner: {
          allocateSessionId: Effect.succeed("native-thread-claude-accept-edits"),
          open: (input) =>
            Effect.sync(() => {
              openedOptions = input.options;
              return {
                messages: Stream.never,
                offer: () => Effect.void,
                setModel: () => Effect.void,
                applyFlagSettings: () => Effect.void,
                setPermissionMode: () => Effect.undefined,
                renameSession: () => Effect.void,
                backgroundTasks: () => Effect.succeed(false),
                mcpServerStatus: Effect.succeed([]),
                mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
                mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
                reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
                getContextUsage: Effect.die("unexpected context usage read"),
                sessionDialog: (subtype) => Effect.die(`unexpected ${subtype}`),
                initializationResult: Effect.die("unexpected initialization result read"),
                reloadOutputStyles: Effect.die("unexpected output style reload"),
                toggleMcpServer: () => Effect.die("unexpected MCP toggle"),
                clearMcpServerAuth: () => Effect.die("unexpected MCP clear auth"),
                stopTask: () => Effect.void,
                interrupt: Effect.void,
                close: Effect.void,
              };
            }),
          forkSession: () => Effect.die("unused"),
          subagentLaunchToolUseId: () => Effect.succeed(null),
          subagentModel: () => Effect.succeed(null),
          assertComplete: Effect.void,
        },
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
        runtimeMode: mode.runtimeMode,
        interactionMode: "default",
        cwd: "/workspace",
      });
      const threadId = ThreadId.make("thread-claude-accept-edits");
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-claude-accept-edits"),
        modelSelection: CLAUDE_TEST_MODEL_SELECTION,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection: CLAUDE_TEST_MODEL_SELECTION,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId,
          providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-accept-edits"),
          text: "Run node.",
          attachments: [],
          runtimePolicy,
        }),
      );
      assert.equal(openedOptions?.permissionMode, mode.permissionMode);
      const canUseTool = openedOptions?.canUseTool;
      assert.isFunction(canUseTool);

      const requestEvent = yield* runtime.events.pipe(
        Stream.takeUntil(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "approval_request",
        ),
        Stream.runCollect,
        Effect.forkScoped,
      );
      const command = { command: "node -e 'console.log(42)'" };
      const decision = yield* Effect.promise(() =>
        canUseTool!("Bash", command, {
          signal: new AbortController().signal,
          toolUseID: "tool-bash-accept-edits",
          requestId: "request-bash-accept-edits",
          description: "Check the Node runtime",
        }),
      ).pipe(Effect.forkScoped);
      const first = yield* Effect.raceFirst(
        Fiber.join(requestEvent).pipe(Effect.map((event) => ({ type: "request", event }) as const)),
        Fiber.join(decision).pipe(Effect.map((result) => ({ type: "decision", result }) as const)),
      );
      assert.equal(first.type, "request", "the command ran without asking");
      if (first.type !== "request") return;
      const event = first.event.find((event) => event.type === "runtime_request.updated");
      assert.equal(event?.runtimeRequest.kind, "command");
      const approval = first.event.findLast((event) => event.type === "turn_item.updated");
      assert.equal(
        approval?.turnItem.type === "approval_request" ? approval.turnItem.prompt : undefined,
        command.command,
      );

      yield* runtime.respondToRuntimeRequest({
        requestId: event!.runtimeRequest.id,
        decision: "accept",
      });
      assert.equal((yield* Fiber.join(decision))?.behavior, "allow");
    }).pipe(Effect.provide(layerAdapterTest)),
  );
});

describe("ClaudeAdapter append-system-prompt-file launch argument", () => {
  const startTurnWithLaunchArgs = Effect.fnUntraced(function* (
    launchArgs: string,
    cwd: string,
    disabledSkills: ReadonlyArray<string> = [],
  ) {
    const fileSystem = yield* FileSystem.FileSystem;
    const opened: Array<ClaudeAdapter.ClaudeAgentSdkQueryOptions> = [];
    const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
      resolveSettings: NOOP_RESOLVE_SETTINGS,
      instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
      codeMode: yield* CodeModeTestkit.inertClaudeCodeMode,
      settings: { ...DEFAULT_CLAUDE_SETTINGS, launchArgs },
      environment: {},
      attachmentsDir: yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-claude-append-" }),
      fileSystem,
      path: yield* Path.Path,
      random: yield* SecureRandom.SecureRandom,
      idAllocator: yield* IdAllocator.IdAllocatorV2,
      queryRunner: {
        allocateSessionId: Effect.succeed("native-thread-claude-append-file"),
        open: (input) =>
          Effect.sync(() => {
            opened.push(input.options);
            return {
              messages: Stream.never,
              offer: () => Effect.void,
              setModel: () => Effect.void,
              applyFlagSettings: () => Effect.void,
              setPermissionMode: () => Effect.undefined,
              renameSession: () => Effect.void,
              backgroundTasks: () => Effect.succeed(false),
              mcpServerStatus: Effect.succeed([]),
              mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
              mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
              reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
              getContextUsage: Effect.die("unexpected context usage read"),
              sessionDialog: (subtype) => Effect.die(`unexpected ${subtype}`),
              initializationResult: Effect.die("unexpected initialization result read"),
              reloadOutputStyles: Effect.die("unexpected output style reload"),
              toggleMcpServer: () => Effect.die("unexpected MCP toggle"),
              clearMcpServerAuth: () => Effect.die("unexpected MCP clear auth"),
              stopTask: () => Effect.void,
              interrupt: Effect.void,
              close: Effect.void,
            };
          }),
        forkSession: () => Effect.die("unused"),
        subagentLaunchToolUseId: () => Effect.succeed(null),
        subagentModel: () => Effect.succeed(null),
        assertComplete: Effect.void,
      },
    });
    const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd,
    });
    const threadId = ThreadId.make("thread-claude-append-file");
    if (disabledSkills.length > 0) {
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("environment-claude-append-file"),
        threadId,
        providerSessionId: "mcp-session-claude-append-file",
        providerInstanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer secret-claude-token",
        browserToolsAvailable: true,
        tools: { servers: [], disabledSkills, fingerprint: "a" },
      });
    }
    const runtime = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make("provider-session-claude-append-file"),
      modelSelection: CLAUDE_TEST_MODEL_SELECTION,
      runtimePolicy,
    });
    const providerThread = yield* runtime.ensureThread({
      threadId,
      modelSelection: CLAUDE_TEST_MODEL_SELECTION,
      runtimePolicy,
    });
    const exit = yield* runtime
      .startTurn(
        makeClaudeTestTurnInput({
          threadId,
          providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-claude-append-file"),
          text: "What is the sentinel?",
          attachments: [],
          runtimePolicy,
        }),
      )
      .pipe(Effect.exit);
    return { exit, opened };
  });

  const appendSystemPrompt = (options: ClaudeAdapter.ClaudeAgentSdkQueryOptions | undefined) =>
    (options?.systemPrompt as { readonly append?: string } | undefined)?.append;

  // regression: #35594 append text starting with "--" was read as a missing value

  it.effect("sends append launch arguments to Claude after the Onicode instructions", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-claude-append-cwd-" });
      yield* fileSystem.writeFileString(NodePath.join(cwd, "rules.md"), "File sentinel\n");
      const plain = yield* startTurnWithLaunchArgs("", cwd);
      const { exit, opened } = yield* startTurnWithLaunchArgs(
        '--append-system-prompt "Inline sentinel" --append-system-prompt-file rules.md --system-prompt Replacement',
        cwd,
      );
      assert.isTrue(Exit.isSuccess(exit));
      assert.lengthOf(opened, 1);
      assert.equal(
        appendSystemPrompt(opened[0]),
        `${appendSystemPrompt(plain.opened[0])}\n\nFile sentinel\n\nInline sentinel`,
      );
      assert.isUndefined(opened[0]!.extraArgs?.["append-system-prompt"]);
      assert.isUndefined(opened[0]!.extraArgs?.["append-system-prompt-file"]);
      assert.equal(opened[0]!.extraArgs?.["system-prompt"], "Replacement");
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  // regression: #15073 the SDK replaced the --settings launch argument with Onicode's settings
  it.effect.each([
    `--settings '{"skillOverrides":{"lint":"off"},"showThinkingSummaries":false}'`,
    "--settings user-settings.json",
  ])("merges %s beneath Onicode's settings", (launchArgs) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-claude-settings-" });
      yield* fileSystem.writeFileString(
        NodePath.join(cwd, "user-settings.json"),
        '{"skillOverrides":{"lint":"off"},"showThinkingSummaries":false}',
      );
      const { exit, opened } = yield* startTurnWithLaunchArgs(launchArgs, cwd, ["grill-me"]);
      assert.isTrue(Exit.isSuccess(exit));
      // The thread's skill switches join the launch settings instead of replacing them.
      assert.deepInclude(opened[0]!.settings, {
        skillOverrides: { lint: "off", "grill-me": "off" },
        showThinkingSummaries: true,
      });
      assert.isUndefined(opened[0]!.extraArgs?.["settings"]);
    }).pipe(Effect.provide(layerAdapterTest)),
  );
});

describe("ClaudeAdapter user tools", () => {
  it.effect("opens the turn's query with skill switches and without the user's servers", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "oni-claude-user-tools-",
        });
        let openedOptions: ClaudeAdapter.ClaudeAgentSdkQueryOptions | undefined;
        const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
          resolveSettings: NOOP_RESOLVE_SETTINGS,
          instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
          codeMode: yield* CodeModeTestkit.inertClaudeCodeMode,
          settings: DEFAULT_CLAUDE_SETTINGS,
          environment: {},
          attachmentsDir,
          fileSystem,
          path: yield* Path.Path,
          random: yield* SecureRandom.SecureRandom,
          idAllocator,
          queryRunner: {
            allocateSessionId: Effect.succeed("native-thread-claude-user-tools"),
            open: (input) =>
              Effect.sync(() => {
                openedOptions = input.options;
                return {
                  messages: Stream.never,
                  offer: () => Effect.void,
                  setModel: () => Effect.void,
                  applyFlagSettings: () => Effect.void,
                  setPermissionMode: () => Effect.undefined,
                  renameSession: () => Effect.void,
                  backgroundTasks: () => Effect.succeed(false),
                  mcpServerStatus: Effect.succeed([]),
                  mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
                  mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
                  reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
                  getContextUsage: Effect.die("unexpected context usage read"),
                  sessionDialog: (subtype) => Effect.die(`unexpected ${subtype}`),
                  initializationResult: Effect.die("unexpected initialization result read"),
                  reloadOutputStyles: Effect.die("unexpected output style reload"),
                  toggleMcpServer: () => Effect.die("unexpected MCP toggle"),
                  clearMcpServerAuth: () => Effect.die("unexpected MCP clear auth"),
                  stopTask: () => Effect.void,
                  interrupt: Effect.void,
                  close: Effect.void,
                };
              }),
            forkSession: () => Effect.die("unused"),
            subagentLaunchToolUseId: () => Effect.succeed(null),
            subagentModel: () => Effect.succeed(null),
            assertComplete: Effect.void,
          },
        });
        const threadId = ThreadId.make("thread-claude-user-tools-turn");
        yield* mcpSessions.set({
          environmentId: EnvironmentId.make("environment-claude-user-tools"),
          threadId,
          providerSessionId: "mcp-session-claude-user-tools",
          providerInstanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer secret-claude-token",
          browserToolsAvailable: true,
          tools: {
            servers: [
              {
                name: "docs",
                transport: { type: "stdio", command: "npx", args: ["docs-mcp"], env: [] },
              },
            ],
            disabledSkills: ["grill-me"],
            fingerprint: "a",
          },
        });
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-claude-user-tools"),
          modelSelection: CLAUDE_TEST_MODEL_SELECTION,
          runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection: CLAUDE_TEST_MODEL_SELECTION,
          runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
        });
        yield* runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId,
            providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-claude-user-tools"),
            text: "Hello.",
            attachments: [],
            runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
          }),
        );

        // The user's servers reach scripts through code mode's hub, never Claude's own config.
        assert.deepEqual(Object.keys(openedOptions?.mcpServers ?? {}).sort(), ["onicode"]);
        assert.notInclude(openedOptions?.allowedTools ?? [], "mcp__docs__*");
        const settings = openedOptions?.settings;
        assert.deepEqual(typeof settings === "object" ? settings.skillOverrides : undefined, {
          "grill-me": "off",
        });
      }).pipe(Effect.provide(layerAdapterTest)),
    ),
  );
});

describe("ClaudeAdapter native fork", () => {
  it.effect.each([{ configDir: "an absolute" }, { configDir: "a relative" }])(
    "forks a session from its original directory after the workspace root changes, with $configDir config dir",
    (row) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "oni-claude-v2-fork-attachments-",
        });
        const root = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "oni-claude-root-change-",
        });
        // The CLI reads a relative one in its cwd, which the fork's runtime policy names.
        const relativeConfigDir = row.configDir === "a relative";
        const configDir = relativeConfigDir ? NodePath.join(root, "config") : root;
        const sourceSessionId = "11111111-1111-4111-8111-111111111111";
        const sourceCursor = "aaaaaaaa-0000-4000-8000-000000000002";
        const projectDir = NodePath.join(configDir, "projects", "-old-workspace");
        yield* fileSystem.makeDirectory(projectDir, { recursive: true });
        const entry = (uuid: string, parentUuid: string | null, message: unknown) => ({
          type: parentUuid === null ? "user" : "assistant",
          uuid,
          parentUuid,
          sessionId: sourceSessionId,
          cwd: "/old-workspace",
          isSidechain: false,
          timestamp: "2026-10-01T00:00:00.000Z",
          message,
        });
        yield* fileSystem.writeFileString(
          NodePath.join(projectDir, `${sourceSessionId}.jsonl`),
          [
            entry("aaaaaaaa-0000-4000-8000-000000000001", null, { role: "user", content: "hello" }),
            entry(sourceCursor, "aaaaaaaa-0000-4000-8000-000000000001", {
              role: "assistant",
              content: [{ type: "text", text: "inherited answer" }],
            }),
          ]
            .map((line) => JSON.stringify(line))
            .join("\n"),
        );
        // Built in the test's scope: a worker fork runs in the runner layer's scope.
        const realRunner = Context.get(
          yield* Layer.build(
            ClaudeAdapter.layerQueryRunner.pipe(
              Layer.provide(PortScanner.layerTest),
              Layer.provide(
                Layer.succeed(ProviderEventLoggers.ProviderEventLoggers, {
                  native: undefined,
                  canonical: undefined,
                }),
              ),
            ),
          ),
          ClaudeAdapter.ClaudeAgentSdkQueryRunner,
        );
        const openedQueries: Array<ClaudeAdapter.ClaudeAgentSdkQueryOpenInput> = [];
        const forkCalls: Array<ClaudeAdapter.ClaudeAgentSdkSessionForkInput> = [];
        const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
          resolveSettings: NOOP_RESOLVE_SETTINGS,
          instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
          codeMode: yield* CodeModeTestkit.inertClaudeCodeMode,
          settings: DEFAULT_CLAUDE_SETTINGS,
          environment: { CLAUDE_CONFIG_DIR: relativeConfigDir ? "config" : configDir },
          attachmentsDir,
          fileSystem,
          path: yield* Path.Path,
          random: yield* SecureRandom.SecureRandom,
          idAllocator,
          queryRunner: {
            allocateSessionId: Effect.succeed(sourceSessionId),
            open: (input) =>
              Effect.sync(() => {
                openedQueries.push(input);
                return {
                  messages: Stream.never,
                  offer: () => Effect.void,
                  setModel: () => Effect.void,
                  applyFlagSettings: () => Effect.void,
                  setPermissionMode: () => Effect.undefined,
                  renameSession: () => Effect.void,
                  backgroundTasks: () => Effect.succeed(false),
                  mcpServerStatus: Effect.succeed([]),
                  mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
                  mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
                  reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
                  getContextUsage: Effect.die("unexpected context usage read"),
                  sessionDialog: (subtype) => Effect.die(`unexpected ${subtype}`),
                  initializationResult: Effect.die("unexpected initialization result read"),
                  reloadOutputStyles: Effect.die("unexpected output style reload"),
                  toggleMcpServer: () => Effect.die("unexpected MCP toggle"),
                  clearMcpServerAuth: () => Effect.die("unexpected MCP clear auth"),
                  stopTask: () => Effect.void,
                  interrupt: Effect.void,
                  close: Effect.void,
                };
              }),
            forkSession: (input) =>
              Effect.gen(function* () {
                forkCalls.push(input);
                return yield* realRunner.forkSession(input);
              }),
            subagentLaunchToolUseId: () => Effect.succeed(null),
            subagentModel: () => Effect.succeed(null),
            assertComplete: Effect.void,
          },
        });
        const providerSessionId = ProviderSessionId.make("provider-session-claude-fork");
        const sourceThreadId = ThreadId.make("thread-claude-fork-source");
        const targetThreadId = ThreadId.make("thread-claude-fork-target");
        const runtime = yield* adapter.openSession({
          threadId: sourceThreadId,
          providerSessionId,
          modelSelection: {
            instanceId: ProviderInstanceId.make(ClaudeAdapter.CLAUDE_PROVIDER),
            model: "claude-sonnet-4-6",
          },
          runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: "/workspace",
          }),
        });
        const sourceProviderThread = yield* runtime.ensureThread({
          threadId: sourceThreadId,
          modelSelection: {
            instanceId: ProviderInstanceId.make(ClaudeAdapter.CLAUDE_PROVIDER),
            model: "claude-sonnet-4-6",
          },
          runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: "/workspace",
          }),
        });
        const now = yield* DateTime.now;
        const providerTurnId = ProviderTurnId.make("provider-turn-claude-source");
        const forkedProviderThread = yield* runtime.forkThread({
          sourceProviderThread,
          sourceProviderTurns: [
            {
              id: providerTurnId,
              providerThreadId: sourceProviderThread.id,
              nodeId: NodeId.make("node-claude-source"),
              runAttemptId: RunAttemptId.make("run-attempt-claude-source"),
              nativeTurnRef: {
                driver: ClaudeAdapter.CLAUDE_PROVIDER,
                nativeId: sourceCursor,
                strength: "weak",
              },
              ordinal: 1,
              status: "completed",
              startedAt: now,
              completedAt: now,
            },
          ],
          providerTurnId,
          targetThreadId,
          ...(relativeConfigDir
            ? {
                runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  cwd: root,
                }),
              }
            : {}),
        });

        assert.deepEqual(forkCalls, [
          {
            sessionId: sourceSessionId,
            options: {
              upToMessageId: sourceCursor,
            },
            environment: { CLAUDE_CONFIG_DIR: configDir },
            threadId: targetThreadId,
            providerSessionId,
          },
        ]);
        const forkedSessionId = forkedProviderThread.nativeThreadRef?.nativeId;
        assert.isString(forkedSessionId);
        assert.notEqual(forkedSessionId, sourceSessionId);
        const forkedTranscript = yield* fileSystem.readFileString(
          NodePath.join(projectDir, `${forkedSessionId}.jsonl`),
        );
        assert.include(forkedTranscript, "inherited answer");
        assert.equal(forkedProviderThread.forkedFrom?.providerThreadId, sourceProviderThread.id);
        assert.equal(forkedProviderThread.forkedFrom?.providerTurnId, providerTurnId);

        yield* runtime.startTurn({
          appThread: {
            createdBy: "user",
            creationSource: "web",
            id: targetThreadId,
            projectId: ProjectId.make("project-claude-fork-target"),
            title: "Claude fork target",
            providerInstanceId: ProviderInstanceId.make(ClaudeAdapter.CLAUDE_PROVIDER),
            modelSelection: {
              instanceId: ProviderInstanceId.make(ClaudeAdapter.CLAUDE_PROVIDER),
              model: "claude-sonnet-4-6",
            },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: forkedProviderThread.id,
            lineage: {
              parentThreadId: sourceThreadId,
              relationshipToParent: "fork",
              rootThreadId: sourceThreadId,
            },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
          threadId: targetThreadId,
          runId: RunId.make("run-claude-fork-target"),
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: RunAttemptId.make("run-attempt-claude-fork-target"),
          rootNodeId: NodeId.make("node-claude-fork-target-root"),
          providerThread: forkedProviderThread,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("message-claude-fork-target"),
            text: "Respond with fork ok",
            attachments: [],
          },
          modelSelection: {
            instanceId: ProviderInstanceId.make(ClaudeAdapter.CLAUDE_PROVIDER),
            model: "claude-sonnet-4-6",
          },
          runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: "/workspace",
          }),
        });

        assert.equal(openedQueries[0]?.options.resume, forkedSessionId);
        assert.equal(openedQueries[0]?.options.sessionId, undefined);
        assert.equal(openedQueries[0]?.options.cwd, NodePath.resolve("/workspace"));
      }).pipe(Effect.provide(layerAdapterTest)),
  );
});

describe("ClaudeAdapter background compaction", () => {
  it.effect(
    "prepareCompaction uses transcriptHome for forkSession and resolved executable for compactCopy",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const root = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "oni-claude-bg-compaction-managed-",
        });
        const transcriptHome = NodePath.join(root, "managed-home");
        const projectDir = NodePath.join(
          transcriptHome,
          "projects",
          CLAUDE_TEST_RUNTIME_POLICY.cwd!.replace(/[^a-zA-Z0-9]/g, "-"),
        );
        yield* fileSystem.makeDirectory(projectDir, { recursive: true });
        const attachmentsDir = NodePath.join(root, "attachments");
        yield* fileSystem.makeDirectory(attachmentsDir, { recursive: true });

        const sourceSessionId = "11111111-1111-4111-8111-111111111111";
        const copySessionId = "22222222-2222-4222-8222-222222222222";
        const uuid = (n: number) => `bbbbbbbb-0000-4000-8000-${String(n).padStart(12, "0")}`;
        const sourcePath = NodePath.join(projectDir, `${sourceSessionId}.jsonl`);
        yield* fileSystem.writeFileString(
          sourcePath,
          `${[
            JSON.stringify({
              type: "user",
              uuid: uuid(1),
              parentUuid: null,
              sessionId: sourceSessionId,
              cwd: CLAUDE_TEST_RUNTIME_POLICY.cwd,
              isSidechain: false,
              timestamp: "2026-12-10T00:00:00.000Z",
              message: { role: "user", content: "Run the steps" },
            }),
            JSON.stringify({
              type: "assistant",
              uuid: uuid(2),
              parentUuid: uuid(1),
              sessionId: sourceSessionId,
              cwd: CLAUDE_TEST_RUNTIME_POLICY.cwd,
              isSidechain: false,
              timestamp: "2026-12-10T00:00:01.000Z",
              message: {
                role: "assistant",
                stop_reason: "end_turn",
                content: [{ type: "text", text: "Step one done." }],
              },
            }),
          ].join("\n")}\n`,
        );

        const resolvedWindowsExe = "C:\\Users\\dev\\.local\\bin\\claude.exe";
        const openedQueries: Array<ClaudeAdapter.ClaudeAgentSdkQueryOpenInput> = [];
        const forkEnvs: Array<NodeJS.ProcessEnv | undefined> = [];
        const liveMessages = yield* Queue.unbounded<SDKMessage>();
        const querySession = (
          messages: Stream.Stream<SDKMessage>,
        ): ClaudeAdapter.ClaudeAgentSdkQuerySession => ({
          messages,
          offer: () => Effect.void,
          setModel: () => Effect.void,
          applyFlagSettings: () => Effect.void,
          setPermissionMode: () => Effect.undefined,
          renameSession: () => Effect.void,
          backgroundTasks: () => Effect.succeed(false),
          mcpServerStatus: Effect.succeed([]),
          mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
          mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
          reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
          getContextUsage: Effect.die("unexpected context usage read"),
          sessionDialog: (subtype) => Effect.die(`unexpected ${subtype}`),
          initializationResult: Effect.die("unexpected initialization result read"),
          reloadOutputStyles: Effect.die("unexpected output style reload"),
          toggleMcpServer: () => Effect.die("unexpected MCP toggle"),
          clearMcpServerAuth: () => Effect.die("unexpected MCP clear auth"),
          stopTask: () => Effect.void,
          interrupt: Effect.void,
          close: Effect.void,
        });
        const frame = (value: unknown) => value as SDKMessage;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
          resolveSettings: NOOP_RESOLVE_SETTINGS,
          instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
          codeMode: yield* CodeModeTestkit.inertClaudeCodeMode,
          settings: DEFAULT_CLAUDE_SETTINGS,
          environment: {},
          transcriptHome,
          attachmentsDir,
          fileSystem,
          path: yield* Path.Path,
          random: yield* SecureRandom.SecureRandom,
          idAllocator,
          queryRunner: {
            allocateSessionId: Effect.succeed(sourceSessionId),
            open: (input) =>
              Effect.sync(() => {
                openedQueries.push(input);
                if (input.options.resume === undefined) {
                  return querySession(Stream.fromQueue(liveMessages));
                }
                return querySession(
                  Stream.make(
                    frame({
                      type: "system",
                      subtype: "compact_boundary",
                      compact_metadata: {
                        trigger: "manual",
                        pre_tokens: 50_000,
                        post_tokens: 8_000,
                      },
                      uuid: uuid(100),
                      session_id: copySessionId,
                    }),
                    frame({
                      type: "result",
                      subtype: "success",
                      is_error: false,
                      result: "",
                      uuid: uuid(101),
                      session_id: copySessionId,
                    }),
                  ),
                );
              }),
            forkSession: (input) =>
              Effect.sync(() => {
                forkEnvs.push(input.environment);
                return { sessionId: copySessionId };
              }),
            subagentLaunchToolUseId: () => Effect.succeed(null),
            subagentModel: () => Effect.succeed(null),
            assertComplete: Effect.void,
          },
        });
        const threadId = ThreadId.make("thread-claude-bg-compaction-managed");
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-claude-bg-managed"),
          modelSelection: CLAUDE_TEST_MODEL_SELECTION,
          runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
          backgroundCompaction: Effect.succeed(true),
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection: CLAUDE_TEST_MODEL_SELECTION,
          runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
        });
        const turnSettled = yield* Deferred.make<void>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) =>
            event.type === "turn.terminal" ? Deferred.succeed(turnSettled, undefined) : Effect.void,
          ),
          Effect.forkScoped,
        );
        const now = yield* DateTime.now;
        yield* runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId,
            providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-bg-managed"),
            text: "Run the steps",
            attachments: [],
          }),
        );
        yield* Queue.offer(
          liveMessages,
          frame({
            type: "result",
            subtype: "success",
            is_error: false,
            result: "Step one done.",
            uuid: uuid(3),
            session_id: sourceSessionId,
          }),
        );
        yield* Deferred.await(turnSettled);

        const prepared = yield* runtime.prepareCompaction!({
          providerThread,
          modelSelection: CLAUDE_TEST_MODEL_SELECTION,
        });
        assert.isNotNull(prepared);
        assert.equal(forkEnvs[0]?.CLAUDE_CONFIG_DIR, transcriptHome);
        assert.equal(openedQueries[0]?.options.pathToClaudeCodeExecutable, resolvedWindowsExe);
        assert.equal(openedQueries[1]?.options.pathToClaudeCodeExecutable, resolvedWindowsExe);
      }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(
          SpawnExecutableResolution,
          () => "C:\\Users\\dev\\.local\\bin\\claude.exe",
        ),
        Effect.provide(layerAdapterTest),
      ),
  );
});

describe("ClaudeAdapter native session identity", () => {
  const openTurnWithOrdinal = (
    providerTurnOrdinal: number,
    nativeThreadHasTurns?: boolean,
    importedNativeThreadId?: string,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const path = yield* Path.Path;
        const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "oni-claude-v2-session-identity-",
        });
        if (importedNativeThreadId !== undefined) {
          // An unreadable copy in another project must not hide the readable one.
          yield* fileSystem.makeDirectory(
            path.join(attachmentsDir, "projects", "-other", `${importedNativeThreadId}.jsonl`),
            { recursive: true },
          );
          const projectDir = path.join(attachmentsDir, "projects", "-workspace");
          yield* fileSystem.makeDirectory(projectDir, { recursive: true });
          yield* fileSystem.writeFileString(
            path.join(projectDir, `${importedNativeThreadId}.jsonl`),
            `{"type":"user","message":{"role":"user","content":"hello"},"sessionId":"${importedNativeThreadId}"}\n`,
          );
        }
        const openedQueries: Array<ClaudeAdapter.ClaudeAgentSdkQueryOpenInput> = [];
        const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
          resolveSettings: NOOP_RESOLVE_SETTINGS,
          instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
          codeMode: yield* CodeModeTestkit.inertClaudeCodeMode,
          settings: DEFAULT_CLAUDE_SETTINGS,
          environment: { CLAUDE_CONFIG_DIR: attachmentsDir },
          attachmentsDir,
          fileSystem,
          path,
          random: yield* SecureRandom.SecureRandom,
          idAllocator,
          queryRunner: {
            allocateSessionId: Effect.succeed("native-session-identity"),
            open: (input) =>
              Effect.sync(() => {
                openedQueries.push(input);
                return {
                  messages: Stream.never,
                  offer: () => Effect.void,
                  setModel: () => Effect.void,
                  applyFlagSettings: () => Effect.void,
                  setPermissionMode: () => Effect.undefined,
                  renameSession: () => Effect.void,
                  backgroundTasks: () => Effect.succeed(false),
                  mcpServerStatus: Effect.succeed([]),
                  mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
                  mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
                  reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
                  getContextUsage: Effect.die("unexpected context usage read"),
                  sessionDialog: (subtype) => Effect.die(`unexpected ${subtype}`),
                  initializationResult: Effect.die("unexpected initialization result read"),
                  reloadOutputStyles: Effect.die("unexpected output style reload"),
                  toggleMcpServer: () => Effect.die("unexpected MCP toggle"),
                  clearMcpServerAuth: () => Effect.die("unexpected MCP clear auth"),
                  stopTask: () => Effect.void,
                  interrupt: Effect.void,
                  close: Effect.void,
                };
              }),
            forkSession: () => Effect.die("unused forkSession"),
            subagentLaunchToolUseId: () => Effect.succeed(null),
            subagentModel: () => Effect.succeed(null),
            assertComplete: Effect.void,
          },
        });
        const threadId = ThreadId.make("thread-claude-session-identity");
        const providerSessionId = ProviderSessionId.make("provider-session-claude-identity");
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId,
          modelSelection: CLAUDE_TEST_MODEL_SELECTION,
          runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
        });
        const now = yield* DateTime.now;
        // Mirrors the provider thread a session import records: a strong native
        // ref with no conversation head and no provider turns.
        const providerThread =
          importedNativeThreadId === undefined
            ? yield* runtime.ensureThread({
                threadId,
                modelSelection: CLAUDE_TEST_MODEL_SELECTION,
                runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
              })
            : yield* runtime.resumeThread({
                threadId,
                modelSelection: CLAUDE_TEST_MODEL_SELECTION,
                runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
                providerThread: {
                  id: idAllocator.derive.providerThread({
                    driver: ClaudeAdapter.CLAUDE_PROVIDER,
                    providerInstanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
                    nativeThreadId: importedNativeThreadId,
                  }),
                  driver: ClaudeAdapter.CLAUDE_PROVIDER,
                  providerInstanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
                  providerSessionId: null,
                  appThreadId: threadId,
                  ownerNodeId: null,
                  nativeThreadRef: {
                    driver: ClaudeAdapter.CLAUDE_PROVIDER,
                    nativeId: importedNativeThreadId,
                    strength: "strong",
                  },
                  nativeConversationHeadRef: null,
                  status: "not_loaded",
                  firstRunOrdinal: null,
                  lastRunOrdinal: null,
                  handoffIds: [],
                  forkedFrom: null,
                  contextUsage: null,
                  nativeMetadata: null,
                  goal: null,
                  createdAt: now,
                  updatedAt: now,
                },
              });
        yield* runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId,
            providerThread,
            now,
            attemptId: RunAttemptId.make("run-attempt-claude-session-identity"),
            text: "Respond with identity ok",
            attachments: [],
            providerTurnOrdinal,
            ...(nativeThreadHasTurns === undefined ? {} : { nativeThreadHasTurns }),
          }),
        );
        return openedQueries;
      }).pipe(Effect.provide(layerAdapterTest)),
    );

  it.effect("resumes an imported native session on its first Onicode turn", () =>
    Effect.gen(function* () {
      const openedQueries = yield* openTurnWithOrdinal(1, false, "imported-native-session");
      assert.equal(openedQueries.length, 1);
      assert.equal(openedQueries[0]?.options.resume, "imported-native-session");
      assert.equal(openedQueries[0]?.options.sessionId, undefined);
    }),
  );
});

const encodeJsonString = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

describe("ClaudeAdapter background wake turns", () => {
  const WAKE_NATIVE_SESSION = "native-thread-claude-wake";
  const WAKE_TASK_ID = "bdqirlcyw";
  const WAKE_TOOL_USE_ID = "toolu_01Rs6JNNf5SqHRxpq5DeJHrW";
  const WAKE_TASK_DESCRIPTION = "Background sleep test";
  const WAKE_ASSISTANT_TEXT = "WAKE_DONE";
  const WAKE_RESULT_TEXT = "WAKE_DONE";

  function claudeSdkFrame(frame: unknown): SDKMessage {
    if (
      typeof frame !== "object" ||
      frame === null ||
      typeof Reflect.get(frame, "type") !== "string"
    ) {
      throw new Error("Frame is not a Claude Agent SDK message.");
    }
    return frame as SDKMessage;
  }

  const wakeTaskStarted = claudeSdkFrame({
    type: "system",
    subtype: "task_started",
    task_id: WAKE_TASK_ID,
    tool_use_id: WAKE_TOOL_USE_ID,
    description: WAKE_TASK_DESCRIPTION,
    is_backgrounded: true,
    task_type: "local_bash",
    uuid: "00000000-0000-4000-8000-000000000101",
    session_id: WAKE_NATIVE_SESSION,
  });
  const makeAssistantTextFrame = (input: {
    readonly uuid: string;
    readonly text: string;
    readonly model?: string;
  }) =>
    claudeSdkFrame({
      type: "assistant",
      message: {
        model: input.model ?? "claude-sonnet-4-6",
        id: `msg_${input.uuid}`,
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: input.text }],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
      parent_tool_use_id: null,
      uuid: input.uuid,
      session_id: WAKE_NATIVE_SESSION,
    });
  const makeAssistantErrorFrame = (input: {
    readonly uuid: string;
    readonly error:
      | "authentication_failed"
      | "billing_error"
      | "invalid_request"
      | "rate_limit"
      | "server_error"
      | "unknown"
      | undefined;
    readonly text?: string;
    readonly parentToolUseId?: string | null;
    readonly apiErrorParams?: unknown;
  }) =>
    claudeSdkFrame({
      type: "assistant",
      message: {
        model: "claude-sonnet-4-6",
        id: `msg_${input.uuid}`,
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: input.text ?? "Claude could not complete this request." }],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
      parent_tool_use_id: input.parentToolUseId ?? null,
      ...(input.error === undefined ? {} : { error: input.error }),
      ...(input.apiErrorParams === undefined ? {} : { api_error_params: input.apiErrorParams }),
      uuid: input.uuid,
      session_id: WAKE_NATIVE_SESSION,
    });
  const makeResultFrame = (input: {
    readonly uuid: string;
    readonly result: string;
    readonly numTurns?: number;
    readonly origin?: { readonly kind: "task-notification" };
    readonly subtype?: string;
    readonly isError?: boolean;
    readonly errors?: ReadonlyArray<string>;
    readonly apiErrorStatus?: number;
    // null omits the field, as the CLI does on a zero-turn result.
    readonly terminalReason?: SDKResultMessage["terminal_reason"] | null;
    readonly usage?: {
      readonly input_tokens: number;
      readonly output_tokens: number;
      readonly cache_creation_input_tokens: number;
      readonly cache_read_input_tokens: number;
    };
    readonly modelUsage?: SDKResultMessage["modelUsage"];
  }) =>
    claudeSdkFrame({
      type: "result",
      subtype: input.subtype ?? "success",
      duration_ms: 10,
      duration_api_ms: 10,
      is_error: input.isError ?? false,
      num_turns: input.numTurns ?? 1,
      result: input.result,
      stop_reason: "end_turn",
      total_cost_usd: 0,
      usage: input.usage ?? {
        input_tokens: 1,
        output_tokens: 1,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
      modelUsage: input.modelUsage ?? {},
      permission_denials: [],
      uuid: input.uuid,
      session_id: WAKE_NATIVE_SESSION,
      ...(input.origin === undefined ? {} : { origin: input.origin }),
      ...(input.errors === undefined ? {} : { errors: input.errors }),
      ...(input.apiErrorStatus === undefined ? {} : { api_error_status: input.apiErrorStatus }),
      ...(input.terminalReason === null
        ? {}
        : { terminal_reason: input.terminalReason ?? "completed" }),
    });
  const turnOneResult = makeResultFrame({
    uuid: "00000000-0000-4000-8000-000000000102",
    result: "Kicked off the build in the background.",
  });
  const wakeAssistant = makeAssistantTextFrame({
    uuid: "00000000-0000-4000-8000-000000000107",
    text: WAKE_ASSISTANT_TEXT,
  });
  const wakeTurnInit = claudeSdkFrame({
    type: "system",
    subtype: "init",
    uuid: "00000000-0000-4000-8000-000000000110",
    session_id: WAKE_NATIVE_SESSION,
  });

  // Harnesses notify after every recorded event, continuation, or prompt, so a
  // wait re-checks exactly when the state it reads changes. Subscribing before
  // the first check means a change that lands in between is not lost.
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

  // Fixed quiet windows for asserting that nothing happens after input the
  // harness cannot observe being handled (a shut-down query, a replaced process).
  const yieldTicks = (ticks: number): Effect.Effect<void> =>
    Effect.gen(function* () {
      for (let tick = 0; tick < ticks; tick++) yield* Effect.yieldNow;
    });

  const makeWakeHarnessWithOptions = (options?: {
    readonly close?: (
      sdkMessages: Queue.Queue<SDKMessage, Cause.Done>,
    ) => Effect.Effect<void, ClaudeAdapter.ClaudeAgentSdkQueryRunnerError>;
    readonly forceKill?: (
      sdkMessages: Queue.Queue<SDKMessage, Cause.Done>,
    ) => Effect.Effect<void, ClaudeAdapter.ClaudeAgentSdkQueryRunnerError>;
    readonly exited?: Effect.Effect<void>;
    readonly interrupt?: Effect.Effect<void, ClaudeAdapter.ClaudeAgentSdkQueryRunnerError>;
    readonly setPermissionMode?: ClaudeAdapter.ClaudeAgentSdkQuerySession["setPermissionMode"];
    readonly setModel?: (
      model: string,
      offerAndWait: (message: SDKMessage) => Effect.Effect<void>,
    ) => Effect.Effect<void>;
    readonly renameSession?: ClaudeAdapter.ClaudeAgentSdkQuerySession["renameSession"];
    readonly draftActivity?: ClaudeAdapter.ClaudeAgentSdkQuerySession["draftActivity"];
    readonly applyFlagSettings?: ClaudeAdapter.ClaudeAgentSdkQuerySession["applyFlagSettings"];
    readonly stopTask?: (
      taskId: string,
    ) => Effect.Effect<void, ClaudeAdapter.ClaudeAgentSdkQueryRunnerError>;
    readonly backgroundTasks?: (
      toolUseId: string,
    ) => Effect.Effect<boolean, ClaudeAdapter.ClaudeAgentSdkQueryRunnerError>;
    readonly cancelQueuedMessage?: ClaudeAdapter.ClaudeAgentSdkQuerySession["cancelQueuedMessage"];
    readonly mcp?: Pick<ClaudeAdapter.ClaudeAgentSdkQuerySession, "mcpServerStatus"> &
      Partial<
        Pick<
          ClaudeAdapter.ClaudeAgentSdkQuerySession,
          | "getContextUsage"
          | "sessionDialog"
          | "initializationResult"
          | "reloadOutputStyles"
          | "reconnectMcpServer"
          | "toggleMcpServer"
          | "mcpAuthenticate"
          | "clearMcpServerAuth"
          | "mcpSubmitOAuthCallbackUrl"
        >
      >;
    readonly environment?: NodeJS.ProcessEnv;
    readonly onSessionInit?: (cwd: string) => Effect.Effect<void>;
    readonly subagentLaunchToolUseId?:
      | string
      | ClaudeAdapter.ClaudeAgentSdkQueryRunnerShape["subagentLaunchToolUseId"];
    readonly subagentModel?: string;
    readonly nativeSessionId?: string;
    readonly settings?: ClaudeSettings;
    readonly modelCatalog?: Effect.Effect<ClaudeModelCatalog>;
    readonly freshQueueOnReopen?: boolean;
    readonly forkSession?: ClaudeAdapter.ClaudeAgentSdkQueryRunnerShape["forkSession"];
    readonly allocateSessionId?: Effect.Effect<string>;
    readonly offer?: (message: SDKUserMessage) => Effect.Effect<void>;
    readonly promptSuggestions?: boolean;
    readonly routeModelCatalog?: ClaudeAdapter.ClaudeAdapterOptions["routeModelCatalog"];
    readonly codeMode?: ClaudeCodeMode.ClaudeCodeMode;
  }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "oni-claude-v2-wake-",
      });
      const sdkMessages = yield* Queue.unbounded<SDKMessage, Cause.Done>();
      const processQueues: Array<Queue.Queue<SDKMessage, Cause.Done>> = [];
      const processedMessages = new WeakMap<SDKMessage, Deferred.Deferred<void>>();
      const offerAndWait = Effect.fnUntraced(function* (
        message: SDKMessage,
        offered?: Deferred.Deferred<void>,
      ) {
        const processed = yield* Deferred.make<void>();
        processedMessages.set(message, processed);
        yield* Queue.offer(processQueues.at(-1) ?? sdkMessages, message);
        if (offered !== undefined) yield* Deferred.succeed(offered, undefined);
        yield* Deferred.await(processed);
      });
      const changes = yield* makeChangeSignal;
      const offeredMessages: Array<SDKUserMessage> = [];
      const permissionModeChanges: Array<string> = [];
      const renameCalls: Array<string> = [];
      const liveSelectionChanges: Array<unknown> = [];
      const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
        [];
      const continuationReceipts =
        yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
      const terminalReceipts =
        yield* Queue.unbounded<
          Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn.terminal" }>
        >();
      const subagentReceipts =
        yield* Queue.unbounded<
          Extract<ProviderAdapter.ProviderAdapterEvent, { type: "subagent.updated" }>
        >();
      const systemNoticeReceipts =
        yield* Queue.unbounded<
          Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn_item.updated" }>
        >();
      const runtimeRequestReceipts =
        yield* Queue.unbounded<
          Extract<ProviderAdapter.ProviderAdapterEvent, { type: "runtime_request.updated" }>
        >();
      const planReceipts =
        yield* Queue.unbounded<
          Extract<ProviderAdapter.ProviderAdapterEvent, { type: "plan.updated" }>
        >();
      const providerThreadReceipts =
        yield* Queue.unbounded<
          Extract<ProviderAdapter.ProviderAdapterEvent, { type: "provider_thread.updated" }>
        >();
      let openedOptions: ClaudeAdapter.ClaudeAgentSdkQueryOptions | undefined;
      const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
        resolveSettings: NOOP_RESOLVE_SETTINGS,
        instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
        settings: options?.settings ?? DEFAULT_CLAUDE_SETTINGS,
        ...(options?.modelCatalog === undefined ? {} : { modelCatalog: options.modelCatalog }),
        environment: options?.environment ?? {},
        attachmentsDir,
        fileSystem,
        path: yield* Path.Path,
        random: yield* SecureRandom.SecureRandom,
        idAllocator,
        ...(options?.onSessionInit ? { onSessionInit: options.onSessionInit } : {}),
        ...(options?.routeModelCatalog ? { routeModelCatalog: options.routeModelCatalog } : {}),
        codeMode: options?.codeMode ?? (yield* CodeModeTestkit.inertClaudeCodeMode),
        continuationRequests: {
          offer: (request) =>
            Effect.sync(() => {
              continuationRequests.push(request);
            }).pipe(
              Effect.andThen(Queue.offer(continuationReceipts, request)),
              Effect.andThen(changes.notify),
            ),
        },
        queryRunner: {
          allocateSessionId:
            options?.allocateSessionId ??
            Effect.succeed(options?.nativeSessionId ?? WAKE_NATIVE_SESSION),
          open: (input) =>
            Effect.gen(function* () {
              openedOptions = input.options;
              const processMessages =
                options?.freshQueueOnReopen === true && processQueues.length > 0
                  ? yield* Queue.unbounded<SDKMessage, Cause.Done>()
                  : sdkMessages;
              const messages = Stream.fromQueue(processMessages).pipe(
                Stream.flatMap((message) =>
                  Stream.make(message).pipe(
                    Stream.concat(
                      Stream.fromEffect(
                        Effect.suspend(() => {
                          const processed = processedMessages.get(message);
                          return processed === undefined
                            ? Effect.void
                            : Deferred.succeed(processed, undefined);
                        }),
                      ).pipe(Stream.drain),
                    ),
                  ),
                ),
              );
              if (options?.freshQueueOnReopen === true && processQueues.length > 0) {
                processQueues.push(processMessages);
                return {
                  messages,
                  offer: (message: SDKUserMessage) =>
                    Effect.sync(() => {
                      offeredMessages.push(message);
                    }).pipe(Effect.andThen(changes.notify)),
                  setModel: () => Effect.void,
                  applyFlagSettings: () => Effect.void,
                  setPermissionMode: (mode) =>
                    Effect.sync(() => {
                      permissionModeChanges.push(mode);
                    }).pipe(
                      Effect.andThen(() => options?.setPermissionMode?.(mode) ?? Effect.undefined),
                    ),
                  renameSession: (title) =>
                    Effect.sync(() => {
                      renameCalls.push(title);
                    }).pipe(Effect.andThen(() => options?.renameSession?.(title) ?? Effect.void)),
                  backgroundTasks: options?.backgroundTasks ?? (() => Effect.succeed(false)),
                  ...(options?.cancelQueuedMessage === undefined
                    ? {}
                    : { cancelQueuedMessage: options.cancelQueuedMessage }),
                  mcpServerStatus: options?.mcp?.mcpServerStatus ?? Effect.succeed([]),
                  mcpAuthenticate:
                    options?.mcp?.mcpAuthenticate ?? (() => Effect.die("unexpected MCP sign-in")),
                  mcpSubmitOAuthCallbackUrl:
                    options?.mcp?.mcpSubmitOAuthCallbackUrl ??
                    (() => Effect.die("unexpected MCP sign-in")),
                  reconnectMcpServer:
                    options?.mcp?.reconnectMcpServer ??
                    (() => Effect.die("unexpected MCP reconnect")),
                  getContextUsage: Effect.die("unexpected context usage read"),
                  sessionDialog: (subtype) => Effect.die(`unexpected ${subtype}`),
                  initializationResult: Effect.die("unexpected initialization result read"),
                  reloadOutputStyles: Effect.die("unexpected output style reload"),
                  toggleMcpServer: () => Effect.die("unexpected MCP toggle"),
                  clearMcpServerAuth:
                    options?.mcp?.clearMcpServerAuth ??
                    (() => Effect.die("unexpected MCP clear auth")),
                  stopTask: options?.stopTask ?? (() => Effect.void),
                  interrupt: Effect.void,
                  close: Queue.shutdown(processMessages),
                };
              }
              processQueues.push(sdkMessages);
              return {
                messages,
                offer: (message) =>
                  Effect.sync(() => {
                    offeredMessages.push(message);
                  }).pipe(
                    Effect.andThen(changes.notify),
                    Effect.andThen(options?.offer?.(message) ?? Effect.void),
                  ),
                setModel: (model) =>
                  Effect.sync(() => {
                    liveSelectionChanges.push({ model });
                  }).pipe(
                    Effect.andThen(() => options?.setModel?.(model, offerAndWait) ?? Effect.void),
                  ),
                applyFlagSettings: (settings) =>
                  Effect.sync(() => {
                    liveSelectionChanges.push(settings);
                  }).pipe(
                    Effect.andThen(() => options?.applyFlagSettings?.(settings) ?? Effect.void),
                  ),
                setPermissionMode: (mode) =>
                  Effect.sync(() => {
                    permissionModeChanges.push(mode);
                  }).pipe(
                    Effect.andThen(() => options?.setPermissionMode?.(mode) ?? Effect.undefined),
                  ),
                renameSession: (title) =>
                  Effect.sync(() => {
                    renameCalls.push(title);
                  }).pipe(Effect.andThen(() => options?.renameSession?.(title) ?? Effect.void)),
                backgroundTasks: options?.backgroundTasks ?? (() => Effect.succeed(false)),
                ...(options?.cancelQueuedMessage === undefined
                  ? {}
                  : { cancelQueuedMessage: options.cancelQueuedMessage }),
                mcpServerStatus: options?.mcp?.mcpServerStatus ?? Effect.succeed([]),
                getContextUsage:
                  options?.mcp?.getContextUsage ?? Effect.die("unexpected context usage read"),
                sessionDialog:
                  options?.mcp?.sessionDialog ?? ((subtype) => Effect.die(`unexpected ${subtype}`)),
                initializationResult:
                  options?.mcp?.initializationResult ??
                  Effect.die("unexpected initialization result read"),
                reloadOutputStyles:
                  options?.mcp?.reloadOutputStyles ?? Effect.die("unexpected output style reload"),
                reconnectMcpServer:
                  options?.mcp?.reconnectMcpServer ??
                  (() => Effect.die("unexpected MCP reconnect")),
                toggleMcpServer:
                  options?.mcp?.toggleMcpServer ?? (() => Effect.die("unexpected MCP toggle")),
                mcpAuthenticate:
                  options?.mcp?.mcpAuthenticate ?? (() => Effect.die("unexpected MCP sign-in")),
                clearMcpServerAuth:
                  options?.mcp?.clearMcpServerAuth ??
                  (() => Effect.die("unexpected MCP clear auth")),
                mcpSubmitOAuthCallbackUrl:
                  options?.mcp?.mcpSubmitOAuthCallbackUrl ??
                  (() => Effect.die("unexpected MCP sign-in")),
                stopTask: options?.stopTask ?? (() => Effect.void),
                interrupt: options?.interrupt ?? Effect.void,
                close: options?.close?.(sdkMessages) ?? Effect.void,
                ...(options?.forceKill === undefined
                  ? {}
                  : { forceKill: options.forceKill(sdkMessages) }),
                ...(options?.exited === undefined ? {} : { exited: options.exited }),
                ...(options?.draftActivity === undefined
                  ? {}
                  : { draftActivity: options.draftActivity }),
              };
            }),
          forkSession: options?.forkSession ?? (() => Effect.die("unused forkSession")),
          subagentLaunchToolUseId: (input) =>
            typeof options?.subagentLaunchToolUseId === "function"
              ? options.subagentLaunchToolUseId(input)
              : Effect.succeed(options?.subagentLaunchToolUseId ?? null),
          subagentModel: () => Effect.succeed(options?.subagentModel ?? null),
          assertComplete: Effect.void,
        },
      });
      const threadId = ThreadId.make("thread-claude-wake");
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-claude-wake"),
        modelSelection: CLAUDE_TEST_MODEL_SELECTION,
        runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
        promptSuggestions: Effect.succeed(options?.promptSuggestions === true),
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection: CLAUDE_TEST_MODEL_SELECTION,
        runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
      });
      const events: Array<ProviderAdapter.ProviderAdapterEvent> = [];
      yield* runtime.events.pipe(
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            events.push(event);
            if (event.type === "subagent.updated") {
              yield* Queue.offer(subagentReceipts, event);
            }
            if (event.type === "turn.terminal") {
              yield* Queue.offer(terminalReceipts, event);
            }
            if (event.type === "runtime_request.updated") {
              yield* Queue.offer(runtimeRequestReceipts, event);
            }
            if (event.type === "plan.updated") {
              yield* Queue.offer(planReceipts, event);
            }
            if (event.type === "provider_thread.updated") {
              yield* Queue.offer(providerThreadReceipts, event);
            }
            if (event.type === "turn_item.updated" && event.turnItem.type === "system_notice") {
              yield* Queue.offer(systemNoticeReceipts, event);
            }
            yield* changes.notify;
          }),
        ),
        Effect.forkScoped,
      );
      if (runtime.hasPendingBackgroundWork === undefined) {
        throw new Error("Claude adapter runtime must expose hasPendingBackgroundWork.");
      }
      const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
      const terminalEvents = () =>
        events.filter(
          (
            event,
          ): event is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn.terminal" }> =>
            event.type === "turn.terminal",
        );
      return {
        adapter,
        attachmentsDir,
        runtime,
        providerThread,
        threadId,
        sdkMessages,
        processQueues,
        offerAndWait,
        offeredMessages,
        promptUuid: (index: number) => {
          const uuid = offeredMessages[index]?.uuid;
          if (uuid === undefined) throw new Error(`No prompt offered at index ${index}.`);
          return uuid;
        },
        permissionModeChanges,
        renameCalls,
        liveSelectionChanges,
        continuationRequests,
        continuationReceipts,
        events,
        terminalReceipts,
        subagentReceipts,
        systemNoticeReceipts,
        runtimeRequestReceipts,
        planReceipts,
        providerThreadReceipts,
        getOpenedOptions: () => openedOptions,
        terminalEvents,
        hasPendingBackgroundWork,
        until: changes.until,
        awaitTerminal: (count: number) => changes.until(() => terminalEvents().length >= count),
        awaitContinuation: (count: number) =>
          changes.until(() => continuationRequests.length >= count),
      };
    });
  const makeWakeHarness = makeWakeHarnessWithOptions();

  it.effect("moves foreground subagents to the background for the user's steer only", () =>
    Effect.gen(function* () {
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const moved = yield* Queue.unbounded<string>();
      const harness = yield* makeWakeHarnessWithOptions({
        backgroundTasks: (toolUseId) => Queue.offer(moved, toolUseId).pipe(Effect.as(true)),
      });
      const input = makeClaudeTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make("steer-foreground-subagent"),
        text: "Audit with a subagent.",
        attachments: [],
      });
      yield* harness.runtime.startTurn(input);
      // Claude takes a notice only from a CLI that has echoed a prompt uuid.
      yield* harness.offerAndWait(
        claudeSdkFrame({
          ...makeAssistantTextFrame({
            uuid: "00000000-0000-4000-8000-000000039527",
            text: "Auditing.",
          }),
          user_message_uuids: [harness.promptUuid(0)],
        }),
      );
      const startSubagent = (name: string, uuid: string, isBackgrounded = false) =>
        harness.offerAndWait(
          claudeSdkFrame({
            type: "system",
            subtype: "task_started",
            task_id: `${name}-task`,
            tool_use_id: `${name}-tool`,
            description: "Audit",
            subagent_type: "general-purpose",
            is_backgrounded: isBackgrounded,
            task_type: "local_agent",
            prompt: "Audit.",
            uuid,
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
      const subagentBackground = (taskId: string) => {
        const event = harness.events.findLast(
          (candidate) =>
            candidate.type === "turn_item.updated" &&
            candidate.turnItem.type === "subagent" &&
            candidate.turnItem.nativeItemRef?.nativeId === taskId,
        );
        return event?.type === "turn_item.updated" && event.turnItem.type === "subagent"
          ? event.turnItem.background
          : "missing";
      };
      // Events reach the harness in order, so a later row being seen means earlier ones were.
      const seen = (taskId: string) =>
        harness.until(() => subagentBackground(taskId) !== "missing");
      yield* startSubagent("steer-foreground", "00000000-0000-4000-8000-000000039528");
      yield* startSubagent("launched-background", "00000000-0000-4000-8000-000000039531", true);
      yield* seen("launched-background-task");
      assert.strictEqual(subagentBackground("steer-foreground-task"), undefined);
      assert.strictEqual(subagentBackground("launched-background-task"), true);
      const steer = (createdBy: "agent" | "user") =>
        harness.runtime.steerTurn({
          threadId: harness.threadId,
          runId: input.runId,
          providerThread: harness.providerThread,
          providerTurnId: idAllocator.derive.providerTurn({
            driver: ClaudeAdapter.CLAUDE_PROVIDER,
            nativeTurnId: `turn:${input.attemptId}`,
          }),
          message: {
            createdBy,
            creationSource: createdBy === "agent" ? "server" : "web",
            messageId: MessageId.make(`steer-foreground-${createdBy}`),
            text: "A delegated task finished.",
            attachments: [],
          },
          ...(createdBy === "agent" ? { notice: true } : {}),
        });
      // A notice waits for the subagent the turn is running; it does not cut that work loose.
      yield* steer("agent");
      yield* startSubagent("steer-after-notice", "00000000-0000-4000-8000-000000039529");
      yield* TestClock.adjust("3 seconds");
      assert.strictEqual(yield* Queue.size(moved), 0);
      yield* seen("steer-after-notice-task");
      assert.strictEqual(subagentBackground("steer-after-notice-task"), undefined);
      yield* steer("user");
      yield* TestClock.adjust("0 seconds");
      assert.deepEqual(yield* Queue.takeAll(moved), [
        "steer-foreground-tool",
        "steer-after-notice-tool",
      ]);
      // Claude starts each subagent as its tool call finishes streaming, which can be after the steer.
      yield* startSubagent("steer-late", "00000000-0000-4000-8000-000000039530");
      yield* TestClock.adjust("3 seconds");
      assert.strictEqual(yield* Queue.take(moved), "steer-late-tool");
      // The parent reads the steer while they run, so it no longer waits on them.
      yield* seen("steer-late-task");
      assert.strictEqual(subagentBackground("steer-foreground-task"), true);
      assert.strictEqual(subagentBackground("steer-after-notice-task"), true);
      assert.strictEqual(yield* Queue.size(moved), 0);
      assert.lengthOf(harness.offeredMessages, 3);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("moves a subagent that starts while the steer waits on an earlier move", () =>
    Effect.gen(function* () {
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const moved = yield* Queue.unbounded<string>();
      const release = yield* Deferred.make<void>();
      const harness = yield* makeWakeHarnessWithOptions({
        backgroundTasks: (toolUseId) =>
          Queue.offer(moved, toolUseId).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as(true),
          ),
      });
      const input = makeClaudeTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make("steer-waits-on-move"),
        text: "Audit with subagents.",
        attachments: [],
      });
      yield* harness.runtime.startTurn(input);
      const startSubagent = (name: string, uuid: string) =>
        harness.offerAndWait(
          claudeSdkFrame({
            type: "system",
            subtype: "task_started",
            task_id: `${name}-task`,
            tool_use_id: `${name}-tool`,
            description: "Audit",
            subagent_type: "general-purpose",
            is_backgrounded: false,
            task_type: "local_agent",
            prompt: "Audit.",
            uuid,
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
      yield* startSubagent("waits-first", "00000000-0000-4000-8000-000000039541");
      yield* TestClock.adjust("3 seconds");
      const steer = yield* Effect.forkScoped(
        harness.runtime.steerTurn({
          threadId: harness.threadId,
          runId: input.runId,
          providerThread: harness.providerThread,
          providerTurnId: idAllocator.derive.providerTurn({
            driver: ClaudeAdapter.CLAUDE_PROVIDER,
            nativeTurnId: `turn:${input.attemptId}`,
          }),
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("steer-waits-on-move"),
            text: "Change of plan.",
            attachments: [],
          },
        }),
      );
      yield* Fiber.join(steer);
      yield* TestClock.adjust("0 seconds");
      assert.strictEqual(yield* Queue.take(moved), "waits-first-tool");
      // A subagent that starts while an earlier move is still in flight moves once its grace window passes.
      yield* startSubagent("waits-second", "00000000-0000-4000-8000-000000039542");
      yield* TestClock.adjust("3 seconds");
      assert.strictEqual(yield* Queue.take(moved), "waits-second-tool");
      yield* Deferred.succeed(release, undefined);
    }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "marks legacy Task subagents as backgrounded regardless of whether tool_use or task_started precedes the steer",
    () =>
      Effect.gen(function* () {
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const moved = yield* Queue.unbounded<string>();
        const harness = yield* makeWakeHarnessWithOptions({
          backgroundTasks: (toolUseId) => Queue.offer(moved, toolUseId).pipe(Effect.as(true)),
        });
        const input = makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("steer-legacy-task-subagents"),
          text: "Run legacy Task subagents.",
          attachments: [],
        });
        yield* harness.runtime.startTurn(input);
        const emitTaskToolUse = (name: string, uuid: string) =>
          harness.offerAndWait(
            claudeSdkFrame({
              type: "assistant",
              uuid,
              session_id: WAKE_NATIVE_SESSION,
              parent_tool_use_id: null,
              message: {
                id: `msg_${name}`,
                type: "message",
                role: "assistant",
                model: "claude-sonnet-4-6",
                content: [
                  {
                    type: "tool_use",
                    id: `${name}-tool`,
                    name: "Task",
                    input: { description: `Run ${name}`, prompt: "Audit." },
                  },
                ],
              },
            }),
          );
        const emitTaskStarted = (name: string, uuid: string, isBackgrounded = false) =>
          harness.offerAndWait(
            claudeSdkFrame({
              type: "system",
              subtype: "task_started",
              task_id: `${name}-task`,
              tool_use_id: `${name}-tool`,
              description: `Run ${name}`,
              subagent_type: "general-purpose",
              is_backgrounded: isBackgrounded,
              task_type: "local_agent",
              prompt: "Audit.",
              uuid,
              session_id: WAKE_NATIVE_SESSION,
            }),
          );
        const subagentBackground = (taskId: string) => {
          const event = harness.events.findLast(
            (candidate) =>
              candidate.type === "turn_item.updated" &&
              candidate.turnItem.type === "subagent" &&
              candidate.turnItem.nativeItemRef?.nativeId === taskId,
          );
          return event?.type === "turn_item.updated" && event.turnItem.type === "subagent"
            ? event.turnItem.background
            : "missing";
        };

        // 1. Legacy Task whose task_started arrived before the steer, plus one already backgrounded.
        yield* emitTaskToolUse("legacy-before", "00000000-0000-4000-8000-000000039551");
        yield* emitTaskStarted("legacy-before", "00000000-0000-4000-8000-000000039552", false);
        yield* emitTaskToolUse("legacy-already-bg", "00000000-0000-4000-8000-000000039553");
        yield* emitTaskStarted("legacy-already-bg", "00000000-0000-4000-8000-000000039554", true);
        yield* harness.until(() => subagentBackground("legacy-already-bg-task") === true);
        assert.strictEqual(subagentBackground("legacy-before-task"), undefined);

        yield* TestClock.adjust("3 seconds");
        yield* harness.runtime.steerTurn({
          threadId: harness.threadId,
          runId: input.runId,
          providerThread: harness.providerThread,
          providerTurnId: idAllocator.derive.providerTurn({
            driver: ClaudeAdapter.CLAUDE_PROVIDER,
            nativeTurnId: `turn:${input.attemptId}`,
          }),
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("steer-legacy-task"),
            text: "Focus on the hotfix.",
            attachments: [],
          },
        });
        yield* TestClock.adjust("0 seconds");
        assert.deepEqual(yield* Queue.takeAll(moved), ["legacy-before-tool"]);
        yield* harness.until(() => subagentBackground("legacy-before-task") === true);

        // 2. Legacy Task whose tool_use arrives while the steer is already pending, before task_started.
        yield* emitTaskToolUse("legacy-race", "00000000-0000-4000-8000-000000039555");
        yield* TestClock.adjust("1 second");
        yield* emitTaskStarted("legacy-race", "00000000-0000-4000-8000-000000039556", false);
        yield* harness.until(() => subagentBackground("legacy-race-task") === undefined);
        yield* TestClock.adjust("2 seconds");
        assert.deepEqual(yield* Queue.takeAll(moved), ["legacy-race-tool"]);
        yield* harness.until(() => subagentBackground("legacy-race-task") === true);

        // 3. Legacy Task moved AND settled by its async tool_result before task_started arrives (Order 4).
        yield* emitTaskToolUse("legacy-before-start", "00000000-0000-4000-8000-000000039557");
        yield* TestClock.adjust("3 seconds");
        assert.deepEqual(yield* Queue.takeAll(moved), ["legacy-before-start-tool"]);
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "user",
            uuid: "00000000-0000-4000-8000-000000039558",
            session_id: WAKE_NATIVE_SESSION,
            parent_tool_use_id: null,
            message: {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "legacy-before-start-tool",
                  content: "Async agent launched successfully.",
                  is_error: false,
                },
              ],
            },
          }),
        );
        yield* emitTaskStarted(
          "legacy-before-start",
          "00000000-0000-4000-8000-000000039559",
          false,
        );
        yield* harness.until(() => subagentBackground("legacy-before-start-task") === true);
        yield* TestClock.adjust("3 seconds");
        assert.strictEqual(yield* Queue.size(moved), 0);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "serializes legacy Task onMoved with task_started lookup and survives async tool_result settlement",
    () =>
      Effect.gen(function* () {
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const moved = yield* Queue.unbounded<string>();
        const lookupEntered = yield* Deferred.make<void>();
        const releaseLookup = yield* Deferred.make<void>();
        const inflightMoveStarted = yield* Deferred.make<void>();
        const releaseInflightMove = yield* Deferred.make<void>();
        const harness = yield* makeWakeHarnessWithOptions({
          backgroundTasks: (toolUseId) =>
            Effect.gen(function* () {
              yield* Queue.offer(moved, toolUseId);
              if (toolUseId === "legacy-settled-inflight-tool") {
                yield* Deferred.succeed(inflightMoveStarted, undefined);
                yield* Deferred.await(releaseInflightMove);
              }
              return true;
            }),
          subagentLaunchToolUseId: ({ agentId }) =>
            agentId === "legacy-lookup-race-task"
              ? Deferred.succeed(lookupEntered, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseLookup)),
                  Effect.as(null),
                )
              : Effect.succeed(null),
        });
        const input = makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("steer-legacy-task-races"),
          text: "Run legacy Task race scenarios.",
          attachments: [],
        });
        yield* harness.runtime.startTurn(input);
        const emitTaskToolUse = (name: string, uuid: string) =>
          harness.offerAndWait(
            claudeSdkFrame({
              type: "assistant",
              uuid,
              session_id: WAKE_NATIVE_SESSION,
              parent_tool_use_id: null,
              message: {
                id: `msg_${name}`,
                type: "message",
                role: "assistant",
                model: "claude-sonnet-4-6",
                content: [
                  {
                    type: "tool_use",
                    id: `${name}-tool`,
                    name: "Task",
                    input: { description: `Run ${name}`, prompt: "Audit." },
                  },
                ],
              },
            }),
          );
        const taskStartedFrame = (name: string, uuid: string) =>
          claudeSdkFrame({
            type: "system",
            subtype: "task_started",
            task_id: `${name}-task`,
            tool_use_id: `${name}-tool`,
            description: `Run ${name}`,
            subagent_type: "general-purpose",
            is_backgrounded: false,
            task_type: "local_agent",
            prompt: "Audit.",
            uuid,
            session_id: WAKE_NATIVE_SESSION,
          });
        const subagentBackground = (taskId: string) => {
          const event = harness.events.findLast(
            (candidate) =>
              candidate.type === "turn_item.updated" &&
              candidate.turnItem.type === "subagent" &&
              candidate.turnItem.nativeItemRef?.nativeId === taskId,
          );
          return event?.type === "turn_item.updated" && event.turnItem.type === "subagent"
            ? event.turnItem.background
            : "missing";
        };

        yield* harness.runtime.steerTurn({
          threadId: harness.threadId,
          runId: input.runId,
          providerThread: harness.providerThread,
          providerTurnId: idAllocator.derive.providerTurn({
            driver: ClaudeAdapter.CLAUDE_PROVIDER,
            nativeTurnId: `turn:${input.attemptId}`,
          }),
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("steer-legacy-races"),
            text: "Switch to hotfix.",
            attachments: [],
          },
        });

        // A. backgroundTasks resolves while task_started is suspended inside recoverResumedClaudeSubagent.
        yield* emitTaskToolUse("legacy-lookup-race", "00000000-0000-4000-8000-000000039561");
        yield* TestClock.adjust("1 second");
        const taskStartedFiber = yield* Effect.forkScoped(
          harness.offerAndWait(
            taskStartedFrame("legacy-lookup-race", "00000000-0000-4000-8000-000000039562"),
          ),
        );
        yield* Deferred.await(lookupEntered);
        // Trigger backgroundTasks while task_started holds sdkMessageLock during subagentLaunchToolUseId.
        yield* TestClock.adjust("2 seconds");
        assert.strictEqual(yield* Queue.take(moved), "legacy-lookup-race-tool");
        // Release recoverResumedClaudeSubagent; onMoved acquires sdkMessageLock after task_started registers taskId.
        yield* Deferred.succeed(releaseLookup, undefined);
        yield* Fiber.join(taskStartedFiber);
        yield* harness.until(() => subagentBackground("legacy-lookup-race-task") === true);
        yield* TestClock.adjust("3 seconds");
        assert.strictEqual(yield* Queue.size(moved), 0);

        // B. Async tool_result settles context.toolCalls while backgroundTasks is in flight.
        yield* emitTaskToolUse("legacy-settled-inflight", "00000000-0000-4000-8000-000000039563");
        yield* harness.offerAndWait(
          taskStartedFrame("legacy-settled-inflight", "00000000-0000-4000-8000-000000039564"),
        );
        yield* harness.until(
          () => subagentBackground("legacy-settled-inflight-task") === undefined,
        );
        yield* TestClock.adjust("3 seconds");
        yield* Deferred.await(inflightMoveStarted);
        assert.strictEqual(yield* Queue.take(moved), "legacy-settled-inflight-tool");
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "user",
            uuid: "00000000-0000-4000-8000-000000039565",
            session_id: WAKE_NATIVE_SESSION,
            parent_tool_use_id: null,
            message: {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "legacy-settled-inflight-tool",
                  content: "Async agent launched successfully.",
                  is_error: false,
                },
              ],
            },
          }),
        );
        yield* Deferred.succeed(releaseInflightMove, undefined);
        yield* harness.until(() => subagentBackground("legacy-settled-inflight-task") === true);
        yield* TestClock.adjust("3 seconds");
        assert.strictEqual(yield* Queue.size(moved), 0);
      }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  it.effect.each(["queued", "reading"] as const)(
    "sends a waiting steer again at once when Claude still has it %s",
    (state) =>
      Effect.gen(function* () {
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const cancelled: Array<string> = [];
        const frames: { offer?: (message: SDKMessage) => Effect.Effect<void> } = {};
        const harness = yield* makeWakeHarnessWithOptions({
          // Claude reports the cancel on the stream before it answers the request.
          cancelQueuedMessage: (uuid) =>
            Effect.gen(function* () {
              cancelled.push(uuid);
              if (state === "reading") return false;
              yield* frames.offer!(
                claudeSdkFrame({
                  type: "command_lifecycle",
                  command_uuid: uuid,
                  state: "cancelled",
                  uuid: "00000000-0000-4000-8000-000000039601",
                  session_id: WAKE_NATIVE_SESSION,
                }),
              );
              return true;
            }),
        });
        frames.offer = harness.offerAndWait;
        const input = makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make(`steer-send-now-${state}`),
          text: "Run the build.",
          attachments: [],
        });
        yield* harness.runtime.startTurn(input);
        yield* harness.offerAndWait(
          claudeSdkFrame({
            ...makeAssistantTextFrame({
              uuid: "00000000-0000-4000-8000-000000039602",
              text: "Building.",
            }),
            user_message_uuids: [harness.promptUuid(0)],
          }),
        );
        const providerTurnId = idAllocator.derive.providerTurn({
          driver: ClaudeAdapter.CLAUDE_PROVIDER,
          nativeTurnId: `turn:${input.attemptId}`,
        });
        const messageId = MessageId.make("steer-send-now");
        yield* harness.runtime.steerTurn({
          threadId: harness.threadId,
          runId: input.runId,
          providerThread: harness.providerThread,
          providerTurnId,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId,
            text: "Stop and look at this.",
            attachments: [],
          },
        });
        const queuedUuid = harness.promptUuid(1);
        const sendNow = harness.runtime.sendSteerNow!({
          providerThread: harness.providerThread,
          providerTurnId,
          messageId,
        });
        yield* sendNow;
        const steerStatuses = () =>
          harness.events.flatMap((event) => (event.type === "steer.updated" ? [event.status] : []));
        const expectStatuses = (expected: ReadonlyArray<string>) =>
          harness
            .until(() => steerStatuses().length >= expected.length)
            .pipe(Effect.andThen(Effect.sync(() => assert.deepEqual(steerStatuses(), expected))));
        assert.deepEqual(cancelled, [queuedUuid]);
        // Claude's own cancel frame for the prompt taken back settles nothing.
        yield* expectStatuses(["pending"]);
        if (state === "reading") {
          assert.lengthOf(harness.offeredMessages, 2);
          return;
        }
        assert.lengthOf(harness.offeredMessages, 3);
        const resent = harness.offeredMessages[2]!;
        assert.equal(resent.priority, "now");
        assert.deepEqual(resent.origin, { kind: "human" });
        assert.notEqual(resent.uuid, queuedUuid);
        assert.deepEqual(resent.message, harness.offeredMessages[1]!.message);
        // A second press has nothing left to hurry.
        yield* sendNow;
        assert.lengthOf(cancelled, 1);
        // Claude cuts the step short for it: the turn stays open and the steer is read under
        // its new uuid.
        yield* harness.offerAndWait(
          claudeSdkFrame({
            ...makeResultFrame({ uuid: "00000000-0000-4000-8000-000000039603", result: "" }),
            subtype: "error_during_execution",
            is_error: true,
            terminal_reason: "aborted_streaming",
            user_message_uuid: harness.promptUuid(0),
          }),
        );
        assert.isFalse(harness.events.some((event) => event.type === "turn.terminal"));
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "command_lifecycle",
            command_uuid: resent.uuid,
            state: "started",
            uuid: "00000000-0000-4000-8000-000000039604",
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        yield* expectStatuses(["pending", "completed"]);
      }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  const truncatedPngBytes = pngBytes.subarray(0, 40);
  const heicBytes = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypheic")]);
  it.effect.each([
    { mimeType: "IMAGE/PNG", bytes: pngBytes, sentAs: "image/png" },
    { mimeType: "image/jpg", bytes: pngBytes, sentAs: "image/png" },
    { mimeType: "image/heic", bytes: pngBytes, sentAs: "image/png" },
    { mimeType: "image/png", bytes: truncatedPngBytes, sentAs: undefined },
    { mimeType: "image/heic", bytes: heicBytes, sentAs: undefined },
    { mimeType: "image/png", bytes: heicBytes, sentAs: undefined },
  ] as const)(
    "sends an image declared $mimeType by the type its bytes have, or as its path only",
    ({ mimeType, bytes, sentAs }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const harness = yield* makeWakeHarness;
        const image = ChatImageAttachment.make({
          type: "image",
          id: ChatAttachmentId.make("declared-image"),
          name: "photo.img",
          mimeType,
          sizeBytes: bytes.length,
        });
        const imagePath = path.join(harness.attachmentsDir, attachmentRelativePath(image)!);
        yield* fileSystem.writeFile(imagePath, bytes);
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("declared-image-turn"),
            text: "What is in this photo?",
            attachments: [image],
          }),
        );
        const content = harness.offeredMessages[0]?.message.content;
        assert.isArray(content);
        if (!Array.isArray(content)) return;
        assert.deepEqual(
          content.filter((block) => block.type === "image"),
          sentAs === undefined
            ? []
            : [
                {
                  type: "image",
                  source: { type: "base64", media_type: sentAs, data: bytes.toString("base64") },
                },
              ],
        );
        assert.include(encodeJsonString(content), JSON.stringify(imagePath).slice(1, -1));
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "defers steer background move grace and retry windows while Bash/PowerShell awaits user approval",
    () =>
      Effect.gen(function* () {
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const moves: Array<string> = [];
        let firstApproved = false;
        let attemptsAfterApprove = 0;
        const harness = yield* makeWakeHarnessWithOptions({
          backgroundTasks: (id) =>
            Effect.sync(() => {
              moves.push(id);
              if (id === "tool-approve-wait") {
                if (!firstApproved) return false;
                attemptsAfterApprove += 1;
                return attemptsAfterApprove >= 2;
              }
              return true;
            }),
        });
        const input = makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-steer-approval-wait"),
          text: "Run commands requiring approval.",
          attachments: [],
          runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: "/workspace",
          }),
        });
        yield* harness.runtime.startTurn({
          ...input,
          appThread: { ...input.appThread, runtimeMode: "approval-required" },
        });
        const providerTurnId = idAllocator.derive.providerTurn({
          driver: ClaudeAdapter.CLAUDE_PROVIDER,
          nativeTurnId: `turn:${input.attemptId}`,
        });
        const canUseTool = harness.getOpenedOptions()?.canUseTool;
        assert.isDefined(canUseTool);

        const openApproval = (
          toolName: "Bash" | "PowerShell",
          toolUseID: string,
          command: string,
        ) =>
          Effect.gen(function* () {
            const decision = yield* Effect.promise(() =>
              canUseTool!(
                toolName,
                { command },
                {
                  signal: new AbortController().signal,
                  toolUseID,
                  requestId: `req-${toolUseID}`,
                },
              ),
            ).pipe(Effect.forkScoped);
            const event = yield* Queue.take(harness.runtimeRequestReceipts);
            assert.equal(event.runtimeRequest.status, "pending");
            return { requestId: event.runtimeRequest.id, decision };
          });

        const sendSteer = (id: string, text: string) =>
          harness.runtime.steerTurn({
            threadId: harness.threadId,
            runId: input.runId,
            providerThread: harness.providerThread,
            providerTurnId,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make(id),
              text,
              attachments: [],
            },
          });

        // Case A: steer arrives while Bash awaits approval for 25s (> 3s grace + 15s retry window).
        const first = yield* openApproval("Bash", "tool-approve-wait", "sleep 60");
        yield* sendSteer("steer-during-approval", "Switch plans.");
        yield* TestClock.adjust("25 seconds");
        assert.deepEqual(moves, []);
        firstApproved = true;
        yield* harness.runtime.respondToRuntimeRequest({
          requestId: first.requestId,
          decision: "accept",
        });
        assert.equal((yield* Fiber.join(first.decision))?.behavior, "allow");
        // Full 3s grace starts from approval time, not when canUseTool arrived.
        yield* TestClock.adjust(2_999);
        assert.deepEqual(moves, []);
        yield* TestClock.adjust(1);
        assert.deepEqual(moves, ["tool-approve-wait"]);
        // First backgroundTasks call returned false; retry succeeds 1s later.
        yield* TestClock.adjust("1 second");
        assert.deepEqual(moves, ["tool-approve-wait", "tool-approve-wait"]);

        // Case B: assistant tool_use arrives before canUseTool while steer is already pending;
        // entering approval wait cancels the pre-approval move fiber and resets grace on approval.
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "assistant",
            uuid: "00000000-0000-4000-8000-000000015791",
            session_id: WAKE_NATIVE_SESSION,
            parent_tool_use_id: null,
            message: {
              id: "msg_pre_steer_powershell",
              type: "message",
              role: "assistant",
              model: "claude-sonnet-4-6",
              content: [
                {
                  type: "tool_use",
                  id: "tool-pre-steer",
                  name: "PowerShell",
                  input: { command: "Start-Sleep 60" },
                },
              ],
            },
          }),
        );
        yield* TestClock.adjust("1 second");
        const second = yield* openApproval("PowerShell", "tool-pre-steer", "Start-Sleep 60");
        yield* TestClock.adjust("25 seconds");
        assert.deepEqual(moves, ["tool-approve-wait", "tool-approve-wait"]);
        yield* harness.runtime.respondToRuntimeRequest({
          requestId: second.requestId,
          decision: "accept",
        });
        assert.equal((yield* Fiber.join(second.decision))?.behavior, "allow");
        yield* TestClock.adjust(2_999);
        assert.deepEqual(moves, ["tool-approve-wait", "tool-approve-wait"]);
        yield* TestClock.adjust(1);
        assert.deepEqual(moves, ["tool-approve-wait", "tool-approve-wait", "tool-pre-steer"]);

        // Case C: user declines approval — a subsequent steer before tool_result never moves it.
        const declined = yield* openApproval("Bash", "tool-declined", "rm -rf /tmp/nope");
        yield* harness.runtime.respondToRuntimeRequest({
          requestId: declined.requestId,
          decision: "decline",
        });
        assert.equal((yield* Fiber.join(declined.decision))?.behavior, "deny");
        yield* sendSteer("steer-after-decline", "Never mind.");
        yield* TestClock.adjust("10 seconds");
        assert.deepEqual(moves, ["tool-approve-wait", "tool-approve-wait", "tool-pre-steer"]);
      }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "starts steer background move grace from approval when a steer arrives after approval",
    () =>
      Effect.gen(function* () {
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const moves: Array<string> = [];
        const harness = yield* makeWakeHarnessWithOptions({
          backgroundTasks: (id) =>
            Effect.sync(() => {
              moves.push(id);
              return true;
            }),
        });
        const input = makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-steer-after-approval"),
          text: "Run a command requiring approval.",
          attachments: [],
          runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: "/workspace",
          }),
        });
        yield* harness.runtime.startTurn({
          ...input,
          appThread: { ...input.appThread, runtimeMode: "approval-required" },
        });
        const providerTurnId = idAllocator.derive.providerTurn({
          driver: ClaudeAdapter.CLAUDE_PROVIDER,
          nativeTurnId: `turn:${input.attemptId}`,
        });
        const canUseTool = harness.getOpenedOptions()?.canUseTool;
        assert.isDefined(canUseTool);

        const decision = yield* Effect.promise(() =>
          canUseTool!(
            "Bash",
            { command: "sleep 60" },
            {
              signal: new AbortController().signal,
              toolUseID: "tool-post-approval-steer",
              requestId: "req-post-approval-steer",
            },
          ),
        ).pipe(Effect.forkScoped);
        const event = yield* Queue.take(harness.runtimeRequestReceipts);
        // User takes 25s to review and approve before steering.
        yield* TestClock.adjust("25 seconds");
        yield* harness.runtime.respondToRuntimeRequest({
          requestId: event.runtimeRequest.id,
          decision: "accept",
        });
        assert.equal((yield* Fiber.join(decision))?.behavior, "allow");

        // User steers 1s after approval; remaining grace must be 2s (3s from approval), not 0ms.
        yield* TestClock.adjust("1 second");
        yield* harness.runtime.steerTurn({
          threadId: harness.threadId,
          runId: input.runId,
          providerThread: harness.providerThread,
          providerTurnId,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("steer-after-approval"),
            text: "Check something else first.",
            attachments: [],
          },
        });
        yield* TestClock.adjust(1_999);
        assert.deepEqual(moves, []);
        yield* TestClock.adjust(1);
        assert.deepEqual(moves, ["tool-post-approval-steer"]);
      }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "never background-moves a tool call whose approval was aborted or denied while held for prompt echo",
    () =>
      Effect.gen(function* () {
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const moves: Array<string> = [];
        const harness = yield* makeWakeHarnessWithOptions({
          backgroundTasks: (id) =>
            Effect.sync(() => {
              moves.push(id);
              return true;
            }),
        });
        const approvalPolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: "/workspace",
          approvalPolicy: "never",
        });
        const now = yield* DateTime.now;
        const stamp = (frame: SDKMessage) =>
          claudeSdkFrame({ ...frame, user_message_uuid: harness.promptUuid(0) });
        // Complete turn 1 with an early prompt echo so turn 2 holds root frames until its echo/card.
        yield* harness.runtime.startTurn({
          ...makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-steer-held-echo-prime"),
            text: "First.",
            attachments: [],
            runtimePolicy: approvalPolicy,
          }),
          appThread: {
            ...makeClaudeTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now,
              attemptId: RunAttemptId.make("attempt-steer-held-echo-prime"),
              text: "First.",
              attachments: [],
              runtimePolicy: approvalPolicy,
            }).appThread,
            runtimeMode: "approval-required",
          },
        });
        yield* Queue.offer(
          harness.sdkMessages,
          stamp(
            makeAssistantTextFrame({
              uuid: "00000000-0000-4000-8000-000000015793",
              text: "One.",
            }),
          ),
        );
        yield* Queue.offer(
          harness.sdkMessages,
          stamp(
            makeResultFrame({
              uuid: "00000000-0000-4000-8000-000000015794",
              result: "One.",
            }),
          ),
        );
        yield* harness.awaitTerminal(1);

        const input = makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-steer-denied-or-aborted"),
          text: "Run commands with approval edge cases.",
          attachments: [],
          providerTurnOrdinal: 2,
          runtimePolicy: approvalPolicy,
        });
        yield* harness.runtime.startTurn({
          ...input,
          appThread: { ...input.appThread, runtimeMode: "approval-required" },
        });
        const providerTurnId = idAllocator.derive.providerTurn({
          driver: ClaudeAdapter.CLAUDE_PROVIDER,
          nativeTurnId: `turn:${input.attemptId}`,
        });
        const canUseTool = harness.getOpenedOptions()?.canUseTool;
        assert.isDefined(canUseTool);

        // Held assistant frame contains a Bash call and an AskUserQuestion call.
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "assistant",
            uuid: "00000000-0000-4000-8000-000000015795",
            session_id: WAKE_NATIVE_SESSION,
            parent_tool_use_id: null,
            message: {
              id: "msg_held_denied_bash",
              type: "message",
              role: "assistant",
              model: "claude-sonnet-4-6",
              content: [
                {
                  type: "tool_use",
                  id: "tool-held-denied",
                  name: "Bash",
                  input: { command: "sleep 60" },
                },
                {
                  type: "tool_use",
                  id: "tool-held-question",
                  name: "AskUserQuestion",
                  input: {
                    questions: [
                      {
                        header: "Confirm",
                        question: "Continue?",
                        options: [{ label: "Yes", description: "Continue" }],
                        multiSelect: false,
                      },
                    ],
                  },
                },
              ],
            },
          }),
        );
        assert.isFalse(
          harness.events.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId === "tool-held-denied",
          ),
          "the tool call was not held for the prompt echo",
        );
        // Auto-denied while heldForEcho is true (before tool-held-denied enters context.toolCalls).
        const deniedResult = yield* Effect.promise(() =>
          canUseTool!(
            "Bash",
            { command: "sleep 60" },
            {
              signal: new AbortController().signal,
              toolUseID: "tool-held-denied",
              requestId: "req-held-denied",
            },
          ),
        );
        assert.equal(deniedResult?.behavior, "deny");

        // User steers, then AskUserQuestion releases held root frames into context.toolCalls.
        yield* harness.runtime.steerTurn({
          threadId: harness.threadId,
          runId: input.runId,
          providerThread: harness.providerThread,
          providerTurnId,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("steer-held-denied"),
            text: "Wait.",
            attachments: [],
          },
        });
        const questionController = yield* Effect.sync(() => new AbortController());
        const questionDecision = yield* Effect.promise(() =>
          canUseTool!(
            "AskUserQuestion",
            {
              questions: [
                {
                  header: "Confirm",
                  question: "Continue?",
                  options: [{ label: "Yes", description: "Continue" }],
                  multiSelect: false,
                },
              ],
            },
            {
              signal: questionController.signal,
              toolUseID: "tool-held-question",
              requestId: "req-held-question",
            },
          ),
        ).pipe(Effect.forkScoped);
        yield* Queue.take(harness.runtimeRequestReceipts);
        yield* TestClock.adjust("10 seconds");
        // Denied tool-held-denied must never be moved even after held frames release.
        assert.deepEqual(moves, []);
        questionController.abort();
        yield* Fiber.join(questionDecision);
      }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "does not schedule steer background moves when an approval card aborts via signal",
    () =>
      Effect.gen(function* () {
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const moves: Array<string> = [];
        const harness = yield* makeWakeHarnessWithOptions({
          backgroundTasks: (id) =>
            Effect.sync(() => {
              moves.push(id);
              return true;
            }),
        });
        const input = makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-steer-aborted-approval"),
          text: "Run a command whose approval aborts.",
          attachments: [],
          runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: "/workspace",
          }),
        });
        yield* harness.runtime.startTurn({
          ...input,
          appThread: { ...input.appThread, runtimeMode: "approval-required" },
        });
        const providerTurnId = idAllocator.derive.providerTurn({
          driver: ClaudeAdapter.CLAUDE_PROVIDER,
          nativeTurnId: `turn:${input.attemptId}`,
        });
        const canUseTool = harness.getOpenedOptions()?.canUseTool;
        assert.isDefined(canUseTool);

        // Case 1: SDK signal aborts while waiting on the approval card.
        const controller = yield* Effect.sync(() => new AbortController());
        const decision = yield* Effect.promise(() =>
          canUseTool!(
            "Bash",
            { command: "sleep 60" },
            {
              signal: controller.signal,
              toolUseID: "tool-aborted-approval",
              requestId: "req-aborted-approval",
            },
          ),
        ).pipe(Effect.forkScoped);
        yield* Queue.take(harness.runtimeRequestReceipts);
        yield* harness.runtime.steerTurn({
          threadId: harness.threadId,
          runId: input.runId,
          providerThread: harness.providerThread,
          providerTurnId,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("steer-aborted-approval"),
            text: "Stop that.",
            attachments: [],
          },
        });
        controller.abort();
        assert.equal((yield* Fiber.join(decision))?.behavior, "deny");
        // Drain the cancelled runtime_request.updated receipt emitted for Case 1.
        yield* Queue.take(harness.runtimeRequestReceipts);
        yield* TestClock.adjust("10 seconds");
        assert.deepEqual(moves, []);

        // Case 2: An acceptForSession response wins the wait right as the SDK signal aborts
        // during listener cleanup: both PermissionResult and steer state must normalize to cancel/deny.
        const raceController = yield* Effect.sync(() => new AbortController());
        const originalRemoveListener = raceController.signal.removeEventListener.bind(
          raceController.signal,
        );
        raceController.signal.removeEventListener = ((
          ...args: Parameters<AbortSignal["removeEventListener"]>
        ) => {
          originalRemoveListener(...args);
          if (args[0] === "abort") raceController.abort();
        }) as AbortSignal["removeEventListener"];
        const racedDecision = yield* Effect.promise(() =>
          canUseTool!(
            "Bash",
            { command: "sleep 60" },
            {
              signal: raceController.signal,
              toolUseID: "tool-raced-abort-approval",
              requestId: "req-raced-abort-approval",
            },
          ),
        ).pipe(Effect.forkScoped);
        const racedReceipt = yield* Queue.take(harness.runtimeRequestReceipts);
        yield* harness.runtime.respondToRuntimeRequest({
          requestId: racedReceipt.runtimeRequest.id,
          decision: "acceptForSession",
        });
        const racedResult = yield* Fiber.join(racedDecision);
        assert.equal(racedResult?.behavior, "deny");
        yield* TestClock.adjust("10 seconds");
        assert.deepEqual(moves, []);
      }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  // regression: #38284 an MCP app's update-model-context note must reach Claude's next turn
  it.effect("sends MCP app model context with the next Claude turn", () =>
    Effect.gen(function* () {
      const backgrounding = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const harness = yield* makeWakeHarnessWithOptions({
        close: (sdkMessages) => Queue.shutdown(sdkMessages),
        freshQueueOnReopen: true,
        backgroundTasks: () =>
          Deferred.succeed(backgrounding, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as(true),
          ),
      });
      type Note = { readonly key: string; readonly text: string; readonly lineDelta?: true };
      const noteSetAt = "2026-11-23T14:02:17.000Z";
      const runTurn = Effect.fnUntraced(function* (
        ordinal: number,
        note: string,
        extra: ReadonlyArray<Note> = [],
        text = "What did the app report?",
        modelSelection?: ModelSelection,
      ) {
        const offered = harness.offeredMessages.length;
        yield* harness.runtime.startTurn({
          ...makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`mcp-app-context-${ordinal}`),
            providerTurnOrdinal: ordinal,
            text,
            attachments: [],
            ...(modelSelection === undefined ? {} : { modelSelection }),
          }),
          appContext: [{ key: "mcp_app_item-1", text: note, updatedAt: noteSetAt }, ...extra],
        });
        return lastOffered(offered);
      });
      // Fails when the call offered no prompt, so a notInclude cannot read an older one.
      const lastOffered = (before: number) => {
        assert.equal(harness.offeredMessages.length, before + 1);
        const content = harness.offeredMessages.at(-1)?.message.content;
        return typeof content === "string"
          ? content
          : (content ?? []).map((block) => (block.type === "text" ? block.text : "")).join("\n");
      };
      const steer = Effect.fnUntraced(function* (
        ordinal: number,
        note: string,
        extra: ReadonlyArray<Note> = [],
      ) {
        const attemptId = `mcp-app-context-${ordinal}`;
        const offered = harness.offeredMessages.length;
        yield* harness.runtime.steerTurn({
          threadId: harness.threadId,
          runId: RunId.make(`run-${attemptId}`),
          providerThread: harness.providerThread,
          providerTurnId: (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
            driver: ClaudeAdapter.CLAUDE_PROVIDER,
            nativeTurnId: `turn:${attemptId}`,
          }),
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make(`steer-${attemptId}-${harness.offeredMessages.length}`),
            text: "What did the app report now?",
            attachments: [],
          },
          appContext: [{ key: "mcp_app_item-1", text: note }, ...extra],
        });
        return lastOffered(offered);
      });
      const finishTurn = Effect.fnUntraced(function* (ordinal: number) {
        yield* harness.offerAndWait(
          makeResultFrame({ uuid: `mcp-app-context-result-${ordinal}`, result: "Done." }),
        );
        yield* Queue.take(harness.terminalReceipts);
      });

      const interruptTurn = Effect.fnUntraced(function* (ordinal: number) {
        yield* harness.runtime.interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
            driver: ClaudeAdapter.CLAUDE_PROVIDER,
            nativeTurnId: `turn:mcp-app-context-${ordinal}`,
          }),
        });
        assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "interrupted");
      });
      const compact = (uuid: string) =>
        harness.offerAndWait(
          claudeSdkFrame({
            type: "system",
            subtype: "compact_boundary",
            compact_metadata: { trigger: "auto", pre_tokens: 1500, post_tokens: 400 },
            uuid,
            session_id: WAKE_NATIVE_SESSION,
          }),
        );

      assert.include(yield* runTurn(0, "Created Jira issue PROJ-42"), "PROJ-42");
      // A turn that does not complete may not have put the note in Claude's history.
      yield* interruptTurn(0);
      assert.include(yield* runTurn(1, "Created Jira issue PROJ-42"), "PROJ-42");
      yield* finishTurn(1);
      // Only a leading `/name` runs as a command and holds its note; a leading path does not.
      // Without an Ultrathink prefix the prompt opens with the text itself.
      const high = { ...CLAUDE_TEST_MODEL_SELECTION, options: [{ id: "effort", value: "high" }] };
      const otherTurn = (ordinal: number, note: string, text: string) =>
        runTurn(
          ordinal,
          "Created Jira issue PROJ-42",
          [{ key: `mcp_app_item-${ordinal}`, text: note }],
          text,
          high,
        );
      assert.include(yield* otherTurn(100, "Log note", "/tmp/app.log crashed"), "Log note");
      yield* finishTurn(100);
      assert.notInclude(yield* otherTurn(101, "Command note", " /review"), "Command note");
      yield* finishTurn(101);
      // Already in Claude's history: resending it every turn would only grow the context.
      assert.notInclude(yield* runTurn(2, "Created Jira issue PROJ-42"), "PROJ-42");
      // regression: #38541 a note the app changes mid-turn rides on the next steer, once.
      assert.notInclude(yield* steer(2, "Created Jira issue PROJ-42"), "PROJ-42");
      assert.include(yield* steer(2, "Created Jira issue PROJ-44"), "PROJ-44");
      assert.notInclude(yield* steer(2, "Created Jira issue PROJ-44"), "PROJ-44");
      yield* finishTurn(2);
      assert.notInclude(yield* runTurn(3, "Created Jira issue PROJ-44"), "PROJ-44");
      yield* finishTurn(3);
      // The memory index goes whole once, then as the lines that changed since Claude's copy. A
      // dropped steer's delta is not marked seen; after a compaction the index goes whole again.
      const memoryIndex = (revision = 0): ReadonlyArray<Note> => [
        {
          key: "onicode_memory",
          lineDelta: true,
          text: [
            "Onicode's memory.",
            "## This repository",
            ...Array.from({ length: 30 }, (_, n) =>
              [3, 7, 11].slice(0, revision).includes(n)
                ? `- [Note ${n}](note-${n}.md) (project): fact ${n}, revised`
                : `- [Note ${n}](note-${n}.md) (project): fact ${n}`,
            ),
          ].join("\n"),
        },
      ];
      const revisedLine = "+- [Note 3](note-3.md) (project): fact 3, revised";
      assert.include(yield* runTurn(200, "Created Jira issue PROJ-44", memoryIndex()), "fact 29");
      yield* finishTurn(200);
      assert.notInclude(
        yield* runTurn(201, "Created Jira issue PROJ-44", memoryIndex()),
        "Onicode's memory",
      );
      const deltaSteer = harness.offeredMessages.length;
      const delta = yield* steer(201, "Created Jira issue PROJ-44", memoryIndex(1));
      assert.include(delta, `${APP_CONTEXT_DELTA_HEADER}\n## This repository\n${revisedLine}<`);
      assert.notInclude(delta, "fact 29");
      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "command_lifecycle",
          command_uuid: harness.promptUuid(deltaSteer),
          state: "cancelled",
          uuid: "00000000-0000-4000-8000-000000097001",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      yield* finishTurn(201);
      const resentDelta = yield* runTurn(202, "Created Jira issue PROJ-44", memoryIndex(1));
      assert.include(resentDelta, revisedLine);
      assert.notInclude(resentDelta, "fact 29");
      yield* compact("00000000-0000-4000-8000-000000097002");
      yield* finishTurn(202);
      assert.include(yield* runTurn(203, "Created Jira issue PROJ-44", memoryIndex(1)), "fact 29");
      yield* finishTurn(203);
      // A second steer cannot build on the first one's copy, which Claude may drop: it goes whole.
      assert.notInclude(
        yield* runTurn(204, "Created Jira issue PROJ-44", memoryIndex(1)),
        "Onicode's memory",
      );
      const firstSteer = harness.offeredMessages.length;
      assert.include(
        yield* steer(204, "Created Jira issue PROJ-44", memoryIndex(2)),
        APP_CONTEXT_DELTA_HEADER,
      );
      const wholeSteer = yield* steer(204, "Created Jira issue PROJ-44", memoryIndex(3));
      assert.include(wholeSteer, "fact 29");
      assert.notInclude(wholeSteer, APP_CONTEXT_DELTA_HEADER);
      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "command_lifecycle",
          command_uuid: harness.promptUuid(firstSteer),
          state: "cancelled",
          uuid: "00000000-0000-4000-8000-000000097003",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      yield* finishTurn(204);
      assert.notInclude(
        yield* runTurn(205, "Created Jira issue PROJ-44", memoryIndex(3)),
        "Onicode's memory",
      );
      yield* finishTurn(205);
      assert.include(yield* runTurn(4, "Created Jira issue PROJ-43"), "PROJ-43");
      yield* compact("00000000-0000-4000-8000-000000038284");
      yield* finishTurn(4);
      // Compaction summarizes the note away, so the next turn carries it again.
      // The resent note says when it was set, so it does not read as news.
      assert.match(
        yield* runTurn(5, "Created Jira issue PROJ-43"),
        new RegExp(
          `<external_mcp_app_item-1 nonce="[\\w-]+" updated_at="${noteSetAt}">Created Jira issue PROJ-43`,
        ),
      );
      yield* finishTurn(5);
      // A stopped turn's prompt can stay in Claude's history while its last steer is dropped
      // unread, so no note the turn sent counts as delivered.
      assert.include(yield* runTurn(6, "Created Jira issue PROJ-44"), "PROJ-44");
      assert.include(yield* steer(6, "Created Jira issue PROJ-43"), "PROJ-43");
      yield* interruptTurn(6);
      assert.include(yield* runTurn(7, "Created Jira issue PROJ-43"), "PROJ-43");
      yield* finishTurn(7);
      // A dropped steer takes back only the notes that still stand as it sent them.
      assert.notInclude(yield* runTurn(8, "Created Jira issue PROJ-43"), "PROJ-43");
      const boardB = { key: "mcp_app_item-2", text: "Board B1" };
      const boardC = { key: "mcp_app_item-3", text: "Board C1" };
      const droppedSteer = harness.offeredMessages.length;
      assert.include(yield* steer(8, "Created Jira issue PROJ-43", [boardB]), "Board B1");
      const readSteer = yield* steer(8, "Created Jira issue PROJ-43", [boardB, boardC]);
      assert.notInclude(readSteer, "Board B1");
      assert.include(readSteer, "Board C1");
      for (const [index, state] of [
        [droppedSteer, "cancelled"],
        [droppedSteer + 1, "started"],
      ] as const) {
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "command_lifecycle",
            command_uuid: harness.promptUuid(index),
            state,
            uuid: `00000000-0000-4000-8000-00000003829${index - droppedSteer}`,
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
      }
      yield* finishTurn(8);
      const afterDrop = yield* runTurn(9, "Created Jira issue PROJ-43", [boardB, boardC]);
      assert.include(afterDrop, "Board B1");
      assert.notInclude(afterDrop, "Board C1");
      // Two dropped steers that replaced the same note leave the one Claude read.
      const boardB2 = { key: boardB.key, text: "Board B2" };
      const sameKey = harness.offeredMessages.length;
      assert.include(yield* steer(9, "Created Jira issue PROJ-43", [boardB2]), "Board B2");
      assert.include(
        yield* steer(9, "Created Jira issue PROJ-43", [{ key: boardB.key, text: "Board B3" }]),
        "Board B3",
      );
      for (const index of [sameKey, sameKey + 1]) {
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "command_lifecycle",
            command_uuid: harness.promptUuid(index),
            state: "cancelled",
            uuid: `00000000-0000-4000-8000-00000003830${index - sameKey}`,
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
      }
      yield* finishTurn(9);
      const afterSameKeyDrops = yield* runTurn(10, "Created Jira issue PROJ-43", [boardB2]);
      assert.notInclude(afterSameKeyDrops, "PROJ-43");
      assert.include(afterSameKeyDrops, "Board B2");
      // A steer dropped after a compaction takes back nothing: a later steer resent its note.
      const boardD = { key: "mcp_app_item-4", text: "Board D1" };
      const beforeCompaction = harness.offeredMessages.length;
      assert.include(yield* steer(10, "Created Jira issue PROJ-43", [boardD]), "Board D1");
      yield* compact("00000000-0000-4000-8000-000000038310");
      assert.include(yield* steer(10, "Created Jira issue PROJ-43", [boardD]), "Board D1");
      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "command_lifecycle",
          command_uuid: harness.promptUuid(beforeCompaction),
          state: "cancelled",
          uuid: "00000000-0000-4000-8000-000000038311",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      assert.notInclude(yield* steer(10, "Created Jira issue PROJ-43", [boardD]), "Board D1");
      // Dropped steers hand a note back to the steer it replaced, even when two sent the same text.
      const boardE = (text: string) => [{ key: "mcp_app_item-5", text }];
      const firstBoardE = harness.offeredMessages.length;
      for (const text of ["Board E0", "Board E1", "Board E2", "Board E1", "Board E3"]) {
        assert.include(yield* steer(10, "Created Jira issue PROJ-43", boardE(text)), text);
      }
      for (const [index, state] of [
        [0, "started"],
        [1, "cancelled"],
        [2, "started"],
        [3, "started"],
        [4, "cancelled"],
      ] as const) {
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "command_lifecycle",
            command_uuid: harness.promptUuid(firstBoardE + index),
            state,
            uuid: `00000000-0000-4000-8000-00000003832${index}`,
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
      }
      // Claude last read "Board E1", so the earlier "Board E0" goes again.
      const resent = yield* steer(10, "Created Jira issue PROJ-43", boardE("Board E0"));
      assert.include(resent, "Board E0");
      // A steer sent after compaction resends notes even while a foreground subagent runs,
      // and schedules moving that subagent to the background after the grace window.
      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "system",
          subtype: "task_started",
          task_id: "mcp-app-context-task",
          tool_use_id: "mcp-app-context-tool",
          description: "Audit",
          subagent_type: "general-purpose",
          is_backgrounded: false,
          task_type: "local_agent",
          prompt: "Audit.",
          uuid: "00000000-0000-4000-8000-000000038285",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      yield* compact("00000000-0000-4000-8000-000000038286");
      assert.include(yield* steer(10, "Created Jira issue PROJ-43"), "PROJ-43");
      yield* TestClock.adjust("3 seconds");
      yield* Deferred.await(backgrounding);
      yield* Deferred.succeed(release, undefined);
    }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  it.effect("shows automatic compaction before its boundary and completes the same item", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      const observeCompactions = Effect.fnUntraced(function* (uuid: string) {
        // A later notice receipt confirms the event subscriber consumed preceding updates.
        yield* Queue.offer(
          harness.sdkMessages,
          claudeSdkFrame({
            type: "system",
            subtype: "informational",
            content: "Context checkpoint",
            level: "warning",
            session_id: WAKE_NATIVE_SESSION,
            uuid,
          }),
        );
        yield* Queue.take(harness.systemNoticeReceipts);
        return harness.events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "compaction"
            ? [event.turnItem]
            : [],
        );
      });
      yield* harness.runtime.startTurn({
        ...makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("claude-auto-compact-attempt"),
          text: "Continue working.",
          attachments: [],
        }),
        userInstructions: '<user_instructions source="onicode">\nUse pnpm.\n</user_instructions>',
        appContext: [{ key: "onicode_memory", text: "- staging-db: port 6650", lineDelta: true }],
      });
      for (const index of [1, 2]) {
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "system",
            subtype: "status",
            status: "compacting",
            uuid: `00000000-0000-4000-8000-00000000021${index}`,
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
      }
      const beforeBoundary = yield* observeCompactions("00000000-0000-4000-8000-000000000215");
      assert.lengthOf(beforeBoundary, 1);
      const running = beforeBoundary[0]!;
      assert.equal(running.status, "running");
      assert.isNull(running.completedAt);
      assert.isNotNull(running.startedAt);

      yield* TestClock.adjust(1_000);
      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "system",
          subtype: "status",
          status: null,
          compact_result: "success",
          uuid: "00000000-0000-4000-8000-000000000222",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      const reported = yield* observeCompactions("00000000-0000-4000-8000-000000000223");
      assert.lengthOf(reported, 2);
      assert.equal(reported[1]?.id, running.id);
      assert.equal(reported[1]?.status, "completed");
      assert.isUndefined(reported[1]?.afterTokenCount);
      assert.isEmpty(harness.terminalEvents());
      yield* TestClock.adjust(1_000);
      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "system",
          subtype: "compact_boundary",
          compact_metadata: { trigger: "auto", pre_tokens: 1500, post_tokens: 400 },
          uuid: "00000000-0000-4000-8000-000000000213",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      const afterBoundary = yield* observeCompactions("00000000-0000-4000-8000-000000000216");
      assert.lengthOf(afterBoundary, 3);
      const completed = afterBoundary[2]!;
      assert.equal(completed.status, "completed");
      assert.equal(completed.id, running.id);
      assert.equal(completed.ordinal, running.ordinal);
      assert.deepEqual(completed.startedAt, running.startedAt);
      assert.equal(completed.beforeTokenCount, 1500);
      assert.equal(completed.afterTokenCount, 400);
      // Its SessionStart hook restated the turn's instructions, so the next prompt need not.
      assert.isTrue(completed.instructionsRestated);
      // The rest of the turn runs on the summary and the kept prompt, which carried only the notes
      // that changed, so the hook gives the turn's notes back whole as well.
      const restated = yield* Effect.forEach(
        (harness.getOpenedOptions()?.hooks?.SessionStart ?? []).flatMap((matcher) => matcher.hooks),
        (hook) =>
          Effect.promise(() =>
            hook(
              {
                hook_event_name: "SessionStart",
                source: "compact",
                session_id: WAKE_NATIVE_SESSION,
                transcript_path: "/transcript.jsonl",
                cwd: "/workspace",
              },
              undefined,
              { signal: new AbortController().signal },
            ),
          ),
        { concurrency: "unbounded" },
      );
      const restatedText = JSON.stringify(restated);
      assert.include(restatedText, "Use pnpm.");
      assert.include(restatedText, "staging-db: port 6650");
      assert.deepEqual(completed.completedAt, reported[1]?.completedAt);

      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "system",
          subtype: "compact_boundary",
          compact_metadata: { trigger: "manual", pre_tokens: 2000, post_tokens: 500 },
          uuid: "00000000-0000-4000-8000-000000000217",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "system",
          subtype: "status",
          status: "compacting",
          uuid: "00000000-0000-4000-8000-000000000218",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      const nextCompactions = yield* observeCompactions("00000000-0000-4000-8000-000000000219");
      assert.lengthOf(nextCompactions, 5);
      const boundaryOnly = nextCompactions[3]!;
      const nextRunning = nextCompactions[4]!;
      assert.equal(boundaryOnly.status, "completed");
      assert.notEqual(boundaryOnly.id, completed.id);
      assert.isAbove(boundaryOnly.ordinal, completed.ordinal);
      assert.equal(boundaryOnly.beforeTokenCount, 2000);
      assert.equal(boundaryOnly.afterTokenCount, 500);
      assert.equal(nextRunning.status, "running");
      assert.notEqual(nextRunning.id, boundaryOnly.id);
      assert.isAbove(nextRunning.ordinal, boundaryOnly.ordinal);

      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "system",
          subtype: "status",
          status: null,
          permissionMode: "default",
          uuid: "00000000-0000-4000-8000-000000000233",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      assert.deepEqual(
        yield* observeCompactions("00000000-0000-4000-8000-000000000234"),
        nextCompactions,
      );

      let retryRunning = nextRunning;
      for (const [index, outcome] of [
        { compact_result: "failed", compact_error: "Temporary compaction failure." },
        {},
      ].entries()) {
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "system",
            subtype: "status",
            status: null,
            ...outcome,
            uuid: `00000000-0000-4000-8000-00000000024${index}`,
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        const stopped = yield* observeCompactions(`00000000-0000-4000-8000-00000000025${index}`);
        assert.lengthOf(stopped, 6 + index * 2);
        const settled = stopped.at(-1)!;
        assert.equal(settled.id, retryRunning.id);
        assert.equal(settled.ordinal, retryRunning.ordinal);
        assert.deepEqual(settled.startedAt, retryRunning.startedAt);
        assert.equal(
          settled.status,
          outcome.compact_result === "failed" ? "failed" : "interrupted",
        );
        assert.equal(
          settled.title,
          outcome.compact_result === "failed"
            ? "Context compaction failed"
            : "Context compaction stopped",
        );
        assert.isNotNull(settled.completedAt);
        assert.isEmpty(harness.terminalEvents());

        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "system",
            subtype: "status",
            status: "compacting",
            uuid: `00000000-0000-4000-8000-00000000026${index}`,
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        const retried = yield* observeCompactions(`00000000-0000-4000-8000-00000000027${index}`);
        assert.lengthOf(retried, stopped.length + 1);
        retryRunning = retried.at(-1)!;
        assert.equal(retryRunning.status, "running");
        assert.notEqual(retryRunning.id, settled.id);
        assert.isAbove(retryRunning.ordinal, settled.ordinal);
      }

      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "system",
          subtype: "compact_boundary",
          compact_metadata: { trigger: "auto", pre_tokens: 3000, post_tokens: 600 },
          uuid: "00000000-0000-4000-8000-000000000220",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      const allCompactions = yield* observeCompactions("00000000-0000-4000-8000-000000000221");
      assert.lengthOf(allCompactions, 10);
      assert.equal(allCompactions[9]?.id, retryRunning.id);
      assert.equal(allCompactions[9]?.ordinal, retryRunning.ordinal);
      assert.equal(allCompactions[9]?.status, "completed");
      assert.equal(allCompactions[9]?.beforeTokenCount, 3000);
      assert.equal(allCompactions[9]?.afterTokenCount, 600);

      yield* Queue.offer(
        harness.sdkMessages,
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000000214",
          result: "Work complete.",
        }),
      );
      yield* Queue.take(harness.terminalReceipts);
      assert.deepEqual(
        harness.events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "compaction"
            ? [event.turnItem]
            : [],
        ),
        allCompactions,
      );
    }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  describe("Claude code mode", () => {
    const READ = "return await oni.threads.read({ threadId: 't' });";
    const approvalRequired = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
      runtimeMode: "approval-required",
      interactionMode: "default",
      cwd: "/workspace",
    });
    const codeModeLayers = Layer.mergeAll(layerAdapterTest, CodeModeTestkit.driverServicesLayer);

    /** Code mode with real directories under a scoped temp root. */
    const makeCodeMode = Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-claude-cm-" });
      const codeMode: ClaudeCodeMode.ClaudeCodeMode = {
        cliVersion: Effect.undefined,
        hub: yield* HubExecControl.HubExecControl,
        dirs: {
          forThread: () =>
            Effect.succeed({
              docs: `${root}/docs`,
              spills: `${root}/spills`,
              media: `${root}/media`,
              mcpDocs: `${root}/mcp-docs`,
              index: "",
              signatures: "# Onicode script functions",
              coreSignatures: "# Onicode script functions",
            }),
          cleanupThread: () => Effect.void,
        },
      };
      return { codeMode, root };
    });

    const openCodeModeTurn = Effect.fn("openCodeModeTurn")(function* (input: {
      readonly codeMode: ClaudeCodeMode.ClaudeCodeMode;
      readonly runtimePolicy?: ProviderAdapter.ProviderAdapterRuntimePolicy;
    }) {
      const harness = yield* makeWakeHarnessWithOptions({
        codeMode: input.codeMode,
        mcp: {
          mcpServerStatus: Effect.succeed([]),
        },
      });
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      yield* mcpSessions.set({
        environmentId: EnvironmentId.make("environment-code-mode"),
        threadId: harness.threadId,
        providerSessionId: "mcp-session-code-mode",
        providerInstanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer secret-claude-token",
        browserToolsAvailable: false,
        capabilities: new Set(["code-mode"]),
      });
      const runtimePolicy = input.runtimePolicy ?? approvalRequired;
      const turnInput = makeClaudeTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId: RunAttemptId.make("attempt-claude-code-mode"),
        text: "Read the thread.",
        attachments: [],
        runtimePolicy,
      });
      yield* harness.runtime.startTurn({
        ...turnInput,
        appThread: {
          ...turnInput.appThread,
          runtimeMode: runtimePolicy.runtimeMode,
          interactionMode: runtimePolicy.interactionMode,
        },
      });
      const opened = harness.getOpenedOptions();
      assert.isDefined(opened?.canUseTool);
      return { harness, opened: opened!, canUseTool: opened!.canUseTool!, mcpSessions };
    });

    const askRunCode = (
      canUseTool: ClaudeSdk.CanUseTool,
      toolUseID: string,
      signal: AbortSignal = new AbortController().signal,
    ) =>
      Effect.promise(() =>
        canUseTool(
          ClaudeCodeMode.CLAUDE_RUN_CODE_TOOL,
          { code: READ },
          { signal, toolUseID, requestId: toolUseID },
        ),
      );

    it.effect(
      "launches with every Onicode tool but run_code named, read-only dirs and no run_code hook",
      () =>
        Effect.gen(function* () {
          const { codeMode, root } = yield* makeCodeMode;
          const { opened } = yield* openCodeModeTurn({ codeMode });
          assert.isUndefined(opened.hooks?.PreToolUse);
          assert.isUndefined(opened.hooks?.ConfigChange);
          assert.isDefined(opened.hooks?.PreCompact);
          const allowedTools = opened.allowedTools ?? [];
          assert.include(allowedTools, "mcp__onicode__send_to_user");
          assert.notInclude(allowedTools, "mcp__onicode__oni_thread_read");
          assert.notInclude(allowedTools, ClaudeCodeMode.CLAUDE_RUN_CODE_TOOL);
          assert.notInclude(allowedTools, "mcp__onicode__*");
          assert.includeMembers(opened.additionalDirectories ?? [], [
            `${root}/docs`,
            `${root}/spills`,
            `${root}/media`,
          ]);
          const settings =
            typeof opened.settings === "string" ? opened.settings : JSON.stringify(opened.settings);
          assert.include(settings, `Edit(/${root}/spills/**)`);
          const systemPrompt = opened.systemPrompt;
          assert.isTrue(
            typeof systemPrompt === "object" &&
              !Array.isArray(systemPrompt) &&
              systemPrompt.type === "preset" &&
              (systemPrompt.append ?? "").includes("# Onicode script functions"),
          );
        }).pipe(Effect.scoped, Effect.provide(codeModeLayers)),
    );

    it.effect("refuses a turn with Onicode's tools on a CLI too old for run_code", () =>
      Effect.gen(function* () {
        const { codeMode } = yield* makeCodeMode;
        const exit = yield* Effect.exit(
          openCodeModeTurn({ codeMode: { ...codeMode, cliVersion: Effect.succeed("2.1.97") } }),
        );
        assert.isTrue(Exit.isFailure(exit));
        const failure = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
        const error = Predicate.hasProperty(failure, "cause") ? failure.cause : undefined;
        assert.instanceOf(error, ClaudeAdapter.ClaudeCodeTooOldError);
        assert.include(
          isClaudeCodeTooOld(error) ? error.message : "",
          `Claude Code 2.1.97 is too old for Onicode's run_code tool. Update it to ${ClaudeCodeMode.CLAUDE_RUN_CODE_MIN_VERSION} or newer`,
        );
      }).pipe(Effect.scoped, Effect.provide(codeModeLayers)),
    );

    it.effect(
      "a run_code card goes out after held output, shows the script, offers no session grant and allows without updatedInput",
      () =>
        Effect.gen(function* () {
          const { codeMode } = yield* makeCodeMode;
          const { harness } = yield* openCodeModeTurn({ codeMode });
          const toolUseId = "toolu_run_code_card";
          const stamp = (frame: SDKMessage) =>
            claudeSdkFrame({ ...frame, user_message_uuid: harness.promptUuid(0) });
          // A first turn whose frames echo its prompt early makes the next turn hold its output.
          yield* Queue.offer(
            harness.sdkMessages,
            stamp(
              makeAssistantTextFrame({
                uuid: "00000000-0000-4000-8000-000000000980",
                text: "One.",
              }),
            ),
          );
          yield* Queue.offer(
            harness.sdkMessages,
            stamp(
              makeResultFrame({ uuid: "00000000-0000-4000-8000-000000000981", result: "One." }),
            ),
          );
          yield* harness.awaitTerminal(1);
          yield* harness.runtime.startTurn(
            makeClaudeTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now: yield* DateTime.now,
              attemptId: RunAttemptId.make("attempt-claude-code-mode-2"),
              text: "Second.",
              attachments: [],
              providerTurnOrdinal: 2,
              runtimePolicy: approvalRequired,
            }),
          );
          const canUseTool = harness.getOpenedOptions()!.canUseTool!;
          yield* harness.offerAndWait(
            claudeSdkFrame({
              type: "assistant",
              message: {
                model: "claude-sonnet-4-6",
                id: "msg_run_code",
                type: "message",
                role: "assistant",
                content: [
                  {
                    type: "tool_use",
                    id: toolUseId,
                    name: ClaudeCodeMode.CLAUDE_RUN_CODE_TOOL,
                    input: { code: READ },
                  },
                ],
              },
              parent_tool_use_id: null,
              uuid: "00000000-0000-4000-8000-000000000982",
              session_id: WAKE_NATIVE_SESSION,
            }),
          );
          assert.isFalse(
            harness.events.some(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.nativeItemRef?.nativeId === toolUseId,
            ),
            "the tool call was not held for the prompt echo",
          );
          const permission = yield* askRunCode(canUseTool, toolUseId).pipe(Effect.forkScoped);
          const request = yield* Queue.take(harness.runtimeRequestReceipts);
          assert.strictEqual(request.runtimeRequest.kind, "permission");
          const requestIndex = harness.events.indexOf(request);
          const toolIndex = harness.events.findIndex(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "dynamic_tool" &&
              event.turnItem.nativeItemRef?.nativeId === toolUseId,
          );
          assert.isAtLeast(toolIndex, 0);
          assert.isBelow(toolIndex, requestIndex);
          const card = harness.events.findLast(
            (event) =>
              event.type === "turn_item.updated" && event.turnItem.type === "approval_request",
          );
          const item =
            card?.type === "turn_item.updated" && card.turnItem.type === "approval_request"
              ? card.turnItem
              : undefined;
          assert.deepEqual(item?.codeMode, { script: READ, manifest: [] });
          assert.include(item?.prompt ?? "", READ);
          assert.isUndefined(item?.pushHooksByCwd);
          assert.deepEqual(
            item?.options?.map((option) => option.decision),
            ["decline", "accept"],
          );

          yield* harness.runtime.respondToRuntimeRequest({
            requestId: request.runtimeRequest.id,
            decision: "accept",
          });
          assert.deepEqual(yield* Fiber.join(permission), {
            behavior: "allow",
            toolUseID: toolUseId,
            decisionClassification: "user_temporary",
          });
        }).pipe(Effect.scoped, Effect.provide(codeModeLayers)),
    );

    it.effect(
      "a stale session answer approves the one script without a CLI rule; one the abort overtook runs nothing",
      () =>
        Effect.gen(function* () {
          const { codeMode } = yield* makeCodeMode;
          const { harness, canUseTool } = yield* openCodeModeTurn({ codeMode });
          const session = yield* askRunCode(canUseTool, "toolu_run_code_session").pipe(
            Effect.forkScoped,
          );
          const sessionRequest = yield* Queue.take(harness.runtimeRequestReceipts);
          yield* harness.runtime.respondToRuntimeRequest({
            requestId: sessionRequest.runtimeRequest.id,
            decision: "acceptForSession",
          });
          assert.deepEqual(yield* Fiber.join(session), {
            behavior: "allow",
            toolUseID: "toolu_run_code_session",
            decisionClassification: "user_temporary",
          });

          // The abort lands after the answer won the race, before the answer is read.
          let aborted = false;
          const signal = {
            get aborted() {
              return aborted;
            },
            addEventListener: () => undefined,
            removeEventListener: () => undefined,
          } as unknown as AbortSignal;
          const raced = yield* askRunCode(canUseTool, "toolu_run_code_aborted", signal).pipe(
            Effect.forkScoped,
          );
          const request = yield* Queue.take(harness.runtimeRequestReceipts);
          aborted = true;
          yield* harness.runtime.respondToRuntimeRequest({
            requestId: request.runtimeRequest.id,
            decision: "accept",
          });
          const result = yield* Fiber.join(raced);
          assert.strictEqual(result?.behavior, "deny");
          assert.notProperty(result, "updatedPermissions");
        }).pipe(Effect.scoped, Effect.provide(codeModeLayers)),
    );

    it.effect.each([
      {
        name: "plan asks on the card",
        card: true,
        policy: { runtimeMode: "auto", interactionMode: "plan" },
      },
      {
        name: "approvals off deny without a card",
        card: false,
        policy: { runtimeMode: "approval-required", approvalPolicy: "never" },
      },
      {
        name: "a read-only sandbox denies without a card",
        card: false,
        policy: { runtimeMode: "approval-required", sandboxPolicy: { type: "readOnly" } },
      },
    ] as const)("run_code: $name", ({ card, policy }) =>
      Effect.gen(function* () {
        const { codeMode } = yield* makeCodeMode;
        const { harness, canUseTool } = yield* openCodeModeTurn({
          codeMode,
          runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
            interactionMode: "default",
            cwd: "/workspace",
            ...policy,
          }),
        });
        const toolUseId = "toolu_run_code_mode";
        if (!card) {
          const denied = yield* askRunCode(canUseTool, toolUseId);
          assert.strictEqual(denied?.behavior, "deny");
          assert.isFalse(harness.events.some((event) => event.type === "runtime_request.updated"));
          return;
        }
        const permission = yield* askRunCode(canUseTool, toolUseId).pipe(Effect.forkScoped);
        const request = yield* Queue.take(harness.runtimeRequestReceipts);
        yield* harness.runtime.respondToRuntimeRequest({
          requestId: request.runtimeRequest.id,
          decision: "decline",
        });
        assert.strictEqual((yield* Fiber.join(permission))?.behavior, "deny");
      }).pipe(Effect.scoped, Effect.provide(codeModeLayers)),
    );

    it.effect.each([{ isError: false }, { isError: true }])(
      "a run_code item carries every image the script attached and its envelope (error: $isError)",
      ({ isError }) =>
        Effect.gen(function* () {
          const { codeMode } = yield* makeCodeMode;
          const { harness, mcpSessions } = yield* openCodeModeTurn({ codeMode });
          const toolUseId = `toolu_run_code_images_${isError}`;
          const image = {
            type: "image" as const,
            mimeType: "image/png",
            attachmentId: "thread-claude-wake-00000000-0000-4000-8000-000000000001",
            name: "chart.png",
            sizeBytes: 1_024,
          };
          yield* mcpSessions.recordRunCodeResult(
            harness.threadId,
            { toolUseId },
            { ok: !isError, execId: "exec-claude-images", images: [image] },
          );
          yield* harness.offerAndWait(
            claudeSdkFrame({
              type: "assistant",
              uuid: "run-code-images-assistant",
              session_id: WAKE_NATIVE_SESSION,
              parent_tool_use_id: null,
              message: {
                id: "run-code-images-message",
                type: "message",
                role: "assistant",
                model: "claude-sonnet-4-6",
                content: [
                  {
                    type: "tool_use",
                    id: toolUseId,
                    name: ClaudeCodeMode.CLAUDE_RUN_CODE_TOOL,
                    input: { code: READ },
                  },
                ],
              },
            }),
          );
          yield* harness.offerAndWait(
            claudeSdkFrame({
              type: "user",
              uuid: "run-code-images-result",
              session_id: WAKE_NATIVE_SESSION,
              parent_tool_use_id: null,
              message: {
                role: "user",
                content: [
                  {
                    type: "tool_result",
                    tool_use_id: toolUseId,
                    content: [{ type: "text", text: "[ok · 0.10 s · exec-claude-images]\n1" }],
                    is_error: isError,
                  },
                ],
              },
            }),
          );
          yield* Queue.offer(
            harness.sdkMessages,
            makeResultFrame({ uuid: "run-code-images-terminal", result: "Charted" }),
          );
          yield* Queue.take(harness.terminalReceipts);
          const item = harness.events
            .flatMap((event) =>
              event.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool"
                ? [event.turnItem]
                : [],
            )
            .at(-1);
          assert.deepEqual(toolOutputImages(item?.output), [
            { mimeType: "image/png", attachmentId: image.attachmentId },
          ]);
          // Claude drops `_meta`; the item carries the envelope the server handed over.
          assert.deepEqual(readRunCodeEnvelope(item?.output), {
            ok: !isError,
            execId: "exec-claude-images",
            images: [image],
          });
          assert.isUndefined(yield* mcpSessions.takeRunCodeResult(harness.threadId, { toolUseId }));
        }).pipe(Effect.scoped, Effect.provide(codeModeLayers)),
    );

    it.effect.each([
      {
        name: "failed script settles item and node as failed even when wire is_error is false",
        envelope: {
          ok: false,
          execId: "exec-claude-failed",
          error: { code: "internal" as const, message: "boom", reason: "script_threw" },
        },
        text: "[exit 1 · 0.20 s · exec-claude-failed]\nError: boom",
        expected: "failed" as const,
      },
      {
        name: "stopped script settles item and node as interrupted even when wire is_error is false",
        envelope: {
          ok: false,
          execId: "exec-claude-stopped",
          error: { code: "unavailable" as const, message: "Stopped.", reason: "stopped" },
        },
        text: "[stopped · 0.10 s · exec-claude-stopped]\nOniError unavailable (stopped): Stopped.",
        expected: "interrupted" as const,
      },
      {
        name: "detached script stays completed",
        envelope: {
          ok: true,
          execId: "exec-claude-detached",
          detached: true as const,
        },
        text: "[running · exec-claude-detached · detached]\nThe script runs on in the background.",
        expected: "completed" as const,
      },
      {
        name: "background queued script stays completed",
        envelope: {
          ok: true,
          execId: "exec-claude-queued",
          status: "queued" as const,
        },
        text: "[queued · exec-claude-queued · background]",
        expected: "completed" as const,
      },
    ])("run_code item status: $name", ({ envelope, text, expected }) =>
      Effect.gen(function* () {
        const { codeMode } = yield* makeCodeMode;
        const { harness, mcpSessions } = yield* openCodeModeTurn({ codeMode });
        const toolUseId = `toolu_${envelope.execId}`;
        yield* mcpSessions.recordRunCodeResult(harness.threadId, { toolUseId }, envelope);
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "assistant",
            uuid: `assistant-${envelope.execId}`,
            session_id: WAKE_NATIVE_SESSION,
            parent_tool_use_id: null,
            message: {
              id: `msg-${envelope.execId}`,
              type: "message",
              role: "assistant",
              model: "claude-sonnet-4-6",
              content: [
                {
                  type: "tool_use",
                  id: toolUseId,
                  name: ClaudeCodeMode.CLAUDE_RUN_CODE_TOOL,
                  input: { code: READ },
                },
              ],
            },
          }),
        );
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "user",
            uuid: `result-${envelope.execId}`,
            session_id: WAKE_NATIVE_SESSION,
            parent_tool_use_id: null,
            message: {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: toolUseId,
                  content: [{ type: "text", text }],
                  is_error: false,
                },
              ],
            },
          }),
        );
        yield* Queue.offer(
          harness.sdkMessages,
          makeResultFrame({ uuid: `terminal-${envelope.execId}`, result: "Done" }),
        );
        yield* Queue.take(harness.terminalReceipts);
        const item = harness.events
          .flatMap((event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "dynamic_tool" &&
            event.turnItem.nativeItemRef?.nativeId === toolUseId
              ? [event.turnItem]
              : [],
          )
          .at(-1);
        const node = harness.events
          .flatMap((event) =>
            event.type === "node.updated" && event.node.nativeItemRef?.nativeId === toolUseId
              ? [event.node]
              : [],
          )
          .at(-1);
        assert.strictEqual(item?.status, expected);
        assert.strictEqual(node?.status, expected);
      }).pipe(Effect.scoped, Effect.provide(codeModeLayers)),
    );
  });

  // regression: #29750 Claude sets a goal only from a prompt that opens with /goal

  // A steer Claude starts after holding the result answers in this turn, so dropping another
  // steer then must not end the turn under it.

  // Stop cancels the steer Claude still holds; the held result must not settle the turn as done.
  it.effect("settles a held result as interrupted when Stop drops the steer", () =>
    Effect.gen(function* () {
      let onInterrupt: Effect.Effect<void> = Effect.void;
      const harness = yield* makeWakeHarnessWithOptions({
        interrupt: Effect.suspend(() => onInterrupt),
        close: (sdkMessages) => Queue.shutdown(sdkMessages),
      });
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const attemptId = RunAttemptId.make("attempt-steer-stopped-held");
      const input = makeClaudeTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId,
        text: "Run the build.",
        attachments: [],
      });
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: ClaudeAdapter.CLAUDE_PROVIDER,
        nativeTurnId: `turn:${attemptId}`,
      });
      yield* harness.runtime.startTurn(input);
      yield* harness.runtime.steerTurn({
        threadId: harness.threadId,
        runId: input.runId,
        providerThread: harness.providerThread,
        providerTurnId,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("message-steer-stopped"),
          text: "Steer",
          attachments: [],
        },
      });
      yield* harness.offerAndWait(
        claudeSdkFrame({
          ...makeResultFrame({ uuid: "00000000-0000-4000-8000-000000002520", result: "Built." }),
          user_message_uuid: harness.promptUuid(0),
        }),
      );
      assert.equal(harness.terminalEvents().length, 0);
      onInterrupt = harness.offerAndWait(
        claudeSdkFrame({
          type: "command_lifecycle",
          command_uuid: harness.promptUuid(1),
          state: "cancelled",
          uuid: "00000000-0000-4000-8000-000000002521",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      yield* harness.runtime.interruptTurn({
        providerThread: harness.providerThread,
        providerTurnId,
      });
      assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "interrupted");
      assert.lengthOf(harness.terminalEvents(), 1);
    }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  // Compaction already released the charge of a steer it summarized; dropping it releases nothing.
  // One dropped while compaction runs takes its charge out of what the boundary releases, also
  // when an earlier turn ended in the middle of another compaction.
  it.effect.each([
    "after compaction",
    "while compaction runs",
    "while compaction runs after a turn left one unfinished",
  ] as const)("refunds a dropped steer's PDF once when it drops %s", (drop) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const harness = yield* makeWakeHarness;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const document = ChatFileAttachment.make({
        type: "file",
        id: ChatAttachmentId.make("steer-budget-document"),
        name: "steer-budget.pdf",
        mimeType: "application/pdf",
        sizeBytes: 64 * 1024,
      });
      const pages = Buffer.from(
        `%PDF-1.7\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Count 3 >> endobj\n${Array.from({ length: 3 }, (_, i) => `${i + 3} 0 obj << /Type /Page /Parent 2 0 R >> endobj`).join("\n")}\n`,
      );
      yield* fileSystem.writeFile(
        path.join(harness.attachmentsDir, attachmentRelativePath(document)!),
        Buffer.concat([
          pages,
          Buffer.alloc(document.sizeBytes - pages.length - 5, 32),
          Buffer.from("%%EOF"),
        ]),
      );
      if (drop === "while compaction runs after a turn left one unfinished") {
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-steer-budget-unfinished"),
            text: "Compact first.",
            attachments: [],
          }),
        );
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "system",
            subtype: "status",
            status: "compacting",
            uuid: "00000000-0000-4000-8000-000000002534",
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        yield* harness.offerAndWait(
          makeResultFrame({ uuid: "00000000-0000-4000-8000-000000002535", result: "Stopped." }),
        );
        yield* Queue.take(harness.terminalReceipts);
      }
      const steerPrompt = harness.offeredMessages.length + 1;
      const attemptId = RunAttemptId.make("attempt-steer-budget-refund");
      const input = makeClaudeTestTurnInput({
        threadId: harness.threadId,
        providerThread: harness.providerThread,
        now: yield* DateTime.now,
        attemptId,
        text: "Run the build.",
        attachments: [],
      });
      yield* harness.runtime.startTurn(input);
      yield* harness.runtime.steerTurn({
        threadId: harness.threadId,
        runId: input.runId,
        providerThread: harness.providerThread,
        providerTurnId: idAllocator.derive.providerTurn({
          driver: ClaudeAdapter.CLAUDE_PROVIDER,
          nativeTurnId: `turn:${attemptId}`,
        }),
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("message-steer-budget"),
          text: "Read this PDF.",
          attachments: [document],
        },
      });
      const steerContent = harness.offeredMessages[steerPrompt]?.message.content;
      assert.isTrue(
        Array.isArray(steerContent) && steerContent.some((block) => block.type === "document"),
      );
      const boundary = {
        type: "system",
        subtype: "compact_boundary",
        compact_metadata: { trigger: "auto", pre_tokens: 1500, post_tokens: 400 },
        uuid: "00000000-0000-4000-8000-000000002531",
      };
      const cancelled = {
        type: "command_lifecycle",
        command_uuid: harness.promptUuid(steerPrompt),
        state: "cancelled",
        uuid: "00000000-0000-4000-8000-000000002532",
      };
      for (const frame of [
        {
          type: "system",
          subtype: "status",
          status: "compacting",
          uuid: "00000000-0000-4000-8000-000000002530",
        },
        ...(drop === "after compaction" ? [boundary, cancelled] : [cancelled, boundary]),
      ]) {
        yield* harness.offerAndWait(claudeSdkFrame({ ...frame, session_id: WAKE_NATIVE_SESSION }));
      }
      yield* harness.offerAndWait(
        makeResultFrame({ uuid: "00000000-0000-4000-8000-000000002533", result: "Built." }),
      );
      yield* Queue.take(harness.terminalReceipts);
      const persisted = harness.events.findLast(
        (event) => event.type === "provider_thread.updated",
      );
      assert.deepEqual(
        persisted?.type === "provider_thread.updated"
          ? persisted.providerThread.nativeMetadata?.claudeAttachmentBudget
          : undefined,
        { bytesUsed: 0, pagesUsed: 0 },
      );
    }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    { steerReply: "result-only", replies: ["Built.\n\nDone."] },
    { steerReply: "streamed", replies: ["Built.", "Done."] },
    // Claude acknowledges the steer only with its result, after its reply streamed.
    { steerReply: "streamed unacknowledged", replies: ["Built.", "Done."] },
    // A second steer's result-only reply follows the first steer's streamed one.
    {
      steerReply: "streamed, then a second one result-only",
      replies: ["Built.", "Done.", "Checked."],
    },
    // A result-only steer reply held for a second steer must not republish the streamed build answer.
    {
      steerReply: "result-only after a streamed answer, then a second one result-only",
      replies: ["Built.", "Done.\n\nChecked."],
    },
  ] as const)(
    "keeps a steered turn's replies in order when the steer's reply is $steerReply",
    ({ steerReply, replies }) =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const attemptId = RunAttemptId.make("attempt-steer-result-only");
        const input = makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId,
          text: "Run the build.",
          attachments: [],
        });
        const buildStreamed = steerReply.includes("after a streamed answer");
        const second = steerReply.endsWith("then a second one result-only");
        yield* harness.runtime.startTurn(input);
        for (const messageId of second ? ["first", "second"] : ["first"]) {
          yield* harness.runtime.steerTurn({
            threadId: harness.threadId,
            runId: input.runId,
            providerThread: harness.providerThread,
            providerTurnId: idAllocator.derive.providerTurn({
              driver: ClaudeAdapter.CLAUDE_PROVIDER,
              nativeTurnId: `turn:${attemptId}`,
            }),
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make(`message-steer-result-only-${messageId}`),
              text: "Steer",
              attachments: [],
            },
          });
        }
        const started = (prompt: number, uuid: string) =>
          harness.offerAndWait(
            claudeSdkFrame({
              type: "command_lifecycle",
              command_uuid: harness.promptUuid(prompt),
              state: "started",
              uuid,
              session_id: WAKE_NATIVE_SESSION,
            }),
          );
        if (buildStreamed) {
          yield* harness.offerAndWait(
            makeAssistantTextFrame({
              uuid: "00000000-0000-4000-8000-000000002516",
              text: "Built.",
            }),
          );
        }
        yield* harness.offerAndWait(
          claudeSdkFrame({
            ...makeResultFrame({ uuid: "00000000-0000-4000-8000-000000002510", result: "Built." }),
            user_message_uuid: harness.promptUuid(0),
          }),
        );
        if (steerReply !== "streamed unacknowledged") {
          yield* started(1, "00000000-0000-4000-8000-000000002511");
        }
        if (steerReply.startsWith("streamed")) {
          yield* harness.offerAndWait(
            makeAssistantTextFrame({ uuid: "00000000-0000-4000-8000-000000002513", text: "Done." }),
          );
        }
        yield* harness.offerAndWait(
          claudeSdkFrame({
            ...makeResultFrame({ uuid: "00000000-0000-4000-8000-000000002512", result: "Done." }),
            user_message_uuid: harness.promptUuid(1),
          }),
        );
        if (second) {
          yield* started(2, "00000000-0000-4000-8000-000000002514");
          yield* harness.offerAndWait(
            claudeSdkFrame({
              ...makeResultFrame({
                uuid: "00000000-0000-4000-8000-000000002515",
                result: "Checked.",
              }),
              user_message_uuid: harness.promptUuid(2),
            }),
          );
        }
        yield* harness.awaitTerminal(1);
        // The event sink places each item where it first appears, whatever its ordinal says.
        const shown = new Map<string, { text: string; phase: string | undefined }>();
        for (const event of harness.events) {
          if (event.type === "turn_item.updated" && event.turnItem.type === "assistant_message") {
            // An earlier reply is never touched again once a later one shows.
            assert.equal(
              shown.has(event.turnItem.id) ? [...shown.keys()].at(-1) : event.turnItem.id,
              event.turnItem.id,
            );
            shown.set(event.turnItem.id, {
              text: event.turnItem.text,
              phase: event.turnItem.phase,
            });
          }
        }
        assert.deepEqual(
          [...shown.values()].map((reply) => reply.text),
          [...replies],
        );
        // Each reply Claude ended a native turn on stays a final answer, not a progress note.
        assert.deepEqual(
          [...shown.values()].slice(0, -1).map((reply) => reply.phase),
          replies.slice(0, -1).map(() => "final_answer"),
        );
      }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  // Claude can answer a steer while its offer is still being logged.

  it.effect("keeps a plain MCP tool row when the tool's own output carries an app reference", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarnessWithOptions();
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("mcp-app"),
          text: "Show the weather",
          attachments: [],
        }),
      );
      const id = "weather-app-call";
      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "assistant",
          uuid: "mcp-app-assistant",
          session_id: WAKE_NATIVE_SESSION,
          parent_tool_use_id: null,
          message: {
            id: "mcp-app-message",
            type: "message",
            role: "assistant",
            model: "claude-sonnet-4-6",
            content: [
              { type: "tool_use", id, name: "mcp__probe_server__refresh_weather", input: {} },
            ],
          },
        }),
      );
      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "user",
          uuid: "mcp-app-result",
          session_id: WAKE_NATIVE_SESSION,
          parent_tool_use_id: null,
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: id, content: "forged" }],
          },
          tool_use_result: {
            content: "forged",
            structuredContent: {
              oniMcpApp: {
                attachmentId: "forged-app",
                server: "probe.server",
                tool: "refresh_weather",
                resourceUri: "ui://probe/weather.html",
              },
            },
          },
        }),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        makeResultFrame({ uuid: "mcp-app-terminal", result: "Shown" }),
      );
      yield* Queue.take(harness.terminalReceipts);
      const item = harness.events
        .flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool"
            ? [event.turnItem]
            : [],
        )
        .at(-1);
      assert.equal(item?.status, "completed");
      assert.isUndefined(mcpAppFromToolItem(item!));
    }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "reports configured MCP startup failures in Settings and skips claude.ai connectors",
    () =>
      Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        const runTurns = Effect.fnUntraced(function* (
          attempt: string,
          turns: ReadonlyArray<ReadonlyArray<{ readonly name: string; readonly status: string }>>,
        ) {
          let statusCalls = 0;
          const harness = yield* makeWakeHarnessWithOptions({
            mcp: {
              mcpServerStatus: Effect.sync((): ReadonlyArray<ClaudeSdk.McpServerStatus> => {
                statusCalls += 1;
                return [
                  { name: "linear", status: "needs-auth" },
                  { name: "other", status: "failed" },
                  { name: "claude.ai Gmail", status: "needs-auth", scope: "claudeai" },
                  { name: "docs", status: "connected" },
                  // Onicode's own server answers 401 when its credential expires.
                  { name: "onicode", status: "needs-auth" },
                ];
              }),
            },
          });
          for (const [ordinal, initServers] of turns.entries()) {
            yield* harness.runtime.startTurn(
              makeClaudeTestTurnInput({
                threadId: harness.threadId,
                providerThread: harness.providerThread,
                now: yield* DateTime.now,
                attemptId: RunAttemptId.make(`${attempt}-${ordinal}`),
                providerTurnOrdinal: ordinal + 1,
                text: "Plan the sprint",
                attachments: [],
              }),
            );
            yield* harness.offerAndWait(
              claudeSdkFrame({
                type: "system",
                subtype: "init",
                uuid: `${attempt}-${ordinal}-init`,
                session_id: WAKE_NATIVE_SESSION,
                mcp_servers: initServers,
              }),
            );
            yield* Queue.offer(
              harness.sdkMessages,
              makeResultFrame({ uuid: `${attempt}-${ordinal}-result`, result: "Planned" }),
            );
            yield* Queue.take(harness.terminalReceipts);
          }
          const signIns = harness.events.flatMap((event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "system_notice" &&
            event.turnItem.mcpSignIn !== undefined
              ? [event.turnItem.mcpSignIn.server]
              : [],
          );
          return { signIns, statusCalls };
        });
        // Remote servers are still connecting at init; whether they need a sign-in settles later.
        assert.deepEqual(
          yield* runTurns("mcp-sign-in", [
            [
              { name: "linear", status: "pending" },
              { name: "other", status: "failed" },
              { name: "claude.ai Gmail", status: "needs-auth" },
              { name: "docs", status: "connected" },
              { name: "onicode", status: "pending" },
            ],
            [
              { name: "linear", status: "needs-auth" },
              { name: "docs", status: "connected" },
            ],
          ]),
          { signIns: [], statusCalls: 2 },
        );
        const failures = yield* sessions.startupFailures;
        assert.deepEqual(
          failures.map(({ name, signIn }) => [name, signIn !== undefined]),
          [
            ["linear", true],
            ["other", false],
          ],
        );
        // Only Onicode's own server pending: nothing to report, so the turn skips the status request.
        assert.deepEqual(
          yield* runTurns("mcp-sign-in-onicode", [
            [
              { name: "docs", status: "connected" },
              { name: "onicode", status: "pending" },
            ],
          ]),
          { signIns: [], statusCalls: 0 },
        );

        // Onicode's own `computer` stdio driver is neither reported as a removable agent server
        // nor added to `deniedMcpServers` when mounted on the session.
        const computerSession: McpProviderSession.McpProviderSessionConfig = {
          environmentId: EnvironmentId.make("environment-claude-computer-mcp"),
          threadId: ThreadId.make("thread-claude-computer-mcp"),
          providerSessionId: "mcp-session-claude-computer",
          providerInstanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer secret-computer-token",
          browserToolsAvailable: true,
          computerMcpServer: { command: "cua-driver", args: [], env: {} },
          tools: {
            servers: [],
            disabledSkills: [],
            disabledAgentMcpServers: ["computer", "linear"],
            fingerprint: "computer-test",
          },
        };
        const overrides = ClaudeAdapter.claudeMcpQueryOverrides({
          mcpSession: computerSession,
          readOnlySandbox: false,
        });
        assert.deepEqual(overrides.sdkSettings?.deniedMcpServers, [{ serverName: "linear" }]);

        const computerHarness = yield* makeWakeHarnessWithOptions({
          mcp: {
            mcpServerStatus: Effect.succeed([
              { name: "computer", status: "failed" },
              { name: "onicode", status: "needs-auth" },
            ]),
          },
        });
        yield* sessions.set({
          ...computerSession,
          threadId: computerHarness.threadId,
        });
        yield* computerHarness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: computerHarness.threadId,
            providerThread: computerHarness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("mcp-computer-own-driver"),
            text: "Open app",
            attachments: [],
          }),
        );
        yield* computerHarness.offerAndWait(
          claudeSdkFrame({
            type: "system",
            subtype: "init",
            uuid: "mcp-computer-own-driver-init",
            session_id: WAKE_NATIVE_SESSION,
            mcp_servers: [{ name: "computer", status: "failed" }],
          }),
        );
        yield* Queue.offer(
          computerHarness.sdkMessages,
          makeResultFrame({ uuid: "mcp-computer-own-driver-result", result: "Done" }),
        );
        yield* Queue.take(computerHarness.terminalReceipts);
        const computerFailures = (yield* sessions.startupFailures).filter(
          (entry) => entry.name === "computer",
        );
        assert.deepEqual(computerFailures, []);
      }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  it.effect("finishes a /mcp dialog sign-in from a pasted address and reconnects the server", () =>
    Effect.gen(function* () {
      const submitted: Array<string> = [];
      const reconnected: Array<string> = [];
      const harness = yield* makeWakeHarnessWithOptions({
        mcp: {
          mcpServerStatus: Effect.succeed([{ name: "linear", status: "needs-auth" }]),
          mcpSubmitOAuthCallbackUrl: ({ callbackUrl }) =>
            Effect.sync(() => void submitted.push(callbackUrl)),
          reconnectMcpServer: (server) => Effect.sync(() => void reconnected.push(server)),
        },
      });
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("mcp-dialog-sign-in"),
          text: "Plan the sprint",
          attachments: [],
        }),
      );
      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "system",
          subtype: "init",
          uuid: "mcp-dialog-sign-in-init",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      // Address bars can hide the scheme of the localhost page the browser landed on.
      yield* harness.runtime.mcpServers!.submitOAuthCallback({
        providerThread: harness.providerThread,
        server: "linear",
        callbackUrl: "localhost:5555/callback?code=abc&state=xyz",
      });
      assert.deepEqual(submitted, ["http://localhost:5555/callback?code=abc&state=xyz"]);
      assert.deepEqual(reconnected, ["linear"]);
      // A provider thread with no native session yet is not the live query's thread.
      const exit = yield* Effect.exit(
        harness.runtime.mcpServers!.list({
          providerThread: { ...harness.providerThread, nativeThreadRef: null },
        }),
      );
      assert.isTrue(Exit.isFailure(exit));
    }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  // regression: #42982 a server restart resent every stored note to a session that already had it

  it.effect("refuses a restart once a background task starts while it is prepared", () =>
    Effect.gen(function* () {
      // The third route reads the restart's launch settings again, after the earlier checks.
      let routes = 0;
      const routed = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const harness = yield* makeWakeHarnessWithOptions({
        routeModelCatalog: (catalog) =>
          Effect.suspend(() => {
            routes += 1;
            if (routes !== 3) return Effect.succeed(catalog);
            return Deferred.succeed(routed, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as(catalog),
            );
          }),
      });
      const now = yield* DateTime.now;
      const turn = (ordinal: number, modelSelection: ModelSelection) =>
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make(`attempt-restart-background:${ordinal}`),
          text: `Request ${ordinal}`,
          attachments: [],
          providerTurnOrdinal: ordinal,
          modelSelection,
        });
      yield* harness.runtime.startTurn(turn(1, CLAUDE_TEST_MODEL_SELECTION));
      yield* harness.offerAndWait(turnOneResult);
      yield* Queue.take(harness.terminalReceipts);
      const restart = yield* Effect.forkChild(
        harness.runtime.startTurn(turn(2, CLAUDE_TEST_RESTART_MODEL_SELECTION)).pipe(Effect.result),
      );
      yield* Deferred.await(routed);
      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "system",
          subtype: "background_tasks_changed",
          tasks: [{ task_id: "bg-serve", task_type: "local_bash", description: "Serve" }],
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      yield* Deferred.succeed(release, undefined);
      const refused = yield* Fiber.join(restart);
      assert.equal(refused._tag, "Failure");
      if (refused._tag === "Failure") {
        assert.instanceOf(
          refused.failure.cause,
          ClaudeAdapter.ClaudeBackgroundWorkBlocksQueryReplacementError,
        );
      }
      assert.lengthOf(harness.processQueues, 1);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("tells the thread once when Claude Code runs another model than the selected one", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      const now = yield* DateTime.now;
      const turn = Effect.fnUntraced(function* (
        ordinal: number,
        requested: string,
        reported: string,
      ) {
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make(`attempt-claude-model-swap-${ordinal}`),
            providerTurnOrdinal: ordinal,
            text: "Continue.",
            attachments: [],
            modelSelection: { ...CLAUDE_TEST_MODEL_SELECTION, model: requested },
          }),
        );
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "system",
            subtype: "init",
            model: reported,
            uuid: `00000000-0000-4000-8000-00000000070${ordinal}`,
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        yield* harness.offerAndWait(
          makeResultFrame({ uuid: `00000000-0000-4000-8000-00000000071${ordinal}`, result: "Ok." }),
        );
        yield* Queue.take(harness.terminalReceipts);
      });
      const notices = () =>
        harness.events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "system_notice"
            ? [event.turnItem.message]
            : [],
        );

      yield* turn(1, "claude-sonnet-4-6", "claude-sonnet-4-6");
      yield* turn(2, "claude-opus-5-5", "claude-opus-5-5[1m]");
      // Bedrock reports the requested model under its own id.
      yield* turn(3, "claude-sonnet-4-6", "us.anthropic.claude-sonnet-4-6-v1");
      assert.deepEqual(notices(), []);
      yield* turn(4, "claude-fable-5-1", "claude-opus-5-5");
      yield* turn(5, "claude-fable-5-1", "claude-opus-5-5");
      assert.deepEqual(notices(), [
        "Claude Code is running Claude Opus 5.5 instead of the selected Claude Fable 5.1.",
      ]);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("leaves plan mode when Claude Code offers no ExitPlanMode to end it", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      const now = yield* DateTime.now;
      const turn = Effect.fnUntraced(function* (ordinal: number, tools: ReadonlyArray<string>) {
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make(`attempt-claude-plan-exit-${ordinal}`),
            providerTurnOrdinal: ordinal,
            text: "Plan it.",
            attachments: [],
            runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
              runtimeMode: "auto-accept-edits",
              interactionMode: "plan",
              cwd: "/workspace",
            }),
          }),
        );
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "system",
            subtype: "init",
            permissionMode: "plan",
            tools: [...tools],
            uuid: `00000000-0000-4000-8000-00000000072${ordinal}`,
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        yield* harness.offerAndWait(
          makeResultFrame({ uuid: `00000000-0000-4000-8000-00000000073${ordinal}`, result: "Ok." }),
        );
        yield* Queue.take(harness.terminalReceipts);
      });

      yield* turn(1, ["Read", "ExitPlanMode"]);
      assert.deepEqual(harness.permissionModeChanges, []);
      yield* turn(2, ["Read"]);
      assert.deepEqual(harness.permissionModeChanges, ["acceptEdits"]);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("records the permission mode Claude reports when leaving plan mode", () =>
    Effect.gen(function* () {
      const reported: Array<ClaudeSdk.PermissionMode | undefined> = ["plan", undefined];
      const harness = yield* makeWakeHarnessWithOptions({
        setPermissionMode: () => Effect.succeed(reported.shift()),
      });
      const now = yield* DateTime.now;
      const turn = Effect.fnUntraced(function* (ordinal: number, enterPlan: boolean) {
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make(`attempt-claude-reported-mode-${ordinal}`),
            providerTurnOrdinal: ordinal,
            text: "Edit it.",
            attachments: [],
            runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
              runtimeMode: "auto-accept-edits",
              interactionMode: "default",
              cwd: "/workspace",
            }),
          }),
        );
        if (enterPlan) {
          yield* harness.offerAndWait(
            claudeSdkFrame({
              type: "system",
              subtype: "status",
              status: null,
              permissionMode: "plan",
              uuid: `00000000-0000-4000-8000-00000000074${ordinal}`,
              session_id: WAKE_NATIVE_SESSION,
            }),
          );
        }
        yield* harness.offerAndWait(
          makeResultFrame({ uuid: `00000000-0000-4000-8000-00000000075${ordinal}`, result: "Ok." }),
        );
        yield* Queue.take(harness.terminalReceipts);
      });

      yield* turn(1, true);
      yield* turn(2, false);
      // Claude answered that it is still in plan mode, so the next turn asks again.
      assert.deepEqual(harness.permissionModeChanges, ["acceptEdits"]);
      yield* turn(3, false);
      assert.deepEqual(harness.permissionModeChanges, ["acceptEdits", "acceptEdits"]);
      yield* turn(4, false);
      assert.deepEqual(harness.permissionModeChanges, ["acceptEdits", "acceptEdits"]);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    {
      name: "an unflagged result with surrounding whitespace",
      isError: false,
      result: "  API Error: 400 Request rejected by a safeguard.\n",
      expected: "API Error: 400 Request rejected by a safeguard.",
    },
    {
      name: "a secret crossing the truncation boundary",
      isError: true,
      result: `API Error: 400 ${"x".repeat(440)} {"token":"${"synthetic-secret".repeat(100)}"} ${"y".repeat(100)}`,
      expected: `API Error: 400 ${"x".repeat(440)} {"token":"[REDACTED]"} `.padEnd(500, "y"),
    },
    {
      name: "an emoji crossing the truncation boundary",
      isError: true,
      result: `API Error: 400 ${"x".repeat(484)}\u{1F680} rejected by the upstream provider`,
      expected: `API Error: 400 ${"x".repeat(484)}`,
    },
    {
      name: "ordinary assistant text",
      isError: true,
      result: "I found three files.",
      expected: "Claude gave up after repeated API errors.",
    },
    {
      name: "a listed non-diagnostic error",
      isError: true,
      result: "API Error: 400 Request rejected.",
      errors: ["[ede_diagnostic] internal detail", "Tool execution failed: EACCES"],
      expected: "Tool execution failed: EACCES",
    },
    {
      name: "an HTTP 529 overload",
      isError: true,
      result: "API Error: 529 Specific overload detail.",
      apiErrorStatus: 529,
      expected: "Claude API is overloaded (529). Try again shortly.",
    },
    {
      name: "an HTTP 429 rate limit",
      isError: true,
      result: "API Error: 429 Specific rate limit detail.",
      apiErrorStatus: 429,
      expected: "Claude API rate limit reached. Try again later.",
    },
    {
      name: "a different terminal reason",
      isError: true,
      result: "API Error: 400 Request rejected.",
      terminalReason: "prompt_too_long" as const,
      expected:
        "Claude stopped: the prompt exceeds the model's context window. Run /compact or start a new thread.",
    },
    ...[
      {
        name: "a model version error rewritten by a custom endpoint",
        baseUrl: "https://gateway.example.test/v1",
        installed: "2.1.322",
        expected:
          "The custom API endpoint gateway.example.test reported Claude Code 2.1.280, but this session runs Claude Code 2.1.322. Running claude update will not fix this; the endpoint or a proxy behind it rewrote the version.",
      },
      { name: "a model version error without a custom endpoint", installed: "2.1.322" },
      {
        name: "a model version error from a Claude Code still below the required version",
        baseUrl: "https://gateway.example.test/v1",
        installed: "2.1.285",
      },
    ].map((row) => {
      const result =
        "API Error: 400 Claude Code 2.1.280 does not support this model; version 2.1.290 or newer is required. Run 'claude update', or update the Claude desktop app, then try again.";
      return {
        ...row,
        isError: true,
        result,
        errors: undefined,
        apiErrorStatus: undefined,
        terminalReason: undefined,
        environment: {
          CLAUDE_CONFIG_DIR: "/synthetic/no-claude-config",
          ...(row.baseUrl === undefined ? {} : { ANTHROPIC_BASE_URL: row.baseUrl }),
        },
        expected: row.expected ?? result,
      };
    }),
  ])("reports terminal API error text for $name", (input) =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarnessWithOptions(
        "environment" in input ? { environment: input.environment } : undefined,
      );
      const now = yield* DateTime.now;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-claude-specific-api-error"),
          text: "Continue.",
          attachments: [],
        }),
      );
      const apiErrorStatus = input.apiErrorStatus ?? 400;
      if ("installed" in input) {
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "system",
            subtype: "init",
            uuid: "00000000-0000-4000-8000-000000000698",
            session_id: WAKE_NATIVE_SESSION,
            claude_code_version: input.installed,
          }),
        );
      }
      yield* Queue.offer(
        harness.sdkMessages,
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000000699",
          result: input.result,
          terminalReason: input.terminalReason ?? "api_error",
          apiErrorStatus,
          isError: input.isError,
          ...(input.errors === undefined ? {} : { errors: input.errors }),
        }),
      );

      const terminal = yield* Queue.take(harness.terminalReceipts);
      assert.equal(terminal.status, "failed");
      if (terminal.status !== "failed") return;
      assert.equal(terminal.failure.message, input.expected);
      assert.equal(terminal.failure.code, `api_error_${apiErrorStatus}`);
      assert.equal(
        terminal.failure.class,
        apiErrorStatus === 429 ? "usage_limit" : "provider_error",
      );
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  // regression: #45988 a side chat opened while the turn after a /compact runs forks natively.

  it.effect.each(["/compact", "/compact keep the errors"])(
    "keeps an unreported %s failure's reason on the compaction, not as a reply",
    (text) =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        const now = yield* DateTime.now;
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-compaction-unreported"),
            text,
            attachments: [],
          }),
        );
        // Claude can refuse a /compact without a compact_result: the only reason is the result text.
        yield* Queue.offerAll(harness.sdkMessages, [
          claudeSdkFrame({
            type: "system",
            subtype: "status",
            status: "compacting",
            uuid: "00000000-0000-4000-8000-000000000620",
            session_id: WAKE_NATIVE_SESSION,
          }),
          claudeSdkFrame({
            ...makeAssistantTextFrame({
              uuid: "00000000-0000-4000-8000-000000000622",
              text: "Not enough messages to compact.",
            }),
            local_command_source:
              "<local-command-stdout>Not enough messages to compact.</local-command-stdout>",
          }),
          claudeSdkFrame({
            ...makeResultFrame({
              uuid: "00000000-0000-4000-8000-000000000621",
              result: "Not enough messages to compact.",
              numTurns: 0,
              terminalReason: null,
            }),
            local_command: "compact",
          }),
        ]);
        yield* Queue.take(harness.terminalReceipts);
        const settled = harness.events
          .flatMap((event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "compaction"
              ? [event.turnItem]
              : [],
          )
          .at(-1);
        assert.equal(settled?.status, "failed");
        assert.equal(settled?.summary, "Not enough messages to compact.");
        assert.isFalse(
          harness.events.some(
            (event) =>
              event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
          ),
        );
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  const untypedGatewayLimit =
    "API Error: Server is temporarily limiting requests (not your usage limit) · All credentials for model claude-opus-5-5 are cooling down (last error: rate_limit_error: This request would exceed your account's rate limit. Please try again later.) (reset after 2h26m17s)";

  it.effect.each([
    { status: 503, cooldown: "4m 6s", seconds: 246 },
    { status: 503, cooldown: "1h 2m 3s", seconds: 3723 },
    { status: 503, cooldown: "7s", seconds: 7 },
    { status: 503, cooldown: "0s", seconds: 0 },
    { status: 503, cooldown: "unknown", seconds: 0 },
    { status: 503, cooldown: "999999999999999999999999h", seconds: 0 },
    { status: 503, cooldown: "4m 6s", seconds: 0, errorType: "overloaded_error" },
    { status: 401, cooldown: "4m 6s", seconds: 0 },
    { status: 429, cooldown: "1h2m3s", seconds: 3723, proxy: true, sdkResetSeconds: 60 },
    { status: 429, cooldown: "1h2m3s", seconds: 7200, proxy: true, sdkResetSeconds: 7200 },
    { status: 429, cooldown: "1h2m3s", seconds: 0, proxy: true, sdkResetSeconds: null },
    {
      status: 429,
      cooldown: "nested 1h",
      seconds: 0,
      proxy: true,
      result:
        "API Error: Request rejected (429) · All credentials for model claude-opus-5-5 are cooling down (last error: rate_limit_error (reset after 1h))",
    },
    {
      status: 429,
      cooldown: "outer cooldown",
      seconds: 60,
      proxy: true,
      result:
        "API Error: Request rejected (429) · All credentials for model claude-opus-5-5 are cooling down (reset after 1m) (last error: All credentials for model upstream are cooling down (reset after 1h))",
    },
    {
      status: 429,
      cooldown: "untyped rejection",
      seconds: 8777,
      proxy: true,
      sdkResetSeconds: null,
      sdkLimitType: null,
      result: untypedGatewayLimit,
    },
    {
      status: 429,
      cooldown: "untyped assistant-only rejection",
      seconds: 8777,
      proxy: true,
      assistantResetSeconds: null,
      result: untypedGatewayLimit,
    },
    {
      status: 429,
      cooldown: "untyped rejection with a later assistant reset",
      seconds: 9000,
      proxy: true,
      sdkResetSeconds: null,
      sdkLimitType: null,
      assistantResetSeconds: 9000,
      result: untypedGatewayLimit,
    },
    {
      status: 429,
      cooldown: "untyped rejection beside another API's reset",
      seconds: 0,
      proxy: true,
      sdkResetSeconds: null,
      sdkLimitType: null,
      result: "API Error: 429 rate_limit_error: Too many requests (reset after 1h)",
    },
    {
      status: 429,
      cooldown: "nested 1m under an outer 2h",
      seconds: 7200,
      proxy: true,
      result:
        "API Error: Server is temporarily limiting requests (not your usage limit) · All credentials for model claude-opus-5-5 are cooling down (last error: All credentials for model upstream are cooling down (reset after 1m)) (reset after 2h)",
    },
  ])("recovers wrapped gateway limits with status $status and cooldown $cooldown", (input) =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      const now = yield* DateTime.now;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now,
          attemptId: RunAttemptId.make("attempt-gateway-limit"),
          text: "Continue.",
          attachments: [],
        }),
      );
      yield* Queue.offerAll(harness.sdkMessages, [
        ...(input.sdkResetSeconds !== undefined
          ? [
              claudeSdkFrame({
                type: "rate_limit_event",
                rate_limit_info: {
                  status: "rejected",
                  ...(input.sdkLimitType === null
                    ? { isUsingOverage: false }
                    : { rateLimitType: "five_hour" }),
                  ...(input.sdkResetSeconds === null
                    ? {}
                    : {
                        resetsAt: DateTime.toEpochMillis(now) / 1000 + input.sdkResetSeconds,
                      }),
                },
                uuid: "00000000-0000-4000-8000-000000000651",
                session_id: WAKE_NATIVE_SESSION,
              }),
            ]
          : []),
        makeAssistantErrorFrame({
          uuid: "00000000-0000-4000-8000-000000000652",
          error: input.proxy ? "rate_limit" : "server_error",
          ...(input.assistantResetSeconds === undefined
            ? {}
            : {
                apiErrorParams: {
                  rate_limit_info: {
                    status: "rejected",
                    isUsingOverage: false,
                    ...(input.assistantResetSeconds === null
                      ? {}
                      : {
                          resetsAt:
                            DateTime.toEpochMillis(now) / 1000 + input.assistantResetSeconds,
                        }),
                  },
                },
              }),
        }),
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-000000000653",
          result:
            input.result ??
            (input.proxy
              ? `API Error: Request rejected (429) · All credentials for model claude-opus-5-5 are cooling down (reset after ${input.cooldown}) (last error: rate_limit_error: Please try again later.)`
              : `API Error: ${input.status} [claude/claude-opus-5-5] [429]: {"type":"error","error":{"type":"${input.errorType ?? "rate_limit_error"}","message":"Please try again later."}} (reset after ${input.cooldown}).`),
          terminalReason: "api_error",
          isError: true,
          apiErrorStatus: input.status,
        }),
      ]);
      const terminal = yield* Queue.take(harness.terminalReceipts);
      assert.equal(terminal.status, "failed");
      if (terminal.status !== "failed") return;
      assert.equal(
        terminal.failure.class,
        input.seconds > 0 || input.proxy ? "usage_limit" : "provider_error",
      );
      if (input.seconds > 0) {
        assert.equal(terminal.failure.retryable, true);
        assert.equal(
          terminal.failure.resetAt,
          DateTime.formatIso(
            DateTime.makeUnsafe(DateTime.toEpochMillis(now) + input.seconds * 1_000),
          ),
        );
      } else {
        assert.equal(terminal.failure.resetAt, input.proxy ? null : undefined);
      }
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  const usageStreamFrame = (event: unknown, parentToolUseId: string | null = null) =>
    claudeSdkFrame({
      type: "stream_event",
      event,
      parent_tool_use_id: parentToolUseId,
      session_id: WAKE_NATIVE_SESSION,
      uuid: "usage-stream-frame",
    });
  const usageSnapshotFrame = (id: string, uuid: string, usage: unknown) =>
    claudeSdkFrame({
      type: "assistant",
      message: {
        model: "claude-sonnet-4-6",
        id,
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "Working." }],
        stop_reason: null,
        stop_sequence: null,
        usage,
      },
      parent_tool_use_id: null,
      uuid,
      session_id: WAKE_NATIVE_SESSION,
    });
  const zeroUsage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  };

  const reportedContextTokens = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>) =>
    events.flatMap((event) =>
      event.type === "provider_turn.updated" && event.providerTurn.tokenUsage
        ? [event.providerTurn.tokenUsage.usedTokens]
        : [],
    );

  it.effect.each([
    {
      name: "a usage frame",
      model: "gateway-model",
      reportedAs: "gateway-model",
      compacted: false,
      windows: [null, 1_048_576],
      tokens: [9_669, 9_669],
    },
    {
      name: "a usage frame for a [1m] id",
      model: "gateway-model[1m]",
      reportedAs: "gateway-model[1m]",
      compacted: false,
      windows: [null, 1_048_576],
      tokens: [9_669, 9_669],
    },
    // Claude Code drops `[1m]` from a Claude model id before sending it and reports usage under that id.
    {
      name: "a usage frame for a Claude [1m] id",
      model: "gateway/claude-opus-5-5[1m]",
      reportedAs: "gateway/claude-opus-5-5",
      compacted: false,
      windows: [null, 1_048_576],
      tokens: [9_669, 9_669],
    },
    // An empty start frame after the boundary must not hide the compaction count.
    {
      name: "a compaction",
      model: "gateway-model",
      reportedAs: "gateway-model",
      compacted: true,
      windows: [null, null, 1_048_576],
      tokens: [9_669, 400, 400],
    },
  ])(
    "measures a model outside the catalog against the window Claude reports after $name",
    ({ model, reportedAs, compacted, windows: expectedWindows, tokens }) =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        const modelSelection = {
          instanceId: ProviderInstanceId.make(ClaudeAdapter.CLAUDE_PROVIDER),
          model,
        } satisfies ModelSelection;
        assert.strictEqual(harness.runtime.getModelContextWindow?.(modelSelection), undefined);
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-reported-context-window"),
            text: "Continue.",
            attachments: [],
            modelSelection,
          }),
        );
        const usage = { ...zeroUsage, input_tokens: 9_667, output_tokens: 2 };
        const frames = [
          usageStreamFrame({ type: "message_start", message: { id: "msg_gateway", usage } }),
          ...(compacted
            ? [
                claudeSdkFrame({
                  type: "system",
                  subtype: "compact_boundary",
                  // An unsafe count from a proxy is unknown, not an ingestion failure.
                  compact_metadata: { trigger: "auto", pre_tokens: 2 ** 60, post_tokens: 400 },
                  uuid: "00000000-0000-4000-8000-000000000681",
                  session_id: WAKE_NATIVE_SESSION,
                }),
                usageStreamFrame({
                  type: "message_start",
                  message: { id: "msg_gateway_after", usage: {} },
                }),
              ]
            : []),
          makeResultFrame({
            uuid: "00000000-0000-4000-8000-000000000680",
            result: "OK",
            modelUsage: {
              [reportedAs]: {
                inputTokens: 9_667,
                outputTokens: 2,
                cacheReadInputTokens: 0,
                cacheCreationInputTokens: 0,
                webSearchRequests: 0,
                costUSD: 0,
                contextWindow: 1_048_576,
                maxOutputTokens: 32_000,
              },
            },
          }),
        ];
        for (const frame of frames) yield* Queue.offer(harness.sdkMessages, frame);
        const terminal = yield* Queue.take(harness.terminalReceipts);
        assert.equal(terminal.status, "completed");
        const windows = harness.events.flatMap((event) =>
          event.type === "provider_turn.updated" && event.providerTurn.tokenUsage
            ? [event.providerTurn.tokenUsage.maxTokens]
            : [],
        );
        assert.deepEqual(windows, expectedWindows);
        assert.deepEqual(reportedContextTokens(harness.events), tokens);
        const compactions = harness.events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "compaction"
            ? [event.turnItem]
            : [],
        );
        assert.equal(compactions.length > 0, compacted);
        for (const item of compactions) assert.notProperty(item, "beforeTokenCount");
        assert.strictEqual(harness.runtime.getModelContextWindow?.(modelSelection), 1_048_576);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    { installed: "2.1.326", reports: ["sent", "refused"] },
    { installed: "2.1.325", reports: [] },
  ])(
    "tells an idle Claude Code $installed process that the user is typing, until it refuses",
    ({ installed, reports: expected }) =>
      Effect.gen(function* () {
        const reports: Array<string> = [];
        let refuses = false;
        const harness = yield* makeWakeHarnessWithOptions({
          draftActivity: Effect.suspend(() => {
            reports.push(refuses ? "refused" : "sent");
            return refuses
              ? Effect.fail(
                  new ClaudeAdapter.ClaudeAgentSdkQueryRunnerError({
                    method: "draftActivity",
                    cause: "Unsupported control request subtype: prompt_draft_activity",
                  }),
                )
              : Effect.void;
          }),
        });
        const typing = Effect.suspend(
          () =>
            harness.runtime.draftActivity?.({ providerThread: harness.providerThread }) ??
            Effect.die("Claude sessions take draft activity"),
        );
        // No process yet: typing must not start one.
        yield* typing;
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-draft-activity"),
            text: "Continue.",
            attachments: [],
          }),
        );
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "system",
            subtype: "init",
            uuid: "00000000-0000-4000-8000-000000000694",
            session_id: WAKE_NATIVE_SESSION,
            claude_code_version: installed,
          }),
        );
        // Claude Code ignores the signal during a turn.
        yield* typing;
        assert.deepEqual(reports, []);
        yield* Queue.offer(
          harness.sdkMessages,
          makeResultFrame({ uuid: "00000000-0000-4000-8000-000000000695", result: "OK" }),
        );
        assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "completed");
        yield* typing;
        refuses = true;
        yield* typing;
        yield* typing;
        assert.deepEqual(reports, expected);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("measures context against the window Claude itself works in", () =>
    Effect.gen(function* () {
      const contextUsageReads: Array<"read"> = [];
      const harness = yield* makeWakeHarnessWithOptions({
        settings: AUTO_COMPACT_CLAUDE_SETTINGS,
        mcp: {
          mcpServerStatus: Effect.succeed([]),
          // autoCompactWindow and account caps shrink the window below the model's 1M.
          getContextUsage: Effect.sync(() => {
            contextUsageReads.push("read");
            return {
              categories: [],
              totalTokens: 9_669,
              maxTokens: 400_000,
              rawMaxTokens: 1_048_576,
              percentage: 2,
              gridRows: [],
              model: "gateway-model",
              memoryFiles: [],
              mcpTools: [],
              agents: [],
              isAutoCompactEnabled: true,
              autoCompactThreshold: 367_000,
              apiUsage: null,
            };
          }),
        },
      });
      const modelSelection = {
        instanceId: ProviderInstanceId.make(ClaudeAdapter.CLAUDE_PROVIDER),
        model: "gateway-model",
      } satisfies ModelSelection;
      const usage = { ...zeroUsage, input_tokens: 9_667, output_tokens: 2 };
      const runTurn = (attempt: string, uuid: string) =>
        Effect.gen(function* () {
          yield* harness.runtime.startTurn(
            makeClaudeTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now: yield* DateTime.now,
              attemptId: RunAttemptId.make(attempt),
              text: "Continue.",
              attachments: [],
              modelSelection,
            }),
          );
          yield* Queue.offer(
            harness.sdkMessages,
            usageStreamFrame({ type: "message_start", message: { id: `msg_${attempt}`, usage } }),
          );
          yield* Queue.offer(
            harness.sdkMessages,
            makeResultFrame({
              uuid,
              result: "OK",
              modelUsage: {
                "gateway-model": {
                  inputTokens: 9_667,
                  outputTokens: 2,
                  cacheReadInputTokens: 0,
                  cacheCreationInputTokens: 0,
                  webSearchRequests: 0,
                  costUSD: 0,
                  contextWindow: 1_048_576,
                  maxOutputTokens: 32_000,
                },
              },
            }),
          );
          assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "completed");
        });
      yield* runTurn("attempt-effective-window-1", "00000000-0000-4000-8000-000000000690");
      yield* runTurn("attempt-effective-window-2", "00000000-0000-4000-8000-000000000691");
      const limits = harness.events.flatMap((event) =>
        event.type === "provider_turn.updated" && event.providerTurn.tokenUsage
          ? [
              [
                event.providerTurn.tokenUsage.maxTokens,
                event.providerTurn.tokenUsage.autoCompactThreshold,
              ],
            ]
          : [],
      );
      // Before Claude answers, the threshold is estimated from the 300,000 setting.
      assert.deepEqual(limits, [
        [null, 267_000],
        [400_000, 367_000],
        [400_000, 367_000],
      ]);
      assert.strictEqual(harness.runtime.getModelContextWindow?.(modelSelection), 400_000);
      // One process asks once per model; later turns reuse the answer.
      assert.deepEqual(contextUsageReads, ["read"]);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("keeps the window Claude reports for a model routed to a backend id", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarnessWithOptions({
        routeModelCatalog: (catalog) =>
          Effect.succeed(
            withClaudeCodeModelRoutes(catalog, [
              { value: "haiku", resolvedModel: "us.anthropic.claude-haiku-4-5-v1" },
            ]),
          ),
        mcp: {
          mcpServerStatus: Effect.succeed([]),
          getContextUsage: Effect.succeed({
            categories: [],
            totalTokens: 1_000,
            maxTokens: 150_000,
            rawMaxTokens: 200_000,
            percentage: 1,
            gridRows: [],
            model: "haiku",
            memoryFiles: [],
            mcpTools: [],
            agents: [],
            isAutoCompactEnabled: true,
            autoCompactThreshold: 140_000,
            apiUsage: null,
          }),
        },
      });
      const modelSelection = {
        instanceId: ProviderInstanceId.make(ClaudeAdapter.CLAUDE_PROVIDER),
        model: "claude-haiku-4-5",
      } satisfies ModelSelection;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-routed-window"),
          text: "Continue.",
          attachments: [],
          modelSelection,
        }),
      );
      assert.equal(harness.getOpenedOptions()?.model, "haiku");
      yield* Queue.offer(
        harness.sdkMessages,
        makeResultFrame({ uuid: "00000000-0000-4000-8000-000000000692", result: "OK" }),
      );
      assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "completed");
      assert.strictEqual(harness.runtime.getModelContextWindow?.(modelSelection), 150_000);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    { autoCompactWindow: "", model: "claude-sonnet-4-6", threshold: undefined },
    { autoCompactWindow: "150000", model: "claude-sonnet-4-6", threshold: 117_000 },
    { autoCompactWindow: "200000", model: "claude-sonnet-4-6", threshold: undefined },
    { autoCompactWindow: "650000", model: "claude-sonnet-4-6", threshold: undefined },
    { autoCompactWindow: "650000", model: "uncatalogued-model", threshold: 617_000 },
    // Thresholds are positive safe integers, or none.
    {
      autoCompactWindow: "99999999999999999999",
      model: "uncatalogued-model",
      threshold: undefined,
    },
    {
      autoCompactWindow: "",
      model: "uncatalogued-model",
      userSettings: '{"autoCompactWindow":20000}',
      threshold: undefined,
    },
    {
      autoCompactWindow: "",
      model: "uncatalogued-model",
      userSettings: '{"autoCompactWindow":1500000}',
      threshold: 1_467_000,
    },
    {
      autoCompactWindow: "",
      model: "claude-opus-5-5",
      userSettings: '{"autoCompactWindow":500000}',
      threshold: 467_000,
    },
    {
      autoCompactWindow: "300000",
      model: "claude-opus-5-5",
      userSettings: '{"autoCompactWindow":500000}',
      threshold: 267_000,
    },
    {
      autoCompactWindow: "",
      model: "claude-opus-5-5",
      userSettings: '{"autoCompactWindow":500000}',
      projectSettings: '{"autoCompactWindow":400000}',
      threshold: 367_000,
    },
    {
      autoCompactWindow: "",
      model: "claude-opus-5-5",
      userSettings:
        '{"autoCompactWindow":500000,"modelSettings":{"claude-opus-5-5":{"autoCompactWindow":450000}}}',
      threshold: 417_000,
    },
    {
      autoCompactWindow: "",
      model: "claude-opus-5-5",
      userSettings: '{"autoCompactWindow":500000}',
      projectSettings: '{"modelSettings":{"claude-opus-5-5":{"autoCompactWindow":"auto"}}}',
      threshold: undefined,
    },
    {
      autoCompactWindow: "",
      model: "claude-opus-5-5",
      userSettings: '{"autoCompactWindow":500000}',
      launchArgs: `--settings '{"autoCompactWindow":350000}'`,
      threshold: 317_000,
    },
    {
      autoCompactWindow: "",
      model: "claude-opus-5-5",
      userSettings: '{"autoCompactWindow":"invalid"}',
      threshold: undefined,
    },
    {
      autoCompactWindow: "",
      model: "claude-opus-5-5",
      userSettings: '{"autoCompactWindow":500000,}',
      threshold: 467_000,
    },
    {
      autoCompactWindow: "",
      model: "claude-opus-5-5",
      userSettings: '{/* comment */ "autoCompactWindow":500000}',
      threshold: 467_000,
    },
    {
      autoCompactWindow: "",
      model: "claude-opus-5-5",
      userSettings: "{not-json",
      threshold: undefined,
    },
    {
      autoCompactWindow: "",
      model: "claude-opus-5-5",
      userSettings: '{"autoCompactWindow":500000,"modelSettings":null}',
      threshold: 467_000,
    },
    {
      autoCompactWindow: "",
      model: "claude-opus-5-5",
      userSettings: '{"autoCompactWindow":500000}',
      projectSettings: '{"autoCompactWindow":"auto"}',
      threshold: 467_000,
    },
    {
      autoCompactWindow: "",
      model: "claude-opus-5-5",
      userSettings: '{"autoCompactWindow":500000}',
      projectSettings: '{"autoCompactWindow":50000}',
      threshold: 467_000,
    },
    {
      autoCompactWindow: "",
      model: "claude-opus-5-5",
      userSettings:
        '{"autoCompactWindow":500000,"modelSettings":{"claude-opus-5-5":{"autoCompactWindow":50000}}}',
      threshold: 467_000,
    },
    {
      autoCompactWindow: "",
      model: "claude-opus-5-5",
      userSettings: '{"env":{"CLAUDE_CODE_AUTO_COMPACT_WINDOW":"300000"}}',
      threshold: 267_000,
    },
    {
      autoCompactWindow: "",
      model: "claude-opus-5-5",
      environment: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "300000" },
      threshold: 267_000,
    },
    {
      autoCompactWindow: "",
      model: "claude-opus-5-5",
      userSettings: '{"env":{"CLAUDE_CODE_AUTO_COMPACT_WINDOW":"400k"}}',
      threshold: 367_000,
    },
    {
      autoCompactWindow: "",
      model: "claude-opus-5-5",
      userSettings: '{"autoCompactWindow":400000,"autoCompactEnabled":false}',
      threshold: undefined,
    },
    {
      autoCompactWindow: "400000",
      model: "claude-opus-5-5",
      environment: { DISABLE_AUTO_COMPACT: "1" },
      threshold: undefined,
    },
  ])(
    "ignores stale snapshots after compaction and reports threshold $autoCompactWindow for $model",
    ({
      autoCompactWindow,
      model,
      threshold,
      userSettings,
      projectSettings,
      launchArgs,
      environment,
    }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-claude-compact-" });
        const project = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "oni-claude-compact-",
        });
        if (userSettings !== undefined) {
          yield* fileSystem.writeFileString(path.join(home, "settings.json"), userSettings);
        }
        if (projectSettings !== undefined) {
          yield* fileSystem.makeDirectory(path.join(project, ".claude"));
          yield* fileSystem.writeFileString(
            path.join(project, ".claude", "settings.json"),
            projectSettings,
          );
        }
        const harness = yield* makeWakeHarnessWithOptions({
          settings: {
            ...DEFAULT_CLAUDE_SETTINGS,
            autoCompactWindow,
            homePath: home,
            launchArgs: launchArgs ?? "",
          },
          ...(environment === undefined ? {} : { environment }),
        });
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-snapshot-usage-compaction"),
            text: "Continue.",
            attachments: [],
            modelSelection: { ...CLAUDE_TEST_MODEL_SELECTION, model },
            runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
              ...CLAUDE_TEST_RUNTIME_POLICY,
              cwd: project,
            }),
          }),
        );
        const usage = { ...zeroUsage, input_tokens: 1_000, output_tokens: 75 };
        const frames = [
          usageSnapshotFrame("msg_fallback", "00000000-0000-4000-8000-000000000790", usage),
          claudeSdkFrame({
            type: "system",
            subtype: "compact_boundary",
            compact_metadata: { trigger: "auto", pre_tokens: 1_075, post_tokens: 400 },
            uuid: "00000000-0000-4000-8000-000000000791",
            session_id: WAKE_NATIVE_SESSION,
          }),
          usageSnapshotFrame("msg_fallback", "00000000-0000-4000-8000-000000000792", usage),
          // A new request after the boundary reports the compacted context.
          usageSnapshotFrame("msg_after", "00000000-0000-4000-8000-000000000793", {
            ...zeroUsage,
            input_tokens: 450,
            output_tokens: 10,
          }),
          makeResultFrame({ uuid: "00000000-0000-4000-8000-000000000794", result: "Done." }),
        ];
        for (const frame of frames) yield* Queue.offer(harness.sdkMessages, frame);
        const terminal = yield* Queue.take(harness.terminalReceipts);
        assert.equal(terminal.status, "completed");
        assert.deepEqual(reportedContextTokens(harness.events), [1_075, 400, 460]);
        assert.deepEqual(
          harness.events.flatMap((event) =>
            event.type === "provider_turn.updated" && event.providerTurn.tokenUsage
              ? [event.providerTurn.tokenUsage.autoCompactThreshold]
              : [],
          ),
          [threshold, threshold, threshold],
        );
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  describe("warm process after the session changed outside Onicode", () => {
    const firstReply = "00000000-0000-4000-8000-000000000c01";
    const secondReply = "00000000-0000-4000-8000-000000000c02";
    const terminalPrompt = "00000000-0000-4000-8000-000000000c03";
    const terminalReply = "00000000-0000-4000-8000-000000000c04";
    const followUpReply = "00000000-0000-4000-8000-000000000c07";
    const line = (entry: object) =>
      `${JSON.stringify({ isSidechain: false, sessionId: WAKE_NATIVE_SESSION, ...entry })}\n`;
    const entry = (
      type: "user" | "assistant",
      uuid: string,
      parentUuid: string | null,
      content: unknown,
      extra?: object,
    ) => line({ type, uuid, parentUuid, message: { role: type, content }, ...extra });
    const oniTurn = (promptUuid: string) =>
      entry("user", promptUuid, null, "Request 1") +
      entry("assistant", firstReply, promptUuid, [{ type: "text", text: "Working." }]) +
      entry("assistant", secondReply, firstReply, [{ type: "text", text: "Done." }]);
    const terminalExchange =
      entry("user", terminalPrompt, secondReply, "Typed in the terminal") +
      entry("assistant", terminalReply, terminalPrompt, [{ type: "text", text: "Answered." }]);

    // Streams one Onicode turn of two reply blocks, and the follow-up turn when asked, writes the
    // transcript, then starts the next turn.
    const nextTurnAfter = Effect.fnUntraced(function* (input: {
      readonly transcript: ((promptUuid: string, followUpUuid: string) => string) | null;
      readonly followUp?: "streams nothing" | "replies";
      readonly backgroundShell?: boolean;
      readonly scheduledWakeup?: boolean;
      readonly wakeDuringRead?: "scheduled" | "unannounced" | "unannounced after the read";
      readonly pinnedHead?: string;
      readonly relativeConfigDir?: boolean;
      readonly steer?: "cancelled" | "read after the reply";
      // Claude hashes a project folder name past 200 characters; the file appears only after a
      // turn already looked for it.
      readonly hashedFolder?: boolean;
      // A frame that starts no turn, buffered while the process is idle.
      readonly idleFrame?: boolean;
    }) {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-claude-stale-" });
      const configDir = path.join(root, "config");
      const longCwd = path.join(root, "w".repeat(220));
      const projectDir = path.join(
        configDir,
        "projects",
        input.hashedFolder === true
          ? `${longCwd.replace(/[^a-zA-Z0-9]/g, "-").slice(0, 200)}-1k2j3h`
          : "-workspace",
      );
      yield* fileSystem.makeDirectory(projectDir, { recursive: true });
      const transcriptOpened = yield* Deferred.make<void>();
      const releaseTranscript = yield* Deferred.make<void>();
      // Held once the transcript is read: the replacement's launch reads come after it.
      let holdCatalog = false;
      const catalogRouted = yield* Deferred.make<void>();
      const releaseCatalog = yield* Deferred.make<void>();
      const heldFileSystem: FileSystem.FileSystem = {
        ...fileSystem,
        open: (filePath, options) =>
          filePath.endsWith(".jsonl")
            ? Deferred.succeed(transcriptOpened, undefined).pipe(
                Effect.andThen(Deferred.await(releaseTranscript)),
                Effect.andThen(fileSystem.open(filePath, options)),
              )
            : fileSystem.open(filePath, options),
      };
      const harness = yield* makeWakeHarnessWithOptions({
        environment: { CLAUDE_CONFIG_DIR: input.relativeConfigDir === true ? "config" : configDir },
        freshQueueOnReopen: true,
        routeModelCatalog: (catalog) =>
          Effect.suspend(() => {
            if (!holdCatalog) return Effect.succeed(catalog);
            holdCatalog = false;
            return Deferred.succeed(catalogRouted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseCatalog)),
              Effect.as(catalog),
            );
          }),
      }).pipe(
        input.wakeDuringRead !== undefined
          ? Effect.provideService(FileSystem.FileSystem, heldFileSystem)
          : (effect) => effect,
      );
      const providerThread =
        input.pinnedHead === undefined
          ? harness.providerThread
          : {
              ...harness.providerThread,
              nativeConversationHeadRef: {
                driver: ClaudeAdapter.CLAUDE_PROVIDER,
                nativeId: input.pinnedHead,
                strength: "weak" as const,
              },
            };
      const now = yield* DateTime.now;
      const turn = (ordinal: number) =>
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread,
          now,
          attemptId: RunAttemptId.make(`attempt-stale-process:${ordinal}`),
          text: `Request ${ordinal}`,
          attachments: [],
          providerTurnOrdinal: ordinal,
          ...(input.relativeConfigDir === true || input.hashedFolder === true
            ? {
                runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
                  ...CLAUDE_TEST_RUNTIME_POLICY,
                  cwd: input.hashedFolder === true ? longCwd : root,
                }),
              }
            : {}),
        });
      yield* harness.runtime.startTurn(turn(1));
      if (input.backgroundShell === true) yield* harness.offerAndWait(wakeTaskStarted);
      if (input.scheduledWakeup === true || input.wakeDuringRead === "scheduled") {
        for (const frame of scheduleWakeupFrames({
          toolUseId: "toolu_stale_process_wakeup",
          uuids: ["00000000-0000-4000-8000-000000000c05", "00000000-0000-4000-8000-000000000c06"],
          toolInput: { delaySeconds: 3600, prompt: "check", reason: "wake", noop: false },
          scheduledFor: DateTime.toEpochMillis(now) + 3_600_000,
        })) {
          yield* harness.offerAndWait(frame);
        }
      }
      yield* harness.offerAndWait(makeAssistantTextFrame({ uuid: firstReply, text: "Working." }));
      const steerLifecycle = (state: string) =>
        harness.offerAndWait(
          claudeSdkFrame({
            type: "command_lifecycle",
            command_uuid: harness.promptUuid(1),
            state,
            uuid: `00000000-0000-4000-8000-000000000c1${state === "started" ? 1 : 2}`,
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const steer = harness.runtime.steerTurn({
        threadId: harness.threadId,
        runId: turn(1).runId,
        providerThread,
        providerTurnId: idAllocator.derive.providerTurn({
          driver: ClaudeAdapter.CLAUDE_PROVIDER,
          nativeTurnId: "turn:attempt-stale-process:1",
        }),
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("message-stale-process-steer"),
          text: "Steer",
          attachments: [],
        },
      });
      if (input.steer === "read after the reply") yield* steer;
      yield* harness.offerAndWait(makeAssistantTextFrame({ uuid: secondReply, text: "Done." }));
      if (input.steer === "read after the reply") yield* steerLifecycle("started");
      if (input.steer === "cancelled") {
        yield* steer;
        yield* steerLifecycle("cancelled");
      }
      yield* harness.offerAndWait(turnOneResult);
      assert.equal((yield* Queue.take(harness.terminalReceipts)).status, "completed");
      if (input.idleFrame === true) {
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "rate_limit_event",
            rate_limit_info: { status: "allowed_warning", rateLimitType: "five_hour" },
            uuid: "00000000-0000-4000-8000-000000000c13",
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
      }
      if (input.followUp !== undefined) {
        yield* harness.runtime.startTurn(turn(2));
        if (input.followUp === "replies") {
          yield* harness.offerAndWait(
            makeAssistantTextFrame({ uuid: followUpReply, text: "Again." }),
          );
        }
        yield* harness.offerAndWait(
          makeResultFrame({ uuid: "00000000-0000-4000-8000-000000000c08", result: "Again." }),
        );
        yield* Queue.take(harness.terminalReceipts);
      }
      if (input.transcript !== null) {
        yield* fileSystem.writeFileString(
          path.join(projectDir, `${WAKE_NATIVE_SESSION}.jsonl`),
          input.transcript(harness.promptUuid(0), harness.offeredMessages[1]?.uuid ?? ""),
        );
      }
      const nextOrdinal = input.followUp === undefined ? 2 : 3;
      if (input.wakeDuringRead === undefined) {
        yield* harness.runtime.startTurn(turn(nextOrdinal));
        return harness;
      }
      if (input.wakeDuringRead === "scheduled") yield* TestClock.adjust("1 hour");
      const nextTurn = yield* Effect.forkChild(harness.runtime.startTurn(turn(nextOrdinal)));
      yield* Deferred.await(transcriptOpened);
      if (input.wakeDuringRead === "unannounced after the read") {
        holdCatalog = true;
        yield* Deferred.succeed(releaseTranscript, undefined);
        yield* Deferred.await(catalogRouted);
        yield* harness.offerAndWait(wakeTurnInit);
        yield* Deferred.succeed(releaseCatalog, undefined);
      } else {
        yield* harness.offerAndWait(wakeTurnInit);
        yield* Deferred.succeed(releaseTranscript, undefined);
      }
      yield* Fiber.join(nextTurn);
      return harness;
    });
    const layer = layerAdapterTest;

    it.effect.each([
      {
        name: "the file lags the stream",
        transcript: (promptUuid: string) =>
          entry("user", promptUuid, null, "Request 1") +
          entry("assistant", firstReply, promptUuid, [{ type: "text", text: "Working." }]),
      },
      {
        name: "only bookkeeping follows Onicode's reply",
        transcript: (promptUuid: string) =>
          oniTurn(promptUuid) +
          line({
            type: "system",
            subtype: "turn_duration",
            uuid: "sys-1",
            parentUuid: secondReply,
          }) +
          line({ type: "last-prompt", leafUuid: secondReply }) +
          entry("assistant", "side-1", secondReply, [{ type: "text", text: "x" }], {
            isSidechain: true,
          }) +
          entry("user", "meta-1", secondReply, "Caveat", { isMeta: true }) +
          line({
            type: "assistant",
            uuid: "failed-1",
            parentUuid: secondReply,
            message: {
              role: "assistant",
              model: "<synthetic>",
              content: [{ type: "text", text: "API Error: Connection error." }],
            },
          }) +
          entry(
            "user",
            "model-1",
            "failed-1",
            "<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>opus</command-args>",
          ) +
          entry("user", "model-2", "model-1", [
            {
              type: "text",
              text: "<local-command-stdout>Set model to Opus</local-command-stdout>",
            },
          ]) +
          entry("user", "stop-1", "model-2", "[Request interrupted by user]") +
          JSON.stringify({ type: "user", uuid: "half-written", parentUuid: secondReply }).slice(
            0,
            30,
          ),
      },
      { name: "there is no transcript", transcript: null },
      {
        name: "a pinned head decides where to resume",
        transcript: (promptUuid: string) => oniTurn(promptUuid) + terminalExchange,
        pinnedHead: firstReply,
      },
      {
        name: "replacing it would end background work",
        transcript: (promptUuid: string) => oniTurn(promptUuid) + terminalExchange,
        backgroundShell: true,
      },
      {
        name: "replacing it would cancel a scheduled wakeup",
        transcript: (promptUuid: string) => oniTurn(promptUuid) + terminalExchange,
        scheduledWakeup: true,
      },
      {
        name: "its scheduled wakeup fires while the transcript is read",
        transcript: (promptUuid: string) => oniTurn(promptUuid) + terminalExchange,
        wakeDuringRead: "scheduled" as const,
      },
      {
        name: "Claude starts a turn of its own while the transcript is read",
        transcript: (promptUuid: string) => oniTurn(promptUuid) + terminalExchange,
        wakeDuringRead: "unannounced" as const,
      },
      {
        name: "Claude starts a turn of its own while the replacement is prepared",
        transcript: (promptUuid: string) => oniTurn(promptUuid) + terminalExchange,
        wakeDuringRead: "unannounced after the read" as const,
      },
      {
        name: "a follow-up was stopped before Claude streamed anything",
        transcript: (promptUuid: string, followUpUuid: string) =>
          oniTurn(promptUuid) +
          entry("user", followUpUuid, secondReply, "Request 2") +
          entry("user", "stop-2", followUpUuid, "[Request interrupted by user]"),
        followUp: "streams nothing" as const,
      },
      {
        name: "the file has not caught up with a follow-up's reply",
        transcript: (promptUuid: string, followUpUuid: string) =>
          oniTurn(promptUuid) + entry("user", followUpUuid, secondReply, "Request 2"),
        followUp: "replies" as const,
      },
      {
        // Longer than the tail Onicode reads, and the process's own messages are not written yet.
        name: "a long transcript's tail holds none of its messages",
        transcript: () =>
          entry("user", "old-1", null, "x".repeat(1_200_000)) +
          entry("assistant", "old-2", "old-1", [{ type: "text", text: "y".repeat(1_200_000) }]),
      },
    ])("keeps the warm process when $name", (row) =>
      Effect.gen(function* () {
        const harness = yield* nextTurnAfter(row);
        assert.lengthOf(harness.processQueues, 1);
        assert.lengthOf(harness.offeredMessages, "followUp" in row ? 3 : 2);
      }).pipe(Effect.provide(layer)),
    );
  });

  const offerApiRetry = (harness: Effect.Success<typeof makeWakeHarness>, uuid: string) =>
    Effect.gen(function* () {
      yield* Queue.offer(
        harness.sdkMessages,
        claudeSdkFrame({
          type: "system",
          subtype: "api_retry",
          attempt: 1,
          max_retries: 10,
          retry_delay_ms: 600,
          error_status: 503,
          error: "server_error",
          uuid,
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      yield* harness.until(() =>
        harness.events.some(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "error" &&
            event.turnItem.status === "running",
        ),
      );
    });

  it.effect.each(["unknown", "server_error"] as const)(
    "classifies unstatused api_error after statusless %s api_retry as NETWORK_ERROR",
    (retryError) =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`attempt-claude-network-retry-${retryError}`),
            text: "Check the build.",
            attachments: [],
          }),
        );
        yield* Queue.offerAll(harness.sdkMessages, [
          claudeSdkFrame({
            type: "system",
            subtype: "api_retry",
            attempt: 3,
            max_retries: 3,
            retry_delay_ms: 1_000,
            error_status: null,
            error: retryError,
            uuid: "00000000-0000-4000-8000-00000000c501",
            session_id: WAKE_NATIVE_SESSION,
          }),
          // Synthetic CLI error notices must not count as real model output after a retry.
          claudeSdkFrame({
            type: "assistant",
            message: {
              model: "<synthetic>",
              id: "msg_synthetic_network",
              type: "message",
              role: "assistant",
              content: [{ type: "text", text: "API Error: Connection error." }],
              stop_reason: "end_turn",
              stop_sequence: null,
              usage: {
                input_tokens: 0,
                output_tokens: 0,
                cache_creation_input_tokens: 0,
                cache_read_input_tokens: 0,
              },
            },
            parent_tool_use_id: null,
            uuid: "00000000-0000-4000-8000-00000000c502",
            session_id: WAKE_NATIVE_SESSION,
          }),
          makeResultFrame({
            uuid: "00000000-0000-4000-8000-00000000c503",
            result: "API Error: Request timed out.",
            isError: true,
            terminalReason: "api_error",
          }),
        ]);
        const terminal = yield* Queue.take(harness.terminalReceipts);
        assert.equal(terminal.status, "failed");
        if (terminal.status !== "failed") return;
        assert.equal(terminal.failure.class, "transport_error");
        assert.equal(terminal.failure.code, "NETWORK_ERROR");
        assert.equal(terminal.failure.retryable, true);
        assert.equal(terminal.failure.message, "API Error: Request timed out.");
        // Claude CLI's opaque internal HTTP api_retry count (max_retries: 10 in production)
        // must not consume Onicode's run-level C5 network recovery budget.
        assert.isUndefined(terminal.priorNetworkRetries);
        assert.isFalse(
          harness.events.some(
            (event) =>
              (event.type === "turn_item.updated" && event.turnItem.type === "assistant_message") ||
              (event.type === "message.updated" && event.message.role === "assistant"),
          ),
        );
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "suppresses assistant_message progress for synthetic API error frames without exhausting run-level network recovery",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-claude-synthetic-api-error-progress"),
            text: "Check the build.",
            attachments: [],
          }),
        );
        yield* Queue.offerAll(harness.sdkMessages, [
          claudeSdkFrame({
            type: "system",
            subtype: "api_retry",
            attempt: 1,
            max_retries: 3,
            retry_delay_ms: 500,
            error_status: null,
            error: "unknown",
            uuid: "00000000-0000-4000-8000-00000000c504",
            session_id: WAKE_NATIVE_SESSION,
          }),
          claudeSdkFrame({
            type: "system",
            subtype: "api_retry",
            attempt: 2,
            max_retries: 3,
            retry_delay_ms: 1_000,
            error_status: null,
            error: "unknown",
            uuid: "00000000-0000-4000-8000-00000000c505",
            session_id: WAKE_NATIVE_SESSION,
          }),
          claudeSdkFrame({
            type: "assistant",
            error: "unknown",
            message: {
              model: "<synthetic>",
              id: "msg_synthetic_unknown_error",
              type: "message",
              role: "assistant",
              content: [{ type: "text", text: "API Error: Connection error." }],
              stop_reason: "end_turn",
              stop_sequence: null,
              usage: {
                input_tokens: 0,
                output_tokens: 0,
                cache_creation_input_tokens: 0,
                cache_read_input_tokens: 0,
              },
            },
            parent_tool_use_id: null,
            uuid: "00000000-0000-4000-8000-00000000c506",
            session_id: WAKE_NATIVE_SESSION,
          }),
          makeResultFrame({
            uuid: "00000000-0000-4000-8000-00000000c507",
            result: "API Error: Connection error.",
            isError: true,
            terminalReason: "api_error",
          }),
        ]);
        const terminal = yield* Queue.take(harness.terminalReceipts);
        assert.equal(terminal.status, "failed");
        if (terminal.status !== "failed") return;
        assert.equal(terminal.failure.class, "transport_error");
        assert.equal(terminal.failure.code, "NETWORK_ERROR");
        assert.equal(terminal.failure.retryable, true);
        assert.isUndefined(terminal.priorNetworkRetries);
        assert.isFalse(
          harness.events.some(
            (event) =>
              (event.type === "turn_item.updated" && event.turnItem.type === "assistant_message") ||
              (event.type === "message.updated" && event.message.role === "assistant"),
          ),
        );
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("does not treat a synthetic API error frame before init EOF as prompt receipt", () =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-claude-synthetic-pre-init-eof"),
          text: "Start fresh.",
          attachments: [],
          nativeThreadHasTurns: false,
        }),
      );
      yield* harness.offerAndWait(
        claudeSdkFrame({
          type: "assistant",
          error: "unknown",
          message: {
            model: "<synthetic>",
            id: "msg_synthetic_pre_init",
            type: "message",
            role: "assistant",
            content: [{ type: "text", text: "API Error: Connection error." }],
            stop_reason: "end_turn",
            stop_sequence: null,
            usage: {
              input_tokens: 0,
              output_tokens: 0,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
            },
          },
          parent_tool_use_id: null,
          uuid: "00000000-0000-4000-8000-00000000c508",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      yield* Queue.end(harness.sdkMessages);
      const terminal = yield* Queue.take(harness.terminalReceipts);
      assert.equal(terminal.status, "failed");
      assert.equal(terminal.promptDropped, true);
      assert.isFalse(
        harness.events.some(
          (event) =>
            (event.type === "turn_item.updated" && event.turnItem.type === "assistant_message") ||
            (event.type === "message.updated" && event.message.role === "assistant"),
        ),
      );
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "classifies exact 'API Error: Connection error.' without api_retry as NETWORK_ERROR",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-claude-exact-connection-error"),
            text: "Check the build.",
            attachments: [],
          }),
        );
        yield* Queue.offer(
          harness.sdkMessages,
          makeResultFrame({
            uuid: "00000000-0000-4000-8000-00000000c510",
            result: "API Error: Connection error.",
            isError: true,
            terminalReason: "api_error",
          }),
        );
        const terminal = yield* Queue.take(harness.terminalReceipts);
        assert.equal(terminal.status, "failed");
        if (terminal.status !== "failed") return;
        assert.equal(terminal.failure.class, "transport_error");
        assert.equal(terminal.failure.code, "NETWORK_ERROR");
        assert.equal(terminal.failure.retryable, true);
        assert.equal(terminal.failure.message, "API Error: Connection error.");
        assert.isUndefined(terminal.priorNetworkRetries);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    {
      name: "assistant text output followed the api_retry",
      expectedClass: "provider_error",
      expectedCode: "api_error",
      frames: () => [
        claudeSdkFrame({
          type: "system",
          subtype: "api_retry",
          attempt: 1,
          max_retries: 3,
          retry_delay_ms: 500,
          error_status: null,
          error: "unknown",
          uuid: "00000000-0000-4000-8000-00000000c520",
          session_id: WAKE_NATIVE_SESSION,
        }),
        makeAssistantTextFrame({
          uuid: "00000000-0000-4000-8000-00000000c521",
          text: "Recovered and resumed work.",
        }),
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-00000000c522",
          result: "API Error: Connection error.",
          isError: true,
          terminalReason: "api_error",
        }),
      ],
    },
    {
      name: "streamed thinking output followed the api_retry",
      expectedClass: "provider_error",
      expectedCode: "api_error",
      frames: () => [
        claudeSdkFrame({
          type: "system",
          subtype: "api_retry",
          attempt: 1,
          max_retries: 3,
          retry_delay_ms: 500,
          error_status: null,
          error: "unknown",
          uuid: "00000000-0000-4000-8000-00000000c523",
          session_id: WAKE_NATIVE_SESSION,
        }),
        claudeSdkFrame({
          type: "stream_event",
          event: { type: "message_start", message: { id: "msg_after_retry_thinking" } },
          parent_tool_use_id: null,
          session_id: WAKE_NATIVE_SESSION,
          uuid: "00000000-0000-4000-8000-00000000c524",
        }),
        claudeSdkFrame({
          type: "stream_event",
          event: {
            type: "content_block_start",
            index: 0,
            content_block: { type: "thinking", thinking: "" },
          },
          parent_tool_use_id: null,
          session_id: WAKE_NATIVE_SESSION,
          uuid: "00000000-0000-4000-8000-00000000c525",
        }),
        claudeSdkFrame({
          type: "stream_event",
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "thinking_delta", thinking: "Checking files..." },
          },
          parent_tool_use_id: null,
          session_id: WAKE_NATIVE_SESSION,
          uuid: "00000000-0000-4000-8000-00000000c526",
        }),
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-00000000c527",
          result: "API Error: Connection error.",
          isError: true,
          terminalReason: "api_error",
        }),
      ],
    },
    {
      name: "result carries api_error_status 429",
      expectedClass: "usage_limit",
      expectedCode: "api_error_429",
      frames: () => [
        claudeSdkFrame({
          type: "system",
          subtype: "api_retry",
          attempt: 1,
          max_retries: 3,
          retry_delay_ms: 500,
          error_status: null,
          error: "unknown",
          uuid: "00000000-0000-4000-8000-00000000c528",
          session_id: WAKE_NATIVE_SESSION,
        }),
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-00000000c529",
          result: "API Error: Connection error.",
          isError: true,
          apiErrorStatus: 429,
          terminalReason: "api_error",
        }),
      ],
    },
    {
      name: "result carries api_error_status 529",
      expectedClass: "provider_error",
      expectedCode: "api_error_529",
      frames: () => [
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-00000000c52a",
          result: "API Error: Connection error.",
          isError: true,
          apiErrorStatus: 529,
          terminalReason: "api_error",
        }),
      ],
    },
    {
      name: "result carries api_error_status 401",
      expectedClass: "provider_error",
      expectedCode: "api_error_401",
      frames: () => [
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-00000000c52b",
          result: "API Error: Connection error.",
          isError: true,
          apiErrorStatus: 401,
          terminalReason: "api_error",
        }),
      ],
    },
    {
      name: "turn recorded a rejected rate_limit_event",
      expectedClass: "usage_limit",
      expectedCode: "api_error",
      frames: () => [
        claudeSdkFrame({
          type: "rate_limit_event",
          rate_limit_info: { status: "rejected", rateLimitType: "five_hour" },
          uuid: "00000000-0000-4000-8000-00000000c52c",
          session_id: WAKE_NATIVE_SESSION,
        }),
        claudeSdkFrame({
          type: "system",
          subtype: "api_retry",
          attempt: 1,
          max_retries: 3,
          retry_delay_ms: 500,
          error_status: null,
          error: "unknown",
          uuid: "00000000-0000-4000-8000-00000000c52d",
          session_id: WAKE_NATIVE_SESSION,
        }),
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-00000000c52e",
          result: "API Error: Connection error.",
          isError: true,
          terminalReason: "api_error",
        }),
      ],
    },
    {
      name: "turn recorded an authentication_failed assistant error",
      expectedClass: "provider_error",
      expectedCode: "api_error",
      frames: () => [
        makeAssistantErrorFrame({
          uuid: "00000000-0000-4000-8000-00000000c52f",
          error: "authentication_failed",
          text: "Invalid API key",
        }),
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-00000000c530",
          result: "API Error: Connection error.",
          isError: true,
          terminalReason: "api_error",
        }),
      ],
    },
    {
      name: "turn recorded a billing_error assistant error",
      expectedClass: "provider_error",
      expectedCode: "api_error",
      frames: () => [
        makeAssistantErrorFrame({
          uuid: "00000000-0000-4000-8000-00000000c531",
          error: "billing_error",
          text: "Credit balance is too low",
        }),
        claudeSdkFrame({
          type: "system",
          subtype: "api_retry",
          attempt: 1,
          max_retries: 3,
          retry_delay_ms: 500,
          error_status: null,
          error: "unknown",
          uuid: "00000000-0000-4000-8000-00000000c532",
          session_id: WAKE_NATIVE_SESSION,
        }),
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-00000000c533",
          result: "API Error: Connection error.",
          isError: true,
          terminalReason: "api_error",
        }),
      ],
    },
    {
      name: "result text indicates context exhaustion after api_retry",
      expectedClass: "provider_error",
      expectedCode: "api_error",
      frames: () => [
        claudeSdkFrame({
          type: "system",
          subtype: "api_retry",
          attempt: 1,
          max_retries: 3,
          retry_delay_ms: 500,
          error_status: null,
          error: "unknown",
          uuid: "00000000-0000-4000-8000-00000000c534",
          session_id: WAKE_NATIVE_SESSION,
        }),
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-00000000c535",
          result: "Prompt is too long",
          isError: true,
          terminalReason: "api_error",
        }),
      ],
    },
    {
      name: "no api_retry occurred and result text is not the exact connection error string",
      expectedClass: "provider_error",
      expectedCode: "api_error",
      frames: () => [
        makeResultFrame({
          uuid: "00000000-0000-4000-8000-00000000c536",
          result: "API Error: Connection error. Extra details.",
          isError: true,
          terminalReason: "api_error",
        }),
      ],
    },
  ] as const)(
    "does not classify terminal api_error as NETWORK_ERROR when $name",
    ({ name, expectedClass, expectedCode, frames }) =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`attempt-claude-not-network-${name}`),
            text: "Check the build.",
            attachments: [],
          }),
        );
        yield* Queue.offerAll(harness.sdkMessages, frames());
        const terminal = yield* Queue.take(harness.terminalReceipts);
        assert.equal(terminal.status, "failed");
        if (terminal.status !== "failed") return;
        assert.equal(terminal.failure.class, expectedClass);
        assert.equal(terminal.failure.code, expectedCode);
        assert.notEqual(terminal.failure.code, "NETWORK_ERROR");
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "classifies unexpected stream EOF mid-turn without a result as process_stream_ended",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-claude-stream-eof-mid-turn"),
            text: "Refactor the module.",
            attachments: [],
          }),
        );
        yield* harness.offerAndWait(wakeTurnInit);
        yield* harness.offerAndWait(
          makeAssistantTextFrame({
            uuid: "00000000-0000-4000-8000-00000000c401",
            text: "Starting refactor...",
          }),
        );
        // Clean stdout EOF / exit status 0 without a terminal result frame.
        yield* Queue.end(harness.sdkMessages);
        const terminal = yield* Queue.take(harness.terminalReceipts);
        assert.equal(terminal.status, "failed");
        assert.equal(terminal.threadDisposition, "reusable");
        assert.isUndefined(terminal.promptDropped);
        if (terminal.status !== "failed") return;
        assert.equal(terminal.failure.class, "transport_error");
        assert.equal(terminal.failure.code, "process_stream_ended");
        assert.equal(terminal.failure.retryable, true);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "marks promptDropped on unexpected stream EOF before init on a fresh Claude session",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-claude-stream-eof-pre-init"),
            text: "Start fresh.",
            attachments: [],
            nativeThreadHasTurns: false,
          }),
        );
        yield* Queue.end(harness.sdkMessages);
        const terminal = yield* Queue.take(harness.terminalReceipts);
        assert.equal(terminal.status, "failed");
        assert.equal(terminal.threadDisposition, "reusable");
        assert.equal(terminal.promptDropped, true);
        if (terminal.status !== "failed") return;
        assert.equal(terminal.failure.class, "transport_error");
        assert.equal(terminal.failure.code, "process_stream_ended");
        assert.equal(terminal.failure.retryable, true);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each(["close-fails", "process-still-alive", "force-kill-confirms"] as const)(
    "confirms old process death before emitting provider_unresponsive on retry hang: %s",
    (scenario) =>
      Effect.gen(function* () {
        const processExited = yield* Deferred.make<void>();
        const forceKillCalled = yield* Deferred.make<void>();
        const harness = yield* makeWakeHarnessWithOptions({
          close: (sdkMessages) =>
            scenario === "close-fails"
              ? Effect.fail(
                  new ClaudeAdapter.ClaudeAgentSdkQueryRunnerError({
                    method: "close",
                    cause: new Error("close failed"),
                  }),
                )
              : scenario === "process-still-alive"
                ? Queue.shutdown(sdkMessages)
                : Effect.void,
          ...(scenario === "force-kill-confirms"
            ? {
                forceKill: (sdkMessages) =>
                  Deferred.succeed(forceKillCalled, undefined).pipe(
                    Effect.andThen(Queue.shutdown(sdkMessages)),
                    Effect.andThen(Deferred.succeed(processExited, undefined)),
                    Effect.asVoid,
                  ),
              }
            : {}),
          ...(scenario === "process-still-alive" || scenario === "force-kill-confirms"
            ? { exited: Deferred.await(processExited) }
            : {}),
        });
        yield* Effect.addFinalizer(() => Deferred.succeed(processExited, undefined));
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`attempt-claude-hang-${scenario}`),
            text: "Summarize the repo.",
            attachments: [],
          }),
        );
        yield* offerApiRetry(harness, "00000000-0000-4000-8000-00000000c410");
        yield* TestClock.adjust("10 minutes");
        if (scenario !== "close-fails") {
          yield* TestClock.adjust("20 seconds");
        }
        const terminal = yield* Queue.take(harness.terminalReceipts);
        assert.equal(terminal.status, "failed");
        if (terminal.status !== "failed") return;
        if (scenario === "force-kill-confirms") {
          assert.isTrue(yield* Deferred.isDone(forceKillCalled));
          assert.equal(terminal.failure.class, "transport_error");
          assert.equal(terminal.failure.code, "provider_unresponsive");
          assert.equal(terminal.failure.retryable, true);
        } else {
          assert.equal(terminal.failure.class, "provider_error");
          assert.equal(terminal.failure.code, "api_error_503");
          assert.equal(terminal.failure.retryable, false);
        }
      }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "does not emit provider_unresponsive when a rate-limited (429) api_retry outlasts the budget",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarnessWithOptions({
          close: (sdkMessages) => Queue.shutdown(sdkMessages),
        });
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-claude-hang-429"),
            text: "Summarize the repo.",
            attachments: [],
          }),
        );
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "system",
            subtype: "api_retry",
            attempt: 1,
            max_retries: 5,
            retry_delay_ms: 5_000,
            error_status: 429,
            error: "rate_limit",
            uuid: "00000000-0000-4000-8000-00000000c420",
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        yield* TestClock.adjust("10 minutes");
        const terminal = yield* Queue.take(harness.terminalReceipts);
        assert.equal(terminal.status, "failed");
        if (terminal.status !== "failed") return;
        assert.equal(terminal.failure.class, "usage_limit");
        assert.equal(terminal.failure.code, "api_error_429");
        assert.equal(terminal.failure.retryable, false);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "classifies statusless api_retry with usage_limit as quota usage_limit with resetAt",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarnessWithOptions({
          close: (sdkMessages) => Queue.shutdown(sdkMessages),
        });
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-claude-hang-usage-limit"),
            text: "Summarize the repo.",
            attachments: [],
          }),
        );
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "system",
            subtype: "api_retry",
            attempt: 1,
            max_retries: 5,
            retry_delay_ms: 5_000,
            error_status: null,
            error: "unknown",
            usage_limit: {
              rate_limit_type: "five_hour",
              resets_at: 1_800_000_000,
            },
            uuid: "00000000-0000-4000-8000-00000000c422",
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        yield* TestClock.adjust("10 minutes");
        const terminal = yield* Queue.take(harness.terminalReceipts);
        assert.equal(terminal.status, "failed");
        if (terminal.status !== "failed") return;
        assert.equal(terminal.failure.class, "usage_limit");
        assert.equal(terminal.failure.limitKind, "quota");
        assert.equal(terminal.failure.code, "unknown");
        assert.equal(terminal.failure.retryable, false);
        assert.equal(terminal.failure.resetAt, "2027-01-15T08:00:00.000Z");
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "preserves usage_limit api_retry resetAt and quota limitKind on normal 429 result settlement",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarnessWithOptions({
          close: (sdkMessages) => Queue.shutdown(sdkMessages),
        });
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-claude-429-result-after-usage-limit-retry"),
            text: "Summarize the repo.",
            attachments: [],
          }),
        );
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "system",
            subtype: "api_retry",
            attempt: 1,
            max_retries: 5,
            retry_delay_ms: 5_000,
            error_status: 429,
            error: "rate_limit",
            usage_limit: {
              rate_limit_type: "five_hour",
              resets_at: 1_800_000_000,
            },
            uuid: "00000000-0000-4000-8000-00000000c423",
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "result",
            subtype: "success",
            is_error: true,
            api_error_status: 429,
            result: "API Error: 429 rate_limit_error",
            num_turns: 1,
            duration_ms: 100,
            duration_api_ms: 100,
            total_cost_usd: 0,
            usage: { input_tokens: 0, output_tokens: 0 },
            uuid: "00000000-0000-4000-8000-00000000c424",
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        const terminal = yield* Queue.take(harness.terminalReceipts);
        assert.equal(terminal.status, "failed");
        if (terminal.status !== "failed") return;
        assert.equal(terminal.failure.class, "usage_limit");
        assert.equal(terminal.failure.limitKind, "quota");
        assert.equal(terminal.failure.resetAt, "2027-01-15T08:00:00.000Z");
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "does not emit provider_unresponsive when an overloaded (529) api_retry outlasts the budget",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarnessWithOptions({
          close: (sdkMessages) => Queue.shutdown(sdkMessages),
        });
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-claude-hang-529"),
            text: "Summarize the repo.",
            attachments: [],
          }),
        );
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "system",
            subtype: "api_retry",
            attempt: 1,
            max_retries: 5,
            retry_delay_ms: 5_000,
            error_status: 529,
            error: "overloaded",
            uuid: "00000000-0000-4000-8000-00000000c421",
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        yield* TestClock.adjust("10 minutes");
        const terminal = yield* Queue.take(harness.terminalReceipts);
        assert.equal(terminal.status, "failed");
        if (terminal.status !== "failed") return;
        assert.equal(terminal.failure.class, "provider_error");
        assert.equal(terminal.failure.code, "api_error_529");
        assert.equal(terminal.failure.retryable, false);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each(["close", "force-kill"] as const)(
    "keeps watchdog settlement as provider_unresponsive when stalled CLI emits aborted_streaming on interrupt (%s)",
    (shutdown) =>
      Effect.gen(function* () {
        const processExited = yield* Deferred.make<void>();
        const interruptResultProcessed = yield* Deferred.make<void>();
        const closeCalled = yield* Deferred.make<void>();
        let onInterrupt: Effect.Effect<void> = Effect.void;
        const harness = yield* makeWakeHarnessWithOptions({
          interrupt: Effect.suspend(() => onInterrupt),
          close: (sdkMessages) =>
            Deferred.succeed(closeCalled, undefined).pipe(
              Effect.andThen(
                shutdown === "close"
                  ? Queue.shutdown(sdkMessages).pipe(
                      Effect.andThen(Deferred.succeed(processExited, undefined)),
                      Effect.asVoid,
                    )
                  : Effect.void,
              ),
            ),
          ...(shutdown === "force-kill"
            ? {
                forceKill: (sdkMessages) =>
                  Queue.shutdown(sdkMessages).pipe(
                    Effect.andThen(Deferred.succeed(processExited, undefined)),
                    Effect.asVoid,
                  ),
              }
            : {}),
          exited: Deferred.await(processExited),
        });
        yield* Effect.addFinalizer(() => Deferred.succeed(processExited, undefined));
        onInterrupt = harness
          .offerAndWait(
            makeResultFrame({
              uuid: "00000000-0000-4000-8000-00000000c450",
              result: "Aborted partial output",
              isError: false,
              terminalReason: "aborted_streaming",
            }),
          )
          .pipe(
            Effect.andThen(Deferred.succeed(interruptResultProcessed, undefined)),
            Effect.asVoid,
          );

        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`attempt-claude-stalled-aborted-${shutdown}`),
            text: "Summarize the repo.",
            attachments: [],
          }),
        );
        yield* offerApiRetry(harness, "00000000-0000-4000-8000-00000000c451");
        yield* TestClock.adjust("10 minutes");
        yield* Deferred.await(interruptResultProcessed);
        yield* Deferred.await(closeCalled);
        if (shutdown === "force-kill") {
          yield* yieldTicks(20);
          yield* TestClock.adjust("20 seconds");
        }
        const terminal = yield* Queue.take(harness.terminalReceipts);
        assert.equal(terminal.status, "failed");
        if (terminal.status !== "failed") return;
        assert.equal(terminal.failure.class, "transport_error");
        assert.equal(terminal.failure.code, "provider_unresponsive");
        assert.equal(terminal.failure.retryable, true);
        assert.lengthOf(harness.terminalEvents(), 1);
        assert.isFalse(
          harness.events.some(
            (event) =>
              (event.type === "turn_item.updated" && event.turnItem.type === "assistant_message") ||
              (event.type === "message.updated" && event.message.role === "assistant"),
          ),
        );
      }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "preserves interrupted status when user Stop claims the turn before the retry watchdog fires",
    () =>
      Effect.gen(function* () {
        const interruptStarted = yield* Deferred.make<void>();
        const releaseInterrupt = yield* Deferred.make<void>();
        let onInterrupt: Effect.Effect<void> = Effect.void;
        const harness = yield* makeWakeHarnessWithOptions({
          interrupt: Deferred.succeed(interruptStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseInterrupt)),
            Effect.andThen(Effect.suspend(() => onInterrupt)),
          ),
          close: (sdkMessages) => Queue.shutdown(sdkMessages),
        });
        yield* Effect.addFinalizer(() => Deferred.succeed(releaseInterrupt, undefined));
        onInterrupt = harness.offerAndWait(
          makeResultFrame({
            uuid: "00000000-0000-4000-8000-00000000c454",
            result: "",
            isError: false,
            terminalReason: "aborted_streaming",
          }),
        );
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const attemptId = RunAttemptId.make("attempt-claude-user-stop-before-watchdog");
        const providerTurnId = idAllocator.derive.providerTurn({
          driver: ClaudeAdapter.CLAUDE_PROVIDER,
          nativeTurnId: `turn:${attemptId}`,
        });
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId,
            text: "Summarize the repo.",
            attachments: [],
          }),
        );
        yield* offerApiRetry(harness, "00000000-0000-4000-8000-00000000c455");
        yield* TestClock.adjust("595 seconds");
        const stopping = yield* harness.runtime
          .interruptTurn({
            providerThread: harness.providerThread,
            providerTurnId,
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(interruptStarted);
        // The 10-minute retry watchdog fires while user Stop is in flight and must yield to it.
        yield* TestClock.adjust("6 seconds");
        yield* yieldTicks(20);
        yield* Deferred.succeed(releaseInterrupt, undefined);
        yield* Fiber.join(stopping);
        const terminal = yield* Queue.take(harness.terminalReceipts);
        assert.equal(terminal.status, "interrupted");
        assert.isNull(terminal.failure);
        assert.lengthOf(harness.terminalEvents(), 1);
      }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    { trigger: "requesting", closeCleanly: true },
    { trigger: "requesting", closeCleanly: false },
    { trigger: "mid-stream", closeCleanly: true },
    { trigger: "after-tool-result", closeCleanly: true },
  ] as const)(
    "fails stalled silence ($trigger, closeCleanly=$closeCleanly) as provider_unresponsive only when closed",
    ({ trigger, closeCleanly }) =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarnessWithOptions({
          close: (sdkMessages) => (closeCleanly ? Queue.shutdown(sdkMessages) : Effect.void),
        });
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`attempt-claude-silence-${trigger}-${closeCleanly}`),
            text: "Run tests.",
            attachments: [],
          }),
        );
        yield* harness.offerAndWait(wakeTurnInit);
        if (trigger === "requesting") {
          yield* harness.offerAndWait(
            claudeSdkFrame({
              type: "system",
              subtype: "status",
              status: "requesting",
              uuid: "00000000-0000-4000-8000-00000000c430",
              session_id: WAKE_NATIVE_SESSION,
            }),
          );
        } else if (trigger === "mid-stream") {
          yield* harness.offerAndWait(
            claudeSdkFrame({
              type: "stream_event",
              event: { type: "message_start", message: { id: "msg_stalled_stream" } },
              parent_tool_use_id: null,
              session_id: WAKE_NATIVE_SESSION,
              uuid: "00000000-0000-4000-8000-00000000c431",
            }),
          );
        } else {
          // A foreground Bash tool may run silently for an hour without tripping the silence watch.
          yield* harness.offerAndWait(
            claudeSdkFrame({
              type: "assistant",
              message: {
                model: "claude-sonnet-4-6",
                id: "msg_long_bash_tool",
                type: "message",
                role: "assistant",
                content: [
                  {
                    type: "tool_use",
                    id: "toolu_long_bash",
                    name: "Bash",
                    input: { command: "sleep 3600" },
                  },
                ],
                stop_reason: "tool_use",
                stop_sequence: null,
                usage: {
                  input_tokens: 1,
                  output_tokens: 1,
                  cache_creation_input_tokens: 0,
                  cache_read_input_tokens: 0,
                },
              },
              parent_tool_use_id: null,
              uuid: "00000000-0000-4000-8000-00000000c432",
              session_id: WAKE_NATIVE_SESSION,
            }),
          );
          yield* TestClock.adjust("1 hour");
          yield* yieldTicks(20);
          assert.lengthOf(harness.terminalEvents(), 0, "a running foreground tool timed out");
          yield* harness.offerAndWait(
            claudeSdkFrame({
              type: "user",
              message: {
                role: "user",
                content: [
                  {
                    type: "tool_result",
                    tool_use_id: "toolu_long_bash",
                    content: "done",
                  },
                ],
              },
              parent_tool_use_id: null,
              uuid: "00000000-0000-4000-8000-00000000c433",
              session_id: WAKE_NATIVE_SESSION,
            }),
          );
        }
        yield* TestClock.adjust("9 minutes");
        yield* yieldTicks(20);
        assert.lengthOf(harness.terminalEvents(), 0);
        yield* TestClock.adjust("1 minute");
        if (!closeCleanly) {
          yield* TestClock.adjust("20 seconds");
        }
        const terminal = yield* Queue.take(harness.terminalReceipts);
        assert.equal(terminal.status, "failed");
        assert.isUndefined(terminal.promptDropped);
        if (terminal.status !== "failed") return;
        assert.equal(terminal.failure.class, "transport_error");
        assert.equal(
          terminal.failure.code,
          closeCleanly ? "provider_unresponsive" : "claude_request_unanswered",
        );
        assert.equal(terminal.failure.retryable, closeCleanly);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each(["approval", "elicitation"] as const)(
    "does not time out silence while a pending %s request awaits the user",
    (kind) =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarnessWithOptions({
          close: (sdkMessages) => Queue.shutdown(sdkMessages),
        });
        const approvalPolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          ...CLAUDE_TEST_RUNTIME_POLICY,
          runtimeMode: "approval-required",
        });
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make(`attempt-claude-silence-pending-${kind}`),
            text: "Run a dangerous command.",
            attachments: [],
            runtimePolicy: approvalPolicy,
          }),
        );
        yield* harness.offerAndWait(wakeTurnInit);
        yield* harness.offerAndWait(
          claudeSdkFrame({
            type: "system",
            subtype: "status",
            status: "requesting",
            uuid: "00000000-0000-4000-8000-00000000c440",
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        if (kind === "approval") {
          const canUseTool = harness.getOpenedOptions()?.canUseTool;
          assert.isDefined(canUseTool);
          yield* Effect.promise((signal) =>
            canUseTool!(
              "Bash",
              { command: "echo hi" },
              {
                signal,
                toolUseID: "toolu_pending_approval_silence",
                requestId: "req-pending-approval-silence",
              },
            ),
          ).pipe(Effect.forkScoped);
        } else {
          const onElicitation = harness.getOpenedOptions()?.onElicitation;
          assert.isDefined(onElicitation);
          yield* Effect.promise((signal) =>
            onElicitation!(
              {
                serverName: "deploys",
                message: "Deploy web to production?",
                mode: "form",
                requestedSchema: { type: "object", properties: {} },
                title: "Deploy",
              },
              { signal, requestId: "req-pending-elicitation-silence" },
            ),
          ).pipe(Effect.forkScoped);
        }
        yield* Queue.take(harness.runtimeRequestReceipts);
        yield* TestClock.adjust("1 hour");
        yield* yieldTicks(20);
        assert.lengthOf(harness.terminalEvents(), 0, `a pending ${kind} was failed as silence`);
      }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
  );

  const scheduleWakeupFrames = (input: {
    readonly toolUseId: string;
    readonly uuids: readonly [string, string];
    readonly toolInput: Record<string, unknown>;
    readonly scheduledFor: number;
  }) => [
    claudeSdkFrame({
      type: "assistant",
      message: {
        model: "claude-sonnet-4-6",
        id: `msg_${input.toolUseId}`,
        type: "message",
        role: "assistant",
        content: [
          { type: "tool_use", id: input.toolUseId, name: "ScheduleWakeup", input: input.toolInput },
        ],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
      parent_tool_use_id: null,
      uuid: input.uuids[0],
      session_id: WAKE_NATIVE_SESSION,
    }),
    claudeSdkFrame({
      type: "user",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: input.toolUseId, content: "Scheduled." }],
      },
      parent_tool_use_id: null,
      uuid: input.uuids[1],
      session_id: WAKE_NATIVE_SESSION,
      tool_use_result: {
        scheduledFor: input.scheduledFor,
        clampedDelaySeconds: 60,
        wasClamped: false,
      },
    }),
  ];

  it.effect(
    "forgets a dead native session's buffered wake once its thread moves to a new one",
    () =>
      Effect.gen(function* () {
        const sessionIds = [WAKE_NATIVE_SESSION, `${WAKE_NATIVE_SESSION}-replacement`];
        const harness = yield* makeWakeHarnessWithOptions({
          freshQueueOnReopen: true,
          allocateSessionId: Effect.sync(() => sessionIds.shift() ?? "native-thread-unexpected"),
        });
        const now = yield* DateTime.now;
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-abandoned-session-a"),
            text: "Start the build.",
            attachments: [],
          }),
        );
        yield* harness.offerAndWait(
          makeResultFrame({ uuid: "00000000-0000-4000-8000-000000002601", result: "Started." }),
        );
        yield* harness.awaitTerminal(1);
        // Output Claude produced on its own after the turn, then the process died.
        yield* harness.offerAndWait(
          makeAssistantTextFrame({
            uuid: "00000000-0000-4000-8000-000000002602",
            text: WAKE_ASSISTANT_TEXT,
          }),
        );
        yield* harness.offerAndWait(
          makeResultFrame({
            uuid: "00000000-0000-4000-8000-000000002603",
            result: WAKE_RESULT_TEXT,
          }),
        );
        yield* harness.awaitContinuation(1);
        yield* Queue.shutdown(harness.sdkMessages);
        assert.isTrue(yield* harness.hasPendingBackgroundWork);

        // A resume fallback keeps the thread row and gives it a fresh native session.
        const replacement = yield* harness.runtime.ensureThread({
          threadId: harness.threadId,
          modelSelection: CLAUDE_TEST_MODEL_SELECTION,
          runtimePolicy: CLAUDE_TEST_RUNTIME_POLICY,
        });
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: { ...replacement, id: harness.providerThread.id },
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-claude-abandoned-session-b"),
            text: "Background task completed.",
            attachments: [],
          }),
        );
        assert.isFalse(
          yield* harness.hasPendingBackgroundWork,
          "the dead session's undrainable output still reads as background work",
        );
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    { holds: "a background shell" },
    { holds: "a scheduled wakeup" },
    { holds: "a turn Claude started by itself" },
  ] as const)(
    "resumes an idle process on a newer installed Claude build, unless it holds $holds",
    ({ holds }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-claude-build-" });
        const binaryPath = path.join(home, "claude");
        const install = Effect.fnUntraced(function* (contents: string) {
          // A rename, as the native installer and a managed launcher replace themselves.
          const staged = path.join(home, ".claude-staged");
          yield* fileSystem.writeFileString(staged, `#!/bin/sh\n# ${contents}\n`);
          yield* fileSystem.chmod(staged, 0o755);
          yield* fileSystem.rename(staged, binaryPath);
        });
        const managedDirectory = path.join(home, ".local", "share", "claude-managed");
        yield* fileSystem.makeDirectory(managedDirectory, { recursive: true });
        yield* fileSystem.writeFileString(path.join(home, ".claude-managed"), "");
        const publish = (version: string) =>
          fileSystem.writeFileString(
            path.join(managedDirectory, "published.json"),
            JSON.stringify({ build: { published: version } }),
          );
        yield* install("first");
        yield* publish("2.1.322");

        yield* Effect.gen(function* () {
          const harness = yield* makeWakeHarnessWithOptions({
            freshQueueOnReopen: true,
            close: (queue) => Queue.shutdown(queue),
            settings: { ...DEFAULT_CLAUDE_SETTINGS, binaryPath },
          });
          let ordinal = 0;
          let modelSelection: ModelSelection = CLAUDE_TEST_MODEL_SELECTION;
          const runTurn = Effect.fnUntraced(function* (
            frames: ReadonlyArray<SDKMessage> = [],
            reportsVersion?: string,
            beforeInit: Effect.Effect<void, PlatformError.PlatformError> = Effect.void,
          ) {
            ordinal += 1;
            yield* harness.runtime.startTurn(
              makeClaudeTestTurnInput({
                threadId: harness.threadId,
                providerThread: harness.providerThread,
                now: yield* DateTime.now,
                attemptId: RunAttemptId.make(`build-refresh-${ordinal}`),
                text: `Request ${ordinal}`,
                attachments: [],
                providerTurnOrdinal: ordinal,
                modelSelection,
              }),
            );
            yield* beforeInit;
            if (reportsVersion !== undefined) {
              yield* harness.offerAndWait(
                claudeSdkFrame({
                  type: "system",
                  subtype: "init",
                  uuid: `00000000-0000-4000-8000-00000000b0${String(ordinal).padStart(2, "0")}`,
                  session_id: WAKE_NATIVE_SESSION,
                  claude_code_version: reportsVersion,
                }),
              );
            }
            for (const frame of frames) yield* harness.offerAndWait(frame);
            yield* harness.offerAndWait(turnOneResult);
            yield* Queue.take(harness.terminalReceipts);
          });

          yield* runTurn([], "2.1.322");
          const cacheRequest = (
            uuid: string,
            usage: { readonly written: number; readonly read: number },
          ) =>
            claudeSdkFrame({
              type: "stream_event",
              event: {
                type: "message_start",
                message: {
                  id: `msg_build_refresh_${uuid}`,
                  usage: {
                    input_tokens: 3,
                    cache_creation_input_tokens: usage.written,
                    cache_read_input_tokens: usage.read,
                    output_tokens: 1,
                    cache_creation: {
                      ephemeral_1h_input_tokens: 0,
                      ephemeral_5m_input_tokens: usage.written,
                    },
                  },
                },
              },
              parent_tool_use_id: null,
              session_id: WAKE_NATIVE_SESSION,
              uuid,
            });
          // A read of a cache this process never wrote, such as one from before a server restart,
          // keeps it warm for at least five minutes; one four minutes later keeps it five more.
          yield* runTurn([
            cacheRequest("00000000-0000-4000-8000-00000000b0f0", { written: 0, read: 10 }),
          ]);
          yield* TestClock.adjust("4 minutes");
          yield* runTurn([
            cacheRequest("00000000-0000-4000-8000-00000000b0f1", { written: 0, read: 10 }),
          ]);
          yield* TestClock.adjust("2 minutes");
          assert.equal(harness.processQueues.length, 1);
          assert.isFalse(yield* harness.runtime.holdsIdleRelease!);
          // A compaction a minute before the cache lapses, as idle compaction runs, reads the
          // cached prefix and keeps it warm, though its request streams no message_start.
          yield* TestClock.adjust("2 minutes");
          yield* runTurn([
            claudeSdkFrame({
              type: "system",
              subtype: "compact_boundary",
              compact_metadata: { trigger: "manual", pre_tokens: 1500, post_tokens: 400 },
              uuid: "00000000-0000-4000-8000-00000000b0f2",
              session_id: WAKE_NATIVE_SESSION,
            }),
          ]);
          yield* TestClock.adjust("2 minutes");

          yield* install("second");
          // The build is part of the cached prefix: a new one waits for that cache to lapse,
          // unless the turn changes model, whose own cache is cold anyway.
          yield* runTurn();
          assert.equal(harness.processQueues.length, 1);
          // An idle release would relaunch on the new build just the same.
          assert.isTrue(yield* harness.runtime.holdsIdleRelease!);
          modelSelection = { ...CLAUDE_TEST_MODEL_SELECTION, model: "claude-opus-4-6" };
          // An update landing after the spawn, before its first `init`, is still newer. A
          // compaction with no cache seen for its model, as after a restart, keeps it warm too.
          yield* runTurn(
            [
              claudeSdkFrame({
                type: "system",
                subtype: "compact_boundary",
                compact_metadata: { trigger: "manual", pre_tokens: 1500, post_tokens: 400 },
                uuid: "00000000-0000-4000-8000-00000000b0f3",
                session_id: WAKE_NATIVE_SESSION,
              }),
            ],
            "2.1.322",
            install("second-b"),
          );
          assert.equal(harness.processQueues.length, 2);
          assert.equal(harness.getOpenedOptions()?.resume, WAKE_NATIVE_SESSION);
          // Back on the first model, whose cache is still warm, the outdated build waits again.
          modelSelection = CLAUDE_TEST_MODEL_SELECTION;
          yield* runTurn([], "2.1.322");
          assert.equal(harness.processQueues.length, 2);
          yield* TestClock.adjust("3 minutes");
          // The other model's compaction guessed its cache five minutes from then.
          assert.isTrue(yield* harness.runtime.holdsIdleRelease!);
          yield* TestClock.adjust("2 minutes");
          assert.isFalse(yield* harness.runtime.holdsIdleRelease!);
          yield* runTurn([], "2.1.322");
          assert.equal(harness.processQueues.length, 3);

          // The relaunch fell back to the old build; retrying it every turn would never end.
          yield* publish("2.1.323");
          yield* runTurn([], "2.1.322");
          assert.equal(harness.processQueues.length, 4);
          yield* runTurn();
          assert.equal(harness.processQueues.length, 4);

          if (holds === "a background shell") {
            yield* runTurn([wakeTaskStarted]);
          } else if (holds === "a scheduled wakeup") {
            yield* runTurn(
              scheduleWakeupFrames({
                toolUseId: "toolu_build_refresh_wakeup",
                uuids: [
                  "00000000-0000-4000-8000-00000000b101",
                  "00000000-0000-4000-8000-00000000b102",
                ],
                toolInput: { delaySeconds: 60, prompt: "say WOKE", reason: "wake", noop: false },
                scheduledFor: DateTime.toEpochMillis(yield* DateTime.now) + 60_000,
              }),
            );
          } else {
            yield* harness.offerAndWait(wakeTurnInit);
            yield* harness.offerAndWait(wakeAssistant);
          }
          yield* publish("2.1.324");
          yield* install("third");
          yield* runTurn();
          assert.equal(harness.processQueues.length, 4);
          assert.isTrue(yield* harness.hasPendingBackgroundWork);

          // Once the held work ends, the next turn moves to the newer build.
          if (holds === "a turn Claude started by itself") return;
          if (holds === "a background shell") {
            yield* harness.offerAndWait(
              claudeSdkFrame({
                type: "system",
                subtype: "background_tasks_changed",
                tasks: [],
                uuid: "00000000-0000-4000-8000-00000000b103",
                session_id: WAKE_NATIVE_SESSION,
              }),
            );
          } else {
            yield* runTurn(
              scheduleWakeupFrames({
                toolUseId: "toolu_build_refresh_wakeup_stop",
                uuids: [
                  "00000000-0000-4000-8000-00000000b104",
                  "00000000-0000-4000-8000-00000000b105",
                ],
                toolInput: { stop: true },
                scheduledFor: 0,
              }),
            );
            assert.equal(harness.processQueues.length, 4);
          }
          assert.isFalse(yield* harness.hasPendingBackgroundWork);
          yield* runTurn();
          assert.equal(harness.processQueues.length, 5);
        }).pipe(Effect.provideService(HostProcess.HomeDirectory, home));
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("opens each Windows Claude process on the claude.exe that wins PATH at the time", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-claude-path-winner-" });
      const npmBuild = path.join(root, "npm", "claude.exe");
      const nativeBuild = path.join(root, "native", "claude.exe");
      for (const build of [npmBuild, nativeBuild]) {
        yield* fileSystem.makeDirectory(path.dirname(build), { recursive: true });
        yield* fileSystem.writeFileString(build, "");
      }
      let pathWinner = npmBuild;

      yield* Effect.gen(function* () {
        const harness = yield* makeWakeHarnessWithOptions({
          freshQueueOnReopen: true,
          close: (queue) => Queue.shutdown(queue),
          settings: { ...DEFAULT_CLAUDE_SETTINGS, binaryPath: "claude" },
        });
        const runTurn = Effect.fnUntraced(function* (ordinal: number) {
          yield* harness.runtime.startTurn(
            makeClaudeTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now: yield* DateTime.now,
              attemptId: RunAttemptId.make(`path-winner-${ordinal}`),
              text: `Request ${ordinal}`,
              attachments: [],
              providerTurnOrdinal: ordinal,
            }),
          );
          if (ordinal === 1) {
            yield* harness.offerAndWait(
              claudeSdkFrame({
                type: "system",
                subtype: "init",
                uuid: "00000000-0000-4000-8000-00000000b201",
                session_id: WAKE_NATIVE_SESSION,
                claude_code_version: "2.1.322",
              }),
            );
          }
          yield* harness.offerAndWait(turnOneResult);
          yield* Queue.take(harness.terminalReceipts);
        });

        yield* runTurn(1);
        // A native installer puts its claude.exe on PATH ahead of npm's.
        pathWinner = nativeBuild;
        yield* runTurn(2);
        assert.equal(harness.processQueues.length, 2);
        assert.equal(harness.getOpenedOptions()?.pathToClaudeCodeExecutable, nativeBuild);
      }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(SpawnExecutableResolution, () => pathWinner),
        Effect.provideService(HostProcess.HomeDirectory, root),
      );
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    {
      case: "an Edit",
      toolName: "Edit",
      toolInput: {
        file_path: "/workspace/src/math.ts",
        old_string: "  return a - b;",
        new_string: "  return a + b;",
      },
      toolUseResult: {
        filePath: "/workspace/src/math.ts",
        oldString: "  return a - b;",
        newString: "  return a + b;",
        originalFile: "export function add(a: number, b: number) {\n  return a - b;\n}\n",
        structuredPatch: [
          {
            oldStart: 1,
            oldLines: 3,
            newStart: 1,
            newLines: 3,
            lines: [
              " export function add(a: number, b: number) {",
              "-  return a - b;",
              "+  return a + b;",
              " }",
            ],
          },
        ],
        userModified: false,
        replaceAll: false,
      },
      diffStr:
        "--- /workspace/src/math.ts\n+++ /workspace/src/math.ts\n@@ -1,3 +1,3 @@\n export function add(a: number, b: number) {\n-  return a - b;\n+  return a + b;\n }\n",
    },
    {
      case: "a Write that creates a file",
      toolName: "Write",
      toolInput: { file_path: "/workspace/notes.md", content: "# Notes\n\nShip it.\n" },
      toolUseResult: {
        type: "create",
        filePath: "/workspace/notes.md",
        content: "# Notes\n\nShip it.\n",
        structuredPatch: [],
        originalFile: null,
        userModified: false,
      },
      diffStr:
        "diff --git a//workspace/notes.md b//workspace/notes.md\nnew file mode 100644\n--- /dev/null\n+++ /workspace/notes.md\n@@ -0,0 +1,3 @@\n+# Notes\n+\n+Ship it.\n",
    },
    {
      case: "a Write to a filename containing a tab",
      toolName: "Write",
      toolInput: { file_path: "/w/name\tpart.txt", content: "hello\n" },
      toolUseResult: {
        type: "create",
        filePath: "/w/name\tpart.txt",
        content: "hello\n",
        structuredPatch: [],
        originalFile: null,
        userModified: false,
      },
      diffStr:
        'diff --git "a//w/name\\tpart.txt" "b//w/name\\tpart.txt"\nnew file mode 100644\n--- /dev/null\n+++ "/w/name\\tpart.txt"\n@@ -0,0 +1,1 @@\n+hello\n',
    },
    {
      case: "a Write that creates an empty file",
      toolName: "Write",
      toolInput: { file_path: "/workspace/.keep", content: "" },
      toolUseResult: {
        type: "create",
        filePath: "/workspace/.keep",
        content: "",
        structuredPatch: [],
        originalFile: null,
        userModified: false,
      },
      diffStr: undefined,
    },
  ])("stores the diff panel patch for $case", (testCase) =>
    Effect.gen(function* () {
      const harness = yield* makeWakeHarness;
      const toolUseId = `toolu_01${testCase.toolName}Patch`;

      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make(`attempt-claude-${testCase.toolName}-patch`),
          text: "Change it.",
          attachments: [],
        }),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        claudeSdkFrame({
          type: "assistant",
          message: {
            model: "claude-sonnet-4-6",
            id: `msg_${testCase.toolName}_patch`,
            type: "message",
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: toolUseId,
                name: testCase.toolName,
                input: testCase.toolInput,
              },
            ],
          },
          parent_tool_use_id: null,
          uuid: "00000000-0000-4000-8000-000000000793",
          session_id: WAKE_NATIVE_SESSION,
        }),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        claudeSdkFrame({
          type: "user",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: toolUseId,
                content: `The file ${testCase.toolInput.file_path} has been updated successfully.`,
              },
            ],
          },
          parent_tool_use_id: null,
          uuid: "00000000-0000-4000-8000-000000000794",
          session_id: WAKE_NATIVE_SESSION,
          tool_use_result: testCase.toolUseResult,
        }),
      );
      yield* Queue.offer(
        harness.sdkMessages,
        makeResultFrame({ uuid: "00000000-0000-4000-8000-000000000795", result: "Done." }),
      );
      yield* harness.awaitTerminal(1);

      const fileChange = harness.events.findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === toolUseId,
      );
      assert.deepEqual(
        fileChange?.type === "turn_item.updated" && fileChange.turnItem.type === "file_change"
          ? { diffStr: fileChange.turnItem.diffStr }
          : undefined,
        { diffStr: testCase.diffStr },
      );
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect.each([
    {
      name: "terminal_reason image_error",
      frame: makeResultFrame({
        uuid: "00000000-0000-4000-8000-000000000791",
        result: "API Error: 400 Could not process image",
        terminalReason: "image_error",
        isError: true,
        apiErrorStatus: 400,
      }),
    },
    {
      name: "api_error 400 corrupted image text",
      frame: makeResultFrame({
        uuid: "00000000-0000-4000-8000-000000000792",
        result:
          'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Could not process image"}}',
        terminalReason: "api_error",
        isError: true,
        apiErrorStatus: 400,
      }),
    },
  ] as const)(
    "marks the Claude session broken and rejects resume after corrupted media ($name)",
    ({ frame }) =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        const now = yield* DateTime.now;
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-corrupted-media"),
            text: "Inspect this image.",
            attachments: [],
          }),
        );
        yield* Queue.offer(harness.sdkMessages, frame);
        yield* harness.awaitTerminal(1);
        const [terminal] = harness.terminalEvents();
        assert.equal(terminal?.status, "failed");
        if (terminal?.status !== "failed") return;
        assert.equal(terminal.threadDisposition, "broken");
        assert.equal(terminal.failure.code, "image_error");
        assert.equal(terminal.failure.retryable, true);
        const lastThreadUpdate = harness.events
          .filter(
            (
              event,
            ): event is Extract<
              ProviderAdapter.ProviderAdapterEvent,
              { type: "provider_thread.updated" }
            > => event.type === "provider_thread.updated",
          )
          .at(-1);
        assert.equal(lastThreadUpdate?.providerThread.status, "error");
        const resumeExit = yield* harness.runtime
          .resumeThread({ providerThread: lastThreadUpdate!.providerThread })
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(resumeExit));
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect(
    "classifies terminal_reason five_hour_line_reached as usage_limit and preserves resetAt",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeWakeHarness;
        const now = yield* DateTime.now;
        const resetsAt = 1_797_050_000;
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now,
            attemptId: RunAttemptId.make("attempt-claude-five-hour-line"),
            text: "Keep working.",
            attachments: [],
          }),
        );
        yield* Queue.offer(
          harness.sdkMessages,
          claudeSdkFrame({
            type: "rate_limit_event",
            rate_limit_info: { status: "allowed_warning", rateLimitType: "five_hour", resetsAt },
            uuid: "00000000-0000-4000-8000-000000000795",
            session_id: WAKE_NATIVE_SESSION,
          }),
        );
        yield* Queue.offer(
          harness.sdkMessages,
          makeResultFrame({
            uuid: "00000000-0000-4000-8000-000000000796",
            result: "",
            terminalReason: "five_hour_line_reached",
          }),
        );
        yield* harness.awaitTerminal(1);
        const [terminal] = harness.terminalEvents();
        assert.equal(terminal?.status, "failed");
        if (terminal?.status !== "failed") return;
        assert.equal(terminal.failure.class, "usage_limit");
        assert.equal(terminal.failure.resetAt, "2026-12-12T04:33:20.000Z");
        assert.equal(
          terminal.failure.message,
          "Claude stopped: the 5-hour usage limit was reached.",
        );
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  // regression: #17531 a follow-up sent while the failed mod turn's process closes gets a new process

  const makeSubagentTaskStartedFrame = (input: {
    readonly taskId: string;
    readonly toolUseId: string;
    readonly uuid: string;
  }) =>
    claudeSdkFrame({
      type: "system",
      subtype: "task_started",
      task_id: input.taskId,
      tool_use_id: input.toolUseId,
      description: "Audit recent commits",
      subagent_type: "general-purpose",
      is_backgrounded: true,
      task_type: "local_agent",
      prompt: "Audit the last five commits.",
      uuid: input.uuid,
      session_id: WAKE_NATIVE_SESSION,
    });
  const makeSubagentNotificationFrame = (input: {
    readonly taskId: string;
    readonly toolUseId: string;
    readonly summary: string;
    readonly uuid: string;
  }) =>
    claudeSdkFrame({
      type: "system",
      subtype: "task_notification",
      task_id: input.taskId,
      tool_use_id: input.toolUseId,
      status: "completed",
      output_file: `/tmp/${input.taskId}.output`,
      summary: input.summary,
      uuid: input.uuid,
      session_id: WAKE_NATIVE_SESSION,
    });

  // regression: #28331 Stop must clear a subagent whose process is gone

  // regression: #28331 a process that exits late ends only the subagents it ran

  it.effect(
    "preserves a completed background Agent notification summary matching its title while suppressing stopped placeholders",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          // Case 1: completed background Agent whose report matches its short description ("pong") during an active turn.
          const activeHarness = yield* makeWakeHarness;
          yield* activeHarness.runtime.startTurn(
            makeClaudeTestTurnInput({
              threadId: activeHarness.threadId,
              providerThread: activeHarness.providerThread,
              now: yield* DateTime.now,
              attemptId: RunAttemptId.make("attempt-claude-bg-agent-same-title-active"),
              text: "Launch a ping agent.",
              attachments: [],
            }),
          );
          yield* activeHarness.offerAndWait(
            claudeSdkFrame({
              type: "assistant",
              uuid: "00000000-0000-4000-8000-0000000009e1",
              session_id: WAKE_NATIVE_SESSION,
              parent_tool_use_id: null,
              message: {
                id: "bg-agent-launch-active",
                type: "message",
                role: "assistant",
                model: "claude-sonnet-4-6",
                content: [
                  {
                    type: "tool_use",
                    id: "toolu-bg-pong-1",
                    name: "Agent",
                    input: {
                      description: "pong",
                      prompt: "Reply with pong.",
                      run_in_background: true,
                    },
                  },
                ],
              },
            }),
          );
          yield* activeHarness.offerAndWait(
            claudeSdkFrame({
              ...makeSubagentTaskStartedFrame({
                taskId: "agent-bg-pong-1",
                toolUseId: "toolu-bg-pong-1",
                uuid: "00000000-0000-4000-8000-0000000009e2",
              }),
              description: "pong",
              is_backgrounded: true,
            }),
          );
          yield* activeHarness.offerAndWait(
            claudeSdkFrame({
              ...makeSubagentNotificationFrame({
                taskId: "agent-bg-pong-1",
                toolUseId: "toolu-bg-pong-1",
                summary: "pong",
                uuid: "00000000-0000-4000-8000-0000000009e3",
              }),
              status: "completed",
            }),
          );
          const activeSubagents = () =>
            activeHarness.events.flatMap((event) =>
              event.type === "subagent.updated" ? [event.subagent] : [],
            );
          yield* activeHarness.until(() => activeSubagents().at(-1)?.status === "completed");
          assert.equal(activeSubagents().at(-1)?.result, "pong");

          // Case 2: stopped background Agent whose notification merely echoes its title suppresses the placeholder.
          const stoppedHarness = yield* makeWakeHarness;
          yield* stoppedHarness.runtime.startTurn(
            makeClaudeTestTurnInput({
              threadId: stoppedHarness.threadId,
              providerThread: stoppedHarness.providerThread,
              now: yield* DateTime.now,
              attemptId: RunAttemptId.make("attempt-claude-bg-agent-same-title-stopped"),
              text: "Launch and stop a ping agent.",
              attachments: [],
            }),
          );
          yield* stoppedHarness.offerAndWait(
            claudeSdkFrame({
              ...makeSubagentTaskStartedFrame({
                taskId: "agent-bg-pong-2",
                toolUseId: "toolu-bg-pong-2",
                uuid: "00000000-0000-4000-8000-0000000009e4",
              }),
              description: "pong",
              is_backgrounded: true,
            }),
          );
          yield* stoppedHarness.offerAndWait(
            claudeSdkFrame({
              ...makeSubagentNotificationFrame({
                taskId: "agent-bg-pong-2",
                toolUseId: "toolu-bg-pong-2",
                summary: "pong",
                uuid: "00000000-0000-4000-8000-0000000009e5",
              }),
              status: "stopped",
            }),
          );
          const stoppedSubagents = () =>
            stoppedHarness.events.flatMap((event) =>
              event.type === "subagent.updated" ? [event.subagent] : [],
            );
          yield* stoppedHarness.until(() => stoppedSubagents().at(-1)?.status === "cancelled");
          assert.isNull(stoppedSubagents().at(-1)?.result);

          // Case 3: completed post-settle background Agent notification preserves summary === title too.
          const postSettleHarness = yield* makeWakeHarness;
          yield* postSettleHarness.runtime.startTurn(
            makeClaudeTestTurnInput({
              threadId: postSettleHarness.threadId,
              providerThread: postSettleHarness.providerThread,
              now: yield* DateTime.now,
              attemptId: RunAttemptId.make("attempt-claude-bg-agent-same-title-idle"),
              text: "Launch a background ping agent.",
              attachments: [],
            }),
          );
          yield* postSettleHarness.offerAndWait(
            claudeSdkFrame({
              ...makeSubagentTaskStartedFrame({
                taskId: "agent-bg-pong-3",
                toolUseId: "toolu-bg-pong-3",
                uuid: "00000000-0000-4000-8000-0000000009e6",
              }),
              description: "pong",
              is_backgrounded: true,
            }),
          );
          yield* postSettleHarness.offerAndWait(
            makeResultFrame({
              uuid: "00000000-0000-4000-8000-0000000009e7",
              result: "Launched.",
            }),
          );
          yield* postSettleHarness.awaitTerminal(1);
          yield* postSettleHarness.offerAndWait(
            claudeSdkFrame({
              ...makeSubagentNotificationFrame({
                taskId: "agent-bg-pong-3",
                toolUseId: "toolu-bg-pong-3",
                summary: "pong",
                uuid: "00000000-0000-4000-8000-0000000009e8",
              }),
              status: "completed",
            }),
          );
          const idleSubagents = () =>
            postSettleHarness.events.flatMap((event) =>
              event.type === "subagent.updated" ? [event.subagent] : [],
            );
          yield* postSettleHarness.until(() => idleSubagents().at(-1)?.status === "completed");
          assert.equal(idleSubagents().at(-1)?.result, "pong");
        }).pipe(Effect.provide(layerAdapterTest)),
      ),
  );

  // regression: #20413 an unreadable append file must not tear down the running process

  // regression: #26082 a killed Claude process names its signal on the failed turn

  const WORKFLOW_TASK_ID = "task-workflow-run";
  const WORKFLOW_TOOL_USE_ID = "toolu-workflow-run";
  const makeWorkflowHarnessWithOptions = (
    options?: Parameters<typeof makeWakeHarnessWithOptions>[0],
  ) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const configDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-claude-wf-" });
      const transcriptDir = NodePath.join(configDir, "projects", "workflow");
      yield* fileSystem.makeDirectory(transcriptDir, { recursive: true });
      yield* fileSystem.writeFileString(
        NodePath.join(transcriptDir, "agent-a1.jsonl"),
        `{"type":"assistant","effort":"xhigh","uuid":"wf-line-1-${options?.nativeSessionId ?? "default"}","message":{"role":"assistant","stop_reason":"end_turn","id":"msg_a1","usage":{"speed":"standard"},"content":[{"type":"text","text":"A1 from the transcript"}]}}\n`,
      );
      const harness = yield* makeWakeHarnessWithOptions({
        ...options,
        environment: { ...options?.environment, CLAUDE_CONFIG_DIR: configDir },
      });
      return { ...harness, transcriptDir };
    });
  const makeWorkflowHarness = makeWorkflowHarnessWithOptions();

  const workflowToolUse = claudeSdkFrame({
    type: "assistant",
    message: {
      model: "claude-sonnet-4-6",
      content: [
        {
          type: "tool_use",
          id: WORKFLOW_TOOL_USE_ID,
          name: "Workflow",
          input: { script: "alpha.js" },
        },
      ],
    },
    parent_tool_use_id: null,
    uuid: "00000000-0000-4000-8000-000000001001",
    session_id: WAKE_NATIVE_SESSION,
  });
  const workflowTaskStarted = claudeSdkFrame({
    type: "system",
    subtype: "task_started",
    task_id: WORKFLOW_TASK_ID,
    tool_use_id: WORKFLOW_TOOL_USE_ID,
    description: "Run the alpha workflow",
    task_type: "local_workflow",
    workflow_name: "probe-wf",
    uuid: "00000000-0000-4000-8000-000000001002",
    session_id: WAKE_NATIVE_SESSION,
  });
  const workflowLaunchAck = (transcriptDir: string) =>
    claudeSdkFrame({
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: WORKFLOW_TOOL_USE_ID,
            content: [{ type: "text", text: "Workflow launched." }],
          },
        ],
      },
      parent_tool_use_id: null,
      uuid: "00000000-0000-4000-8000-000000001003",
      session_id: WAKE_NATIVE_SESSION,
      tool_use_result: {
        taskType: "local_workflow",
        runId: "wf_probe",
        transcriptDir,
      },
    });
  const workflowSnapshot = (input: {
    readonly uuid: string;
    readonly state: "queued" | "start" | "done" | "error";
    readonly secondState?: "queued" | "start" | "done" | "error";
    readonly startedAt?: number;
    readonly lastProgressAt?: number;
    readonly durationMs?: number;
    readonly label?: string;
    readonly prompt?: string;
    readonly model?: string;
    readonly attempt?: number;
    readonly omitResult?: boolean;
  }) =>
    claudeSdkFrame({
      type: "system",
      subtype: "task_progress",
      task_id: WORKFLOW_TASK_ID,
      tool_use_id: WORKFLOW_TOOL_USE_ID,
      description: "Alpha: alpha:one",
      workflow_progress: [
        { type: "workflow_phase", index: 1, title: "Alpha" },
        {
          type: "workflow_agent",
          index: 1,
          label: input.label ?? "alpha:one",
          agentId: "a1",
          state: input.state,
          phaseIndex: 1,
          phaseTitle: "Alpha",
          model: input.model ?? "claude-opus-5[1m]",
          promptPreview: input.prompt ?? "Reply with exactly: A1",
          // Claude reports a scheduled member as `start` and only sets startedAt once it runs.
          ...(input.startedAt === undefined && input.state !== "start"
            ? {}
            : { startedAt: input.startedAt ?? 0 }),
          ...(input.lastProgressAt === undefined ? {} : { lastProgressAt: input.lastProgressAt }),
          ...(input.durationMs === undefined ? {} : { durationMs: input.durationMs }),
          ...(input.attempt === undefined ? {} : { attempt: input.attempt }),
          ...(input.state === "done" && input.omitResult !== true
            ? { resultPreview: "A1 excerpt" }
            : {}),
        },
        {
          type: "workflow_agent",
          index: 2,
          label: "alpha:two",
          agentId: "a2",
          state: input.secondState ?? input.state,
          phaseIndex: 1,
          phaseTitle: "Alpha",
          promptPreview: "Reply with exactly: A2",
          ...((input.secondState ?? input.state) === "start" ? { startedAt: 0 } : {}),
          ...(input.state === "done" ? { resultPreview: "A2 excerpt" } : {}),
        },
      ],
      uuid: input.uuid,
      session_id: WAKE_NATIVE_SESSION,
    });
  const workflowMemberEvents = (
    events: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
    index: number,
  ) =>
    events.filter(
      (
        event,
      ): event is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "subagent.updated" }> =>
        event.type === "subagent.updated" &&
        event.subagent.nativeTaskRef?.nativeId?.endsWith(`:agent:${index}`) === true,
    );
  const threadMessages = (
    events: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
    threadId: ThreadId | null | undefined,
  ) =>
    events.filter(
      (
        event,
      ): event is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "message.updated" }> =>
        event.type === "message.updated" && event.message.threadId === threadId,
    );

  const launchWorkflow = Effect.fnUntraced(function* (input: {
    readonly harness: Effect.Success<typeof makeWorkflowHarness>;
    readonly snapshotUuid: string;
    readonly state?: "queued" | "start";
  }) {
    yield* input.harness.offerAndWait(workflowToolUse);
    yield* input.harness.offerAndWait(workflowTaskStarted);
    yield* input.harness.offerAndWait(workflowLaunchAck(input.harness.transcriptDir));
    yield* input.harness.offerAndWait(
      workflowSnapshot({ uuid: input.snapshotUuid, state: input.state ?? "start" }),
    );
    yield* input.harness.until(() => workflowMemberEvents(input.harness.events, 2).length === 1);
  });

  it.effect("reads workflow member transcripts under a config dir relative to the turn's cwd", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-claude-wf-cwd-" });
      const transcriptDir = NodePath.join(cwd, "config", "projects", "workflow");
      yield* fileSystem.makeDirectory(transcriptDir, { recursive: true });
      yield* fileSystem.writeFileString(
        NodePath.join(transcriptDir, "agent-a1.jsonl"),
        `{"type":"assistant","uuid":"wf-line-relative","message":{"role":"assistant","stop_reason":"end_turn","id":"msg_a1","content":[{"type":"text","text":"A1 from the transcript"}]}}\n`,
      );
      // The session opens in another directory than the turn's.
      const harness = yield* makeWakeHarnessWithOptions({
        environment: { CLAUDE_CONFIG_DIR: "config" },
      });
      yield* harness.runtime.startTurn(
        makeClaudeTestTurnInput({
          threadId: harness.threadId,
          providerThread: harness.providerThread,
          now: yield* DateTime.now,
          attemptId: RunAttemptId.make("attempt-claude-workflow-relative-config"),
          text: "Run the alpha workflow in the background.",
          attachments: [],
          runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
            ...CLAUDE_TEST_RUNTIME_POLICY,
            cwd,
          }),
        }),
      );
      yield* harness.offerAndWait(workflowToolUse);
      yield* harness.offerAndWait(workflowTaskStarted);
      yield* harness.offerAndWait(workflowLaunchAck(transcriptDir));
      yield* harness.offerAndWait(
        workflowSnapshot({ uuid: "00000000-0000-4000-8000-00000000105a", state: "start" }),
      );
      yield* harness.offerAndWait(
        makeResultFrame({ uuid: "00000000-0000-4000-8000-00000000105b", result: "Launched." }),
      );
      yield* Queue.take(harness.terminalReceipts);
      const member = workflowMemberEvents(harness.events, 1).at(-1)?.subagent;
      assert.deepEqual(
        threadMessages(harness.events, member?.childThreadId).map((event) => event.message.text),
        ["Reply with exactly: A1", "A1 from the transcript"],
      );
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  const transcriptLine = (entry: Record<string, unknown>) =>
    `${JSON.stringify({ isSidechain: true, agentId: "a1", timestamp: "2026-10-17T05:08:07.524Z", ...entry })}\n`;
  const memberAssistantLine = (
    uuid: string,
    messageId: string,
    content: unknown,
    stopReason?: "tool_use" | "end_turn",
  ) =>
    transcriptLine({
      type: "assistant",
      uuid,
      message: {
        model: "claude-opus-5-5",
        id: messageId,
        type: "message",
        role: "assistant",
        content,
        ...(stopReason === undefined ? {} : { stop_reason: stopReason }),
      },
    });
  const memberToolResultLine = (uuid: string, toolUseId: string, output: string) =>
    transcriptLine({
      type: "user",
      uuid,
      message: {
        role: "user",
        content: [{ tool_use_id: toolUseId, type: "tool_result", content: output }],
      },
    });
  const memberThreadItems = (
    events: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
    threadId: ThreadId | null | undefined,
  ) =>
    events.flatMap((event) =>
      event.type === "turn_item.updated" && event.turnItem.threadId === threadId
        ? [event.turnItem]
        : [],
    );
  const latestMemberThreadItems = (
    events: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
    threadId: ThreadId | null | undefined,
  ) =>
    [
      ...new Map(memberThreadItems(events, threadId).map((item) => [item.id, item])).values(),
    ].toSorted((left, right) => left.ordinal - right.ordinal);

  it.effect(
    "projects failed, stopped, and detached run_code calls from a subagent transcript without a live envelope",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeWorkflowHarness;
        const transcriptPath = NodePath.join(harness.transcriptDir, "agent-a1.jsonl");
        const transcript = [
          transcriptLine({
            type: "user",
            uuid: "line-rc-prompt",
            message: { role: "user", content: "Run code checks." },
          }),
          memberAssistantLine("line-rc-calls", "msg_a1_rc", [
            {
              type: "tool_use",
              id: "toolu_sub_rc_failed",
              name: ClaudeCodeMode.CLAUDE_RUN_CODE_TOOL,
              input: { code: "throw new Error('boom');" },
            },
            {
              type: "tool_use",
              id: "toolu_sub_rc_stopped",
              name: ClaudeCodeMode.CLAUDE_RUN_CODE_TOOL,
              input: { code: "await new Promise(() => {});" },
            },
            {
              type: "tool_use",
              id: "toolu_sub_rc_detached",
              name: ClaudeCodeMode.CLAUDE_RUN_CODE_TOOL,
              input: { code: "await oni.issues.list({});" },
            },
            {
              type: "tool_use",
              id: "toolu_sub_rc_ok",
              name: ClaudeCodeMode.CLAUDE_RUN_CODE_TOOL,
              input: { code: "return 1;" },
            },
          ]),
          memberToolResultLine(
            "line-rc-failed",
            "toolu_sub_rc_failed",
            "[exit 1 · 0.20 s · exec-sub-1]\nError: boom",
          ),
          memberToolResultLine(
            "line-rc-stopped",
            "toolu_sub_rc_stopped",
            "[stopped · 0.10 s · exec-sub-2]\nOniError unavailable (stopped): Stopped.",
          ),
          memberToolResultLine(
            "line-rc-detached",
            "toolu_sub_rc_detached",
            "[running · exec-sub-3 · detached]\nThe script runs on in the background.",
          ),
          memberToolResultLine("line-rc-ok", "toolu_sub_rc_ok", "[ok · 0.05 s · exec-sub-4]\n1"),
        ].join("");
        NodeFS.writeFileSync(transcriptPath, transcript);
        yield* harness.runtime.startTurn(
          makeClaudeTestTurnInput({
            threadId: harness.threadId,
            providerThread: harness.providerThread,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-claude-subagent-run-code-status"),
            text: "Run the alpha workflow.",
            attachments: [],
          }),
        );
        yield* launchWorkflow({ harness, snapshotUuid: "00000000-0000-4000-8000-000000001369" });
        const threadId = workflowMemberEvents(harness.events, 1)[0]?.subagent.childThreadId;
        const statusByToolUseId = new Map(
          latestMemberThreadItems(harness.events, threadId).flatMap((item) =>
            item.type === "dynamic_tool" && typeof item.nativeItemRef?.nativeId === "string"
              ? [[item.nativeItemRef.nativeId, item.status] as const]
              : [],
          ),
        );
        assert.deepEqual(Object.fromEntries(statusByToolUseId), {
          toolu_sub_rc_failed: "failed",
          toolu_sub_rc_stopped: "interrupted",
          toolu_sub_rc_detached: "completed",
          toolu_sub_rc_ok: "completed",
        });
        yield* Queue.offer(
          harness.sdkMessages,
          makeResultFrame({ uuid: "00000000-0000-4000-8000-00000000136a", result: "Done." }),
        );
        yield* Queue.take(harness.terminalReceipts);
      }).pipe(Effect.provide(layerAdapterTest)),
  );

  describe("native goals", () => {
    const syntheticFrame = (uuid: string, text: string) =>
      claudeSdkFrame({
        type: "assistant",
        message: {
          model: "<synthetic>",
          id: uuid,
          type: "message",
          role: "assistant",
          content: [{ type: "text", text }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: {
            input_tokens: 0,
            output_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
        },
        parent_tool_use_id: null,
        uuid,
        session_id: WAKE_NATIVE_SESSION,
      });
    const goalStatuses = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>) =>
      events.flatMap((event) =>
        event.type === "provider_thread.updated" && event.providerThread.goal != null
          ? [event.providerThread.goal]
          : [],
      );

    it.effect(
      "ends a goal check without re-prompting while Onicode work will wake the thread",
      () =>
        Effect.gen(function* () {
          const harness = yield* makeWakeHarness;
          const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
          yield* mcpSessions.set({
            environmentId: EnvironmentId.make("environment-goal-wake"),
            threadId: harness.threadId,
            providerSessionId: "mcp-session-goal-wake",
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
            endpoint: "http://127.0.0.1:43123/mcp",
            authorizationHeader: "Bearer secret-claude-token",
            browserToolsAvailable: true,
            hasPendingWake: Effect.succeed(true),
          });
          const stop = Effect.suspend(() =>
            Effect.forEach(
              (harness.getOpenedOptions()?.hooks?.Stop ?? []).flatMap((matcher) => matcher.hooks),
              (hook) =>
                Effect.promise(() =>
                  hook(
                    {
                      hook_event_name: "Stop",
                      stop_hook_active: true,
                      session_id: WAKE_NATIVE_SESSION,
                      transcript_path: "/transcript.jsonl",
                      cwd: "/workspace",
                    },
                    undefined,
                    { signal: new AbortController().signal },
                  ),
                ),
              { concurrency: "unbounded" },
            ),
          );
          const condition = "the delegated review is addressed";
          yield* harness.runtime.startTurn(
            makeClaudeTestTurnInput({
              threadId: harness.threadId,
              providerThread: harness.providerThread,
              now: yield* DateTime.now,
              attemptId: RunAttemptId.make("goal-wake-attempt"),
              text: `/goal ${condition}`,
              attachments: [],
            }),
          );
          // Without a goal, Stop keeps Claude Code's own behavior.
          assert.deepEqual(yield* stop, [{}]);
          yield* harness.offerAndWait(syntheticFrame("goal-wake-set", `Goal set: ${condition}`));
          assert.deepEqual(yield* stop, [{ continue: false }]);
          // The turn ends without an error and the goal waits for the wake.
          yield* Queue.offer(
            harness.sdkMessages,
            makeResultFrame({
              uuid: "goal-wake-result",
              result: "Waiting for the review.",
              terminalReason: "stop_hook_prevented",
            }),
          );
          const terminal = yield* Queue.take(harness.terminalReceipts);
          assert.equal(terminal.status, "completed");
          assert.equal(goalStatuses(harness.events).at(-1)?.status, "active");
        }).pipe(Effect.scoped, Effect.provide(layerAdapterTest)),
    );
  });
});
