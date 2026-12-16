import * as FeatureMetrics from "../../observability/FeatureMetrics.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import {
  CLAUDE_CORRUPTED_MEDIA_CODE,
  isCorruptedMediaErrorText,
  isCorruptedMediaFailure,
} from "../../provider/corruptedMedia.ts";
import {
  compactDynamicToolOutput,
  mcpToolResultOutput,
  runCodeItemOutput,
  runCodeItemStatus,
  toolOutputImages,
} from "@onicode/shared/toolOutput";
import { makeProviderTextDeltaCoalescer } from "./ProviderTextDeltaCoalescer.ts";
import { repeatsAttachmentPrompt } from "@onicode/provider-core/server/promptSuggestion";
import { claudeTaskOutputRoot, tailClaudeTaskOutput } from "./ClaudeTaskOutputTail.ts";
import {
  dynamicToolTitle,
  formatReadToolLabel,
  formatSearchToolLabel,
} from "@onicode/shared/toolActivity";
import { field, text } from "../unknownField.ts";
import { shouldPrepareBackgroundCompaction } from "../BackgroundCompaction.ts";
import { mergeWorkflowAgentMetadata, type WorkflowAgentMetadata } from "../workflowAgentAnswers.ts";
import {
  initialWorkflowAgentTranscriptCursor,
  readWorkflowAgentTranscript,
  type WorkflowAgentTranscriptCursor,
} from "../workflowAgentTranscript.ts";
import {
  CLAUDE_WORKFLOW_TASK_TYPE,
  failedClaudeWorkflowAttempts,
  hasClaudeWorkflowSnapshot,
  mergeClaudeWorkflowProgress,
  parseClaudeWorkflowRunHandles,
} from "./claudeWorkflowProgress.ts";
import {
  createClaudeAutoMemoryRestoreCollector,
  isUnchangedSinceRemovedWrite,
} from "./claudeAutoMemoryRollback.ts";
import {
  CLAUDE_COMPACTION_TITLE,
  claudeCompactionCutPoint,
  claudeCopyOf,
  claudeCursorInTranscript,
  claudePreparedCompactionTail,
  detachClaudeCompactionTasks,
  isUnusedClaudeCompaction,
} from "./claudePreparedCompaction.ts";

import { formatCorruptedImageNote, validateImageBytes } from "@onicode/shared/imageValidation";
import { viewedImagePreviewPath } from "@onicode/shared/mediaPreview";
import { backgroundWorkTextPreview } from "@onicode/shared/orchestrationV2PendingBackgroundWork";
import { pastedUrl } from "@onicode/shared/oauthCallback";
import { graphemeFloor } from "@onicode/shared/String";
import { resolveOniMcpToolId } from "@onicode/shared/oniMcpToolPresentation";
import {
  addClaudeLedgerUsage,
  claudeLedgerDelta,
  claudeModelLedger,
  claudeReportedContextWindow,
  claudeReportedContextWindows,
  claudeTokenCount,
  claudeTokenSum,
  normalizeClaudeTurnTokenUsage,
  type ClaudeLedgerUsage,
  type ClaudeModelLedger,
} from "../../provider/ClaudeTurnTokenUsage.ts";
import { mcpElicitationConsent } from "../../provider/CodexMcpElicitation.ts";
import {
  type CanUseTool,
  type ElicitationRequest,
  type ElicitationResult,
  deleteSession as deleteClaudeSession,
  forkSession as forkClaudeSession,
  type EffortLevel,
  type ForkSessionOptions,
  type ForkSessionResult,
  getSessionMessages,
  getSubagentMessages,
  type GetSubagentMessagesOptions,
  type HookCallback,
  type HookCallbackMatcher,
  type HookInput,
  type HookEvent,
  type McpServerStatus as ClaudeMcpServerStatus,
  query,
  resolveSettings as resolveClaudeSettings,
  type Options as ClaudeQueryOptions,
  type PermissionMode,
  type PermissionResult,
  type PermissionUpdate,
  type Query as ClaudeQuery,
  type Settings as ClaudeSdkSettings,
  type SpawnOptions as ClaudeSpawnOptions,
  type SpawnedProcess as ClaudeSpawnedProcess,
  type SDKAssistantMessage,
  type SDKAPIRetryMessage,
  type SDKControlGetContextUsageResponse,
  type SDKControlInitializeResponse,
  type SDKMessage,
  type SDKRateLimitInfo,
  type SDKResultMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  AskUserQuestionInput,
  WebSearchOutput,
} from "@anthropic-ai/claude-agent-sdk/sdk-tools";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the SDK takes a Node ChildProcess for the CLI.
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";
import { parseCliArgs } from "@onicode/shared/cliArgs";
import { fromLenientJson } from "@onicode/shared/schemaJson";
import { MCP_APP_OUTPUT_KEY } from "@onicode/shared/mcpApp";
import { AgentScope } from "@onicode/shared/AgentScope";
import * as LaunchedChild from "../../process/launchedChild.ts";
import * as ProviderProcesses from "../../process/providerProcesses.ts";
import * as SpawnWorker from "../../process/SpawnWorker.ts";
import * as HostProcess from "@onicode/shared/HostProcess";
import { applyClaudePromptEffortPrefix, modelSelectionsEqual } from "@onicode/shared/model";
import { compareSemverVersions } from "@onicode/shared/semver";
import {
  CLAUDE_RESUME_COMPACTION_COMPACT_ANSWER,
  CLAUDE_RESUME_COMPACTION_NEVER_ANSWER,
  formatClaudeResumeCompactionQuestion,
} from "@onicode/shared/claudeCompaction";
import {
  type ChatAttachment,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  ClaudeSettings,
  TrimmedNonEmptyString,
  defaultInstanceIdForDriver,
  isCompactionCommandMessage,
  parseGoalCommand,
  type MessageId,
  type ModelSelection,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderGoal,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2PlanStep,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ProviderRetry,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2UserInputQuestion,
  type OrchestrationV2Subagent,
  type OrchestrationV2AppThread,
  type OrchestrationV2SubagentWorkflow,
  type OrchestrationV2WorkflowRunHandles,
  type OrchestrationV2TurnItem,
  type OrchestrationV2WebSearchResult,
  type ProviderApprovalDecision,
  type ProviderApprovalFullAccessOverride,
  ProviderMcpSignInError,
  type ProviderApprovalOption,
  type ProviderContextUsage,
  type ProviderApprovalPushHooks,
  type CodeModeCard,
  ProviderDriverKind,
  type ProviderMcpServer,
  type ProviderInstanceId,
  type ProviderRuntimeModeLimitReason,
  type ProviderRequestKind,
  type ProviderUserInputAnswers,
  type ProviderThreadId,
  RUN_CODE_TOOL_NAME,
  type RunId,
  type ThreadId,
  resolveIdleCompaction,
  isDelegatedAppThread,
  USER_INPUT_NONE_SELECTED_ANSWER,
} from "@onicode/contracts";

import { FILE_HEADERS_ONLY, formatPatch, structuredPatch } from "diff";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- A synchronous digest inside the pure note filter.
import * as NodeCrypto from "node:crypto";
import * as Cause from "effect/Cause";
import * as Predicate from "effect/Predicate";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import { directoryCandidateNames } from "@onicode/shared/directoryEntries";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import { resolveClaudeSdkExecutablePath } from "../../provider/Drivers/ClaudeExecutable.ts";
import {
  claudeOutdatedBuild,
  readClaudeInstalledBuild,
  type ClaudeInstalledBuild,
} from "../../provider/Drivers/ClaudeInstalledBuild.ts";
import * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";
import * as ClaudeSessionSettings from "./ClaudeSessionSettings.ts";
import {
  permissionModeForClaudeRuntimePolicy,
  sandboxPolicyKindForClaudeRuntimePolicy,
} from "./claudePermissionMode.ts";
import * as CodeModeDirs from "../../codeMode/CodeModeDirs.ts";
import * as SkillDelivery from "../../skills/SkillDelivery.ts";
import {
  claudeConfiguredListingFraction,
  claudeSkillListingFraction,
} from "../../skills/SkillDelivery.ts";
import * as HubExecControl from "../../codeMode/HubExecControl.ts";
import { scriptCardAnswered, scriptCardAsked } from "../../codeMode/scriptCardMetrics.ts";
import {
  CLAUDE_CODE_MODE_ALLOWED_TOOLS,
  CLAUDE_CODE_MODE_READ_ONLY_ALLOWED_TOOLS,
  CLAUDE_RUN_CODE_MIN_VERSION,
  CLAUDE_RUN_CODE_TOOL,
  type ClaudeCodeMode,
  claudeCliTooOld,
  claudeCodeModeCompactionHooks,
  claudeCodeModeDirectories,
  claudeCodeModeDirectoryRules,
  claudeEditDenyRules,
  claudeRunCodeVerdict,
} from "./ClaudeCodeMode.ts";
import { cachedSurfaceSignatures } from "../../codeMode/CodeModeDocs.ts";
import {
  hasClaudeInChromeExtension,
  readClaudeInChromeDefaultEnabled,
} from "../../provider/Drivers/ClaudeChrome.ts";
import {
  hasClaudeSkillMention,
  planClaudeSkillDispatch,
  type ClaudeSkillTarget,
} from "../../provider/Drivers/ClaudeSkillDispatch.ts";
import {
  claudeLaunchArgDirectories,
  claudeLaunchArgParseOptions,
  claudeLaunchArgPluginDirectories,
  customClaudeApiEndpointHost,
  deliveredSkillRoots,
  discoverClaudeSkillTargets,
  readClaudeSettingsEnv,
} from "../../provider/Drivers/ClaudeSkills.ts";
import {
  compileClaudeModelSelection,
  type CompiledClaudeModelSelection,
} from "../../claudeModelOptions.ts";
import * as ServerConfig from "../../config.ts";
import { NativeTelemetryClient } from "../../resourceTelemetry/NativeTelemetryClient.ts";
import * as PortScanner from "../../preview/PortScanner.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { expandHomePath } from "@onicode/provider-core/server/pathExpansion";
import { spawnAndCollect } from "@onicode/provider-core/server/snapshotProbe";
import { resolveSpawnCommand } from "@onicode/shared/shell";
import {
  PROCESS_TABLE_PS_ARGS,
  PROCESS_TABLE_PS_ENV,
  makeSharedProcessDescendantPoll,
  parseProcessTable,
  readNativeProcessTable,
  type ProcessTableRow,
} from "@onicode/provider-core/server/processDescendants";
import { signalProcessGroup } from "@onicode/provider-core/server/processGroup";
import {
  claudeLocalSettingsDirectory,
  claudeSignedOutMessage,
  makeClaudeEnvironment,
  mergeClaudeProcessEnvironment,
  withoutOnicodeEntrypoint,
  hasClaudeManagedMcpConfig,
  resolveClaudeHomePath,
} from "../../provider/Drivers/ClaudeHome.ts";
import {
  BUNDLED_CLAUDE_MODEL_CATALOG,
  resolveClaudeCatalogContextWindowTokens,
  type ClaudeModelCatalog,
  claudeModelSubstitution,
  getClaudeCatalogModelCapabilities,
  resolveClaudeModelSlug,
  resolveClaudeReportedModelSlug,
  scopeClaudeModelCatalog,
} from "../../provider/ClaudeModelCatalog.ts";
import {
  boundProviderEventForLogging,
  shouldPersistProviderEvent,
} from "../../provider/EventNdjsonLogger.ts";
import * as ProviderEventLoggers from "@onicode/provider-core/server/ProviderEventLoggers";
import {
  claudeRateLimitEventToUpdate,
  type ClaudeScopedLimitNames,
} from "../../provider/claudeUsageLimits.ts";
import type { ManagedServerProvider } from "@onicode/provider-core/server/snapshot";
import {
  ONICODE_DEVICE_RULE,
  hasDeviceAccess,
  onicodeOrchestrationInstructions,
} from "@onicode/provider-core/server/orchestrationInstructions";
import {
  buildRuntimeInstructions,
  buildWorkspaceInstructions,
} from "@onicode/provider-core/server/runtimeInstructions";
import {
  mcpToolPresentation,
  normalizeMcpText,
} from "@onicode/provider-core/server/mcpToolPresentation";
import * as McpProviderSession from "@onicode/provider-core/server/mcpSession";
import * as McpProviderSessions from "@onicode/provider-core/server/McpProviderSessions";
import * as IdAllocator from "@onicode/provider-core/server/IdAllocator";
import {
  makeProviderFailure,
  makeProviderRetryTurnItem,
  PROVIDER_RETRY_BUDGET_MS,
  providerProcessExitGuidance,
} from "@onicode/provider-core/server/failure";
import { turnScopedSelectionTransition } from "@onicode/provider-core/server/selectionTransition";
import { providerMessageTextWithAttachmentPaths } from "@onicode/provider-core/server/attachmentPrompt";
import { appContextToSend } from "@onicode/provider-core/server/appContextPrefix";
import { renderExternalContextBlocks } from "@onicode/provider-core/server/externalContext";
import * as ProviderAdapter from "@onicode/provider-core/server/ProviderAdapter";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriverCreateInput,
} from "@onicode/provider-core/server/adapterDriver";
import {
  type BackgroundWorkReport,
  backgroundWorkNotification,
} from "@onicode/provider-core/server/notification";
import * as ProviderContinuationRequests from "@onicode/provider-core/server/ProviderContinuationRequests";
import {
  makeSubagentChildThread,
  makeSubagentConversationArtifacts,
  subagentThreadTitle,
} from "@onicode/provider-core/server/subagentProjection";
import { sessionPluginViews } from "../../plugins/PluginViews.ts";
import { isSkillDisabled } from "@onicode/shared/agentTools";

export const CLAUDE_PROVIDER = ProviderDriverKind.make("claudeAgent");
/** The query exited before the turn attached, so the prompt was never offered. */
export const CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL =
  "Claude provider query ended before the turn could start.";
const CLAUDE_AGENT_SDK_QUERY_PROTOCOL = "claude-agent-sdk.query" as const;

interface ClaudeCacheCreation {
  readonly ephemeral_1h_input_tokens: number;
  readonly ephemeral_5m_input_tokens: number;
}

function claudePromptCacheTtlMs(
  cacheCreation: ClaudeCacheCreation | null | undefined,
): number | undefined {
  if (!cacheCreation) return undefined;
  if (cacheCreation.ephemeral_1h_input_tokens > 0) return 60 * 60_000;
  if (cacheCreation.ephemeral_5m_input_tokens > 0) return 5 * 60_000;
  return undefined;
}

// Claude caps the window at the model's context, so a setting at or above it never applies.
// Below that, Claude compacts 33,000 tokens short of the window: Claude Code 2.1.305's
// getContextUsage reports a 150,000 window as a 117,000 threshold, for every catalog model.
const CLAUDE_AUTO_COMPACT_RESERVE_TOKENS = 33_000;

// A /compact of a large session takes minutes; one still running after this is stuck.
const CLAUDE_BACKGROUND_COMPACTION_TIMEOUT = "20 minutes";

// Claude Code's isEnvTruthy.
function isClaudeEnvTruthy(value: string | undefined): boolean {
  return value !== undefined && ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

function claudeAutoCompactThreshold(autoCompactWindow: string, maxTokens: number | null) {
  const windowTokens = Number(autoCompactWindow);
  const threshold = windowTokens - CLAUDE_AUTO_COMPACT_RESERVE_TOKENS;
  // The threshold schema takes positive safe integers; a window below the reserve has none.
  return Number.isSafeInteger(windowTokens) &&
    threshold > 0 &&
    (maxTokens === null || windowTokens < maxTokens)
    ? { autoCompactThreshold: threshold }
    : {};
}

interface ClaudeContextLimits {
  readonly maxTokens: number | null;
  readonly autoCompactThreshold?: number;
}

function claudeReportedContextLimits(
  usage: Pick<
    SDKControlGetContextUsageResponse,
    "maxTokens" | "autoCompactThreshold" | "isAutoCompactEnabled"
  >,
): ClaudeContextLimits | undefined {
  const maxTokens = claudeTokenCount(usage.maxTokens);
  if (maxTokens === undefined || maxTokens <= 0) return undefined;
  const autoCompactThreshold = claudeTokenCount(usage.autoCompactThreshold);
  return {
    maxTokens,
    ...(usage.isAutoCompactEnabled && autoCompactThreshold !== undefined && autoCompactThreshold > 0
      ? { autoCompactThreshold }
      : {}),
  };
}

function claudeMessageInputTokens(usage: {
  readonly input_tokens?: number | null | undefined;
  readonly cache_creation_input_tokens?: number | null | undefined;
  readonly cache_read_input_tokens?: number | null | undefined;
}): number {
  return claudeTokenSum(
    claudeTokenCount(usage.input_tokens) ?? 0,
    claudeTokenCount(usage.cache_creation_input_tokens) ?? 0,
    claudeTokenCount(usage.cache_read_input_tokens) ?? 0,
  );
}

const CLAUDE_USAGE_COUNT_FIELDS = [
  "input_tokens",
  "cache_creation_input_tokens",
  "cache_read_input_tokens",
  "output_tokens",
] as const;
type ClaudeUsageCountField = (typeof CLAUDE_USAGE_COUNT_FIELDS)[number];

type ClaudeUsageCounts = {
  readonly [field in ClaudeUsageCountField]?: number | null | undefined;
};

// Deltas are cumulative, so any count they carry is a report, zeros included.
function reportedClaudeUsageFields(usage: ClaudeUsageCounts): ReadonlyArray<ClaudeUsageCountField> {
  return CLAUDE_USAGE_COUNT_FIELDS.filter((field) => claudeTokenCount(usage[field]) !== undefined);
}

// Start frames and snapshots send zeros as placeholders, so only positive counts are reports.
function measuredClaudeUsageFields(usage: ClaudeUsageCounts): ReadonlyArray<ClaudeUsageCountField> {
  return CLAUDE_USAGE_COUNT_FIELDS.filter((field) => (claudeTokenCount(usage[field]) ?? 0) > 0);
}

export interface ClaudePromptCache {
  readonly ttlMs: number;
  readonly expiresAt: DateTime.Utc;
  /** Only read, never seen written, so `ttlMs` is the shortest TTL rather than a known one. */
  readonly guessed?: true;
}

/** A cache that lapsed before `at` says nothing about the one a later request reads. */
const liveClaudePromptCache = (known: ClaudePromptCache | undefined, at: DateTime.Utc) =>
  known !== undefined && DateTime.isLessThan(at, known.expiresAt) ? known : undefined;

/**
 * When the prompt cache lapses after a request started at `requestedAt`. A read refreshes the
 * prefix it hit for at least the shortest TTL, or the longest one written before, even while the
 * request writes a shorter suffix.
 */
export function nextClaudePromptCache(
  previous: ClaudePromptCache | undefined,
  usage: {
    readonly cache_read_input_tokens?: number | null | undefined;
    readonly cache_creation?: ClaudeCacheCreation | null | undefined;
  },
  requestedAt: DateTime.Utc,
): ClaudePromptCache | undefined {
  const known = liveClaudePromptCache(previous, requestedAt);
  const writtenTtlMs = claudePromptCacheTtlMs(usage.cache_creation);
  const ttlMs = Math.max(
    writtenTtlMs ?? 0,
    (claudeTokenCount(usage.cache_read_input_tokens) ?? 0) > 0 ? (known?.ttlMs ?? 5 * 60_000) : 0,
  );
  if (ttlMs === 0) return previous;
  const expiresAt = DateTime.add(requestedAt, { milliseconds: ttlMs });
  return {
    ttlMs: Math.max(ttlMs, known?.ttlMs ?? 0),
    expiresAt:
      known !== undefined && DateTime.isGreaterThan(known.expiresAt, expiresAt)
        ? known.expiresAt
        : expiresAt,
    ...(writtenTtlMs === undefined && (known === undefined || known.guessed === true)
      ? { guessed: true as const }
      : {}),
  };
}

export function claudeProviderTurnTokenUsage(
  usage: {
    readonly iterations?: SDKAssistantMessage["message"]["usage"]["iterations"] | undefined;
    readonly input_tokens?: number | null | undefined;
    readonly cache_creation_input_tokens?: number | null | undefined;
    readonly cache_read_input_tokens?: number | null | undefined;
    readonly cache_creation?: ClaudeCacheCreation | null | undefined;
    readonly output_tokens?: number | null | undefined;
  },
  limits: ClaudeContextLimits,
  updatedAt: string,
  requestedAt?: DateTime.Utc,
  knownPromptCache?: ClaudePromptCache,
) {
  // After an advisor call, the response totals can count the same context twice.
  const sample = usage.iterations?.findLast((iteration) => iteration.type === "message") ?? usage;
  const inputTokens = claudeMessageInputTokens(sample);
  const outputTokens = claudeTokenCount(sample.output_tokens) ?? 0;
  const cachedInputTokens = claudeTokenCount(sample.cache_read_input_tokens) ?? 0;
  // A read reports no TTL; the one this process saw the cache written with holds for the prefix
  // it read, even while the request writes a shorter suffix.
  const writtenTtlMs = claudePromptCacheTtlMs(usage.cache_creation);
  const known =
    requestedAt === undefined ? undefined : liveClaudePromptCache(knownPromptCache, requestedAt);
  const readTtlMs = cachedInputTokens > 0 && known?.guessed !== true ? known?.ttlMs : undefined;
  const promptCacheTtlMs =
    writtenTtlMs === undefined && readTtlMs === undefined
      ? undefined
      : Math.max(writtenTtlMs ?? 0, readTtlMs ?? 0);
  // The cache lifetime starts with the request, not when its response ends.
  const promptCacheExpiresAt =
    promptCacheTtlMs === undefined || requestedAt === undefined
      ? undefined
      : DateTime.formatIso(DateTime.add(requestedAt, { milliseconds: promptCacheTtlMs }));
  return {
    usedTokens: claudeTokenSum(inputTokens, outputTokens),
    maxTokens: limits.maxTokens,
    inputTokens,
    cachedInputTokens,
    outputTokens,
    reasoningOutputTokens: 0,
    ...(promptCacheTtlMs === undefined ? {} : { promptCacheTtlMs }),
    ...(limits.autoCompactThreshold === undefined
      ? {}
      : { autoCompactThreshold: limits.autoCompactThreshold }),
    ...(promptCacheExpiresAt === undefined ? {} : { promptCacheExpiresAt }),
    updatedAt,
  };
}

type ClaudeMessageUsage = Parameters<typeof claudeProviderTurnTokenUsage>[0];

// message_delta usage is per-message cumulative; null or absent fields retain message_start values and zeros replace them.
function mergeClaudeStreamUsage(
  current: ClaudeMessageUsage,
  delta: ClaudeMessageUsage,
): ClaudeMessageUsage {
  return {
    ...current,
    iterations: delta.iterations ?? current.iterations,
    input_tokens:
      claudeTokenCount(delta.input_tokens) ?? claudeTokenCount(current.input_tokens) ?? 0,
    cache_creation_input_tokens:
      claudeTokenCount(delta.cache_creation_input_tokens) ??
      claudeTokenCount(current.cache_creation_input_tokens) ??
      null,
    cache_read_input_tokens:
      claudeTokenCount(delta.cache_read_input_tokens) ??
      claudeTokenCount(current.cache_read_input_tokens) ??
      null,
    output_tokens:
      claudeTokenCount(delta.output_tokens) ?? claudeTokenCount(current.output_tokens) ?? 0,
  };
}
export const CLAUDE_DEFAULT_INSTANCE_ID = defaultInstanceIdForDriver(CLAUDE_PROVIDER);
const CLAUDE_SCRIPT_EXTENSIONS = [".js", ".mjs", ".tsx", ".ts", ".jsx"];
// The SDK has no control-request deadline; the CLI waits up to 30 s per MCP server.
const CLAUDE_MCP_REGISTRATION_TIMEOUT = "90 seconds";
const CLAUDE_BOOT_TIMEOUT = "5 minutes";
// Claude can consume a subagent result before the launching turn ends, leaving
// its notification with no native wake turn to answer the continuation.
const CLAUDE_WAKE_TURN_START_DEADLINE = "2 minutes";
// Claude Code flushes transcript writes every 100 ms, so a workflow member's
// reply can land after the progress frame that settles it. Its transcript
// stays the source of its answer this long after it settles.
const WORKFLOW_MEMBER_TRANSCRIPT_FLUSH_MS = 500;
// A running subagent's transcript is read this often until its first reply;
// one that never appears is given up after the attempts.
const CLAUDE_SUBAGENT_TRANSCRIPT_POLL = "1 second";
const CLAUDE_SUBAGENT_TRANSCRIPT_LOCATE_ATTEMPTS = 10;
// Claude Code can take about three seconds to register a shell as a movable task.
const STEER_TOOL_GRACE_MS = 3_000;
const STEER_MOVE_RETRY_WINDOW = "15 seconds";
// How long a Stop waits for the CLI to exit before the user is offered Force stop.
const CLAUDE_STOP_CONFIRM_TIMEOUT_MS = 10_000;
const CLAUDE_NATIVE_SKILL_SCAN_TTL_MS = 60_000;
const CLAUDE_CANCEL_QUEUED_NOTICE_TIMEOUT_MS = 2_000;
const CLAUDE_QUEUED_NOTICE_START_TIMEOUT_MS = 10_000;
// A wake turn waits at most this long for the CLI to apply a changed model selection.
const CLAUDE_LIVE_SELECTION_TIMEOUT_MS = 10_000;
// Matches the stderr tail the SDK keeps for a CLI it spawns itself.
const CLAUDE_STDERR_TAIL_LENGTH = 2_048;
// The process group is killed on exit, so its stderr closes promptly.
const CLAUDE_STDERR_DRAIN_TIMEOUT = Duration.seconds(1);
// Names one CLI in the environment of every process it starts, so a detached job is found by it.
const CLAUDE_CLI_MARKER_ENV = "ONICODE_CLAUDE_CLI";
const CLAUDE_FORKED_SKILL_TRANSCRIPT_POLL = "1 second";
// Claude Code's refusal of bypassPermissions as root, which it explains only on stderr.
const CLAUDE_ROOT_REFUSAL =
  "--dangerously-skip-permissions cannot be used with root/sudo privileges for security reasons";
// Claude Code's answer to a --resume whose session store is gone, as a result error and on stderr.
const CLAUDE_CONVERSATION_NOT_FOUND = "No conversation found with session ID:";

// fd 4 gates the launch until the server has recorded the process it is about to become.
// The shell enters the cwd itself: as a native cwd, a mount that hangs chdir freezes the server.
// The watcher finds `sleep` in the system directories first: an inherited PATH entry on a hung
// mount would stall its lookup before the KILL, leaving a CLI that ignores TERM alive.
const CLAUDE_GROUP_WATCH_SCRIPT = [
  "read -r _ <&4 || exit 1",
  "exec 4<&-",
  "{ trap '' TERM; PATH=/usr/bin:/bin${PATH:+:$PATH}; read -r _ <&3; kill -TERM 0; sleep 5; kill -KILL 0; } </dev/null >/dev/null 2>&1 &",
  'cd -P -- "$1" || exit 125',
  "shift",
  'exec "$@" 3<&-',
].join("\n");

/**
 * Kill the CLI's group on exit to stop MCP grandchildren; `onExit` stops its agent scope for
 * setsid daemons. The CLI keeps working after its pipes close, so a watcher stops the group on
 * EOF from a pipe only this server holds, including when the server crashes. `register` records
 * the CLI before it may run, so a restarted server can reap it if the watcher did not.
 */
export function spawnClaudeProcessGroup(
  options: ClaudeSpawnOptions,
  onExit?: () => void,
  onStderr: (text: string) => void = () => {},
  onStderrClose: () => void = () => {},
  register?: (pid: number) => () => void,
  spawn: LaunchedChild.Spawn = LaunchedChild.spawnNative,
): ClaudeSpawnedProcess & Pick<NodeChildProcess.ChildProcess, "pid" | "once"> {
  // Relative to the server's cwd, as a native cwd is; the `./` keeps CDPATH out of it.
  const cwd = options.cwd ?? ".";
  const child = spawn(
    "/bin/sh",
    [
      "-c",
      CLAUDE_GROUP_WATCH_SCRIPT,
      "oni-claude",
      cwd.startsWith("/") ? cwd : `./${cwd}`,
      options.command,
      ...options.args,
    ],
    {
      env: options.env,
      signal: options.signal,
      stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
      detached: true,
    },
  );
  let forget: (() => void) | undefined;
  // Always drained, so a chatty CLI never blocks on a full stderr pipe.
  child.stderr?.setEncoding("utf8").on("data", onStderr).once("close", onStderrClose);
  // @types/node 26 types ChildProcess's events, so the union with a launched child has no
  // callable `once`; both are plain emitters.
  const events: NodeJS.EventEmitter = child;
  // Onicode and the SDK each attach a fixed set of exit listeners, and the SDK adds two more as
  // the process ends; together they pass Node's leak warning at 10 without leaking.
  events.setMaxListeners(20);
  events.once("exit", () => {
    try {
      signalProcessGroup(child.pid ?? 0, "SIGKILL");
    } catch {}
    try {
      forget?.();
    } catch {}
    onExit?.();
  });
  const gate = child.stdio[4];
  const release = (pid: number) => {
    if (gate === null || gate === undefined || !("end" in gate)) return;
    try {
      forget = register?.(pid);
      gate.on("error", () => child.kill("SIGKILL"));
      gate.end("ready\n");
    } catch (cause) {
      child.kill("SIGKILL");
      gate.destroy();
      throw cause;
    }
  };
  if (child.pid !== undefined) release(child.pid);
  else {
    // A launched child has its pid once it has started; until then the gate holds it.
    events.once("spawn", () => {
      try {
        release(child.pid ?? 0);
      } catch {}
    });
  }
  // Node's typings make stdin and stdout nullable once stdio has a fourth entry; both are pipes.
  return child as ClaudeSpawnedProcess & Pick<NodeChildProcess.ChildProcess, "pid" | "once">;
}

const MACOS_APP_BUNDLE_EXECUTABLE = /^\/(?:.+\/)?[^/]+\.app\/Contents\/MacOS\/.+/i;

function parseMarkedMacOsPsPids(psEnvOutput: string, marker: string): ReadonlySet<number> {
  return new Set(
    psEnvOutput.split("\n").flatMap((line) => {
      const [pid, ...words] = line.trim().split(/\s+/);
      return words.includes(marker) ? [Number(pid)] : [];
    }),
  );
}

function parsePsExecutablePaths(psCommOutput: string): ReadonlyMap<number, string> {
  const executables = new Map<number, string>();
  for (const line of psCommOutput.split("\n")) {
    const match = /^\s*(\d+)\s+(.+)$/.exec(line.trimEnd());
    if (match) executables.set(Number(match[1]), match[2]!);
  }
  return executables;
}

function findProcessRootInTable(
  row: ProcessTableRow,
  byPid: ReadonlyMap<number, ProcessTableRow>,
): ProcessTableRow {
  let current = row;
  const seen = new Set<number>([current.pid]);
  while (current.ppid !== 1) {
    const parent = byPid.get(current.ppid);
    if (parent === undefined || seen.has(parent.pid)) break;
    seen.add(parent.pid);
    current = parent;
  }
  return current;
}

/**
 * Selects macOS processes carrying `marker` in `ps -E` output, except LaunchServices-launched
 * `.app` bundles (`ppid === 1` with an executable under `.app/Contents/MacOS/`) and their
 * descendants in `rows`. A launchd root whose executable is unknown is spared too.
 */
export function selectMarkedMacOsDescendants(
  rows: ReadonlyArray<ProcessTableRow>,
  psEnvOutput: string,
  marker: string,
  readExecutables: (pids: ReadonlyArray<number>) => Effect.Effect<string>,
): Effect.Effect<ReadonlyArray<ProcessTableRow>> {
  const marked = parseMarkedMacOsPsPids(psEnvOutput, marker);
  const byPid = new Map(rows.map((row) => [row.pid, row] as const));
  const candidates = rows.flatMap((row) =>
    marked.has(row.pid) ? [{ row, root: findProcessRootInTable(row, byPid) }] : [],
  );
  const launchdRoots = new Set(
    candidates.flatMap(({ root }) => (root.ppid === 1 ? [root.pid] : [])),
  );
  if (launchdRoots.size === 0) return Effect.succeed(candidates.map(({ row }) => row));
  // `comm` is the executable path, never argv, so a CLI job passing a `.app` path is still stopped.
  return readExecutables([...launchdRoots]).pipe(
    Effect.map((psCommOutput) => {
      const executables = parsePsExecutablePaths(psCommOutput);
      return candidates.flatMap(({ row, root }) => {
        if (root.ppid !== 1) return [row];
        const executable = executables.get(root.pid);
        return executable === undefined || MACOS_APP_BUNDLE_EXECUTABLE.test(executable)
          ? []
          : [row];
      });
    }),
  );
}
export const ClaudeProviderCapabilities = {
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: true,
    supportsRuntimeModeSwitchInSession: false,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: false,
    canRollbackThread: true,
    canForkThread: true,
    canForkFromTurn: true,
    canForkWhileSourceRunning: true,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: true,
  },
  turns: {
    supportsNativeGoals: true,
    exposesNativeTurnId: false,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsNativeResume: true,
    supportsActiveSteering: true,
    activeSteeringInterruptsTools: false,
    activeSteeringConfirmsRead: true,
    // A "next" steer waits in Claude Code until the compaction ends, then joins the same turn.
    activeSteeringDuringCompaction: true,
    supportsSteeringByInterruptRestart: false,
    supportsQueuedMessages: true,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: true,
    streamsToolOutput: false,
    streamsPlanText: false,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: true,
    emitsToolStarted: true,
    emitsToolCompleted: true,
    emitsToolOutput: true,
    supportsMcpTools: true,
    supportsDynamicToolCallbacks: true,
    supportsBackgroundWait: true,
  },
  approvals: {
    supportsCommandApproval: true,
    supportsFileReadApproval: true,
    supportsFileChangeApproval: true,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: true,
    approvalCallbacksAreLiveOnly: true,
    approvalsCanOriginateFromSubagents: false,
  },
  planning: {
    emitsPlanUpdated: true,
    emitsTodoList: true,
    emitsProposedPlan: true,
    supportsStructuredQuestions: true,
    planDeltasHaveItemIds: false,
  },
  subagents: {
    supportsSubagents: true,
    exposesSubagentThreadIds: false,
    emitsSubagentLifecycle: true,
    canWaitForSubagents: false,
    canCloseSubagents: false,
    canForkSubagentThread: false,
  },
  context: {
    acceptsSystemContext: true,
    acceptsDeveloperContext: true,
    acceptsSyntheticUserContext: true,
    canGenerateSummaries: true,
    canConsumeHandoffSummaries: true,
    supportsDeltaHandoff: true,
    supportsFullThreadHandoff: true,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: true,
    supportsNestedCheckpointScopes: true,
    providerCanRollbackConversation: true,
    providerRollbackReturnsSnapshot: true,
    providerCanReadConversationSnapshot: false,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "weak",
    nativeItemIds: "strong",
    nativeRequestIds: "strong",
  },
  runtimePolicy: {
    enforcement: "native",
  },
} satisfies OrchestrationV2ProviderCapabilities;

const CLAUDE_NATIVE_MEMORY_OFF_ENV = { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" } as const;

const CLAUDE_CODE_PRESET_TOOLS = {
  type: "preset",
  preset: "claude_code",
} satisfies NonNullable<ClaudeQueryOptions["tools"]>;

export type ClaudeAgentSdkQueryToolList = ReadonlyArray<string>;
export interface ClaudeAgentSdkQueryPresetTools {
  readonly type: "preset";
  readonly preset: "claude_code";
}
export type ClaudeAgentSdkQueryTools = ClaudeAgentSdkQueryToolList | ClaudeAgentSdkQueryPresetTools;

export const CLAUDE_READ_ONLY_ALLOWED_TOOLS = ["Read", "Glob", "Grep"] as const;

function claudeAgentSdkQueryToolsForSdk(
  tools: ClaudeAgentSdkQueryTools,
): NonNullable<ClaudeQueryOptions["tools"]> {
  if (isClaudeAgentSdkQueryToolList(tools)) {
    return [...tools];
  }
  return { type: tools.type, preset: tools.preset };
}

function isClaudeAgentSdkQueryToolList(
  tools: ClaudeAgentSdkQueryTools,
): tools is ClaudeAgentSdkQueryToolList {
  return Array.isArray(tools);
}

type ClaudeAgentSdkThreadIdentity =
  | {
      readonly sessionId: string;
      readonly resume?: never;
    }
  | {
      readonly sessionId?: never;
      readonly resume: string;
    };

export type ClaudeAgentSdkQueryOptions = Omit<
  ClaudeQueryOptions,
  "maxTurns" | "model" | "permissionMode" | "resume" | "sessionId" | "tools"
> & {
  readonly model: string;
  readonly tools: NonNullable<ClaudeQueryOptions["tools"]>;
  readonly permissionMode: NonNullable<ClaudeQueryOptions["permissionMode"]>;
} & ClaudeAgentSdkThreadIdentity;

export interface ClaudeAgentSdkQueryOpenInput {
  readonly resume?: true;
  /** A helper process beside the thread's agent: Force stop and OOM reports keep the agent's. */
  readonly untracked?: true;
  readonly options: ClaudeAgentSdkQueryOptions;
  /** Regional transcript home for read-only history workers; never passed to the CLI spawn. */
  readonly transcriptHome?: string;
  readonly threadId: ThreadId;
  readonly providerSessionId: OrchestrationV2ProviderSession["id"];
  /** Reports the step the CLI is on before the turn can start, such as `mcp`; `undefined` ends it. */
  readonly onStartupPhase?: (phase: string | undefined) => Effect.Effect<void>;
}

export interface ClaudeAgentSdkQuerySession {
  readonly messages: Stream.Stream<SDKMessage, ClaudeAgentSdkQueryRunnerError>;
  readonly offer: (
    message: SDKUserMessage,
    onQueued?: () => void,
  ) => Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
  readonly setModel: (model: string) => Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
  readonly applyFlagSettings: (
    settings: ClaudeFlagSettings,
  ) => Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
  /** Resolves with the mode now in effect when Claude Code names it; it can differ from `mode`. */
  readonly setPermissionMode: (
    mode: PermissionMode,
  ) => Effect.Effect<PermissionMode | undefined, ClaudeAgentSdkQueryRunnerError>;
  readonly renameSession: (title: string) => Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
  /** Tells Claude Code the person is typing the next prompt. Absent when the runner cannot say so. */
  readonly draftActivity?: Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
  readonly stopTask: (taskId: string) => Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
  readonly backgroundTasks: (
    toolUseId: string,
  ) => Effect.Effect<boolean, ClaudeAgentSdkQueryRunnerError>;
  /** Takes back a prompt Claude queued but has not started. False once Claude is reading it. */
  readonly cancelQueuedMessage?: (
    uuid: string,
  ) => Effect.Effect<boolean, ClaudeAgentSdkQueryRunnerError>;
  readonly mcpServerStatus: Effect.Effect<
    ReadonlyArray<ClaudeMcpServerStatus>,
    ClaudeAgentSdkQueryRunnerError
  >;
  /** Starts an MCP server's sign-in. The CLI never opens a browser; null means none is needed. */
  readonly mcpAuthenticate: (
    server: string,
  ) => Effect.Effect<string | null, ClaudeAgentSdkQueryRunnerError>;
  /** Finishes it with the address the browser was sent to; the CLI checks its state. */
  readonly mcpSubmitOAuthCallbackUrl: (input: {
    readonly server: string;
    readonly callbackUrl: string;
  }) => Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
  readonly reconnectMcpServer: (
    server: string,
  ) => Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
  readonly getContextUsage: Effect.Effect<
    SDKControlGetContextUsageResponse,
    ClaudeAgentSdkQueryRunnerError
  >;
  /** Where Claude auto-compacts this session, or undefined with auto-compaction off. */
  readonly autoCompactThreshold?: Effect.Effect<number | undefined, ClaudeAgentSdkQueryRunnerError>;
  readonly claimBackgroundCompaction?: Effect.Effect<boolean>;
  /** Untyped dialog replies; ClaudeSessionSettings decodes them. */
  readonly sessionDialog: (
    subtype: ClaudeSessionSettings.ClaudeSessionDialog,
  ) => Effect.Effect<unknown, ClaudeAgentSdkQueryRunnerError>;
  readonly initializationResult: Effect.Effect<
    SDKControlInitializeResponse,
    ClaudeAgentSdkQueryRunnerError
  >;
  readonly reloadOutputStyles: Effect.Effect<ReadonlyArray<string>, ClaudeAgentSdkQueryRunnerError>;
  readonly toggleMcpServer: (
    server: string,
    enabled: boolean,
  ) => Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
  readonly clearMcpServerAuth: (
    server: string,
  ) => Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
  readonly interrupt: Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
  readonly close: Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
  /** Forcefully terminates the underlying CLI process when graceful close does not finish. */
  readonly forceKill?: Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
  /** Completes once the CLI process has exited, after its last transcript write. */
  readonly exited?: Effect.Effect<void>;
  /** User MCP servers left out after Claude never finished registering them. */
  readonly unavailableMcpServers?: ReadonlyArray<string>;
}

type ClaudeQueryStreamExit = Exit.Exit<void, ClaudeAgentSdkQueryRunnerError>;

export class ClaudeAgentSdkQueryRunnerError extends Schema.TaggedError<ClaudeAgentSdkQueryRunnerError>()(
  "ClaudeAgentSdkQueryRunnerError",
  {
    method: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Claude Agent SDK query failed.";
  }
}

export class ClaudeCodeRootRefusalError extends Schema.TaggedError<ClaudeCodeRootRefusalError>()(
  "ClaudeCodeRootRefusalError",
  {
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Claude Code exited before it started: ${CLAUDE_ROOT_REFUSAL}`;
  }
}

export class ClaudeConversationNotFoundError extends Schema.TaggedError<ClaudeConversationNotFoundError>()(
  "ClaudeConversationNotFoundError",
  {
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Claude Code could not find this conversation to resume. Send the message again to continue in a new Claude session with this thread's history.";
  }
}

export class ClaudeCodeStartupExitError extends Schema.TaggedError<ClaudeCodeStartupExitError>()(
  "ClaudeCodeStartupExitError",
  {
    status: Schema.String,
    guidance: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `${this.status} before it started. ${this.guidance}`;
  }
}

class ClaudeMcpRegistrationTimeoutError extends Schema.TaggedError<ClaudeMcpRegistrationTimeoutError>()(
  "ClaudeMcpRegistrationTimeoutError",
  { phase: Schema.Literals(["initialize", "setMcpServers"]) },
) {
  override get message(): string {
    return this.phase === "initialize"
      ? "Claude timed out while starting up. Retry the turn; if it keeps failing, check Claude and the server logs."
      : "Claude timed out while registering its MCP tools. Retry the turn; if it keeps failing, check Claude and the server logs.";
  }
}

const CLAUDE_SESSION_FORK_DEADLINE = "30 seconds";
const CLAUDE_LATE_SESSION_FORK_CLEANUP_DEADLINE = "2 minutes";

class ClaudeSessionForkTimeoutError extends Schema.TaggedError<ClaudeSessionForkTimeoutError>()(
  "ClaudeSessionForkTimeoutError",
  {},
) {
  override get message(): string {
    return `Claude did not finish copying the conversation within ${CLAUDE_SESSION_FORK_DEADLINE}.`;
  }
}

export class ClaudeCodeTooOldError extends Schema.TaggedError<ClaudeCodeTooOldError>()(
  "ClaudeCodeTooOldError",
  { version: Schema.NullOr(Schema.String) },
) {
  override get message(): string {
    return `Claude Code ${this.version ?? "of an unknown version"} is too old for Onicode's run_code tool. Update it to ${CLAUDE_RUN_CODE_MIN_VERSION} or newer, then send the message again.`;
  }
}

export class ClaudeBackgroundWorkBlocksQueryReplacementError extends Schema.TaggedError<ClaudeBackgroundWorkBlocksQueryReplacementError>()(
  "ClaudeBackgroundWorkBlocksQueryReplacementError",
  {},
) {
  override get message(): string {
    return "Claude is still running background agents or commands, and this model or setting change would end them. Wait for them to finish, or press Stop, then send the message again.";
  }
}

export class ClaudeAppendSystemPromptFileError extends Schema.TaggedError<ClaudeAppendSystemPromptFileError>()(
  "ClaudeAppendSystemPromptFileError",
  {
    path: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Claude could not read the --append-system-prompt-file launch argument at ${this.path}. Fix the path in the Claude launch arguments, then send the message again.`;
  }
}

export class ClaudeAppendSystemPromptMissingValueError extends Schema.TaggedError<ClaudeAppendSystemPromptMissingValueError>()(
  "ClaudeAppendSystemPromptMissingValueError",
  { flag: Schema.Literals(["--append-system-prompt", "--append-system-prompt-file"]) },
) {
  override get message(): string {
    return `The ${this.flag} launch argument has no ${this.flag === "--append-system-prompt" ? "text" : "file path"}. Add it after the flag in the Claude launch arguments, then send the message again.`;
  }
}

export class ClaudeSettingsLaunchArgError extends Schema.TaggedError<ClaudeSettingsLaunchArgError>()(
  "ClaudeSettingsLaunchArgError",
  {
    path: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Claude could not read the --settings launch argument${this.path === undefined ? "" : ` at ${this.path}`} as a JSON object. Fix it in the Claude launch arguments, then send the message again.`;
  }
}

export interface ClaudeAgentSdkQueryRunnerShape {
  readonly allocateSessionId: Effect.Effect<string, ClaudeAgentSdkQueryRunnerError>;
  readonly open: (
    input: ClaudeAgentSdkQueryOpenInput,
  ) => Effect.Effect<ClaudeAgentSdkQuerySession, ClaudeAgentSdkQueryRunnerError>;
  readonly forkSession: (
    input: ClaudeAgentSdkSessionForkInput,
  ) => Effect.Effect<
    ForkSessionResult & { readonly headMessageId?: string },
    ClaudeAgentSdkQueryRunnerError
  >;
  readonly subagentLaunchToolUseId: (
    input: ClaudeAgentSdkSubagentLookupInput,
  ) => Effect.Effect<string | null, ClaudeAgentSdkQueryRunnerError>;
  /** The model a subagent's transcript says it ran on. */
  readonly subagentModel: (
    input: ClaudeAgentSdkSubagentLookupInput,
  ) => Effect.Effect<string | null, ClaudeAgentSdkQueryRunnerError>;
  readonly assertComplete: Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
}

export class ClaudeAgentSdkQueryRunner extends Context.Service<
  ClaudeAgentSdkQueryRunner,
  ClaudeAgentSdkQueryRunnerShape
>()("onicode/orchestration-v2/Adapters/ClaudeAdapter/ClaudeAgentSdkQueryRunner") {}

export interface ClaudeAgentSdkSessionForkInput {
  readonly sessionId: string;
  readonly options: ForkSessionOptions;
  readonly environment: NodeJS.ProcessEnv;
  readonly threadId: ThreadId;
  readonly providerSessionId: OrchestrationV2ProviderSession["id"];
}

export interface ClaudeAgentSdkSubagentLookupInput {
  readonly sessionId: string;
  readonly agentId: string;
  readonly dir: string | null;
  readonly environment: NodeJS.ProcessEnv;
  readonly threadId: ThreadId;
  readonly providerSessionId: OrchestrationV2ProviderSession["id"];
}

const isClaudeAgentSdkQueryRunnerError = Schema.is(ClaudeAgentSdkQueryRunnerError);

const isClaudeConversationNotFound = (cause: Cause.Cause<ClaudeAgentSdkQueryRunnerError>) => {
  const error = Cause.squash(cause);
  return (
    isClaudeAgentSdkQueryRunnerError(error) &&
    Predicate.isTagged(error.cause, "ClaudeConversationNotFoundError")
  );
};
const isClaudeMcpRegistrationTimeoutError = Schema.is(ClaudeMcpRegistrationTimeoutError);
const isProviderAdapterRuntimeRequestResponseError = Schema.is(
  ProviderAdapter.ProviderAdapterRuntimeRequestResponseError,
);
const isProviderAdapterProtocolError = Schema.is(ProviderAdapter.ProviderAdapterProtocolError);
const isProviderAdapterRollbackThreadError = Schema.is(
  ProviderAdapter.ProviderAdapterRollbackThreadError,
);

function queryRunnerError(cause: unknown, method: string): ClaudeAgentSdkQueryRunnerError {
  return isClaudeAgentSdkQueryRunnerError(cause)
    ? cause
    : new ClaudeAgentSdkQueryRunnerError({ cause, method });
}

const CLAUDE_PROCESS_EXIT_ERROR_CLASSES: ReadonlySet<unknown> = new Set([
  "process_killed_by_signal",
  "process_exited_nonzero",
]);

// The SDK's exit Error appends Claude's stderr tail to `message`; `telemetryMessage` omits it.
function claudeProcessExit(
  sdkError: unknown,
): { readonly status: string; readonly code: string } | undefined {
  if (typeof sdkError !== "object" || sdkError === null) return undefined;
  const { errorClass, telemetryMessage } = sdkError as Record<string, unknown>;
  return typeof errorClass === "string" &&
    CLAUDE_PROCESS_EXIT_ERROR_CLASSES.has(errorClass) &&
    typeof telemetryMessage === "string"
    ? { status: telemetryMessage, code: errorClass }
    : undefined;
}

function claudeProcessExitFailure(
  cause: Cause.Cause<ClaudeAgentSdkQueryRunnerError>,
): { readonly message: string; readonly code: string } | undefined {
  const error = Cause.squash(cause);
  const exit = claudeProcessExit(isClaudeAgentSdkQueryRunnerError(error) ? error.cause : error);
  return exit === undefined ? undefined : { message: `${exit.status}.`, code: exit.code };
}

function closeClaudeQuery(queryRuntime: ClaudeQuery) {
  return Effect.try({
    try: () => queryRuntime.close(),
    catch: (cause) => queryRunnerError(cause, "close"),
  });
}

// The SDK has no Query method for these control requests; its own readMcpResource sends them this way.
async function sendClaudeControlRequest(
  queryRuntime: ClaudeQuery,
  request: {
    readonly subtype:
      | "mcp_authenticate"
      | "mcp_clear_auth"
      | "mcp_oauth_callback_url"
      | "rename_session"
      | "prompt_draft_activity"
      | "cancel_async_message"
      | ClaudeSessionSettings.ClaudeSessionDialog;
    readonly [key: string]: unknown;
  },
): Promise<unknown> {
  const send: unknown = Reflect.get(queryRuntime, "request");
  if (typeof send !== "function") {
    throw new Error(`This Claude Agent SDK cannot send ${request.subtype}.`);
  }
  const reply: unknown = await Reflect.apply(send, queryRuntime, [request]);
  return Predicate.isObject(reply) ? reply.response : undefined;
}

const decodeClaudeMcpAuthenticateReply = Schema.decodeUnknownEffect(
  Schema.Struct({
    authUrl: Schema.optional(Schema.String),
    requiresUserAction: Schema.optional(Schema.Boolean),
  }),
);

// Older clients answer prompt_draft_activity with an unknown-subtype error, and no capability
// advertises it.
const CLAUDE_DRAFT_ACTIVITY_MIN_VERSION = "2.1.326";

/**
 * §3.11: a `run_code` item shows every image the script attached, inline or not, in place of the
 * image blocks Claude kept, error result or not, and carries the envelope Claude drops.
 */
function claudeRunCodeOutput(
  output: ClaudeNativeToolOutput,
  envelope: McpProviderSessions.RunCodeItemEnvelope | undefined,
): ClaudeNativeToolOutput {
  if (envelope === undefined) return output;
  return {
    type: "structured_tool_use_result",
    value: runCodeItemOutput(claudeNativeToolOutputValue(output), envelope),
  };
}

/** Onicode writes app references only into a script's envelope; a tool's own stays plain output. */
function withoutForgedMcpApp(output: ClaudeNativeToolOutput): ClaudeNativeToolOutput {
  const value = claudeNativeToolOutputValue(output);
  return compactDynamicToolOutput(value)?.[MCP_APP_OUTPUT_KEY] === undefined
    ? output
    : { type: "structured_tool_use_result", value: { result: value } };
}

/** Claude's `/context` breakdown in the provider-neutral shape; the visual grid is dropped. */
export function claudeContextUsage(usage: SDKControlGetContextUsageResponse): ProviderContextUsage {
  return {
    model: usage.model,
    totalTokens: usage.totalTokens,
    maxTokens: usage.maxTokens,
    percentage: usage.percentage,
    ...(usage.autoCompactThreshold === undefined
      ? {}
      : { autoCompactThreshold: usage.autoCompactThreshold }),
    isAutoCompactEnabled: usage.isAutoCompactEnabled,
    categories: usage.categories.map((category) => ({
      ...(category.id === undefined ? {} : { id: category.id }),
      name: category.name,
      tokens: category.tokens,
      kind: category.isDeferred === true ? "deferred" : category.kind,
    })),
    mcpTools: usage.mcpTools.map((tool) => ({
      server: tool.serverName,
      name: tool.name,
      tokens: tool.tokens,
    })),
    memoryFiles: usage.memoryFiles.map((file) => ({
      path: file.path,
      type: file.type,
      tokens: file.tokens,
    })),
    agents: usage.agents.map((agent) => ({
      name: agent.agentType,
      source: agent.source,
      tokens: agent.tokens,
    })),
    skills: (usage.skills?.skillFrontmatter ?? []).map((skill) => ({
      name: skill.name,
      source: skill.pluginName ?? skill.source,
      tokens: skill.tokens,
    })),
  };
}

const ONICODE_CLAUDE_MCP_SERVER = "onicode";

/** The user's MCP servers; Onicode's own server is plumbing, not something to manage. */
export function claudeMcpServers(
  statuses: ReadonlyArray<ClaudeMcpServerStatus>,
): ReadonlyArray<ProviderMcpServer> {
  return statuses
    .filter((status) => status.name !== ONICODE_CLAUDE_MCP_SERVER)
    .map((status) => {
      const config = status.config;
      const transport =
        config === undefined
          ? undefined
          : (config.type ?? ("command" in config ? "stdio" : undefined));
      return {
        name: status.name,
        status: status.status,
        ...(status.scope === undefined ? {} : { scope: status.scope }),
        ...(transport === undefined ? {} : { transport }),
        ...(status.error === undefined ? {} : { error: status.error }),
        tools: (status.tools ?? []).map((tool) => ({
          name: tool.name,
          ...(tool.description === undefined ? {} : { description: tool.description }),
        })),
      };
    });
}

// Iterate Query itself: the raw generator's return() queues behind a pending CLI read and deadlocks interruption.
export function claudeQueryMessages(queryRuntime: ClaudeQuery): AsyncIterable<SDKMessage, void> {
  return { [Symbol.asyncIterator]: () => queryRuntime };
}

export interface ClaudeAgentSdkLoggedQueryOptions {
  readonly model: ClaudeAgentSdkQueryOptions["model"];
  readonly tools: ClaudeAgentSdkQueryOptions["tools"];
  readonly permissionMode: ClaudeAgentSdkQueryOptions["permissionMode"];
  readonly sessionId?: string;
  readonly resume?: string;
  readonly resumeSessionAt?: ClaudeAgentSdkQueryOptions["resumeSessionAt"];
  readonly cwd?: ClaudeAgentSdkQueryOptions["cwd"];
  readonly allowedTools?: ClaudeAgentSdkQueryOptions["allowedTools"];
  readonly disallowedTools?: ClaudeAgentSdkQueryOptions["disallowedTools"];
  readonly settingKeys?: ReadonlyArray<string>;
  readonly effort?: ClaudeAgentSdkQueryOptions["effort"];
  readonly includePartialMessages?: true;
  readonly pathToClaudeCodeExecutable?: ClaudeAgentSdkQueryOptions["pathToClaudeCodeExecutable"];
  readonly hasExtraArgs?: true;
  readonly allowDangerouslySkipPermissions?: true;
  readonly hasCanUseTool?: true;
  readonly hasEnvironment?: true;
  readonly hasMcpServers?: true;
}

export type ClaudeAgentSdkProtocolLogEvent =
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "query.open";
        readonly options: ClaudeAgentSdkLoggedQueryOptions;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "prompt.offer";
        readonly message: SDKUserMessage;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "query.set_model";
        readonly model: string;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "query.apply_flag_settings";
        readonly settings: ClaudeFlagSettings;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "query.set_permission_mode";
        readonly mode: PermissionMode;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "query.rename_session";
        readonly title: string;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "query.stop_task";
        readonly taskId: string;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "query.background_tasks";
        readonly toolUseId: string;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "query.cancel_queued_message";
        readonly uuid: string;
        readonly cancelled: boolean;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "query.interrupt";
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "query.close";
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "query.force_kill";
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "session.fork";
        readonly sessionId: string;
        readonly options: ForkSessionOptions;
      };
    }
  | {
      readonly direction: "incoming";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "session.forked";
        readonly sessionId: string;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "subagent.lookup";
        readonly sessionId: string;
        readonly agentId: string;
      };
    }
  | {
      readonly direction: "incoming";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "subagent.found";
        readonly toolUseId: string | null;
      };
    }
  | {
      readonly direction: "incoming";
      readonly stage: "decoded";
      readonly payload: SDKMessage;
    };

export type ClaudeAgentSdkProtocolLogger = (
  event: ClaudeAgentSdkProtocolLogEvent,
) => Effect.Effect<void>;

export function loggedClaudeQueryOptions(
  options: ClaudeAgentSdkQueryOptions,
): ClaudeAgentSdkLoggedQueryOptions {
  return {
    model: options.model,
    tools: options.tools,
    permissionMode: options.permissionMode,
    ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
    ...(options.resume === undefined ? {} : { resume: options.resume }),
    ...(options.resumeSessionAt === undefined ? {} : { resumeSessionAt: options.resumeSessionAt }),
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.allowedTools === undefined ? {} : { allowedTools: options.allowedTools }),
    ...(options.disallowedTools === undefined ? {} : { disallowedTools: options.disallowedTools }),
    // Settings can carry the user's --settings values, such as an env block with credentials.
    ...(typeof options.settings === "object" && options.settings !== null
      ? { settingKeys: Object.keys(options.settings) }
      : {}),
    ...(options.effort === undefined ? {} : { effort: options.effort }),
    ...(options.includePartialMessages === true ? { includePartialMessages: true } : {}),
    ...(options.pathToClaudeCodeExecutable === undefined
      ? {}
      : { pathToClaudeCodeExecutable: options.pathToClaudeCodeExecutable }),
    ...(options.extraArgs === undefined ? {} : { hasExtraArgs: true }),
    ...(options.allowDangerouslySkipPermissions === true
      ? { allowDangerouslySkipPermissions: true }
      : {}),
    ...(options.canUseTool === undefined ? {} : { hasCanUseTool: true }),
    ...(options.env === undefined ? {} : { hasEnvironment: true }),
    ...(options.mcpServers === undefined ? {} : { hasMcpServers: true }),
  };
}

function makeClaudeAgentSdkProtocolLogger(input: {
  readonly nativeEventLogger: ProviderEventLoggers.EventNdjsonLogger | undefined;
  readonly threadId: ThreadId;
  readonly providerSessionId: OrchestrationV2ProviderSession["id"];
}): ClaudeAgentSdkProtocolLogger | undefined {
  const { nativeEventLogger } = input;
  if (nativeEventLogger === undefined) {
    return undefined;
  }

  return (event) => {
    if (!shouldPersistProviderEvent("native", event)) return Effect.void;
    return nativeEventLogger
      .write(
        {
          provider: CLAUDE_PROVIDER,
          protocol: CLAUDE_AGENT_SDK_QUERY_PROTOCOL,
          kind: "protocol",
          providerSessionId: input.providerSessionId,
          event: boundProviderEventForLogging(event),
        },
        input.threadId,
      )
      .pipe(Effect.ignore);
  };
}

const encodeClaudeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeClaudeHistoryFork = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ sessionId: Schema.String, headMessageId: Schema.optionalKey(Schema.String) }),
  ),
);

const decodeClaudeHistoryMessages = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        type: Schema.String,
        uuid: Schema.String,
        isQueuedCommand: Schema.optional(Schema.Unknown),
        message: Schema.Struct({ content: Schema.Unknown, model: Schema.optional(Schema.Unknown) }),
      }),
    ),
  ),
);

const decodeClaudeSubagentMessages = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        type: Schema.String,
        parent_tool_use_id: Schema.NullOr(Schema.String),
        message: Schema.Unknown,
      }),
    ),
  ),
);

interface ClaudeHistoryMessage {
  readonly type: string;
  readonly uuid: string;
  readonly isQueuedCommand?: unknown;
  readonly message: { readonly content: unknown; readonly model?: unknown };
}

// Claude's interactive reply-on-resume removes native abort rows before querying the saved history.
function claudeMessagesBeforeTrailingAborts(messages: ReadonlyArray<ClaudeHistoryMessage>): number {
  let end = messages.length;
  let toolInterrupted = false;
  while (end > 0) {
    const message = messages[end - 1]!;
    const content = message.message.content;
    const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
    if (message.type !== "user" || !Array.isArray(blocks) || blocks.length === 0) break;
    const stop = blocks.every(
      (block: unknown) =>
        Predicate.isObject(block) &&
        block.type === "text" &&
        (block.text === "[Request interrupted by user]" ||
          block.text === "[Request interrupted by user for tool use]"),
    );
    if (stop) {
      toolInterrupted ||= blocks.some(
        (block: unknown) =>
          Predicate.isObject(block) && block.text === "[Request interrupted by user for tool use]",
      );
      end--;
      continue;
    }
    if (
      toolInterrupted &&
      blocks.every(
        (block: unknown) =>
          Predicate.isObject(block) &&
          block.type === "tool_result" &&
          block.is_error === true &&
          typeof block.content === "string" &&
          block.content.startsWith("The user doesn't want to proceed with this tool use."),
      )
    ) {
      end--;
      continue;
    }
    break;
  }
  return end;
}

// Claude Code's own resume prompt. An empty one leaves the request ending on the cut reply, which
// models without prefill reject; Claude Code then turns tool search off for the session.
const CLAUDE_RESUME_PROMPT = "Continue from where you left off.";

export function claudeResumeSessionAt(
  messages: ReadonlyArray<ClaudeHistoryMessage>,
): string | undefined {
  let end = claudeMessagesBeforeTrailingAborts(messages);
  if (end === messages.length) return undefined;
  // A steer taken mid-turn is stored only as a queued_command attachment, so the CLI cannot resume at it.
  while (end > 0 && messages[end - 1]!.isQueuedCommand === true) end--;
  return messages[end - 1]?.uuid;
}

// Each read widens until it reaches one of this process's messages; a small first tail avoids
// reading megabytes on normal turns, while one line can exceed 100 KB and a long terminal exchange
// can push them out of the narrower tails.
const CLAUDE_TRANSCRIPT_TAIL_BYTES = [
  16 * 1024,
  256 * 1024,
  2 * 1024 * 1024,
  32 * 1024 * 1024,
] as const;

// Slash command rows such as a terminal's /model; a prompt command's reply still counts.
const CLAUDE_LOCAL_COMMAND_ROW = /^<(?:command-name|command-message|local-command-[a-z]+)>/u;

function isClaudeTranscriptBookkeeping(entry: SDKAssistantMessage | SDKUserMessage): boolean {
  const content: unknown = entry.message.content;
  const opening = typeof content === "string" ? content : field(field(content, "0"), "text");
  return (
    field(entry, "isSidechain") === true ||
    field(entry, "isMeta") === true ||
    field(entry, "isCompactSummary") === true ||
    // The placeholder a failed request leaves; Claude never sends it to the model.
    field(entry.message, "model") === "<synthetic>" ||
    (typeof opening === "string" && CLAUDE_LOCAL_COMMAND_ROW.test(opening))
  );
}

/** Whether a live process missed messages a terminal `claude --resume` appended to its session.
 * Only rows after the process's own messages count. Claude flushes the file after streaming, so
 * until the latest one is in the whole file it is behind, not ahead: false. Undefined when a cut
 * tail cannot tell: none of the process's messages, or not its latest. */
function claudeTranscriptHasUnseenMessages(
  lines: ReadonlyArray<string>,
  known: { readonly uuids: ReadonlySet<string>; readonly latest: string; readonly whole: boolean },
): boolean | undefined {
  const unseen: Array<ClaudeHistoryMessage> = [];
  let anchored = false;
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index]!;
    // Behind the newest anchor only the latest message is looked for.
    if (anchored && !line.includes(known.latest)) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const uuid = field(entry, "uuid");
    if (typeof uuid !== "string" || !isClaudeTranscriptConversationLine(entry)) continue;
    if (uuid === known.latest) {
      return claudeMessagesBeforeTrailingAborts(unseen.toReversed()) > 0;
    }
    if (known.uuids.has(uuid)) {
      anchored = true;
      continue;
    }
    if (anchored || isClaudeTranscriptBookkeeping(entry)) continue;
    unseen.push({ type: entry.type, uuid, message: { content: entry.message.content } });
  }
  return anchored && known.whole ? false : undefined;
}

const claudeConfigDirOf = (
  path: Path.Path,
  environment: NodeJS.ProcessEnv,
  homeDirectory: string,
) => path.resolve(environment.CLAUDE_CONFIG_DIR ?? path.join(homeDirectory, ".claude"));

// The CLI resolves a relative CLAUDE_CONFIG_DIR in its own cwd, the server's when it has none.
const claudeConfiguredDirIn = (
  path: Path.Path,
  environment: NodeJS.ProcessEnv,
  cwd: string | null | undefined,
) => {
  const configured = environment.CLAUDE_CONFIG_DIR?.trim() ?? "";
  return configured.length === 0 ? undefined : path.resolve(cwd ?? ".", configured);
};

const claudeEnvironmentIn = (
  path: Path.Path,
  environment: NodeJS.ProcessEnv,
  cwd: string | null | undefined,
): NodeJS.ProcessEnv => {
  const configDir = claudeConfiguredDirIn(path, environment, cwd);
  return configDir === undefined ? environment : { ...environment, CLAUDE_CONFIG_DIR: configDir };
};

// The SDK reads CLAUDE_CONFIG_DIR from process.env. Read other Claude homes in the history
// worker so concurrent providers keep the server's environment.
const sharesServerClaudeHome = Effect.fnUntraced(function* (
  path: Path.Path,
  environment: NodeJS.ProcessEnv,
) {
  const homeDirectory = yield* HostProcess.HomeDirectory;
  return (
    claudeConfigDirOf(path, environment, homeDirectory) ===
    claudeConfigDirOf(path, yield* HostProcess.Environment, homeDirectory)
  );
});

const runClaudeWorker = Effect.fn("runClaudeWorker")(function* (input: {
  readonly method: "forkSession" | "getSessionMessages" | "getSubagentMessages" | "deleteSession";
  readonly sessionId: string;
  readonly options?:
    | ForkSessionOptions
    | (GetSubagentMessagesOptions & { readonly agentId: string });
  readonly environment: NodeJS.ProcessEnv;
  readonly timeout?: Duration.Input;
}) {
  const path = yield* Path.Path;
  const fromSource = import.meta.url.endsWith(".ts");
  // A single executable hosts the worker itself; it has no sibling script.
  const workerArguments = (yield* HostProcess.IsExecutable)
    ? ["__claude-history"]
    : [
        ...(fromSource ? ["--experimental-strip-types"] : []),
        yield* path.fromFileUrl(
          new URL(
            fromSource ? "../../claude-history-worker.ts" : "./claude-history-worker.mjs",
            import.meta.url,
          ),
        ),
      ];
  const executablePath = yield* HostProcess.ExecutablePath;
  const result = yield* spawnAndCollect(
    executablePath,
    ChildProcess.make(
      executablePath,
      [...workerArguments, input.method, input.sessionId, encodeClaudeJson(input.options ?? {})],
      {
        env: {
          ...claudeEnvironmentIn(path, input.environment, input.options?.dir),
          ELECTRON_RUN_AS_NODE: "1",
        },
      },
    ),
    // Complete session histories have no status-probe size limit; stderr stays bounded.
    input.method === "getSessionMessages" || input.method === "getSubagentMessages"
      ? { maxStdoutBytes: Number.POSITIVE_INFINITY }
      : undefined,
  ).pipe(Effect.timeout(input.timeout ?? "30 seconds"));
  if (result.code !== 0) {
    return yield* new ClaudeAgentSdkQueryRunnerError({
      method: input.method,
      cause: result.stderr.trim() || `Claude history worker exited with code ${result.code}.`,
    });
  }
  return result.stdout;
});

const claudeSessionLocation = (options: ForkSessionOptions) =>
  options.dir === undefined ? {} : { dir: options.dir };

// A fork its caller stops waiting for, past the deadline or interrupted, keeps running in
// `scope`, so its late transcript is deleted.
const forkClaudeSessionInWorker = (input: ClaudeAgentSdkSessionForkInput, scope: Scope.Scope) =>
  Effect.uninterruptibleMask((restore) => forkClaudeSessionInWorkerMasked(input, scope, restore));

const forkClaudeSessionInWorkerMasked = Effect.fn("forkClaudeSessionInWorker")(function* (
  input: ClaudeAgentSdkSessionForkInput,
  scope: Scope.Scope,
  restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
) {
  const forking = yield* runClaudeWorker({
    ...input,
    method: "forkSession",
    timeout: CLAUDE_LATE_SESSION_FORK_CLEANUP_DEADLINE,
  }).pipe(Effect.forkIn(scope));
  const deleteLateFork = Fiber.join(forking).pipe(
    Effect.flatMap(decodeClaudeHistoryFork),
    Effect.flatMap((late) =>
      runClaudeWorker({
        method: "deleteSession",
        sessionId: late.sessionId,
        options: claudeSessionLocation(input.options),
        environment: input.environment,
      }),
    ),
    Effect.ignore,
    Effect.forkIn(scope),
  );
  return yield* restore(
    Fiber.join(forking).pipe(
      Effect.timeoutOrElse({
        duration: CLAUDE_SESSION_FORK_DEADLINE,
        orElse: () => Effect.fail(new ClaudeSessionForkTimeoutError()),
      }),
    ),
  ).pipe(
    Effect.onError(() => deleteLateFork),
    Effect.flatMap(decodeClaudeHistoryFork),
  );
});

const CLAUDE_CAN_USE_TOOL_SHADOWED_WARNING = "CLAUDE_SDK_CAN_USE_TOOL_SHADOWED";

// query() warns when canUseTool meets bypassPermissions or bare allowedTools. Onicode installs
// canUseTool in every mode on purpose (AskUserQuestion, ask rules), so it is per-session noise.
function withoutClaudeCanUseToolShadowedWarning<A>(run: () => A): A {
  const emitWarning = process.emitWarning;
  process.emitWarning = function (this: NodeJS.Process, ...args: Parameters<typeof emitWarning>) {
    const [, options] = args;
    if (typeof options === "object" && options.code === CLAUDE_CAN_USE_TOOL_SHADOWED_WARNING) {
      return;
    }
    return Reflect.apply(emitWarning, this, args);
  } as typeof emitWarning;
  try {
    return run();
  } finally {
    process.emitWarning = emitWarning;
  }
}

export interface ClaudeAgentSdkBindings {
  readonly query?: typeof query;
  readonly forkSession?: typeof forkClaudeSession;
  readonly getSessionMessages?: typeof getSessionMessages;
  readonly deleteSession?: typeof deleteClaudeSession;
}

export const makeLayerQueryRunner = (
  sdk: ClaudeAgentSdkBindings = {},
): Layer.Layer<
  ClaudeAgentSdkQueryRunner,
  never,
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | SecureRandom.SecureRandom
  | Path.Path
  | PortScanner.PortDiscovery
  | ProviderEventLoggers.ProviderEventLoggers
> => {
  const sdkQuery = sdk.query ?? query;
  const sdkForkSession = sdk.forkSession ?? forkClaudeSession;
  const sdkGetSessionMessages = sdk.getSessionMessages ?? getSessionMessages;
  const sdkDeleteSession = sdk.deleteSession ?? deleteClaudeSession;
  return Layer.effect(
    ClaudeAgentSdkQueryRunner,
    Effect.gen(function* () {
      const random = yield* SecureRandom.SecureRandom;
      const fileSystem = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const layerScope = yield* Effect.scope;
      const { native: nativeEventLogger } = yield* ProviderEventLoggers.ProviderEventLoggers;
      const agentScope = yield* AgentScope;
      const providerProcesses = yield* ProviderProcesses.ProviderProcesses;
      const platform = yield* HostProcess.Platform;
      const runFork = Effect.runForkWith(yield* Effect.context<never>());
      // On Linux the server's spawner is the process launcher, so the CLI never forks the server.
      const launchChild = platform === "linux" ? LaunchedChild.makeLaunch(spawner) : undefined;
      const hostEnvironment = yield* HostProcess.Environment;
      const portDiscovery = yield* PortScanner.PortDiscovery;
      const processRunner = yield* ProcessRunner.make();
      const psProcessTable = processRunner
        .run({
          command: "ps",
          args: [...PROCESS_TABLE_PS_ARGS],
          env: PROCESS_TABLE_PS_ENV,
          timeout: "5 seconds",
        })
        .pipe(
          Effect.map((result) => (result.code === 0 ? parseProcessTable(result.stdout) : [])),
          Effect.orElseSucceed(() => []),
        );
      const monitor = Option.getOrUndefined(yield* Effect.serviceOption(NativeTelemetryClient));
      const nativeTable = platform === "darwin" ? monitor?.processIdentities : undefined;
      const readProcessTable =
        nativeTable === undefined
          ? psProcessTable
          : readNativeProcessTable(nativeTable, psProcessTable);
      // Without an agent scope, a job that left the CLI's group escapes the group kill and is
      // re-parented once the CLI exits. So the CLI's tree is recorded while it runs, and what is
      // still the same process (pid and start time) is stopped after it exits.
      const descendantPoll = makeSharedProcessDescendantPoll(readProcessTable, runFork);
      /** Which rows still carry `marker` (`NAME=value`) in their launch environment. */
      const withMarker = (rows: ReadonlyArray<ProcessTableRow>, marker: string) => {
        if (rows.length === 0) return Effect.succeed([]);
        if (platform === "linux") {
          return Effect.forEach(
            rows,
            (row) =>
              fileSystem.readFileString(`/proc/${row.pid}/environ`).pipe(
                Effect.map((environ) => (environ.split("\0").includes(marker) ? [row] : [])),
                Effect.orElseSucceed(() => []),
              ),
            { concurrency: 16 },
          ).pipe(Effect.map((marked) => marked.flat()));
        }
        // macOS `ps -E` appends each process's launch environment to its argv with spaces.
        return processRunner
          .run({
            command: "ps",
            args: ["-E", "-ww", "-o", "pid=,command=", "-p", rows.map((row) => row.pid).join(",")],
            timeout: "5 seconds",
            maxOutputBytes: 8 * 1024 * 1024,
          })
          .pipe(
            Effect.flatMap((result) =>
              selectMarkedMacOsDescendants(rows, result.stdout, marker, (pids) =>
                processRunner
                  .run({
                    command: "ps",
                    args: ["-ww", "-o", "pid=,comm=", "-p", pids.join(",")],
                    timeout: "5 seconds",
                  })
                  // `ps -p` exits 1 when any pid has exited but still lists the rest.
                  .pipe(
                    Effect.map((comm) => comm.stdout),
                    Effect.orElseSucceed(() => ""),
                  ),
              ),
            ),
            Effect.orElseSucceed(() => []),
          );
      };
      const trackDescendants = (cliPid: number, marker: string) => {
        // A detached job (`nohup … &`) can leave the tree before a poll sees it and sit in its dead
        // shell's group, so what started since the CLI is also checked for the CLI's marker.
        const tracker = descendantPoll.track(cliPid, undefined, (startedSince) =>
          withMarker(startedSince, marker),
        );
        let turnRunning = false;
        // Background agents, shells and workflows keep starting jobs after the turn's result.
        let backgroundRunning = false;
        const work = () => {
          turnRunning = true;
          tracker.work();
        };
        work();
        return {
          ...tracker,
          work,
          settle: Effect.suspend(() => {
            turnRunning = false;
            return backgroundRunning
              ? tracker.refresh.pipe(Effect.andThen(Effect.sync(tracker.watch)))
              : tracker.settle;
          }),
          background: (running: boolean | undefined) =>
            Effect.suspend(() => {
              if (running === undefined) return Effect.void;
              const wasRunning = backgroundRunning;
              backgroundRunning = running;
              if (turnRunning) return Effect.void;
              if (running) return Effect.sync(tracker.watch);
              return wasRunning ? tracker.settle : Effect.void;
            }),
        };
      };

      // The open span below is the tracing boundary for both attempts.
      const openQuery = Effect.fnUntraced(function* (input: ClaudeAgentSdkQueryOpenInput) {
        const protocolLogger = makeClaudeAgentSdkProtocolLogger({
          nativeEventLogger,
          threadId: input.threadId,
          providerSessionId: input.providerSessionId,
        });
        const logProtocolEvent = (event: ClaudeAgentSdkProtocolLogEvent) =>
          protocolLogger === undefined ? Effect.void : protocolLogger(event);
        // A failed open shuts down its queue before retrying, so the old CLI cannot take the prompt.
        const promptQueue = yield* Queue.unbounded<SDKUserMessage>();
        const prompt = Stream.fromQueue(promptQueue).pipe(
          Stream.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause) ? Stream.empty : Stream.failCause(cause),
          ),
          Stream.toAsyncIterable,
        );
        // Send MCP credentials over stdin to keep them out of SDK argv and inherited command environments.
        const { mcpServers, ...sdkOptions } = input.options;
        // Jobs the agent starts inherit the thread, so port discovery can attribute their servers.
        let resumeSessionAt = sdkOptions.resumeSessionAt;
        if (input.resume && sdkOptions.resume !== undefined) {
          const workerEnvironment =
            input.transcriptHome === undefined
              ? (sdkOptions.env ?? hostEnvironment)
              : { ...(sdkOptions.env ?? hostEnvironment), CLAUDE_CONFIG_DIR: input.transcriptHome };
          const messages = yield* runClaudeWorker({
            method: "getSessionMessages",
            sessionId: sdkOptions.resume,
            options: sdkOptions.cwd === undefined ? {} : { dir: sdkOptions.cwd },
            environment: workerEnvironment,
          }).pipe(
            Effect.flatMap(decodeClaudeHistoryMessages),
            Effect.mapError((cause) => queryRunnerError(cause, "getSessionMessages")),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provideService(Path.Path, path),
          );
          const boundary =
            resumeSessionAt === undefined
              ? messages.length
              : messages.findIndex((message) => message.uuid === resumeSessionAt) + 1;
          resumeSessionAt = claudeResumeSessionAt(messages.slice(0, boundary)) ?? resumeSessionAt;
        }
        const queryOptions = {
          ...sdkOptions,
          ...(resumeSessionAt === undefined ? {} : { resumeSessionAt }),
          env: {
            ...(sdkOptions.env ?? hostEnvironment),
            // The empty resume message continues an interrupted turn by itself; a CLI re-run of it
            // ran first as a turn of its own for most tails (2.1.330). "0" also overrides a value
            // inherited from the host or instance environment.
            CLAUDE_CODE_RESUME_INTERRUPTED_TURN: "0",
            [PortScanner.AGENT_THREAD_ENV]: input.threadId,
            // Claude keys task lists by session, so /clear would start an empty one.
            CLAUDE_CODE_TASK_LIST_ID: claudeTaskListId(
              sdkOptions.env ?? hostEnvironment,
              input.threadId,
            ),
          },
        };
        // On Linux the SDK can prepend a scope wrapper only to native binaries (scripts run through
        // node); on Windows `agentScope.wrap` only allocates a job unit without rewriting the command.
        const binaryPath = queryOptions.pathToClaudeCodeExecutable;
        const shouldWrap =
          platform === "win32" ||
          (binaryPath !== undefined &&
            !CLAUDE_SCRIPT_EXTENSIONS.some((ext) => binaryPath.toLowerCase().endsWith(ext)));
        const launch = shouldWrap
          ? yield* agentScope.wrap({
              command: binaryPath ?? "claude",
              args: [],
              name: "claude",
              threadId: input.untracked ? undefined : input.threadId,
              env: queryOptions.env,
            })
          : undefined;
        const options =
          platform === "win32" || launch === undefined || launch.args.length === 0
            ? queryOptions
            : {
                ...queryOptions,
                pathToClaudeCodeExecutable: launch.command,
                executableArgs: [...launch.args, ...(queryOptions.executableArgs ?? [])],
              };
        const unit = launch?.unit;
        const stopScope =
          unit === undefined ? undefined : () => void runFork(agentScope.stop(unit));
        // Only a CLI that fails before its first message explains itself on
        // stderr. The known root refusal becomes a curated failure; any other
        // stderr can hold private text, so it stays out of turn failures.
        let stderrTail = "";
        let stderrClosed: Promise<void> = Promise.resolve();
        let answered = false;
        let conversationMissing = false;
        const appendStderr = (text: string) => {
          if (answered) return;
          stderrTail = (stderrTail + text).slice(-CLAUDE_STDERR_TAIL_LENGTH);
        };
        let descendants: ReturnType<typeof trackDescendants> | undefined;
        const spawnProcess =
          options.spawnClaudeCodeProcess ??
          ((spawnOptions: ClaudeSpawnOptions): ClaudeSpawnedProcess => {
            if (platform !== "win32") {
              // Node can report "exit" before it has read the stderr the CLI wrote.
              let stderrDone = () => {};
              stderrClosed = new Promise((resolve) => (stderrDone = resolve));
              const cliId = NodeCrypto.randomUUID();
              const child = spawnClaudeProcessGroup(
                unit === undefined
                  ? {
                      ...spawnOptions,
                      env: { ...spawnOptions.env, [CLAUDE_CLI_MARKER_ENV]: cliId },
                    }
                  : spawnOptions,
                stopScope,
                appendStderr,
                stderrDone,
                providerProcesses.register,
                launchChild,
              );
              if (unit === undefined) {
                const track = (pid: number) => {
                  const unregister = agentScope.processes?.register(
                    pid,
                    "claude",
                    input.untracked ? undefined : input.threadId,
                  );
                  if (unregister) child.once("exit", unregister);
                  const tracker = trackDescendants(pid, `${CLAUDE_CLI_MARKER_ENV}=${cliId}`);
                  child.once("exit", () => runFork(tracker.stop));
                  descendants = tracker;
                };
                if (child.pid !== undefined) track(child.pid);
                else child.once("spawn", () => child.pid !== undefined && track(child.pid));
              }
              return child;
            }
            const child = SpawnWorker.spawnPiped(spawnOptions.command, spawnOptions.args, {
              cwd: spawnOptions.cwd,
              env: spawnOptions.env,
              signal: spawnOptions.signal,
              windowsHide: true,
            });
            child.setMaxListeners(20);
            if (unit !== undefined) {
              // The job holds what the CLI starts, including work whose shell has exited.
              // Serialize stop behind hold so an exit right after spawn cannot outrun hold.
              let holdFiber: Fiber.Fiber<void> | undefined;
              let stopped = false;
              const hold = (pid: number) => {
                if (stopped) {
                  runFork(agentScope.hold(unit, pid));
                  return;
                }
                holdFiber = runFork(agentScope.hold(unit, pid));
              };
              const stop = () => {
                if (stopped) return;
                stopped = true;
                runFork(
                  holdFiber === undefined
                    ? agentScope.stop(unit)
                    : Fiber.await(holdFiber).pipe(Effect.andThen(agentScope.stop(unit))),
                );
              };
              if (child.pid !== undefined) hold(child.pid);
              else child.once("spawn", () => child.pid !== undefined && hold(child.pid));
              if (child.exitCode !== null || child.signalCode != null) stop();
              else child.once("exit", stop);
            }
            child.stderr.setEncoding("utf8").on("data", (chunk: string) => options.stderr?.(chunk));
            return child;
          });
        let spawnedProcess: ClaudeSpawnedProcess | undefined;
        let processExited = false;
        let processExit: Promise<void> | undefined;
        const spawnClaudeCodeProcess = (spawnOptions: ClaudeSpawnOptions) => {
          const child = spawnProcess(spawnOptions);
          spawnedProcess = child;
          // A spawn that fails emits only "error".
          const releaseAgent = portDiscovery.trackAgent();
          child.on("error", releaseAgent);
          processExited = child.exitCode !== null || child.signalCode != null;
          processExit = new Promise<void>((resolve) => {
            if (processExited) {
              releaseAgent();
              resolve();
            } else
              child.once("exit", () => {
                releaseAgent();
                processExited = true;
                resolve();
              });
          });
          return child;
        };
        const queryRuntime = yield* Effect.uninterruptibleMask((restore) =>
          Effect.try({
            try: () =>
              withoutClaudeCanUseToolShadowedWarning(() =>
                sdkQuery({
                  prompt,
                  options: { ...options, spawnClaudeCodeProcess },
                }),
              ),
            catch: (cause) => queryRunnerError(cause, "query"),
          }).pipe(
            Effect.tap((queryRuntime) =>
              restore(
                Effect.gen(function* () {
                  if (mcpServers !== undefined) {
                    const timedOut = (phase: ClaudeMcpRegistrationTimeoutError["phase"]) => () =>
                      Effect.logWarning("orchestration-v2.claude-mcp-registration-timeout", {
                        threadId: input.threadId,
                        providerSessionId: input.providerSessionId,
                        phase,
                      }).pipe(
                        Effect.andThen(
                          Effect.fail(
                            queryRunnerError(
                              new ClaudeMcpRegistrationTimeoutError({ phase }),
                              phase,
                            ),
                          ),
                        ),
                      );
                    // The SDK leaves query() boot unbounded, and it takes about a minute on a host
                    // with CPUs 12x oversubscribed, so it gets its own, longer deadline.
                    yield* Effect.promise(() =>
                      queryRuntime.initializationResult().catch(() => undefined),
                    ).pipe(
                      Effect.timeoutOrElse({
                        duration: CLAUDE_BOOT_TIMEOUT,
                        orElse: timedOut("initialize"),
                      }),
                    );
                    const onStartupPhase = input.onStartupPhase ?? (() => Effect.void);
                    yield* onStartupPhase("mcp");
                    // Errors and mcp_status can echo headers; log only server names.
                    const failed = yield* Effect.tryPromise({
                      try: () => queryRuntime.setMcpServers(mcpServers),
                      catch: (cause) => queryRunnerError(cause, "setMcpServers"),
                    }).pipe(
                      Effect.map((result) => Object.keys(result.errors)),
                      Effect.orElseSucceed(() => Object.keys(mcpServers)),
                      Effect.timeoutOrElse({
                        duration: CLAUDE_MCP_REGISTRATION_TIMEOUT,
                        orElse: timedOut("setMcpServers"),
                      }),
                      // A timed-out registration reopens the CLI, which boots before it registers again.
                      Effect.ensuring(Effect.suspend(() => onStartupPhase(undefined))),
                    );
                    if (failed.length > 0) {
                      yield* Effect.logWarning("orchestration-v2.claude-mcp-servers-unavailable", {
                        threadId: input.threadId,
                        servers: failed,
                      });
                    }
                  }
                  yield* logProtocolEvent({
                    direction: "outgoing",
                    stage: "decoded",
                    payload: {
                      type: "query.open",
                      options: loggedClaudeQueryOptions(input.options),
                    },
                  });
                }),
              ).pipe(
                Effect.onError(() =>
                  Queue.shutdown(promptQueue).pipe(
                    // SDK disposal can return before process exit; await the owned child's exit before retrying.
                    Effect.andThen(
                      Effect.tryPromise({
                        try: async () => {
                          if (spawnedProcess !== undefined && !processExited) {
                            spawnedProcess.kill("SIGKILL");
                          }
                          await processExit;
                        },
                        catch: (cause) => queryRunnerError(cause, "close"),
                      }).pipe(Effect.timeout("10 seconds")),
                    ),
                    Effect.ensuring(
                      Effect.tryPromise({
                        try: () => queryRuntime[Symbol.asyncDispose](),
                        catch: (cause) => queryRunnerError(cause, "close"),
                      }).pipe(Effect.orDie),
                    ),
                    Effect.orDie,
                  ),
                ),
              ),
            ),
          ),
        );

        return {
          messages: Stream.fromAsyncIterable(
            claudeQueryMessages(queryRuntime),
            (cause) => cause,
          ).pipe(
            Stream.catch((cause) =>
              Stream.fromEffect(
                Effect.gen(function* () {
                  if (!answered) {
                    yield* Effect.promise(() => stderrClosed).pipe(
                      Effect.timeoutOption(CLAUDE_STDERR_DRAIN_TIMEOUT),
                    );
                  }
                  const refusedRoot = !answered && stderrTail.includes(CLAUDE_ROOT_REFUSAL);
                  const startupExit = answered ? undefined : claudeProcessExit(cause);
                  if (startupExit !== undefined) {
                    // The turn failure omits this output, so the log is the only place it is kept.
                    yield* Effect.logWarning("orchestration-v2.claude-startup-exit", {
                      threadId: input.threadId,
                      status: startupExit.status,
                      stderr: stderrTail,
                    });
                  }
                  return yield* queryRunnerError(
                    refusedRoot
                      ? new ClaudeCodeRootRefusalError({ cause })
                      : conversationMissing ||
                          (!answered && stderrTail.includes(CLAUDE_CONVERSATION_NOT_FOUND))
                        ? new ClaudeConversationNotFoundError({ cause })
                        : startupExit !== undefined
                          ? new ClaudeCodeStartupExitError({
                              status: startupExit.status,
                              guidance: providerProcessExitGuidance(stderrTail),
                              cause,
                            })
                          : cause,
                    "fromAsyncIterable",
                  );
                }),
              ),
            ),
            Stream.tap((message) =>
              Effect.sync(() => {
                answered = true;
                if (isClaudeConversationNotFoundResult(message)) {
                  conversationMissing = true;
                }
              }),
            ),
            // The result waits for the turn's last tree read, so a session closed on it keeps that job.
            Stream.tap((message) =>
              descendants === undefined
                ? Effect.void
                : message.type === "result"
                  ? descendants.settle
                  : message.type === "assistant"
                    ? Effect.sync(descendants.work)
                    : isClaudeBackgroundTasksChangedMessage(message)
                      ? descendants.background(claudeBackgroundTaskRosterIsLive(message))
                      : Effect.void,
            ),
            Stream.tap((message) =>
              logProtocolEvent({
                direction: "incoming",
                stage: "decoded",
                payload: message,
              }),
            ),
          ),
          offer: (message, onQueued) =>
            Effect.uninterruptibleMask((restore) =>
              restore(Queue.offer(promptQueue, message)).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    descendants?.work();
                    onQueued?.();
                  }),
                ),
              ),
            ).pipe(
              Effect.asVoid,
              Effect.tap(() =>
                logProtocolEvent({
                  direction: "outgoing",
                  stage: "decoded",
                  payload: {
                    type: "prompt.offer",
                    message,
                  },
                }),
              ),
            ),
          setModel: (model) =>
            Effect.tryPromise({
              try: () => queryRuntime.setModel(model),
              catch: (cause) => queryRunnerError(cause, "setModel"),
            }).pipe(
              Effect.tap(() =>
                logProtocolEvent({
                  direction: "outgoing",
                  stage: "decoded",
                  payload: {
                    type: "query.set_model",
                    model,
                  },
                }),
              ),
            ),
          applyFlagSettings: (settings) =>
            Effect.tryPromise({
              try: () => queryRuntime.applyFlagSettings(settings),
              catch: (cause) => queryRunnerError(cause, "applyFlagSettings"),
            }).pipe(
              Effect.tap(() =>
                logProtocolEvent({
                  direction: "outgoing",
                  stage: "decoded",
                  payload: {
                    type: "query.apply_flag_settings",
                    settings,
                  },
                }),
              ),
            ),
          setPermissionMode: (mode) =>
            Effect.tryPromise({
              try: () => queryRuntime.setPermissionMode(mode),
              catch: (cause) => queryRunnerError(cause, "setPermissionMode"),
            }).pipe(
              Effect.map((response) => response?.mode),
              Effect.tap(() =>
                logProtocolEvent({
                  direction: "outgoing",
                  stage: "decoded",
                  payload: {
                    type: "query.set_permission_mode",
                    mode,
                  },
                }),
              ),
            ),
          renameSession: (title) =>
            Effect.tryPromise({
              try: () =>
                sendClaudeControlRequest(queryRuntime, {
                  subtype: "rename_session",
                  title,
                  source: "host",
                }),
              catch: (cause) => queryRunnerError(cause, "renameSession"),
            }).pipe(
              Effect.asVoid,
              Effect.tap(() =>
                logProtocolEvent({
                  direction: "outgoing",
                  stage: "decoded",
                  payload: {
                    type: "query.rename_session",
                    title,
                  },
                }),
              ),
            ),
          draftActivity: Effect.tryPromise({
            try: () => sendClaudeControlRequest(queryRuntime, { subtype: "prompt_draft_activity" }),
            catch: (cause) => queryRunnerError(cause, "draftActivity"),
          }).pipe(Effect.asVoid),
          stopTask: (taskId) =>
            Effect.tryPromise({
              try: () => queryRuntime.stopTask(taskId),
              catch: (cause) => queryRunnerError(cause, "stopTask"),
            }).pipe(
              Effect.tap(() =>
                logProtocolEvent({
                  direction: "outgoing",
                  stage: "decoded",
                  payload: { type: "query.stop_task", taskId },
                }),
              ),
            ),
          backgroundTasks: (toolUseId) =>
            Effect.tryPromise({
              try: () => queryRuntime.backgroundTasks(toolUseId),
              catch: (cause) => queryRunnerError(cause, "backgroundTasks"),
            }).pipe(
              Effect.tap(() =>
                logProtocolEvent({
                  direction: "outgoing",
                  stage: "decoded",
                  payload: { type: "query.background_tasks", toolUseId },
                }),
              ),
            ),
          cancelQueuedMessage: (uuid) =>
            Effect.tryPromise({
              try: () =>
                sendClaudeControlRequest(queryRuntime, {
                  subtype: "cancel_async_message",
                  message_uuid: uuid,
                }),
              catch: (cause) => queryRunnerError(cause, "cancelQueuedMessage"),
            }).pipe(
              Effect.flatMap((reply) =>
                Predicate.isObject(reply) && typeof reply.cancelled === "boolean"
                  ? Effect.succeed(reply.cancelled)
                  : Effect.fail(
                      queryRunnerError(
                        new Error("Claude answered a queued message cancel without a verdict."),
                        "cancelQueuedMessage",
                      ),
                    ),
              ),
              Effect.tap((cancelled) =>
                logProtocolEvent({
                  direction: "outgoing",
                  stage: "decoded",
                  payload: { type: "query.cancel_queued_message", uuid, cancelled },
                }),
              ),
            ),
          mcpServerStatus: Effect.tryPromise({
            try: () => queryRuntime.mcpServerStatus(),
            catch: (cause) => queryRunnerError(cause, "mcpServerStatus"),
          }),
          mcpAuthenticate: (server) =>
            Effect.tryPromise({
              try: () =>
                sendClaudeControlRequest(queryRuntime, {
                  subtype: "mcp_authenticate",
                  serverName: server,
                }),
              catch: (cause) => queryRunnerError(cause, "mcpAuthenticate"),
            }).pipe(
              Effect.flatMap(decodeClaudeMcpAuthenticateReply),
              Effect.map((reply) =>
                reply.requiresUserAction === true && reply.authUrl !== undefined
                  ? reply.authUrl
                  : null,
              ),
              Effect.mapError((cause) => queryRunnerError(cause, "mcpAuthenticate")),
            ),
          mcpSubmitOAuthCallbackUrl: ({ server, callbackUrl }) =>
            Effect.tryPromise({
              try: () =>
                sendClaudeControlRequest(queryRuntime, {
                  subtype: "mcp_oauth_callback_url",
                  serverName: server,
                  callbackUrl,
                }),
              catch: (cause) => queryRunnerError(cause, "mcpSubmitOAuthCallbackUrl"),
            }).pipe(Effect.asVoid),
          reconnectMcpServer: (server) =>
            Effect.tryPromise({
              try: () => queryRuntime.reconnectMcpServer(server),
              catch: (cause) => queryRunnerError(cause, "reconnectMcpServer"),
            }),
          getContextUsage: Effect.tryPromise({
            try: () => queryRuntime.getContextUsage({ detail: "full" }),
            catch: (cause) => queryRunnerError(cause, "getContextUsage"),
          }),
          sessionDialog: (subtype) =>
            Effect.tryPromise({
              try: () => sendClaudeControlRequest(queryRuntime, { subtype }),
              catch: (cause) => queryRunnerError(cause, subtype),
            }),
          initializationResult: Effect.tryPromise({
            try: () => queryRuntime.initializationResult(),
            catch: (cause) => queryRunnerError(cause, "initializationResult"),
          }),
          reloadOutputStyles: Effect.tryPromise({
            try: () => queryRuntime.reloadOutputStyles(),
            catch: (cause) => queryRunnerError(cause, "reloadOutputStyles"),
          }).pipe(Effect.map((reply) => reply.available_output_styles)),
          toggleMcpServer: (server, enabled) =>
            Effect.tryPromise({
              try: () => queryRuntime.toggleMcpServer(server, enabled),
              catch: (cause) => queryRunnerError(cause, "toggleMcpServer"),
            }),
          clearMcpServerAuth: (server) =>
            Effect.tryPromise({
              try: () =>
                sendClaudeControlRequest(queryRuntime, {
                  subtype: "mcp_clear_auth",
                  serverName: server,
                }),
              catch: (cause) => queryRunnerError(cause, "clearMcpServerAuth"),
            }).pipe(Effect.asVoid),
          // getSettings exists at runtime but is missing from the SDK's Query type. Only let
          // Onicode prepare a paid summary after disabling Claude's own precompute for this query.
          claimBackgroundCompaction: yield* Effect.cached(
            Effect.tryPromise({
              try: async () => {
                const { getSettings } = queryRuntime as {
                  getSettings?: () => Promise<{ effective: ClaudeSdkSettings }>;
                };
                if (!getSettings) return false;
                const { effective } = await getSettings.call(queryRuntime);
                if (effective.precomputeCompactionEnabled === false) return false;
                await queryRuntime.applyFlagSettings({ precomputeCompactionEnabled: false });
                return (
                  (await getSettings.call(queryRuntime)).effective.precomputeCompactionEnabled ===
                  false
                );
              },
              catch: (cause) => queryRunnerError(cause, "getSettings"),
            }).pipe(
              Effect.timeout("5 seconds"),
              Effect.orElseSucceed(() => false),
            ),
          ),
          // The summary answers from the last response and local estimates, without API calls.
          autoCompactThreshold: Effect.tryPromise({
            try: () => queryRuntime.getContextUsage({ detail: "summary" }),
            catch: (cause) => queryRunnerError(cause, "getContextUsage"),
          }).pipe(
            Effect.map((usage) =>
              usage.isAutoCompactEnabled ? usage.autoCompactThreshold : undefined,
            ),
          ),
          interrupt: Effect.tryPromise({
            try: () => queryRuntime.interrupt(),
            catch: (cause) => queryRunnerError(cause, "interrupt"),
          }).pipe(
            Effect.tap(() =>
              logProtocolEvent({
                direction: "outgoing",
                stage: "decoded",
                payload: {
                  type: "query.interrupt",
                },
              }),
            ),
          ),
          // A job started since the last poll is recorded before the CLI is told to exit.
          close: Effect.suspend(() =>
            processExited || descendants === undefined ? Effect.void : descendants.refresh,
          ).pipe(
            Effect.andThen(Queue.shutdown(promptQueue)),
            Effect.andThen(closeClaudeQuery(queryRuntime)),
            Effect.tap(() =>
              logProtocolEvent({
                direction: "outgoing",
                stage: "decoded",
                payload: {
                  type: "query.close",
                },
              }),
            ),
          ),
          forceKill: Effect.try({
            try: () => {
              if (spawnedProcess !== undefined && !processExited) {
                spawnedProcess.kill("SIGKILL");
              }
            },
            catch: (cause) => queryRunnerError(cause, "forceKill"),
          }).pipe(
            Effect.tap(() =>
              logProtocolEvent({
                direction: "outgoing",
                stage: "decoded",
                payload: {
                  type: "query.force_kill",
                },
              }),
            ),
          ),
          exited: Effect.promise(() => processExit ?? Promise.resolve()),
        } satisfies ClaudeAgentSdkQuerySession;
      });

      const readSubagentMessages = Effect.fnUntraced(function* (
        input: ClaudeAgentSdkSubagentLookupInput,
        limit?: number,
      ) {
        const options = {
          ...(input.dir === null ? {} : { dir: input.dir }),
          ...(limit === undefined ? {} : { limit }),
        };
        const environment = claudeEnvironmentIn(path, input.environment, input.dir);
        if (yield* sharesServerClaudeHome(path, environment)) {
          return yield* Effect.tryPromise({
            try: () => getSubagentMessages(input.sessionId, input.agentId, options),
            catch: (cause) => queryRunnerError(cause, "getSubagentMessages"),
          });
        }
        return yield* runClaudeWorker({
          method: "getSubagentMessages",
          sessionId: input.sessionId,
          options: { ...options, agentId: input.agentId },
          environment,
        }).pipe(
          Effect.flatMap(decodeClaudeSubagentMessages),
          Effect.mapError((cause) => queryRunnerError(cause, "getSubagentMessages")),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(Path.Path, path),
        );
      });

      return ClaudeAgentSdkQueryRunner.of({
        allocateSessionId: random.uuidV4(),
        open: Effect.fn("ClaudeAgentSdkQueryRunner.open")(function* (
          input: ClaudeAgentSdkQueryOpenInput,
        ) {
          // A fresh ID may already have a transcript, so a fresh session retries under a new ID;
          // the adapter adopts it from the init message, as it does after /clear.
          const reopen = Effect.fnUntraced(function* (retry: ClaudeAgentSdkQueryOpenInput) {
            const { resume, ...options } = retry.options;
            if (resume !== undefined) return yield* openQuery(retry);
            const sessionId = yield* random.uuidV4();
            return yield* openQuery({ ...retry, options: { ...options, sessionId } });
          });
          const servers = input.options.mcpServers ?? {};
          const userServers = Object.keys(servers).filter((name) => name !== CLAUDE_ONI_MCP_SERVER);
          // Claude answers no request while it retries one server's connect, so which server
          // held registration twice is unknown; the last reopen keeps only Onicode's own server.
          const withoutUserServers = reopen({
            ...input,
            options: {
              ...input.options,
              mcpServers: Object.fromEntries(
                Object.entries(servers).filter(([name]) => name === CLAUDE_ONI_MCP_SERVER),
              ),
            },
          }).pipe(
            Effect.map((session): ClaudeAgentSdkQuerySession => ({
              ...session,
              unavailableMcpServers: userServers,
            })),
          );
          return yield* openQuery(input).pipe(
            Effect.catchIf(
              (error) => isClaudeMcpRegistrationTimeoutError(error.cause),
              () =>
                reopen(input).pipe(
                  Effect.catchIf(
                    (error) =>
                      userServers.length > 0 &&
                      isClaudeMcpRegistrationTimeoutError(error.cause) &&
                      error.cause.phase === "setMcpServers",
                    () => withoutUserServers,
                  ),
                ),
            ),
          );
        }),
        forkSession: Effect.fn("ClaudeAgentSdkQueryRunner.forkSession")(function* (
          input: ClaudeAgentSdkSessionForkInput,
        ) {
          const protocolLogger = makeClaudeAgentSdkProtocolLogger({
            nativeEventLogger,
            threadId: input.threadId,
            providerSessionId: input.providerSessionId,
          });
          const logProtocolEvent = (event: ClaudeAgentSdkProtocolLogEvent) =>
            protocolLogger === undefined ? Effect.void : protocolLogger(event);
          yield* logProtocolEvent({
            direction: "outgoing",
            stage: "decoded",
            payload: {
              type: "session.fork",
              sessionId: input.sessionId,
              options: input.options,
            },
          });
          const usesHostConfig = yield* sharesServerClaudeHome(path, input.environment);
          const fork: Effect.Effect<
            ForkSessionResult & { readonly headMessageId?: string },
            ClaudeAgentSdkQueryRunnerError
          > = usesHostConfig
            ? Effect.uninterruptibleMask((restore) => {
                const forking = sdkForkSession(input.sessionId, input.options);
                const deleteLateFork = Effect.tryPromise({
                  try: async () => {
                    const late = await forking;
                    await sdkDeleteSession(late.sessionId, claudeSessionLocation(input.options));
                  },
                  catch: (cause) => queryRunnerError(cause, "deleteSession"),
                }).pipe(
                  Effect.timeout(CLAUDE_LATE_SESSION_FORK_CLEANUP_DEADLINE),
                  Effect.ignore,
                  Effect.forkIn(layerScope),
                );
                return restore(
                  Effect.tryPromise({
                    try: () => forking,
                    catch: (cause) => queryRunnerError(cause, "forkSession"),
                  }).pipe(
                    Effect.timeoutOrElse({
                      duration: CLAUDE_SESSION_FORK_DEADLINE,
                      orElse: () =>
                        Effect.fail(
                          queryRunnerError(new ClaudeSessionForkTimeoutError(), "forkSession"),
                        ),
                    }),
                  ),
                ).pipe(
                  // The SDK's file work cannot be cancelled, so a fork the caller stops waiting
                  // for, past the deadline or interrupted, has its late transcript deleted.
                  Effect.onError(() => deleteLateFork),
                );
              })
            : forkClaudeSessionInWorker(input, layerScope).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                Effect.provideService(Path.Path, path),
                Effect.mapError((cause) => queryRunnerError(cause, "forkSession")),
              );
          const location = claudeSessionLocation(input.options);
          const deleteFork = (sessionId: string) =>
            (usesHostConfig
              ? Effect.tryPromise({
                  try: () => sdkDeleteSession(sessionId, location),
                  catch: (cause) => queryRunnerError(cause, "deleteSession"),
                })
              : runClaudeWorker({
                  method: "deleteSession",
                  sessionId,
                  options: location,
                  environment: input.environment,
                }).pipe(
                  Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                  Effect.provideService(Path.Path, path),
                )
            ).pipe(
              Effect.timeout(CLAUDE_LATE_SESSION_FORK_CLEANUP_DEADLINE),
              Effect.ignore,
              Effect.forkIn(layerScope),
            );
          const finishFork = Effect.fnUntraced(function* (
            result: ForkSessionResult & { readonly headMessageId?: string },
          ) {
            yield* logProtocolEvent({
              direction: "incoming",
              stage: "decoded",
              payload: {
                type: "session.forked",
                sessionId: result.sessionId,
              },
            });
            // The SDK remaps copied UUIDs. Capture the inherited head before the
            // fork's first run appends messages.
            const headMessageId = usesHostConfig
              ? yield* Effect.tryPromise({
                  try: () => sdkGetSessionMessages(result.sessionId, location),
                  catch: (cause) => queryRunnerError(cause, "getSessionMessages"),
                }).pipe(
                  Effect.timeout(CLAUDE_SESSION_FORK_DEADLINE),
                  Effect.map((messages) => messages.at(-1)?.uuid),
                  Effect.orElseSucceed(() => undefined),
                )
              : result.headMessageId;
            return headMessageId === undefined ? result : { ...result, headMessageId };
          });
          // A caller that stops waiting once the fork exists never learns its id, so it is deleted.
          return yield* Effect.uninterruptibleMask((restore) =>
            restore(fork).pipe(
              Effect.flatMap((result) =>
                restore(finishFork(result)).pipe(
                  Effect.onError(() => deleteFork(result.sessionId)),
                ),
              ),
            ),
          );
        }),
        subagentLaunchToolUseId: Effect.fn("ClaudeAgentSdkQueryRunner.subagentLaunchToolUseId")(
          function* (input: ClaudeAgentSdkSubagentLookupInput) {
            const protocolLogger = makeClaudeAgentSdkProtocolLogger({
              nativeEventLogger,
              threadId: input.threadId,
              providerSessionId: input.providerSessionId,
            });
            const logProtocolEvent = (event: ClaudeAgentSdkProtocolLogEvent) =>
              protocolLogger === undefined ? Effect.void : protocolLogger(event);
            yield* logProtocolEvent({
              direction: "outgoing",
              stage: "decoded",
              payload: {
                type: "subagent.lookup",
                sessionId: input.sessionId,
                agentId: input.agentId,
              },
            });
            const messages = yield* readSubagentMessages(input, 1);
            const toolUseId = messages[0]?.parent_tool_use_id ?? null;
            yield* logProtocolEvent({
              direction: "incoming",
              stage: "decoded",
              payload: { type: "subagent.found", toolUseId },
            });
            return toolUseId;
          },
        ),
        subagentModel: Effect.fn("ClaudeAgentSdkQueryRunner.subagentModel")(function* (
          input: ClaudeAgentSdkSubagentLookupInput,
        ) {
          const messages = yield* readSubagentMessages(input);
          return (
            messages
              .toReversed()
              .flatMap((message) =>
                message.type === "assistant" ? [text(field(message.message, "model"))] : [],
              )
              .find((model) => model !== undefined) ?? null
          );
        }),
        assertComplete: Effect.void,
      });
    }),
  );
};

export const layerQueryRunner = makeLayerQueryRunner();

type ClaudeFlagSettings = Parameters<ClaudeQuery["applyFlagSettings"]>[0];

/** Thinking requires a new process. Clearing effort also requires one to reload user settings instead of model defaults. */
function canApplyClaudeSelectionLive(
  live: CompiledClaudeModelSelection,
  next: CompiledClaudeModelSelection,
): boolean {
  return (
    live.settings.alwaysThinkingEnabled === next.settings.alwaysThinkingEnabled &&
    (next.effort !== undefined || live.effort === undefined) &&
    live.pinnedAlias === next.pinnedAlias
  );
}

function claudeLiveSelectionFlagSettings(
  selection: CompiledClaudeModelSelection,
): ClaudeFlagSettings {
  return {
    ...(selection.effort === undefined ? {} : { effortLevel: selection.effort as EffortLevel }),
    fastMode: selection.settings.fastMode ?? null,
    ultracode: selection.settings.ultracode ?? null,
  };
}

// A delegated child is its own SDK session, so Claude Code gives it the main-conversation cache
// TTL. When the user sets Claude's subagentPromptCacheTtl, the child follows it like a native
// subagent would. A resumed session's first request otherwise goes out before its MCP servers
// connect, and Claude Code tells the agent they disconnected. Explicit instance values still win.
export function claudeQueryEnvironment(
  environment: NodeJS.ProcessEnv,
  appThread: Pick<OrchestrationV2AppThread, "lineage">,
  subagentPromptCacheTtl: "5m" | "1h" | undefined,
  resume = false,
): NodeJS.ProcessEnv {
  const promptCacheTtl =
    appThread.lineage.relationshipToParent === "subagent" &&
    subagentPromptCacheTtl !== undefined &&
    environment.CLAUDE_CODE_PROMPT_CACHE_TTL === undefined
      ? subagentPromptCacheTtl
      : undefined;
  const blockingMcpConnect = resume && environment.MCP_CONNECTION_NONBLOCKING === undefined;
  if (promptCacheTtl === undefined && !blockingMcpConnect) {
    return environment;
  }
  return {
    ...environment,
    ...(promptCacheTtl === undefined ? {} : { CLAUDE_CODE_PROMPT_CACHE_TTL: promptCacheTtl }),
    ...(blockingMcpConnect ? { MCP_CONNECTION_NONBLOCKING: "0" } : {}),
  };
}

// Claude Code's auto tool search sends every MCP schema in full while they fit under a share of the
// context window, which Onicode's tools do on 1M models. auto:0 already means on and auto:100 off.
function claudeToolSearchOverride(value: string | undefined): "true" | undefined {
  if (value === undefined) return undefined;
  if (value === "auto") return "true";
  if (!value.startsWith("auto:")) return undefined;
  const percent = parseClaudeInteger(value.slice("auto:".length));
  // Claude Code treats an unparsable auto:N as auto, and clamps N to 0..100.
  if (Number.isNaN(percent)) return "true";
  const clamped = Math.min(100, Math.max(0, percent));
  return clamped > 0 && clamped < 100 ? "true" : undefined;
}

// Claude Code 2.1.310's integer parsing for auto:N. Scientific notation counts only when it is an
// integer, grouped digits (1_000, 1,000, or 1 000) are joined, and anything else uses parseInt.
const CLAUDE_SCIENTIFIC_INTEGER = /^[+-]?(\d+(\.\d*)?|\.\d+)[eE][+-]?\d+$/;
const CLAUDE_GROUPED_INTEGER = /^[+-]?\d{1,3}([_,\u00A0\u202F ])\d{3}(?:\1\d{3})*$/;
function parseClaudeInteger(text: string): number {
  const value = text.trim();
  if (value.length <= 32 && CLAUDE_SCIENTIFIC_INTEGER.test(value)) {
    const number = Number(value);
    return Number.isInteger(number) ? number : Number.NaN;
  }
  if (value.length <= 32 && CLAUDE_GROUPED_INTEGER.test(value)) {
    return Number.parseInt(value.replace(/[_,\u00A0\u202F ]/g, ""), 10);
  }
  return Number.parseInt(value, 10);
}

const CLAUDE_SLEEP_LITERAL = String.raw`\.?\d[\w.]*`;
const CLAUDE_SLEEP_DURATION = String.raw`(?:${CLAUDE_SLEEP_LITERAL}|\$\(\([\d\s+*/%-]+\)\)|\$\{\w+(?::?[-=]\d[\w.]*)?\}|\$\w+)`;
const CLAUDE_SLEEP_OPERAND = String.raw`(?:${CLAUDE_SLEEP_DURATION}|"${CLAUDE_SLEEP_DURATION}"|'${CLAUDE_SLEEP_LITERAL}')`;
// GNU sleep sums several durations (`sleep 1m 30s`).
const CLAUDE_SLEEP_TIMER_START = new RegExp(
  String.raw`^[ \t\n]*sleep(?:[ \t]+${CLAUDE_SLEEP_OPERAND})+[ \t]*(?:$|;|&&|\n)`,
);
// Bash separates words only with spaces and tabs, so `\s` would read `true\rnpm` as `true`.
const CLAUDE_SLEEP_TIMER_REPORT = /^[ \t]*(?:$|(?:date|echo|printf|true|:)(?:[ \t]|$))/;

// A background command that only sleeps for a finite time, then at most prints the time or a
// note, is a timer the agent set to check back, which Claude wakes it for when it ends. Any other
// step (`sleep 5 && npm run dev`) may never end, so that command is not a timer.
function isClaudeSleepTimer(command: string): boolean {
  const start = CLAUDE_SLEEP_TIMER_START.exec(command);
  if (start === null) return false;
  const steps = splitClaudeSleepTimerSteps(command.slice(start[0].length));
  return steps !== undefined && steps.every((step) => CLAUDE_SLEEP_TIMER_REPORT.test(step));
}

// Splits at unquoted `;`, `&&` and newlines. Gives up on anything a report never needs that could
// run or hide another command: pipes, `||`, a lone `&`, subshells, heredocs, substitutions, `${…}`,
// `$'…'`, comments, and unbalanced quotes or escapes.
function splitClaudeSleepTimerSteps(tail: string): string[] | undefined {
  const steps: string[] = [];
  let step = "";
  let quote: string | undefined;
  for (let index = 0; index < tail.length; index++) {
    const char = tail[index] ?? "";
    const next = tail[index + 1] ?? "";
    if (quote === "'") {
      if (char === "'") quote = undefined;
      step += char;
      continue;
    }
    if (char === "\\") {
      if (next === "") return undefined;
      step += char + next;
      index++;
      continue;
    }
    if (char === "`" || (char === "$" && "({'\"".includes(next) && next !== "")) return undefined;
    if (quote === '"') {
      if (char === '"') quote = undefined;
      step += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
    } else if (char === ";" || char === "\n" || (char === "&" && next === "&")) {
      steps.push(step);
      step = "";
      if (char === "&") index++;
      continue;
    } else if (char === "&" ? next !== ">" && tail[index - 1] !== ">" : "|()<#".includes(char)) {
      return undefined;
    }
    step += char;
  }
  if (quote !== undefined) return undefined;
  steps.push(step);
  return steps;
}

// Claude Code's background shells and Monitor end with the turn unless Onicode keeps it working.
const CLAUDE_BACKGROUND_WAIT_INSTRUCTIONS = `### Claude Code

- Before ending your turn on a background command or Monitor whose result you need, pass its id to \`oni_background_wait\` (\`taskIds\`) so the thread stays working. If only the user can end it (a sign-in), also pass \`needsUserAction: true\`. Do not mark work you leave running, or PRs.`;

// Claude 5.1+ returns text written before a tool call as a progress update, which the API
// returns only as a summary.
const CLAUDE_SEND_TO_USER_INSTRUCTIONS = `- Text before a tool call may reach the user only as a one-line summary: send what they must read in full mid-turn (a draft, code, what your question refers to) with \`send_to_user\`.`;

// Subagents and mid-turn compactions lose the prompt that carried the block, so hooks restate it.
// Claude Code swaps a hook string over 10,000 characters for a file path and a preview, so the
// context goes out as several strings, one hook slot each.
const CLAUDE_HOOK_CONTEXT_MAX_CHARS = 9_000;
const CLAUDE_HOOK_CONTEXT_SLOTS = 16;
const CONTINUED = "(continued)\n";

const splitByLines = (text: string, max: number): ReadonlyArray<string> => {
  const segments: Array<string> = [];
  let current = "";
  const add = (piece: string) => {
    if (current !== "" && current.length + 1 + piece.length > max) {
      segments.push(current);
      current = piece;
    } else {
      current = current === "" ? piece : `${current}\n${piece}`;
    }
  };
  for (const line of text.split("\n")) {
    if (line.length <= max) add(line);
    else for (let start = 0; start < line.length; start += max) add(line.slice(start, start + max));
  }
  if (current !== "") segments.push(current);
  return segments;
};

/** `pieces` packed into strings under Claude Code's hook cap; a longer piece goes in labelled parts. */
const claudeHookContextParts = (
  pieces: ReadonlyArray<string>,
  max = CLAUDE_HOOK_CONTEXT_MAX_CHARS,
): ReadonlyArray<string> => {
  const parts: Array<string> = [];
  let current = "";
  const flush = () => {
    if (current !== "") parts.push(current);
    current = "";
  };
  for (const piece of pieces) {
    if (piece === "") continue;
    if (piece.length > max) {
      flush();
      splitByLines(piece, max - CONTINUED.length).forEach((segment, index) =>
        parts.push(index === 0 ? segment : `${CONTINUED}${segment}`),
      );
    } else if (current !== "" && current.length + 2 + piece.length > max) {
      flush();
      current = piece;
    } else {
      current = current === "" ? piece : `${current}\n\n${piece}`;
    }
  }
  flush();
  // Past the last slot the rest shares it, and is saved to a file like any long hook string.
  return parts.length <= CLAUDE_HOOK_CONTEXT_SLOTS
    ? parts
    : [
        ...parts.slice(0, CLAUDE_HOOK_CONTEXT_SLOTS - 1),
        parts.slice(CLAUDE_HOOK_CONTEXT_SLOTS - 1).join("\n\n"),
      ];
};

/** Onicode-authored turn-context keys rendered verbatim (not wrapped in `<external_...>`). */
const CLAUDE_TRUSTED_APP_CONTEXT_KEYS = new Set(["workspace_folders", "code_mode_surfaces"]);

const renderClaudeAppContextBlocks = (appContext: ClaudeAppContext): ReadonlyArray<string> => {
  const blocks: Array<string> = [];
  const external: Array<ClaudeAppContext[number]> = [];
  const flushExternal = () => {
    if (external.length === 0) return;
    blocks.push(...renderExternalContextBlocks(external));
    external.length = 0;
  };
  for (const entry of appContext) {
    if (CLAUDE_TRUSTED_APP_CONTEXT_KEYS.has(entry.key)) {
      flushExternal();
      blocks.push(entry.text);
    } else {
      external.push(entry);
    }
  }
  flushExternal();
  return blocks;
};

const standingInstructionsContext = (
  hookEventName: "SubagentStart" | "SessionStart",
  userInstructions: () => string | undefined,
  appContext?: () => ClaudeAppContext | undefined,
): ReadonlyArray<HookCallbackMatcher> => {
  const parts = (input: HookInput) =>
    hookEventName === "SubagentStart" ||
    (input.hook_event_name === "SessionStart" && input.source === "compact")
      ? claudeHookContextParts([
          userInstructions() ?? "",
          ...renderClaudeAppContextBlocks(appContext?.() ?? []),
        ])
      : [];
  return [
    {
      hooks: Array.from(
        { length: CLAUDE_HOOK_CONTEXT_SLOTS },
        (_, slot): HookCallback =>
          (input) => {
            const additionalContext = parts(input)[slot];
            return Promise.resolve(
              additionalContext === undefined
                ? {}
                : { hookSpecificOutput: { hookEventName, additionalContext } },
            );
          },
      ),
    },
  ];
};

type ClaudeHooks = Readonly<Partial<Record<HookEvent, ReadonlyArray<HookCallbackMatcher>>>>;

/** Several sources may hook one event; Claude Code runs every matcher. */
const mergeHooks = (sets: ReadonlyArray<ClaudeHooks>) => {
  const merged = new Map<string, Array<HookCallbackMatcher>>();
  for (const set of sets) {
    for (const [event, matchers] of Object.entries(set)) {
      merged.set(event, [...(merged.get(event) ?? []), ...(matchers ?? [])]);
    }
  }
  return Object.fromEntries(merged);
};

/**
 * What Onicode appends to Claude Code's system prompt, before the user's own append text.
 * Kept 100% static across cwd, workspace folders, and capability toggles so SDK 0.3.346's
 * snapshotted system prompt never freezes dynamic state and sibling threads share KV cache.
 */
const claudeOnicodeSystemAppend = (input: {
  readonly mcpServers?: ClaudeQueryOptions["mcpServers"];
  readonly codeMode?: { readonly systemAppend?: string };
}): string => {
  const runtime = buildRuntimeInstructions({
    harness: "Claude Code",
  });
  return input.mcpServers?.[CLAUDE_ONI_MCP_SERVER] === undefined
    ? runtime
    : [
        onicodeOrchestrationInstructions(false).trim(),
        runtime,
        `${CLAUDE_BACKGROUND_WAIT_INSTRUCTIONS}\n${CLAUDE_SEND_TO_USER_INSTRUCTIONS}`,
        ...(input.codeMode?.systemAppend === undefined ? [] : [input.codeMode.systemAppend]),
      ].join("\n\n");
};

/**
 * Dynamic per-thread / per-capability context delivered via `appContext` (Turn 1 + delta on
 * change + restated after compaction) instead of `systemPrompt.append`, so `snapshot: true`
 * never freezes out mid-conversation capability toggles and sibling threads share a static prefix.
 */
export const claudeDynamicAppContext = (input: {
  readonly base?: ClaudeAppContext | undefined;
  readonly runtimePolicy?:
    | Pick<ProviderAdapter.ProviderAdapterRuntimePolicy, "cwd" | "workspace">
    | undefined;
  readonly capabilities?: ReadonlySet<string> | undefined;
}): ClaudeAppContext => {
  const entries = (input.base ?? []).filter(
    (entry) => !CLAUDE_TRUSTED_APP_CONTEXT_KEYS.has(entry.key),
  );
  if (input.runtimePolicy !== undefined) {
    const workspace = buildWorkspaceInstructions(input.runtimePolicy);
    if (workspace.length > 0) {
      entries.push({ key: "workspace_folders", text: workspace });
    }
  }
  if (input.capabilities !== undefined) {
    const parts = [
      ...(hasDeviceAccess(input.capabilities) ? [ONICODE_DEVICE_RULE] : []),
      ...(input.capabilities.has("code-mode")
        ? [cachedSurfaceSignatures(input.capabilities)].filter((text) => text.length > 0)
        : []),
    ];
    if (parts.length > 0) {
      entries.push({ key: "code_mode_surfaces", text: parts.join("\n\n") });
    }
  }
  return entries;
};

export function makeClaudeQueryOptions(input: {
  readonly modelSelection: ModelSelection;
  readonly modelCatalog?: ClaudeModelCatalog;
  readonly nativeThreadId: string;
  readonly title?: string;
  readonly resume: boolean;
  readonly resumeSessionAt?: string;
  readonly cwd: string | null;
  /** The thread's other folders: granted as directories and listed in Turn-1 appContext. */
  readonly workspace?: ProviderAdapter.ProviderAdapterRuntimePolicy["workspace"];
  readonly attachmentsDir?: string;
  readonly settings?: ClaudeSettings;
  readonly promptSuggestions?: boolean;
  readonly sdkSettings?: string | ClaudeSdkSettings;
  readonly environment?: NodeJS.ProcessEnv;
  readonly mcpServers?: ClaudeQueryOptions["mcpServers"];
  readonly strictMcpConfig?: true;
  /** The user turned the servers of their claude.ai account off. */
  readonly claudeAiMcpServers?: false;
  readonly tools?: ClaudeAgentSdkQueryTools;
  readonly allowedTools?: ReadonlyArray<string>;
  readonly disallowedTools?: ReadonlyArray<string>;
  readonly permissionMode?: PermissionMode;
  readonly canUseTool?: CanUseTool;
  readonly onUserDialog?: ClaudeQueryOptions["onUserDialog"];
  readonly onElicitation?: ClaudeQueryOptions["onElicitation"];
  readonly onStop?: HookCallback;
  /** Onicode's skill views, each holding `.claude/skills`. */
  readonly skillDirectories?: ReadonlyArray<string>;
  /** Code mode's hooks and the thread's code-mode directories; set with Onicode's server. */
  readonly codeMode?: {
    readonly hooks: ClaudeHooks;
    readonly directories: ReadonlyArray<string>;
    /** The script functions' signatures, appended to the system prompt. */
    readonly systemAppend?: string;
  };
  readonly supportedDialogKinds?: ClaudeQueryOptions["supportedDialogKinds"];
  readonly allowDangerouslySkipPermissions?: boolean;
  readonly appendSystemPromptFileText?: string;
  // Flag settings, because a user's settings.json env beats the process env in Claude Code.
  readonly toolSearchOverride?: "true";
  /** The latest turn's instructions block, read when a native subagent starts or Claude compacts. */
  readonly standingUserInstructions?: () => string | undefined;
  /**
   * The latest turn's MCP app notes, whole, read when Claude compacts: a compaction inside a turn
   * keeps that turn's prompt, which carries only the notes that changed.
   */
  readonly standingAppContext?: () => ClaudeAppContext | undefined;
  /** Copies of installed plugins, without their MCP servers, which Onicode serves. */
  readonly pluginViews?: ReadonlyArray<string>;
  /**
   * The adapter found Claude in Chrome and no explicit choice, so the process starts with
   * CLAUDE_CODE_ENABLE_CFC=1. Claude Code still lets user and managed settings turn it off.
   */
  readonly claudeInChrome?: boolean;
}): ClaudeAgentSdkQueryOptions {
  const compiledSelection = compileClaudeModelSelection(input.modelSelection, input.modelCatalog);
  const {
    // claudeLaunchArgDirectories reads every --add-dir into additionalDirectories.
    "add-dir": _launchArgAddDir,
    // claudeLaunchArgPluginDirectories reads every --plugin-dir into plugins.
    "plugin-dir": launchArgPluginDir,
    "permission-mode": launchArgPermissionMode,
    "dangerously-skip-permissions": launchArgSkipPermissions,
    "append-system-prompt": launchArgAppendSystemPrompt,
    "append-system-prompt-file": _launchArgAppendSystemPromptFile,
    // The SDK replaces this flag with options.settings, so it arrives read as sdkSettings.
    settings: _launchArgSettings,
    // Onicode serves the user's MCP servers; --strict-mcp-config would still start these too.
    "mcp-config": _launchArgMcpConfig,
    ...extraArgs
  } = input.settings === undefined
    ? {}
    : parseCliArgs(input.settings.launchArgs, claudeLaunchArgParseOptions).flags;
  // Claude Code overwrites its CLI append text with the SDK's initialize
  // appendSystemPrompt, so launch-argument text has to travel in that value.
  // The CLI puts file text before inline text and trims one trailing newline.
  const launchAppendSystemPrompt = [
    input.appendSystemPromptFileText?.replace(/\r?\n$/, ""),
    launchArgAppendSystemPrompt,
  ].filter((text): text is string => typeof text === "string" && text.length > 0);
  const requestThinkingSummaries =
    compiledSelection.settings.alwaysThinkingEnabled !== false &&
    extraArgs["thinking-display"] !== "omitted";
  if (requestThinkingSummaries && extraArgs["thinking-display"] === undefined) {
    extraArgs["thinking-display"] = "summarized";
  }
  const pluginDirectories =
    input.settings === undefined ? [] : claudeLaunchArgPluginDirectories(input.settings.launchArgs);
  // A bare --plugin-dir still reaches Claude, which reports the missing path.
  if (launchArgPluginDir === null) extraArgs["plugin-dir"] = null;
  const threadIdentity: ClaudeAgentSdkThreadIdentity = input.resume
    ? { resume: input.nativeThreadId }
    : { sessionId: input.nativeThreadId };
  const selectedTools = input.tools ?? CLAUDE_CODE_PRESET_TOOLS;
  const selectionSettings =
    Object.keys(compiledSelection.settings).length === 0
      ? undefined
      : (compiledSelection.settings as ClaudeSdkSettings);
  const querySettings =
    selectionSettings === undefined
      ? input.sdkSettings
      : typeof input.sdkSettings === "object" && input.sdkSettings !== null
        ? ({ ...input.sdkSettings, ...selectionSettings } as ClaudeSdkSettings)
        : selectionSettings;
  const autoCompactWindow =
    input.settings?.autoCompactWindow === undefined || input.settings.autoCompactWindow.length === 0
      ? undefined
      : input.settings.autoCompactWindow;
  const compactQuerySettings =
    autoCompactWindow === undefined
      ? querySettings
      : ({
          ...(typeof querySettings === "object" && querySettings !== null ? querySettings : {}),
          autoCompactWindow: Number(autoCompactWindow),
        } as ClaudeSdkSettings);
  // Claude Code expands a bare alias to its own model, so a custom model with an alias's name
  // pins the alias to itself.
  const aliasOverrideEnv =
    compiledSelection.pinnedAlias === undefined
      ? undefined
      : {
          [`ANTHROPIC_DEFAULT_${compiledSelection.pinnedAlias.toUpperCase()}_MODEL`]:
            compiledSelection.pinnedAlias,
        };
  // A settings file path cannot take extra keys, so it goes through unchanged.
  const effectiveQuerySettings =
    (input.toolSearchOverride === undefined &&
      aliasOverrideEnv === undefined &&
      autoCompactWindow === undefined) ||
    typeof compactQuerySettings === "string"
      ? compactQuerySettings
      : ({
          ...compactQuerySettings,
          env: {
            ...compactQuerySettings?.env,
            ...aliasOverrideEnv,
            // Claude Code ranks this env var above the autoCompactWindow setting.
            ...(autoCompactWindow === undefined
              ? {}
              : { CLAUDE_CODE_AUTO_COMPACT_WINDOW: autoCompactWindow }),
            ...(input.toolSearchOverride === undefined
              ? {}
              : { ENABLE_TOOL_SEARCH: input.toolSearchOverride }),
          },
        } as ClaudeSdkSettings);
  // Onicode's memory is the one memory in its threads; Claude's notes are imported into it. A
  // settings file path takes no extra keys, so the env var alone turns it off there.
  const memoryOffSettings: ClaudeSdkSettings | string =
    typeof effectiveQuerySettings === "string"
      ? effectiveQuerySettings
      : ({
          ...effectiveQuerySettings,
          autoMemoryEnabled: false,
          autoDreamEnabled: false,
          env: { ...effectiveQuerySettings?.env, ...CLAUDE_NATIVE_MEMORY_OFF_ENV },
        } as ClaudeSdkSettings);
  const disallowedTools = [
    ...new Set([
      ...(input.disallowedTools ?? []),
      ...(input.mcpServers === undefined ? [] : CLAUDE_TOOLS_UNUSED_UNDER_ONICODE),
    ]),
  ];
  const options: ClaudeAgentSdkQueryOptions = {
    model: compiledSelection.apiModelId,
    // Onicode names threads; a supplied title skips Claude's redundant naming request.
    ...(input.title === undefined ? {} : { title: input.title }),
    tools: claudeAgentSdkQueryToolsForSdk(selectedTools),
    permissionMode:
      (launchArgPermissionMode as PermissionMode | null | undefined) ??
      (launchArgSkipPermissions === null || launchArgSkipPermissions === "true"
        ? "bypassPermissions"
        : (input.permissionMode ?? "default")),
    includePartialMessages: true,
    promptSuggestions: input.promptSuggestions === true,
    ...(compiledSelection.effort === undefined
      ? {}
      : {
          effort: compiledSelection.effort as NonNullable<ClaudeQueryOptions["effort"]>,
        }),
    ...threadIdentity,
    ...(input.resumeSessionAt === undefined ? {} : { resumeSessionAt: input.resumeSessionAt }),
    ...(input.allowedTools === undefined ? {} : { allowedTools: [...input.allowedTools] }),
    ...(disallowedTools.length === 0 ? {} : { disallowedTools }),
    ...(input.canUseTool === undefined ? {} : { canUseTool: input.canUseTool }),
    ...(input.allowDangerouslySkipPermissions === true
      ? { allowDangerouslySkipPermissions: true }
      : {}),
    ...(requestThinkingSummaries
      ? {
          thinking: { type: "adaptive" as const, display: "summarized" as const },
          settingsDelivery: "argv" as const,
          settings:
            typeof memoryOffSettings === "string"
              ? memoryOffSettings
              : {
                  ...memoryOffSettings,
                  showThinkingSummaries: true,
                },
        }
      : { settingsDelivery: "argv" as const, settings: memoryOffSettings }),
    ...(input.onUserDialog === undefined ? {} : { onUserDialog: input.onUserDialog }),
    ...(input.onElicitation === undefined ? {} : { onElicitation: input.onElicitation }),
    ...(input.supportedDialogKinds === undefined
      ? {}
      : { supportedDialogKinds: input.supportedDialogKinds }),
    ...(input.settings?.binaryPath
      ? { pathToClaudeCodeExecutable: input.settings.binaryPath }
      : {}),
    ...(input.environment === undefined
      ? {}
      : {
          env: {
            ...input.environment,
            ...CLAUDE_NATIVE_MEMORY_OFF_ENV,
            // Drops the /loop skill, which drives the scheduling tools disallowed above.
            ...(input.mcpServers === undefined ? {} : { CLAUDE_CODE_DISABLE_CRON: "1" }),
            ...(input.claudeAiMcpServers === false ? { ENABLE_CLAUDEAI_MCP_SERVERS: "false" } : {}),
            ...(input.claudeInChrome === true && input.mcpServers !== undefined
              ? { CLAUDE_CODE_ENABLE_CFC: "1" }
              : {}),
          },
        }),
    ...(input.mcpServers === undefined ? {} : { mcpServers: input.mcpServers }),
    ...(input.strictMcpConfig === true ? { strictMcpConfig: true } : {}),
    systemPrompt: {
      type: "preset" as const,
      preset: "claude_code" as const,
      append: [claudeOnicodeSystemAppend(input), ...launchAppendSystemPrompt].join("\n\n"),
      excludeDynamicSections: true,
      snapshot: true,
    },
    ...(input.standingUserInstructions !== undefined ||
    input.onStop !== undefined ||
    input.codeMode !== undefined
      ? {
          hooks: mergeHooks([
            input.standingUserInstructions === undefined
              ? {}
              : {
                  SubagentStart: standingInstructionsContext(
                    "SubagentStart",
                    input.standingUserInstructions,
                  ),
                  SessionStart: standingInstructionsContext(
                    "SessionStart",
                    input.standingUserInstructions,
                    input.standingAppContext,
                  ),
                },
            input.onStop === undefined ? {} : { Stop: [{ hooks: [input.onStop] }] },
            input.codeMode?.hooks ?? {},
          ]),
        }
      : {}),
    ...(pluginDirectories.length === 0 && (input.pluginViews ?? []).length === 0
      ? {}
      : {
          plugins: [
            ...pluginDirectories.map((path) => ({ type: "local" as const, path })),
            ...(input.pluginViews ?? []).map((path) => ({
              type: "local" as const,
              path,
              skipMcpDiscovery: true,
            })),
          ],
        }),
    ...(Object.keys(extraArgs).length === 0 ? {} : { extraArgs }),
  };
  const additionalDirectories = [
    ...(input.cwd === null ? [] : [input.cwd]),
    ...(input.workspace?.extraRoots ?? []),
    ...(input.attachmentsDir === undefined ? [] : [input.attachmentsDir]),
    ...(input.codeMode?.directories ?? []),
    ...(input.skillDirectories ?? []),
    ...claudeLaunchArgDirectories(input.settings?.launchArgs),
  ];
  const withDirectories =
    additionalDirectories.length === 0 ? options : { ...options, additionalDirectories };
  return input.cwd === null ? withDirectories : { ...withDirectories, cwd: input.cwd };
}

/**
 * Checks the append launch arguments the way the Claude CLI would and reads the
 * file (leading ~ expanded) relative to the thread's cwd. makeClaudeQueryOptions
 * folds these flags out of extraArgs, so a value the CLI would have rejected has
 * to be rejected here or it silently disappears.
 */
const readClaudeAppendSystemPromptFile = Effect.fnUntraced(function* (input: {
  readonly settings: ClaudeSettings | undefined;
  readonly cwd: string | null;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}) {
  if (input.settings === undefined) return undefined;
  const flags = parseCliArgs(input.settings.launchArgs, claudeLaunchArgParseOptions).flags;
  // parseCliArgs gives null for a flag with no following value. An explicit
  // `--append-system-prompt ""` is a value the CLI accepts, so it stays.
  if (flags["append-system-prompt"] === null) {
    return yield* new ClaudeAppendSystemPromptMissingValueError({
      flag: "--append-system-prompt",
    });
  }
  const file = flags["append-system-prompt-file"];
  if (file === undefined) return undefined;
  // `--append-system-prompt-file=` is "" and names no file either.
  if (file === null || file === "") {
    return yield* new ClaudeAppendSystemPromptMissingValueError({
      flag: "--append-system-prompt-file",
    });
  }
  const filePath = input.path.resolve(
    input.cwd ?? ".",
    expandHomePath(file, yield* HostProcess.HomeDirectory),
  );
  return yield* input.fileSystem
    .readFileString(filePath)
    .pipe(
      Effect.mapError((cause) => new ClaudeAppendSystemPromptFileError({ path: filePath, cause })),
    );
});

const decodeClaudeLaunchArgSettings = Schema.decodeUnknownEffect(
  fromLenientJson(Schema.Record(Schema.String, Schema.Unknown)),
);

/**
 * Reads the --settings launch argument: a value starting with a brace is inline
 * JSON, anything else is a file path that expands a leading ~ and is otherwise
 * relative to the thread's cwd (the project or its worktree).
 * makeClaudeQueryOptions merges the result beneath Onicode's own settings.
 */
export const readClaudeLaunchArgSettings = Effect.fn("ClaudeAdapter.readLaunchArgSettings")(
  function* (input: {
    readonly settings: ClaudeSettings | undefined;
    readonly cwd: string | null;
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
  }) {
    if (input.settings === undefined) return undefined;
    const value = parseCliArgs(input.settings.launchArgs, claudeLaunchArgParseOptions).flags
      .settings;
    if (value === undefined) return undefined;
    const trimmed = value?.trim() ?? "";
    if (trimmed.length === 0) return yield* new ClaudeSettingsLaunchArgError({});
    // The CLI also wants a closing brace, but then malformed JSON, secrets included, would
    // become the file path in the error message.
    if (trimmed.startsWith("{")) {
      return (yield* decodeClaudeLaunchArgSettings(trimmed).pipe(
        Effect.mapError((cause) => new ClaudeSettingsLaunchArgError({ cause })),
      )) as ClaudeSdkSettings;
    }
    const filePath = input.path.resolve(
      input.cwd ?? ".",
      expandHomePath(trimmed, yield* HostProcess.HomeDirectory),
    );
    return (yield* input.fileSystem.readFileString(filePath).pipe(
      Effect.flatMap(decodeClaudeLaunchArgSettings),
      Effect.mapError((cause) => new ClaudeSettingsLaunchArgError({ path: filePath, cause })),
    )) as ClaudeSdkSettings;
  },
);

// Native tools that Onicode's MCP server replaces, or that only another host can use.
const CLAUDE_TOOLS_UNUSED_UNDER_ONICODE: ReadonlyArray<string> = [
  // oni_thread_list and oni_thread_send reach other sessions.
  "ListAgents",
  // Claude Code only asks for it on hosts with a findings view.
  "ReportFindings",
  // These timers end with the Claude process; schedule_task outlives it.
  "ScheduleWakeup",
  "CronCreate",
  "CronDelete",
  "CronList",
];

export const CLAUDE_READ_ONLY_ONI_MCP_ALLOWED_TOOLS: ReadonlyArray<string> =
  CLAUDE_CODE_MODE_READ_ONLY_ALLOWED_TOOLS;

// The name this adapter registers Onicode's MCP server under, and so the one Claude gives for it.
const CLAUDE_ONI_MCP_SERVER = "onicode";

// request_secret can wait an hour; exceed Claude's default 60 s timeout.
export const CLAUDE_ONI_MCP_TOOL_TIMEOUT_MS = 65 * 60 * 1_000;

// allowedTools pre-approves calls; tools controls availability. Pre-approve Onicode tools for headless modes,
// limited to annotated read-only tools in read-only sandboxes.

export function claudeMcpQueryOverrides(input: {
  readonly mcpSession: McpProviderSession.McpProviderSessionConfig | undefined;
  readonly readOnlySandbox: boolean;
  readonly allowedTools?: ReadonlyArray<string>;
  /** managed-mcp.json is present: it already excludes other config and forbids the strict flag. */
  readonly managedMcpConfig?: boolean;
}): {
  readonly allowedTools?: ReadonlyArray<string>;
  readonly mcpServers?: ClaudeQueryOptions["mcpServers"];
  readonly sdkSettings?: ClaudeSdkSettings;
  /** Onicode is the only MCP path: Claude's own config and claude.ai's stay out. */
  readonly strictMcpConfig?: true;
} {
  const session = input.mcpSession;
  if (session === undefined) {
    return input.allowedTools === undefined ? {} : { allowedTools: input.allowedTools };
  }
  const tools = session.tools ?? McpProviderSession.EMPTY_MCP_PROVIDER_SESSION_TOOLS;
  // The user's servers reach Claude only through run_code's hub, never its own config.
  const repositoryServers = tools.repositoryMcpServerNames ?? [];
  const nativePluginsOff = tools.nativePluginsOff?.claude ?? [];
  const stdioServers = McpProviderSession.stdioMcpServers(session);
  const ownStdioNames = new Set(stdioServers.map(([name]) => name));
  const deniedAgentMcpServers = (tools.disabledAgentMcpServers ?? []).filter(
    (serverName) => serverName !== CLAUDE_ONI_MCP_SERVER && !ownStdioNames.has(serverName),
  );
  const mcpAllowedTools = input.readOnlySandbox
    ? CLAUDE_READ_ONLY_ONI_MCP_ALLOWED_TOOLS
    : [
        // Direct Onicode tools only; run_code is judged by the CLI as it judges Bash.
        ...CLAUDE_CODE_MODE_ALLOWED_TOOLS,
        // Turning a stdio server on is the consent; a prompt per call would make it unusable.
        ...stdioServers.map(([name]) => `mcp__${name}__*`),
      ];
  return {
    allowedTools: Array.from(new Set([...(input.allowedTools ?? []), ...mcpAllowedTools])),
    mcpServers: {
      ...Object.fromEntries(
        stdioServers.map(([name, server]) => [
          name,
          {
            type: "stdio" as const,
            command: server.command,
            args: [...server.args],
            env: { ...server.env },
          },
        ]),
      ),
      [CLAUDE_ONI_MCP_SERVER]: {
        type: "http",
        url: session.endpoint,
        headers: {
          Authorization: session.authorizationHeader,
        },
        timeout: CLAUDE_ONI_MCP_TOOL_TIMEOUT_MS,
      },
    },
    ...(input.managedMcpConfig === true ? {} : { strictMcpConfig: true as const }),
    sdkSettings: {
      // The flag-settings layer outranks the user's and project's settings files.
      // An "off" hides the skill from both the model and the slash menu.
      ...(tools.disabledSkills.length === 0
        ? {}
        : {
            skillOverrides: Object.fromEntries(
              tools.disabledSkills.map((name) => [name, "off" as const]),
            ),
          }),
      // Claude merges this list from every settings source, so a server from `.claude.json`, a
      // repository's `.mcp.json` or a plugin stays out without editing that file.
      ...(deniedAgentMcpServers.length === 0
        ? {}
        : {
            deniedMcpServers: deniedAgentMcpServers.map((serverName) => ({
              serverName,
            })),
          }),
      // A repository's .mcp.json reaches the agent only once the user trusts it in Onicode.
      ...(repositoryServers.length === 0 ? {} : { disabledMcpjsonServers: [...repositoryServers] }),
      // Installed plugins Onicode imported reach the session as its own copies instead.
      ...(nativePluginsOff.length === 0
        ? {}
        : {
            enabledPlugins: Object.fromEntries(nativePluginsOff.map((id) => [id, false] as const)),
          }),
      // A user's settings.json env outranks the process env, so this rides in both.
      env: { ENABLE_CLAUDEAI_MCP_SERVERS: "false" },
    } satisfies ClaudeSdkSettings,
  };
}

function providerSession(input: {
  readonly providerSessionId: OrchestrationV2ProviderSession["id"];
  readonly providerInstanceId: ProviderInstanceId;
  readonly cwd: string | null;
  readonly model: string;
  readonly now: DateTime.Utc;
}): OrchestrationV2ProviderSession {
  return {
    id: input.providerSessionId,
    driver: CLAUDE_PROVIDER,
    providerInstanceId: input.providerInstanceId,
    status: "ready",
    cwd: input.cwd ?? process.cwd(),
    model: input.model,
    capabilities: ClaudeProviderCapabilities,
    createdAt: input.now,
    updatedAt: input.now,
    lastError: null,
  };
}

function textFromClaudeContent(content: SDKAssistantMessage["message"]["content"]): string {
  return content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
}

// Claude 5.1+ emits pre-tool text as thinking; treat a second thinking block as text (the first may be empty in default display).
function claudeWritesUpdatesAsThinking(model: string): boolean {
  const match = /claude-[a-z]+-(\d+)(?:-(\d{1,2}))?(?!\d)/u.exec(model);
  if (match === null) return false;
  const major = Number(match[1]);
  return major > 5 || (major === 5 && Number(match[2] ?? 0) >= 1);
}

// In SDK mode, /goal appears only in transcripts: command output names it and Stop hooks report unmet checks.
const CLAUDE_GOAL_SET_PREFIX = "Goal set: ";
const CLAUDE_GOAL_ACTIVE = /^Goal active: ([\s\S]+?) \((?:not yet evaluated|(\d+) turns?)\)/u;

function nextClaudeGoal(
  current: OrchestrationV2ProviderGoal | null,
  message: SDKMessage,
): OrchestrationV2ProviderGoal | null | undefined {
  // The CLI drops a goal on a context-limit, auth, or billing failure and reports it only here.
  if (
    message.type === "system" &&
    message.subtype === "informational" &&
    message.content.startsWith("Goal cleared after an unrecoverable error (")
  ) {
    return null;
  }
  if (message.type === "assistant") {
    if (message.parent_tool_use_id !== null || message.message.model !== "<synthetic>") {
      return undefined;
    }
    const text = textFromClaudeContent(message.message.content).trim();
    if (text.startsWith(CLAUDE_GOAL_SET_PREFIX)) {
      const objective = text.slice(CLAUDE_GOAL_SET_PREFIX.length).trim();
      return objective.length === 0 ? undefined : { objective, status: "active", checks: 0 };
    }
    if (text.startsWith("Goal cleared: ") || text.startsWith("No goal set")) return null;
    const active = CLAUDE_GOAL_ACTIVE.exec(text);
    if (active?.[1] === undefined) return undefined;
    return {
      ...(current?.objective === active[1] ? current : {}),
      objective: active[1],
      status: "active",
      checks: Number(active[2] ?? 0),
    };
  }
  if (current === null) return undefined;
  const prefix = `[${current.objective}]: `;
  const feedback = claudeStopHookFeedback(message);
  if (feedback === undefined || !feedback.startsWith(prefix)) return undefined;
  return {
    ...current,
    status: "active",
    checks: (current.checks ?? 0) + 1,
    lastCheck: feedback.slice(prefix.length).trim(),
  };
}

/** What a blocking Stop hook told Claude when it continued the root turn, or undefined. */
function claudeStopHookFeedback(message: SDKMessage): string | undefined {
  if (
    message.type !== "user" ||
    message.parent_tool_use_id !== null ||
    message.isSynthetic !== true
  ) {
    return undefined;
  }
  const prefix = "Stop hook feedback:\n";
  const content = message.message.content;
  const text =
    typeof content === "string"
      ? content
      : content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
  return text.startsWith(prefix) ? text.slice(prefix.length) : undefined;
}

/** The CLI confirms a goal change as a synthetic reply; the goal row shows that change instead. */
function isClaudeGoalAcknowledgement(message: SDKMessage): boolean {
  if (
    message.type !== "assistant" ||
    message.parent_tool_use_id !== null ||
    message.message.model !== "<synthetic>"
  ) {
    return false;
  }
  const text = textFromClaudeContent(message.message.content).trim();
  return text.startsWith(CLAUDE_GOAL_SET_PREFIX) || text.startsWith("Goal cleared: ");
}

const providerGoalsEqual = Schema.toEquivalence(Schema.NullOr(OrchestrationV2ProviderGoal));

function normalizeClaudeResultText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function assistantTextFromSdkMessage(
  message: SDKMessage,
): { readonly nativeItemId: string; readonly text: string } | null {
  if (message.type !== "assistant") {
    return null;
  }
  return {
    nativeItemId: message.uuid,
    text: textFromClaudeContent(message.message.content),
  };
}

function resultTextFromSdkMessage(
  message: SDKMessage,
): { readonly nativeItemId: string; readonly text: string } | null {
  if (message.type !== "result" || message.subtype !== "success") {
    return null;
  }
  return {
    nativeItemId: message.uuid,
    text: message.result,
  };
}

function normalizeClaudeSessionTitle(title: string | null | undefined): string | null {
  if (title === null || title === undefined) return null;
  const trimmed = title.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function makeProviderThread(input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly providerInstanceId: ProviderInstanceId;
  readonly appThreadId: OrchestrationV2ProviderThread["appThreadId"];
  readonly ownerNodeId?: OrchestrationV2ProviderThread["ownerNodeId"];
  readonly providerSessionId: OrchestrationV2ProviderThread["providerSessionId"];
  readonly nativeThreadId: string;
  readonly forkedFrom?: NonNullable<OrchestrationV2ProviderThread["forkedFrom"]>;
  readonly nativeMetadata?: NonNullable<OrchestrationV2ProviderThread["nativeMetadata"]>;
  readonly now: DateTime.Utc;
}): OrchestrationV2ProviderThread {
  return {
    id: input.idAllocator.derive.providerThread({
      driver: CLAUDE_PROVIDER,
      nativeThreadId: input.nativeThreadId,
    }),
    driver: CLAUDE_PROVIDER,
    providerInstanceId: input.providerInstanceId,
    providerSessionId: input.providerSessionId,
    appThreadId: input.appThreadId,
    ownerNodeId: input.ownerNodeId ?? null,
    nativeThreadRef: {
      driver: CLAUDE_PROVIDER,
      nativeId: input.nativeThreadId,
      strength: "strong",
    },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: input.forkedFrom ?? null,
    ...(input.nativeMetadata === undefined ? {} : { nativeMetadata: input.nativeMetadata }),
    createdAt: input.now,
    updatedAt: input.now,
  };
}

const decodeClaudeTranscriptLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ type: Schema.String })),
);

const isClaudeConversationLine = (line: string): boolean =>
  Option.match(decodeClaudeTranscriptLine(line), {
    onNone: () => false,
    onSome: (entry) => entry.type === "user" || entry.type === "assistant",
  });

const getNativeThreadId = Effect.fnUntraced(function* (
  providerThread: OrchestrationV2ProviderThread,
) {
  const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
  if (nativeThreadId === undefined || nativeThreadId === null) {
    return yield* new ProviderAdapter.ProviderAdapterProtocolError({
      driver: CLAUDE_PROVIDER,
      detail: `Provider thread ${providerThread.id} is missing a native Claude session id.`,
    });
  }
  return nativeThreadId;
});

const isSyntheticClaudeTurnId = (nativeTurnId: string): boolean => nativeTurnId.startsWith("turn:");

const claudeTurnCursor = (turn: OrchestrationV2ProviderTurn): string | null => {
  const ref = turn.nativeTurnRef;
  return ref !== null &&
    ref.driver === CLAUDE_PROVIDER &&
    ref.nativeId !== null &&
    !isSyntheticClaudeTurnId(ref.nativeId)
    ? ref.nativeId
    : null;
};

const isTerminalProviderTurn = (turn: OrchestrationV2ProviderTurn): boolean =>
  turn.status === "completed" ||
  turn.status === "interrupted" ||
  turn.status === "failed" ||
  turn.status === "cancelled";

const getNativeConversationHeadId = Effect.fnUntraced(function* (
  providerThread: OrchestrationV2ProviderThread,
) {
  const nativeHeadRef = providerThread.nativeConversationHeadRef;
  if (nativeHeadRef === null) {
    return undefined;
  }
  if (nativeHeadRef.driver !== CLAUDE_PROVIDER) {
    return yield* new ProviderAdapter.ProviderAdapterProtocolError({
      driver: CLAUDE_PROVIDER,
      detail: `Provider thread ${providerThread.id} has a non-Claude native conversation head reference.`,
    });
  }
  if (nativeHeadRef.nativeId === null) {
    return yield* new ProviderAdapter.ProviderAdapterProtocolError({
      driver: CLAUDE_PROVIDER,
      detail: `Provider thread ${providerThread.id} has a Claude native conversation head reference without a native id.`,
    });
  }
  return nativeHeadRef.nativeId;
});

// Only compaction can be omitted without dropping a retained user prompt.
const claudeCursorBeforeCompaction = (
  turns: ReadonlyArray<OrchestrationV2ProviderTurn>,
  compactionTurn: OrchestrationV2ProviderTurn,
  message: ProviderAdapter.ProviderAdapterForkThreadInput["message"],
): string | null => {
  if (message === undefined || !claudeCompactsSession(message)) return null;
  const earlierTurn = turns
    .filter((turn) => turn.ordinal < compactionTurn.ordinal)
    .toSorted((left, right) => left.ordinal - right.ordinal)
    .at(-1);
  return earlierTurn === undefined ? null : claudeTurnCursor(earlierTurn);
};

const resolveClaudeForkUpToMessageId = Effect.fn("ClaudeAdapter.resolveForkUpToMessageId")(
  function* (input: ProviderAdapter.ProviderAdapterForkThreadInput) {
    if (input.providerTurnId === undefined || input.sourceProviderTurns === undefined) {
      return undefined;
    }

    const sourceTurns = input.sourceProviderTurns
      .filter((turn) => turn.providerThreadId === input.sourceProviderThread.id)
      .toSorted((left, right) => left.ordinal - right.ordinal);
    const boundaryIndex = sourceTurns.findIndex((turn) => turn.id === input.providerTurnId);
    if (boundaryIndex < 0) {
      return yield* new ProviderAdapter.ProviderAdapterForkThreadError({
        driver: CLAUDE_PROVIDER,
        providerThreadId: input.sourceProviderThread.id,
        cause: `Cannot fork Claude thread from provider turn ${input.providerTurnId}: source turn was not found in provider thread ${input.sourceProviderThread.id}.`,
      });
    }

    const boundaryNativeId = sourceTurns[boundaryIndex]?.nativeTurnRef?.nativeId;
    if (
      boundaryNativeId !== undefined &&
      boundaryNativeId !== null &&
      !isSyntheticClaudeTurnId(boundaryNativeId)
    ) {
      return boundaryNativeId;
    }

    // The head only marks this boundary when no later turn, finished or still running, wrote after it.
    if (sourceTurns.length === boundaryIndex + 1) {
      // Rollback pins the head but leaves the rolled-back turns in Claude's transcript.
      return yield* getNativeConversationHeadId(input.sourceProviderThread);
    }

    const compactionCursor = claudeCursorBeforeCompaction(
      sourceTurns,
      sourceTurns[boundaryIndex]!,
      input.message,
    );
    if (compactionCursor !== null) {
      return compactionCursor;
    }

    return yield* new ProviderAdapter.ProviderAdapterForkThreadError({
      driver: CLAUDE_PROVIDER,
      providerThreadId: input.sourceProviderThread.id,
      cause: `Cannot fork Claude thread from prior provider turn ${input.providerTurnId}: no SDK assistant message cursor was recorded for that turn.`,
    });
  },
);

const resolveClaudeRollbackResumeSessionAt = Effect.fn(
  "ClaudeAdapter.resolveRollbackResumeSessionAt",
)(function* (input: ProviderAdapter.ProviderAdapterRollbackThreadInput) {
  switch (input.target.type) {
    case "thread_start":
      return input.providerThread.nativeMetadata?.forkHeadMessageId ?? null;
    case "provider_turn": {
      const target = input.target;
      if (target.providerTurn.providerThreadId !== input.providerThread.id) {
        return yield* new ProviderAdapter.ProviderAdapterRollbackThreadError({
          driver: CLAUDE_PROVIDER,
          providerThreadId: input.providerThread.id,
          cause: `Cannot roll back Claude thread ${input.providerThread.id} to provider turn ${target.providerTurn.id}: target turn belongs to provider thread ${target.providerTurn.providerThreadId}.`,
        });
      }

      const cursor = claudeTurnCursor(target.providerTurn);
      if (cursor !== null) {
        return cursor;
      }

      const providerTurnsAfterTarget = input.providerThreadTurns.filter(
        (turn) => turn.ordinal > target.providerTurn.ordinal && isTerminalProviderTurn(turn),
      );
      if (providerTurnsAfterTarget.length === 0) {
        return null;
      }

      const compactionCursor = claudeCursorBeforeCompaction(
        input.providerThreadTurns,
        target.providerTurn,
        target.message,
      );
      if (compactionCursor !== null) {
        return compactionCursor;
      }

      return yield* new ProviderAdapter.ProviderAdapterRollbackThreadError({
        driver: CLAUDE_PROVIDER,
        providerThreadId: input.providerThread.id,
        cause: `Cannot roll back Claude thread ${input.providerThread.id} to provider turn ${target.providerTurn.id}: no SDK assistant message cursor was recorded for that turn.`,
      });
    }
  }
});

type ClaudeUserContent = SDKUserMessage["message"]["content"];
type ClaudeUserContentBlock = Exclude<ClaudeUserContent, string>[number];

const SUPPORTED_CLAUDE_IMAGE_MIME_TYPES = [
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
] as const;
type SupportedClaudeImageMimeType = (typeof SUPPORTED_CLAUDE_IMAGE_MIME_TYPES)[number];
const supportedClaudeImageMimeTypes = new Set<string>(SUPPORTED_CLAUDE_IMAGE_MIME_TYPES);

function isSupportedClaudeImageMimeType(
  mimeType: string,
): mimeType is SupportedClaudeImageMimeType {
  return supportedClaudeImageMimeTypes.has(mimeType);
}

/** Only valid decoded bytes decide: Claude rejects corrupted or mislabelled images, and they stay in the session after. */
export function claudeImageMediaType(bytes: Uint8Array): SupportedClaudeImageMimeType | undefined {
  const validated = validateImageBytes(bytes);
  return validated.ok && isSupportedClaudeImageMimeType(validated.mimeType)
    ? validated.mimeType
    : undefined;
}

export function makeClaudeUserMessage(input: {
  readonly text: string;
  readonly priority?: SDKUserMessage["priority"];
  readonly skills?: ReadonlyMap<string, ClaudeSkillTarget>;
  readonly skillMentionsFrom?: number;
  readonly uuid?: SDKUserMessage["uuid"];
}): SDKUserMessage {
  // Claude expands a skill only when `/name` starts the last text block.
  // Keep the whole request before that block; see ClaudeSkillDispatch.
  const dispatch =
    input.skills === undefined
      ? undefined
      : planClaudeSkillDispatch(input.text, input.skills, input.skillMentionsFrom);
  // Claude runs `/goal` only when it opens the prompt, so a goal stays one block.
  const isGoalCommand = parseGoalCommand({ text: input.text }) !== null;
  return {
    type: "user",
    message: {
      role: "user",
      content: isGoalCommand
        ? (dispatch?.leadingText ?? input.text)
        : dispatch
          ? [
              ...(dispatch.leadingText === undefined
                ? []
                : [{ type: "text" as const, text: dispatch.leadingText }]),
              { type: "text" as const, text: dispatch.commandText },
            ]
          : input.text,
    },
    parent_tool_use_id: null,
    ...(input.priority === undefined ? {} : { priority: input.priority }),
    ...(input.uuid === undefined ? {} : { uuid: input.uuid }),
  };
}

// Never decode streams just to enforce a provider limit. Only accept an explicit,
// uncompressed page tree whose /Count agrees with the visible page objects.
const estimateClaudePdfPages = (bytes: Buffer): number | null => {
  if (bytes.length > 20 * 1024 * 1024 || bytes.subarray(0, 5).toString() !== "%PDF-") return null;
  if (!bytes.subarray(-1024).includes("%%EOF")) return null;
  let pages = 0;
  let count = 0;
  let catalog = false;
  let pageTree = false;
  let previous = "";
  const delimiter = (byte: number) =>
    byte <= 32 || "()<>[]{}/%".includes(String.fromCharCode(byte));
  for (let i = 0; i < bytes.length;) {
    const byte = bytes[i]!;
    if (byte === 37) {
      while (i < bytes.length && bytes[i] !== 10 && bytes[i] !== 13) i++;
      continue;
    }
    if (byte <= 32) {
      i++;
      continue;
    }
    if (previous === "/Type" && byte !== 47) return null;
    if (previous === "/Kids") {
      if (byte !== 91) return null;
      previous = "";
    }
    if (byte === 40) {
      let depth = 1;
      for (i++; i < bytes.length && depth > 0; i++) {
        if (bytes[i] === 92) i++;
        else if (bytes[i] === 40) depth++;
        else if (bytes[i] === 41) depth--;
      }
      if (depth !== 0) return null;
      previous = "";
      continue;
    }
    if (byte === 60 && bytes[i + 1] !== 60) {
      i = bytes.indexOf(62, i + 1);
      if (i < 0) return null;
      i++;
      previous = "";
      continue;
    }
    if (byte === 60 && bytes[i + 1] === 60) {
      i += 2;
      previous = "";
      continue;
    }
    if (delimiter(byte) && byte !== 47) {
      i++;
      continue;
    }
    const start = i++;
    while (i < bytes.length && !delimiter(bytes[i]!)) i++;
    if (i - start > 64) return null;
    const token = bytes.toString("latin1", start, i);
    if (token.includes("#") || ["/ObjStm", "/XRef", "/Encrypt", "/Prev"].includes(token))
      return null;
    if (token === "stream") {
      i = bytes.indexOf("endstream", i);
      if (i < 0) return null;
      i += 9;
      previous = "";
      continue;
    }
    if (previous === "/Type") {
      if (token === "/Page") pages++;
      if (token === "/Catalog") catalog = true;
      if (token === "/Pages") pageTree = true;
    }
    if (previous === "/Count") {
      if (!/^[1-9]\d{0,8}$/.test(token)) return null;
      let next = i;
      while (next < bytes.length) {
        if (bytes[next]! <= 32) next++;
        else if (bytes[next] === 37) {
          while (next < bytes.length && bytes[next] !== 10 && bytes[next] !== 13) next++;
        } else break;
      }
      // A second scalar is an indirect reference, not a direct page count.
      if (next < bytes.length && !delimiter(bytes[next]!)) return null;
      count = Math.max(count, Number(token));
    }
    previous = token;
  }
  return catalog && pageTree && pages > 0 && count === pages ? pages : null;
};

export const CLAUDE_ATTACHMENT_MAX_BYTES = 28 * 1024 * 1024;
const CLAUDE_ATTACHMENT_MAX_PAGES = 100;

/** Request bytes a base64 image block of `size` file bytes takes, framing included. */
export const claudeImageBlockBytes = (size: number) => 4 * Math.ceil(size / 3) + 128;

function claudeRetainedBudget(entries: ReadonlyArray<object>) {
  let bytesUsed = 0;
  let pagesUsed = 0;
  for (const entry of entries) {
    const attachment = field(entry, "attachment");
    const content =
      field(attachment, "type") === "queued_command"
        ? field(attachment, "prompt")
        : field(entry, "type") === "user"
          ? field(field(entry, "message"), "content")
          : undefined;
    if (typeof content === "string") bytesUsed += Buffer.byteLength(encodeClaudeJson(content));
    if (!Array.isArray(content)) continue;
    const blocks = content.filter((block) => field(block, "type") !== "tool_result");
    if (blocks.length === 0) continue;
    bytesUsed += Buffer.byteLength(encodeClaudeJson(blocks));
    for (const block of blocks) {
      if (field(block, "type") !== "document") continue;
      const data = field(field(block, "source"), "data");
      const pages =
        typeof data === "string" ? estimateClaudePdfPages(Buffer.from(data, "base64")) : null;
      pagesUsed += pages ?? CLAUDE_ATTACHMENT_MAX_PAGES;
    }
  }
  return { bytesUsed, pagesUsed };
}

const makeClaudeAttachmentBudget = (used?: { pagesUsed: number; bytesUsed: number }) => ({
  committed: { pages: used?.pagesUsed ?? 0, bytes: used?.bytesUsed ?? 0 },
  pending: { pages: 0, bytes: 0 },
  compacting: null as { pages: number; bytes: number } | null,
  get remainingPages() {
    return CLAUDE_ATTACHMENT_MAX_PAGES - this.committed.pages - this.pending.pages;
  },
  get remainingBytes() {
    return CLAUDE_ATTACHMENT_MAX_BYTES - this.committed.bytes - this.pending.bytes;
  },
});

const joinFallbackText = (earlier: string, current: string) =>
  earlier.length === 0 ? current : current.length === 0 ? earlier : `${earlier}\n\n${current}`;

const reserveClaudePdfBudget = (
  budget: ReturnType<typeof makeClaudeAttachmentBudget>,
  persist: Effect.Effect<void>,
) =>
  Effect.acquireRelease(
    Effect.sync(() => ({
      budget,
      pages: 0,
      bytes: 0,
      delivered: false,
      refunded: false,
      // Delivered while compaction ran, so outside the history it removes.
      afterCompactionStart: false,
      commit() {
        if (this.delivered) return;
        this.delivered = true;
        this.afterCompactionStart = budget.compacting !== null;
        budget.pending.pages -= this.pages;
        budget.pending.bytes -= this.bytes;
        budget.committed.pages += this.pages;
        budget.committed.bytes += this.bytes;
      },
      // Claude dropped the message unread, so its files never entered the session.
      refund() {
        if (!this.delivered || this.refunded) return;
        this.refunded = true;
        budget.committed.pages -= this.pages;
        budget.committed.bytes -= this.bytes;
        // Out of what a running compaction's boundary releases too.
        if (budget.compacting !== null && !this.afterCompactionStart) {
          budget.compacting.pages -= this.pages;
          budget.compacting.bytes -= this.bytes;
        }
      },
    })),
    (reservation) =>
      Effect.sync(() => {
        if (reservation.delivered) return;
        budget.pending.pages -= reservation.pages;
        budget.pending.bytes -= reservation.bytes;
      }).pipe(Effect.andThen(persist)),
  );

type ClaudeAppContext = NonNullable<ProviderAdapter.ProviderAdapterTurnInput["appContext"]>;

// Digests keep the persisted record of delivered notes small; notes can be 16 KiB each.
const claudeAppContextDigests = (appContext: ClaudeAppContext): ReadonlyMap<string, string> =>
  new Map(
    appContext.map((entry) => [
      entry.key,
      NodeCrypto.createHash("sha256").update(entry.text).digest("base64url"),
    ]),
  );

const unseenClaudeAppContext = (
  appContext: ClaudeAppContext,
  seen: ReadonlyMap<string, string> | undefined,
): ClaudeAppContext => {
  const digests = claudeAppContextDigests(appContext);
  return appContext.filter((entry) => seen?.get(entry.key) !== digests.get(entry.key));
};

const CLAUDE_APP_CONTEXT_TEXTS_MAX = 128;

// MCP app notes are app-written, so they go as quoted user input like Codex's untrusted context.
// A slash command runs only when it opens a plain-text prompt; its note waits for the next turn.
// Returns `message` itself when it adds nothing.
const withClaudeAppContext = (
  message: SDKUserMessage,
  appContext: ClaudeAppContext,
  reservation: Effect.Success<ReturnType<typeof reserveClaudePdfBudget>>,
): SDKUserMessage => {
  const { content, role } = message.message;
  if (
    appContext.length === 0 ||
    role === "system" ||
    (typeof content === "string" && ProviderAdapter.opensWithSlashCommand(content))
  ) {
    return message;
  }
  const contextBlocks = renderClaudeAppContextBlocks(appContext).map((text) => ({
    type: "text" as const,
    text,
  }));
  const bytes = Buffer.byteLength(encodeClaudeJson(contextBlocks));
  reservation.budget.pending.bytes += bytes;
  reservation.bytes += bytes;
  return {
    ...message,
    message: {
      role,
      content: [
        ...contextBlocks,
        ...(typeof content === "string" ? [{ type: "text" as const, text: content }] : content),
      ],
    },
  };
};

const makeClaudeUserMessageWithAttachments = Effect.fnUntraced(function* (input: {
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly priority?: SDKUserMessage["priority"];
  readonly uuid?: SDKUserMessage["uuid"];
  readonly attachmentsDir: string;
  readonly fileSystem: FileSystem.FileSystem;
  readonly resolveExtractedTextPath: (path: string) => Effect.Effect<string | undefined>;
  readonly pdfReservation: Effect.Success<ReturnType<typeof reserveClaudePdfBudget>>;
  readonly skills?: ReadonlyMap<string, ClaudeSkillTarget>;
  readonly skillMentionsFrom?: number;
}) {
  if (input.attachments.length === 0) {
    const message = makeClaudeUserMessage({
      text: input.text,
      ...(input.skills === undefined ? {} : { skills: input.skills }),
      ...(input.skillMentionsFrom === undefined
        ? {}
        : { skillMentionsFrom: input.skillMentionsFrom }),
      ...(input.priority === undefined ? {} : { priority: input.priority }),
      ...(input.uuid === undefined ? {} : { uuid: input.uuid }),
    });
    const bytes = Buffer.byteLength(encodeClaudeJson(message.message.content));
    input.pdfReservation.budget.pending.bytes += bytes;
    input.pdfReservation.bytes += bytes;
    return message;
  }

  const textWithAttachmentPaths = yield* providerMessageTextWithAttachmentPaths({
    text: input.text,
    attachments: input.attachments,
    resolveExtractedTextPath: input.resolveExtractedTextPath,
    resolveAttachmentPath: (attachment) =>
      resolveAttachmentPath({ attachmentsDir: input.attachmentsDir, attachment }),
  });

  const dispatch =
    input.skills === undefined
      ? undefined
      : planClaudeSkillDispatch(textWithAttachmentPaths, input.skills, input.skillMentionsFrom);
  const content: Array<ClaudeUserContentBlock> = [];
  // Base64 adds a third to the payload. Leave room below Anthropic's 32 MB
  // request limit for text, instructions, and SDK framing. The SDK does not
  // expose document/context-window capabilities, so use the 100-page limit
  // that also applies to models with less than a 1M-token context window.
  if (dispatch?.leadingText !== undefined) {
    content.push({ type: "text", text: dispatch.leadingText });
  }

  // Reserve all text (including any corrupted-image warnings) and actual image bytes before
  // considering any document, including images that follow it in attachment order.
  const images = new Map<number, ClaudeUserContentBlock>();
  const corruptedImageNotes: Array<string> = [];
  const validatedImages: Array<{
    readonly index: number;
    readonly bytes: Uint8Array;
    readonly mediaType: SupportedClaudeImageMimeType;
  }> = [];
  for (const [index, attachment] of input.attachments.entries()) {
    if (attachment.type !== "image") continue;
    const attachmentPath = resolveAttachmentPath({
      attachmentsDir: input.attachmentsDir,
      attachment,
    });
    if (attachmentPath === null) {
      return yield* new ProviderAdapter.ProviderAdapterProtocolError({
        driver: CLAUDE_PROVIDER,
        detail: `Invalid attachment id '${attachment.id}'`,
      });
    }
    const bytes = yield* input.fileSystem.readFile(attachmentPath).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderAdapter.ProviderAdapterProtocolError({
            driver: CLAUDE_PROVIDER,
            detail: `Failed to read attachment '${attachment.id}'`,
            reason: "attachment_unreadable",
            payload: cause,
          }),
      ),
    );
    const validated = validateImageBytes(bytes, { declaredMimeType: attachment.mimeType });
    // Corrupted or unsupported formats (such as HEIC) stay as the path in the message text.
    if (!validated.ok || !isSupportedClaudeImageMimeType(validated.mimeType)) {
      if (!validated.ok && (validated.mimeType !== null || bytes.length === 0)) {
        if (validated.mimeType !== null) {
          yield* FeatureMetrics.count(FeatureMetrics.mediaImageRejections, {
            stage: "provider_prompt",
            format: FeatureMetrics.imageFormatLabel(validated.mimeType),
          });
        }
        yield* Effect.logWarning("Skipping corrupted inline image attachment for Claude prompt", {
          bytes: bytes.length,
          detail: validated.detail,
        });
        corruptedImageNotes.push(
          formatCorruptedImageNote(attachment.name, bytes.length, validated.detail, "Read"),
        );
      }
      continue;
    }
    validatedImages.push({ index, bytes, mediaType: validated.mimeType });
  }
  const finalText =
    corruptedImageNotes.length === 0
      ? textWithAttachmentPaths
      : textWithAttachmentPaths.length > 0
        ? `${textWithAttachmentPaths}\n\n${corruptedImageNotes.join("\n")}`
        : corruptedImageNotes.join("\n");
  const textBytes = Buffer.byteLength(
    encodeClaudeJson(
      dispatch
        ? [
            ...(dispatch.leadingText === undefined
              ? []
              : [{ type: "text", text: dispatch.leadingText }]),
            ...(corruptedImageNotes.length === 0
              ? []
              : [{ type: "text", text: corruptedImageNotes.join("\n") }]),
            { type: "text", text: dispatch.commandText },
          ]
        : [{ type: "text", text: finalText }],
    ),
  );
  input.pdfReservation.budget.pending.bytes += textBytes;
  input.pdfReservation.bytes += textBytes;
  for (const entry of validatedImages) {
    const retainedBytes = claudeImageBlockBytes(entry.bytes.length);
    if (retainedBytes > input.pdfReservation.budget.remainingBytes) continue;
    input.pdfReservation.budget.pending.bytes += retainedBytes;
    input.pdfReservation.bytes += retainedBytes;
    const block: ClaudeUserContentBlock = {
      type: "image",
      source: {
        type: "base64",
        media_type: entry.mediaType,
        data: Buffer.from(entry.bytes).toString("base64"),
      },
    };
    images.set(entry.index, block);
  }
  for (const [index, attachment] of input.attachments.entries()) {
    if (attachment.type === "file") {
      if (
        input.pdfReservation.budget.remainingPages <= 0 ||
        attachment.mimeType.toLowerCase().split(";", 1)[0]?.trim() !== "application/pdf" ||
        ("source" in attachment && attachment.source?._tag === "pasted-text")
      )
        continue;
      const attachmentPath = resolveAttachmentPath({
        attachmentsDir: input.attachmentsDir,
        attachment,
      });
      if (attachmentPath === null) continue;
      const remainingBytes = Math.min(
        PROVIDER_SEND_TURN_MAX_FILE_BYTES,
        20 * 1024 * 1024,
        Math.floor(((input.pdfReservation.budget.remainingBytes - 1024) * 3) / 4),
      );
      const info = yield* input.fileSystem
        .stat(attachmentPath)
        .pipe(Effect.orElseSucceed(() => null));
      if (info?.type !== "File" || Number(info.size) > remainingBytes || remainingBytes <= 0)
        continue;
      const bytes = yield* input.fileSystem
        .stream(attachmentPath, { bytesToRead: remainingBytes + 1 })
        .pipe(
          Stream.runCollect,
          Effect.map((chunks) => Buffer.concat(chunks)),
          Effect.orElseSucceed(() => null),
        );
      if (bytes === null || bytes.length > remainingBytes) continue;
      const pageCount = estimateClaudePdfPages(bytes);
      if (pageCount === null) {
        yield* Effect.logDebug("Claude PDF page count is unknown; keeping attachment path-only.");
        continue;
      }
      const retainedBytes = 4 * Math.ceil(bytes.length / 3) + 128;
      if (
        pageCount <= 0 ||
        pageCount > input.pdfReservation.budget.remainingPages ||
        retainedBytes > input.pdfReservation.budget.remainingBytes
      )
        continue;
      input.pdfReservation.budget.pending.pages += pageCount;
      input.pdfReservation.pages += pageCount;
      const block: ClaudeUserContentBlock = {
        type: "document",
        source: { type: "base64", media_type: "application/pdf", data: bytes.toString("base64") },
      };
      input.pdfReservation.budget.pending.bytes += retainedBytes;
      input.pdfReservation.bytes += retainedBytes;
      content.push(block);
      continue;
    }
    const image = images.get(index);
    if (image !== undefined) content.push(image);
  }

  // Images must precede the command block for skill expansion.
  if (dispatch) {
    if (corruptedImageNotes.length > 0) {
      content.push({ type: "text", text: corruptedImageNotes.join("\n") });
    }
    content.push({ type: "text", text: dispatch.commandText });
  } else if (finalText.length > 0) {
    content.push({ type: "text", text: finalText });
  }

  return {
    type: "user",
    message: {
      role: "user",
      content,
    },
    parent_tool_use_id: null,
    ...(input.priority === undefined ? {} : { priority: input.priority }),
    ...(input.uuid === undefined ? {} : { uuid: input.uuid }),
  } satisfies SDKUserMessage;
});

export function isClaudePromptUuid(value: string): value is NonNullable<SDKUserMessage["uuid"]> {
  return /^[^-]+-[^-]+-[^-]+-[^-]+-[^-]+$/.test(value);
}

type ClaudeAssistantContentBlock = SDKAssistantMessage["message"]["content"][number];
type ClaudeToolUseContentBlock = Extract<
  ClaudeAssistantContentBlock,
  {
    readonly id: string;
    readonly name: string;
    readonly input: unknown;
  }
>;
type ClaudeAssistantToolResultContentBlock = Extract<
  ClaudeAssistantContentBlock,
  {
    readonly tool_use_id: string;
  }
>;
type ClaudeUserToolResultContentBlock = Extract<
  ClaudeUserContentBlock,
  {
    readonly tool_use_id: string;
  }
>;
type ClaudeToolResultContentBlock =
  | ClaudeAssistantToolResultContentBlock
  | ClaudeUserToolResultContentBlock;
type ClaudeTypedToolResultContentBlock = Exclude<
  ClaudeToolResultContentBlock,
  { readonly type: "mcp_tool_result" | "tool_result" }
>;
type ClaudeTypedToolResultContent = ClaudeTypedToolResultContentBlock["content"];
type ClaudeToolResultOutput =
  | Extract<ClaudeToolResultContentBlock, { readonly type: "tool_result" }>["content"]
  | Extract<ClaudeToolResultContentBlock, { readonly type: "mcp_tool_result" }>["content"]
  | ClaudeTypedToolResultContent;

function assertNever(value: never): never {
  throw new Error(`Unhandled Claude SDK variant: ${jsonStringifyForTool(value)}`);
}

const ClaudeRuntimeReadOnlyFullAccessSandboxPolicy = Schema.Struct({
  type: Schema.Literal("readOnly"),
  access: Schema.Struct({
    type: Schema.Literal("fullAccess"),
  }),
});
const isClaudeRuntimeReadOnlyFullAccessSandboxPolicy = Schema.is(
  ClaudeRuntimeReadOnlyFullAccessSandboxPolicy,
);

function readOnlyPolicyAllowsGlobalReads(
  runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy,
): boolean {
  return (
    runtimePolicy.sandboxPolicy !== undefined &&
    isClaudeRuntimeReadOnlyFullAccessSandboxPolicy(runtimePolicy.sandboxPolicy)
  );
}

export interface ClaudeRuntimeQueryPolicy {
  readonly permissionMode: PermissionMode;
  readonly tools?: ClaudeAgentSdkQueryTools;
  readonly allowedTools?: ReadonlyArray<string>;
  readonly allowDangerouslySkipPermissions?: true;
  readonly installPermissionCallback: boolean;
}

interface ClaudeBypassAvailability {
  readonly bypassDisabled: boolean;
  readonly autoDisabled: boolean;
  /** The settings that turn auto mode off; the broadest one when several do. */
  readonly autoDisabledBy?: ProviderRuntimeModeLimitReason;
}

const CLAUDE_BYPASS_FULLY_AVAILABLE: ClaudeBypassAvailability = {
  bypassDisabled: false,
  autoDisabled: false,
};

export function claudeRuntimeQueryPolicyForRuntimePolicy(
  runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy,
  availability: ClaudeBypassAvailability = CLAUDE_BYPASS_FULLY_AVAILABLE,
): ClaudeRuntimeQueryPolicy {
  const requestedMode = permissionModeForClaudeRuntimePolicy(runtimePolicy);
  const downgraded = requestedMode === "bypassPermissions" && availability.bypassDisabled;
  const permissionMode = downgraded
    ? availability.autoDisabled
      ? "default"
      : "auto"
    : requestedMode;
  const readOnlyTools =
    sandboxPolicyKindForClaudeRuntimePolicy(runtimePolicy) === "readOnly"
      ? CLAUDE_READ_ONLY_ALLOWED_TOOLS
      : undefined;
  const allowedTools =
    readOnlyTools !== undefined && readOnlyPolicyAllowsGlobalReads(runtimePolicy)
      ? readOnlyTools
      : undefined;
  // acceptEdits approves edits before the callback; the callback must ask for everything else.
  // Auto sends back what its review leaves open, and every tool where Claude cannot run in Auto.
  const installPermissionCallback =
    downgraded ||
    permissionMode === "auto" ||
    (runtimePolicy.approvalPolicy === undefined
      ? runtimePolicy.runtimeMode === "approval-required" ||
        runtimePolicy.runtimeMode === "auto-accept-edits"
      : runtimePolicy.approvalPolicy !== "never");

  if (permissionMode === "plan") {
    return {
      permissionMode,
      ...(readOnlyTools === undefined ? {} : { tools: readOnlyTools }),
      ...(allowedTools === undefined ? {} : { allowedTools }),
      // Claude routes Plan-mode writes to the callback even in Auto or Full access.
      installPermissionCallback: true,
    };
  }

  return {
    permissionMode,
    ...(readOnlyTools === undefined ? {} : { tools: readOnlyTools }),
    ...(allowedTools === undefined ? {} : { allowedTools }),
    ...(permissionMode === "bypassPermissions" ? { allowDangerouslySkipPermissions: true } : {}),
    installPermissionCallback,
  };
}

const ClaudeBypassSettings = Schema.StructWithRest(
  Schema.Struct({
    disableAutoMode: Schema.optionalKey(Schema.Literals(["disable", false])),
    permissions: Schema.optionalKey(
      Schema.StructWithRest(
        Schema.Struct({
          disableBypassPermissionsMode: Schema.optionalKey(Schema.Literals(["disable", false])),
          disableAutoMode: Schema.optionalKey(Schema.Literals(["disable", false])),
        }),
        [Schema.Record(Schema.String, Schema.Unknown)],
      ),
    ),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);
const decodeClaudeBypassSettings = Schema.decodeUnknownEffect(
  fromLenientJson(ClaudeBypassSettings),
);
const decodeClaudeLaunchArgBypassSettings = Schema.decodeUnknownEffect(ClaudeBypassSettings);

function claudeSdkBypassSettings(settings: typeof ClaudeBypassSettings.Type) {
  const { disableAutoMode, permissions, ...rest } = settings;
  const {
    disableBypassPermissionsMode,
    disableAutoMode: nestedAutoMode,
    ...permissionRest
  } = permissions ?? {};
  return {
    ...rest,
    ...(disableAutoMode === "disable" ? { disableAutoMode } : {}),
    ...(permissions
      ? {
          permissions: {
            ...permissionRest,
            ...(disableBypassPermissionsMode === "disable" ? { disableBypassPermissionsMode } : {}),
            ...(nestedAutoMode === "disable" ? { disableAutoMode: nestedAutoMode } : {}),
          },
        }
      : {}),
  };
}

// --settings travels to the SDK as options.settings, whose type only allows "disable".
// Shapes the schema rejects keep their current pass-through; resolveBypassAvailability
// already treats them as a bypass failure.
const decodeClaudeLaunchArgBypassSettingsOption = Schema.decodeUnknownOption(ClaudeBypassSettings);
function claudeSdkLaunchArgSettings(settings: ClaudeSdkSettings): ClaudeSdkSettings {
  const decoded = decodeClaudeLaunchArgBypassSettingsOption(settings);
  return Option.isNone(decoded)
    ? settings
    : (claudeSdkBypassSettings(decoded.value) as ClaudeSdkSettings);
}

/** --settings with the thread's skill switches on top: a skill either one turns off stays off. */
function withThreadSkillSettings(
  launch: ClaudeSdkSettings | undefined,
  thread: ClaudeSdkSettings | undefined,
): ClaudeSdkSettings | undefined {
  if (launch === undefined || thread === undefined) return launch ?? thread;
  // A shallow spread would drop the user's --settings permissions under the thread's own.
  const permissions =
    launch.permissions === undefined || thread.permissions === undefined
      ? (thread.permissions ?? launch.permissions)
      : {
          ...launch.permissions,
          ...thread.permissions,
          deny: [...(launch.permissions.deny ?? []), ...(thread.permissions.deny ?? [])],
          ask: [...(launch.permissions.ask ?? []), ...(thread.permissions.ask ?? [])],
        };
  const disabledMcpjsonServers = [
    ...new Set([
      ...(launch.disabledMcpjsonServers ?? []),
      ...(thread.disabledMcpjsonServers ?? []),
    ]),
  ];
  return {
    ...launch,
    ...thread,
    skillOverrides: { ...launch.skillOverrides, ...thread.skillOverrides },
    // Onicode only raises the listing budget; the user's higher one stays.
    ...(typeof launch.skillListingBudgetFraction === "number" &&
    typeof thread.skillListingBudgetFraction === "number"
      ? {
          skillListingBudgetFraction: Math.max(
            launch.skillListingBudgetFraction,
            thread.skillListingBudgetFraction,
          ),
        }
      : {}),
    ...(launch.enabledPlugins === undefined || thread.enabledPlugins === undefined
      ? {}
      : { enabledPlugins: { ...launch.enabledPlugins, ...thread.enabledPlugins } }),
    ...(permissions === undefined ? {} : { permissions }),
    ...(launch.env === undefined || thread.env === undefined
      ? {}
      : { env: { ...launch.env, ...thread.env } }),
    ...(disabledMcpjsonServers.length === 0 ? {} : { disabledMcpjsonServers }),
    ...(launch.deniedMcpServers === undefined && thread.deniedMcpServers === undefined
      ? {}
      : {
          deniedMcpServers: [
            ...(launch.deniedMcpServers ?? []),
            ...(thread.deniedMcpServers ?? []),
          ],
        }),
  };
}

const ClaudePromptCacheTtl = Schema.Literals(["5m", "1h"]);
const decodeClaudePromptCacheTtl = Schema.decodeUnknownOption(ClaudePromptCacheTtl);
const decodeClaudeSubagentCacheSettings = Schema.decodeUnknownEffect(
  fromLenientJson(
    Schema.StructWithRest(
      Schema.Struct({ subagentPromptCacheTtl: Schema.optionalKey(ClaudePromptCacheTtl) }),
      [Schema.Record(Schema.String, Schema.Unknown)],
    ),
  ),
);
const decodeClaudeCompactSettings = Schema.decodeUnknownOption(
  fromLenientJson(
    Schema.Struct({
      autoCompactEnabled: Schema.optionalKey(Schema.Unknown),
      precomputeCompactionEnabled: Schema.optionalKey(Schema.Unknown),
      autoCompactWindow: Schema.optionalKey(Schema.Unknown),
      modelSettings: Schema.optionalKey(Schema.Unknown),
    }),
  ),
);
const decodeClaudeCompactWindow = Schema.decodeUnknownOption(Schema.Int);
// Claude Code reads token-count env values like "400k" or "1M": trimmed, optional k/m multiplier.
const parseClaudeEnvTokenCount = (value: string) => {
  const trimmed = value.trim();
  const suffix = trimmed.slice(-1).toLowerCase();
  const multiplier = suffix === "k" ? 1_000 : suffix === "m" ? 1_000_000 : 1;
  return Number(multiplier === 1 ? trimmed : trimmed.slice(0, -1)) * multiplier;
};
const decodeClaudeEnvSettings = Schema.decodeUnknownOption(
  fromLenientJson(
    Schema.StructWithRest(
      Schema.Struct({ env: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)) }),
      [Schema.Record(Schema.String, Schema.Unknown)],
    ),
  ),
);

function claudeBypassAvailability(
  settings: typeof ClaudeBypassSettings.Type,
): ClaudeBypassAvailability {
  return {
    bypassDisabled: settings.permissions?.disableBypassPermissionsMode === "disable",
    autoDisabled:
      settings.disableAutoMode === "disable" || settings.permissions?.disableAutoMode === "disable",
  };
}

const CLAUDE_AUTO_DISABLED_BY_ORDER = [
  "managed-settings",
  "user-settings",
  "project-settings",
] as const satisfies ReadonlyArray<ProviderRuntimeModeLimitReason>;

/**
 * Which of Claude's permission modes its settings turn off for `cwd`, read from the settings
 * files without starting Claude. A setting cannot say what Claude decides at start-up, so a mode
 * reported available here can still be refused.
 */
export const resolveClaudeModeAvailability = Effect.fn("ClaudeAdapter.resolveModeAvailability")(
  function* (input: {
    readonly settings: ClaudeSettings;
    readonly homePath: string;
    /** The SDK's user source is the host's home, so a custom one is read here. */
    readonly customHome: boolean;
    readonly cwd: string | null;
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly resolveSettings?: typeof resolveClaudeSettings;
  }) {
    const { fileSystem, path, homePath, customHome, cwd } = input;
    const resolveSettings = input.resolveSettings ?? resolveClaudeSettings;
    const readBypassSettings = (filePath: string) =>
      fileSystem.readFileString(filePath).pipe(
        Effect.flatMap(decodeClaudeBypassSettings),
        Effect.catchReason("PlatformError", "NotFound", () =>
          Effect.succeed({} as typeof ClaudeBypassSettings.Type),
        ),
      );
    // resolveSettings does not initialize remote-cache eligibility in the SDK host.
    // Keep the payload intact so the SDK also honors managedSourcesBehavior.
    const remote = yield* readBypassSettings(path.join(homePath, "remote-settings.json"));
    const home = customHome ? yield* readBypassSettings(path.join(homePath, "settings.json")) : {};
    const resolved = yield* Effect.tryPromise({
      try: () =>
        resolveSettings({
          ...(cwd === null ? {} : { cwd }),
          settingSources: customHome ? ["project", "local"] : ["user", "project", "local"],
          serverManagedSettings: claudeSdkBypassSettings(remote),
        }),
      catch: (cause) => queryRunnerError(cause, "resolveSettings"),
    });
    const launchArgSettings = yield* readClaudeLaunchArgSettings({
      settings: input.settings,
      cwd,
      fileSystem,
      path,
    });
    const launch = yield* decodeClaudeLaunchArgBypassSettings(launchArgSettings ?? {});
    const sources = [resolved.effective, home, remote, launch].map(claudeBypassAvailability);
    const autoDisabledBy = new Set<ProviderRuntimeModeLimitReason>();
    if (claudeBypassAvailability(remote).autoDisabled) autoDisabledBy.add("managed-settings");
    // Onicode's own launch arguments and a custom Claude home are the person's, like user settings.
    if ([home, launch].some((source) => claudeBypassAvailability(source).autoDisabled)) {
      autoDisabledBy.add("user-settings");
    }
    for (const { source, settings } of resolved.sources) {
      if (!claudeBypassAvailability(settings).autoDisabled) continue;
      autoDisabledBy.add(
        source === "managed"
          ? "managed-settings"
          : source === "user"
            ? "user-settings"
            : source === "project" || source === "local"
              ? "project-settings"
              : "settings",
      );
    }
    const autoDisabled = sources.some((source) => source.autoDisabled);
    return {
      bypassDisabled: sources.some((source) => source.bypassDisabled),
      autoDisabled,
      ...(autoDisabled
        ? {
            autoDisabledBy:
              CLAUDE_AUTO_DISABLED_BY_ORDER.find((reason) => autoDisabledBy.has(reason)) ??
              ("settings" as const),
          }
        : {}),
    } satisfies ClaudeBypassAvailability;
  },
);

/**
 * What a thread shows when it was asked for Auto and Claude is not running in it. The row shows
 * one line, so the consequence and the reason come first.
 */
export function claudeAutoModeUnavailableNotice(
  reason: ProviderRuntimeModeLimitReason | undefined,
): string {
  const switchMode = "Switch this thread to Supervised or Auto-accept edits";
  switch (reason) {
    case "managed-settings":
      return `Asking about each action: your organization's Claude settings turn auto mode off. ${switchMode}.`;
    case "user-settings":
      return `Asking about each action: your Claude settings turn auto mode off. ${switchMode}, or change the setting.`;
    case "project-settings":
      return `Asking about each action: this project's Claude settings turn auto mode off. ${switchMode}, or change the setting.`;
    case "settings":
      return `Asking about each action: Claude's settings turn auto mode off. ${switchMode}, or change the setting.`;
    case undefined:
      return `Asking about each action: Claude's auto mode is unavailable here, and Claude did not say why. Some models have none. ${switchMode}, or try another model.`;
  }
}

function claudeRuntimeQueryPolicyKey(policy: ClaudeRuntimeQueryPolicy): string {
  return JSON.stringify({
    permissionMode: policy.permissionMode,
    tools: policy.tools,
    allowedTools: policy.allowedTools,
    allowDangerouslySkipPermissions: policy.allowDangerouslySkipPermissions,
    installPermissionCallback: policy.installPermissionCallback,
  });
}

// Live-query reuse must include MCP pre-approvals, which can differ for the same policy key.
export function claudeEffectiveQueryPolicyKey(
  queryPolicy: ClaudeRuntimeQueryPolicy,
  mcpOverrides: {
    readonly allowedTools?: ReadonlyArray<string>;
    readonly mcpServers?: ClaudeQueryOptions["mcpServers"];
    readonly sdkSettings?: ClaudeSdkSettings;
    readonly strictMcpConfig?: true;
  },
  // Folders are fixed when a query starts, so a changed list needs a new one.
  workspace?: ProviderAdapter.ProviderAdapterRuntimePolicy["workspace"],
  // Plugins load at process start too.
  pluginViews: ReadonlyArray<string> = [],
): string {
  return JSON.stringify({
    workspace,
    ...(pluginViews.length === 0 ? {} : { pluginViews }),
    runtimePolicy: claudeRuntimeQueryPolicyKey({
      ...queryPolicy,
      ...(mcpOverrides.allowedTools === undefined
        ? {}
        : { allowedTools: mcpOverrides.allowedTools }),
    }),
    mcpServers: mcpOverrides.mcpServers,
    // Skill switches load at process start, so a change reopens the query.
    sdkSettings: mcpOverrides.sdkSettings,
    strictMcpConfig: mcpOverrides.strictMcpConfig,
  });
}

type ClaudeToolItemType = Extract<
  OrchestrationV2TurnItem["type"],
  "command_execution" | "file_change" | "dynamic_tool" | "web_search"
>;

interface ClaudeToolClassification {
  readonly normalizedName: string;
  readonly itemType: ClaudeToolItemType;
  readonly requestKind: ProviderRequestKind;
}

function normalizedClaudeToolName(toolName: string): string {
  return toolName.toLowerCase().replaceAll(/[\s_-]/g, "");
}

const CLAUDE_KNOWN_TOOL_CLASSIFICATIONS: Record<
  string,
  {
    readonly itemType: ClaudeToolItemType;
    readonly requestKind: ProviderRequestKind;
  }
> = {
  agent: { itemType: "dynamic_tool", requestKind: "command" },
  bash: { itemType: "command_execution", requestKind: "command" },
  edit: { itemType: "file_change", requestKind: "file-change" },
  glob: { itemType: "dynamic_tool", requestKind: "file-read" },
  grep: { itemType: "dynamic_tool", requestKind: "file-read" },
  ls: { itemType: "dynamic_tool", requestKind: "file-read" },
  monitor: { itemType: "dynamic_tool", requestKind: "command" },
  multiedit: { itemType: "file_change", requestKind: "file-change" },
  notebookedit: { itemType: "file_change", requestKind: "file-change" },
  powershell: { itemType: "command_execution", requestKind: "command" },
  read: { itemType: "dynamic_tool", requestKind: "file-read" },
  sendmessage: { itemType: "dynamic_tool", requestKind: "command" },
  task: { itemType: "dynamic_tool", requestKind: "command" },
  taskstop: { itemType: "dynamic_tool", requestKind: "command" },
  todowrite: { itemType: "dynamic_tool", requestKind: "command" },
  toolsearch: { itemType: "dynamic_tool", requestKind: "command" },
  webfetch: { itemType: "web_search", requestKind: "command" },
  websearch: { itemType: "web_search", requestKind: "command" },
  write: { itemType: "file_change", requestKind: "file-change" },
};

function classifyClaudeNativeTool(toolName: string): ClaudeToolClassification {
  const normalizedName = normalizedClaudeToolName(toolName);
  const known = CLAUDE_KNOWN_TOOL_CLASSIFICATIONS[normalizedName];
  return known === undefined
    ? {
        normalizedName,
        itemType: "dynamic_tool",
        requestKind: "command",
      }
    : {
        normalizedName,
        ...known,
      };
}

function providerRequestKindFromClaudeTool(toolName: string): ProviderRequestKind {
  return classifyClaudeNativeTool(toolName).requestKind;
}

function isClaudeWebSearchOutput(output: unknown): output is WebSearchOutput {
  return (
    typeof output === "object" &&
    output !== null &&
    typeof Reflect.get(output, "query") === "string" &&
    Array.isArray(Reflect.get(output, "results")) &&
    typeof Reflect.get(output, "durationSeconds") === "number"
  );
}

const ClaudeNativeToolInputRecord = Schema.Record(Schema.String, Schema.Unknown);
type ClaudeNativeToolInputRecord = typeof ClaudeNativeToolInputRecord.Type;
const isClaudeNativeToolInputRecord = Schema.is(ClaudeNativeToolInputRecord);

type ClaudeNativeToolInput =
  | {
      readonly type: "record";
      readonly value: ClaudeNativeToolInputRecord;
    }
  | {
      readonly type: "non_record";
      readonly value: unknown;
    };

const EMPTY_CLAUDE_NATIVE_TOOL_INPUT = {
  type: "record",
  value: {},
} satisfies ClaudeNativeToolInput;

function claudeNativeToolInputFromUnknown(input: unknown): ClaudeNativeToolInput {
  return isClaudeNativeToolInputRecord(input)
    ? { type: "record", value: input }
    : { type: "non_record", value: input };
}

function claudeNativeToolInputFromRecord(input: Record<string, unknown>): ClaudeNativeToolInput {
  return { type: "record", value: input };
}

function claudeNativeToolInputValue(input: ClaudeNativeToolInput): unknown {
  return input.value;
}

function inputRecordValue(input: ClaudeNativeToolInput, key: string): unknown {
  return input.type === "record" ? input.value[key] : undefined;
}

function firstStringInputField(
  input: ClaudeNativeToolInput,
  keys: ReadonlyArray<string>,
): string | undefined {
  for (const key of keys) {
    const value = inputRecordValue(input, key);
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

function jsonStringifyForTool(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  return JSON.stringify(value) ?? String(value);
}

function commandInputFromClaudeTool(toolName: string, input: ClaudeNativeToolInput): string {
  return (
    firstStringInputField(input, ["command", "cmd", "script"]) ??
    `${toolName}: ${jsonStringifyForTool(claudeNativeToolInputValue(input))}`
  );
}

// background_tasks_changed can include subagents already counted by their lifecycle.
const CLAUDE_OPAQUE_BACKGROUND_TASK_KINDS: ReadonlyMap<
  string,
  Exclude<OrchestrationV2PendingBackgroundTask["kind"], "subagent">
> = new Map([["local_bash", "command"]]);

// Claude Code 2.1.292 defers its goal Stop hook for these subagent types.
// local_bash tasks defer it through the opaque-task roster.
const CLAUDE_GOAL_DEFERRING_TASK_TYPES: ReadonlySet<string> = new Set([
  "local_agent",
  "remote_agent",
  "in_process_teammate",
  "local_workflow",
]);

function isClaudeOpaqueBackgroundTaskType(taskType: string | null | undefined): boolean {
  return typeof taskType === "string" && CLAUDE_OPAQUE_BACKGROUND_TASK_KINDS.has(taskType);
}

function claudePendingBackgroundTask(input: {
  readonly taskId: string;
  readonly taskType: string | null;
  // Only the launching Monitor tool distinguishes a local_bash Monitor from background Bash.
  readonly startedByMonitor: boolean;
  readonly description: string | undefined;
  // Undeclared SDK field: the subagent whose own background work this is.
  readonly parentTaskId: unknown;
  readonly toolUseId: string | undefined;
}): OrchestrationV2PendingBackgroundTask {
  return {
    taskId: input.taskId,
    kind: input.startedByMonitor
      ? "monitor"
      : ((input.taskType === null
          ? undefined
          : CLAUDE_OPAQUE_BACKGROUND_TASK_KINDS.get(input.taskType)) ?? "background_task"),
    ...(input.description !== undefined && input.description.trim().length > 0
      ? { description: backgroundWorkTextPreview(input.description.trim()) }
      : {}),
    ...(typeof input.parentTaskId === "string" && input.parentTaskId.trim().length > 0
      ? { parentTaskId: input.parentTaskId }
      : {}),
    ...(input.toolUseId === undefined ? {} : { nativeItemId: input.toolUseId }),
  };
}

function claudeTaskTypeFromSdkMessage(message: SDKMessage): string | null {
  if (typeof message !== "object" || message === null) {
    return null;
  }
  const taskType = Reflect.get(message, "task_type");
  return typeof taskType === "string" ? taskType : null;
}

function isClaudeNonSubagentTask(message: SDKMessage): boolean {
  return isClaudeOpaqueBackgroundTaskType(claudeTaskTypeFromSdkMessage(message));
}

// A `context: fork` skill's task_started names no tool call; its frames use this parent id instead.
function claudeForkedSkillToolUseId(
  message: Extract<SDKMessage, { readonly type: "system"; readonly subtype: "task_started" }>,
): string | undefined {
  const skill = message.description.trim();
  return message.tool_use_id === undefined &&
    message.task_type === "local_agent" &&
    (message.spawn_depth ?? 1) <= 1 &&
    skill.length > 1 &&
    skill.startsWith("/")
    ? `forked-command-${skill.slice(1)}`
    : undefined;
}

function isClaudeBackgroundTasksChangedMessage(message: SDKMessage): boolean {
  return message.type === "system" && (message.subtype as string) === "background_tasks_changed";
}

// The roster is a level: each message lists every live background task. Undefined without one.
function claudeBackgroundTaskRosterIsLive(message: SDKMessage): boolean | undefined {
  const tasks: unknown = Reflect.get(message, "tasks");
  return Array.isArray(tasks) ? tasks.length > 0 : undefined;
}

function isClaudeTurnStartMessage(message: SDKMessage): boolean {
  return message.type === "system" && message.subtype === "init";
}

function isClaudeRootTurnFrame(message: SDKMessage): boolean {
  return (
    isClaudeTurnStartMessage(message) ||
    ((message.type === "user" || message.type === "assistant" || message.type === "stream_event") &&
      message.parent_tool_use_id == null)
  );
}

// One stable id per native thread: a new ScheduleWakeup replaces the pending one.
const CLAUDE_SCHEDULED_WAKEUP_TASK: OrchestrationV2PendingBackgroundTask = {
  taskId: "claude-scheduled-wakeup",
  kind: "background_task",
  description: "Scheduled wakeup",
};

// Claude Code jitters one-shot wakeups early but never before the requested time, which is at
// most 60 s before the minute-rounded scheduledFor it reports; the rest is slack.
const CLAUDE_SCHEDULED_WAKEUP_EARLY_FIRE_MARGIN_MS = 120_000;

// The CLI answers a control request such as setModel with a replayed local-command user frame.
// It belongs to no turn, so on an idle session it is not the start of a wake.
function isClaudeLocalCommandEcho(message: SDKMessage): boolean {
  if (message.type !== "user" || !("isReplay" in message) || !message.isReplay) return false;
  const content = message.message.content;
  return typeof content === "string" && content.startsWith("<local-command-stdout>");
}

function claudePendingBackgroundTasksFromRoster(
  roster: ReadonlyMap<string, OrchestrationV2PendingBackgroundTask>,
  awaitedTaskIds: ReadonlySet<string>,
  userActionTaskIds: ReadonlySet<string> = new Set(),
): ReadonlyArray<OrchestrationV2PendingBackgroundTask> {
  return Array.from(roster.values(), (task) =>
    !awaitedTaskIds.has(task.taskId)
      ? task
      : {
          ...task,
          awaited: true as const,
          ...(userActionTaskIds.has(task.taskId) ? { needsUserAction: true as const } : {}),
        },
  );
}

interface ClaudeBackgroundTaskListing {
  readonly task: OrchestrationV2PendingBackgroundTask;
  /** The whole command, which the task holds only a preview of. */
  readonly command: string | undefined;
}

// The agent ends its turn on a monitor or timer, so one counts as awaited once, when first listed.
function claudeListingStartsWait(
  { task, command }: ClaudeBackgroundTaskListing,
  previous: OrchestrationV2PendingBackgroundTask | undefined,
): boolean {
  if (task.kind === "monitor") return previous?.kind !== "monitor";
  return (
    task.kind === "command" &&
    command !== undefined &&
    previous?.command === undefined &&
    isClaudeSleepTimer(command)
  );
}

function parseClaudeBackgroundTaskEntry(
  entry: unknown,
  monitorTasks: ReadonlyMap<string, unknown>,
  toolUseIds: ReadonlyMap<string, string>,
): OrchestrationV2PendingBackgroundTask | null {
  if (entry === null || typeof entry !== "object") {
    return null;
  }
  const taskId = Reflect.get(entry, "task_id");
  if (typeof taskId !== "string" || taskId.length === 0) {
    return null;
  }
  const rawTaskType = Reflect.get(entry, "task_type");
  const taskType = typeof rawTaskType === "string" ? rawTaskType : null;
  if (!isClaudeOpaqueBackgroundTaskType(taskType)) {
    return null;
  }
  const description = Reflect.get(entry, "description");
  return claudePendingBackgroundTask({
    taskId,
    taskType,
    startedByMonitor: monitorTasks.has(taskId),
    description: typeof description === "string" ? description : undefined,
    parentTaskId: Reflect.get(entry, "parent_task_id"),
    toolUseId: toolUseIds.get(taskId),
  });
}

function fileNameFromClaudeTool(toolName: string, input: ClaudeNativeToolInput): string {
  return (
    firstStringInputField(input, ["file_path", "notebook_path", "path", "filename", "fileName"]) ??
    `${toolName} result`
  );
}

type ClaudeNativeToolOutput =
  | {
      readonly type: "none";
    }
  | {
      readonly type: "content_block";
      readonly value: ClaudeToolResultOutput;
    }
  | {
      readonly type: "structured_tool_use_result";
      readonly value: unknown;
      readonly fallbackValue?: ClaudeToolResultOutput;
    };

const NO_CLAUDE_NATIVE_TOOL_OUTPUT = { type: "none" } satisfies ClaudeNativeToolOutput;

function claudeNativeToolOutputFromToolResult(
  toolResult: ClaudeToolResultContentBlock,
): ClaudeNativeToolOutput {
  const value = outputFromClaudeToolResult(toolResult);
  return value === undefined ? NO_CLAUDE_NATIVE_TOOL_OUTPUT : { type: "content_block", value };
}

function claudeNativeToolOutputFromStructuredResult(input: {
  readonly structuredOutput: unknown;
  readonly fallbackValue?: ClaudeToolResultOutput;
}): ClaudeNativeToolOutput {
  return {
    type: "structured_tool_use_result",
    value: input.structuredOutput,
    ...(input.fallbackValue === undefined ? {} : { fallbackValue: input.fallbackValue }),
  };
}

function claudeNativeToolOutputValue(output: ClaudeNativeToolOutput): unknown | undefined {
  switch (output.type) {
    case "none":
      return undefined;
    case "content_block":
      return output.value;
    case "structured_tool_use_result":
      if (toolOutputImages(output.value).length === 0) {
        return mcpToolResultOutput({
          content: output.fallbackValue,
          structuredContent: output.value,
        });
      }
      return output.value;
    default:
      return assertNever(output);
  }
}

function claudeNativeToolOutputText(output: ClaudeNativeToolOutput): string {
  const value = claudeNativeToolOutputValue(output);
  return typeof value === "string" ? value : value === undefined ? "" : jsonStringifyForTool(value);
}

const decodeClaudeFileEditResult = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.optional(Schema.String),
    filePath: Schema.String,
    content: Schema.optional(Schema.String),
    structuredPatch: Schema.mutable(
      Schema.Array(
        Schema.Struct({
          oldStart: Schema.Number,
          oldLines: Schema.Number,
          newStart: Schema.Number,
          newLines: Schema.Number,
          lines: Schema.mutable(Schema.Array(Schema.String)),
        }),
      ),
    ),
  }),
);

function claudeFileChangeText(output: ClaudeNativeToolOutput): string {
  const result =
    output.type === "structured_tool_use_result"
      ? Option.getOrUndefined(decodeClaudeFileEditResult(output.value))
      : undefined;
  if (result === undefined) return claudeNativeToolOutputText(output);
  const patch =
    result.structuredPatch.length === 0 && result.type === "create" && result.content !== undefined
      ? structuredPatch("/dev/null", result.filePath, "", result.content)
      : {
          oldFileName: result.filePath,
          newFileName: result.filePath,
          oldHeader: undefined,
          newHeader: undefined,
          hunks: result.structuredPatch,
        };
  return patch.hunks.length === 0 ? "" : formatPatch(patch, FILE_HEADERS_ONLY);
}

function claudeCommandOutputText(output: ClaudeNativeToolOutput): string {
  const value = claudeNativeToolOutputValue(output);
  if (typeof value === "object" && value !== null) {
    const stdout = Reflect.get(value, "stdout");
    const stderr = Reflect.get(value, "stderr");
    if (typeof stdout === "string" || typeof stderr === "string") {
      const out = typeof stdout === "string" && stdout.trim().length > 0 ? stdout : "";
      const err = typeof stderr === "string" && stderr.trim().length > 0 ? stderr : "";
      // Claude trims each stream's trailing newline, so stderr may need one to start its line.
      const text =
        out.length > 0 && err.length > 0 && !out.endsWith("\n") ? `${out}\n${err}` : out + err;
      if (text.length > 0) return text;
      return output.type === "structured_tool_use_result" && output.fallbackValue !== undefined
        ? claudeSubagentResultText({ type: "content_block", value: output.fallbackValue })
        : "";
    }
  }
  return claudeNativeToolOutputText(output);
}

// Claude Code wraps a foreground Agent result in notes for the parent model, not the report: the
// tools it used, a hand-back frame that indents each report line by two spaces, and a trailer.
const CLAUDE_TOOLS_USED_NOTE =
  /^\s*<tools-used-before-summary>[^<]*<\/tools-used-before-summary>\s*/;
const CLAUDE_HAND_BACK_FRAME =
  /^\[Subagent hand-back\] The text below is the final report of a subagent [^\n]* The report follows:\n/;
const CLAUDE_USAGE_TRAILER = /(?:^|\n)<usage>[^<]*<\/usage>\s*$/;
const CLAUDE_AGENT_ID_TRAILER =
  /(?:^|\n)agentId: ([\w-]+) \(use SendMessage with to: '\1'[^\n]*\)\s*$/;

function claudeSubagentResultText(output: ClaudeNativeToolOutput): string {
  const unwrapped = claudeSubagentRawResultText(output)
    .replace(CLAUDE_TOOLS_USED_NOTE, "")
    .replace(CLAUDE_USAGE_TRAILER, "")
    .replace(CLAUDE_AGENT_ID_TRAILER, "");
  const report = unwrapped.replace(CLAUDE_HAND_BACK_FRAME, "");
  return report === unwrapped ? report : report.replace(/^ {2}/gm, "");
}

function claudeSubagentRawResultText(output: ClaudeNativeToolOutput): string {
  const value = claudeNativeToolOutputValue(output);
  const content = Array.isArray(value)
    ? value
    : typeof value === "object" && value !== null && "content" in value
      ? value.content
      : undefined;
  if (Array.isArray(content)) {
    const text = content
      .flatMap((part) =>
        typeof part === "object" &&
        part !== null &&
        "type" in part &&
        part.type === "text" &&
        "text" in part &&
        typeof part.text === "string"
          ? [part.text]
          : [],
      )
      .join("\n");
    if (text.length > 0) {
      return text;
    }
  }
  return claudeNativeToolOutputText(output);
}

function isClaudeSubagentAsyncLaunchAck(output: ClaudeNativeToolOutput): boolean {
  const value = claudeNativeToolOutputValue(output);
  if (typeof value === "object" && value !== null) {
    if ("isAsync" in value && value.isAsync === true) {
      return true;
    }
    if ("status" in value && value.status === "async_launched") {
      return true;
    }
  }
  // A framed foreground report may itself start with this text; only the bare ACK counts.
  return claudeSubagentRawResultText(output)
    .replace(CLAUDE_TOOLS_USED_NOTE, "")
    .startsWith("Async agent launched successfully.");
}

// Background Agent launches ACK immediately and workflow launches return run handles; only task_notification settles those.
function claudeToolResultSettlesSubagent(
  toolResult: ClaudeToolResultContentBlock,
  output: ClaudeNativeToolOutput,
): boolean {
  return (
    isClaudeToolResultError(toolResult) ||
    (parseClaudeWorkflowRunHandles(claudeNativeToolOutputValue(output)) === undefined &&
      !isClaudeSubagentAsyncLaunchAck(output))
  );
}

function claudeSettledSubagentToolUseIds(messages: ReadonlyArray<SDKMessage>): ReadonlySet<string> {
  return new Set(
    messages.flatMap((entry) =>
      entry.type === "user" && entry.parent_tool_use_id == null
        ? claudeToolResultEntriesFromMessage(entry).flatMap(({ toolResult, output }) =>
            claudeToolResultSettlesSubagent(toolResult, output) ? [toolResult.tool_use_id] : [],
          )
        : [],
    ),
  );
}

function claudeWakeBufferDetail(messages: ReadonlyArray<SDKMessage>): string | null {
  return (
    messages
      .flatMap((entry) =>
        entry.type === "system" &&
        entry.subtype === "task_notification" &&
        typeof entry.summary === "string" &&
        entry.summary.length > 0
          ? [entry.summary]
          : [],
      )
      .at(-1) ?? null
  );
}

const WEB_FETCH_SNIPPET_MAX_CHARS = 8_000;

function webSearchPatternsFromClaudeTool(input: {
  readonly toolInput: ClaudeNativeToolInput;
  readonly output: ClaudeNativeToolOutput;
}): ReadonlyArray<string> {
  const output = claudeNativeToolOutputValue(input.output);
  const pattern =
    firstStringInputField(input.toolInput, ["query", "url", "pattern"]) ??
    (isClaudeWebSearchOutput(output) ? output.query : undefined);
  return pattern === undefined || pattern.trim().length === 0 ? [] : [pattern];
}

function webSearchResultsFromClaudeOutput(
  output: ClaudeNativeToolOutput,
): ReadonlyArray<OrchestrationV2WebSearchResult> {
  const value = claudeNativeToolOutputValue(output);
  if (!isClaudeWebSearchOutput(value)) {
    return [];
  }

  return value.results.flatMap((result) => {
    if (typeof result === "string") {
      return [];
    }
    return result.content.map((content) => ({
      title: content.title,
      url: content.url,
    }));
  });
}

function headOf(text: string, limit: number): string {
  return text.slice(0, graphemeFloor(text, limit));
}

function summarizeClaudeToolRequest(toolName: string, input: ClaudeNativeToolInput): string {
  const command = firstStringInputField(input, ["command", "cmd", "script"]);
  if (command !== undefined) {
    return `${toolName}: ${headOf(command, 400)}`;
  }
  const path = firstStringInputField(input, ["file_path", "path", "filename", "fileName"]);
  if (path !== undefined) {
    return `${toolName}: ${headOf(path, 400)}`;
  }
  const serialized = jsonStringifyForTool(claudeNativeToolInputValue(input));
  return serialized.length <= 400
    ? `${toolName}: ${serialized}`
    : `${toolName}: ${headOf(serialized, 397)}...`;
}

function outputFromClaudeToolResult(
  toolResult: ClaudeToolResultContentBlock,
): ClaudeToolResultOutput | undefined {
  switch (toolResult.type) {
    case "tool_result":
      return toolResult.content;
    case "mcp_tool_result":
      return toolResult.content;
    case "bash_code_execution_tool_result":
    case "code_execution_tool_result":
    case "advisor_tool_result":
    case "text_editor_code_execution_tool_result":
    case "tool_search_tool_result":
    case "web_fetch_tool_result":
    case "web_search_tool_result":
      return toolResult.content;
    default:
      return assertNever(toolResult);
  }
}

function isClaudeTypedToolResultErrorContent(content: ClaudeTypedToolResultContent): boolean {
  if (Array.isArray(content)) {
    return false;
  }

  switch (content.type) {
    case "advisor_tool_result_error":
    case "bash_code_execution_tool_result_error":
    case "code_execution_tool_result_error":
    case "text_editor_code_execution_tool_result_error":
    case "tool_search_tool_result_error":
    case "web_fetch_tool_result_error":
    case "web_search_tool_result_error":
      return true;
    default:
      return false;
  }
}

function isClaudeToolResultError(toolResult: ClaudeToolResultContentBlock): boolean {
  switch (toolResult.type) {
    case "tool_result":
      return toolResult.is_error === true;
    case "mcp_tool_result":
      return toolResult.is_error;
    case "bash_code_execution_tool_result":
    case "code_execution_tool_result":
    case "advisor_tool_result":
    case "text_editor_code_execution_tool_result":
    case "tool_search_tool_result":
    case "web_fetch_tool_result":
    case "web_search_tool_result":
      return isClaudeTypedToolResultErrorContent(toolResult.content);
    default:
      return assertNever(toolResult);
  }
}

function toolNameFromClaudeToolResult(toolResult: ClaudeToolResultContentBlock): string {
  switch (toolResult.type) {
    case "bash_code_execution_tool_result":
      return "bash_code_execution";
    case "code_execution_tool_result":
      return "code_execution";
    case "advisor_tool_result":
      return "advisor";
    case "mcp_tool_result":
      return "mcp_tool";
    case "text_editor_code_execution_tool_result":
      return "text_editor_code_execution";
    case "tool_result":
      return "tool";
    case "tool_search_tool_result":
      return "claude_tool_search";
    case "web_fetch_tool_result":
      return "web_fetch";
    case "web_search_tool_result":
      return "web_search";
    default:
      return assertNever(toolResult);
  }
}

function isClaudeAssistantToolResultContentBlock(
  part: ClaudeAssistantContentBlock,
): part is ClaudeAssistantToolResultContentBlock {
  return "tool_use_id" in part && typeof part.tool_use_id === "string";
}

function isClaudeUserToolResultContentBlock(
  part: ClaudeUserContentBlock,
): part is ClaudeUserToolResultContentBlock {
  return "tool_use_id" in part && typeof part.tool_use_id === "string";
}

function isClaudeToolUseContentBlock(
  part: ClaudeAssistantContentBlock,
): part is ClaudeToolUseContentBlock {
  return (
    "id" in part &&
    typeof part.id === "string" &&
    "name" in part &&
    typeof part.name === "string" &&
    "input" in part
  );
}

function claudeToolUseBlocksFromAssistantMessage(
  message: SDKMessage,
): ReadonlyArray<ClaudeToolUseContentBlock> {
  if (message.type !== "assistant") {
    return [];
  }
  return message.message.content.filter(isClaudeToolUseContentBlock);
}

type ClaudeToolPresentation = ReturnType<typeof mcpToolPresentation>;

function claudeToolPresentationsFromAssistantMessage(
  message: SDKMessage,
  ownServers: ReadonlyArray<string>,
): ReadonlyMap<string, ClaudeToolPresentation> {
  const presentations = new Map<string, ClaudeToolPresentation>();
  const meta = message.type === "assistant" ? Reflect.get(message, "tool_use_meta") : undefined;
  if (!Array.isArray(meta)) return presentations;
  const toolNames = new Map(
    claudeToolUseBlocksFromAssistantMessage(message).map((tool) => [
      tool.id,
      tool.name.replace(/^mcp__claude_ai_/u, "mcp__"),
    ]),
  );
  for (const entry of meta) {
    if (typeof entry !== "object" || entry === null) continue;
    const id = normalizeMcpText(Reflect.get(entry, "id"), 512);
    if (id === undefined) continue;
    presentations.set(
      id,
      mcpToolPresentation({
        toolName: toolNames.get(id),
        title: Reflect.get(entry, "display_name"),
        serverDisplayName: Reflect.get(entry, "server_display_name"),
        iconUrl: Reflect.get(entry, "icon_url"),
        ownServers,
      }),
    );
  }
  return presentations;
}

function claudeToolResultBlocksFromAssistantMessage(
  message: SDKMessage,
): ReadonlyArray<ClaudeToolResultContentBlock> {
  if (message.type !== "assistant") {
    return [];
  }
  return message.message.content.filter(isClaudeAssistantToolResultContentBlock);
}

function claudeToolResultBlocksFromUserMessage(
  message: SDKMessage,
): ReadonlyArray<ClaudeToolResultContentBlock> {
  if (message.type !== "user" || message.message.role === "system") {
    return [];
  }
  const { content } = message.message;
  return typeof content === "string" ? [] : content.filter(isClaudeUserToolResultContentBlock);
}

function claudeToolResultEntriesFromMessage(message: SDKMessage): ReadonlyArray<{
  readonly toolResult: ClaudeToolResultContentBlock;
  readonly output: ClaudeNativeToolOutput;
}> {
  const assistantResults = claudeToolResultBlocksFromAssistantMessage(message).map(
    (toolResult) => ({ toolResult, output: claudeNativeToolOutputFromToolResult(toolResult) }),
  );
  const userResults = claudeToolResultBlocksFromUserMessage(message);
  const structuredOutput =
    message.type === "user" && userResults.length === 1 ? message.tool_use_result : undefined;
  return [
    ...assistantResults,
    ...userResults.map((toolResult) => ({
      toolResult,
      output:
        structuredOutput === undefined
          ? claudeNativeToolOutputFromToolResult(toolResult)
          : claudeNativeToolOutputFromStructuredResult({
              structuredOutput,
              fallbackValue: outputFromClaudeToolResult(toolResult),
            }),
    })),
  ];
}

const ClaudeToolResultMetadata = Schema.Struct({
  tool_result_meta: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      non_execution_kind: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
});
const isClaudeToolResultMetadata = Schema.is(ClaudeToolResultMetadata);

function claudeToolNonExecutionKind(message: SDKMessage, toolUseId: string) {
  return isClaudeToolResultMetadata(message)
    ? (message.tool_result_meta.find((meta) => meta.id === toolUseId)?.non_execution_kind ??
        undefined)
    : undefined;
}

function parentToolUseIdFromSdkMessage(message: SDKMessage): string | null {
  return message.type === "assistant" || message.type === "user"
    ? message.parent_tool_use_id
    : null;
}

const CLAUDE_NO_STANDING_GRANT_OPTIONS = [
  { decision: "decline", label: "Decline" },
  { decision: "accept", label: "Approve" },
] satisfies ReadonlyArray<ProviderApprovalOption>;

// The SDK passes the CLI's decision_reason_type to the callback but leaves it out of its types.
function claudeDecisionReasonType(callbackOptions: object): string | undefined {
  const reasonType: unknown = Reflect.get(callbackOptions, "decisionReasonType");
  return typeof reasonType === "string" ? reasonType : undefined;
}

type ClaudeAskCallbackOptions = Pick<
  Parameters<CanUseTool>[2],
  "decisionReason" | "matchedAskRule" | "suppressAlwaysAllowRule"
>;

// The reason can carry terminal escapes from the CLI's own prompt renderer.
function claudeDecisionReason(callbackOptions: ClaudeAskCallbackOptions): string {
  return NodeUtil.stripVTControlCharacters(callbackOptions.decisionReason ?? "").trim();
}

// An ask rule that replaced the tool's own ask arrives as the reason type; one that rides
// beside a safety check arrives as matchedAskRule.
function claudeAskRuleForcedPrompt(callbackOptions: ClaudeAskCallbackOptions): boolean {
  return (
    callbackOptions.matchedAskRule !== undefined ||
    claudeDecisionReasonType(callbackOptions) === "rule"
  );
}

export function claudeApprovalPresentation(input: {
  readonly permissionMode: PermissionMode;
  readonly prompt: string;
  readonly callbackOptions: ClaudeAskCallbackOptions;
}): {
  readonly reason?: string;
  readonly fullAccessOverride?: ProviderApprovalFullAccessOverride;
  readonly options?: ReadonlyArray<ProviderApprovalOption>;
} {
  const reason = claudeDecisionReason(input.callbackOptions);
  // Bypass auto-allows everything it can, so any ask that still reaches the
  // callback is one bypass refused: the user's ask rule or a Claude Code check.
  const fullAccessOverride: ProviderApprovalFullAccessOverride | undefined =
    input.permissionMode !== "bypassPermissions"
      ? undefined
      : claudeAskRuleForcedPrompt(input.callbackOptions)
        ? "ask_rule"
        : "provider_check";
  return {
    ...(reason === "" || reason === input.prompt ? {} : { reason }),
    ...(fullAccessOverride === undefined ? {} : { fullAccessOverride }),
    ...(input.callbackOptions.suppressAlwaysAllowRule === true
      ? { options: CLAUDE_NO_STANDING_GRANT_OPTIONS }
      : {}),
  };
}

// Every reason Claude Code 2.1.326 gives its dangerousRemoval circuit breaker. The breaker's
// name never reaches the callback, so its wording is the only way to recognise it.
const CLAUDE_REMOVAL_SAFETY_REASONS: ReadonlyArray<RegExp> = [
  /^Dangerous rm(?:dir)?\b/i,
  /\brule out a dangerous removal\b/i,
  /^This shell -c script runs rm and could not be checked$/,
  /^A permission rule denies a command in this shell -c script$/,
];

function isClaudeRemovalSafetyAsk(callbackOptions: ClaudeAskCallbackOptions): boolean {
  // A hook or a rule can word its own reason like the check does.
  const reasonType = claudeDecisionReasonType(callbackOptions);
  if (
    reasonType !== undefined &&
    reasonType !== "safetyCheck" &&
    reasonType !== "subcommandResults"
  ) {
    return false;
  }
  const reason = claudeDecisionReason(callbackOptions);
  return CLAUDE_REMOVAL_SAFETY_REASONS.some((pattern) => pattern.test(reason));
}

export type ClaudeForwardedAskDisposition =
  | { readonly type: "ask" }
  | { readonly type: "deny"; readonly message: string };

/**
 * What Onicode does with a tool call Claude Code asked a person about. It never allows one:
 * Claude Code forwards only what its mode, rules and classifier did not approve, so a silent
 * allow here would overrule the user's ask rules and Claude Code's own checks.
 */
export function claudeForwardedAskDisposition(input: {
  readonly toolName: string;
  readonly runtimePolicy: Pick<
    ProviderAdapter.ProviderAdapterRuntimePolicy,
    "interactionMode" | "approvalPolicy"
  >;
  /** The mode the Claude process is in now, which a settings fallback can make stricter. */
  readonly permissionMode: PermissionMode;
  readonly callbackOptions: ClaudeAskCallbackOptions;
}): ClaudeForwardedAskDisposition {
  if (input.runtimePolicy.approvalPolicy === "never") {
    return {
      type: "deny",
      message:
        input.runtimePolicy.interactionMode === "plan"
          ? "This tool requires approval in Plan mode, but approvals are disabled for this thread."
          : "Claude Code asked for a person's approval of this tool call, but approvals are disabled for this thread; the user did not reject it. The call did not run. Continue the task without it and tell the user what needed approval.",
    };
  }
  // Full access means the person chose not to be asked, and a removal the check cannot clear
  // usually has a safe rewrite, so Claude gets the warning back instead of a card. An ask rule
  // is the person asking to be prompted, so it still reaches them.
  if (
    input.toolName === "Bash" &&
    input.permissionMode === "bypassPermissions" &&
    !claudeAskRuleForcedPrompt(input.callbackOptions) &&
    isClaudeRemovalSafetyAsk(input.callbackOptions)
  ) {
    return {
      type: "deny",
      message: `Claude Code's removal safety check denied this command; the user did not reject it. The command did not run. Do not bypass the check by splitting the removal, putting it in a script, or using another tool or shell. If the warning below supplies a safe rewrite, use it and let the same check evaluate it. If it says the command could not be read the way the shell will read it, rewrite the command in plain shell syntax the check can read and run that. Otherwise continue the rest of the task without the removal and tell the user what you needed to delete and why. Warning: ${claudeDecisionReason(input.callbackOptions)}`,
    };
  }
  return { type: "ask" };
}

export function permissionResultFromDecision(input: {
  readonly toolName: string;
  readonly decision: ProviderApprovalDecision;
  readonly toolInput: Record<string, unknown>;
  readonly toolUseID: string;
  readonly suggestions?: Parameters<CanUseTool>[2]["suggestions"];
  readonly feedback?: string;
  /** Under an administrator's ceiling, Onicode's mode is the only one; Claude cannot switch it. */
  readonly managedCeiling?: boolean;
}): PermissionResult {
  if (input.decision === "accept" || input.decision === "acceptForSession") {
    return {
      behavior: "allow",
      updatedInput: input.toolInput,
      toolUseID: input.toolUseID,
      decisionClassification:
        input.decision === "acceptForSession" ? "user_permanent" : "user_temporary",
      ...(input.decision === "acceptForSession"
        ? {
            updatedPermissions: toSessionPermissionUpdates(
              input.toolName,
              input.managedCeiling === true
                ? input.suggestions?.filter((suggestion) => suggestion.type !== "setMode")
                : input.suggestions,
            ),
          }
        : {}),
    };
  }

  const feedback = input.feedback?.trim();
  return {
    behavior: "deny",
    message: feedback
      ? `The user declined this tool call and said:\n${feedback}`
      : input.decision === "cancel"
        ? "User cancelled tool execution."
        : "User declined tool execution.",
    toolUseID: input.toolUseID,
    decisionClassification: "user_reject",
    ...(input.decision === "cancel" ? { interrupt: true } : {}),
  };
}

function toSessionPermissionUpdates(
  toolName: string,
  suggestions: ReadonlyArray<PermissionUpdate> | undefined,
): Array<PermissionUpdate> {
  const updates = (suggestions ?? []).map((suggestion): PermissionUpdate => ({
    ...suggestion,
    destination: "session",
  }));
  if (updates.length > 0) {
    return updates;
  }
  return [
    {
      type: "addRules",
      rules: [{ toolName }],
      behavior: "allow",
      destination: "session",
    },
  ];
}

const awaitClaudeApprovalDecision = Effect.fn("awaitClaudeApprovalDecision")(function* (
  decision: Deferred.Deferred<ClaudeApprovalResponse>,
  signal: AbortSignal,
) {
  const cancellation = Effect.callback<ClaudeApprovalResponse>((resume) => {
    const abort = () => resume(Effect.succeed({ decision: "cancel" }));
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) {
      abort();
    }
    return Effect.sync(() => signal.removeEventListener("abort", abort));
  });
  return yield* Effect.raceFirst(Deferred.await(decision), cancellation);
});

// MCP servers such as Computer Use ask on every call and expect the client to
// remember a session grant, as Codex does. The CLI drops a reply's `_meta.persist`.
const CLAUDE_MCP_ELICITATION_OPTIONS: ReadonlyArray<ProviderApprovalOption> = [
  { decision: "cancel", label: "Cancel" },
  { decision: "decline", label: "Decline" },
  { decision: "acceptForSession", label: "Always allow this session" },
  { decision: "accept", label: "Approve" },
];

const awaitClaudeUserInputAnswers = Effect.fn("awaitClaudeUserInputAnswers")(function* (
  answers: Deferred.Deferred<ProviderUserInputAnswers>,
  signal: AbortSignal,
) {
  const cancellation = Effect.callback<ProviderUserInputAnswers>((resume) => {
    const abort = () => resume(Effect.succeed({}));
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    return Effect.sync(() => signal.removeEventListener("abort", abort));
  });
  return yield* Effect.raceFirst(Deferred.await(answers), cancellation);
});

/** Exclude CLI-internal "[ede_diagnostic] ..." telemetry from error banners. */
function resultUserFacingError(result: SDKResultMessage): string | undefined {
  const errors = "errors" in result && Array.isArray(result.errors) ? result.errors : [];
  if (result.subtype === "success" && !result.is_error) {
    return undefined;
  }
  return errors.find(
    (error): error is string => typeof error === "string" && !error.startsWith("[ede_diagnostic]"),
  );
}

const CONTEXT_WINDOW_FULL_ERROR =
  "Claude stopped: the prompt exceeds the model's context window. Run /compact or start a new thread.";

function terminalResultError(
  reason: SDKResultMessage["terminal_reason"],
  failureHint?: string,
): string | undefined {
  switch (reason) {
    case "api_error":
      return failureHint ?? "Claude gave up after repeated API errors.";
    case "malformed_tool_use_exhausted":
      return "Claude gave up after repeated malformed tool calls.";
    case "budget_exhausted":
      return "Claude stopped: the turn's token budget was exhausted.";
    case "five_hour_line_reached":
      return failureHint ?? "Claude stopped: the 5-hour usage limit was reached.";
    case "structured_output_retry_exhausted":
      return "Claude could not produce the requested structured output.";
    case "tool_deferred_unavailable":
      return "Claude could not resume a deferred tool call: the tool is no longer available.";
    case "turn_setup_failed":
      return "Claude could not start the turn.";
    case "blocking_limit":
      // blocking_limit also means context exhaustion; only rate-limit evidence sets the hint.
      return failureHint ?? CONTEXT_WINDOW_FULL_ERROR;
    case "rapid_refill_breaker":
      return "Claude stopped: the context refilled too quickly after compaction.";
    case "prompt_too_long":
      return CONTEXT_WINDOW_FULL_ERROR;
    case "image_error":
      return "Claude rejected an image in this session. Send another message to continue in a fresh session with this thread's context.";
    case "model_error":
      return "Claude stopped: the model returned an error.";
    default:
      return undefined;
  }
}

function isOverloadedResult(result: SDKResultMessage): boolean {
  return result.subtype === "success" && result.api_error_status === 529;
}

function isCorruptedMediaClaudeResult(message: SDKResultMessage): boolean {
  if (message.terminal_reason === "image_error") return true;
  if (message.subtype === "success") {
    return (
      message.is_error &&
      message.api_error_status === 400 &&
      isCorruptedMediaErrorText(message.result)
    );
  }
  return message.errors.some(isCorruptedMediaErrorText);
}

function terminalStatusFromResult(
  message: SDKResultMessage,
  failureHint?: string,
): Extract<
  OrchestrationV2ProviderTurn["status"],
  "completed" | "interrupted" | "failed" | "cancelled"
> {
  // Explicit abort reasons override success envelopes with is_error=false.
  if (
    message.terminal_reason === "aborted_tools" ||
    message.terminal_reason === "aborted_streaming"
  ) {
    return "interrupted";
  }
  if (message.subtype === "success") {
    // The SDK can report API failures as subtype "success" with is_error set.
    return isOverloadedResult(message) ||
      isCorruptedMediaClaudeResult(message) ||
      message.api_error_status === 429 ||
      terminalResultError(message.terminal_reason, failureHint) !== undefined ||
      (message.is_error && failureHint !== undefined)
      ? "failed"
      : "completed";
  }
  const errorText = message.errors.join("\n").toLowerCase();
  if (errorText.includes("interrupt")) {
    return "interrupted";
  }
  if (errorText.includes("cancel")) {
    return "cancelled";
  }
  return "failed";
}

function isClaudeActiveSteeringAbortResult(message: SDKResultMessage): boolean {
  return (
    message.terminal_reason === "aborted_streaming" || message.terminal_reason === "aborted_tools"
  );
}

function isClaudeProviderContinuationTurn(input: {
  readonly message?: Pick<
    ProviderAdapter.ProviderAdapterTurnInput["message"],
    "createdBy" | "creationSource"
  >;
}): boolean {
  return input.message?.createdBy === "agent" && input.message?.creationSource === "provider";
}

function isClaudePromptEchoGatedFrame(message: SDKMessage): boolean {
  switch (message.type) {
    case "assistant":
    case "stream_event":
    case "user":
      return message.parent_tool_use_id === null;
    case "result":
      return true;
    default:
      return false;
  }
}

function claudeFrameToolUseIds(message: SDKMessage): ReadonlyArray<string> {
  const ids: Array<string> = [];
  const parent = Reflect.get(message, "parent_tool_use_id");
  if (typeof parent === "string") {
    ids.push(parent);
  }
  if (message.type === "system") {
    const toolUseId = Reflect.get(message, "tool_use_id");
    if (typeof toolUseId === "string") {
      ids.push(toolUseId);
    }
  }
  return ids;
}

function claudeEchoedPromptUuids(message: SDKMessage): ReadonlyArray<string> {
  const uuids = Reflect.get(message, "user_message_uuids");
  if (Array.isArray(uuids)) {
    return uuids.filter((uuid): uuid is string => typeof uuid === "string");
  }
  const uuid = Reflect.get(message, "user_message_uuid");
  return typeof uuid === "string" ? [uuid] : [];
}

function claudePromptLifecycle(
  message: SDKMessage,
): { readonly uuid: string; readonly state: string } | null {
  const type: unknown = Reflect.get(message, "type");
  if (type !== "command_lifecycle") return null;
  const uuid: unknown = Reflect.get(message, "command_uuid");
  const state: unknown = Reflect.get(message, "state");
  return typeof uuid === "string" && typeof state === "string" ? { uuid, state } : null;
}

// Only a CLI proven to echo prompt uuids can leave a steer unconfirmed.
const claudeConfirmsSteerRead = (liveQuery: Pick<ClaudeLiveQueryContext, "promptEchoMode">) =>
  liveQuery.promptEchoMode === "early" || liveQuery.promptEchoMode === "result_only";

// Without an echo, non-human origin proves a foreign turn only on CLIs known to echo prompts.
function isClaudeResultForOtherTurn(input: {
  readonly message: SDKResultMessage;
  readonly promptUuid: string;
  readonly steerUuids: ReadonlySet<string>;
  readonly promptEchoMode: ClaudeLiveQueryContext["promptEchoMode"];
}): boolean {
  const echoed = claudeEchoedPromptUuids(input.message);
  if (echoed.length > 0) {
    return !echoed.some((uuid) => uuid === input.promptUuid || input.steerUuids.has(uuid));
  }
  return (
    input.promptEchoMode !== "unknown" &&
    input.message.origin !== undefined &&
    input.message.origin.kind !== "human"
  );
}

function isClaudeTaskNotificationOriginResult(message: SDKMessage): message is SDKResultMessage & {
  readonly origin: Extract<
    NonNullable<SDKResultMessage["origin"]>,
    { readonly kind: "task-notification" }
  >;
} {
  return message.type === "result" && message.origin?.kind === "task-notification";
}

// Claude Code's --resume failure: the query exits right after it, so it is never a wake.
function isClaudeConversationNotFoundResult(message: SDKMessage): boolean {
  return (
    message.type === "result" &&
    message.subtype !== "success" &&
    message.errors.some((error) => error.startsWith(CLAUDE_CONVERSATION_NOT_FOUND))
  );
}

// A session-task lifecycle result: it can precede a wake's real turn and ends no turn.
function isClaudeEmptyTaskNotificationSuccess(message: SDKMessage): boolean {
  return (
    isClaudeTaskNotificationOriginResult(message) &&
    message.subtype === "success" &&
    !message.is_error &&
    message.num_turns === 0 &&
    message.result.length === 0 &&
    terminalStatusFromResult(message) === "completed"
  );
}

// The CLI throttles unchanged rate_limit_event frames, but repeats this
// undeclared payload on each blocked assistant response.
const isClaudeBlockedAssistantRateLimit = Schema.is(
  Schema.Struct({
    api_error_params: Schema.Struct({
      rate_limit_info: Schema.Struct({
        status: Schema.Literal("rejected"),
        rateLimitType: Schema.optionalKey(Schema.Unknown),
        resetsAt: Schema.optionalKey(Schema.Unknown),
        overageStatus: Schema.optionalKey(Schema.String),
        isUsingOverage: Schema.optionalKey(Schema.Boolean),
        overageInUse: Schema.optionalKey(Schema.Boolean),
      }),
    }),
  }),
);

function claudeUsageLimitResetAt(resetsAt: unknown): string | null {
  const resetMs = typeof resetsAt === "number" ? resetsAt * 1000 : NaN;
  return Number.isFinite(resetMs) && resetMs > 0 && resetMs < 8.64e15
    ? DateTime.formatIso(DateTime.makeUnsafe(resetMs))
    : null;
}

function gatewayCooldownResetAt(
  cooldown: RegExpExecArray | null,
  completedAt: DateTime.Utc,
): string | undefined {
  if (cooldown === null) return undefined;
  const seconds =
    Number(cooldown[1] ?? 0) * 3_600 + Number(cooldown[2] ?? 0) * 60 + Number(cooldown[3] ?? 0);
  const resetMs = DateTime.toEpochMillis(completedAt) + seconds * 1_000;
  return seconds > 0 && resetMs < 8.64e15
    ? DateTime.formatIso(DateTime.makeUnsafe(resetMs))
    : undefined;
}

const CLAUDE_UNSUPPORTED_VERSION_ERROR =
  /^API Error: 400 Claude Code (\d+\.\d+\.\d+) does not support this model; version (\d+\.\d+\.\d+) or newer is required\./;

const MAX_REMEMBERED_CLAUDE_MODEL_LEDGERS = 512;

/** Claude Code runs `/compact <instructions>` as its own compaction too. */
function claudeCompactsSession(message: {
  readonly text: string;
  readonly attachments?: ReadonlyArray<unknown> | undefined;
}): boolean {
  return (
    isCompactionCommandMessage({ role: "user", ...message }) ||
    ((message.attachments?.length ?? 0) === 0 && /^\/compact\s/i.test(message.text.trim()))
  );
}

// Claude Code restores a resumed session's model ledger from this version on; earlier ones
// restart it at zero per process (the claude_idle_resume recording, 2.1.111).
const CLAUDE_RESUME_RESTORES_MODEL_LEDGER_VERSION = "2.1.280";

function claudeResumeRestoresModelLedger(version: string | undefined): boolean {
  return (
    version !== undefined &&
    compareSemverVersions(version, CLAUDE_RESUME_RESTORES_MODEL_LEDGER_VERSION) >= 0
  );
}

/** The version a gateway sent in place of the session's own, when the session itself meets the requirement. */
function claudeRewrittenVersion(
  message: SDKResultMessage,
  sessionVersion: string | undefined,
): string | undefined {
  if (message.subtype !== "success" || message.terminal_reason !== "api_error") return undefined;
  const [, reported, required] = CLAUDE_UNSUPPORTED_VERSION_ERROR.exec(message.result.trim()) ?? [];
  if (reported === undefined || required === undefined || sessionVersion === undefined) {
    return undefined;
  }
  return compareSemverVersions(reported, sessionVersion) < 0 &&
    compareSemverVersions(sessionVersion, required) >= 0
    ? reported
    : undefined;
}

// CLIProxyAPI nests upstream errors in its message; only its own cooldown counts.
const CLIPROXY_COOLDOWN =
  /^API Error: (?:Request rejected \(429\)|Server is temporarily limiting requests \(not your usage limit\)) · All credentials for model /;

/** A gateway's own rate limit, whose text carries the reset its rate_limit_event lacks. */
const isGatewayCooldown = (message: SDKResultMessage) =>
  message.subtype === "success" &&
  (CLIPROXY_COOLDOWN.test(message.result) ||
    /^API Error: 503 \[[^\]\r\n]+\] \[429\]: /.test(message.result));

interface ClaudeNetworkRetryEvidence {
  lastRetryError: string | null;
  lastRetryErrorStatus: number | null;
  modelOutputAfterLastRetry: boolean;
  recordedNonNetworkFailure: boolean;
}

const CLAUDE_NON_NETWORK_ASSISTANT_ERRORS: ReadonlySet<string> = new Set([
  "authentication_failed",
  "oauth_org_not_allowed",
  "account_on_hold",
  "verification_required",
  "billing_error",
  "rate_limit",
  "overloaded",
  "invalid_request",
  "model_not_found",
  "max_output_tokens",
  "cloud_credential_error",
]);

function isClaudeNonNetworkAssistantError(error: string | undefined): boolean {
  return error !== undefined && CLAUDE_NON_NETWORK_ASSISTANT_ERRORS.has(error);
}

function hasClaudeModelOutput(message: SDKAssistantMessage): boolean {
  if (
    message.message.model === "<synthetic>" ||
    message.error !== undefined ||
    "local_command_source" in message
  ) {
    return false;
  }
  return message.message.content.some(
    (block) =>
      (block.type === "text" && block.text.length > 0) ||
      block.type === "tool_use" ||
      block.type === "thinking",
  );
}

function hasClaudeCorruptedMediaAssistantText(message: SDKAssistantMessage): boolean {
  return message.message.content.some(
    (block) => block.type === "text" && isCorruptedMediaErrorText(block.text),
  );
}

function isNonNetworkClaudeResultText(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return false;
  return (
    isCorruptedMediaErrorText(trimmed) ||
    /^API Error:\s*(?:401|402|403|413|429|529)\b/iu.test(trimmed) ||
    /\b(?:authentication_error|authentication_failed|invalid api key|invalid x-api-key|unauthorized|permission_error|oauth_org_not_allowed|account_on_hold|verification_required|cloud_credential_error|not logged in|please run \/login|login required)\b/iu.test(
      trimmed,
    ) ||
    /\b(?:billing_error|billing|credit balance is too low|insufficient[_\s](?:credits?|quota|balance)|payment required|spending limit)\b/iu.test(
      trimmed,
    ) ||
    /\b(?:rate_limit_error|rate limit|usage limit|too many requests|overloaded_error)\b/iu.test(
      trimmed,
    ) ||
    /\b(?:prompt is too long|context window|context length|maximum context|too many tokens|request_too_large|payload too large|request entity too large)\b/iu.test(
      trimmed,
    )
  );
}

function isClaudeSyntheticApiErrorAssistantMessage(message: SDKMessage): boolean {
  if (message.type !== "assistant" || message.message.model !== "<synthetic>") {
    return false;
  }
  if (message.error !== undefined) {
    return true;
  }
  if ("local_command_source" in message) {
    return false;
  }
  const text = textFromClaudeContent(message.message.content).trim();
  if (text.length === 0) {
    return false;
  }
  return /^API Error:/iu.test(text) || isNonNetworkClaudeResultText(text);
}

function providerFailureFromResult(
  message: SDKResultMessage,
  receivedAt: DateTime.Utc,
  failureHint?: string,
  usageLimited = false,
  networkRetryEvidence?: Readonly<ClaudeNetworkRetryEvidence>,
): OrchestrationV2ProviderFailure | null {
  const gatewayResetAt =
    failureHint === undefined &&
    message.subtype === "success" &&
    message.is_error &&
    message.terminal_reason === "api_error" &&
    message.api_error_status === 503
      ? gatewayCooldownResetAt(
          /^API Error: 503 \[[^\]\r\n]+\] \[429\]: \{"type":"error","error":\{"type":"rate_limit_error",[^\r\n]*\} \(reset after (?:(\d+)h ?)?(?:(\d+)m ?)?(?:(\d+)s)?\)/.exec(
            message.result,
          ),
          receivedAt,
        )
      : undefined;
  if (gatewayResetAt !== undefined) {
    return makeProviderFailure({
      class: "usage_limit",
      message: "Claude API rate limit reached. Try again later.",
      code: "api_error_429",
      retryable: true,
      resetAt: gatewayResetAt,
    });
  }
  if (isCorruptedMediaClaudeResult(message)) {
    const listedError = resultUserFacingError(message);
    const rawDetail =
      listedError ??
      (message.subtype === "success"
        ? message.is_error
          ? message.result.trim()
          : ""
        : message.errors.join("\n").trim());
    const defaultMessage = terminalResultError("image_error")!;
    return makeProviderFailure({
      class: "provider_error",
      message:
        rawDetail.length > 0 && rawDetail !== defaultMessage
          ? `${defaultMessage} (${headOf(makeProviderFailure({ message: rawDetail }).message, 500)})`
          : defaultMessage,
      code: CLAUDE_CORRUPTED_MEDIA_CODE,
      retryable: true,
    });
  }
  const failureClass =
    (message.subtype === "success" && message.api_error_status === 429) || usageLimited
      ? "usage_limit"
      : "provider_error";
  const listedError = resultUserFacingError(message);
  const apiErrorMessage =
    message.subtype === "success" &&
    message.terminal_reason === "api_error" &&
    message.result.trim().startsWith("API Error:")
      ? headOf(makeProviderFailure({ message: message.result }).message, 500)
      : undefined;
  const structuredError = isOverloadedResult(message)
    ? "Claude API is overloaded (529). Try again shortly."
    : message.subtype === "success" && message.api_error_status === 429
      ? "Claude API rate limit reached. Try again later."
      : terminalResultError(message.terminal_reason, failureHint ?? apiErrorMessage);
  if (message.subtype !== "success") {
    return makeProviderFailure({
      message: listedError ?? structuredError ?? message.errors.join("\n"),
      code: message.subtype,
      class: failureClass,
    });
  }
  if (!message.is_error && structuredError === undefined) {
    return null;
  }
  const apiErrorStatus = message.api_error_status ?? null;
  const isNetworkFailure =
    message.is_error &&
    message.terminal_reason === "api_error" &&
    apiErrorStatus === null &&
    !usageLimited &&
    failureHint === undefined &&
    !isGatewayCooldown(message) &&
    networkRetryEvidence?.recordedNonNetworkFailure !== true &&
    !isNonNetworkClaudeResultText(message.result) &&
    (listedError === undefined || !isNonNetworkClaudeResultText(listedError)) &&
    (networkRetryEvidence !== undefined && networkRetryEvidence.lastRetryError !== null
      ? networkRetryEvidence.lastRetryErrorStatus === null &&
        !networkRetryEvidence.modelOutputAfterLastRetry &&
        (networkRetryEvidence.lastRetryError === "unknown" ||
          networkRetryEvidence.lastRetryError === "server_error")
      : message.result.trim() === "API Error: Connection error.");
  if (isNetworkFailure) {
    return makeProviderFailure({
      class: "transport_error",
      code: "NETWORK_ERROR",
      message: listedError ?? structuredError ?? message.result,
      retryable: true,
    });
  }
  // API-key sessions get no rate_limit_info, so a gateway's 429 carries its reset only as text.
  const resetAt =
    apiErrorStatus === 429 && message.result.startsWith("API Error:")
      ? gatewayCooldownResetAt(
          CLIPROXY_COOLDOWN.test(message.result)
            ? (/^API Error: (?:Request rejected \(429\)|Server is temporarily limiting requests \(not your usage limit\)) · All credentials for model [^\s()]+ are cooling down(?: via provider [^\s()]+)? \(reset after (?:(\d+)h ?)?(?:(\d+)m ?)?(?:(\d+)s)?\)/.exec(
                message.result,
              ) ??
                /^API Error: (?:Request rejected \(429\)|Server is temporarily limiting requests \(not your usage limit\)) · All credentials for model [^\s()]+ are cooling down(?: via provider [^\s()]+)? \(last error: [\s\S]*\) \(reset after (?:(\d+)h ?)?(?:(\d+)m ?)?(?:(\d+)s)?\)$/.exec(
                  message.result,
                ))
            : /\(reset after (?:(\d+)h ?)?(?:(\d+)m ?)?(?:(\d+)s)?\)/.exec(message.result),
          receivedAt,
        )
      : undefined;
  return makeProviderFailure({
    message: listedError ?? structuredError ?? failureHint ?? message.result,
    code:
      apiErrorStatus === null
        ? (message.terminal_reason ?? "sdk_result_error")
        : `api_error_${apiErrorStatus}`,
    class: failureClass,
    retryable: apiErrorStatus === 429 || apiErrorStatus === 529 ? true : null,
    resetAt: resetAt ?? null,
  });
}

function providerFailureFromApiRetry(message: SDKAPIRetryMessage): OrchestrationV2ProviderFailure {
  const errorName = message.error.replaceAll("_", " ");
  const hasUsageLimit = message.usage_limit != null;
  const resetAt = claudeUsageLimitResetAt(message.usage_limit?.resets_at);
  return makeProviderFailure({
    message: `Claude API ${errorName}.`,
    code:
      message.error_status === null
        ? message.error
        : `api_error_${Math.trunc(message.error_status)}`,
    class:
      hasUsageLimit || message.error_status === 429
        ? "usage_limit"
        : message.error_status === null
          ? "transport_error"
          : "provider_error",
    limitKind: hasUsageLimit ? "quota" : undefined,
    retryable: true,
    resetAt,
  });
}

function buildAssistantArtifacts(input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly turnInput: ProviderAdapter.ProviderAdapterTurnInput;
  readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
  readonly nativeItemId: string;
  readonly text: string;
  readonly ordinal: number;
  readonly status?: "running" | "completed" | "interrupted";
  readonly startedAt: DateTime.Utc;
  readonly completedAt: DateTime.Utc;
  // A streamed message keeps its first timestamp across updates.
  readonly createdAt?: DateTime.Utc;
  readonly finalAnswer?: boolean;
}): {
  readonly node: OrchestrationV2ExecutionNode;
  readonly message: OrchestrationV2ConversationMessage;
  readonly turnItem: OrchestrationV2TurnItem;
} {
  const nodeId = input.idAllocator.derive.nodeFromProviderItem({
    driver: CLAUDE_PROVIDER,
    nativeItemId: input.nativeItemId,
  });
  const messageId = input.idAllocator.derive.messageFromProviderItem({
    driver: CLAUDE_PROVIDER,
    nativeItemId: input.nativeItemId,
  });
  const turnItemId = input.idAllocator.derive.turnItemFromProviderItem({
    driver: CLAUDE_PROVIDER,
    nativeItemId: input.nativeItemId,
  });
  const nativeItemRef = {
    driver: CLAUDE_PROVIDER,
    nativeId: input.nativeItemId,
    strength: "strong" as const,
  };
  const status = input.status ?? "completed";
  const streaming = status === "running";
  const completedAt = streaming ? null : input.completedAt;

  return {
    node: {
      id: nodeId,
      threadId: input.turnInput.threadId,
      runId: input.turnInput.runId,
      parentNodeId: input.turnInput.rootNodeId,
      rootNodeId: input.turnInput.rootNodeId,
      kind: "assistant_message",
      status,
      countsForRun: false,
      providerThreadId: input.turnInput.providerThread.id,
      providerTurnId: input.providerTurnId,
      nativeItemRef,
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt: input.startedAt,
      completedAt,
    },
    message: {
      createdBy: "agent",
      creationSource: "provider",
      id: messageId,
      threadId: input.turnInput.threadId,
      runId: input.turnInput.runId,
      nodeId,
      role: "assistant",
      text: input.text,
      attachments: [],
      streaming,
      createdAt: input.createdAt ?? input.completedAt,
      updatedAt: input.completedAt,
    },
    turnItem: {
      id: turnItemId,
      threadId: input.turnInput.threadId,
      runId: input.turnInput.runId,
      nodeId,
      providerThreadId: input.turnInput.providerThread.id,
      providerTurnId: input.providerTurnId,
      nativeItemRef,
      parentItemId: null,
      ordinal: input.ordinal,
      status,
      title: null,
      startedAt: input.startedAt,
      completedAt,
      updatedAt: input.completedAt,
      type: "assistant_message",
      ...(input.finalAnswer === true ? { phase: "final_answer" as const } : {}),
      messageId,
      text: input.text,
      streaming,
    },
  };
}

const CLAUDE_USAGE_LIMIT_WINDOWS = {
  five_hour: "5-hour",
  seven_day: "7-day",
  seven_day_opus: "7-day Opus",
  seven_day_sonnet: "7-day Sonnet",
  seven_day_overage_included: "7-day model",
  overage: "overage",
} satisfies Record<NonNullable<SDKRateLimitInfo["rateLimitType"]>, string>;

const CLAUDE_USAGE_LIMIT_MAX_WAIT_MS = 30 * 24 * 60 * 60 * 1000;

function describeClaudeUsageLimit(
  info: SDKRateLimitInfo,
  nowMs: number,
  names: ClaudeScopedLimitNames,
): string {
  const label =
    info.rateLimitType === "seven_day_overage_included" && names.overageIncluded
      ? `7-day ${names.overageIncluded}`
      : info.rateLimitType
        ? CLAUDE_USAGE_LIMIT_WINDOWS[info.rateLimitType]
        : undefined;
  const resetsAtMs = info.resetsAt === undefined ? undefined : info.resetsAt * 1000;
  const waitMs =
    resetsAtMs === undefined || !Number.isFinite(nowMs) ? undefined : resetsAtMs - nowMs;
  const wait =
    waitMs !== undefined && waitMs > 0 && waitMs <= CLAUDE_USAGE_LIMIT_MAX_WAIT_MS
      ? formatClaudeUsageLimitWait(waitMs)
      : undefined;
  return `Claude usage limit reached. This turn is paused until the ${
    label ? `${label} ` : ""
  }limit resets${wait ? ` in ${wait}` : ""}.`;
}

function formatClaudeUsageLimitWait(waitMs: number): string {
  const totalMinutes = Math.ceil(waitMs / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${totalMinutes}m`;
  return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
}

interface ActiveClaudeTurnContext {
  retryBudgetFailure?: OrchestrationV2ProviderFailure;
  // Set when the prompt starts or a request goes out; cleared by the turn's next frame.
  unansweredRequestSince?: DateTime.Utc | undefined;
  // Interrupted once the silence clears, so the session scope stops holding this context.
  unansweredRequestWatch?: Fiber.Fiber<unknown> | undefined;
  // Interrupted once the retry recovers or the turn settles, for the same reason.
  providerRetryWatch?: Fiber.Fiber<unknown> | undefined;
  // Interrupted once the turn settles, for the same reason.
  wakeStartWatch?: Fiber.Fiber<unknown> | undefined;
  readonly queryPolicy: ClaudeRuntimeQueryPolicy;
  input: ProviderAdapter.ProviderAdapterTurnInput;
  readonly autoCompactWindow: string;
  readonly canPrepareCompaction: Deferred.Deferred<boolean>;
  nativeThreadId: string;
  readonly nativeTurnId: string;
  nativeMessageCursor: string | null;
  readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
  readonly providerTurnOrdinal: number;
  readonly startedAt: DateTime.Utc;
  readonly itemOrdinals: Map<string, number>;
  readonly planIds: Map<string, OrchestrationV2PlanArtifact["id"]>;
  readonly assistant: {
    fallbackText: string;
    // Result-only replies of steered segments that ended before the current one.
    earlierFallbackText: string;
    fallbackNativeItemId: string;
    emittedNativeItemIds: Set<string>;
    // How many had streamed when the current segment began; a reply streamed since is its own.
    streamedBefore: number;
    // Text blocks stream as `${message.id}:text:${n}`; the block's snapshot has its own uuid.
    readonly streamBlocks: Map<number, string>;
    readonly nextBlockIndex: Map<string, number>;
    readonly snapshotBlockIndex: Map<string, number>;
    readonly streamItems: Map<
      string,
      {
        readonly startedAt: DateTime.Utc;
        status: "completed" | "interrupted";
        // Set when the block stops; the snapshot only corrects it.
        text: string | null;
      }
    >;
    // The root reply the latest assistant frame carried; a steer's aborted_streaming cuts it off.
    lastReply: {
      readonly nativeItemId: string;
      readonly text: string;
      readonly startedAt: DateTime.Utc;
    } | null;
    // The CLI repeats a notice that ends a prompt as the turn's result text.
    noticeTexts: Set<string>;
  };
  readonly reasoning: {
    messageId: string | null;
    readonly streamBlocks: Map<number, string>;
    readonly nextBlockIndex: Map<string, number>;
    readonly snapshotBlockIndex: Map<string, number>;
    readonly snapshots: Set<string>;
    lastThinking: {
      readonly messageId: string;
      readonly itemId: string;
      readonly text: string;
      readonly followsThinking: boolean;
    } | null;
    readonly blocks: Map<
      string,
      { readonly startedAt: DateTime.Utc; readonly ordinal: number; text: string }
    >;
    cutOff?: boolean;
  };
  // Snapshots repeat message_start input, sometimes as zeros, so they only fill counts no frame of
  // the message measured: a placeholder start, or proxies that stream part of the usage.
  // Compaction clears usage without forgetting the root request.
  // `requestedAt` starts the request's prompt cache lifetime.
  streamUsage: {
    readonly messageId: string;
    readonly reported: Set<ClaudeUsageCountField>;
    requestedAt?: DateTime.Utc;
    usage: ClaudeMessageUsage | null;
  } | null;
  compactionTokens: number | undefined;
  // Repeated frames (empty proxy deltas) must not re-send an identical meter reading.
  lastContextUsageKey: string | undefined;
  readonly toolCalls: Map<string, ActiveClaudeToolCall>;
  // A successful status can precede the boundary that supplies its token counts.
  compaction: Extract<OrchestrationV2TurnItem, { type: "compaction" }> | null;
  readonly ignoredTaskIds: Set<string>;
  readonly announcedUsageLimits: Set<string>;
  authenticationFailureMessage: string | undefined;
  readonly rejectedRateLimitTypes: Set<string>;
  readonly rateLimitResetTimes: Map<string, string | null>;
  fiveHourRateLimitResetAt: string | null;
  latestAssistantRateLimit: {
    readonly type: string | null;
    readonly resetAt: string | null;
  } | null;
  readonly networkRetryEvidence: ClaudeNetworkRetryEvidence;
  // Set while this turn's latest compaction status reports a failure, with
  // Claude's error text when it sent one.
  compactionFailure: { readonly message: string | undefined } | null;
  // The title a `session_title_changed` frame reported; a `/rename` result applies it to the thread.
  nativeSessionTitle: string | null;
  // Steers end segments whose usage is excluded from the final result; bill them too, oldest first.
  readonly steeredSegmentUsage: Array<SDKResultMessage["usage"]>;
  // Set as finalization starts: a steer admitted later would stay pending
  // forever, so it fails and the orchestrator follows up instead.
  steersClosed: boolean;
  // Ledger growth of the steered segments; undefined once any segment's growth is unknown.
  steeredLedgerUsage: ClaudeLedgerUsage | undefined;
  readonly rootModels: Set<string>;
  readonly subagentsByTaskId: Map<string, ActiveClaudeSubagent>;
  readonly subagentsByToolUseId: Map<string, ActiveClaudeSubagent>;
  readonly startedForegroundTaskIds: Set<string>;
  readonly promptUuid: string | null;
  promptEcho: "pending" | "confirmed";
  // MCP app notes this turn's prompt carries, recorded as delivered only if the turn completes.
  appContextOffered?: ReadonlyMap<string, string> | undefined;
  // Keys of every note the prompt and steers sent, forgotten as delivered if the turn stops.
  appContextSentKeys?: ReadonlySet<string> | undefined;
  // The steer whose note stands for each key, if a steer sent it.
  appContextWriters?: ReadonlyMap<string, string> | undefined;
  // Each offer's `appContextDelivered` by its prompt uuid, run if the turn completes with it.
  appContextAcks?: Map<string, Effect.Effect<void>> | undefined;
  promptStarted: boolean;
  nativeWakeStarted: boolean;
  gatedFramesBeforeEcho: number;
  readonly heldRootFrames: Array<SDKMessage>;
  // Steers Claude has not started or echoed yet, by prompt uuid. Claude holds
  // a steer behind a running foreground tool call without saying so, and Stop
  // leaves it unread.
  readonly pendingSteers: Map<
    string,
    {
      readonly messageId: MessageId;
      // A notice the app sent, not the user: no foreground subagent moves out of its way.
      readonly automatic: boolean;
      readonly liveQuery: ClaudeLiveQueryContext;
      readonly pdfReservation: Effect.Success<ReturnType<typeof reserveClaudePdfBudget>>;
      // The prompt as Claude took it, kept so "send now" can send the same one again.
      offered: SDKUserMessage | undefined;
      // "Send now" is taking this prompt back: Claude's cancelled frame for it is expected.
      resending: boolean;
      // Set when Claude takes the offer: the notes it sent, the history's notes before it, and
      // the steers whose notes it replaced.
      appContextSent: ReadonlyMap<string, string> | undefined;
      appContextBefore: ReadonlyMap<string, string> | undefined;
      appContextFrom: ReadonlyMap<string, string> | undefined;
    }
  >;
  // Claude may settle a turn with a result that echoes only a steer's uuid.
  readonly steerUuids: Set<string>;
  readonly steerBackgroundMoves: Map<string, { fiber: Fiber.Fiber<void> | undefined }>;
  // Tool calls currently blocked in `canUseTool` awaiting user approval; steer moves wait for approval.
  readonly awaitingApprovalToolUseIds: Set<string>;
  // Tool calls denied/cancelled by `canUseTool` (even while held for prompt echo); never background-moved.
  readonly declinedApprovalToolUseIds: Set<string>;
  readonly backgroundedTaskToolUseIds: Set<string>;
  // A completed result whose turn stays open while Claude still holds a steer; it settles the
  // turn if Claude drops that steer instead of starting it.
  heldResult: SDKResultMessage | undefined;
  // Claude can run another model than requested, such as when an organization disallows it.
  executedModel: string | undefined;
}

interface ActiveClaudeProviderRetry {
  readonly retry: OrchestrationV2ProviderRetry;
  readonly failure: OrchestrationV2ProviderFailure;
  readonly startedAt: DateTime.Utc;
  readonly lastAttemptAt: DateTime.Utc;
  readonly itemOrdinal: number;
}

interface ActiveClaudeSubagent {
  task: OrchestrationV2Subagent;
  readonly nativeTaskType: string | undefined;
  readonly confirmedOutcome: ProviderAdapter.ProviderAdapterSubagentOutcome | undefined;
  readonly rootNodeId: OrchestrationV2ExecutionNode["id"];
  readonly childThreadId: ThreadId;
  childThread: OrchestrationV2AppThread | null;
  readonly childRootNodeId: OrchestrationV2ExecutionNode["id"];
  readonly turnItemId: OrchestrationV2TurnItem["id"];
  readonly turnItemOrdinal: number;
  // Clients group cards by launching turn; later updates can arrive during another turn.
  readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
  readonly runToolUseId: string | null;
  readonly effort: string | undefined;
  nextChildItemOrdinal: number;
  // Keyed on Claude's per-run id so a resumed run's result never replaces an earlier one.
  resultNativeItemId: string;
  resultItemOrdinal: number | null;
  lastAssistantText: string | null;
  lastAssistantMessageId: string | null;
  // The parent works on beside it: a background launch or move, or an early launch result.
  readonly background?: true;
  // Launched by a slash command or Skill call (`context: fork`); its notification summary only echoes its name.
  readonly forkedSkill?: true;
}

// A fresh CLI writes its session only after init, so exiting before then leaves nothing to resume.
const claudeQueryLeftNoSession = (query: ClaudeLiveQueryContext) =>
  query.createdSession && !query.receivedInit;

function claudeTurnReceivedPrompt(context: ActiveClaudeTurnContext): boolean {
  return (
    context.promptStarted ||
    context.promptEcho === "confirmed" ||
    context.nativeMessageCursor !== null ||
    context.streamUsage !== null ||
    context.assistant.emittedNativeItemIds.size > 0 ||
    context.assistant.streamItems.size > 0 ||
    context.reasoning.blocks.size > 0 ||
    context.toolCalls.size > 0 ||
    context.subagentsByTaskId.size > 0 ||
    context.networkRetryEvidence.lastRetryError !== null ||
    context.unansweredRequestSince !== undefined
  );
}

interface ClaudeLiveQueryContext {
  // What the process was opened with; a background compaction runs its copy the same way.
  readonly options: ClaudeAgentSdkQueryOptions;
  readonly queryPolicy: ClaudeRuntimeQueryPolicy;
  nativeThreadId: string;
  readonly settingsCwd: string | null;
  readonly launchArgSettings: ClaudeSdkSettings | undefined;
  readonly query: ClaudeAgentSdkQuerySession;
  readonly queryPolicyKey: string;
  readonly queryPolicyKeyWithoutWorkspace: string;
  selection: CompiledClaudeModelSelection;
  // A model change made during a turn; applied when the turn settles, before a wake can start.
  pendingSelection: CompiledClaudeModelSelection | undefined;
  readonly closed: Deferred.Deferred<void, never>;
  lastTurn: ActiveClaudeTurnContext | null;
  // Opened under a new session id, which holds no conversation until a turn attaches.
  readonly createdSession: boolean;
  // "early" echoes on the first frame; "acknowledged" confirms uuid acceptance, but resume turns can still precede the prompt.
  promptEchoMode: "unknown" | "acknowledged" | "early" | "result_only";
  // What the CLI was asked for; launch arguments can make it differ from the thread's mode.
  readonly requestedPermissionMode: PermissionMode;
  // The CLI may fall back from the requested mode on its first init frame.
  openedPermissionMode: PermissionMode;
  receivedInit: boolean;
  // Init listed a server still connecting or needing a sign-in; a result checks which it was.
  checkMcpStartup: boolean;
  // From system/init; feature-detects control requests such as MCP Apps.
  capabilities: ReadonlySet<string>;
  claudeCodeVersion: string | undefined;
  // Set once this process refuses prompt_draft_activity, so typing stops asking it.
  draftActivityRefused: boolean;
  // Read at init, once a self-updating launcher has replaced itself and started its build.
  installedAtInit: ClaudeInstalledBuild | undefined;
  permissionMode: PermissionMode;
  stopping: boolean;
  // Set by failStalledTurn so the stream fiber yields settlement until process exit is confirmed.
  stalledShutdown: boolean;
  // A turn that had not attached when the CLI exited fails its start with this cause.
  exitCause: Cause.Cause<ClaudeAgentSdkQueryRunnerError> | undefined;
  readonly subagentsFromEarlierProcesses: ReadonlySet<ActiveClaudeSubagent>;
  // Subagents this process still ran when a replacement took over; only its exit can end them.
  handedOffSubagents: ReadonlySet<ActiveClaudeSubagent>;
  // The SDK's model ledger at the last result; only a fresh session starts at zero.
  modelLedger: ClaudeModelLedger | undefined;
  // Per process, not per session: a relative temp dir follows the cwd this CLI
  // was launched in, and a later turn's cwd can differ.
  readonly taskOutputRoot: string | undefined;
  // Root messages this process streamed or was sent; what it holds beyond the history it resumed.
  readonly emittedMessageUuids: Set<string>;
  // Not a steer: Claude writes one only once it reads it, and may never.
  latestMessageUuid: string | undefined;
  // null: no transcript outside the cwd's project folder, which is probed again.
  transcriptPath: string | null | undefined;
  // The file as last read when it proved no miss; an unchanged file proves none again.
  transcriptChecked: { readonly size: number; readonly mtime: number | undefined } | undefined;
}

const rememberClaudeMessageUuid = (live: ClaudeLiveQueryContext, uuid: string) => {
  live.emittedMessageUuids.add(uuid);
  live.latestMessageUuid = uuid;
};

interface ActiveClaudeToolCall {
  readonly nativeItemId: string;
  readonly toolName: string;
  readonly classification: ClaudeToolClassification;
  readonly input: ClaudeNativeToolInput;
  readonly threadId: ThreadId;
  readonly runId: ProviderAdapter.ProviderAdapterTurnInput["runId"] | null;
  readonly rootNodeId: OrchestrationV2ExecutionNode["id"];
  readonly parentNodeId: OrchestrationV2ExecutionNode["id"];
  readonly ordinal: number;
  readonly startedAt: DateTime.Utc;
  /** Stamped when user approval lets the call begin running; steer move timing defaults to `startedAt`. */
  executionStartedAt?: DateTime.Utc;
  readonly presentation?: ClaudeToolPresentation;
  backgrounded?: boolean;
}

interface ClaudeSubagentProjectionTarget {
  /** The thread whose session runs the subagent, and so whose MCP servers it calls. */
  readonly sessionThreadId: ThreadId;
  readonly childThreadId: ThreadId;
  readonly childRootNodeId: OrchestrationV2ExecutionNode["id"];
  readonly nextOrdinal: () => number;
  readonly toolCalls: Map<string, ActiveClaudeToolCall>;
  readonly stopRequestedAt?: number | undefined;
}

/** Claude writes blocks separately with stop_reason null until the last.
 * Missing stop_reason keeps the turn open; pre-tool text is not the reply. */
function isClaudeTranscriptTurnEnd(entry: unknown): boolean {
  if (field(entry, "type") !== "assistant") return false;
  const stopReason = field(field(entry, "message"), "stop_reason");
  return typeof stopReason === "string" && stopReason !== "tool_use";
}

function isClaudeTranscriptConversationLine(
  entry: unknown,
): entry is SDKAssistantMessage | SDKUserMessage {
  const type = field(entry, "type");
  const content = field(field(entry, "message"), "content");
  return (
    typeof field(entry, "uuid") === "string" &&
    ((type === "assistant" && Array.isArray(content)) ||
      (type === "user" && (Array.isArray(content) || typeof content === "string")))
  );
}

/** Folds transcript lines into the closing reply: the text of the last message, unless other work follows it. */
function claudeTranscriptReply(
  reply: { readonly messageId: unknown; readonly text: string } | undefined,
  line: unknown,
) {
  if (!isClaudeTranscriptConversationLine(line)) return reply;
  const text = line.type === "assistant" ? textFromClaudeContent(line.message.content) : "";
  if (line.type !== "assistant" || text.length === 0) return undefined;
  const messageId: unknown = line.message.id;
  // Claude writes the blocks of one message as separate lines.
  return {
    messageId,
    text:
      typeof messageId === "string" && messageId === reply?.messageId
        ? `${reply.text}\n${text}`
        : text,
  };
}

interface PendingClaudeSubagentLaunch {
  readonly model?: string;
  readonly effort?: string;
  readonly ownerToolUseId?: string;
}

function canonicalClaudeSubagentModel(catalog: ClaudeModelCatalog, model: string): string {
  return resolveClaudeModelSlug(catalog, model);
}

function claudeSubagentModelSelection(
  catalog: ClaudeModelCatalog,
  instanceId: ModelSelection["instanceId"],
  model: string,
  effort: string | undefined,
): ModelSelection {
  const descriptor = getClaudeCatalogModelCapabilities(catalog, model).optionDescriptors?.find(
    (candidate) => candidate.id === "effort",
  );
  const offered =
    effort !== undefined &&
    descriptor?.type === "select" &&
    descriptor.options.some((option) => option.id === effort);
  return { instanceId, model, ...(offered ? { options: [{ id: "effort", value: effort }] } : {}) };
}

const PENDING_CLAUDE_SUBAGENT_CAP = 64;
const PENDING_CLAUDE_SUBAGENT_FRAME_CAP = 256;

function rememberPendingClaudeSubagentLaunch(
  pending: Map<string, PendingClaudeSubagentLaunch>,
  toolUseId: string,
  launch: PendingClaudeSubagentLaunch,
): void {
  pending.set(toolUseId, { ...pending.get(toolUseId), ...launch });
  if (pending.size <= PENDING_CLAUDE_SUBAGENT_CAP) {
    return;
  }
  const oldest = pending.keys().next();
  if (!oldest.done) {
    pending.delete(oldest.value);
  }
}

function rememberClaudeSubagentLaunch(
  catalog: ClaudeModelCatalog,
  context: ActiveClaudeTurnContext,
  pending: Map<string, PendingClaudeSubagentLaunch>,
  toolUseId: string,
  input: ClaudeNativeToolInput,
  ownerToolUseId: string | null,
): void {
  if (context.subagentsByToolUseId.has(toolUseId)) return;
  const requested = firstStringInputField(input, ["model"]);
  const model =
    requested !== "inherit"
      ? requested && canonicalClaudeSubagentModel(catalog, requested)
      : ownerToolUseId === null
        ? context.input.modelSelection.model
        : undefined;
  const effort = firstStringInputField(input, ["effort"]);
  const launch: PendingClaudeSubagentLaunch = {
    ...(model === undefined || pending.get(toolUseId)?.model !== undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
    ...(ownerToolUseId === null ? {} : { ownerToolUseId }),
  };
  if (
    launch.model !== undefined ||
    launch.effort !== undefined ||
    launch.ownerToolUseId !== undefined
  ) {
    rememberPendingClaudeSubagentLaunch(pending, toolUseId, launch);
  }
}

type ClaudeApprovalResponse = {
  readonly decision: ProviderApprovalDecision;
  readonly feedback?: string;
};

type PendingClaudeRuntimeRequest =
  | {
      readonly type: "approval";
      readonly requestKind: ProviderRequestKind;
      readonly decision: Deferred.Deferred<ClaudeApprovalResponse, never>;
    }
  | {
      readonly type: "user_input";
      readonly answers: Deferred.Deferred<ProviderUserInputAnswers, never>;
    };

function claudeUserInputQuestions(input: unknown): ReadonlyArray<OrchestrationV2UserInputQuestion> {
  const value =
    typeof input === "object" && input !== null && Reflect.get(input, "type") === "record"
      ? Reflect.get(input, "value")
      : input;
  const questions =
    typeof value === "object" && value !== null ? Reflect.get(value, "questions") : undefined;
  if (!Array.isArray(questions)) return [];
  return questions.flatMap((value: unknown, index: number) => {
    if (typeof value !== "object" || value === null) return [];
    const record = value as Record<string, unknown>;
    const question = typeof record.question === "string" ? record.question.trim() : "";
    if (question.length === 0) return [];
    const header =
      typeof record.header === "string" && record.header.trim().length > 0
        ? record.header.trim()
        : `Question ${index + 1}`;
    const options = Array.isArray(record.options)
      ? record.options.flatMap((option) => {
          if (typeof option !== "object" || option === null) return [];
          const optionRecord = option as Record<string, unknown>;
          const label = typeof optionRecord.label === "string" ? optionRecord.label.trim() : "";
          if (label.length === 0) return [];
          const description =
            typeof optionRecord.description === "string" ? optionRecord.description.trim() : "";
          return [
            {
              label,
              description: description || label,
              ...(typeof optionRecord.preview === "string"
                ? { preview: optionRecord.preview }
                : {}),
            },
          ];
        })
      : [];
    return [
      {
        id: question,
        header,
        question,
        options,
        multiSelect: record.multiSelect === true,
      },
    ];
  });
}

function claudeSdkUserInputAnswers(
  answers: ProviderUserInputAnswers,
): NonNullable<AskUserQuestionInput["answers"]> {
  return Object.fromEntries(
    Object.entries(answers).map(([question, answer]) => [
      question,
      Array.isArray(answer)
        ? answer.filter((value): value is string => typeof value === "string").join(", ") ||
          USER_INPUT_NONE_SELECTED_ANSWER
        : typeof answer === "string"
          ? answer
          : String(answer ?? ""),
    ]),
  );
}

function claudeTodoSteps(input: unknown): ReadonlyArray<OrchestrationV2PlanStep> {
  const value =
    typeof input === "object" && input !== null && Reflect.get(input, "type") === "record"
      ? Reflect.get(input, "value")
      : input;
  const todos =
    typeof value === "object" && value !== null ? Reflect.get(value, "todos") : undefined;
  if (!Array.isArray(todos)) return [];
  return todos.flatMap((todo, index) => {
    if (typeof todo !== "object" || todo === null) return [];
    const text =
      typeof Reflect.get(todo, "content") === "string"
        ? String(Reflect.get(todo, "content")).trim()
        : "";
    if (text.length === 0) return [];
    const nativeStatus = Reflect.get(todo, "status");
    return [
      {
        id: `todo-${index}`,
        text,
        status:
          nativeStatus === "completed"
            ? "completed"
            : nativeStatus === "in_progress"
              ? "running"
              : "pending",
      },
    ];
  });
}

type ClaudeTaskList = ReadonlyMap<string, Omit<OrchestrationV2PlanStep, "id">>;

function claudeTaskField(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

function claudeTaskString(value: unknown, key: string): string | undefined {
  const field = claudeTaskField(value, key);
  return typeof field === "string" && field.trim().length > 0 ? field.trim() : undefined;
}

// A Claude Code mod can hold a tool call until the user acts in its terminal
// pane. Onicode cannot provide the requested pane interaction.
// Passive panes never request focus and keep working.
function claudeFocusRequestedPanePlugin(message: SDKMessage): string | null {
  if (message.type !== "system" || claudeTaskField(message, "subtype") !== "ui_panes") return null;
  const paneId = claudeTaskString(message, "focus_requested_id");
  if (paneId === undefined) return null;
  const panes = claudeTaskField(message, "panes");
  const pane = Array.isArray(panes)
    ? panes.find((entry) => claudeTaskField(entry, "id") === paneId)
    : undefined;
  return claudeTaskString(pane, "plugin") ?? paneId;
}

function claudeTaskStatus(value: unknown): OrchestrationV2PlanStep["status"] | undefined {
  switch (value) {
    case "pending":
      return "pending";
    case "in_progress":
      return "running";
    case "completed":
      return "completed";
    default:
      return undefined;
  }
}

function applyClaudeTaskTool(
  tasks: ClaudeTaskList,
  toolName: string,
  input: unknown,
  result: unknown,
): ClaudeTaskList | undefined {
  if (toolName === "TaskList") {
    const listed = claudeTaskField(result, "tasks");
    if (!Array.isArray(listed)) return undefined;
    const next = new Map<string, Omit<OrchestrationV2PlanStep, "id">>();
    for (const task of listed) {
      const id = claudeTaskString(task, "id");
      const text = claudeTaskString(task, "subject");
      const status = claudeTaskStatus(claudeTaskField(task, "status"));
      if (id !== undefined && text !== undefined && status !== undefined) {
        next.set(id, { text, status });
      }
    }
    return next.size === 0 && tasks.size === 0 ? undefined : next;
  }
  if (toolName === "TaskCreate") {
    const created = claudeTaskField(result, "task");
    const fromText = claudeCreatedTaskFromText(result);
    const id = claudeTaskString(created, "id") ?? fromText?.id;
    const text =
      claudeTaskString(created, "subject") ??
      fromText?.subject ??
      claudeTaskString(input, "subject");
    if (id === undefined || text === undefined) return undefined;
    return new Map(tasks).set(id, { text, status: "pending" });
  }
  if (
    toolName !== "TaskUpdate" ||
    claudeTaskField(result, "success") === false ||
    (typeof result === "string" && !result.startsWith("Updated task #"))
  ) {
    return undefined;
  }
  const id = claudeTaskString(input, "taskId") ?? claudeTaskString(result, "taskId");
  const task = id === undefined ? undefined : tasks.get(id);
  if (id === undefined || task === undefined) return undefined;
  const nativeStatus = claudeTaskField(input, "status");
  if (nativeStatus === "deleted") {
    const next = new Map(tasks);
    next.delete(id);
    return next;
  }
  const text = claudeTaskString(input, "subject") ?? task.text;
  const status = claudeTaskStatus(nativeStatus) ?? task.status;
  if (text === task.text && status === task.status) return undefined;
  return new Map(tasks).set(id, { text, status });
}

// Subagent results carry no structured `tool_use_result`, only the text
// "Task #3 created successfully: <subject>".
function claudeCreatedTaskFromText(
  result: unknown,
): { readonly id: string; readonly subject: string } | undefined {
  const match =
    typeof result === "string" ? /^Task #(\S+) created successfully: (.+)$/s.exec(result) : null;
  return match === null ? undefined : { id: match[1]!, subject: match[2]!.trim() };
}

const CLAUDE_TASK_TOOL_NAMES = new Set(["TaskCreate", "TaskUpdate", "TaskList"]);
// A forked skill's or non-completed subagent's notification summary only repeats its title.
function claudeNotificationResult(input: {
  readonly summary: string | undefined;
  readonly title: string | null | undefined;
  readonly status: string | undefined;
  readonly forkedSkill: boolean;
}): string | undefined {
  return input.summary === input.title && (input.forkedSkill || input.status !== "completed")
    ? undefined
    : input.summary;
}

// A background fork's Skill result only acknowledges the launch; its notification settles it.
const decodeClaudeForkedSkillResult = Schema.decodeUnknownOption(
  Schema.Struct({
    status: Schema.Literal("forked"),
    background: Schema.optional(Schema.Literal(false)),
    agentId: Schema.String,
    result: Schema.String,
  }),
);
const decodeClaudeTaskFile = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      id: TrimmedNonEmptyString,
      subject: TrimmedNonEmptyString,
      status: Schema.Literals(["pending", "in_progress", "completed"]),
      metadata: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    }),
  ),
);

function claudeTaskListId(environment: NodeJS.ProcessEnv, threadId: ThreadId): string {
  return environment.CLAUDE_CODE_TASK_LIST_ID?.trim() || threadId;
}

const claudeTaskListDirectory = Effect.fnUntraced(function* (
  environment: NodeJS.ProcessEnv,
  cwd: string | null | undefined,
  listId: string,
  transcriptHome?: string | undefined,
) {
  const path = yield* Path.Path;
  const configDirOverride = transcriptHome?.trim() || environment.CLAUDE_CONFIG_DIR?.trim();
  const configDir = configDirOverride
    ? path.resolve(cwd ?? ".", configDirOverride)
    : yield* resolveClaudeHomePath({ homePath: "" });
  return path.join(configDir, "tasks", listId.replace(/[^a-zA-Z0-9_-]/g, "-"));
});

// Sessions started before Onicode set CLAUDE_CODE_TASK_LIST_ID keep their tasks under the session id.
const adoptClaudeSessionTaskList = Effect.fnUntraced(
  function* (input: {
    readonly environment: NodeJS.ProcessEnv;
    readonly cwd: string | null | undefined;
    readonly threadId: ThreadId;
    readonly resumedSessionId: string;
    readonly transcriptHome?: string | undefined;
  }) {
    if (input.environment.CLAUDE_CODE_TASK_LIST_ID?.trim()) return;
    const fileSystem = yield* FileSystem.FileSystem;
    const target = yield* claudeTaskListDirectory(
      input.environment,
      input.cwd,
      input.threadId,
      input.transcriptHome,
    );
    if (yield* fileSystem.exists(target)) return;
    const source = yield* claudeTaskListDirectory(
      input.environment,
      input.cwd,
      input.resumedSessionId,
      input.transcriptHome,
    );
    if (!(yield* fileSystem.exists(source))) return;
    yield* fileSystem.copy(source, target);
  },
  (effect) => Effect.ignore(effect),
);

const readClaudeTaskList = Effect.fnUntraced(
  function* (input: {
    readonly environment: NodeJS.ProcessEnv;
    readonly cwd: string | null | undefined;
    readonly threadId: ThreadId;
    readonly transcriptHome?: string;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* claudeTaskListDirectory(
      input.environment,
      input.cwd,
      claudeTaskListId(input.environment, input.threadId),
      input.transcriptHome,
    );
    const tasks = new Map<string, Omit<OrchestrationV2PlanStep, "id">>();
    const names = (yield* fileSystem.readDirectory(directory))
      .filter((name) => /^\d+\.json$/.test(name))
      .toSorted((left, right) => Number.parseInt(left, 10) - Number.parseInt(right, 10));
    for (const name of names) {
      const contents = yield* fileSystem
        .readFileString(path.join(directory, name))
        .pipe(Effect.orElseSucceed(() => ""));
      const task = Option.getOrUndefined(decodeClaudeTaskFile(contents));
      if (task === undefined || task.metadata?._internal) continue;
      tasks.set(task.id, {
        text: task.subject,
        status: task.status === "in_progress" ? "running" : task.status,
      });
    }
    return tasks;
  },
  Effect.orElseSucceed((): ClaudeTaskList | undefined => undefined),
);

function claudeTaskSteps(tasks: ClaudeTaskList): ReadonlyArray<OrchestrationV2PlanStep> {
  return [...tasks].map(([id, task]) => ({ id: `task-${id}`, ...task }));
}

function claudeProposedPlan(input: unknown): string | null {
  const value =
    typeof input === "object" && input !== null && Reflect.get(input, "type") === "record"
      ? Reflect.get(input, "value")
      : input;
  const plan = typeof value === "object" && value !== null ? Reflect.get(value, "plan") : undefined;
  return typeof plan === "string" && plan.trim().length > 0 ? plan.trim() : null;
}

export const claudeViewedIdlePolicy = (invalidated: Effect.Effect<void> = Effect.never) => ({
  timeoutMs: 10 * 60 * 1000,
  invalidated,
});

export interface ClaudeAdapterOptions {
  readonly viewedIdlePolicy?: () => ProviderAdapter.ViewedIdlePolicy;
  readonly instanceId: ProviderInstanceId;
  readonly settings: ClaudeSettings;
  readonly modelCatalog?: Effect.Effect<ClaudeModelCatalog>;
  readonly environment: NodeJS.ProcessEnv;
  readonly attachmentsDir: string;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly random: SecureRandom.SecureRandom["Service"];
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly queryRunner: ClaudeAgentSdkQueryRunnerShape;
  readonly scopedLimitNames?: Ref.Ref<ClaudeScopedLimitNames>;
  readonly onUsageLimits?: ManagedServerProvider["applyUsageLimits"];
  /**
   * Called with the requested cwd on a process's first init message, after its synchronous
   * SessionStart hooks have run, so cwd-keyed workspace scans can be refreshed.
   */
  readonly onSessionInit?: (cwd: string) => Effect.Effect<void>;
  /**
   * Applies Claude Code's reported model ids for a turn's cwd, so turns send ids its backend
   * accepts. Defaults to the catalog unchanged.
   */
  readonly routeModelCatalog?: (
    catalog: ClaudeModelCatalog,
    cwd: string | null,
    launchSettings?: ClaudeSdkSettings,
  ) => Effect.Effect<ClaudeModelCatalog>;
  /** Whether the instance's login bills like an API key, which no env or setting shows. */
  readonly usesApiCredentials?: Effect.Effect<boolean>;
  readonly continuationRequests?: {
    readonly offer: (
      request: ProviderContinuationRequests.ProviderContinuationRequest,
    ) => Effect.Effect<void>;
  };
  readonly installationGate?: ProviderInstallationGate.ProviderInstallationGate["Service"];
  readonly codeMode: ClaudeCodeMode;
  /** Hands Onicode's own skills to Claude; absent, sessions get only Claude's. */
  readonly skillDelivery?: SkillDelivery.SkillDelivery["Service"];
  /**
   * Directory holding Claude's local transcripts/tasks when it differs from `environment.CLAUDE_CONFIG_DIR`
   * (e.g. a managed regional zone `~/.config/claude-managed/zones/<zone>` where spawn leaves `CLAUDE_CONFIG_DIR` unset).
   */
  readonly transcriptHome?: string | undefined;
  readonly resolveSettings?: typeof resolveClaudeSettings;
}

export const makeClaudeAdapter = Effect.fn("makeClaudeAdapter")(function* (
  adapterOptions: ClaudeAdapterOptions,
) {
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  // `onElicitation` shows Onicode's own requests and passes on the person's answer to each.
  yield* mcpSessions.showsApprovalRequests(adapterOptions.instanceId);
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const resolveExtractedTextPath = yield* DocumentText.turnTextResolver.pipe(
    Effect.provideService(FileSystem.FileSystem, adapterOptions.fileSystem),
  );
  const { attachmentsDir, fileSystem, path, random, idAllocator, queryRunner } = adapterOptions;
  const loadModelCatalog = (
    adapterOptions.modelCatalog ?? Effect.succeed(BUNDLED_CLAUDE_MODEL_CATALOG)
  ).pipe(
    Effect.map((catalog) => scopeClaudeModelCatalog(catalog, adapterOptions.settings.customModels)),
  );
  // Reloaded at each turn and steer so downloaded manifest updates apply without a release.
  let modelCatalog = yield* loadModelCatalog;
  // Results report the window Claude Code compacts against; outside the catalog it is the only source.
  const reportedContextWindows = new Map<string, number>();
  // A resumed session's result totals include its earlier turns; this anchor outlives idle release.
  const modelLedgers = new Map<string, ClaudeModelLedger>();
  // Bounded, oldest first: a lost anchor only costs the next resumed turn its ledger growth.
  const rememberModelLedger = (sessionId: string, ledger: ClaudeModelLedger | undefined) => {
    modelLedgers.delete(sessionId);
    if (ledger === undefined) return;
    modelLedgers.set(sessionId, ledger);
    if (modelLedgers.size > MAX_REMEMBERED_CLAUDE_MODEL_LEDGERS) {
      modelLedgers.delete(modelLedgers.keys().next().value!);
    }
  };
  // Idle release closes the runtime, but the resumed Claude session retains the same context.
  const adoptedCompactions = new Map<string, { inputTokens?: number }>();
  // Claude's own /context limits by API model id. Settings such as autoCompactWindow, and
  // account caps, shrink the window Claude works in below the model's, so these win.
  const effectiveContextLimits = new Map<string, ClaudeContextLimits>();
  // Query processes already asked, so each process measures each model once.
  const measuredContextLimits = new WeakMap<ClaudeAgentSdkQuerySession, Set<string>>();
  const readInstalledBuild = readClaudeInstalledBuild(
    adapterOptions.settings.binaryPath,
    adapterOptions.environment,
  ).pipe(
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
  );
  const claudeContextWindow = (modelSelection: ModelSelection): number | null => {
    const { apiModelId, contextLimitsKey } = compileClaudeModelSelection(
      modelSelection,
      modelCatalog,
    );
    return (
      effectiveContextLimits.get(contextLimitsKey)?.maxTokens ??
      resolveClaudeCatalogContextWindowTokens(modelCatalog, modelSelection) ??
      claudeReportedContextWindow(reportedContextWindows, apiModelId) ??
      null
    );
  };
  const claudeContextLimits = (
    modelSelection: ModelSelection,
    autoCompactWindow: string,
  ): ClaudeContextLimits => {
    const effective = effectiveContextLimits.get(
      compileClaudeModelSelection(modelSelection, modelCatalog).contextLimitsKey,
    );
    if (effective !== undefined) return effective;
    const maxTokens = claudeContextWindow(modelSelection);
    return { maxTokens, ...claudeAutoCompactThreshold(autoCompactWindow, maxTokens) };
  };
  /** Records Claude's reported limits; true when they changed what the context meter shows. */
  const recordContextLimits = (apiModelId: string, usage: SDKControlGetContextUsageResponse) => {
    const next = claudeReportedContextLimits(usage);
    if (next === undefined) return false;
    const previous = effectiveContextLimits.get(apiModelId);
    effectiveContextLimits.set(apiModelId, next);
    return (
      previous?.maxTokens !== next.maxTokens ||
      previous.autoCompactThreshold !== next.autoCompactThreshold
    );
  };
  const continuationRequests = adapterOptions.continuationRequests ?? {
    offer: () => Effect.void,
  };
  const homePath =
    adapterOptions.transcriptHome !== undefined
      ? path.resolve(adapterOptions.transcriptHome)
      : yield* resolveClaudeHomePath(adapterOptions.settings, adapterOptions.environment).pipe(
          Effect.provideService(Path.Path, path),
        );
  const claudeTranscriptEnvironment = (cwd: string | null | undefined): NodeJS.ProcessEnv =>
    adapterOptions.transcriptHome !== undefined
      ? {
          ...adapterOptions.environment,
          CLAUDE_CONFIG_DIR: adapterOptions.transcriptHome,
        }
      : claudeEnvironmentIn(path, adapterOptions.environment, cwd);
  const hostEnvironment = yield* HostProcess.Environment;
  const hostPlatform = yield* HostProcess.Platform;
  const hostHome = yield* HostProcess.HomeDirectory;
  const customHome =
    adapterOptions.settings.homePath.trim().length > 0 ||
    adapterOptions.environment.CLAUDE_CONFIG_DIR !== hostEnvironment.CLAUDE_CONFIG_DIR;
  const announcedBypassDowngrades = new Set<ThreadId>();
  // The last swap each thread was told about, so every turn's init does not repeat it.
  const announcedModelSubstitutions = new Map<ThreadId, string>();
  // Native session ids, so a resumed session does not repeat its notice.
  const announcedAutoFallbacks = new Set<string>();
  // Sessions Claude Code reported gone on resume; resumeThread fails them into a fresh session.
  // Adapter-wide because an idle provider session closes before the user resends.
  const missingNativeThreads = new Set<string>();
  const resolveSettings = adapterOptions.resolveSettings ?? resolveClaudeSettings;
  const resolveBypassAvailability = (cwd: string | null) =>
    resolveClaudeModeAvailability({
      settings: adapterOptions.settings,
      homePath,
      customHome,
      cwd,
      fileSystem,
      path,
      resolveSettings,
    });
  const routeModelCatalog = adapterOptions.routeModelCatalog ?? Effect.succeed;

  // Claude Code's own subagent TTL setting, in its precedence order. Unset or unreadable means
  // Anthropic's default applies.
  const resolveSubagentPromptCacheTtl = Effect.fn("ClaudeAdapter.resolveSubagentPromptCacheTtl")(
    function* (cwd: string | null) {
      const fromEnvironment = decodeClaudePromptCacheTtl(
        adapterOptions.environment.CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL,
      );
      if (Option.isSome(fromEnvironment)) return fromEnvironment.value;
      const resolved = yield* Effect.tryPromise({
        try: () =>
          resolveSettings({
            ...(cwd === null ? {} : { cwd }),
            settingSources: customHome ? ["project", "local"] : ["user", "project", "local"],
          }),
        catch: (cause) => queryRunnerError(cause, "resolveSettings"),
      }).pipe(Effect.orElseSucceed(() => undefined));
      const home = customHome
        ? yield* fileSystem.readFileString(path.join(homePath, "settings.json")).pipe(
            Effect.flatMap(decodeClaudeSubagentCacheSettings),
            Effect.orElseSucceed(() => ({ subagentPromptCacheTtl: undefined })),
          )
        : undefined;
      return resolved?.effective.subagentPromptCacheTtl ?? home?.subagentPromptCacheTtl;
    },
  );

  const settingsFilesByPrecedence = Effect.fn("ClaudeAdapter.settingsFilesByPrecedence")(function* (
    cwd: string | null,
  ) {
    const localDirectory =
      cwd === null
        ? null
        : yield* claudeLocalSettingsDirectory(cwd).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
          );
    return [
      ...(cwd === null || localDirectory === null
        ? []
        : [
            path.join(localDirectory, ".claude", "settings.local.json"),
            ...(localDirectory === cwd ? [] : [path.join(cwd, ".claude", "settings.local.json")]),
            path.join(cwd, ".claude", "settings.json"),
          ]),
      path.join(homePath, "settings.json"),
    ];
  });
  const MAX_SETTINGS_FILE_CACHE = 64;
  const settingsFileCache = new Map<
    string,
    {
      readonly mtimeMs: number;
      readonly size: number;
      readonly raw: string;
      readonly env: Readonly<Record<string, unknown>> | undefined;
    }
  >();
  // Stat-guarded read: skips re-reading and re-parsing unchanged settings files without a stale TTL.
  const readCachedSettingsFile = Effect.fnUntraced(function* (filePath: string) {
    const stat = yield* fileSystem.stat(filePath).pipe(Effect.option);
    if (Option.isNone(stat)) {
      settingsFileCache.delete(filePath);
      return undefined;
    }
    const mtimeMs = Option.isSome(stat.value.mtime) ? stat.value.mtime.value.getTime() : -1;
    const size = Number(stat.value.size);
    const cached = settingsFileCache.get(filePath);
    if (
      cached !== undefined &&
      mtimeMs >= 0 &&
      cached.mtimeMs === mtimeMs &&
      cached.size === size
    ) {
      return cached;
    }
    const raw = yield* fileSystem
      .readFileString(filePath)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (raw === undefined) {
      settingsFileCache.delete(filePath);
      return undefined;
    }
    const entry = {
      mtimeMs,
      size,
      raw,
      env: Option.getOrUndefined(decodeClaudeEnvSettings(raw))?.env,
    };
    if (mtimeMs >= 0) {
      if (settingsFileCache.size >= MAX_SETTINGS_FILE_CACHE && !settingsFileCache.has(filePath)) {
        const oldest = settingsFileCache.keys().next().value;
        if (oldest !== undefined) settingsFileCache.delete(oldest);
      }
      settingsFileCache.set(filePath, entry);
    }
    return entry;
  });
  // Read a fresh snapshot per turn; settings can change while the SDK process stays alive.
  // Precedence: --settings > root local > cwd local > project > user > process environment.
  const readSettingsSnapshot = Effect.fn("ClaudeAdapter.readSettingsSnapshot")(function* (
    cwd: string | null,
    launchArgSettings: ClaudeSdkSettings | undefined,
  ) {
    const cachedFiles = yield* Effect.forEach(
      yield* settingsFilesByPrecedence(cwd),
      (filePath) => readCachedSettingsFile(filePath),
      { concurrency: "unbounded" },
    );
    const entries = cachedFiles.filter(
      (entry): entry is NonNullable<typeof entry> => entry !== undefined,
    );
    const contents = entries.map((entry) => entry.raw);
    const envSources = [
      launchArgSettings?.env,
      ...entries.map((entry) => entry.env),
      adapterOptions.environment,
    ];
    const readEnv = (name: string) => {
      for (const source of envSources) {
        const value = source?.[name];
        if (typeof value === "string") return value;
      }
      return undefined;
    };
    return { contents, readEnv };
  });
  const resolveToolSearchOverride = Effect.fn("ClaudeAdapter.resolveToolSearchOverride")(function* (
    cwd: string | null,
    launchArgSettings: ClaudeSdkSettings | undefined,
  ) {
    const launchValue = launchArgSettings?.env?.ENABLE_TOOL_SEARCH;
    if (typeof launchValue === "string") return claudeToolSearchOverride(launchValue);
    const { readEnv } = yield* readSettingsSnapshot(cwd, launchArgSettings);
    return claudeToolSearchOverride(readEnv("ENABLE_TOOL_SEARCH"));
  });
  // Claude Code connects Chrome in SDK sessions only when asked at startup. With browser access on
  // and no explicit choice, offer CLAUDE_CODE_ENABLE_CFC=1 as a process default when the machine
  // running Claude has the extension. User and managed settings env still win over it in Claude.
  const resolveClaudeInChrome = Effect.fn("ClaudeAdapter.resolveClaudeInChrome")(
    function* (browserToolsAvailable: boolean, cwd: string | null) {
      // Windows env names ignore case, so an existing Claude_Code_Enable_Cfc is still a choice.
      // Node's Windows spawn keeps the first case-insensitive match in sorted key order.
      const instanceEnv = (name: string) => {
        const environment = adapterOptions.environment;
        if (hostPlatform !== "win32") return environment[name];
        const key = Object.keys(environment)
          .sort()
          .find((key) => key.toUpperCase() === name);
        return key === undefined ? undefined : environment[key];
      };
      if (!browserToolsAvailable || instanceEnv("CLAUDE_CODE_ENABLE_CFC") !== undefined)
        return false;
      const launchArgs = parseCliArgs(
        adapterOptions.settings.launchArgs,
        claudeLaunchArgParseOptions,
      ).flags;
      if (launchArgs.chrome !== undefined || launchArgs["no-chrome"] !== undefined) return false;
      const host = { platform: hostPlatform, home: hostHome, environment: hostEnvironment };
      if (!(yield* hasClaudeInChromeExtension(host))) return false;
      // Claude resolves a relative CLAUDE_CONFIG_DIR against its own cwd, the server cwd when null.
      const configDir = instanceEnv("CLAUDE_CONFIG_DIR")?.trim();
      const accountConfigPath = configDir
        ? path.resolve(cwd ?? ".", configDir, ".claude.json")
        : path.join(hostHome, ".claude.json");
      return (yield* readClaudeInChromeDefaultEnabled(accountConfigPath)) !== false;
    },
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
  );

  const resolveAutoCompactWindow = Effect.fn("ClaudeAdapter.resolveAutoCompactWindow")(function* (
    cwd: string | null,
    modelSelection: ModelSelection,
    launchArgSettings: ClaudeSdkSettings | undefined,
  ) {
    const launchEnvString = (name: string) => {
      const value = launchArgSettings?.env?.[name];
      return typeof value === "string" ? value : undefined;
    };
    // Launch flags have highest precedence; return early without touching disk when compaction is off.
    if (
      isClaudeEnvTruthy(launchEnvString("DISABLE_COMPACT")) ||
      isClaudeEnvTruthy(launchEnvString("DISABLE_AUTO_COMPACT")) ||
      launchArgSettings?.autoCompactEnabled === false
    ) {
      return "";
    }
    const { contents, readEnv } = yield* readSettingsSnapshot(cwd, launchArgSettings);
    // With auto-compaction off Claude never compacts, so there is no threshold to report.
    if (
      isClaudeEnvTruthy(readEnv("DISABLE_COMPACT")) ||
      isClaudeEnvTruthy(readEnv("DISABLE_AUTO_COMPACT"))
    ) {
      return "";
    }
    const compactSources = [
      launchArgSettings,
      ...contents.map((raw) => Option.getOrUndefined(decodeClaudeCompactSettings(raw))),
    ];
    const explicitEnabled = compactSources.find(
      (entry) => typeof entry?.autoCompactEnabled === "boolean",
    );
    if (explicitEnabled?.autoCompactEnabled === false) return "";
    if (adapterOptions.settings.autoCompactWindow !== "")
      return adapterOptions.settings.autoCompactWindow;
    const validWindow = (value: unknown) => {
      const selected = Option.getOrUndefined(decodeClaudeCompactWindow(value));
      return typeof selected === "number" && selected >= 100_000 ? String(selected) : undefined;
    };
    // Claude gives CLAUDE_CODE_AUTO_COMPACT_WINDOW precedence over the autoCompactWindow keys.
    const envValue = readEnv("CLAUDE_CODE_AUTO_COMPACT_WINDOW");
    const envWindow =
      envValue === undefined ? undefined : validWindow(parseClaudeEnvTokenCount(envValue));
    if (envWindow !== undefined) return envWindow;
    const model = compileClaudeModelSelection(modelSelection).apiModelId.replace(/\[1m\]$/i, "");
    const windowFrom = (settings: unknown) => {
      if (typeof settings !== "object" || settings === null) return undefined;
      const models = Reflect.get(settings, "modelSettings");
      const modelSetting =
        typeof models === "object" && models !== null ? Reflect.get(models, model) : undefined;
      const modelWindow =
        typeof modelSetting === "object" && modelSetting !== null
          ? Reflect.get(modelSetting, "autoCompactWindow")
          : undefined;
      return modelWindow === "auto"
        ? ""
        : (validWindow(modelWindow) ?? validWindow(Reflect.get(settings, "autoCompactWindow")));
    };
    for (const entry of compactSources) {
      const value = windowFrom(entry);
      if (value !== undefined) return value;
    }
    return "";
  });

  // The Onicode skill view each thread's process got, which Claude lists as its own.
  const deliveredSkillDirs = new Map<ThreadId, string>();
  const nativeSkillScans = new Map<
    string,
    {
      readonly at: number;
      readonly skills: Effect.Success<ReturnType<typeof discoverClaudeSkillTargets>>;
    }
  >();
  const listingFractionReads = new Map<
    string,
    { readonly at: number; readonly fraction: number | undefined }
  >();
  /** The skill listing budget the user's Claude settings set for a folder, read again each minute. */
  const configuredListingFraction = Effect.fnUntraced(function* (cwd: string | null) {
    const now = yield* Clock.currentTimeMillis;
    const cached = listingFractionReads.get(cwd ?? "");
    if (cached !== undefined && now - cached.at < CLAUDE_NATIVE_SKILL_SCAN_TTL_MS) {
      return cached.fraction;
    }
    const fraction = yield* claudeConfiguredListingFraction(
      yield* settingsFilesByPrecedence(cwd),
    ).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem));
    listingFractionReads.set(cwd ?? "", { at: now, fraction });
    return fraction;
  });
  /** The skills a `$name` may dispatch, plugin copies included; switched-off ones never. */
  const userInvocableSkills = Effect.fn("ClaudeAdapter.userInvocableSkills")(
    function* (cwd: string | null, threadId?: ThreadId) {
      const tools = threadId === undefined ? undefined : (yield* mcpSessions.read(threadId))?.tools;
      const pluginViews = (yield* sessionPluginViews(tools, "claude")).map((view) => view.dir);
      const skills = yield* discoverClaudeSkillTargets(
        adapterOptions.settings,
        cwd ?? undefined,
        adapterOptions.environment,
        deliveredSkillRoots(threadId === undefined ? undefined : deliveredSkillDirs.get(threadId)),
        pluginViews,
      );
      const disabled = tools?.disabledSkills ?? [];
      return new Map(
        skills
          .filter(
            (skill) =>
              skill.enabled &&
              skill.userInvocable !== false &&
              !isSkillDisabled(disabled, skill.name),
          )
          .map((skill) => [skill.name, skill]),
      );
    },
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
  );
  // The skills each running turn loaded at its start, so promotion can check a message without disk I/O.
  const runningTurnSkills = new Map<
    string,
    { readonly providerTurnId: string; readonly skills: ReadonlyMap<string, ClaudeSkillTarget> }
  >();

  return ProviderAdapter.ProviderAdapter.of({
    instanceId: adapterOptions.instanceId,
    driver: CLAUDE_PROVIDER,
    viewedIdlePolicy: adapterOptions.viewedIdlePolicy ?? claudeViewedIdlePolicy,
    getCapabilities: Effect.fn("ClaudeAdapter.getCapabilities")(function () {
      return Effect.succeed(ClaudeProviderCapabilities);
    }),
    planSelectionTransition: Effect.fn("ClaudeAdapter.planSelectionTransition")(function () {
      return Effect.succeed(turnScopedSelectionTransition());
    }),
    // A skill expands only from a `/name` block, which Claude Code holds for a turn of its own,
    // so a steer naming one would sit unread until the running turn ends.
    needsOwnTurn: Effect.fn("ClaudeAdapter.needsOwnTurn")(function ({
      text,
      providerThreadId,
    }: {
      readonly text: string;
      readonly providerThreadId: string;
    }) {
      const skills = runningTurnSkills.get(providerThreadId)?.skills;
      return Effect.succeed(
        skills !== undefined && planClaudeSkillDispatch(text, skills) !== undefined,
      );
    }),
    openSession: Effect.fn("ClaudeAdapter.openSession")(
      function* (input: ProviderAdapter.ProviderAdapterOpenSessionInput) {
        const promptSuggestionsEnabled = input.promptSuggestions ?? Effect.succeed(false);
        const backgroundCompactionEnabled = input.backgroundCompaction ?? Effect.succeed(false);
        const sessionScope = yield* Effect.scope;
        const now = yield* DateTime.now;
        const session = providerSession({
          providerSessionId: input.providerSessionId,
          providerInstanceId: adapterOptions.instanceId,
          cwd: input.runtimePolicy.cwd,
          model: input.modelSelection.model,
          now,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        const activeTurn = yield* Ref.make<ActiveClaudeTurnContext | null>(null);
        const taskOutputTails = new Map<
          string,
          { readonly fiber: Fiber.Fiber<void>; readonly stop: Deferred.Deferred<void> }
        >();
        // Waits for the tail's last read so its output lands before the call settles.
        const stopTaskOutputTail = (toolUseId: string) =>
          Effect.suspend(() => {
            const tail = taskOutputTails.get(toolUseId);
            if (tail === undefined) return Effect.void;
            taskOutputTails.delete(toolUseId);
            return Deferred.succeed(tail.stop, undefined).pipe(
              Effect.andThen(Fiber.await(tail.fiber)),
              Effect.asVoid,
            );
          });
        const sdkMessageLock = yield* Semaphore.make(1);
        // A settled turn's model change applies in the background; a reader of the live selection
        // waits for it, since `setModel` lands before the selection records it.
        const selectionApplyLock = yield* Semaphore.make(1);
        const awaitSelectionApply = selectionApplyLock.withPermits(1)(Effect.void);
        // Members can finish after the launching turn; retain state to emit each transition once.
        const workflowMemberStates = yield* Ref.make(
          new Map<
            string,
            {
              readonly status: OrchestrationV2Subagent["status"];
              readonly attempt: number;
              readonly transcriptReadAttempts: number;
              readonly finalTranscriptRead: boolean;
              readonly agentId: string | undefined;
              readonly transcriptCursor: WorkflowAgentTranscriptCursor;
              readonly transcriptMetadata: WorkflowAgentMetadata;
              // Kept only while more of the transcript can still be read.
              readonly reusedReply: ReturnType<typeof claudeTranscriptReply>;
              readonly nextItemOrdinal: number;
              readonly toolCalls: Map<string, ActiveClaudeToolCall>;
              readonly textShown: boolean;
              readonly turnEnded: boolean;
              readonly resultShown: boolean;
              readonly result: string | undefined;
              readonly label: string;
              readonly prompt: string;
              readonly model: string;
              readonly createdAt: DateTime.Utc;
              readonly startedAt: DateTime.Utc | null;
              readonly completedAt: DateTime.Utc | null;
            }
          >(),
        );
        const interruptedTurns = yield* Ref.make(new Set<OrchestrationV2ProviderTurn["id"]>());
        const steeredTurns = yield* Ref.make(new Set<OrchestrationV2ProviderTurn["id"]>());
        const queryContext = yield* Ref.make<ClaudeLiveQueryContext | null>(null);
        // Wake buffers replay result frames, so ledger growth is measured once on arrival.
        const resultLedgerUsage = new WeakMap<SDKMessage, ClaudeLedgerUsage>();
        const resultsReportingNewContextWindow = new WeakSet<SDKMessage>();
        // A worktree handoff changes the project settings even within one session.
        let bypassCache: { cwd: string | null; availability: ClaudeBypassAvailability } | null =
          null;
        const queryPolicyForTurn = Effect.fnUntraced(function* (
          turnInput: Pick<ProviderAdapter.ProviderAdapterTurnInput, "runtimePolicy">,
        ) {
          if (
            permissionModeForClaudeRuntimePolicy(turnInput.runtimePolicy) !== "bypassPermissions"
          ) {
            return claudeRuntimeQueryPolicyForRuntimePolicy(turnInput.runtimePolicy);
          }
          const cwd = turnInput.runtimePolicy.cwd;
          if (bypassCache === null || bypassCache.cwd !== cwd) {
            const resolved = yield* resolveBypassAvailability(cwd).pipe(Effect.option);
            if (Option.isNone(resolved)) {
              return claudeRuntimeQueryPolicyForRuntimePolicy(turnInput.runtimePolicy, {
                bypassDisabled: true,
                autoDisabled: false,
              });
            }
            bypassCache = { cwd, availability: resolved.value };
          }
          return claudeRuntimeQueryPolicyForRuntimePolicy(
            turnInput.runtimePolicy,
            bypassCache.availability,
          );
        });
        // Claude says at init whether it runs in auto mode; settings are only one of its reasons.
        const announceAutoFallback = Effect.fnUntraced(function* (
          turn: ActiveClaudeTurnContext,
          live: ClaudeLiveQueryContext,
        ) {
          const nativeSessionId = live.nativeThreadId;
          if (
            !live.receivedInit ||
            live.requestedPermissionMode !== "auto" ||
            live.openedPermissionMode === "auto" ||
            turn.nativeThreadId !== live.nativeThreadId ||
            isClaudeProviderContinuationTurn(turn.input) ||
            permissionModeForClaudeRuntimePolicy(turn.input.runtimePolicy) !== "auto" ||
            announcedAutoFallbacks.has(nativeSessionId)
          ) {
            return;
          }
          announcedAutoFallbacks.add(nativeSessionId);
          if (announcedAutoFallbacks.size > 1000) {
            const oldest = announcedAutoFallbacks.values().next().value;
            if (oldest !== undefined) announcedAutoFallbacks.delete(oldest);
          }
          const availability = yield* resolveBypassAvailability(turn.input.runtimePolicy.cwd).pipe(
            Effect.option,
          );
          const notice = claudeAutoModeUnavailableNotice(
            Option.getOrUndefined(availability)?.autoDisabledBy,
          );
          const nativeItemId = `auto-mode-unavailable:${turn.providerTurnId}`;
          const now = yield* DateTime.now;
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CLAUDE_PROVIDER,
            turnItem: {
              id: idAllocator.derive.turnItemFromProviderItem({
                driver: CLAUDE_PROVIDER,
                nativeItemId,
              }),
              threadId: turn.input.threadId,
              runId: turn.input.runId,
              nodeId: turn.input.rootNodeId,
              providerThreadId: turn.input.providerThread.id,
              providerTurnId: turn.providerTurnId,
              nativeItemRef: {
                driver: CLAUDE_PROVIDER,
                nativeId: nativeItemId,
                strength: "weak",
              },
              parentItemId: null,
              ordinal: yield* resolveItemOrdinal(turn, nativeItemId),
              type: "system_notice",
              status: "completed",
              title: notice,
              message: notice,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          });
        });
        const openedNativeThreads = yield* Ref.make(new Set<string>());
        const markOpenedNativeThread = (nativeThreadId: string) =>
          Ref.update(openedNativeThreads, (current) =>
            current.has(nativeThreadId) ? current : new Set(current).add(nativeThreadId),
          );
        const pdfBudgets = new Map<string, ReturnType<typeof makeClaudeAttachmentBudget>>();
        // Digests of MCP app notes already in each native session's history, by key. Cleared when it
        // compacts; persisted in native metadata so a restarted server does not resend them.
        const deliveredAppContext = new Map<string, ReadonlyMap<string, string>>();
        // Texts of line-delta notes by digest, so a change goes as the lines that differ from the
        // copy the session holds; a digest with no text here (after a restart) sends it whole.
        const appContextTexts = new Map<string, string>();
        const remember = (digest: string, text: string) => {
          appContextTexts.delete(digest);
          appContextTexts.set(digest, text);
          if (appContextTexts.size > CLAUDE_APP_CONTEXT_TEXTS_MAX) {
            const oldest = appContextTexts.keys().next().value;
            if (oldest !== undefined) appContextTexts.delete(oldest);
          }
        };
        // What the prompt carries for `unseenClaudeAppContext`'s notes; the ledger records them whole.
        // A delta goes only against the delivered copy: an offer still in flight may be dropped.
        const appContextToOffer = (
          unsent: ClaudeAppContext,
          seen: ReadonlyMap<string, string> | undefined,
          delivered: ReadonlyMap<string, string> | undefined,
        ): ClaudeAppContext => {
          const digests = claudeAppContextDigests(unsent);
          return unsent.flatMap((entry) => {
            const digest = digests.get(entry.key);
            if (entry.lineDelta !== true || digest === undefined) return [entry];
            remember(digest, entry.text);
            const deliveredDigest = delivered?.get(entry.key);
            if (seen?.get(entry.key) !== deliveredDigest || deliveredDigest === undefined) {
              return [entry];
            }
            const lastSent = appContextTexts.get(deliveredDigest);
            if (lastSent !== undefined) remember(deliveredDigest, lastSent);
            const send = appContextToSend(entry, lastSent);
            return send === undefined ? [] : [send];
          });
        };
        // The latest turn's instructions block; a native subagent or a compaction later reads it.
        let standingUserInstructions: string | undefined;
        // A `/compact` turn's own compaction gets no block: no work follows it in that turn, and the
        // next turn's prompt carries the current block, not this possibly stale copy.
        let compactingByCommand = false;
        const restatedInstructions = () =>
          compactingByCommand ? undefined : standingUserInstructions;
        // The latest turn's or steer's notes, whole; the compaction hook gives them back like the block.
        let standingBaseAppContext: ClaudeAppContext | undefined;
        let standingAppContext: ClaudeAppContext | undefined;
        const restatedAppContext = () => (compactingByCommand ? undefined : standingAppContext);
        // The history lost the notes pending steers sent, so a drop has none to take back.
        const forgetSteerNotes = (context: ActiveClaudeTurnContext) => {
          context.appContextWriters = undefined;
          context.appContextAcks = undefined;
          for (const steer of context.pendingSteers.values()) {
            steer.appContextSent = undefined;
            steer.appContextBefore = undefined;
            steer.appContextFrom = undefined;
          }
        };
        // Records an offer's notes on top of the history as it stands when Claude takes the offer.
        const recordAppContextOffer = (
          context: ActiveClaudeTurnContext,
          sent: ClaudeAppContext,
        ) => {
          context.appContextOffered = new Map([
            ...(context.appContextOffered ?? deliveredAppContext.get(context.nativeThreadId) ?? []),
            ...claudeAppContextDigests(sent),
          ]);
          context.appContextSentKeys = new Set([
            ...(context.appContextSentKeys ?? []),
            ...sent.map((entry) => entry.key),
          ]);
        };
        const latestPlanByKind = yield* Ref.make(new Map<string, OrchestrationV2PlanArtifact>());
        // Claude 5 task tools edit one list per native session, across turns.
        const taskListsByNativeThread = yield* Ref.make(
          new Map<string, ClaudeTaskList | undefined>(),
        );
        const providerRetries = yield* Ref.make(
          new Map<OrchestrationV2ProviderTurn["id"], ActiveClaudeProviderRetry>(),
        );
        const pendingRuntimeRequests = yield* Ref.make(
          new Map<string, PendingClaudeRuntimeRequest>(),
        );
        const mcpElicitationSessionGrants = yield* Ref.make(new Set<string>());
        // Background local_bash tasks can trigger wake turns on the query stream with no active provider turn.
        const lastTurnRouteByNativeThread = yield* Ref.make(
          new Map<
            string,
            { readonly threadId: ThreadId; readonly providerThreadId: ProviderThreadId }
          >(),
        );
        const pendingBackgroundTasksByNativeThread = yield* Ref.make(
          new Map<string, Map<string, OrchestrationV2PendingBackgroundTask>>(),
        );
        // Survives roster REPLACE levels, which rebuild every entry without the agent's mark.
        const awaitedBackgroundTasksByNativeThread = yield* Ref.make(
          new Map<string, Set<string>>(),
        );
        // Awaited tasks only a person can finish; a subset of the awaited set, cleared with it.
        const userActionBackgroundTasksByNativeThread = yield* Ref.make(
          new Map<string, Set<string>>(),
        );
        // Wake eligibility is separate from the Waiting roster. It survives empty
        // background_tasks_changed levels (SDK: empty level can precede task_notification) and
        // is consumed when the first idle notification is buffered/offered so duplicates cannot
        // re-buffer.
        const wakeEligibleBackgroundTasksByNativeThread = yield* Ref.make(
          new Map<string, Set<string>>(),
        );
        // Claude folds a notice into the running turn only between tool rounds; one that arrives
        // after the last round reaches the model in a wake turn Claude starts after `result`.
        // When that turn ends its tasks become wake-eligible again until a later turn carries them.
        const heldTurnNotificationsByNativeThread = new Map<
          string,
          {
            readonly turn: ActiveClaudeTurnContext;
            readonly tasks: Map<string, OrchestrationV2PendingBackgroundTask>;
          }
        >();
        const opaqueBackgroundTaskReplayTombstonesByNativeThread = yield* Ref.make(
          new Map<string, Set<string>>(),
        );
        const lastProviderThreadByNativeThread = yield* Ref.make(
          new Map<string, OrchestrationV2ProviderThread>(),
        );
        const goalsByNativeThread = new Map<string, OrchestrationV2ProviderGoal | null>();
        // The title Onicode last applied to each native session, so a turn renames it only when the
        // thread title changed. A native `/rename` Onicode never applied survives later turns.
        const appliedSessionTitles = new Map<string, string>();
        // Claude's compaction point for sessions with no window configured, read from the live
        // session once per turn. Only background compaction uses it: token usage leaves it out.
        const autoCompactThresholds = new Map<string, number>();
        const autoCompactThresholdReads = new WeakSet<ActiveClaudeTurnContext>();
        const goalCheckedTurns = new Set<string>();
        // Background subagents can finish after root settlement; retain their registry for wake evidence and hydration.
        const sessionSubagentsByTaskId = yield* Ref.make(new Map<string, ActiveClaudeSubagent>());
        const sessionSubagentTaskIdsByToolUseId = yield* Ref.make(new Map<string, string>());
        const subagentToolCalls = new Map<string, ActiveClaudeToolCall>();
        const pendingSubagentLaunchesByToolUseId = new Map<string, PendingClaudeSubagentLaunch>();
        const settledTurnByNativeThread = new Map<string, ActiveClaudeTurnContext>();
        const subagentStopOutcomes = new Map<
          string,
          Deferred.Deferred<ProviderAdapter.ProviderAdapterSubagentOutcome>
        >();
        // Older Claude versions report a stopped workflow's members as plain failures; a local Stop is then the only evidence.
        const workflowStops = new Map<
          string,
          {
            readonly requestedAt: number;
            readonly failedBefore: ReadonlySet<string>;
            accepted: boolean;
          }
        >();
        // A rejected Stop ends nothing, so it counts only once Claude took it or the run ended stopped.
        const failedBeforeWorkflowStop = (taskId: string, endedStopped = false) => {
          const stop = workflowStops.get(taskId);
          return stop !== undefined && (stop.accepted || endedStopped)
            ? stop.failedBefore
            : undefined;
        };
        // Buffered idle outcomes must not settle a resumed child again.
        const appliedSubagentOutcomes = new WeakSet<SDKMessage>();
        // A forked skill's frames arrive only after its task_notification; hold that until they are in.
        const forkedSkillToolUseIdsByTaskId = new Map<string, string>();
        const heldForkedSkillNotifications = new Map<string, SDKMessage>();
        // The stream withholds a fork's frames until it ends, so its transcript is shown while it runs.
        // Frames whose uuid the transcript already showed are skipped when they arrive.
        const forkedSkillTranscripts = new Map<
          string,
          {
            readonly fiber: Fiber.Fiber<void>;
            readonly shownUuids: Set<string>;
            readonly finish: Deferred.Deferred<void>;
          }
        >();
        // Subagent frames can precede the task_started that registers their owner.
        const pendingSubagentFramesByToolUseId = yield* Ref.make(
          new Map<string, ReadonlyArray<SDKMessage>>(),
        );
        // A gateway's relative reset counts from the result's arrival, not its replay.
        const bufferedResultArrivals = new WeakMap<SDKMessage, DateTime.Utc>();
        // A continuation can replay a wake on a later query; only the query that wrote it can finish it.
        const bufferedWakeSources = new WeakMap<SDKMessage, ClaudeAgentSdkQuerySession>();
        const wakeBuffers = yield* Ref.make(
          new Map<
            string,
            { readonly messages: ReadonlyArray<SDKMessage>; readonly detail: string | null }
          >(),
        );
        // Wake results lack task ids and can follow queued prompts; retain reports for one user turn.
        // Keep report stamps atomic with turn changes.
        const wakeReportsByNativeThread = yield* Ref.make<{
          readonly userTurns: ReadonlyMap<string, number>;
          readonly reports: ReadonlyMap<
            string,
            ReadonlyMap<string, { readonly report: BackgroundWorkReport; readonly turn: number }>
          >;
        }>({ userTurns: new Map(), reports: new Map() });
        const backgroundedSubagentTaskIds = yield* Ref.make<ReadonlySet<string>>(new Set());
        // Nested subagent completions notify their owner and never wake the root.
        const nestedSubagentTaskIds = yield* Ref.make<ReadonlySet<string>>(new Set());
        const isNestedSubagentTask = (taskId: string) =>
          Ref.get(nestedSubagentTaskIds).pipe(Effect.map((ids) => ids.has(taskId)));
        const recordWakeReport = (
          nativeThreadId: string,
          taskId: string,
          report: BackgroundWorkReport,
        ) =>
          Ref.update(wakeReportsByNativeThread, ({ userTurns, reports }) => ({
            userTurns,
            reports: new Map(reports).set(
              nativeThreadId,
              new Map(reports.get(nativeThreadId)).set(taskId, {
                report,
                turn: userTurns.get(nativeThreadId) ?? 0,
              }),
            ),
          }));
        const startUserTurnForWakeReports = (nativeThreadId: string) =>
          Ref.update(wakeReportsByNativeThread, ({ userTurns, reports }) => {
            const turn = (userTurns.get(nativeThreadId) ?? 0) + 1;
            const updatedTurns = new Map(userTurns).set(nativeThreadId, turn);
            const threadReports = reports.get(nativeThreadId);
            if (threadReports === undefined) return { userTurns: updatedTurns, reports };
            const kept = new Map([...threadReports].filter(([, entry]) => entry.turn >= turn - 1));
            const updatedReports = new Map(reports);
            if (kept.size === 0) updatedReports.delete(nativeThreadId);
            else updatedReports.set(nativeThreadId, kept);
            return { userTurns: updatedTurns, reports: updatedReports };
          });
        const takeWakeReports = (nativeThreadId: string) =>
          Ref.modify(wakeReportsByNativeThread, (current) => {
            const taken = current.reports.get(nativeThreadId);
            if (taken === undefined) return [taken, current] as const;
            const reports = new Map(current.reports);
            reports.delete(nativeThreadId);
            return [taken, { userTurns: current.userTurns, reports }] as const;
          });
        const clearWakeReports = (nativeThreadId: string) =>
          takeWakeReports(nativeThreadId).pipe(Effect.asVoid);
        // Empty roster levels can precede notifications; retain tasks for wake attribution.
        const lastKnownOpaqueTasks = yield* Ref.make(
          new Map<string, OrchestrationV2PendingBackgroundTask>(),
        );
        // Roster entries carry only Claude's task id; the timeline item is keyed by the tool call.
        const toolUseIdsByTaskId = yield* Ref.make(new Map<string, string>());
        const claudeMonitors = yield* Ref.make<{
          readonly calls: ReadonlySet<string>;
          readonly tasks: ReadonlyMap<
            string,
            { readonly toolUseId: string; readonly nativeThreadId: string }
          >;
        }>({ calls: new Set(), tasks: new Map() });
        const trackClaudeMonitorCalls = (message: SDKMessage) => {
          const started = claudeToolUseBlocksFromAssistantMessage(message).flatMap((toolUse) =>
            toolUse.name === "Monitor" ? [toolUse.id] : [],
          );
          const returned = [
            ...claudeToolResultBlocksFromAssistantMessage(message),
            ...claudeToolResultBlocksFromUserMessage(message),
          ].map((toolResult) => toolResult.tool_use_id);
          if (started.length === 0 && returned.length === 0) return Effect.void;
          return Ref.update(claudeMonitors, (current) => {
            const linked = new Set([...current.tasks.values()].map((task) => task.toolUseId));
            const opened = started.filter((id) => !linked.has(id) && !current.calls.has(id));
            const closed = returned.filter((id) => current.calls.has(id));
            if (opened.length === 0 && closed.length === 0) return current;
            const calls = new Set([...current.calls, ...opened]);
            for (const id of closed) calls.delete(id);
            return { ...current, calls };
          });
        };
        // ScheduleWakeup reports no background task: its tool result is the only sign that Claude
        // will start a turn by itself, and Claude keeps one pending wakeup per session. It stays
        // out of pendingBackgroundTasksByNativeThread because a wakeup must not refuse a model or
        // mode change; replacing the process cancels it, and that clears this record too.
        const scheduleWakeupCalls = new Set<string>();
        const scheduledWakeupsByNativeThread = new Map<string, number>();
        // When each conversation's prompt cache lapses, per model, since each model caches apart.
        const promptCacheByNativeThread = new Map<string, Map<string, ClaudePromptCache>>();
        const promptCacheModel = (modelSelection: ModelSelection) =>
          compileClaudeModelSelection(modelSelection, modelCatalog).apiModelId;
        // CronCreate and /loop jobs live only in the Claude process; each turn's Stop hook reports
        // the full list, so the latest one replaces this record.
        const sessionCronNativeThreads = new Set<string>();
        // Native threads whose current turn Claude started by itself inside the early-fire margin.
        const possibleEarlyWakeNativeThreads = new Set<string>();
        // Turn starts a due or nearly due ScheduleWakeup may have caused.
        const possibleScheduledWakeStarts = new WeakSet<SDKMessage>();
        // A Monitor event wakes Claude with a bare turn and no task_notification frame, so the
        // only evidence is a turn start while a Monitor runs that no ScheduleWakeup explains.
        const monitorEventWakeStarts = new WeakSet<SDKMessage>();
        const trackClaudeScheduledWakeup = Effect.fnUntraced(function* (
          nativeThreadId: string,
          message: SDKMessage,
        ) {
          if (isClaudeTurnStartMessage(message)) {
            const scheduledFor = scheduledWakeupsByNativeThread.get(nativeThreadId);
            if (scheduledFor === undefined) return;
            const now = DateTime.toEpochMillis(yield* DateTime.now);
            if (now >= scheduledFor - CLAUDE_SCHEDULED_WAKEUP_EARLY_FIRE_MARGIN_MS) {
              possibleScheduledWakeStarts.add(message);
            }
            if (now >= scheduledFor) {
              scheduledWakeupsByNativeThread.delete(nativeThreadId);
            } else if (
              (yield* Ref.get(activeTurn)) === null &&
              now >= scheduledFor - CLAUDE_SCHEDULED_WAKEUP_EARLY_FIRE_MARGIN_MS
            ) {
              possibleEarlyWakeNativeThreads.add(nativeThreadId);
            }
            return;
          }
          // A task notification also starts a turn by itself, so an early turn is the wake only
          // when its result is not a task notification's.
          if (message.type === "result") {
            if (
              possibleEarlyWakeNativeThreads.delete(nativeThreadId) &&
              !isClaudeTaskNotificationOriginResult(message)
            ) {
              scheduledWakeupsByNativeThread.delete(nativeThreadId);
            }
            return;
          }
          for (const toolUse of claudeToolUseBlocksFromAssistantMessage(message)) {
            if (toolUse.name === "ScheduleWakeup") scheduleWakeupCalls.add(toolUse.id);
          }
          if (message.type !== "user") return;
          const returned = claudeToolResultBlocksFromUserMessage(message).filter((toolResult) =>
            scheduleWakeupCalls.delete(toolResult.tool_use_id),
          );
          if (returned.length === 0) return;
          const result = message.tool_use_result;
          const scheduledFor =
            returned.length === 1 && typeof result === "object" && result !== null
              ? Reflect.get(result, "scheduledFor")
              : undefined;
          // stop:true reports scheduledFor 0. A failed call also clears: losing the hold early
          // is recoverable, a hold that outlives its wakeup is not.
          possibleEarlyWakeNativeThreads.delete(nativeThreadId);
          if (typeof scheduledFor === "number" && scheduledFor > 0) {
            scheduledWakeupsByNativeThread.set(nativeThreadId, scheduledFor);
          } else {
            scheduledWakeupsByNativeThread.delete(nativeThreadId);
          }
        });
        const publishedPendingBackgroundTasks = (
          nativeThreadId: string | null,
          roster: ReadonlyMap<string, OrchestrationV2PendingBackgroundTask>,
          awaitedTaskIds: ReadonlySet<string>,
          userActionTaskIds: ReadonlySet<string>,
        ): ReadonlyArray<OrchestrationV2PendingBackgroundTask> => {
          const tasks = claudePendingBackgroundTasksFromRoster(
            roster,
            awaitedTaskIds,
            userActionTaskIds,
          );
          return nativeThreadId !== null && scheduledWakeupsByNativeThread.has(nativeThreadId)
            ? [...tasks, CLAUDE_SCHEDULED_WAKEUP_TASK]
            : tasks;
        };
        const isClaudeMonitorTask = (input: {
          readonly nativeThreadId: string;
          readonly taskId: string;
          readonly toolUseId: string | undefined;
        }) =>
          Ref.modify(claudeMonitors, (current) => {
            if (current.tasks.has(input.taskId)) return [true, current] as const;
            if (input.toolUseId === undefined || !current.calls.has(input.toolUseId)) {
              return [false, current] as const;
            }
            const calls = new Set(current.calls);
            calls.delete(input.toolUseId);
            const tasks = new Map(current.tasks).set(input.taskId, {
              toolUseId: input.toolUseId,
              nativeThreadId: input.nativeThreadId,
            });
            return [true, { calls, tasks }] as const;
          });
        const endClaudeMonitorTasks = (
          ended: (taskId: string, task: { readonly nativeThreadId: string }) => boolean,
        ) =>
          Ref.modify(claudeMonitors, (current) => {
            const endedIds = [...current.tasks].filter(([taskId, task]) => ended(taskId, task));
            if (endedIds.length === 0) return [current.tasks, current] as const;
            const tasks = new Map(current.tasks);
            for (const [taskId] of endedIds) tasks.delete(taskId);
            return [tasks, { ...current, tasks }] as const;
          });
        const hasRunningClaudeMonitor = (nativeThreadId: string) =>
          Ref.get(claudeMonitors).pipe(
            Effect.map((current) =>
              [...current.tasks.values()].some((task) => task.nativeThreadId === nativeThreadId),
            ),
          );
        // The buffer's first wake is a Monitor event: its result, once known, is a task notification's.
        const isClaudeMonitorEventWake = (messages: ReadonlyArray<SDKMessage>) => {
          const startIndex = messages.findIndex(isClaudeTurnStartMessage);
          const start = messages[startIndex];
          if (start === undefined || !monitorEventWakeStarts.has(start)) return false;
          const result = messages
            .slice(startIndex + 1)
            .find(
              (entry) => entry.type === "result" && !isClaudeEmptyTaskNotificationSuccess(entry),
            );
          return result === undefined || isClaudeTaskNotificationOriginResult(result);
        };
        const claudeTaskOutcome = (status: "completed" | "failed" | "stopped") =>
          status === "completed" ? "completed" : status === "stopped" ? "cancelled" : "failed";
        // Reads the roster, so call it before the notification clears the task from it.
        const opaqueTaskWakeReport = Effect.fnUntraced(function* (
          nativeThreadId: string,
          message: Extract<SDKMessage, { readonly subtype: "task_notification" }>,
        ): Effect.fn.Return<BackgroundWorkReport> {
          const task =
            rosterForNativeThread(
              yield* Ref.get(pendingBackgroundTasksByNativeThread),
              nativeThreadId,
            ).get(message.task_id) ?? (yield* Ref.get(lastKnownOpaqueTasks)).get(message.task_id);
          yield* Ref.update(lastKnownOpaqueTasks, (current) => {
            if (!current.has(message.task_id)) return current;
            const updated = new Map(current);
            updated.delete(message.task_id);
            return updated;
          });
          const outcome = claudeTaskOutcome(message.status);
          const label = task?.description;
          switch (task?.kind) {
            case "subagent":
              return { kind: "subagent", label, outcome, childThreadId: task.childThreadId };
            case "monitor":
            case "background_task":
              return { kind: task.kind, label, outcome };
            case "command":
            case undefined:
              return { kind: "command", label, outcome };
          }
        });
        // `end` is the offered wake's last frame once known: its result, or the last frame a user turn absorbed.
        // A retired latch belongs to a cancelled wake that has not ended; its root frames are dropped until it does.
        // Claude may never open an "unopened" one, so a later task's notification releases it instead.
        const requestedContinuations = yield* Ref.make(
          new Map<
            string,
            {
              readonly token: symbol;
              readonly end: SDKMessage | undefined;
              readonly retired: "unopened" | "opened" | null;
              // Offered as Monitor progress, which starts no delegated follow-up.
              readonly monitorEvent: boolean;
            }
          >(),
        );
        const absorbedWakes = yield* Ref.make(new Set<string>());
        const heldProposedPlansByToolUseId = new Map<string, string>();
        // /clear or a start-up retry moves a live process to a new native session id; keep the
        // old -> current mapping so stale snapshots and racing calls still resolve to it.
        const clearedNativeSessions = new Map<string, string>();
        const resolveAdoptedNativeThreadId = (nativeThreadId: string): string =>
          clearedNativeSessions.get(nativeThreadId) ?? nativeThreadId;
        const adoptProviderThread = (
          providerThread: OrchestrationV2ProviderThread,
          nativeId: string,
        ): OrchestrationV2ProviderThread => ({
          ...providerThread,
          nativeThreadRef: { driver: CLAUDE_PROVIDER, nativeId, strength: "strong" },
          nativeConversationHeadRef: null,
        });
        const moveMapKey = <V>(map: Map<string, V>, fromId: string, toId: string) => {
          if (!map.has(fromId)) return;
          const value = map.get(fromId)!;
          map.delete(fromId);
          map.set(toId, value);
        };
        const moveRefMapKey = <V>(ref: Ref.Ref<Map<string, V>>, fromId: string, toId: string) =>
          Ref.update(ref, (current) => {
            if (!current.has(fromId)) return current;
            const updated = new Map(current);
            const value = updated.get(fromId)!;
            updated.delete(fromId);
            updated.set(toId, value);
            return updated;
          });
        // Re-keys live query and per-session state in place under sdkMessageLock when init adopts a new id.
        const adoptNativeSessionId = Effect.fnUntraced(function* (
          context: ClaudeLiveQueryContext,
          toId: string,
        ) {
          if ((yield* Ref.get(queryContext))?.query !== context.query) return;
          const fromId = context.nativeThreadId;
          context.nativeThreadId = toId;
          context.transcriptPath = undefined;
          const active = yield* Ref.get(activeTurn);
          if (active !== null && active.nativeThreadId === fromId) {
            active.nativeThreadId = toId;
            active.input = {
              ...active.input,
              providerThread: adoptProviderThread(active.input.providerThread, toId),
            };
          }
          const settled = settledTurnByNativeThread.get(fromId);
          if (settled !== undefined) {
            settled.nativeThreadId = toId;
            settled.input = {
              ...settled.input,
              providerThread: adoptProviderThread(settled.input.providerThread, toId),
            };
          }
          yield* markOpenedNativeThread(toId);
          for (const [originId, adoptedId] of clearedNativeSessions) {
            if (adoptedId === fromId) clearedNativeSessions.set(originId, toId);
          }
          clearedNativeSessions.set(fromId, toId);
          moveMapKey(pdfBudgets, fromId, toId);
          moveMapKey(deliveredAppContext, fromId, toId);
          moveMapKey(heldTurnNotificationsByNativeThread, fromId, toId);
          moveMapKey(goalsByNativeThread, fromId, toId);
          moveMapKey(appliedSessionTitles, fromId, toId);
          moveMapKey(settledTurnByNativeThread, fromId, toId);
          moveMapKey(scheduledWakeupsByNativeThread, fromId, toId);
          moveMapKey(promptCacheByNativeThread, fromId, toId);
          moveMapKey(modelLedgers, fromId, toId);
          if (announcedAutoFallbacks.delete(fromId)) {
            announcedAutoFallbacks.add(toId);
          }
          if (sessionCronNativeThreads.delete(fromId)) sessionCronNativeThreads.add(toId);
          if (possibleEarlyWakeNativeThreads.delete(fromId)) {
            possibleEarlyWakeNativeThreads.add(toId);
          }
          yield* moveRefMapKey(taskListsByNativeThread, fromId, toId);
          yield* moveRefMapKey(lastTurnRouteByNativeThread, fromId, toId);
          yield* moveRefMapKey(pendingBackgroundTasksByNativeThread, fromId, toId);
          yield* moveRefMapKey(awaitedBackgroundTasksByNativeThread, fromId, toId);
          yield* moveRefMapKey(userActionBackgroundTasksByNativeThread, fromId, toId);
          yield* moveRefMapKey(wakeEligibleBackgroundTasksByNativeThread, fromId, toId);
          yield* moveRefMapKey(opaqueBackgroundTaskReplayTombstonesByNativeThread, fromId, toId);
          yield* moveRefMapKey(wakeBuffers, fromId, toId);
          yield* moveRefMapKey(requestedContinuations, fromId, toId);
          yield* Ref.update(absorbedWakes, (current) => {
            if (!current.has(fromId)) return current;
            const updated = new Set(current);
            updated.delete(fromId);
            updated.add(toId);
            return updated;
          });
          const adoptedThread = yield* Ref.modify(lastProviderThreadByNativeThread, (current) => {
            const existing = current.get(fromId);
            if (existing === undefined) return [undefined, current] as const;
            const moved = adoptProviderThread(existing, toId);
            const updated = new Map(current);
            updated.delete(fromId);
            updated.set(toId, moved);
            return [moved, updated] as const;
          });
          yield* Ref.update(wakeReportsByNativeThread, ({ userTurns, reports }) => {
            const turn = userTurns.get(fromId);
            const threadReports = reports.get(fromId);
            if (turn === undefined && threadReports === undefined) return { userTurns, reports };
            const nextTurns = new Map(userTurns);
            if (turn !== undefined) {
              nextTurns.delete(fromId);
              nextTurns.set(toId, turn);
            }
            const nextReports = new Map(reports);
            if (threadReports !== undefined) {
              nextReports.delete(fromId);
              nextReports.set(toId, threadReports);
            }
            return { userTurns: nextTurns, reports: nextReports };
          });
          yield* Ref.update(claudeMonitors, (current) => {
            let changed = false;
            const tasks = new Map(current.tasks);
            for (const [taskId, task] of tasks) {
              if (task.nativeThreadId !== fromId) continue;
              tasks.set(taskId, { ...task, nativeThreadId: toId });
              changed = true;
            }
            return changed ? { ...current, tasks } : current;
          });
          if (adoptedThread !== undefined) {
            yield* emitProviderEvent({
              type: "provider_thread.updated",
              driver: CLAUDE_PROVIDER,
              providerThread: {
                ...adoptedThread,
                updatedAt: yield* DateTime.now,
              },
            });
          }
        });
        const runtimeContext = yield* Effect.context<never>();
        const runPromise = Effect.runPromiseWith(runtimeContext);

        // Overlays state the adapter owns per native session onto persisted provider metadata.
        const withAdapterNativeMetadata = (
          providerThread: OrchestrationV2ProviderThread,
          nativeThreadId: string,
        ): OrchestrationV2ProviderThread => {
          const budget = pdfBudgets.get(nativeThreadId);
          const hasAppliedTitle = appliedSessionTitles.has(nativeThreadId);
          const recordedTitle = providerThread.nativeMetadata?.title;
          const delivered = deliveredAppContext.get(nativeThreadId);
          if (
            budget === undefined &&
            !hasAppliedTitle &&
            recordedTitle === undefined &&
            delivered === undefined
          ) {
            return providerThread;
          }
          const { claudeDeliveredAppContext: _recorded, ...nativeMetadata } =
            providerThread.nativeMetadata ?? {};
          return {
            ...providerThread,
            nativeMetadata: {
              ...(delivered === undefined ? providerThread.nativeMetadata : nativeMetadata),
              ...(delivered === undefined || delivered.size === 0
                ? {}
                : { claudeDeliveredAppContext: Object.fromEntries(delivered) }),
              ...(budget === undefined
                ? {}
                : {
                    claudeAttachmentBudget: {
                      bytesUsed: budget.committed.bytes,
                      pagesUsed: budget.committed.pages,
                    },
                  }),
              // A cleared title makes the next turn after a restart retry a rename that failed.
              ...(hasAppliedTitle
                ? { title: normalizeClaudeSessionTitle(appliedSessionTitles.get(nativeThreadId)) }
                : recordedTitle === undefined
                  ? {}
                  : { title: null }),
            },
          };
        };

        const emitProviderEvent = (event: ProviderAdapter.ProviderAdapterEvent) => {
          if (event.type === "provider_thread.updated") {
            const nativeThreadId = event.providerThread.nativeThreadRef?.nativeId ?? "";
            const nativeSessionId = clearedNativeSessions.get(nativeThreadId);
            if (nativeSessionId !== undefined) {
              event = {
                ...event,
                providerThread: {
                  ...event.providerThread,
                  nativeThreadRef: {
                    driver: CLAUDE_PROVIDER,
                    nativeId: nativeSessionId,
                    strength: "strong",
                  },
                  nativeConversationHeadRef: null,
                },
              };
            }
            event = {
              ...event,
              providerThread: withAdapterNativeMetadata(
                event.providerThread,
                nativeSessionId ?? nativeThreadId,
              ),
            };
          }
          return Queue.offer(events, event).pipe(Effect.asVoid);
        };

        // `launch` describes the next turn, so an open turn (one being stopped too) never shows it.
        const nextTurnLaunches = () => {
          const live = Ref.getUnsafe(queryContext);
          return Ref.getUnsafe(activeTurn) === null && (live === null || live.stopping);
        };
        let reportedStartupPhase: string | undefined;
        const reportStartupPhase = Effect.fn("ClaudeAdapter.reportStartupPhase")(function* (
          requested: string | undefined,
        ) {
          const phase = requested ?? (nextTurnLaunches() ? "launch" : undefined);
          if (phase === reportedStartupPhase) return;
          reportedStartupPhase = phase;
          yield* emitProviderEvent({
            type: "provider_session.updated",
            driver: CLAUDE_PROVIDER,
            providerSession: {
              ...session,
              ...(phase === undefined ? {} : { startupPhase: phase }),
              updatedAt: yield* DateTime.now,
            },
          });
        });
        // Keeps a step a replacement CLI's open is reporting.
        const reportCliGone = Effect.suspend(() =>
          reportedStartupPhase === undefined ? reportStartupPhase(undefined) : Effect.void,
        );

        const persistAttachmentBudget = Effect.fnUntraced(function* (nativeThreadId: string) {
          const resolvedNativeThreadId = resolveAdoptedNativeThreadId(nativeThreadId);
          const providerThread = (yield* Ref.get(lastProviderThreadByNativeThread)).get(
            resolvedNativeThreadId,
          );
          if (providerThread === undefined) return;
          const active = yield* Ref.get(activeTurn);
          yield* emitProviderEvent({
            type: "provider_thread.updated",
            driver: CLAUDE_PROVIDER,
            providerThread: {
              ...providerThread,
              status:
                active?.nativeThreadId === resolvedNativeThreadId
                  ? "active"
                  : providerThread.status,
              updatedAt: yield* DateTime.now,
            },
          });
        });

        // Usage without input is a placeholder, not a context measurement.
        const emitContextUsage = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          usage: ClaudeMessageUsage | number,
          requestStarted = false,
        ) {
          const now = yield* DateTime.now;
          // Only message_start marks the request start; an assistant snapshot
          // arrives after generation, so it leaves the cache expiry unknown.
          if (requestStarted && context.streamUsage !== null) context.streamUsage.requestedAt = now;
          const limits = claudeContextLimits(
            context.input.modelSelection,
            context.autoCompactWindow,
          );
          const model = promptCacheModel(context.input.modelSelection);
          const knownPromptCache = promptCacheByNativeThread
            .get(context.nativeThreadId)
            ?.get(model);
          const tokenUsage =
            typeof usage === "number"
              ? { usedTokens: usage, ...limits, updatedAt: DateTime.formatIso(now) }
              : claudeProviderTurnTokenUsage(
                  usage,
                  limits,
                  DateTime.formatIso(now),
                  context.streamUsage?.requestedAt,
                  knownPromptCache,
                );
          if (typeof usage !== "number" && "inputTokens" in tokenUsage) {
            if (tokenUsage.inputTokens <= 0) return;
            context.compactionTokens = undefined;
            const requestedAt = context.streamUsage?.requestedAt;
            if (requestedAt !== undefined) {
              const caches =
                promptCacheByNativeThread.get(context.nativeThreadId) ??
                new Map<string, ClaudePromptCache>();
              const next = nextClaudePromptCache(knownPromptCache, usage, requestedAt);
              if (next !== undefined) {
                caches.set(model, next);
                promptCacheByNativeThread.set(context.nativeThreadId, caches);
              }
            }
            // The adopted summary and its replayed tail can already exceed the trigger.
            // Count growth against the remaining space, starting at Claude's first measurement.
            const adoptedCompaction = adoptedCompactions.get(context.nativeThreadId);
            if (adoptedCompaction !== undefined) {
              adoptedCompaction.inputTokens ??= tokenUsage.inputTokens;
              if (
                shouldPrepareBackgroundCompaction(
                  tokenUsage,
                  autoCompactThresholds.get(context.nativeThreadId),
                  adoptedCompaction.inputTokens,
                )
              )
                adoptedCompactions.delete(context.nativeThreadId);
            }
          }
          // Marked before any await, so concurrent usage updates start one read.
          if (!("autoCompactThreshold" in tokenUsage) && !autoCompactThresholdReads.has(context)) {
            autoCompactThresholdReads.add(context);
            const live = yield* Ref.get(queryContext);
            const nativeThreadId = context.nativeThreadId;
            if (
              !(yield* backgroundCompactionEnabled) ||
              live?.nativeThreadId !== nativeThreadId ||
              live.query.autoCompactThreshold === undefined
            ) {
              autoCompactThresholdReads.delete(context);
            } else {
              const queryIdentity = live.selection.queryIdentity;
              yield* live.query.autoCompactThreshold.pipe(
                Effect.timeout("15 seconds"),
                Effect.flatMap((threshold) =>
                  Effect.gen(function* () {
                    // Another process or a selection applied meanwhile makes the answer stale.
                    const current = yield* Ref.get(queryContext);
                    if (
                      current?.query !== live.query ||
                      live.selection.queryIdentity !== queryIdentity
                    ) {
                      return yield* Effect.fail("stale");
                    }
                    if (threshold === undefined) autoCompactThresholds.delete(nativeThreadId);
                    else autoCompactThresholds.set(nativeThreadId, threshold);
                  }),
                ),
                // Tried again on the turn's next usage.
                Effect.tapCause(() => Effect.sync(() => autoCompactThresholdReads.delete(context))),
                Effect.ignore,
                Effect.forkIn(sessionScope),
              );
            }
          }
          const usageKey = [
            ...Object.entries(tokenUsage)
              .filter(([field]) => field !== "updatedAt")
              .map(([field, value]) => `${field}=${String(value)}`),
            `model=${context.executedModel ?? ""}`,
          ].join(",");
          if (usageKey === context.lastContextUsageKey) return;
          context.lastContextUsageKey = usageKey;
          yield* emitProviderEvent({
            type: "provider_turn.updated",
            driver: CLAUDE_PROVIDER,
            threadId: context.input.threadId,
            providerTurn: {
              id: context.providerTurnId,
              providerThreadId: context.input.providerThread.id,
              nodeId: context.input.rootNodeId,
              runAttemptId: context.input.attemptId,
              nativeTurnRef: {
                driver: CLAUDE_PROVIDER,
                nativeId: context.nativeTurnId,
                strength: "strong",
              },
              ordinal: context.providerTurnOrdinal,
              status: "running",
              startedAt: context.startedAt,
              completedAt: null,
              tokenUsage,
              ...(context.executedModel === undefined ? {} : { model: context.executedModel }),
            },
          });
        });

        const clearTurnWatch = (
          context: ActiveClaudeTurnContext,
          watch: "unansweredRequestWatch" | "providerRetryWatch" | "wakeStartWatch",
        ) => {
          const fiber = context[watch];
          context[watch] = undefined;
          return fiber === undefined ? Effect.void : Fiber.interrupt(fiber);
        };

        // Claude has no recovered frame; the next assistant message proves recovery.
        // Runs on every model output frame and is almost always a no-op; only a pending retry gets a span.
        const completeProviderRetry = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          updatedAt: DateTime.Utc,
        ) {
          const providerRetry = yield* Ref.modify(providerRetries, (current) => {
            const retry = current.get(context.providerTurnId);
            if (retry === undefined) {
              return [undefined, current] as const;
            }
            const updated = new Map(current);
            updated.delete(context.providerTurnId);
            return [retry, updated] as const;
          });
          if (providerRetry === undefined) {
            return;
          }
          yield* clearTurnWatch(context, "providerRetryWatch");
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CLAUDE_PROVIDER,
            turnItem: makeProviderRetryTurnItem({
              driver: CLAUDE_PROVIDER,
              threadId: context.input.threadId,
              runId: context.input.runId,
              nodeId: context.input.rootNodeId,
              providerThreadId: context.input.providerThread.id,
              providerTurnId: context.providerTurnId,
              itemOrdinal: providerRetry.itemOrdinal,
              failure: providerRetry.failure,
              retry: providerRetry.retry,
              status: "completed",
              startedAt: providerRetry.startedAt,
              updatedAt,
            }),
          }).pipe(Effect.withSpan("ClaudeAdapter.completeProviderRetry"));
        });

        const isTurnLegitimatelyBusy = Effect.fn("ClaudeAdapter.isTurnLegitimatelyBusy")(function* (
          context: ActiveClaudeTurnContext,
        ) {
          if ((yield* Ref.get(activeTurn)) !== context) return false;
          if (context.toolCalls.size > 0) return true;
          if (context.compaction?.status === "running") return true;
          if ((yield* Ref.get(pendingRuntimeRequests)).size > 0) return true;
          if ((yield* Ref.get(providerRetries)).has(context.providerTurnId)) return true;
          const nestedTaskIds = yield* Ref.get(nestedSubagentTaskIds);
          const backgroundedTaskIds = yield* Ref.get(backgroundedSubagentTaskIds);
          for (const [taskId, subagent] of yield* Ref.get(sessionSubagentsByTaskId)) {
            if (
              context.startedForegroundTaskIds.has(taskId) &&
              !nestedTaskIds.has(taskId) &&
              !backgroundedTaskIds.has(taskId) &&
              subagent.task.status === "running" &&
              subagent.task.runId === context.input.runId &&
              subagent.task.parentNodeId === subagent.rootNodeId &&
              subagent.background !== true
            ) {
              return true;
            }
          }
          return false;
        });

        const armUnansweredRequestWatch = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
        ) {
          const since = yield* DateTime.now;
          context.unansweredRequestSince = since;
          if (context.unansweredRequestWatch !== undefined) {
            return;
          }
          // Only the wait is interruptible: a fired failure runs on its own fiber.
          const watch = Effect.gen(function* () {
            while (true) {
              const currentSince = context.unansweredRequestSince;
              if (currentSince === undefined || (yield* Ref.get(activeTurn)) !== context) {
                return;
              }
              const nowMs = yield* Clock.currentTimeMillis;
              const remainingMs =
                PROVIDER_RETRY_BUDGET_MS - (nowMs - DateTime.toEpochMillis(currentSince));
              if (remainingMs > 0) {
                yield* Effect.sleep(remainingMs);
                continue;
              }
              context.unansweredRequestWatch = undefined;
              if (yield* isTurnLegitimatelyBusy(context)) {
                context.unansweredRequestSince = undefined;
                return;
              }
              yield* failUnansweredRequest(context, currentSince).pipe(Effect.forkIn(sessionScope));
              return;
            }
          });
          context.unansweredRequestWatch = yield* watch.pipe(Effect.forkIn(sessionScope));
          // A turn that settled meanwhile already cleared its watch, so drop the new one too.
          if ((yield* Ref.get(activeTurn)) !== context) {
            yield* clearTurnWatch(context, "unansweredRequestWatch");
          }
        });

        // A hung request can take many minutes per attempt, so the budget is silence since
        // the latest attempt. The CLI's own max_retries bounds a run of quick failed attempts.
        const failExpiredProviderRetry = Effect.fn("ClaudeAdapter.failExpiredProviderRetry")(
          function* (context: ActiveClaudeTurnContext, attemptAt: DateTime.Utc) {
            const currentRetry = Effect.gen(function* () {
              const retry = (yield* Ref.get(providerRetries)).get(context.providerTurnId);
              return (yield* Ref.get(activeTurn)) === context ? retry : undefined;
            });
            const retry = yield* currentRetry;
            if (retry?.lastAttemptAt !== attemptAt) return;
            const unresponsiveFailure =
              retry.failure.class === "usage_limit" ||
              retry.failure.code === "api_error_529" ||
              retry.failure.code === "overloaded" ||
              context.networkRetryEvidence.recordedNonNetworkFailure
                ? undefined
                : makeProviderFailure({
                    class: "transport_error",
                    code: "provider_unresponsive",
                    message: `Claude stopped responding for ${PROVIDER_RETRY_BUDGET_MS / 60_000} minutes during API retries.`,
                    retryable: true,
                  });
            // Once the stop is sent, a later attempt in the same window must not skip forced settlement.
            yield* failStalledTurn(
              context,
              { ...retry.failure, retryable: false },
              Effect.map(currentRetry, (current) => current?.startedAt === retry.startedAt),
              unresponsiveFailure,
            );
          },
        );

        // Partial messages are on, so a started prompt or a sent request streams within seconds.
        // A gateway can hold the request open without ever letting the CLI time out and retry.
        const failUnansweredRequest = Effect.fn("ClaudeAdapter.failUnansweredRequest")(function* (
          context: ActiveClaudeTurnContext,
          since: DateTime.Utc,
        ) {
          const isUnanswered = Effect.map(
            Ref.get(activeTurn),
            (active) => active === context && context.unansweredRequestSince === since,
          );
          if (!(yield* isUnanswered)) return;
          if (yield* isTurnLegitimatelyBusy(context)) return;
          const message = `Claude sent nothing for ${PROVIDER_RETRY_BUDGET_MS / 60_000} minutes. The API or a gateway in front of it is not responding.`;
          yield* failStalledTurn(
            context,
            makeProviderFailure({
              class: "transport_error",
              code: "claude_request_unanswered",
              message,
              retryable: false,
            }),
            // Once the stop is sent, a frame clearing the silence must not skip forced settlement.
            Effect.map(Ref.get(activeTurn), (active) => active === context),
            makeProviderFailure({
              class: "transport_error",
              code: "provider_unresponsive",
              message,
              retryable: true,
            }),
          );
        });

        const failStalledTurn = Effect.fn("ClaudeAdapter.failStalledTurn")(function* (
          context: ActiveClaudeTurnContext,
          failure: OrchestrationV2ProviderFailure,
          stillStalled: Effect.Effect<boolean>,
          unresponsiveFailure?: OrchestrationV2ProviderFailure,
        ) {
          const liveQuery = yield* Ref.get(queryContext);
          if (liveQuery === null) return;
          // A user Stop already in flight keeps its interrupted outcome.
          const claimed = yield* Ref.modify(interruptedTurns, (current) =>
            current.has(context.providerTurnId)
              ? ([false, current] as const)
              : ([true, new Set(current).add(context.providerTurnId)] as const),
          );
          if (!claimed) return;
          context.retryBudgetFailure = failure;
          liveQuery.stalledShutdown = true;
          if (!(yield* Deferred.isDone(liveQuery.closed))) {
            yield* liveQuery.query.interrupt.pipe(
              Effect.timeoutOption(CLAUDE_STOP_CONFIRM_TIMEOUT_MS),
              Effect.catch((cause) =>
                Effect.logWarning("orchestration-v2.claude-retry-budget-stop-failed", { cause }),
              ),
            );
          }
          const confirmedExit = Effect.all(
            [Deferred.await(liveQuery.closed), liveQuery.query.exited ?? Effect.void],
            { concurrency: "unbounded" },
          );
          let processConfirmedDead = false;
          const closeResult = yield* liveQuery.query.close.pipe(
            Effect.timeoutOption(CLAUDE_STOP_CONFIRM_TIMEOUT_MS),
            Effect.exit,
          );
          if (Exit.isSuccess(closeResult) && Option.isSome(closeResult.value)) {
            const exited = yield* confirmedExit.pipe(
              Effect.timeoutOption(CLAUDE_STOP_CONFIRM_TIMEOUT_MS),
            );
            processConfirmedDead = Option.isSome(exited);
          }
          if (!processConfirmedDead && liveQuery.query.forceKill !== undefined) {
            yield* Effect.logWarning("orchestration-v2.claude-stalled-query-force-kill", {
              providerSessionId: input.providerSessionId,
              providerThreadId: context.input.providerThread.id,
              providerTurnId: context.providerTurnId,
            });
            const killResult = yield* liveQuery.query.forceKill.pipe(
              Effect.timeoutOption(CLAUDE_STOP_CONFIRM_TIMEOUT_MS),
              Effect.exit,
            );
            if (Exit.isSuccess(killResult) && Option.isSome(killResult.value)) {
              const exited = yield* confirmedExit.pipe(
                Effect.timeoutOption(CLAUDE_STOP_CONFIRM_TIMEOUT_MS),
              );
              processConfirmedDead = Option.isSome(exited);
            }
          }
          const stillStalledNow = yield* stillStalled;
          const ownedLiveQuery = yield* Ref.modify(queryContext, (current) =>
            current?.query === liveQuery.query ? [true, null] : [false, current],
          );
          if (!ownedLiveQuery) return;
          liveQuery.stopping = true;
          if (stillStalledNow && processConfirmedDead && unresponsiveFailure !== undefined) {
            context.retryBudgetFailure = unresponsiveFailure;
          }
          yield* finalizeActiveTurnAfterQueryExit(liveQuery);
          yield* endSubagentCallsOfClosedQuery(liveQuery.nativeThreadId, "interrupted");
          yield* Deferred.succeed(liveQuery.closed, undefined);
        });

        const rememberProviderThread =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (providerThread: OrchestrationV2ProviderThread) {
            const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
            if (nativeThreadId === undefined || nativeThreadId === null) {
              return;
            }
            const enriched = withAdapterNativeMetadata(providerThread, nativeThreadId);
            yield* Ref.update(lastProviderThreadByNativeThread, (current) =>
              new Map(current).set(nativeThreadId, enriched),
            );
          });

        // `claude --resume` shows the native title. A failed or timed-out rename forgets the
        // applied title so the next turn, even after a restart, sends it again.
        const applySessionTitle = Effect.fn("ClaudeAdapter.applySessionTitle")(function* (
          query: ClaudeAgentSdkQuerySession,
          nativeThreadId: string,
          title: string,
        ) {
          if (appliedSessionTitles.get(nativeThreadId) === title) return;
          const renamed = yield* query
            .renameSession(title)
            .pipe(Effect.timeout("10 seconds"), Effect.isSuccess);
          const resolvedNativeThreadId = resolveAdoptedNativeThreadId(nativeThreadId);
          if (renamed) {
            appliedSessionTitles.set(resolvedNativeThreadId, title);
          } else {
            appliedSessionTitles.delete(resolvedNativeThreadId);
          }
          const remembered = (yield* Ref.get(lastProviderThreadByNativeThread)).get(
            resolvedNativeThreadId,
          );
          if (remembered !== undefined) {
            yield* rememberProviderThread(remembered);
          }
        });

        const rosterForNativeThread = (
          all: ReadonlyMap<string, Map<string, OrchestrationV2PendingBackgroundTask>>,
          nativeThreadId: string,
        ): Map<string, OrchestrationV2PendingBackgroundTask> =>
          all.get(nativeThreadId) ?? new Map<string, OrchestrationV2PendingBackgroundTask>();

        const hasPendingBackgroundTaskOnNativeThread = (nativeThreadId: string, taskId: string) =>
          Ref.get(pendingBackgroundTasksByNativeThread).pipe(
            Effect.map((all) => rosterForNativeThread(all, nativeThreadId).has(taskId)),
          );

        const taskIdSetForNativeThread = (
          all: ReadonlyMap<string, Set<string>>,
          nativeThreadId: string,
        ): Set<string> => all.get(nativeThreadId) ?? new Set<string>();

        const addTaskIdsToNativeThreadSet = (
          ref: Ref.Ref<Map<string, Set<string>>>,
          nativeThreadId: string,
          taskIds: ReadonlyArray<string>,
        ) =>
          Ref.update(ref, (current) => {
            if (taskIds.length === 0) {
              return current;
            }
            const next = new Set(taskIdSetForNativeThread(current, nativeThreadId));
            let changed = false;
            for (const taskId of taskIds) {
              if (!next.has(taskId)) {
                next.add(taskId);
                changed = true;
              }
            }
            return changed ? new Map(current).set(nativeThreadId, next) : current;
          });

        const clearTaskIdFromNativeThreadSet = (
          ref: Ref.Ref<Map<string, Set<string>>>,
          nativeThreadId: string,
          taskId: string,
        ) =>
          Ref.update(ref, (current) => {
            const existing = taskIdSetForNativeThread(current, nativeThreadId);
            if (!existing.has(taskId)) {
              return current;
            }
            const next = new Set(existing);
            next.delete(taskId);
            const updated = new Map(current);
            if (next.size === 0) {
              updated.delete(nativeThreadId);
            } else {
              updated.set(nativeThreadId, next);
            }
            return updated;
          });

        const clearNativeThreadTaskIdSet = (
          ref: Ref.Ref<Map<string, Set<string>>>,
          nativeThreadId: string,
        ) =>
          Ref.update(ref, (current) => {
            if (!current.has(nativeThreadId)) {
              return current;
            }
            const updated = new Map(current);
            updated.delete(nativeThreadId);
            return updated;
          });

        const isWakeEligibleOpaqueBackgroundTaskOnNativeThread = (
          nativeThreadId: string,
          taskId: string,
        ) =>
          Ref.get(wakeEligibleBackgroundTasksByNativeThread).pipe(
            Effect.map((all) => taskIdSetForNativeThread(all, nativeThreadId).has(taskId)),
          );

        const hasOpaqueBackgroundTaskReplayTombstoneOnNativeThread = (
          nativeThreadId: string,
          taskId: string,
        ) =>
          Ref.get(opaqueBackgroundTaskReplayTombstonesByNativeThread).pipe(
            Effect.map((all) => taskIdSetForNativeThread(all, nativeThreadId).has(taskId)),
          );

        const isKnownOpaqueBackgroundTaskOnNativeThread =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (nativeThreadId: string, taskId: string) {
            if (yield* hasPendingBackgroundTaskOnNativeThread(nativeThreadId, taskId)) {
              return true;
            }
            if (yield* isWakeEligibleOpaqueBackgroundTaskOnNativeThread(nativeThreadId, taskId)) {
              return true;
            }
            return yield* hasOpaqueBackgroundTaskReplayTombstoneOnNativeThread(
              nativeThreadId,
              taskId,
            );
          });

        const markWakeEligibleOpaqueBackgroundTasks = (
          nativeThreadId: string,
          taskIds: ReadonlyArray<string>,
        ) =>
          addTaskIdsToNativeThreadSet(
            wakeEligibleBackgroundTasksByNativeThread,
            nativeThreadId,
            taskIds,
          );

        const consumeWakeEligibilityForBufferedNotification =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (nativeThreadId: string, taskId: string) {
            yield* clearTaskIdFromNativeThreadSet(
              wakeEligibleBackgroundTasksByNativeThread,
              nativeThreadId,
              taskId,
            );
            yield* addTaskIdsToNativeThreadSet(
              opaqueBackgroundTaskReplayTombstonesByNativeThread,
              nativeThreadId,
              [taskId],
            );
          });

        const clearOpaqueBackgroundTaskReplayTombstone = (nativeThreadId: string, taskId: string) =>
          clearTaskIdFromNativeThreadSet(
            opaqueBackgroundTaskReplayTombstonesByNativeThread,
            nativeThreadId,
            taskId,
          );

        const releaseHeldTurnNotifications = Effect.fnUntraced(function* (nativeThreadId: string) {
          const held = heldTurnNotificationsByNativeThread.get(nativeThreadId);
          if (held === undefined) return;
          heldTurnNotificationsByNativeThread.delete(nativeThreadId);
          for (const taskId of held.tasks.keys()) {
            yield* clearTaskIdFromNativeThreadSet(
              wakeEligibleBackgroundTasksByNativeThread,
              nativeThreadId,
              taskId,
            );
          }
        });

        // Untraced with roster emission: this runs for each streamed roster update.
        const owedWakeTasksForNativeThread = Effect.fnUntraced(function* (nativeThreadId: string) {
          const previous = (yield* Ref.get(lastProviderThreadByNativeThread)).get(nativeThreadId);
          const roster = rosterForNativeThread(
            yield* Ref.get(pendingBackgroundTasksByNativeThread),
            nativeThreadId,
          );
          const tasks: OrchestrationV2PendingBackgroundTask[] = [];
          const held =
            heldTurnNotificationsByNativeThread.get(nativeThreadId)?.tasks.values() ?? [];
          for (const task of [...(previous?.pendingBackgroundTasks ?? []), ...held]) {
            if (
              !tasks.some((owed) => owed.taskId === task.taskId) &&
              !roster.has(task.taskId) &&
              (yield* isKnownOpaqueBackgroundTaskOnNativeThread(nativeThreadId, task.taskId))
            ) {
              // The work ended, so only its wake is owed; nobody has to act any more.
              const { needsUserAction: _ended, ...owed } = task;
              tasks.push(owed);
            }
          }
          // A background subagent's notice reaches the agent only through the continuation it
          // requested, so the thread still has work until that continuation starts.
          const latch = (yield* Ref.get(requestedContinuations)).get(nativeThreadId);
          if (latch !== undefined && latch.retired === null) {
            const subagents = yield* Ref.get(sessionSubagentsByTaskId);
            for (const entry of (yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages ?? []) {
              if (entry.type !== "system" || entry.subtype !== "task_notification") continue;
              const registered = subagents.get(entry.task_id);
              if (registered === undefined || tasks.some((owed) => owed.taskId === entry.task_id))
                continue;
              // Not "subagent": the Agent has ended, so it must not count as running.
              tasks.push({
                taskId: entry.task_id,
                kind: "background_task",
                ...(registered.task.title ? { description: registered.task.title } : {}),
              });
            }
          }
          return tasks;
        });

        const emitProviderThreadRoster = Effect.fnUntraced(function* (input: {
          readonly nativeThreadId: string;
          readonly providerThread: OrchestrationV2ProviderThread;
          readonly status?: OrchestrationV2ProviderThread["status"];
        }) {
          const roster = rosterForNativeThread(
            yield* Ref.get(pendingBackgroundTasksByNativeThread),
            input.nativeThreadId,
          );
          const awaitedTaskIds = taskIdSetForNativeThread(
            yield* Ref.get(awaitedBackgroundTasksByNativeThread),
            input.nativeThreadId,
          );
          const userActionTaskIds = taskIdSetForNativeThread(
            yield* Ref.get(userActionBackgroundTasksByNativeThread),
            input.nativeThreadId,
          );
          const owedWakeTasks = yield* owedWakeTasksForNativeThread(input.nativeThreadId);
          const now = yield* DateTime.now;
          const providerThread: OrchestrationV2ProviderThread = {
            ...input.providerThread,
            providerSessionId: session.id,
            ...(input.status === undefined ? {} : { status: input.status }),
            pendingBackgroundTasks: [
              ...publishedPendingBackgroundTasks(
                input.nativeThreadId,
                roster,
                awaitedTaskIds,
                userActionTaskIds,
              ),
              ...owedWakeTasks,
            ],
            ...(goalsByNativeThread.has(input.nativeThreadId)
              ? { goal: goalsByNativeThread.get(input.nativeThreadId) ?? null }
              : {}),
            updatedAt: now,
          };
          yield* rememberProviderThread(providerThread);
          yield* emitProviderEvent({
            type: "provider_thread.updated",
            driver: CLAUDE_PROVIDER,
            providerThread,
            pendingBackgroundWork: owedWakeTasks.length > 0,
          });
        });

        const trackClaudeGoal = Effect.fnUntraced(function* (input: {
          readonly nativeThreadId: string;
          readonly context: ActiveClaudeTurnContext;
          readonly message: SDKMessage;
        }) {
          const current = goalsByNativeThread.get(input.nativeThreadId) ?? null;
          if (
            current?.status === "active" &&
            input.message.type === "assistant" &&
            input.message.parent_tool_use_id === null &&
            input.message.message.model !== "<synthetic>"
          ) {
            goalCheckedTurns.add(input.context.providerTurnId);
          }
          const next = nextClaudeGoal(current, input.message);
          if (next === undefined || providerGoalsEqual(current, next)) return;
          goalsByNativeThread.set(input.nativeThreadId, next);
          const providerThread = (yield* Ref.get(lastProviderThreadByNativeThread)).get(
            input.nativeThreadId,
          );
          if (providerThread === undefined) return;
          const updated = { ...providerThread, goal: next, updatedAt: yield* DateTime.now };
          yield* rememberProviderThread(updated);
          yield* emitProviderEvent({
            type: "provider_thread.updated",
            driver: CLAUDE_PROVIDER,
            providerThread: updated,
          });
        });

        const rememberOpaqueTasks = (tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>) =>
          tasks.length === 0
            ? Effect.void
            : Ref.update(lastKnownOpaqueTasks, (current) => {
                const updated = new Map(current);
                for (const task of tasks) updated.set(task.taskId, task);
                for (const oldest of updated.keys()) {
                  if (updated.size <= 64) break;
                  updated.delete(oldest);
                }
                return updated;
              });

        const replacePendingBackgroundTasks =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (
            nativeThreadId: string,
            listings: ReadonlyArray<ClaudeBackgroundTaskListing>,
          ) {
            const tasks = listings.map(({ task }) => task);
            const startedWaits = yield* Ref.modify(
              pendingBackgroundTasksByNativeThread,
              (current) => {
                const previous = rosterForNativeThread(current, nativeThreadId);
                const updated = new Map(current);
                if (tasks.length === 0) {
                  updated.delete(nativeThreadId);
                } else {
                  updated.set(
                    nativeThreadId,
                    new Map(
                      tasks.map((task) => [task.taskId, { ...previous.get(task.taskId), ...task }]),
                    ),
                  );
                }
                const startedWaits = listings.flatMap((listing) =>
                  claudeListingStartsWait(listing, previous.get(listing.task.taskId))
                    ? [listing.task.taskId]
                    : [],
                );
                return [startedWaits, updated] as const;
              },
            );
            yield* rememberOpaqueTasks(tasks);
            if (tasks.length > 0) {
              yield* markWakeEligibleOpaqueBackgroundTasks(
                nativeThreadId,
                tasks.map((task) => task.taskId),
              );
            }
            const listed = new Set(tasks.map((task) => task.taskId));
            const keepListed = (current: Map<string, Set<string>>) => {
              const marked = current.get(nativeThreadId);
              if (marked === undefined) return current;
              const kept = new Set([...marked].filter((taskId) => listed.has(taskId)));
              if (kept.size === marked.size) return current;
              const updated = new Map(current);
              if (kept.size === 0) updated.delete(nativeThreadId);
              else updated.set(nativeThreadId, kept);
              return updated;
            };
            yield* Ref.update(awaitedBackgroundTasksByNativeThread, keepListed);
            yield* Ref.update(userActionBackgroundTasksByNativeThread, keepListed);
            yield* addTaskIdsToNativeThreadSet(
              awaitedBackgroundTasksByNativeThread,
              nativeThreadId,
              startedWaits,
            );
          });

        const upsertPendingBackgroundTask =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (
            nativeThreadId: string,
            listing: ClaudeBackgroundTaskListing,
          ) {
            const { task } = listing;
            const startedWait = yield* Ref.modify(
              pendingBackgroundTasksByNativeThread,
              (current) => {
                const roster = new Map(rosterForNativeThread(current, nativeThreadId));
                const startedWait = claudeListingStartsWait(listing, roster.get(task.taskId));
                roster.set(task.taskId, task);
                return [startedWait, new Map(current).set(nativeThreadId, roster)] as const;
              },
            );
            if (startedWait) {
              yield* addTaskIdsToNativeThreadSet(
                awaitedBackgroundTasksByNativeThread,
                nativeThreadId,
                [task.taskId],
              );
            }
            yield* rememberOpaqueTasks([task]);
            yield* markWakeEligibleOpaqueBackgroundTasks(nativeThreadId, [task.taskId]);
          });

        const clearPendingBackgroundTask = (nativeThreadId: string, taskId: string) =>
          Ref.modify(pendingBackgroundTasksByNativeThread, (current) => {
            const roster = rosterForNativeThread(current, nativeThreadId);
            if (!roster.has(taskId)) {
              return [false, current] as const;
            }
            const nextRoster = new Map(roster);
            nextRoster.delete(taskId);
            const updated = new Map(current);
            if (nextRoster.size === 0) {
              updated.delete(nativeThreadId);
            } else {
              updated.set(nativeThreadId, nextRoster);
            }
            return [true, updated] as const;
          }).pipe(
            Effect.tap(() =>
              Effect.all([
                clearTaskIdFromNativeThreadSet(
                  awaitedBackgroundTasksByNativeThread,
                  nativeThreadId,
                  taskId,
                ),
                clearTaskIdFromNativeThreadSet(
                  userActionBackgroundTasksByNativeThread,
                  nativeThreadId,
                  taskId,
                ),
              ]),
            ),
          );

        const clearPendingBackgroundTasksForNativeThread =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (nativeThreadId: string) {
            yield* Ref.update(pendingBackgroundTasksByNativeThread, (current) => {
              if (!current.has(nativeThreadId)) {
                return current;
              }
              const updated = new Map(current);
              updated.delete(nativeThreadId);
              return updated;
            });
            yield* clearNativeThreadTaskIdSet(awaitedBackgroundTasksByNativeThread, nativeThreadId);
            yield* clearNativeThreadTaskIdSet(
              userActionBackgroundTasksByNativeThread,
              nativeThreadId,
            );
            yield* endClaudeMonitorTasks((_taskId, task) => task.nativeThreadId === nativeThreadId);
          });

        const forgetAbsorbedWake = (nativeThreadId: string) =>
          Ref.update(absorbedWakes, (current) => {
            if (!current.has(nativeThreadId)) return current;
            const updated = new Set(current);
            updated.delete(nativeThreadId);
            return updated;
          });

        const clearWakeStateForNativeThread =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (nativeThreadId: string) {
            yield* clearWakeReports(nativeThreadId);
            yield* Ref.update(wakeBuffers, (current) => {
              if (!current.has(nativeThreadId)) {
                return current;
              }
              const updated = new Map(current);
              updated.delete(nativeThreadId);
              return updated;
            });
            yield* Ref.update(requestedContinuations, (current) => {
              if (!current.has(nativeThreadId)) {
                return current;
              }
              const updated = new Map(current);
              updated.delete(nativeThreadId);
              return updated;
            });
            yield* forgetAbsorbedWake(nativeThreadId);
          });

        const releaseContinuationLatch = (nativeThreadId: string) =>
          Ref.update(requestedContinuations, (current) => {
            if (!current.has(nativeThreadId)) return current;
            const updated = new Map(current);
            updated.delete(nativeThreadId);
            return updated;
          });

        // Claude runs one root turn at a time, so a user turn's result also ends a wake turn it
        // folded in. The continuation replays that wake's buffered frames but gets no result of its own.
        const markAbsorbedWake = Effect.fnUntraced(function* (nativeThreadId: string) {
          const latch = (yield* Ref.get(requestedContinuations)).get(nativeThreadId);
          if (latch !== undefined && latch.retired !== null) {
            yield* releaseContinuationLatch(nativeThreadId);
            return;
          }
          const messages = (yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages ?? [];
          const lastResult = messages.findLastIndex((entry) => entry.type === "result");
          if (!messages.slice(lastResult + 1).some(isClaudeRootTurnFrame)) return;
          yield* Ref.update(absorbedWakes, (current) => new Set(current).add(nativeThreadId));
          if (latch !== undefined && latch.end === undefined) {
            yield* Ref.update(requestedContinuations, (current) =>
              new Map(current).set(nativeThreadId, {
                ...latch,
                end: messages.findLast(isClaudeRootTurnFrame),
              }),
            );
          }
        });

        // The SDK emits no initial roster; reset roster and wake eligibility when opening a live query.
        const resetBackgroundTaskStateForNativeThreadProcess = Effect.fnUntraced(function* (
          nativeThreadId: string,
          options?: {
            readonly status?: OrchestrationV2ProviderThread["status"];
            /** The process exited on its own, taking work whose outcome had not reached the agent. */
            readonly exitedUnexpectedly?: boolean;
          },
        ) {
          const roster = rosterForNativeThread(
            yield* Ref.get(pendingBackgroundTasksByNativeThread),
            nativeThreadId,
          );
          const hadRoster = roster.size > 0;
          const remembered = (yield* Ref.get(lastProviderThreadByNativeThread)).get(nativeThreadId);
          const hadPersistedRoster = (remembered?.pendingBackgroundTasks?.length ?? 0) > 0;
          const priorOpaqueTombstones = taskIdSetForNativeThread(
            yield* Ref.get(opaqueBackgroundTaskReplayTombstonesByNativeThread),
            nativeThreadId,
          );
          const bufferedTaskNotificationIds = new Set<string>();
          const buffered = (yield* Ref.get(wakeBuffers)).get(nativeThreadId);
          if (buffered !== undefined) {
            for (const message of buffered.messages) {
              if (message.type === "system" && message.subtype === "task_notification") {
                bufferedTaskNotificationIds.add(message.task_id);
              }
            }
          }
          const preservedOpaqueTombstones = [...priorOpaqueTombstones].filter((taskId) =>
            bufferedTaskNotificationIds.has(taskId),
          );
          // Idle outcomes reach Claude only through a wake; a requested one still delivers its buffer.
          const wakeRequested = (yield* Ref.get(requestedContinuations)).has(nativeThreadId);
          const lostBackgroundTasks =
            options?.exitedUnexpectedly === true
              ? [
                  ...claudePendingBackgroundTasksFromRoster(
                    roster,
                    taskIdSetForNativeThread(
                      yield* Ref.get(awaitedBackgroundTasksByNativeThread),
                      nativeThreadId,
                    ),
                  ),
                  ...(yield* owedWakeTasksForNativeThread(nativeThreadId)),
                ].filter((task) => !(wakeRequested && bufferedTaskNotificationIds.has(task.taskId)))
              : [];
          scheduledWakeupsByNativeThread.delete(nativeThreadId);
          sessionCronNativeThreads.delete(nativeThreadId);
          possibleEarlyWakeNativeThreads.delete(nativeThreadId);
          heldTurnNotificationsByNativeThread.delete(nativeThreadId);
          yield* clearPendingBackgroundTasksForNativeThread(nativeThreadId);
          yield* clearNativeThreadTaskIdSet(
            wakeEligibleBackgroundTasksByNativeThread,
            nativeThreadId,
          );
          yield* clearNativeThreadTaskIdSet(
            opaqueBackgroundTaskReplayTombstonesByNativeThread,
            nativeThreadId,
          );
          if (preservedOpaqueTombstones.length > 0) {
            yield* addTaskIdsToNativeThreadSet(
              opaqueBackgroundTaskReplayTombstonesByNativeThread,
              nativeThreadId,
              preservedOpaqueTombstones,
            );
          }
          if (remembered === undefined) {
            return;
          }
          if (lostBackgroundTasks.length > 0 && remembered.appThreadId !== null) {
            yield* emitProviderEvent({
              type: "background_work.lost",
              driver: CLAUDE_PROVIDER,
              threadId: remembered.appThreadId,
              providerThreadId: remembered.id,
              tasks: lostBackgroundTasks,
            });
          }
          if (!hadRoster && !hadPersistedRoster) {
            return;
          }
          const activeContext = yield* Ref.get(activeTurn);
          const status =
            options?.status ??
            (activeContext === null
              ? ("idle" as const)
              : remembered.status === "idle"
                ? ("active" as const)
                : remembered.status);
          yield* emitProviderThreadRoster({
            nativeThreadId,
            providerThread: remembered,
            status,
          });
        });

        const claudeSubagentIds = (context: ActiveClaudeTurnContext, taskId: string) => ({
          nodeId: idAllocator.derive.nodeFromProviderItem({
            driver: CLAUDE_PROVIDER,
            nativeItemId: `task:${taskId}`,
          }),
          childRootNodeId: idAllocator.derive.nodeFromProviderItem({
            driver: CLAUDE_PROVIDER,
            nativeItemId: `task:${taskId}:thread-root`,
          }),
          childThreadId: idAllocator.derive.subagentThread({
            driver: CLAUDE_PROVIDER,
            nativeThreadId: `${context.input.providerThread.id}:${taskId}`,
          }),
          turnItemId: idAllocator.derive.turnItemFromProviderItem({
            driver: CLAUDE_PROVIDER,
            nativeItemId: `task:${taskId}:subagent`,
          }),
        });

        const resolveItemOrdinal = (context: ActiveClaudeTurnContext, nativeItemId: string) =>
          Effect.sync(() => {
            const existing = context.itemOrdinals.get(nativeItemId);
            if (existing !== undefined) {
              return existing;
            }
            const ordinal = context.input.providerTurnOrdinal * 100 + context.itemOrdinals.size + 1;
            context.itemOrdinals.set(nativeItemId, ordinal);
            return ordinal;
          });

        const providerTurnPayload = (input: {
          readonly context: ActiveClaudeTurnContext;
          readonly status: OrchestrationV2ProviderTurn["status"];
          readonly completedAt: DateTime.Utc | null;
        }): OrchestrationV2ProviderTurn => ({
          id: input.context.providerTurnId,
          providerThreadId: input.context.input.providerThread.id,
          nodeId: input.context.input.rootNodeId,
          runAttemptId: input.context.input.attemptId,
          nativeTurnRef: {
            driver: CLAUDE_PROVIDER,
            nativeId: input.context.nativeMessageCursor ?? input.context.nativeTurnId,
            strength: "weak",
          },
          ordinal: input.context.providerTurnOrdinal,
          status: input.status,
          startedAt: input.context.startedAt,
          completedAt: input.completedAt,
          ...(input.context.executedModel === undefined
            ? {}
            : { model: input.context.executedModel }),
        });

        const buildToolCallArtifacts = (input: {
          readonly context: ActiveClaudeTurnContext | null;
          readonly nativeItemId: string;
          readonly toolName: string;
          readonly classification: ClaudeToolClassification;
          readonly toolInput: ClaudeNativeToolInput;
          readonly threadId: ThreadId;
          readonly runId: ProviderAdapter.ProviderAdapterTurnInput["runId"] | null;
          readonly rootNodeId: OrchestrationV2ExecutionNode["id"];
          readonly parentNodeId: OrchestrationV2ExecutionNode["id"];
          readonly ordinal: number;
          readonly output: ClaudeNativeToolOutput;
          readonly status: Extract<
            OrchestrationV2TurnItem["status"],
            "running" | "completed" | "failed" | "interrupted" | "cancelled"
          >;
          readonly startedAt: DateTime.Utc;
          readonly updatedAt: DateTime.Utc;
          readonly presentation: ClaudeToolPresentation | undefined;
          readonly toolNonExecutionKind?: string;
        }) => {
          const completedAt = input.status === "running" ? null : input.updatedAt;
          const nodeId = idAllocator.derive.nodeFromProviderItem({
            driver: CLAUDE_PROVIDER,
            nativeItemId: input.nativeItemId,
          });
          const turnItemId = idAllocator.derive.turnItemFromProviderItem({
            driver: CLAUDE_PROVIDER,
            nativeItemId: input.nativeItemId,
          });
          const nativeItemRef = {
            driver: CLAUDE_PROVIDER,
            nativeId: input.nativeItemId,
            strength: "strong" as const,
          };
          const node: OrchestrationV2ExecutionNode = {
            id: nodeId,
            threadId: input.threadId,
            runId: input.runId,
            parentNodeId: input.parentNodeId,
            rootNodeId: input.rootNodeId,
            kind: "tool_call",
            status: input.status,
            countsForRun: false,
            providerThreadId:
              input.runId === null ? null : (input.context?.input.providerThread.id ?? null),
            providerTurnId: input.runId === null ? null : (input.context?.providerTurnId ?? null),
            nativeItemRef,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: input.startedAt,
            completedAt,
          };
          const readPath = ["read", "read file"].includes(input.classification.normalizedName)
            ? firstStringInputField(input.toolInput, ["file_path", "path"])?.trim()
            : undefined;
          const nativeToolInput = claudeNativeToolInputValue(input.toolInput);
          const searchTitle = ["grep", "glob", "ls"].includes(input.classification.normalizedName)
            ? formatSearchToolLabel({
                input:
                  nativeToolInput !== null &&
                  typeof nativeToolInput === "object" &&
                  !Array.isArray(nativeToolInput)
                    ? (nativeToolInput as Record<string, unknown>)
                    : undefined,
              })
            : undefined;
          const itemBase = {
            ...(input.toolNonExecutionKind === undefined
              ? {}
              : { toolNonExecutionKind: input.toolNonExecutionKind }),
            id: turnItemId,
            threadId: input.threadId,
            runId: input.runId,
            nodeId,
            providerThreadId:
              input.runId === null ? null : (input.context?.input.providerThread.id ?? null),
            providerTurnId: input.runId === null ? null : (input.context?.providerTurnId ?? null),
            nativeItemRef,
            parentItemId: null,
            ordinal: input.ordinal,
            status: input.status,
            title:
              readPath !== undefined
                ? formatReadToolLabel(readPath)
                : (searchTitle ??
                  dynamicToolTitle(input.toolName, nativeToolInput) ??
                  input.presentation?.title ??
                  null),
            startedAt: input.startedAt,
            completedAt,
            updatedAt: input.updatedAt,
          } satisfies Pick<
            OrchestrationV2TurnItem,
            | "id"
            | "threadId"
            | "runId"
            | "nodeId"
            | "providerThreadId"
            | "providerTurnId"
            | "nativeItemRef"
            | "parentItemId"
            | "ordinal"
            | "status"
            | "title"
            | "startedAt"
            | "completedAt"
            | "updatedAt"
          >;
          const viewedImagePath = viewedImagePreviewPath(readPath);
          const itemType = input.classification.itemType;
          const webSearchPatterns = webSearchPatternsFromClaudeTool({
            toolInput: input.toolInput,
            output: input.output,
          });
          const webSearchResults = webSearchResultsFromClaudeOutput(input.output);
          const webFetchUrl = firstStringInputField(input.toolInput, ["url"])?.trim();
          const outputValue = claudeNativeToolOutputValue(input.output);
          const outputText =
            itemType === "command_execution"
              ? claudeCommandOutputText(input.output)
              : itemType === "file_change"
                ? claudeFileChangeText(input.output)
                : claudeNativeToolOutputText(input.output);
          const turnItem: OrchestrationV2TurnItem =
            itemType === "command_execution"
              ? {
                  ...itemBase,
                  type: "command_execution",
                  input: commandInputFromClaudeTool(input.toolName, input.toolInput),
                  ...(outputText.length === 0 ? {} : { output: outputText }),
                }
              : itemType === "file_change"
                ? {
                    ...itemBase,
                    type: "file_change",
                    fileName: fileNameFromClaudeTool(input.toolName, input.toolInput),
                    ...(outputText.length === 0 ? {} : { diffStr: outputText }),
                  }
                : itemType === "web_search"
                  ? {
                      ...itemBase,
                      type: "web_search",
                      ...(webSearchPatterns.length === 0
                        ? {}
                        : { patterns: [...webSearchPatterns] }),
                      ...(webSearchResults.length > 0
                        ? { results: [...webSearchResults] }
                        : (input.classification.normalizedName === "webfetch" ||
                              input.status === "failed") &&
                            outputText.trim().length > 0
                          ? {
                              results: [
                                {
                                  ...(webFetchUrl === undefined ? {} : { url: webFetchUrl }),
                                  snippet: headOf(outputText, WEB_FETCH_SNIPPET_MAX_CHARS),
                                },
                              ],
                            }
                          : {}),
                    }
                  : {
                      ...itemBase,
                      type: "dynamic_tool",
                      ...(input.presentation?.toolIcon === undefined
                        ? {}
                        : { toolIcon: input.presentation.toolIcon }),
                      ...(input.presentation?.toolSource === undefined
                        ? {}
                        : { toolSource: input.presentation.toolSource }),
                      toolName: input.toolName,
                      ...(viewedImagePath === undefined ? {} : { viewedImagePath }),
                      input: claudeNativeToolInputValue(input.toolInput),
                      ...(outputValue === undefined ? {} : { output: outputValue }),
                    };
          return { node, turnItem };
        };

        const emitToolCallArtifacts = Effect.fnUntraced(function* (artifacts: {
          readonly node: OrchestrationV2ExecutionNode;
          readonly turnItem: OrchestrationV2TurnItem;
        }) {
          yield* emitProviderEvent({
            type: "node.updated",
            driver: CLAUDE_PROVIDER,
            node: artifacts.node,
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CLAUDE_PROVIDER,
            turnItem: artifacts.turnItem,
          });
        });

        // A `context: fork` skill, or a foreground subagent whose replies were never streamed,
        // leaves no model on any frame; only its transcript records it, written once it finishes.
        const transcriptModel = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          nativeThreadId: string,
          taskId: string,
        ) {
          const registered = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
          if (
            registered === undefined ||
            registered.task.model !== null ||
            registered.task.status === "running"
          ) {
            return undefined;
          }
          const model = yield* queryRunner
            .subagentModel({
              sessionId: nativeThreadId,
              agentId: taskId,
              dir: context.input.runtimePolicy.cwd,
              environment: claudeTranscriptEnvironment(context.input.runtimePolicy.cwd),
              threadId: context.input.threadId,
              providerSessionId: input.providerSessionId,
            })
            .pipe(
              Effect.catch(() =>
                Effect.logWarning("orchestration-v2.claude-subagent-model-lookup-failed", {
                  taskId,
                }).pipe(Effect.as(null)),
              ),
            );
          return model === null || model === "<synthetic>"
            ? undefined
            : canonicalClaudeSubagentModel(modelCatalog, model);
        });

        // Resume frames reference the launch call, but task_started names SendMessage; recover the mapping from CLI storage.
        const recoverResumedClaudeSubagent = Effect.fnUntraced(function* (resume: {
          readonly context: ActiveClaudeTurnContext;
          readonly nativeThreadId: string;
          readonly taskId: string;
          readonly toolUseId: string | undefined;
          readonly title: string;
        }) {
          if (
            resume.toolUseId === undefined ||
            findToolCall(resume.context, resume.toolUseId) === undefined ||
            resume.context.subagentsByTaskId.has(resume.taskId) ||
            (yield* Ref.get(sessionSubagentsByTaskId)).has(resume.taskId)
          ) {
            return;
          }
          const launchToolUseId = yield* queryRunner
            .subagentLaunchToolUseId({
              sessionId: resume.nativeThreadId,
              agentId: resume.taskId,
              dir: resume.context.input.runtimePolicy.cwd,
              environment: claudeTranscriptEnvironment(resume.context.input.runtimePolicy.cwd),
              threadId: resume.context.input.threadId,
              providerSessionId: input.providerSessionId,
            })
            .pipe(
              Effect.catch(() =>
                Effect.logWarning("orchestration-v2.claude-subagent-launch-lookup-failed", {
                  taskId: resume.taskId,
                }).pipe(Effect.as(null)),
              ),
            );
          if (launchToolUseId === null || launchToolUseId === resume.toolUseId) {
            return;
          }
          const ids = claudeSubagentIds(resume.context, resume.taskId);
          const now = yield* DateTime.now;
          const subagent: ActiveClaudeSubagent = {
            nativeTaskType: undefined,
            confirmedOutcome: undefined,
            childThread: null,
            task: {
              id: ids.nodeId,
              threadId: resume.context.input.threadId,
              runId: resume.context.input.runId,
              parentNodeId: resume.context.input.rootNodeId,
              origin: "provider_native",
              createdBy: "agent",
              driver: CLAUDE_PROVIDER,
              providerInstanceId: resume.context.input.modelSelection.instanceId,
              providerThreadId: null,
              childThreadId: ids.childThreadId,
              nativeTaskRef: {
                driver: CLAUDE_PROVIDER,
                nativeId: resume.taskId,
                strength: "strong",
              },
              prompt: "",
              title: resume.title,
              model: null,
              result: null,
              status: "completed",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
            rootNodeId: resume.context.input.rootNodeId,
            childThreadId: ids.childThreadId,
            childRootNodeId: ids.childRootNodeId,
            turnItemId: ids.turnItemId,
            turnItemOrdinal: yield* resolveItemOrdinal(
              resume.context,
              `task:${resume.taskId}:subagent`,
            ),
            providerTurnId: resume.context.providerTurnId,
            runToolUseId: launchToolUseId,
            effort: undefined,
            nextChildItemOrdinal: 100,
            resultNativeItemId: `task:${resume.taskId}:result`,
            resultItemOrdinal: null,
            lastAssistantText: null,
            lastAssistantMessageId: null,
          };
          yield* Ref.update(sessionSubagentsByTaskId, (current) =>
            new Map(current).set(resume.taskId, subagent),
          );
          yield* Ref.update(sessionSubagentTaskIdsByToolUseId, (current) =>
            new Map(current).set(launchToolUseId, resume.taskId),
          );
        });

        const withWorkflowMemberThreadIds = (
          workflow: OrchestrationV2SubagentWorkflow,
          coordinatorChildThreadId: ThreadId,
        ): OrchestrationV2SubagentWorkflow => ({
          ...workflow,
          agents: workflow.agents.map((member) => ({
            ...member,
            childThreadId: idAllocator.derive.subagentThread({
              driver: CLAUDE_PROVIDER,
              nativeThreadId: `${coordinatorChildThreadId}:agent:${member.index}`,
            }),
          })),
        });

        const emitSubagentConversationMessage = Effect.fnUntraced(function* (input: {
          readonly nativeItemId: string;
          readonly threadId: ThreadId;
          readonly senderThreadId?: ThreadId;
          readonly rootNodeId: OrchestrationV2ExecutionNode["id"];
          readonly role: "user" | "assistant";
          readonly text: string;
          readonly workflowScript?: boolean;
          readonly ordinal: number;
          readonly now: DateTime.Utc;
        }) {
          const artifacts = makeSubagentConversationArtifacts({
            messageId: idAllocator.derive.messageFromProviderItem({
              driver: CLAUDE_PROVIDER,
              nativeItemId: input.nativeItemId,
            }),
            turnItemId: idAllocator.derive.turnItemFromProviderItem({
              driver: CLAUDE_PROVIDER,
              nativeItemId: input.nativeItemId,
            }),
            threadId: input.threadId,
            ...(input.senderThreadId === undefined ? {} : { senderThreadId: input.senderThreadId }),
            rootNodeId: input.rootNodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: {
              driver: CLAUDE_PROVIDER,
              nativeId: input.nativeItemId,
              strength: "strong",
            },
            role: input.role,
            text: input.text,
            ...(input.workflowScript === undefined ? {} : { workflowScript: input.workflowScript }),
            ordinal: input.ordinal,
            now: input.now,
          });
          yield* emitProviderEvent({
            type: "message.updated",
            driver: CLAUDE_PROVIDER,
            message: artifacts.message,
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CLAUDE_PROVIDER,
            turnItem: artifacts.turnItem,
          });
        });

        const projectClaudeWorkflowMembers = Effect.fnUntraced(function* (input: {
          readonly coordinator: ActiveClaudeSubagent;
          readonly workflow: OrchestrationV2SubagentWorkflow;
          readonly runningMembersOnly?: boolean;
        }) {
          const parentThread = input.coordinator.childThread;
          const taskId = input.coordinator.task.nativeTaskRef?.nativeId;
          if (parentThread === null || taskId === undefined || taskId === null) return;
          const now = yield* DateTime.now;
          const seen = yield* Ref.get(workflowMemberStates);
          const transcriptDir = input.workflow.runHandles?.transcriptDir;
          const membersWithMetadata = input.workflow.agents.slice();

          for (const [memberIndex, member] of input.workflow.agents.entries()) {
            if ((yield* Ref.get(sessionSubagentsByTaskId)).get(taskId) !== input.coordinator)
              return;
            const memberKey = `${input.coordinator.childThreadId}:agent:${member.index}`;
            const previous = seen.get(memberKey);
            const stopRequestedAt = workflowStops.get(taskId)?.requestedAt;
            const status =
              (member.state === "queued" || member.state === "running") &&
              input.coordinator.task.status !== "running"
                ? input.coordinator.task.status
                : member.state === "queued"
                  ? "pending"
                  : member.stopped === true
                    ? "cancelled"
                    : member.state;
            const settled = status !== "pending" && status !== "running";
            if (input.runningMembersOnly === true && status !== "running") continue;
            const prompt = member.prompt ?? member.label;
            const model = member.model ?? parentThread.modelSelection.model;
            const attempt = member.attempt ?? previous?.attempt ?? 1;
            const restarted = previous !== undefined && attempt > previous.attempt;
            const createdAt = previous?.createdAt ?? now;
            const startedAt =
              status === "pending"
                ? null
                : member.startedAt !== undefined
                  ? DateTime.makeUnsafe(member.startedAt)
                  : ((restarted ? null : previous?.startedAt) ??
                    (status === "running" ? now : null));
            const completedAt = settled
              ? member.completedAt !== undefined
                ? DateTime.makeUnsafe(member.completedAt)
                : ((restarted ? null : previous?.completedAt) ?? now)
              : null;
            const changed =
              restarted ||
              previous?.status !== status ||
              !Equal.equals(previous?.startedAt, startedAt) ||
              !Equal.equals(previous?.completedAt, completedAt) ||
              previous?.result !== member.result ||
              previous?.label !== member.label ||
              previous?.prompt !== prompt ||
              previous?.model !== model;
            const agentId = member.agentId;
            // A reused answer's transcript is the earlier run's: its lines derive that run's item ids, so only the closing reply is taken.
            const ownsTranscript = member.cached !== true;
            const readTranscript =
              settled &&
              transcriptDir !== undefined &&
              agentId !== undefined &&
              (input.coordinator.task.status === "running"
                ? (restarted ? 0 : (previous?.transcriptReadAttempts ?? 0)) < 3
                : restarted || previous?.finalTranscriptRead !== true);
            const readLiveTranscript =
              ownsTranscript &&
              status === "running" &&
              transcriptDir !== undefined &&
              agentId !== undefined;
            if (!changed && !readTranscript && !readLiveTranscript) continue;

            const nodeId = idAllocator.derive.nodeFromProviderItem({
              driver: CLAUDE_PROVIDER,
              nativeItemId: memberKey,
            });
            const childRootNodeId = idAllocator.derive.nodeFromProviderItem({
              driver: CLAUDE_PROVIDER,
              nativeItemId: `${memberKey}:thread-root`,
            });
            const childThreadId = member.childThreadId;
            if (childThreadId === undefined) continue;

            if (
              previous === undefined ||
              previous.label !== member.label ||
              previous.model !== model
            ) {
              yield* emitProviderEvent({
                type: "app_thread.created",
                driver: CLAUDE_PROVIDER,
                appThread: makeSubagentChildThread({
                  parentThread,
                  childThreadId,
                  parentNodeId: nodeId,
                  activeProviderThreadId: null,
                  providerInstanceId: parentThread.providerInstanceId,
                  modelSelection: { instanceId: parentThread.providerInstanceId, model },
                  title: member.label,
                  now: createdAt,
                  createdBy: "agent",
                  creationSource: "provider",
                }),
              });
            }
            if (previous === undefined || previous.prompt !== prompt) {
              yield* emitSubagentConversationMessage({
                nativeItemId: `${memberKey}:prompt`,
                threadId: childThreadId,
                rootNodeId: childRootNodeId,
                role: "user",
                text: prompt,
                ordinal: 100,
                now,
              });
            }

            const task = {
              id: nodeId,
              threadId: parentThread.id,
              runId: null,
              parentNodeId: input.coordinator.childRootNodeId,
              origin: "provider_native" as const,
              createdBy: "agent" as const,
              driver: CLAUDE_PROVIDER,
              providerInstanceId: parentThread.providerInstanceId,
              providerThreadId: null,
              childThreadId,
              nativeTaskRef: {
                driver: CLAUDE_PROVIDER,
                nativeId: memberKey,
                strength: "strong" as const,
              },
              prompt,
              title: member.label,
              model,
              status,
              result: member.result ?? null,
              startedAt,
              completedAt,
              updatedAt: now,
            } satisfies OrchestrationV2Subagent;

            const nodeBase = {
              runId: null,
              status,
              countsForRun: false,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: task.nativeTaskRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt,
              completedAt,
            };
            if (changed) {
              for (const node of [
                {
                  ...nodeBase,
                  id: nodeId,
                  threadId: parentThread.id,
                  parentNodeId: input.coordinator.childRootNodeId,
                  rootNodeId: input.coordinator.childRootNodeId,
                  kind: "subagent" as const,
                },
                {
                  ...nodeBase,
                  id: childRootNodeId,
                  threadId: childThreadId,
                  parentNodeId: null,
                  rootNodeId: childRootNodeId,
                  kind: "root_turn" as const,
                },
              ]) {
                yield* emitProviderEvent({ type: "node.updated", driver: CLAUDE_PROVIDER, node });
              }
              yield* emitProviderEvent({
                type: "subagent.updated",
                driver: CLAUDE_PROVIDER,
                subagent: task,
              });
            }

            const toolCalls = previous?.toolCalls ?? new Map<string, ActiveClaudeToolCall>();
            let nextItemOrdinal = previous?.nextItemOrdinal ?? 100;
            const target: ClaudeSubagentProjectionTarget = {
              sessionThreadId: input.coordinator.task.threadId,
              childThreadId,
              childRootNodeId,
              nextOrdinal: () => ++nextItemOrdinal,
              toolCalls,
              stopRequestedAt,
            };
            const endOpenToolCalls = Effect.fnUntraced(function* () {
              if (toolCalls.size === 0) return;
              yield* endToolCalls({
                context: null,
                toolCalls: [...toolCalls.values()],
                status: "interrupted",
                completedAt: now,
              });
              toolCalls.clear();
            });
            if (restarted) yield* endOpenToolCalls();
            // Retries can rewrite transcripts past the cursor; rereading from zero repeats only already shown items.
            let transcriptCursor =
              previous === undefined || restarted || previous.agentId !== agentId
                ? initialWorkflowAgentTranscriptCursor
                : previous.transcriptCursor;
            let transcriptMetadata =
              previous === undefined || restarted || previous.agentId !== agentId
                ? {}
                : previous.transcriptMetadata;
            let textShown = !restarted && previous?.textShown === true;
            let resultShown = !restarted && previous?.resultShown === true;
            let turnEnded = !restarted && previous?.turnEnded === true;
            let transcriptRead = false;
            let lastReadAt = now;
            // Pre-tool text is not the reply; wait for turn end.
            const awaitingReply = () => settled && transcriptRead && !turnEnded && !resultShown;
            const flushWindowLeft = (at: DateTime.Utc) =>
              completedAt === null
                ? 0
                : WORKFLOW_MEMBER_TRANSCRIPT_FLUSH_MS -
                  (DateTime.toEpochMillis(at) - DateTime.toEpochMillis(completedAt));
            // Drain capped reads; settled replies can lie beyond the cap.
            let transcriptDrained = true;
            // The reply folds across reads: Claude can write a message's later blocks after the first was shown.
            const shownReply =
              previous === undefined || restarted || previous.agentId !== agentId
                ? undefined
                : previous.reusedReply;
            let reusedReply = shownReply;
            if (
              (readTranscript || readLiveTranscript) &&
              transcriptDir !== undefined &&
              agentId !== undefined
            ) {
              const live = yield* Ref.get(queryContext);
              const configDir =
                adapterOptions.transcriptHome ??
                claudeConfiguredDirIn(
                  path,
                  adapterOptions.environment,
                  live === null ? session.cwd : live.settingsCwd,
                );
              const readNext = (cursor: WorkflowAgentTranscriptCursor) =>
                readWorkflowAgentTranscript({
                  transcriptDir,
                  agentId,
                  cursor,
                  ...(configDir === undefined ? {} : { configDir }),
                }).pipe(Effect.option);
              const drain = Effect.fnUntraced(function* () {
                lastReadAt = yield* DateTime.now;
                transcriptDrained = false;
                while (!transcriptDrained) {
                  const read = yield* readNext(transcriptCursor);
                  if ((yield* Ref.get(sessionSubagentsByTaskId)).get(taskId) !== input.coordinator)
                    return false;
                  if (Option.isNone(read)) break;
                  transcriptRead = true;
                  // A replaced or shortened file is read again from zero, so its reply starts over.
                  if (read.value.startOffset < transcriptCursor.offset) reusedReply = undefined;
                  const advanced = read.value.cursor.offset !== transcriptCursor.offset;
                  transcriptCursor = read.value.cursor;
                  transcriptMetadata = mergeWorkflowAgentMetadata(
                    read.value.lines,
                    transcriptMetadata,
                  );
                  for (const line of read.value.lines) {
                    if (!ownsTranscript) reusedReply = claudeTranscriptReply(reusedReply, line);
                    else if (yield* projectSubagentTranscriptLine(target, line)) textShown = true;
                    turnEnded = isClaudeTranscriptTurnEnd(line);
                  }
                  // A line longer than the cap can't advance; stop rather than spin.
                  transcriptDrained = !read.value.truncated || !advanced;
                }
                return true;
              });
              if (!(yield* drain())) return;
              // The coordinator sends no more frames; wait out the transcript flush before using the excerpt.
              // A reused reply waits without an excerpt too: only its transcript carries the closing block.
              const waitLeft = flushWindowLeft(lastReadAt);
              if (
                input.coordinator.task.status !== "running" &&
                awaitingReply() &&
                (member.result !== undefined || !ownsTranscript) &&
                waitLeft > 0
              ) {
                yield* Effect.sleep(waitLeft);
                if (!(yield* drain())) return;
              }
            }
            if (
              transcriptRead &&
              (transcriptMetadata.effort !== member.effort ||
                transcriptMetadata.speed !== member.speed)
            ) {
              membersWithMetadata[memberIndex] = {
                ...member,
                effort: transcriptMetadata.effort,
                speed: transcriptMetadata.speed,
              };
            }
            if (settled) {
              // Open calls receive no results after their member settles.
              yield* endOpenToolCalls();
              // A read that adds nothing to the reply leaves the shown message alone.
              const reply = reusedReply?.text === shownReply?.text ? undefined : reusedReply?.text;
              if (
                reply !== undefined ||
                (!textShown &&
                  !resultShown &&
                  member.result !== undefined &&
                  (!transcriptRead || flushWindowLeft(lastReadAt) <= 0))
              ) {
                // This id is the member's own, so a reused reply never takes the earlier thread's message.
                yield* emitSubagentConversationMessage({
                  nativeItemId: `${memberKey}:result:${attempt}`,
                  threadId: childThreadId,
                  rootNodeId: childRootNodeId,
                  role: "assistant",
                  text: reply ?? `Partial answer from workflow progress:\n\n${member.result}`,
                  ordinal: target.nextOrdinal(),
                  now,
                });
                if (reply === undefined) resultShown = true;
                else textShown = true;
              }
            }

            // A reused reply is final only at its turn end, so a block written after this read is still taken.
            const finalTranscriptRead =
              (!restarted && previous?.finalTranscriptRead === true) ||
              (readTranscript &&
                transcriptRead &&
                transcriptDrained &&
                textShown &&
                (ownsTranscript || turnEnded) &&
                input.coordinator.task.status !== "running");
            yield* Ref.update(workflowMemberStates, (current) =>
              new Map(current).set(memberKey, {
                status,
                attempt,
                agentId,
                result: member.result,
                label: member.label,
                prompt,
                model,
                transcriptReadAttempts:
                  (restarted ? 0 : (previous?.transcriptReadAttempts ?? 0)) +
                  (readTranscript ? 1 : 0),
                finalTranscriptRead,
                transcriptCursor,
                transcriptMetadata,
                reusedReply: finalTranscriptRead ? undefined : reusedReply,
                nextItemOrdinal,
                toolCalls,
                textShown,
                turnEnded,
                resultShown,
                createdAt,
                startedAt,
                completedAt,
              }),
            );
          }
          if (
            membersWithMetadata.some((member, index) => member !== input.workflow.agents[index])
          ) {
            if ((yield* Ref.get(sessionSubagentsByTaskId)).get(taskId) !== input.coordinator)
              return;
            input.coordinator.task = {
              ...input.coordinator.task,
              workflow: { ...input.workflow, agents: membersWithMetadata },
            };
            yield* emitProviderEvent({
              type: "subagent.updated",
              driver: CLAUDE_PROVIDER,
              subagent: input.coordinator.task,
            });
          }
        });

        // Claude throttles full workflow snapshots, so follow running members' transcripts between them.
        const followingWorkflowMemberTranscripts = new Set<string>();
        const followWorkflowMemberTranscripts = Effect.fnUntraced(function* (taskId: string) {
          if (followingWorkflowMemberTranscripts.has(taskId)) return;
          followingWorkflowMemberTranscripts.add(taskId);
          yield* Effect.gen(function* () {
            while (true) {
              yield* Effect.sleep(CLAUDE_SUBAGENT_TRANSCRIPT_POLL);
              const running = yield* sdkMessageLock.withPermits(1)(
                Effect.gen(function* () {
                  const coordinator = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
                  if (
                    coordinator?.task.workflow === undefined ||
                    coordinator.task.status !== "running"
                  )
                    return false;
                  yield* projectClaudeWorkflowMembers({
                    coordinator,
                    workflow: coordinator.task.workflow,
                    runningMembersOnly: true,
                  });
                  return true;
                }),
              );
              if (!running) return;
            }
          }).pipe(
            Effect.ensuring(Effect.sync(() => followingWorkflowMemberTranscripts.delete(taskId))),
            Effect.forkIn(sessionScope),
          );
        });

        const confirmedSubagentOutcome = (task: OrchestrationV2Subagent | undefined) => {
          if (
            task === undefined ||
            task.completedAt === null ||
            (task.status !== "completed" && task.status !== "failed" && task.status !== "cancelled")
          )
            return;
          return { status: task.status, completedAt: task.completedAt, result: task.result };
        };

        const discardBufferedSubagentStarts = (
          nativeThreadId: string,
          taskId: string,
          outcome: SDKMessage,
        ) =>
          Ref.update(wakeBuffers, (current) => {
            const entry = current.get(nativeThreadId);
            if (entry === undefined) return current;
            const outcomeIndex = entry.messages.indexOf(outcome);
            const messages = entry.messages.filter(
              (buffered, index) =>
                !(
                  (outcomeIndex === -1 || index < outcomeIndex) &&
                  buffered.type === "system" &&
                  (buffered.subtype === "task_started" || buffered.subtype === "task_progress") &&
                  buffered.task_id === taskId
                ),
            );
            return messages.length === entry.messages.length
              ? current
              : new Map(current).set(nativeThreadId, { ...entry, messages });
          });

        // Claude Code records the effort a subagent ran at only in its transcript.
        const findSubagentTranscriptDir = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          taskId: string,
        ) {
          const cwd = context.input.runtimePolicy.cwd;
          if (cwd === null) return undefined;
          const configured = adapterOptions.environment.CLAUDE_CONFIG_DIR?.trim();
          const configDir = configured
            ? path.resolve(cwd, configured)
            : adapterOptions.transcriptHome;
          const projectsDir = path.join(
            configDir ?? path.join(yield* HostProcess.HomeDirectory, ".claude"),
            "projects",
          );
          // Claude names the project folder after the resolved, possibly hashed, cwd; find the session instead.
          let found: string | undefined;
          for (const project of yield* fileSystem.readDirectoryEntries(projectsDir).pipe(
            Effect.map(directoryCandidateNames),
            Effect.orElseSucceed((): ReadonlyArray<string> => []),
          )) {
            const candidate = path.join(projectsDir, project, context.nativeThreadId, "subagents");
            if (
              yield* fileSystem
                .exists(path.join(candidate, `agent-${taskId}.jsonl`))
                .pipe(Effect.orElseSucceed(() => false))
            ) {
              found = candidate;
              break;
            }
          }
          return found === undefined ? undefined : { transcriptDir: found, configDir };
        });

        // Reads on from `from` until the first reply or the end of what is written; undefined when unreadable.
        const readSubagentTranscriptMetadata = Effect.fnUntraced(function* (
          located: { readonly transcriptDir: string; readonly configDir: string | undefined },
          taskId: string,
          from: {
            readonly cursor: WorkflowAgentTranscriptCursor;
            readonly metadata: WorkflowAgentMetadata;
          },
        ) {
          let { cursor, metadata } = from;
          while (metadata.messageId === undefined) {
            const next = yield* readWorkflowAgentTranscript({
              transcriptDir: located.transcriptDir,
              agentId: taskId,
              cursor,
              ...(located.configDir === undefined ? {} : { configDir: located.configDir }),
            }).pipe(Effect.option);
            if (Option.isNone(next)) return undefined;
            metadata = mergeWorkflowAgentMetadata(next.value.lines, metadata);
            const advanced = next.value.cursor.offset !== cursor.offset;
            cursor = next.value.cursor;
            if (!next.value.truncated || !advanced) break;
          }
          return { cursor, metadata };
        });

        const readSubagentTranscriptEffort = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          taskId: string,
          completed: boolean,
        ) {
          const located = yield* findSubagentTranscriptDir(context, taskId);
          if (located === undefined) return undefined;
          const first = yield* readSubagentTranscriptMetadata(located, taskId, {
            cursor: initialWorkflowAgentTranscriptCursor,
            metadata: {},
          });
          if (first === undefined) return undefined;
          // A completed subagent can settle before its first reply is flushed; wait out the flush once.
          if (!completed || first.metadata.messageId !== undefined) return first.metadata.effort;
          yield* Effect.sleep(WORKFLOW_MEMBER_TRANSCRIPT_FLUSH_MS);
          return (
            (yield* readSubagentTranscriptMetadata(located, taskId, first))?.metadata.effort ??
            first.metadata.effort
          );
        });

        const updateClaudeSubagentNode = Effect.fnUntraced(function* (input: {
          readonly context: ActiveClaudeTurnContext;
          readonly taskId: string;
          readonly toolUseId?: string;
          readonly prompt?: string;
          readonly title?: string;
          readonly model?: string;
          readonly effort?: string;
          readonly owner?: ActiveClaudeSubagent;
          readonly nativeTaskType?: string;
          readonly progress?: string;
          readonly workflowFrame?: unknown;
          readonly workflowName?: string;
          readonly workflowRunHandles?: OrchestrationV2WorkflowRunHandles;
          readonly result?: string | undefined;
          readonly status: Extract<
            OrchestrationV2ExecutionNode["status"],
            "running" | "completed" | "failed" | "cancelled"
          >;
          readonly reopen?: boolean;
          readonly nativeRunId?: string;
          readonly nativeOutcome?: Extract<
            SDKMessage,
            { readonly type: "system"; readonly subtype: "task_notification" }
          >;
          // The process that ran it exited, which confirms the outcome as a native one would.
          readonly processExited?: true;
          readonly onlyIfRunningInRun?: RunId | null;
          readonly background?: true;
          readonly forkedSkill?: true;
        }) {
          const registeredSubagent = (yield* Ref.get(sessionSubagentsByTaskId)).get(input.taskId);
          const existingSubagent =
            input.onlyIfRunningInRun !== undefined
              ? registeredSubagent
              : (input.context.subagentsByTaskId.get(input.taskId) ??
                (input.toolUseId === undefined
                  ? undefined
                  : input.context.subagentsByToolUseId.get(input.toolUseId)) ??
                registeredSubagent);
          if (existingSubagent === undefined && input.status !== "running") {
            return;
          }
          if (
            input.onlyIfRunningInRun !== undefined &&
            (existingSubagent?.task.status !== "running" ||
              existingSubagent.task.runId !== input.onlyIfRunningInRun)
          )
            return;
          // Only task_started may reopen a terminal task id on resume; late task_progress must not.
          const isReopen =
            input.reopen === true &&
            existingSubagent !== undefined &&
            existingSubagent.task.status !== "running" &&
            input.status === "running";
          if (
            existingSubagent !== undefined &&
            existingSubagent.task.status !== "running" &&
            input.status === "running" &&
            !isReopen
          ) {
            return;
          }
          // Resume task_started uses the SendMessage tool_use_id and sent message as its prompt.
          const resumeToolUseId =
            input.reopen === true &&
            existingSubagent !== undefined &&
            input.toolUseId !== undefined &&
            input.toolUseId !== existingSubagent.runToolUseId &&
            input.prompt !== undefined
              ? input.toolUseId
              : null;
          const lifecycleChanged =
            existingSubagent === undefined ||
            existingSubagent.task.status !== input.status ||
            (input.reopen === true && input.status === "running");

          const now = yield* DateTime.now;
          const nativeItemId = `task:${input.taskId}`;
          const derivedIds = claudeSubagentIds(input.context, input.taskId);
          const nodeId = existingSubagent?.task.id ?? derivedIds.nodeId;
          const childRootNodeId = existingSubagent?.childRootNodeId ?? derivedIds.childRootNodeId;
          const childThreadId = existingSubagent?.childThreadId ?? derivedIds.childThreadId;
          const turnItemOrdinal =
            existingSubagent?.turnItemOrdinal ??
            (yield* resolveItemOrdinal(input.context, `${nativeItemId}:subagent`));
          const priorTask =
            existingSubagent === undefined
              ? undefined
              : isReopen
                ? (({ progress: _staleProgress, ...rest }) => ({ ...rest, result: null }))(
                    existingSubagent.task,
                  )
                : existingSubagent.task;
          const workflow = mergeClaudeWorkflowProgress({
            previous: priorTask?.workflow,
            ...(input.workflowName === undefined ? {} : { name: input.workflowName }),
            ...(input.workflowRunHandles === undefined
              ? {}
              : { runHandles: input.workflowRunHandles }),
            // A Stop is evidence only about the lifecycle it was requested in.
            failedBeforeStop: isReopen
              ? undefined
              : failedBeforeWorkflowStop(input.taskId, input.status === "cancelled"),
            message: input.workflowFrame,
          });
          const workflowWithThreads =
            workflow === undefined
              ? undefined
              : withWorkflowMemberThreadIds(workflow, childThreadId);
          // Unstated effort stays unknown until the transcript reports it: a custom agent definition may override the owner's.
          // Read it before the settle: a run stops consuming events once its subagents settle.
          const effort =
            existingSubagent === undefined
              ? input.effort
              : (existingSubagent.effort ??
                input.effort ??
                (lifecycleChanged &&
                input.status !== "running" &&
                existingSubagent.task.modelSelection !== undefined &&
                (input.nativeTaskType ?? existingSubagent.nativeTaskType) !==
                  CLAUDE_WORKFLOW_TASK_TYPE
                  ? yield* readSubagentTranscriptEffort(
                      input.context,
                      input.taskId,
                      input.status === "completed",
                    )
                  : undefined));
          const model = input.model ?? priorTask?.model ?? null;
          // A nested task's row shows on the root thread, but only its owner waits on it.
          const background =
            input.background === true ||
            (yield* Ref.get(backgroundedSubagentTaskIds)).has(input.taskId) ||
            input.owner !== undefined ||
            (yield* isNestedSubagentTask(input.taskId)) ||
            (!isReopen && existingSubagent?.background === true);
          const forkedSkill =
            input.forkedSkill === true || (!isReopen && existingSubagent?.forkedSkill === true);
          const movesToCurrentRun =
            input.reopen === true && input.status === "running" && existingSubagent !== undefined;
          const task = {
            ...(priorTask ?? {
              id: nodeId,
              threadId: input.context.input.threadId,
              runId: input.context.input.runId,
              parentNodeId: input.owner?.task.id ?? input.context.input.rootNodeId,
              origin: "provider_native" as const,
              createdBy: "agent" as const,
              driver: CLAUDE_PROVIDER,
              providerInstanceId: input.context.input.modelSelection.instanceId,
              providerThreadId: null,
              childThreadId,
              nativeTaskRef: {
                driver: CLAUDE_PROVIDER,
                nativeId: input.taskId,
                strength: "strong" as const,
              },
              prompt: input.prompt ?? "",
              title: input.title ?? null,
              model: input.model ?? null,
              result: null,
              startedAt: now,
            }),
            status: input.status,
            ...(movesToCurrentRun ? { runId: input.context.input.runId } : {}),
            ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
            ...(input.title === undefined ? {} : { title: input.title }),
            model,
            ...(existingSubagent === undefined || existingSubagent.task.modelSelection !== undefined
              ? {
                  modelSelection: claudeSubagentModelSelection(
                    modelCatalog,
                    input.context.input.modelSelection.instanceId,
                    model || input.context.input.modelSelection.model,
                    effort,
                  ),
                }
              : {}),
            ...(input.progress === undefined ? {} : { progress: input.progress }),
            ...(workflowWithThreads === undefined ? {} : { workflow: workflowWithThreads }),
            ...(input.result === undefined ? {} : { result: input.result }),
            ...(isReopen ? { startedAt: now } : {}),
            completedAt: input.status === "running" ? null : (priorTask?.completedAt ?? now),
            updatedAt: now,
          } satisfies OrchestrationV2Subagent;
          const subagent = {
            task,
            nativeTaskType: input.nativeTaskType ?? existingSubagent?.nativeTaskType,
            confirmedOutcome:
              input.nativeOutcome !== undefined || input.processExited === true
                ? confirmedSubagentOutcome(task)
                : isReopen
                  ? undefined
                  : existingSubagent?.confirmedOutcome,
            rootNodeId: existingSubagent?.rootNodeId ?? input.context.input.rootNodeId,
            childThreadId,
            childRootNodeId,
            turnItemId: existingSubagent?.turnItemId ?? derivedIds.turnItemId,
            turnItemOrdinal,
            providerTurnId:
              existingSubagent === undefined || movesToCurrentRun
                ? input.context.providerTurnId
                : existingSubagent.providerTurnId,
            runToolUseId:
              existingSubagent === undefined
                ? (input.toolUseId ?? null)
                : (resumeToolUseId ?? existingSubagent.runToolUseId),
            childThread: existingSubagent?.childThread ?? null,
            effort,
            nextChildItemOrdinal: existingSubagent?.nextChildItemOrdinal ?? 100,
            resultNativeItemId:
              existingSubagent === undefined
                ? `${nativeItemId}:result`
                : isReopen && input.nativeRunId !== undefined
                  ? `${nativeItemId}:result:${input.nativeRunId}`
                  : existingSubagent.resultNativeItemId,
            resultItemOrdinal: isReopen ? null : (existingSubagent?.resultItemOrdinal ?? null),
            lastAssistantText:
              input.reopen === true ? null : (existingSubagent?.lastAssistantText ?? null),
            lastAssistantMessageId:
              input.reopen === true ? null : (existingSubagent?.lastAssistantMessageId ?? null),
            ...(background ? { background: true as const } : {}),
            ...(forkedSkill ? { forkedSkill: true as const } : {}),
          } satisfies ActiveClaudeSubagent;
          // Ingestion can terminalize after lookup; reopen only that generation to preserve newer results.
          const accepted = yield* Ref.modify(sessionSubagentsByTaskId, (current) => {
            const registered = current.get(input.taskId);
            if (
              (input.onlyIfRunningInRun !== undefined &&
                (registered?.task.status !== "running" ||
                  registered.task.runId !== input.onlyIfRunningInRun)) ||
              (registered !== undefined &&
                registered.task.status !== "running" &&
                input.status === "running" &&
                !(isReopen && registered === existingSubagent))
            ) {
              return [false, current] as const;
            }
            return [true, new Map(current).set(input.taskId, subagent)] as const;
          });
          if (!accepted) return;
          if (isReopen) workflowStops.delete(input.taskId);
          if (input.nativeOutcome !== undefined) appliedSubagentOutcomes.add(input.nativeOutcome);
          if (existingSubagent !== undefined && input.status !== "running") {
            const openCalls = [...subagentToolCalls.values()].filter(
              (toolCall) => toolCall.threadId === existingSubagent.childThreadId,
            );
            yield* endToolCalls({
              context: input.context,
              toolCalls: openCalls,
              status: input.status === "cancelled" ? "interrupted" : "failed",
              completedAt: yield* DateTime.now,
            });
            for (const toolCall of openCalls) {
              subagentToolCalls.delete(toolCall.nativeItemId);
            }
          }
          input.context.subagentsByTaskId.set(input.taskId, subagent);
          if (input.toolUseId !== undefined) {
            input.context.subagentsByToolUseId.set(input.toolUseId, subagent);
            const toolUseId = input.toolUseId;
            yield* Ref.update(sessionSubagentTaskIdsByToolUseId, (current) =>
              current.get(toolUseId) === input.taskId
                ? current
                : new Map(current).set(toolUseId, input.taskId),
            );
          }

          if (subagent.childThread === null) {
            const childThread = makeSubagentChildThread({
              parentThread: input.context.input.appThread,
              childThreadId,
              parentNodeId: nodeId,
              activeProviderThreadId: null,
              providerInstanceId: input.context.input.modelSelection.instanceId,
              modelSelection: task.modelSelection ?? input.context.input.modelSelection,
              title: subagentThreadTitle({
                parentTitle: input.context.input.appThread.title,
                prompt: task.prompt,
                title:
                  workflowWithThreads === undefined
                    ? task.title
                    : `Workflow · ${workflowWithThreads.name ?? task.title ?? "Untitled"}`,
                ordinal: input.context.subagentsByTaskId.size,
              }),
              now,
              createdBy: "agent",
              creationSource: "provider",
            });
            // Recovery cannot tell whether the child thread was already persisted.
            yield* emitProviderEvent({
              type: "app_thread.created",
              driver: CLAUDE_PROVIDER,
              appThread: childThread,
              ...(existingSubagent === undefined ? {} : { createOnly: true }),
            });
            subagent.childThread = childThread;
          }

          if (lifecycleChanged) {
            yield* emitProviderEvent({
              type: "node.updated",
              driver: CLAUDE_PROVIDER,
              node: {
                id: nodeId,
                threadId: task.threadId,
                runId: task.runId,
                parentNodeId: task.parentNodeId,
                rootNodeId: subagent.rootNodeId,
                kind: "subagent",
                status: input.status,
                countsForRun: false,
                providerThreadId: input.context.input.providerThread.id,
                providerTurnId: subagent.providerTurnId,
                nativeItemRef: {
                  driver: CLAUDE_PROVIDER,
                  nativeId: input.taskId,
                  strength: "strong",
                },
                runtimeRequestId: null,
                checkpointScopeId: null,
                startedAt: task.startedAt,
                completedAt: task.completedAt,
              },
            });
          }
          // Emit before child records so the resumed run can adopt the child thread.
          yield* emitProviderEvent({
            type: "subagent.updated",
            driver: CLAUDE_PROVIDER,
            subagent: task,
          });
          if (lifecycleChanged) {
            yield* emitProviderEvent({
              type: "node.updated",
              driver: CLAUDE_PROVIDER,
              node: {
                id: childRootNodeId,
                threadId: childThreadId,
                runId: null,
                parentNodeId: null,
                rootNodeId: childRootNodeId,
                kind: "root_turn",
                status: input.status,
                countsForRun: false,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: task.nativeTaskRef,
                runtimeRequestId: null,
                checkpointScopeId: null,
                startedAt: task.startedAt,
                completedAt: task.completedAt,
              },
            });
          }
          const promptNativeItemId =
            existingSubagent === undefined
              ? `${nativeItemId}:prompt`
              : resumeToolUseId === null
                ? null
                : `${nativeItemId}:prompt:${resumeToolUseId}`;
          if (promptNativeItemId !== null) {
            yield* emitSubagentConversationMessage({
              nativeItemId: promptNativeItemId,
              senderThreadId: input.context.input.threadId,
              threadId: childThreadId,
              rootNodeId: childRootNodeId,
              role: "user",
              text: task.prompt,
              // Workflow prompts are collapsed scripts; clients open with the plan. A brief must not be mistaken for a script.
              ...(existingSubagent === undefined
                ? { workflowScript: task.workflow !== undefined }
                : {}),
              ordinal: existingSubagent === undefined ? 100 : ++subagent.nextChildItemOrdinal,
              now,
            });
          }
          if (workflowWithThreads !== undefined) {
            yield* projectClaudeWorkflowMembers({
              coordinator: subagent,
              workflow: workflowWithThreads,
            });
            if ((yield* Ref.get(sessionSubagentsByTaskId)).get(input.taskId) !== subagent) return;
            if (task.status === "running") yield* followWorkflowMemberTranscripts(input.taskId);
          }
          // The card settling can end the parent run's ingestion, so the result lands first.
          const resultAlreadyShown =
            input.status === "completed" &&
            input.result !== undefined &&
            normalizeClaudeResultText(subagent.lastAssistantText ?? "") ===
              normalizeClaudeResultText(input.result);
          if (
            input.result !== undefined &&
            input.result.trim().length > 0 &&
            input.status !== "running" &&
            !resultAlreadyShown
          ) {
            const resultItemOrdinal = subagent.resultItemOrdinal ?? ++subagent.nextChildItemOrdinal;
            subagent.resultItemOrdinal = resultItemOrdinal;
            yield* emitSubagentConversationMessage({
              nativeItemId: subagent.resultNativeItemId,
              threadId: childThreadId,
              rootNodeId: childRootNodeId,
              role: "assistant",
              text: input.result,
              ordinal: resultItemOrdinal,
              now,
            });
          }
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CLAUDE_PROVIDER,
            turnItem: {
              id: subagent.turnItemId,
              threadId: task.threadId,
              runId: task.runId,
              nodeId: task.id,
              providerThreadId: input.context.input.providerThread.id,
              providerTurnId: subagent.providerTurnId,
              nativeItemRef: task.nativeTaskRef,
              parentItemId: null,
              ordinal: subagent.turnItemOrdinal,
              status: task.status,
              title: task.title,
              startedAt: task.startedAt,
              completedAt: task.completedAt,
              updatedAt: task.updatedAt,
              type: "subagent",
              subagentId: task.id,
              origin: task.origin,
              driver: task.driver,
              providerInstanceId: task.providerInstanceId,
              childThreadId: task.childThreadId,
              prompt: task.prompt,
              ...(task.progress === undefined ? {} : { progress: task.progress }),
              result: task.result,
              ...(subagent.background ? { background: true } : {}),
            },
          });

          if (input.nativeOutcome !== undefined && subagent.confirmedOutcome !== undefined) {
            const outcome = subagentStopOutcomes.get(input.taskId);
            if (outcome !== undefined) yield* Deferred.succeed(outcome, subagent.confirmedOutcome);
          }
        });

        // Claude Code writes a subagent's effort with its first reply. When the launch named none,
        // follow the transcript to that reply so a running subagent shows its effort before it settles.
        const followingSubagentEfforts = new Set<string>();
        const followSubagentTranscriptEffort = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          taskId: string,
        ) {
          const subagent = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
          if (
            subagent === undefined ||
            subagent.task.status !== "running" ||
            subagent.effort !== undefined ||
            subagent.task.modelSelection === undefined ||
            subagent.nativeTaskType === CLAUDE_WORKFLOW_TASK_TYPE ||
            followingSubagentEfforts.has(taskId)
          ) {
            return;
          }
          followingSubagentEfforts.add(taskId);
          const follow = Effect.gen(function* () {
            let located: Effect.Success<ReturnType<typeof findSubagentTranscriptDir>>;
            let read: {
              readonly cursor: WorkflowAgentTranscriptCursor;
              readonly metadata: WorkflowAgentMetadata;
            } = { cursor: initialWorkflowAgentTranscriptCursor, metadata: {} };
            for (let attempt = 0; read.metadata.messageId === undefined; attempt++) {
              if (attempt > 0) yield* Effect.sleep(CLAUDE_SUBAGENT_TRANSCRIPT_POLL);
              // A settle reads the transcript itself.
              const current = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
              if (
                current?.task.status !== "running" ||
                current.task.runId !== subagent.task.runId
              ) {
                return;
              }
              located ??= yield* findSubagentTranscriptDir(context, taskId);
              if (located === undefined) {
                if (attempt + 1 >= CLAUDE_SUBAGENT_TRANSCRIPT_LOCATE_ATTEMPTS) return;
                continue;
              }
              const next = yield* readSubagentTranscriptMetadata(located, taskId, read);
              if (next === undefined) return;
              read = next;
            }
            const effort = read.metadata.effort;
            if (effort === undefined) return;
            yield* sdkMessageLock.withPermits(1)(
              updateClaudeSubagentNode({
                context,
                taskId,
                effort,
                status: "running",
                onlyIfRunningInRun: subagent.task.runId,
              }),
            );
          });
          yield* follow.pipe(
            Effect.ensuring(Effect.sync(() => followingSubagentEfforts.delete(taskId))),
            Effect.forkIn(sessionScope),
          );
        });

        const emitClaudePlanProjection = Effect.fnUntraced(function* (input: {
          readonly context: ActiveClaudeTurnContext;
          readonly nativeItemId: string;
          readonly kind: "todo_list" | "proposed_plan";
          readonly steps?: ReadonlyArray<OrchestrationV2PlanStep>;
          readonly markdown?: string;
        }) {
          const updatedAt = yield* DateTime.now;
          const projectionNativeItemId = `${input.kind}:${input.nativeItemId}`;
          const existingPlanId = input.context.planIds.get(projectionNativeItemId);
          const planId =
            existingPlanId ??
            (yield* idAllocator.allocate.plan({
              threadId: input.context.input.threadId,
              runId: input.context.input.runId,
              driver: CLAUDE_PROVIDER,
            }));
          input.context.planIds.set(projectionNativeItemId, planId);
          const nodeId = idAllocator.derive.nodeFromProviderItem({
            driver: CLAUDE_PROVIDER,
            nativeItemId: projectionNativeItemId,
          });
          const nativeItemRef = {
            driver: CLAUDE_PROVIDER,
            nativeId: input.nativeItemId,
            strength: "strong" as const,
          };
          const ordinal = yield* resolveItemOrdinal(input.context, projectionNativeItemId);
          const steps = [...(input.steps ?? [])];
          const todoStatus = steps.every((step) => step.status === "completed")
            ? "completed"
            : "active";
          const plan: OrchestrationV2PlanArtifact =
            input.kind === "todo_list"
              ? {
                  id: planId,
                  threadId: input.context.input.threadId,
                  runId: input.context.input.runId,
                  nodeId,
                  kind: "todo_list",
                  status: todoStatus,
                  steps,
                }
              : {
                  id: planId,
                  threadId: input.context.input.threadId,
                  runId: input.context.input.runId,
                  nodeId,
                  kind: "proposed_plan",
                  status: "active",
                  markdown: input.markdown ?? "",
                };
          const node: OrchestrationV2ExecutionNode = {
            id: nodeId,
            threadId: input.context.input.threadId,
            runId: input.context.input.runId,
            parentNodeId: input.context.input.rootNodeId,
            rootNodeId: input.context.input.rootNodeId,
            kind: input.kind === "todo_list" ? "todo_list" : "plan",
            status: "completed",
            countsForRun: false,
            providerThreadId: input.context.input.providerThread.id,
            providerTurnId: input.context.providerTurnId,
            nativeItemRef,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: updatedAt,
            completedAt: updatedAt,
          };
          const common = {
            id: idAllocator.derive.turnItemFromProviderItem({
              driver: CLAUDE_PROVIDER,
              nativeItemId: projectionNativeItemId,
            }),
            threadId: input.context.input.threadId,
            runId: input.context.input.runId,
            nodeId,
            providerThreadId: input.context.input.providerThread.id,
            providerTurnId: input.context.providerTurnId,
            nativeItemRef,
            parentItemId: null,
            ordinal,
            status: "completed" as const,
            title: null,
            startedAt: updatedAt,
            completedAt: updatedAt,
            updatedAt,
          };
          const turnItem: OrchestrationV2TurnItem =
            input.kind === "todo_list"
              ? { ...common, type: "todo_list", planId, steps }
              : {
                  ...common,
                  type: "proposed_plan",
                  planId,
                  markdown: input.markdown ?? "",
                  streaming: false,
                };
          const latestPlanKey = `${input.context.input.threadId}:${input.kind}`;
          const previousPlan = (yield* Ref.get(latestPlanByKind)).get(latestPlanKey);
          yield* Effect.all(
            [
              ...(previousPlan === undefined ||
              previousPlan.id === plan.id ||
              (previousPlan.kind !== "todo_list" && previousPlan.status === "completed")
                ? []
                : [
                    emitProviderEvent({
                      type: "plan.updated" as const,
                      driver: CLAUDE_PROVIDER,
                      plan: { ...previousPlan, status: "superseded" as const },
                    }),
                  ]),
              emitProviderEvent({ type: "node.updated", driver: CLAUDE_PROVIDER, node }),
              emitProviderEvent({ type: "plan.updated", driver: CLAUDE_PROVIDER, plan }),
              emitProviderEvent({ type: "turn_item.updated", driver: CLAUDE_PROVIDER, turnItem }),
            ],
            { concurrency: 1 },
          );
          yield* Ref.update(latestPlanByKind, (current) => {
            const updated = new Map(current);
            updated.set(latestPlanKey, plan);
            return updated;
          });
        });

        const resolveSubagentByToolUseId = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          toolUseId: string,
        ) {
          const taskId = (yield* Ref.get(sessionSubagentTaskIdsByToolUseId)).get(toolUseId);
          const registered =
            taskId === undefined
              ? undefined
              : (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
          return registered ?? context.subagentsByToolUseId.get(toolUseId);
        });

        const findToolCall = (context: ActiveClaudeTurnContext, nativeItemId: string) =>
          context.toolCalls.get(nativeItemId) ?? subagentToolCalls.get(nativeItemId);
        const toolCallsFor = (context: ActiveClaudeTurnContext, toolCall: ActiveClaudeToolCall) =>
          toolCall.runId === null ? subagentToolCalls : context.toolCalls;

        const ensureToolCallStarted = Effect.fnUntraced(function* (input: {
          readonly context: ActiveClaudeTurnContext;
          readonly nativeItemId: string;
          readonly toolName: string;
          readonly toolInput: ClaudeNativeToolInput;
          readonly parentToolUseId: string | null;
          readonly presentation?: ClaudeToolPresentation | undefined;
        }) {
          const existing = findToolCall(input.context, input.nativeItemId);
          if (existing !== undefined) {
            // Permission callbacks can start calls before assistant frames provide their display name and icon.
            if (input.presentation === undefined || existing.presentation !== undefined) {
              return existing;
            }
            const presented = { ...existing, presentation: input.presentation };
            toolCallsFor(input.context, presented).set(input.nativeItemId, presented);
            const updatedAt = yield* DateTime.now;
            yield* emitToolCallArtifacts(
              buildToolCallArtifacts({
                context: input.context,
                nativeItemId: presented.nativeItemId,
                toolName: presented.toolName,
                classification: presented.classification,
                toolInput: presented.input,
                threadId: presented.threadId,
                runId: presented.runId,
                rootNodeId: presented.rootNodeId,
                parentNodeId: presented.parentNodeId,
                ordinal: presented.ordinal,
                output: NO_CLAUDE_NATIVE_TOOL_OUTPUT,
                status: "running",
                startedAt: presented.startedAt,
                updatedAt,
                presentation: input.presentation,
              }),
            );
            return presented;
          }
          const subagent =
            input.parentToolUseId === null
              ? undefined
              : yield* resolveSubagentByToolUseId(input.context, input.parentToolUseId);
          const call = {
            nativeItemId: input.nativeItemId,
            toolName: input.toolName,
            toolInput: input.toolInput,
            presentation: input.presentation,
            startedAt: yield* DateTime.now,
          };
          if (subagent !== undefined) {
            return yield* startSubagentToolCall(subagentProjectionTarget(subagent), call);
          }
          return yield* startToolCall({
            ...call,
            context: input.context,
            threadId: input.context.input.threadId,
            runId: input.context.input.runId,
            rootNodeId: input.context.input.rootNodeId,
            ordinal: yield* resolveItemOrdinal(input.context, input.nativeItemId),
            registry: input.context.toolCalls,
          });
        });

        const startToolCall = Effect.fnUntraced(function* (input: {
          readonly context: ActiveClaudeTurnContext | null;
          readonly nativeItemId: string;
          readonly toolName: string;
          readonly toolInput: ClaudeNativeToolInput;
          readonly presentation: ClaudeToolPresentation | undefined;
          readonly threadId: ThreadId;
          readonly runId: ProviderAdapter.ProviderAdapterTurnInput["runId"] | null;
          readonly rootNodeId: OrchestrationV2ExecutionNode["id"];
          readonly ordinal: number;
          readonly startedAt: DateTime.Utc;
          readonly registry: Map<string, ActiveClaudeToolCall>;
        }) {
          const toolCall: ActiveClaudeToolCall = {
            nativeItemId: input.nativeItemId,
            toolName: input.toolName,
            classification: classifyClaudeNativeTool(input.toolName),
            input: input.toolInput,
            threadId: input.threadId,
            runId: input.runId,
            rootNodeId: input.rootNodeId,
            parentNodeId: input.rootNodeId,
            ordinal: input.ordinal,
            startedAt: input.startedAt,
            ...(input.presentation === undefined ? {} : { presentation: input.presentation }),
          };
          input.registry.set(input.nativeItemId, toolCall);
          yield* emitToolCallArtifacts(
            buildToolCallArtifacts({
              context: input.context,
              nativeItemId: toolCall.nativeItemId,
              toolName: toolCall.toolName,
              classification: toolCall.classification,
              toolInput: toolCall.input,
              threadId: toolCall.threadId,
              runId: toolCall.runId,
              rootNodeId: toolCall.rootNodeId,
              parentNodeId: toolCall.parentNodeId,
              ordinal: toolCall.ordinal,
              output: NO_CLAUDE_NATIVE_TOOL_OUTPUT,
              status: "running",
              startedAt: toolCall.startedAt,
              updatedAt: toolCall.startedAt,
              presentation: input.presentation,
            }),
          );
          return toolCall;
        });

        const subagentProjectionTarget = (
          subagent: ActiveClaudeSubagent,
        ): ClaudeSubagentProjectionTarget => ({
          sessionThreadId: subagent.task.threadId,
          childThreadId: subagent.childThreadId,
          childRootNodeId: subagent.childRootNodeId,
          nextOrdinal: () => ++subagent.nextChildItemOrdinal,
          toolCalls: subagentToolCalls,
        });

        const startSubagentToolCall = (
          target: ClaudeSubagentProjectionTarget,
          call: {
            readonly nativeItemId: string;
            readonly toolName: string;
            readonly toolInput: ClaudeNativeToolInput;
            readonly presentation: ClaudeToolPresentation | undefined;
            readonly startedAt: DateTime.Utc;
          },
        ) =>
          startToolCall({
            ...call,
            context: null,
            threadId: target.childThreadId,
            runId: null,
            rootNodeId: target.childRootNodeId,
            ordinal: target.nextOrdinal(),
            registry: target.toolCalls,
          });

        const liveQueryForThread = Effect.fn("ClaudeAdapter.liveQueryForThread")(function* (
          providerThread: OrchestrationV2ProviderThread,
        ) {
          const liveQuery = yield* Ref.get(queryContext);
          const nativeId = providerThread.nativeThreadRef?.nativeId;
          if (
            liveQuery === null ||
            liveQuery.stopping ||
            nativeId == null ||
            liveQuery.nativeThreadId !== resolveAdoptedNativeThreadId(nativeId)
          ) {
            return yield* new ProviderAdapter.ProviderAdapterSessionStoppedError({
              driver: CLAUDE_PROVIDER,
            });
          }
          return liveQuery;
        });
        /** Claude reports a server that needs a sign-in only in its status, which settles after start. */
        const reportMcpStartupFailures = Effect.fn("ClaudeAdapter.reportMcpStartupFailures")(
          function* (liveQuery: ClaudeLiveQueryContext, context: ActiveClaudeTurnContext) {
            if (!liveQuery.checkMcpStartup) return;
            const statuses = yield* liveQuery.query.mcpServerStatus.pipe(
              Effect.timeoutOrElse({
                duration: "2 seconds",
                orElse: () => Effect.succeed<ReadonlyArray<ClaudeMcpServerStatus>>([]),
              }),
              Effect.orElseSucceed((): ReadonlyArray<ClaudeMcpServerStatus> => []),
            );
            // Onicode's own servers (main HTTP server and active stdio drivers like `computer`) are
            // managed by Onicode, not removable agent servers.
            const session = yield* mcpSessions.read(context.input.threadId);
            const ownServers = new Set([
              ONICODE_CLAUDE_MCP_SERVER,
              ...McpProviderSession.ownMcpServerNames(session),
            ]);
            const userStatuses = statuses.filter((status) => !ownServers.has(status.name));
            liveQuery.checkMcpStartup = userStatuses.some((status) => status.status === "pending");
            for (const status of userStatuses) {
              if (status.scope === "claudeai") continue;
              if (status.status === "connected") {
                yield* mcpSessions.reportStartup(
                  context.input.threadId,
                  adapterOptions.instanceId,
                  status.name,
                  null,
                );
                continue;
              }
              if (status.status !== "needs-auth" && status.status !== "failed") continue;
              const threadId = context.input.threadId;
              const signIn = status.status === "needs-auth";
              yield* mcpSessions.reportStartup(threadId, adapterOptions.instanceId, status.name, {
                canDisable: true,
                ...(signIn
                  ? { signIn: { threadId, providerThreadId: context.input.providerThread.id } }
                  : {}),
              });
            }
          },
        );

        // Session views never start a CLI; a thread whose process is gone reports no session.
        const liveSessionContext = Effect.fn("ClaudeAdapter.liveSessionContext")(function* (
          providerThread: OrchestrationV2ProviderThread,
        ) {
          return yield* liveQueryForThread(providerThread);
        });
        const liveSessionQuery = (providerThread: OrchestrationV2ProviderThread) =>
          liveSessionContext(providerThread).pipe(Effect.map((liveQuery) => liveQuery.query));
        const sessionProtocolError = (detail: string) => (cause: unknown) =>
          new ProviderAdapter.ProviderAdapterProtocolError({
            driver: CLAUDE_PROVIDER,
            detail,
            cause,
          });
        const runPluginCommand = Effect.fn("ClaudeAdapter.runPluginCommand")(function* (
          args: ReadonlyArray<string>,
          cwd: string | null,
        ) {
          const { binaryPath } = adapterOptions.settings;
          const environment = adapterOptions.environment;
          const spawnCommand = yield* resolveSpawnCommand(binaryPath, args, { env: environment });
          return yield* spawnAndCollect(
            binaryPath,
            ChildProcess.make(spawnCommand.command, spawnCommand.args, {
              env: environment,
              shell: spawnCommand.shell,
              ...(cwd === null ? {} : { cwd }),
            }),
          ).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.timeout("3 minutes"),
            Effect.mapError(sessionProtocolError("Claude Code's plugin command could not run.")),
          );
        });
        // A local control request; the bound keeps a stuck CLI from holding the turn's completion.
        const measureContextLimits = Effect.fnUntraced(function* (
          liveQuery: ClaudeLiveQueryContext,
        ) {
          const limitsKey = liveQuery.selection.contextLimitsKey;
          const measured = measuredContextLimits.get(liveQuery.query) ?? new Set<string>();
          if (measured.has(limitsKey)) return false;
          measured.add(limitsKey);
          measuredContextLimits.set(liveQuery.query, measured);
          const usage = yield* liveQuery.query.getContextUsage.pipe(
            Effect.timeout("2 seconds"),
            Effect.asSome,
            Effect.catchCause(() => Effect.succeedNone),
          );
          return Option.isSome(usage) && recordContextLimits(limitsKey, usage.value);
        });
        const sessionRequestFailed = (detail: string) => (cause: ClaudeAgentSdkQueryRunnerError) =>
          new ProviderAdapter.ProviderAdapterProtocolError({
            driver: CLAUDE_PROVIDER,
            detail,
            cause,
          });

        const settleToolCall = Effect.fnUntraced(function* (input: {
          readonly context: ActiveClaudeTurnContext | null;
          readonly toolCall: ActiveClaudeToolCall;
          readonly registry: Map<string, ActiveClaudeToolCall>;
          readonly message: SDKMessage;
          readonly toolResult: ClaudeToolResultContentBlock;
          readonly output: ClaudeNativeToolOutput;
          readonly completedAt: DateTime.Utc;
          readonly stopped?: boolean;
          readonly runCodeEnvelope?: McpProviderSessions.RunCodeItemEnvelope | undefined;
        }) {
          const { toolCall } = input;
          const toolNonExecutionKind = claudeToolNonExecutionKind(
            input.message,
            input.toolResult.tool_use_id,
          );
          // Stop denial metadata distinguishes cancelled work from a real error
          // that happens to arrive after the turn was interrupted.
          const stopped =
            input.stopped === true ||
            (toolNonExecutionKind === "user-rejected" &&
              input.context !== null &&
              (yield* Ref.get(interruptedTurns)).has(input.context.providerTurnId));
          yield* stopTaskOutputTail(toolCall.nativeItemId);
          const isRunCode =
            toolCall.toolName === CLAUDE_RUN_CODE_TOOL ||
            resolveOniMcpToolId(toolCall.toolName.replace(/^mcp__claude_ai_/u, "mcp__")) ===
              RUN_CODE_TOOL_NAME;
          const runCodeStatus = isRunCode
            ? (runCodeItemStatus(claudeNativeToolOutputValue(input.output)) ??
              runCodeItemStatus(input.runCodeEnvelope))
            : undefined;
          const status =
            toolNonExecutionKind === "cancelled" || toolNonExecutionKind === "interrupted"
              ? toolNonExecutionKind
              : isClaudeToolResultError(input.toolResult)
                ? stopped || runCodeStatus === "interrupted"
                  ? "interrupted"
                  : "failed"
                : runCodeStatus === "failed" && stopped
                  ? "interrupted"
                  : (runCodeStatus ?? "completed");
          yield* emitToolCallArtifacts(
            buildToolCallArtifacts({
              context: input.context,
              nativeItemId: toolCall.nativeItemId,
              toolName: toolCall.toolName,
              classification: toolCall.classification,
              toolInput: toolCall.input,
              threadId: toolCall.threadId,
              runId: toolCall.runId,
              rootNodeId: toolCall.rootNodeId,
              parentNodeId: toolCall.parentNodeId,
              ordinal: toolCall.ordinal,
              output: input.output,
              status,
              ...(toolNonExecutionKind === undefined ? {} : { toolNonExecutionKind }),
              startedAt: toolCall.startedAt,
              updatedAt: input.completedAt,
              presentation: toolCall.presentation,
            }),
          );
          if (
            isRunCode &&
            (status === "completed" || status === "failed" || status === "interrupted")
          ) {
            yield* FeatureMetrics.count(FeatureMetrics.codeModeItemStatus, {
              provider: FeatureMetrics.providerKind(CLAUDE_PROVIDER),
              status,
            });
          }
          input.registry.delete(toolCall.nativeItemId);
        });

        const emitSubagentThinking = Effect.fnUntraced(function* (
          target: ClaudeSubagentProjectionTarget,
          message: SDKAssistantMessage,
          at: DateTime.Utc,
        ) {
          const thinking = message.message.content.flatMap((block) =>
            block.type === "thinking" && block.thinking.trim().length > 0 ? [block.thinking] : [],
          );
          for (const [index, text] of thinking.entries()) {
            const nativeItemId = `${message.uuid}:thinking:${index}`;
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CLAUDE_PROVIDER,
              turnItem: {
                id: idAllocator.derive.turnItemFromProviderItem({
                  driver: CLAUDE_PROVIDER,
                  nativeItemId,
                }),
                threadId: target.childThreadId,
                runId: null,
                nodeId: target.childRootNodeId,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: {
                  driver: CLAUDE_PROVIDER,
                  nativeId: nativeItemId,
                  strength: "strong",
                },
                parentItemId: null,
                ordinal: target.nextOrdinal(),
                type: "reasoning",
                title: "Thinking",
                text,
                streaming: false,
                status: "completed",
                startedAt: at,
                completedAt: at,
                updatedAt: at,
              },
            });
          }
        });

        const projectSubagentTranscriptLine = Effect.fnUntraced(function* (
          target: ClaudeSubagentProjectionTarget,
          line: unknown,
        ) {
          if (!isClaudeTranscriptConversationLine(line)) return false;
          const at =
            Option.getOrUndefined(DateTime.make(text(field(line, "timestamp")) ?? "")) ??
            (yield* DateTime.now);
          const toolUses = claudeToolUseBlocksFromAssistantMessage(line);
          const ownServers =
            toolUses.length === 0
              ? []
              : McpProviderSession.ownMcpServerNames(
                  yield* mcpSessions.read(target.sessionThreadId),
                );
          const presentations = claudeToolPresentationsFromAssistantMessage(line, ownServers);
          for (const toolUse of toolUses) {
            if (target.toolCalls.has(toolUse.id)) continue;
            yield* startSubagentToolCall(target, {
              nativeItemId: toolUse.id,
              toolName: toolUse.name,
              toolInput: claudeNativeToolInputFromUnknown(toolUse.input),
              presentation:
                presentations.get(toolUse.id) ??
                mcpToolPresentation({
                  toolName: toolUse.name.replace(/^mcp__claude_ai_/u, "mcp__"),
                  ownServers,
                }),
              startedAt: at,
            });
          }
          for (const { toolResult, output } of claudeToolResultEntriesFromMessage(line)) {
            const toolCall =
              target.toolCalls.get(toolResult.tool_use_id) ??
              (yield* startSubagentToolCall(target, {
                nativeItemId: toolResult.tool_use_id,
                toolName: toolNameFromClaudeToolResult(toolResult),
                toolInput: EMPTY_CLAUDE_NATIVE_TOOL_INPUT,
                presentation: undefined,
                startedAt: at,
              }));
            yield* settleToolCall({
              context: null,
              toolCall,
              registry: target.toolCalls,
              message: line,
              toolResult,
              output,
              completedAt: at,
              // A denial written before Stop (a declined approval) is not the Stop's.
              stopped:
                target.stopRequestedAt !== undefined &&
                field(line, "toolDenialKind") !== undefined &&
                DateTime.toEpochMillis(at) >= target.stopRequestedAt,
            });
          }
          if (line.type !== "assistant") return false;
          yield* emitSubagentThinking(target, line, at);
          const assistantText = textFromClaudeContent(line.message.content);
          if (assistantText.length === 0) return false;
          yield* emitSubagentConversationMessage({
            nativeItemId: line.uuid,
            threadId: target.childThreadId,
            rootNodeId: target.childRootNodeId,
            role: "assistant",
            text: assistantText,
            ordinal: target.nextOrdinal(),
            now: at,
          });
          return true;
        });

        const followForkedSkillTranscript = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          taskId: string,
          shownUuids: Set<string>,
          finish: Deferred.Deferred<void>,
        ) {
          let located: Effect.Success<ReturnType<typeof findSubagentTranscriptDir>>;
          let cursor = initialWorkflowAgentTranscriptCursor;
          let turnEnded = false;
          const drain = Effect.fnUntraced(function* () {
            if (located === undefined) return;
            const { transcriptDir, configDir } = located;
            for (let drained = false; !drained;) {
              const read = yield* readWorkflowAgentTranscript({
                transcriptDir,
                agentId: taskId,
                cursor,
                ...(configDir === undefined ? {} : { configDir }),
              }).pipe(Effect.option);
              if (Option.isNone(read)) break;
              const advanced = read.value.cursor.offset !== cursor.offset;
              cursor = read.value.cursor;
              // Stopping mid-line would leave a shown line unmarked and repeat it from the stream.
              yield* Effect.uninterruptible(
                Effect.gen(function* () {
                  for (const line of read.value.lines) {
                    const subagent = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
                    const uuid = text(field(line, "uuid"));
                    if (subagent === undefined || uuid === undefined || shownUuids.has(uuid)) {
                      continue;
                    }
                    if (
                      (yield* projectSubagentTranscriptLine(
                        subagentProjectionTarget(subagent),
                        line,
                      )) &&
                      isClaudeTranscriptConversationLine(line) &&
                      line.type === "assistant"
                    ) {
                      const messageId =
                        typeof line.message.id === "string" ? line.message.id : null;
                      const reply = textFromClaudeContent(line.message.content);
                      subagent.lastAssistantText =
                        messageId !== null && messageId === subagent.lastAssistantMessageId
                          ? `${subagent.lastAssistantText ?? ""}\n${reply}`
                          : reply;
                      subagent.lastAssistantMessageId = messageId;
                    }
                    shownUuids.add(uuid);
                    turnEnded = isClaudeTranscriptTurnEnd(line);
                  }
                }),
              );
              drained = !read.value.truncated || !advanced;
            }
          });
          while (true) {
            const finishing = yield* Deferred.await(finish).pipe(
              Effect.as(true),
              Effect.timeoutOrElse({
                duration: CLAUDE_FORKED_SKILL_TRANSCRIPT_POLL,
                orElse: () => Effect.succeed(false),
              }),
            );
            if ((yield* Ref.get(sessionSubagentsByTaskId)).get(taskId)?.task.status !== "running") {
              return;
            }
            located ??= yield* findSubagentTranscriptDir(context, taskId);
            yield* drain();
            if (!finishing) continue;
            // The fork's report is only in its transcript (the stream never sends it) and can land
            // just after the task_notification.
            if (located !== undefined && !turnEnded) {
              yield* Effect.sleep(WORKFLOW_MEMBER_TRANSCRIPT_FLUSH_MS);
              yield* drain();
            }
            return;
          }
        });

        const buildApprovalRequestArtifacts = Effect.fnUntraced(function* (input: {
          readonly context: ActiveClaudeTurnContext;
          readonly nativeItemId: string;
          readonly nativeRequestId: string;
          readonly parentNodeId?: OrchestrationV2ExecutionNode["id"];
          readonly requestKind: OrchestrationV2RuntimeRequest["kind"];
          readonly prompt?: string;
          readonly appName?: string;
          readonly pushHooks?: ProviderApprovalPushHooks | undefined;
          readonly codeMode?: CodeModeCard;
          readonly pushHooksByCwd?: Readonly<Record<string, ProviderApprovalPushHooks>>;
          readonly options?: ReadonlyArray<ProviderApprovalOption>;
          readonly presentation?: ReturnType<typeof claudeApprovalPresentation>;

          readonly questions?: ReadonlyArray<OrchestrationV2UserInputQuestion>;
        }) {
          const createdAt = yield* DateTime.now;
          const requestId = yield* idAllocator.allocate.runtimeRequest({
            driver: CLAUDE_PROVIDER,
            providerTurnId: input.context.providerTurnId,
            nativeRequestId: input.nativeRequestId,
          });
          const nodeId = idAllocator.derive.approvalNode({ requestId });
          const providerSessionId = input.context.input.providerThread.providerSessionId;
          if (providerSessionId === null) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver: CLAUDE_PROVIDER,
              detail: `Provider thread ${input.context.input.providerThread.id} is missing a provider session id.`,
            });
          }
          const ordinal = yield* resolveItemOrdinal(
            input.context,
            `${input.nativeItemId}:approval:${input.nativeRequestId}`,
          );
          const nativeItemRef = {
            driver: CLAUDE_PROVIDER,
            nativeId: input.nativeRequestId,
            strength: "strong" as const,
          };
          const node: OrchestrationV2ExecutionNode = {
            id: nodeId,
            threadId: input.context.input.threadId,
            runId: input.context.input.runId,
            parentNodeId:
              input.parentNodeId ??
              idAllocator.derive.nodeFromProviderItem({
                driver: CLAUDE_PROVIDER,
                nativeItemId: input.nativeItemId,
              }),
            rootNodeId: input.context.input.rootNodeId,
            kind: input.questions === undefined ? "approval_request" : "user_input_request",
            status: "waiting",
            countsForRun: false,
            providerThreadId: input.context.input.providerThread.id,
            providerTurnId: input.context.providerTurnId,
            nativeItemRef,
            runtimeRequestId: requestId,
            checkpointScopeId: null,
            startedAt: createdAt,
            completedAt: null,
          };
          const request: OrchestrationV2RuntimeRequest = {
            id: requestId,
            nodeId,
            providerTurnId: input.context.providerTurnId,
            nativeRequestRef: {
              driver: CLAUDE_PROVIDER,
              nativeId: input.nativeRequestId,
              strength: "strong",
            },
            kind: input.requestKind,
            status: "pending",
            responseCapability: {
              type: "live",
              providerSessionId,
              ...(input.questions === undefined && input.requestKind !== "mcp-elicitation"
                ? { supportsFeedback: true }
                : {}),
            },
            createdAt,
            resolvedAt: null,
          };
          const turnItem: OrchestrationV2TurnItem = {
            id: idAllocator.derive.approvalTurnItem({ requestId }),
            threadId: input.context.input.threadId,
            runId: input.context.input.runId,
            nodeId,
            providerThreadId: input.context.input.providerThread.id,
            providerTurnId: input.context.providerTurnId,
            nativeItemRef,
            parentItemId: null,
            ordinal,
            status: "waiting",
            title: null,
            startedAt: createdAt,
            completedAt: null,
            updatedAt: createdAt,
            ...(input.questions === undefined
              ? {
                  type: "approval_request" as const,
                  requestId,
                  requestKind: input.requestKind as ProviderRequestKind,
                  ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
                  ...(input.appName === undefined ? {} : { appName: input.appName }),
                  ...(input.pushHooks === undefined ? {} : { pushHooks: input.pushHooks }),
                  ...(input.codeMode === undefined ? {} : { codeMode: input.codeMode }),
                  ...(input.pushHooksByCwd === undefined
                    ? {}
                    : { pushHooksByCwd: { ...input.pushHooksByCwd } }),
                  ...(input.options === undefined ? {} : { options: input.options }),
                  ...input.presentation,
                }
              : {
                  type: "user_input_request" as const,
                  requestId,
                  questions: [...input.questions],
                }),
          };
          return { node, request, turnItem };
        });

        // Claude withdraws a permission request it no longer needs, for example
        // when a PermissionRequest hook answered it. Close the request and its
        // card, which would otherwise wait for an answer nothing reads.
        const cancelWithdrawnRequest = Effect.fnUntraced(function* (
          artifacts: Effect.Success<ReturnType<typeof buildApprovalRequestArtifacts>>,
        ) {
          const now = yield* DateTime.now;
          yield* Effect.all(
            [
              emitProviderEvent({
                type: "runtime_request.updated",
                driver: CLAUDE_PROVIDER,
                runtimeRequest: { ...artifacts.request, status: "cancelled", resolvedAt: now },
              }),
              emitProviderEvent({
                type: "node.updated",
                driver: CLAUDE_PROVIDER,
                node: { ...artifacts.node, status: "cancelled", completedAt: now },
              }),
              emitProviderEvent({
                type: "turn_item.updated",
                driver: CLAUDE_PROVIDER,
                turnItem: {
                  ...artifacts.turnItem,
                  status: "cancelled",
                  completedAt: now,
                  updatedAt: now,
                },
              }),
            ],
            { concurrency: 1 },
          );
        });

        const ensureReasoningBlock = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          itemId: string,
        ) {
          if (!context.reasoning.blocks.has(itemId)) {
            context.reasoning.blocks.set(itemId, {
              startedAt: yield* DateTime.now,
              ordinal: yield* resolveItemOrdinal(context, itemId),
              text: "",
            });
          }
        });
        const reasoningDeltas = yield* makeProviderTextDeltaCoalescer({
          flushIntervalMs: 50,
          emit:
            /* Provider events include streaming deltas; avoid a span for each update. */
            Effect.fnUntraced(function* (update) {
              const context = yield* Ref.get(activeTurn);
              if (context === null || context.nativeTurnId !== update.turnId) return;
              const block = context.reasoning.blocks.get(update.itemId);
              if (block === undefined || update.text.length === 0) return;
              block.text = update.text;
              const now = yield* DateTime.now;
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver: CLAUDE_PROVIDER,
                turnItem: {
                  id: idAllocator.derive.turnItemFromProviderItem({
                    driver: CLAUDE_PROVIDER,
                    nativeItemId: update.itemId,
                  }),
                  threadId: context.input.threadId,
                  runId: context.input.runId,
                  nodeId: context.input.rootNodeId,
                  providerThreadId: context.input.providerThread.id,
                  providerTurnId: context.providerTurnId,
                  nativeItemRef: {
                    driver: CLAUDE_PROVIDER,
                    nativeId: update.itemId,
                    strength: "strong",
                  },
                  parentItemId: null,
                  ordinal: block.ordinal,
                  type: "reasoning",
                  title: "Thinking",
                  text: update.text,
                  streaming: !update.completed,
                  status: !update.completed
                    ? "running"
                    : context.reasoning.cutOff === true
                      ? "interrupted"
                      : "completed",
                  startedAt: block.startedAt,
                  completedAt: update.completed ? now : null,
                  updatedAt: now,
                },
              });
            }),
        });

        const publishAssistantArtifacts = Effect.fnUntraced(function* (input: {
          readonly context: ActiveClaudeTurnContext;
          readonly nativeItemId: string;
          readonly text: string;
          readonly status: "running" | "completed" | "interrupted";
          readonly startedAt: DateTime.Utc;
          readonly completedAt: DateTime.Utc;
          readonly createdAt?: DateTime.Utc;
          readonly finalAnswer?: boolean;
        }) {
          const ordinal = yield* resolveItemOrdinal(input.context, input.nativeItemId);
          const artifacts = buildAssistantArtifacts({
            idAllocator,
            turnInput: input.context.input,
            providerTurnId: input.context.providerTurnId,
            nativeItemId: input.nativeItemId,
            text: input.text,
            ordinal,
            status: input.status,
            startedAt: input.startedAt,
            completedAt: input.completedAt,
            ...(input.createdAt === undefined ? {} : { createdAt: input.createdAt }),
            ...(input.finalAnswer === undefined ? {} : { finalAnswer: input.finalAnswer }),
          });
          yield* Effect.all(
            [
              emitProviderEvent({
                type: "node.updated",
                driver: CLAUDE_PROVIDER,
                node: artifacts.node,
              }),
              emitProviderEvent({
                type: "message.updated",
                driver: CLAUDE_PROVIDER,
                message: artifacts.message,
              }),
              emitProviderEvent({
                type: "turn_item.updated",
                driver: CLAUDE_PROVIDER,
                turnItem: artifacts.turnItem,
              }),
            ],
            { concurrency: 1 },
          );
        });

        const assistantDeltas = yield* makeProviderTextDeltaCoalescer({
          flushIntervalMs: 50,
          emit:
            /* Provider events include streaming deltas; avoid a span for each update. */
            Effect.fnUntraced(function* (update) {
              const context = yield* Ref.get(activeTurn);
              if (context === null || context.nativeTurnId !== update.turnId) return;
              const item = context.assistant.streamItems.get(update.itemId);
              if (item === undefined || update.text.length === 0) return;
              context.assistant.emittedNativeItemIds.add(update.itemId);
              yield* publishAssistantArtifacts({
                context,
                nativeItemId: update.itemId,
                text: update.text,
                status: update.completed ? item.status : "running",
                startedAt: item.startedAt,
                createdAt: item.startedAt,
                completedAt: yield* DateTime.now,
              });
            }),
        });

        // Streamed text no snapshot will complete ends where the stream stopped.
        const cutOffStreamedText = Effect.fnUntraced(function* (context: ActiveClaudeTurnContext) {
          context.reasoning.cutOff = true;
          yield* reasoningDeltas.flushTurn(context.nativeTurnId);
          context.reasoning.cutOff = false;
          for (const item of context.assistant.streamItems.values()) item.status = "interrupted";
          yield* assistantDeltas.flushTurn(context.nativeTurnId);
        });

        const endToolCalls = Effect.fnUntraced(function* (input: {
          readonly context: ActiveClaudeTurnContext | null;
          readonly toolCalls: ReadonlyArray<ActiveClaudeToolCall>;
          readonly status: Extract<
            OrchestrationV2ProviderTurn["status"],
            "interrupted" | "failed" | "cancelled"
          >;
          readonly completedAt: DateTime.Utc;
        }) {
          for (const toolCall of input.toolCalls) {
            yield* stopTaskOutputTail(toolCall.nativeItemId);
            yield* emitToolCallArtifacts(
              buildToolCallArtifacts({
                context: input.context,
                nativeItemId: toolCall.nativeItemId,
                toolName: toolCall.toolName,
                classification: toolCall.classification,
                toolInput: toolCall.input,
                threadId: toolCall.threadId,
                runId: toolCall.runId,
                rootNodeId: toolCall.rootNodeId,
                parentNodeId: toolCall.parentNodeId,
                ordinal: toolCall.ordinal,
                output: NO_CLAUDE_NATIVE_TOOL_OUTPUT,
                status: input.status,
                startedAt: toolCall.startedAt,
                updatedAt: input.completedAt,
                presentation: toolCall.presentation,
              }),
            );
          }
        });
        const endSubagentCallsOfClosedQuery = Effect.fnUntraced(function* (
          nativeThreadId: string,
          status: "interrupted" | "failed",
        ) {
          const settled = settledTurnByNativeThread.get(nativeThreadId);
          if (settled === undefined || subagentToolCalls.size === 0) {
            return;
          }
          yield* endToolCalls({
            context: settled,
            toolCalls: [...subagentToolCalls.values()],
            status,
            completedAt: yield* DateTime.now,
          });
          subagentToolCalls.clear();
        });

        const emitSteerStatus = (
          context: ActiveClaudeTurnContext,
          messageId: MessageId,
          status: "pending" | "completed" | "cancelled",
          atPromptStart = false,
        ) =>
          emitProviderEvent({
            type: "steer.updated",
            driver: CLAUDE_PROVIDER,
            threadId: context.input.threadId,
            runId: context.input.runId,
            messageId,
            status,
            ...(atPromptStart ? { atPromptStart: true } : {}),
          });

        // A held result ends a segment. Its result-only reply shows now, before anything the next
        // segment streams, since the sink places items as first seen; a later result-only reply
        // joins that item unless a reply streamed in between. Untraced: per held result.
        const endReplySegment = Effect.fnUntraced(function* (context: ActiveClaudeTurnContext) {
          const { assistant } = context;
          if (assistant.emittedNativeItemIds.size > assistant.streamedBefore) {
            assistant.earlierFallbackText = "";
          } else if (assistant.fallbackText.length > 0) {
            assistant.earlierFallbackText = joinFallbackText(
              assistant.earlierFallbackText,
              assistant.fallbackText,
            );
            assistant.fallbackText = "";
            yield* publishAssistantArtifacts({
              context,
              nativeItemId: assistant.fallbackNativeItemId,
              text: assistant.earlierFallbackText,
              status: "completed",
              startedAt: context.startedAt,
              completedAt: yield* DateTime.now,
              finalAnswer: true,
            });
          }
          assistant.streamedBefore = assistant.emittedNativeItemIds.size;
        });

        // A held result's usage joins the steered segments once another result settles the turn.
        const absorbHeldResult = (context: ActiveClaudeTurnContext) => {
          const heldResult = context.heldResult;
          if (heldResult === undefined) return;
          context.heldResult = undefined;
          context.steeredSegmentUsage.push(heldResult.usage);
          context.steeredLedgerUsage = addClaudeLedgerUsage(
            context.steeredLedgerUsage,
            resultLedgerUsage.get(heldResult),
          );
        };

        // A notice is not worth moving a foreground command or subagent out of the way.
        const hasPendingUserSteer = (
          context: ActiveClaudeTurnContext,
          live: ClaudeLiveQueryContext,
        ) => {
          for (const steer of context.pendingSteers.values()) {
            if (!steer.automatic && steer.liveQuery === live) return true;
          }
          return false;
        };

        const cancelSteerBackgroundMove = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          toolUseId: string,
        ) {
          const existing = context.steerBackgroundMoves.get(toolUseId);
          if (existing === undefined) return;
          context.steerBackgroundMoves.delete(toolUseId);
          if (existing.fiber !== undefined) {
            yield* Fiber.interrupt(existing.fiber);
          }
        });

        // Share each delayed move across unread steers. A false reply can mean the CLI
        // has shown the tool call but has not registered its background task yet.
        const scheduleSteerBackgroundMoves = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          live: ClaudeLiveQueryContext,
        ) {
          if (!hasPendingUserSteer(context, live)) return;
          const schedule = Effect.fnUntraced(function* (
            toolUseId: string,
            startedAt: DateTime.Utc,
            isForeground: () => boolean,
            onMoved: Effect.Effect<void>,
          ) {
            const now = yield* Clock.currentTimeMillis;
            const delay = DateTime.toEpochMillis(startedAt) + STEER_TOOL_GRACE_MS - now;
            // Register the map entry and fork its fiber atomically so caller interruption
            // between `set` and `forkIn` cannot strand an uncleaned entry in `steerBackgroundMoves`.
            yield* Effect.uninterruptible(
              Effect.gen(function* () {
                if (context.steerBackgroundMoves.has(toolUseId) || !isForeground()) return;
                const entry: { fiber: Fiber.Fiber<void> | undefined } = { fiber: undefined };
                context.steerBackgroundMoves.set(toolUseId, entry);
                const move = Effect.gen(function* () {
                  if (
                    !hasPendingUserSteer(context, live) ||
                    context.steersClosed ||
                    live.stopping ||
                    (yield* Ref.get(activeTurn)) !== context ||
                    (yield* Ref.get(queryContext)) !== live ||
                    (yield* Ref.get(interruptedTurns)).has(context.providerTurnId) ||
                    !isForeground()
                  ) {
                    return;
                  }
                  const moved = yield* live.query.backgroundTasks(toolUseId);
                  if (moved) {
                    // Serialize state updates with handleSdkMessageFrame so task_started /
                    // recoverResumedClaudeSubagent / tool_result cannot interleave with onMoved.
                    yield* sdkMessageLock.withPermits(1)(
                      Effect.gen(function* () {
                        if (live.stopping || (yield* Ref.get(queryContext)) !== live) return;
                        yield* onMoved;
                      }),
                    );
                  }
                  return moved;
                });
                const fiber = yield* move.pipe(
                  Effect.repeat({
                    schedule: Schedule.spaced("1 second"),
                    while: (moved) => moved === false,
                  }),
                  Effect.timeoutOption(STEER_MOVE_RETRY_WINDOW),
                  Effect.delay(Math.max(0, delay)),
                  Effect.catch((cause) =>
                    Effect.logWarning("orchestration-v2.claude-steer-background-task-failed", {
                      toolUseId,
                      cause,
                    }),
                  ),
                  Effect.ensuring(
                    Effect.sync(() => {
                      if (context.steerBackgroundMoves.get(toolUseId) === entry) {
                        context.steerBackgroundMoves.delete(toolUseId);
                      }
                    }),
                  ),
                  Effect.asVoid,
                  Effect.forkIn(sessionScope),
                );
                if (context.steerBackgroundMoves.get(toolUseId) === entry) {
                  entry.fiber = fiber;
                } else {
                  yield* Fiber.interrupt(fiber);
                }
              }),
            );
          });

          const markSubagentBackgrounded = Effect.fnUntraced(function* (
            taskId: string,
            toolUseId: string,
            runId: RunId | null,
          ) {
            const call = context.toolCalls.get(toolUseId);
            if (call) call.backgrounded = true;
            context.backgroundedTaskToolUseIds.add(toolUseId);
            yield* Ref.update(backgroundedSubagentTaskIds, (current) =>
              new Set(current).add(taskId),
            );
            if (live.lastTurn !== null) {
              yield* updateClaudeSubagentNode({
                context: live.lastTurn,
                taskId,
                status: "running",
                onlyIfRunningInRun: runId,
              });
            }
          });

          // Schedule subagents before toolCalls so legacy "Task" subagents present in both maps
          // still update backgroundedSubagentTaskIds and their projected subagent node.
          for (const [taskId, subagent] of context.subagentsByTaskId) {
            const toolUseId = subagent.runToolUseId;
            if (
              toolUseId === null ||
              subagent.task.status !== "running" ||
              subagent.task.startedAt === null ||
              subagent.task.parentNodeId !== subagent.rootNodeId ||
              live.subagentsFromEarlierProcesses.has(subagent) ||
              (yield* isNestedSubagentTask(taskId))
            ) {
              continue;
            }
            const isSubagentForeground = () => {
              const current = Ref.getUnsafe(sessionSubagentsByTaskId).get(taskId);
              return (
                current?.task.status === "running" &&
                current.runToolUseId === toolUseId &&
                !context.awaitingApprovalToolUseIds.has(toolUseId) &&
                !context.declinedApprovalToolUseIds.has(toolUseId) &&
                !Ref.getUnsafe(backgroundedSubagentTaskIds).has(taskId)
              );
            };
            yield* schedule(
              toolUseId,
              subagent.task.startedAt,
              isSubagentForeground,
              Effect.gen(function* () {
                if (!isSubagentForeground()) return;
                yield* markSubagentBackgrounded(taskId, toolUseId, subagent.task.runId);
              }),
            );
          }
          for (const [toolUseId, call] of context.toolCalls) {
            if (
              (call.toolName !== "Bash" &&
                call.toolName !== "PowerShell" &&
                call.toolName !== "Task") ||
              inputRecordValue(call.input, "run_in_background") === true
            ) {
              continue;
            }
            yield* schedule(
              toolUseId,
              call.executionStartedAt ?? call.startedAt,
              () => {
                const current = context.toolCalls.get(toolUseId);
                return (
                  current !== undefined &&
                  !current.backgrounded &&
                  !context.awaitingApprovalToolUseIds.has(toolUseId) &&
                  !context.declinedApprovalToolUseIds.has(toolUseId) &&
                  !context.backgroundedTaskToolUseIds.has(toolUseId)
                );
              },
              Effect.gen(function* () {
                const current = context.toolCalls.get(toolUseId);
                if (current) current.backgrounded = true;
                if (call.toolName !== "Task") return;
                context.backgroundedTaskToolUseIds.add(toolUseId);
                // Legacy "Task" calls can enter toolCalls before task_started arrives, and the
                // async-launch tool_result can settle context.toolCalls while backgroundTasks is
                // in flight; still sync any running root subagent registered for this toolUseId.
                const taskId = (yield* Ref.get(sessionSubagentTaskIdsByToolUseId)).get(toolUseId);
                if (taskId === undefined) return;
                const subagent = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
                if (
                  subagent === undefined ||
                  subagent.task.status !== "running" ||
                  subagent.runToolUseId !== toolUseId ||
                  subagent.task.parentNodeId !== subagent.rootNodeId ||
                  live.subagentsFromEarlierProcesses.has(subagent) ||
                  (yield* Ref.get(backgroundedSubagentTaskIds)).has(taskId) ||
                  (yield* isNestedSubagentTask(taskId))
                ) {
                  return;
                }
                yield* markSubagentBackgrounded(taskId, toolUseId, subagent.task.runId);
              }),
            );
          }
        });

        const markSteersAccepted = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          message: SDKMessage,
        ) {
          // Completed alone is not proof of acceptance: Claude also completes
          // prompts it never started.
          const lifecycle = claudePromptLifecycle(message);
          const accepted =
            lifecycle === null
              ? claudeEchoedPromptUuids(message)
              : lifecycle.state === "started"
                ? [lifecycle.uuid]
                : [];
          for (const uuid of accepted) {
            const steer = context.pendingSteers.get(uuid);
            if (steer === undefined) continue;
            context.pendingSteers.delete(uuid);
            // Claude now answers this steer, and that answer's result ends the turn.
            absorbHeldResult(context);
            // A result echo arrives after the reply, too late to use as its start position.
            yield* emitSteerStatus(
              context,
              steer.messageId,
              "completed",
              message.type !== "result",
            );
          }
          // Claude removed the steer before reading it. Its item stays pending, so the orchestrator
          // sends it as the next turn once this run ends.
          if (
            lifecycle !== null &&
            (lifecycle.state === "cancelled" ||
              lifecycle.state === "discarded" ||
              lifecycle.state === "refused" ||
              // Completed unstarted while the turn waits for it: Claude will not run it.
              (lifecycle.state === "completed" && context.heldResult !== undefined))
          ) {
            yield* dropSteer(context, lifecycle.uuid);
          }
        });

        const dropSteer = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          droppedUuid: string,
        ) {
          const dropped = context.pendingSteers.get(droppedUuid);
          if (dropped === undefined || dropped.resending) return;
          context.pendingSteers.delete(droppedUuid);
          context.appContextAcks?.delete(droppedUuid);
          // The follow-up turn sends the same files and notes again. Only notes this steer still
          // holds go back, and a steer that replaced one now replaced what this steer did.
          const withNote = (
            notes: ReadonlyMap<string, string> | undefined,
            key: string,
            value: string | undefined,
          ) => {
            const next = new Map(notes);
            if (value === undefined) next.delete(key);
            else next.set(key, value);
            return next;
          };
          for (const key of dropped.appContextSent?.keys() ?? []) {
            const before = dropped.appContextBefore?.get(key);
            const from = dropped.appContextFrom?.get(key);
            for (const steer of context.pendingSteers.values()) {
              if (steer.appContextFrom?.get(key) !== droppedUuid) continue;
              steer.appContextBefore = withNote(steer.appContextBefore, key, before);
              steer.appContextFrom = withNote(steer.appContextFrom, key, from);
            }
            if (context.appContextWriters?.get(key) === droppedUuid) {
              context.appContextWriters = withNote(context.appContextWriters, key, from);
              if (context.appContextOffered !== undefined) {
                context.appContextOffered = withNote(context.appContextOffered, key, before);
              }
            }
          }
          if (dropped.pdfReservation.delivered && !dropped.pdfReservation.refunded) {
            dropped.pdfReservation.refund();
            yield* persistAttachmentBudget(context.nativeThreadId);
          }
          yield* releaseHeldResult(context);
        });

        // A result held for steers Claude has not started settles the turn once none is left.
        const releaseHeldResult = Effect.fnUntraced(function* (context: ActiveClaudeTurnContext) {
          const heldResult = context.heldResult;
          if (context.pendingSteers.size > 0 || heldResult === undefined) return;
          if ((yield* Ref.get(queryContext))?.stalledShutdown === true) return;
          // Stop cancels the steers Claude still holds.
          const interrupted = (yield* Ref.get(interruptedTurns)).has(context.providerTurnId);
          yield* finalizeActiveTurn({
            context,
            status: interrupted ? "interrupted" : "completed",
            completedAt: yield* DateTime.now,
            result: heldResult,
          });
        });

        // A live Claude runs a notice it still queues as its next native turn, which starts it.
        // Asked to give each back, it answers false for one it already took. The turn waits for
        // that start; one given back is dropped, and the orchestrator queues it again.
        const askClaudeForQueuedNotices = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          liveQuery: ClaudeLiveQueryContext,
        ) {
          const cancelQueuedMessage = liveQuery.query.cancelQueuedMessage;
          const notices = [...context.pendingSteers].filter(
            ([, steer]) => steer.automatic && steer.liveQuery === liveQuery,
          );
          if (cancelQueuedMessage === undefined || liveQuery.stopping || notices.length === 0) {
            return false;
          }
          // One not offered yet starts Claude's next turn once the offer lands.
          for (const [uuid, steer] of notices) {
            if (steer.offered === undefined) continue;
            yield* cancelQueuedMessage(uuid).pipe(
              Effect.timeoutOption(CLAUDE_CANCEL_QUEUED_NOTICE_TIMEOUT_MS),
              Effect.catch((error) =>
                Effect.logWarning("orchestration-v2.claude-cancel-queued-notice-failed", {
                  providerTurnId: context.providerTurnId,
                  error: error.message,
                }).pipe(Effect.as(Option.none<boolean>())),
              ),
              // One Claude kept starts at once. Given back, unanswered, or kept and never
              // started, nothing proves it will run, so it is dropped.
              Effect.flatMap((answer) =>
                Option.getOrElse(answer, () => true)
                  ? Effect.void
                  : Effect.sleep(CLAUDE_QUEUED_NOTICE_START_TIMEOUT_MS),
              ),
              Effect.andThen(
                sdkMessageLock.withPermits(1)(
                  Effect.gen(function* () {
                    if (
                      (yield* Ref.get(activeTurn)) === context &&
                      context.pendingSteers.get(uuid) === steer
                    ) {
                      yield* dropSteer(context, uuid);
                    }
                  }),
                ),
              ),
              Effect.forkIn(sessionScope),
            );
          }
          return true;
        });

        const finalizeActiveTurn = Effect.fnUntraced(function* (requested: {
          readonly context: ActiveClaudeTurnContext;
          readonly status: Extract<
            OrchestrationV2ProviderTurn["status"],
            "completed" | "interrupted" | "failed" | "cancelled"
          >;
          readonly completedAt: DateTime.Utc;
          readonly failure?: OrchestrationV2ProviderFailure;
          readonly threadDisposition?: "reusable" | "broken";
          readonly result?: SDKResultMessage;
          readonly promptDropped?: boolean;
        }) {
          // Settled already: a held result's release can race the query's exit.
          if (requested.context.steersClosed) return;
          // A turn stopped by the retry budget settles as failed with the retry's error.
          const retryBudgetFailure = requested.context.retryBudgetFailure;
          const input =
            requested.status === "interrupted" && retryBudgetFailure !== undefined
              ? { ...requested, status: "failed" as const, failure: retryBudgetFailure }
              : requested;
          input.context.steersClosed = true;
          if ((yield* Ref.get(activeTurn))?.providerTurnId === input.context.providerTurnId) {
            yield* reportStartupPhase(undefined);
          }
          if (input.status === "completed") {
            yield* reasoningDeltas.flushTurn(input.context.nativeTurnId);
            yield* assistantDeltas.flushTurn(input.context.nativeTurnId);
          } else {
            yield* cutOffStreamedText(input.context);
          }
          const offered = input.context.appContextOffered;
          const sentKeys = input.context.appContextSentKeys;
          const delivered = deliveredAppContext.get(input.context.nativeThreadId);
          const acks = input.context.appContextAcks;
          input.context.appContextAcks = undefined;
          if (input.status === "completed") {
            if (offered !== undefined)
              deliveredAppContext.set(input.context.nativeThreadId, offered);
            yield* Effect.forEach(acks?.values() ?? [], (ack) => ack, { discard: true });
          } else if (sentKeys !== undefined && delivered !== undefined) {
            // A stopped turn's prompt or steers may or may not stay in Claude's history:
            // forget every note they sent so the next turn sends the current value.
            deliveredAppContext.set(
              input.context.nativeThreadId,
              new Map([...delivered].filter(([key]) => !sentKeys.has(key))),
            );
          }
          // A live Claude still runs a steer queued at a completed result. One left unread by Stop
          // or by a process that exited stays pending: nothing can read it now, so the orchestrator
          // queues it again.
          const droppedSteers = [...input.context.pendingSteers];
          input.context.pendingSteers.clear();
          const currentQuery = yield* Ref.get(queryContext);
          for (const [, { messageId, liveQuery, automatic }] of droppedSteers) {
            // Only Claude's echo or start of a notice says it was read. Without one it stays
            // pending however the turn ended, so the orchestrator queues it again.
            if (automatic) continue;
            if (
              input.status === "interrupted"
                ? claudeConfirmsSteerRead(liveQuery)
                : liveQuery !== currentQuery
            ) {
              continue;
            }
            yield* emitSteerStatus(
              input.context,
              messageId,
              input.status === "completed" ? "completed" : "cancelled",
            );
          }
          if (input.context.compaction?.status === "running") {
            const reason = input.result?.subtype === "success" ? input.result.result.trim() : "";
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CLAUDE_PROVIDER,
              turnItem: {
                ...input.context.compaction,
                status: input.status === "completed" ? "failed" : input.status,
                title:
                  input.status === "completed" || input.status === "failed"
                    ? "Context compaction failed"
                    : "Context compaction stopped",
                ...(reason === "" ? {} : { summary: reason }),
                completedAt: input.completedAt,
                updatedAt: input.completedAt,
              },
            });
            // No boundary will release the snapshot it took.
            const budget = pdfBudgets.get(input.context.nativeThreadId);
            if (budget !== undefined) budget.compacting = null;
          }
          input.context.compaction = null;
          if (input.status !== "completed") {
            const liveQuery = yield* Ref.get(queryContext);
            for (const [taskId, subagent] of yield* Ref.get(sessionSubagentsByTaskId)) {
              if (
                subagent.task.workflow === undefined ||
                subagent.task.status !== "running" ||
                subagent.task.runId !== input.context.input.runId
              )
                continue;
              if (liveQuery !== null && !liveQuery.stopping) {
                // An unanswered stop must not delay turn settlement.
                yield* liveQuery.query
                  .stopTask(taskId)
                  .pipe(Effect.timeout("15 seconds"), Effect.ignore, Effect.forkIn(sessionScope));
              }
              yield* updateClaudeSubagentNode({
                context: input.context,
                taskId,
                status: input.status === "failed" ? "failed" : "cancelled",
                onlyIfRunningInRun: input.context.input.runId,
              });
            }
          }
          const liveQuery = yield* Ref.get(queryContext);
          const runningChildThreadIds = new Set(
            [...(yield* Ref.get(sessionSubagentsByTaskId)).values()].flatMap((subagent) =>
              subagent.task.status === "running" &&
              (input.status === "completed" ||
                (liveQuery !== null && subagent.task.runId !== input.context.input.runId)) &&
              liveQuery?.subagentsFromEarlierProcesses.has(subagent) !== true
                ? [subagent.childThreadId]
                : [],
            ),
          );
          const endingSubagentCalls = [...subagentToolCalls.values()].filter(
            (toolCall) => !runningChildThreadIds.has(toolCall.threadId),
          );
          yield* endToolCalls({
            context: input.context,
            toolCalls: [...input.context.toolCalls.values(), ...endingSubagentCalls],
            status: input.status === "completed" ? "failed" : input.status,
            completedAt: input.completedAt,
          });
          input.context.toolCalls.clear();
          for (const toolCall of endingSubagentCalls) {
            subagentToolCalls.delete(toolCall.nativeItemId);
          }

          // A reply streamed in the last segment stands on its own after the earlier ones.
          const fallbackText =
            input.context.assistant.emittedNativeItemIds.size ===
            input.context.assistant.streamedBefore
              ? joinFallbackText(
                  input.context.assistant.earlierFallbackText,
                  input.context.assistant.fallbackText,
                )
              : "";
          if (fallbackText.length > 0) {
            const ordinal = yield* resolveItemOrdinal(
              input.context,
              input.context.assistant.fallbackNativeItemId,
            );
            const artifacts = buildAssistantArtifacts({
              idAllocator,
              turnInput: input.context.input,
              providerTurnId: input.context.providerTurnId,
              nativeItemId: input.context.assistant.fallbackNativeItemId,
              text: fallbackText,
              ordinal,
              startedAt: input.context.startedAt,
              completedAt: input.completedAt,
            });
            yield* Effect.all(
              [
                emitProviderEvent({
                  type: "node.updated",
                  driver: CLAUDE_PROVIDER,
                  node: artifacts.node,
                }),
                emitProviderEvent({
                  type: "message.updated",
                  driver: CLAUDE_PROVIDER,
                  message: artifacts.message,
                }),
                emitProviderEvent({
                  type: "turn_item.updated",
                  driver: CLAUDE_PROVIDER,
                  turnItem: artifacts.turnItem,
                }),
              ],
              { concurrency: 1 },
            );
          }

          const providerRetry = yield* Ref.modify(providerRetries, (current) => {
            const retry = current.get(input.context.providerTurnId);
            if (retry === undefined) {
              return [undefined, current] as const;
            }
            const updated = new Map(current);
            updated.delete(input.context.providerTurnId);
            return [retry, updated] as const;
          });
          if (providerRetry !== undefined && input.status !== "failed") {
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CLAUDE_PROVIDER,
              turnItem: makeProviderRetryTurnItem({
                driver: CLAUDE_PROVIDER,
                threadId: input.context.input.threadId,
                runId: input.context.input.runId,
                nodeId: input.context.input.rootNodeId,
                providerThreadId: input.context.input.providerThread.id,
                providerTurnId: input.context.providerTurnId,
                itemOrdinal: providerRetry.itemOrdinal,
                failure: providerRetry.failure,
                retry: providerRetry.retry,
                status: input.status,
                startedAt: providerRetry.startedAt,
                updatedAt: input.completedAt,
              }),
            });
          }

          const threadDisposition = input.threadDisposition ?? "reusable";
          const promptDropped = input.status !== "completed" && input.promptDropped === true;
          const terminalEvent: ProviderAdapter.ProviderAdapterEvent =
            input.status === "failed"
              ? {
                  type: "turn.terminal",
                  driver: CLAUDE_PROVIDER,
                  providerThreadId: input.context.input.providerThread.id,
                  providerTurnId: input.context.providerTurnId,
                  runOrdinal: input.context.input.runOrdinal,
                  failureItemOrdinal: yield* resolveItemOrdinal(
                    input.context,
                    `terminal-failure:${input.context.providerTurnId}`,
                  ),
                  status: input.status,
                  failure: input.failure ?? makeProviderFailure({ class: "provider_error" }),
                  ...(providerRetry === undefined
                    ? {}
                    : {
                        retry: providerRetry.retry,
                        retryStartedAt: providerRetry.startedAt,
                      }),
                  threadDisposition,
                  ...(promptDropped ? { promptDropped: true as const } : {}),
                }
              : {
                  type: "turn.terminal",
                  driver: CLAUDE_PROVIDER,
                  providerThreadId: input.context.input.providerThread.id,
                  providerTurnId: input.context.providerTurnId,
                  runOrdinal: input.context.input.runOrdinal,
                  status: input.status,
                  failure: null,
                  threadDisposition,
                  ...(promptDropped ? { promptDropped: true as const } : {}),
                };
          yield* Effect.all(
            [
              emitProviderEvent({
                type: "provider_turn.updated",
                driver: CLAUDE_PROVIDER,
                providerTurn: {
                  ...providerTurnPayload({
                    context: input.context,
                    status: input.status,
                    completedAt: input.completedAt,
                  }),
                  ...(promptDropped ? { promptDropped: true as const } : {}),
                  turnTokenUsage: normalizeClaudeTurnTokenUsage(
                    input.result,
                    input.context.subagentsByTaskId.size > 0 ||
                      input.context.subagentsByToolUseId.size > 0,
                    input.status,
                    input.context.steeredSegmentUsage,
                    {
                      rootModels: input.context.rootModels,
                      ...(input.result === undefined
                        ? {}
                        : {
                            ledger: addClaudeLedgerUsage(
                              input.context.steeredLedgerUsage,
                              resultLedgerUsage.get(input.result),
                            ),
                          }),
                    },
                  ),
                },
              }),
              // Emit the roster before root settlement so writeFinalRunEvents preserves it.
              Effect.gen(function* () {
                const nativeThreadId = input.context.nativeThreadId;
                const liveQuery = yield* Ref.get(queryContext);
                // Background tasks outlive a failed turn while the process that ran it stays open.
                const processKeepsTasks =
                  input.status === "failed" &&
                  liveQuery !== null &&
                  !liveQuery.stopping &&
                  liveQuery.lastTurn === input.context;
                const held = heldTurnNotificationsByNativeThread.get(nativeThreadId);
                if (held !== undefined && held.turn !== input.context) {
                  yield* releaseHeldTurnNotifications(nativeThreadId);
                } else if (held !== undefined) {
                  yield* markWakeEligibleOpaqueBackgroundTasks(nativeThreadId, [
                    ...held.tasks.keys(),
                  ]);
                }
                if (input.status !== "completed" && !processKeepsTasks) {
                  heldTurnNotificationsByNativeThread.delete(nativeThreadId);
                  // Stop cancels Claude's wakeup and an exited process loses it; a failed
                  // turn on a live process leaves it pending. Process exits null the query first.
                  if (input.status !== "failed" || liveQuery === null) {
                    scheduledWakeupsByNativeThread.delete(nativeThreadId);
                  }
                  yield* clearPendingBackgroundTasksForNativeThread(nativeThreadId);
                  yield* clearNativeThreadTaskIdSet(
                    wakeEligibleBackgroundTasksByNativeThread,
                    nativeThreadId,
                  );
                  yield* clearNativeThreadTaskIdSet(
                    opaqueBackgroundTaskReplayTombstonesByNativeThread,
                    nativeThreadId,
                  );
                }
                const roster = rosterForNativeThread(
                  yield* Ref.get(pendingBackgroundTasksByNativeThread),
                  nativeThreadId,
                );
                const awaitedTaskIds = taskIdSetForNativeThread(
                  yield* Ref.get(awaitedBackgroundTasksByNativeThread),
                  nativeThreadId,
                );
                const userActionTaskIds = taskIdSetForNativeThread(
                  yield* Ref.get(userActionBackgroundTasksByNativeThread),
                  nativeThreadId,
                );
                const owedWakeTasks = yield* owedWakeTasksForNativeThread(nativeThreadId);
                // A stopped turn that wrote to the transcript moved past the pinned head.
                const clearConversationHead =
                  (input.status === "completed" || input.context.nativeMessageCursor !== null) &&
                  input.context.input.providerThread.nativeConversationHeadRef !== null;
                const goal = goalsByNativeThread.get(nativeThreadId);
                const goalChecked = goalCheckedTurns.delete(input.context.providerTurnId);
                const terminalReason = input.result?.terminal_reason;
                if (
                  goal?.status === "active" &&
                  goalChecked &&
                  input.status === "completed" &&
                  (terminalReason === undefined || terminalReason === "completed") &&
                  roster.size === 0 &&
                  !(
                    liveQuery?.nativeThreadId === nativeThreadId &&
                    (yield* liveProcessRunsBackgroundWork(liveQuery, { forGoalCheck: true }))
                  )
                ) {
                  goalsByNativeThread.set(nativeThreadId, {
                    objective: goal.objective,
                    status: "complete",
                    ...(goal.checks === undefined ? {} : { checks: goal.checks }),
                  });
                }
                const providerThread: OrchestrationV2ProviderThread = {
                  ...input.context.input.providerThread,
                  providerSessionId: session.id,
                  ...(clearConversationHead ? { nativeConversationHeadRef: null } : {}),
                  ...(goalsByNativeThread.has(nativeThreadId)
                    ? { goal: goalsByNativeThread.get(nativeThreadId) ?? null }
                    : {}),
                  firstRunOrdinal:
                    input.context.input.providerThread.firstRunOrdinal ??
                    input.context.input.runOrdinal,
                  lastRunOrdinal: input.context.input.runOrdinal,
                  pendingBackgroundTasks: [
                    ...publishedPendingBackgroundTasks(
                      nativeThreadId,
                      roster,
                      awaitedTaskIds,
                      userActionTaskIds,
                    ),
                    ...owedWakeTasks,
                  ],
                  status:
                    threadDisposition === "broken"
                      ? "error"
                      : input.status === "completed"
                        ? "active"
                        : "idle",
                  updatedAt: input.completedAt,
                };
                yield* rememberProviderThread(providerThread);
                yield* emitProviderEvent({
                  type: "provider_thread.updated" as const,
                  driver: CLAUDE_PROVIDER,
                  providerThread,
                  pendingBackgroundWork: owedWakeTasks.length > 0,
                });
              }),
              emitProviderEvent(terminalEvent),
            ],
            { concurrency: 1 },
          );
          yield* Ref.update(activeTurn, (current) =>
            current?.providerTurnId === input.context.providerTurnId ? null : current,
          );
          yield* Deferred.succeed(input.context.canPrepareCompaction, input.status === "completed");
          const providerThreadId = input.context.input.providerThread.id;
          if (
            runningTurnSkills.get(providerThreadId)?.providerTurnId === input.context.providerTurnId
          ) {
            runningTurnSkills.delete(providerThreadId);
          }
          const live = yield* Ref.get(queryContext);
          const pendingSelection = live?.pendingSelection;
          if (
            live !== null &&
            pendingSelection !== undefined &&
            !live.stopping &&
            live.nativeThreadId === input.context.nativeThreadId
          ) {
            live.pendingSelection = undefined;
            yield* applySelectionBeforeWake(live, pendingSelection).pipe(
              Effect.forkIn(sessionScope),
            );
          }
          yield* reportCliGone;
          yield* clearTurnWatch(input.context, "unansweredRequestWatch");
          yield* clearTurnWatch(input.context, "providerRetryWatch");
          yield* clearTurnWatch(input.context, "wakeStartWatch");
          if (input.status === "completed") {
            settledTurnByNativeThread.set(input.context.nativeThreadId, input.context);
          } else {
            settledTurnByNativeThread.delete(input.context.nativeThreadId);
          }
          yield* Ref.update(interruptedTurns, (current) => {
            const next = new Set(current);
            next.delete(input.context.providerTurnId);
            return next;
          });
        });

        const emitAssistantTextArtifacts = Effect.fnUntraced(function* (input: {
          readonly context: ActiveClaudeTurnContext;
          readonly nativeItemId: string;
          readonly text: string;
        }) {
          if (input.context.assistant.emittedNativeItemIds.has(input.nativeItemId)) {
            return undefined;
          }
          input.context.assistant.emittedNativeItemIds.add(input.nativeItemId);
          const now = yield* DateTime.now;
          yield* publishAssistantArtifacts({
            ...input,
            status: "completed",
            startedAt: now,
            completedAt: now,
          });
          return now;
        });

        const endSubagentsOfClosedQuery = Effect.fnUntraced(function* (input: {
          readonly closedQuery: ClaudeLiveQueryContext;
          readonly context: ActiveClaudeTurnContext;
          readonly subagents: Iterable<readonly [string, ActiveClaudeSubagent]>;
          readonly buffered: ReadonlyArray<SDKMessage> | undefined;
          readonly interrupted: boolean;
        }) {
          for (const [taskId, subagent] of input.subagents) {
            if (
              subagent.task.status !== "running" ||
              input.closedQuery.subagentsFromEarlierProcesses.has(subagent)
            )
              continue;
            const latestLifecycle = input.buffered?.findLast(
              (
                message,
              ): message is Extract<
                SDKMessage,
                { readonly subtype: "task_started" | "task_notification" }
              > =>
                message.type === "system" &&
                (message.subtype === "task_started" || message.subtype === "task_notification") &&
                message.task_id === taskId,
            );
            const completion =
              latestLifecycle?.subtype === "task_notification" ? latestLifecycle : undefined;
            yield* updateClaudeSubagentNode({
              context: input.context,
              taskId,
              status: completion
                ? claudeTaskOutcome(completion.status)
                : input.interrupted
                  ? "cancelled"
                  : "failed",
              ...(completion === undefined
                ? {}
                : {
                    workflowFrame: completion,
                    result: claudeNotificationResult({
                      summary: completion.summary,
                      title: subagent.task.title,
                      status: completion.status,
                      forkedSkill:
                        subagent.forkedSkill === true || forkedSkillToolUseIdsByTaskId.has(taskId),
                    }),
                  }),
              processExited: true,
              onlyIfRunningInRun: subagent.task.runId,
            });
          }
        });

        // A query opened while this one was closing inherited the subagents it ran, so
        // nothing else ends them. Leave the live query's own turn, roster and subagents alone.
        const endSubagentsOfReplacedQuery = Effect.fnUntraced(function* (
          closedQuery: ClaudeLiveQueryContext,
        ) {
          const context = closedQuery.lastTurn;
          if (context === null) return;
          yield* endSubagentsOfClosedQuery({
            closedQuery,
            context,
            subagents: [...(yield* Ref.get(sessionSubagentsByTaskId))].filter(([, subagent]) =>
              closedQuery.handedOffSubagents.has(subagent),
            ),
            buffered: (yield* Ref.get(wakeBuffers)).get(closedQuery.nativeThreadId)?.messages,
            interrupted:
              closedQuery.stopping ||
              (yield* Ref.get(interruptedTurns)).has(context.providerTurnId),
          });
        });

        const finalizeActiveTurnAfterQueryExit = Effect.fnUntraced(function* (
          closedQuery: ClaudeLiveQueryContext,
          cause?: Cause.Cause<ClaudeAgentSdkQueryRunnerError>,
        ) {
          const context = closedQuery.lastTurn;
          yield* reportCliGone;
          const current = yield* Ref.get(activeTurn);
          // A replacement query can reuse the native thread id; only this query's turn is ours.
          if (context === null) return;
          const interrupted =
            closedQuery.stopping || (yield* Ref.get(interruptedTurns)).has(context.providerTurnId);
          // Finalization can yield to a replacement process; capture ownership and outcomes first.
          const subagents = yield* Ref.get(sessionSubagentsByTaskId);
          const buffered = (yield* Ref.get(wakeBuffers)).get(closedQuery.nativeThreadId)?.messages;
          if (current === context) {
            const exitFailure =
              cause === undefined
                ? {
                    code: "process_stream_ended",
                    message: "Claude Code process exited unexpectedly before completing the turn.",
                    retryable: true,
                  }
                : claudeProcessExitFailure(cause);
            yield* finalizeActiveTurn({
              context,
              status: interrupted ? "interrupted" : "failed",
              completedAt: yield* DateTime.now,
              ...(claudeQueryLeftNoSession(closedQuery) && !claudeTurnReceivedPrompt(context)
                ? { promptDropped: true as const }
                : {}),
              ...(interrupted
                ? {}
                : {
                    failure: makeProviderFailure({
                      cause: cause === undefined ? undefined : Cause.squash(cause),
                      ...(exitFailure === undefined ? {} : exitFailure),
                      class: "transport_error",
                    }),
                  }),
            });
          } else {
            yield* resetBackgroundTaskStateForNativeThreadProcess(closedQuery.nativeThreadId, {
              exitedUnexpectedly: !interrupted,
            });
          }
          // Preserve buffered outcomes before Stop clears the wake buffer.
          yield* endSubagentsOfClosedQuery({
            closedQuery,
            context,
            subagents,
            buffered,
            interrupted,
          });
          yield* Ref.update(interruptedTurns, (current) => {
            const next = new Set(current);
            next.delete(context.providerTurnId);
            return next;
          });
          if (cause !== undefined) {
            yield* Effect.logWarning("orchestration-v2.claude-query-stream-failed", {
              providerSessionId: input.providerSessionId,
              providerThreadId: context.input.providerThread.id,
              providerTurnId: context.providerTurnId,
              cause,
            });
          }
        });

        const applyWorkflowProgressWithoutTurn = Effect.fnUntraced(function* (message: SDKMessage) {
          if (message.type !== "system" || message.subtype !== "task_progress") return;
          if (!hasClaudeWorkflowSnapshot(message)) return;
          const taskId = message.task_id;
          const registered = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
          if (
            registered === undefined ||
            registered.task.workflow === undefined ||
            registered.task.status !== "running"
          )
            return;
          const workflow = mergeClaudeWorkflowProgress({
            previous: registered.task.workflow,
            failedBeforeStop: failedBeforeWorkflowStop(taskId),
            message,
          });
          if (workflow === undefined) return;
          const now = yield* DateTime.now;
          const progress = text(message.description);
          const workflowWithThreads = withWorkflowMemberThreadIds(
            workflow,
            registered.childThreadId,
          );
          const task = {
            ...registered.task,
            ...(progress === undefined ? {} : { progress }),
            workflow: workflowWithThreads,
            updatedAt: now,
          } satisfies OrchestrationV2Subagent;
          const coordinator = { ...registered, task };
          const accepted = yield* Ref.modify(sessionSubagentsByTaskId, (current) => {
            const latest = current.get(taskId);
            if (latest !== registered || latest.task.status !== "running") {
              return [false, current] as const;
            }
            return [true, new Map(current).set(taskId, coordinator)] as const;
          });
          if (!accepted) return;
          yield* emitProviderEvent({
            type: "subagent.updated",
            driver: CLAUDE_PROVIDER,
            subagent: task,
          });
          yield* projectClaudeWorkflowMembers({
            coordinator,
            workflow: workflowWithThreads,
          });
        });

        const bufferWakeMessage = Effect.fnUntraced(function* (wakeInput: {
          readonly nativeThreadId: string;
          readonly source: ClaudeAgentSdkQuerySession;
          readonly message: SDKMessage;
        }) {
          const message = wakeInput.message;
          const isNotification =
            message.type === "system" && message.subtype === "task_notification";
          // Claude delivers a subagent-owned task's notice to that subagent, so no root turn replays it.
          const isPendingTaskNotification =
            isNotification &&
            Reflect.get(message, "owned_by_subagent") !== true &&
            (yield* isWakeEligibleOpaqueBackgroundTaskOnNativeThread(
              wakeInput.nativeThreadId,
              message.task_id,
            ));
          const bufferedMessages =
            (yield* Ref.get(wakeBuffers)).get(wakeInput.nativeThreadId)?.messages ?? [];
          const isNestedSubagentNotification =
            isNotification &&
            !isPendingTaskNotification &&
            (yield* isNestedSubagentTask(message.task_id));
          const isPendingSubagentNotification =
            isNotification &&
            !isPendingTaskNotification &&
            !isNestedSubagentNotification &&
            ((yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id)?.task.status ===
              "running" ||
              bufferedMessages.some(
                (entry) =>
                  entry.type === "system" &&
                  entry.subtype === "task_started" &&
                  entry.task_id === message.task_id,
              ));
          // Idle-wake task_started must reach the continuation drain before child frames can find their owner.
          const isNewSubagentTaskStarted =
            message.type === "system" &&
            message.subtype === "task_started" &&
            !isClaudeNonSubagentTask(message);
          const isKnownSubagentTaskStarted =
            message.type === "system" &&
            message.subtype === "task_started" &&
            (yield* Ref.get(sessionSubagentsByTaskId)).has(message.task_id);
          // A completed subagent that Claude resumes on its own (under its launch
          // call, unlike SendMessage) has no live run left to show it while the
          // root is idle; only a continuation does.
          let isResumedSubagentTaskStarted = false;
          if (
            isKnownSubagentTaskStarted &&
            message.type === "system" &&
            message.subtype === "task_started"
          ) {
            const now = yield* DateTime.now;
            const reopenedTerminalSubagent = yield* Ref.modify(
              sessionSubagentsByTaskId,
              (current) => {
                const registered = current.get(message.task_id);
                if (registered === undefined || registered.task.status === "running") {
                  return [undefined, current] as const;
                }
                const { progress: _staleProgress, ...priorTask } = registered.task;
                return [
                  registered,
                  new Map(current).set(message.task_id, {
                    ...registered,
                    confirmedOutcome: undefined,
                    ...(message.run_id === undefined
                      ? {}
                      : { resultNativeItemId: `task:${message.task_id}:result:${message.run_id}` }),
                    resultItemOrdinal: null,
                    task: {
                      ...priorTask,
                      status: "running",
                      result: null,
                      startedAt: now,
                      completedAt: null,
                      updatedAt: now,
                    },
                  }),
                ] as const;
              },
            );
            if (reopenedTerminalSubagent !== undefined) {
              // The replayed task_started finds the task running, so the old lifecycle's Stop goes here.
              workflowStops.delete(message.task_id);
              isResumedSubagentTaskStarted =
                reopenedTerminalSubagent.runToolUseId === message.tool_use_id;
            }
          }
          const isWakeTurnStart = isClaudeTurnStartMessage(message);
          const isWakeEvidence =
            isPendingTaskNotification ||
            isPendingSubagentNotification ||
            isNestedSubagentNotification ||
            isKnownSubagentTaskStarted ||
            isNewSubagentTaskStarted ||
            isWakeTurnStart ||
            message.type === "assistant" ||
            message.type === "user" ||
            message.type === "result" ||
            message.type === "rate_limit_event";
          if (!isWakeEvidence) {
            return;
          }
          const retired = (yield* Ref.get(requestedContinuations)).get(
            wakeInput.nativeThreadId,
          )?.retired;
          if (
            retired === "unopened" &&
            (isPendingTaskNotification || isPendingSubagentNotification)
          ) {
            yield* releaseContinuationLatch(wakeInput.nativeThreadId);
          } else if (
            retired != null &&
            (isClaudeRootTurnFrame(message) ||
              message.type === "result" ||
              message.type === "rate_limit_event")
          ) {
            if (isClaudeEmptyTaskNotificationSuccess(message)) {
              yield* setRetiredLatch(wakeInput.nativeThreadId, "unopened");
            } else if (message.type === "result") {
              yield* releaseContinuationLatch(wakeInput.nativeThreadId);
              yield* offerBufferedWake(wakeInput.nativeThreadId);
            } else if (isClaudeRootTurnFrame(message)) {
              yield* setRetiredLatch(wakeInput.nativeThreadId, "opened");
              yield* dropSettledSubagents(
                wakeInput.nativeThreadId,
                claudeSettledSubagentToolUseIds([message]),
              );
            }
            return;
          }
          const notificationSummary =
            isNotification && typeof message.summary === "string" && message.summary.length > 0
              ? message.summary
              : null;
          if (isPendingTaskNotification) {
            yield* recordWakeReport(
              wakeInput.nativeThreadId,
              message.task_id,
              yield* opaqueTaskWakeReport(wakeInput.nativeThreadId, message),
            );
          } else if (isPendingSubagentNotification) {
            const registered = (yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id);
            const started = bufferedMessages.find(
              (entry) =>
                entry.type === "system" &&
                entry.subtype === "task_started" &&
                entry.task_id === message.task_id,
            );
            yield* recordWakeReport(wakeInput.nativeThreadId, message.task_id, {
              kind: "subagent",
              label:
                registered?.task.title ??
                (started?.type === "system" && started.subtype === "task_started"
                  ? started.description
                  : undefined),
              outcome: claudeTaskOutcome(message.status),
              childThreadId: registered?.childThreadId,
            });
          }
          if (message.type === "result") {
            bufferedResultArrivals.set(message, yield* DateTime.now);
          }
          bufferedWakeSources.set(message, wakeInput.source);
          if (isClaudeRootTurnFrame(message)) {
            yield* forgetAbsorbedWake(wakeInput.nativeThreadId);
          }
          if (
            isWakeTurnStart &&
            !possibleScheduledWakeStarts.has(message) &&
            (yield* hasRunningClaudeMonitor(wakeInput.nativeThreadId))
          ) {
            monitorEventWakeStarts.add(message);
          }
          yield* Ref.update(wakeBuffers, (current) => {
            const existing = current.get(wakeInput.nativeThreadId);
            const updated = new Map(current);
            updated.set(wakeInput.nativeThreadId, {
              messages: [...(existing?.messages ?? []), message],
              detail: notificationSummary ?? existing?.detail ?? null,
            });
            return updated;
          });
          if (isPendingTaskNotification) {
            yield* consumeWakeEligibilityForBufferedNotification(
              wakeInput.nativeThreadId,
              message.task_id,
            );
          }
          if (message.type === "result" && !isClaudeEmptyTaskNotificationSuccess(message)) {
            yield* Ref.update(requestedContinuations, (current) => {
              const latch = current.get(wakeInput.nativeThreadId);
              if (latch === undefined || latch.end !== undefined) return current;
              return new Map(current).set(wakeInput.nativeThreadId, { ...latch, end: message });
            });
          }
          // Open continuations only after root init, user, assistant, or result frames prove a wake began.
          // Background child frames can stream while the root is idle.
          const buffered = (yield* Ref.get(wakeBuffers)).get(wakeInput.nativeThreadId);
          const hasBufferedNotification =
            buffered?.messages.some(
              (entry) => entry.type === "system" && entry.subtype === "task_notification",
            ) ?? false;
          const isNativeOpaqueWakeFrame =
            hasBufferedNotification &&
            (message.type === "assistant" || message.type === "user") &&
            parentToolUseIdFromSdkMessage(message) === null;
          if (
            !isPendingSubagentNotification &&
            !isResumedSubagentTaskStarted &&
            !isNativeOpaqueWakeFrame &&
            !isWakeTurnStart &&
            message.type !== "result"
          ) {
            return;
          }
          yield* offerWakeContinuation(wakeInput.nativeThreadId);
          // Before the subagent's outcome, so a delegated task waits for the continuation's run.
          if (isPendingSubagentNotification && (yield* Ref.get(activeTurn)) === null) {
            yield* emitRosterUpdate(wakeInput.nativeThreadId, null);
          }
        });

        const offerWakeContinuation = Effect.fnUntraced(function* (nativeThreadId: string) {
          const route = (yield* Ref.get(lastTurnRouteByNativeThread)).get(nativeThreadId);
          if (route === undefined) {
            yield* Effect.logWarning("orchestration-v2.claude-wake-turn-unroutable", {
              providerSessionId: input.providerSessionId,
              nativeThreadId,
            });
            return;
          }
          const buffered = (yield* Ref.get(wakeBuffers)).get(nativeThreadId);
          const token = Symbol(nativeThreadId);
          // A recorded report names finished work, which outranks Monitor progress.
          const monitorEvent =
            ((yield* Ref.get(wakeReportsByNativeThread)).reports.get(nativeThreadId)?.size ?? 0) ===
              0 && isClaudeMonitorEventWake(buffered?.messages ?? []);
          const shouldOffer = yield* Ref.modify(requestedContinuations, (current) => {
            if (current.has(nativeThreadId)) {
              return [false, current] as const;
            }
            const updated = new Map(current);
            updated.set(nativeThreadId, {
              token,
              end: buffered?.messages.find(
                (entry) => entry.type === "result" && !isClaudeEmptyTaskNotificationSuccess(entry),
              ),
              retired: null,
              monitorEvent,
            });
            return [true, updated] as const;
          });
          if (!shouldOffer) {
            return;
          }
          const reports = yield* takeWakeReports(nativeThreadId);
          const notification = backgroundWorkNotification(
            monitorEvent
              ? [{ kind: "monitor", outcome: "updated" }]
              : [...(reports?.values() ?? [])].map((entry) => entry.report),
          );
          yield* Effect.logInfo("orchestration-v2.claude-wake-turn-detected", {
            providerSessionId: input.providerSessionId,
            threadId: route.threadId,
            providerThreadId: route.providerThreadId,
          });
          // A process reset can clear and re-latch this thread; a stale request must not retire the newer wake.
          const retire = (): Effect.Effect<void> =>
            sdkMessageLock.withPermits(1)(retireOfferedWake(nativeThreadId, token));
          yield* continuationRequests.offer({
            threadId: route.threadId,
            providerThreadId: route.providerThreadId,
            driver: CLAUDE_PROVIDER,
            detail: buffered?.detail ?? null,
            ...(notification === null ? {} : { notification }),
            clearIfCurrent: retire,
            onRunEndedWithoutStarting: retire,
          });
        });

        // Drops what the unstarted continuation would have shown. Starts of subagents still running stay
        // because later child frames and notifications resolve their owner from them.
        const retireOfferedWake = Effect.fnUntraced(function* (
          requestedNativeThreadId: string,
          token: symbol,
        ) {
          const nativeThreadId = resolveAdoptedNativeThreadId(requestedNativeThreadId);
          const latch = (yield* Ref.get(requestedContinuations)).get(nativeThreadId);
          if (latch?.token !== token) return;
          const buffered = (yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages;
          const messages = buffered ?? [];
          const endIndex =
            latch.end === undefined ? messages.length - 1 : messages.indexOf(latch.end);
          const retired = messages.slice(0, endIndex + 1);
          const later = messages.slice(endIndex + 1);
          const retiredTaskIds = new Set(
            retired.flatMap((entry) =>
              entry.type === "system" && entry.subtype === "task_notification"
                ? [entry.task_id]
                : [],
            ),
          );
          const settledToolUseIds = claudeSettledSubagentToolUseIds(retired);
          const kept = [
            ...retired.filter(
              (entry) =>
                entry.type === "system" &&
                entry.subtype === "task_started" &&
                !retiredTaskIds.has(entry.task_id) &&
                (entry.tool_use_id === undefined || !settledToolUseIds.has(entry.tool_use_id)),
            ),
            ...later,
          ];
          if (!(yield* replaceWakeBuffer(nativeThreadId, buffered, kept, retiredTaskIds))) return;
          for (const taskId of retiredTaskIds) {
            yield* clearPendingBackgroundTask(nativeThreadId, taskId);
            yield* clearTaskIdFromNativeThreadSet(
              wakeEligibleBackgroundTasksByNativeThread,
              nativeThreadId,
              taskId,
            );
            yield* clearOpaqueBackgroundTaskReplayTombstone(nativeThreadId, taskId);
          }
          if (
            heldTurnNotificationsByNativeThread.get(nativeThreadId)?.turn !==
            (yield* Ref.get(activeTurn))
          ) {
            yield* releaseHeldTurnNotifications(nativeThreadId);
          }
          yield* endClaudeMonitorTasks((taskId) => retiredTaskIds.has(taskId));
          const providerThread = (yield* Ref.get(lastProviderThreadByNativeThread)).get(
            nativeThreadId,
          );
          if (providerThread !== undefined)
            yield* emitProviderThreadRoster({ nativeThreadId, providerThread });
          if (latch.end === undefined) {
            // A lifecycle result closes the root frames before it without opening the wake's turn.
            const sinceLifecycleResult = retired.slice(
              retired.findLastIndex(isClaudeEmptyTaskNotificationSuccess) + 1,
            );
            yield* setRetiredLatch(
              nativeThreadId,
              sinceLifecycleResult.some(isClaudeRootTurnFrame) ? "opened" : "unopened",
            );
            return;
          }
          yield* releaseContinuationLatch(nativeThreadId);
          yield* forgetAbsorbedWake(nativeThreadId);
          yield* offerBufferedWake(nativeThreadId);
        });

        const setRetiredLatch = (nativeThreadId: string, retired: "unopened" | "opened") =>
          Ref.update(requestedContinuations, (current) => {
            const latch = current.get(nativeThreadId);
            return latch === undefined || latch.retired === retired
              ? current
              : new Map(current).set(nativeThreadId, { ...latch, retired });
          });

        // Compare-and-set: a process reset clears the buffer without the SDK message lock, and must not be undone.
        const replaceWakeBuffer = Effect.fnUntraced(function* (
          nativeThreadId: string,
          expected: ReadonlyArray<SDKMessage> | undefined,
          messages: ReadonlyArray<SDKMessage>,
          droppedTaskIds: ReadonlySet<string>,
        ) {
          const replaced = yield* Ref.modify(wakeBuffers, (current) => {
            if (current.get(nativeThreadId)?.messages !== expected)
              return [false, current] as const;
            const updated = new Map(current);
            if (messages.length === 0) updated.delete(nativeThreadId);
            else
              updated.set(nativeThreadId, { messages, detail: claudeWakeBufferDetail(messages) });
            return [true, updated] as const;
          });
          if (!replaced) return false;
          yield* Ref.update(wakeReportsByNativeThread, ({ userTurns, reports }) => {
            const threadReports = reports.get(nativeThreadId);
            if (threadReports === undefined) return { userTurns, reports };
            const remaining = new Map(
              [...threadReports].filter(([taskId]) => !droppedTaskIds.has(taskId)),
            );
            const updatedReports = new Map(reports);
            if (remaining.size === 0) updatedReports.delete(nativeThreadId);
            else updatedReports.set(nativeThreadId, remaining);
            return { userTurns, reports: updatedReports };
          });
          return true;
        });

        // A retired wake's dropped tool results still settle the subagents it kept for later frames.
        const dropSettledSubagents = Effect.fnUntraced(function* (
          nativeThreadId: string,
          settledToolUseIds: ReadonlySet<string>,
        ) {
          if (settledToolUseIds.size === 0) return;
          const buffered = (yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages;
          const messages = buffered ?? [];
          const settledTaskIds = new Set(
            messages.flatMap((entry) =>
              entry.type === "system" &&
              entry.subtype === "task_started" &&
              entry.tool_use_id !== undefined &&
              settledToolUseIds.has(entry.tool_use_id)
                ? [entry.task_id]
                : [],
            ),
          );
          const kept = messages.filter((entry) => {
            const parentToolUseId = parentToolUseIdFromSdkMessage(entry);
            return (
              (parentToolUseId === null || !settledToolUseIds.has(parentToolUseId)) &&
              !(entry.type === "system" && "task_id" in entry && settledTaskIds.has(entry.task_id))
            );
          });
          if (kept.length === messages.length) return;
          yield* replaceWakeBuffer(nativeThreadId, buffered, kept, settledTaskIds);
        });

        // After a retired wake releases its latch, a wake buffered behind it has had no offer of its own.
        const offerBufferedWake = Effect.fnUntraced(function* (nativeThreadId: string) {
          const messages = (yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages ?? [];
          if (yield* holdsBufferedWake(nativeThreadId, messages))
            yield* offerWakeContinuation(nativeThreadId);
        });

        const holdsBufferedWake = Effect.fnUntraced(function* (
          nativeThreadId: string,
          messages: ReadonlyArray<SDKMessage>,
        ) {
          const reports = (yield* Ref.get(wakeReportsByNativeThread)).reports.get(nativeThreadId);
          // A lifecycle result ends no turn, and closes the root frames before it.
          return (
            messages
              .slice(messages.findLastIndex(isClaudeEmptyTaskNotificationSuccess) + 1)
              .some(isClaudeRootTurnFrame) ||
            messages.some(
              (entry) =>
                (entry.type === "result" && !isClaudeEmptyTaskNotificationSuccess(entry)) ||
                (entry.type === "system" &&
                  entry.subtype === "task_notification" &&
                  reports?.get(entry.task_id)?.report.kind === "subagent"),
            )
          );
        });

        // Untraced like the roster message handling: it runs for every streamed roster change.
        const emitRosterUpdate = Effect.fnUntraced(function* (
          nativeThreadId: string,
          activeContext: ActiveClaudeTurnContext | null,
        ) {
          const baseThread =
            activeContext?.input.providerThread ??
            (yield* Ref.get(lastProviderThreadByNativeThread)).get(nativeThreadId);
          if (baseThread === undefined) {
            return;
          }
          const status =
            activeContext === null
              ? ("idle" as const)
              : baseThread.status === "idle"
                ? ("active" as const)
                : baseThread.status;
          yield* emitProviderThreadRoster({
            nativeThreadId,
            providerThread: baseThread,
            status,
          });
        });

        const listBackgroundTask = (
          activeContext: ActiveClaudeTurnContext | null,
          toolUseId: string | undefined,
          task: OrchestrationV2PendingBackgroundTask,
        ): ClaudeBackgroundTaskListing => {
          // A background subagent keeps launching shells after the root turn settles.
          const launch =
            toolUseId === undefined
              ? undefined
              : (activeContext?.toolCalls.get(toolUseId) ?? subagentToolCalls.get(toolUseId));
          const command =
            launch?.classification.itemType === "command_execution" ||
            launch?.toolName === "Monitor"
              ? firstStringInputField(launch.input, ["command"])
              : undefined;
          if (launch === undefined || command === undefined) return { task, command: undefined };
          return {
            task: {
              command: backgroundWorkTextPreview(command),
              itemId: idAllocator.derive.turnItemFromProviderItem({
                driver: CLAUDE_PROVIDER,
                nativeItemId: launch.nativeItemId,
              }),
              sourceThreadId: launch.threadId,
              ...task,
            },
            command,
          };
        };

        const applyBackgroundTaskRosterMessage = Effect.fnUntraced(function* (input: {
          readonly nativeThreadId: string;
          readonly message: SDKMessage;
          readonly activeContext: ActiveClaudeTurnContext | null;
        }) {
          const message = input.message;
          let rosterChanged = false;

          if (isClaudeBackgroundTasksChangedMessage(message)) {
            const roster = Reflect.get(message, "tasks");
            if (!Array.isArray(roster)) {
              return false;
            }
            const listings: ClaudeBackgroundTaskListing[] = [];
            const listedTaskIds = new Set(
              roster.flatMap((entry) => {
                const taskId =
                  entry !== null && typeof entry === "object"
                    ? Reflect.get(entry, "task_id")
                    : undefined;
                return typeof taskId === "string" ? [taskId] : [];
              }),
            );
            const monitorTasks = yield* endClaudeMonitorTasks(
              (taskId, task) =>
                task.nativeThreadId === input.nativeThreadId && !listedTaskIds.has(taskId),
            );
            const toolUseIds = new Map(yield* Ref.get(toolUseIdsByTaskId));
            // A live task keeps its tool call after the bounded map evicts it.
            const current = rosterForNativeThread(
              yield* Ref.get(pendingBackgroundTasksByNativeThread),
              input.nativeThreadId,
            );
            for (const [taskId, task] of current) {
              if (task.nativeItemId !== undefined && !toolUseIds.has(taskId)) {
                toolUseIds.set(taskId, task.nativeItemId);
              }
            }
            for (const entry of roster) {
              const task = parseClaudeBackgroundTaskEntry(entry, monitorTasks, toolUseIds);
              if (task !== null) {
                // A foreground command Claude moved to the background first appears here.
                listings.push(listBackgroundTask(input.activeContext, task.nativeItemId, task));
              }
            }
            yield* replacePendingBackgroundTasks(input.nativeThreadId, listings);
            rosterChanged = true;
          } else if (message.type === "system" && message.subtype === "task_started") {
            if (!isClaudeNonSubagentTask(message)) {
              return false;
            }
            const toolUseId = message.tool_use_id?.trim() || undefined;
            if (toolUseId !== undefined) {
              // A foreground command can move to the background later, so remember every one.
              yield* Ref.update(toolUseIdsByTaskId, (current) => {
                const updated = new Map(current).set(message.task_id, toolUseId);
                for (const oldest of updated.keys()) {
                  if (updated.size <= 64) break;
                  updated.delete(oldest);
                }
                return updated;
              });
            }
            if (message.is_backgrounded === false) {
              return false;
            }
            yield* upsertPendingBackgroundTask(
              input.nativeThreadId,
              listBackgroundTask(
                input.activeContext,
                message.tool_use_id,
                claudePendingBackgroundTask({
                  taskId: message.task_id,
                  taskType: claudeTaskTypeFromSdkMessage(message),
                  startedByMonitor: yield* isClaudeMonitorTask({
                    nativeThreadId: input.nativeThreadId,
                    taskId: message.task_id,
                    toolUseId: message.tool_use_id,
                  }),
                  description:
                    typeof message.description === "string" ? message.description : undefined,
                  parentTaskId: Reflect.get(message, "parent_task_id"),
                  toolUseId,
                }),
              ),
            );
            rosterChanged = true;
          } else if (message.type === "system" && message.subtype === "task_notification") {
            yield* endClaudeMonitorTasks((taskId) => taskId === message.task_id);
            yield* Ref.update(toolUseIdsByTaskId, (current) => {
              if (!current.has(message.task_id)) return current;
              const updated = new Map(current);
              updated.delete(message.task_id);
              return updated;
            });
            const turn = input.activeContext;
            const notifiedTask =
              turn !== null &&
              turn === (yield* Ref.get(activeTurn)) &&
              (yield* isWakeEligibleOpaqueBackgroundTaskOnNativeThread(
                input.nativeThreadId,
                message.task_id,
              ))
                ? (rosterForNativeThread(
                    yield* Ref.get(pendingBackgroundTasksByNativeThread),
                    input.nativeThreadId,
                  ).get(message.task_id) ??
                  (yield* Ref.get(lastProviderThreadByNativeThread))
                    .get(input.nativeThreadId)
                    ?.pendingBackgroundTasks?.find((task) => task.taskId === message.task_id))
                : undefined;
            const removed = yield* clearPendingBackgroundTask(
              input.nativeThreadId,
              message.task_id,
            );
            yield* clearTaskIdFromNativeThreadSet(
              wakeEligibleBackgroundTasksByNativeThread,
              input.nativeThreadId,
              message.task_id,
            );
            if (turn !== null && notifiedTask !== undefined) {
              const held = heldTurnNotificationsByNativeThread.get(input.nativeThreadId);
              if (held?.turn === turn) held.tasks.set(notifiedTask.taskId, notifiedTask);
              else {
                yield* releaseHeldTurnNotifications(input.nativeThreadId);
                heldTurnNotificationsByNativeThread.set(input.nativeThreadId, {
                  turn,
                  tasks: new Map([[notifiedTask.taskId, notifiedTask]]),
                });
              }
            }
            rosterChanged = removed;
          }

          if (!rosterChanged) {
            return false;
          }

          yield* emitRosterUpdate(input.nativeThreadId, input.activeContext);
          return true;
        });

        const settledTurnForSubagentFrame = Effect.fnUntraced(function* (
          nativeThreadId: string,
          message: SDKMessage,
        ) {
          const settled = settledTurnByNativeThread.get(nativeThreadId);
          if (settled === undefined) {
            return null;
          }
          const userResults = claudeToolResultBlocksFromUserMessage(message);
          if (
            message.type === "user" &&
            userResults.length > 0 &&
            userResults.length === message.message.content.length &&
            userResults.every(
              (toolResult) => findToolCall(settled, toolResult.tool_use_id) !== undefined,
            )
          ) {
            return settled;
          }
          const bufferedStarts = (
            (yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages ?? []
          ).flatMap((entry) =>
            entry.type === "system" &&
            entry.subtype === "task_started" &&
            !isClaudeNonSubagentTask(entry)
              ? [entry]
              : [],
          );
          const parentToolUseId = parentToolUseIdFromSdkMessage(message);
          const taskId =
            message.type === "system" && message.subtype === "task_progress"
              ? message.task_id
              : parentToolUseId === null
                ? undefined
                : (yield* Ref.get(sessionSubagentTaskIdsByToolUseId)).get(parentToolUseId);
          const returnedToolUseIds = new Set(
            [...claudeToolResultBlocksFromAssistantMessage(message), ...userResults].map(
              (toolResult) => toolResult.tool_use_id,
            ),
          );
          if (
            bufferedStarts.some(
              (start) =>
                start.task_id === taskId ||
                (start.tool_use_id !== undefined &&
                  (start.tool_use_id === parentToolUseId ||
                    returnedToolUseIds.has(start.tool_use_id))),
            )
          ) {
            return null;
          }
          if (taskId === undefined) {
            return parentToolUseId === null ? null : settled;
          }
          if (
            returnedToolUseIds.size > 0 &&
            bufferedStarts.some((start) => start.tool_use_id === undefined)
          ) {
            return null;
          }
          const subagent = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
          return subagent?.task.status === "running" ? settled : null;
        });

        const handleSdkMessageFrame = Effect.fnUntraced(function* (input: {
          readonly query: ClaudeAgentSdkQuerySession;
          readonly message: SDKMessage;
          readonly replayed?: boolean;
        }) {
          const liveQuery = yield* Ref.get(queryContext);
          if (liveQuery?.query !== input.query) {
            return;
          }

          const message = input.message;
          if (message.type === "prompt_suggestion") {
            // Arrives after `result`; offer it only while the completed turn is still the latest.
            // A continuation can settle from buffered frames first, so its suggestion may be a user turn's.
            const settled = settledTurnByNativeThread.get(liveQuery.nativeThreadId);
            const text = message.suggestion.trim();
            if (
              settled !== undefined &&
              !isClaudeProviderContinuationTurn(settled.input) &&
              text.length > 0 &&
              !repeatsAttachmentPrompt(settled.input, text) &&
              (yield* Ref.get(activeTurn)) === null
            ) {
              yield* emitProviderEvent({
                type: "prompt_suggestion.updated",
                driver: CLAUDE_PROVIDER,
                threadId: settled.input.threadId,
                runId: settled.input.runId,
                text,
              });
            }
            return;
          }
          // Track before routing: idle-wake Monitors report tasks before replaying their tool calls.
          yield* trackClaudeMonitorCalls(message);
          yield* trackClaudeScheduledWakeup(liveQuery.nativeThreadId, message);
          // Update before routing because the idle wake gate reads this.
          if (
            message.type === "system" &&
            message.subtype === "task_started" &&
            !isClaudeNonSubagentTask(message) &&
            (message.spawn_depth ?? 1) > 1
          ) {
            yield* Ref.update(nestedSubagentTaskIds, (current) =>
              current.has(message.task_id) ? current : new Set(current).add(message.task_id),
            );
          }
          if (message.type === "rate_limit_event") {
            const rateLimitInfo = message.rate_limit_info;
            if (!rateLimitInfo) return;
            const names = adapterOptions.scopedLimitNames
              ? yield* Ref.get(adapterOptions.scopedLimitNames)
              : { overageIncluded: undefined };
            const update = claudeRateLimitEventToUpdate(rateLimitInfo, names);
            const now = yield* DateTime.now;
            if (update && adapterOptions.onUsageLimits) {
              yield* adapterOptions.onUsageLimits({
                ...update,
                checkedAt: DateTime.formatIso(now),
              });
            }
            const context = yield* Ref.get(activeTurn);
            if (context === null) {
              yield* bufferWakeMessage({
                nativeThreadId: liveQuery.nativeThreadId,
                source: liveQuery.query,
                message,
              });
              return;
            }
            const overageAllowed =
              rateLimitInfo.overageStatus === "allowed" ||
              rateLimitInfo.overageStatus === "allowed_warning" ||
              rateLimitInfo.isUsingOverage === true ||
              rateLimitInfo.overageInUse === true;
            const blocked = rateLimitInfo.status === "rejected" && !overageAllowed;
            const limitType = rateLimitInfo.rateLimitType ?? "unknown";
            const parsedResetAt = claudeUsageLimitResetAt(rateLimitInfo.resetsAt);
            if (limitType === "five_hour" && parsedResetAt !== null) {
              context.fiveHourRateLimitResetAt = parsedResetAt;
            }
            if (blocked) {
              context.rejectedRateLimitTypes.add(limitType);
              context.rateLimitResetTimes.set(limitType, parsedResetAt);
              context.networkRetryEvidence.recordedNonNetworkFailure = true;
            } else if (
              rateLimitInfo.status === "allowed" ||
              rateLimitInfo.status === "allowed_warning" ||
              overageAllowed
            ) {
              context.rejectedRateLimitTypes.delete(limitType);
              context.rateLimitResetTimes.delete(limitType);
            }
            if (blocked) {
              const limitKey = `${limitType}:${rateLimitInfo.resetsAt ?? "unknown"}`;
              if (!context.announcedUsageLimits.has(limitKey)) {
                context.announcedUsageLimits.add(limitKey);
                const nativeItemId = `usage-limit:${context.providerTurnId}:${limitKey}`;
                const notice = describeClaudeUsageLimit(
                  rateLimitInfo,
                  DateTime.toEpochMillis(now),
                  names,
                );
                yield* emitProviderEvent({
                  type: "turn_item.updated",
                  driver: CLAUDE_PROVIDER,
                  turnItem: {
                    id: idAllocator.derive.turnItemFromProviderItem({
                      driver: CLAUDE_PROVIDER,
                      nativeItemId,
                    }),
                    threadId: context.input.threadId,
                    runId: context.input.runId,
                    nodeId: context.input.rootNodeId,
                    providerThreadId: context.input.providerThread.id,
                    providerTurnId: context.providerTurnId,
                    nativeItemRef: {
                      driver: CLAUDE_PROVIDER,
                      nativeId: nativeItemId,
                      strength: "weak",
                    },
                    parentItemId: null,
                    ordinal: yield* resolveItemOrdinal(context, nativeItemId),
                    type: "system_notice",
                    status: "completed",
                    title: notice,
                    message: notice,
                    startedAt: now,
                    completedAt: now,
                    updatedAt: now,
                  },
                });
              }
            }
            return;
          }
          const context =
            (yield* Ref.get(activeTurn)) ??
            (yield* settledTurnForSubagentFrame(liveQuery.nativeThreadId, message));
          if (context === null) {
            if (isClaudeLocalCommandEcho(message) || isClaudeConversationNotFoundResult(message)) {
              return;
            }
            yield* applyWorkflowProgressWithoutTurn(message);
            // Buffer wake evidence before clearing the task from the roster.
            if (message.type === "system" && message.subtype === "task_notification") {
              yield* bufferWakeMessage({
                nativeThreadId: liveQuery.nativeThreadId,
                source: liveQuery.query,
                message,
              });
              yield* applyBackgroundTaskRosterMessage({
                nativeThreadId: liveQuery.nativeThreadId,
                message,
                activeContext: null,
              });
              const registered = (yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id);
              const settled = settledTurnByNativeThread.get(liveQuery.nativeThreadId);
              const hasBufferedStart =
                (yield* Ref.get(wakeBuffers))
                  .get(liveQuery.nativeThreadId)
                  ?.messages.some(
                    (entry) =>
                      entry.type === "system" &&
                      entry.subtype === "task_started" &&
                      entry.task_id === message.task_id,
                  ) ?? false;
              const canApplyOutcome =
                subagentStopOutcomes.has(message.task_id) ||
                (!hasBufferedStart && registered?.task.workflow === undefined);
              if (registered !== undefined && settled !== undefined && canApplyOutcome) {
                yield* discardBufferedSubagentStarts(
                  liveQuery.nativeThreadId,
                  message.task_id,
                  message,
                );
                yield* updateClaudeSubagentNode({
                  context: settled,
                  taskId: message.task_id,
                  ...(message.tool_use_id === undefined ? {} : { toolUseId: message.tool_use_id }),
                  workflowFrame: message,
                  nativeOutcome: message,
                  result: claudeNotificationResult({
                    summary: message.summary,
                    title: registered.task.title,
                    status: message.status,
                    forkedSkill:
                      registered.forkedSkill === true ||
                      forkedSkillToolUseIdsByTaskId.has(message.task_id),
                  }),
                  status: claudeTaskOutcome(message.status),
                  onlyIfRunningInRun: registered.task.runId,
                });
              }
            } else {
              yield* applyBackgroundTaskRosterMessage({
                nativeThreadId: liveQuery.nativeThreadId,
                message,
                activeContext: null,
              });
              yield* bufferWakeMessage({
                nativeThreadId: liveQuery.nativeThreadId,
                source: liveQuery.query,
                message,
              });
            }
            return;
          }
          if (context === (yield* Ref.get(activeTurn))) {
            if (message.type === "auth_status" && message.error !== undefined) {
              context.networkRetryEvidence.recordedNonNetworkFailure = true;
            }
            // The next tool round's request carries every notice held so far.
            if (
              message.type === "user" &&
              message.parent_tool_use_id == null &&
              claudeToolResultBlocksFromUserMessage(message).length > 0 &&
              heldTurnNotificationsByNativeThread.get(liveQuery.nativeThreadId)?.turn === context
            ) {
              heldTurnNotificationsByNativeThread.delete(liveQuery.nativeThreadId);
            }
            if (
              message.type === "system" &&
              message.subtype === "task_started" &&
              (message.spawn_depth ?? 1) <= 1
            ) {
              context.startedForegroundTaskIds.add(message.task_id);
            }
            const lifecycle = claudePromptLifecycle(message);
            if (
              (message.type === "system" &&
                message.subtype === "status" &&
                message.status === "requesting") ||
              (lifecycle?.state === "started" && lifecycle.uuid === context.promptUuid) ||
              (message.type === "stream_event" && !message.parent_tool_use_id)
            ) {
              // The first request can take seconds after startup. Show normal turn activity while it runs.
              if (reportedStartupPhase !== undefined) yield* reportStartupPhase(undefined);
              yield* armUnansweredRequestWatch(context);
            } else if (
              // Background tasks from earlier turns keep streaming while the root request hangs.
              // Only the root starts depth-1 tasks, so such a start (a forked skill) is this turn's.
              Reflect.get(message, "parent_tool_use_id") == null &&
              !(
                message.type === "system" &&
                message.subtype.startsWith("task_") &&
                !(message.subtype === "task_started" && (message.spawn_depth ?? 1) <= 1)
              )
            ) {
              context.unansweredRequestSince = undefined;
              yield* clearTurnWatch(context, "unansweredRequestWatch");
              if (reportedStartupPhase !== undefined) yield* reportStartupPhase(undefined);
            }
          }
          const focusedPlugin = claudeFocusRequestedPanePlugin(message);
          if (
            focusedPlugin !== null &&
            !liveQuery.stalledShutdown &&
            context === (yield* Ref.get(activeTurn))
          ) {
            yield* Effect.logWarning("orchestration-v2.claude-mod-pane-focus-unsupported", {
              providerTurnId: context.providerTurnId,
              plugin: focusedPlugin,
            });
            liveQuery.stopping = true;
            yield* finalizeActiveTurn({
              context,
              status: "failed",
              completedAt: yield* DateTime.now,
              failure: makeProviderFailure({
                class: "provider_error",
                code: "claude_mod_ui_unsupported",
                message: `The Claude Code mod "${focusedPlugin}" is waiting for input in its terminal pane, which Onicode cannot show. Disable the mod for sessions run from Onicode, or run the task in the Claude Code terminal.`,
              }),
            });
            // Closing ends the CLI process and abandons the held tool call
            // without answering it. Not interrupt: the held CLI may never ack it.
            yield* liveQuery.query.close.pipe(Effect.ignore);
            return;
          }
          const stopHookFeedback = claudeStopHookFeedback(message);
          if (
            message.type === "user" &&
            stopHookFeedback !== undefined &&
            nextClaudeGoal(goalsByNativeThread.get(liveQuery.nativeThreadId) ?? null, message) ===
              undefined
          ) {
            const now = yield* DateTime.now;
            // Claude ended its native turn on this reply; the run continues only for the hook.
            // Cleared once published, so a later segment never republishes or cuts it off.
            const answer = context.assistant.lastReply;
            context.assistant.lastReply = null;
            if (answer !== null) {
              yield* publishAssistantArtifacts({
                context,
                ...answer,
                createdAt: answer.startedAt,
                status: "completed",
                completedAt: now,
                finalAnswer: true,
              });
            }
            const nativeItemId =
              message.uuid ?? `stop-hook:${context.providerTurnId}:${context.itemOrdinals.size}`;
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CLAUDE_PROVIDER,
              turnItem: {
                id: idAllocator.derive.turnItemFromProviderItem({
                  driver: CLAUDE_PROVIDER,
                  nativeItemId,
                }),
                threadId: context.input.threadId,
                runId: context.input.runId,
                nodeId: context.input.rootNodeId,
                providerThreadId: context.input.providerThread.id,
                providerTurnId: context.providerTurnId,
                nativeItemRef: {
                  driver: CLAUDE_PROVIDER,
                  nativeId: nativeItemId,
                  strength: message.uuid === undefined ? "weak" : "strong",
                },
                parentItemId: null,
                ordinal: yield* resolveItemOrdinal(context, nativeItemId),
                type: "notification",
                status: "completed",
                title: "Stop hook asked Claude to continue",
                source: { kind: "system" },
                outcome: "updated",
                summary: "Stop hook asked Claude to continue",
                detail: stopHookFeedback.trim(),
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            });
          }
          yield* trackClaudeGoal({ nativeThreadId: liveQuery.nativeThreadId, context, message });

          if (message.type === "system" && message.subtype === "init" && input.replayed !== true) {
            // Plan mode ends only through ExitPlanMode; without it a session would stay stuck in plan.
            if (
              message.permissionMode === "plan" &&
              Array.isArray(message.tools) &&
              !message.tools.includes("ExitPlanMode") &&
              context.queryPolicy.tools === undefined
            ) {
              const target = (yield* queryPolicyForTurn({
                ...context.input,
                runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
                  ...context.input.runtimePolicy,
                  interactionMode: "default",
                }),
              })).permissionMode;
              liveQuery.permissionMode = yield* liveQuery.query.setPermissionMode(target).pipe(
                Effect.map((mode) => mode ?? target),
                Effect.catchTags({
                  ClaudeAgentSdkQueryRunnerError: () =>
                    liveQuery.query
                      .setPermissionMode("default")
                      .pipe(Effect.map((mode) => mode ?? "default")),
                }),
                Effect.catchTags({
                  ClaudeAgentSdkQueryRunnerError: (error) =>
                    Effect.logWarning("orchestration-v2.claude-plan-mode-exit-failed", {
                      providerTurnId: context.providerTurnId,
                      error: error.message,
                    }).pipe(Effect.as(liveQuery.permissionMode)),
                }),
              );
            }
            const substitution = claudeModelSubstitution(
              modelCatalog,
              compileClaudeModelSelection(context.input.modelSelection, modelCatalog).apiModelId,
              message.model,
            );
            const threadId = context.input.threadId;
            const key = substitution && `${substitution.requested}\0${substitution.reported}`;
            if (key && announcedModelSubstitutions.get(threadId) !== key) {
              announcedModelSubstitutions.delete(threadId);
              announcedModelSubstitutions.set(threadId, key);
              if (announcedModelSubstitutions.size > 1000) {
                const oldest = announcedModelSubstitutions.keys().next().value;
                if (oldest !== undefined) announcedModelSubstitutions.delete(oldest);
              }
              const now = yield* DateTime.now;
              const nativeItemId = `model-substitution:${context.providerTurnId}`;
              const notice = `Claude Code is running ${substitution.reported} instead of the selected ${substitution.requested}.`;
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver: CLAUDE_PROVIDER,
                turnItem: {
                  id: idAllocator.derive.turnItemFromProviderItem({
                    driver: CLAUDE_PROVIDER,
                    nativeItemId,
                  }),
                  threadId,
                  runId: context.input.runId,
                  nodeId: context.input.rootNodeId,
                  providerThreadId: context.input.providerThread.id,
                  providerTurnId: context.providerTurnId,
                  nativeItemRef: {
                    driver: CLAUDE_PROVIDER,
                    nativeId: nativeItemId,
                    strength: "weak",
                  },
                  parentItemId: null,
                  ordinal: yield* resolveItemOrdinal(context, nativeItemId),
                  type: "system_notice",
                  status: "completed",
                  title: notice,
                  message: notice,
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                },
              });
            }
          }

          if (message.type === "stream_event" && !message.parent_tool_use_id) {
            const event = message.event;
            if (
              (event.type === "content_block_start" &&
                (event.content_block.type === "tool_use" ||
                  (event.content_block.type === "text" && event.content_block.text.length > 0) ||
                  (event.content_block.type === "thinking" &&
                    event.content_block.thinking.length > 0))) ||
              (event.type === "content_block_delta" &&
                ((event.delta.type === "text_delta" && event.delta.text.length > 0) ||
                  (event.delta.type === "thinking_delta" && event.delta.thinking.length > 0) ||
                  (event.delta.type === "input_json_delta" && event.delta.partial_json.length > 0)))
            ) {
              context.networkRetryEvidence.modelOutputAfterLastRetry = true;
            }
            const reasoning = context.reasoning;
            if (event.type === "message_start") {
              reasoning.messageId = event.message.id;
              reasoning.streamBlocks.clear();
              context.assistant.streamBlocks.clear();
              const usage: ClaudeMessageUsage = event.message.usage ?? {};
              context.streamUsage = {
                messageId: event.message.id,
                reported: new Set(measuredClaudeUsageFields(usage)),
                usage,
              };
              yield* emitContextUsage(context, usage, true);
            } else if (event.type === "message_delta") {
              const usage: typeof event.usage | null | undefined = event.usage;
              const stream = context.streamUsage;
              if (stream?.usage && usage != null) {
                stream.usage = mergeClaudeStreamUsage(stream.usage, usage);
                for (const field of reportedClaudeUsageFields(usage)) stream.reported.add(field);
                yield* emitContextUsage(context, stream.usage);
              }
            } else if (
              event.type === "content_block_start" &&
              event.content_block.type === "thinking" &&
              reasoning.messageId !== null
            ) {
              const index = reasoning.nextBlockIndex.get(reasoning.messageId) ?? 0;
              reasoning.nextBlockIndex.set(reasoning.messageId, index + 1);
              const itemId = `${reasoning.messageId}:thinking:${index}`;
              reasoning.streamBlocks.set(event.index, itemId);
              yield* ensureReasoningBlock(context, itemId);
              yield* reasoningDeltas.append({
                turnId: context.nativeTurnId,
                itemId,
                delta: event.content_block.thinking,
              });
            } else if (
              event.type === "content_block_delta" &&
              event.delta.type === "thinking_delta"
            ) {
              const itemId = reasoning.streamBlocks.get(event.index);
              if (itemId !== undefined) {
                yield* reasoningDeltas.append({
                  turnId: context.nativeTurnId,
                  itemId,
                  delta: event.delta.thinking,
                });
              }
            } else if (
              event.type === "content_block_start" &&
              event.content_block.type === "text" &&
              reasoning.messageId !== null
            ) {
              const assistant = context.assistant;
              const index = assistant.nextBlockIndex.get(reasoning.messageId) ?? 0;
              assistant.nextBlockIndex.set(reasoning.messageId, index + 1);
              const itemId = `${reasoning.messageId}:text:${index}`;
              assistant.streamBlocks.set(event.index, itemId);
              assistant.lastReply = null;
              assistant.streamItems.set(itemId, {
                startedAt: yield* DateTime.now,
                status: "completed",
                text: null,
              });
              yield* resolveItemOrdinal(context, itemId);
              yield* assistantDeltas.append({
                turnId: context.nativeTurnId,
                itemId,
                delta: event.content_block.text,
              });
            } else if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
              const itemId = context.assistant.streamBlocks.get(event.index);
              if (itemId !== undefined) {
                yield* assistantDeltas.append({
                  turnId: context.nativeTurnId,
                  itemId,
                  delta: event.delta.text,
                });
              }
            } else if (event.type === "content_block_stop") {
              const itemId = reasoning.streamBlocks.get(event.index);
              if (itemId !== undefined) {
                yield* reasoningDeltas.complete({
                  turnId: context.nativeTurnId,
                  itemId,
                  emitEmpty: false,
                });
                reasoning.streamBlocks.delete(event.index);
              }
              const textItemId = context.assistant.streamBlocks.get(event.index);
              const textItem =
                textItemId === undefined
                  ? undefined
                  : context.assistant.streamItems.get(textItemId);
              if (textItemId !== undefined && textItem !== undefined) {
                textItem.text = yield* assistantDeltas.complete({
                  turnId: context.nativeTurnId,
                  itemId: textItemId,
                  emitEmpty: false,
                });
                context.assistant.streamBlocks.delete(event.index);
              }
            }
            return;
          }
          // Snapshot text the stream did not deliver, once any of it streamed.
          const unstreamedSnapshotText: Array<string> = [];
          let streamedSnapshotReply: NonNullable<
            ActiveClaudeTurnContext["assistant"]["lastReply"]
          > | null = null;
          if (
            message.type === "assistant" &&
            !message.parent_tool_use_id &&
            !context.reasoning.snapshots.has(message.uuid)
          ) {
            context.reasoning.snapshots.add(message.uuid);
            // The SDK snapshots each completed block; count thinking blocks separately to preserve streamed ids.
            for (const block of message.message.content) {
              if (block.type === "text") {
                const assistant = context.assistant;
                const index = assistant.snapshotBlockIndex.get(message.message.id) ?? 0;
                assistant.snapshotBlockIndex.set(message.message.id, index + 1);
                const itemId = `${message.message.id}:text:${index}`;
                const streamed = assistant.streamItems.get(itemId);
                if (streamed === undefined) {
                  unstreamedSnapshotText.push(block.text);
                } else {
                  const text =
                    streamed.text !== null && (!block.text || block.text === streamed.text)
                      ? streamed.text
                      : yield* assistantDeltas.complete({
                          turnId: context.nativeTurnId,
                          itemId,
                          ...(block.text ? { finalText: block.text } : {}),
                          emitEmpty: false,
                        });
                  streamed.text = text;
                  if (text.length > 0) {
                    streamedSnapshotReply = {
                      nativeItemId: itemId,
                      text,
                      startedAt: streamed.startedAt,
                    };
                  }
                }
              }
              if (block.type !== "thinking") {
                const update = context.reasoning.lastThinking;
                context.reasoning.lastThinking = null;
                if (
                  block.type === "tool_use" &&
                  update !== null &&
                  update.text.trim() !== "" &&
                  update.messageId === message.message.id &&
                  update.followsThinking &&
                  claudeWritesUpdatesAsThinking(message.message.model)
                ) {
                  yield* emitAssistantTextArtifacts({
                    context,
                    nativeItemId: update.itemId,
                    text: update.text,
                  });
                }
                continue;
              }
              const index = context.reasoning.snapshotBlockIndex.get(message.message.id) ?? 0;
              context.reasoning.snapshotBlockIndex.set(message.message.id, index + 1);
              const itemId = `${message.message.id}:thinking:${index}`;
              yield* ensureReasoningBlock(context, itemId);
              const finalText = block.thinking || context.reasoning.blocks.get(itemId)?.text;
              const completedText = yield* reasoningDeltas.complete({
                turnId: context.nativeTurnId,
                itemId,
                ...(finalText ? { finalText } : {}),
                emitEmpty: false,
              });
              const previous = context.reasoning.lastThinking;
              // Empty thinking from default display still precedes a pre-tool update.
              context.reasoning.lastThinking = {
                messageId: message.message.id,
                itemId,
                text: completedText,
                followsThinking: previous !== null && previous.messageId === message.message.id,
              };
            }
            // A repeated snapshot frame must not re-emit streamed text under its uuid.
            if (streamedSnapshotReply !== null && unstreamedSnapshotText.join("").length === 0) {
              context.assistant.emittedNativeItemIds.add(message.uuid);
            }
          }

          if (message.type === "assistant" && input.replayed !== true) {
            if (message.parent_tool_use_id === null) {
              if (
                isClaudeNonNetworkAssistantError(message.error) ||
                hasClaudeCorruptedMediaAssistantText(message)
              ) {
                context.networkRetryEvidence.recordedNonNetworkFailure = true;
              }
              if (hasClaudeModelOutput(message)) {
                context.networkRetryEvidence.modelOutputAfterLastRetry = true;
              }
              // CLI notices and API errors arrive as assistant messages from "<synthetic>".
              if (message.message.model && message.message.model !== "<synthetic>") {
                context.rootModels.add(message.message.model);
                context.executedModel = resolveClaudeReportedModelSlug(
                  modelCatalog,
                  message.message.model,
                );
              }
              // Subagent uuids exist only in the sidechain transcript, so resume and fork cannot target them.
              // Synthetic CLI API error placeholders are not real assistant turns either.
              if (!isClaudeSyntheticApiErrorAssistantMessage(message)) {
                context.nativeMessageCursor = message.uuid;
              }
              context.latestAssistantRateLimit =
                message.error === "rate_limit" ? { type: null, resetAt: null } : null;
              if (message.error === "rate_limit" && isClaudeBlockedAssistantRateLimit(message)) {
                const info = message.api_error_params.rate_limit_info;
                const overageAllowed =
                  info.overageStatus === "allowed" ||
                  info.overageStatus === "allowed_warning" ||
                  info.isUsingOverage === true ||
                  info.overageInUse === true;
                if (!overageAllowed) {
                  context.latestAssistantRateLimit = {
                    type: typeof info.rateLimitType === "string" ? info.rateLimitType : "unknown",
                    resetAt: claudeUsageLimitResetAt(info.resetsAt),
                  };
                }
              }
              if (message.error === "authentication_failed") {
                context.authenticationFailureMessage = claudeSignedOutMessage({
                  configDir: adapterOptions.environment.CLAUDE_CONFIG_DIR,
                  cwd: path.resolve(context.input.runtimePolicy.cwd ?? "."),
                });
              }
            }
          }

          if (
            message.type === "system" &&
            message.subtype === "status" &&
            (message.compact_result !== undefined ||
              (message.status === null && message.permissionMode === undefined))
          ) {
            // The CLI reports a compaction it aborted for our interrupt as failed.
            const failed =
              message.compact_result === "failed" &&
              !(yield* Ref.get(interruptedTurns)).has(context.providerTurnId);
            if (message.compact_result !== undefined) {
              context.compactionFailure = failed ? { message: message.compact_error } : null;
            }
            if (context.compaction?.status === "running") {
              const now = yield* DateTime.now;
              context.compaction = {
                ...context.compaction,
                status:
                  message.compact_result === "success"
                    ? "completed"
                    : failed
                      ? "failed"
                      : "interrupted",
                title:
                  message.compact_result === "success"
                    ? "Context compacted"
                    : failed
                      ? "Context compaction failed"
                      : "Context compaction stopped",
                ...(failed && message.compact_error ? { summary: message.compact_error } : {}),
                completedAt: now,
                updatedAt: now,
              };
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver: CLAUDE_PROVIDER,
                turnItem: context.compaction,
              });
              if (message.compact_result !== "success") {
                context.compaction = null;
                const budget = pdfBudgets.get(context.nativeThreadId);
                if (budget !== undefined) budget.compacting = null;
                for (const steer of context.pendingSteers.values()) {
                  steer.pdfReservation.afterCompactionStart = false;
                }
              }
            }
          }

          // Every trigger discards the conversation, so reset whatever the trigger is.
          if (message.type === "conversation_reset") {
            deliveredAppContext.set(context.nativeThreadId, new Map());
            context.appContextOffered = undefined;
            forgetSteerNotes(context);
            if (context.streamUsage !== null) context.streamUsage.usage = null;
            context.compactionTokens = 0;
            yield* emitContextUsage(context, 0);
            return;
          }

          if (
            message.type === "system" &&
            (message.subtype === "compact_boundary" ||
              (message.subtype === "status" && message.status === "compacting"))
          ) {
            if (message.subtype === "status" && context.compaction?.status === "running") return;
            // Native compaction owns this turn, even if it finishes before the watcher catches up.
            yield* Deferred.succeed(context.canPrepareCompaction, false);
            const now = yield* DateTime.now;
            const nativeItemId = message.uuid;
            const compaction =
              (message.subtype === "compact_boundary" ? context.compaction : null) ??
              ({
                id: idAllocator.derive.turnItemFromProviderItem({
                  driver: CLAUDE_PROVIDER,
                  nativeItemId,
                }),
                threadId: context.input.threadId,
                runId: context.input.runId,
                nodeId: context.input.rootNodeId,
                providerThreadId: context.input.providerThread.id,
                providerTurnId: context.providerTurnId,
                nativeItemRef: {
                  driver: CLAUDE_PROVIDER,
                  nativeId: nativeItemId,
                  strength: "strong",
                },
                parentItemId: null,
                ordinal: yield* resolveItemOrdinal(context, nativeItemId),
                type: "compaction",
                driver: CLAUDE_PROVIDER,
                // The SessionStart hook gives the compacted conversation the block back.
                ...(restatedInstructions() === undefined ? {} : { instructionsRestated: true }),
                status: "running",
                title: "Compacting context",
                startedAt: now,
                completedAt: null,
                updatedAt: now,
              } satisfies OrchestrationV2TurnItem);
            if (message.subtype === "status") {
              const budget = pdfBudgets.get(context.nativeThreadId);
              // Offers made while compaction runs are outside the history it
              // removes. Pending reservations must survive its boundary too.
              if (budget !== undefined) budget.compacting = { ...budget.committed };
              for (const steer of context.pendingSteers.values()) {
                steer.pdfReservation.afterCompactionStart = false;
              }
              context.compaction = compaction;
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver: CLAUDE_PROVIDER,
                turnItem: compaction,
              });
              return;
            }
            // A failed or interrupted attempt leaves the retained context in place.
            adoptedCompactions.delete(context.nativeThreadId);
            const budget = pdfBudgets.get(context.nativeThreadId);
            if (budget !== undefined) {
              // Aggregate persisted usage cannot identify attachments in a
              // preserved segment. Retain it conservatively on partial compacts.
              if (
                message.compact_metadata.preserved_segment === undefined &&
                message.compact_metadata.preserved_messages === undefined
              ) {
                const compacted = budget.compacting ?? { ...budget.committed };
                budget.committed.pages -= compacted.pages;
                budget.committed.bytes -= compacted.bytes;
                // Their charge left with the history; a later drop has nothing to refund.
                for (const steer of context.pendingSteers.values()) {
                  const reservation = steer.pdfReservation;
                  if (reservation.delivered && !reservation.afterCompactionStart) {
                    reservation.refunded = true;
                  }
                }
              }
              for (const steer of context.pendingSteers.values()) {
                steer.pdfReservation.afterCompactionStart = false;
              }
              budget.compacting = null;
              yield* persistAttachmentBudget(context.nativeThreadId);
            }
            deliveredAppContext.set(context.nativeThreadId, new Map());
            context.appContextOffered = undefined;
            forgetSteerNotes(context);
            if (context.streamUsage !== null) context.streamUsage.usage = null;
            // The compaction's own request read the cached prefix, but streams no message_start.
            const cacheModel = promptCacheModel(context.input.modelSelection);
            const caches =
              promptCacheByNativeThread.get(context.nativeThreadId) ??
              new Map<string, ClaudePromptCache>();
            const compactedCache = nextClaudePromptCache(
              caches.get(cacheModel),
              { cache_read_input_tokens: 1 },
              compaction.startedAt ?? now,
            );
            if (compactedCache !== undefined) {
              caches.set(cacheModel, compactedCache);
              promptCacheByNativeThread.set(context.nativeThreadId, caches);
            }
            const postTokens = message.compact_metadata.post_tokens;
            const postTokenCount = claudeTokenCount(postTokens);
            const beforeTokenCount = claudeTokenCount(message.compact_metadata.pre_tokens);
            const afterTokenCount =
              postTokenCount !== undefined && postTokenCount > 0 ? postTokenCount : undefined;
            context.compactionTokens = afterTokenCount;
            if (afterTokenCount !== undefined) yield* emitContextUsage(context, afterTokenCount);
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CLAUDE_PROVIDER,
              turnItem: {
                ...compaction,
                status: "completed",
                title: "Context compacted",
                completedAt: compaction.completedAt ?? now,
                updatedAt: now,
                ...(beforeTokenCount === undefined ? {} : { beforeTokenCount }),
                ...(afterTokenCount === undefined ? {} : { afterTokenCount }),
              },
            });
            context.compaction = null;
            return;
          }

          if (
            message.type === "system" &&
            (message.subtype === "model_refusal_fallback" ||
              (message.subtype === "informational" && message.level !== "info"))
          ) {
            context.assistant.noticeTexts.add(message.content);
            // A Stop hook's systemMessage arrives as a passive notice after every turn.
            // Warnings and notices that prevent continuation explain a blocked turn.
            if (
              message.subtype === "informational" &&
              message.level === "notice" &&
              message.content.startsWith("Stop says: ") &&
              message.prevent_continuation !== true
            ) {
              return;
            }
            const now = yield* DateTime.now;
            const nativeItemId = message.uuid;
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CLAUDE_PROVIDER,
              turnItem: {
                id: idAllocator.derive.turnItemFromProviderItem({
                  driver: CLAUDE_PROVIDER,
                  nativeItemId,
                }),
                threadId: context.input.threadId,
                runId: context.input.runId,
                nodeId: context.input.rootNodeId,
                providerThreadId: context.input.providerThread.id,
                providerTurnId: context.providerTurnId,
                nativeItemRef: {
                  driver: CLAUDE_PROVIDER,
                  nativeId: nativeItemId,
                  strength: "strong",
                },
                parentItemId: null,
                ordinal: yield* resolveItemOrdinal(context, nativeItemId),
                type: "system_notice",
                status: "completed",
                title: message.content,
                message: message.content,
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            });
            return;
          }

          if (message.type === "system" && message.subtype === "api_retry") {
            const updatedAt = yield* DateTime.now;
            const attempt = Math.max(1, Math.trunc(message.attempt));
            context.networkRetryEvidence.lastRetryError = message.error;
            context.networkRetryEvidence.lastRetryErrorStatus = message.error_status;
            context.networkRetryEvidence.modelOutputAfterLastRetry = false;
            if (
              message.usage_limit != null ||
              isClaudeNonNetworkAssistantError(message.error) ||
              message.error_status === 401 ||
              message.error_status === 402 ||
              message.error_status === 403 ||
              message.error_status === 429 ||
              message.error_status === 529
            ) {
              context.networkRetryEvidence.recordedNonNetworkFailure = true;
            }
            const previous = (yield* Ref.get(providerRetries)).get(context.providerTurnId);
            const retry: OrchestrationV2ProviderRetry = {
              attempt,
              maxAttempts: Math.max(1, Math.trunc(message.max_retries)),
              retryDelayMs: Math.max(0, Math.trunc(message.retry_delay_ms)),
            };
            const failure = providerFailureFromApiRetry(message);
            const itemOrdinal =
              previous?.itemOrdinal ??
              (yield* resolveItemOrdinal(context, `terminal-failure:${context.providerTurnId}`));
            const state: ActiveClaudeProviderRetry = {
              retry,
              failure,
              startedAt: previous?.startedAt ?? updatedAt,
              lastAttemptAt: updatedAt,
              itemOrdinal,
            };
            yield* Ref.update(providerRetries, (current) => {
              const updated = new Map(current);
              updated.set(context.providerTurnId, state);
              return updated;
            });
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CLAUDE_PROVIDER,
              turnItem: makeProviderRetryTurnItem({
                driver: CLAUDE_PROVIDER,
                threadId: context.input.threadId,
                runId: context.input.runId,
                nodeId: context.input.rootNodeId,
                providerThreadId: context.input.providerThread.id,
                providerTurnId: context.providerTurnId,
                itemOrdinal,
                failure,
                retry,
                status: "running",
                startedAt: state.startedAt,
                updatedAt,
              }),
            });
            // Only the wait is interruptible: a fired failure runs on its own fiber.
            yield* clearTurnWatch(context, "providerRetryWatch");
            context.providerRetryWatch = yield* Effect.sleep(PROVIDER_RETRY_BUDGET_MS).pipe(
              Effect.andThen(
                failExpiredProviderRetry(context, state.lastAttemptAt).pipe(
                  Effect.forkIn(sessionScope),
                ),
              ),
              Effect.forkIn(sessionScope),
            );
            // A turn that settled meanwhile already cleared its watch, so drop the new one too.
            if ((yield* Ref.get(activeTurn)) !== context) {
              yield* clearTurnWatch(context, "providerRetryWatch");
            }
            return;
          }

          if (message.type === "assistant" && input.replayed !== true) {
            if (message.message.model !== "<synthetic>") {
              const now = yield* DateTime.now;
              yield* completeProviderRetry(context, now);
            }
            // CLI-generated <synthetic> frames report zero usage, not context usage.
            if (
              message.parent_tool_use_id === null &&
              message.message.usage != null &&
              message.message.model !== "<synthetic>"
            ) {
              const snapshotUsage = message.message.usage;
              const stream = context.streamUsage;
              if (stream === null || stream.messageId !== message.message.id) {
                context.streamUsage = {
                  messageId: message.message.id,
                  reported: new Set(measuredClaudeUsageFields(snapshotUsage)),
                  usage: snapshotUsage,
                };
                yield* emitContextUsage(context, snapshotUsage);
              } else if (stream.usage !== null) {
                const current = stream.usage;
                const gaps = measuredClaudeUsageFields(snapshotUsage).filter(
                  (field) => !stream.reported.has(field),
                );
                const cacheCreation = current.cache_creation ?? snapshotUsage.cache_creation;
                stream.usage = {
                  ...current,
                  ...(cacheCreation == null ? {} : { cache_creation: cacheCreation }),
                  ...Object.fromEntries(
                    gaps.map((field) => [field, claudeTokenCount(snapshotUsage[field])]),
                  ),
                };
                for (const field of gaps) stream.reported.add(field);
                // Also carries a model or cache lifetime first seen here; repeats are dropped.
                yield* emitContextUsage(context, stream.usage);
              }
            }
            const parentToolUseId = message.parent_tool_use_id;
            const snapshotModel =
              typeof message.message.model === "string" ? message.message.model.trim() : "";
            // "<synthetic>" identifies CLI notices, not the subagent model.
            const model =
              snapshotModel.length === 0 || snapshotModel === "<synthetic>"
                ? undefined
                : canonicalClaudeSubagentModel(modelCatalog, snapshotModel);
            if (parentToolUseId !== null && model !== undefined) {
              const subagent = yield* resolveSubagentByToolUseId(context, parentToolUseId);
              if (subagent === undefined) {
                rememberPendingClaudeSubagentLaunch(
                  pendingSubagentLaunchesByToolUseId,
                  parentToolUseId,
                  { model },
                );
              } else if (subagent.task.status === "running" && subagent.task.model !== model) {
                yield* updateClaudeSubagentNode({
                  context,
                  taskId: subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id),
                  toolUseId: parentToolUseId,
                  model,
                  status: subagent.task.status,
                });
              }
            }
          }

          const frameParentToolUseId = parentToolUseIdFromSdkMessage(message);
          if (
            frameParentToolUseId !== null &&
            (yield* resolveSubagentByToolUseId(context, frameParentToolUseId)) === undefined
          ) {
            const droppedToolUseId = yield* Ref.modify(
              pendingSubagentFramesByToolUseId,
              (current) => {
                const frames = current.get(frameParentToolUseId) ?? [];
                if (frames.length >= PENDING_CLAUDE_SUBAGENT_FRAME_CAP) {
                  return [frameParentToolUseId, current] as const;
                }
                const next = new Map(current).set(frameParentToolUseId, [...frames, message]);
                const oldest = next.keys().next();
                if (next.size > PENDING_CLAUDE_SUBAGENT_CAP && !oldest.done) {
                  next.delete(oldest.value);
                  return [oldest.value, next] as const;
                }
                return [null, next] as const;
              },
            );
            if (droppedToolUseId !== null) {
              yield* Effect.logWarning("orchestration-v2.claude-subagent-frames-dropped", {
                providerTurnId: context.providerTurnId,
                parentToolUseId: droppedToolUseId,
              });
            }
            return;
          }

          if (isClaudeBackgroundTasksChangedMessage(message)) {
            yield* applyBackgroundTaskRosterMessage({
              nativeThreadId: liveQuery.nativeThreadId,
              message,
              activeContext: context,
            });
            return;
          }

          if (message.type === "system" && message.subtype === "task_started") {
            if (isClaudeNonSubagentTask(message)) {
              const tailedCall =
                message.tool_use_id === undefined
                  ? undefined
                  : findToolCall(context, message.tool_use_id);
              if (tailedCall !== undefined && message.is_backgrounded === true) {
                tailedCall.backgrounded = true;
              }
              if (
                liveQuery.taskOutputRoot !== undefined &&
                message.task_type === "local_bash" &&
                // Older Claude Code builds omit the flag on foreground calls.
                message.is_backgrounded !== true &&
                tailedCall?.classification.itemType === "command_execution" &&
                !taskOutputTails.has(tailedCall.nativeItemId)
              ) {
                const itemId = idAllocator.derive.turnItemFromProviderItem({
                  driver: CLAUDE_PROVIDER,
                  nativeItemId: tailedCall.nativeItemId,
                });
                const stop = yield* Deferred.make<void>();
                const fiber = yield* tailClaudeTaskOutput({
                  root: liveQuery.taskOutputRoot,
                  sessionId: message.session_id,
                  taskId: message.task_id,
                  stop,
                  onChunk: (chunk) =>
                    emitProviderEvent({
                      type: "command_output.delta",
                      driver: CLAUDE_PROVIDER,
                      threadId: tailedCall.threadId,
                      itemId,
                      chunk,
                    }),
                }).pipe(
                  Effect.provideService(FileSystem.FileSystem, fileSystem),
                  Effect.provideService(Path.Path, path),
                  Effect.forkIn(sessionScope),
                );
                taskOutputTails.set(tailedCall.nativeItemId, { fiber, stop });
              }
              context.ignoredTaskIds.add(message.task_id);
              yield* applyBackgroundTaskRosterMessage({
                nativeThreadId: liveQuery.nativeThreadId,
                message,
                activeContext: context,
              });
            } else {
              const launch =
                message.tool_use_id === undefined
                  ? undefined
                  : pendingSubagentLaunchesByToolUseId.get(message.tool_use_id);
              if (message.tool_use_id !== undefined) {
                pendingSubagentLaunchesByToolUseId.delete(message.tool_use_id);
              }
              const owner =
                launch?.ownerToolUseId === undefined
                  ? undefined
                  : yield* resolveSubagentByToolUseId(context, launch.ownerToolUseId);
              // Nested subagents default to their owner's model.
              const model = launch?.model ?? owner?.task.model ?? undefined;
              const taskCall =
                message.tool_use_id === undefined
                  ? undefined
                  : context.toolCalls.get(message.tool_use_id);
              const movedTaskBeforeStart =
                message.tool_use_id !== undefined &&
                (taskCall?.backgrounded === true ||
                  context.backgroundedTaskToolUseIds.has(message.tool_use_id));
              if (message.is_backgrounded === true) {
                if (taskCall !== undefined) taskCall.backgrounded = true;
                if (message.tool_use_id !== undefined) {
                  context.backgroundedTaskToolUseIds.add(message.tool_use_id);
                }
              }
              if (
                (message.is_backgrounded === true ||
                  (owner === undefined && movedTaskBeforeStart)) &&
                !(yield* isNestedSubagentTask(message.task_id))
              ) {
                yield* Ref.update(backgroundedSubagentTaskIds, (current) =>
                  new Set(current).add(message.task_id),
                );
              }
              yield* recoverResumedClaudeSubagent({
                context,
                nativeThreadId: liveQuery.nativeThreadId,
                taskId: message.task_id,
                toolUseId: message.tool_use_id,
                title: message.description,
              });
              const isWorkflow =
                claudeTaskTypeFromSdkMessage(message) === CLAUDE_WORKFLOW_TASK_TYPE;
              const workflowName = isWorkflow ? text(field(message, "workflow_name")) : undefined;
              const forkedSkillToolUseId = claudeForkedSkillToolUseId(message);
              const isForkedSkill =
                forkedSkillToolUseId !== undefined ||
                (message.tool_use_id !== undefined &&
                  findToolCall(context, message.tool_use_id)?.toolName === "Skill");

              yield* updateClaudeSubagentNode({
                context,
                taskId: message.task_id,
                ...(message.task_type === undefined ? {} : { nativeTaskType: message.task_type }),
                ...(message.tool_use_id === undefined ? {} : { toolUseId: message.tool_use_id }),
                ...(message.prompt === undefined ? {} : { prompt: message.prompt }),
                ...(model === undefined ? {} : { model }),
                ...(launch?.effort === undefined ? {} : { effort: launch.effort }),
                ...(owner === undefined ? {} : { owner }),
                ...(isForkedSkill ? { forkedSkill: true as const } : {}),
                ...(isWorkflow
                  ? {
                      workflowFrame: message,
                      ...(workflowName === undefined ? {} : { workflowName }),
                    }
                  : {}),

                title: message.description,
                status: "running",
                reopen: true,
                ...(message.run_id === undefined ? {} : { nativeRunId: message.run_id }),
              });
              if (forkedSkillToolUseId !== undefined) {
                forkedSkillToolUseIdsByTaskId.set(message.task_id, forkedSkillToolUseId);
                yield* Ref.update(sessionSubagentTaskIdsByToolUseId, (current) =>
                  new Map(current).set(forkedSkillToolUseId, message.task_id),
                );
                const previous = forkedSkillTranscripts.get(forkedSkillToolUseId);
                if (previous !== undefined) yield* Fiber.interrupt(previous.fiber);
                const shownUuids = new Set<string>();
                const finish = yield* Deferred.make<void>();
                const fiber = yield* followForkedSkillTranscript(
                  context,
                  message.task_id,
                  shownUuids,
                  finish,
                ).pipe(Effect.forkIn(sessionScope));
                forkedSkillTranscripts.set(forkedSkillToolUseId, { fiber, shownUuids, finish });
              }
              yield* Ref.update(wakeBuffers, (current) => {
                const entry = current.get(liveQuery.nativeThreadId);
                if (entry === undefined) return current;
                const replayIndex = entry.messages.indexOf(message);
                const messages = entry.messages.filter(
                  (buffered, index) =>
                    !(
                      (replayIndex === -1 || index < replayIndex) &&
                      buffered.type === "system" &&
                      (buffered.subtype === "task_started" ||
                        buffered.subtype === "task_notification") &&
                      buffered.task_id === message.task_id
                    ),
                );
                return messages.length === entry.messages.length
                  ? current
                  : new Map(current).set(liveQuery.nativeThreadId, { ...entry, messages });
              });
              yield* followSubagentTranscriptEffort(context, message.task_id);
            }
          }

          if (
            message.type === "system" &&
            (message.subtype as string) === "session_title_changed" &&
            "title" in message &&
            typeof message.title === "string"
          ) {
            context.nativeSessionTitle = normalizeClaudeSessionTitle(message.title);
          }

          if (
            message.type === "result" &&
            message.subtype === "success" &&
            !message.is_error &&
            message.local_command === "rename" &&
            context.nativeSessionTitle !== null
          ) {
            const title = context.nativeSessionTitle;
            context.nativeSessionTitle = null;
            // The native session already has this title; the next turn must not send it back.
            appliedSessionTitles.set(liveQuery.nativeThreadId, title);
            // Sent even when unchanged: renaming to the current title claims it from the generator.
            yield* emitProviderEvent({
              type: "app_thread.created",
              driver: CLAUDE_PROVIDER,
              appThread: { ...context.input.appThread, title },
              titleOnly: true,
            });
          }

          if (message.type === "system" && message.subtype === "task_progress") {
            const progress = message.description.trim();
            const isBackgroundTask = yield* hasPendingBackgroundTaskOnNativeThread(
              liveQuery.nativeThreadId,
              message.task_id,
            );
            const carriesWorkflowTelemetry = hasClaudeWorkflowSnapshot(message);
            const isWorkflowCoordinator =
              (yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id)?.task.workflow !==
              undefined;
            if (
              (carriesWorkflowTelemetry || (progress.length > 0 && !isWorkflowCoordinator)) &&
              !context.ignoredTaskIds.has(message.task_id) &&
              !isBackgroundTask
            ) {
              yield* updateClaudeSubagentNode({
                context,
                taskId: message.task_id,
                ...(message.tool_use_id === undefined ? {} : { toolUseId: message.tool_use_id }),
                ...(progress.length === 0 ? {} : { progress }),
                workflowFrame: message,
                status: "running",
              });
            }
          }

          if (message.type === "system" && message.subtype === "task_notification") {
            const isRegistered = (yield* Ref.get(sessionSubagentsByTaskId)).has(message.task_id);
            // A task whose start is still held for the next wake drain has no
            // node to finish yet; hold its outcome behind that start, or the
            // drain replays the start alone and the task stays running.
            if (!isRegistered) {
              yield* Ref.update(wakeBuffers, (current) => {
                const entry = current.get(liveQuery.nativeThreadId);
                if (
                  entry === undefined ||
                  entry.messages.includes(message) ||
                  !entry.messages.some(
                    (buffered) =>
                      buffered.type === "system" &&
                      buffered.subtype === "task_started" &&
                      buffered.task_id === message.task_id,
                  )
                ) {
                  return current;
                }
                return new Map(current).set(liveQuery.nativeThreadId, {
                  ...entry,
                  messages: [...entry.messages, message],
                });
              });
            }
            if (!appliedSubagentOutcomes.has(message) && isRegistered) {
              yield* discardBufferedSubagentStarts(
                liveQuery.nativeThreadId,
                message.task_id,
                message,
              );
            }
            const wasBackgroundTask = yield* isKnownOpaqueBackgroundTaskOnNativeThread(
              liveQuery.nativeThreadId,
              message.task_id,
            );
            if (!isClaudeProviderContinuationTurn(context.input)) {
              if (wasBackgroundTask) {
                yield* recordWakeReport(
                  liveQuery.nativeThreadId,
                  message.task_id,
                  yield* opaqueTaskWakeReport(liveQuery.nativeThreadId, message),
                );
              } else if (
                !wasBackgroundTask &&
                (yield* Ref.get(backgroundedSubagentTaskIds)).has(message.task_id)
              ) {
                const registered = (yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id);
                yield* recordWakeReport(liveQuery.nativeThreadId, message.task_id, {
                  kind: "subagent",
                  label: registered?.task.title ?? undefined,
                  outcome: claudeTaskOutcome(message.status),
                  childThreadId: registered?.childThreadId,
                });
              }
            }
            yield* Ref.update(backgroundedSubagentTaskIds, (current) => {
              if (!current.has(message.task_id)) return current;
              const updated = new Set(current);
              updated.delete(message.task_id);
              return updated;
            });
            yield* applyBackgroundTaskRosterMessage({
              nativeThreadId: liveQuery.nativeThreadId,
              message,
              activeContext: context,
            });
            if (
              !wasBackgroundTask &&
              !context.ignoredTaskIds.has(message.task_id) &&
              !appliedSubagentOutcomes.has(message)
            ) {
              // A forked skill's summary is only its name; its last reply is the report.
              const registered = (yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id);
              const result = forkedSkillToolUseIdsByTaskId.delete(message.task_id)
                ? (registered?.lastAssistantText ?? undefined)
                : claudeNotificationResult({
                    summary: message.summary,
                    title: registered?.task.title,
                    status: message.status,
                    forkedSkill: registered?.forkedSkill === true,
                  });
              yield* updateClaudeSubagentNode({
                context,
                taskId: message.task_id,
                ...(message.tool_use_id === undefined ? {} : { toolUseId: message.tool_use_id }),
                workflowFrame: message,
                nativeOutcome: message,
                ...(result === undefined ? {} : { result }),
                status:
                  message.status === "completed"
                    ? "completed"
                    : message.status === "stopped"
                      ? "cancelled"
                      : "failed",
              });
            }
            if (wasBackgroundTask) {
              yield* clearOpaqueBackgroundTaskReplayTombstone(
                liveQuery.nativeThreadId,
                message.task_id,
              );
            }
          }

          const toolUses = claudeToolUseBlocksFromAssistantMessage(message);
          const ownServers =
            toolUses.length === 0
              ? []
              : McpProviderSession.ownMcpServerNames(
                  yield* mcpSessions.read(context.input.threadId),
                );
          const toolPresentations = claudeToolPresentationsFromAssistantMessage(
            message,
            ownServers,
          );
          for (const toolUse of toolUses) {
            const nativeToolInput = claudeNativeToolInputFromUnknown(toolUse.input);
            if (toolUse.name === "Agent") {
              rememberClaudeSubagentLaunch(
                modelCatalog,
                context,
                pendingSubagentLaunchesByToolUseId,
                toolUse.id,
                nativeToolInput,
                parentToolUseIdFromSdkMessage(message),
              );
              continue;
            }
            if (toolUse.name === "TodoWrite" && parentToolUseIdFromSdkMessage(message) === null) {
              yield* emitClaudePlanProjection({
                context,
                nativeItemId: toolUse.id,
                kind: "todo_list",
                steps: claudeTodoSteps(nativeToolInput),
              }).pipe(Effect.orDie);
            }
            yield* ensureToolCallStarted({
              context,
              nativeItemId: toolUse.id,
              toolName: toolUse.name,
              toolInput: nativeToolInput,
              parentToolUseId: parentToolUseIdFromSdkMessage(message),
              presentation:
                toolPresentations.get(toolUse.id) ??
                mcpToolPresentation({
                  toolName: toolUse.name.replace(/^mcp__claude_ai_/u, "mcp__"),
                  ownServers,
                }),
            });
            const heldPlan = heldProposedPlansByToolUseId.get(toolUse.id);
            if (heldPlan !== undefined) {
              heldProposedPlansByToolUseId.delete(toolUse.id);
              yield* emitClaudePlanProjection({
                context,
                nativeItemId: toolUse.id,
                kind: "proposed_plan",
                markdown: heldPlan,
              }).pipe(Effect.orDie);
            }
          }

          if (
            hasPendingUserSteer(context, liveQuery) &&
            (toolUses.length > 0 ||
              (message.type === "system" && message.subtype === "task_started"))
          ) {
            yield* scheduleSteerBackgroundMoves(context, liveQuery);
          }

          for (const { toolResult, output } of claudeToolResultEntriesFromMessage(message)) {
            // A foreground fork's stream opens with a placeholder result for its own launch call.
            if (parentToolUseIdFromSdkMessage(message) === toolResult.tool_use_id) continue;
            const subagent = yield* resolveSubagentByToolUseId(context, toolResult.tool_use_id);
            const runHandles = parseClaudeWorkflowRunHandles(claudeNativeToolOutputValue(output));
            if (subagent !== undefined && runHandles !== undefined) {
              yield* updateClaudeSubagentNode({
                context,
                taskId: subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id),
                toolUseId: toolResult.tool_use_id,
                workflowRunHandles: runHandles,
                status: "running",
              });
            }
            // Resume tool results only acknowledge delivery; only Agent launch results may settle subagents.
            // Agent tool_uses project as subagent rows and never enter toolCalls.
            if (
              subagent !== undefined &&
              findToolCall(context, toolResult.tool_use_id) === undefined
            ) {
              if (!claudeToolResultSettlesSubagent(toolResult, output)) {
                if (subagent.background !== true) {
                  yield* updateClaudeSubagentNode({
                    context,
                    taskId: subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id),
                    status: "running",
                    onlyIfRunningInRun: subagent.task.runId,
                    background: true,
                  });
                }
                continue;
              }
              const result = claudeSubagentResultText(output);
              yield* updateClaudeSubagentNode({
                context,
                taskId: subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id),
                toolUseId: toolResult.tool_use_id,
                ...(result.length === 0 ? {} : { result }),
                status: isClaudeToolResultError(toolResult) ? "failed" : "completed",
              });
              continue;
            }
            const forkedSkill =
              subagent !== undefined && output.type === "structured_tool_use_result"
                ? decodeClaudeForkedSkillResult(output.value)
                : Option.none();
            if (
              subagent !== undefined &&
              Option.isSome(forkedSkill) &&
              forkedSkill.value.agentId === subagent.task.nativeTaskRef?.nativeId
            ) {
              yield* updateClaudeSubagentNode({
                context,
                taskId: forkedSkill.value.agentId,
                toolUseId: toolResult.tool_use_id,
                result: forkedSkill.value.result,
                // The notification, when it came first, already settled the outcome.
                status:
                  subagent.task.status === "failed" || subagent.task.status === "cancelled"
                    ? subagent.task.status
                    : "completed",
              });
            }
            const parentToolUseId = parentToolUseIdFromSdkMessage(message);
            const toolCall =
              findToolCall(context, toolResult.tool_use_id) ??
              (yield* ensureToolCallStarted({
                context,
                nativeItemId: toolResult.tool_use_id,
                toolName: toolNameFromClaudeToolResult(toolResult),
                toolInput: EMPTY_CLAUDE_NATIVE_TOOL_INPUT,
                parentToolUseId,
              }));
            const runCodeEnvelope =
              toolCall.toolName === CLAUDE_RUN_CODE_TOOL
                ? yield* mcpSessions.takeRunCodeResult(context.input.threadId, {
                    toolUseId: toolResult.tool_use_id,
                  })
                : undefined;
            const settledOutput = toolCall.toolName.startsWith("mcp__")
              ? withoutForgedMcpApp(output)
              : output;
            yield* settleToolCall({
              context,
              toolCall,
              registry: toolCallsFor(context, toolCall),
              message,
              toolResult,
              output: claudeRunCodeOutput(settledOutput, runCodeEnvelope),
              completedAt: yield* DateTime.now,
              ...(runCodeEnvelope === undefined ? {} : { runCodeEnvelope }),
            });
            // Subagents write to the session's shared task store, so their
            // task tools update the parent turn's list. Failed or never-run
            // calls changed nothing.
            if (
              claudeToolNonExecutionKind(message, toolResult.tool_use_id) === undefined &&
              !isClaudeToolResultError(toolResult) &&
              CLAUDE_TASK_TOOL_NAMES.has(toolCall.toolName)
            ) {
              const taskLists = yield* Ref.get(taskListsByNativeThread);
              const knownTaskList = taskLists.get(liveQuery.nativeThreadId);
              const outputValue = claudeNativeToolOutputValue(output);
              // A structured TaskList already supplies a snapshot. Anything else, including
              // a subagent's text-only TaskList, needs Claude's persisted list once;
              // afterward the cache also records an unavailable store.
              const storedTaskList =
                !taskLists.has(liveQuery.nativeThreadId) &&
                !(
                  toolCall.toolName === "TaskList" &&
                  Array.isArray(claudeTaskField(outputValue, "tasks"))
                )
                  ? yield* readClaudeTaskList({
                      environment: adapterOptions.environment,
                      cwd: context.input.runtimePolicy.cwd,
                      threadId: context.input.threadId,
                      ...(adapterOptions.transcriptHome === undefined
                        ? {}
                        : { transcriptHome: adapterOptions.transcriptHome }),
                    }).pipe(
                      Effect.provideService(FileSystem.FileSystem, fileSystem),
                      Effect.provideService(Path.Path, path),
                    )
                  : undefined;
              const taskList =
                applyClaudeTaskTool(
                  knownTaskList ?? storedTaskList ?? new Map(),
                  toolCall.toolName,
                  claudeNativeToolInputValue(toolCall.input),
                  outputValue,
                ) ?? storedTaskList;
              yield* Ref.set(
                taskListsByNativeThread,
                new Map(taskLists).set(liveQuery.nativeThreadId, taskList ?? knownTaskList),
              );
              if (taskList !== undefined) {
                yield* emitClaudePlanProjection({
                  context,
                  nativeItemId: `claude-tasks:${context.providerTurnId}`,
                  kind: "todo_list",
                  steps: claudeTaskSteps(taskList),
                }).pipe(Effect.orDie);
              }
            }
          }

          if (
            message.type === "user" &&
            message.parent_tool_use_id == null &&
            claudeToolResultBlocksFromUserMessage(message).length > 0 &&
            context === (yield* Ref.get(activeTurn)) &&
            !(yield* isTurnLegitimatelyBusy(context))
          ) {
            yield* armUnansweredRequestWatch(context);
          }

          const assistantParentToolUseId = parentToolUseIdFromSdkMessage(message);
          if (message.type === "assistant" && assistantParentToolUseId !== null) {
            const thinking = message.message.content.flatMap((block) =>
              block.type === "thinking" && block.thinking.trim().length > 0 ? [block.thinking] : [],
            );
            const subagent =
              thinking.length === 0
                ? undefined
                : yield* resolveSubagentByToolUseId(context, assistantParentToolUseId);
            if (subagent !== undefined) {
              yield* emitSubagentThinking(
                subagentProjectionTarget(subagent),
                message,
                yield* DateTime.now,
              );
            }
          }
          const assistantText = assistantTextFromSdkMessage(message);
          if (
            message.type === "assistant" &&
            assistantParentToolUseId === null &&
            !isClaudeSyntheticApiErrorAssistantMessage(message)
          ) {
            context.assistant.lastReply = streamedSnapshotReply;
          }
          if (
            assistantText !== null &&
            assistantText.text.length > 0 &&
            assistantParentToolUseId !== null
          ) {
            const subagent = yield* resolveSubagentByToolUseId(context, assistantParentToolUseId);
            if (subagent === undefined) {
              return;
            }
            const now = yield* DateTime.now;
            const nativeMessageId =
              message.type === "assistant" && typeof message.message.id === "string"
                ? message.message.id
                : null;
            subagent.lastAssistantText =
              nativeMessageId !== null && nativeMessageId === subagent.lastAssistantMessageId
                ? `${subagent.lastAssistantText ?? ""}\n${assistantText.text}`
                : assistantText.text;
            subagent.lastAssistantMessageId = nativeMessageId;
            yield* emitSubagentConversationMessage({
              nativeItemId: assistantText.nativeItemId,
              threadId: subagent.childThreadId,
              rootNodeId: subagent.childRootNodeId,
              role: "assistant",
              text: assistantText.text,
              ordinal: ++subagent.nextChildItemOrdinal,
              now,
            });
            return;
          }
          if (isClaudeGoalAcknowledgement(message)) {
            // The CLI repeats a local command's output as the turn's result text.
            if (assistantText !== null) {
              context.assistant.noticeTexts.add(normalizeClaudeResultText(assistantText.text));
            }
            return;
          }
          // Claude Code echoes /compact's stdout ("Not enough messages to compact.") as a
          // synthetic assistant message. The compaction item reports that outcome; it is not a
          // reply.
          if (
            message.type === "assistant" &&
            "local_command_source" in message &&
            claudeCompactsSession(context.input.message)
          ) {
            return;
          }
          // Synthetic CLI API error frames precede a failed result and must not emit assistant progress.
          if (isClaudeSyntheticApiErrorAssistantMessage(message)) {
            if (assistantText !== null && assistantText.text.length > 0) {
              context.assistant.noticeTexts.add(normalizeClaudeResultText(assistantText.text));
            }
            return;
          }
          if (assistantText !== null && assistantText.text.length > 0) {
            const text =
              streamedSnapshotReply === null ? assistantText.text : unstreamedSnapshotText.join("");
            if (text.length === 0) return;
            const startedAt = yield* emitAssistantTextArtifacts({
              context,
              nativeItemId: assistantText.nativeItemId,
              text,
            });
            if (startedAt !== undefined) {
              context.assistant.lastReply = {
                nativeItemId: assistantText.nativeItemId,
                text,
                startedAt,
              };
            }
            return;
          }

          // Once failStalledTurn claims shutdown, keep terminal settlement with the watchdog
          // until child exit is confirmed so an interrupt result cannot finalize early.
          if (message.type === "result" && liveQuery.stalledShutdown) {
            return;
          }

          if (
            isClaudeTaskNotificationOriginResult(message) &&
            !isClaudeProviderContinuationTurn(context.input) &&
            message.num_turns === 0
          ) {
            yield* Effect.logDebug("orchestration-v2.claude-task-notification-result-dropped", {
              providerTurnId: context.providerTurnId,
              num_turns: message.num_turns,
              stop_reason: message.stop_reason,
              terminal_reason: message.terminal_reason,
              uuid: message.uuid,
              session_id: message.session_id,
              createdBy: context.input.message.createdBy,
              creationSource: context.input.message.creationSource,
            });
            return;
          }

          if (
            isClaudeTaskNotificationOriginResult(message) &&
            !isClaudeProviderContinuationTurn(context.input)
          ) {
            yield* clearWakeReports(liveQuery.nativeThreadId);
            yield* Effect.logInfo("orchestration-v2.claude-task-notification-result-accepted", {
              providerTurnId: context.providerTurnId,
              num_turns: message.num_turns,
              stop_reason: message.stop_reason,
              terminal_reason: message.terminal_reason,
              uuid: message.uuid,
              session_id: message.session_id,
              createdBy: context.input.message.createdBy,
              creationSource: context.input.message.creationSource,
            });
          }

          const resultText =
            message.type === "result" &&
            ((message.subtype === "success" && message.is_error) ||
              terminalStatusFromResult(message) === "failed")
              ? null
              : resultTextFromSdkMessage(message);
          if (
            // A /compact's result text reports the compaction ("Not enough messages to
            // compact."), which its compaction item already carries; it is not a reply.
            !(
              message.type === "result" &&
              message.subtype === "success" &&
              message.local_command === "compact"
            ) &&
            context.assistant.emittedNativeItemIds.size === context.assistant.streamedBefore &&
            context.assistant.fallbackText.length === 0 &&
            resultText !== null &&
            resultText.text.length > 0 &&
            !context.assistant.noticeTexts.has(resultText.text) &&
            !context.assistant.noticeTexts.has(normalizeClaudeResultText(resultText.text))
          ) {
            context.assistant.fallbackText = resultText.text;
            // An earlier reply already shows under its id; the joined text updates that item.
            if (context.assistant.earlierFallbackText.length === 0) {
              context.assistant.fallbackNativeItemId = resultText.nativeItemId;
            }
          }

          if (message.type === "result") {
            if (context === (yield* Ref.get(activeTurn))) {
              yield* reportMcpStartupFailures(liveQuery, context);
            }
            const streamedUsage = context.streamUsage?.usage;
            const contextUsage =
              streamedUsage != null && claudeMessageInputTokens(streamedUsage) > 0
                ? streamedUsage
                : context.compactionTokens;
            const learnedContextLimits = yield* measureContextLimits(liveQuery);
            if (
              (resultsReportingNewContextWindow.has(message) || learnedContextLimits) &&
              contextUsage !== undefined
            ) {
              yield* emitContextUsage(context, contextUsage);
            }
            const completedAt = yield* DateTime.now;
            const interrupted = (yield* Ref.get(interruptedTurns)).has(context.providerTurnId);
            const wasSteered = (yield* Ref.get(steeredTurns)).has(context.providerTurnId);
            absorbHeldResult(context);
            if (!interrupted && wasSteered && isClaudeActiveSteeringAbortResult(message)) {
              const cutOffReply = context.assistant.lastReply;
              context.assistant.lastReply = null;
              if (message.terminal_reason === "aborted_streaming") {
                yield* cutOffStreamedText(context);
              }
              if (message.terminal_reason === "aborted_streaming" && cutOffReply !== null) {
                yield* publishAssistantArtifacts({
                  context,
                  ...cutOffReply,
                  status: "interrupted",
                  completedAt,
                });
              }
              context.steeredSegmentUsage.push(message.usage);
              context.steeredLedgerUsage = addClaudeLedgerUsage(
                context.steeredLedgerUsage,
                resultLedgerUsage.get(message),
              );
              return;
            }
            yield* Ref.update(steeredTurns, (current) => {
              const next = new Set(current);
              next.delete(context.providerTurnId);
              return next;
            });
            for (const taskId of context.subagentsByTaskId.keys()) {
              const model = yield* transcriptModel(context, liveQuery.nativeThreadId, taskId);
              const status = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId)?.task.status;
              if (
                model !== undefined &&
                (status === "completed" || status === "failed" || status === "cancelled")
              ) {
                yield* updateClaudeSubagentNode({ context, taskId, model, status });
              }
            }
            if (!isClaudeProviderContinuationTurn(context.input)) {
              yield* markAbsorbedWake(liveQuery.nativeThreadId);
            }
            const usageLimited =
              context.authenticationFailureMessage === undefined &&
              (message.terminal_reason === "five_hour_line_reached" ||
                ((context.rejectedRateLimitTypes.size > 0 ||
                  context.latestAssistantRateLimit !== null) &&
                  (message.subtype !== "success" ||
                    message.api_error_status == null ||
                    message.api_error_status === 429) &&
                  (message.terminal_reason == null ||
                    message.terminal_reason === "api_error" ||
                    message.terminal_reason === "blocking_limit")));
            // The CLI also labels 403 authentication_failed; show its text because login cannot grant access.
            const permissionDenied =
              message.subtype === "success" && message.api_error_status === 403;
            const rewrittenVersion = claudeRewrittenVersion(message, liveQuery.claudeCodeVersion);
            const endpointHost =
              rewrittenVersion === undefined
                ? undefined
                : customClaudeApiEndpointHost(
                    (yield* readClaudeSettingsEnv(
                      adapterOptions.settings,
                      context.input.runtimePolicy.cwd ?? undefined,
                      adapterOptions.environment,
                    ).pipe(
                      Effect.provideService(FileSystem.FileSystem, fileSystem),
                      Effect.provideService(Path.Path, path),
                    )).ANTHROPIC_BASE_URL ?? adapterOptions.environment.ANTHROPIC_BASE_URL,
                  );
            const rewrittenVersionError =
              endpointHost === undefined
                ? undefined
                : `The custom API endpoint ${endpointHost} reported Claude Code ${rewrittenVersion}, but this session runs Claude Code ${liveQuery.claudeCodeVersion}. Running claude update will not fix this; the endpoint or a proxy behind it rewrote the version.`;
            const failureHint = permissionDenied
              ? message.result
              : (context.authenticationFailureMessage ??
                (usageLimited
                  ? message.terminal_reason === "five_hour_line_reached"
                    ? "Claude stopped: the 5-hour usage limit was reached."
                    : "Claude usage limit reached. Send the message again once the limit resets."
                  : rewrittenVersionError));
            // Usage-limited /compact reports success; fail it so queued messages wait for the limit to clear.
            const limitedCompaction =
              usageLimited && message.subtype === "success" && message.local_command === "compact"
                ? context.compactionFailure
                : null;
            const resultFailure = interrupted
              ? null
              : limitedCompaction !== null
                ? makeProviderFailure({
                    class: "usage_limit",
                    message: limitedCompaction.message ?? failureHint,
                    code: "compaction_failed",
                  })
                : providerFailureFromResult(
                    message,
                    bufferedResultArrivals.get(message) ?? completedAt,
                    failureHint,
                    usageLimited,
                    context.networkRetryEvidence,
                  );
            const activeProviderRetry = (yield* Ref.get(providerRetries)).get(
              context.providerTurnId,
            );
            const resultResetAt =
              resultFailure?.class === "usage_limit" ? resultFailure.resetAt : null;
            const gatewayResetAt = isGatewayCooldown(message) ? resultResetAt : null;
            // An untyped rejection without a reset is the gateway's own 429; its text names the reset.
            const countsTowardReset = (type: string, time: string | null | undefined) =>
              time !== undefined &&
              !(type === "unknown" && time === null && gatewayResetAt != null);
            const resetTimes = Array.from(context.rateLimitResetTimes)
              .filter(([type, time]) => countsTowardReset(type, time))
              .map(([, time]) => time);
            // The CLI suppresses an unchanged rate_limit_event and repeats it on the assistant frame.
            const assistantLimit = context.latestAssistantRateLimit;
            if (
              assistantLimit?.type != null &&
              !countsTowardReset(
                assistantLimit.type,
                context.rateLimitResetTimes.get(assistantLimit.type),
              ) &&
              countsTowardReset(assistantLimit.type, assistantLimit.resetAt)
            ) {
              resetTimes.push(assistantLimit.resetAt);
            }
            if (resultResetAt != null) {
              resetTimes.push(resultResetAt);
            }
            if (
              message.terminal_reason === "five_hour_line_reached" &&
              !context.rateLimitResetTimes.has("five_hour") &&
              context.fiveHourRateLimitResetAt !== null
            ) {
              resetTimes.push(context.fiveHourRateLimitResetAt);
            }
            // Fall back to an unrecovered usage_limit api_retry's reset time only when no later
            // rate-limit event, assistant frame, or result text supplied one.
            if (
              resetTimes.length === 0 &&
              activeProviderRetry?.failure.class === "usage_limit" &&
              activeProviderRetry.failure.resetAt != null
            ) {
              resetTimes.push(activeProviderRetry.failure.resetAt);
            }
            const resetAt =
              resetTimes.length > 0 && resetTimes.every((time) => time !== null)
                ? resetTimes.reduce((latest, time) => (time! > latest ? time! : latest), "")
                : null;
            const isQuotaLimit =
              message.terminal_reason === "five_hour_line_reached" ||
              (activeProviderRetry?.failure.class === "usage_limit" &&
                activeProviderRetry.failure.limitKind === "quota") ||
              context.rejectedRateLimitTypes.has("five_hour") ||
              context.rejectedRateLimitTypes.has("seven_day") ||
              Array.from(context.rejectedRateLimitTypes).some((type) =>
                type.startsWith("seven_day_"),
              ) ||
              (assistantLimit?.type != null &&
                (assistantLimit.type === "five_hour" ||
                  assistantLimit.type === "seven_day" ||
                  assistantLimit.type.startsWith("seven_day_")));
            const rawResultErrorText =
              message.subtype === "success" ? message.result : message.errors.join("\n");
            const isNotYourUsageLimit =
              resultFailure !== null &&
              (/\bnot your usage limit\b/iu.test(rawResultErrorText) ||
                /\bnot your usage limit\b/iu.test(resultFailure.message));
            const limitKind = isNotYourUsageLimit
              ? ("throttle" as const)
              : isQuotaLimit
                ? ("quota" as const)
                : ("unknown" as const);
            const terminalFailure =
              resultFailure?.class === "usage_limit"
                ? { ...resultFailure, resetAt, limitKind }
                : resultFailure;
            const status = interrupted
              ? "interrupted"
              : limitedCompaction !== null
                ? "failed"
                : terminalStatusFromResult(message, failureHint);
            // Claude answers a steer it has not read yet as the next native turn, which echoes
            // the steer. Without an echo, Claude is asked whether it still holds its notices.
            if (
              status === "completed" &&
              terminalFailure === null &&
              context.pendingSteers.size > 0 &&
              (claudeEchoedPromptUuids(message).length > 0 ||
                (yield* askClaudeForQueuedNotices(context, liveQuery)))
            ) {
              context.heldResult = message;
              yield* endReplySegment(context);
              // Claude ended its native turn on this reply; the run continues only for the steer.
              // Cleared once published, so a later segment never republishes or cuts it off.
              const answer = context.assistant.lastReply;
              context.assistant.lastReply = null;
              if (answer !== null) {
                yield* publishAssistantArtifacts({
                  context,
                  ...answer,
                  createdAt: answer.startedAt,
                  status: "completed",
                  completedAt,
                  finalAnswer: true,
                });
              }
              return;
            }
            if (liveQuery.stalledShutdown) {
              return;
            }
            const preInitFailure =
              status === "failed" && message.num_turns === 0 && claudeQueryLeftNoSession(liveQuery);
            const corruptedMedia =
              isCorruptedMediaClaudeResult(message) ||
              (terminalFailure !== null && isCorruptedMediaFailure(terminalFailure));
            if (
              preInitFailure ||
              (corruptedMedia && !(yield* liveProcessRunsBackgroundWork(liveQuery)))
            ) {
              liveQuery.stopping = true;
              yield* Ref.update(queryContext, (current) =>
                current?.query === liveQuery.query ? null : current,
              );
              yield* liveQuery.query.close.pipe(Effect.ignore);
            }
            yield* finalizeActiveTurn({
              context,
              status,
              completedAt,
              result: message,
              ...(terminalFailure === null ? {} : { failure: terminalFailure }),
              ...(corruptedMedia ? { threadDisposition: "broken" as const } : {}),
              ...(preInitFailure ? { promptDropped: true as const } : {}),
            });
          }
        });

        const takeReleasableSubagentFrames = Effect.fnUntraced(function* (message: SDKMessage) {
          if (
            message.type !== "system" ||
            (message.subtype !== "task_started" &&
              message.subtype !== "task_progress" &&
              message.subtype !== "task_notification") ||
            message.tool_use_id === undefined ||
            !(yield* Ref.get(sessionSubagentsByTaskId)).has(message.task_id)
          ) {
            return [];
          }
          const toolUseId = message.tool_use_id;
          const taskId = message.task_id;
          yield* Ref.update(sessionSubagentTaskIdsByToolUseId, (current) =>
            current.get(toolUseId) === taskId ? current : new Map(current).set(toolUseId, taskId),
          );
          return yield* Ref.modify(pendingSubagentFramesByToolUseId, (current) => {
            const frames = current.get(toolUseId);
            if (frames === undefined) {
              return [[] as ReadonlyArray<SDKMessage>, current] as const;
            }
            const next = new Map(current);
            next.delete(toolUseId);
            return [frames, next] as const;
          });
        });

        const routeSdkMessage = Effect.fnUntraced(function* (input: {
          readonly query: ClaudeAgentSdkQuerySession;
          readonly message: SDKMessage;
        }) {
          if (input.message.type !== "system" || input.message.subtype !== "task_started") {
            for (const message of yield* takeReleasableSubagentFrames(input.message)) {
              yield* handleSdkMessageFrame({ query: input.query, message, replayed: true });
            }
          }
          yield* handleSdkMessageFrame(input);
          for (const message of yield* takeReleasableSubagentFrames(input.message)) {
            yield* handleSdkMessageFrame({ query: input.query, message, replayed: true });
          }
        });

        const handleRoutedSdkMessage = Effect.fnUntraced(function* (input: {
          readonly query: ClaudeAgentSdkQuerySession;
          readonly message: SDKMessage;
        }) {
          const parentToolUseId = Reflect.get(input.message, "parent_tool_use_id");
          // The fork's frames end where the root turn resumes; a system frame (init) can come between.
          const forkFramesDone =
            input.message.type === "result" ||
            (input.message.type !== "system" && isClaudeRootTurnFrame(input.message));
          for (const [toolUseId, notification] of heldForkedSkillNotifications) {
            if (!forkFramesDone) break;
            heldForkedSkillNotifications.delete(toolUseId);
            forkedSkillTranscripts.delete(toolUseId);
            yield* routeSdkMessage({ query: input.query, message: notification });
          }
          if (input.message.type === "system" && input.message.subtype === "task_notification") {
            const forkedSkillToolUseId = forkedSkillToolUseIdsByTaskId.get(input.message.task_id);
            if (
              forkedSkillToolUseId !== undefined &&
              !heldForkedSkillNotifications.has(forkedSkillToolUseId)
            ) {
              // Read the rest of the transcript, including the report, before the fork can settle.
              const transcript = forkedSkillTranscripts.get(forkedSkillToolUseId);
              if (transcript !== undefined) {
                yield* Deferred.succeed(transcript.finish, undefined);
                yield* Fiber.join(transcript.fiber);
              }
              heldForkedSkillNotifications.set(forkedSkillToolUseId, input.message);
              return;
            }
          }
          const uuid = text(field(input.message, "uuid"));
          if (
            typeof parentToolUseId === "string" &&
            uuid !== undefined &&
            forkedSkillTranscripts.get(parentToolUseId)?.shownUuids.has(uuid) === true
          ) {
            return;
          }
          yield* routeSdkMessage(input);
        });

        const heldToolUseIds = (context: ActiveClaudeTurnContext): ReadonlySet<string> =>
          new Set(
            context.heldRootFrames.flatMap((frame) =>
              parentToolUseIdFromSdkMessage(frame) === null
                ? claudeToolUseBlocksFromAssistantMessage(frame).map((toolUse) => toolUse.id)
                : [],
            ),
          );

        const releaseHeldRootFrames = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
        ) {
          context.promptEcho = "confirmed";
          const liveQuery = yield* Ref.get(queryContext);
          const held = context.heldRootFrames.splice(0);
          if (liveQuery === null) {
            return;
          }
          for (const message of held) {
            yield* handleRoutedSdkMessage({ query: liveQuery.query, message });
          }
        });

        const handleSdkMessage = Effect.fnUntraced(function* (input: {
          readonly query: ClaudeAgentSdkQuerySession;
          readonly message: SDKMessage;
        }) {
          const message = input.message;
          const context = yield* Ref.get(activeTurn);
          const liveQuery = yield* Ref.get(queryContext);
          // The API answering again is recovery; a long text or tool input block emits nothing
          // else. Judged here, in arrival order: held and buffered frames are handled later.
          if (
            context !== null &&
            liveQuery?.query === input.query &&
            message.type === "stream_event" &&
            message.event.type === "message_start"
          ) {
            yield* completeProviderRetry(context, yield* DateTime.now);
          }
          if (
            context !== null &&
            context.pendingSteers.size > 0 &&
            liveQuery?.query === input.query
          ) {
            yield* markSteersAccepted(context, message);
          }
          if (
            context?.promptUuid === null &&
            liveQuery?.query === input.query &&
            isClaudeRootTurnFrame(message)
          ) {
            context.nativeWakeStarted = true;
          }
          if (
            context === null ||
            context.promptUuid === null ||
            context.promptEcho === "confirmed" ||
            liveQuery?.query !== input.query
          ) {
            yield* handleRoutedSdkMessage(input);
            return;
          }
          if (claudeEchoedPromptUuids(message).includes(context.promptUuid)) {
            if (
              liveQuery.promptEchoMode === "unknown" ||
              liveQuery.promptEchoMode === "acknowledged"
            ) {
              liveQuery.promptEchoMode =
                message.type !== "result" && context.gatedFramesBeforeEcho === 0
                  ? "early"
                  : "result_only";
            }
            yield* releaseHeldRootFrames(context);
            yield* handleRoutedSdkMessage(input);
            return;
          }
          const lifecycle = claudePromptLifecycle(message);
          if (lifecycle?.uuid === context.promptUuid) {
            if (liveQuery.promptEchoMode === "unknown") {
              liveQuery.promptEchoMode = "acknowledged";
            }
            if (lifecycle.state === "started") {
              context.promptStarted = true;
            }
            // Previously recorded prompt uuids complete without starting a turn.
            if (
              lifecycle.state === "completed" &&
              !context.promptStarted &&
              !liveQuery.stalledShutdown
            ) {
              yield* Effect.logWarning("orchestration-v2.claude-prompt-completed-without-turn", {
                providerTurnId: context.providerTurnId,
                promptUuid: context.promptUuid,
              });
              yield* finalizeActiveTurn({
                context,
                status: "failed",
                completedAt: yield* DateTime.now,
                failure: makeProviderFailure({
                  class: "provider_error",
                  message: "Claude acknowledged the message but never started a turn for it.",
                }),
              });
              return;
            }
          }
          if (!isClaudePromptEchoGatedFrame(message)) {
            if (
              context.heldRootFrames.length > 0 &&
              claudeFrameToolUseIds(message).some((id) => heldToolUseIds(context).has(id))
            ) {
              context.heldRootFrames.push(message);
              return;
            }
            yield* handleRoutedSdkMessage(input);
            return;
          }
          context.gatedFramesBeforeEcho += 1;
          if (
            message.type === "result" &&
            isClaudeResultForOtherTurn({
              message,
              promptUuid: context.promptUuid,
              steerUuids: context.steerUuids,
              promptEchoMode: liveQuery.promptEchoMode,
            })
          ) {
            const held = context.heldRootFrames.splice(0);
            context.gatedFramesBeforeEcho = 0;
            if (message.num_turns === 0) {
              context.heldRootFrames.push(...held);
              yield* Effect.logDebug("orchestration-v2.claude-result-for-other-turn-dropped", {
                providerTurnId: context.providerTurnId,
                origin: message.origin?.kind,
                uuid: message.uuid,
              });
              return;
            }
            if (liveQuery.promptEchoMode === "early") {
              yield* Effect.logInfo("orchestration-v2.claude-wake-turn-before-prompt", {
                providerTurnId: context.providerTurnId,
                origin: message.origin?.kind,
                heldFrames: held.length,
              });
              for (const frame of [...held, message]) {
                yield* bufferWakeMessage({
                  nativeThreadId: liveQuery.nativeThreadId,
                  source: liveQuery.query,
                  message: frame,
                });
              }
              return;
            }
            // Foreign output already streamed; exclude its result so only the prompt's own echoing result settles the turn.
            if (isClaudeTaskNotificationOriginResult(message)) {
              yield* clearWakeReports(liveQuery.nativeThreadId);
            }
            yield* Effect.logInfo("orchestration-v2.claude-result-for-other-turn", {
              providerTurnId: context.providerTurnId,
              origin: message.origin?.kind,
              num_turns: message.num_turns,
              uuid: message.uuid,
            });
            return;
          }
          if (liveQuery.promptEchoMode !== "early") {
            yield* handleRoutedSdkMessage(input);
            return;
          }
          if (message.type !== "result") {
            context.heldRootFrames.push(message);
            return;
          }
          yield* releaseHeldRootFrames(context);
          yield* handleRoutedSdkMessage(input);
        });

        /** Shows an approval card and waits for its answer, or for Claude to withdraw it. */
        const awaitApprovalCard = Effect.fnUntraced(function* (
          artifacts: Effect.Success<ReturnType<typeof buildApprovalRequestArtifacts>>,
          requestKind: ProviderRequestKind,
          signal: AbortSignal,
        ) {
          const decision = yield* Deferred.make<ClaudeApprovalResponse, never>();
          yield* Ref.update(pendingRuntimeRequests, (current) => {
            const updated = new Map(current);
            updated.set(String(artifacts.request.id), {
              type: "approval",
              requestKind,
              decision,
            });
            return updated;
          });
          yield* Effect.all(
            [
              emitProviderEvent({
                type: "node.updated",
                driver: CLAUDE_PROVIDER,
                node: artifacts.node,
              }),
              emitProviderEvent({
                type: "runtime_request.updated",
                driver: CLAUDE_PROVIDER,
                runtimeRequest: artifacts.request,
              }),
              emitProviderEvent({
                type: "turn_item.updated",
                driver: CLAUDE_PROVIDER,
                turnItem: artifacts.turnItem,
              }),
            ],
            { concurrency: 1 },
          );
          const resolved = yield* awaitClaudeApprovalDecision(decision, signal).pipe(
            Effect.ensuring(
              Ref.update(pendingRuntimeRequests, (current) => {
                const updated = new Map(current);
                updated.delete(String(artifacts.request.id));
                return updated;
              }),
            ),
          );
          if (!(yield* Deferred.isDone(decision))) yield* cancelWithdrawnRequest(artifacts);
          return resolved;
        });

        /**
         * §3.1: the CLI sends `run_code` here only where it would prompt for Bash, so one card
         * shows the whole script; approvals off or a read-only sandbox deny without one.
         */
        const canUseRunCode = Effect.fnUntraced(function* (input: {
          readonly context: ActiveClaudeTurnContext;
          readonly toolName: string;
          readonly toolInput: Record<string, unknown>;
          readonly nativeToolInput: ReturnType<typeof claudeNativeToolInputFromRecord>;
          readonly callbackOptions: Parameters<CanUseTool>[2];
          readonly heldForEcho: boolean;
          readonly startToolCall: boolean;
        }) {
          const { context, callbackOptions } = input;
          const toolUseID = callbackOptions.toolUseID;
          const forwarded = claudeForwardedAskDisposition({
            toolName: input.toolName,
            runtimePolicy: context.input.runtimePolicy,
            permissionMode:
              (yield* Ref.get(queryContext))?.permissionMode ?? context.queryPolicy.permissionMode,
            callbackOptions,
          });
          const verdict =
            forwarded.type === "deny"
              ? ({ _tag: "Deny", reason: forwarded.message } as const)
              : yield* claudeRunCodeVerdict({
                  toolInput: input.toolInput,
                  readOnlySandbox:
                    sandboxPolicyKindForClaudeRuntimePolicy(context.input.runtimePolicy) ===
                    "readOnly",
                });
          if (verdict._tag === "Deny") {
            return {
              behavior: "deny",
              message: verdict.reason,
              toolUseID,
            } satisfies PermissionResult;
          }
          if (input.heldForEcho) {
            // As the generic path: held output and the card's tool node go out before the turn waits.
            yield* releaseHeldRootFrames(context);
            if (input.startToolCall) {
              yield* ensureToolCallStarted({
                context,
                nativeItemId: toolUseID,
                toolName: input.toolName,
                toolInput: input.nativeToolInput,
                parentToolUseId: null,
              });
            }
          }
          const card = verdict.card;
          const cardAskedAt = yield* scriptCardAsked("claudeAgent");
          const artifacts = yield* buildApprovalRequestArtifacts({
            context,
            nativeItemId: toolUseID,
            nativeRequestId: toolUseID,
            requestKind: "permission",
            prompt: card.prompt,
            options: CLAUDE_NO_STANDING_GRANT_OPTIONS,
            ...(card.codeMode === undefined ? {} : { codeMode: card.codeMode }),
          });
          const resolved = yield* awaitApprovalCard(
            artifacts,
            "permission",
            callbackOptions.signal,
          );
          // A stale client may still answer "this session"; it approves this script only.
          const accepted =
            resolved.decision === "accept" || resolved.decision === "acceptForSession";
          const approved = accepted && !callbackOptions.signal.aborted;
          yield* scriptCardAnswered(
            "claudeAgent",
            cardAskedAt,
            callbackOptions.signal.aborted || resolved.decision === "cancel"
              ? "cancelled"
              : approved
                ? "approved"
                : "declined",
          );
          if (approved) {
            return {
              behavior: "allow",
              toolUseID,
              decisionClassification: "user_temporary",
            } satisfies PermissionResult;
          }
          // An acceptance the call's abort overtook runs nothing and never becomes a session rule.
          return permissionResultFromDecision({
            toolName: input.toolName,
            decision: accepted ? "cancel" : resolved.decision,
            ...(resolved.feedback === undefined ? {} : { feedback: resolved.feedback }),
            toolInput: input.toolInput,
            toolUseID,
          });
        });

        const canUseToolEffect = Effect.fn("ClaudeAdapter.canUseTool")(function* (
          toolName: Parameters<CanUseTool>[0],
          toolInput: Parameters<CanUseTool>[1],
          callbackOptions: Parameters<CanUseTool>[2],
          options?: { readonly startToolCall?: boolean },
        ) {
          const context = yield* Ref.get(activeTurn);
          if (context === null) {
            return {
              behavior: "deny",
              message: "Claude V2 adapter has no active turn for this tool request.",
              toolUseID: callbackOptions.toolUseID,
            } satisfies PermissionResult;
          }

          const nativeRequestId = callbackOptions.toolUseID;
          const nativeToolInput = claudeNativeToolInputFromRecord(toolInput);
          const heldForEcho = context.heldRootFrames.length > 0;
          const startToolCall = toolName !== "Agent" && options?.startToolCall !== false;
          if (toolName === "Agent") {
            rememberClaudeSubagentLaunch(
              modelCatalog,
              context,
              pendingSubagentLaunchesByToolUseId,
              nativeRequestId,
              nativeToolInput,
              null,
            );
          } else if (startToolCall && !heldForEcho) {
            yield* ensureToolCallStarted({
              context,
              nativeItemId: nativeRequestId,
              toolName,
              toolInput: nativeToolInput,
              parentToolUseId: null,
            });
          }

          if (toolName === CLAUDE_RUN_CODE_TOOL) {
            return yield* canUseRunCode({
              context,
              toolName,
              toolInput,
              nativeToolInput,
              callbackOptions,
              heldForEcho,
              startToolCall,
            });
          }

          const disposition =
            toolName === "AskUserQuestion" || toolName === "ExitPlanMode"
              ? undefined
              : claudeForwardedAskDisposition({
                  toolName,
                  runtimePolicy: context.input.runtimePolicy,
                  permissionMode:
                    (yield* Ref.get(queryContext))?.permissionMode ??
                    context.queryPolicy.permissionMode,
                  callbackOptions,
                });
          if (toolName === "AskUserQuestion") {
            if (heldForEcho) {
              // The SDK blocks prompt echoes on permission answers; release held output except for ExitPlanMode.
              yield* releaseHeldRootFrames(context);
              if (startToolCall) {
                yield* ensureToolCallStarted({
                  context,
                  nativeItemId: nativeRequestId,
                  toolName,
                  toolInput: nativeToolInput,
                  parentToolUseId: null,
                });
              }
            }
            const questions = claudeUserInputQuestions(nativeToolInput);
            const artifacts = yield* buildApprovalRequestArtifacts({
              context,
              nativeItemId: nativeRequestId,
              nativeRequestId,
              // No tool node exists for a control request to hang under.
              ...(options?.startToolCall === false
                ? { parentNodeId: context.input.rootNodeId }
                : {}),
              requestKind: "user_input",
              questions,
            });
            const answers = yield* Deferred.make<ProviderUserInputAnswers, never>();
            yield* Ref.update(pendingRuntimeRequests, (current) => {
              const updated = new Map(current);
              updated.set(String(artifacts.request.id), {
                type: "user_input",
                answers,
              });
              return updated;
            });
            yield* Effect.all(
              [
                emitProviderEvent({
                  type: "node.updated",
                  driver: CLAUDE_PROVIDER,
                  node: artifacts.node,
                }),
                emitProviderEvent({
                  type: "runtime_request.updated",
                  driver: CLAUDE_PROVIDER,
                  runtimeRequest: artifacts.request,
                }),
                emitProviderEvent({
                  type: "turn_item.updated",
                  driver: CLAUDE_PROVIDER,
                  turnItem: artifacts.turnItem,
                }),
              ],
              { concurrency: 1 },
            );
            const resolvedAnswers = yield* awaitClaudeUserInputAnswers(
              answers,
              callbackOptions.signal,
            ).pipe(
              Effect.ensuring(
                Ref.update(pendingRuntimeRequests, (current) => {
                  const updated = new Map(current);
                  updated.delete(String(artifacts.request.id));
                  return updated;
                }),
              ),
            );
            if (!(yield* Deferred.isDone(answers))) yield* cancelWithdrawnRequest(artifacts);
            return callbackOptions.signal.aborted
              ? ({
                  behavior: "deny",
                  message: "User cancelled tool execution.",
                } satisfies PermissionResult)
              : ({
                  behavior: "allow",
                  updatedInput: {
                    questions: toolInput.questions,
                    answers: claudeSdkUserInputAnswers(resolvedAnswers),
                  },
                  toolUseID: callbackOptions.toolUseID,
                } satisfies PermissionResult);
          }

          if (toolName === "ExitPlanMode") {
            const markdown = claudeProposedPlan(nativeToolInput);
            if (markdown !== null && heldToolUseIds(context).has(nativeRequestId)) {
              heldProposedPlansByToolUseId.set(nativeRequestId, markdown);
            } else if (markdown !== null) {
              yield* emitClaudePlanProjection({
                context,
                nativeItemId: nativeRequestId,
                kind: "proposed_plan",
                markdown,
              });
            }
            return {
              behavior: "deny",
              message:
                "The client captured your proposed plan. Stop here and wait for the user's feedback or implementation request in a later turn.",
              toolUseID: callbackOptions.toolUseID,
            } satisfies PermissionResult;
          }

          if (disposition?.type === "deny") {
            context.declinedApprovalToolUseIds.add(nativeRequestId);
            yield* cancelSteerBackgroundMove(context, nativeRequestId);
            return {
              behavior: "deny",
              message: disposition.message,
              toolUseID: callbackOptions.toolUseID,
            } satisfies PermissionResult;
          }

          // Defer steer background-move grace and retry timers until the user approves execution.
          return yield* Effect.acquireUseRelease(
            Effect.sync(() => {
              context.awaitingApprovalToolUseIds.add(nativeRequestId);
            }),
            () =>
              Effect.gen(function* () {
                yield* cancelSteerBackgroundMove(context, nativeRequestId);
                if (heldForEcho) {
                  // The SDK blocks prompt echoes on permission answers; release held output except for ExitPlanMode.
                  yield* releaseHeldRootFrames(context);
                  if (startToolCall) {
                    yield* ensureToolCallStarted({
                      context,
                      nativeItemId: nativeRequestId,
                      toolName,
                      toolInput: nativeToolInput,
                      parentToolUseId: null,
                    });
                  }
                }
                const requestKind = providerRequestKindFromClaudeTool(toolName);
                // The user approves the command itself; Claude's title and description only summarize it.
                const command = inputRecordValue(nativeToolInput, "command");
                const prompt =
                  (typeof command === "string" && command.trim() !== "" ? command : undefined) ??
                  callbackOptions.title ??
                  callbackOptions.description ??
                  callbackOptions.decisionReason ??
                  summarizeClaudeToolRequest(toolName, nativeToolInput);
                const artifacts = yield* buildApprovalRequestArtifacts({
                  context,
                  nativeItemId: nativeRequestId,
                  nativeRequestId,
                  requestKind,
                  prompt,
                  presentation: claudeApprovalPresentation({
                    permissionMode: context.queryPolicy.permissionMode,
                    prompt,
                    callbackOptions,
                  }),
                });
                const resolvedDecision = yield* awaitApprovalCard(
                  artifacts,
                  requestKind,
                  callbackOptions.signal,
                );
                const effectiveDecision = callbackOptions.signal.aborted
                  ? { decision: "cancel" as const }
                  : resolvedDecision;

                const permissionResult = permissionResultFromDecision({
                  toolName,
                  ...effectiveDecision,
                  toolInput,
                  toolUseID: callbackOptions.toolUseID,
                  managedCeiling: context.input.runtimePolicy.maxRuntimeMode !== undefined,
                  ...(callbackOptions.suggestions === undefined
                    ? {}
                    : { suggestions: callbackOptions.suggestions }),
                });
                const approved = permissionResult.behavior === "allow";
                const approvedAt = approved ? yield* DateTime.now : undefined;
                if (approvedAt !== undefined) {
                  const call = context.toolCalls.get(nativeRequestId);
                  if (call !== undefined) call.executionStartedAt = approvedAt;
                } else {
                  context.declinedApprovalToolUseIds.add(nativeRequestId);
                }
                context.awaitingApprovalToolUseIds.delete(nativeRequestId);
                if (approved) {
                  const live = yield* Ref.get(queryContext);
                  if (
                    live !== null &&
                    (yield* Ref.get(activeTurn)) === context &&
                    hasPendingUserSteer(context, live)
                  ) {
                    yield* scheduleSteerBackgroundMoves(context, live);
                  }
                }
                return permissionResult;
              }),
            () =>
              Effect.sync(() => {
                context.awaitingApprovalToolUseIds.delete(nativeRequestId);
              }),
          );
        });

        const canUseTool: CanUseTool = (toolName, toolInput, callbackOptions) =>
          runPromise(canUseToolEffect(toolName, toolInput, callbackOptions));

        const onElicitationEffect = Effect.fn("ClaudeAdapter.onElicitation")(function* (
          request: ElicitationRequest,
          callbackOptions: Parameters<NonNullable<ClaudeQueryOptions["onElicitation"]>>[1],
        ) {
          if (callbackOptions.signal.aborted)
            return { action: "cancel" } satisfies ElicitationResult;
          const acceptance = mcpElicitationConsent(request);
          const context = yield* Ref.get(activeTurn);
          if (acceptance === undefined || context === null) {
            yield* Effect.logWarning(
              "Cancelled an MCP elicitation the approval card cannot answer.",
              {
                serverName: request.serverName,
                mode: request.mode,
                activeTurn: context !== null,
              },
            );
            // No card was shown, so the user made no choice. MCP reserves
            // "decline" for an explicit no; "cancel" tells the server the
            // request was dismissed and may be asked another way.
            return { action: "cancel" } satisfies ElicitationResult;
          }
          // Onicode's own tools leave what they ask with the thread's MCP session while they wait.
          // A request is Onicode's when it is one of those, whatever a server calls itself.
          const ownRequest =
            request.serverName === CLAUDE_ONI_MCP_SERVER
              ? yield* mcpSessions.findApprovalRequest(context.input.threadId, request.message)
              : undefined;
          const grantKey = `${request.serverName}\u0000${request.message}`;
          // Onicode asks only when a person has to answer, so its own request is never answered
          // from an earlier answer and offers none to remember.
          if (
            ownRequest === undefined &&
            (yield* Ref.get(mcpElicitationSessionGrants)).has(grantKey)
          ) {
            return acceptance;
          }
          // The CLI waits on this answer, so a turn held for its prompt echo
          // must show its output now, as canUseTool does.
          if (context.heldRootFrames.length > 0) {
            yield* releaseHeldRootFrames(context);
          }

          // The SDK's requestId names this control request; Onicode allocates its own
          // runtime request id from it.
          const nativeRequestId = `mcp-elicitation:${callbackOptions.requestId}`;
          const artifacts = yield* buildApprovalRequestArtifacts({
            context,
            nativeItemId: nativeRequestId,
            nativeRequestId,
            requestKind: "mcp-elicitation",
            prompt: request.message,
            // Onicode asking is the app itself, so there is no other app to name.
            ...(ownRequest === undefined
              ? { appName: request.displayName ?? request.title ?? request.serverName }
              : {
                  pushHooks: ownRequest.pushHooks,
                  ...(ownRequest.pushHooksByCwd === undefined
                    ? {}
                    : { pushHooksByCwd: ownRequest.pushHooksByCwd }),
                }),
            options:
              ownRequest === undefined
                ? CLAUDE_MCP_ELICITATION_OPTIONS
                : CLAUDE_MCP_ELICITATION_OPTIONS.filter(
                    (option) => option.decision !== "acceptForSession",
                  ),
          });
          const decision = yield* Deferred.make<ClaudeApprovalResponse>();
          yield* Ref.update(pendingRuntimeRequests, (current) => {
            const updated = new Map(current);
            updated.set(String(artifacts.request.id), {
              type: "approval",
              requestKind: "mcp-elicitation",
              decision,
            });
            return updated;
          });
          yield* Effect.all(
            [
              emitProviderEvent({
                type: "node.updated",
                driver: CLAUDE_PROVIDER,
                node: artifacts.node,
              }),
              emitProviderEvent({
                type: "runtime_request.updated",
                driver: CLAUDE_PROVIDER,
                runtimeRequest: artifacts.request,
              }),
              emitProviderEvent({
                type: "turn_item.updated",
                driver: CLAUDE_PROVIDER,
                turnItem: artifacts.turnItem,
              }),
            ],
            { concurrency: 1 },
          );

          // Closing the query aborts the signal, so a stopped session settles
          // this as cancel and a late response finds no pending request.
          const { decision: resolved } = yield* awaitClaudeApprovalDecision(
            decision,
            callbackOptions.signal,
          ).pipe(
            Effect.ensuring(
              Ref.update(pendingRuntimeRequests, (current) => {
                const updated = new Map(current);
                updated.delete(String(artifacts.request.id));
                return updated;
              }),
            ),
          );
          if (resolved === "cancel" && callbackOptions.signal.aborted) {
            const now = yield* DateTime.now;
            yield* emitProviderEvent({
              type: "node.updated",
              driver: CLAUDE_PROVIDER,
              node: { ...artifacts.node, status: "cancelled", completedAt: now },
            });
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CLAUDE_PROVIDER,
              turnItem: {
                ...artifacts.turnItem,
                status: "cancelled",
                completedAt: now,
                updatedAt: now,
              },
            });
            yield* emitProviderEvent({
              type: "runtime_request.updated",
              driver: CLAUDE_PROVIDER,
              runtimeRequest: { ...artifacts.request, status: "cancelled", resolvedAt: now },
            });
          }
          // The person's answer in the app is what Onicode's own request goes by, so it is
          // left with the request before the CLI carries a reply back.
          if (ownRequest !== undefined) {
            yield* mcpSessions.answerApprovalRequests(
              context.input.threadId,
              request.message,
              resolved === "accept" || resolved === "acceptForSession",
            );
          }
          if (resolved === "acceptForSession") {
            if (ownRequest === undefined) {
              yield* Ref.update(mcpElicitationSessionGrants, (current) =>
                new Set(current).add(grantKey),
              );
            }
            return acceptance;
          }
          // Never null: the SDK reads null as answered out of band and leaves
          // the server waiting.
          return resolved === "accept"
            ? acceptance
            : ({
                action: resolved === "cancel" ? "cancel" : "decline",
              } satisfies ElicitationResult);
        });

        const onElicitation: NonNullable<ClaudeQueryOptions["onElicitation"]> = (
          request,
          callbackOptions,
        ) => runPromise(onElicitationEffect(request, callbackOptions));

        const onUserDialog: NonNullable<ClaudeQueryOptions["onUserDialog"]> = (
          request,
          callbackOptions,
        ) =>
          runPromise(
            Effect.gen(function* () {
              if (request.dialogKind !== "resume_return") {
                return { behavior: "cancelled" as const };
              }
              const idleCompaction = Option.isSome(serverSettings)
                ? yield* serverSettings.value.getSettings.pipe(
                    Effect.map((settings) =>
                      resolveIdleCompaction(settings, adapterOptions.instanceId),
                    ),
                    Effect.orElseSucceed(() => adapterOptions.settings.idleCompaction),
                  )
                : adapterOptions.settings.idleCompaction;
              if (idleCompaction === "off") {
                return { behavior: "completed" as const, result: "continue" as const };
              }
              const ageMinutes =
                typeof request.payload.sessionAgeMinutes === "number" &&
                Number.isFinite(request.payload.sessionAgeMinutes)
                  ? Math.max(0, Math.floor(request.payload.sessionAgeMinutes))
                  : 0;
              const estimatedTokens =
                typeof request.payload.estimatedTokens === "number" &&
                Number.isFinite(request.payload.estimatedTokens)
                  ? Math.max(0, Math.floor(request.payload.estimatedTokens))
                  : 0;
              const question = formatClaudeResumeCompactionQuestion({
                ageMinutes,
                estimatedTokens,
              });
              const result = yield* canUseToolEffect(
                "AskUserQuestion",
                {
                  questions: [
                    {
                      header: "Resume session",
                      question,
                      options: [
                        {
                          label: CLAUDE_RESUME_COMPACTION_COMPACT_ANSWER,
                          description: "Resume with a summary and use fewer tokens.",
                        },
                        {
                          label: "Keep full history",
                          description: "Resume without changing the conversation.",
                        },
                        {
                          label: CLAUDE_RESUME_COMPACTION_NEVER_ANSWER,
                          description: "Keep full history and skip future resume prompts.",
                        },
                      ],
                      multiSelect: false,
                    },
                  ],
                },
                {
                  signal: callbackOptions.signal,
                  requestId: callbackOptions.requestId,
                  toolUseID: request.toolUseID ?? callbackOptions.requestId,
                },
                // The dialog is a control request, not a tool call, so no
                // tool_result would ever settle a tool row started for it.
                { startToolCall: false },
              );
              if (result.behavior !== "allow") return { behavior: "cancelled" as const };
              const answers =
                result.updatedInput === undefined
                  ? undefined
                  : Reflect.get(result.updatedInput, "answers");
              const selection =
                typeof answers === "object" && answers !== null
                  ? Reflect.get(answers, question)
                  : undefined;
              return {
                behavior: "completed" as const,
                result:
                  selection === CLAUDE_RESUME_COMPACTION_COMPACT_ANSWER
                    ? ("compact" as const)
                    : selection === CLAUDE_RESUME_COMPACTION_NEVER_ANSWER
                      ? ("never" as const)
                      : ("continue" as const),
              };
            }),
          );

        const liveProcessRunsBackgroundWork = Effect.fnUntraced(function* (
          live: ClaudeLiveQueryContext,
          options?: { readonly forGoalCheck?: boolean },
        ) {
          if (
            rosterForNativeThread(
              yield* Ref.get(pendingBackgroundTasksByNativeThread),
              live.nativeThreadId,
            ).size > 0
          ) {
            return true;
          }
          const buffered = (yield* Ref.get(wakeBuffers)).get(live.nativeThreadId)?.messages ?? [];
          for (const [taskId, subagent] of yield* Ref.get(sessionSubagentsByTaskId)) {
            if (
              subagent.task.status === "running" &&
              !live.subagentsFromEarlierProcesses.has(subagent) &&
              (options?.forGoalCheck !== true ||
                subagent.nativeTaskType === undefined ||
                CLAUDE_GOAL_DEFERRING_TASK_TYPES.has(subagent.nativeTaskType)) &&
              !buffered.some(
                (message) =>
                  message.type === "system" &&
                  message.subtype === "task_notification" &&
                  message.task_id === taskId,
              )
            ) {
              return true;
            }
          }
          return false;
        });

        const claudeProjectsDir = Effect.fnUntraced(function* (cwd: string | null) {
          return path.join(
            adapterOptions.transcriptHome ??
              claudeConfiguredDirIn(path, adapterOptions.environment, cwd) ??
              path.join(yield* HostProcess.HomeDirectory, ".claude"),
            "projects",
          );
        });

        const claudeForkEnvironment = claudeTranscriptEnvironment;

        const locateClaudeTranscript = Effect.fnUntraced(function* (
          live: Pick<ClaudeLiveQueryContext, "nativeThreadId" | "settingsCwd" | "transcriptPath">,
        ) {
          const projectsDir = yield* claudeProjectsDir(live.settingsCwd);
          const fileName = `${live.nativeThreadId}.jsonl`;
          const fileTime = (candidate: string) =>
            fileSystem.stat(candidate).pipe(
              Effect.map((info) =>
                info.type === "File"
                  ? (Option.getOrUndefined(info.mtime)?.getTime() ?? 0)
                  : undefined,
              ),
              Effect.orElseSucceed(() => undefined),
            );
          // The process writes under its resolved cwd's folder; Claude cuts names past 200
          // characters and appends a hash of the path.
          const cwd = live.settingsCwd ?? ".";
          const folder = (yield* fileSystem
            .realPath(cwd)
            .pipe(Effect.orElseSucceed(() => path.resolve(cwd)))).replace(/[^a-zA-Z0-9]/g, "-");
          const ownFolders =
            folder.length <= 200
              ? [folder]
              : (yield* fileSystem.readDirectory(projectsDir)).filter((project) =>
                  project.startsWith(`${folder.slice(0, 200)}-`),
                );
          for (const ownFolder of ownFolders) {
            const own = path.join(projectsDir, ownFolder, fileName);
            if ((yield* fileTime(own)) !== undefined) return own;
          }
          if (live.transcriptPath === null) return null;
          let newest: { readonly path: string; readonly mtime: number } | undefined;
          for (const project of directoryCandidateNames(
            yield* fileSystem.readDirectoryEntries(projectsDir),
          )) {
            const candidate = path.join(projectsDir, project, fileName);
            const mtime = yield* fileTime(candidate);
            if (mtime === undefined) continue;
            if (newest === undefined || mtime > newest.mtime) newest = { path: candidate, mtime };
          }
          return newest?.path ?? null;
        });

        // Auto-memory lives outside the workspace and is read by every later session, so the
        // notes removed turns wrote would outlive the rewind; undo the ones nobody changed since.
        const undoRemovedAutoMemoryWrites = Effect.fn("ClaudeAdapter.undoRemovedAutoMemoryWrites")(
          function* (rollback: {
            readonly nativeThreadId: string;
            readonly providerThread: OrchestrationV2ProviderThread;
            readonly cursorUuid: string | null;
          }) {
            const transcriptPath = yield* locateClaudeTranscript({
              nativeThreadId: rollback.nativeThreadId,
              settingsCwd: session.cwd,
              transcriptPath: undefined,
            });
            if (transcriptPath === null) return;
            const projectsDir = yield* claudeProjectsDir(session.cwd);
            const collector = createClaudeAutoMemoryRestoreCollector((filePath) => {
              const relative = path.relative(projectsDir, path.resolve(filePath));
              const [project, folder, ...rest] = relative.split(path.sep);
              return (
                !path.isAbsolute(relative) &&
                project !== ".." &&
                folder === "memory" &&
                rest.length > 0
              );
            });
            yield* fileSystem.stream(transcriptPath).pipe(
              Stream.decodeText(),
              Stream.splitLines,
              Stream.runForEach((line) => Effect.sync(() => collector.push(line))),
            );
            const restores = collector.resolve({
              headUuid: yield* getNativeConversationHeadId(rollback.providerThread),
              cursorUuid: rollback.cursorUuid,
            });
            for (const restore of restores) {
              const current = yield* fileSystem
                .readFileString(restore.filePath)
                .pipe(Effect.orElseSucceed(() => undefined));
              if (!isUnchangedSinceRemovedWrite(current, restore)) continue;
              yield* restore.restore === null
                ? fileSystem.remove(restore.filePath)
                : fileSystem.writeFileString(restore.filePath, restore.restore);
            }
          },
          (effect) =>
            effect.pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.claude-auto-memory-rollback-failed", {
                  cause,
                }),
              ),
            ),
        );

        // A failed read keeps the process: replacing it is only right when the file proves a miss.
        const liveProcessMissedTranscriptMessages = Effect.fn(
          "ClaudeAdapter.liveProcessMissedTranscriptMessages",
        )(
          function* (live: ClaudeLiveQueryContext) {
            const latest = live.latestMessageUuid;
            if (latest === undefined) return false;
            if (typeof live.transcriptPath !== "string") {
              live.transcriptPath = yield* locateClaudeTranscript(live);
            }
            const transcriptPath = live.transcriptPath;
            if (transcriptPath === null) return false;
            return yield* Effect.scoped(
              Effect.gen(function* () {
                const handle = yield* fileSystem.open(transcriptPath, { flag: "r" });
                const info = yield* handle.stat;
                const file = {
                  size: Number(info.size),
                  mtime: Option.getOrUndefined(info.mtime)?.getTime(),
                };
                const checked = live.transcriptChecked;
                if (checked?.size === file.size && checked.mtime === file.mtime) return false;
                let missed: boolean | undefined;
                for (const maxBytes of CLAUDE_TRANSCRIPT_TAIL_BYTES) {
                  const start = Math.max(0, file.size - maxBytes);
                  yield* handle.seek(BigInt(start), "start");
                  const bytes = yield* handle.readAlloc(file.size - start);
                  // A short probe can miss a later emitted message. Let the normal scan decide.
                  if (
                    start > 0 &&
                    maxBytes === CLAUDE_TRANSCRIPT_TAIL_BYTES[0] &&
                    Option.getOrUndefined(bytes)?.length !== maxBytes
                  ) {
                    continue;
                  }
                  const lines = (
                    Option.isSome(bytes) ? new TextDecoder().decode(bytes.value) : ""
                  ).split("\n");
                  // The last piece is empty or a line Claude is still writing; a cut tail starts
                  // mid-line.
                  lines.pop();
                  if (start > 0) lines.shift();
                  missed = claudeTranscriptHasUnseenMessages(lines, {
                    uuids: live.emittedMessageUuids,
                    latest,
                    whole: start === 0 || maxBytes === CLAUDE_TRANSCRIPT_TAIL_BYTES.at(-1),
                  });
                  if (missed !== undefined || start === 0) break;
                }
                if (missed !== true) live.transcriptChecked = file;
                return missed === true;
              }),
            );
          },
          Effect.orElseSucceed(() => false),
        );

        // What an unasked replacement would end: background work, a scheduled wakeup, or a turn
        // Claude started itself, whose frames are buffered whatever kind of task woke it.
        const liveProcessHoldsUnaskedWork = Effect.fnUntraced(function* (
          live: ClaudeLiveQueryContext,
        ) {
          return (
            scheduledWakeupsByNativeThread.has(live.nativeThreadId) ||
            (yield* holdsBufferedWake(
              live.nativeThreadId,
              (yield* Ref.get(wakeBuffers)).get(live.nativeThreadId)?.messages ?? [],
            )) ||
            (yield* liveProcessRunsBackgroundWork(live))
          );
        });

        // Unasked, so it yields to a scheduled wakeup, a turn Claude started itself (read after the
        // build, so one arriving meanwhile counts), and a warm prompt cache: the build is part of
        // the cached prefix, so a new one rewrites the conversation's cache.
        const liveProcessOutdatedBuild = Effect.fnUntraced(function* (
          live: ClaudeLiveQueryContext,
          nextModelSelection: ModelSelection,
        ) {
          if (live.installedAtInit === undefined) return undefined;
          const outdated = claudeOutdatedBuild({
            atInit: live.installedAtInit,
            current: yield* readInstalledBuild,
            runningVersion: live.claudeCodeVersion,
          });
          // Only the next turn's model's cache counts; another model's is not read.
          const promptCache = promptCacheByNativeThread
            .get(live.nativeThreadId)
            ?.get(promptCacheModel(nextModelSelection));
          if (
            outdated === undefined ||
            (promptCache !== undefined &&
              DateTime.isLessThan(yield* DateTime.now, promptCache.expiresAt)) ||
            (yield* liveProcessHoldsUnaskedWork(live))
          ) {
            return undefined;
          }
          return outdated;
        });

        // An idle release would restart on the new build and rewrite the warm cache that the
        // outdated-build check above keeps the old process for.
        const liveProcessKeepsWarmCacheOnOldBuild = Effect.gen(function* () {
          const live = yield* Ref.get(queryContext);
          if (live === null || live.stopping || live.installedAtInit === undefined) return false;
          const caches = promptCacheByNativeThread.get(live.nativeThreadId);
          if (caches === undefined) return false;
          const now = yield* DateTime.now;
          if (![...caches.values()].some((cache) => DateTime.isLessThan(now, cache.expiresAt))) {
            return false;
          }
          const outdated = claudeOutdatedBuild({
            atInit: live.installedAtInit,
            current: yield* readInstalledBuild,
            runningVersion: live.claudeCodeVersion,
          });
          return outdated !== undefined;
        });

        const routedCatalogFor = (live: ClaudeLiveQueryContext) =>
          routeModelCatalog(modelCatalog, live.settingsCwd, live.launchArgSettings);

        const applySelectionLiveUnlocked = Effect.fnUntraced(function* (
          live: ClaudeLiveQueryContext,
          selection: CompiledClaudeModelSelection,
        ) {
          live.pendingSelection = undefined;
          // Preserve launcher-selected models unless the model changed or a failed update left it unknown.
          yield* (
            live.selection.queryIdentity === "" ||
            live.selection.apiModelId !== selection.apiModelId
              ? live.query.setModel(selection.apiModelId)
              : Effect.void
          ).pipe(
            Effect.andThen(
              live.query.applyFlagSettings(claudeLiveSelectionFlagSettings(selection)),
            ),
            Effect.tapError(() =>
              Effect.sync(() => {
                live.selection = { ...live.selection, queryIdentity: "" };
                autoCompactThresholds.delete(live.nativeThreadId);
              }),
            ),
          );
          live.selection = selection;
          autoCompactThresholds.delete(live.nativeThreadId);
          // The running turn reads the new model's point on its next usage.
          const turn = yield* Ref.get(activeTurn);
          if (turn !== null) autoCompactThresholdReads.delete(turn);
        });
        const applySelectionLive = (
          live: ClaudeLiveQueryContext,
          selection: CompiledClaudeModelSelection,
        ) => selectionApplyLock.withPermits(1)(applySelectionLiveUnlocked(live, selection));

        // Runs while a wake may be in flight; a failed or unanswered apply must not cost it.
        // The cleared identity makes the next turn retry.
        const applySelectionBeforeWake = (
          live: ClaudeLiveQueryContext,
          selection: CompiledClaudeModelSelection,
        ) =>
          applySelectionLive(live, selection).pipe(
            Effect.timeoutOrElse({
              duration: CLAUDE_LIVE_SELECTION_TIMEOUT_MS,
              orElse: () =>
                Effect.sync(() => {
                  live.selection = { ...live.selection, queryIdentity: "" };
                  autoCompactThresholds.delete(live.nativeThreadId);
                }).pipe(
                  Effect.andThen(
                    Effect.logWarning("orchestration-v2.claude-live-selection-timeout", {
                      nativeThreadId: live.nativeThreadId,
                      timeoutMs: CLAUDE_LIVE_SELECTION_TIMEOUT_MS,
                    }),
                  ),
                ),
            }),
            Effect.catch((cause) =>
              Effect.logWarning("orchestration-v2.claude-live-selection-failed", { cause }),
            ),
          );

        /** §3.1: the directories, deny rules and compaction hooks of a code-mode process. */
        const codeModeLaunchCache = new Map<
          ThreadId,
          {
            readonly docsDir: string;
            readonly value: {
              readonly directories: ReadonlyArray<string>;
              readonly deny: ReadonlyArray<string>;
              readonly hooks: ReturnType<typeof claudeCodeModeCompactionHooks>;
              readonly systemAppend: string | undefined;
            };
          }
        >();
        const claudeCodeModeLaunch = Effect.fnUntraced(function* (
          codeMode: ClaudeCodeMode,
          threadId: ThreadId,
        ) {
          const dirs = yield* codeMode.dirs.forThread(threadId).pipe(
            Effect.tapError((error) =>
              Effect.logWarning("Code mode could not create its directories.", { threadId, error }),
            ),
            Effect.option,
          );
          if (Option.isNone(dirs)) {
            codeModeLaunchCache.delete(threadId);
            return { directories: [], deny: [], hooks: {}, systemAppend: undefined };
          }
          const cached = codeModeLaunchCache.get(threadId);
          if (cached !== undefined && cached.docsDir === dirs.value.docs) {
            return cached.value;
          }
          const realPaths = yield* Effect.forEach(claudeCodeModeDirectories(dirs.value), (dir) =>
            fileSystem.realPath(dir).pipe(Effect.orElseSucceed(() => dir)),
          );
          const value = {
            ...claudeCodeModeDirectoryRules(dirs.value, realPaths),
            hooks: claudeCodeModeCompactionHooks(dirs.value),
            // Static core `oni.*` signatures stay in the snapshotted system prompt; capability-
            // dependent UI surfaces travel in `appContext` so mid-thread toggles take effect.
            systemAppend: dirs.value.coreSignatures,
          };
          codeModeLaunchCache.set(threadId, { docsDir: dirs.value.docs, value });
          return value;
        });

        /**
         * Claude's own skills for a folder. Every turn asks, so a scan is reused for a minute; a
         * skill added meanwhile only risks a name Onicode then delivers beside it.
         */
        const claudeNativeSkills = Effect.fnUntraced(function* (cwd: string | undefined) {
          const now = yield* Clock.currentTimeMillis;
          const cached = nativeSkillScans.get(cwd ?? "");
          if (cached !== undefined && now - cached.at < CLAUDE_NATIVE_SKILL_SCAN_TTL_MS) {
            return cached.skills;
          }
          const skills = yield* discoverClaudeSkillTargets(
            adapterOptions.settings,
            cwd,
            adapterOptions.environment,
          ).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
          );
          nativeSkillScans.set(cwd ?? "", { at: now, skills });
          return skills;
        });

        /**
         * Onicode's skills as an added folder of `.claude/skills`, minus names Claude already lists
         * for the folder, and the listing budget raised when every description would not fit.
         */
        const claudeSkillsLaunch = Effect.fnUntraced(function* (
          turnInput: Pick<ProviderAdapter.ProviderAdapterTurnInput, "threadId" | "runtimePolicy">,
          mcpSession: McpProviderSession.McpProviderSessionConfig | undefined,
        ) {
          const delivery = adapterOptions.skillDelivery;
          const skills = (mcpSession?.tools?.onicodeSkills ?? []).filter(
            (skill) => skill.nativeTo?.includes("claudeAgent") !== true,
          );
          // Claude's own listing budget already covers its own skills.
          if (delivery === undefined || skills.length === 0) {
            deliveredSkillDirs.delete(turnInput.threadId);
            return undefined;
          }
          const native = yield* claudeNativeSkills(turnInput.runtimePolicy.cwd ?? undefined);
          const disabled = new Set(
            (mcpSession?.tools?.disabledSkills ?? []).map((name) => name.toLowerCase()),
          );
          const view = yield* delivery
            .claude({ skills, nativeNames: native.map((skill) => skill.name) })
            .pipe(
              Effect.tapError((error) =>
                Effect.logError(
                  `${error._tag}: Onicode's skills could not be prepared for Claude`,
                  {
                    threadId: turnInput.threadId,
                    error,
                  },
                ),
              ),
              Effect.orElseSucceed(() => undefined),
            );
          if (view === undefined) deliveredSkillDirs.delete(turnInput.threadId);
          else deliveredSkillDirs.set(turnInput.threadId, view.directory);
          const listed = [
            ...native.filter((skill) => skill.enabled && !disabled.has(skill.name.toLowerCase())),
            ...skills.filter((skill) => view?.names.includes(skill.name) === true),
          ];
          const listingFraction = claudeSkillListingFraction(
            listed,
            yield* configuredListingFraction(turnInput.runtimePolicy.cwd ?? null),
          );
          if (view === undefined && listingFraction === undefined) return undefined;
          const realPaths =
            view === undefined
              ? []
              : yield* Effect.forEach(view.readOnly, (dir) =>
                  fileSystem.realPath(dir).pipe(Effect.orElseSucceed(() => dir)),
                );
          return {
            ...(view === undefined
              ? {}
              : {
                  directory: view.directory,
                  deny: claudeEditDenyRules([...view.readOnly, ...realPaths]),
                }),
            ...(listingFraction === undefined ? {} : { listingFraction }),
          };
        });

        type ClaudeOpenQueryInput = Pick<
          ProviderAdapter.ProviderAdapterTurnInput,
          | "threadId"
          | "appThread"
          | "providerThread"
          | "modelSelection"
          | "runtimePolicy"
          | "providerTurnOrdinal"
          | "nativeThreadHasTurns"
          | "resume"
        > & {
          readonly message?: Pick<
            ProviderAdapter.ProviderAdapterTurnInput["message"],
            "createdBy" | "creationSource"
          >;
        };
        // Serialize query spawns per session so concurrent starts do not launch two
        // `claude --resume` processes for the same session.
        const queryOpenLock = yield* Semaphore.make(1);
        const openQuery = (
          turnInput: ClaudeOpenQueryInput,
          nativeThreadId: string,
          queryPolicy: Effect.Success<ReturnType<typeof queryPolicyForTurn>>,
          skillsLaunch: Effect.Success<ReturnType<typeof claudeSkillsLaunch>>,
        ) =>
          queryOpenLock.withPermits(1)(
            openQueryLocked(turnInput, nativeThreadId, queryPolicy, skillsLaunch),
          );
        const openQueryLocked = Effect.fnUntraced(function* (
          turnInput: ClaudeOpenQueryInput,
          nativeThreadId: string,
          queryPolicy: Effect.Success<ReturnType<typeof queryPolicyForTurn>>,
          skillsLaunch: Effect.Success<ReturnType<typeof claudeSkillsLaunch>>,
        ) {
          const mcpSession = yield* mcpSessions.read(turnInput.threadId);
          const cliVersion = yield* adapterOptions.codeMode.cliVersion;
          if (mcpSession !== undefined && claudeCliTooOld(cliVersion)) {
            return yield* new ClaudeCodeTooOldError({ version: cliVersion ?? null });
          }
          // Claude Code defers its goal Stop hook only for its own background tasks, so a goal
          // re-prompts in a loop while Onicode work that will wake this thread is still running.
          const onStop: HookCallback = (hookInput) =>
            runPromise(
              Effect.gen(function* () {
                const activeNativeThreadId =
                  (yield* Ref.get(queryContext))?.nativeThreadId ?? nativeThreadId;
                if (hookInput.hook_event_name === "Stop" && hookInput.session_crons !== undefined) {
                  if (hookInput.session_crons.length > 0) {
                    sessionCronNativeThreads.add(activeNativeThreadId);
                  } else {
                    sessionCronNativeThreads.delete(activeNativeThreadId);
                  }
                }
                if (goalsByNativeThread.get(activeNativeThreadId)?.status !== "active") return {};
                const pendingWake = (yield* mcpSessions.read(turnInput.threadId))?.hasPendingWake;
                return pendingWake !== undefined && (yield* pendingWake) ? { continue: false } : {};
              }),
            );
          const managedMcpConfig =
            mcpSession !== undefined &&
            (yield* hasClaudeManagedMcpConfig().pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(HostProcess.Platform, hostPlatform),
            ));
          const baseMcpOverrides = claudeMcpQueryOverrides({
            mcpSession,
            managedMcpConfig,
            readOnlySandbox:
              sandboxPolicyKindForClaudeRuntimePolicy(turnInput.runtimePolicy) === "readOnly",
            ...(queryPolicy.allowedTools === undefined
              ? {}
              : { allowedTools: queryPolicy.allowedTools }),
          });
          const codeModeLaunch =
            mcpSession === undefined
              ? undefined
              : yield* claudeCodeModeLaunch(adapterOptions.codeMode, turnInput.threadId);
          // The deny rules ride in the thread's settings, so they also feed the policy key.
          const extraDeny = [...(codeModeLaunch?.deny ?? []), ...(skillsLaunch?.deny ?? [])];
          const mcpOverrides =
            extraDeny.length === 0 && skillsLaunch?.listingFraction === undefined
              ? baseMcpOverrides
              : {
                  ...baseMcpOverrides,
                  sdkSettings: {
                    ...baseMcpOverrides.sdkSettings,
                    ...(skillsLaunch?.listingFraction === undefined
                      ? {}
                      : { skillListingBudgetFraction: skillsLaunch.listingFraction }),
                    permissions: {
                      ...baseMcpOverrides.sdkSettings?.permissions,
                      deny: [
                        ...(baseMcpOverrides.sdkSettings?.permissions?.deny ?? []),
                        ...extraDeny,
                      ],
                    },
                  },
                };
          const pluginViews = (yield* sessionPluginViews(mcpSession?.tools, "claude").pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
          )).map((view) => view.dir);
          const openedQueryPolicyKey = claudeEffectiveQueryPolicyKey(
            queryPolicy,
            mcpOverrides,
            turnInput.runtimePolicy.workspace,
            pluginViews,
          );
          const queryPolicyKeyWithoutWorkspace = claudeEffectiveQueryPolicyKey(
            queryPolicy,
            mcpOverrides,
            undefined,
            pluginViews,
          );
          const resumeSessionAt = yield* getNativeConversationHeadId(turnInput.providerThread);
          const existing = yield* Ref.get(queryContext);
          // Continuations keep the live process regardless of selection; one the process can
          // run live still applies, so a thread that only wakes follows its model change.
          if (
            existing !== null &&
            existing.nativeThreadId === nativeThreadId &&
            !existing.stopping &&
            isClaudeProviderContinuationTurn(turnInput)
          ) {
            const continuationSelection = compileClaudeModelSelection(
              turnInput.modelSelection,
              yield* routedCatalogFor(existing),
            );
            yield* awaitSelectionApply;
            if (
              existing.selection.queryIdentity !== continuationSelection.queryIdentity &&
              canApplyClaudeSelectionLive(existing.selection, continuationSelection) &&
              (existing.selection.apiModelId === continuationSelection.apiModelId ||
                existing.openedPermissionMode === queryPolicy.permissionMode)
            ) {
              // The wake is already in flight on the process's model; this applies to later wakes.
              yield* applySelectionBeforeWake(existing, continuationSelection);
            }
            return existing;
          }
          // A changed folder list alone must not end background work, including a finished task
          // whose notification has not arrived yet; a later process picks the folders up.
          const queryPolicyKey =
            existing !== null &&
            existing.nativeThreadId === nativeThreadId &&
            !existing.stopping &&
            existing.queryPolicyKey !== openedQueryPolicyKey &&
            existing.queryPolicyKeyWithoutWorkspace === queryPolicyKeyWithoutWorkspace &&
            ((yield* liveProcessRunsBackgroundWork(existing)) ||
              (yield* owedWakeTasksForNativeThread(nativeThreadId)).length > 0)
              ? existing.queryPolicyKey
              : openedQueryPolicyKey;
          const reuseLaunchSettings =
            existing !== null &&
            existing.nativeThreadId === nativeThreadId &&
            existing.queryPolicyKey === queryPolicyKey &&
            !existing.stopping;
          // A newer installed build replaces an idle process, resuming the conversation on it.
          const outdatedBuild = reuseLaunchSettings
            ? yield* liveProcessOutdatedBuild(existing, turnInput.modelSelection)
            : undefined;
          if (outdatedBuild !== undefined) {
            yield* Effect.logInfo("Replacing a Claude process that runs an outdated build.", {
              threadId: turnInput.threadId,
              ...outdatedBuild,
            });
          }
          let replaceStaleProcess = false;
          if (
            reuseLaunchSettings &&
            outdatedBuild === undefined &&
            !turnInput.resume &&
            // A pinned head already decides where a fresh process resumes.
            resumeSessionAt === undefined
          ) {
            const keptBeforeRead = yield* liveProcessHoldsUnaskedWork(existing);
            if (yield* liveProcessMissedTranscriptMessages(existing)) {
              // A wake that began during the read is buffered by now.
              if (keptBeforeRead || (yield* liveProcessHoldsUnaskedWork(existing))) {
                yield* Effect.logWarning(
                  "orchestration-v2.claude-stale-process-kept-for-background-work",
                  { threadId: turnInput.threadId, nativeThreadId },
                );
              } else {
                yield* Effect.logInfo(
                  "Replacing a Claude process that missed messages added to its session elsewhere.",
                  { threadId: turnInput.threadId, nativeThreadId },
                );
                replaceStaleProcess = true;
              }
            }
          }
          const readLaunchSettings = readClaudeLaunchArgSettings({
            settings: adapterOptions.settings,
            cwd: turnInput.runtimePolicy.cwd,
            fileSystem,
            path,
          });
          let launchArgSettings = reuseLaunchSettings
            ? existing.launchArgSettings
            : yield* readLaunchSettings;
          let catalog = yield* routeModelCatalog(
            modelCatalog,
            turnInput.runtimePolicy.cwd,
            launchArgSettings,
          );
          let compiledSelection = compileClaudeModelSelection(turnInput.modelSelection, catalog);
          // The live process when this turn can run on it, after applying its selection.
          const reuseLive = Effect.fnUntraced(function* (live: ClaudeLiveQueryContext) {
            // A settled turn's model change may still be applying to this process.
            yield* awaitSelectionApply;
            if (
              turnInput.resume ||
              live.nativeThreadId !== nativeThreadId ||
              live.queryPolicyKey !== queryPolicyKey ||
              live.stopping
            ) {
              return undefined;
            }
            if (
              live.selection.queryIdentity !== compiledSelection.queryIdentity &&
              canApplyClaudeSelectionLive(live.selection, compiledSelection) &&
              (live.selection.apiModelId === compiledSelection.apiModelId ||
                live.openedPermissionMode === queryPolicy.permissionMode)
            ) {
              yield* applySelectionLive(live, compiledSelection);
            }
            if (live.selection.queryIdentity !== compiledSelection.queryIdentity) return undefined;
            // A denied ExitPlanMode leaves Claude in plan mode. Restore only from plan:
            // Auto/default may reflect a policy restriction that forbids restoring bypass.
            if (live.permissionMode === "plan" && live.openedPermissionMode !== "plan") {
              live.permissionMode = yield* live.query
                .setPermissionMode(live.openedPermissionMode)
                .pipe(
                  Effect.map((mode) => mode ?? live.openedPermissionMode),
                  Effect.catchTags({
                    ClaudeAgentSdkQueryRunnerError: (error) =>
                      live.openedPermissionMode === "bypassPermissions"
                        ? live.query
                            .setPermissionMode("default")
                            .pipe(Effect.map((mode) => mode ?? "default"))
                        : Effect.fail(error),
                  }),
                );
            }
            if ((yield* Ref.get(queryContext)) === live && !live.stopping) {
              return live;
            }
            return undefined;
          });
          if (outdatedBuild === undefined && existing !== null && !replaceStaleProcess) {
            const reused = yield* reuseLive(existing);
            if (reused !== undefined) return reused;
          }

          if (reuseLaunchSettings) {
            launchArgSettings = yield* readLaunchSettings;
            catalog = yield* routeModelCatalog(
              modelCatalog,
              turnInput.runtimePolicy.cwd,
              launchArgSettings,
            );
            compiledSelection = compileClaudeModelSelection(turnInput.modelSelection, catalog);
          }

          // Read before closing the live process so a bad path leaves it running.
          const [appendSystemPromptFileText, toolSearchOverride, claudeInChrome] =
            yield* Effect.all(
              [
                readClaudeAppendSystemPromptFile({
                  settings: adapterOptions.settings,
                  cwd: turnInput.runtimePolicy.cwd,
                  fileSystem,
                  path,
                }),
                resolveToolSearchOverride(turnInput.runtimePolicy.cwd, launchArgSettings),
                resolveClaudeInChrome(
                  mcpSession?.capabilities?.has("preview") === true,
                  turnInput.runtimePolicy.cwd,
                ),
              ],
              { concurrency: "unbounded" },
            );
          // Checked after the reads above, so work that began during them counts.
          if (
            existing !== null &&
            (yield* Ref.get(queryContext)) === existing &&
            !existing.stopping
          ) {
            // An unasked replacement yields to a wake.
            if (
              (replaceStaleProcess || outdatedBuild !== undefined) &&
              (yield* liveProcessHoldsUnaskedWork(existing))
            ) {
              const reused = yield* reuseLive(existing);
              if (reused !== undefined) return reused;
            }
            // Replacing this thread's process kills its background work, even with a new native
            // identity.
            if (
              (existing.nativeThreadId === nativeThreadId ||
                existing.lastTurn?.input.threadId === turnInput.threadId) &&
              (yield* liveProcessRunsBackgroundWork(existing))
            ) {
              return yield* new ClaudeBackgroundWorkBlocksQueryReplacementError();
            }
          }
          const closingExisting =
            existing !== null && (yield* Ref.get(queryContext)) === existing ? existing : null;
          const closedExistingNativeThreadId =
            closingExisting !== null ? closingExisting.nativeThreadId : null;
          for (const [originId, adoptedId] of clearedNativeSessions) {
            if (
              originId === nativeThreadId ||
              adoptedId === nativeThreadId ||
              (closedExistingNativeThreadId !== null &&
                (originId === closedExistingNativeThreadId ||
                  adoptedId === closedExistingNativeThreadId))
            ) {
              clearedNativeSessions.delete(originId);
            }
          }
          // A resume fallback moves the provider thread to a new native session. Output buffered on a
          // dead earlier one can never be drained, so it must not count as background work.
          for (const [abandoned, remembered] of yield* Ref.get(lastProviderThreadByNativeThread)) {
            if (
              abandoned === nativeThreadId ||
              abandoned === closedExistingNativeThreadId ||
              remembered.id !== turnInput.providerThread.id
            )
              continue;
            // Its process is gone, and the thread row now names the new session, so nothing is emitted.
            yield* clearWakeStateForNativeThread(abandoned);
            yield* clearPendingBackgroundTasksForNativeThread(abandoned);
            scheduledWakeupsByNativeThread.delete(abandoned);
            promptCacheByNativeThread.delete(abandoned);
            yield* Ref.update(lastProviderThreadByNativeThread, (current) => {
              const updated = new Map(current);
              updated.delete(abandoned);
              return updated;
            });
          }
          if (closingExisting !== null) {
            closingExisting.stopping = true;
            yield* closingExisting.query.close.pipe(Effect.ignore);
            if (closingExisting.nativeThreadId !== nativeThreadId) {
              yield* clearWakeStateForNativeThread(closingExisting.nativeThreadId);
              yield* resetBackgroundTaskStateForNativeThreadProcess(
                closingExisting.nativeThreadId,
                {
                  status: "idle",
                },
              );
            }
          }

          const openedWithResume = (yield* Ref.get(openedNativeThreads)).has(nativeThreadId);
          // Idle release loses openedNativeThreads; persisted turns still require resume to avoid "already in use".
          const hasPersistedProviderTurn =
            turnInput.nativeThreadHasTurns ?? turnInput.providerTurnOrdinal > 1;
          const shouldResume =
            resumeSessionAt !== undefined || openedWithResume || hasPersistedProviderTurn;
          const sdkSettings = withThreadSkillSettings(
            launchArgSettings === undefined
              ? undefined
              : claudeSdkLaunchArgSettings(launchArgSettings),
            mcpOverrides.sdkSettings,
          );
          const queryEnvironment = claudeQueryEnvironment(
            adapterOptions.environment,
            turnInput.appThread,
            turnInput.appThread.lineage.relationshipToParent === "subagent"
              ? yield* resolveSubagentPromptCacheTtl(turnInput.runtimePolicy.cwd)
              : undefined,
            shouldResume,
          );
          const queryOptions = makeClaudeQueryOptions({
            modelSelection: turnInput.modelSelection,
            modelCatalog: catalog,
            nativeThreadId,
            title: turnInput.appThread.title,
            resume: shouldResume,
            ...(resumeSessionAt === undefined ? {} : { resumeSessionAt }),
            cwd: turnInput.runtimePolicy.cwd,
            ...(turnInput.runtimePolicy.workspace === undefined
              ? {}
              : { workspace: turnInput.runtimePolicy.workspace }),
            attachmentsDir,
            settings: adapterOptions.settings,
            // Delegated threads have no one typing, so they never ask for suggestions.
            promptSuggestions:
              !isDelegatedAppThread(turnInput.appThread) && (yield* promptSuggestionsEnabled),
            ...(sdkSettings === undefined ? {} : { sdkSettings }),
            environment: (yield* adapterOptions.usesApiCredentials ?? Effect.succeed(false))
              ? withoutOnicodeEntrypoint(queryEnvironment)
              : queryEnvironment,
            tools: queryPolicy.tools ?? CLAUDE_CODE_PRESET_TOOLS,
            ...(mcpOverrides.allowedTools === undefined
              ? {}
              : { allowedTools: mcpOverrides.allowedTools }),
            ...(mcpOverrides.mcpServers === undefined
              ? {}
              : { mcpServers: mcpOverrides.mcpServers }),
            ...(mcpOverrides.strictMcpConfig === undefined
              ? {}
              : { strictMcpConfig: mcpOverrides.strictMcpConfig }),
            ...(mcpSession === undefined ? {} : { claudeAiMcpServers: false as const }),
            permissionMode: queryPolicy.permissionMode,
            ...(queryPolicy.allowDangerouslySkipPermissions === undefined
              ? {}
              : {
                  allowDangerouslySkipPermissions: queryPolicy.allowDangerouslySkipPermissions,
                }),
            canUseTool,
            onUserDialog,
            onElicitation,
            onStop,
            ...(codeModeLaunch === undefined
              ? {}
              : {
                  codeMode: {
                    hooks: codeModeLaunch.hooks,
                    directories: codeModeLaunch.directories,
                    ...(codeModeLaunch.systemAppend === undefined
                      ? {}
                      : { systemAppend: codeModeLaunch.systemAppend }),
                  },
                }),
            ...(skillsLaunch?.directory === undefined
              ? {}
              : { skillDirectories: [skillsLaunch.directory] }),
            supportedDialogKinds: ["resume_return"],
            ...(appendSystemPromptFileText === undefined ? {} : { appendSystemPromptFileText }),
            ...(toolSearchOverride === undefined ? {} : { toolSearchOverride }),
            standingUserInstructions: restatedInstructions,
            standingAppContext: restatedAppContext,
            ...(pluginViews.length === 0 ? {} : { pluginViews }),
            claudeInChrome,
          });
          yield* FeatureMetrics.sample(
            FeatureMetrics.contextBytes,
            FeatureMetrics.utf8Bytes(
              claudeOnicodeSystemAppend({
                mcpServers: mcpOverrides.mcpServers,
                ...(codeModeLaunch?.systemAppend === undefined
                  ? {}
                  : { codeMode: { systemAppend: codeModeLaunch.systemAppend } }),
              }),
            ),
            { provider: "claudeAgent", part: "system_append" },
          );
          if (shouldResume) {
            yield* adoptClaudeSessionTaskList({
              environment: adapterOptions.environment,
              cwd: turnInput.runtimePolicy.cwd,
              threadId: turnInput.threadId,
              resumedSessionId: nativeThreadId,
              ...(adapterOptions.transcriptHome === undefined
                ? {}
                : { transcriptHome: adapterOptions.transcriptHome }),
            }).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
            );
          }
          const resolvedTurnCwd = yield* fileSystem
            .realPath(turnInput.runtimePolicy.cwd ?? ".")
            .pipe(Effect.orElseSucceed(() => turnInput.runtimePolicy.cwd));
          // After MCP setup, restore the launch or resume label until Claude's first message.
          const openPhase = shouldResume ? "resume" : "launch";
          // The file read here, inside the installation gate, is the one this process runs: an
          // update landing before its first `init` frame must still count as newer. Resolved per
          // open, so a Windows `claude.exe` put earlier on PATH runs from the next process.
          const openQueryRuntime = Effect.gen(function* () {
            yield* reportStartupPhase(openPhase);
            const installedAtOpen = yield* readInstalledBuild;
            const binaryPath = queryOptions.pathToClaudeCodeExecutable;
            const openedOptions =
              binaryPath === undefined
                ? queryOptions
                : {
                    ...queryOptions,
                    pathToClaudeCodeExecutable: yield* resolveClaudeSdkExecutablePath(
                      binaryPath,
                      adapterOptions.environment,
                    ),
                  };
            const session = yield* queryRunner
              .open({
                threadId: turnInput.threadId,
                providerSessionId: input.providerSessionId,
                ...(adapterOptions.transcriptHome === undefined
                  ? {}
                  : { transcriptHome: adapterOptions.transcriptHome }),
                options: openedOptions,
                ...(turnInput.resume ? { resume: true } : {}),
                onStartupPhase: (phase) => reportStartupPhase(phase ?? openPhase),
              })
              .pipe(Effect.ensuring(Effect.suspend(() => reportStartupPhase(openPhase))));
            return { session, installedAtOpen, openedOptions };
          });
          // The SDK spawns the CLI when a query opens, so only the open waits for a provider update.
          const {
            session: querySession,
            installedAtOpen,
            openedOptions,
          } = yield* (
            adapterOptions.installationGate === undefined
              ? openQueryRuntime
              : adapterOptions.installationGate.execute(adapterOptions.instanceId, openQueryRuntime)
          ).pipe(
            Effect.onError(() =>
              closedExistingNativeThreadId === nativeThreadId
                ? Effect.gen(function* () {
                    yield* clearWakeStateForNativeThread(nativeThreadId);
                    yield* resetBackgroundTaskStateForNativeThreadProcess(nativeThreadId, {
                      status: "idle",
                    });
                  })
                : Effect.void,
            ),
          );
          // A new session's spawn applied this turn's title. A resume keeps the session's stored
          // title, so the last applied one stays authoritative until a turn compares again.
          if (!shouldResume) {
            appliedSessionTitles.set(nativeThreadId, turnInput.appThread.title);
          }
          for (const server of querySession.unavailableMcpServers ?? []) {
            yield* mcpSessions.reportStartup(
              turnInput.threadId,
              adapterOptions.instanceId,
              server,
              {
                canDisable: server !== McpProviderSession.COMPUTER_MCP_SERVER_NAME,
              },
            );
          }
          yield* resetBackgroundTaskStateForNativeThreadProcess(nativeThreadId, {
            status: "active",
          });
          const closed = yield* Deferred.make<void, never>();
          // A new process reads its own compaction point; the old one's is not carried over.
          autoCompactThresholds.delete(nativeThreadId);
          const context: ClaudeLiveQueryContext = {
            options: openedOptions,
            queryPolicy,
            nativeThreadId,
            settingsCwd: turnInput.runtimePolicy.cwd,
            launchArgSettings,
            query: querySession,
            queryPolicyKey: openedQueryPolicyKey,
            queryPolicyKeyWithoutWorkspace,
            selection: compiledSelection,
            pendingSelection: undefined,
            closed,
            lastTurn: null,
            createdSession: !shouldResume,
            promptEchoMode: "unknown",
            requestedPermissionMode: queryOptions.permissionMode,
            openedPermissionMode: queryOptions.permissionMode,
            receivedInit: false,
            checkMcpStartup: false,
            capabilities: new Set(),
            claudeCodeVersion: undefined,
            draftActivityRefused: false,
            installedAtInit: undefined,
            permissionMode: queryOptions.permissionMode,
            stopping: false,
            stalledShutdown: false,
            exitCause: undefined,
            handedOffSubagents: new Set(),
            subagentsFromEarlierProcesses: new Set(
              [...(yield* Ref.get(sessionSubagentsByTaskId)).values()].filter(
                (subagent) => subagent.task.status === "running",
              ),
            ),
            modelLedger: shouldResume ? modelLedgers.get(nativeThreadId) : new Map(),
            taskOutputRoot: claudeTaskOutputRoot(
              adapterOptions.environment,
              path,
              resolvedTurnCwd,
              hostPlatform,
            ),
            emittedMessageUuids: new Set(),
            latestMessageUuid: undefined,
            transcriptPath: undefined,
            transcriptChecked: undefined,
          };
          // One step, so the replaced process cannot exit between the install and the handoff.
          yield* Ref.update(queryContext, (replaced) => {
            if (replaced !== null) {
              replaced.handedOffSubagents = new Set(
                [...context.subagentsFromEarlierProcesses].filter(
                  (subagent) => !replaced.subagentsFromEarlierProcesses.has(subagent),
                ),
              );
            }
            return context;
          });
          if (shouldResume) {
            yield* markOpenedNativeThread(nativeThreadId);
          }
          yield* querySession.messages.pipe(
            Stream.runForEach((message) =>
              sdkMessageLock.withPermits(1)(
                Effect.gen(function* () {
                  let firstInit = false;
                  if (
                    (message.type === "assistant" || message.type === "user") &&
                    message.parent_tool_use_id === null &&
                    message.uuid !== undefined
                  ) {
                    rememberClaudeMessageUuid(context, message.uuid);
                  }
                  if (
                    !context.stopping &&
                    message.type === "system" &&
                    message.subtype === "init" &&
                    message.session_id.length > 0 &&
                    message.session_id !== context.nativeThreadId
                  ) {
                    yield* adoptNativeSessionId(context, message.session_id);
                  }
                  if (
                    !context.stopping &&
                    message.type === "system" &&
                    message.subtype === "init" &&
                    !context.receivedInit
                  ) {
                    firstInit = true;
                    context.openedPermissionMode =
                      message.permissionMode ?? context.openedPermissionMode;
                    context.receivedInit = true;
                    context.capabilities = new Set(message.capabilities ?? []);
                    context.claudeCodeVersion = message.claude_code_version;
                    if (
                      shouldResume &&
                      !claudeResumeRestoresModelLedger(message.claude_code_version)
                    ) {
                      context.modelLedger = new Map();
                    }
                  }
                  if (message.type === "system" && message.subtype === "init") {
                    for (const server of message.mcp_servers ?? []) {
                      if (server.status === "connected") {
                        yield* mcpSessions.reportStartup(
                          turnInput.threadId,
                          adapterOptions.instanceId,
                          server.name,
                          null,
                        );
                      }
                    }
                    // Recorded frames from older CLIs can omit the list.
                    const session = yield* mcpSessions.read(turnInput.threadId);
                    const ownServers = new Set([
                      ONICODE_CLAUDE_MCP_SERVER,
                      ...McpProviderSession.ownMcpServerNames(session),
                    ]);
                    context.checkMcpStartup = (message.mcp_servers ?? []).some(
                      (server) =>
                        !ownServers.has(server.name) &&
                        // claude.ai connectors the user never connected need a sign-in too.
                        !server.name.startsWith("claude.ai ") &&
                        (server.status === "pending" ||
                          server.status === "needs-auth" ||
                          server.status === "failed"),
                    );
                  }
                  if (
                    message.type === "system" &&
                    (message.subtype === "init" || message.subtype === "status") &&
                    message.permissionMode !== undefined
                  ) {
                    context.permissionMode = message.permissionMode;
                  }
                  // Claude Code 2.1.332 restarts the process's model totals at /clear.
                  if (message.type === "conversation_reset" && message.trigger === "clear") {
                    context.modelLedger = new Map();
                  }
                  if (message.type === "result") {
                    const spentNothing =
                      typeof message.modelUsage === "object" &&
                      message.modelUsage !== null &&
                      Object.keys(message.modelUsage).length === 0;
                    const ledger =
                      claudeModelLedger(message.modelUsage) ??
                      (spentNothing && context.modelLedger?.size === 0
                        ? context.modelLedger
                        : undefined);
                    const growth = claudeLedgerDelta(context.modelLedger, ledger);
                    if (growth !== undefined) resultLedgerUsage.set(message, growth);
                    // A ledger that went backwards cannot anchor the next turn's growth.
                    context.modelLedger =
                      growth === undefined && context.modelLedger !== undefined
                        ? undefined
                        : ledger;
                    // A stopping process's late result must not replace its successor's anchor.
                    if (!context.stopping) {
                      rememberModelLedger(context.nativeThreadId, context.modelLedger);
                    }
                    for (const [model, window] of claudeReportedContextWindows(
                      message.modelUsage,
                    )) {
                      if (reportedContextWindows.get(model) === window) continue;
                      reportedContextWindows.set(model, window);
                      resultsReportingNewContextWindow.add(message);
                    }
                  }
                  const isInit = message.type === "system" && message.subtype === "init";
                  const reportedCwd = turnInput.runtimePolicy.cwd;
                  const onSessionInit = adapterOptions.onSessionInit;
                  if (firstInit) {
                    const isLive = () =>
                      Ref.get(queryContext).pipe(
                        Effect.map(
                          (current) => !context.stopping && current?.query === querySession,
                        ),
                      );
                    if (yield* isLive()) {
                      const installed = yield* readInstalledBuild;
                      if (yield* isLive()) {
                        // The managed publication stays the one seen at `init`, so a launch that
                        // fell back to the old build is not replaced again on every turn.
                        context.installedAtInit = {
                          executable: installedAtOpen.executable,
                          managedPublishedVersion: installed.managedPublishedVersion,
                        };
                        yield* markOpenedNativeThread(context.nativeThreadId);
                        if (reportedCwd !== null && onSessionInit) {
                          yield* onSessionInit(reportedCwd);
                        }
                      }
                    }
                  }
                  yield* handleSdkMessage({ query: querySession, message });
                  if (isInit) {
                    const turn = yield* Ref.get(activeTurn);
                    if (turn !== null) yield* announceAutoFallback(turn, context);
                  }
                }),
              ),
            ),
            Effect.exit,
            Effect.flatMap(
              Effect.fnUntraced(function* (exit: ClaudeQueryStreamExit) {
                if (exit._tag === "Failure") {
                  context.exitCause = exit.cause;
                  if (isClaudeConversationNotFound(exit.cause)) {
                    missingNativeThreads.add(context.nativeThreadId);
                  }
                }
                if (context.stalledShutdown) {
                  return;
                }
                const heldContext = yield* Ref.get(activeTurn);
                if (
                  (yield* Ref.get(queryContext))?.query === querySession &&
                  heldContext !== null &&
                  heldContext.heldRootFrames.length > 0
                ) {
                  yield* releaseHeldRootFrames(heldContext);
                }
                const ownsLiveQuery = yield* Ref.modify(queryContext, (current) =>
                  current?.query === querySession ? [true, null] : [false, current],
                );
                if (ownsLiveQuery) {
                  // Nothing can resume a missing conversation to drain what it buffered.
                  if (exit._tag === "Failure" && isClaudeConversationNotFound(exit.cause)) {
                    yield* clearWakeStateForNativeThread(context.nativeThreadId);
                  }
                  yield* finalizeActiveTurnAfterQueryExit(
                    context,
                    exit._tag === "Failure" ? exit.cause : undefined,
                  );
                  yield* endSubagentCallsOfClosedQuery(
                    context.nativeThreadId,
                    context.stopping ? "interrupted" : "failed",
                  );
                } else {
                  yield* endSubagentsOfReplacedQuery(context);
                }
              }),
            ),
            Effect.ensuring(Deferred.succeed(closed, undefined)),
            Effect.forkIn(sessionScope),
          );
          return context;
        });

        const startTurn = Effect.fn("ClaudeAdapter.startTurn")(
          function* (turnInput: ProviderAdapter.ProviderAdapterTurnInput) {
            modelCatalog = yield* loadModelCatalog;
            const startedAt = yield* DateTime.now;
            const nativeThreadId = yield* getNativeThreadId(turnInput.providerThread);
            if (turnInput.userInstructions !== undefined) {
              standingUserInstructions = turnInput.userInstructions || undefined;
            }
            compactingByCommand = claudeCompactsSession(turnInput.message);
            const nativeTurnId = `turn:${turnInput.attemptId}`;
            // Use fresh uuids: native sessions can outlive this database, and Claude skips previously recorded prompts.
            const promptUuid = isClaudeProviderContinuationTurn(turnInput)
              ? null
              : yield* random.uuidV4().pipe(
                  Effect.filterOrFail(isClaudePromptUuid),
                  Effect.mapError(
                    (cause) =>
                      new ProviderAdapter.ProviderAdapterProtocolError({
                        driver: CLAUDE_PROVIDER,
                        detail: "Failed to allocate a Claude prompt uuid.",
                        payload: cause,
                      }),
                  ),
                );
            const providerTurnId = idAllocator.derive.providerTurn({
              driver: CLAUDE_PROVIDER,
              nativeTurnId,
            });
            const providerTurnOrdinal = turnInput.providerTurnOrdinal;
            const currentTurn = yield* Ref.get(activeTurn);
            if (currentTurn !== null) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: `Claude provider turn ${currentTurn.providerTurnId} is still active.`,
                reason: "previous_turn_active",
              });
            }
            yield* Ref.update(lastTurnRouteByNativeThread, (current) => {
              const updated = new Map(current);
              updated.set(nativeThreadId, {
                threadId: turnInput.threadId,
                providerThreadId: turnInput.providerThread.id,
              });
              return updated;
            });
            // A queued turn's snapshot can predate another task's exit.
            const owedWakeTasks = yield* owedWakeTasksForNativeThread(nativeThreadId);
            yield* rememberProviderThread(
              owedWakeTasks.length === 0
                ? turnInput.providerThread
                : {
                    ...turnInput.providerThread,
                    pendingBackgroundTasks: [
                      ...(turnInput.providerThread.pendingBackgroundTasks ?? []),
                      ...owedWakeTasks.filter(
                        (task) =>
                          !(turnInput.providerThread.pendingBackgroundTasks ?? []).some(
                            (current) => current.taskId === task.taskId,
                          ),
                      ),
                    ],
                  },
            );
            if (!goalsByNativeThread.has(nativeThreadId)) {
              goalsByNativeThread.set(nativeThreadId, turnInput.providerThread.goal ?? null);
            }
            if (!pdfBudgets.has(nativeThreadId)) {
              // Older sessions did not record retained attachments. Keep their
              // existing native-image allowance rather than disabling images.
              const used = turnInput.providerThread.nativeMetadata?.claudeAttachmentBudget;
              pdfBudgets.set(nativeThreadId, makeClaudeAttachmentBudget(used));
            }
            if (!deliveredAppContext.has(nativeThreadId)) {
              const recorded = turnInput.providerThread.nativeMetadata?.claudeDeliveredAppContext;
              if (recorded !== undefined) {
                deliveredAppContext.set(nativeThreadId, new Map(Object.entries(recorded)));
              }
            }
            if (!appliedSessionTitles.has(nativeThreadId)) {
              const recordedTitle = turnInput.providerThread.nativeMetadata?.title;
              if (recordedTitle !== undefined && recordedTitle !== null) {
                appliedSessionTitles.set(nativeThreadId, recordedTitle);
              }
            }
            // Before the skills are read: `$name` dispatch must see this turn's Onicode skills.
            const turnMcpSession = yield* mcpSessions.read(turnInput.threadId);
            const skillsLaunch = yield* claudeSkillsLaunch(turnInput, turnMcpSession);
            // Plain prompts can launch Claude while skill discovery runs; promotion still needs the
            // installed names cached before the turn begins accepting steers.
            const loadTurnSkills = userInvocableSkills(
              turnInput.runtimePolicy.cwd,
              turnInput.threadId,
            ).pipe(
              Effect.tap((loaded) =>
                Effect.sync(() => {
                  runningTurnSkills.set(turnInput.providerThread.id, {
                    providerTurnId,
                    skills: loaded,
                  });
                }),
              ),
            );
            const needsSkillsBeforeMessage =
              promptUuid !== null &&
              !turnInput.resume &&
              (turnInput.message.attachments.length > 0 ||
                hasClaudeSkillMention(turnInput.message.text));
            const [skills, queryPolicy] = yield* Effect.all(
              [
                needsSkillsBeforeMessage ? loadTurnSkills : Effect.undefined,
                queryPolicyForTurn(turnInput),
              ],
              { concurrency: "unbounded" },
            );
            const pdfReservation = yield* reserveClaudePdfBudget(
              pdfBudgets.get(nativeThreadId)!,
              persistAttachmentBudget(nativeThreadId),
            );
            const promptText = applyClaudePromptEffortPrefix(
              turnInput.message.text,
              compileClaudeModelSelection(turnInput.modelSelection, modelCatalog).promptEffort,
            );
            if (turnInput.appContext !== undefined) standingBaseAppContext = turnInput.appContext;
            const effectiveAppContext = claudeDynamicAppContext({
              base: standingBaseAppContext,
              runtimePolicy: turnInput.runtimePolicy,
              capabilities: turnMcpSession?.capabilities,
            });
            standingAppContext = effectiveAppContext.length > 0 ? effectiveAppContext : undefined;
            const seenAppContext = deliveredAppContext.get(nativeThreadId);
            const unsentAppContext = unseenClaudeAppContext(effectiveAppContext, seenAppContext);
            const offeredAppContext = appContextToOffer(
              unsentAppContext,
              seenAppContext,
              seenAppContext,
            );
            let appContextSent = false;
            const userMessage =
              promptUuid === null
                ? null
                : turnInput.resume
                  ? {
                      type: "user" as const,
                      message: {
                        role: "user" as const,
                        content: [{ type: "text" as const, text: CLAUDE_RESUME_PROMPT }],
                      },
                      parent_tool_use_id: null,
                      uuid: promptUuid,
                    }
                  : yield* makeClaudeUserMessageWithAttachments({
                      text: promptText,
                      // Mentions in inline handoff history are history, not this turn's skill.
                      ...(turnInput.inlineContextLength === undefined
                        ? {}
                        : {
                            skillMentionsFrom:
                              promptText.length -
                              turnInput.message.text.slice(turnInput.inlineContextLength).trimEnd()
                                .length,
                          }),
                      attachments: turnInput.message.attachments,
                      attachmentsDir,
                      fileSystem,
                      resolveExtractedTextPath,
                      pdfReservation,
                      ...(skills === undefined ? {} : { skills }),
                      uuid: promptUuid,
                    }).pipe(
                      Effect.map((message) => {
                        const withContext = withClaudeAppContext(
                          message,
                          offeredAppContext,
                          pdfReservation,
                        );
                        appContextSent = withContext !== message;
                        return withContext;
                      }),
                      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                      Effect.provideService(Path.Path, path),
                    );
            const [querySession] = yield* Effect.all(
              [
                openQuery(turnInput, nativeThreadId, queryPolicy, skillsLaunch),
                promptUuid !== null && !needsSkillsBeforeMessage ? loadTurnSkills : Effect.void,
              ],
              { concurrency: "unbounded" },
            );
            yield* applySessionTitle(
              querySession.query,
              querySession.nativeThreadId,
              turnInput.appThread.title,
            );
            const autoCompactWindow = yield* resolveAutoCompactWindow(
              querySession.settingsCwd,
              turnInput.modelSelection,
              querySession.launchArgSettings,
            );
            const context: ActiveClaudeTurnContext = {
              input:
                querySession.nativeThreadId === nativeThreadId
                  ? turnInput
                  : {
                      ...turnInput,
                      providerThread: adoptProviderThread(
                        turnInput.providerThread,
                        querySession.nativeThreadId,
                      ),
                    },
              autoCompactWindow,
              canPrepareCompaction: yield* Deferred.make<boolean>(),
              queryPolicy: querySession.queryPolicy,
              nativeThreadId: querySession.nativeThreadId,
              nativeTurnId,
              nativeMessageCursor: null,
              providerTurnId,
              providerTurnOrdinal,
              startedAt,
              itemOrdinals: new Map(),
              planIds: new Map(),
              assistant: {
                fallbackText: "",
                earlierFallbackText: "",
                fallbackNativeItemId: `assistant:${turnInput.runId}`,
                emittedNativeItemIds: new Set(),
                streamedBefore: 0,
                streamBlocks: new Map(),
                nextBlockIndex: new Map(),
                snapshotBlockIndex: new Map(),
                streamItems: new Map(),
                lastReply: null,
                noticeTexts: new Set(),
              },
              reasoning: {
                messageId: null,
                streamBlocks: new Map(),
                nextBlockIndex: new Map(),
                snapshotBlockIndex: new Map(),
                lastThinking: null,
                snapshots: new Set(),
                blocks: new Map(),
              },
              streamUsage: null,
              compactionTokens: undefined,
              lastContextUsageKey: undefined,
              toolCalls: new Map(),
              compaction: null,
              ignoredTaskIds: new Set(),
              announcedUsageLimits: new Set(),
              authenticationFailureMessage: undefined,
              rejectedRateLimitTypes: new Set(),
              rateLimitResetTimes: new Map(),
              fiveHourRateLimitResetAt: null,
              latestAssistantRateLimit: null,
              networkRetryEvidence: {
                lastRetryError: null,
                lastRetryErrorStatus: null,
                modelOutputAfterLastRetry: false,
                recordedNonNetworkFailure: false,
              },
              compactionFailure: null,
              nativeSessionTitle: null,
              steeredSegmentUsage: [],
              steersClosed: false,
              steeredLedgerUsage: { inputTokens: 0, outputTokens: 0 },
              rootModels: new Set(),
              subagentsByTaskId: new Map(),
              subagentsByToolUseId: new Map(),
              startedForegroundTaskIds: new Set(),
              promptUuid,
              promptEcho:
                isClaudeProviderContinuationTurn(turnInput) || turnInput.resume
                  ? "confirmed"
                  : "pending",
              promptStarted: false,
              nativeWakeStarted: false,
              gatedFramesBeforeEcho: 0,
              heldRootFrames: [],
              pendingSteers: new Map(),
              steerUuids: new Set(),
              steerBackgroundMoves: new Map(),
              awaitingApprovalToolUseIds: new Set(),
              declinedApprovalToolUseIds: new Set(),
              backgroundedTaskToolUseIds: new Set(),
              heldResult: undefined,
              executedModel: undefined,
            };
            if (
              !(yield* backgroundCompactionEnabled) ||
              (querySession.query.claimBackgroundCompaction !== undefined &&
                !(yield* querySession.query.claimBackgroundCompaction))
            ) {
              yield* Deferred.succeed(context.canPrepareCompaction, false);
            }
            const attachTurn = Effect.gen(function* () {
              // Set before claiming: a query that exits after the claim finalizes this turn; one that exits before it fails the start.
              yield* Ref.set(activeTurn, context);
              const attached = yield* Ref.modify(queryContext, (current) => {
                if (current?.query !== querySession.query || querySession.stopping) {
                  return [false, current];
                }
                if (context.nativeThreadId !== querySession.nativeThreadId) {
                  context.nativeThreadId = querySession.nativeThreadId;
                  context.input = {
                    ...context.input,
                    providerThread: adoptProviderThread(
                      context.input.providerThread,
                      querySession.nativeThreadId,
                    ),
                  };
                }
                querySession.lastTurn = context;
                return [true, current];
              });
              if (!attached) {
                yield* Ref.update(activeTurn, (current) => (current === context ? null : current));
                // Before the start fails, so its retry cannot resume a session that never got a
                // prompt. A conversation saved under the id that Onicode never recorded still needs
                // resume, or every create would fail "already in use".
                if (
                  querySession.createdSession &&
                  // A scan that fails keeps the id, as before.
                  (yield* claudeTranscriptState(nativeThreadId, querySession.settingsCwd).pipe(
                    Effect.orElseSucceed(() => "conversation" as const),
                  )) !== "conversation"
                ) {
                  yield* Ref.update(openedNativeThreads, (current) => {
                    if (!current.has(nativeThreadId)) return current;
                    const updated = new Set(current);
                    updated.delete(nativeThreadId);
                    return updated;
                  });
                }
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CLAUDE_PROVIDER,
                  detail: CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL,
                  ...(querySession.exitCause === undefined
                    ? {}
                    : { cause: querySession.exitCause }),
                });
              }
              if (
                !isClaudeProviderContinuationTurn(turnInput) &&
                permissionModeForClaudeRuntimePolicy(turnInput.runtimePolicy) ===
                  "bypassPermissions" &&
                context.queryPolicy.permissionMode !== "bypassPermissions" &&
                !announcedBypassDowngrades.has(turnInput.threadId)
              ) {
                announcedBypassDowngrades.add(turnInput.threadId);
                if (announcedBypassDowngrades.size > 1000) {
                  const oldest = announcedBypassDowngrades.values().next().value;
                  if (oldest !== undefined) announcedBypassDowngrades.delete(oldest);
                }
                const nativeItemId = `bypass-policy-downgrade:${context.providerTurnId}`;
                const notice =
                  "Onicode could not confirm Claude bypass permissions here, so Full access is running with approval checks.";
                yield* emitProviderEvent({
                  type: "turn_item.updated",
                  driver: CLAUDE_PROVIDER,
                  turnItem: {
                    id: idAllocator.derive.turnItemFromProviderItem({
                      driver: CLAUDE_PROVIDER,
                      nativeItemId,
                    }),
                    threadId: turnInput.threadId,
                    runId: turnInput.runId,
                    nodeId: turnInput.rootNodeId,
                    providerThreadId: turnInput.providerThread.id,
                    providerTurnId: context.providerTurnId,
                    nativeItemRef: {
                      driver: CLAUDE_PROVIDER,
                      nativeId: nativeItemId,
                      strength: "weak",
                    },
                    parentItemId: null,
                    ordinal: yield* resolveItemOrdinal(context, nativeItemId),
                    type: "system_notice",
                    status: "completed",
                    title: notice,
                    message: notice,
                    startedAt,
                    completedAt: startedAt,
                    updatedAt: startedAt,
                  },
                });
              }
              // An init that arrived before this turn attached, as on a reused session.
              yield* announceAutoFallback(context, querySession);
              yield* emitProviderEvent({
                type: "provider_turn.updated",
                driver: CLAUDE_PROVIDER,
                providerTurn: providerTurnPayload({
                  context,
                  status: "running",
                  completedAt: null,
                }),
              });
            });
            // `offer` may call this twice; a second call must not restore notes compaction cleared.
            let offerCommitted = false;
            const commitOffer = () => {
              if (offerCommitted) return;
              offerCommitted = true;
              pdfReservation.commit();
              if (appContextSent) {
                recordAppContextOffer(context, unsentAppContext);
                if (promptUuid !== null && turnInput.appContextDelivered !== undefined) {
                  (context.appContextAcks ??= new Map()).set(
                    promptUuid,
                    turnInput.appContextDelivered,
                  );
                }
              }
            };
            const offerUserMessage =
              userMessage === null
                ? Effect.void
                : Effect.suspend(() => startUserTurnForWakeReports(context.nativeThreadId)).pipe(
                    Effect.andThen(
                      Effect.uninterruptibleMask((restore) =>
                        restore(querySession.query.offer(userMessage, commitOffer)).pipe(
                          Effect.tap(() => Effect.sync(commitOffer)),
                        ),
                      ),
                    ),
                  );
            if (userMessage !== null && !turnInput.resume) {
              yield* attachTurn;
              if (promptUuid !== null) rememberClaudeMessageUuid(querySession, promptUuid);
              yield* offerUserMessage;
              return;
            }
            // Transcript reads suspend replay; hold SDK frames until the buffer is applied to preserve order.
            yield* sdkMessageLock.withPermits(1)(
              Effect.gen(function* () {
                yield* attachTurn;
                const nativeThreadId = context.nativeThreadId;
                const buffered = (yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages ?? [];
                const latch = (yield* Ref.get(requestedContinuations)).get(nativeThreadId);
                // This run carries the Monitor tag, which starts no delegated follow-up, so a wake
                // buffered behind the Monitor event is left for a continuation of its own.
                const ownEndIndex =
                  latch?.monitorEvent === true && latch.end !== undefined
                    ? buffered.indexOf(latch.end)
                    : -1;
                const leavesLaterWake =
                  ownEndIndex !== -1 &&
                  (yield* holdsBufferedWake(nativeThreadId, buffered.slice(ownEndIndex + 1)));
                const drained = leavesLaterWake ? buffered.slice(0, ownEndIndex + 1) : buffered;
                yield* Ref.update(requestedContinuations, (current) => {
                  const updated = new Map(current);
                  updated.delete(nativeThreadId);
                  return updated;
                });
                // The subagent wakes this continuation owed are now its run's work.
                const subagents = yield* Ref.get(sessionSubagentsByTaskId);
                if (
                  (yield* Ref.get(lastProviderThreadByNativeThread))
                    .get(nativeThreadId)
                    ?.pendingBackgroundTasks?.some((task) => subagents.has(task.taskId))
                ) {
                  yield* emitRosterUpdate(nativeThreadId, context);
                }
                // A root frame clears the absorbed marker, so behind a split it is the later wake's
                // and stays; the split wake was absorbed when its end is not a result.
                const wakeAbsorbed = leavesLaterWake
                  ? latch?.end?.type !== "result"
                  : (yield* Ref.get(absorbedWakes)).has(nativeThreadId);
                if (!leavesLaterWake) yield* forgetAbsorbedWake(nativeThreadId);
                if (drained.length === 0) {
                  if (turnInput.resume) return;
                  const completedAt = yield* DateTime.now;
                  yield* finalizeActiveTurn({ context, status: "completed", completedAt });
                  return;
                }
                // Replay results last to avoid rebuffering later frames. An empty turn's result must not settle a newer running turn.
                const lastResultIndex = drained.findLastIndex((entry) => entry.type === "result");
                const tailResult = drained[lastResultIndex];
                const emptyTurnBeforeNextTurn =
                  tailResult?.type === "result" &&
                  tailResult.num_turns === 0 &&
                  !tailResult.is_error &&
                  terminalStatusFromResult(tailResult) === "completed" &&
                  drained
                    .slice(lastResultIndex + 1)
                    .some((entry) => isClaudeTurnStartMessage(entry));
                // The CLI can append empty task successes after a failure. Filter
                // those for replay without changing the raw-tail successor guard.
                const replayResultIndex = drained.findLastIndex(
                  (entry) =>
                    entry.type === "result" && !isClaudeEmptyTaskNotificationSuccess(entry),
                );
                const lastResult =
                  drained[replayResultIndex === -1 ? lastResultIndex : replayResultIndex];
                const opaqueReplayTombstones = taskIdSetForNativeThread(
                  yield* Ref.get(opaqueBackgroundTaskReplayTombstonesByNativeThread),
                  nativeThreadId,
                );
                const hasOpaqueTaskNotification = drained.some(
                  (entry) =>
                    entry.type === "system" &&
                    entry.subtype === "task_notification" &&
                    opaqueReplayTombstones.has(entry.task_id),
                );
                for (const entry of drained) {
                  if (
                    !(yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages.includes(entry)
                  ) {
                    continue;
                  }
                  if (entry.type !== "result") {
                    yield* handleSdkMessage({ query: querySession.query, message: entry });
                  }
                  yield* Ref.update(wakeBuffers, (current) => {
                    const buffered = current.get(nativeThreadId);
                    if (buffered === undefined) return current;
                    const index = buffered.messages.indexOf(entry);
                    if (index === -1) return current;
                    const messages = [
                      ...buffered.messages.slice(0, index),
                      ...buffered.messages.slice(index + 1),
                    ];
                    const next = new Map(current);
                    if (messages.length === 0) next.delete(nativeThreadId);
                    else next.set(nativeThreadId, { ...buffered, messages });
                    return next;
                  });
                }
                if (lastResult !== undefined && !emptyTurnBeforeNextTurn) {
                  yield* handleSdkMessage({ query: querySession.query, message: lastResult });
                  if (leavesLaterWake) yield* offerBufferedWake(nativeThreadId);
                  return;
                }
                const wakeStart = drained.findLast((entry) => isClaudeRootTurnFrame(entry));
                const wakeSource =
                  wakeStart === undefined ? undefined : bufferedWakeSources.get(wakeStart);
                if (wakeAbsorbed || (hasOpaqueTaskNotification && !context.nativeWakeStarted)) {
                  const completedAt = yield* DateTime.now;
                  yield* finalizeActiveTurn({ context, status: "completed", completedAt });
                  if (leavesLaterWake) yield* offerBufferedWake(nativeThreadId);
                } else if (
                  context.nativeWakeStarted &&
                  !turnInput.resume &&
                  wakeSource !== undefined &&
                  wakeSource !== querySession.query
                ) {
                  // The query that wrote this partial reply is gone and never sends its result.
                  // Settle replayed subagents here so finalize sends no stopTask to this query.
                  for (const [taskId, subagent] of yield* Ref.get(sessionSubagentsByTaskId)) {
                    if (
                      subagent.task.status !== "running" ||
                      subagent.task.runId !== context.input.runId
                    ) {
                      continue;
                    }
                    yield* updateClaudeSubagentNode({
                      context,
                      taskId,
                      status: "cancelled",
                      processExited: true,
                      onlyIfRunningInRun: context.input.runId,
                    });
                  }
                  const completedAt = yield* DateTime.now;
                  yield* finalizeActiveTurn({ context, status: "interrupted", completedAt });
                  if (leavesLaterWake) yield* offerBufferedWake(nativeThreadId);
                } else if (!context.nativeWakeStarted && !turnInput.resume) {
                  const neverOpened = sdkMessageLock.withPermits(1)(
                    Effect.gen(function* () {
                      if (
                        (yield* Ref.get(activeTurn)) !== context ||
                        (yield* Ref.get(queryContext)) !== querySession ||
                        querySession.stopping ||
                        context.nativeWakeStarted ||
                        (yield* Ref.get(interruptedTurns)).has(context.providerTurnId)
                      )
                        return;
                      yield* Effect.logWarning("orchestration-v2.claude-wake-turn-never-opened", {
                        providerTurnId: context.providerTurnId,
                        nativeThreadId: context.nativeThreadId,
                      });
                      const completedAt = yield* DateTime.now;
                      yield* finalizeActiveTurn({ context, status: "completed", completedAt });
                    }),
                  );
                  // Only the wait is interruptible: the settle it fires interrupts this watch.
                  const watch = Effect.sleep(CLAUDE_WAKE_TURN_START_DEADLINE).pipe(
                    Effect.andThen(neverOpened.pipe(Effect.forkIn(sessionScope))),
                  );
                  context.wakeStartWatch = yield* watch.pipe(Effect.forkIn(sessionScope));
                  if ((yield* Ref.get(activeTurn)) !== context) {
                    yield* clearTurnWatch(context, "wakeStartWatch");
                  }
                }
              }),
            );
            if (userMessage !== null) {
              yield* sdkMessageLock.withPermits(1)(
                Effect.gen(function* () {
                  if ((yield* Ref.get(activeTurn)) === context) yield* offerUserMessage;
                }),
              );
            }
          },
          (effect, turnInput) =>
            effect.pipe(
              Effect.scoped,
              Effect.onError(() =>
                Ref.get(activeTurn).pipe(
                  Effect.flatMap((turn) =>
                    turn === null ? reportStartupPhase(undefined) : Effect.void,
                  ),
                ),
              ),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterTurnStartError({
                    driver: CLAUDE_PROVIDER,
                    threadId: turnInput.threadId,
                    providerThreadId: turnInput.providerThread.id,
                    runId: turnInput.runId,
                    cause,
                  }),
              ),
            ),
        );

        const interruptTurn = Effect.fn("ClaudeAdapter.interruptTurn")(
          function* (turnInput: ProviderAdapter.ProviderAdapterInterruptInput) {
            const existing = yield* Ref.get(queryContext);
            const currentTurn = yield* Ref.get(activeTurn);
            const requestedNativeThreadId =
              turnInput.providerThread.nativeThreadRef?.nativeId ?? null;
            const nativeThreadId =
              requestedNativeThreadId === null
                ? null
                : resolveAdoptedNativeThreadId(requestedNativeThreadId);
            if (currentTurn === null && turnInput.requestRuntimeRestart === true) {
              if (nativeThreadId === null) return;
              if (existing === null || existing.nativeThreadId !== nativeThreadId) {
                yield* clearWakeStateForNativeThread(nativeThreadId);
                yield* resetBackgroundTaskStateForNativeThreadProcess(nativeThreadId, {
                  status: "idle",
                });
                return;
              }
              yield* closeLiveQueryForNativeThread(nativeThreadId);
              const current = yield* Ref.get(queryContext);
              if (current === null || current.query === existing.query) {
                yield* clearWakeStateForNativeThread(nativeThreadId);
                yield* resetBackgroundTaskStateForNativeThreadProcess(nativeThreadId, {
                  status: "idle",
                });
              }
              return;
            }
            if (existing === null) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: `Claude provider thread ${turnInput.providerThread.id} has no live query.`,
              });
            }
            if (currentTurn?.providerTurnId !== turnInput.providerTurnId) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: `Claude provider turn ${turnInput.providerTurnId} is not the active turn.`,
              });
            }
            yield* Ref.update(interruptedTurns, (current) => {
              const next = new Set(current);
              next.add(turnInput.providerTurnId);
              return next;
            });
            if (!(yield* Deferred.isDone(existing.closed))) {
              yield* existing.query.interrupt.pipe(
                Effect.timeoutOption("10 seconds"),
                // Teardown can close the CLI between the check and the write.
                Effect.catch((error) =>
                  Deferred.isDone(existing.closed).pipe(
                    Effect.flatMap((closed) => (closed ? Effect.void : Effect.fail(error))),
                  ),
                ),
              );
              yield* existing.query.close.pipe(Effect.ignore);
            }
            const closed = yield* Deferred.await(existing.closed).pipe(
              Effect.timeoutOption(CLAUDE_STOP_CONFIRM_TIMEOUT_MS),
            );
            if (Option.isSome(closed)) {
              return;
            }
            // The turn stays open: the CLI may still be working, and the user decides
            // whether to Force stop it.
            yield* Effect.logWarning("orchestration-v2.claude-query-interrupt-timeout", {
              providerSessionId: input.providerSessionId,
              providerThreadId: turnInput.providerThread.id,
              providerTurnId: turnInput.providerTurnId,
            });
            return yield* new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
              driver: CLAUDE_PROVIDER,
              providerThreadId: turnInput.providerThread.id,
              providerTurnId: turnInput.providerTurnId,
              timeoutMs: CLAUDE_STOP_CONFIRM_TIMEOUT_MS,
            });
          },
          (effect, turnInput) =>
            effect.pipe(
              Effect.mapError((cause) =>
                cause._tag === "ProviderAdapterInterruptTimeoutError"
                  ? cause
                  : new ProviderAdapter.ProviderAdapterInterruptError({
                      driver: CLAUDE_PROVIDER,
                      providerThreadId: turnInput.providerThread.id,
                      providerTurnId: turnInput.providerTurnId,
                      cause,
                    }),
              ),
            ),
        );

        const steerTurn = Effect.fn("ClaudeAdapter.steerTurn")(
          function* (turnInput: ProviderAdapter.ProviderAdapterSteerInput) {
            modelCatalog = yield* loadModelCatalog;
            const existing = yield* Ref.get(queryContext);
            if (existing === null) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: `Claude provider thread ${turnInput.providerThread.id} has no live query.`,
              });
            }
            const currentTurn = yield* Ref.get(activeTurn);
            if (currentTurn?.providerTurnId !== turnInput.providerTurnId) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: `Claude provider turn ${turnInput.providerTurnId} is not the active turn.`,
              });
            }
            // A notice is delivered once Claude says it read it. A process that has echoed no
            // prompt yet could not say so, so the notice waits for the next turn instead.
            // Another agent's own message is a steer like the user's, not a notice.
            const automatic = turnInput.notice === true;
            if (automatic && !claudeConfirmsSteerRead(existing)) {
              return yield* new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                driver: CLAUDE_PROVIDER,
                providerThreadId: turnInput.providerThread.id,
                providerTurnId: turnInput.providerTurnId,
              });
            }
            // A skill expands only from a `/name` block, which Claude Code holds for a turn of its own,
            // so a steer naming one would sit unread until this turn ends. Declining runs it next.
            if (hasClaudeSkillMention(turnInput.message.text)) {
              const skills = yield* userInvocableSkills(
                currentTurn.input.runtimePolicy.cwd,
                currentTurn.input.threadId,
              );
              if (planClaudeSkillDispatch(turnInput.message.text, skills) !== undefined) {
                return yield* new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                  driver: CLAUDE_PROVIDER,
                  providerThreadId: turnInput.providerThread.id,
                  providerTurnId: turnInput.providerTurnId,
                });
              }
            }
            // Claude echoes this uuid once it accepts the steer.
            const steerUuid = yield* random.uuidV4().pipe(
              Effect.filterOrFail(isClaudePromptUuid),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CLAUDE_PROVIDER,
                    detail: "Failed to allocate a Claude prompt uuid.",
                    payload: cause,
                  }),
              ),
            );
            const pdfReservation = yield* reserveClaudePdfBudget(
              pdfBudgets.get(existing.nativeThreadId) ??
                makeClaudeAttachmentBudget({
                  pagesUsed: CLAUDE_ATTACHMENT_MAX_PAGES,
                  bytesUsed: CLAUDE_ATTACHMENT_MAX_BYTES,
                }),
              persistAttachmentBudget(existing.nativeThreadId),
            );
            yield* awaitSelectionApply;
            // A selection sent with the steer applies to the running turn when the live process can switch to it.
            const steerSelection =
              turnInput.modelSelection === undefined
                ? undefined
                : compileClaudeModelSelection(
                    turnInput.modelSelection,
                    yield* routedCatalogFor(existing),
                  );
            const liveSteerSelection =
              steerSelection !== undefined &&
              existing.selection.queryIdentity !== steerSelection.queryIdentity &&
              canApplyClaudeSelectionLive(existing.selection, steerSelection) &&
              (existing.selection.apiModelId === steerSelection.apiModelId ||
                existing.openedPermissionMode === currentTurn.queryPolicy.permissionMode)
                ? steerSelection
                : undefined;
            const steerMessage = yield* makeClaudeUserMessageWithAttachments({
              text: applyClaudePromptEffortPrefix(
                turnInput.message.text,
                (
                  liveSteerSelection ??
                  compileClaudeModelSelection(currentTurn.input.modelSelection, modelCatalog)
                ).promptEffort,
              ),
              attachments: turnInput.message.attachments,
              // "now" can interrupt a reply or a tool that cannot move to the background.
              priority: "next",
              uuid: steerUuid,
              attachmentsDir,
              fileSystem,
              resolveExtractedTextPath,
              pdfReservation,
            }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.provideService(Path.Path, path),
            );
            if (liveSteerSelection !== undefined) {
              yield* applySelectionLive(existing, liveSteerSelection);
            }
            // The turn can end while the message is prepared or the selection changes.
            // A steer offered then would start a new turn the orchestrator never
            // asked for, so the steer fails and the orchestrator starts the follow-up turn.
            if (
              (yield* Ref.get(activeTurn))?.providerTurnId !== turnInput.providerTurnId ||
              (yield* Ref.get(queryContext)) !== existing ||
              // No yield between this check and the set below.
              currentTurn.steersClosed
            ) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: `Claude provider turn ${turnInput.providerTurnId} ended before the steer was sent.`,
              });
            }
            // Register before offering: Claude can start the steer and end the turn before offer returns.
            const messageId = turnInput.message.messageId;
            currentTurn.steerUuids.add(steerUuid);
            const pendingSteer = {
              messageId,
              automatic,
              liveQuery: existing,
              pdfReservation,
              offered: undefined as SDKUserMessage | undefined,
              resending: false,
              appContextSent: undefined as ReadonlyMap<string, string> | undefined,
              appContextBefore: undefined as ReadonlyMap<string, string> | undefined,
              appContextFrom: undefined as ReadonlyMap<string, string> | undefined,
            };
            currentTurn.pendingSteers.set(steerUuid, pendingSteer);
            yield* Ref.update(steeredTurns, (current) => {
              const next = new Set(current);
              next.add(turnInput.providerTurnId);
              return next;
            });
            yield* emitSteerStatus(currentTurn, messageId, "pending");
            // Picked against the history as it stands now: compaction may have finished while
            // the steer waited above. Notes the prompt or an earlier steer carried are not resent.
            if (turnInput.appContext !== undefined) standingBaseAppContext = turnInput.appContext;
            const steerMcpSession = yield* mcpSessions.read(currentTurn.input.threadId);
            const effectiveSteerAppContext = claudeDynamicAppContext({
              base: standingBaseAppContext,
              runtimePolicy: currentTurn.input.runtimePolicy,
              capabilities: steerMcpSession?.capabilities,
            });
            standingAppContext =
              effectiveSteerAppContext.length > 0 ? effectiveSteerAppContext : undefined;
            const seenAppContext =
              currentTurn.appContextOffered ?? deliveredAppContext.get(currentTurn.nativeThreadId);
            const unsentAppContext = unseenClaudeAppContext(
              effectiveSteerAppContext,
              seenAppContext,
            );
            const userMessage = withClaudeAppContext(
              steerMessage,
              appContextToOffer(
                unsentAppContext,
                seenAppContext,
                deliveredAppContext.get(currentTurn.nativeThreadId),
              ),
              pdfReservation,
            );
            // `offer` may call this twice; a second call must not restore notes compaction cleared.
            let offerCommitted = false;
            const commitOffer = () => {
              if (offerCommitted) return;
              offerCommitted = true;
              pdfReservation.commit();
              pendingSteer.offered = userMessage;
              if (userMessage !== steerMessage) {
                pendingSteer.appContextBefore =
                  currentTurn.appContextOffered ??
                  deliveredAppContext.get(currentTurn.nativeThreadId);
                pendingSteer.appContextSent = claudeAppContextDigests(unsentAppContext);
                pendingSteer.appContextFrom = new Map(
                  unsentAppContext.flatMap((entry) => {
                    const writer = currentTurn.appContextWriters?.get(entry.key);
                    return writer === undefined ? [] : [[entry.key, writer] as const];
                  }),
                );
                currentTurn.appContextWriters = new Map([
                  ...(currentTurn.appContextWriters ?? []),
                  ...unsentAppContext.map((entry) => [entry.key, steerUuid] as const),
                ]);
                recordAppContextOffer(currentTurn, unsentAppContext);
                if (turnInput.appContextDelivered !== undefined) {
                  (currentTurn.appContextAcks ??= new Map()).set(
                    steerUuid,
                    turnInput.appContextDelivered,
                  );
                }
              }
            };
            existing.emittedMessageUuids.add(steerUuid);
            yield* Effect.uninterruptibleMask((restore) =>
              restore(existing.query.offer(userMessage, commitOffer)).pipe(
                Effect.tap(() => Effect.sync(commitOffer)),
              ),
            ).pipe(
              // A notice that fails to send stays pending: `completed` would say Claude read it.
              Effect.onError(() =>
                sdkMessageLock.withPermits(1)(
                  Effect.gen(function* () {
                    if (!currentTurn.pendingSteers.delete(steerUuid)) return;
                    if (!automatic) yield* emitSteerStatus(currentTurn, messageId, "completed");
                    if ((yield* Ref.get(activeTurn)) === currentTurn) {
                      yield* releaseHeldResult(currentTurn);
                    }
                  }),
                ),
              ),
            );
            yield* scheduleSteerBackgroundMoves(currentTurn, existing);
            return claudeConfirmsSteerRead(existing) ? ({ awaitsRead: true } as const) : undefined;
          },
          (effect, turnInput) =>
            effect.pipe(
              Effect.scoped,
              Effect.mapError((cause) =>
                cause._tag === "ProviderAdapterSteerDeclinedError"
                  ? cause
                  : new ProviderAdapter.ProviderAdapterSteerRunError({
                      driver: CLAUDE_PROVIDER,
                      providerThreadId: turnInput.providerThread.id,
                      providerTurnId: turnInput.providerTurnId,
                      cause,
                    }),
              ),
            ),
        );

        // Claude reads a steer only between tool calls. Sent again at "now", Claude moves the
        // shells, subagents and MCP calls in its way to the background, or cuts the step short
        // when nothing can move, and reads it. The steer keeps its item; only its uuid changes.
        const sendSteerNow = Effect.fn("ClaudeAdapter.sendSteerNow")(
          function* (turnInput: {
            readonly providerThread: OrchestrationV2ProviderThread;
            readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
            readonly messageId: MessageId;
          }) {
            const existing = yield* Ref.get(queryContext);
            const currentTurn = yield* Ref.get(activeTurn);
            const cancelQueuedMessage = existing?.query.cancelQueuedMessage;
            if (
              existing === null ||
              cancelQueuedMessage === undefined ||
              currentTurn?.providerTurnId !== turnInput.providerTurnId
            ) {
              return;
            }
            const waiting = [...currentTurn.pendingSteers].find(
              ([, steer]) =>
                steer.messageId === turnInput.messageId &&
                steer.liveQuery === existing &&
                !steer.automatic &&
                !steer.resending,
            );
            const offered = waiting?.[1].offered;
            if (waiting === undefined || offered === undefined || offered.priority === "now") {
              return;
            }
            // Claude reads the steer when the stopped run_code returns, its journal in the result.
            yield* adapterOptions.codeMode.hub.stopForeground(
              currentTurn.input.threadId,
              "steer_now",
            );
            const [uuid, steer] = waiting;
            const nowUuid = yield* random.uuidV4().pipe(Effect.filterOrFail(isClaudePromptUuid));
            // Between the cancel and the offer the prompt exists nowhere but here.
            yield* Effect.uninterruptible(
              Effect.gen(function* () {
                steer.resending = true;
                const cancelled = yield* cancelQueuedMessage(uuid).pipe(
                  Effect.onError(() => Effect.sync(() => (steer.resending = false))),
                );
                // Claude is already reading it.
                if (!cancelled) {
                  steer.resending = false;
                  return;
                }
                const resent: SDKUserMessage = {
                  ...offered,
                  uuid: nowUuid,
                  priority: "now",
                  origin: { kind: "human" },
                };
                // A turn that ended meanwhile settled this steer; Claude still starts the prompt.
                if (currentTurn.pendingSteers.get(uuid) === steer) {
                  currentTurn.pendingSteers.delete(uuid);
                  currentTurn.pendingSteers.set(nowUuid, steer);
                  currentTurn.steerUuids.add(nowUuid);
                  steer.offered = resent;
                  const renamed = (notes: ReadonlyMap<string, string> | undefined) =>
                    notes === undefined
                      ? undefined
                      : new Map(
                          [...notes].map(
                            ([key, writer]) => [key, writer === uuid ? nowUuid : writer] as const,
                          ),
                        );
                  currentTurn.appContextWriters = renamed(currentTurn.appContextWriters);
                  for (const other of currentTurn.pendingSteers.values()) {
                    other.appContextFrom = renamed(other.appContextFrom);
                  }
                  const ack = currentTurn.appContextAcks?.get(uuid);
                  if (ack !== undefined) {
                    currentTurn.appContextAcks?.delete(uuid);
                    currentTurn.appContextAcks?.set(nowUuid, ack);
                  }
                  yield* Ref.update(steeredTurns, (current) =>
                    new Set(current).add(turnInput.providerTurnId),
                  );
                }
                steer.resending = false;
                existing.emittedMessageUuids.add(nowUuid);
                yield* existing.query.offer(resent);
              }),
            );
          },
          (effect, turnInput) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterSteerRunError({
                    driver: CLAUDE_PROVIDER,
                    providerThreadId: turnInput.providerThread.id,
                    providerTurnId: turnInput.providerTurnId,
                    cause,
                  }),
              ),
            ),
        );

        const closeSession = Effect.fnUntraced(function* () {
          const existing = yield* Ref.get(queryContext);
          if (existing !== null) {
            // Marked first so a concurrent Stop skips or tolerates writes to the closing CLI;
            // the scope interrupts the stream fiber, so it may never mark its query closed.
            yield* Deferred.succeed(existing.closed, undefined);
            yield* existing.query.close.pipe(Effect.ignore);
          }
          yield* Effect.yieldNow;
          yield* queryRunner.assertComplete.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.claude-query-runner-incomplete", {
                providerSessionId: input.providerSessionId,
                cause,
              }),
            ),
          );
        });

        const closeLiveQueryForNativeThread = Effect.fnUntraced(function* (nativeThreadId: string) {
          const existing = yield* Ref.get(queryContext);
          if (
            existing === null ||
            existing.nativeThreadId !== resolveAdoptedNativeThreadId(nativeThreadId)
          ) {
            return;
          }

          existing.stopping = true;
          yield* existing.query.close.pipe(Effect.ignore);
          const closed = yield* Deferred.await(existing.closed).pipe(
            Effect.timeoutOption("10 seconds"),
          );
          if (Option.isSome(closed)) {
            return;
          }

          yield* Effect.logWarning("orchestration-v2.claude-query-close-timeout-before-fork", {
            providerSessionId: input.providerSessionId,
            nativeThreadId,
          });
          const ownedLiveQuery = yield* Ref.modify(queryContext, (current) =>
            current?.query === existing.query ? [true, null] : [false, current],
          );
          if (ownedLiveQuery) {
            yield* finalizeActiveTurnAfterQueryExit(existing);
            yield* endSubagentCallsOfClosedQuery(existing.nativeThreadId, "interrupted");
          } else {
            yield* endSubagentsOfReplacedQuery(existing);
          }
          yield* Deferred.succeed(existing.closed, undefined);
        });
        yield* Effect.addFinalizer(() => closeSession());

        // Metadata-only transcripts cannot be resumed or recreated; fail resumeThread to trigger a fresh session and handoff.
        const claudeTranscriptState = Effect.fn("ClaudeAdapter.claudeTranscriptState")(function* (
          nativeThreadId: string,
          // The cwd of the CLI that resumes it; with none running, the session's.
          cwd: string | null,
        ) {
          const projectsDir = yield* claudeProjectsDir(cwd);
          // Any message in any transcript copy means Claude may still resume it.
          let found = false;
          let unreadable = false;
          for (const project of directoryCandidateNames(
            yield* fileSystem.readDirectoryEntries(projectsDir),
          )) {
            const transcriptPath = path.join(projectsDir, project, `${nativeThreadId}.jsonl`);
            if (
              !(yield* fileSystem.exists(transcriptPath).pipe(Effect.orElseSucceed(() => false)))
            ) {
              continue;
            }
            const conversationLine = yield* fileSystem
              .stream(transcriptPath)
              .pipe(
                Stream.decodeText,
                Stream.splitLines,
                Stream.filter(isClaudeConversationLine),
                Stream.runHead,
                Effect.option,
              );
            if (Option.isNone(conversationLine)) {
              unreadable = true;
              continue;
            }
            if (Option.isSome(conversationLine.value)) {
              return "conversation" as const;
            }
            found = true;
          }
          return found && !unreadable ? ("empty" as const) : ("missing" as const);
        });

        // Untraced: the run's event stream calls this once per provider event.
        const hasPendingBackgroundWorkForThread = Effect.fnUntraced(function* (
          providerThread: OrchestrationV2ProviderThread,
          options?: { readonly includeSubagents?: boolean },
        ) {
          const requestedNativeThreadId = providerThread.nativeThreadRef?.nativeId;
          if (requestedNativeThreadId === undefined || requestedNativeThreadId === null) {
            return false;
          }
          const nativeThreadId = resolveAdoptedNativeThreadId(requestedNativeThreadId);
          if (options?.includeSubagents) {
            const live = yield* Ref.get(queryContext);
            if (
              live?.nativeThreadId === nativeThreadId &&
              !live.stopping &&
              (yield* liveProcessRunsBackgroundWork(live))
            )
              return true;
          }
          if (heldTurnNotificationsByNativeThread.has(nativeThreadId)) return true;
          return (
            rosterForNativeThread(
              yield* Ref.get(pendingBackgroundTasksByNativeThread),
              nativeThreadId,
            ).size > 0
          );
        });

        const readTranscript = Effect.fn("ClaudeAdapter.readTranscript")(function* (
          nativeThreadId: string,
        ) {
          const live = yield* Ref.get(queryContext);
          const transcriptPath = yield* locateClaudeTranscript({
            nativeThreadId,
            settingsCwd: live?.settingsCwd ?? session.cwd,
            transcriptPath: undefined,
          });
          return transcriptPath === null
            ? undefined
            : { path: transcriptPath, text: yield* fileSystem.readFileString(transcriptPath) };
        });

        // A background compaction moves the thread to a copy whose entries have new ids, so a
        // cursor recorded before it names the source's entry; find the copy of it.
        const resolveCopiedCursor: (
          nativeThreadId: string,
          cursor: string,
          visited?: ReadonlySet<string>,
        ) => Effect.Effect<string | undefined> = Effect.fn("ClaudeAdapter.resolveCopiedCursor")(
          function* (nativeThreadId: string, cursor: string, visited = new Set<string>()) {
            if (visited.has(nativeThreadId)) return undefined;
            const seen = new Set(visited).add(nativeThreadId);
            const transcript = yield* readTranscript(nativeThreadId);
            if (transcript === undefined) return undefined;
            const found = claudeCursorInTranscript(transcript.text, cursor);
            if (found.uuid !== undefined) return found.uuid;
            for (const source of found.sources) {
              const sourceCursor = yield* resolveCopiedCursor(source, cursor, seen);
              const copy =
                sourceCursor === undefined
                  ? undefined
                  : claudeCopyOf(transcript.text, source, sourceCursor);
              if (copy !== undefined) return copy;
            }
            return undefined;
          },
          Effect.orElseSucceed(() => undefined),
        );

        const discardPreparedCompaction = Effect.fn("ClaudeAdapter.discardPreparedCompaction")(
          function* (prepared: ProviderAdapter.ProviderAdapterPreparedCompaction) {
            if (prepared.nativeThreadId === prepared.sourceNativeThreadId) return;
            const copy = yield* readTranscript(prepared.nativeThreadId);
            if (!copy || !isUnusedClaudeCompaction(copy.text, prepared.cutPoint)) return;
            yield* fileSystem.remove(copy.path);
            yield* fileSystem.remove(copy.path.replace(/\.jsonl$/, ""), {
              recursive: true,
              force: true,
            });
          },
          (effect, prepared) =>
            effect.pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.claude-prepared-compaction-discard-failed", {
                  nativeThreadId: prepared.nativeThreadId,
                  cause,
                }),
              ),
            ),
        );

        // Marks a committed compaction fork away from `CLAUDE_COMPACTION_TITLE` so an idle
        // `/compact` session cannot be mistaken for an orphan by a co-located server.
        const onPreparedCompactionCommitted = Effect.fn(
          "ClaudeAdapter.onPreparedCompactionCommitted",
        )(
          function* (commitInput: {
            readonly prepared: ProviderAdapter.ProviderAdapterPreparedCompaction;
            readonly title?: string | undefined;
          }) {
            if (commitInput.prepared.nativeThreadId === commitInput.prepared.sourceNativeThreadId) {
              return;
            }
            const copy = yield* readTranscript(commitInput.prepared.nativeThreadId);
            if (!copy || !isUnusedClaudeCompaction(copy.text)) return;
            const normalized = normalizeClaudeSessionTitle(commitInput.title);
            const customTitle =
              normalized !== null && normalized !== CLAUDE_COMPACTION_TITLE
                ? normalized
                : "Onicode";
            yield* fileSystem.writeFileString(
              copy.path,
              `${copy.text.endsWith("\n") ? "" : "\n"}${encodeClaudeJson({
                type: "custom-title",
                customTitle,
                sessionId: commitInput.prepared.nativeThreadId,
              })}\n`,
              { flag: "a" },
            );
          },
          (effect, commitInput) =>
            effect.pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning(
                  "orchestration-v2.claude-prepared-compaction-commit-rename-failed",
                  {
                    nativeThreadId: commitInput.prepared.nativeThreadId,
                    cause,
                  },
                ),
              ),
            ),
        );

        const backgroundCompactionError = (detail: string, cause?: unknown) =>
          new ProviderAdapter.ProviderAdapterProtocolError({
            driver: CLAUDE_PROVIDER,
            detail,
            ...(cause === undefined ? {} : { cause }),
          });

        // A child of the session's scope, so closing the session also ends a copy's process.
        const scopedInSession = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          Effect.flatMap(Scope.fork(sessionScope), (scope) => effect.pipe(Scope.use(scope)));

        // Runs /compact on a fork in its own process, opened like the live one.
        const compactCopy = Effect.fnUntraced(function* (
          live: ClaudeLiveQueryContext,
          threadId: ThreadId,
          copyNativeThreadId: string,
        ) {
          const {
            sessionId: _sessionId,
            resume: _resume,
            resumeSessionAt: _resumeSessionAt,
            canUseTool: _canUseTool,
            onUserDialog: _onUserDialog,
            supportedDialogKinds: _supportedDialogKinds,
            onElicitation: _onElicitation,
            hooks: _hooks,
            effort: _effort,
            ...shared
          } = live.options;
          const query = yield* Effect.acquireRelease(
            queryRunner.open({
              threadId,
              providerSessionId: input.providerSessionId,
              untracked: true,
              options: {
                ...shared,
                settings: {
                  ...(typeof shared.settings === "object" ? shared.settings : {}),
                  precomputeCompactionEnabled: false,
                },
                model: live.selection.apiModelId,
                ...(live.selection.effort === undefined
                  ? {}
                  : { effort: live.selection.effort as NonNullable<ClaudeQueryOptions["effort"]> }),
                promptSuggestions: false,
                resume: copyNativeThreadId,
              },
            }),
            (opened) => opened.close.pipe(Effect.ignore),
          );
          yield* query.offer(makeClaudeUserMessage({ text: "/compact" }));
          const initial = {
            compacted: false,
            afterTokenCount: undefined as number | undefined,
            tokensAtCut: undefined as number | undefined,
            boundary: false,
            notified: false,
            settled: false,
          };
          const result = yield* query.messages.pipe(
            Stream.scan(
              () => initial,
              (state, message) => {
                if (message.type === "result") {
                  const compacted = message.subtype === "success" && !message.is_error;
                  // A copy that inherits a background job first answers its task notification
                  // in a turn of its own; /compact runs only after that turn's result.
                  const notificationTurn = state.notified && !state.boundary && compacted;
                  return { ...state, compacted, notified: false, settled: !notificationTurn };
                }
                if (message.type === "system" && message.subtype === "task_notification") {
                  return { ...state, notified: true };
                }
                if (message.type === "system" && message.subtype === "compact_boundary") {
                  const count = (tokens: unknown) =>
                    typeof tokens === "number" && Number.isFinite(tokens) && tokens > 0
                      ? Math.round(tokens)
                      : undefined;
                  return {
                    ...state,
                    compacted: false,
                    boundary: true,
                    afterTokenCount: count(message.compact_metadata.post_tokens),
                    // The copy before /compact is the source at the cut.
                    tokensAtCut: count(message.compact_metadata.pre_tokens),
                  };
                }
                return state;
              },
            ),
            Stream.takeUntil((state) => state.settled),
            Stream.runLast,
          );
          const { compacted, afterTokenCount, tokensAtCut } = Option.getOrElse(
            result,
            () => initial,
          );
          return { compacted, afterTokenCount, tokensAtCut, exited: query.exited };
        }, scopedInSession);

        const prepareCompaction = Effect.fn("ClaudeAdapter.prepareCompaction")(
          function* (prepareInput: {
            readonly providerThread: OrchestrationV2ProviderThread;
            readonly modelSelection: ModelSelection;
          }) {
            const { providerThread } = prepareInput;
            const sourceNativeThreadId = yield* getNativeThreadId(providerThread);
            const live = yield* Ref.get(queryContext);
            const threadId = providerThread.appThreadId;
            if (
              threadId === null ||
              providerThread.nativeConversationHeadRef !== null ||
              resolveAdoptedNativeThreadId(sourceNativeThreadId) !== sourceNativeThreadId ||
              live === null ||
              live.stopping ||
              live.nativeThreadId !== sourceNativeThreadId
            ) {
              return yield* backgroundCompactionError(
                "Claude is not running this session, so it cannot compact a copy of it",
              );
            }
            // The SDK cannot adopt a fork during a tool loop. Reserve early, but run /compact
            // only once the turn settles without compacting, using Claude's latest complete cut.
            const turn = live.lastTurn;
            if (
              turn === null ||
              !(yield* Deferred.await(turn.canPrepareCompaction).pipe(
                Effect.timeout(CLAUDE_BACKGROUND_COMPACTION_TIMEOUT),
              )) ||
              adoptedCompactions.has(sourceNativeThreadId) ||
              live.lastTurn !== turn ||
              live.stopping ||
              (yield* Ref.get(queryContext)) !== live
            ) {
              return null;
            }
            // The CLI can stay open across edits. Recheck the original settings before forking.
            const { contents } = yield* readSettingsSnapshot(
              live.settingsCwd,
              live.launchArgSettings,
            );
            const preference = [
              live.launchArgSettings,
              ...contents.map((raw) => Option.getOrUndefined(decodeClaudeCompactSettings(raw))),
            ].find((entry) => typeof entry?.precomputeCompactionEnabled === "boolean");
            if (preference?.precomputeCompactionEnabled === false) return null;
            const selection = compileClaudeModelSelection(
              prepareInput.modelSelection,
              yield* routedCatalogFor(live),
            );
            if (
              live.pendingSelection !== undefined ||
              live.selection.queryIdentity !== selection.queryIdentity
            ) {
              return yield* backgroundCompactionError(
                "Claude runs this session with another model selection than the thread's",
              );
            }
            const source = yield* readTranscript(sourceNativeThreadId);
            const cutPoint =
              source === undefined ? undefined : claudeCompactionCutPoint(source.text);
            if (cutPoint === undefined) return null;
            const prepared = yield* Effect.acquireRelease(
              queryRunner
                .forkSession({
                  sessionId: sourceNativeThreadId,
                  options: { upToMessageId: cutPoint, title: CLAUDE_COMPACTION_TITLE },
                  environment: claudeForkEnvironment(live.settingsCwd ?? session.cwd),
                  threadId,
                  providerSessionId: input.providerSessionId,
                })
                .pipe(
                  Effect.map((forked) => ({
                    nativeThreadId: forked.sessionId,
                    sourceNativeThreadId,
                    cutPoint,
                  })),
                ),
              (copy, exit) =>
                Exit.isFailure(exit) ? discardPreparedCompaction(copy) : Effect.void,
            );
            if (prepared.nativeThreadId === sourceNativeThreadId) return null;
            if (source?.text.includes('"backgroundTaskId"')) {
              const copy = yield* readTranscript(prepared.nativeThreadId);
              const contents = copy && detachClaudeCompactionTasks(copy.text, sourceNativeThreadId);
              if (!copy || contents === undefined) {
                return yield* backgroundCompactionError(
                  "Claude could not detach background tasks from the copy",
                );
              }
              if (contents !== copy.text) yield* fileSystem.writeFileString(copy.path, contents);
            }
            const compaction = yield* compactCopy(live, threadId, prepared.nativeThreadId).pipe(
              Effect.timeout(CLAUDE_BACKGROUND_COMPACTION_TIMEOUT),
            );
            if (!compaction.compacted) {
              return yield* backgroundCompactionError("Claude did not compact the copy");
            }
            // Closing the SDK stream can return while the CLI is still writing the summary.
            if (compaction.exited !== undefined)
              yield* compaction.exited.pipe(Effect.timeout("10 seconds"));
            // Without its size the copy cannot be shown to fit once the tail is added.
            if (compaction.afterTokenCount === undefined || compaction.tokensAtCut === undefined) {
              return yield* backgroundCompactionError("Claude did not report the copy's size");
            }
            return {
              ...prepared,
              afterTokenCount: compaction.afterTokenCount,
              tokensAtCut: compaction.tokensAtCut,
            };
          },
          (effect) =>
            effect.pipe(
              Effect.mapError((cause) =>
                isProviderAdapterProtocolError(cause)
                  ? cause
                  : backgroundCompactionError(
                      "Claude could not compact a copy of the session",
                      cause,
                    ),
              ),
            ),
        );

        const applyPreparedCompaction = Effect.fn("ClaudeAdapter.applyPreparedCompaction")(
          function* (applyInput: {
            readonly providerThread: OrchestrationV2ProviderThread;
            readonly prepared: ProviderAdapter.ProviderAdapterPreparedCompaction;
          }) {
            const { providerThread, prepared } = applyInput;
            const sourceRef = providerThread.nativeThreadRef;
            const source = sourceRef?.nativeId;
            if (
              sourceRef === null ||
              source == null ||
              source !== prepared.sourceNativeThreadId ||
              providerThread.nativeConversationHeadRef !== null ||
              resolveAdoptedNativeThreadId(source) !== source
            ) {
              return null;
            }
            // Closing the source drops what its process still owes the agent, such as an idle
            // task outcome waiting for its wake turn.
            const sourceBusy = Effect.gen(function* () {
              return (
                (yield* Ref.get(activeTurn)) !== null ||
                scheduledWakeupsByNativeThread.has(source) ||
                sessionCronNativeThreads.has(source) ||
                ((yield* Ref.get(wakeBuffers)).get(source)?.messages.length ?? 0) > 0 ||
                (yield* owedWakeTasksForNativeThread(source)).length > 0 ||
                (yield* hasPendingBackgroundWorkForThread(providerThread, {
                  includeSubagents: true,
                }))
              );
            });
            if (yield* sourceBusy) return null;
            const copyTranscript = yield* readTranscript(prepared.nativeThreadId);
            if (copyTranscript === undefined || !isUnusedClaudeCompaction(copyTranscript.text))
              return null;
            const planTail = (sourceText: string, newUuid: () => string, sourceLive = false) =>
              claudePreparedCompactionTail({
                source: sourceText,
                sourceLive,
                settledCursor: sourceLive
                  ? null
                  : settledTurnByNativeThread.get(source)?.nativeMessageCursor,
                copy: copyTranscript.text,
                sourceSessionId: source,
                copySessionId: prepared.nativeThreadId,
                cutPoint: prepared.cutPoint,
                newUuid,
              });
            const openSource = yield* readTranscript(source);
            if (
              openSource === undefined ||
              planTail(openSource.text, () => "", true) === undefined
            ) {
              return null;
            }
            if (yield* sourceBusy) return null;
            // Claude can still be writing the turn's last entries; only an exited process is done.
            const sourceProcess = yield* Ref.get(queryContext);
            yield* closeLiveQueryForNativeThread(source);
            if (
              sourceProcess?.nativeThreadId === source &&
              sourceProcess.query.exited !== undefined &&
              Option.isNone(
                yield* sourceProcess.query.exited.pipe(Effect.timeoutOption("10 seconds")),
              )
            ) {
              return null;
            }
            const sourceTranscript = yield* readTranscript(source);
            if (sourceTranscript === undefined) return null;
            const planned = planTail(sourceTranscript.text, () => "");
            if (planned === undefined) return null;
            const uuids = yield* Effect.forEach(planned.lines, () => random.uuidV4());
            let nextUuid = 0;
            const tail = planTail(sourceTranscript.text, () => uuids[nextUuid++]!);
            if (tail === undefined) return null;
            if ((yield* fileSystem.readFileString(copyTranscript.path)) !== copyTranscript.text)
              return null;
            if (tail.lines.length > 0) {
              yield* fileSystem.writeFileString(
                copyTranscript.path,
                `${copyTranscript.text.endsWith("\n") ? "" : "\n"}${tail.lines.join("\n")}\n`,
                { flag: "a" },
              );
            }
            yield* Ref.update(openedNativeThreads, (current) =>
              new Set(current).add(prepared.nativeThreadId),
            );
            deliveredAppContext.set(prepared.nativeThreadId, new Map());
            adoptedCompactions.set(prepared.nativeThreadId, {});
            // The next turn must rename the fork to the thread title.
            const {
              claudeDeliveredAppContext: _delivered,
              title: _title,
              ...nativeMetadata
            } = providerThread.nativeMetadata ?? {};
            return {
              ...providerThread,
              nativeThreadRef: { ...sourceRef, nativeId: prepared.nativeThreadId },
              nativeMetadata:
                tail.retained !== undefined
                  ? {
                      ...nativeMetadata,
                      claudeAttachmentBudget: claudeRetainedBudget(tail.retained),
                    }
                  : providerThread.nativeMetadata === null
                    ? null
                    : nativeMetadata,
              updatedAt: yield* DateTime.now,
            } satisfies OrchestrationV2ProviderThread;
          },
          (effect, applyInput) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CLAUDE_PROVIDER,
                    detail: `Could not move Claude provider thread ${applyInput.providerThread.id} to its compacted copy`,
                    cause,
                  }),
              ),
            ),
        );

        const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
          instanceId: adapterOptions.instanceId,
          driver: CLAUDE_PROVIDER,
          providerSessionId: input.providerSessionId,
          get providerSession() {
            const phase = reportedStartupPhase ?? (nextTurnLaunches() ? "launch" : undefined);
            return phase === undefined ? session : { ...session, startupPhase: phase };
          },
          getModelContextWindow: (selection) => claudeContextWindow(selection) ?? undefined,
          canReuseContextUsage: (previous, next) => {
            const stripTurnOptions = (selection: ModelSelection) => ({
              ...selection,
              options: (selection.options ?? []).filter(
                (option) =>
                  option.id !== "effort" && option.id !== "fastMode" && option.id !== "ultracode",
              ),
            });
            return modelSelectionsEqual(stripTurnOptions(previous), stripTurnOptions(next));
          },
          normalizeThreadLoadModelSelection: (selection) => {
            const { options: selectionOptions, ...rest } = selection;
            const loadOptions = selectionOptions?.filter(
              (option) =>
                option.id !== "effort" && option.id !== "fastMode" && option.id !== "ultracode",
            );
            return { ...rest, ...(loadOptions?.length ? { options: loadOptions } : {}) };
          },
          events: Stream.fromEffectRepeat(Queue.take(events)),
          backgroundTasksEndWithProcess: true,
          hasPendingBackgroundWork: Effect.gen(function* () {
            // A wakeup can be up to an hour out, past the idle timeout, and dies with the process.
            if (
              scheduledWakeupsByNativeThread.size > 0 ||
              sessionCronNativeThreads.size > 0 ||
              heldTurnNotificationsByNativeThread.size > 0
            ) {
              return true;
            }
            for (const roster of (yield* Ref.get(pendingBackgroundTasksByNativeThread)).values()) {
              if (roster.size > 0) {
                return true;
              }
            }
            for (const subagent of (yield* Ref.get(sessionSubagentsByTaskId)).values()) {
              if (subagent.task.status === "running") {
                return true;
              }
            }
            const buffers = yield* Ref.get(wakeBuffers);
            for (const entry of buffers.values()) {
              if (
                entry.messages.some(
                  (message) =>
                    message.type === "user" ||
                    message.type === "assistant" ||
                    message.type === "result",
                )
              ) {
                return true;
              }
            }
            return false;
          }),
          holdsIdleRelease: liveProcessKeepsWarmCacheOnOldBuild,
          hasPendingBackgroundWorkForThread,
          ensureThread: Effect.fn("ClaudeAdapter.ensureThread")(
            function* (threadInput: ProviderAdapter.ProviderAdapterEnsureThreadInput) {
              const createdAt = yield* DateTime.now;
              const nativeThreadId = yield* queryRunner.allocateSessionId;
              if (threadInput.title !== undefined) {
                appliedSessionTitles.set(nativeThreadId, threadInput.title);
              }
              const providerThread = makeProviderThread({
                idAllocator,
                providerInstanceId: adapterOptions.instanceId,
                appThreadId: threadInput.threadId,
                providerSessionId: input.providerSessionId,
                nativeThreadId,
                ...(threadInput.title !== undefined
                  ? { nativeMetadata: { title: normalizeClaudeSessionTitle(threadInput.title) } }
                  : {}),
                now: createdAt,
              });
              yield* rememberProviderThread(providerThread);
              return providerThread;
            },
            (effect, threadInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterEnsureThreadError({
                      driver: CLAUDE_PROVIDER,
                      threadId: threadInput.threadId,
                      cause,
                    }),
                ),
              ),
          ),
          resumeThread: Effect.fn("ClaudeAdapter.resumeThread")(
            function* (threadInput: {
              readonly providerThread: OrchestrationV2ProviderThread;
              readonly importedNativeSession?: boolean;
            }) {
              const nativeThreadId = threadInput.providerThread.nativeThreadRef?.nativeId;
              if (threadInput.providerThread.status === "error") {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CLAUDE_PROVIDER,
                  detail: `Claude session ${nativeThreadId ?? threadInput.providerThread.id} is marked broken and cannot be resumed.`,
                });
              }
              if (nativeThreadId !== undefined && nativeThreadId !== null) {
                const recordedTitle = threadInput.providerThread.nativeMetadata?.title;
                if (recordedTitle !== undefined && recordedTitle !== null) {
                  appliedSessionTitles.set(nativeThreadId, recordedTitle);
                }
              }
              if (
                nativeThreadId !== undefined &&
                nativeThreadId !== null &&
                // A live process holds the conversation even before saving it.
                (yield* Ref.get(queryContext))?.nativeThreadId !== nativeThreadId
              ) {
                if (missingNativeThreads.has(nativeThreadId)) {
                  return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CLAUDE_PROVIDER,
                    detail: `Claude Code has no conversation ${nativeThreadId} to resume.`,
                  });
                }
                // An unreadable transcript leaves the resume to the CLI.
                const transcript = yield* claudeTranscriptState(nativeThreadId, session.cwd).pipe(
                  Effect.orElseSucceed(() => "missing" as const),
                );
                // Opening a missing imported session would start an empty one under its id.
                if (
                  transcript === "empty" ||
                  (transcript === "missing" && threadInput.importedNativeSession === true)
                ) {
                  return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CLAUDE_PROVIDER,
                    detail: `Claude session ${nativeThreadId} has no conversation to resume.`,
                  });
                }
                // A session imported from the terminal has history but no Onicode
                // provider turns; opening it with sessionId fails "already in use".
                if (transcript === "conversation") {
                  yield* Ref.update(openedNativeThreads, (current) =>
                    current.has(nativeThreadId) ? current : new Set(current).add(nativeThreadId),
                  );
                }
              }
              const updatedAt = yield* DateTime.now;
              const appliedTitle =
                nativeThreadId !== undefined && nativeThreadId !== null
                  ? appliedSessionTitles.get(nativeThreadId)
                  : undefined;
              const providerThread: OrchestrationV2ProviderThread = {
                ...threadInput.providerThread,
                providerSessionId: input.providerSessionId,
                status: "idle" as const,
                ...(appliedTitle !== undefined
                  ? {
                      nativeMetadata: {
                        ...threadInput.providerThread.nativeMetadata,
                        title: normalizeClaudeSessionTitle(appliedTitle),
                      },
                    }
                  : {}),
                updatedAt,
              };
              yield* rememberProviderThread(providerThread);
              return providerThread;
            },
            (effect, threadInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterResumeThreadError({
                      driver: CLAUDE_PROVIDER,
                      providerSessionId: input.providerSessionId,
                      providerThreadId: threadInput.providerThread.id,
                      cause,
                    }),
                ),
              ),
          ),
          resumeTurn: (input) => startTurn(ProviderAdapter.resumeTurnInput(input)),
          startTurn,
          compactThread: (turnInput) =>
            startTurn({
              ...turnInput,
              message: { ...turnInput.message, text: "/compact" },
            }),
          compactionRequiresUnpinnedHead: true,
          prepareCompaction,
          applyPreparedCompaction,
          onPreparedCompactionCommitted,
          discardPreparedCompaction,
          compactionThreshold: (nativeThreadId: string) =>
            backgroundCompactionEnabled.pipe(
              Effect.map((enabled) =>
                enabled ? autoCompactThresholds.get(nativeThreadId) : undefined,
              ),
            ),
          steerTurn,
          sendSteerNow,
          contextUsage: Effect.fn("ClaudeAdapter.contextUsage")(function* ({ providerThread }) {
            const liveQuery = yield* liveSessionContext(providerThread);
            const usage = yield* liveQuery.query.getContextUsage.pipe(
              Effect.mapError(sessionRequestFailed("Claude could not report its context usage.")),
            );
            // The next turn's meter uses it; a settled turn's usage is not reopened.
            recordContextLimits(liveQuery.selection.contextLimitsKey, usage);
            return claudeContextUsage(usage);
          }),
          mcpServers: {
            list: Effect.fn("ClaudeAdapter.listMcpServers")(function* ({ providerThread }) {
              const query = yield* liveSessionQuery(providerThread);
              const statuses = yield* query.mcpServerStatus.pipe(
                Effect.mapError(sessionRequestFailed("Claude could not list its MCP servers.")),
              );
              return claudeMcpServers(statuses);
            }),
            act: Effect.fn("ClaudeAdapter.mcpServerAction")(function* ({
              providerThread,
              server,
              action,
            }) {
              if (server === ONICODE_CLAUDE_MCP_SERVER) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CLAUDE_PROVIDER,
                  detail: "Onicode's own MCP server is managed by Onicode.",
                });
              }
              const liveQuery = yield* liveSessionContext(providerThread);
              const { query } = liveQuery;
              const failed = sessionRequestFailed(
                `Claude could not ${action} MCP server ${server}.`,
              );
              switch (action) {
                case "reconnect":
                  yield* query.reconnectMcpServer(server).pipe(Effect.mapError(failed));
                  if (providerThread.appThreadId !== null) {
                    yield* mcpSessions.reportStartup(
                      providerThread.appThreadId,
                      adapterOptions.instanceId,
                      server,
                      null,
                    );
                  }
                  return {};
                case "enable":
                case "disable":
                  yield* query
                    .toggleMcpServer(server, action === "enable")
                    .pipe(Effect.mapError(failed));
                  return {};
                case "authenticate":
                  return yield* query.mcpAuthenticate(server).pipe(
                    Effect.map((authUrl) => (authUrl === null ? {} : { authUrl })),
                    Effect.mapError(failed),
                  );
                case "clear-auth":
                  yield* query.clearMcpServerAuth(server).pipe(Effect.mapError(failed));
                  return {};
              }
            }),
            submitOAuthCallback: Effect.fn("ClaudeAdapter.submitMcpOAuthCallback")(function* ({
              providerThread,
              server,
              callbackUrl,
            }) {
              const liveQuery = yield* liveSessionContext(providerThread);
              const { query } = liveQuery;
              const failed = sessionRequestFailed(
                `Claude could not finish signing in to ${server}.`,
              );
              const statuses = yield* query.mcpServerStatus.pipe(Effect.mapError(failed));
              // A browser on this machine may already have finished it on Claude's own page.
              if (statuses.find((status) => status.name === server)?.status === "connected") {
                if (providerThread.appThreadId !== null) {
                  yield* mcpSessions.reportStartup(
                    providerThread.appThreadId,
                    adapterOptions.instanceId,
                    server,
                    null,
                  );
                }
                return;
              }
              const pasted = yield* Effect.try({
                try: () => pastedUrl(callbackUrl).toString(),
                catch: sessionProtocolError("That isn't an address. Paste the whole address."),
              });
              yield* query
                .mcpSubmitOAuthCallbackUrl({ server, callbackUrl: pasted })
                .pipe(Effect.mapError(failed));
              // The CLI reconnects after its own callback page, but not after a pasted address.
              yield* query
                .reconnectMcpServer(server)
                .pipe(
                  Effect.mapError(
                    sessionRequestFailed(
                      `Signed in, but ${server} didn't reconnect. Restart the agent session to use it.`,
                    ),
                  ),
                );
              if (providerThread.appThreadId !== null) {
                yield* mcpSessions.reportStartup(
                  providerThread.appThreadId,
                  adapterOptions.instanceId,
                  server,
                  null,
                );
              }
            }),
          },
          sessionSettings: {
            info: Effect.fn("ClaudeAdapter.sessionInfo")(function* ({ providerThread, view }) {
              const liveQuery = yield* liveSessionContext(providerThread);
              const { query, settingsCwd } = liveQuery;
              const dialog = (subtype: ClaudeSessionSettings.ClaudeSessionDialog) =>
                query
                  .sessionDialog(subtype)
                  .pipe(
                    Effect.mapError(sessionRequestFailed(`Claude could not answer ${subtype}.`)),
                  );
              const unreadable = sessionProtocolError("Claude's reply was not understood.");
              switch (view) {
                case "status": {
                  const reply = yield* dialog("get_status").pipe(
                    Effect.flatMap(ClaudeSessionSettings.decodeClaudeStatus),
                    Effect.mapError(unreadable),
                  );
                  return { _tag: "status", sections: reply.sections };
                }
                case "agents": {
                  const init = yield* query.initializationResult.pipe(
                    Effect.mapError(sessionRequestFailed("Claude could not list its agents.")),
                  );
                  return {
                    _tag: "agents",
                    agents: init.agents.map((agent) => ({
                      name: agent.name,
                      description: agent.description,
                      ...(agent.model === undefined ? {} : { model: agent.model }),
                    })),
                  };
                }
                case "skills":
                  return ClaudeSessionSettings.claudeSkillsInfo(
                    yield* dialog("get_skills_dialog").pipe(
                      Effect.flatMap(ClaudeSessionSettings.decodeClaudeSkills),
                      Effect.mapError(unreadable),
                    ),
                  );
                case "memory":
                  return ClaudeSessionSettings.claudeMemoryInfo(
                    yield* dialog("get_memory_dialog").pipe(
                      Effect.flatMap(ClaudeSessionSettings.decodeClaudeMemory),
                      Effect.mapError(unreadable),
                    ),
                  );
                case "output-styles": {
                  const [available, settings] = yield* Effect.all([
                    query.reloadOutputStyles.pipe(
                      Effect.mapError(
                        sessionRequestFailed("Claude could not list its output styles."),
                      ),
                    ),
                    dialog("get_settings").pipe(
                      Effect.flatMap(ClaudeSessionSettings.decodeClaudeSettings),
                      Effect.mapError(unreadable),
                    ),
                  ]);
                  return {
                    _tag: "output-styles",
                    current: settings.effective.outputStyle ?? "default",
                    available,
                  };
                }
                case "hooks":
                  return ClaudeSessionSettings.claudeHooksInfo(
                    yield* dialog("get_hooks_listing").pipe(
                      Effect.flatMap(ClaudeSessionSettings.decodeClaudeHooks),
                      Effect.mapError(unreadable),
                    ),
                  );
                case "permissions":
                  return ClaudeSessionSettings.claudePermissionsInfo(
                    yield* dialog("list_permission_rules").pipe(
                      Effect.flatMap(ClaudeSessionSettings.decodeClaudePermissions),
                      Effect.mapError(unreadable),
                    ),
                  );
                case "plugins": {
                  const [installed, marketplaces] = yield* Effect.all(
                    [
                      runPluginCommand(["plugin", "list", "--json"], settingsCwd),
                      runPluginCommand(["plugin", "marketplace", "list", "--json"], settingsCwd),
                    ],
                    { concurrency: 2 },
                  );
                  return ClaudeSessionSettings.claudePluginsInfo(
                    yield* ClaudeSessionSettings.decodeClaudeInstalledPlugins(
                      installed.stdout,
                    ).pipe(Effect.mapError(unreadable)),
                    yield* ClaudeSessionSettings.decodeClaudeMarketplaces(marketplaces.stdout).pipe(
                      Effect.mapError(unreadable),
                    ),
                  );
                }
              }
            }),
            memoryFile: Effect.fn("ClaudeAdapter.memoryFile")(function* ({
              providerThread,
              path: filePath,
            }) {
              const query = yield* liveSessionQuery(providerThread);
              const memory = yield* query
                .sessionDialog("get_memory_dialog")
                .pipe(
                  Effect.flatMap(ClaudeSessionSettings.decodeClaudeMemory),
                  Effect.mapError(
                    sessionProtocolError("Claude's memory files could not be listed."),
                  ),
                );
              if (!ClaudeSessionSettings.claudeMemoryPaths(memory).has(filePath)) {
                return yield* sessionProtocolError("Claude does not list this file as memory.")(
                  filePath,
                );
              }
              const content = yield* fileSystem.readFileString(filePath).pipe(
                Effect.asSome,
                Effect.catchReason("PlatformError", "NotFound", () => Effect.succeedNone),
                Effect.mapError(sessionProtocolError(`Could not read ${filePath}.`)),
              );
              return {
                path: filePath,
                content: Option.getOrElse(content, () => ""),
                exists: Option.isSome(content),
              };
            }),
          },
          applyModelSelection: Effect.fn("ClaudeAdapter.applyModelSelection")(function* ({
            providerThread,
            modelSelection,
          }) {
            yield* awaitSelectionApply;
            const live = Option.getOrUndefined(
              yield* liveQueryForThread(providerThread).pipe(Effect.option),
            );
            if (live === undefined) return;
            const selection = compileClaudeModelSelection(
              modelSelection,
              yield* routedCatalogFor(live),
            );
            if (
              live.selection.queryIdentity === selection.queryIdentity ||
              !canApplyClaudeSelectionLive(live.selection, selection)
            ) {
              live.pendingSelection = undefined;
              return;
            }
            // A model change waits for the running turn to settle, so its run keeps one model.
            if (live.selection.apiModelId !== selection.apiModelId) {
              live.pendingSelection =
                live.openedPermissionMode === live.queryPolicy.permissionMode
                  ? selection
                  : undefined;
              return;
            }
            // A failed update clears the live identity, so the next turn applies the selection again.
            yield* applySelectionLive(live, selection).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("orchestration-v2.claude-live-selection-failed", { cause }),
              ),
            );
          }),
          applyThreadTitle: Effect.fn("ClaudeAdapter.applyThreadTitle")(function* ({
            providerThread,
            title,
          }) {
            const live = Option.getOrUndefined(
              yield* liveQueryForThread(providerThread).pipe(Effect.option),
            );
            if (live === undefined) return;
            yield* applySessionTitle(live.query, live.nativeThreadId, title);
          }),
          draftActivity: Effect.fn("ClaudeAdapter.draftActivity")(function* ({ providerThread }) {
            // The span says why nothing was sent; the request itself has no visible effect.
            const outcome = (value: string) =>
              Effect.annotateCurrentSpan({ "claude.draft_activity": value });
            const live = Option.getOrUndefined(
              yield* liveQueryForThread(providerThread).pipe(Effect.option),
            );
            if (live === undefined) return yield* outcome("no_process");
            const report = live.query.draftActivity;
            if (report === undefined || live.draftActivityRefused) {
              return yield* outcome("refused");
            }
            if (
              live.claudeCodeVersion === undefined ||
              compareSemverVersions(live.claudeCodeVersion, CLAUDE_DRAFT_ACTIVITY_MIN_VERSION) < 0
            ) {
              return yield* outcome("client_too_old");
            }
            // Claude Code uses the signal only between turns.
            if ((yield* Ref.get(activeTurn)) !== null) return yield* outcome("turn_running");
            yield* report.pipe(
              Effect.andThen(outcome("sent")),
              Effect.catch((cause) => {
                live.draftActivityRefused = true;
                return Effect.logInfo("orchestration-v2.claude-draft-activity-refused", {
                  nativeThreadId: live.nativeThreadId,
                  claudeCodeVersion: live.claudeCodeVersion,
                  cause,
                }).pipe(Effect.andThen(outcome("refused")));
              }),
              // A busy process is not a refusal; the next keystroke asks again.
              Effect.timeout("10 seconds"),
              Effect.ignore,
            );
          }),
          mcpSignIn: {
            start: Effect.fn("ClaudeAdapter.mcpSignIn.start")(function* ({
              providerThread,
              server,
            }) {
              if (server === ONICODE_CLAUDE_MCP_SERVER) {
                return yield* new ProviderMcpSignInError({
                  server,
                  detail: "Onicode's own MCP server is managed by Onicode.",
                });
              }
              const liveQuery = yield* liveSessionContext(providerThread);
              const authorizationUrl = yield* liveQuery.query.mcpAuthenticate(server).pipe(
                Effect.mapError(
                  () =>
                    // oxlint-disable-next-line onicode/require-error-cause -- RPC wire error with no cause field; clients show only this detail
                    new ProviderMcpSignInError({
                      server,
                      detail: `Claude couldn't start the sign-in to ${server}.`,
                    }),
                ),
              );
              return { authorizationUrl };
            }),
            reconnect: Effect.fn("ClaudeAdapter.mcpSignIn.reconnect")(function* ({
              providerThread,
              server,
            }) {
              const liveQuery = yield* liveSessionContext(providerThread);
              yield* liveQuery.query.reconnectMcpServer(server).pipe(
                Effect.mapError(
                  () =>
                    // oxlint-disable-next-line onicode/require-error-cause -- RPC wire error with no cause field; clients show only this detail
                    new ProviderMcpSignInError({
                      server,
                      detail: `Signed in, but ${server} didn't reconnect. Restart the agent session to use it.`,
                    }),
                ),
              );
            }),
            complete: Effect.fn("ClaudeAdapter.mcpSignIn.complete")(function* ({
              providerThread,
              server,
              callbackUrl,
            }) {
              const fail = (detail: string) => new ProviderMcpSignInError({ server, detail });
              const liveQuery = yield* liveSessionContext(providerThread);
              const statuses = yield* liveQuery.query.mcpServerStatus.pipe(
                Effect.mapError(() => fail(`Claude couldn't finish the sign-in to ${server}.`)),
              );
              // A browser on this machine may already have finished it on Claude's own page.
              if (statuses.find((status) => status.name === server)?.status === "connected") {
                return;
              }
              const pasted = yield* Effect.try({
                try: () => pastedUrl(callbackUrl).toString(),
                catch: () =>
                  fail("That isn't an address. Paste the whole address from your browser."),
              });
              yield* liveQuery.query
                .mcpSubmitOAuthCallbackUrl({ server, callbackUrl: pasted })
                .pipe(
                  Effect.mapError(() =>
                    fail(
                      "Claude didn't accept that address. Paste the address your browser went to after you approved, or start again.",
                    ),
                  ),
                );
              // The CLI reconnects after its own callback page, but not after a pasted address.
              yield* liveQuery.query
                .reconnectMcpServer(server)
                .pipe(
                  Effect.mapError(() =>
                    fail(
                      `Signed in, but ${server} didn't reconnect. Restart the agent session to use it.`,
                    ),
                  ),
                );
            }),
          },
          stopTask: Effect.fn("ClaudeAdapter.stopTask")(function* ({ providerThread, taskId }) {
            const liveQuery = Option.getOrUndefined(
              yield* liveQueryForThread(providerThread).pipe(Effect.option),
            );
            const task = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
            if (
              liveQuery === undefined ||
              task === undefined ||
              task.task.threadId !== providerThread.appThreadId ||
              task.task.workflow === undefined ||
              task.task.status !== "running" ||
              liveQuery.subagentsFromEarlierProcesses.has(task)
            ) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: "No running workflow task belongs to this provider thread",
              });
            }
            const stop = workflowStops.get(taskId) ?? {
              requestedAt: DateTime.toEpochMillis(yield* DateTime.now),
              failedBefore: failedClaudeWorkflowAttempts(task.task.workflow),
              accepted: false,
            };
            workflowStops.set(taskId, stop);
            yield* liveQuery.query.stopTask(taskId).pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CLAUDE_PROVIDER,
                    detail: "Workflow stop request failed",
                    cause,
                  }),
              ),
              Effect.onError(() =>
                Effect.sync(() => {
                  // A reopened task may hold a later Stop by now; this rejection is not about that one.
                  if (!stop.accepted && workflowStops.get(taskId) === stop) {
                    workflowStops.delete(taskId);
                  }
                }),
              ),
            );
            stop.accepted = true;
          }),
          awaitBackgroundTasks: Effect.fn("ClaudeAdapter.awaitBackgroundTasks")(
            function* ({ providerThread, taskIds, awaited, needsUserAction }) {
              const requestedNativeThreadId = providerThread.nativeThreadRef?.nativeId;
              if (requestedNativeThreadId == null) return { matched: [] };
              const nativeThreadId = resolveAdoptedNativeThreadId(requestedNativeThreadId);
              const roster = rosterForNativeThread(
                yield* Ref.get(pendingBackgroundTasksByNativeThread),
                nativeThreadId,
              );
              const matched = [...new Set(taskIds)].filter((taskId) => roster.has(taskId));
              if (matched.length === 0) return { matched };
              if (awaited) {
                yield* addTaskIdsToNativeThreadSet(
                  awaitedBackgroundTasksByNativeThread,
                  nativeThreadId,
                  matched,
                );
              } else {
                for (const taskId of matched) {
                  yield* clearTaskIdFromNativeThreadSet(
                    awaitedBackgroundTasksByNativeThread,
                    nativeThreadId,
                    taskId,
                  );
                }
              }
              if (awaited && needsUserAction === true) {
                yield* addTaskIdsToNativeThreadSet(
                  userActionBackgroundTasksByNativeThread,
                  nativeThreadId,
                  matched,
                );
              } else {
                for (const taskId of matched) {
                  yield* clearTaskIdFromNativeThreadSet(
                    userActionBackgroundTasksByNativeThread,
                    nativeThreadId,
                    taskId,
                  );
                }
              }
              const active = yield* Ref.get(activeTurn);
              yield* emitRosterUpdate(
                nativeThreadId,
                active?.nativeThreadId === nativeThreadId ? active : null,
              );
              return { matched };
            },
            (effect) => sdkMessageLock.withPermits(1)(effect),
          ),
          interruptTurn,
          stopSubagent: Effect.fn("ClaudeAdapter.stopSubagent")(function* (input) {
            const existing = yield* Ref.get(queryContext);
            const nativeThreadId = input.providerThread.nativeThreadRef?.nativeId;
            const subagent = (yield* Ref.get(sessionSubagentsByTaskId)).get(input.nativeTaskId);
            if (subagent?.task.threadId !== input.providerThread.appThreadId) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: "Claude subagent has no known owning task to confirm its outcome.",
              });
            }
            if (
              input.requestedAt !== undefined &&
              subagent.task.startedAt !== null &&
              DateTime.toEpochMillis(subagent.task.startedAt) >
                DateTime.toEpochMillis(input.requestedAt)
            )
              return;
            const confirmed = subagent.confirmedOutcome;
            if (confirmed !== undefined) return confirmed;
            if (
              existing === null ||
              nativeThreadId == null ||
              existing.nativeThreadId !== resolveAdoptedNativeThreadId(nativeThreadId) ||
              existing.subagentsFromEarlierProcesses.has(subagent)
            ) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: "Claude subagent has no live owning query with task stopping support.",
              });
            }
            const outcome =
              subagentStopOutcomes.get(input.nativeTaskId) ??
              (yield* Deferred.make<ProviderAdapter.ProviderAdapterSubagentOutcome>());
            subagentStopOutcomes.set(input.nativeTaskId, outcome);
            const recorded = (yield* Ref.get(sessionSubagentsByTaskId)).get(input.nativeTaskId);
            if (
              recorded?.task.startedAt === subagent.task.startedAt &&
              recorded.confirmedOutcome !== undefined
            ) {
              if (subagentStopOutcomes.get(input.nativeTaskId) === outcome)
                subagentStopOutcomes.delete(input.nativeTaskId);
              return recorded.confirmedOutcome;
            }
            const confirmedOutcome = yield* existing.query.stopTask(input.nativeTaskId).pipe(
              Effect.andThen(Deferred.await(outcome)),
              Effect.timeout("2 seconds"),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CLAUDE_PROVIDER,
                    detail: "Claude subagent Stop was not confirmed by a native outcome.",
                    cause,
                  }),
              ),
              Effect.ensuring(
                Effect.sync(() => {
                  if (subagentStopOutcomes.get(input.nativeTaskId) === outcome)
                    subagentStopOutcomes.delete(input.nativeTaskId);
                }),
              ),
            );
            const current = (yield* Ref.get(sessionSubagentsByTaskId)).get(input.nativeTaskId);
            return current?.task.startedAt === subagent.task.startedAt
              ? confirmedOutcome
              : undefined;
          }),
          respondToRuntimeRequest: Effect.fn("ClaudeAdapter.respondToRuntimeRequest")(
            function* (requestInput) {
              const pending = (yield* Ref.get(pendingRuntimeRequests)).get(
                String(requestInput.requestId),
              );
              if (pending === undefined) {
                return yield* new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                  driver: CLAUDE_PROVIDER,
                  requestId: requestInput.requestId,
                  cause: new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CLAUDE_PROVIDER,
                    detail: `No pending Claude runtime request ${requestInput.requestId}.`,
                  }),
                });
              }
              if (pending.type === "user_input") {
                yield* Deferred.succeed(pending.answers, requestInput.answers ?? {});
                return;
              }
              if (requestInput.decision === undefined) {
                return yield* new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                  driver: CLAUDE_PROVIDER,
                  requestId: requestInput.requestId,
                  cause: new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CLAUDE_PROVIDER,
                    detail: `Claude ${pending.requestKind} request ${requestInput.requestId} requires an approval decision.`,
                  }),
                });
              }
              yield* Deferred.succeed(pending.decision, {
                decision: requestInput.decision,
                ...(requestInput.feedback === undefined ? {} : { feedback: requestInput.feedback }),
              });
            },
            (effect, requestInput) =>
              effect.pipe(
                Effect.mapError((cause) =>
                  isProviderAdapterRuntimeRequestResponseError(cause)
                    ? cause
                    : new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                        driver: CLAUDE_PROVIDER,
                        requestId: requestInput.requestId,
                        cause,
                      }),
                ),
              ),
          ),
          readThreadSnapshot: (snapshotInput) =>
            Effect.fail(
              new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                driver: CLAUDE_PROVIDER,
                providerThreadId: snapshotInput.providerThread.id,
                cause: "Claude V2 adapter does not implement snapshots.",
              }),
            ),
          rollbackThread: Effect.fn("ClaudeAdapter.rollbackThread")(
            function* (rollbackInput) {
              const currentTurn = yield* Ref.get(activeTurn);
              if (currentTurn !== null) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CLAUDE_PROVIDER,
                  detail: `Cannot roll back Claude provider thread ${rollbackInput.providerThread.id} while provider turn ${currentTurn.providerTurnId} is active.`,
                });
              }

              const nativeThreadId = yield* getNativeThreadId(rollbackInput.providerThread);
              yield* closeLiveQueryForNativeThread(nativeThreadId);
              // The rewound history may no longer hold the turns that carried app notes.
              deliveredAppContext.set(resolveAdoptedNativeThreadId(nativeThreadId), new Map());
              const now = yield* DateTime.now;
              const recordedCursor = yield* resolveClaudeRollbackResumeSessionAt(rollbackInput);
              const resumeSessionAt =
                recordedCursor === null
                  ? null
                  : ((yield* resolveCopiedCursor(nativeThreadId, recordedCursor)) ??
                    recordedCursor);
              // A turn rollback without a cursor has nothing native to remove.
              if (rollbackInput.target.type === "thread_start" || resumeSessionAt !== null) {
                yield* undoRemovedAutoMemoryWrites({
                  nativeThreadId,
                  providerThread: rollbackInput.providerThread,
                  cursorUuid: resumeSessionAt,
                });
              }

              if (rollbackInput.target.type === "thread_start" && resumeSessionAt === null) {
                const resetNativeThreadId = yield* queryRunner.allocateSessionId;
                return {
                  providerThread: {
                    ...makeProviderThread({
                      idAllocator,
                      providerInstanceId: adapterOptions.instanceId,
                      appThreadId: rollbackInput.providerThread.appThreadId,
                      ...(rollbackInput.providerThread.ownerNodeId === null
                        ? {}
                        : { ownerNodeId: rollbackInput.providerThread.ownerNodeId }),
                      providerSessionId: input.providerSessionId,
                      nativeThreadId: resetNativeThreadId,
                      ...(rollbackInput.providerThread.forkedFrom === null
                        ? {}
                        : { forkedFrom: rollbackInput.providerThread.forkedFrom }),
                      now,
                    }),
                    handoffIds: rollbackInput.providerThread.handoffIds,
                  },
                  messages: [],
                  runtimeRequests: [],
                };
              }

              const { claudeDeliveredAppContext: _delivered, ...nativeMetadata } =
                rollbackInput.providerThread.nativeMetadata ?? {};
              return {
                providerThread: {
                  ...rollbackInput.providerThread,
                  ...(rollbackInput.providerThread.nativeMetadata === null
                    ? {}
                    : { nativeMetadata }),
                  providerSessionId: input.providerSessionId,
                  nativeConversationHeadRef:
                    resumeSessionAt === null
                      ? null
                      : {
                          driver: CLAUDE_PROVIDER,
                          nativeId: resumeSessionAt,
                          strength: "weak" as const,
                        },
                  status: "idle" as const,
                  lastRunOrdinal: rollbackInput.target.appRunOrdinal,
                  updatedAt: now,
                },
                messages: [],
                runtimeRequests: [],
              };
            },
            (effect, rollbackInput) =>
              effect.pipe(
                Effect.mapError((cause) =>
                  isProviderAdapterRollbackThreadError(cause)
                    ? cause
                    : new ProviderAdapter.ProviderAdapterRollbackThreadError({
                        driver: CLAUDE_PROVIDER,
                        providerThreadId: rollbackInput.providerThread.id,
                        cause,
                      }),
                ),
              ),
          ),
          forkThread: Effect.fn("ClaudeAdapter.forkThread")(
            function* (forkInput) {
              const currentTurn = yield* Ref.get(activeTurn);
              if (currentTurn !== null) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CLAUDE_PROVIDER,
                  detail: `Cannot fork Claude provider thread ${forkInput.sourceProviderThread.id} while provider turn ${currentTurn.providerTurnId} is active.`,
                });
              }

              const sourceNativeThreadId = yield* getNativeThreadId(forkInput.sourceProviderThread);
              yield* closeLiveQueryForNativeThread(sourceNativeThreadId);
              const recordedCursor = yield* resolveClaudeForkUpToMessageId(forkInput);
              const upToMessageId =
                recordedCursor === undefined
                  ? undefined
                  : ((yield* resolveCopiedCursor(sourceNativeThreadId, recordedCursor)) ??
                    recordedCursor);
              // A moved project still has its transcript under the original cwd.
              // Let the SDK find the session by ID within this Claude home.
              const forkOptions: ForkSessionOptions =
                upToMessageId === undefined ? {} : { upToMessageId };
              const forked = yield* queryRunner.forkSession({
                sessionId: sourceNativeThreadId,
                options: forkOptions,
                environment: claudeForkEnvironment(forkInput.runtimePolicy?.cwd),
                threadId: forkInput.targetThreadId,
                providerSessionId: input.providerSessionId,
              });
              yield* Ref.update(openedNativeThreads, (current) => {
                const updated = new Set(current);
                updated.add(forked.sessionId);
                return updated;
              });
              const now = yield* DateTime.now;
              // Native forks retain document/image history. Inherit full current
              // usage even at an earlier fork point; this is conservative.
              const claudeAttachmentBudget =
                forkInput.sourceProviderThread.nativeMetadata?.claudeAttachmentBudget;
              return makeProviderThread({
                idAllocator,
                providerInstanceId: adapterOptions.instanceId,
                appThreadId: forkInput.targetThreadId,
                ownerNodeId: forkInput.ownerNodeId ?? null,
                providerSessionId: input.providerSessionId,
                nativeThreadId: forked.sessionId,
                forkedFrom: {
                  providerThreadId: forkInput.sourceProviderThread.id,
                  ...(forkInput.providerTurnId === undefined
                    ? {}
                    : { providerTurnId: forkInput.providerTurnId }),
                },
                ...(forked.headMessageId === undefined && claudeAttachmentBudget === undefined
                  ? {}
                  : {
                      nativeMetadata: {
                        ...(forked.headMessageId === undefined
                          ? {}
                          : { forkHeadMessageId: forked.headMessageId }),
                        ...(claudeAttachmentBudget === undefined ? {} : { claudeAttachmentBudget }),
                      },
                    }),
                now,
              });
            },
            (effect, forkInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterForkThreadError({
                      driver: CLAUDE_PROVIDER,
                      providerThreadId: forkInput.sourceProviderThread.id,
                      cause,
                    }),
                ),
              ),
          ),
        };

        return runtime;
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterOpenSessionError({
                driver: CLAUDE_PROVIDER,
                providerSessionId: input.providerSessionId,
                cause,
              }),
          ),
        ),
    ),
  });
});

export type ClaudeAdapterDriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | ClaudeAgentSdkQueryRunner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | Path.Path
  | ProviderInstallationGate.ProviderInstallationGate
  | ServerConfig.ServerConfig
  | HubExecControl.HubExecControl
  | CodeModeDirs.CodeModeDirs;

export const createClaudeAdapter = Effect.fn("ClaudeAdapterDriver.create")(
  function* (
    input: ProviderAdapterDriverCreateInput<ClaudeSettings>,
    hooks: Pick<
      ClaudeAdapterOptions,
      | "scopedLimitNames"
      | "onUsageLimits"
      | "onSessionInit"
      | "modelCatalog"
      | "routeModelCatalog"
      | "usesApiCredentials"
      | "transcriptHome"
    > & {
      /** The installed CLI's version; unset means unknown. */
      readonly cliVersion?: Effect.Effect<string | null | undefined>;
      /** True when driven through a managed launcher whose `SCC_PINNED_ENV` owns `CLAUDE_CONFIG_DIR`. */
      readonly isManaged?: boolean;
      /** Explicit `SCC_POOL` to pin in the spawn environment when managed. */
      readonly managedPool?: string | undefined;
    } = {},
  ) {
    const { instanceId, environment, enabled, config } = input;
    const fileSystem = yield* FileSystem.FileSystem;
    const hostEnvironment = yield* HostProcess.Environment;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const queryRunner = yield* ClaudeAgentSdkQueryRunner;
    const serverConfig = yield* ServerConfig.ServerConfig;
    const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    const installationGate = yield* ProviderInstallationGate.ProviderInstallationGate;
    const baseEnvironment = yield* mergeClaudeProcessEnvironment(
      { ...config, enabled },
      environment,
      hostEnvironment,
    );
    const { cliVersion, isManaged, managedPool, ...adapterHooks } = hooks;
    const claudeEnvironment = yield* makeClaudeEnvironment(
      config,
      baseEnvironment,
      isManaged === undefined ? undefined : { isManaged },
    );
    if (isManaged && managedPool && !claudeEnvironment.SCC_POOL?.trim()) {
      claudeEnvironment.SCC_POOL = managedPool;
    }
    const path = yield* Path.Path;
    const random = yield* SecureRandom.SecureRandom;
    const binaryPath = expandHomePath(config.binaryPath, yield* HostProcess.HomeDirectory);
    const codeMode: ClaudeCodeMode = {
      cliVersion: cliVersion ?? Effect.undefined,
      hub: yield* HubExecControl.HubExecControl,
      dirs: yield* CodeModeDirs.CodeModeDirs,
    };
    const skillDelivery = yield* Effect.serviceOption(SkillDelivery.SkillDelivery);
    return yield* makeClaudeAdapter({
      ...(Option.isSome(skillDelivery) ? { skillDelivery: skillDelivery.value } : {}),
      instanceId,
      settings: { ...config, enabled, binaryPath },
      environment: claudeEnvironment,
      attachmentsDir: serverConfig.attachmentsDir,
      fileSystem,
      path,
      random,
      idAllocator,
      queryRunner,
      continuationRequests,
      installationGate,
      codeMode,
      ...adapterHooks,
    });
  },
  (effect, input, _hooks) =>
    effect.pipe(
      Effect.mapError(
        (cause) =>
          new ProviderAdapterDriverCreateError({
            driver: CLAUDE_PROVIDER,
            instanceId: input.instanceId,
            detail: "Failed to create Claude Agent SDK adapter.",
            cause,
          }),
      ),
    ),
);
